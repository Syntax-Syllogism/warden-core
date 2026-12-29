import { expect } from 'chai';
import sinon from 'sinon';
import { WardenError } from '../../src/errors.js';
import { runAssignmentCreates, runRecordUpdate } from '../../src/lifecycle/dmlRunner.js';
import type { LifecycleUserResult } from '../../src/lifecycle/types.js';
import { chunkedDml, withErrorData } from '../../src/shared/dml.js';
import { batch, type SaveResult } from '../../src/shared/sfUtils.js';

describe('batch', () => {
  it('rejects non-positive sizes and handles empty, 200, and 201 item boundaries', () => {
    expect(() => batch([1], 0)).to.throw('size must be greater than 0');
    expect(() => batch([1], -1)).to.throw('size must be greater than 0');
    expect(batch([], 200)).to.deep.equal([]);
    expect(
      batch(
        Array.from({ length: 200 }, (_, index) => index),
        200
      ).map((chunk) => chunk.length)
    ).to.deep.equal([200]);
    expect(
      batch(
        Array.from({ length: 201 }, (_, index) => index),
        200
      ).map((chunk) => chunk.length)
    ).to.deep.equal([200, 1]);
  });
});

describe('chunked DML', () => {
  it('issues no write for an empty list and keeps boundaries at 200 and 201 rows', async () => {
    const emptyWrite = sinon.spy(async () => []);
    expect(await chunkedDml([], emptyWrite)).to.deep.equal([]);
    expect(emptyWrite.called).to.equal(false);

    for (const length of [200, 201]) {
      const write = sinon
        .stub()
        .callsFake(async (chunk: number[]) => chunk.map((id) => ({ success: true, id: String(id), errors: [] })));
      // eslint-disable-next-line no-await-in-loop
      const results = await chunkedDml(
        Array.from({ length }, (_, index) => index),
        write
      );
      expect(write.args.map(([chunk]) => (chunk as number[]).length)).to.deep.equal(length === 200 ? [200] : [200, 1]);
      expect(results).to.have.length(length);
    }
  });

  it('writes sequential batches and keeps a failed row at its original index', async () => {
    const ids = Array.from({ length: 450 }, (_, index) => String(index));
    const failedIndex = 225;
    const beforeChunk = sinon.spy();
    const write = sinon
      .stub<[string[], { allOrNone: false }], Promise<SaveResult[]>>()
      .callsFake(async (chunk) =>
        chunk.map((id) =>
          id === ids[failedIndex]
            ? { success: false, errors: [{ message: 'Rejected' }] }
            : { success: true, id, errors: [] }
        )
      );

    const results = await chunkedDml(ids, write, beforeChunk);

    expect(write.args.map(([chunk]) => chunk.length)).to.deep.equal([200, 200, 50]);
    expect(write.alwaysCalledWith(sinon.match.array, { allOrNone: false })).to.equal(true);
    expect(beforeChunk.callCount).to.equal(3);
    expect(results[failedIndex]).to.deep.equal({ success: false, errors: [{ message: 'Rejected' }] });
    expect(results.map((result) => result.id)).to.deep.equal(
      ids.map((id, index) => (index === failedIndex ? undefined : id))
    );
  });

  it('checks cancellation after the first request settles and before the next write', async () => {
    const rows = Array.from({ length: 201 }, (_, index) => String(index));
    const controller = new AbortController();
    const write = sinon.spy(async (chunk: string[]) => {
      await Promise.resolve();
      controller.abort();
      return chunk.map((id) => ({ success: true, id, errors: [] }));
    });

    try {
      await chunkedDml(rows, write, () => controller.signal.throwIfAborted());
      expect.fail('Expected cancellation');
    } catch (error) {
      expect(error).to.have.property('cause', controller.signal.reason);
      expect(error).to.have.property('code', 'cancelled');
    }
    expect(write.callCount).to.equal(1);
  });

  const rows = Array.from({ length: 201 }, (_, index) => String(index));
  const succeed = (chunk: string[]): SaveResult[] => chunk.map((id) => ({ success: true, id, errors: [] }));
  const failingSecondChunk = (error: Error) =>
    sinon
      .stub<[string[], { allOrNone: false }], Promise<SaveResult[]>>()
      .onFirstCall()
      .callsFake(async (chunk) => succeed(chunk))
      .onSecondCall()
      .rejects(error);
  const rejection = async (promise: Promise<unknown>): Promise<unknown> =>
    promise.then(
      () => expect.fail('Expected rejection'),
      (error: unknown) => error
    );

  it('attaches completed results when a later write throws', async () => {
    const cause = new Error('socket hang up');
    const error = await rejection(chunkedDml(rows, failingSecondChunk(cause)));

    expect(error).to.be.instanceOf(WardenError);
    expect(error).to.include({ code: 'dml-failed', message: 'socket hang up', cause });
    expect((error as WardenError).data).to.deep.equal({ completedResults: succeed(rows.slice(0, 200)) });
  });

  it('keeps the code and data of a WardenError thrown by a later write', async () => {
    const cause = new WardenError('query-error', 'Rejected.', { detail: 'kept' });
    const error = await rejection(chunkedDml(rows, failingSecondChunk(cause)));

    expect(error).to.include({ code: 'query-error', message: 'Rejected.', cause });
    expect((error as WardenError).data).to.deep.equal({
      detail: 'kept',
      completedResults: succeed(rows.slice(0, 200)),
    });
  });

  it('rethrows unchanged when the first write throws', async () => {
    const cause = new Error('down');
    expect(await rejection(chunkedDml(rows, sinon.stub().rejects(cause)))).to.equal(cause);
  });

  const lifecycleResult = (): LifecycleUserResult => ({
    key: 'alice',
    status: 'unchanged',
    actions: [],
    skipped: [],
    warnings: [],
    errors: [],
  });

  it('records the completed rows of an interrupted assignment create on the user result', async () => {
    const result = lifecycleResult();
    const create = failingSecondChunk(new Error('down'));
    const conn = { sobject: () => ({ create }) } as never;

    await rejection(
      runAssignmentCreates({
        conn,
        sobject: 'PermissionSetAssignment',
        rows: rows.map((PermissionSetId) => ({ PermissionSetId })),
        items: rows.map((id) => ({ id })),
        actionKey: 'assignedPermissionSet',
        result,
      })
    );

    expect(result.status).to.equal('changed');
    expect(result.actions.map((action) => [action.key, action.count])).to.deep.equal([['assignedPermissionSet', 200]]);
    expect(result.errors).to.deep.equal([]);
  });

  it('records the completed rows of an interrupted record update on the user result', async () => {
    const result = lifecycleResult();
    const update = failingSecondChunk(new Error('down'));
    const conn = { sobject: () => ({ update }) } as never;

    await rejection(
      runRecordUpdate({
        conn,
        sobject: 'UserLogin',
        rows: rows.map((Id) => ({ Id })),
        actionKey: 'unfrozen',
        result,
      })
    );

    expect(result.status).to.equal('changed');
    expect(result.actions.map((action) => action.key)).to.deep.equal(['unfrozen']);
  });

  it('keeps the message of a structurally recognized WardenError', () => {
    const foreign = { name: 'WardenError', code: 'query-error', message: 'Rejected.', data: { detail: 'kept' } };

    const wrapped = withErrorData(foreign, { extra: true });

    expect(wrapped).to.include({ code: 'query-error', message: 'Rejected.', cause: foreign });
    expect(wrapped.data).to.deep.equal({ detail: 'kept', extra: true });
  });
});

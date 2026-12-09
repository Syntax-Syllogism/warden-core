import { expect } from 'chai';
import sinon from 'sinon';
import { chunkedDml } from '../../src/shared/dml.js';
import type { SaveResult } from '../../src/shared/sfUtils.js';

describe('chunked DML', () => {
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
});

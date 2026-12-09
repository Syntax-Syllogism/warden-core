import { expect } from 'chai';
import sinon from 'sinon';
import {
  applySavedPlan,
  executeBulkUserSaves,
  loadFrozenLoginIdsByUser,
  planDryRunResult,
} from '../../src/provisioning/userSave.js';
import type { ResolvedRefs } from '../../src/provisioning/assignmentPlan.js';
import type { UserPlan } from '../../src/provisioning/userPlan.js';

const refs: ResolvedRefs = {
  profilesByRef: new Map(),
  rolesByRef: new Map(),
  permissionSetIdsByRef: new Map([['Perm', '0PS000000000001']]),
  permissionSetGroupIdsByRef: new Map(),
  publicGroupIdsByRef: new Map(),
  queueIdsByRef: new Map(),
  warnings: [],
};

const makePlan = (persona: UserPlan['effectivePersona'] = { permissionSets: ['Perm'] }): UserPlan => ({
  planId: '0:alice:admin',
  order: 0,
  key: 'alice',
  personas: ['admin'],
  effectivePersona: persona,
  matchedBy: null,
  matchValue: null,
  target: { LastName: 'Alice' },
  actions: ['created'],
  errors: [],
});

describe('provisioning userSave', () => {
  it('loads unique users in 100-ID batches and keeps only frozen logins', async () => {
    const ids = Array.from({ length: 101 }, (_, index) => `user${index}`);
    const query = sinon.stub();
    query.onFirstCall().resolves({
      records: [
        { Id: 'frozen', UserId: ids[0], IsFrozen: true },
        { Id: 'active', UserId: ids[0], IsFrozen: false },
      ],
    });
    query.onSecondCall().resolves({ records: [{ Id: 'last', UserId: ids[100], IsFrozen: true }] });

    const frozen = await loadFrozenLoginIdsByUser({ query } as never, [...ids, ids[0], undefined]);

    expect(query.callCount).to.equal(2);
    expect(query.firstCall.args[0]).to.contain("FROM UserLogin WHERE UserId IN ('user0','user1'");
    expect(query.secondCall.args[0]).to.contain("FROM UserLogin WHERE UserId IN ('user100')");
    expect([...frozen]).to.deep.equal([
      ['user0', ['frozen']],
      ['user100', ['last']],
    ]);
  });

  it('creates 250 users in two requests and associates each save with its plan', async () => {
    const plans = Array.from({ length: 250 }, (_, order) => ({
      ...makePlan(),
      order,
      target: { LastName: `User ${order}` },
    }));
    const create = sinon.spy(async (rows: Array<{ LastName: string }>) =>
      rows.map(({ LastName }) => ({ id: LastName, success: true, errors: [] }))
    );
    const conn = { sobject: sinon.stub().withArgs('User').returns({ create }) } as never;

    const outcomes = await executeBulkUserSaves(conn, plans);

    expect(create.args.map(([rows]) => rows.length)).to.deep.equal([200, 50]);
    expect(outcomes).to.deep.equal(
      plans.map((plan) => ({ plan, id: plan.target.LastName, success: true, errors: [] }))
    );
  });

  it('plans assignment actions during a dry run without DML', async () => {
    const query = sinon.stub().resolves({ records: [] });
    const conn = { query, sobject: sinon.stub() } as never;
    const result = await planDryRunResult({ conn, plan: makePlan(), refs });

    expect(result.status).to.equal('planned');
    expect(result.actions).to.include('wouldAssignPermissionSet');
    expect((conn as { sobject: sinon.SinonStub }).sobject.called).to.equal(false);
  });

  it('unfreezes a saved user before applying assignments', async () => {
    const query = sinon
      .stub()
      .callsFake(async (soql: string) =>
        soql.includes('FROM UserLogin') ? { records: [{ Id: '0LL000000000001' }] } : { records: [] }
      );
    const update = sinon.stub().resolves({ success: true, id: '0LL000000000001', errors: [] });
    const conn = { query, sobject: sinon.stub().withArgs('UserLogin').returns({ update }) } as never;
    const plan = makePlan({});

    const result = await applySavedPlan({
      conn,
      outcome: { plan, success: true, id: '005000000000001', errors: [] },
      refs,
      message: () => 'missing save id',
    });

    expect(result.status).to.equal('created');
    expect(result.actions).to.include('unfrozen');
    expect(update.calledWith([{ Id: '0LL000000000001', IsFrozen: false }], { allOrNone: false })).to.equal(true);
  });

  it('keeps partial assignment DML failures on the result', async () => {
    const query = sinon.stub().resolves({ records: [] });
    const create = sinon.stub().resolves({
      success: false,
      errors: [{ statusCode: 'INVALID', message: 'assignment rejected' }],
    });
    const conn = {
      query,
      sobject: sinon.stub().withArgs('PermissionSetAssignment').returns({ create }),
    } as never;
    const plan = makePlan();

    const result = await applySavedPlan({
      conn,
      outcome: { plan, success: true, id: '005000000000001', errors: [] },
      refs,
      message: () => 'missing save id',
    });

    expect(result.status).to.equal('failed');
    expect(result.errors).to.deep.equal(['INVALID: assignment rejected']);
  });
});

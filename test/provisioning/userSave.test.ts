import { expect } from 'chai';
import sinon from 'sinon';
import {
  applySavedPlan,
  executeBulkUserSaves,
  loadFrozenLoginIdsByUser,
  planDryRunResult,
  planDryRunResults,
  USER_PROCESS_CONCURRENCY,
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
  const existingPlans = (count: number): UserPlan[] =>
    Array.from({ length: count }, (_, order) => ({
      ...makePlan({ permissionSets: ['Perm'] }),
      planId: `${order}:user:admin`,
      order,
      key: `user${order}`,
      existing: { Id: `user${order}` },
      actions: ['updated'],
    }));

  it('previews existing users from assignment state loaded once in 100-ID batches', async () => {
    const plans = existingPlans(101);
    const query = sinon.spy(async (soql: string) => ({
      records: soql.includes("FROM PermissionSetAssignment WHERE AssigneeId IN ('user0',")
        ? [{ Id: 'assigned', AssigneeId: 'user0', PermissionSetId: '0PS000000000001' }]
        : [],
    }));

    const results = await planDryRunResults({ query } as never, plans, refs);

    const queries = query.args.map(([soql]) => soql);
    for (const sobject of ['UserLogin', 'PermissionSetAssignment', 'GroupMember']) {
      expect(queries.filter((soql) => soql.includes(`FROM ${sobject} `))).to.have.length(2);
    }
    expect(queries).to.have.length(6);
    expect(results.map(({ key }) => key)).to.deep.equal(plans.map(({ key }) => key));
    expect(results[0].actions).to.deep.equal(['updated']);
    expect(results[1].actions).to.deep.equal(['updated', 'wouldAssignPermissionSet']);
  });

  it('previews no more than the shared concurrency limit of users at once', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const plans = existingPlans(USER_PROCESS_CONCURRENCY * 2 + 5);
    for (const plan of plans) {
      // A preview reads relatedPlans first and key last, when it builds the result.
      const { key } = plan;
      Object.defineProperty(plan, 'relatedPlans', {
        get: () => {
          maxInFlight = Math.max(maxInFlight, ++inFlight);
          return undefined;
        },
      });
      Object.defineProperty(plan, 'key', {
        get: () => {
          inFlight -= 1;
          return key;
        },
      });
    }

    await planDryRunResults({ query: async () => ({ records: [] }) } as never, plans, refs);

    expect(maxInFlight).to.equal(USER_PROCESS_CONCURRENCY);
  });

  it('queries again for a second saved row of the same user', async () => {
    const query = sinon.stub().resolves({ records: [] });
    const create = sinon.stub().resolves([{ id: 'assigned', success: true }]);
    const conn = { query, sobject: sinon.stub().returns({ create }) } as never;
    const assignmentRowsByUser = new Map([['user0', { assignments: [], memberships: [] }]]);
    const plan = existingPlans(1)[0];
    const outcome = { plan, success: true, id: 'user0', errors: [] };
    const frozenLoginIdsByUser = new Map<string, string[]>([['user0', []]]);

    await applySavedPlan({ conn, outcome, refs, assignmentRowsByUser, frozenLoginIdsByUser });
    expect(query.called).to.equal(false);
    await applySavedPlan({ conn, outcome, refs, assignmentRowsByUser, frozenLoginIdsByUser });

    const queries = query.args.map(([soql]) => soql as string);
    expect(queries.some((soql) => soql.includes('FROM PermissionSetAssignment '))).to.equal(true);
  });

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

  const numberedPlans = (count: number): UserPlan[] =>
    Array.from({ length: count }, (_, order) => ({ ...makePlan(), order, target: { LastName: `User ${order}` } }));
  const created = async (rows: Array<{ LastName: string }>) =>
    rows.map(({ LastName }) => ({ id: LastName, success: true, errors: [] }));

  it('keeps completed creates and reports the rest as unattempted when cancelled between batches', async () => {
    const plans = numberedPlans(250);
    const controller = new AbortController();
    const create = sinon.spy(async (rows: Array<{ LastName: string }>) => {
      controller.abort();
      return created(rows);
    });
    const conn = { sobject: sinon.stub().returns({ create }) } as never;

    const outcomes = await executeBulkUserSaves(conn, plans, () => controller.signal.throwIfAborted());

    expect(create.callCount).to.equal(1);
    expect(outcomes).to.have.length(250);
    expect(outcomes.slice(0, 200).map(({ id }) => id)).to.deep.equal(
      plans.slice(0, 200).map((plan) => plan.target.LastName)
    );
    expect(outcomes.slice(0, 200).every(({ success }) => success)).to.equal(true);
    for (const outcome of outcomes.slice(200)) {
      expect(outcome).to.include({ success: false });
      expect(outcome.errors).to.deep.equal(['Operation cancelled.']);
      expect(outcome.interruption).to.include({ code: 'cancelled' });
    }
  });

  it('keeps completed creates when the update request throws', async () => {
    const plans = numberedPlans(2);
    plans[1].existing = { Id: '005existing' };
    const update = sinon.stub().rejects(new Error('socket hang up'));
    const conn = { sobject: sinon.stub().returns({ create: created, update }) } as never;

    const outcomes = await executeBulkUserSaves(conn, plans);

    expect(outcomes.map(({ success }) => success)).to.deep.equal([true, false]);
    expect(outcomes[1].errors).to.deep.equal(['socket hang up']);
  });

  it('rethrows unchanged when nothing was saved', async () => {
    const cause = new Error('down');
    const conn = { sobject: sinon.stub().returns({ create: sinon.stub().rejects(cause) }) } as never;

    const error = await executeBulkUserSaves(conn, numberedPlans(1)).then(
      () => undefined,
      (thrown: unknown) => thrown
    );

    expect(error).to.equal(cause);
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

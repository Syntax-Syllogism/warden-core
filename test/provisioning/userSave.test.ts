import { expect } from 'chai';
import sinon from 'sinon';
import {
  applySavedPlan,
  executeBulkUserSaves,
  interruptedResult,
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
    expect('grants' in result).to.equal(false);
  });

  it('records applied grants of all four types with labels, refs, and assignment IDs', async () => {
    const richRefs: ResolvedRefs = {
      profilesByRef: new Map(),
      rolesByRef: new Map(),
      permissionSetIdsByRef: new Map([
        ['PS_Api', '0PS000000000001'],
        ['0PS000000000001', '0PS000000000001'],
      ]),
      permissionSetGroupIdsByRef: new Map([
        ['PSG_Dev', '0PG000000000001'],
        ['0PG000000000001', '0PG000000000001'],
      ]),
      publicGroupIdsByRef: new Map([['Pub_Group', '00G000000000001']]),
      queueIdsByRef: new Map([['Support_Queue', '00G000000000002']]),
      labels: {
        '0PS000000000001': { id: '0PS000000000001', apiName: 'PS_Api', label: 'Permission One', type: 'PermissionSet' },
        '0PG000000000001': { id: '0PG000000000001', apiName: 'PSG_Dev', type: 'PermissionSetGroup' },
        '00G000000000001': { id: '00G000000000001', apiName: 'Pub_Group', label: 'Public One', type: 'PublicGroup' },
      },
      warnings: [],
    };
    const psaCreate = sinon
      .stub()
      .callsFake(async (rows: Array<Record<string, string>>) =>
        rows.map((row) =>
          row.PermissionSetId
            ? { success: true, id: '0PaPS1', errors: [] }
            : { success: true, id: '0PaPSG1', errors: [] }
        )
      );
    const gmCreate = sinon
      .stub()
      .callsFake(async (rows: Array<Record<string, string>>) =>
        rows.map((row) =>
          row.GroupId === '00G000000000001'
            ? { success: true, id: '011PG1', errors: [] }
            : { success: true, id: '', errors: [] }
        )
      );
    const conn = {
      query: sinon.stub().resolves({ records: [] }),
      sobject: sinon.stub().callsFake((name: string) => ({
        create: name === 'PermissionSetAssignment' ? psaCreate : gmCreate,
      })),
    } as never;
    const plan = makePlan({
      permissionSets: ['PS_Api'],
      permissionSetGroups: ['PSG_Dev'],
      publicGroups: ['Pub_Group'],
      queues: ['Support_Queue'],
    });

    const result = await applySavedPlan({
      conn,
      outcome: { plan, success: true, id: '005000000000001', errors: [] },
      refs: richRefs,
    });

    expect(result.status).to.equal('created');
    expect(result.grants).to.deep.equal([
      {
        type: 'Permission Set',
        targetId: '0PS000000000001',
        apiName: 'PS_Api',
        label: 'Permission One',
        refs: ['PS_Api', '0PS000000000001'],
        assignmentId: '0PaPS1',
      },
      {
        type: 'Permission Set Group',
        targetId: '0PG000000000001',
        apiName: 'PSG_Dev',
        label: 'PSG_Dev',
        refs: ['PSG_Dev', '0PG000000000001'],
        assignmentId: '0PaPSG1',
      },
      {
        type: 'Public Group',
        targetId: '00G000000000001',
        apiName: 'Pub_Group',
        label: 'Public One',
        refs: ['Pub_Group'],
        assignmentId: '011PG1',
      },
      {
        type: 'Queue',
        targetId: '00G000000000002',
        refs: ['Support_Queue'],
      },
    ]);
  });

  it('omits grants on dry-run results and does not record failed rows inside a chunk', async () => {
    const chunkRefs: ResolvedRefs = {
      profilesByRef: new Map(),
      rolesByRef: new Map(),
      permissionSetIdsByRef: new Map([
        ['PS1', '0PS000000000001'],
        ['PS2', '0PS000000000002'],
        ['PS3', '0PS000000000003'],
      ]),
      permissionSetGroupIdsByRef: new Map(),
      publicGroupIdsByRef: new Map(),
      queueIdsByRef: new Map(),
      warnings: [],
    };
    const dryConn = { query: sinon.stub().resolves({ records: [] }), sobject: sinon.stub() } as never;
    const dryResult = await planDryRunResult({
      conn: dryConn,
      plan: makePlan({ permissionSets: ['PS1', 'PS2', 'PS3'] }),
      refs: chunkRefs,
    });
    expect('grants' in dryResult).to.equal(false);

    const create = sinon.stub().resolves([
      { success: true, id: '0Pa1', errors: [] },
      { success: false, errors: [{ statusCode: 'FIELD_INTEGRITY_EXCEPTION', message: 'bad ps' }] },
      { success: true, id: '0Pa3', errors: [] },
    ]);
    const liveConn = {
      query: sinon.stub().resolves({ records: [] }),
      sobject: sinon.stub().withArgs('PermissionSetAssignment').returns({ create }),
    } as never;
    const liveResult = await applySavedPlan({
      conn: liveConn,
      outcome: { plan: makePlan({ permissionSets: ['PS1', 'PS2', 'PS3'] }), success: true, id: '0051', errors: [] },
      refs: chunkRefs,
    });

    expect(liveResult.status).to.equal('failed');
    expect(liveResult.grants).to.deep.equal([
      { type: 'Permission Set', targetId: '0PS000000000001', refs: ['PS1'], assignmentId: '0Pa1' },
      { type: 'Permission Set', targetId: '0PS000000000003', refs: ['PS3'], assignmentId: '0Pa3' },
    ]);
  });

  it('records grants from completed creates when assignment DML is interrupted', async () => {
    const psEntries: Array<[string, string]> = Array.from({ length: 201 }, (_, index) => [
      `PS_${index}`,
      `0PS${String(index).padStart(12, '0')}`,
    ]);
    const manyRefs: ResolvedRefs = {
      profilesByRef: new Map(),
      rolesByRef: new Map(),
      permissionSetIdsByRef: new Map(psEntries),
      permissionSetGroupIdsByRef: new Map(),
      publicGroupIdsByRef: new Map(),
      queueIdsByRef: new Map(),
      warnings: [],
    };
    const cause = new Error('socket hang up');
    const create = sinon
      .stub()
      .onFirstCall()
      .callsFake(async (rows: Array<Record<string, string>>) =>
        rows.map((_, index) => ({
          success: index !== 1,
          ...(index !== 1 ? { id: `0Pa${index}` } : {}),
          errors: index === 1 ? [{ message: 'Rejected' }] : [],
        }))
      )
      .onSecondCall()
      .rejects(cause);
    const conn = {
      query: sinon.stub().resolves({ records: [] }),
      sobject: sinon.stub().withArgs('PermissionSetAssignment').returns({ create }),
    } as never;
    const plan = makePlan({ permissionSets: psEntries.map(([ref]) => ref) });
    const outcome = { plan, success: true, id: '005000000000001', errors: [] };

    const thrown = await applySavedPlan({ conn, outcome, refs: manyRefs }).then(
      () => undefined,
      (error: unknown) => error
    );

    expect(thrown).to.not.equal(undefined);
    const partial = interruptedResult(outcome, thrown);
    expect(partial.status).to.equal('failed');
    expect(partial.grants).to.have.length(199);
    expect(partial.grants?.[0]).to.deep.equal({
      type: 'Permission Set',
      targetId: psEntries[0][1],
      refs: ['PS_0'],
      assignmentId: '0Pa0',
    });
    expect(partial.grants?.some((grant) => grant.targetId === psEntries[1][1])).to.equal(false);
    expect(partial.grants?.some((grant) => grant.targetId === psEntries[200][1])).to.equal(false);
  });

  it('produces no grants for removals in sync mode', async () => {
    const syncRefs: ResolvedRefs = {
      profilesByRef: new Map(),
      rolesByRef: new Map(),
      permissionSetIdsByRef: new Map([['PS_Extra', '0PS000000000099']]),
      permissionSetGroupIdsByRef: new Map([['PSG_Extra', '0PG000000000099']]),
      publicGroupIdsByRef: new Map([['PG_Extra', '00G000000000099']]),
      queueIdsByRef: new Map([['Q_Extra', '00G000000000098']]),
      warnings: [],
    };
    const remove = sinon
      .stub()
      .callsFake(async (ids: string[]) => ids.map((id) => ({ success: true, id, errors: [] })));
    const conn = {
      query: sinon.stub().callsFake(async (soql: string) => {
        if (soql.includes('FROM PermissionSetAssignment')) {
          return {
            records: [
              { Id: '0PaRem1', AssigneeId: '0051', PermissionSetId: '0PS000000000099' },
              { Id: '0PaRem2', AssigneeId: '0051', PermissionSetGroupId: '0PG000000000099' },
            ],
          };
        }
        if (soql.includes('FROM GroupMember')) {
          return {
            records: [
              { Id: '011Rem1', UserOrGroupId: '0051', GroupId: '00G000000000099', Group: { Type: 'Regular' } },
              { Id: '011Rem2', UserOrGroupId: '0051', GroupId: '00G000000000098', Group: { Type: 'Queue' } },
            ],
          };
        }
        return { records: [] };
      }),
      sobject: sinon.stub().returns({ delete: remove }),
    } as never;
    const plan = makePlan({
      permissionSetMode: 'sync',
      permissionSetGroupMode: 'sync',
      publicGroupMode: 'sync',
      queueMode: 'sync',
    });

    const result = await applySavedPlan({
      conn,
      outcome: { plan, success: true, id: '0051', errors: [] },
      refs: syncRefs,
    });

    expect(result.status).to.equal('created');
    expect(result.actions).to.include.members([
      'removedPermissionSet',
      'removedPermissionSetGroup',
      'removedPublicGroupMember',
      'removedQueueMember',
    ]);
    expect('grants' in result).to.equal(false);
  });

  it('clears prior grants when applySavedPlan is called again on the same plan', async () => {
    const query = sinon.stub().resolves({ records: [] });
    const create = sinon.stub().resolves([{ id: '0Pa1', success: true, errors: [] }]);
    const conn = { query, sobject: sinon.stub().returns({ create }) } as never;
    const assignmentRowsByUser = new Map([['user0', { assignments: [], memberships: [] }]]);
    const plan = existingPlans(1)[0];
    const outcome = { plan, success: true, id: 'user0', errors: [] };
    const frozenLoginIdsByUser = new Map<string, string[]>([['user0', []]]);

    const first = await applySavedPlan({ conn, outcome, refs, assignmentRowsByUser, frozenLoginIdsByUser });
    query.callsFake(async (soql: string) =>
      soql.includes('FROM PermissionSetAssignment')
        ? { records: [{ Id: '0Pa1', AssigneeId: 'user0', PermissionSetId: '0PS000000000001' }] }
        : { records: [] }
    );
    const second = await applySavedPlan({ conn, outcome, refs, assignmentRowsByUser, frozenLoginIdsByUser });

    expect(first.grants).to.deep.equal([
      { type: 'Permission Set', targetId: '0PS000000000001', refs: ['Perm'], assignmentId: '0Pa1' },
    ]);
    expect('grants' in second).to.equal(false);
  });
});

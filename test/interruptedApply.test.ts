/* eslint-disable camelcase -- Salesforce API names in fixtures. */
import { expect } from 'chai';
import sinon from 'sinon';
import {
  freeze,
  provision,
  ProvisionUserUseCase,
  restore,
  strip,
  unfreeze,
  type FreezePlan,
  type LifecycleResult,
  type ProvisionPlan,
  type ProvisionResult,
  type RestorePlan,
  type StripPlan,
} from '../src/index.js';
import { WardenError } from '../src/errors.js';

const ids = (count: number, prefix: string): string[] =>
  Array.from({ length: count }, (_, index) => `${prefix}${index}`);
const saved = (rows: unknown[], prefix: string) =>
  rows.map((_, index) => ({ success: true, id: `${prefix}${index}`, errors: [] }));
const deleted = async (rows: string[]) => rows.map((id) => ({ success: true, id, errors: [] }));
const rejection = (promise: Promise<unknown>): Promise<WardenError> =>
  promise.then(
    () => expect.fail('Expected a rejection.'),
    (error: unknown) => error as WardenError
  );

const field = (name: string) => ({ name, createable: true, updateable: true, filterable: true, externalId: true });
const userFields = ['Username', 'Email', 'LastName', 'ContactId'].map(field);

/** A cleanup-on-failure plan creating `count` users, each with a before-phase Contact the User links to. */
const linkedContactPlan = async (count: number): Promise<ProvisionPlan> => {
  const conn = {
    describe: sinon.stub().resolves({ fields: userFields }),
    query: sinon.stub().callsFake(async (soql: string) => ({
      records: soql.includes('FROM User WHERE') ? [{ Id: '005user', Username: 'a@example.test', IsActive: true }] : [],
    })),
  };
  const plan = await provision.plan(conn as never, {
    usersDoc: { users: [{ Username: 'a@example.test', match: 'Username', personas: [] }] },
    fuzzyUsername: false,
    cleanupOnFailure: true,
  });
  const [template] = plan.plans;
  delete template.existing;
  plan.plans = Array.from({ length: count }, (_, order) => ({
    ...structuredClone(template),
    planId: `plan${order}`,
    order,
    relatedPlans: [
      {
        relationship: 'contact',
        phase: 'before' as const,
        sobject: 'Contact',
        matchField: 'External_Id__c',
        fields: { External_Id__c: `user${order}` },
        pendingUserIdFields: [],
        mode: 'sync' as const,
        status: 'planned' as const,
        errors: [],
        linkUser: { userField: 'ContactId', fromRelatedField: 'Id' },
      },
    ],
  }));
  return plan;
};

const contactConnection = (createContacts: sinon.SinonStub, createUsers: sinon.SinonStub) => {
  const deleteContacts = sinon.spy(deleted);
  const sobject = sinon
    .stub()
    .callsFake((name: string) =>
      name === 'Contact' ? { create: createContacts, delete: deleteContacts } : { create: createUsers }
    );
  return { conn: { sobject } as never, deleteContacts };
};

const contactWriter = (onCall: () => void = (): void => undefined) => {
  let next = 0;
  return sinon.stub().callsFake(async (rows: unknown[]) => {
    onCall();
    return rows.map(() => ({ success: true, id: `003${next++}`, errors: [] }));
  });
};

describe('interrupted provisioning', () => {
  it('cleans up and reports the Contacts written before a cancellation between their batches', async () => {
    const plan = await linkedContactPlan(201);
    const controller = new AbortController();
    const createContacts = contactWriter(() => controller.abort());
    const createUsers = sinon.stub();
    const { conn, deleteContacts } = contactConnection(createContacts, createUsers);

    const error = await rejection(provision.apply(conn, plan, { signal: controller.signal }));

    expect(error.code).to.equal('cancelled');
    expect(createContacts.callCount).to.equal(1);
    expect(createUsers.called).to.equal(false);
    expect(deleteContacts.calledOnce).to.equal(true);
    expect(deleteContacts.firstCall.args[0]).to.have.length(200);
    const { partialResult } = error.data as { partialResult: ProvisionResult };
    expect(partialResult.users).to.have.length(201);
    expect(partialResult.summary.failed).to.equal(201);
    expect(partialResult.users[0].relatedRecords?.map((record) => record.action)).to.deep.equal(['created', 'deleted']);
    expect(partialResult.users[200].relatedRecords?.map((record) => record.action)).to.deep.equal(['skipped']);
  });

  it('cleans up and reports after a cancellation immediately before the User create', async () => {
    const plan = await linkedContactPlan(1);
    const controller = new AbortController();
    const createUsers = sinon.stub();
    const { conn, deleteContacts } = contactConnection(
      contactWriter(() => controller.abort()),
      createUsers
    );

    const error = await rejection(provision.apply(conn, plan, { signal: controller.signal }));

    expect(error.code).to.equal('cancelled');
    expect(createUsers.called).to.equal(false);
    expect(deleteContacts.calledOnceWith(['0030'])).to.equal(true);
    const { partialResult } = error.data as { partialResult: ProvisionResult };
    expect(partialResult.users[0].errors).to.deep.equal(['Operation cancelled.']);
    expect(partialResult.users[0].relatedRecords?.map((record) => record.action)).to.deep.equal(['created', 'deleted']);
  });

  it('keeps linkable Contacts and reports when the first User request throws', async () => {
    const plan = await linkedContactPlan(201);
    const cause = new Error('socket hang up');
    const { conn, deleteContacts } = contactConnection(contactWriter(), sinon.stub().rejects(cause));

    const error = await rejection(provision.apply(conn, plan));

    expect(error).to.include({ code: 'dml-failed', cause });
    // Rows 0-199 may have been saved; only row 200 was never sent.
    expect(deleteContacts.calledOnceWith(['003200'])).to.equal(true);
    const { partialResult } = error.data as { partialResult: ProvisionResult };
    expect(partialResult.users).to.have.length(201);
    expect(partialResult.users[0].errors).to.deep.equal(['socket hang up']);
  });

  const cancelled = () => new WardenError('cancelled', 'Operation cancelled.');

  it('keeps linkable Contacts when the first User request is cancelled after it was sent', async () => {
    const plan = await linkedContactPlan(201);
    const cause = cancelled();
    const { conn, deleteContacts } = contactConnection(contactWriter(), sinon.stub().rejects(cause));

    const error = await rejection(provision.apply(conn, plan));

    expect(error).to.include({ code: 'cancelled', cause });
    expect(deleteContacts.calledOnceWith(['003200'])).to.equal(true);
    const { partialResult } = error.data as { partialResult: ProvisionResult };
    expect(partialResult.users).to.have.length(201);
  });

  it('keeps linkable Contacts when a later User request is cancelled after it was sent', async () => {
    const plan = await linkedContactPlan(401);
    const createUsers = sinon
      .stub()
      .onFirstCall()
      .callsFake(async (rows: unknown[]) => saved(rows, '005'))
      .onSecondCall()
      .rejects(cancelled());
    const { conn, deleteContacts } = contactConnection(contactWriter(), createUsers);

    const error = await rejection(provision.apply(conn, plan));

    expect(error.code).to.equal('cancelled');
    // Rows 0-199 were saved and rows 200-399 may have been; only row 400 was never sent.
    expect(deleteContacts.calledOnceWith(['003400'])).to.equal(true);
    const { partialResult } = error.data as { partialResult: ProvisionResult };
    expect(partialResult.users).to.have.length(401);
  });

  /** A plan unfreezing two logins, one of which is rejected, then assigning a permission set. */
  const mixedUnfreeze = async (onUnfreeze: () => void, assign: sinon.SinonStub) => {
    const sobjects: Record<string, unknown> = {
      User: { update: async (rows: unknown[]) => rows.map(() => ({ success: true, id: '005user', errors: [] })) },
      UserLogin: {
        update: async () => {
          onUnfreeze();
          return [
            { success: false, errors: [{ message: 'Locked' }] },
            { success: true, id: '0LL1', errors: [] },
          ];
        },
      },
      PermissionSetAssignment: { create: assign },
    };
    const conn = {
      describe: sinon.stub().resolves({ fields: userFields }),
      query: sinon.stub().callsFake(async (soql: string) => {
        if (soql.includes('FROM User WHERE'))
          return { records: [{ Id: '005user', Username: 'a@example.test', IsActive: true }] };
        if (soql.includes('FROM UserLogin'))
          return { records: ['0LL0', '0LL1'].map((Id) => ({ Id, UserId: '005user', IsFrozen: true })) };
        return { records: [] };
      }),
      sobject: sinon.stub().callsFake((name: string) => sobjects[name]),
    } as never;
    const plan = await provision.plan(conn, {
      usersDoc: { users: [{ Username: 'a@example.test', match: 'Username', personas: [] }] },
      fuzzyUsername: false,
    });
    plan.plans[0].effectivePersona = { permissionSets: ['Perm'] };
    plan.refs.permissionSetIdsByRef = { Perm: '0PS000000000001' };
    return { conn, plan };
  };

  it('reports the confirmed unfreeze when a later assignment write throws', async () => {
    const assign = sinon.stub().rejects(new Error('socket hang up'));
    const { conn, plan } = await mixedUnfreeze(() => undefined, assign);

    const error = await rejection(provision.apply(conn, plan));

    const { partialResult } = error.data as { partialResult: ProvisionResult };
    expect(partialResult.users[0].actions).to.include('unfrozen');
    expect(partialResult.users[0].errors[0]).to.contain('Locked');
    expect(partialResult.users[0].errors[1]).to.equal('socket hang up');
  });

  it('reports the confirmed unfreeze when cancelled before the assignment write', async () => {
    const controller = new AbortController();
    const assign = sinon.stub();
    const { conn, plan } = await mixedUnfreeze(() => controller.abort(), assign);

    const error = await rejection(provision.apply(conn, plan, { signal: controller.signal }));

    expect(error.code).to.equal('cancelled');
    expect(assign.called).to.equal(false);
    const { partialResult } = error.data as { partialResult: ProvisionResult };
    expect(partialResult.users[0].actions).to.include('unfrozen');
  });

  const assigned = async () => [{ success: true, id: '0Pa1', errors: [] }];
  const unfrozenActions = async (promise: Promise<unknown>): Promise<string[]> => {
    const error = await rejection(promise);
    expect(error.code).to.equal('cancelled');
    const { partialResult } = error.data as { partialResult: ProvisionResult };
    return partialResult.users[0].actions.filter((action) => action === 'unfrozen');
  };

  it('reports the confirmed unfreeze when cancelled during the final assignment write', async () => {
    const controller = new AbortController();
    const assign = sinon.stub().callsFake(async () => {
      controller.abort();
      return assigned();
    });
    const { conn, plan } = await mixedUnfreeze(() => undefined, assign);

    const actions = await unfrozenActions(provision.apply(conn, plan, { signal: controller.signal }));

    expect(actions).to.deep.equal(['unfrozen']);
  });

  it('reports the confirmed unfreeze when cancelled during a login write with no assignment work', async () => {
    const controller = new AbortController();
    const assign = sinon.stub();
    const { conn, plan } = await mixedUnfreeze(() => controller.abort(), assign);
    plan.plans[0].effectivePersona = {};

    const actions = await unfrozenActions(provision.apply(conn, plan, { signal: controller.signal }));

    expect(actions).to.deep.equal(['unfrozen']);
    expect(assign.called).to.equal(false);
  });

  it('reports the confirmed unfreeze when cancelled during cleanup', async () => {
    const controller = new AbortController();
    const { conn, plan } = await mixedUnfreeze(() => undefined, sinon.stub().callsFake(assigned));
    const remove = sinon.spy(async (rows: string[]) => {
      controller.abort();
      return deleted(rows);
    });
    const { sobject } = conn as unknown as { sobject: sinon.SinonStub };
    sobject.withArgs('Employee__c').returns({ create: async (rows: unknown[]) => saved(rows, 'a00'), delete: remove });
    plan.cleanupOnFailure = true;
    plan.plans[0].relatedPlans = [
      {
        relationship: 'employee',
        phase: 'after',
        sobject: 'Employee__c',
        matchField: 'External_Id__c',
        fields: { External_Id__c: 'user' },
        pendingUserIdFields: [],
        mode: 'sync',
        status: 'planned',
        errors: [],
      },
    ];

    const actions = await unfrozenActions(provision.apply(conn, plan, { signal: controller.signal }));

    expect(remove.calledOnce).to.equal(true);
    expect(actions).to.deep.equal(['unfrozen']);
  });

  it('does not report a partial unfreeze as unfrozen when the run finishes', async () => {
    const { conn, plan } = await mixedUnfreeze(() => undefined, sinon.stub().callsFake(assigned));

    const result = await provision.apply(conn, plan);

    expect(result.users[0].status).to.equal('failed');
    expect(result.users[0].actions).to.not.include('unfrozen');
  });

  it('passes a first User request failure through when nothing else was written', async () => {
    const plan = await linkedContactPlan(1);
    delete plan.plans[0].relatedPlans;
    const cause = new Error('socket hang up');
    const { conn } = contactConnection(sinon.stub(), sinon.stub().rejects(cause));

    expect(await rejection(provision.apply(conn, plan))).to.equal(cause);
  });

  it('records confirmed unfreezes and row errors when a later UserLogin batch throws', async () => {
    const logins = ids(201, '0LL').map((Id) => ({ Id, UserId: '005user', IsFrozen: true }));
    const conn = {
      describe: sinon.stub().resolves({ fields: userFields }),
      query: sinon.stub().callsFake(async (soql: string) => {
        if (soql.includes('FROM User WHERE'))
          return { records: [{ Id: '005user', Username: 'a@example.test', IsActive: true }] };
        return { records: soql.includes('FROM UserLogin') ? logins : [] };
      }),
      sobject: sinon.stub(),
    };
    const plan = await provision.plan(conn as never, {
      usersDoc: { users: [{ Username: 'a@example.test', match: 'Username', personas: [] }] },
      fuzzyUsername: false,
    });
    const unfreezeLogins = sinon
      .stub()
      .onFirstCall()
      .callsFake(async (rows: unknown[]) => [
        { success: false, errors: [{ message: 'Locked' }] },
        ...saved(rows.slice(1), '0LL'),
      ])
      .onSecondCall()
      .rejects(new Error('socket hang up'));
    conn.sobject
      .withArgs('User')
      .returns({ update: async (rows: unknown[]) => rows.map(() => ({ success: true, id: '005user', errors: [] })) });
    conn.sobject.withArgs('UserLogin').returns({ update: unfreezeLogins });

    const error = await rejection(provision.apply(conn as never, plan));

    const { partialResult } = error.data as { partialResult: ProvisionResult };
    expect(partialResult.users[0].actions).to.include('unfrozen');
    expect(partialResult.users[0].errors).to.have.length(2);
    expect(partialResult.users[0].errors[0]).to.contain('Locked');
    expect(partialResult.users[0].errors[1]).to.equal('socket hang up');
  });

  it('keeps completed users and cleans up when a legacy post-save write throws', async () => {
    const usernames = ['a@example.test', 'b@example.test'];
    const relatedRecords = (name: string) => ({
      create: sinon.stub().callsFake(async (rows: unknown[]) => saved(rows, name)),
      delete: sinon.spy(deleted),
    });
    const contact = relatedRecords('003-');
    const employee = relatedRecords('a00-');
    const cause = new Error('socket hang up');
    const unfreezeLogin = sinon.stub().callsFake(async (rows: Array<{ Id: string }>) => {
      if (rows[0].Id === '0LL1') throw cause;
      // Settles after the other user's rejection.
      await new Promise((resolve) => {
        setTimeout(resolve, 5);
      });
      return saved(rows, '0LL');
    });
    const sobjects: Record<string, unknown> = {
      Contact: contact,
      Employee__c: employee,
      User: { update: async (rows: Array<{ Id: string }>) => rows.map(({ Id }) => ({ success: true, id: Id })) },
      UserLogin: { update: unfreezeLogin },
    };
    const conn = {
      instanceUrl: 'https://example.my.salesforce.com',
      describe: sinon.stub().callsFake(async (name: string) => ({
        queryable: true,
        fields: name === 'User' ? userFields : ['Id', 'External_Id__c', 'User__c'].map(field),
      })),
      query: sinon.stub().callsFake(async (soql: string) => {
        if (soql.includes('FROM User WHERE'))
          return {
            records: usernames.map((Username, index) => ({ Id: `005${index}`, Username, IsActive: true })),
          };
        if (soql.includes('FROM UserLogin'))
          return {
            records: usernames.map((_, index) => ({ Id: `0LL${index}`, UserId: `005${index}`, IsFrozen: true })),
          };
        return { records: [] };
      }),
      sobject: sinon.stub().callsFake((name: string) => sobjects[name]),
    };
    const relationship = (sobject: string, phase: string) => ({
      sobject,
      phase,
      match: { field: 'External_Id__c', from: 'user.Username' },
      fields: { External_Id__c: { from: 'user.Username' } },
    });

    const error = await rejection(
      new ProvisionUserUseCase().execute({
        connection: conn as never,
        usersDoc: {
          users: usernames.map((Username) => ({ Username, match: 'Username', related: ['contact', 'employee'] })),
        },
        relatedDoc: {
          relationships: {
            contact: {
              ...relationship('Contact', 'before'),
              linkUser: { userField: 'ContactId', fromRelatedField: 'Id' },
            },
            employee: relationship('Employee__c', 'after'),
          },
        },
        personasSupplied: false,
        fuzzyUsername: false,
        dryRun: false,
        cleanupOnFailure: true,
      })
    );

    expect(error).to.include({ code: 'dml-failed', cause });
    const { partialResult } = error.data as { partialResult: ProvisionResult };
    expect(partialResult.users.map((user) => user.status)).to.deep.equal(['updated', 'failed']);
    expect(partialResult.users[0].actions).to.include('unfrozen');
    expect(partialResult.users[1].errors).to.deep.equal(['socket hang up']);
    expect(employee.delete.calledOnceWith(['a00-1'])).to.equal(true);
    // The saved User links to its Contact, so it stays.
    expect(contact.delete.called).to.equal(false);
  });
});

const lifecycleResult = (key: string) => ({
  key,
  status: 'planned' as const,
  actions: [],
  skipped: [],
  warnings: [],
  errors: [],
});

const stripDeletes = (count: number): StripPlan =>
  ({
    errors: [],
    warnings: [],
    states: ['a', 'b'].map((key) => ({
      result: lifecycleResult(key),
      steps: [
        {
          kind: 'delete',
          sobject: 'PermissionSetAssignment',
          ids: ids(count, key),
          items: ids(count, key).map((id) => ({ id })),
          actionKey: 'removedPermissionSet',
        },
      ],
    })),
  } as unknown as StripPlan);

describe('interrupted strip apply', () => {
  const conn = (remove: sinon.SinonStub) => ({ sobject: () => ({ delete: remove }) } as never);
  const removed = (rows: string[]) => deleted(rows);

  it('reports the finished user when cancelled between users', async () => {
    const controller = new AbortController();
    const remove = sinon.stub().callsFake(async (rows: string[]) => {
      controller.abort();
      return removed(rows);
    });

    const error = await rejection(strip.apply(conn(remove), stripDeletes(1), { signal: controller.signal }));

    expect(error.code).to.equal('cancelled');
    const { partialResult } = error.data as { partialResult: LifecycleResult };
    expect(partialResult.users.map(({ key, status }) => [key, status])).to.deep.equal([['a', 'changed']]);
  });

  it('keeps earlier users when a later write throws', async () => {
    const remove = sinon.stub().onFirstCall().callsFake(removed).onSecondCall().rejects(new Error('socket hang up'));

    const error = await rejection(strip.apply(conn(remove), stripDeletes(1)));

    const { partialResult } = error.data as { partialResult: LifecycleResult };
    expect(partialResult.users.map(({ status }) => status)).to.deep.equal(['changed', 'failed']);
    expect(partialResult.users[1].errors).to.deep.equal(['socket hang up']);
  });

  it('keeps the completed batch of an interrupted assignment deletion', async () => {
    const remove = sinon.stub().onFirstCall().callsFake(removed).onSecondCall().rejects(new Error('socket hang up'));

    const error = await rejection(strip.apply(conn(remove), stripDeletes(201)));

    const { partialResult } = error.data as { partialResult: LifecycleResult };
    expect(partialResult.users).to.have.length(1);
    expect(partialResult.users[0].status).to.equal('failed');
    expect(partialResult.users[0].actions.map(({ key, count }) => [key, count])).to.deep.equal([
      ['removedPermissionSet', 200],
    ]);
  });
});

describe('interrupted freeze apply', () => {
  for (const [useCase, action] of [
    [freeze, 'frozen'],
    [unfreeze, 'unfrozen'],
  ] as const)
    for (const count of [1, 201])
      it(`reports every ${action} login when cancelled during the last of ${count} rows`, async () => {
        const plan: FreezePlan = {
          direction: action === 'frozen' ? 'freeze' : 'unfreeze',
          users: ids(count, 'user').map(lifecycleResult),
          updates: ids(count, '0LL').map((Id, resultIndex) => ({
            resultIndex,
            row: { Id, IsFrozen: action === 'frozen' },
            actionKey: action,
          })),
          warnings: [],
        };
        const controller = new AbortController();
        let remaining = count;
        const update = async (rows: unknown[]) => {
          remaining -= rows.length;
          if (remaining === 0) controller.abort();
          return saved(rows, '0LL');
        };

        const error = await rejection(
          useCase.apply({ sobject: () => ({ update }) } as never, plan, { signal: controller.signal })
        );

        expect(error.code).to.equal('cancelled');
        const { completedResults, partialResult } = error.data as {
          completedResults: unknown[];
          partialResult: LifecycleResult;
        };
        expect(completedResults).to.have.length(count);
        expect(partialResult.summary.changed).to.equal(count);
        expect(partialResult.users[count - 1].actions).to.deep.equal([{ key: action }]);
      });
});

describe('interrupted restore apply', () => {
  const plan = (): RestorePlan =>
    ({
      errors: [],
      warnings: [],
      users: [
        {
          userId: '005user',
          userUpdate: { Id: '005user', IsActive: true },
          loginUpdates: [{ Id: '0LL', IsFrozen: false }],
          permissionSetAdds: [],
          permissionSetGroupAdds: [],
          publicGroupAdds: [],
          queueAdds: [],
          licenseAdds: [],
          result: lifecycleResult('a'),
        },
      ],
    } as unknown as RestorePlan);

  it('keeps failed rows from a completed request when a later one throws', async () => {
    const update = sinon
      .stub()
      .onFirstCall()
      .resolves([{ success: false, errors: [{ message: 'Rejected' }] }])
      .onSecondCall()
      .rejects(new Error('socket hang up'));

    const error = await rejection(restore.apply({ sobject: () => ({ update }) } as never, plan()));

    expect(error.code).to.equal('dml-failed');
    const { partialResult } = error.data as { partialResult: LifecycleResult };
    expect(partialResult.users[0].status).to.equal('failed');
    expect(partialResult.users[0].errors[0]).to.contain('Rejected');
    expect(partialResult.users[0].errors[1]).to.equal('socket hang up');
  });

  it('passes a failure of the first request through unchanged', async () => {
    const cause = new Error('socket hang up');
    const update = sinon.stub().rejects(cause);

    expect(await rejection(restore.apply({ sobject: () => ({ update }) } as never, plan()))).to.equal(cause);
  });
});

describe('interrupted freeze and unfreeze', () => {
  const user = (key: string, status: 'planned' | 'unchanged' | 'failed') => ({
    key,
    status,
    actions: [],
    skipped: [],
    warnings: [],
    errors: [],
  });

  /** A user needing no write, then `count` users with one login update each. */
  const loginPlan = (direction: 'freeze' | 'unfreeze', count: number): FreezePlan => ({
    direction,
    users: [user('untouched', 'unchanged'), ...ids(count, 'u').map((key) => user(key, 'planned'))],
    updates: ids(count, '0LL').map((Id, index) => ({
      resultIndex: index + 1,
      row: { Id, IsFrozen: direction === 'freeze' },
      actionKey: direction === 'freeze' ? 'frozen' : 'unfrozen',
    })),
    warnings: [],
  });

  const firstBatch = async (rows: unknown[]) => [
    { success: false, errors: [{ message: 'Locked' }] },
    ...saved(rows.slice(1), '0LL'),
  ];
  const connection = (update: sinon.SinonStub) => ({ sobject: () => ({ update }) } as never);

  /** The untouched user and the first batch of 200; nothing for the rows after it. */
  const expectFirstBatchOnly = (error: WardenError): void => {
    const { partialResult, completedResults } = error.data as {
      partialResult: LifecycleResult;
      completedResults: unknown[];
    };
    expect(completedResults).to.have.length(200);
    expect(partialResult.users.map(({ key }) => key)).to.deep.equal(['untouched', ...ids(200, 'u')]);
    expect(partialResult.summary).to.deep.equal({ total: 201, changed: 199, unchanged: 1, failed: 1 });
    expect(partialResult.users[1].errors).to.deep.equal(['Locked']);
    expect(partialResult.users[2].status).to.equal('changed');
  };

  for (const useCase of [freeze, unfreeze]) {
    const direction = useCase === freeze ? 'freeze' : 'unfreeze';

    it(`reports the users written when ${direction} is cancelled between batches`, async () => {
      const controller = new AbortController();
      const update = sinon.stub().callsFake(async (rows: unknown[]) => {
        controller.abort();
        return firstBatch(rows);
      });

      const error = await rejection(
        useCase.apply(connection(update), loginPlan(direction, 201), { signal: controller.signal })
      );

      expect(error.code).to.equal('cancelled');
      expect(update.callCount).to.equal(1);
      expectFirstBatchOnly(error);
    });

    it(`reports the users written when a later ${direction} batch throws`, async () => {
      const cause = new Error('socket hang up');
      const update = sinon.stub().onFirstCall().callsFake(firstBatch).onSecondCall().rejects(cause);

      const error = await rejection(useCase.apply(connection(update), loginPlan(direction, 401)));

      expect(error).to.include({ code: 'dml-failed', message: 'socket hang up' });
      expectFirstBatchOnly(error);
    });

    it(`adds no partial result when ${direction} stops before any write completes`, async () => {
      const controller = new AbortController();
      controller.abort();
      const cause = new Error('socket hang up');
      const update = sinon.stub().rejects(cause);

      const cancelled = await rejection(
        useCase.apply(connection(update), loginPlan(direction, 201), { signal: controller.signal })
      );
      expect(cancelled.code).to.equal('cancelled');
      expect(cancelled.data).to.equal(undefined);
      expect(update.called).to.equal(false);

      expect(await rejection(useCase.apply(connection(update), loginPlan(direction, 201)))).to.equal(cause);
    });
  }
});

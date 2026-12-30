/* eslint-disable camelcase -- Salesforce API names in fixtures. */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect } from 'chai';
import sinon from 'sinon';
import {
  access,
  commandDescriptors,
  DefinitionError,
  diff,
  freeze,
  provision,
  ProvisionUserUseCase,
  provisionOptionsSchema,
  restore,
  snapshot,
  strip,
  uiHints,
  unfreeze,
  type FreezePlan,
  type LifecycleResult,
  type ProvisionResult,
  type ProvisionPlan,
  type RestorePlan,
  type StripPlan,
} from '../src/index.js';
import { WardenError } from '../src/errors.js';
import { LifecycleError } from '../src/lifecycle/errors.js';
import { publicProvisionResult } from '../src/useCases/provisionApply.js';

const userFields = [
  { name: 'Username', createable: true, updateable: true, filterable: true, externalId: true },
  { name: 'Email', createable: true, updateable: true, filterable: true },
  { name: 'FirstName', createable: true, updateable: true, filterable: true },
  { name: 'LastName', createable: true, updateable: true, filterable: true },
  { name: 'TimeZoneSidKey', createable: true, updateable: true, filterable: true },
  { name: 'LocaleSidKey', createable: true, updateable: true, filterable: true },
  { name: 'EmailEncodingKey', createable: true, updateable: true, filterable: true },
  { name: 'LanguageLocaleKey', createable: true, updateable: true, filterable: true },
];

const lifecycleConnection = (
  queryResult: unknown[] = [
    { Id: '005user', IsActive: true, Name: 'Alice', Username: 'alice@example.test', Email: 'alice@example.test' },
  ]
) => {
  const query = sinon.stub().callsFake(async (soql: string) => {
    if (soql.includes('FROM User WHERE')) return { records: queryResult };
    return { records: [] };
  });
  return {
    query,
    describe: sinon.stub().resolves({ fields: userFields }),
  } as never;
};

const provisionDocument = {
  users: [{ Username: 'alice@example.test', match: 'Username', personas: [] }],
};

const restoreDocument = {
  snapshotVersion: 1,
  users: [
    {
      match: 'Username',
      matchValue: 'alice@example.test',
      userId: '005old',
      name: 'Old Alice',
      username: 'alice@example.test',
      email: 'alice@example.test',
      IsActive: true,
      IsFrozen: false,
      permissionSets: [],
      permissionSetGroups: [],
      publicGroups: [],
      queues: [],
      permissionSetLicenses: [],
    },
  ],
};

describe('command use cases', () => {
  it('describes exactly the eight commands and annotates every option', () => {
    expect(commandDescriptors).to.have.length(8);
    expect(new Set(commandDescriptors.map((descriptor) => descriptor.id)).size).to.equal(8);
    for (const descriptor of commandDescriptors) {
      const schema = descriptor.optionsSchema as unknown as { shape: Record<string, unknown> };
      const keys = Object.keys(schema.shape);
      const internalKeys = descriptor.id === 'provision' ? ['personasSupplied'] : [];
      expect(Object.keys(uiHints(descriptor.optionsSchema as never))).to.have.members(
        keys.filter((key) => !internalKeys.includes(key))
      );
    }
  });

  it('groups lifecycle and diff user targets and orders persona input after the users file', () => {
    for (const useCase of [freeze, unfreeze, strip, snapshot, diff]) {
      const hints = uiHints(useCase.descriptor.optionsSchema);
      expect(hints.user.exclusiveGroup).to.equal('userTarget');
      expect(hints.usersPath.exclusiveGroup).to.equal('userTarget');
    }
    expect(uiHints(diff.descriptor.optionsSchema).personasPath.dependsOn).to.equal('usersPath');
    expect(uiHints(diff.descriptor.optionsSchema).against.dependsOn).to.equal('user');
  });

  it('rejects an already-aborted operation with the stable cancellation error', async () => {
    const controller = new AbortController();
    controller.abort();
    try {
      await freeze.plan({} as never, { user: 'Username:alice@example.test' }, { signal: controller.signal });
      expect.fail('Expected cancellation.');
    } catch (error) {
      expect(error).to.be.instanceOf(WardenError);
      expect((error as WardenError).code).to.equal('cancelled');
    }
  });

  it('keeps a write plan JSON-safe and plans freeze updates from subsequent login pages', async () => {
    const query = sinon.stub().callsFake(async (soql: string) => {
      if (soql.includes('FROM User WHERE'))
        return { records: [{ Id: '005user', IsActive: true, Name: 'Alice', Username: 'alice@example.test' }] };
      if (soql.includes('FROM UserLogin')) return { records: [], done: false, nextRecordsUrl: '/logins/2' };
      return { records: [] };
    });
    const conn = {
      query,
      queryMore: sinon
        .stub()
        .withArgs('/logins/2')
        .resolves({
          records: [{ Id: '0LL', UserId: '005user', IsFrozen: false }],
          done: true,
        }),
      describe: sinon.stub().resolves({
        fields: [{ name: 'Username', createable: true, updateable: true, filterable: true, externalId: true }],
      }),
    } as never;
    const events: string[] = [];
    const plan = await freeze.plan(
      conn,
      { user: 'Username:alice@example.test' },
      { onProgress: (event) => events.push(event.phase) }
    );
    const cloned = JSON.parse(JSON.stringify(plan)) as FreezePlan;
    expect(cloned).to.deep.equal(plan);
    expect(events).to.deep.equal(['start', 'complete']);
    const update = sinon.stub().resolves([{ success: true, errors: [] }]);
    const result = await freeze.apply(
      { sobject: sinon.stub().withArgs('UserLogin').returns({ update }) } as never,
      cloned
    );
    expect(result.summary.changed).to.equal(1);
    expect(update.calledOnce).to.equal(true);
  });

  it('reports the completed freeze batch on cancellation before the next write', async () => {
    const controller = new AbortController();
    const users: FreezePlan['users'] = Array.from({ length: 201 }, (_, index) => ({
      key: `user-${index}`,
      status: 'planned',
      actions: [],
      skipped: [],
      warnings: [],
      errors: [],
    }));
    const plan: FreezePlan = {
      direction: 'freeze',
      users,
      updates: users.map(({ key }, resultIndex) => ({
        resultIndex,
        row: { Id: `login-${key}`, IsFrozen: true },
        actionKey: 'frozen',
      })),
      warnings: [],
    };
    const completedResults = plan.updates
      .slice(0, 200)
      .map(({ row }, index) =>
        index === 1 ? { success: false, errors: [{ message: 'Rejected' }] } : { success: true, id: row.Id, errors: [] }
      );
    const update = sinon.stub().callsFake(async () => {
      controller.abort();
      return completedResults;
    });

    try {
      await freeze.apply({ sobject: () => ({ update }) } as never, plan, { signal: controller.signal });
      expect.fail('Expected cancellation.');
    } catch (error) {
      expect(error).to.be.instanceOf(WardenError);
      expect(error).to.have.property('code', 'cancelled');
      const { data } = error as { data: { completedResults: unknown; partialResult: { summary: unknown } } };
      expect(data.completedResults).to.deep.equal(completedResults);
      expect(data.partialResult.summary).to.deep.equal({ total: 200, changed: 199, unchanged: 0, failed: 1 });
    }
    sinon.assert.calledOnceWithExactly(
      update,
      plan.updates.slice(0, 200).map(({ row }) => row),
      { allOrNone: false }
    );
  });

  it('builds a strip plan from resolved target and assignment state', async () => {
    const query = sinon.stub().callsFake(async (soql: string) => {
      if (soql.includes('FROM User WHERE'))
        return { records: [{ Id: '005user', IsActive: true, Name: 'Alice', Username: 'alice@example.test' }] };
      return { records: [] };
    });
    const conn = {
      query,
      describe: sinon.stub().resolves({
        fields: [{ name: 'Username', createable: true, updateable: true, filterable: true, externalId: true }],
      }),
    } as never;
    const plan = await strip.plan(conn, {
      user: 'Username:alice@example.test',
      noFreeze: false,
      noDeactivate: false,
      keepPermsets: false,
      keepPermsetGroups: false,
      keepPublicGroups: false,
      keepQueues: false,
      keepLicenses: false,
    });
    expect(plan.preview.users[0].actions.map((action) => action.key)).to.include('wouldDeactivate');
  });

  it('plans persona removal without freezing or deactivating by default', async () => {
    const query = sinon.stub().callsFake(async (soql: string) => {
      if (soql.includes('FROM User WHERE'))
        return { records: [{ Id: '005user', IsActive: true, Name: 'Alice', Username: 'alice@example.test' }] };
      if (soql.includes('FROM PermissionSet WHERE'))
        return { records: [{ Id: '0PSsupport', Name: 'Support_User', Label: 'Support User' }] };
      if (soql.includes('FROM PermissionSetAssignment'))
        return {
          records: [
            {
              Id: '0PSA',
              AssigneeId: '005user',
              PermissionSetId: '0PSsupport',
              PermissionSetGroupId: null,
              PermissionSet: { IsOwnedByProfile: false, Name: 'Support_User', Label: 'Support User' },
            },
          ],
        };
      return { records: [] };
    });
    const conn = {
      query,
      describe: sinon.stub().resolves({
        fields: [{ name: 'Username', createable: true, updateable: true, filterable: true, externalId: true }],
      }),
    } as never;
    const plan = await strip.plan(conn, {
      user: 'Username:alice@example.test',
      usersDoc: { users: [{ Username: 'alice@example.test', match: 'Username', personas: ['support'] }] },
      personasDoc: { personas: { support: { permissionSets: ['Support_User'] } } },
      personas: ['support'],
      keepPermsets: false,
      keepPermsetGroups: false,
      keepPublicGroups: false,
      keepQueues: false,
      keepLicenses: false,
      noFreeze: false,
      noDeactivate: false,
      ledgerTargets: [],
    });
    expect(plan.states[0]?.steps).to.deep.equal([
      {
        kind: 'delete',
        sobject: 'PermissionSetAssignment',
        ids: ['0PSA'],
        actionKey: 'removedPermissionSet',
        items: [{ id: '0PSsupport', apiName: 'Support_User', label: 'Support User', type: 'PermissionSet' }],
      },
    ]);
    expect(plan.states[0]?.steps.some((step) => step.kind === 'update')).to.equal(false);
    expect(plan.preview.users[0]?.actions.map((action) => action.key)).to.include('wouldRemovePermissionSet');
    expect(plan.preview.users[0]?.status).to.equal('planned');
    expect(plan.preview.summary).to.deep.include({ changed: 1, unchanged: 0 });
    expect(plan.states[0]?.result.warnings).to.include(
      'Removed Support User from Username:alice@example.test, but the ledger has no record of persona "support" granting it.'
    );
  });

  it('warns in plain language when asked to remove a persona the user does not hold', async () => {
    const query = sinon.stub().callsFake(async (soql: string) => {
      if (soql.includes('FROM User WHERE'))
        return { records: [{ Id: '005user', IsActive: true, Name: 'Alice', Username: 'alice@example.test' }] };
      if (soql.includes('FROM PermissionSet WHERE'))
        return { records: [{ Id: '0PSsales', Name: 'Sales_User', Label: 'Sales User' }] };
      return { records: [] };
    });
    const conn = {
      query,
      describe: sinon.stub().resolves({
        fields: [{ name: 'Username', createable: true, updateable: true, filterable: true, externalId: true }],
      }),
    } as never;
    const plan = await strip.plan(conn, {
      user: 'Username:alice@example.test',
      usersDoc: { users: [{ Username: 'alice@example.test', match: 'Username', personas: ['support'] }] },
      personasDoc: {
        personas: { support: { permissionSets: ['Support_User'] }, sales: { permissionSets: ['Sales_User'] } },
      },
      personas: ['sales'],
      keepPermsets: false,
      keepPermsetGroups: false,
      keepPublicGroups: false,
      keepQueues: false,
      keepLicenses: false,
      noFreeze: false,
      noDeactivate: false,
    });
    const warnings = plan.states[0]?.result.warnings ?? [];
    expect(warnings).to.include(
      'Persona "sales" is not held by Username:alice@example.test; nothing to remove for it.'
    );
    expect(warnings.some((warning) => warning.startsWith('personaNotHeld'))).to.equal(false);
  });

  it('loads persona definitions from a path when users are supplied in memory', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'warden-strip-persona-'));
    const personasPath = join(directory, 'personas.json');
    try {
      await writeFile(personasPath, JSON.stringify({ personas: { support: { permissionSets: ['Support_User'] } } }));
      const query = sinon.stub().callsFake(async (soql: string) => {
        if (soql.includes('FROM User WHERE'))
          return { records: [{ Id: '005user', IsActive: true, Name: 'Alice', Username: 'alice@example.test' }] };
        if (soql.includes('FROM PermissionSet WHERE'))
          return { records: [{ Id: '0PSsupport', Name: 'Support_User', Label: 'Support User' }] };
        if (soql.includes('FROM PermissionSetAssignment'))
          return {
            records: [
              {
                Id: '0PSA',
                AssigneeId: '005user',
                PermissionSetId: '0PSsupport',
                PermissionSetGroupId: null,
                PermissionSet: { IsOwnedByProfile: false, Name: 'Support_User', Label: 'Support User' },
              },
            ],
          };
        return { records: [] };
      });
      const conn = {
        query,
        describe: sinon.stub().resolves({
          fields: [{ name: 'Username', createable: true, updateable: true, filterable: true, externalId: true }],
        }),
      } as never;

      const plan = await strip.plan(conn, {
        user: 'Username:alice@example.test',
        usersDoc: { users: [{ Username: 'alice@example.test', match: 'Username', personas: ['support'] }] },
        personasPath,
        personas: ['support'],
        keepPermsets: false,
        keepPermsetGroups: false,
        keepPublicGroups: false,
        keepQueues: false,
        keepLicenses: false,
        noFreeze: false,
        noDeactivate: false,
      });

      expect(plan.states[0]?.steps).to.deep.include({
        kind: 'delete',
        sobject: 'PermissionSetAssignment',
        ids: ['0PSA'],
        actionKey: 'removedPermissionSet',
        items: [{ id: '0PSsupport', apiName: 'Support_User', label: 'Support User', type: 'PermissionSet' }],
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('scopes ledger provenance to each selected user and removed persona', async () => {
    const query = sinon.stub().callsFake(async (soql: string) => {
      if (soql.includes('FROM User WHERE'))
        return {
          records: [
            { Id: '005alice', IsActive: true, Name: 'Alice', Username: 'alice@example.test' },
            { Id: '005bob', IsActive: true, Name: 'Bob', Username: 'bob@example.test' },
          ],
        };
      if (soql.includes('FROM PermissionSet WHERE'))
        return { records: [{ Id: '0PSsupport', Name: 'Support_User', Label: 'Support User' }] };
      if (soql.includes('FROM PermissionSetAssignment'))
        return {
          records: [
            {
              Id: '0PSAAlice',
              AssigneeId: '005alice',
              PermissionSetId: '0PSsupport',
              PermissionSetGroupId: null,
              PermissionSet: { IsOwnedByProfile: false, Name: 'Support_User', Label: 'Support User' },
            },
            {
              Id: '0PSABob',
              AssigneeId: '005bob',
              PermissionSetId: '0PSsupport',
              PermissionSetGroupId: null,
              PermissionSet: { IsOwnedByProfile: false, Name: 'Support_User', Label: 'Support User' },
            },
          ],
        };
      return { records: [] };
    });
    const conn = {
      query,
      describe: sinon.stub().resolves({
        fields: [{ name: 'Username', createable: true, updateable: true, filterable: true, externalId: true }],
      }),
    } as never;

    const plan = await strip.plan(conn, {
      usersDoc: {
        users: [
          { Username: 'alice@example.test', match: 'Username', personas: ['support'] },
          { Username: 'bob@example.test', match: 'Username', personas: ['support'] },
        ],
      },
      personasDoc: { personas: { support: { permissionSets: ['Support_User'] } } },
      personas: ['support'],
      noFreeze: false,
      noDeactivate: false,
      keepPermsets: false,
      keepPermsetGroups: false,
      keepPublicGroups: false,
      keepQueues: false,
      keepLicenses: false,
      ledgerTargets: [{ userId: '005alice', persona: 'support', targetId: '0PSsupport' }],
    });

    expect(plan.states.find((state) => state.target.Id === '005alice')?.result.warnings).not.to.include(
      'Removed Support User from Username:alice@example.test, but the ledger has no record of persona "support" granting it.'
    );
    expect(plan.states.find((state) => state.target.Id === '005bob')?.result.warnings).to.include(
      'Removed Support User from Username:bob@example.test, but the ledger has no record of persona "support" granting it.'
    );
  });

  it('validates in-memory persona definitions before resolving references', async () => {
    const conn = lifecycleConnection();
    try {
      await strip.plan(conn, {
        user: 'Username:alice@example.test',
        usersDoc: { users: [{ Username: 'alice@example.test', match: 'Username', personas: ['support'] }] },
        personasDoc: {},
        personas: ['support'],
        noFreeze: false,
        noDeactivate: false,
        keepPermsets: false,
        keepPermsetGroups: false,
        keepPublicGroups: false,
        keepQueues: false,
        keepLicenses: false,
      });
      expect.fail('Expected malformed persona definitions to fail validation.');
    } catch (error) {
      expect(error).to.be.instanceOf(DefinitionError);
      expect((error as DefinitionError).code).to.equal('schema-invalid');
    }
  });

  it('rejects unsupported org persona loading and missing file holdings with stable errors', async () => {
    const conn = lifecycleConnection();
    const baseOptions = {
      user: 'Username:alice@example.test',
      personas: ['support'],
      noFreeze: false,
      noDeactivate: false,
      keepPermsets: false,
      keepPermsetGroups: false,
      keepPublicGroups: false,
      keepQueues: false,
      keepLicenses: false,
    };
    await Promise.all(
      [{ personaSource: 'org' as const, usersDoc: { users: [] } }, {}].map(async (options) => {
        try {
          await strip.plan(conn, { ...baseOptions, ...options });
          expect.fail('Expected persona source validation to fail.');
        } catch (error) {
          expect(error).to.be.instanceOf(LifecycleError);
          expect(error).to.be.instanceOf(WardenError);
          expect((error as WardenError).code).to.equal(
            options.personaSource === 'org' ? 'errorPersonaSourceUnsupported' : 'errorPersonaSourceRequiresUsers'
          );
          expect((error as WardenError).data).to.deep.include({ personaSource: options.personaSource ?? 'file' });
        }
      })
    );
  });

  it('applies a JSON-cloned strip plan and performs the deactivate DML', async () => {
    const query = sinon.stub().callsFake(async (soql: string) => {
      if (soql.includes('FROM User WHERE'))
        return { records: [{ Id: '005user', IsActive: true, Name: 'Alice', Username: 'alice@example.test' }] };
      return { records: [] };
    });
    const conn = {
      query,
      describe: sinon.stub().resolves({
        fields: [{ name: 'Username', createable: true, updateable: true, filterable: true, externalId: true }],
      }),
    } as never;
    const plan = await strip.plan(conn, {
      user: 'Username:alice@example.test',
      noFreeze: false,
      noDeactivate: false,
      keepPermsets: false,
      keepPermsetGroups: false,
      keepPublicGroups: false,
      keepQueues: false,
      keepLicenses: false,
    });
    expect(plan.states[0].steps).to.deep.equal([
      { kind: 'update', sobject: 'User', row: { Id: '005user', IsActive: false }, actionKey: 'deactivated' },
    ]);
    const cloned = JSON.parse(JSON.stringify(plan)) as StripPlan;
    const update = sinon.stub().resolves([{ success: true }]);
    const result = await strip.apply({ sobject: sinon.stub().withArgs('User').returns({ update }) } as never, cloned);
    expect(update.calledOnceWith([{ Id: '005user', IsActive: false }], { allOrNone: false })).to.equal(true);
    expect(result.summary.changed).to.equal(1);
    expect(result.users[0].actions.map((action) => action.key)).to.include('deactivated');
  });

  it('applies a JSON-cloned unfreeze plan and unfreezes a frozen user', async () => {
    const query = sinon.stub().callsFake(async (soql: string) => {
      if (soql.includes('FROM User WHERE'))
        return { records: [{ Id: '005user', IsActive: true, Name: 'Alice', Username: 'alice@example.test' }] };
      if (soql.includes('FROM UserLogin')) return { records: [{ Id: '0LL', UserId: '005user', IsFrozen: true }] };
      return { records: [] };
    });
    const conn = {
      query,
      describe: sinon.stub().resolves({
        fields: [{ name: 'Username', createable: true, updateable: true, filterable: true, externalId: true }],
      }),
    } as never;
    const plan = await unfreeze.plan(conn, { user: 'Username:alice@example.test' });
    expect(plan.updates).to.deep.equal([
      { resultIndex: 0, row: { Id: '0LL', IsFrozen: false }, actionKey: 'unfrozen' },
    ]);
    const cloned = JSON.parse(JSON.stringify(plan)) as FreezePlan;
    const update = sinon.stub().resolves([{ success: true, errors: [] }]);
    const result = await unfreeze.apply(
      { sobject: sinon.stub().withArgs('UserLogin').returns({ update }) } as never,
      cloned
    );
    expect(update.calledOnceWith([{ Id: '0LL', IsFrozen: false }], { allOrNone: false })).to.equal(true);
    expect(result.summary.changed).to.equal(1);
    expect(result.users[0].actions.map((action) => action.key)).to.include('unfrozen');
  });

  it('keeps provision planning read-only and separates preview labels from apply labels', async () => {
    const conn = lifecycleConnection();
    const sobject = sinon.stub();
    (conn as { sobject: typeof sobject }).sobject = sobject;
    const events: string[] = [];
    const plan = await provision.plan(
      conn,
      { usersDoc: provisionDocument, fuzzyUsername: false },
      { onProgress: (event) => events.push(event.phase) }
    );

    expect(sobject.called).to.equal(false);
    expect(plan.preview.users[0].actions.map((action) => action)).to.include('wouldUpdate');
    expect(plan.plans[0].actions).to.include('updated');
    expect(JSON.parse(JSON.stringify(plan))).to.deep.equal(plan);
    expect(events).to.deep.equal(['start', 'complete']);
  });

  for (const legacy of [false, true]) {
    it(`batches frozen logins for provision preview and live execution (${
      legacy ? 'legacy' : 'callable'
    })`, async () => {
      const users = Array.from({ length: 5 }, (_, index) => ({
        Id: `005existing${index}`,
        Username: `user${index}@example.test`,
        IsActive: true,
      }));
      const create = sinon.stub().resolves([{ id: '005new', success: true }]);
      const update = sinon
        .stub()
        .callsFake(async (rows: Array<{ Id: string }>) => rows.map(({ Id }) => ({ id: Id, success: true })));
      const unfreezeLogins = sinon.stub().resolves([{ success: true }]);
      const query = sinon.stub().callsFake(async (soql: string) => {
        if (soql.includes('FROM User WHERE')) return { records: users };
        if (soql.includes('FROM Profile WHERE')) return { records: [{ Id: '00e000000000001' }] };
        if (soql.includes('FROM UserLogin')) {
          return {
            records: [
              { Id: 'preview-login', UserId: users[0].Id, IsFrozen: !create.called },
              { Id: 'existing-login', UserId: users[1].Id, IsFrozen: create.called },
              ...(create.called ? [{ Id: 'new-login', UserId: '005new', IsFrozen: true }] : []),
            ],
          };
        }
        return { records: [] };
      });
      const sobject = sinon.stub();
      sobject.withArgs('User').returns({ create, update });
      sobject.withArgs('UserLogin').returns({ update: unfreezeLogins });
      const conn = { query, sobject, describe: sinon.stub().resolves({ fields: userFields }) } as never;
      const options = {
        usersDoc: {
          users: [
            ...users.map(({ Username }) => ({ Username, match: 'Username', personas: ['baseline'] })),
            {
              Username: 'new@example.test',
              LastName: 'New',
              Email: 'new@example.test',
              TimeZoneSidKey: 'America/New_York',
              LocaleSidKey: 'en_US',
              EmailEncodingKey: 'UTF-8',
              LanguageLocaleKey: 'en_US',
              personas: ['baseline'],
            },
          ],
        },
        personasDoc: { personas: { baseline: { profile: '00e000000000001' } } },
        fuzzyUsername: false,
      };
      const plan = legacy ? undefined : await provision.plan(conn, options);
      const preview =
        plan?.preview ?? (await new ProvisionUserUseCase().execute({ connection: conn, ...options, dryRun: true }));
      const loginQueries = () =>
        query.args.map(([soql]) => soql as string).filter((soql) => soql.includes('FROM UserLogin'));
      expect(loginQueries()).to.have.length(1);
      expect(loginQueries()[0]).to.contain(
        "UserId IN ('005existing0','005existing1','005existing2','005existing3','005existing4')"
      );
      expect(
        preview.users.filter((user) => user.actions.includes('wouldUnfreeze')).map((user) => user.id)
      ).to.deep.equal([users[0].Id]);
      expect(unfreezeLogins.called).to.equal(false);

      query.resetHistory();
      const result = plan
        ? await provision.apply(conn, plan)
        : await new ProvisionUserUseCase().execute({ connection: conn, ...options, dryRun: false });

      expect(loginQueries()).to.have.length(1);
      expect(loginQueries()[0]).to.contain("'005new'");
      expect(result.users.filter((user) => user.actions.includes('unfrozen')).map((user) => user.id)).to.deep.equal([
        users[1].Id,
        '005new',
      ]);
      expect(unfreezeLogins.callCount).to.equal(2);
      expect(unfreezeLogins.calledWith([{ Id: 'existing-login', IsFrozen: false }])).to.equal(true);
      expect(unfreezeLogins.calledWith([{ Id: 'new-login', IsFrozen: false }])).to.equal(true);
    });
  }

  for (const legacy of [false, true]) {
    it(`batches assignment state for provision preview and live execution (${
      legacy ? 'legacy' : 'callable'
    })`, async () => {
      const users = Array.from({ length: 3 }, (_, index) => ({
        Id: `005existing${index}`,
        Username: `user${index}@example.test`,
        IsActive: true,
      }));
      const query = sinon.stub().callsFake(async (soql: string) => {
        if (soql.includes('FROM User WHERE')) return { records: users };
        if (soql.includes('FROM Profile WHERE')) return { records: [{ Id: '00e000000000001' }] };
        return { records: [] };
      });
      const update = sinon
        .stub()
        .callsFake(async (rows: Array<{ Id: string }>) => rows.map(({ Id }) => ({ id: Id, success: true })));
      const sobject = sinon.stub().returns({ update });
      const conn = { query, sobject, describe: sinon.stub().resolves({ fields: userFields }) } as never;
      const options = {
        usersDoc: {
          users: users.map(({ Username }) => ({ Username, match: 'Username', personas: ['baseline'] })),
        },
        personasDoc: { personas: { baseline: { profile: '00e000000000001', permissionSetMode: 'sync' } } },
        fuzzyUsername: false,
      };
      const assignmentQueries = () =>
        query.args
          .map(([soql]) => soql as string)
          .filter((soql) => soql.includes('FROM PermissionSetAssignment ') || soql.includes('FROM GroupMember '));

      const plan = legacy ? undefined : await provision.plan(conn, options);
      if (!plan) await new ProvisionUserUseCase().execute({ connection: conn, ...options, dryRun: true });
      expect(assignmentQueries()).to.have.length(2);

      query.resetHistory();
      if (plan) await provision.apply(conn, plan);
      else await new ProvisionUserUseCase().execute({ connection: conn, ...options, dryRun: false });

      expect(assignmentQueries()).to.have.length(2);
      for (const soql of assignmentQueries()) {
        expect(soql).to.contain("IN ('005existing0','005existing1','005existing2')");
      }
    });
  }

  for (const cleanupOnFailure of [true, false, undefined]) {
    it(`cleans failed User saves only when opted in (${cleanupOnFailure})`, async () => {
      const plan = await provision.plan(lifecycleConnection(), {
        usersDoc: provisionDocument,
        fuzzyUsername: false,
        cleanupOnFailure,
      });
      expect(plan.cleanupOnFailure).to.equal(cleanupOnFailure ?? false);
      const cloned = JSON.parse(JSON.stringify(plan)) as ProvisionPlan;
      if (cleanupOnFailure === undefined) delete cloned.cleanupOnFailure;
      cloned.plans[0].relatedPlans = [
        {
          relationship: 'contact',
          phase: 'before',
          sobject: 'Contact',
          matchField: 'External_Id__c',
          fields: { External_Id__c: 'alice' },
          pendingUserIdFields: [],
          mode: 'sync',
          status: 'planned',
          errors: [],
          linkUser: { userField: 'ContactId', fromRelatedField: 'Id' },
        },
      ];
      const create = sinon.stub().resolves([{ success: true, id: '003new', errors: [] }]);
      const remove = sinon.stub().resolves([{ success: true, errors: [] }]);
      const update = sinon.stub().resolves([{ success: false, errors: [{ message: 'User save blocked' }] }]);
      const conn = {
        sobject: sinon
          .stub()
          .callsFake((name: string) => (name === 'Contact' ? { create, delete: remove } : { update })),
      };
      const result = await provision.apply(conn as never, cloned);
      expect(remove.called).to.equal(cleanupOnFailure === true);
      expect(result.users[0].relatedRecords?.map((related) => related.action)).to.deep.equal(
        cleanupOnFailure ? ['created', 'deleted'] : ['created']
      );
      expect(result.users[0].errors).to.deep.equal(['User save blocked']);
      expect(result.summary.failed).to.equal(1);
      expect(JSON.stringify(result)).not.to.contain('createdInThisRun');
    });
  }

  it('cleans after creations on post-save failure while keeping saved User links and successful peers', async () => {
    const plan = await provision.plan(lifecycleConnection(), {
      usersDoc: provisionDocument,
      fuzzyUsername: false,
      cleanupOnFailure: true,
    });
    const contact = {
      relationship: 'contact',
      phase: 'before' as const,
      sobject: 'Contact',
      matchField: 'External_Id__c',
      fields: { External_Id__c: 'alice' },
      pendingUserIdFields: [],
      mode: 'sync' as const,
      status: 'planned' as const,
      errors: [],
      linkUser: { userField: 'ContactId', fromRelatedField: 'Id' },
    };
    const employee = {
      ...contact,
      relationship: 'employee',
      phase: 'after' as const,
      sobject: 'Employee__c',
      linkUser: undefined,
    };
    plan.plans[0].relatedPlans = [contact, employee];
    plan.plans[0].effectivePersona = { permissionSets: ['missing'] };
    plan.refs.permissionSetIdsByRef.missing = '0PSmissing';
    plan.plans.push({
      ...plan.plans[0],
      planId: 'peer',
      order: 1,
      key: 'peer',
      target: { ...plan.plans[0].target },
      effectivePersona: {},
      relatedPlans: [{ ...employee, fields: { External_Id__c: 'peer' } }],
      errors: [],
      actions: ['updated'],
    });
    const contactDelete = sinon.stub();
    const employeeDelete = sinon.stub().resolves([{ success: true, errors: [] }]);
    const conn = {
      query: sinon.stub().resolves({ records: [] }),
      sobject: sinon.stub().callsFake((name: string) => {
        if (name === 'User')
          return {
            update: sinon.stub().resolves([
              { success: true, id: '005user', errors: [] },
              { success: true, id: '005peer', errors: [] },
            ]),
          };
        if (name === 'PermissionSetAssignment')
          return { create: sinon.stub().resolves([{ success: false, errors: [{ message: 'Assignment blocked' }] }]) };
        if (name === 'Contact')
          return {
            create: sinon.stub().resolves([{ success: true, id: '003contact', errors: [] }]),
            delete: contactDelete,
          };
        return {
          create: sinon.stub().resolves([
            { success: true, id: 'a01failed', errors: [] },
            { success: true, id: 'a01peer', errors: [] },
          ]),
          delete: employeeDelete,
        };
      }),
    };
    const result = await provision.apply(conn as never, plan);
    expect(result.users[0].status).to.equal('failed');
    expect(result.users[1].status).to.equal('updated');
    expect(contactDelete.called).to.equal(false);
    expect(employeeDelete.calledOnceWith(['a01failed'], { allOrNone: false })).to.equal(true);
    expect(result.users[0].relatedRecords?.map((related) => related.action)).to.deep.equal([
      'created',
      'created',
      'skipped',
      'deleted',
    ]);
    expect(JSON.stringify(result)).not.to.contain('createdInThisRun');
  });

  it('retains a linked before record when the after write fails', async () => {
    const plan = await provision.plan(lifecycleConnection(), {
      usersDoc: provisionDocument,
      fuzzyUsername: false,
      cleanupOnFailure: true,
    });
    const before = {
      relationship: 'contact',
      phase: 'before' as const,
      sobject: 'Contact',
      matchField: 'External_Id__c',
      fields: { External_Id__c: 'alice' },
      pendingUserIdFields: [],
      mode: 'sync' as const,
      status: 'planned' as const,
      errors: [],
      linkUser: { userField: 'ContactId', fromRelatedField: 'Id' },
    };
    plan.plans[0].relatedPlans = [
      before,
      { ...before, relationship: 'employee', phase: 'after', sobject: 'Employee__c', linkUser: undefined },
    ];
    const remove = sinon.stub();
    const conn = {
      query: sinon.stub().resolves({ records: [] }),
      sobject: sinon.stub().callsFake((name: string) => {
        if (name === 'User') return { update: sinon.stub().resolves([{ success: true, id: '005user', errors: [] }]) };
        return {
          create: sinon
            .stub()
            .resolves([
              name === 'Contact'
                ? { success: true, id: '003new', errors: [] }
                : { success: false, errors: [{ message: 'Employee blocked' }] },
            ]),
          delete: remove,
        };
      }),
    };
    const result = await provision.apply(conn as never, plan);
    expect(result.users[0].status).to.equal('failed');
    expect(result.users[0].errors).to.deep.equal(['Employee blocked']);
    expect(remove.called).to.equal(false);
    expect(result.users[0].relatedRecords?.[2].detail).to.contain('saved User');
  });

  for (const legacy of [false, true]) {
    for (const dryRun of [false, true]) {
      it(`preserves before creations through a failed link read (${legacy ? 'legacy' : 'callable'}, ${
        dryRun ? 'preview' : 'live'
      })`, async () => {
        const create = sinon.stub().resolves([{ success: true, id: '003new', errors: [] }]);
        const remove = sinon.stub().resolves([{ success: false, errors: [{ message: 'Delete blocked' }] }]);
        const userUpdate = sinon.stub();
        const sobject = sinon
          .stub()
          .callsFake((name: string) => (name === 'Contact' ? { create, delete: remove } : { update: userUpdate }));
        const conn = {
          describe: sinon.stub().callsFake(async (name: string) => ({
            queryable: true,
            fields:
              name === 'User'
                ? [...userFields, { name: 'ContactId', createable: true, updateable: true }]
                : [
                    {
                      name: 'External_Id__c',
                      createable: true,
                      updateable: true,
                      filterable: true,
                      externalId: true,
                    },
                    { name: 'Id' },
                    { name: 'Link__c' },
                  ],
          })),
          query: sinon.stub().callsFake(async (soql: string) => ({
            records: soql.includes('FROM User WHERE')
              ? [{ Id: '005user', Username: 'alice@example.test', IsActive: true }]
              : [],
          })),
          sobject,
        };
        const options = {
          usersDoc: { users: [{ ...provisionDocument.users[0], personas: ['base'], related: ['contact'] }] },
          personasDoc: { personas: { base: {} } },
          relatedDoc: {
            relationships: {
              contact: {
                sobject: 'Contact',
                phase: 'before',
                match: { field: 'External_Id__c', from: 'user.Username' },
                fields: { External_Id__c: { from: 'user.Username' } },
                linkUser: { userField: 'ContactId', fromRelatedField: 'Link__c' },
              },
            },
          },
          fuzzyUsername: false,
          cleanupOnFailure: true,
        };
        const result = legacy
          ? await new ProvisionUserUseCase().execute({ connection: conn as never, ...options, dryRun })
          : await (async () => {
              const plan = await provision.plan(conn as never, options);
              return dryRun
                ? plan.preview
                : provision.apply(conn as never, JSON.parse(JSON.stringify(plan)) as ProvisionPlan);
            })();
        expect(userUpdate.called).to.equal(false);
        expect(remove.called).to.equal(!dryRun);
        expect(create.called).to.equal(!dryRun);
        expect(JSON.stringify(result)).not.to.contain('createdInThisRun');
        if (!dryRun) {
          expect(result.users[0].relatedRecords?.map((related) => related.action)).to.deep.equal([
            'created',
            'deleteFailed',
          ]);
          expect(result.users[0].errors.join('; ')).to.contain('Cannot resolve Contact.Link__c');
          expect(result.users[0].relatedRecords?.[1].error).to.equal('Delete blocked');
          expect(result.summary.failed).to.equal(1);
        }
      });
    }
  }

  it('applies a JSON-cloned provision plan and checks cancellation between stages', async () => {
    const plan = await provision.plan(lifecycleConnection(), {
      usersDoc: provisionDocument,
      fuzzyUsername: false,
    });
    const cloned = JSON.parse(JSON.stringify(plan)) as ProvisionPlan;
    const controller = new AbortController();
    const update = sinon.stub().callsFake(async () => {
      controller.abort();
      return [{ success: true, id: '005user', errors: [] }];
    });
    const sobject = sinon.stub().withArgs('User').returns({ update });
    try {
      await provision.apply({ sobject } as never, cloned, { signal: controller.signal });
      expect.fail('Expected cancellation.');
    } catch (error) {
      expect((error as WardenError).code).to.equal('cancelled');
      expect(update.calledOnce).to.equal(true);
      expect(sobject.withArgs('UserLogin').called).to.equal(false);
      const { partialResult } = (error as WardenError).data as { partialResult: ProvisionResult };
      expect(partialResult.users).to.have.length(1);
      expect(partialResult.users[0]).to.include({ id: '005user', status: 'failed' });
      expect(partialResult.users[0].errors).to.deep.equal(['Operation cancelled.']);
      expect(partialResult.summary.failed).to.equal(1);
    }
  });

  it('forwards applied grants on provision.apply() success, interruption, and omits them when empty', async () => {
    const query = sinon.stub().callsFake(async (soql: string) => {
      if (soql.includes('FROM User WHERE'))
        return { records: [{ Id: '005user', IsActive: true, Username: 'alice@example.test' }] };
      if (soql.includes('FROM PermissionSet WHERE'))
        return { records: [{ Id: '0PS000000000001', Name: 'Support_User', Label: 'Support User' }] };
      if (soql.includes('FROM Group WHERE'))
        return { records: [{ Id: '00G000000000001', DeveloperName: 'Support_Queue', Name: 'Support Queue' }] };
      return { records: [] };
    });
    const planConn = { query, describe: sinon.stub().resolves({ fields: userFields }) } as never;
    const plan = await provision.plan(planConn, {
      usersDoc: { users: [{ Username: 'alice@example.test', match: 'Username', personas: ['support'] }] },
      personasDoc: { personas: { support: { permissionSets: ['Support_User'], queues: ['Support_Queue'] } } },
      fuzzyUsername: false,
    });
    expect('grants' in plan.preview.users[0]).to.equal(false);

    const expectedGrants = [
      {
        type: 'Permission Set',
        targetId: '0PS000000000001',
        apiName: 'Support_User',
        label: 'Support User',
        refs: ['Support_User'],
        assignmentId: '0PaPS1',
      },
      {
        type: 'Queue',
        targetId: '00G000000000001',
        apiName: 'Support_Queue',
        label: 'Support Queue',
        refs: ['Support_Queue'],
        assignmentId: '011Q1',
      },
    ];

    const successConn = {
      query: sinon.stub().resolves({ records: [] }),
      sobject: sinon.stub().callsFake((name: string) => {
        if (name === 'User') return { update: sinon.stub().resolves([{ success: true, id: '005user', errors: [] }]) };
        if (name === 'PermissionSetAssignment')
          return { create: sinon.stub().resolves([{ success: true, id: '0PaPS1', errors: [] }]) };
        return { create: sinon.stub().resolves([{ success: true, id: '011Q1', errors: [] }]) };
      }),
    } as never;
    const applied = await provision.apply(successConn, JSON.parse(JSON.stringify(plan)) as ProvisionPlan);
    expect(applied.users[0].status).to.equal('updated');
    expect(applied.users[0].grants).to.deep.equal(expectedGrants);

    const controller = new AbortController();
    const interruptedConn = {
      query: sinon.stub().resolves({ records: [] }),
      sobject: sinon.stub().callsFake((name: string) => {
        if (name === 'User') return { update: sinon.stub().resolves([{ success: true, id: '005user', errors: [] }]) };
        if (name === 'PermissionSetAssignment')
          return {
            create: sinon.stub().callsFake(async () => {
              controller.abort();
              return [{ success: true, id: '0PaPS1', errors: [] }];
            }),
          };
        return { create: sinon.stub().rejects(new Error('should not run')) };
      }),
    } as never;
    try {
      await provision.apply(interruptedConn, JSON.parse(JSON.stringify(plan)) as ProvisionPlan, {
        signal: controller.signal,
      });
      expect.fail('Expected cancellation.');
    } catch (error) {
      expect((error as WardenError).code).to.equal('cancelled');
      const { partialResult } = (error as WardenError).data as { partialResult: ProvisionResult };
      expect(partialResult.users[0].status).to.equal('failed');
      expect(partialResult.users[0].grants).to.deep.equal([expectedGrants[0]]);
    }

    const emptyPlan = await provision.plan(lifecycleConnection(), {
      usersDoc: provisionDocument,
      fuzzyUsername: false,
    });
    const emptyConn = {
      query: sinon.stub().resolves({ records: [] }),
      sobject: sinon
        .stub()
        .withArgs('User')
        .returns({ update: sinon.stub().resolves([{ success: true, id: '005user', errors: [] }]) }),
    } as never;
    const emptyResult = await provision.apply(emptyConn, JSON.parse(JSON.stringify(emptyPlan)) as ProvisionPlan);
    expect('grants' in emptyResult.users[0]).to.equal(false);

    const projectedEmpty = publicProvisionResult({
      planId: '0:alice:',
      order: 0,
      key: 'alice',
      personas: [],
      matchedBy: 'Username',
      matchValue: 'alice@example.test',
      matched: true,
      status: 'updated',
      actions: [],
      errors: [],
      grants: [],
    });
    expect('grants' in projectedEmpty).to.equal(false);
  });

  it('forwards applied grants on ProvisionUserUseCase.execute() success, partialResult, and omits them when empty', async () => {
    const query = sinon.stub().callsFake(async (soql: string) => {
      if (soql.includes('FROM User WHERE'))
        return { records: [{ Id: '005user', IsActive: true, Username: 'alice@example.test' }] };
      if (soql.includes('FROM PermissionSet WHERE'))
        return { records: [{ Id: '0PS000000000001', Name: 'Support_User', Label: 'Support User' }] };
      if (soql.includes('FROM Group WHERE'))
        return { records: [{ Id: '00G000000000001', DeveloperName: 'Support_Queue', Name: 'Support Queue' }] };
      return { records: [] };
    });
    const baseRequest = {
      usersDoc: { users: [{ Username: 'alice@example.test', match: 'Username', personas: ['support'] }] },
      personasDoc: { personas: { support: { permissionSets: ['Support_User'], queues: ['Support_Queue'] } } },
      personasSupplied: true,
      fuzzyUsername: false,
    };
    const expectedGrants = [
      {
        type: 'Permission Set',
        targetId: '0PS000000000001',
        apiName: 'Support_User',
        label: 'Support User',
        refs: ['Support_User'],
        assignmentId: '0PaPS1',
      },
      {
        type: 'Queue',
        targetId: '00G000000000001',
        apiName: 'Support_Queue',
        label: 'Support Queue',
        refs: ['Support_Queue'],
        assignmentId: '011Q1',
      },
    ];

    const dryRunResult = await new ProvisionUserUseCase().execute({
      connection: { query, describe: sinon.stub().resolves({ fields: userFields }) } as never,
      ...baseRequest,
      dryRun: true,
    });
    expect('grants' in dryRunResult.users[0]).to.equal(false);

    const successConn = {
      query,
      describe: sinon.stub().resolves({ fields: userFields }),
      sobject: sinon.stub().callsFake((name: string) => {
        if (name === 'User') return { update: sinon.stub().resolves([{ success: true, id: '005user', errors: [] }]) };
        if (name === 'PermissionSetAssignment')
          return { create: sinon.stub().resolves([{ success: true, id: '0PaPS1', errors: [] }]) };
        return { create: sinon.stub().resolves([{ success: true, id: '011Q1', errors: [] }]) };
      }),
    } as never;
    const applied = await new ProvisionUserUseCase().execute({
      connection: successConn,
      ...baseRequest,
      dryRun: false,
    });
    expect(applied.users[0].status).to.equal('updated');
    expect(applied.users[0].grants).to.deep.equal(expectedGrants);

    const cause = new Error('socket hang up');
    const failingConn = {
      query,
      describe: sinon.stub().resolves({ fields: userFields }),
      sobject: sinon.stub().callsFake((name: string) => {
        if (name === 'User') return { update: sinon.stub().resolves([{ success: true, id: '005user', errors: [] }]) };
        if (name === 'PermissionSetAssignment')
          return { create: sinon.stub().resolves([{ success: true, id: '0PaPS1', errors: [] }]) };
        return { create: sinon.stub().rejects(cause) };
      }),
    } as never;
    const error = await new ProvisionUserUseCase()
      .execute({
        connection: failingConn,
        ...baseRequest,
        dryRun: false,
      })
      .then(
        () => undefined,
        (thrown: unknown) => thrown as WardenError
      );
    expect(error).to.include({ code: 'dml-failed' });
    const { partialResult } = error?.data as { partialResult: ProvisionResult };
    expect(partialResult.users[0].status).to.equal('failed');
    expect(partialResult.users[0].grants).to.deep.equal([expectedGrants[0]]);

    const emptyConn = {
      ...(lifecycleConnection() as object),
      sobject: sinon
        .stub()
        .withArgs('User')
        .returns({ update: sinon.stub().resolves([{ success: true, id: '005user', errors: [] }]) }),
    } as never;
    const emptyResult = await new ProvisionUserUseCase().execute({
      connection: emptyConn,
      usersDoc: { users: [{ Username: 'alice@example.test', match: 'Username' }] },
      personasSupplied: false,
      fuzzyUsername: false,
      dryRun: false,
    });
    expect('grants' in emptyResult.users[0]).to.equal(false);
  });

  it('keeps created users and cleans up after a cancellation between bulk create batches', async () => {
    const plan = await provision.plan(lifecycleConnection(), {
      usersDoc: provisionDocument,
      fuzzyUsername: false,
      cleanupOnFailure: true,
    });
    const [template] = plan.plans;
    delete template.existing;
    plan.plans = Array.from({ length: 201 }, (_, order) => ({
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
    const controller = new AbortController();
    let contacts = 0;
    const createContacts = sinon.spy(async (rows: unknown[]) =>
      rows.map(() => ({ success: true, id: `003${contacts++}`, errors: [] }))
    );
    const deleteContacts = sinon.spy(async (ids: string[]) => ids.map((id) => ({ success: true, id, errors: [] })));
    const createUsers = sinon.spy(async (rows: unknown[]) => {
      controller.abort();
      return rows.map((_, index) => ({ success: true, id: `005${index}`, errors: [] }));
    });
    const sobject = sinon
      .stub()
      .callsFake((name: string) =>
        name === 'Contact' ? { create: createContacts, delete: deleteContacts } : { create: createUsers }
      );

    const error = await provision.apply({ sobject } as never, plan, { signal: controller.signal }).then(
      () => undefined,
      (thrown: unknown) => thrown as WardenError
    );

    expect(error).to.include({ code: 'cancelled' });
    expect(createUsers.callCount).to.equal(1);
    const { partialResult, completedResults } = error?.data as {
      partialResult: ProvisionResult;
      completedResults: unknown[];
    };
    expect(completedResults).to.have.length(200);
    expect(partialResult.users).to.have.length(201);
    expect(partialResult.users[0].id).to.equal('0050');
    expect(partialResult.users[199].id).to.equal('005199');
    expect(partialResult.users[200].id).to.equal(undefined);
    expect(partialResult.summary.failed).to.equal(201);
    expect(deleteContacts.calledOnceWith(['003200'])).to.equal(true);
    expect(sobject.calledWith('UserLogin')).to.equal(false);
  });

  it('keeps records a User may link to when its create request threw', async () => {
    const plan = await provision.plan(lifecycleConnection(), {
      usersDoc: provisionDocument,
      fuzzyUsername: false,
      cleanupOnFailure: true,
    });
    const [template] = plan.plans;
    delete template.existing;
    template.target.ContactId = 'pending';
    plan.plans = Array.from({ length: 401 }, (_, order) => ({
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
    let contacts = 0;
    const createContacts = async (rows: unknown[]) =>
      rows.map(() => ({ success: true, id: `003${contacts++}`, errors: [] }));
    const deleteContacts = sinon.spy(async (ids: string[]) => ids.map((id) => ({ success: true, id, errors: [] })));
    const createUsers = sinon
      .stub()
      .onFirstCall()
      .callsFake(async (rows: unknown[]) => rows.map((_, index) => ({ success: true, id: `005${index}`, errors: [] })))
      .onSecondCall()
      .rejects(new Error('socket hang up'));
    const sobject = sinon
      .stub()
      .callsFake((name: string) =>
        name === 'Contact' ? { create: createContacts, delete: deleteContacts } : { create: createUsers }
      );

    const error = await provision.apply({ sobject } as never, plan).then(
      () => undefined,
      (thrown: unknown) => thrown as WardenError
    );

    expect(error).to.include({ code: 'dml-failed' });
    // Rows 200-399 were in the request that threw; only row 400 was never sent.
    expect(deleteContacts.calledOnceWith(['003400'])).to.equal(true);
  });

  it('reports the partial result when a follow-up read throws after users were saved', async () => {
    const plan = await provision.plan(lifecycleConnection(), {
      usersDoc: provisionDocument,
      fuzzyUsername: false,
    });
    const cause = new Error('socket hang up');
    const conn = {
      query: sinon.stub().rejects(cause),
      sobject: sinon.stub().returns({ update: sinon.stub().resolves([{ success: true, id: '005user', errors: [] }]) }),
    };

    const error = await provision.apply(conn as never, plan).then(
      () => undefined,
      (thrown: unknown) => thrown as WardenError
    );

    expect(error).to.include({ code: 'dml-failed', cause });
    const { partialResult } = error?.data as { partialResult: ProvisionResult };
    expect(partialResult.users[0]).to.include({ id: '005user', status: 'failed' });
    expect(partialResult.users[0].errors).to.deep.equal(['socket hang up']);
  });

  it('throws the partial result from ProvisionUserUseCase when a later User batch throws', async () => {
    const usernames = Array.from({ length: 201 }, (_, index) => `user${index}@example.test`);
    const conn = lifecycleConnection(
      usernames.map((Username, index) => ({ Id: `005${index}`, IsActive: true, Username }))
    ) as { sobject: sinon.SinonStub };
    const cause = new Error('socket hang up');
    const update = sinon
      .stub()
      .onFirstCall()
      .callsFake(async (rows: Array<{ Id: string }>) => rows.map(({ Id }) => ({ success: true, id: Id, errors: [] })))
      .onSecondCall()
      .rejects(cause);
    conn.sobject = sinon.stub().returns({ update });

    const error = await new ProvisionUserUseCase()
      .execute({
        connection: conn as never,
        usersDoc: { users: usernames.map((Username) => ({ Username, match: 'Username' })) },
        personasSupplied: false,
        fuzzyUsername: false,
        dryRun: false,
      })
      .then(
        () => undefined,
        (thrown: unknown) => thrown as WardenError
      );

    expect(error).to.include({ code: 'dml-failed' });
    expect((error?.cause as Error).cause).to.equal(cause);
    const { partialResult } = error?.data as { partialResult: ProvisionResult };
    expect(partialResult.users).to.have.length(201);
    expect(partialResult.users[0]).to.include({ id: '0050', status: 'failed' });
    expect(partialResult.users[200].errors).to.deep.equal(['socket hang up']);
  });

  it('exposes license shortfalls on the plan without interrupting planning', async () => {
    const conn = lifecycleConnection([]) as {
      query: sinon.SinonStub;
      describe: sinon.SinonStub;
    };
    conn.query.callsFake(async (soql: string) => {
      if (soql.includes('FROM Profile WHERE')) return { records: [{ Id: '00e000000000001', UserLicenseId: 'lic1' }] };
      if (soql.includes('FROM UserLicense WHERE'))
        return {
          records: [{ Id: 'lic1', MasterLabel: 'Limited', TotalLicenses: 0, UsedLicenses: 0, Status: 'Active' }],
        };
      return { records: [] };
    });
    const plan = await provision.plan(conn as never, {
      usersDoc: {
        users: [
          {
            FirstName: 'Alice',
            LastName: 'Example',
            Email: 'alice@example.test',
            Username: 'alice@example.test',
            TimeZoneSidKey: 'America/New_York',
            LocaleSidKey: 'en_US',
            EmailEncodingKey: 'UTF-8',
            LanguageLocaleKey: 'en_US',
            personas: ['baseline'],
          },
        ],
      },
      personasDoc: { personas: { baseline: { profile: '00e000000000001' } } },
      fuzzyUsername: false,
    });
    expect(plan.licenses).to.have.length(1);
    expect(plan.licenses[0]?.shortfall).to.equal(1);
    expect(plan.preview.licenses).to.have.length(1);
    expect(plan.preview.licenses?.[0]?.shortfall).to.equal(1);
    expect(plan.preview.users[0].status).to.not.equal('failed');
    expect(plan.preview.summary.warnings).to.equal(1);
    const create = sinon.stub().resolves([{ success: true, id: '005new', errors: [] }]);
    const result = await provision.apply(
      { ...conn, sobject: sinon.stub().withArgs('User').returns({ create }) } as never,
      JSON.parse(JSON.stringify(plan)) as ProvisionPlan
    );
    expect(result.summary.warnings).to.equal(1);
    expect(result.users[0].status).to.equal('created');
    expect(result).not.to.have.property('licenses');
  });

  for (const legacy of [false, true]) {
    it(`keeps each entry point's lookup concurrency (${legacy ? 'legacy' : 'callable'})`, async () => {
      let inFlight = 0;
      let maxInFlight = 0;
      const query = sinon.stub().callsFake(async (soql: string) => {
        maxInFlight = Math.max(maxInFlight, ++inFlight);
        await new Promise((resolve) => setImmediate(resolve));
        inFlight -= 1;
        return { records: soql.includes('FROM Profile WHERE') ? [{ Id: '00e000000000001' }] : [] };
      });
      const conn = { query, describe: sinon.stub().resolves({ fields: userFields }) } as never;
      const options = {
        usersDoc: { users: [{ Username: 'a@example.test', match: 'Username', personas: ['baseline'] }] },
        personasDoc: { personas: { baseline: { profile: '00e000000000001' } } },
        fuzzyUsername: false,
      };

      if (legacy) await new ProvisionUserUseCase().execute({ connection: conn, ...options, dryRun: true });
      else await provision.plan(conn, options);

      expect(maxInFlight > 1).to.equal(legacy);
    });
  }

  for (const dryRun of [true, false]) {
    it(`matches legacy provision JSON results (${dryRun ? 'dry run' : 'live'})`, async () => {
      const conn = {
        describe: sinon.stub().resolves({ fields: userFields }),
        query: sinon.stub().callsFake(async (soql: string) => {
          if (soql.includes('FROM User WHERE'))
            return {
              records: [
                { Id: '005alice', Name: 'Alice Example', Username: 'alice@example.test', IsActive: true },
                { Id: '005failed', Name: 'Failed Example', Username: 'failed@example.test', IsActive: true },
              ],
            };
          if (soql.includes('FROM Profile WHERE') && soql.includes('00e000000000001'))
            return { records: [{ Id: '00e000000000001', Name: 'Standard', UserLicenseId: 'lic1' }] };
          if (soql.includes('FROM UserLicense WHERE'))
            return {
              records: [{ Id: 'lic1', MasterLabel: 'Standard', TotalLicenses: 10, UsedLicenses: 0, Status: 'Active' }],
            };
          return { records: [] };
        }),
        sobject: sinon
          .stub()
          .withArgs('User')
          .returns({
            create: sinon.stub().resolves([{ success: true, id: '005new', errors: [] }]),
            update: sinon.stub().resolves([
              { success: true, id: '005alice', errors: [] },
              { success: false, errors: [{ message: 'Save rejected' }] },
            ]),
          }),
      };
      const options = {
        usersDoc: {
          users: [
            { Username: 'alice@example.test', match: 'Username', personas: ['baseline'] },
            { Username: 'failed@example.test', match: 'Username', personas: ['baseline'] },
            {
              Username: 'invalid@example.test',
              FirstName: 'Invalid',
              LastName: 'Example',
              match: 'Username',
              personas: ['unknown'],
            },
            {
              Username: 'new@example.test',
              FirstName: 'New',
              LastName: 'Example',
              Email: 'new@example.test',
              TimeZoneSidKey: 'America/New_York',
              LocaleSidKey: 'en_US',
              EmailEncodingKey: 'UTF-8',
              LanguageLocaleKey: 'en_US',
              personas: ['baseline'],
            },
          ],
        },
        personasDoc: { personas: { baseline: { profile: '00e000000000001' }, unused: { profile: 'Missing' } } },
        fuzzyUsername: false,
      };
      const plan = await provision.plan(conn as never, options);
      expect(conn.sobject.called).to.equal(false);
      const actual = dryRun
        ? plan.preview
        : await provision.apply(conn as never, JSON.parse(JSON.stringify(plan)) as ProvisionPlan);
      const expected = await new ProvisionUserUseCase().execute({ connection: conn as never, ...options, dryRun });
      expect(JSON.parse(JSON.stringify(actual))).to.deep.equal(JSON.parse(JSON.stringify(expected)));
      expect(actual.users.map((user) => user.username)).to.deep.equal([
        'alice@example.test',
        'failed@example.test',
        'invalid@example.test',
        'new@example.test',
      ]);
      expect(actual.users[2].matchValue).to.equal('invalid@example.test');
      expect(actual.users[3].matchedBy).to.equal(null);
      expect(actual.summary.warnings).to.equal(1);
      if (!dryRun) expect(actual.users[1].errors[0]).to.contain('Save rejected');
    });
  }

  it('preserves CSV source prefixes for validation and save failures through JSON-cloned plans', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'warden-provision-source-'));
    const usersPath = join(directory, 'users.csv');
    const personasPath = join(directory, 'personas.json');
    try {
      await writeFile(
        usersPath,
        [
          'Username,match,personas',
          'alice@example.test,Username,baseline',
          'invalid@example.test,Username,unknown',
        ].join('\n')
      );
      await writeFile(personasPath, JSON.stringify({ personas: { baseline: {} } }));
      const conn = {
        ...(lifecycleConnection() as { query: sinon.SinonStub; describe: sinon.SinonStub }),
        sobject: sinon
          .stub()
          .withArgs('User')
          .returns({
            update: sinon.stub().resolves([{ success: false, errors: [{ message: 'Save rejected' }] }]),
          }),
      };
      const plan = await provision.plan(conn as never, { usersPath, personasPath, fuzzyUsername: false });
      expect(plan.preview.users[1].errors[0]).to.contain(`${usersPath}:3 — `);
      const result = await provision.apply(conn as never, JSON.parse(JSON.stringify(plan)) as ProvisionPlan);
      expect(result.users[0].errors[0]).to.contain(`${usersPath}:2 — `);
      expect(result.users[0].errors[0]).to.contain('Save rejected');
      expect(result.users[1].errors).to.deep.equal(plan.preview.users[1].errors);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('accepts the internal personasSupplied override without a UI hint', async () => {
    expect(uiHints(provisionOptionsSchema)).not.to.have.property('personasSupplied');
    const options = provisionOptionsSchema.parse({
      usersDoc: { users: [{ Username: 'alice@example.test', match: 'Username', personas: ['unknown'] }] },
      personasSupplied: true,
    });
    expect(options.personasSupplied).to.equal(true);
    const conn = lifecycleConnection();
    const plan = await provision.plan(conn, options);
    const expected = await new ProvisionUserUseCase().execute({
      connection: conn,
      usersDoc: options.usersDoc,
      personasSupplied: options.personasSupplied,
      dryRun: true,
    });
    expect(JSON.parse(JSON.stringify(plan.preview))).to.deep.equal(JSON.parse(JSON.stringify(expected)));
    expect(plan.preview.users[0].status).to.equal('failed');
  });

  it('restores from a snapshot doc or a snapshot file path', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'warden-restore-'));
    try {
      const snapshotPath = join(directory, 'snapshot.json');
      await writeFile(snapshotPath, JSON.stringify(restoreDocument), 'utf8');
      const fromDocument = await restore.plan(lifecycleConnection(), { snapshotDoc: restoreDocument });
      const fromPath = await restore.plan(lifecycleConnection(), { snapshotPath });
      expect(JSON.parse(JSON.stringify(fromPath))).to.deep.equal(JSON.parse(JSON.stringify(fromDocument)));
      expect(fromPath.users).to.have.length(1);
      expect(fromPath.users[0].preview.status).to.equal('unchanged');
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('requires a snapshot document or path when restoring', async () => {
    try {
      await restore.plan(lifecycleConnection(), {});
      expect.fail('Expected missing snapshot error.');
    } catch (error) {
      expect(error).to.be.instanceOf(Error);
      expect((error as Error).message).to.equal('A snapshot document or path is required.');
    }
  });

  it('preserves restore identity review, mismatch warnings, and unchanged no-op previews', async () => {
    const conn = lifecycleConnection();
    const sobject = sinon.stub();
    (conn as { sobject: typeof sobject }).sobject = sobject;
    const plan = await restore.plan(conn, { snapshotDoc: restoreDocument });
    const user = plan.preview.users[0];

    expect(user.status).to.equal('unchanged');
    expect(user.actions).to.deep.equal([]);
    expect(user.identityReview?.snapshot.name).to.equal('Old Alice');
    expect(user.warnings).to.deep.equal(['Snapshot name "Old Alice" differs from org "Alice".']);
    expect(sobject.called).to.equal(false);
    expect(JSON.parse(JSON.stringify(plan))).to.deep.equal(plan);
  });

  it('applies a JSON-cloned restore plan with activation, unfreeze, and a permission set resolved on a later page', async () => {
    const query = sinon.stub().callsFake(async (soql: string) => {
      if (soql.includes('FROM User WHERE'))
        return {
          records: [
            {
              Id: '005user',
              IsActive: false,
              Name: 'Alice',
              Username: 'alice@example.test',
              Email: 'alice@example.test',
            },
          ],
        };
      if (soql.includes('FROM UserLogin WHERE'))
        return { records: [{ Id: '0LL1', UserId: '005user', IsFrozen: true }] };
      if (soql.includes('FROM PermissionSet WHERE'))
        return { records: [], done: false, nextRecordsUrl: '/permissions/2' };
      return { records: [] };
    });
    const conn = {
      query,
      queryMore: sinon
        .stub()
        .withArgs('/permissions/2')
        .resolves({
          records: [{ Id: '0PS1', Name: 'PS_Admin' }],
          done: true,
        }),
      describe: sinon.stub().resolves({ fields: userFields }),
    } as never;
    const plan = await restore.plan(conn, {
      snapshotDoc: {
        snapshotVersion: 1,
        users: [
          {
            match: 'Username',
            matchValue: 'alice@example.test',
            userId: '005old',
            name: 'Alice',
            username: 'alice@example.test',
            email: 'alice@example.test',
            IsActive: true,
            IsFrozen: false,
            permissionSets: ['PS_Admin'],
            permissionSetGroups: [],
            publicGroups: [],
            queues: [],
            permissionSetLicenses: [],
          },
        ],
      },
    });
    expect(plan.users[0].userUpdate).to.deep.equal({ Id: '005user', IsActive: true });
    expect(plan.users[0].loginUpdates).to.deep.equal([{ Id: '0LL1', IsFrozen: false }]);
    expect(plan.users[0].permissionSetAdds).to.deep.equal(['0PS1']);

    const cloned = JSON.parse(JSON.stringify(plan)) as RestorePlan;
    const userUpdate = sinon.stub().resolves([{ success: true }]);
    const loginUpdate = sinon.stub().resolves([{ success: true }]);
    const psaCreate = sinon.stub().resolves([{ success: true, id: '0PSA1' }]);
    const sobject = sinon.stub();
    sobject.withArgs('User').returns({ update: userUpdate });
    sobject.withArgs('UserLogin').returns({ update: loginUpdate });
    sobject.withArgs('PermissionSetAssignment').returns({ create: psaCreate });
    const result = await restore.apply({ sobject } as never, cloned);

    expect(userUpdate.calledOnceWith([{ Id: '005user', IsActive: true }], { allOrNone: false })).to.equal(true);
    expect(loginUpdate.calledOnceWith([{ Id: '0LL1', IsFrozen: false }], { allOrNone: false })).to.equal(true);
    expect(
      psaCreate.calledOnceWith([{ AssigneeId: '005user', PermissionSetId: '0PS1' }], { allOrNone: false })
    ).to.equal(true);
    expect(result.users[0].status).to.equal('changed');
    expect(result.users[0].actions.map((action) => action.key)).to.include.members([
      'activated',
      'unfrozen',
      'assignedPermissionSet',
    ]);
  });

  it('cancels a restore apply between users and does not write the remaining user', async () => {
    const query = sinon.stub().callsFake(async (soql: string) => {
      if (soql.includes('FROM User WHERE'))
        return {
          records: [
            { Id: '005alice', IsActive: false, Name: 'Alice', Username: 'alice@example.test' },
            { Id: '005bob', IsActive: false, Name: 'Bob', Username: 'bob@example.test' },
          ],
        };
      return { records: [] };
    });
    const conn = { query, describe: sinon.stub().resolves({ fields: userFields }) } as never;
    const plan = await restore.plan(conn, {
      snapshotDoc: {
        snapshotVersion: 1,
        users: [
          {
            match: 'Username',
            matchValue: 'alice@example.test',
            userId: '005old1',
            IsActive: true,
            IsFrozen: false,
            permissionSets: [],
            permissionSetGroups: [],
            publicGroups: [],
            queues: [],
            permissionSetLicenses: [],
          },
          {
            match: 'Username',
            matchValue: 'bob@example.test',
            userId: '005old2',
            IsActive: true,
            IsFrozen: false,
            permissionSets: [],
            permissionSetGroups: [],
            publicGroups: [],
            queues: [],
            permissionSetLicenses: [],
          },
        ],
      },
    });
    expect(plan.users).to.have.length(2);
    expect(plan.users[0].userUpdate).to.deep.equal({ Id: '005alice', IsActive: true });
    expect(plan.users[1].userUpdate).to.deep.equal({ Id: '005bob', IsActive: true });

    const cloned = JSON.parse(JSON.stringify(plan)) as RestorePlan;
    const controller = new AbortController();
    const update = sinon.stub().callsFake(async () => {
      controller.abort();
      return [{ success: true }];
    });
    const sobject = sinon.stub().withArgs('User').returns({ update });
    try {
      await restore.apply({ sobject } as never, cloned, { signal: controller.signal });
      expect.fail('Expected cancellation.');
    } catch (error) {
      expect((error as WardenError).code).to.equal('cancelled');
      expect(update.calledOnce).to.equal(true);
      const { partialResult } = (error as WardenError).data as { partialResult: LifecycleResult };
      expect(partialResult.users).to.have.length(1);
      expect(partialResult.users[0].actions).to.deep.equal([{ key: 'activated' }]);
    }
  });

  it('runs the diff verification branch in core and exposes its option', async () => {
    const result = await diff.run(lifecycleConnection(), {
      mode: 'persona',
      verify: true,
      usersDoc: { users: [{ Username: 'alice@example.test', match: 'Username', personas: ['baseline'] }] },
      personasDoc: { personas: { baseline: {} } },
    });

    expect(result).to.deep.equal([{ key: 'alice@example.test', conformant: true, violations: [] }]);
    const parsed = commandDescriptors
      .find((descriptor) => descriptor.id === 'diff')
      ?.optionsSchema.parse({
        mode: 'persona',
      }) as { verify: boolean };
    expect(parsed.verify).to.equal(false);
  });

  it('rejects an access request that combines target and sobject scopes', async () => {
    try {
      await access.run({} as never, { type: 'object', target: 'Account', sobject: 'Contact' });
      expect.fail('Expected a scope validation error.');
    } catch (error) {
      expect((error as WardenError).code).to.equal('errorAccessScopesMutuallyExclusive');
    }
  });

  it('covers read and reversible write use cases with progress events', async () => {
    const conn = lifecycleConnection();
    const snapshotEvents: string[] = [];
    await snapshot.run(
      conn,
      { user: 'Username:alice@example.test' },
      { onProgress: (event) => snapshotEvents.push(event.phase) }
    );
    expect(snapshotEvents).to.deep.equal(['start', 'complete']);

    const unfreezeEvents: string[] = [];
    await unfreeze.plan(
      conn,
      { user: 'Username:alice@example.test' },
      { onProgress: (event) => unfreezeEvents.push(event.phase) }
    );
    expect(unfreezeEvents).to.deep.equal(['start', 'complete']);

    const restoreEvents: string[] = [];
    await restore.apply(
      conn,
      {
        users: [],
        errors: [],
        warnings: [],
        preview: { summary: { total: 0, changed: 0, unchanged: 0, failed: 0 }, users: [] },
      },
      { onProgress: (event) => restoreEvents.push(event.phase) }
    );
    expect(restoreEvents).to.deep.equal(['apply', 'complete']);
  });
});

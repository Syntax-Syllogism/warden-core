import { expect } from 'chai';
import sinon from 'sinon';
import { access } from '../src/index.js';
import { LifecycleError } from '../src/lifecycle/errors.js';

const userFields = [
  { name: 'Username', createable: true, updateable: true, filterable: true, externalId: true },
  { name: 'Email', createable: true, updateable: true, filterable: true },
  { name: 'Name', createable: false, updateable: false, filterable: true },
];

const directAssignment = {
  PermissionSetId: '0PSDirect',
  PermissionSet: { Name: 'Direct_Access', Type: 'Regular', IsOwnedByProfile: false, Label: 'Direct Access' },
};

const fieldPermission = {
  ParentId: '0PSDirect',
  SobjectType: 'Account',
  Field: 'Account.Description',
  PermissionsRead: true,
  PermissionsEdit: false,
};

const objectPermission = {
  ParentId: '0PSDirect',
  SobjectType: 'Account',
  PermissionsRead: true,
  PermissionsCreate: false,
  PermissionsEdit: true,
  PermissionsDelete: false,
  PermissionsViewAllRecords: false,
  PermissionsModifyAllRecords: false,
};

type ConnOptions = {
  userRows?: Array<Record<string, unknown>>;
  assignments?: Array<Record<string, unknown>>;
  fieldPermissions?: Array<Record<string, unknown>>;
  objectPermissions?: Array<Record<string, unknown>>;
};

const createConn = ({
  userRows = [],
  assignments = [],
  fieldPermissions = [],
  objectPermissions = [],
}: ConnOptions = {}) => {
  const query = sinon.stub().callsFake(async (soql: string) => {
    if (soql.includes('FROM User WHERE')) return { done: true, records: userRows };
    if (soql.includes('FROM PermissionSetAssignment')) return { done: true, records: assignments };
    if (soql.includes('FROM FieldPermissions')) return { done: true, records: fieldPermissions };
    if (soql.includes('FROM ObjectPermissions')) return { done: true, records: objectPermissions };
    if (soql.includes('FROM PermissionSetGroupComponent')) return { done: true, records: [] };
    throw new Error(`Unexpected query: ${soql}`);
  });
  const describe = sinon.stub().callsFake(async (name: string) => {
    if (name === 'User') return { name: 'User', fields: userFields };
    if (name === 'Account') return { name: 'Account', fields: [{ name: 'Description' }] };
    throw new Error(`Unexpected describe: ${name}`);
  });
  return { query, describe };
};

describe('access use case', () => {
  it('resolves an access target directly without a user', async () => {
    const conn = createConn();
    const events: string[] = [];

    const result = await access.run(
      conn as never,
      { type: 'object', target: 'Account' },
      { onProgress: (event) => events.push(event.phase) }
    );

    expect(result).to.deep.equal({
      targetType: 'object',
      targetName: 'Account',
      sobjectType: 'Account',
      rows: [],
      stats: {
        totalActiveUsersWithAccess: 0,
        profileGrants: 0,
        permissionSetGrants: 0,
        permissionSetGroupGrants: 0,
      },
      warnings: [],
    });
    sinon.assert.calledOnceWithExactly(conn.describe, 'Account');
    sinon.assert.calledOnce(conn.query);
    expect(conn.query.firstCall.args[0]).to.include("FROM ObjectPermissions WHERE SobjectType = 'Account'");
    expect(events).to.deep.equal(['start', 'complete']);
  });

  it('resolves a user field target with exact row provenance', async () => {
    const conn = createConn({
      userRows: [{ Id: '005alice', IsActive: true, Name: 'Alice Example', Username: 'alice@example.test' }],
      assignments: [directAssignment],
      fieldPermissions: [fieldPermission],
    });

    const result = await access.run(conn as never, {
      type: 'field',
      target: 'Account.Description',
      user: 'Username:alice@example.test',
    });

    expect(result).to.deep.equal({
      targetType: 'field',
      targetName: 'Account.Description',
      sobjectType: 'Account',
      fieldApiName: 'Description',
      rows: [
        {
          userId: '005alice',
          userName: 'Alice Example',
          username: 'alice@example.test',
          targetType: 'field',
          targetName: 'Account.Description',
          assignmentType: 'PermissionSet',
          sourceId: '0PSDirect',
          sourceName: 'Direct_Access',
          sourceApiName: 'Direct_Access',
          sourceLabel: 'Direct Access',
          viaPermissionSetId: undefined,
          viaPermissionSetName: undefined,
          access: { kind: 'field', read: true, edit: false },
        },
      ],
      stats: {
        totalActiveUsersWithAccess: 1,
        profileGrants: 0,
        permissionSetGrants: 1,
        permissionSetGroupGrants: 0,
      },
      warnings: [],
    });
    sinon.assert.calledWith(conn.describe, 'User');
    expect(conn.query.firstCall.args[0]).to.include("FROM User WHERE Username IN ('alice@example.test')");
    expect(conn.query.lastCall.args[0]).to.include(
      "FROM FieldPermissions WHERE ParentId IN ('0PSDirect') AND SobjectType = 'Account' AND Field = 'Account.Description'"
    );
  });

  it('resolves a user field-scoped access with fallback identity values', async () => {
    const conn = createConn({
      userRows: [{ Id: '005bob', IsActive: true }],
      assignments: [directAssignment],
      fieldPermissions: [{ ...fieldPermission, Field: 'Account.Name', PermissionsEdit: true }],
    });

    const result = await access.run(conn as never, {
      type: 'field',
      sobject: 'Account',
      user: 'Id:005bob',
    });

    expect(result.targetType).to.equal('field');
    expect(result.targetName).to.equal('Account');
    expect(result.sobjectType).to.equal('Account');
    expect(result.fieldApiName).to.equal(undefined);
    expect(result.rows).to.have.lengthOf(1);
    expect(result.rows[0]).to.deep.include({
      userId: '005bob',
      userName: '005bob',
      username: '',
      targetType: 'field',
      targetName: 'Account.Name',
      assignmentType: 'PermissionSet',
      sourceId: '0PSDirect',
      access: { kind: 'field', read: true, edit: true },
    });
    expect(conn.query.firstCall.args[0]).to.include("FROM User WHERE Id IN ('005bob')");
  });

  it('resolves a user object-scoped access across object permissions', async () => {
    const conn = createConn({
      userRows: [{ Id: '005carol', IsActive: true, Name: 'Carol Example', Username: 'carol@example.test' }],
      assignments: [directAssignment],
      objectPermissions: [objectPermission],
    });

    const result = await access.run(conn as never, {
      type: 'object',
      sobject: 'Account',
      user: 'Username:carol@example.test',
    });

    expect(result).to.deep.include({
      targetType: 'object',
      targetName: 'Account',
      sobjectType: 'Account',
    });
    expect(result.rows).to.have.lengthOf(1);
    expect(result.rows[0]).to.deep.include({
      userId: '005carol',
      userName: 'Carol Example',
      username: 'carol@example.test',
      targetType: 'object',
      targetName: 'Account',
      assignmentType: 'PermissionSet',
      sourceId: '0PSDirect',
      access: {
        kind: 'object',
        read: true,
        create: false,
        edit: true,
        delete: false,
        viewAll: false,
        modifyAll: false,
      },
    });
    expect(result.stats).to.deep.equal({
      totalActiveUsersWithAccess: 1,
      profileGrants: 0,
      permissionSetGrants: 1,
      permissionSetGroupGrants: 0,
    });
  });

  it('requires an access target or user', async () => {
    const conn = createConn();

    const error = await access.run(conn as never, { type: 'object' }).then(
      () => undefined,
      (thrown: unknown) => thrown as Error
    );

    expect(error).to.be.instanceOf(Error);
    expect(error?.message).to.equal('An access target or user is required.');
    sinon.assert.notCalled(conn.describe);
    sinon.assert.notCalled(conn.query);
  });

  it('rejects sobject scope without an sobject or for unsupported access types', async () => {
    const conn = createConn();
    for (const options of [
      { type: 'field' as const, user: 'Username:alice@example.test' },
      { type: 'object' as const, user: 'Username:alice@example.test', sobject: '' },
      { type: 'tab' as const, user: 'Username:alice@example.test', sobject: 'Account' },
    ]) {
      // eslint-disable-next-line no-await-in-loop
      const error = await access.run(conn as never, options).then(
        () => undefined,
        (thrown: unknown) => thrown as Error
      );
      expect(error).to.be.instanceOf(Error);
      expect(error?.message).to.equal('SObject scope is only valid for field and object access.');
    }
    sinon.assert.notCalled(conn.describe);
    sinon.assert.notCalled(conn.query);
  });

  it('rejects an unknown user match field after describing User fields', async () => {
    const conn = createConn();

    const error = await access
      .run(conn as never, {
        type: 'object',
        target: 'Account',
        user: 'NoSuchField:alice@example.test',
      })
      .then(
        () => undefined,
        (thrown: unknown) => thrown as Error
      );

    expect(error).to.be.instanceOf(Error);
    expect(error?.message).to.equal('Invalid user match field "NoSuchField".');
    sinon.assert.calledWith(conn.describe, 'User');
    expect(conn.describe.callCount).to.equal(2);
    sinon.assert.notCalled(conn.query);
  });

  it('propagates invalid user flag syntax', async () => {
    const conn = createConn();

    const error = await access
      .run(conn as never, {
        type: 'object',
        target: 'Account',
        user: 'missing-colon',
      })
      .then(
        () => undefined,
        (thrown: unknown) => thrown as Error
      );

    expect(error).to.be.instanceOf(LifecycleError);
    expect((error as LifecycleError).code).to.equal('errorInvalidUserValue');
    expect(error?.message).to.equal('Invalid --user value "missing-colon". Expected field:value.');
    sinon.assert.calledWith(conn.describe, 'User');
    expect(conn.describe.callCount).to.equal(2);
    sinon.assert.notCalled(conn.query);
  });

  it('reports when the user match resolves no user', async () => {
    const conn = createConn({ userRows: [] });

    const error = await access
      .run(conn as never, {
        type: 'object',
        target: 'Account',
        user: 'Username:ghost@example.test',
      })
      .then(
        () => undefined,
        (thrown: unknown) => thrown as Error
      );

    expect(error).to.be.instanceOf(Error);
    expect(error?.message).to.equal('Username="ghost@example.test" matched no user');
    sinon.assert.calledOnce(conn.query);
    expect(conn.query.firstCall.args[0]).to.include("FROM User WHERE Username IN ('ghost@example.test')");
  });
});

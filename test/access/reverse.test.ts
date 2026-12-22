import type { Connection } from '@salesforce/core';
import { expect } from 'chai';
import sinon from 'sinon';
import { resolveReverseAccess } from '../../src/access/reverse.js';
import type { ValidatedAccessTarget } from '../../src/access/types.js';

const user = { Id: '005Audited', name: 'Audited User', username: 'audit@example.com' };
const target: ValidatedAccessTarget = {
  type: 'field',
  targetName: 'Account.Description',
  sobjectType: 'Account',
  fieldApiName: 'Description',
};
const groupAssignment = {
  PermissionSetGroupId: '0PGSupport',
  PermissionSetGroup: { DeveloperName: 'Support', MasterLabel: 'Support Team' },
};
const component = { PermissionSetGroupId: '0PGSupport', PermissionSetId: '0PSComponent' };
const fieldGrant = {
  ParentId: '0PSComponent',
  Field: 'Account.Description',
  PermissionsRead: true,
  PermissionsEdit: true,
};

const stubQuery = (routes: Record<string, unknown[]>) =>
  sinon.stub().callsFake(async (soql: string) => {
    const route = Object.keys(routes).find((fragment) => soql.includes(fragment));
    if (!route) throw new Error(`Unexpected query: ${soql}`);
    return { done: true, records: routes[route] };
  });

describe('resolveReverseAccess', () => {
  it('subtracts the muting permission set from only the group grant', async () => {
    const query = stubQuery({
      'FROM PermissionSetAssignment': [
        groupAssignment,
        { PermissionSetId: component.PermissionSetId, PermissionSet: { Name: 'Support_Fields', Type: 'Regular' } },
      ],
      "AND PermissionSet.Type = 'Muting'": [
        { PermissionSetGroupId: component.PermissionSetGroupId, PermissionSetId: '0PSMuting' },
      ],
      'FROM PermissionSetGroupComponent': [
        { ...component, PermissionSet: { Name: 'Support_Fields', Type: 'Regular' } },
      ],
      "ParentId IN ('0PSMuting')": [
        { ParentId: '0PSMuting', Field: fieldGrant.Field, PermissionsRead: false, PermissionsEdit: true },
      ],
      "ParentId IN ('0PSComponent')": [fieldGrant],
    });

    const result = await resolveReverseAccess({ query } as unknown as Connection, user, target);

    expect(result.rows.map(({ assignmentType, access }) => ({ assignmentType, access }))).to.have.deep.members([
      { assignmentType: 'PermissionSet', access: { kind: 'field', read: true, edit: true } },
      { assignmentType: 'PermissionSetGroup', access: { kind: 'field', read: true, edit: false } },
    ]);
  });

  it('resolves group components with an additional PermissionSet query when the relationship is absent', async () => {
    const query = stubQuery({
      'FROM PermissionSetAssignment': [groupAssignment],
      "AND PermissionSet.Type = 'Muting'": [],
      'FROM PermissionSetGroupComponent': [component],
      'FROM PermissionSet WHERE': [{ Id: component.PermissionSetId, Name: 'Support_Fields', Type: 'Regular' }],
      "ParentId IN ('0PSComponent')": [fieldGrant],
    });

    const result = await resolveReverseAccess({ query } as unknown as Connection, user, target);

    expect(result.rows).to.have.lengthOf(1);
    expect(result.rows[0]).to.deep.include({
      userId: user.Id,
      targetName: target.targetName,
      assignmentType: 'PermissionSetGroup',
      sourceId: component.PermissionSetGroupId,
      sourceName: 'Support Team',
      viaPermissionSetId: component.PermissionSetId,
      viaPermissionSetName: 'Support_Fields',
      access: { kind: 'field', read: true, edit: true },
    });
  });

  it('returns an empty result when the user has no grants', async () => {
    const query = stubQuery({ 'FROM PermissionSetAssignment': [] });

    const result = await resolveReverseAccess({ query } as unknown as Connection, user, target);

    expect(result.rows).to.deep.equal([]);
    expect(result.warnings).to.deep.equal([]);
    expect(result.stats).to.deep.equal({
      totalActiveUsersWithAccess: 0,
      profileGrants: 0,
      permissionSetGrants: 0,
      permissionSetGroupGrants: 0,
    });
    expect(query.callCount).to.equal(1);
  });

  it('subtracts object muting permissions from the group grant', async () => {
    const objectTarget: ValidatedAccessTarget = { type: 'object', targetName: 'Account', sobjectType: 'Account' };
    const query = stubQuery({
      'FROM PermissionSetAssignment': [groupAssignment],
      "AND PermissionSet.Type = 'Muting'": [
        { PermissionSetGroupId: component.PermissionSetGroupId, PermissionSetId: '0PSMuting' },
      ],
      'FROM PermissionSetGroupComponent': [
        { ...component, PermissionSet: { Name: 'Support_Objects', Type: 'Regular' } },
      ],
      "ParentId IN ('0PSMuting')": [
        {
          ParentId: '0PSMuting',
          PermissionsRead: false,
          PermissionsCreate: true,
          PermissionsEdit: false,
          PermissionsDelete: true,
          PermissionsViewAllRecords: false,
          PermissionsModifyAllRecords: true,
        },
      ],
      "ParentId IN ('0PSComponent')": [
        {
          ParentId: '0PSComponent',
          SobjectType: 'Account',
          PermissionsRead: true,
          PermissionsCreate: true,
          PermissionsEdit: true,
          PermissionsDelete: true,
          PermissionsViewAllRecords: true,
          PermissionsModifyAllRecords: true,
        },
      ],
    });

    const result = await resolveReverseAccess({ query } as unknown as Connection, user, objectTarget);

    expect(result.rows).to.have.lengthOf(1);
    expect(result.rows[0].access).to.deep.equal({
      kind: 'object',
      read: true,
      create: false,
      edit: true,
      delete: false,
      viewAll: true,
      modifyAll: false,
    });
    const mutingQuery = query
      .getCalls()
      .map((call) => call.args[0] as string)
      .find((soql) => soql.includes('Parent.IsOwnedByProfile = false'));
    expect(mutingQuery).to.equal(
      [
        'SELECT ParentId, PermissionsRead, PermissionsCreate, PermissionsEdit, PermissionsDelete, PermissionsViewAllRecords, PermissionsModifyAllRecords',
        'FROM ObjectPermissions',
        'WHERE Parent.IsOwnedByProfile = false',
        "AND ParentId IN ('0PSMuting')",
        "AND SobjectType = 'Account'",
      ].join(' ')
    );
  });

  it('combines object muting masks from every muting permission set in a group', async () => {
    const objectTarget: ValidatedAccessTarget = { type: 'object', targetName: 'Account', sobjectType: 'Account' };
    const query = stubQuery({
      'FROM PermissionSetAssignment': [groupAssignment],
      "AND PermissionSet.Type = 'Muting'": [
        { PermissionSetGroupId: component.PermissionSetGroupId, PermissionSetId: '0PSMutingA' },
        { PermissionSetGroupId: component.PermissionSetGroupId, PermissionSetId: '0PSMutingB' },
      ],
      'FROM PermissionSetGroupComponent': [
        { ...component, PermissionSet: { Name: 'Support_Objects', Type: 'Regular' } },
      ],
      "ParentId IN ('0PSMutingA','0PSMutingB')": [
        {
          ParentId: '0PSMutingA',
          PermissionsRead: true,
          PermissionsCreate: false,
          PermissionsDelete: false,
          PermissionsViewAllRecords: false,
          PermissionsModifyAllRecords: false,
        },
        {
          ParentId: '0PSMutingB',
          PermissionsRead: false,
          PermissionsCreate: true,
          PermissionsEdit: true,
          PermissionsDelete: true,
          PermissionsViewAllRecords: false,
          PermissionsModifyAllRecords: false,
        },
      ],
      "ParentId IN ('0PSComponent')": [
        {
          ParentId: '0PSComponent',
          SobjectType: 'Account',
          PermissionsRead: true,
          PermissionsCreate: true,
          PermissionsEdit: true,
          PermissionsDelete: true,
          PermissionsViewAllRecords: true,
          PermissionsModifyAllRecords: true,
        },
      ],
    });

    const result = await resolveReverseAccess({ query } as unknown as Connection, user, objectTarget);

    expect(result.rows).to.have.lengthOf(1);
    expect(result.rows[0].access).to.deep.equal({
      kind: 'object',
      read: false,
      create: false,
      edit: false,
      delete: false,
      viewAll: true,
      modifyAll: true,
    });
  });

  it('keeps direct object grants unmuted when the user has no permission set groups', async () => {
    const objectTarget: ValidatedAccessTarget = { type: 'object', targetName: 'Account', sobjectType: 'Account' };
    const query = stubQuery({
      'FROM PermissionSetAssignment': [
        { PermissionSetId: '0PSDirect', PermissionSet: { Name: 'Direct_Objects', Type: 'Regular' } },
      ],
      "ParentId IN ('0PSDirect')": [
        {
          ParentId: '0PSDirect',
          SobjectType: 'Account',
          PermissionsRead: true,
          PermissionsCreate: false,
          PermissionsEdit: true,
          PermissionsDelete: false,
          PermissionsViewAllRecords: false,
          PermissionsModifyAllRecords: false,
        },
        {
          ParentId: '0PSDirect',
          SobjectType: 'Account',
          PermissionsRead: false,
          PermissionsCreate: false,
          PermissionsEdit: false,
          PermissionsDelete: false,
          PermissionsViewAllRecords: false,
          PermissionsModifyAllRecords: false,
        },
      ],
    });

    const result = await resolveReverseAccess({ query } as unknown as Connection, user, objectTarget);

    expect(result.rows).to.have.lengthOf(1);
    expect(result.rows[0]).to.deep.include({
      assignmentType: 'PermissionSet',
      targetName: 'Account',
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
    expect(query.callCount).to.equal(2);
    expect(query.getCalls().some((call) => (call.args[0] as string).includes('Parent.IsOwnedByProfile'))).to.equal(
      false
    );
  });

  it('escapes quote-bearing user and target values and still returns the row', async () => {
    const query = stubQuery({
      "AssigneeId = '005O\\'Neil'": [
        { PermissionSetId: component.PermissionSetId, PermissionSet: { Name: 'Support_Fields', Type: 'Regular' } },
      ],
      "SobjectType = 'A\\'B' AND Field = 'A\\'B.C\\'D'": [{ ...fieldGrant, Field: "A'B.C'D" }],
    });

    const result = await resolveReverseAccess(
      { query } as unknown as Connection,
      { ...user, Id: "005O'Neil" },
      { type: 'field', targetName: "A'B.C'D", sobjectType: "A'B", fieldApiName: "C'D" }
    );

    expect(result.rows).to.have.length(1);
  });
});

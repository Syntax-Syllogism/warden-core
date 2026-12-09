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
});

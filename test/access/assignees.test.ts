import type { Connection } from '@salesforce/core';
import { expect } from 'chai';
import sinon from 'sinon';
import { resolveAssignees } from '../../src/access/assignees.js';
import type { EnabledAccess } from '../../src/access/types.js';

const permissionSet = { Id: '0PSComponent', Name: 'Support_Permissions', Type: 'Regular' };
const grants = new Map([[permissionSet.Id, { kind: 'enabled', enabled: true } satisfies EnabledAccess]]);
const parents = new Map([[permissionSet.Id, permissionSet]]);

describe('resolveAssignees', () => {
  it('attributes direct and group grants to active assignees across pages', async () => {
    const assignee = { Name: 'Support Agent', Username: 'agent@example.com', IsActive: true };
    const direct = { Id: '0PA1', AssigneeId: '005Active', Assignee: assignee, PermissionSetId: permissionSet.Id };
    const group = { Id: '0PA2', AssigneeId: '005Active', Assignee: assignee, PermissionSetGroupId: '0PGSupport' };
    const query = sinon.stub().callsFake(async (soql: string) => {
      if (soql.includes('FROM PermissionSetGroupComponent')) {
        return {
          done: true,
          records: [
            {
              PermissionSetId: permissionSet.Id,
              PermissionSetGroupId: group.PermissionSetGroupId,
              PermissionSetGroup: { DeveloperName: 'Support', MasterLabel: 'Support Team' },
            },
          ],
        };
      }
      if (soql.includes('AND PermissionSetId IN')) {
        return { done: false, records: [direct], nextRecordsUrl: '/assignments/page-2' };
      }
      if (soql.includes('AND PermissionSetGroupId IN')) return { done: true, records: [group] };
      throw new Error(`Unexpected query: ${soql}`);
    });
    const inactive = { ...direct, Id: '0PA3', AssigneeId: '005Inactive', Assignee: { IsActive: false } };
    const queryMore = sinon
      .stub()
      .withArgs('/assignments/page-2')
      .resolves({ done: true, records: [inactive] });
    const preparePsg = sinon.stub().resolves();
    const conn = { query, queryMore } as unknown as Connection;

    const rows = await resolveAssignees(conn, 'custom-permission', 'Audit', grants, parents, (grant) => grant, {
      preparePsg,
    });

    expect(rows).to.have.lengthOf(2);
    const directRow = rows.find((row) => row.assignmentType === 'PermissionSet');
    const groupRow = rows.find((row) => row.assignmentType === 'PermissionSetGroup');
    expect(directRow).to.deep.include({
      userId: '005Active',
      sourceId: permissionSet.Id,
      access: grants.get(permissionSet.Id),
    });
    expect(groupRow).to.deep.include({
      userId: '005Active',
      sourceId: '0PGSupport',
      sourceName: 'Support Team',
      sourceApiName: 'Support',
      viaPermissionSetId: permissionSet.Id,
      viaPermissionSetName: permissionSet.Name,
      access: grants.get(permissionSet.Id),
    });
    sinon.assert.calledOnceWithExactly(preparePsg, ['0PGSupport']);
    sinon.assert.calledOnceWithExactly(queryMore, '/assignments/page-2');
  });

  it('returns no rows and skips queries when there are no grants', async () => {
    const query = sinon.stub();
    const buildAccess = sinon.stub();

    const rows = await resolveAssignees(
      { query } as unknown as Connection,
      'custom-permission',
      'Audit',
      new Map(),
      new Map(),
      buildAccess
    );

    expect(rows).to.deep.equal([]);
    sinon.assert.notCalled(query);
    sinon.assert.notCalled(buildAccess);
  });
});

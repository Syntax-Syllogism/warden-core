import type { Connection } from '@salesforce/core';
import { expect } from 'chai';
import sinon from 'sinon';
import {
  ASSIGNMENT_QUERY_CONCURRENCY,
  groupMemberLabel,
  loadAssignmentState,
  permissionSetAssignmentLabel,
  permissionSetLicenseLabel,
  type GroupMemberRow,
  type PermissionSetAssignmentRow,
  type PermissionSetLicenseAssignRow,
} from '../../src/lifecycle/assignmentState.js';

describe('lifecycle assignmentState', () => {
  afterEach(() => {
    sinon.restore();
  });

  it('maps permission set assignments to group labels with group precedence', () => {
    const row: PermissionSetAssignmentRow = {
      Id: '0PA1',
      AssigneeId: '0051',
      PermissionSetId: '0PS1',
      PermissionSetGroupId: '0PG1',
      PermissionSet: { Name: 'Permission_Set', Label: 'Permission Set' },
      PermissionSetGroup: { DeveloperName: 'Permission_Set_Group', MasterLabel: 'Permission Set Group' },
    };

    expect(permissionSetAssignmentLabel(row)).to.deep.equal({
      id: '0PG1',
      apiName: 'Permission_Set_Group',
      label: 'Permission Set Group',
      type: 'PermissionSetGroup',
    });
  });

  it('maps standalone and unidentifiable permission set assignments', () => {
    const row: PermissionSetAssignmentRow = {
      Id: '0PA1',
      AssigneeId: '0051',
      PermissionSetId: '0PS1',
      PermissionSet: { Name: 'Permission_Set', Label: 'Permission Set' },
    };
    expect(permissionSetAssignmentLabel(row)).to.deep.equal({
      id: '0PS1',
      apiName: 'Permission_Set',
      label: 'Permission Set',
      type: 'PermissionSet',
    });
    expect(permissionSetAssignmentLabel({ Id: '0PA2', AssigneeId: '0051' })).to.equal(undefined);
  });

  it('maps group members and licenses, including missing relationships', () => {
    const queue: GroupMemberRow = {
      Id: '0GM1',
      GroupId: '00G1',
      UserOrGroupId: '0051',
      Group: { Type: 'Queue', DeveloperName: 'Case_Queue', Name: 'Case Queue' },
    };
    const regular: GroupMemberRow = { Id: '0GM2', GroupId: '00G2', UserOrGroupId: '0051', Group: { Type: 'Regular' } };
    const missingGroup: GroupMemberRow = { Id: '0GM3', GroupId: '00G3', UserOrGroupId: '0051' };
    const license: PermissionSetLicenseAssignRow = {
      Id: '0PLA1',
      AssigneeId: '0051',
      PermissionSetLicenseId: '0PL1',
    };

    expect(groupMemberLabel(queue)).to.deep.equal({
      id: '00G1',
      apiName: 'Case_Queue',
      label: 'Case Queue',
      type: 'Queue',
    });
    expect(groupMemberLabel(regular)).to.deep.equal({
      id: '00G2',
      apiName: undefined,
      label: undefined,
      type: 'PublicGroup',
    });
    expect(groupMemberLabel(missingGroup)).to.deep.equal({
      id: '00G3',
      apiName: undefined,
      label: undefined,
      type: 'PublicGroup',
    });
    expect(permissionSetLicenseLabel(license)).to.deep.equal({
      id: '0PL1',
      apiName: undefined,
      label: undefined,
      type: 'PermissionSetLicense',
    });
  });

  it('includes permission set assignments from subsequent pages', async () => {
    const first = { Id: '0PA1', AssigneeId: '0051', PermissionSetId: '0PS1' };
    const second = { Id: '0PA2', AssigneeId: '0051', PermissionSetId: '0PS2' };
    const conn = {
      query: sinon.stub().resolves({ records: [first], done: false, nextRecordsUrl: '/psa/2' }),
      queryMore: sinon
        .stub()
        .withArgs('/psa/2')
        .resolves({ records: [second], done: true }),
    };

    const state = await loadAssignmentState(conn as never, ['0051'], { permissionSetAssignments: true });

    expect(state.psaByUserId.get('0051')).to.deep.equal([first, second]);
  });

  it('batches assignment state queries by target ids', async () => {
    const ids = Array.from({ length: 101 }, (_, index) => `005xx000000${String(index).padStart(6, '0')}`);
    const conn = {
      query: sinon.stub().resolves({ records: [] }),
    };

    await loadAssignmentState(conn as never, ids, { groupMemberships: true });

    expect(conn.query.callCount).to.equal(2);
    expect(conn.query.firstCall.args[0]).to.include(ids[0]);
    expect(conn.query.firstCall.args[0]).to.not.include(ids[100]);
    expect(conn.query.secondCall.args[0]).to.include(ids[100]);
    expect(conn.query.firstCall.args[0]).to.include('Group.DeveloperName, Group.Name');

    await loadAssignmentState(conn as never, [ids[0]]);
    const queries = conn.query.args.map(([soql]) => soql as string);
    expect(queries.some((soql) => soql.includes('PermissionSet.Name, PermissionSet.Label'))).to.equal(true);
    expect(
      queries.some((soql) => soql.includes('PermissionSetLicense.DeveloperName, PermissionSetLicense.MasterLabel'))
    ).to.equal(true);
  });

  it('bounds in-flight chunk queries across row types for a large user set', async () => {
    const userIds = Array.from({ length: 2500 }, (_, index) => `005${String(index).padStart(15, '0')}`);
    let inFlight = 0;
    let maxInFlight = 0;
    const query = sinon.spy(async (soql: string) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setImmediate(resolve));
      inFlight -= 1;
      const ids = [...soql.matchAll(/'(005\d+)'/g)].map((match) => match[1]);
      const records = ids.map((id) => ({ Id: id, AssigneeId: id, UserOrGroupId: id }));
      return { done: true, totalSize: records.length, records };
    });

    const state = await loadAssignmentState({ query } as unknown as Connection, userIds, {
      permissionSetAssignments: true,
      groupMemberships: true,
    });

    expect(query.callCount).to.equal(50);
    expect(maxInFlight).to.equal(ASSIGNMENT_QUERY_CONCURRENCY);
    expect([...state.psaByUserId.keys()]).to.deep.equal(userIds);
    expect([...state.groupByUserId.keys()]).to.deep.equal(userIds);
    expect(state.userLoginByUserId.size).to.equal(0);
    expect(state.pslByUserId.size).to.equal(0);
  });
});

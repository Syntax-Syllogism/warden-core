import type { Connection } from '@salesforce/core';
import { expect } from 'chai';
import sinon from 'sinon';
import { executePersonaDiff, executeUserToUserDiff, partitionIds } from '../../src/lifecycle/userDiff.js';

describe('partitionIds', () => {
  const current = ['0PSShared', '0PSExtraZ', '0PSExtraA', '0PSExtraA'];
  const intended = ['0PSMissingZ', '0PSShared', '0PSMissingA', '0PSMissingA'];

  it('keeps extra assignments in the org in additive mode', () => {
    expect(partitionIds(current, intended, 'additive')).to.deep.equal({
      adds: ['0PSMissingA', '0PSMissingZ'],
      removes: [],
      inBoth: ['0PSShared'],
      onlyInOrg: ['0PSExtraA', '0PSExtraZ'],
      mode: 'additive',
    });
  });

  it('reports extra assignments as removals in sync mode', () => {
    expect(partitionIds(current, intended, 'sync')).to.deep.equal({
      adds: ['0PSMissingA', '0PSMissingZ'],
      removes: ['0PSExtraA', '0PSExtraZ'],
      inBoth: ['0PSShared'],
      onlyInOrg: [],
      mode: 'sync',
    });
  });
});

describe('executeUserToUserDiff', () => {
  it('reports profile and role mismatches in the user and tabular results', async () => {
    const user = { Id: '005Current', Name: 'Current User', Username: 'current@example.com' };
    const against = { Id: '005Intended', Name: 'Intended User', Username: 'intended@example.com' };
    const describe = sinon
      .stub()
      .withArgs('User')
      .resolves({ fields: [{ name: 'Username', filterable: true }] });
    const query = sinon.stub().callsFake(async (soql: string) => {
      if (soql.includes('FROM User WHERE Username IN')) return { done: true, records: [user, against] };
      if (soql.includes('FROM PermissionSetAssignment') || soql.includes('FROM GroupMember')) {
        return { done: true, records: [] };
      }
      if (soql.includes('Profile.Name, UserRoleId, UserRole.Name FROM User WHERE Id IN')) {
        return {
          done: true,
          records: [
            { Id: user.Id, ProfileId: '00eCurrent', UserRoleId: '00ECurrent' },
            { Id: against.Id, ProfileId: '00eIntended', UserRoleId: '00EIntended' },
          ],
        };
      }
      throw new Error(`Unexpected query: ${soql}`);
    });

    const result = await executeUserToUserDiff({
      connection: { describe, query } as unknown as Connection,
      user: `Username:${user.Username}`,
      against: `Username:${against.Username}`,
    });

    expect(result.summary).to.deep.equal({ total: 1, compared: 1, wouldCreate: 0, failed: 0, changed: 1 });
    expect(result.users[0]).to.deep.include({
      id: user.Id,
      profile: { current: '00eCurrent', intended: '00eIntended', matches: false },
      role: { current: '00ECurrent', intended: '00EIntended', matches: false },
    });
    expect(
      result.rows.map(({ category, kind, valueBefore, valueAfter }) => ({ category, kind, valueBefore, valueAfter }))
    ).to.have.deep.members([
      { category: 'profile', kind: 'profile', valueBefore: '00eCurrent', valueAfter: '00eIntended' },
      { category: 'role', kind: 'role', valueBefore: '00ECurrent', valueAfter: '00EIntended' },
    ]);
  });
});

describe('executePersonaDiff', () => {
  it('reports missing users as would-create with resolved profile, role, and assignments', async () => {
    const describe = sinon.stub().callsFake(async (sobject: string) => {
      if (sobject !== 'User') throw new Error(`Unexpected describe: ${sobject}`);
      return {
        name: 'User',
        queryable: true,
        fields: [
          { name: 'Username', createable: true, updateable: true, filterable: true, type: 'string' },
          { name: 'FirstName', createable: true, updateable: true, filterable: true, type: 'string' },
          { name: 'LastName', createable: true, updateable: true, filterable: true, type: 'string' },
          { name: 'Email', createable: true, updateable: true, filterable: true, type: 'email' },
          { name: 'ProfileId', createable: true, updateable: true, filterable: true, type: 'reference' },
          { name: 'UserRoleId', createable: true, updateable: true, filterable: true, type: 'reference' },
        ],
        recordTypeInfos: [],
      };
    });
    const query = sinon.stub().callsFake(async (soql: string) => {
      if (soql.includes('FROM Profile WHERE')) {
        return { done: true, records: [{ Id: '00e000000000001AAA', Name: 'Standard User' }] };
      }
      if (soql.includes('FROM UserRole WHERE')) {
        return { done: true, records: [{ Id: '00E000000000001AAA', DeveloperName: 'CEO', Name: 'CEO' }] };
      }
      if (soql.includes('FROM PermissionSet WHERE')) {
        return {
          done: true,
          records: [{ Id: '0PS000000000001AAA', Name: 'CRM_User', Label: 'CRM User' }],
        };
      }
      if (soql.includes('FROM PermissionSetGroup WHERE')) {
        return {
          done: true,
          records: [{ Id: '0PG000000000001AAA', DeveloperName: 'Sales_Cloud', MasterLabel: 'Sales Cloud' }],
        };
      }
      if (soql.includes('FROM Group WHERE') && soql.includes("Type = 'Regular'")) {
        return {
          done: true,
          records: [{ Id: '00G000000000001AAA', DeveloperName: 'All_Employees', Name: 'All Employees' }],
        };
      }
      if (soql.includes('FROM Group WHERE') && soql.includes("Type = 'Queue'")) {
        return {
          done: true,
          records: [{ Id: '00G000000000002AAA', DeveloperName: 'Support_Queue', Name: 'Support Queue' }],
        };
      }
      return { done: true, records: [] };
    });

    const result = await executePersonaDiff({
      connection: { describe, query } as unknown as Connection,
      usersDoc: {
        users: [
          {
            Username: 'jane.doe@example.com',
            FirstName: 'Jane',
            LastName: 'Doe',
            personas: ['Standard'],
          },
          {
            Username: 'solo@example.com',
            LastName: 'Solo',
            personas: ['Standard'],
          },
          {
            Username: 'empty@example.com',
            FirstName: '',
            LastName: 'Blank',
            personas: ['Standard'],
          },
        ],
      },
      personasDoc: {
        personas: {
          Standard: {
            profile: 'Standard User',
            role: 'CEO',
            permissionSets: ['CRM_User'],
            permissionSetGroups: ['Sales_Cloud'],
            publicGroups: ['All_Employees'],
            queues: ['Support_Queue'],
          },
        },
      },
    });

    expect(result.summary).to.deep.equal({ total: 3, compared: 0, wouldCreate: 3, failed: 0, changed: 3 });
    expect(result.warnings).to.deep.equal([]);
    expect(result.users).to.deep.equal([
      {
        key: 'jane.doe@example.com',
        userName: 'Jane Doe',
        username: 'jane.doe@example.com',
        personas: ['Standard'],
        matchedBy: null,
        status: 'would-create',
        profile: { current: null, intended: '00e000000000001AAA', matches: false },
        role: { current: null, intended: '00E000000000001AAA', matches: false },
        assignments: {
          permissionSets: { adds: ['0PS000000000001AAA'], removes: [], inBoth: [], onlyInOrg: [], mode: 'additive' },
          permissionSetGroups: {
            adds: ['0PG000000000001AAA'],
            removes: [],
            inBoth: [],
            onlyInOrg: [],
            mode: 'additive',
          },
          publicGroups: { adds: ['00G000000000001AAA'], removes: [], inBoth: [], onlyInOrg: [], mode: 'additive' },
          queues: { adds: ['00G000000000002AAA'], removes: [], inBoth: [], onlyInOrg: [], mode: 'additive' },
        },
        errors: [],
      },
      {
        key: 'solo@example.com',
        userName: 'Solo',
        username: 'solo@example.com',
        personas: ['Standard'],
        matchedBy: null,
        status: 'would-create',
        profile: { current: null, intended: '00e000000000001AAA', matches: false },
        role: { current: null, intended: '00E000000000001AAA', matches: false },
        assignments: {
          permissionSets: { adds: ['0PS000000000001AAA'], removes: [], inBoth: [], onlyInOrg: [], mode: 'additive' },
          permissionSetGroups: {
            adds: ['0PG000000000001AAA'],
            removes: [],
            inBoth: [],
            onlyInOrg: [],
            mode: 'additive',
          },
          publicGroups: { adds: ['00G000000000001AAA'], removes: [], inBoth: [], onlyInOrg: [], mode: 'additive' },
          queues: { adds: ['00G000000000002AAA'], removes: [], inBoth: [], onlyInOrg: [], mode: 'additive' },
        },
        errors: [],
      },
      {
        key: 'empty@example.com',
        userName: 'Blank',
        username: 'empty@example.com',
        personas: ['Standard'],
        matchedBy: null,
        status: 'would-create',
        profile: { current: null, intended: '00e000000000001AAA', matches: false },
        role: { current: null, intended: '00E000000000001AAA', matches: false },
        assignments: {
          permissionSets: { adds: ['0PS000000000001AAA'], removes: [], inBoth: [], onlyInOrg: [], mode: 'additive' },
          permissionSetGroups: {
            adds: ['0PG000000000001AAA'],
            removes: [],
            inBoth: [],
            onlyInOrg: [],
            mode: 'additive',
          },
          publicGroups: { adds: ['00G000000000001AAA'], removes: [], inBoth: [], onlyInOrg: [], mode: 'additive' },
          queues: { adds: ['00G000000000002AAA'], removes: [], inBoth: [], onlyInOrg: [], mode: 'additive' },
        },
        errors: [],
      },
    ]);
  });
});

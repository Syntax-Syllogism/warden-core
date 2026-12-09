import type { Connection } from '@salesforce/core';
import { expect } from 'chai';
import sinon from 'sinon';
import { executeUserToUserDiff, partitionIds } from '../../src/lifecycle/userDiff.js';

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

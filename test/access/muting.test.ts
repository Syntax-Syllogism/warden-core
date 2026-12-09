import type { Connection } from '@salesforce/core';
import { expect } from 'chai';
import sinon from 'sinon';
import { combinePsgMuting, loadPsgMuting } from '../../src/access/muting.js';

describe('permission set group muting', () => {
  it('loads unique masks and combines the masks for the requested group', async () => {
    const query = sinon.stub().callsFake(async (soql: string) => {
      expect(soql).to.include('FROM PermissionSetGroupComponent');
      expect(soql).to.include("WHERE PermissionSetGroupId IN ('0PGSales','0PGSupport')");
      expect(soql).to.include("AND PermissionSet.Type = 'Muting'");
      return {
        done: true,
        records: [
          { PermissionSetGroupId: '0PGSales', PermissionSetId: '0PSSharedMask' },
          { PermissionSetGroupId: '0PGSales', PermissionSetId: '0PSSalesMask' },
          { PermissionSetGroupId: '0PGSupport', PermissionSetId: '0PSSharedMask' },
        ],
      };
    });
    const masks = new Map([
      ['0PSSharedMask', ['edit']],
      ['0PSSalesMask', ['delete']],
    ]);
    const loadMasks = sinon.stub().resolves(masks);
    const combine = (left: string[], right: string[]): string[] => [...left, ...right];

    const state = await loadPsgMuting<string[]>(
      { query } as unknown as Connection,
      ['0PGSales', '0PGSupport'],
      loadMasks
    );

    sinon.assert.calledOnceWithExactly(loadMasks, ['0PSSharedMask', '0PSSalesMask']);
    expect(state.permissionSetIdsByGroup).to.deep.equal(
      new Map([
        ['0PGSales', ['0PSSharedMask', '0PSSalesMask']],
        ['0PGSupport', ['0PSSharedMask']],
      ])
    );
    expect(combinePsgMuting('0PGSales', state, [], combine)).to.deep.equal(['edit', 'delete']);
    expect(combinePsgMuting('0PGSupport', state, [], combine)).to.deep.equal(['edit']);
    expect(combinePsgMuting(undefined, state, [], combine)).to.deep.equal([]);
  });

  it('returns empty muting state without loading components or masks when no groups are assigned', async () => {
    const query = sinon.stub();
    const loadMasks = sinon.stub();

    const state = await loadPsgMuting({ query } as unknown as Connection, [], loadMasks);

    expect(state.permissionSetIdsByGroup.size).to.equal(0);
    expect(state.masksByPermissionSetId.size).to.equal(0);
    sinon.assert.notCalled(query);
    sinon.assert.notCalled(loadMasks);
  });
});

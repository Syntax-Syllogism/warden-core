import { expect } from 'chai';
import type { AssignmentCategoryDelta } from '../../src/provisioning/assignmentPlan.js';
import type { UserAssignmentDiff, UserDiffResult } from '../../src/lifecycle/userDiff.js';
import { verifyUserDiff } from '../../src/lifecycle/conformance.js';
import { lifecycleMessage } from '../../src/lifecycle/messages.js';

const emptyCategory = (mode?: 'additive' | 'sync'): AssignmentCategoryDelta => ({
  adds: [],
  removes: [],
  inBoth: [],
  onlyInOrg: [],
  ...(mode ? { mode } : {}),
});

const makeUser = (key: string, overrides: Partial<UserAssignmentDiff> = {}): UserAssignmentDiff => ({
  key,
  status: 'compared',
  profile: { matches: true },
  role: { matches: true },
  assignments: {
    permissionSets: emptyCategory('additive'),
    permissionSetGroups: emptyCategory('additive'),
    publicGroups: emptyCategory('additive'),
    queues: emptyCategory('additive'),
  },
  errors: [],
  ...overrides,
});

describe('user diff conformance', () => {
  it('fills missing template arguments and preserves unknown message keys', () => {
    expect(lifecycleMessage('verify.violation.role', ['Sales'])).to.equal('role mismatch: Sales -> ');
    expect(lifecycleMessage('verify.violation.unknown')).to.equal('verify.violation.unknown');
  });

  it('reports each conformance status without changing the diff result', () => {
    const result: UserDiffResult = {
      summary: { total: 5, compared: 3, wouldCreate: 1, failed: 1, changed: 2 },
      warnings: [],
      rows: [],
      users: [
        makeUser('conformant'),
        makeUser('missing', {
          assignments: {
            permissionSets: { ...emptyCategory('additive'), adds: ['MissingPerm'] },
            permissionSetGroups: emptyCategory('additive'),
            publicGroups: emptyCategory('additive'),
            queues: emptyCategory('additive'),
          },
        }),
        makeUser('extra', {
          profile: { matches: false, current: 'Current Profile', intended: 'Intended Profile' },
          role: { matches: false, current: 'Current Role', intended: 'Intended Role' },
          assignments: {
            permissionSets: { ...emptyCategory('sync'), removes: ['ExtraPerm'] },
            permissionSetGroups: emptyCategory('additive'),
            publicGroups: emptyCategory('additive'),
            queues: emptyCategory('additive'),
          },
        }),
        makeUser('would-create', { status: 'would-create' }),
        makeUser('failed', { status: 'failed', errors: ['validation failed'] }),
      ],
    };

    expect(verifyUserDiff(result, lifecycleMessage)).to.deep.equal([
      { key: 'conformant', conformant: true, violations: [] },
      { key: 'missing', conformant: false, violations: ['permissionSets missing: MissingPerm'] },
      {
        key: 'extra',
        conformant: false,
        violations: [
          'profile mismatch: Current Profile -> Intended Profile',
          'role mismatch: Current Role -> Intended Role',
          'permissionSets extra (sync): ExtraPerm',
        ],
      },
      { key: 'would-create', conformant: false, violations: ['user not found'] },
      { key: 'failed', conformant: false, violations: ['error: validation failed'] },
    ]);
    expect(result.users).to.have.length(5);
  });
});

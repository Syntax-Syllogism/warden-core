import { expect } from 'chai';
import { displayValue, renderUserDiffCsv, renderUserDiffHuman } from '../src/lifecycle/diffOutput.js';
import type { LabelMap } from '../src/lifecycle/types.js';
import type { UserAssignmentDiff, UserDiffResult } from '../src/lifecycle/userDiff.js';
import type { AssignmentCategoryDelta, AssignmentDelta } from '../src/provisioning/assignmentPlan.js';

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

const category = (values: Partial<AssignmentCategoryDelta> = {}): AssignmentCategoryDelta => ({
  adds: [],
  removes: [],
  inBoth: [],
  onlyInOrg: [],
  ...values,
});

const assignments = (overrides: Partial<AssignmentDelta> = {}): AssignmentDelta => ({
  permissionSets: category(),
  permissionSetGroups: category(),
  publicGroups: category(),
  queues: category(),
  ...overrides,
});

const summary = { total: 1, compared: 1, wouldCreate: 0, failed: 0, changed: 0 };

const makeResult = (overrides: Partial<UserDiffResult> = {}): UserDiffResult => ({
  summary,
  users: [],
  rows: [],
  warnings: [],
  ...overrides,
});

const labels: LabelMap = {
  '0PSAdd': { id: '0PSAdd', apiName: 'Add_Perms', label: 'Add Perms', type: 'PermissionSet' },
  '0PSRemove': { id: '0PSRemove', apiName: 'Remove_Perms', label: 'Remove Perms', type: 'PermissionSet' },
  '00eOld': { id: '00eOld', apiName: 'Old_Profile', label: 'Old Profile', type: 'Profile' },
  '00eNew': { id: '00eNew', apiName: 'New_Profile', label: 'New Profile', type: 'Profile' },
  '00ROld': { id: '00ROld', apiName: 'Old_Role', label: 'Old Role', type: 'UserRole' },
  '00RNew': { id: '00RNew', label: 'New Role', type: 'UserRole' },
  '00GAdd': { id: '00GAdd', apiName: 'Add_Group', label: 'Add Group', type: 'PublicGroup' },
  '00GBoth': { id: '00GBoth', apiName: 'Both_Group', label: 'Both Group', type: 'PublicGroup' },
  '00GExtra': { id: '00GExtra', label: 'Extra Group', type: 'PublicGroup' },
  '00QAdd': { id: '00QAdd', apiName: 'Queue_Add', type: 'Queue' },
};

describe('diff output', () => {
  it('renders diff rows with direct, fallback, and missing labels', () => {
    const csv = renderUserDiffCsv(
      makeResult({
        labels,
        rows: [
          {
            userKey: 'Username:alice@example.test',
            userId: '005Alice',
            userName: 'Alice',
            username: 'alice@example.test',
            category: 'permissionSets',
            kind: 'add',
            value: '0PSAdd',
            mode: 'sync',
            valueBefore: 'before',
            valueAfter: 'after',
          },
          {
            userKey: 'Username:bob@example.test',
            userId: '',
            category: 'profile',
            kind: 'profile',
            value: '00eOld -> 00eNew',
            valueAfter: '00eNew',
          },
          {
            userKey: 'Username:carol@example.test',
            userId: '005Carol',
            userName: 'Carol',
            username: 'carol@example.test',
            category: 'queues',
            kind: 'remove',
            value: '00QMissing',
          },
        ],
      })
    );

    expect(csv).to.equal(
      'userKey,userId,category,kind,value,mode,userName,username,valueApiName,valueLabel,valueType,valueBefore,valueAfter\n' +
        'Username:alice@example.test,005Alice,permissionSets,add,0PSAdd,sync,Alice,alice@example.test,Add_Perms,Add Perms,PermissionSet,before,after\n' +
        'Username:bob@example.test,,profile,profile,00eOld -> 00eNew,,,,New_Profile,New Profile,Profile,,00eNew\n' +
        'Username:carol@example.test,005Carol,queues,remove,00QMissing,,Carol,carol@example.test,,,,,'
    );
  });

  it('renders diff rows with omitted labels and no valueAfter', () => {
    expect(
      renderUserDiffCsv(
        makeResult({
          labels: undefined,
          rows: [
            {
              userKey: 'Username:dave@example.test',
              userId: '',
              category: 'role',
              kind: 'role',
              value: '00ROld -> 00RNew',
              valueAfter: '00RNew',
            },
          ],
        })
      )
    ).to.equal(
      'userKey,userId,category,kind,value,mode,userName,username,valueApiName,valueLabel,valueType,valueBefore,valueAfter\n' +
        'Username:dave@example.test,,role,role,00ROld -> 00RNew,,,,,,,,00RNew'
    );
  });

  it('formats labeled values with available api names and labels', () => {
    const valueLabels: LabelMap = {
      both: { id: 'both', apiName: 'Alpha_Perms', label: 'Alpha Perms', type: 'PermissionSet' },
      same: { id: 'same', apiName: 'Same_Name', label: 'Same_Name', type: 'Profile' },
      apiOnly: { id: 'apiOnly', apiName: 'API_Only' },
      labelOnly: { id: 'labelOnly', label: 'Label Only' },
      blank: { id: 'blank' },
    };
    const output = makeResult({ labels: valueLabels });

    expect(displayValue(output, 'both')).to.equal('Alpha_Perms (Alpha Perms)');
    expect(displayValue(output, 'same')).to.equal('Same_Name');
    expect(displayValue(output, 'apiOnly')).to.equal('API_Only');
    expect(displayValue(output, 'labelOnly')).to.equal('Label Only');
    expect(displayValue(output, 'blank')).to.equal('blank');
    expect(displayValue(output, 'missing')).to.equal('missing');
    expect(displayValue(makeResult({ labels: undefined }), 'missing')).to.equal('missing');
  });

  it('renders human summaries, warnings, user fields, errors, and assignment diffs', () => {
    const alice: UserAssignmentDiff = {
      key: 'Username:alice@example.test',
      id: '005Alice',
      userName: 'Alice',
      username: 'alice@example.test',
      matchedBy: 'Username',
      status: 'compared',
      profile: { current: '00eOld', intended: '00eNew', matches: false },
      role: { current: '00ROld', intended: '00RNew', matches: false },
      assignments: assignments({
        permissionSets: category({ adds: ['0PSAdd'], removes: ['0PSRemove'], mode: 'sync' }),
        publicGroups: category({
          adds: ['00GAdd'],
          inBoth: ['00GBoth'],
          onlyInOrg: ['00GExtra'],
          mode: 'additive',
        }),
        queues: category({ adds: ['00QAdd'] }),
      }),
      errors: ['first error', 'second error'],
    };
    const bob: UserAssignmentDiff = {
      key: 'Username:bob@example.test',
      status: 'failed',
      profile: { matches: true },
      role: { matches: true },
      assignments: assignments(),
      errors: [],
    };
    const input = makeResult({
      summary: { total: 4, compared: 1, wouldCreate: 1, failed: 1, changed: 2 },
      warnings: ['first warning', 'second warning'],
      users: [alice, bob],
      labels,
    });
    const calls: Array<{ key: string; args: string[] | undefined }> = [];
    const lookup = (key: string, args?: string[]): string => {
      calls.push({ key, args });
      return key === 'info.summary' ? `summary ${(args ?? []).join('/')}` : key;
    };

    const concise = renderUserDiffHuman(input, lookup);

    expect(concise).to.equal(
      [
        'summary 4/2/1',
        'warning: first warning',
        'warning: second warning',
        '',
        'Username:alice@example.test (005Alice): compared',
        '  error: first error',
        '  error: second error',
        '  profile: Old_Profile (Old Profile) -> New_Profile (New Profile)',
        '  role: Old_Role (Old Role) -> New Role',
        '  permissionSets (sync):',
        '    + Add_Perms (Add Perms)',
        '    - Remove_Perms (Remove Perms)',
        '  publicGroups (additive):',
        '    + Add_Group (Add Group)',
        '    extra Extra Group',
        '  queues:',
        '    + Queue_Add',
        '',
        'Username:bob@example.test: failed',
      ].join('\n')
    );
    expect(calls).to.deep.equal([{ key: 'info.summary', args: ['4', '2', '1'] }]);

    const verbose = renderUserDiffHuman(input, lookup, { verbose: true });
    expect(verbose).to.equal(
      [
        'summary 4/2/1',
        'warning: first warning',
        'warning: second warning',
        '',
        'Username:alice@example.test (005Alice): compared',
        '  error: first error',
        '  error: second error',
        '  profile: Old_Profile (Old Profile) -> New_Profile (New Profile)',
        '  role: Old_Role (Old Role) -> New Role',
        '  permissionSets (sync):',
        '    + Add_Perms (Add Perms)',
        '    - Remove_Perms (Remove Perms)',
        '  publicGroups (additive):',
        '    + Add_Group (Add Group)',
        '    = Both_Group (Both Group)',
        '    extra Extra Group',
        '  queues:',
        '    + Queue_Add',
        '',
        'Username:bob@example.test: failed',
      ].join('\n')
    );
    expect(calls).to.have.length(2);
    expect(concise).not.to.include('    = Both_Group (Both Group)');
  });
});

describe('renderUserDiffHuman', () => {
  const lookup = (key: string, args: string[] = []): string =>
    key === 'info.summary' ? `summary ${args.join('/')}` : key;

  it('renders summary, warnings, user details, field diffs, and assignment categories', () => {
    const result: UserDiffResult = {
      summary: { total: 2, compared: 1, wouldCreate: 0, failed: 1, changed: 1 },
      warnings: ['first warning', 'second warning'],
      rows: [],
      users: [
        makeUser('alice', {
          id: '005A',
          status: 'compared',
          profile: { matches: false, current: 'p1', intended: 'p2' },
          role: { matches: false, current: 'r1', intended: 'r2' },
          errors: ['lookup failed', 'another error'],
          assignments: {
            permissionSets: { adds: ['ps1'], removes: ['psGone'], inBoth: ['ps2'], onlyInOrg: ['ps3'], mode: 'sync' },
            permissionSetGroups: emptyCategory('additive'),
            publicGroups: { adds: ['g1'], removes: [], inBoth: [], onlyInOrg: [] },
            queues: emptyCategory('additive'),
          },
        }),
        makeUser('bob', { status: 'failed' }),
      ],
      labels: {
        p1: { id: 'p1', apiName: 'Std', label: 'Standard', type: 'Profile' },
        p2: { id: 'p2', apiName: 'Admin', label: 'Admin', type: 'Profile' },
        ps1: { id: 'ps1', apiName: 'PS_Api', label: 'PS Label', type: 'PermissionSet' },
        ps2: { id: 'ps2', apiName: 'Same', label: 'Same', type: 'PermissionSet' },
        ps3: { id: 'ps3', apiName: 'ExtraOnly', type: 'PermissionSet' },
        psGone: { id: 'psGone', apiName: 'GoneApi', label: 'Gone Label', type: 'PermissionSet' },
        g1: { id: 'g1', apiName: 'GroupApi', label: 'GroupApi', type: 'PublicGroup' },
      },
    };

    expect(renderUserDiffHuman(result, lookup)).to.equal(
      [
        'summary 2/1/1',
        'warning: first warning',
        'warning: second warning',
        '',
        'alice (005A): compared',
        '  error: lookup failed',
        '  error: another error',
        '  profile: Std (Standard) -> Admin',
        '  role: r1 -> r2',
        '  permissionSets (sync):',
        '    + PS_Api (PS Label)',
        '    - GoneApi (Gone Label)',
        '    extra ExtraOnly',
        '  publicGroups:',
        '    + GroupApi',
        '',
        'bob: failed',
      ].join('\n')
    );

    expect(renderUserDiffHuman(result, lookup, { verbose: true })).to.equal(
      [
        'summary 2/1/1',
        'warning: first warning',
        'warning: second warning',
        '',
        'alice (005A): compared',
        '  error: lookup failed',
        '  error: another error',
        '  profile: Std (Standard) -> Admin',
        '  role: r1 -> r2',
        '  permissionSets (sync):',
        '    + PS_Api (PS Label)',
        '    - GoneApi (Gone Label)',
        '    = Same',
        '    extra ExtraOnly',
        '  publicGroups:',
        '    + GroupApi',
        '',
        'bob: failed',
      ].join('\n')
    );
  });

  it('omits matching fields, empty categories, id suffix, and empty warnings/errors', () => {
    const result: UserDiffResult = {
      summary: { total: 1, compared: 1, wouldCreate: 0, failed: 0, changed: 0 },
      warnings: [],
      rows: [],
      users: [makeUser('only-key')],
    };

    expect(renderUserDiffHuman(result, lookup, {})).to.equal(['summary 1/0/0', '', 'only-key: compared'].join('\n'));
  });

  it('formats display values using label fallbacks and preserves unknown values', () => {
    const result: UserDiffResult = {
      summary: { total: 1, compared: 1, wouldCreate: 0, failed: 0, changed: 1 },
      warnings: [],
      rows: [],
      users: [
        makeUser('u1', {
          id: '005U',
          profile: { matches: false, current: 'pApiOnly', intended: 'pLabelOnly' },
          role: { matches: false, current: 'unknownRole', intended: 'pSame' },
          assignments: {
            permissionSets: { adds: ['unknownPs'], removes: [], inBoth: [], onlyInOrg: [], mode: 'additive' },
            permissionSetGroups: emptyCategory('additive'),
            publicGroups: emptyCategory('additive'),
            queues: emptyCategory('additive'),
          },
        }),
      ],
      labels: {
        pApiOnly: { id: 'pApiOnly', apiName: 'ApiOnly', type: 'Profile' },
        pLabelOnly: { id: 'pLabelOnly', label: 'Label Only', type: 'Profile' },
        pSame: { id: 'pSame', apiName: 'SameName', label: 'SameName', type: 'Profile' },
      },
    };

    expect(renderUserDiffHuman(result, lookup)).to.equal(
      [
        'summary 1/1/0',
        '',
        'u1 (005U): compared',
        '  profile: ApiOnly -> Label Only',
        '  role: unknownRole -> SameName',
        '  permissionSets (additive):',
        '    + unknownPs',
      ].join('\n')
    );
  });
});

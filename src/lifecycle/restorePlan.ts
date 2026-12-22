import type { Connection } from '@salesforce/core';
import { provisioningMessage } from '../provisioning/messages.js';
import { queryAllInChunks, soqlIn } from '../shared/soql.js';
import { makeNotice } from './output.js';
import type { IdentityReview, LifecycleUserResult, ResolvedTargetUser, LabelBundle } from './types.js';
import { type AssignmentState } from './assignmentState.js';
import { type UserSnapshotEntry } from './snapshotState.js';

type RefResolution = { resolved: Record<string, string>; missing: string[] };
export type RestoreUserPlan = {
  userId: string;
  result: LifecycleUserResult;
  preview: LifecycleUserResult;
  userUpdate?: { Id: string; IsActive: true };
  loginUpdates: Array<{ Id: string; IsFrozen: false }>;
  permissionSetAdds: string[];
  permissionSetGroupAdds: string[];
  publicGroupAdds: string[];
  queueAdds: string[];
  licenseAdds: string[];
  permissionSetItems: LabelBundle[];
  permissionSetGroupItems: LabelBundle[];
  publicGroupItems: LabelBundle[];
  queueItems: LabelBundle[];
  licenseItems: LabelBundle[];
};

const identityReview = (snapshotUser: UserSnapshotEntry, target: ResolvedTargetUser): IdentityReview | undefined => {
  const snapshotIdentity = {
    name: snapshotUser.name,
    username: snapshotUser.username,
    email: snapshotUser.email,
    profile: snapshotUser.profile,
    role: snapshotUser.role,
  };
  if (!Object.values(snapshotIdentity).some((value) => value !== undefined)) return undefined;
  return {
    snapshot: Object.fromEntries(Object.entries(snapshotIdentity).filter(([, value]) => value !== undefined)),
    org: {
      ...(target.name !== undefined ? { name: target.name } : {}),
      ...(target.username !== undefined ? { username: target.username } : {}),
      ...(target.email !== undefined ? { email: target.email } : {}),
      ...(target.profile !== undefined ? { profile: target.profile } : {}),
      ...(target.role !== undefined ? { role: target.role } : {}),
      userId: target.Id,
    },
    match: { field: target.field, value: target.value },
  };
};

const identityMismatches = (review: IdentityReview): string[] => {
  const fields = ['name', 'username', 'email', 'profile', 'role'] as const;
  return fields.flatMap((field) => {
    const expected = review.snapshot[field];
    const actual = review.org[field];
    return expected !== undefined && expected !== actual
      ? [`Snapshot ${field} "${expected}" differs from org "${actual ?? '(missing)'}".`]
      : [];
  });
};

export const resolveRestoreRefs = async (
  conn: Connection,
  users: UserSnapshotEntry[]
): Promise<Record<string, RefResolution>> => {
  const query = async (table: string, values: string[], name: string, where = ''): Promise<RefResolution> => {
    const unique = [...new Set(values)];
    const rows = await queryAllInChunks<{ Id: string } & Record<string, string>>(
      conn,
      unique,
      (chunk) => `SELECT Id, ${name} FROM ${table} WHERE ${name} IN (${soqlIn(chunk)})${where ? ` AND ${where}` : ''}`
    );
    const resolved = Object.fromEntries(rows.map((row) => [row[name], row.Id]));
    return { resolved, missing: unique.filter((value) => !resolved[value]) };
  };
  return {
    permissionSets: await query(
      'PermissionSet',
      users.flatMap((user) => user.permissionSets),
      'Name'
    ),
    permissionSetGroups: await query(
      'PermissionSetGroup',
      users.flatMap((user) => user.permissionSetGroups),
      'DeveloperName'
    ),
    publicGroups: await query(
      'Group',
      users.flatMap((user) => user.publicGroups),
      'DeveloperName',
      "Type = 'Regular'"
    ),
    queues: await query(
      'Group',
      users.flatMap((user) => user.queues),
      'DeveloperName',
      "Type = 'Queue'"
    ),
    licenses: await query(
      'PermissionSetLicense',
      users.flatMap((user) => user.permissionSetLicenses),
      'DeveloperName'
    ),
  };
};

const ids = (names: string[], refs: RefResolution): string[] =>
  names.map((name) => refs.resolved[name]).filter((id): id is string => Boolean(id));
const missingIds = (wanted: string[], current: Array<string | undefined | null>): string[] => {
  const currentIds = new Set(current.filter((id): id is string => Boolean(id)));
  return wanted.filter((id) => !currentIds.has(id));
};

export const makeRestoreUserPlan = (
  state: AssignmentState,
  refs: Awaited<ReturnType<typeof resolveRestoreRefs>>,
  snapshotUser: UserSnapshotEntry,
  target: ResolvedTargetUser
): RestoreUserPlan => {
  const result: LifecycleUserResult = {
    key: target.key,
    id: target.Id,
    name: target.name,
    username: target.username,
    isActive: target.IsActive,
    ...(state.userLoginByUserId.get(target.Id)?.[0]?.IsFrozen === undefined
      ? {}
      : { isFrozen: state.userLoginByUserId.get(target.Id)?.[0]?.IsFrozen }),
    status: 'unchanged',
    actions: [],
    skipped: [],
    warnings: [],
    errors: [],
  };
  const review = identityReview(snapshotUser, target);
  if (review) {
    result.identityReview = review;
    result.warnings.push(...identityMismatches(review));
  }
  const psa = state.psaByUserId.get(target.Id) ?? [];
  const groups = state.groupByUserId.get(target.Id) ?? [];
  const psl = state.pslByUserId.get(target.Id) ?? [];
  const permissionSetAdds = missingIds(
    ids(snapshotUser.permissionSets, refs.permissionSets),
    psa.map((row) => row.PermissionSetId)
  );
  const permissionSetGroupAdds = missingIds(
    ids(snapshotUser.permissionSetGroups, refs.permissionSetGroups),
    psa.map((row) => row.PermissionSetGroupId)
  );
  const publicGroupAdds = missingIds(
    ids(snapshotUser.publicGroups, refs.publicGroups),
    groups.filter((row) => row.Group?.Type === 'Regular').map((row) => row.GroupId)
  );
  const queueAdds = missingIds(
    ids(snapshotUser.queues, refs.queues),
    groups.filter((row) => row.Group?.Type === 'Queue').map((row) => row.GroupId)
  );
  const licenseAdds = missingIds(
    ids(snapshotUser.permissionSetLicenses, refs.licenses),
    psl.map((row) => row.PermissionSetLicenseId)
  );
  const items = (
    names: string[],
    resolution: RefResolution,
    type: LabelBundle['type'],
    wanted: string[]
  ): LabelBundle[] =>
    names.flatMap((name) =>
      resolution.resolved[name] && wanted.includes(resolution.resolved[name])
        ? [{ id: resolution.resolved[name], apiName: name, type }]
        : []
    );
  const loginUpdates = (state.userLoginByUserId.get(target.Id) ?? [])
    .filter((row) => row.IsFrozen)
    .map((row) => ({ Id: row.Id, IsFrozen: false as const }));
  const userUpdate = target.IsActive ? undefined : { Id: target.Id, IsActive: true as const };
  const warnMissing = (table: string, names: string[], resolution: RefResolution): void => {
    for (const name of names) {
      if (resolution.missing.includes(name)) {
        result.warnings.push(provisioningMessage('warningReferenceMissing', [table, name]));
      }
    }
  };
  warnMissing('PermissionSet', snapshotUser.permissionSets, refs.permissionSets);
  warnMissing('PermissionSetGroup', snapshotUser.permissionSetGroups, refs.permissionSetGroups);
  warnMissing('Group', snapshotUser.publicGroups, refs.publicGroups);
  warnMissing('Group', snapshotUser.queues, refs.queues);
  warnMissing('PermissionSetLicense', snapshotUser.permissionSetLicenses, refs.licenses);
  const pendingDml = Boolean(userUpdate) || loginUpdates.length > 0;
  const preview: LifecycleUserResult = { ...result, status: 'unchanged', actions: [] };
  if (userUpdate) preview.actions.push(makeNotice('wouldActivate'));
  if (loginUpdates.length) preview.actions.push(makeNotice('wouldUnfreeze'));
  const action = (key: string, values: string[], entries: LabelBundle[]): void => {
    if (values.length) {
      preview.status = 'planned';
      preview.actions.push(makeNotice(key, values.length, entries));
    }
  };
  if (pendingDml) preview.status = 'planned';
  action(
    'wouldAssignPermissionSet',
    permissionSetAdds,
    items(snapshotUser.permissionSets, refs.permissionSets, 'PermissionSet', permissionSetAdds)
  );
  action(
    'wouldAssignPermissionSetGroup',
    permissionSetGroupAdds,
    items(snapshotUser.permissionSetGroups, refs.permissionSetGroups, 'PermissionSetGroup', permissionSetGroupAdds)
  );
  action(
    'wouldAddPublicGroupMember',
    publicGroupAdds,
    items(snapshotUser.publicGroups, refs.publicGroups, 'PublicGroup', publicGroupAdds)
  );
  action('wouldAddQueueMember', queueAdds, items(snapshotUser.queues, refs.queues, 'Queue', queueAdds));
  action(
    'wouldAssignPermissionSetLicense',
    licenseAdds,
    items(snapshotUser.permissionSetLicenses, refs.licenses, 'PermissionSetLicense', licenseAdds)
  );
  return {
    userId: target.Id,
    result,
    preview,
    ...(userUpdate ? { userUpdate } : {}),
    loginUpdates,
    permissionSetAdds,
    permissionSetGroupAdds,
    publicGroupAdds,
    queueAdds,
    licenseAdds,
    permissionSetItems: items(snapshotUser.permissionSets, refs.permissionSets, 'PermissionSet', permissionSetAdds),
    permissionSetGroupItems: items(
      snapshotUser.permissionSetGroups,
      refs.permissionSetGroups,
      'PermissionSetGroup',
      permissionSetGroupAdds
    ),
    publicGroupItems: items(snapshotUser.publicGroups, refs.publicGroups, 'PublicGroup', publicGroupAdds),
    queueItems: items(snapshotUser.queues, refs.queues, 'Queue', queueAdds),
    licenseItems: items(snapshotUser.permissionSetLicenses, refs.licenses, 'PermissionSetLicense', licenseAdds),
  };
};

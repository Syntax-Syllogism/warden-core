import type { Connection } from '@salesforce/core';
import { batch, coerceToString, runBatches, soqlIn } from '../shared/sfUtils.js';
import { queryAll } from '../shared/soql.js';
import type { LabelBundle } from './types.js';

export type UserLoginRow = {
  Id: string;
  UserId: string;
  IsFrozen: boolean;
};

export type PermissionSetAssignmentRow = {
  Id: string;
  AssigneeId: string;
  PermissionSetId?: string | null;
  PermissionSetGroupId?: string | null;
  PermissionSet?: { IsOwnedByProfile?: boolean; Name?: string; Label?: string } | null;
  PermissionSetGroup?: { DeveloperName?: string; MasterLabel?: string } | null;
};

export type GroupMemberRow = {
  Id: string;
  GroupId: string;
  UserOrGroupId: string;
  Group?: { Type?: string; DeveloperName?: string; Name?: string } | null;
};

export type PermissionSetLicenseAssignRow = {
  Id: string;
  AssigneeId: string;
  PermissionSetLicenseId: string;
  PermissionSetLicense?: { DeveloperName?: string; MasterLabel?: string } | null;
};

/**
 * Describe a permission set assignment by its group when it came from one,
 * otherwise by the permission set itself. Rows identifying neither assignment
 * type are ignored; loadAssignmentState's query always projects PermissionSetId.
 */
export const permissionSetAssignmentLabel = (row: PermissionSetAssignmentRow): LabelBundle | undefined => {
  if (row.PermissionSetGroupId) {
    return {
      id: row.PermissionSetGroupId,
      apiName: row.PermissionSetGroup?.DeveloperName,
      label: row.PermissionSetGroup?.MasterLabel,
      type: 'PermissionSetGroup',
    };
  }
  if (row.PermissionSetId) {
    return {
      id: row.PermissionSetId,
      apiName: row.PermissionSet?.Name,
      label: row.PermissionSet?.Label,
      type: 'PermissionSet',
    };
  }
  return undefined;
};

export const groupMemberLabel = (row: GroupMemberRow): LabelBundle => ({
  id: row.GroupId,
  apiName: row.Group?.DeveloperName,
  label: row.Group?.Name,
  type: row.Group?.Type === 'Queue' ? 'Queue' : 'PublicGroup',
});

export const permissionSetLicenseLabel = (row: PermissionSetLicenseAssignRow): LabelBundle => ({
  id: row.PermissionSetLicenseId,
  apiName: row.PermissionSetLicense?.DeveloperName,
  label: row.PermissionSetLicense?.MasterLabel,
  type: 'PermissionSetLicense',
});

export type AssignmentState = {
  userLoginByUserId: Map<string, UserLoginRow[]>;
  psaByUserId: Map<string, PermissionSetAssignmentRow[]>;
  groupByUserId: Map<string, GroupMemberRow[]>;
  pslByUserId: Map<string, PermissionSetLicenseAssignRow[]>;
};

export type AssignmentStateOptions = {
  userLogin?: boolean;
  permissionSetAssignments?: boolean;
  groupMemberships?: boolean;
  permissionSetLicenses?: boolean;
};

const QUERY_BATCH_SIZE = 100;
/** How many chunk queries one loadAssignmentState call has in flight at once, across all row types. */
export const ASSIGNMENT_QUERY_CONCURRENCY = 4;

const emptyState = (): AssignmentState => ({
  userLoginByUserId: new Map<string, UserLoginRow[]>(),
  psaByUserId: new Map<string, PermissionSetAssignmentRow[]>(),
  groupByUserId: new Map<string, GroupMemberRow[]>(),
  pslByUserId: new Map<string, PermissionSetLicenseAssignRow[]>(),
});

/** One row type's chunk reads, left unstarted so the caller can bound them together with other types. */
const rowsByUserReader = <T extends { [key: string]: unknown }>(
  conn: Pick<Connection, 'query' | 'queryMore'>,
  idBatches: string[][],
  buildSoql: (inClause: string) => string,
  keyField: string
): { reads: Array<() => Promise<void>>; rowsByUser: () => Map<string, T[]> } => {
  const chunks: T[][] = [];
  return {
    reads: idBatches.map((idBatch, index) => async (): Promise<void> => {
      chunks[index] = await queryAll<T>(conn, buildSoql(soqlIn(idBatch)));
    }),
    rowsByUser: (): Map<string, T[]> => {
      const map = new Map<string, T[]>();
      for (const row of chunks.flat()) {
        const key = coerceToString(row[keyField] ?? '');
        const group = map.get(key) ?? [];
        group.push(row);
        map.set(key, group);
      }
      return map;
    },
  };
};

const shouldLoad = (options: AssignmentStateOptions | undefined, key: keyof AssignmentStateOptions): boolean =>
  options ? options[key] === true : true;

export const loadAssignmentState = async (
  conn: Connection,
  targetIds: string[],
  options?: AssignmentStateOptions
): Promise<AssignmentState> => {
  if (targetIds.length === 0) return emptyState();

  const idBatchesFor = (key: keyof AssignmentStateOptions): string[][] =>
    shouldLoad(options, key) ? batch(targetIds, QUERY_BATCH_SIZE) : [];
  const userLogins = rowsByUserReader<UserLoginRow>(
    conn,
    idBatchesFor('userLogin'),
    (inClause) => `SELECT Id, UserId, IsFrozen FROM UserLogin WHERE UserId IN (${inClause})`,
    'UserId'
  );
  const assignments = rowsByUserReader<PermissionSetAssignmentRow>(
    conn,
    idBatchesFor('permissionSetAssignments'),
    (inClause) =>
      `SELECT Id, AssigneeId, PermissionSetId, PermissionSetGroupId, PermissionSet.IsOwnedByProfile, PermissionSet.Name, PermissionSet.Label, PermissionSetGroup.DeveloperName, PermissionSetGroup.MasterLabel FROM PermissionSetAssignment WHERE AssigneeId IN (${inClause})`,
    'AssigneeId'
  );
  const memberships = rowsByUserReader<GroupMemberRow>(
    conn,
    idBatchesFor('groupMemberships'),
    (inClause) =>
      `SELECT Id, GroupId, UserOrGroupId, Group.Type, Group.DeveloperName, Group.Name FROM GroupMember WHERE UserOrGroupId IN (${inClause}) AND Group.Type IN ('Regular', 'Queue')`,
    'UserOrGroupId'
  );
  const licenses = rowsByUserReader<PermissionSetLicenseAssignRow>(
    conn,
    idBatchesFor('permissionSetLicenses'),
    (inClause) =>
      `SELECT Id, AssigneeId, PermissionSetLicenseId, PermissionSetLicense.DeveloperName, PermissionSetLicense.MasterLabel FROM PermissionSetLicenseAssign WHERE AssigneeId IN (${inClause})`,
    'AssigneeId'
  );
  await runBatches(
    [userLogins, assignments, memberships, licenses].flatMap((reader) => reader.reads),
    ASSIGNMENT_QUERY_CONCURRENCY,
    (read) => read()
  );

  return {
    userLoginByUserId: userLogins.rowsByUser(),
    psaByUserId: assignments.rowsByUser(),
    groupByUserId: memberships.rowsByUser(),
    pslByUserId: licenses.rowsByUser(),
  };
};

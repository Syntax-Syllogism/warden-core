import type { Connection } from '@salesforce/core';
import type { LabelBundle, LabelMap } from '../lifecycle/types.js';
import { queryAllInChunks, soqlIn } from '../shared/soql.js';
import type { ResolvedRefs } from './assignmentPlan.js';
import { isSalesforceId, type CanonicalizedUser, type PersonaDefinition } from './planner.js';

import { provisioningMessage } from './messages.js';

const collectPersonaRefs = (personas: Record<string, PersonaDefinition>): Record<string, Set<string>> => {
  const refs = {
    profiles: new Set<string>(),
    roles: new Set<string>(),
    permissionSets: new Set<string>(),
    permissionSetGroups: new Set<string>(),
    publicGroups: new Set<string>(),
    queues: new Set<string>(),
  };
  for (const persona of Object.values(personas)) {
    if (persona.profile) refs.profiles.add(persona.profile);
    if (persona.role) refs.roles.add(persona.role);
    for (const value of persona.permissionSets ?? []) refs.permissionSets.add(value);
    for (const value of persona.permissionSetGroups ?? []) refs.permissionSetGroups.add(value);
    for (const value of persona.publicGroups ?? []) refs.publicGroups.add(value);
    for (const value of persona.queues ?? []) refs.queues.add(value);
  }
  return refs;
};

const addReferenceLabel = (
  labels: LabelMap,
  row: Record<string, string | undefined>,
  apiNameField: string,
  labelField: string | undefined,
  type: LabelBundle['type']
): void => {
  const apiName = row[apiNameField];
  const label = labelField ? row[labelField] : apiName;
  labels[row.Id as string] = {
    id: row.Id as string,
    ...(apiName ? { apiName } : {}),
    ...(label ? { label } : {}),
    type,
  };
};

type ResolveByIdOrNameOptions = {
  conn: Connection;
  table: string;
  idOrNameRefs: Set<string>;
  nameField: string;
  whereClause?: string;
  warnings: string[];
  idPrefixes?: string[];
  labelField?: string;
  type: LabelBundle['type'];
  labels: LabelMap;
};

const resolveByIdOrName = async ({
  conn,
  table,
  idOrNameRefs,
  nameField,
  whereClause,
  warnings,
  idPrefixes,
  labelField,
  type,
  labels,
}: ResolveByIdOrNameOptions): Promise<Map<string, string>> => {
  const resolved = new Map<string, string>();
  const idsByKey = new Map<string, string>();
  const idsByNameKey = new Map<string, string>();
  const fields = ['Id', nameField, labelField].filter((field): field is string => Boolean(field));
  const ids = [...idOrNameRefs].filter(
    (ref) => isSalesforceId(ref) && (!idPrefixes || idPrefixes.includes(ref.slice(0, 3)))
  );
  const names = [...idOrNameRefs].filter((ref) => !isSalesforceId(ref));
  if (ids.length > 0) {
    const rows = await queryAllInChunks<Record<string, string | undefined>>(conn, ids, (chunk) => {
      const where = [`Id IN (${soqlIn(chunk)})`, whereClause].filter(Boolean).join(' AND ');
      return `SELECT ${fields.join(', ')} FROM ${table} WHERE ${where}`;
    });
    for (const row of rows) {
      idsByKey.set((row.Id as string).toLowerCase(), row.Id as string);
      addReferenceLabel(labels, row, nameField, labelField, type);
    }
  }
  if (names.length > 0) {
    const rows = await queryAllInChunks<Record<string, string | undefined>>(conn, names, (chunk) => {
      const where = [`${nameField} IN (${soqlIn(chunk)})`, whereClause].filter(Boolean).join(' AND ');
      return `SELECT ${fields.join(', ')} FROM ${table} WHERE ${where}`;
    });
    for (const row of rows) {
      const name = row[nameField];
      if (name) idsByNameKey.set(name.toLowerCase(), row.Id as string);
      addReferenceLabel(labels, row, nameField, labelField, type);
    }
  }
  for (const ref of idOrNameRefs) {
    const id = isSalesforceId(ref) ? idsByKey.get(ref.toLowerCase()) : idsByNameKey.get(ref.toLowerCase());
    if (id) resolved.set(ref, id);
    else warnings.push(provisioningMessage('warningReferenceMissing', [table, ref]));
  }
  return resolved;
};

const compareRoleIds = (left: string, right: string): number => (left === right ? 0 : left < right ? -1 : 1);

const resolveByRoleRef = async (
  conn: Connection,
  refs: Set<string>,
  warnings: string[],
  labels: LabelMap
): Promise<Map<string, string>> => {
  const resolved = new Map<string, string>();
  const matchingIds = new Map<string, Set<string>>();
  const ids = [...refs].filter((ref) => isSalesforceId(ref) && ref.startsWith('00E'));
  const names = [...refs].filter((ref) => !isSalesforceId(ref));
  const namesByKey = new Map<string, string[]>();
  for (const ref of names) {
    const key = ref.toLowerCase();
    namesByKey.set(key, [...(namesByKey.get(key) ?? []), ref]);
  }
  if (ids.length > 0) {
    const rows = await queryAllInChunks<Record<string, string | undefined>>(
      conn,
      ids,
      (chunk) => `SELECT Id, DeveloperName, Name FROM UserRole WHERE Id IN (${soqlIn(chunk)})`
    );
    const idsByKey = new Map(rows.map((row) => [(row.Id as string).toLowerCase(), row.Id as string]));
    for (const ref of ids) {
      const id = idsByKey.get(ref.toLowerCase());
      if (id) resolved.set(ref, id);
    }
    for (const row of rows) addReferenceLabel(labels, row, 'DeveloperName', 'Name', 'UserRole');
  }
  if (names.length > 0) {
    const rows = await queryAllInChunks<{ Id: string; DeveloperName: string; Name: string }>(conn, names, (chunk) => {
      const inClause = soqlIn(chunk);
      return `SELECT Id, DeveloperName, Name FROM UserRole WHERE DeveloperName IN (${inClause}) OR Name IN (${inClause})`;
    });
    rows.sort((left, right) => compareRoleIds(left.Id, right.Id));
    for (const field of ['DeveloperName', 'Name'] as const) {
      for (const row of rows) {
        const matchingRefs = namesByKey.get(row[field].toLowerCase());
        if (!matchingRefs) continue;
        for (const ref of matchingRefs) {
          if (!resolved.has(ref)) resolved.set(ref, row.Id);
          const matches = matchingIds.get(ref) ?? new Set<string>();
          matches.add(row.Id);
          matchingIds.set(ref, matches);
        }
      }
    }
    for (const row of rows) addReferenceLabel(labels, row, 'DeveloperName', 'Name', 'UserRole');
  }
  for (const ref of refs) {
    const chosenId = resolved.get(ref);
    const matches = matchingIds.get(ref);
    if (!chosenId) warnings.push(provisioningMessage('warningReferenceMissing', ['UserRole', ref]));
    else if (matches && matches.size > 1)
      warnings.push(
        provisioningMessage('warningReferenceAmbiguous', [ref, [...matches].sort(compareRoleIds).join(', '), chosenId])
      );
  }
  return resolved;
};

export const resolveReferences = async (
  conn: Connection,
  personas: Record<string, PersonaDefinition>,
  users: CanonicalizedUser[]
): Promise<ResolvedRefs> => {
  const warnings: string[] = [];
  const labels: LabelMap = {};
  const refs = collectPersonaRefs(personas);
  for (const user of users) {
    if (user.profileRef) refs.profiles.add(user.profileRef);
    if (user.roleRef) refs.roles.add(user.roleRef);
  }
  const [
    profilesByRef,
    rolesByRef,
    permissionSetIdsByRef,
    permissionSetGroupIdsByRef,
    publicGroupIdsByRef,
    queueIdsByRef,
  ] = await Promise.all([
    resolveByIdOrName({
      conn,
      table: 'Profile',
      idOrNameRefs: refs.profiles,
      nameField: 'Name',
      warnings,
      idPrefixes: ['00e'],
      type: 'Profile',
      labels,
    }),
    resolveByRoleRef(conn, refs.roles, warnings, labels),
    resolveByIdOrName({
      conn,
      table: 'PermissionSet',
      idOrNameRefs: refs.permissionSets,
      nameField: 'Name',
      warnings,
      idPrefixes: ['0PS'],
      labelField: 'Label',
      type: 'PermissionSet',
      labels,
    }),
    resolveByIdOrName({
      conn,
      table: 'PermissionSetGroup',
      idOrNameRefs: refs.permissionSetGroups,
      nameField: 'DeveloperName',
      warnings,
      idPrefixes: ['0PG'],
      labelField: 'MasterLabel',
      type: 'PermissionSetGroup',
      labels,
    }),
    resolveByIdOrName({
      conn,
      table: 'Group',
      idOrNameRefs: refs.publicGroups,
      nameField: 'DeveloperName',
      whereClause: "Type = 'Regular'",
      warnings,
      idPrefixes: ['00G'],
      labelField: 'Name',
      type: 'PublicGroup',
      labels,
    }),
    resolveByIdOrName({
      conn,
      table: 'Group',
      idOrNameRefs: refs.queues,
      nameField: 'DeveloperName',
      whereClause: "Type = 'Queue'",
      warnings,
      idPrefixes: ['00G'],
      labelField: 'Name',
      type: 'Queue',
      labels,
    }),
  ]);
  return {
    profilesByRef,
    rolesByRef,
    permissionSetIdsByRef,
    permissionSetGroupIdsByRef,
    publicGroupIdsByRef,
    queueIdsByRef,
    labels,
    warnings,
  };
};

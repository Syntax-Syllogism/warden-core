/**
 * The planning stages shared by the `provision` use case and `ProvisionUserUseCase`: validate the
 * definitions, look up what they reference, and build the user plans. Loading the definitions,
 * license usage and result shaping stay with each entry point, and live writes are in
 * `provisionWrites.ts`.
 */
import type { Connection } from '@salesforce/core';
import { resolveExistingUsers, usableMatchValue, type ExistingUser } from '../matching/index.js';
import type { SobjectDescribeCache } from '../shared/userFields.js';
import { assertValidRelatedCatalog } from '../relatedRecords/catalog.js';
import { buildRelatedPlans, warnRelatedProfileLicenses } from '../relatedRecords/plan.js';
import { emptyPreflightResult, runRelatedPreflight, type RelatedPreflightResult } from '../relatedRecords/preflight.js';
import {
  deriveMyDomain,
  validateAndCanonicalizeUsers,
  validateExternalIdFieldForFlag,
  validatePersonaModes,
  type CanonicalizedUser,
  type PersonaDefinition,
  type UserFieldMeta,
} from './planner.js';
import type { ProvisionDefinitionDocuments } from './definitionReader.js';
import { resolveReferences } from './referenceResolution.js';
import type { ResolvedRefs } from './assignmentPlan.js';
import { provisioningMessage } from './messages.js';
import { buildUserPlans, identityFromTarget, type OrderedUserResult, type UserPlan } from './userPlan.js';

export type ExistingUserMatchOptions = {
  defaultExternalIdField?: string;
  defaultFuzzyUsername?: boolean;
  fieldMap: Map<string, UserFieldMeta>;
};

export const getExistingUsers = async (
  conn: Connection,
  users: CanonicalizedUser[],
  options: ExistingUserMatchOptions
): Promise<{ existingByField: Map<string, Map<string, ExistingUser>>; duplicates: Set<string> }> => {
  const requests = users.flatMap((user) => {
    const field = user.matchField ?? options.defaultExternalIdField;
    const value = field ? usableMatchValue(user.fields[field]) : null;
    return field && value !== null
      ? [{ field, value, fuzzy: field === 'Username' && (user.fuzzyUsername ?? options.defaultFuzzyUsername ?? false) }]
      : [];
  });
  const { existingByField, duplicates } = await resolveExistingUsers(conn, requests, options.fieldMap);
  return { existingByField, duplicates };
};

export const validationResultsFor = (
  validationFailureUsers: Array<{ user: CanonicalizedUser; order: number }>
): OrderedUserResult[] =>
  validationFailureUsers.map(({ user, order }) => {
    const matchedBy = user.matchField ?? null;
    const matchValue = matchedBy ? usableMatchValue(user.fields[matchedBy]) : null;
    return {
      planId: `${order}:${user.inputKey}:${user.personas.join('+')}:validation`,
      order,
      key: user.inputKey,
      ...identityFromTarget(user.fields),
      personas: user.personas,
      matchedBy,
      matchValue,
      // These users never reached matching, so nothing was matched.
      matched: false,
      status: 'failed',
      actions: [],
      errors: (user.validationErrors ?? []).map((error) => provisioningMessage(error.code, error.messageArgs)),
      source: user.source,
    };
  });

export type ProvisioningStagesOptions = {
  conn: Connection;
  definitions: ProvisionDefinitionDocuments;
  fieldMap: Map<string, UserFieldMeta>;
  /** Per-run describe cache: shared by User and every relationship sObject, never module-level. */
  describeCache: SobjectDescribeCache;
  externalId?: string;
  fuzzyUsername?: boolean;
  personasSupplied?: boolean;
  dryRun: boolean;
  /** Resolve references, existing users and related preflight at once instead of one after another. */
  concurrentLookups: boolean;
};

export type ProvisioningStages = {
  refs: ResolvedRefs;
  /** Plans for the requested `dryRun` mode, with related-record license warnings already in `refs`. */
  plans: UserPlan[];
  /** Results for the users that failed validation and so have no plan. */
  validationResults: OrderedUserResult[];
  /** Build another, independent set of plans from the same lookups. */
  buildPlans: (dryRun: boolean) => UserPlan[];
};

export const runProvisioningStages = async (options: ProvisioningStagesOptions): Promise<ProvisioningStages> => {
  const { conn, definitions, fieldMap, describeCache } = options;
  const personas = definitions.personasDoc.personas as Record<string, PersonaDefinition>;
  validatePersonaModes(personas);
  validateExternalIdFieldForFlag(options.externalId, fieldMap);
  const catalog = definitions.relatedDoc ? assertValidRelatedCatalog(definitions.relatedDoc, fieldMap) : undefined;
  const users = validateAndCanonicalizeUsers(
    definitions.usersDoc.users,
    personas,
    fieldMap,
    options.personasSupplied ?? definitions.personasSupplied,
    { catalogSupplied: Boolean(catalog), names: new Set(Object.keys(catalog?.relationships ?? {})) }
  );
  const entries = users.map((user, order) => ({ user, order }));
  const validUsers = entries.filter(({ user }) => !user.validationErrors?.length);
  const canonicalUsers = validUsers.map(({ user }) => user);
  const defaultExternalIdField = options.externalId ? fieldMap.get(options.externalId.toLowerCase())?.name : undefined;

  const loadRefs = (): Promise<ResolvedRefs> => resolveReferences(conn, personas, canonicalUsers);
  const loadExisting = (): ReturnType<typeof getExistingUsers> =>
    getExistingUsers(conn, canonicalUsers, {
      defaultExternalIdField,
      defaultFuzzyUsername: options.fuzzyUsername,
      fieldMap,
    });
  const loadPreflight = async (): Promise<RelatedPreflightResult> =>
    catalog
      ? runRelatedPreflight({
          conn,
          catalog,
          selected: [...new Set(canonicalUsers.flatMap((user) => user.related ?? []))],
          cache: describeCache,
          userFieldMap: fieldMap,
        })
      : emptyPreflightResult();
  const [refs, existing, preflight] = options.concurrentLookups
    ? await Promise.all([loadRefs(), loadExisting(), loadPreflight()])
    : [await loadRefs(), await loadExisting(), await loadPreflight()];
  refs.warnings.push(...preflight.warnings);

  const relatedPlansByOrder = catalog
    ? await buildRelatedPlans({
        conn,
        users: validUsers,
        catalog,
        preflight,
        userFieldMap: fieldMap,
        cache: describeCache,
      })
    : undefined;
  const myDomain = deriveMyDomain(conn.instanceUrl);
  const buildPlans = (dryRun: boolean): UserPlan[] =>
    buildUserPlans({
      validUsers,
      refs,
      existing,
      fieldMap,
      defaultExternalIdField,
      myDomain,
      dryRun,
      relatedPlansByOrder,
    });
  const plans = buildPlans(options.dryRun);
  await warnRelatedProfileLicenses(conn, plans, refs.warnings);
  const validationResults = validationResultsFor(entries.filter(({ user }) => user.validationErrors?.length));
  return { refs, plans, validationResults, buildPlans };
};

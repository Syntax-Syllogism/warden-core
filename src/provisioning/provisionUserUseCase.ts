import type { Connection } from '@salesforce/core';
export type { ExistingUser } from '../matching/index.js';
import type { CsvRowInfo } from '../shared/csv.js';
import { describeUserFields, type SobjectDescribeCache } from '../shared/userFields.js';
import { publicRelatedResults } from '../relatedRecords/cleanup.js';
import { withErrorData } from '../shared/dml.js';
import type { UserFieldMeta } from './planner.js';
import {
  loadValidatedDefinitions,
  type DefinitionMessages,
  type ProvisionDefinitionDocuments,
} from './definitionReader.js';
import { calculateUserLicenseUsage, type PermissionSetLicenseSummary, type UserLicenseUsage } from './licenseUsage.js';
import type { ResolvedRefs } from './assignmentPlan.js';
import { provisioningMessage } from './messages.js';
import {
  appendCrossReferenceCandidates,
  summarize,
  type OrderedUserResult,
  type UserPlan,
  type UserResult,
} from './userPlan.js';
import { planDryRunResults, USER_PROCESS_CONCURRENCY } from './userSave.js';
import { runProvisionWrites } from './provisionWrites.js';
import { runProvisioningStages } from './provisionStages.js';
export type { OrderedUserResult, UserPlan, UserResult } from './userPlan.js';
export type { PermissionSetLicenseSummary, UserLicenseUsage } from './licenseUsage.js';
export { getExistingUsers, validationResultsFor, type ExistingUserMatchOptions } from './provisionStages.js';

const provisionDefinitionMessages: DefinitionMessages = {
  invalidPersonaDefinition: () => provisioningMessage('errorInvalidPersonaDefinition'),
  personasWithoutDefinition: (userKey) => provisioningMessage('errorPersonasWithoutDefinition', [userKey]),
  invalidJson: (path, error) => provisioningMessage('errorInvalidJson', [path, error]),
};

type JsonRecord = Record<string, unknown>;
export const addSourceContext = (source: CsvRowInfo | undefined, errors: string[]): string[] =>
  source ? errors.map((error) => `${source.path}:${source.line} — ${error}`) : errors;

export type ProvisionResult = {
  summary: { total: number; created: number; updated: number; failed: number; warnings: number };
  users: UserResult[];
  licenses?: UserLicenseUsage[];
  permissionSetLicenses?: PermissionSetLicenseSummary;
};

export type ProvisionUserRequest = {
  connection: Connection;
  usersDoc?: JsonRecord;
  personasDoc?: JsonRecord;
  usersPath?: string;
  personasPath?: string;
  inputFormat?: 'json' | 'csv';
  csvListDelimiter?: string;
  externalId?: string;
  fuzzyUsername?: boolean;
  dryRun: boolean;
  cleanupOnFailure?: boolean;
  personasSupplied?: boolean;
  relatedDoc?: JsonRecord;
  relatedPath?: string;
};
const loadAndValidate = async (
  request: ProvisionUserRequest,
  describeCache: SobjectDescribeCache
): Promise<{
  fieldMap: Map<string, UserFieldMeta>;
  definitions: ProvisionDefinitionDocuments;
}> => {
  if (request.usersDoc) {
    const definitions = await loadValidatedDefinitions(request, new Map(), provisionDefinitionMessages);
    return { fieldMap: await describeUserFields(request.connection, describeCache), definitions };
  }
  const fieldMap = await describeUserFields(request.connection, describeCache);
  const definitions = await loadValidatedDefinitions(request, fieldMap, provisionDefinitionMessages);
  return { fieldMap, definitions };
};

const assembleResult = (
  resultsWithOrder: OrderedUserResult[],
  refs: ResolvedRefs,
  licenseUsage: UserLicenseUsage[] | undefined,
  dryRun: boolean
): ProvisionResult => {
  const results = resultsWithOrder
    .sort((a, b) => a.order - b.order)
    .map((result) => ({
      key: result.key,
      id: result.id,
      userName: result.userName,
      username: result.username,
      personas: result.personas,
      matchedBy: result.matchedBy ?? null,
      matchValue: result.matchValue,
      matched: result.matched,
      status: result.status,
      actions: result.actions,
      errors: addSourceContext(result.source, result.errors),
      ...(result.grants && result.grants.length > 0 ? { grants: result.grants } : {}),
      ...(result.relatedRecords ? { relatedRecords: publicRelatedResults(result.relatedRecords) } : {}),
    }));
  const result: ProvisionResult = {
    summary: summarize(
      results,
      refs.warnings.length + (licenseUsage?.filter((license) => license.shortfall > 0).length ?? 0)
    ),
    users: results,
  };
  if (dryRun) {
    result.licenses = licenseUsage;
    result.permissionSetLicenses = { evaluated: false, note: 'not evaluated' };
  }
  return result;
};

export class ProvisionUserUseCase {
  private readonly userProcessConcurrency = USER_PROCESS_CONCURRENCY;
  private async runLive(
    conn: Connection,
    plans: UserPlan[],
    refs: ResolvedRefs,
    validationResults: OrderedUserResult[],
    cleanupOnFailure = false
  ): Promise<{ results: OrderedUserResult[]; failure?: { error: unknown } }> {
    const { results, failure } = await runProvisionWrites({
      conn,
      plans,
      refs,
      cleanupOnFailure,
      beforeWrite: () => undefined,
      concurrency: this.userProcessConcurrency,
      saveErrors: (outcome) => appendCrossReferenceCandidates(outcome.errors, outcome.plan.target),
    });
    return { results: validationResults.concat(results), failure };
  }

  // eslint-disable-next-line @typescript-eslint/member-ordering
  public async execute(request: ProvisionUserRequest): Promise<ProvisionResult> {
    const conn = request.connection;
    // Per-run describe cache: shared by User and every relationship sObject, never module-level.
    const describeCache: SobjectDescribeCache = new Map();
    const { fieldMap, definitions } = await loadAndValidate(request, describeCache);
    const { refs, plans, validationResults } = await runProvisioningStages({
      conn,
      definitions,
      fieldMap,
      describeCache,
      externalId: request.externalId,
      fuzzyUsername: request.fuzzyUsername,
      personasSupplied: request.personasSupplied,
      dryRun: request.dryRun,
      concurrentLookups: true,
    });
    const licenseUsage = request.dryRun ? await calculateUserLicenseUsage(conn, plans) : undefined;
    const { results, failure } = request.dryRun
      ? { results: validationResults.concat(await planDryRunResults(conn, plans, refs)), failure: undefined }
      : await this.runLive(conn, plans, refs, validationResults, request.cleanupOnFailure);
    const result = assembleResult(results, refs, licenseUsage, request.dryRun);
    if (failure) throw withErrorData(failure.error, { partialResult: result });
    return result;
  }
}

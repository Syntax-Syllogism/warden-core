import type { Connection } from '@salesforce/core';
import { describeUserFields, type SobjectDescribeCache } from '../shared/userFields.js';
import { provisionOptionsSchema, type ProvisionOptions } from '../commandOptions.js';
import { checkCancelled, type UseCaseContext, type WriteUseCase } from '../useCase.js';
import type { ProvisionResult } from '../provisioning/provisionUserUseCase.js';
import { resolveDefinitions } from '../provisioning/definitionReader.js';
import { type UserPlan, type OrderedUserResult, summarize } from '../provisioning/userPlan.js';
import { runProvisioningStages } from '../provisioning/provisionStages.js';
import { calculateUserLicenseUsage, type UserLicenseUsage } from '../provisioning/licenseUsage.js';
import { planDryRunResults } from '../provisioning/userSave.js';
import { serializeRefs, type SerializedRefs } from '../provisioning/serializedRefs.js';
import { applyProvisionPlan, publicProvisionResult } from './provisionApply.js';
import { descriptor, runRead } from './shared.js';

export type ProvisionPlan = {
  cleanupOnFailure?: boolean;
  plans: UserPlan[];
  refs: SerializedRefs;
  validationResults: OrderedUserResult[];
  licenses: UserLicenseUsage[];
  preview: ProvisionResult;
  warnings: string[];
};

const provisionPlan = async (
  conn: Connection,
  options: ProvisionOptions,
  ctx?: UseCaseContext
): Promise<ProvisionPlan> => {
  checkCancelled(ctx);
  const input = {
    connection: conn,
    usersDoc: options.usersDoc,
    personasDoc: options.personasDoc,
    relatedDoc: options.relatedDoc,
    usersPath: options.usersPath,
    personasPath: options.personasPath,
    relatedPath: options.relatedPath,
    inputFormat: options.inputFormat as 'json' | 'csv' | undefined,
    csvListDelimiter: options.csvListDelimiter,
    externalId: options.externalId,
    fuzzyUsername: options.fuzzyUsername,
    dryRun: false,
  } as const;
  const describeCache: SobjectDescribeCache = new Map();
  const fieldMap = await describeUserFields(conn, describeCache);
  const definitions = await resolveDefinitions(input, fieldMap);
  const { refs, plans, validationResults, buildPlans } = await runProvisioningStages({
    conn,
    definitions,
    fieldMap,
    describeCache,
    externalId: options.externalId,
    fuzzyUsername: options.fuzzyUsername,
    personasSupplied: options.personasSupplied,
    dryRun: false,
    concurrentLookups: false,
  });
  const previewPlans = buildPlans(true);
  const licenses = await calculateUserLicenseUsage(conn, plans);
  const planned = await planDryRunResults(conn, previewPlans, refs);
  const allPreviewResults = validationResults.concat(planned).sort((left, right) => left.order - right.order);
  const preview = {
    summary: summarize(
      allPreviewResults,
      refs.warnings.length + licenses.filter((license) => license.shortfall > 0).length
    ),
    users: allPreviewResults.map(publicProvisionResult),
    licenses,
    permissionSetLicenses: { evaluated: false, note: 'not evaluated' },
  } as ProvisionResult;
  return {
    cleanupOnFailure: options.cleanupOnFailure ?? false,
    plans,
    refs: serializeRefs(refs),
    validationResults,
    licenses,
    preview,
    warnings: refs.warnings,
  };
};

export const provision: WriteUseCase<ProvisionOptions, ProvisionPlan, ProvisionResult> = {
  kind: 'write',
  descriptor: descriptor('provision', 'Provision', false, provisionOptionsSchema),
  plan: (conn, options, ctx) => runRead(ctx, () => provisionPlan(conn, options, ctx)),
  apply: applyProvisionPlan,
};

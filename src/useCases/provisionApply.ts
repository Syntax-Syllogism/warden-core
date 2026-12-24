import type { Connection } from '@salesforce/core';
import { checkCancelled, endProgress, startProgress, type UseCaseContext } from '../useCase.js';
import type { ProvisionResult } from '../provisioning/provisionUserUseCase.js';
import { type OrderedUserResult, summarize } from '../provisioning/userPlan.js';
import { addSourceContext } from '../provisioning/provisionUserUseCase.js';
import { runProvisionWrites } from '../provisioning/provisionWrites.js';
import { withErrorData } from '../shared/dml.js';
import { publicRelatedResults } from '../relatedRecords/cleanup.js';
import { deserializeRefs } from '../provisioning/serializedRefs.js';
import type { ProvisionPlan } from './provision.js';

export const publicProvisionResult = (result: OrderedUserResult): ProvisionResult['users'][number] => ({
  key: result.key,
  ...(result.id === undefined ? {} : { id: result.id }),
  ...(result.userName === undefined ? {} : { userName: result.userName }),
  ...(result.username === undefined ? {} : { username: result.username }),
  personas: result.personas,
  matchedBy: result.matchedBy ?? null,
  matchValue: result.matchValue,
  matched: result.matched,
  status: result.status,
  actions: result.actions,
  errors: addSourceContext(result.source, result.errors),
  ...(result.grants && result.grants.length > 0 ? { grants: result.grants } : {}),
  ...(result.relatedRecords ? { relatedRecords: publicRelatedResults(result.relatedRecords) } : {}),
});

export const applyProvisionPlan = async (
  conn: Connection,
  plan: ProvisionPlan,
  ctx?: UseCaseContext
): Promise<ProvisionResult> => {
  startProgress(ctx, 'apply');
  const refs = deserializeRefs(plan.refs);
  checkCancelled(ctx);
  const { results, failure } = await runProvisionWrites({
    conn,
    plans: plan.plans,
    refs,
    cleanupOnFailure: plan.cleanupOnFailure,
    beforeWrite: () => checkCancelled(ctx),
    concurrency: 1,
    finish: () => endProgress(ctx),
  });
  const users = plan.validationResults
    .concat(results)
    .sort((left, right) => left.order - right.order)
    .map(publicProvisionResult);
  const result: ProvisionResult = {
    summary: summarize(users, plan.warnings.length + plan.licenses.filter((license) => license.shortfall > 0).length),
    users,
  };
  if (failure) throw withErrorData(failure.error, { partialResult: result });
  return result;
};

import type { Connection } from '@salesforce/core';
import { describeUserFields } from '../shared/userFields.js';
import { lifecycleMessage } from '../lifecycle/messages.js';
import { failedResult, makeNotice, resolvedTargetResult, summarizeLifecycle } from '../lifecycle/output.js';
import type { LifecycleResult, LifecycleUserResult } from '../lifecycle/types.js';
import { type UserLoginRow } from '../lifecycle/assignmentState.js';
import { FREEZE, UNFREEZE, type FreezeDirection } from '../lifecycle/freezeState.js';
import {
  freezeOptionsSchema,
  unfreezeOptionsSchema,
  type FreezeOptions,
  type UnfreezeOptions,
} from '../commandOptions.js';
import { checkCancelled, endProgress, startProgress, type UseCaseContext, type WriteUseCase } from '../useCase.js';
import { coerceToString, type SaveResult } from '../shared/sfUtils.js';
import { queryAllInChunks, soqlIn } from '../shared/soql.js';
import { chunkedDml, completedResultsOf, withErrorData } from '../shared/dml.js';
import { descriptor, resolveTargetSelection, runRead } from './shared.js';

const freezePlan = async (
  conn: Connection,
  options: FreezeOptions | UnfreezeOptions,
  direction: FreezeDirection,
  ctx?: UseCaseContext
): Promise<FreezePlan> => {
  checkCancelled(ctx);
  const fieldMap = await describeUserFields(conn);
  const selection = await resolveTargetSelection(conn, options, fieldMap);
  const targets = selection.targets;
  const rows = await queryAllInChunks<UserLoginRow>(
    conn,
    [...new Set(targets.map((target) => target.Id))],
    (chunk) => `SELECT Id, UserId, IsFrozen FROM UserLogin WHERE UserId IN (${soqlIn(chunk)})`
  );
  const byUserId = new Map(rows.map((row) => [row.UserId, row]));
  const users = selection.errors.map(failedResult);
  const updates: FreezeUpdate[] = [];
  for (const target of targets) {
    checkCancelled(ctx);
    const login = byUserId.get(target.Id);
    const result = resolvedTargetResult(target, login);
    if (!login) result.warnings.push(lifecycleMessage('warningMissingUserLogin'));
    else if (direction.isAlreadyInState(login)) result.actions.push(makeNotice(direction.alreadyKey));
    else {
      result.status = 'planned';
      result.actions.push(makeNotice(direction.wouldKey));
      updates.push({
        resultIndex: users.length,
        row: { Id: login.Id, IsFrozen: direction.targetState },
        actionKey: direction.actionKey,
      });
    }
    users.push(result);
  }
  return { direction: direction.targetState ? 'freeze' : 'unfreeze', users, updates, warnings: [] };
};

type FreezeUpdate = { resultIndex: number; row: { Id: string; IsFrozen: boolean }; actionKey: string };
export type FreezePlan = {
  direction: 'freeze' | 'unfreeze';
  users: LifecycleUserResult[];
  updates: FreezeUpdate[];
  warnings: string[];
};

const lifecycleResult = (users: LifecycleUserResult[]): LifecycleResult => ({
  summary: summarizeLifecycle(users),
  users,
});

/**
 * A cancellation or thrown write after something was written rejects with `data.partialResult`:
 * the users needing no write plus those with a save result.
 */
const applyFreezePlan = async (conn: Connection, plan: FreezePlan, ctx?: UseCaseContext): Promise<LifecycleResult> => {
  startProgress(ctx, 'apply');
  const users = plan.users.map((user) => ({
    ...user,
    status: user.status === 'planned' ? ('unchanged' as const) : user.status,
    actions: user.actions.filter((action) => action.key !== 'wouldFreeze' && action.key !== 'wouldUnfreeze'),
    errors: [...user.errors],
    warnings: [...user.warnings],
  }));
  const record = (saveResults: SaveResult[]): void =>
    saveResults.forEach((saveResult, index) => {
      const user = users[plan.updates[index].resultIndex];
      if (saveResult.success) {
        user.status = 'changed';
        user.actions.push(makeNotice(plan.updates[index].actionKey));
      } else {
        user.status = 'failed';
        user.errors.push(...(saveResult.errors ?? []).map((error) => error.message ?? coerceToString(error)));
      }
    });
  let results: SaveResult[] = [];
  if (plan.updates.length > 0) {
    try {
      results = await chunkedDml(
        plan.updates.map((update) => update.row),
        (chunk, options) => conn.sobject('UserLogin').update(chunk, options),
        () => checkCancelled(ctx)
      );
    } catch (error) {
      const completed = completedResultsOf(error);
      if (!completed) throw error;
      record(completed);
      // Rows past the completed ones were never sent or have an unknown outcome.
      const unreported = new Set(plan.updates.slice(completed.length).map((update) => update.resultIndex));
      const partialResult = lifecycleResult(users.filter((_, index) => !unreported.has(index)));
      throw withErrorData(error, { partialResult });
    }
    record(results);
  }
  const result = lifecycleResult(users);
  try {
    endProgress(ctx);
  } catch (error) {
    // A cancellation seen here arrived during the last request, after its results came back.
    if (results.length === 0) throw error;
    throw withErrorData(error, { completedResults: results, partialResult: result });
  }
  return result;
};

export const freeze: WriteUseCase<FreezeOptions, FreezePlan, LifecycleResult> = {
  kind: 'write',
  descriptor: descriptor('freeze', 'Freeze', false, freezeOptionsSchema),
  plan: (conn, options, ctx) => runRead(ctx, () => freezePlan(conn, options, FREEZE, ctx)),
  apply: applyFreezePlan,
};

export const unfreeze: WriteUseCase<UnfreezeOptions, FreezePlan, LifecycleResult> = {
  kind: 'write',
  descriptor: descriptor('unfreeze', 'Unfreeze', false, unfreezeOptionsSchema),
  plan: (conn, options, ctx) => runRead(ctx, () => freezePlan(conn, options, UNFREEZE, ctx)),
  apply: applyFreezePlan,
};

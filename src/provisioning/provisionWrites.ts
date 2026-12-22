import type { Connection } from '@salesforce/core';
import { applyBeforeUserSaves, applyRelatedPhase } from '../relatedRecords/apply.js';
import { cleanupProvisionFailures } from '../relatedRecords/cleanup.js';
import type { AppliedRelatedRecordResult, RelatedRecordPlan } from '../relatedRecords/types.js';
import { errorMessage } from '../shared/dml.js';
import { batch } from '../shared/sfUtils.js';
import type { ResolvedRefs } from './assignmentPlan.js';
import { toUserResult, type OrderedUserResult, type UserPlan } from './userPlan.js';
import {
  applySavedPlan,
  executeBulkUserSaves,
  interruptedResult,
  loadAssignmentRowsByUser,
  loadFrozenLoginIdsByUser,
  markRelatedUnapplied,
  possiblySavedPlanIds,
  saveInterruption,
  type UserSaveOutcome,
} from './userSave.js';

type Interruption = { error: unknown };
type WriteContext = { conn: Connection; refs: ResolvedRefs; beforeWrite: () => void; concurrency: number };

/** Whether a related-record write was confirmed; matched and unattempted results carry no flag. */
const hasRelatedWrites = (plans: UserPlan[]): boolean =>
  plans.some((plan) => plan.relatedResults?.some((result) => 'createdInThisRun' in result));

/** The before-phase related writes, then the User saves. Throws only when nothing needs reporting. */
const saveUsers = async (
  conn: Connection,
  plans: UserPlan[],
  beforeWrite: () => void
): Promise<{ outcomes: UserSaveOutcome[]; failure?: Interruption }> => {
  try {
    await applyBeforeUserSaves(conn, plans, beforeWrite);
  } catch (error) {
    if (!hasRelatedWrites(plans)) throw error;
    const outcomes = plans
      .filter((plan) => plan.errors.length === 0)
      .map((plan): UserSaveOutcome => ({ plan, success: false, errors: [errorMessage(error)], interruption: error }));
    return { outcomes, failure: { error } };
  }
  const outcomes = await executeBulkUserSaves(conn, plans, beforeWrite, hasRelatedWrites(plans));
  return { outcomes, failure: saveInterruption(outcomes) };
};

/**
 * Everything after the User saves. Records each finished user in `done` so a throw loses nothing,
 * and in `partlyUnfrozen` the plans whose finished login update unfroze only some logins.
 */
const applyPostSave = async (
  context: WriteContext,
  saved: UserSaveOutcome[],
  done: Map<UserSaveOutcome, OrderedUserResult>,
  partlyUnfrozen: Set<string>
): Promise<void> => {
  const { conn, refs, beforeWrite, concurrency } = context;
  beforeWrite();
  // Related records are written between the User save and the per-user work, as one bulk stage per sObject.
  const related = new Map<string, AppliedRelatedRecordResult[]>();
  try {
    await applyRelatedPhase(
      conn,
      saved
        .filter((outcome) => outcome.plan.relatedPlans && outcome.id)
        .map((outcome) => ({
          planId: outcome.plan.planId,
          relatedPlans: outcome.plan.relatedPlans as RelatedRecordPlan[],
          savedUserId: outcome.id as string,
        })),
      'after',
      beforeWrite,
      related
    );
  } finally {
    for (const outcome of saved) {
      const results = related.get(outcome.plan.planId);
      if (results) {
        outcome.plan.relatedResults = (outcome.plan.relatedResults ?? []).concat(results);
        outcome.plan.errors.push(
          ...results
            .filter((result) => result.status === 'failed' && result.error)
            .map((result) => result.error as string)
        );
      }
    }
  }
  beforeWrite();
  const frozenLoginIdsByUser = await loadFrozenLoginIdsByUser(
    conn,
    saved.map((outcome) => outcome.id)
  );
  const assignmentRowsByUser = await loadAssignmentRowsByUser(
    conn,
    refs,
    saved.map((outcome) => ({ userId: outcome.id, plan: outcome.plan }))
  );
  for (const group of batch(saved, concurrency)) {
    beforeWrite();
    // Let the whole group finish, so one rejection does not discard the others' outcomes.
    // eslint-disable-next-line no-await-in-loop
    const settled = await Promise.allSettled(
      group.map((outcome) =>
        applySavedPlan({
          conn,
          outcome,
          refs,
          frozenLoginIdsByUser,
          assignmentRowsByUser,
          beforeWrite,
          onPartialUnfreeze: () => partlyUnfrozen.add(outcome.plan.planId),
        })
      )
    );
    settled.forEach((entry, index) => {
      const outcome = group[index];
      done.set(outcome, entry.status === 'fulfilled' ? entry.value : interruptedResult(outcome, entry.reason));
    });
    const rejected = settled.find((entry): entry is PromiseRejectedResult => entry.status === 'rejected');
    if (rejected) throw rejected.reason;
  }
  beforeWrite();
};

/**
 * The live provisioning writes shared by the `provision` use case and `ProvisionUserUseCase`.
 * Once something was written, an interruption is returned as `failure` beside the outcome of
 * every planned user, after any requested cleanup. Before that, the error is thrown unchanged.
 * `finish` runs last; if it throws, the run counts as interrupted.
 */
export const runProvisionWrites = async (
  options: WriteContext & {
    plans: UserPlan[];
    cleanupOnFailure?: boolean;
    saveErrors?: (outcome: UserSaveOutcome) => string[];
    finish?: () => void;
  }
): Promise<{ results: OrderedUserResult[]; failure?: Interruption }> => {
  const { conn, plans, cleanupOnFailure, saveErrors = (outcome): string[] => outcome.errors } = options;
  const saves = await saveUsers(conn, plans, options.beforeWrite);
  const { outcomes } = saves;
  let { failure } = saves;
  const invalid = plans
    .filter((plan) => plan.errors.length > 0)
    .map((plan) => toUserResult(markRelatedUnapplied(plan), 'failed', { includeExistingId: false }));
  const saveFailures = outcomes
    .filter((outcome) => !outcome.success)
    .map((outcome) =>
      toUserResult(markRelatedUnapplied(outcome.plan), 'failed', {
        errors: saveErrors(outcome),
        includeExistingId: false,
      })
    );
  const saved = outcomes.filter((outcome) => outcome.success);
  const done = new Map<UserSaveOutcome, OrderedUserResult>();
  const partlyUnfrozen = new Set<string>();
  if (!failure) {
    try {
      await applyPostSave(options, saved, done, partlyUnfrozen);
    } catch (error) {
      failure = { error };
    }
  }
  // Only an interruption leaves a saved user without a result.
  const applied = saved.map((outcome) => done.get(outcome) ?? interruptedResult(outcome, failure?.error));
  const results = invalid.concat(saveFailures, applied);
  // Compensation runs even after a cancellation: the records it removes belong to failed users.
  if (cleanupOnFailure) await cleanupProvisionFailures(conn, plans, results, possiblySavedPlanIds(outcomes));
  if (!failure) {
    try {
      options.finish?.();
    } catch (error) {
      failure = { error };
    }
  }
  if (!failure) return { results };
  // A finished run reports only a clean sweep as `unfrozen`; an interrupted one, every confirmed unfreeze.
  return {
    results: results.map((result) =>
      partlyUnfrozen.has(result.planId) ? { ...result, actions: [...result.actions, 'unfrozen'] } : result
    ),
    failure,
  };
};

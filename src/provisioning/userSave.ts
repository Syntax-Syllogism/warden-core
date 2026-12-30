import { Connection } from '@salesforce/core';
import {
  loadAssignmentState,
  type GroupMemberRow,
  type PermissionSetAssignmentRow,
} from '../lifecycle/assignmentState.js';
import { toDryRunResults, toUnappliedResults } from '../relatedRecords/apply.js';
import { chunkedDml, completedResultsOf, errorMessage, onInterrupted } from '../shared/dml.js';
import { formatSaveError, pushErrors, runBatches, type SaveResult } from '../shared/sfUtils.js';
import { esc, queryAll } from '../shared/soql.js';
import {
  computeAssignmentDeltaFromState,
  hasAssignmentIntent,
  toDmlPlan,
  type AssignmentDmlPlan,
  type ResolvedRefs,
} from './assignmentPlan.js';
import type { PersonaDefinition } from './planner.js';
import {
  toUserResult,
  type AppliedGrant,
  type AppliedGrantType,
  type OrderedUserResult,
  type UserPlan,
} from './userPlan.js';
import { provisioningMessage } from './messages.js';

const DRY_RUN_CREATE_ID = 'dry-run-create';

/** How many users have per-user work in flight at once. */
export const USER_PROCESS_CONCURRENCY = 10;

export type UserSaveOutcome = {
  plan: UserPlan;
  success: boolean;
  id?: string;
  errors: string[];
  /** Set on rows left without an outcome because cancellation or a thrown write stopped the bulk save. */
  interruption?: unknown;
  /** Set on rows of a request that threw: they may or may not have been saved. */
  unconfirmed?: boolean;
};

const appendAssignmentActions = (actions: string[], dmlPlan: AssignmentDmlPlan): void => {
  const addActionIfAny = (values: unknown[], action: string): void => {
    if (values.length > 0) actions.push(action);
  };
  addActionIfAny(dmlPlan.permissionSets.adds, 'wouldAssignPermissionSet');
  addActionIfAny(dmlPlan.permissionSets.removes, 'wouldRemovePermissionSet');
  addActionIfAny(dmlPlan.permissionSetGroups.adds, 'wouldAssignPermissionSetGroup');
  addActionIfAny(dmlPlan.permissionSetGroups.removes, 'wouldRemovePermissionSetGroup');
  addActionIfAny(dmlPlan.publicGroups.adds, 'wouldAddPublicGroupMember');
  addActionIfAny(dmlPlan.publicGroups.removes, 'wouldRemovePublicGroupMember');
  addActionIfAny(dmlPlan.queues.adds, 'wouldAddQueueMember');
  addActionIfAny(dmlPlan.queues.removes, 'wouldRemoveQueueMember');
};

const refsForTarget = (refsByKey: Map<string, string>, targetId: string): string[] => {
  const matched: string[] = [];
  for (const [ref, id] of refsByKey) {
    if (id === targetId) matched.push(ref);
  }
  return matched;
};

const toAppliedGrant = (
  type: AppliedGrantType,
  targetId: string,
  refs: ResolvedRefs,
  refsByKey: Map<string, string>,
  result: SaveResult
): AppliedGrant => {
  const apiName = refs.labels?.[targetId]?.apiName;
  const label = refs.labels?.[targetId]?.label ?? apiName;
  const matchedRefs = refsForTarget(refsByKey, targetId);
  return {
    type,
    targetId,
    ...(apiName ? { apiName } : {}),
    ...(label ? { label } : {}),
    ...(matchedRefs.length > 0 ? { refs: matchedRefs } : {}),
    ...(typeof result.id === 'string' && result.id.length > 0 ? { assignmentId: result.id } : {}),
  };
};

type GrantSpec = {
  type: AppliedGrantType;
  targetIds: string[];
  refsByKey: Map<string, string>;
};

const performAssignmentDml = async (
  conn: Connection,
  userId: string,
  dmlPlan: AssignmentDmlPlan,
  refs: ResolvedRefs,
  actions: string[],
  errors: string[],
  onGrant: (grant: AppliedGrant) => void,
  beforeWrite: () => void = (): void => undefined
): Promise<void> => {
  const runDml = async <T>(
    rows: T[],
    action: string,
    write: (chunk: T[], options: { allOrNone: false }) => Promise<SaveResult | SaveResult[]>,
    grant?: GrantSpec
  ): Promise<void> => {
    const record = (saveResults: SaveResult[]): void => {
      if (saveResults.some((result) => result.success)) actions.push(action);
      pushErrors(errors, saveResults);
      if (grant) {
        for (const [index, result] of saveResults.entries()) {
          const targetId = grant.targetIds[index];
          if (result?.success === true && targetId !== undefined) {
            onGrant(toAppliedGrant(grant.type, targetId, refs, grant.refsByKey, result));
          }
        }
      }
    };
    record(await onInterrupted(chunkedDml(rows, write, beforeWrite), record));
  };
  await runDml(
    dmlPlan.permissionSets.adds.map((id) => ({ AssigneeId: userId, PermissionSetId: id })),
    'assignedPermissionSet',
    (chunk, options) => conn.sobject('PermissionSetAssignment').create(chunk, options),
    { type: 'Permission Set', targetIds: dmlPlan.permissionSets.adds, refsByKey: refs.permissionSetIdsByRef }
  );
  await runDml(dmlPlan.permissionSets.removes, 'removedPermissionSet', (chunk, options) =>
    conn.sobject('PermissionSetAssignment').delete(chunk, options)
  );
  await runDml(
    dmlPlan.permissionSetGroups.adds.map((id) => ({ AssigneeId: userId, PermissionSetGroupId: id })),
    'assignedPermissionSetGroup',
    (chunk, options) => conn.sobject('PermissionSetAssignment').create(chunk, options),
    {
      type: 'Permission Set Group',
      targetIds: dmlPlan.permissionSetGroups.adds,
      refsByKey: refs.permissionSetGroupIdsByRef,
    }
  );
  await runDml(dmlPlan.permissionSetGroups.removes, 'removedPermissionSetGroup', (chunk, options) =>
    conn.sobject('PermissionSetAssignment').delete(chunk, options)
  );
  await runDml(
    dmlPlan.publicGroups.adds.map((groupId) => ({ GroupId: groupId, UserOrGroupId: userId })),
    'addedPublicGroupMember',
    (chunk, options) => conn.sobject('GroupMember').create(chunk, options),
    { type: 'Public Group', targetIds: dmlPlan.publicGroups.adds, refsByKey: refs.publicGroupIdsByRef }
  );
  await runDml(dmlPlan.publicGroups.removes, 'removedPublicGroupMember', (chunk, options) =>
    conn.sobject('GroupMember').delete(chunk, options)
  );
  await runDml(
    dmlPlan.queues.adds.map((groupId) => ({ GroupId: groupId, UserOrGroupId: userId })),
    'addedQueueMember',
    (chunk, options) => conn.sobject('GroupMember').create(chunk, options),
    { type: 'Queue', targetIds: dmlPlan.queues.adds, refsByKey: refs.queueIdsByRef }
  );
  await runDml(dmlPlan.queues.removes, 'removedQueueMember', (chunk, options) =>
    conn.sobject('GroupMember').delete(chunk, options)
  );
};

/** A user's current assignments and memberships, which the assignment delta is computed from. */
export type AssignmentRows = { assignments: PermissionSetAssignmentRow[]; memberships: GroupMemberRow[] };

const queryAssignmentRows = async (conn: Connection, userIds: string[]): Promise<Map<string, AssignmentRows>> => {
  const { psaByUserId, groupByUserId } = await loadAssignmentState(conn, userIds, {
    permissionSetAssignments: true,
    groupMemberships: true,
  });
  return new Map(
    userIds.map((userId) => [
      userId,
      { assignments: psaByUserId.get(userId) ?? [], memberships: groupByUserId.get(userId) ?? [] },
    ])
  );
};

/** Batch-load the rows for every existing user whose plan has assignments to reconcile. */
export const loadAssignmentRowsByUser = async (
  conn: Connection,
  refs: ResolvedRefs,
  users: Array<{ userId: string | undefined; plan: UserPlan }>
): Promise<Map<string, AssignmentRows>> => {
  const ids = users.flatMap(({ userId, plan }) =>
    userId !== undefined && hasAssignmentIntent(plan.effectivePersona, refs) ? [userId] : []
  );
  return queryAssignmentRows(conn, [...new Set(ids)]);
};

const applyAssignments = async (options: {
  conn: Connection;
  userId: string;
  persona: PersonaDefinition;
  refs: ResolvedRefs;
  dryRun: boolean;
  actions: string[];
  errors: string[];
  onGrant?: (grant: AppliedGrant) => void;
  assignmentRowsByUser?: Map<string, AssignmentRows>;
  beforeWrite?: () => void;
}): Promise<void> => {
  const { conn, userId, persona, refs, dryRun, actions, errors, onGrant, assignmentRowsByUser, beforeWrite } = options;
  if (!hasAssignmentIntent(persona, refs)) return;

  let rows = userId === DRY_RUN_CREATE_ID ? undefined : assignmentRowsByUser?.get(userId);
  // Writes make the loaded rows stale, so another plan row for the same user must query again.
  if (!dryRun) assignmentRowsByUser?.delete(userId);
  if (!rows && userId !== DRY_RUN_CREATE_ID) rows = (await queryAssignmentRows(conn, [userId])).get(userId);
  const assignmentRows = rows?.assignments ?? [];
  const membershipRows = rows?.memberships ?? [];
  const delta = computeAssignmentDeltaFromState(persona, refs, assignmentRows, membershipRows);
  const dmlPlan = toDmlPlan(delta, assignmentRows, membershipRows);

  if (dryRun) {
    appendAssignmentActions(actions, dmlPlan);
    return;
  }
  await performAssignmentDml(
    conn,
    userId,
    dmlPlan,
    refs,
    actions,
    errors,
    onGrant ?? ((): void => undefined),
    beforeWrite
  );
};

const saveOutcome = (plan: UserPlan, result: SaveResult | undefined): UserSaveOutcome => ({
  plan,
  success: result?.success === true && Boolean(result.id),
  id: result?.id ?? plan.existing?.Id,
  errors: (result?.errors ?? []).map((error) => formatSaveError(error)),
});

/**
 * Save the User records, creates first. Cancellation or a thrown write after some rows were saved
 * does not throw: every plan still gets an outcome, and the ones never confirmed are failures
 * carrying `interruption`. With nothing saved yet, the error is thrown unchanged, unless
 * `hasPriorWrites` says earlier writes of this run still need reporting and cleanup.
 */
export const executeBulkUserSaves = async (
  conn: Connection,
  plans: UserPlan[],
  beforeStage: () => void = (): void => undefined,
  hasPriorWrites = false
): Promise<UserSaveOutcome[]> => {
  const validPlans = plans.filter((plan) => plan.errors.length === 0);
  const createPlans = validPlans.filter((plan) => !plan.existing);
  const updatePlans = validPlans.filter((plan): plan is UserPlan & { existing: NonNullable<UserPlan['existing']> } =>
    Boolean(plan.existing)
  );
  // Rows of the request now awaiting an answer. Only the send itself can tell this: the error code cannot.
  let inFlight = 0;
  const send = <T>(
    rows: T[],
    write: (chunk: T[], options: { allOrNone: false }) => Promise<SaveResult | SaveResult[]>
  ): Promise<SaveResult[]> =>
    chunkedDml(
      rows,
      async (chunk, options) => {
        inFlight = chunk.length;
        const results = await write(chunk, options);
        inFlight = 0;
        return results;
      },
      beforeStage
    );
  const stages = [
    {
      plans: createPlans,
      write: (): Promise<SaveResult[]> =>
        send(
          createPlans.map((plan) => plan.target),
          (chunk, options) => conn.sobject('User').create(chunk, options)
        ),
    },
    {
      plans: updatePlans,
      write: (): Promise<SaveResult[]> =>
        send(
          updatePlans.map((plan) => ({ ...plan.target, Id: plan.existing.Id })),
          (chunk, options) => conn.sobject('User').update(chunk, options)
        ),
    },
  ];

  const outcomes: UserSaveOutcome[] = [];
  let stopped: { error: unknown } | undefined;
  for (const stage of stages) {
    if (stage.plans.length === 0) continue;
    let results: SaveResult[] = [];
    let unanswered = 0;
    if (!stopped) {
      try {
        // eslint-disable-next-line no-await-in-loop
        results = await stage.write();
      } catch (error) {
        const completed = completedResultsOf(error);
        if (!completed && outcomes.length === 0 && !hasPriorWrites) throw error;
        stopped = { error };
        results = completed ?? [];
        unanswered = inFlight;
      }
    }
    const failure = stopped;
    outcomes.push(
      ...stage.plans.map((plan, index): UserSaveOutcome => {
        if (!failure || index < results.length) return saveOutcome(plan, results[index]);
        return {
          plan,
          success: false,
          errors: [errorMessage(failure.error)],
          interruption: failure.error,
          ...(index < results.length + unanswered ? { unconfirmed: true } : {}),
        };
      })
    );
  }
  return outcomes;
};

/** The error that stopped a bulk save, if one did. */
export const saveInterruption = (outcomes: UserSaveOutcome[]): { error: unknown } | undefined => {
  const stopped = outcomes.find((outcome) => outcome.interruption !== undefined);
  return stopped ? { error: stopped.interruption } : undefined;
};

/** Plans whose User exists, or may exist, so cleanup keeps the records the User links to. */
export const possiblySavedPlanIds = (outcomes: UserSaveOutcome[]): string[] =>
  outcomes.filter((outcome) => outcome.success || outcome.unconfirmed).map((outcome) => outcome.plan.planId);

/** A saved user whose post-save work was cut short. */
export const interruptedResult = (outcome: UserSaveOutcome, error: unknown): OrderedUserResult =>
  toUserResult(markRelatedUnapplied(outcome.plan), 'failed', {
    id: outcome.id,
    errors: outcome.plan.errors.concat(errorMessage(error)),
  });

/** Report a user's related plans as unattempted — the run never reached the related DML stage. */
export const markRelatedUnapplied = (plan: UserPlan): UserPlan => {
  if (plan.relatedPlans) {
    const attempted = new Set((plan.relatedResults ?? []).map((result) => result.relationship));
    plan.relatedResults = (plan.relatedResults ?? []).concat(
      toUnappliedResults(plan.relatedPlans.filter((related) => !attempted.has(related.relationship)))
    );
  }
  return plan;
};

export const queryFrozenLoginIds = async (conn: Connection, userId: string): Promise<string[]> =>
  (
    await queryAll<{ Id: string }>(conn, `SELECT Id FROM UserLogin WHERE UserId = '${esc(userId)}' AND IsFrozen = true`)
  ).map((row) => row.Id);

export const loadFrozenLoginIdsByUser = async (
  conn: Connection,
  userIds: Array<string | undefined>
): Promise<Map<string, string[]>> => {
  const ids = [...new Set(userIds.filter((id) => id !== undefined))];
  const { userLoginByUserId } = await loadAssignmentState(conn, ids, { userLogin: true });
  const frozenLoginIdsByUser = new Map<string, string[]>();
  for (const [userId, logins] of userLoginByUserId) {
    const frozenIds = logins.filter((login) => login.IsFrozen === true).map((login) => login.Id);
    if (frozenIds.length > 0) frozenLoginIdsByUser.set(userId, frozenIds);
  }
  return frozenLoginIdsByUser;
};

const getFrozenLoginIds = async (
  conn: Connection,
  userId: string,
  frozenLoginIdsByUser?: Map<string, string[]>
): Promise<string[]> =>
  frozenLoginIdsByUser ? frozenLoginIdsByUser.get(userId) ?? [] : queryFrozenLoginIds(conn, userId);

export const planDryRunResult = async (options: {
  conn: Connection;
  plan: UserPlan;
  refs: ResolvedRefs;
  frozenLoginIdsByUser?: Map<string, string[]>;
  assignmentRowsByUser?: Map<string, AssignmentRows>;
}): Promise<OrderedUserResult> => {
  const { conn, plan, refs, frozenLoginIdsByUser, assignmentRowsByUser } = options;
  if (plan.relatedPlans) plan.relatedResults = toDryRunResults(plan.relatedPlans);
  if (plan.errors.length > 0) return toUserResult(plan, 'failed', { includeExistingId: false });
  const dryRunId = plan.existing?.Id ?? DRY_RUN_CREATE_ID;
  if (plan.existing && (await getFrozenLoginIds(conn, plan.existing.Id, frozenLoginIdsByUser)).length > 0)
    plan.actions.push('wouldUnfreeze');
  await applyAssignments({
    conn,
    userId: dryRunId,
    persona: plan.effectivePersona,
    refs,
    dryRun: true,
    actions: plan.actions,
    errors: plan.errors,
    assignmentRowsByUser,
  });
  return toUserResult(plan, 'planned');
};

/** Preview every plan, in order, after loading the current state of all existing users in batches. */
export const planDryRunResults = async (
  conn: Connection,
  plans: UserPlan[],
  refs: ResolvedRefs
): Promise<OrderedUserResult[]> => {
  const validPlans = plans.filter((plan) => plan.errors.length === 0);
  const frozenLoginIdsByUser = await loadFrozenLoginIdsByUser(
    conn,
    validPlans.map((plan) => plan.existing?.Id)
  );
  const assignmentRowsByUser = await loadAssignmentRowsByUser(
    conn,
    refs,
    validPlans.map((plan) => ({ userId: plan.existing?.Id, plan }))
  );
  return runBatches(plans, USER_PROCESS_CONCURRENCY, (plan) =>
    planDryRunResult({ conn, plan, refs, frozenLoginIdsByUser, assignmentRowsByUser })
  );
};

export const applySavedPlan = async (options: {
  conn: Connection;
  outcome: UserSaveOutcome;
  refs: ResolvedRefs;
  frozenLoginIdsByUser?: Map<string, string[]>;
  assignmentRowsByUser?: Map<string, AssignmentRows>;
  message?: (key: string, args?: string[]) => string;
  beforeWrite?: () => void;
  /** Called when a finished update unfroze only some logins, for reporting if the run is interrupted. */
  onPartialUnfreeze?: () => void;
}): Promise<OrderedUserResult> => {
  const { conn, outcome, refs, frozenLoginIdsByUser, message = provisioningMessage, beforeWrite } = options;
  const { plan, id } = outcome;
  if (!id) return toUserResult(plan, 'failed', { includeExistingId: false, errors: [message('errorMissingSaveId')] });
  const frozenIds = await getFrozenLoginIds(conn, id, frozenLoginIdsByUser);
  if (frozenIds.length > 0) {
    const record = (saveResults: SaveResult[], cutShort = false): void => {
      if (frozenLoginIdsByUser) {
        // Another plan row can target the same user. Keep only the logins still needing an update.
        const unfrozenIds = new Set(frozenIds.filter((_, index) => saveResults[index]?.success === true));
        frozenLoginIdsByUser.set(
          id,
          (frozenLoginIdsByUser.get(id) ?? []).filter((loginId) => !unfrozenIds.has(loginId))
        );
      }
      const unfreezeErrors: string[] = [];
      pushErrors(unfreezeErrors, saveResults);
      plan.errors.push(...unfreezeErrors);
      // A cut-short update reports any confirmed unfreeze; a finished one only a clean sweep.
      const anyUnfrozen = saveResults.some((result) => result.success);
      if (cutShort ? anyUnfrozen : unfreezeErrors.length === 0) plan.actions.push('unfrozen');
      else if (anyUnfrozen) options.onPartialUnfreeze?.();
    };
    record(
      await onInterrupted(
        chunkedDml(
          frozenIds.map((loginId) => ({ Id: loginId, IsFrozen: false })),
          (chunk, dmlOptions) => conn.sobject('UserLogin').update(chunk, dmlOptions),
          beforeWrite
        ),
        (completed) => record(completed, true)
      )
    );
  }
  const grants: AppliedGrant[] = [];
  delete plan.grants;
  await applyAssignments({
    conn,
    userId: id,
    persona: plan.effectivePersona,
    refs,
    dryRun: false,
    actions: plan.actions,
    errors: plan.errors,
    onGrant: (grant) => {
      grants.push(grant);
      plan.grants = grants;
    },
    assignmentRowsByUser: options.assignmentRowsByUser,
    beforeWrite,
  });
  const status = plan.errors.length > 0 ? 'failed' : plan.existing ? 'updated' : 'created';
  return toUserResult(plan, status, { id });
};

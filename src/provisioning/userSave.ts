import { Connection } from '@salesforce/core';
import { loadAssignmentState } from '../lifecycle/assignmentState.js';
import { toDryRunResults, toUnappliedResults } from '../relatedRecords/apply.js';
import { chunkedDml } from '../shared/dml.js';
import { formatSaveError, pushErrors, type SaveResult } from '../shared/sfUtils.js';
import { esc, queryAll } from '../shared/soql.js';
import {
  computeAssignmentDeltaFromState,
  hasAssignmentIntent,
  toDmlPlan,
  type AssignmentDmlPlan,
  type ResolvedRefs,
} from './assignmentPlan.js';
import type { PersonaDefinition } from './planner.js';
import { toUserResult, type OrderedUserResult, type UserPlan } from './userPlan.js';
import { provisioningMessage } from './messages.js';

const DRY_RUN_CREATE_ID = 'dry-run-create';

export type UserSaveOutcome = {
  plan: UserPlan;
  success: boolean;
  id?: string;
  errors: string[];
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

const performAssignmentDml = async (
  conn: Connection,
  userId: string,
  dmlPlan: AssignmentDmlPlan,
  actions: string[],
  errors: string[],
  beforeWrite: () => void = (): void => undefined
): Promise<void> => {
  const runDml = async <T>(
    rows: T[],
    action: string,
    write: (chunk: T[], options: { allOrNone: false }) => Promise<SaveResult | SaveResult[]>
  ): Promise<void> => {
    const saveResults = await chunkedDml(rows, write, beforeWrite);
    if (saveResults.some((saveResult) => saveResult.success)) actions.push(action);
    pushErrors(errors, saveResults);
  };
  await runDml(
    dmlPlan.permissionSets.adds.map((id) => ({ AssigneeId: userId, PermissionSetId: id })),
    'assignedPermissionSet',
    (chunk, options) => conn.sobject('PermissionSetAssignment').create(chunk, options)
  );
  await runDml(dmlPlan.permissionSets.removes, 'removedPermissionSet', (chunk, options) =>
    conn.sobject('PermissionSetAssignment').delete(chunk, options)
  );
  await runDml(
    dmlPlan.permissionSetGroups.adds.map((id) => ({ AssigneeId: userId, PermissionSetGroupId: id })),
    'assignedPermissionSetGroup',
    (chunk, options) => conn.sobject('PermissionSetAssignment').create(chunk, options)
  );
  await runDml(dmlPlan.permissionSetGroups.removes, 'removedPermissionSetGroup', (chunk, options) =>
    conn.sobject('PermissionSetAssignment').delete(chunk, options)
  );
  await runDml(
    dmlPlan.publicGroups.adds.map((groupId) => ({ GroupId: groupId, UserOrGroupId: userId })),
    'addedPublicGroupMember',
    (chunk, options) => conn.sobject('GroupMember').create(chunk, options)
  );
  await runDml(dmlPlan.publicGroups.removes, 'removedPublicGroupMember', (chunk, options) =>
    conn.sobject('GroupMember').delete(chunk, options)
  );
  await runDml(
    dmlPlan.queues.adds.map((groupId) => ({ GroupId: groupId, UserOrGroupId: userId })),
    'addedQueueMember',
    (chunk, options) => conn.sobject('GroupMember').create(chunk, options)
  );
  await runDml(dmlPlan.queues.removes, 'removedQueueMember', (chunk, options) =>
    conn.sobject('GroupMember').delete(chunk, options)
  );
};

const applyAssignments = async (
  conn: Connection,
  userId: string,
  persona: PersonaDefinition,
  refs: ResolvedRefs,
  dryRun: boolean,
  actions: string[],
  errors: string[],
  beforeWrite: () => void = (): void => undefined
): Promise<void> => {
  if (!hasAssignmentIntent(persona, refs)) return;

  const state =
    userId === DRY_RUN_CREATE_ID
      ? undefined
      : await loadAssignmentState(conn, [userId], { permissionSetAssignments: true, groupMemberships: true });
  const assignmentRows = state?.psaByUserId.get(userId) ?? [];
  const membershipRows = state?.groupByUserId.get(userId) ?? [];
  const delta = computeAssignmentDeltaFromState(persona, refs, assignmentRows, membershipRows);
  const dmlPlan = toDmlPlan(delta, assignmentRows, membershipRows);

  if (dryRun) {
    appendAssignmentActions(actions, dmlPlan);
    return;
  }
  await performAssignmentDml(conn, userId, dmlPlan, actions, errors, beforeWrite);
};

export const executeBulkUserSaves = async (
  conn: Connection,
  plans: UserPlan[],
  beforeStage: () => void = (): void => undefined
): Promise<UserSaveOutcome[]> => {
  const validPlans = plans.filter((plan) => plan.errors.length === 0);
  const createPlans = validPlans.filter((plan) => !plan.existing);
  const updatePlans = validPlans.filter((plan): plan is UserPlan & { existing: NonNullable<UserPlan['existing']> } =>
    Boolean(plan.existing)
  );
  const outcomes: UserSaveOutcome[] = [];

  if (createPlans.length > 0) {
    const createResults = await chunkedDml(
      createPlans.map((plan) => plan.target),
      (chunk, options) => conn.sobject('User').create(chunk, options),
      beforeStage
    );
    outcomes.push(
      ...createPlans.map((plan, idx) => ({
        plan,
        success: createResults[idx]?.success === true && Boolean(createResults[idx]?.id),
        id: createResults[idx]?.id,
        errors: (createResults[idx]?.errors ?? []).map((error) => formatSaveError(error)),
      }))
    );
  }

  if (updatePlans.length > 0) {
    const updateResults = await chunkedDml(
      updatePlans.map((plan) => ({ ...plan.target, Id: plan.existing.Id })),
      (chunk, options) => conn.sobject('User').update(chunk, options),
      beforeStage
    );
    outcomes.push(
      ...updatePlans.map((plan, idx) => ({
        plan,
        success: updateResults[idx]?.success === true && Boolean(updateResults[idx]?.id),
        id: updateResults[idx]?.id ?? plan.existing.Id,
        errors: (updateResults[idx]?.errors ?? []).map((error) => formatSaveError(error)),
      }))
    );
  }

  return outcomes;
};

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
}): Promise<OrderedUserResult> => {
  const { conn, plan, refs, frozenLoginIdsByUser } = options;
  if (plan.relatedPlans) plan.relatedResults = toDryRunResults(plan.relatedPlans);
  if (plan.errors.length > 0) return toUserResult(plan, 'failed', { includeExistingId: false });
  const dryRunId = plan.existing?.Id ?? DRY_RUN_CREATE_ID;
  if (plan.existing && (await getFrozenLoginIds(conn, plan.existing.Id, frozenLoginIdsByUser)).length > 0)
    plan.actions.push('wouldUnfreeze');
  await applyAssignments(conn, dryRunId, plan.effectivePersona, refs, true, plan.actions, plan.errors);
  return toUserResult(plan, 'planned');
};

export const applySavedPlan = async (options: {
  conn: Connection;
  outcome: UserSaveOutcome;
  refs: ResolvedRefs;
  frozenLoginIdsByUser?: Map<string, string[]>;
  message?: (key: string, args?: string[]) => string;
  beforeWrite?: () => void;
}): Promise<OrderedUserResult> => {
  const { conn, outcome, refs, frozenLoginIdsByUser, message = provisioningMessage, beforeWrite } = options;
  const { plan, id } = outcome;
  if (!id) return toUserResult(plan, 'failed', { includeExistingId: false, errors: [message('errorMissingSaveId')] });
  const frozenIds = await getFrozenLoginIds(conn, id, frozenLoginIdsByUser);
  if (frozenIds.length > 0) {
    const unfreezeResult = await chunkedDml(
      frozenIds.map((loginId) => ({ Id: loginId, IsFrozen: false })),
      (chunk, dmlOptions) => conn.sobject('UserLogin').update(chunk, dmlOptions),
      beforeWrite
    );
    if (frozenLoginIdsByUser) {
      // Another plan row can target the same user. Keep only the logins still needing an update.
      const unfrozenIds = new Set(frozenIds.filter((_, index) => unfreezeResult[index]?.success === true));
      frozenLoginIdsByUser.set(
        id,
        (frozenLoginIdsByUser.get(id) ?? []).filter((loginId) => !unfrozenIds.has(loginId))
      );
    }
    const unfreezeErrors: string[] = [];
    pushErrors(unfreezeErrors, unfreezeResult);
    if (unfreezeErrors.length > 0) plan.errors.push(...unfreezeErrors);
    else plan.actions.push('unfrozen');
  }
  await applyAssignments(conn, id, plan.effectivePersona, refs, false, plan.actions, plan.errors, beforeWrite);
  const status = plan.errors.length > 0 ? 'failed' : plan.existing ? 'updated' : 'created';
  return toUserResult(plan, status, { id });
};

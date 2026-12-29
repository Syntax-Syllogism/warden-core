import type { Connection } from '@salesforce/core';
import { describeUserFields } from '../shared/userFields.js';
import { resolveTargetField, resolveTargets } from '../lifecycle/targeting.js';
import { lifecycleMessage } from '../lifecycle/messages.js';
import { failedResult, summarizeLifecycle } from '../lifecycle/output.js';
import type { LifecycleResult, LifecycleUserResult, TargetRequest, LabelBundle } from '../lifecycle/types.js';
import { loadAssignmentState } from '../lifecycle/assignmentState.js';
import { readSnapshotFile } from '../lifecycle/snapshotState.js';
import { runAssignmentCreates, runRecordUpdate } from '../lifecycle/dmlRunner.js';
import { parseSnapshot } from '../spec/parse.js';
import { restoreOptionsSchema, type RestoreOptions } from '../commandOptions.js';
import { checkCancelled, type UseCaseContext, type WriteUseCase } from '../useCase.js';
import { makeRestoreUserPlan, resolveRestoreRefs, type RestoreUserPlan } from '../lifecycle/restorePlan.js';
import { applyPerUser, descriptor, runRead } from './shared.js';

export type RestorePlan = {
  users: RestoreUserPlan[];
  errors: LifecycleUserResult[];
  warnings: string[];
  preview: LifecycleResult;
};

const applyRestoreUserPlan = async (
  conn: Connection,
  plan: RestoreUserPlan,
  beforeWrite: () => void
): Promise<void> => {
  const result = plan.result;
  if (plan.userUpdate)
    await runRecordUpdate({
      conn,
      result,
      sobject: 'User',
      rows: [plan.userUpdate],
      actionKey: 'activated',
      beforeWrite,
    });
  await runRecordUpdate({
    conn,
    result,
    sobject: 'UserLogin',
    rows: plan.loginUpdates,
    actionKey: 'unfrozen',
    beforeWrite,
  });
  const create = async (
    sobject: 'PermissionSetAssignment' | 'GroupMember' | 'PermissionSetLicenseAssign',
    rows: Array<Record<string, string>>,
    actionKey: string,
    items: LabelBundle[]
  ): Promise<void> => runAssignmentCreates({ conn, result, sobject, rows, actionKey, items, beforeWrite });
  await create(
    'PermissionSetAssignment',
    plan.permissionSetAdds.map((id) => ({ AssigneeId: plan.userId, PermissionSetId: id })),
    'assignedPermissionSet',
    plan.permissionSetItems
  );
  await create(
    'PermissionSetAssignment',
    plan.permissionSetGroupAdds.map((id) => ({ AssigneeId: plan.userId, PermissionSetGroupId: id })),
    'assignedPermissionSetGroup',
    plan.permissionSetGroupItems
  );
  await create(
    'GroupMember',
    plan.publicGroupAdds.map((id) => ({ GroupId: id, UserOrGroupId: plan.userId })),
    'addedPublicGroupMember',
    plan.publicGroupItems
  );
  await create(
    'GroupMember',
    plan.queueAdds.map((id) => ({ GroupId: id, UserOrGroupId: plan.userId })),
    'addedQueueMember',
    plan.queueItems
  );
  await create(
    'PermissionSetLicenseAssign',
    plan.licenseAdds.map((id) => ({ AssigneeId: plan.userId, PermissionSetLicenseId: id })),
    'assignedPermissionSetLicense',
    plan.licenseItems
  );
};

const restorePlan = async (conn: Connection, options: RestoreOptions, ctx?: UseCaseContext): Promise<RestorePlan> => {
  checkCancelled(ctx);
  const snapshotFile = options.snapshotDoc
    ? parseSnapshot(options.snapshotDoc)
    : options.snapshotPath
    ? await readSnapshotFile(options.snapshotPath)
    : undefined;
  if (!snapshotFile) throw new Error('A snapshot document or path is required.');
  const fieldMap = await describeUserFields(conn);
  const requests: TargetRequest[] = [];
  const errors: LifecycleUserResult[] = [];
  for (const [order, user] of snapshotFile.users.entries()) {
    const field = resolveTargetField(user.match, fieldMap);
    if (!field)
      errors.push({
        key: `${user.match}:${user.matchValue}`,
        status: 'failed',
        actions: [],
        skipped: [],
        warnings: [],
        errors: [lifecycleMessage('errorInvalidUserMatchField', [user.match])],
      });
    else requests.push({ key: `${field}:${user.matchValue}`, field, value: user.matchValue, order });
  }
  const resolved = await resolveTargets(conn, requests, fieldMap);
  errors.push(...resolved.errors.map(failedResult));
  const [state, refs] = await Promise.all([
    loadAssignmentState(
      conn,
      resolved.targets.map((target) => target.Id)
    ),
    resolveRestoreRefs(conn, snapshotFile.users),
  ]);
  const plans = resolved.targets.map((target) =>
    makeRestoreUserPlan(state, refs, snapshotFile.users[target.order], target)
  );
  const warnings = plans.flatMap((plan) => plan.preview.warnings);
  const previewUsers = errors.concat(plans.map((plan) => plan.preview));
  return {
    users: plans,
    errors,
    warnings,
    preview: { summary: summarizeLifecycle(previewUsers), users: previewUsers },
  };
};

export const restore: WriteUseCase<RestoreOptions, RestorePlan, LifecycleResult> = {
  kind: 'write',
  descriptor: descriptor('restore', 'Restore', false, restoreOptionsSchema),
  plan: (conn, options, ctx) => runRead(ctx, () => restorePlan(conn, options, ctx)),
  apply: (conn, plan, ctx) =>
    applyPerUser({
      ctx,
      users: plan.users,
      errors: plan.errors,
      apply: (user, beforeWrite) => applyRestoreUserPlan(conn, user, beforeWrite),
    }),
};

import { describeUserFields } from '../shared/userFields.js';
import { loadAssignmentState } from '../lifecycle/assignmentState.js';
import { buildSnapshotFile, type UserSnapshotFile } from '../lifecycle/snapshotState.js';
import { snapshotOptionsSchema, type SnapshotOptions } from '../commandOptions.js';
import { type ReadUseCase } from '../useCase.js';
import { descriptor, resolveTargetSelection, runRead } from './shared.js';

export const snapshot: ReadUseCase<SnapshotOptions, UserSnapshotFile> = {
  kind: 'read',
  descriptor: descriptor('snapshot', 'Snapshot', false, snapshotOptionsSchema),
  run: (conn, options, ctx) =>
    runRead(ctx, async () => {
      const fieldMap = await describeUserFields(conn);
      const selection = await resolveTargetSelection(conn, options, fieldMap);
      if (selection.errors.length > 0) throw new Error(selection.errors.map((error) => error.message).join('; '));
      const state = await loadAssignmentState(
        conn,
        selection.targets.map((target) => target.Id)
      );
      return buildSnapshotFile(conn, selection.targets, state, options.org);
    }),
};

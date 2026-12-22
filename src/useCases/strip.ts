import type { Connection } from '@salesforce/core';
import { describeUserFields } from '../shared/userFields.js';
import { failedResult, summarizeLifecycle } from '../lifecycle/output.js';
import type { LifecycleResult, TargetError } from '../lifecycle/types.js';
import { loadAssignmentState, type AssignmentState } from '../lifecycle/assignmentState.js';
import { buildTargetState, type StripFlags, type StripTargetState } from '../lifecycle/stripPlan.js';
import { applyStripState } from '../lifecycle/stripApply.js';
import { stripOptionsSchema, type StripOptions } from '../commandOptions.js';
import { checkCancelled, type UseCaseContext, type WriteUseCase } from '../useCase.js';
import { resolveReferences } from '../provisioning/referenceResolution.js';
import type { RevocationPlanRow } from '../spec/conformanceFixture.js';
import {
  buildPersonaTargetState,
  heldPersonasFromFile,
  ledgerTargetsForUser,
  personaDefinitionsForStrip,
} from '../lifecycle/personaStripState.js';
import { applyPerUser, descriptor, resolveTargetSelection, runRead } from './shared.js';

export type StripPlan = {
  states: StripTargetState[];
  errors: TargetError[];
  preview: LifecycleResult;
  warnings: string[];
  revocationRows?: RevocationPlanRow[];
};

const stripFlags = (options: StripOptions): Record<string, unknown> => ({
  user: options.user,
  'users-def': options.usersPath,
  'external-id': options.externalId,
  'input-format': options.inputFormat,
  'csv-list-delimiter': options.csvListDelimiter,
  'no-freeze': options.noFreeze,
  'no-deactivate': options.noDeactivate,
  'keep-permsets': options.keepPermsets,
  'keep-permset-groups': options.keepPermsetGroups,
  'keep-public-groups': options.keepPublicGroups,
  'keep-queues': options.keepQueues,
  'keep-licenses': options.keepLicenses,
  persona: options.personas,
  'all-personas': options.allPersonas,
  'persona-source': options.personaSource,
});

const isPersonaMode = (options: StripOptions): boolean =>
  options.allPersonas === true || (options.personas !== undefined && options.personas.length > 0);

const stripFlagsForPersona = (options: StripOptions, dryRun: boolean): StripFlags => ({
  ...stripFlags(options),
  'no-freeze': options.freeze !== true || options.noFreeze === true,
  'no-deactivate': options.deactivate !== true || options.noDeactivate === true,
  'dry-run': dryRun,
});

const makeStripPlan = async (conn: Connection, options: StripOptions, ctx?: UseCaseContext): Promise<StripPlan> => {
  checkCancelled(ctx);
  const fieldMap = await describeUserFields(conn);
  const selection = await resolveTargetSelection(conn, options, fieldMap);
  const stateMaps = await loadAssignmentState(
    conn,
    selection.targets.map((target) => target.Id)
  );
  const flags = stripFlags(options);
  if (isPersonaMode(options)) {
    const definitions = await personaDefinitionsForStrip(conn, options, fieldMap);
    const refs = await resolveReferences(conn, definitions.personas, []);
    const liveFlags = stripFlagsForPersona(options, false);
    const previewFlags = stripFlagsForPersona(options, true);
    const states = selection.targets.map((target) => {
      const heldPersonas = heldPersonasFromFile(definitions.usersDoc, target);
      const removePersonas = options.allPersonas ? 'all' : options.personas ?? [];
      const assignmentRows = {
        userLoginByUserId: new Map([[target.Id, stateMaps.userLoginByUserId.get(target.Id) ?? []]]),
        psaByUserId: new Map([[target.Id, stateMaps.psaByUserId.get(target.Id) ?? []]]),
        groupByUserId: new Map([[target.Id, stateMaps.groupByUserId.get(target.Id) ?? []]]),
        pslByUserId: new Map([[target.Id, stateMaps.pslByUserId.get(target.Id) ?? []]]),
      } satisfies AssignmentState;
      return buildPersonaTargetState({
        target,
        loginRows: stateMaps.userLoginByUserId.get(target.Id) ?? [],
        rows: assignmentRows,
        refs,
        personas: definitions.personas,
        heldPersonas,
        removePersonas,
        flags: liveFlags,
        ledgerTargets: ledgerTargetsForUser(options.ledgerTargets, target, heldPersonas, removePersonas),
      });
    });
    const previewStates = selection.targets.map((target) => {
      const heldPersonas = heldPersonasFromFile(definitions.usersDoc, target);
      const removePersonas = options.allPersonas ? 'all' : options.personas ?? [];
      const assignmentRows = {
        userLoginByUserId: new Map([[target.Id, stateMaps.userLoginByUserId.get(target.Id) ?? []]]),
        psaByUserId: new Map([[target.Id, stateMaps.psaByUserId.get(target.Id) ?? []]]),
        groupByUserId: new Map([[target.Id, stateMaps.groupByUserId.get(target.Id) ?? []]]),
        pslByUserId: new Map([[target.Id, stateMaps.pslByUserId.get(target.Id) ?? []]]),
      } satisfies AssignmentState;
      return buildPersonaTargetState({
        target,
        loginRows: stateMaps.userLoginByUserId.get(target.Id) ?? [],
        rows: assignmentRows,
        refs,
        personas: definitions.personas,
        heldPersonas,
        removePersonas,
        flags: previewFlags,
        ledgerTargets: ledgerTargetsForUser(options.ledgerTargets, target, heldPersonas, removePersonas),
      });
    });
    const previewUsers = selection.errors.map(failedResult).concat(previewStates.map((state) => state.result));
    return {
      states,
      errors: selection.errors,
      preview: { summary: summarizeLifecycle(previewUsers), users: previewUsers },
      warnings: refs.warnings,
      revocationRows: states.flatMap((state) => state.revocationRows ?? []),
    };
  }
  const states = selection.targets.map((target) =>
    buildTargetState({
      target,
      loginRows: stateMaps.userLoginByUserId.get(target.Id) ?? [],
      rows: {
        psa: stateMaps.psaByUserId.get(target.Id) ?? [],
        group: stateMaps.groupByUserId.get(target.Id) ?? [],
        psl: stateMaps.pslByUserId.get(target.Id) ?? [],
      },
      flags,
    })
  );
  const previewStates = selection.targets.map((target) =>
    buildTargetState({
      target,
      loginRows: stateMaps.userLoginByUserId.get(target.Id) ?? [],
      rows: {
        psa: stateMaps.psaByUserId.get(target.Id) ?? [],
        group: stateMaps.groupByUserId.get(target.Id) ?? [],
        psl: stateMaps.pslByUserId.get(target.Id) ?? [],
      },
      flags: { ...flags, 'dry-run': true },
    })
  );
  const previewUsers = selection.errors.map(failedResult).concat(previewStates.map((state) => state.result));
  return {
    states,
    errors: selection.errors,
    preview: { summary: summarizeLifecycle(previewUsers), users: previewUsers },
    warnings: [],
  };
};

export const strip: WriteUseCase<StripOptions, StripPlan, LifecycleResult> = {
  kind: 'write',
  descriptor: descriptor('strip', 'Strip', true, stripOptionsSchema),
  plan: (conn, options, ctx) => runRead(ctx, () => makeStripPlan(conn, options, ctx)),
  apply: (conn, plan, ctx) =>
    applyPerUser({
      ctx,
      users: plan.states,
      errors: plan.errors.map(failedResult),
      apply: (state, beforeWrite) => applyStripState(conn, state, beforeWrite),
    }),
};

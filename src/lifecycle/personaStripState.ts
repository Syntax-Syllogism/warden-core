import type { Connection } from '@salesforce/core';
import { describeUserFields } from '../shared/userFields.js';
import { type LedgerTargetProvenance, type StripOptions } from '../commandOptions.js';
import { loadValidatedDefinitions } from '../provisioning/definitionReader.js';
import type { ResolvedRefs } from '../provisioning/assignmentPlan.js';
import { type PersonaDefinition } from '../provisioning/planner.js';
import type { RevocationPlanRow } from '../spec/conformanceFixture.js';
import { lifecycleMessage } from './messages.js';
import { LifecycleError } from './errors.js';
import { makeNotice, resolvedTargetResult } from './output.js';
import type { ResolvedTargetUser, LabelBundle } from './types.js';
import { type AssignmentState, type UserLoginRow } from './assignmentState.js';
import { planDeactivateState, planFreezeState, type StripFlags, type StripTargetState } from './stripPlan.js';
import { planPersonaRevocation } from './personaRevokePlan.js';

const userRowMatchesTarget = (row: Record<string, unknown>, target: ResolvedTargetUser): boolean => {
  const targetValue = target.value;
  const matchField = typeof row.match === 'string' && row.match.length > 0 ? row.match : target.field;
  const value = Object.entries(row).find(([key]) => key.toLowerCase() === matchField.toLowerCase())?.[1];
  return typeof value === 'string' && value === targetValue;
};

export const heldPersonasFromFile = (usersDoc: Record<string, unknown>, target: ResolvedTargetUser): string[] => {
  const users = usersDoc.users;
  if (!Array.isArray(users)) return [];
  const row = users.find((candidate): candidate is Record<string, unknown> =>
    Boolean(
      candidate && typeof candidate === 'object' && userRowMatchesTarget(candidate as Record<string, unknown>, target)
    )
  );
  return Array.isArray(row?.personas) ? row.personas.filter((name): name is string => typeof name === 'string') : [];
};

const actionKeyForCategory = (category: RevocationPlanRow['category'], dryRun: boolean): string => {
  if (category === 'PermissionSet') return dryRun ? 'wouldRemovePermissionSet' : 'removedPermissionSet';
  if (category === 'PermissionSetGroup') return dryRun ? 'wouldRemovePermissionSetGroup' : 'removedPermissionSetGroup';
  if (category === 'PublicGroup') return dryRun ? 'wouldRemovePublicGroupMember' : 'removedPublicGroupMember';
  return dryRun ? 'wouldRemoveQueueMember' : 'removedQueueMember';
};

const keepFlagForCategory: Record<RevocationPlanRow['category'], keyof StripOptions> = {
  PermissionSet: 'keepPermsets',
  PermissionSetGroup: 'keepPermsetGroups',
  PublicGroup: 'keepPublicGroups',
  Queue: 'keepQueues',
};

export const buildPersonaTargetState = (options: {
  target: ResolvedTargetUser;
  loginRows: UserLoginRow[];
  rows: AssignmentState;
  refs: ResolvedRefs;
  personas: Record<string, PersonaDefinition>;
  heldPersonas: string[];
  removePersonas: string[] | 'all';
  flags: StripFlags;
  ledgerTargets?: ReadonlyMap<string, ReadonlySet<string>>;
}): StripTargetState => {
  const { target, loginRows, rows, refs, personas, heldPersonas, removePersonas, flags, ledgerTargets } = options;
  const result = resolvedTargetResult(target, loginRows[0]);
  const revocation = planPersonaRevocation({
    userKey: target.key,
    userId: target.Id,
    personas,
    heldPersonas,
    removePersonas,
    refs,
    assignmentRows: rows.psaByUserId.get(target.Id) ?? [],
    membershipRows: rows.groupByUserId.get(target.Id) ?? [],
    flags,
    ledgerTargets,
  });
  result.warnings.push(...revocation.warnings);

  if (removePersonas !== 'all') {
    for (const persona of removePersonas) {
      if (!heldPersonas.includes(persona))
        result.warnings.push(lifecycleMessage('warningPersonaNotHeld', [persona, target.key]));
    }
  }
  const dryRun = flags['dry-run'] === true;
  const noticeItemsByCategory = new Map<RevocationPlanRow['category'], LabelBundle[]>();
  for (const planRow of revocation.rows) {
    if (planRow.action === 'unresolved') {
      result.errors.push(planRow.error);
      continue;
    }
    const item = Object.values(refs.labels ?? {}).find((candidate) => {
      const values = [candidate.label, candidate.apiName, candidate.id];
      const detail = planRow.detail.split(' (kept by ', 1)[0];
      return values.includes(detail) || values.includes(planRow.detail);
    });
    if (planRow.action === 'keptByOtherPersona') {
      result.skipped.push(makeNotice('keptByOtherPersona', undefined, undefined, planRow.detail));
      continue;
    }
    if (planRow.action === 'alreadyAbsent') {
      result.skipped.push(makeNotice('alreadyAbsent', undefined, undefined, planRow.detail));
      continue;
    }
    if (options.flags[keepFlagForCategory[planRow.category]] === true) {
      const skipKey =
        planRow.category === 'PermissionSet'
          ? 'skippedPermissionSets'
          : planRow.category === 'PermissionSetGroup'
          ? 'skippedPermissionSetGroups'
          : planRow.category === 'PublicGroup'
          ? 'skippedPublicGroups'
          : 'skippedQueues';
      result.skipped.push(makeNotice(skipKey, 1, item ? [item] : undefined));
      continue;
    }
    if (dryRun) {
      result.status = 'planned';
      const items = noticeItemsByCategory.get(planRow.category) ?? [];
      if (item) items.push(item);
      noticeItemsByCategory.set(planRow.category, items);
    }
  }
  for (const [category, items] of noticeItemsByCategory.entries())
    result.actions.push(makeNotice(actionKeyForCategory(category, true), items.length, items));

  const steps = [
    ...planFreezeState(result, loginRows[0], flags),
    ...revocation.steps,
    ...planDeactivateState(result, target, flags),
  ];
  return { target, result, steps, hasDml: steps.length > 0, revocationRows: revocation.rows };
};

export const ledgerTargetsForUser = (
  ledgerTargets: LedgerTargetProvenance[] | undefined,
  target: ResolvedTargetUser,
  heldPersonas: string[],
  removePersonas: string[] | 'all'
): ReadonlyMap<string, ReadonlySet<string>> | undefined => {
  if (!ledgerTargets) return undefined;
  const removed = new Set(removePersonas === 'all' ? heldPersonas : removePersonas);
  const targetsByPersona = new Map<string, Set<string>>();
  for (const entry of ledgerTargets) {
    if (entry.userId !== target.Id || !removed.has(entry.persona)) continue;
    const targets = targetsByPersona.get(entry.persona) ?? new Set<string>();
    targets.add(entry.targetId);
    targetsByPersona.set(entry.persona, targets);
  }
  return targetsByPersona;
};

export const personaDefinitionsForStrip = async (
  conn: Connection,
  options: StripOptions,
  fieldMap: Awaited<ReturnType<typeof describeUserFields>>
): Promise<{ personas: Record<string, PersonaDefinition>; usersDoc: Record<string, unknown> }> => {
  const personaSource = options.personaSource ?? 'file';
  if (personaSource === 'org')
    throw new LifecycleError(
      'errorPersonaSourceUnsupported',
      lifecycleMessage('errorPersonaSourceUnsupported', [personaSource]),
      { personaSource, reason: 'org-held-persona-loader-is-owned-by-the-caller' }
    );
  if (!options.usersDoc && !options.usersPath)
    throw new LifecycleError(
      'errorPersonaSourceRequiresUsers',
      lifecycleMessage('errorPersonaSourceRequiresUsers', [personaSource]),
      { personaSource, required: 'usersDoc-or-usersPath' }
    );
  if (options.usersDoc ?? options.usersPath) {
    const definitions = await loadValidatedDefinitions(
      {
        usersDoc: options.usersDoc,
        personasDoc: options.personasDoc,
        usersPath: options.usersPath,
        personasPath: options.personasPath,
        inputFormat: options.inputFormat as 'json' | 'csv' | undefined,
        csvListDelimiter: options.csvListDelimiter,
      },
      fieldMap
    );
    return {
      personas: definitions.personasDoc.personas as Record<string, PersonaDefinition>,
      usersDoc: definitions.usersDoc,
    };
  }
  throw new LifecycleError(
    'errorPersonaSourceRequiresUsers',
    lifecycleMessage('errorPersonaSourceRequiresUsers', [personaSource]),
    { personaSource, required: 'usersDoc-or-usersPath' }
  );
};

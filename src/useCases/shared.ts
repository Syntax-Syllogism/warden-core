import type { Connection } from '@salesforce/core';
import { z } from 'zod';
import { describeUserFields } from '../shared/userFields.js';
import {
  buildTargetRequests,
  parseUserFlag,
  resolveTargetField,
  resolveTargets,
  extractDefTargets,
} from '../lifecycle/targeting.js';
import { lifecycleMessage } from '../lifecycle/messages.js';
import { summarizeLifecycle } from '../lifecycle/output.js';
import type {
  LifecycleResult,
  LifecycleUserResult,
  ResolvedTargetUser,
  TargetError,
  TargetRequest,
} from '../lifecycle/types.js';
import { isWardenError } from '../errors.js';
import { errorMessage, withErrorData } from '../shared/dml.js';
import { checkCancelled, endProgress, startProgress, type CommandDescriptor, type UseCaseContext } from '../useCase.js';

export type JsonRecord = Record<string, unknown>;

export const descriptor = <O>(
  id: CommandDescriptor<O>['id'],
  title: string,
  destructive: boolean,
  optionsSchema: z.ZodType<O>
): CommandDescriptor<O> => ({
  id,
  title,
  group: 'User Lifecycle',
  destructive,
  optionsSchema,
});

export const runRead = async <R>(ctx: UseCaseContext | undefined, work: () => Promise<R>): Promise<R> => {
  startProgress(ctx);
  const result = await work();
  endProgress(ctx);
  return result;
};

export const targetRequests = async (
  options: {
    user?: string;
    usersPath?: string;
    usersDoc?: JsonRecord;
    externalId?: string;
    inputFormat?: string;
    csvListDelimiter?: string;
  },
  fieldMap: Awaited<ReturnType<typeof describeUserFields>>
): Promise<{ requests: TargetRequest[]; errors: TargetError[] }> => {
  if (options.user) {
    const parsed = parseUserFlag(options.user);
    const field = resolveTargetField(parsed.field, fieldMap);
    if (!field) throw new Error(lifecycleMessage('errorInvalidUserMatchField', [parsed.field]));
    return { requests: [{ key: `${field}:${parsed.value}`, field, value: parsed.value, order: 0 }], errors: [] };
  }
  if (options.usersDoc) return extractDefTargets(options.usersDoc, options.externalId, fieldMap);
  if (!options.usersPath) throw new Error('A user or users definition is required.');
  return buildTargetRequests(
    {
      user: undefined,
      'users-def': options.usersPath,
      'external-id': options.externalId,
      'input-format': options.inputFormat,
      'csv-list-delimiter': options.csvListDelimiter,
    },
    fieldMap
  );
};

export const resolveTargetSelection = async (
  conn: Connection,
  options: Parameters<typeof targetRequests>[0],
  fieldMap: Awaited<ReturnType<typeof describeUserFields>>
): Promise<{ targets: ResolvedTargetUser[]; errors: TargetError[] }> => {
  const requested = await targetRequests(options, fieldMap);
  const resolved = await resolveTargets(conn, requested.requests, fieldMap);
  return { targets: resolved.targets, errors: requested.errors.concat(resolved.errors) };
};

/**
 * Apply a lifecycle plan one user at a time. A cancellation or thrown write rejects with
 * `data.partialResult`: the users without a target plus those processed so far.
 */
export const applyPerUser = async <T extends { result: LifecycleUserResult }>(options: {
  ctx?: UseCaseContext;
  users: T[];
  errors: LifecycleUserResult[];
  apply: (user: T, beforeWrite: () => void) => Promise<void>;
}): Promise<LifecycleResult> => {
  const { ctx, users, errors, apply } = options;
  startProgress(ctx, 'apply');
  const processed: LifecycleUserResult[] = [];
  const resultSoFar = (): LifecycleResult => {
    const all = errors.concat(processed);
    return { summary: summarizeLifecycle(all), users: all };
  };
  // Runs before each write request, so every request but the latest one has returned.
  let requests = 0;
  const beforeWrite = (): void => {
    checkCancelled(ctx);
    requests += 1;
  };
  try {
    for (const user of users) {
      checkCancelled(ctx);
      processed.push(user.result);
      try {
        // eslint-disable-next-line no-await-in-loop
        await apply(user, beforeWrite);
      } catch (error) {
        user.result.status = 'failed';
        user.result.errors.push(errorMessage(error));
        throw error;
      }
    }
    endProgress(ctx);
  } catch (error) {
    // A raw error before any write request completed is passed through unchanged.
    if (!isWardenError(error) && requests < 2) throw error;
    throw withErrorData(error, { partialResult: resultSoFar() });
  }
  return resultSoFar();
};

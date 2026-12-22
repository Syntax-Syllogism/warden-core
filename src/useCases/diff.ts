import { lifecycleMessage } from '../lifecycle/messages.js';
import { LifecycleError } from '../lifecycle/errors.js';
import { diffOptionsSchema, type DiffOptions } from '../commandOptions.js';
import { type ReadUseCase } from '../useCase.js';
import { descriptor, runRead } from './shared.js';

export const diff: ReadUseCase<
  DiffOptions,
  | Awaited<ReturnType<typeof import('../lifecycle/userDiff.js').executePersonaDiff>>
  | Array<import('../lifecycle/conformance.js').UserConformanceVerdict>
> = {
  kind: 'read',
  descriptor: descriptor('diff', 'Diff', false, diffOptionsSchema),
  run: (conn, options, ctx) =>
    runRead(ctx, async () => {
      if (options.mode === 'user') {
        if (!options.user || !options.against) throw new Error('Both user and against are required in user mode.');
        if (options.verify)
          throw new LifecycleError('errorVerifyUserMode', 'Verification is only available in persona mode.');
        const { executeUserToUserDiff } = await import('../lifecycle/userDiff.js');
        return executeUserToUserDiff({ connection: conn, user: options.user, against: options.against });
      }
      const { executePersonaDiff } = await import('../lifecycle/userDiff.js');
      const definitions = options.usersDoc
        ? {
            usersDoc: options.usersDoc,
            personasDoc: options.personasDoc,
            personasSupplied: options.personasDoc !== undefined,
          }
        : { usersPath: options.usersPath, personasPath: options.personasPath };
      const result = await executePersonaDiff({
        connection: conn,
        ...definitions,
        inputFormat: options.inputFormat as 'json' | 'csv' | undefined,
        csvListDelimiter: options.csvListDelimiter,
        externalId: options.externalId,
      });
      if (!options.verify) return result;
      const { verifyUserDiff } = await import('../lifecycle/conformance.js');
      return verifyUserDiff(result, lifecycleMessage);
    }),
};

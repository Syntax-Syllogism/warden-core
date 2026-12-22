import { getResolver } from '../access/resolvers/index.js';
import { resolveReverseAccess } from '../access/reverse.js';
import type { UserAccessResult, ValidatedAccessTarget } from '../access/types.js';
import { describeUserFields } from '../shared/userFields.js';
import { parseUserFlag, resolveTargetField, resolveTargets } from '../lifecycle/targeting.js';
import { lifecycleMessage } from '../lifecycle/messages.js';
import { LifecycleError } from '../lifecycle/errors.js';
import { accessOptionsSchema, type AccessOptions } from '../commandOptions.js';
import { type ReadUseCase } from '../useCase.js';
import { descriptor, runRead } from './shared.js';

export const access: ReadUseCase<AccessOptions, UserAccessResult> = {
  kind: 'read',
  descriptor: descriptor('access', 'Access', false, accessOptionsSchema),
  run: (conn, options, ctx) =>
    runRead(ctx, async () => {
      const resolver = getResolver(options.type);
      const hasTarget = Boolean(options.target);
      const hasUser = Boolean(options.user);
      if (options.target && options.sobject)
        throw new LifecycleError('errorAccessScopesMutuallyExclusive', 'target and sobject are mutually exclusive.');
      if (!hasTarget && !hasUser) throw new Error('An access target or user is required.');
      let target: ValidatedAccessTarget;
      if (options.target) target = await resolver.validateTarget(conn, options.target);
      else {
        if (!options.sobject || (options.type !== 'field' && options.type !== 'object'))
          throw new Error('SObject scope is only valid for field and object access.');
        const objectTarget = await getResolver('object').validateTarget(conn, options.sobject);
        target = { ...objectTarget, type: options.type };
      }
      if (!options.user) return resolver.resolve(conn, target);
      const fieldMap = await describeUserFields(conn);
      const parsed = parseUserFlag(options.user);
      const field = resolveTargetField(parsed.field, fieldMap);
      if (!field) throw new Error(lifecycleMessage('errorInvalidUserMatchField', [parsed.field]));
      const resolved = await resolveTargets(
        conn,
        [{ key: `${field}:${parsed.value}`, field, value: parsed.value, order: 0 }],
        fieldMap
      );
      if (resolved.errors.length > 0 || !resolved.targets[0])
        throw new Error(resolved.errors[0]?.message ?? 'User resolution failed.');
      const user = resolved.targets[0];
      return resolveReverseAccess(
        conn,
        { Id: user.Id, name: user.name ?? user.Id, username: user.username ?? '' },
        target
      );
    }),
};

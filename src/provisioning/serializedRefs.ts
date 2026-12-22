import type { ResolvedRefs } from './assignmentPlan.js';

export type SerializedRefs = Omit<
  ResolvedRefs,
  | 'profilesByRef'
  | 'rolesByRef'
  | 'permissionSetIdsByRef'
  | 'permissionSetGroupIdsByRef'
  | 'publicGroupIdsByRef'
  | 'queueIdsByRef'
> & {
  profilesByRef: Record<string, string>;
  rolesByRef: Record<string, string>;
  permissionSetIdsByRef: Record<string, string>;
  permissionSetGroupIdsByRef: Record<string, string>;
  publicGroupIdsByRef: Record<string, string>;
  queueIdsByRef: Record<string, string>;
};

export const serializeRefs = (refs: ResolvedRefs): SerializedRefs => ({
  profilesByRef: Object.fromEntries(refs.profilesByRef),
  rolesByRef: Object.fromEntries(refs.rolesByRef),
  permissionSetIdsByRef: Object.fromEntries(refs.permissionSetIdsByRef),
  permissionSetGroupIdsByRef: Object.fromEntries(refs.permissionSetGroupIdsByRef),
  publicGroupIdsByRef: Object.fromEntries(refs.publicGroupIdsByRef),
  queueIdsByRef: Object.fromEntries(refs.queueIdsByRef),
  labels: refs.labels,
  warnings: refs.warnings,
});

export const deserializeRefs = (refs: SerializedRefs): ResolvedRefs => ({
  profilesByRef: new Map(Object.entries(refs.profilesByRef)),
  rolesByRef: new Map(Object.entries(refs.rolesByRef)),
  permissionSetIdsByRef: new Map(Object.entries(refs.permissionSetIdsByRef)),
  permissionSetGroupIdsByRef: new Map(Object.entries(refs.permissionSetGroupIdsByRef)),
  publicGroupIdsByRef: new Map(Object.entries(refs.publicGroupIdsByRef)),
  queueIdsByRef: new Map(Object.entries(refs.queueIdsByRef)),
  labels: refs.labels,
  warnings: refs.warnings,
});

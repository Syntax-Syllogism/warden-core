import type {
  ProvisionOptions,
  FreezeOptions,
  UnfreezeOptions,
  StripOptions,
  DiffOptions,
  AccessOptions,
  SnapshotOptions,
  RestoreOptions,
} from '../commandOptions.js';
import { access } from './access.js';
import { diff } from './diff.js';
import { freeze, unfreeze } from './freeze.js';
import { provision } from './provision.js';
import { restore } from './restore.js';
import { snapshot } from './snapshot.js';
import { strip } from './strip.js';

export { access, diff, freeze, unfreeze, provision, restore, snapshot, strip };
export type { FreezePlan } from './freeze.js';
export type { ProvisionPlan } from './provision.js';
export type { RestorePlan } from './restore.js';
export type { StripPlan } from './strip.js';

export const commandDescriptors = [
  provision.descriptor,
  access.descriptor,
  diff.descriptor,
  freeze.descriptor,
  unfreeze.descriptor,
  strip.descriptor,
  snapshot.descriptor,
  restore.descriptor,
] as const;

export type {
  ProvisionOptions,
  FreezeOptions,
  UnfreezeOptions,
  StripOptions,
  DiffOptions,
  AccessOptions,
  SnapshotOptions,
  RestoreOptions,
};

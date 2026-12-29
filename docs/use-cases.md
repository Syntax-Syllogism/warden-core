# Callable command use cases

The public command layer is implemented in `src/useCase.ts`,
`src/commandOptions.ts`, and `src/useCases/` (one module per use case, with
descriptors and type re-exports in `useCases/index.ts`), and is re-exported from
`src/index.ts`. It gives non-CLI consumers one typed entry point for each
Warden command. The caller supplies the Salesforce `Connection`; core does not
select an org, prompt, confirm, print, or write output files.

## Contract

Read commands expose `run(connection, options, context?)`. Write commands
expose `plan(connection, options, context?)` and
`apply(connection, plan, context?)`:

| Kind  | Commands                                              | State boundary                                                                                                                                |
| ----- | ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Read  | `access`, `diff`, `snapshot`                          | Reads Salesforce state and returns structured data. `snapshot` returns a `UserSnapshotFile`; the caller serializes it or writes it.           |
| Write | `provision`, `freeze`, `unfreeze`, `strip`, `restore` | `plan()` reads and validates current state without DML. The caller presents the preview and warnings, then calls `apply()` to perform writes. |

Write plans are JSON-safe and represent the org state observed during
planning. `apply()` does not re-plan, so callers should treat a plan as a
short-lived preview and apply it only after their confirmation step. A plan
may be retained across an asynchronous confirmation UI or passed through
`JSON.parse(JSON.stringify(plan))` before applying it.

The optional `UseCaseContext` provides `onProgress({ phase, done?, total?,
message? })` and an `AbortSignal`. The use cases emit start/complete progress
events around reads and planning, and apply operations use the same context;
an aborted signal raises `WardenError` with code `cancelled`.

### Interrupted applies

`apply()` rejects when it is cancelled or a write throws; it never resolves with
a partial result. Once something has been written, the error carries what is
known in `data`:

| Field              | Content                                                                                            |
| ------------------ | -------------------------------------------------------------------------------------------------- |
| `partialResult`    | A `ProvisionResult` or `LifecycleResult`. The rules for each use case are below.                   |
| `completedResults` | Per-row `SaveResult`s of the interrupted collection write, when some of its batches had completed. |

The error code is `cancelled` for cancellation. A thrown write keeps its own
`WardenError` code, or gets `dml-failed`, and the original error is in the
`cause` chain. The same applies when a follow-up step, such as a read, fails
after writes have started.

`provision.apply` passes an error through, without these fields, only when
nothing was confirmed as written: no before-phase related record and no
completed User save. `restore.apply` and `strip.apply` pass through only a
non-`WardenError` raised before any write request completed.

In a `ProvisionResult`, users are `failed` when they were never confirmed as
saved or their post-save work did not finish; saved users keep their `id`. When
`cleanupOnFailure` is set, cleanup runs for those failed users before the
rejection and never deletes a User. When a User write threw, the Users in that
request may have been saved, so cleanup also keeps the records they would link
to.

A finished run adds the `unfrozen` action only when none of the user's login
updates failed. An interrupted run adds it when any was confirmed, including for
users whose work finished before the stop.

`ProvisionUserUseCase.execute` reports and cleans up an interrupted live run in
the same way. It processes saved users concurrently, so users already in flight
finish and are reported before it rejects.

A restore or strip `partialResult` contains the plan errors and every user
processed so far, including the one that was interrupted. Later users were not
attempted.

`freeze` and `unfreeze` apply their updates in one collection write. A stop
between its batches, or a later batch throwing after an earlier one completed,
carries that write's `completedResults` and a `partialResult`. The
`partialResult` lists the users needing no write plus those with a save result;
users from the failing batch onward are left out, because their outcome is
unknown or they were never sent. A cancellation during its last (or only)
request is detected after every result is in, so the error carries the same two
fields with every user. If no batch has completed, the error has neither field
and the original error is passed through.

## Descriptors and option schemas

`commandDescriptors` contains exactly one descriptor for each command. Each
descriptor has an `id`, title, `group: 'User Lifecycle'`, `destructive` flag,
and the command's Zod `optionsSchema`. Only `strip` is marked destructive in
the current descriptors; the write/read distinction is represented by the
use-case's `kind`.

The schemas use core option names rather than CLI flag names. Paths identify
files; `usersDoc`, `personasDoc`, `relatedDoc`, and `snapshotDoc` accept
in-memory documents for unsaved-buffer and non-filesystem callers.

| Command              | Options and selection rules                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `provision`          | User and persona paths or documents, optional related-record path/document, `externalId`, input format, CSV list delimiter, and `fuzzyUsername`. `cleanupOnFailure` defaults to false and is stored on the plan; see [related-record cleanup](related-records.md#optional-cleanup-on-failure). Internal adapter option `personasSupplied` overrides persona-source presence during validation and has no UI hint; see [Provisioning](provisioning.md). The plan exposes `licenses[].shortfall` for each user license; enforcing a fail-on-insufficient-license policy from that data is a caller/CLI concern, not a core option. |
| `freeze`, `unfreeze` | A `user` match (`field:value`) or a users definition path/document, plus external-id and CSV options.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `strip`              | The same user selection options, plus `noFreeze`, `noDeactivate`, and keep flags for permission sets, permission set groups, public groups, queues, and licenses. Persona-scoped mode adds `personas` or `allPersonas` (mutually exclusive), `personasPath` or `personasDoc`, `personaSource`, and `freeze`/`deactivate`; see [persona-scoped strip](persona-revocation.md).                                                                                                                                                                                                                                                     |
| `diff`               | Required `mode` (`persona` or `user`) and optional `verify`. User mode requires `user` and `against`; persona mode uses users/personas paths or documents and the matching input options. With `verify`, persona mode returns `UserConformanceVerdict[]`; user mode rejects verification.                                                                                                                                                                                                                                                                                                                                        |
| `access`             | Required access `type`; resolve a supplied `target`, or resolve a `user` and use `sobject` as the scope for field/object access. `target` and `sobject` are mutually exclusive.                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `snapshot`           | The same user selection options as lifecycle commands, plus optional `org` provenance. The result is an in-memory snapshot object.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `restore`            | A `snapshotPath` or in-memory `snapshotDoc`. Planning resolves snapshot users, current assignments, and reference IDs; applying restores activation, freeze state, assignments, groups, queues, and licenses where needed.                                                                                                                                                                                                                                                                                                                                                                                                       |

`uiHints(schema)` returns the UI metadata attached to each top-level schema
field without requiring a front end to inspect Zod metadata. Hints identify the
field kind (`file`, `string`, `boolean`, or `enum`), label, file filter, and
relationships such as mutually exclusive or dependent inputs.
For an `exclusiveGroup`, the caller asks for exactly one option in that group;
`dependsOn` identifies an input to collect first. These are UI hints, not
cross-field schema validation. In freeze, unfreeze, strip, snapshot, and diff,
`user` and `usersPath` share the `userTarget` group. Diff's `personasPath`
depends on `usersPath`, and `against` depends on `user`. In-memory `usersDoc`
and `personasDoc` are available even though they have no group/dependency hint.

## Command behavior

The use cases compose the topic-specific workflows rather than replacing
their domain contracts:

- `provision.plan()` resolves definitions and Salesforce references, performs
  matching and related-record preflight, calculates license usage, and returns
  a preview. `provision.apply()` writes before relationships and injects their
  User links, saves users whose before stage succeeded, then applies after
  relationships and assignments for successful saves. See
  [Related-record synchronization](related-records.md) for failure isolation
  and retained before-write results.
- `freeze` and `unfreeze` plan `UserLogin.IsFrozen` changes and apply them with
  partial-success results. Already-correct users remain unchanged.
- `strip.plan()` builds per-user cleanup state and a preview. `strip.apply()`
  freezes users, removes selected assignments/memberships, and deactivates
  users according to the options and skip flags. In persona-scoped mode, plan
  removes only the named personas' access that no retained persona grants, and
  freeze and deactivate are off unless `freeze` or `deactivate` is set.
- `diff.run()` selects persona-vs-org or user-vs-user comparison and can return
  core conformance verdicts for persona mode. `access.run()` validates an access
  target and optionally resolves a user before reverse access analysis.
- `snapshot.run()` captures assignment state for selected users. `restore`
  plans the inverse assignment/activation work from a snapshot but does not
  promise a full historical rollback.

For the detailed domain rules and result shapes, see [lifecycle operations](lifecycle.md),
[provisioning](provisioning.md), [access auditing](access.md), and
[file-format schemas](spec-schemas.md).

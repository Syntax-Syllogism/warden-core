# Provisioning

The public provisioning boundary is the `provision` write use case:
`provision.plan()` builds a JSON-safe plan and preview, and
`provision.apply()` performs the user, related-record, and assignment writes
after the caller's confirmation. See [Callable command use cases](use-cases.md)
for its options and state boundary.

The lower-level `ProvisionUserUseCase.execute` API remains exported for callers
that need its single-call request shape, including its explicit `dryRun`
option. Both APIs return a `ProvisionResult` with per-user actions, match
identity, failures, and summary counts.

The workflow is:

1. Read JSON or CSV users and JSON personas, then validate the definitions.
2. Describe User fields and canonicalize field names and persona merges.
3. Resolve Profile, Role, Permission Set, Permission Set Group, Public Group,
   and Queue references by Salesforce Id or supported name.
4. Match existing users using the selected match field or default external id.
5. Build user and assignment plans, including additive or sync modes.
6. The write use case's `plan()` calculates planned results and license usage
   without DML.
7. Its `apply()` writes before relationships and injects their User links,
   saves the users whose before stage succeeded in bulk, then writes after
   relationships and applies assignments and post-save state.
8. When `cleanupOnFailure` is true, attempt best-effort cleanup of related
   records created in this apply pass for users whose final status is `failed`.

Validation and planning happen before the corresponding user DML. A failed
User save prevents that user's after work; successful before writes remain
by default. Opt-in cleanup can delete those creations, but retains before
records linked to a successfully saved User through `linkUser`. See
[Related-record cleanup](related-records.md#optional-cleanup-on-failure) for
eligibility, deletion order, and result reporting. Related-record failures do
not roll back an already-saved User; they are attached to that user's result.
Results are restored to input order even though work is batched concurrently.

Frozen UserLogin state is read in batches of 100 user ids rather than once per
user. The dry-run pass loads it once before planning, which produces the
`wouldUnfreeze` action. Apply loads it once after User saves and before the
per-user post-save stage that unfreezes those logins. `ProvisionUserUseCase.execute`
follows the same pattern for its dry-run and live paths.

## User and persona documents

The structural JSON contracts, in-memory parser API, schema-version behavior,
and generated JSON Schema artifacts are documented in
[File-format schemas](spec-schemas.md). This guide focuses on the provisioning
semantics applied after structural parsing.

The users document contains a `users` array. Each entry may contain regular
User fields plus these reserved keys:

- `personas`: persona names to merge;
- `match`: a filterable User field for this row;
- `profile` and `role`: per-user overrides;
- `fuzzyUsername`: enables fuzzy Username matching for the row; and
- `related`: selected relationship names from the related catalog;
- `relatedContext`: named literals or batched lookups for related field sources.

Persona definitions are keyed by name under `personas`. A persona may define
`profile`, `role`, `userAttributes`, assignment lists (`permissionSets`,
`permissionSetGroups`, `publicGroups`, `queues`), and each category's
`additive` or `sync` mode. Assignment lists are unioned across personas.
Conflicting singular values, modes, or attributes fail the affected user
unless a user-level override resolves the conflict. The default assignment
mode is `additive`; `sync` removes existing assignments absent from the
effective persona.

Users can be read from JSON or CSV. CSV format is selected from `.csv`/`.tsv`
or an explicit input-format override, and list fields use the configured
delimiter. In-memory documents avoid filesystem access for editor and test
callers.

`provision.plan()` accepts an optional `personasSupplied` boolean to override
whether persona definitions are considered supplied during user validation.
When omitted, this is inferred from the persona document or path. Adapters
that obtain personas from another source can set it explicitly; it does not
load definitions or make unknown persona names valid. This internal adapter
option has no UI hint.

## Plan and result data

`ProvisionPlan` retains the live user plans, serialized reference maps,
validation-failure rows, license usage, reference/preflight warnings, and a
`preview`. It contains the source metadata needed to preserve CSV error
prefixes after a JSON round trip. Applying it uses the retained state without
recalculating license availability.

The preview and apply result preserve input order and use the same public
user-row shape. `matchedBy` is explicitly `null` when no match field is
available. Validation-failure rows retain available identity and match values,
but have `matched: false` because they never reached matching. CSV validation
and save errors include a `path:line —` prefix when source metadata is
available. Expected provisioning failures use core's default English messages
rather than raw message keys.

The preview includes `licenses` and
`permissionSetLicenses: { evaluated: false, note: 'not evaluated' }`; the apply
result contains only `summary` and `users`. Both summary warning counts include
the plan's reference/preflight warnings plus one warning per user-license
entry with a positive shortfall. License details remain on the plan even
though they are omitted from the apply result. The single-call
`ProvisionUserUseCase.execute` calculates license usage only in dry-run mode,
so its live summary does not include planned license shortfalls.

## Warnings and errors

Missing Salesforce references and license shortfalls are warnings on the
planning result. A `role` reference matches a UserRole `DeveloperName` first,
and falls back to `Name` only when no `DeveloperName` matches. If a reference
still matches more than one role Id, the warning lists every candidate Id and
the chosen one. The chosen Id is the `DeveloperName` match, or the lowest
candidate Id when only `Name` matches. The front end decides how to handle these
warnings before calling `provision.apply()`. Expected failures are
`ProvisioningError` or `DefinitionError`, and consumers should use their stable
codes rather than match message text.

`renderProvisionCsv` emits one row per action, related-record result, or error.
`renderProvisionHuman(result, personaSourceLabel?, lookup?)` renders a plan
preview or apply result, including license shortfalls. Its default lookup uses
the provision command's English summary text.
Use `renderLifecycleCsv` and the other shared renderers for the corresponding
workflow results.
See [Human and CSV rendering](rendering.md) for lookup and output details.

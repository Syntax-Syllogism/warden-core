# SOQL reads and DML batching

Salesforce queries in warden-core go through the shared helpers in
`src/shared/soql.ts`, and sObject collection writes go through `chunkedDml`
in `src/shared/dml.ts`. Call sites in `src/access`, `src/lifecycle`,
`src/provisioning`, `src/relatedRecords`, `src/matching`, and `src/useCases/`
use the SOQL helpers for reads, and collection-write call sites pass
`chunkedDml` a callback that calls `conn.sobject(...)`; batching, DML options,
and cancellation checks belong to `chunkedDml` (see
[Writes: chunked DML](#writes-chunked-dml)). `src/access/soql.ts` and
`src/shared/sfUtils.ts` re-export some of the same names for existing imports.

## Reads: pagination

- `queryAll(conn, soql)` runs `conn.query` and follows `nextRecordsUrl` with
  `queryMore` until `done`, returning every record. Use it for any query that
  can return more than one page (Salesforce returns up to 2,000 records per
  page). Reading only `.records` from one `conn.query` result silently drops
  rows past the first page.
- `queryAllInChunks(conn, values, buildSoql, chunkSize = 250)` splits a list of
  values into chunks, passes each chunk to `buildSoql` to render the query, and
  runs `queryAll` per chunk. Chunks run one after another. An empty `values`
  list issues no query. Results are concatenated in chunk order.
- `chunkValues(values, chunkSize = 250)` splits a list without querying. It
  throws if `chunkSize` is not greater than 0.

Chunk sizes differ by call site, and the choice is local to each module:

| Call site                                                                                                         | Splitting                                          | Concurrency |
| ----------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- | ----------- |
| `queryAllInChunks` default                                                                                        | 250 values per query                               | sequential  |
| Lifecycle assignment and diff reads (`assignmentState.ts`, `userDiff.ts`)                                         | 100 user ids per query (`QUERY_BATCH_SIZE`)        | see below   |
| Provisioning UserLogin, PermissionSetAssignment, and GroupMember reads (`userSave.ts`, via `loadAssignmentState`) | 100 user ids per query (`QUERY_BATCH_SIZE`)        | at most 4   |
| Related-record match, context, and license reads (`relatedRecords/queries.ts`)                                    | at most 200 values and 18,000 characters per query | concurrent  |
| Related-record before-stage link reads (`relatedRecords/apply.ts`)                                                | same batcher as above                              | sequential  |
| Matching (`matching/index.ts`)                                                                                    | 18,000 characters per query; no value-count cap    | concurrent  |
| Related-record RecordType preflight (`preflight.ts`)                                                              | sObjects chunked at 250, developer names at 250    | sequential  |

`loadAssignmentState` has at most 4 chunk queries in flight per call, shared
across its row types (`ASSIGNMENT_QUERY_CONCURRENCY`). The chunk reads in
`userDiff.ts` are concurrent.

Concurrent chunk reads are flattened in chunk order. Callers index the rows by
value or Id, so they do not depend on the order rows arrive within a chunk.

## Reads: escaping and IN lists

- `esc(value)` escapes a value for a single-quoted SOQL string literal: `\`,
  `'`, `"`, newline, carriage return, tab, backspace, and form feed.
- `escapeSoqlLike(value)` does the same and also escapes the LIKE wildcards
  `%` and `_`. Use it for `LIKE` patterns only.
- `soqlIn(values)` renders `'a','b',...` from escaped values. It does not guard
  against an empty array, which would produce an invalid `IN ()`. The chunk
  helpers and the matching and related-record batchers never call it with an
  empty list.

Do not build SOQL string literals by hand. Use `esc`, `escapeSoqlLike`, or
`soqlIn`. A value interpolated into a string literal must go through `esc` or
`escapeSoqlLike`; `soqlIn` renders IN lists. The guard in
`test/access/soqlLiterals.test.ts` enforces this for `src/access` only, by
parsing the source, so other directories rely on review.

## Writes: chunked DML

`chunkedDml(rows, write, beforeChunk?)` in `src/shared/dml.ts`:

- sends `rows` in sequential chunks of `DML_BATCH_SIZE` (200, the sObject collection limit);
- always passes `{ allOrNone: false }`, so each row succeeds or fails on its
  own. Callers cannot request all-or-none through this helper;
- calls `beforeChunk()` before each chunk. Use it for cancellation checks;
- returns one `SaveResult` per input row, in input order, normalizing a single
  result into an array; and
- issues no request and no `beforeChunk` call for an empty list.

Per-row failures appear as unsuccessful `SaveResult` entries, and the remaining
chunks still run. A thrown error from `write` (for example a transport or
whole-request failure) stops later chunks, and rows in earlier chunks are
already written. See [interrupted writes](#interrupted-writes) for what the
error carries.

Callers that use `chunkedDml` include lifecycle `dmlRunner.ts` (create,
update, delete), strip and restore record updates, freeze and unfreeze in
`src/useCases/freeze.ts`, provisioning `userSave.ts` (User create and update,
PermissionSetAssignment and GroupMember create/delete, and UserLogin unfreeze),
and related-record writes and cleanup deletes in `src/relatedRecords/`.

### Interrupted writes

When `beforeChunk` throws after a batch has returned results, `chunkedDml`
rejects with a `WardenError` with code `cancelled`. When `write` throws after a
batch has returned results, it rejects with a `WardenError` that keeps the code,
message and data of a thrown `WardenError`, or has the code `dml-failed`.

In both cases `data.completedResults` contains the ordered `SaveResult`s from
the completed batches of that write, including any row failures. Positions
match the corresponding prefix of the write inputs, and the error's `cause` is
the original exception. The request that threw is not included: its outcome is
unknown. Before any batch has returned results, the helper propagates the
original exception directly.

`completedResultsOf(error)` reads these results (checking the error's shape, not
`instanceof`), `onInterrupted(write, record)` records them before rethrowing,
and `withErrorData(error, extra)` rebuilds the error with more `data`, such as
the `partialResult` described in
[interrupted applies](use-cases.md#interrupted-applies).

## Tests

- `test/access/soql.test.ts` covers escaping, pagination, and chunking.
- `test/access/soqlLiterals.test.ts` fails on an unescaped interpolation in a
  `src/access` SOQL literal.
- `test/shared/dml.test.ts` covers chunk sizes, input order, per-row failures,
  interrupted writes, and `batch` size validation.
- `test/relatedRecords/cleanup.test.ts` covers cleanup chunk boundaries,
  ordering, and failure reporting.
- `test/provisioning/userSave.test.ts` covers chunked User and assignment
  writes.

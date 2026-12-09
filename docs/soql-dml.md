# SOQL reads and DML batching

Every Salesforce query and sObject collection write in warden-core goes through
the shared helpers in `src/shared/soql.ts` and `src/shared/dml.ts`. Call sites
in `src/access`, `src/lifecycle`, `src/provisioning`, `src/relatedRecords`,
`src/matching`, and `src/useCases.ts` use these rather than calling
`conn.query` or `conn.sobject(...).create|update|delete` directly.
`src/access/soql.ts` and `src/shared/sfUtils.ts` re-export some of the same
names for existing imports.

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

| Call site                                                                      | Splitting                                          | Concurrency |
| ------------------------------------------------------------------------------ | -------------------------------------------------- | ----------- |
| `queryAllInChunks` default                                                     | 250 values per query                               | sequential  |
| Lifecycle assignment and diff reads (`assignmentState.ts`, `userDiff.ts`)      | 100 user ids per query (`QUERY_BATCH_SIZE`)        | concurrent  |
| Provisioning frozen UserLogin reads (`userSave.ts`, via `loadAssignmentState`) | 100 user ids per query (`QUERY_BATCH_SIZE`)        | concurrent  |
| Related-record match, context, and license reads (`relatedRecords/queries.ts`) | at most 200 values and 18,000 characters per query | concurrent  |
| Related-record before-stage link reads (`relatedRecords/apply.ts`)             | same batcher as above                              | sequential  |
| Matching (`matching/index.ts`)                                                 | 18,000 characters per query; no value-count cap    | concurrent  |
| Related-record RecordType preflight (`preflight.ts`)                           | sObjects chunked at 250, developer names at 250    | sequential  |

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
`soqlIn`.

## Writes: chunked DML

`chunkedDml(rows, write, beforeChunk?)` in `src/shared/dml.ts`:

- sends `rows` in sequential chunks of 200 (the sObject collection limit);
- always passes `{ allOrNone: false }`, so each row succeeds or fails on its
  own. Callers cannot request all-or-none through this helper;
- calls `beforeChunk()` before each chunk. Use it for cancellation checks;
- returns one `SaveResult` per input row, in input order, normalizing a single
  result into an array; and
- issues no request and no `beforeChunk` call for an empty list.

Per-row failures appear as unsuccessful `SaveResult` entries, and the remaining
chunks still run. A thrown error from `write` (for example a transport or
whole-request failure) is not caught by `chunkedDml`. It stops later chunks,
and rows in earlier chunks are already written.

Callers that use `chunkedDml` include lifecycle `dmlRunner.ts` (create,
update, delete), strip and restore record updates, freeze and unfreeze in
`useCases.ts`, and provisioning `userSave.ts` (User create and update,
PermissionSetAssignment, GroupMember, and UserLogin unfreeze). Related-record
writes and cleanup deletes do not use `chunkedDml`. They partition by
`RELATED_DML_CHUNK_SIZE` (200) in `src/relatedRecords/`, and they follow the
same `allOrNone: false` rule.

### Cancellation

When `beforeChunk` throws after a batch has returned results, `chunkedDml`
rejects with a `WardenError` with code `cancelled`. Its `data.completedResults`
contains the ordered `SaveResult`s from the completed batches of that write,
including any row failures. Positions match the corresponding prefix of the
write inputs. The error's `cause` is the original exception. Before any batch
has returned results, the helper propagates the original exception directly.

## Tests

- `test/access/soql.test.ts` covers escaping, pagination, and chunking.
- `test/shared/dml.test.ts` covers chunk sizes, input order, and per-row
  failures.
- `test/provisioning/userSave.test.ts` covers chunked User and assignment
  writes.

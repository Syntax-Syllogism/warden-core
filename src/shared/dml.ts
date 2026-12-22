import { isWardenError, WardenError } from '../errors.js';
import { asArray, batch, type SaveResult } from './sfUtils.js';

export const DML_BATCH_SIZE = 200;

export const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * A WardenError with `error`'s code, message and data plus `extra`, keeping `error` as its cause.
 * An error that is not already a WardenError gets the code `dml-failed`.
 */
export const withErrorData = (error: unknown, extra: Record<string, unknown>): WardenError => {
  const known = isWardenError(error) ? error : undefined;
  const wrapped = new WardenError(known?.code ?? 'dml-failed', known?.message ?? errorMessage(error), {
    ...(known?.data as object | undefined),
    ...extra,
  });
  return Object.assign(wrapped, { cause: error });
};

/**
 * Results for the rows written before a cancellation or a thrown write, in input order:
 * entry `i` belongs to input row `i`, and rows past the end have no known outcome.
 * Undefined when the error is not from a partly completed write.
 */
export const completedResultsOf = (error: unknown): SaveResult[] | undefined => {
  if (!isWardenError(error)) return undefined;
  const results = (error.data as { completedResults?: unknown } | undefined)?.completedResults;
  return Array.isArray(results) ? (results as SaveResult[]) : undefined;
};

/** Let `record` see the completed rows of an interrupted write before its error propagates. */
export const onInterrupted = async (
  write: Promise<SaveResult[]>,
  record: (completed: SaveResult[]) => void
): Promise<SaveResult[]> => {
  try {
    return await write;
  } catch (error) {
    const completed = completedResultsOf(error);
    if (completed) record(completed);
    throw error;
  }
};

export const chunkedDml = async <T>(
  rows: T[],
  write: (chunk: T[], options: { allOrNone: false }) => Promise<SaveResult | SaveResult[]>,
  beforeChunk?: () => void
): Promise<SaveResult[]> => {
  const results: SaveResult[] = [];
  for (const chunk of batch(rows, DML_BATCH_SIZE)) {
    try {
      beforeChunk?.();
    } catch (cause) {
      if (results.length === 0) throw cause;
      throw Object.assign(new WardenError('cancelled', 'Operation cancelled.', { completedResults: results }), {
        cause,
      });
    }
    try {
      // eslint-disable-next-line no-await-in-loop
      results.push(...asArray(await write(chunk, { allOrNone: false })));
    } catch (cause) {
      if (results.length === 0) throw cause;
      throw withErrorData(cause, { completedResults: results });
    }
  }
  return results;
};

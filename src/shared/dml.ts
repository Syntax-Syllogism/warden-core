import { WardenError } from '../errors.js';
import { asArray, batch, type SaveResult } from './sfUtils.js';

/**
 * Submit collection writes in explicit, sequential batches so results stay in
 * input order and callers can check cancellation before each request.
 */
export const chunkedDml = async <T>(
  rows: T[],
  write: (chunk: T[], options: { allOrNone: false }) => Promise<SaveResult | SaveResult[]>,
  beforeChunk?: () => void
): Promise<SaveResult[]> => {
  const results: SaveResult[] = [];
  for (const chunk of batch(rows, 200)) {
    try {
      beforeChunk?.();
    } catch (cause) {
      if (results.length === 0) throw cause;
      throw Object.assign(new WardenError('cancelled', 'Operation cancelled.', { completedResults: results }), {
        cause,
      });
    }
    // eslint-disable-next-line no-await-in-loop
    results.push(...asArray(await write(chunk, { allOrNone: false })));
  }
  return results;
};

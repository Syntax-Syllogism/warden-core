import type { Connection } from '@salesforce/core';

type QueryConnection = Pick<Connection, 'query' | 'queryMore'>;

export const esc = (value: string): string =>
  value
    .replaceAll('\\', '\\\\')
    .replaceAll("'", "\\'")
    .replaceAll('"', '\\"')
    .replaceAll('\n', '\\n')
    .replaceAll('\r', '\\r')
    .replaceAll('\t', '\\t')
    .replaceAll('\b', '\\b')
    .replaceAll('\f', '\\f');

export const escapeSoqlLike = (value: string): string =>
  esc(value.replaceAll('\\', '\\\\')).replaceAll('%', '\\%').replaceAll('_', '\\_');

export const soqlIn = (values: string[]): string => values.map((v) => `'${esc(v)}'`).join(',');

export async function queryAll<T extends Record<string, unknown>>(conn: QueryConnection, soql: string): Promise<T[]> {
  const rows: T[] = [];
  let result = await conn.query<T>(soql);
  rows.push(...result.records);
  while (!result.done && result.nextRecordsUrl) {
    // eslint-disable-next-line no-await-in-loop
    result = await conn.queryMore<T>(result.nextRecordsUrl);
    rows.push(...result.records);
  }
  return rows;
}

export const chunkValues = <T>(values: T[], chunkSize = 250): T[][] => {
  if (chunkSize <= 0) throw new Error('chunkSize must be greater than 0');
  const chunks: T[][] = [];
  for (let idx = 0; idx < values.length; idx += chunkSize) chunks.push(values.slice(idx, idx + chunkSize));
  return chunks;
};

export async function queryAllInChunks<T extends Record<string, unknown>>(
  conn: QueryConnection,
  values: string[],
  buildSoql: (chunk: string[]) => string,
  chunkSize = 250
): Promise<T[]> {
  if (values.length === 0) return [];
  const rows: T[] = [];
  for (const chunk of chunkValues(values, chunkSize)) {
    // eslint-disable-next-line no-await-in-loop
    const records = await queryAll<T>(conn, buildSoql(chunk));
    for (const record of records) rows.push(record);
  }
  return rows;
}

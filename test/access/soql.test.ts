import { expect } from 'chai';
import sinon from 'sinon';
import { chunkValues, esc, queryAll, queryAllInChunks, soqlIn } from '../../src/shared/soql.js';

describe('shared SOQL helpers', () => {
  it('escapes SOQL string literal metacharacters, including backslashes before escape letters', () => {
    expect(esc('\\\'"\n\r\t\b\f\\n')).to.equal('\\\\\\\'\\"\\n\\r\\t\\b\\f\\\\n');
  });

  it('follows query locators across three pages in order', async () => {
    const query = sinon.stub().resolves({ done: false, nextRecordsUrl: '/page/2', records: [{ id: '1' }] });
    const queryMore = sinon.stub();
    queryMore.withArgs('/page/2').resolves({ done: false, nextRecordsUrl: '/page/3', records: [{ id: '2' }] });
    queryMore.withArgs('/page/3').resolves({ done: true, records: [{ id: '3' }] });

    const rows = await queryAll<{ id: string }>({ query, queryMore }, 'SELECT Id FROM User');

    expect(rows).to.deep.equal([{ id: '1' }, { id: '2' }, { id: '3' }]);
    expect(queryMore.args).to.deep.equal([['/page/2'], ['/page/3']]);
  });

  it('chunks values by requested size', () => {
    const chunks = chunkValues([1, 2, 3, 4, 5], 2);
    expect(chunks).to.deep.equal([[1, 2], [3, 4], [5]]);
  });

  it('queries each chunk and merges records', async () => {
    const conn = {
      query: sinon.stub().callsFake(async (soql: string) => {
        if (soql.includes("IN ('A','B')")) return { done: true, records: [{ id: '1' }] };
        if (soql.includes("IN ('C')")) return { done: true, records: [{ id: '2' }] };
        return { done: true, records: [] };
      }),
      queryMore: sinon.stub(),
    } as never;
    const rows = await queryAllInChunks<{ id: string }>(
      conn,
      ['A', 'B', 'C'],
      (chunk) => `SELECT id FROM X WHERE Name IN (${chunk.map((value) => `'${value}'`).join(',')})`,
      2
    );
    expect(rows.map((row) => row.id)).to.deep.equal(['1', '2']);
    expect((conn as unknown as { query: sinon.SinonStub }).query.callCount).to.equal(2);
  });

  for (const { valueCount, chunkSizes } of [
    { valueCount: 0, chunkSizes: [] },
    { valueCount: 1, chunkSizes: [1] },
    { valueCount: 251, chunkSizes: [250, 1] },
  ]) {
    it(`uses the default query chunk size for ${valueCount} values`, async () => {
      const query = sinon.stub().resolves({ done: true, records: [] });
      const values = Array.from({ length: valueCount }, (_, index) => String(index));
      const buildSoql = sinon.spy(soqlIn);

      await queryAllInChunks({ query, queryMore: sinon.stub() }, values, buildSoql);

      expect(buildSoql.args.map(([chunk]) => chunk.length)).to.deep.equal(chunkSizes);
      expect(buildSoql.args.flatMap(([chunk]) => chunk)).to.deep.equal(values);
      expect(query.callCount).to.equal(chunkSizes.length);
    });
  }
});

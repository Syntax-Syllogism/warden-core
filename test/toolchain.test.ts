import { expect } from 'chai';
import { ESLint } from 'eslint';

describe('ESLint configuration', () => {
  it('checks TypeScript with type information and allows files without a header', async () => {
    const eslint = new ESLint();
    const [result] = await eslint.lintText('Promise.resolve(1);\n', { filePath: 'src/index.ts' });

    expect(result.errorCount).to.equal(1);
    expect(result.messages.map(({ ruleId }) => ruleId)).to.deep.equal(['@typescript-eslint/no-floating-promises']);
  });
});

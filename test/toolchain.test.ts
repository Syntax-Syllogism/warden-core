import { expect } from 'chai';
import { ESLint } from 'eslint';

describe('ESLint configuration', () => {
  // The fixture file is never read; its path exists only so type-aware linting resolves
  // the fixture's tsconfig.json, which includes just that one file.
  const filePath = 'fixtures/toolchain-eslint/src/index.ts';
  const eslint = new ESLint();

  before(async () => {
    await eslint.calculateConfigForFile(filePath);
  });

  it('checks TypeScript with type information and allows files without a header', async () => {
    const [result] = await eslint.lintText('Promise.resolve(1);\n', { filePath });

    expect(result.errorCount).to.equal(1);
    expect(result.messages.map(({ ruleId }) => ruleId)).to.deep.equal(['@typescript-eslint/no-floating-promises']);
  });
});

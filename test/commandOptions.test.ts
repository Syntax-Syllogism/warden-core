import { expect } from 'chai';
// @ts-expect-error Node runs this test without a TypeScript loader, which resolves only .ts imports.
import { stripOptionsSchema } from '../src/commandOptions.ts';

describe('stripOptionsSchema persona selection', () => {
  it('rejects combining allPersonas with a non-empty personas list', () => {
    const result = stripOptionsSchema.safeParse({ allPersonas: true, personas: ['Ops'] });
    expect(result.success).to.equal(false);
    if (result.success) return;
    expect(result.error.issues).to.deep.equal([
      { code: 'custom', path: ['personas'], message: 'personas and allPersonas are mutually exclusive.' },
    ]);
  });

  it('accepts allPersonas when personas is omitted or empty', () => {
    expect(stripOptionsSchema.safeParse({ allPersonas: true }).success).to.equal(true);
    const empty = stripOptionsSchema.safeParse({ allPersonas: true, personas: [] });
    expect(empty.success).to.equal(true);
    if (!empty.success) return;
    expect(empty.data.personas).to.deep.equal([]);
    expect(empty.data.allPersonas).to.equal(true);
  });

  it('accepts a non-empty personas list when allPersonas is false', () => {
    const result = stripOptionsSchema.safeParse({ personas: ['Ops'] });
    expect(result.success).to.equal(true);
    if (!result.success) return;
    expect(result.data.personas).to.deep.equal(['Ops']);
    expect(result.data.allPersonas).to.equal(false);
  });
});

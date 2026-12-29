import { expect } from 'chai';
import { DefinitionError } from '../src/provisioning/errors.js';
import {
  validateConformanceFixtureText,
  validatePersonaDefinitionsText,
  validateRelatedCatalogText,
  validateRevocationFixtureText,
  validateSnapshotText,
  validateUsersDefinitionText,
} from '../src/spec/parse.js';
import type { SchemaResult } from '../src/spec/parse.js';

type ValidateText = (text: string) => SchemaResult<unknown>;

const validators: Array<{ name: string; label: string; validate: ValidateText }> = [
  { name: 'persona definitions', label: 'Persona definitions', validate: validatePersonaDefinitionsText },
  { name: 'users definition', label: 'Users definition', validate: validateUsersDefinitionText },
  { name: 'related catalog', label: 'Related catalog', validate: validateRelatedCatalogText },
  { name: 'snapshot', label: 'Snapshot', validate: validateSnapshotText },
  { name: 'conformance fixture', label: 'Conformance fixture', validate: validateConformanceFixtureText },
  { name: 'revocation fixture', label: 'Revocation fixture', validate: validateRevocationFixtureText },
];

describe('JSON text parsing', () => {
  it('reports malformed JSON as a schema-invalid DefinitionError with the source label', () => {
    const issue = { path: [], message: 'Invalid JSON: Unexpected end of JSON input' };
    for (const { name, label, validate } of validators) {
      const result = validate('');
      expect(result.ok, name).to.equal(false);
      if (result.ok) continue;
      expect(result.issues, name).to.deep.equal([issue]);
      expect(result.error, name).to.be.instanceOf(DefinitionError);
      expect(result.error.name, name).to.equal('DefinitionError');
      expect(result.error.code, name).to.equal('schema-invalid');
      expect(result.error.message, name).to.equal(`${label}: $: ${issue.message}`);
      expect(result.error.data, name).to.deep.equal({ issues: [issue] });
    }
  });
});

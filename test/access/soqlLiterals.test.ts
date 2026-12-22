import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect } from 'chai';
import ts from 'typescript';

// Guards the rule in docs/soql-dml.md: values placed inside a SOQL string literal must be escaped.
// The source is parsed rather than grepped, so comments never match.

const ESCAPERS = new Set(['esc', 'escapeSoqlLike']);
// What may precede the quote that opens a SOQL literal. A template that starts with the quote counts too.
const OPENS_LITERAL = /(?:^|[=<>]|\bLIKE|\b(?:IN|INCLUDES|EXCLUDES)\s*\([^)]*)\s*$/i;

/** Whether an interpolation that follows `text` lands inside a SOQL string literal. */
const insideLiteral = (text: string): boolean => {
  const unquoted = text.replace(/'[^']*'/g, '');
  const quote = unquoted.indexOf("'");
  return quote >= 0 && OPENS_LITERAL.test(unquoted.slice(0, quote));
};

const isEscaped = (expression: ts.Expression): boolean =>
  ts.isCallExpression(expression) && ts.isIdentifier(expression.expression) && ESCAPERS.has(expression.expression.text);

const unescapedLiterals = (source: string): string[] => {
  const file = ts.createSourceFile('source.ts', source, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isTemplateExpression(node)) {
      let text = node.head.text;
      for (const span of node.templateSpans) {
        if (insideLiteral(text) && !isEscaped(span.expression)) {
          const { line } = file.getLineAndCharacterOfPosition(span.expression.getStart(file));
          found.push(`${line + 1}: ${span.expression.getText(file)}`);
        }
        text += span.literal.text;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
};

describe('SOQL literals in src/access', () => {
  it('escapes every value placed inside a string literal', () => {
    const files = readdirSync('src/access', { recursive: true, encoding: 'utf8' }).filter((name) =>
      name.endsWith('.ts')
    );
    expect(files).to.include('reverse.ts');

    const violations = files.flatMap((name) =>
      unescapedLiterals(readFileSync(join('src/access', name), 'utf8')).map((found) => `src/access/${name}:${found}`)
    );

    expect(violations, 'wrap these in esc(), or use soqlIn() for IN lists').to.deep.equal([]);
  });

  for (const hazard of [
    "`WHERE Id = '${id}'`",
    "`AND Name != '${name}'`",
    "`AND Name LIKE '%${name}%'`",
    "`AND Id IN ('${id}')`",
    "`AND Id IN ('a', '${id}')`",
    "ids.map((id) => `'${id}'`)",
    "`AND Field = '${esc(sobject)}.${field}'`",
  ]) {
    it(`flags ${hazard}`, () => {
      expect(unescapedLiterals(hazard)).to.have.length(1);
    });
  }

  it('accepts escaped values, soqlIn lists, comments and quoted words in messages', () => {
    const source = [
      "// WHERE Id = '${id}'",
      "`WHERE Id = '${esc(id)}' AND Name LIKE '%${escapeSoqlLike(name)}%'`;",
      '`WHERE Id IN (${soqlIn(ids)}) AND Id = ${count}`;',
      "`No field named '${name}' was found.`;",
    ].join('\n');

    expect(unescapedLiterals(source)).to.deep.equal([]);
  });
});

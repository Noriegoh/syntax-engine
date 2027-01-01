/**
 * Separated-list semantics.
 *
 * Checks that SeparatedBy is zero-or-more, that array alternatives and
 * leading/trailing separators work, and that Required(...) is only enforced
 * once the list has items.
 *
 * Run with: npx tsx tests/separated_tests.ts
 */
import { SyntaxElement, Element, Token, DefaultLeadingTrivia, Required } from '../src/lib/syntax-element';
import { parsePeg } from '../src/lib/peg-parser';

function mkCtx() {
  return { maxOffset: -1, maxError: null, expectedPaths: [], expectedRules: [], recoveredErrors: [], cacheHits: 0, cacheMisses: 0, profile: false } as any;
}

/** True when the input parses fully with no recovered errors. */
function parses(root: SyntaxElement, text: string): boolean {
  const res: any = parsePeg(root, text, 0, new Map(), mkCtx());
  return res?.ast != null && res?.newOffset === text.length && (res?.recoveredErrors ?? []).length === 0;
}

let failures = 0;
function check(label: string, actual: any, expected: any) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}: ${JSON.stringify(actual)}${ok ? '' : ` (expected ${JSON.stringify(expected)})`}`);
}

function jsonGrammar(): SyntaxElement {
  SyntaxElement.Reset();
  DefaultLeadingTrivia(/\s+/);
  const stringLiteral = Token(/"(?:\\.|[^"\\])*"/, 'StringLiteral');
  const number = Token(/[0-9]+/, 'NumberLiteral');
  const jobject = Element('JObject');
  const jlist = Element('JList');
  const kvp = Element('KVP').Expects(stringLiteral).Token(':').OneOffToken(jobject, number, jlist);
  jlist.BeginScope(Token('[')).SeparatedByToken([jobject, number, jlist], ',', { allowTrailing: true }).EndScope(Token(']'));
  jobject.BeginScope(Token('{')).SeparatedByToken(kvp, ',', { allowTrailing: true }).EndScope(Token('}'));
  return Element('root').OneOffToken(jobject, jlist).LeadingTrivia().ExpectsEOF();
}

// Empty {} / [] are the motivating case: zero items must match.
for (const [text, ok] of [
  ['{}', true], ['[]', true], ['{ }', true], ['[ ]', true],
  ['{"a":1}', true], ['[1,2]', true], ['[1,]', true], ['{"a":1,}', true],
  ['[1 2]', false], ['{"a"}', false],
] as const) {
  check(`json ${JSON.stringify(text)}`, parses(jsonGrammar(), text), ok);
}

// Leading and trailing separators.
{
  SyntaxElement.Reset();
  const root = Element('root').SeparatedByToken('x', ',', { allowLeading: true, allowTrailing: true }).ExpectsEOF();
  for (const [text, ok] of [['', true], [',x', true], ['x', true], ['x,', true], [',x,', true], ['x,,', false]] as const) {
    check(`lead/trail ${JSON.stringify(text)}`, parses(root, text), ok);
  }
}

// Required is enforced only when the list is non-empty.
{
  SyntaxElement.Reset();
  const root = Element('root').SeparatedByToken([Required('a'), 'b'], ' ').ExpectsEOF();
  for (const [text, ok] of [
    ['', true],       // empty list always matches
    ['a', true],
    ['b', false],     // non-empty list without the required item
    ['a b', true],
    ['b a', true],
    ['b b', false],
  ] as const) {
    check(`required ${JSON.stringify(text)}`, parses(root, text), ok);
  }
}

console.log(failures === 0 ? 'all separated-list checks passed' : `${failures} separated-list check(s) failed`);
process.exit(failures === 0 ? 0 : 1);

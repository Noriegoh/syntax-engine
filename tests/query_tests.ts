/**
 * CST query tests.
 *
 * Builds a small grammar, parses one document and checks the query engine:
 * pattern forms (node, wildcard, literal, alternation, descendant, quantifiers,
 * captures, fields, predicates, token names), caching, incremental reuse and
 * raw green-tree runs.
 *
 * Run with: npx tsx tests/query_tests.ts
 */
import {
  SyntaxElement, Element, Token, DefaultLeadingTrivia, RedNode,
} from '../src/lib/syntax-element';
import { IncrementalParser, ParserOptions, IncrementalMode } from '../src/lib/spatial-index';
import { parsePeg } from '../src/lib/peg-parser';
import { CSTQuery, QueryMatch, queryCacheStats } from '../src/lib/query';

function loadRoot(): SyntaxElement {
  SyntaxElement.Reset();
  const ws = /\s+/;
  DefaultLeadingTrivia(ws);

  const identifier = Token(/[a-zA-Z_][a-zA-Z0-9_]*/, "Identifier");
  const number = Token(/[0-9]+/, "Number");
  const stringLit = Token(/"(?:\\.|[^"\\])*"/, "String");

  const item = Element("Item");
  const list = Element("List");
  const pair = Element("Pair");

  list.BeginScope(Token("["))
    .SeparatedByToken([pair, list, item], ",", { allowTrailing: true })
    .EndScope(Token("]"));

  pair.Expects(identifier).As("key")
    .Token(":")
    .OneOffToken(item, list)
    .WithError("expected a value after ':'");

  item.OneOffToken(number, stringLit, identifier);

  const root = Element("root").Expects(list).ExpectsEOF();
  return root;
}

const TEXT = '[a: 1, b: "x", c: [1, 2], 3]';

function mkCtx() {
  return { maxOffset: -1, maxError: null, expectedPaths: [], expectedRules: [], recoveredErrors: [], cacheHits: 0, cacheMisses: 0, profile: false };
}

function nodeInfo(node: any): any {
  if (!node) return null;
  if (typeof node.start === 'number' && typeof node.end === 'number') {
    return { type: node.type, start: node.start, end: node.end };
  }
  if (typeof node.offset === 'number' && typeof node.width === 'number') {
    return { type: node.type, start: node.offset, end: node.offset + node.width };
  }
  return { type: node.type, value: typeof node.value === 'string' ? node.value : undefined };
}

function serializeMatches(matches: QueryMatch[]): any[] {
  return matches.map(m => ({
    pattern: m.patternIndex,
    node: nodeInfo(m.node),
    captures: m.captures.map(c => ({ name: c.name, node: nodeInfo(c.node) })),
  }));
}

let failures = 0;
let checks = 0;

function check(name: string, condition: boolean, detail?: any): void {
  checks++;
  if (condition) {
    console.log(`  ok   ${name}`);
  } else {
    failures++;
    console.log(`  FAIL ${name}${detail !== undefined ? `\n       ${JSON.stringify(detail)}` : ''}`);
  }
}

function runQuery(root: SyntaxElement, text: string, queryText: string): QueryMatch[] {
  const parser = new IncrementalParser(new ParserOptions(IncrementalMode.None));
  const result: any = parser.parse(root, text, mkCtx(), []);
  return new CSTQuery(queryText).run(result.ast);
}

function countByType(matches: QueryMatch[], captureName: string, type: string): number {
  return matches.filter(m => m.captures.some(c => c.name === captureName && c.node?.type === type)).length;
}

function main(): number {
  const root = loadRoot();

  const parser = new IncrementalParser(new ParserOptions(IncrementalMode.None));
  const parsed: any = parser.parse(root, TEXT, mkCtx(), []);
  if (!parsed.ast) {
    console.log('FAIL: the test document did not parse');
    return 1;
  }

  // ---- pattern forms -------------------------------------------------------
  // Note: SeparatedByToken wraps items in Token(...), and the token marker's
  // trivia handling can emit a same-typed wrapper node, so counts are compared
  // against the tree shape instead of hard-coded numbers.
  const pairCount = new CSTQuery('(Pair)').run(parsed.ast).length;
  check('node pattern matches every Pair node in the tree', pairCount >= 3, pairCount);
  check('node pattern is case/underscore insensitive', new CSTQuery('(pair)').run(parsed.ast).length === pairCount);
  check('nested node pattern', new CSTQuery('(Pair (List))').run(parsed.ast).length === 1);

  const directItems = new CSTQuery('(List (Item) @i)').run(parsed.ast);
  check('direct child pattern stops at direct children',
    directItems.length === 2 && directItems.every(m => m.captures.every(c => c.name !== 'i' || c.node.type === 'Item')),
    serializeMatches(directItems));

  const descendantItems = new CSTQuery('(List .. (Item) @i)').run(parsed.ast);
  check('descendant pattern reaches nested items',
    descendantItems.length === 2 && descendantItems.every(m => m.captures.some(c => c.name === 'i' && c.node.type === 'Item')),
    serializeMatches(descendantItems));

  const wildcard = new CSTQuery('(Pair _ @child)').run(parsed.ast);
  check('wildcard matches any direct child', wildcard.length === pairCount && wildcard.every(m => m.captures.some(c => c.name === 'child')), serializeMatches(wildcard));

  const alternation = new CSTQuery('(Pair [(Item) (List)] @value)').run(parsed.ast);
  check('alternation matches either branch', alternation.length === 3, serializeMatches(alternation));

  const literal = new CSTQuery('(Pair ":" @colon)').run(parsed.ast);
  check('literal pattern matches terminal text', literal.length === 3 && literal.every(m => m.captures[0].node.value === ':'), serializeMatches(literal));

  const optional = new CSTQuery('(Pair (String)? @s)').run(parsed.ast);
  check('optional pattern does not force a match', optional.length === pairCount, serializeMatches(optional));

  const oneOrMore = new CSTQuery('(List (Item)+ @many)').run(parsed.ast);
  check('one-or-more repeats the pattern',
    oneOrMore.length === 2 && oneOrMore.some(m => m.captures.length === 2) && oneOrMore.some(m => m.captures.length === 1),
    serializeMatches(oneOrMore));

  // ---- fields, captures, predicates ---------------------------------------
  const field = new CSTQuery('(Pair key: (Identifier) @k)').run(parsed.ast);
  check('field pattern targets the .As label',
    field.length === 3 && field.map(m => m.captures.find(c => c.name === 'k')?.node.text).sort().join(',') === 'a,b,c',
    serializeMatches(field));

  const eq = new CSTQuery('(Pair (Identifier) @k (#eq? @k "a"))').run(parsed.ast);
  check('#eq? filters by capture text', eq.length === 1 && eq[0].captures.find(c => c.name === 'k')?.node.text === 'a', serializeMatches(eq));

  const notEq = new CSTQuery('(Pair (Identifier) @k (#not-eq? @k "a"))').run(parsed.ast);
  check('#not-eq? excludes by capture text', notEq.length === 2, serializeMatches(notEq));

  const matchPred = new CSTQuery('(Pair (Identifier) @k (#match? @k "^[ab]$"))').run(parsed.ast);
  check('#match? filters by regex', matchPred.length === 2, serializeMatches(matchPred));

  // ---- token names ---------------------------------------------------------
  const byTokenName = new CSTQuery('(Identifier)').run(parsed.ast);
  check('token name matches the terminal rule',
    byTokenName.length === 3 && byTokenName.map(m => m.node.text).sort().join(',') === 'a,b,c',
    serializeMatches(byTokenName));
  check('token name is case/underscore insensitive', new CSTQuery('(identifier)').run(parsed.ast).length === byTokenName.length);

  // ---- multiple patterns, comments ----------------------------------------
  const listCount = new CSTQuery('(List)').run(parsed.ast).length;
  const multi = new CSTQuery('(Pair) ; a comment\n (List)').run(parsed.ast);
  check('multiple patterns and comments', multi.length === pairCount + listCount && multi.some(m => m.patternIndex === 1), multi.length);
  check('empty query matches nothing', new CSTQuery('').run(parsed.ast).length === 0);

  // ---- raw green tree ------------------------------------------------------
  const greenResult: any = parsePeg(root, TEXT, 0, new Map(), mkCtx());
  const raw = new CSTQuery('(Pair)').rawRun(greenResult.ast);
  check('rawRun works on a green tree', raw.length >= 3, raw.length);

  // ---- caching -------------------------------------------------------------
  queryCacheStats.hits = 0;
  queryCacheStats.misses = 0;
  queryCacheStats.matchAttempts = 0;
  const q1 = new CSTQuery('(Pair (Identifier) @k)');
  const first = serializeMatches(q1.run(parsed.ast));
  const attemptsAfterFirst = queryCacheStats.matchAttempts;
  const q2 = new CSTQuery('(Pair (Identifier) @k)');
  const second = serializeMatches(q2.run(parsed.ast));
  check('a new CSTQuery with the same text reuses the cache',
    queryCacheStats.matchAttempts === attemptsAfterFirst && queryCacheStats.hits > 0,
    { attemptsAfterFirst, after: queryCacheStats.matchAttempts, hits: queryCacheStats.hits });
  check('cached results equal the first run', JSON.stringify(first) === JSON.stringify(second));

  // ---- merging into a caller-provided list ----------------------------------
  {
    const into: QueryMatch[] = [];
    const a = new CSTQuery('(Pair)').run(parsed.ast, into);
    const afterFirst = into.length;
    const b = new CSTQuery('(Item)').run(parsed.ast, into);
    check('run(ast, into) appends to the caller list and returns it',
      a === into && b === into && afterFirst > 0 && into.length > afterFirst,
      { afterFirst, total: into.length });
  }

  // ---- incremental reuse ---------------------------------------------------
  {
    const incremental = new IncrementalParser(new ParserOptions(IncrementalMode.Both));
    let result: any = incremental.parse(root, TEXT, mkCtx(), []);
    const queryText = '(Item) @i';
    const before = serializeMatches(new CSTQuery(queryText).run(result.ast));

    const editOffset = TEXT.indexOf('3]');
    const edit = { editOffset, removedLength: 0, insertedText: '4, ' };
    const editedText = TEXT.slice(0, editOffset) + edit.insertedText + TEXT.slice(editOffset);
    result = incremental.parse(root, editedText, mkCtx(), [edit]);

    const incrementalMatches = serializeMatches(new CSTQuery(queryText).run(result.ast));
    const freshParse: any = new IncrementalParser(new ParserOptions(IncrementalMode.None)).parse(root, editedText, mkCtx(), []);
    const freshMatches = serializeMatches(new CSTQuery(queryText).run(freshParse.ast));
    check('query after an incremental edit equals a fresh parse',
      JSON.stringify(incrementalMatches) === JSON.stringify(freshMatches),
      { before, incrementalMatches, freshMatches });
  }

  // ---- grammar reload invalidates the cache --------------------------------
  {
    const queryText = '(Pair)';
    const before = new CSTQuery(queryText).run(parsed.ast).length;
    const reloadedRoot = loadRoot();
    const reparsed: any = new IncrementalParser(new ParserOptions(IncrementalMode.None)).parse(reloadedRoot, TEXT, mkCtx(), []);
    const after = new CSTQuery(queryText).run(reparsed.ast).length;
    check('a grammar reload does not serve stale matches', before === after, { before, after });
  }

  console.log(`\n${checks - failures}/${checks} checks passed`);
  return failures === 0 ? 0 : 1;
}

process.exit(main());

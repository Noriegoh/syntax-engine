/**
 * LR(1) prototype checks.
 *
 * Lowers the JSON example grammar to LR productions, builds the LR(1) table,
 * parses a set of inputs, and compares the resulting terminal stream with the
 * current PEG engine on the same grammar.
 *
 * Run with: npx tsx tests/lr_tests.ts
 */
import {
  SyntaxElement, Sort, Token, DefaultLeadingTrivia, DefaultTrailingTrivia, LiteralMatch, Element, InlinedElement, Regex, RedNode,
} from '../src/lib/syntax-element';
import { EXAMPLE_GRAMMARS } from '../src/lib/exampleGrammars';
import { LrGrammar, buildLrTable, parseLr, dumpProtoTree, ProtoNode } from '../src/lib/lr-parser';

function mkCtx() {
  return { maxOffset: -1, maxError: null, expectedPaths: [], expectedRules: [], recoveredErrors: [], cacheHits: 0, cacheMisses: 0, profile: false } as any;
}

function loadGrammar(code: string): SyntaxElement {
  SyntaxElement.Reset();
  const root = eval(`(function(SyntaxElement, Sort, Token, DefaultLeadingTrivia, DefaultTrailingTrivia, LiteralMatch, Element, InlinedElement, Regex) {
${code}
    return typeof root !== 'undefined' ? root : null;
  })`)(SyntaxElement, Sort, Token, DefaultLeadingTrivia, DefaultTrailingTrivia, LiteralMatch, Element, InlinedElement, Regex);
  if (!(root instanceof SyntaxElement)) throw new Error('the grammar did not define a root element');
  return root;
}

/** Non-trivia leaf values of a red tree, in order. */
function pegLeaves(node: any, out: string[] = []): string[] {
  const children: any[] = node.children ?? [];
  if (children.length === 0) {
    const v = node.value;
    if (typeof v === 'string' && v.trim() !== '') out.push(v);
    return out;
  }
  for (const c of children) pegLeaves(c, out);
  return out;
}

/** Non-trivia leaf values of a prototype tree, in order. */
function protoLeaves(node: ProtoNode | null, out: string[] = []): string[] {
  if (!node) return out;
  if (node.children.length === 0) {
    if (typeof node.value === 'string' && node.value.trim() !== '') out.push(node.value);
    return out;
  }
  for (const c of node.children) protoLeaves(c, out);
  return out;
}

let failures = 0;

const json = EXAMPLE_GRAMMARS.find(e => e.id === 'json')!;
const root = loadGrammar(json.grammar);
const grammar = new LrGrammar(root);
const table = buildLrTable(grammar);
console.log(`JSON grammar: ${grammar.nonterminals.length} nonterminals, ${grammar.terminals.size} terminals, ${grammar.productionCount} productions`);
console.log(`LALR(1): ${table.stateCount} states, ${table.conflicts.length} conflicts`);
const kinds = new Map<string, number>();
for (const c of table.conflicts) {
  const k = `${c.existing} vs ${c.incoming} -> ${c.resolved}`;
  kinds.set(k, (kinds.get(k) ?? 0) + 1);
}
for (const [k, n] of [...kinds.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5)) console.log(`  ${n}x ${k}`);

const inputs = [
  '{}', '[]', '{ }', '[ ]',
  '{"a":1}', '[1,2]', '[1,]', '{"a":1,}',
  '{"a":[1,true,null]}', '[[[]]]',
];

for (const input of inputs) {
  const peg: any = root.parse(input, 0, new Map(), mkCtx());
  const lr = parseLr(grammar, table, input);
  const pegRoot = peg.ast ? new RedNode(peg.ast, null, 0) : null;
  const pegValues = pegRoot ? pegLeaves(pegRoot) : null;
  const lrValues = lr.node ? protoLeaves(lr.node) : null;
  const same = JSON.stringify(pegValues) === JSON.stringify(lrValues);
  const ok = lr.ok && same;
  if (!ok) failures++;
  console.log(`${ok ? 'ok  ' : 'DIFF'} ${JSON.stringify(input).padEnd(22)} peg=${pegValues !== null ? 'tree' : 'none'} lr=${lr.ok ? 'tree' : `error @${lr.offset}`}${same ? '' : `\n     peg=${JSON.stringify(pegValues)}\n     lr =${JSON.stringify(lrValues)}`}`);
}

// Invalid input: recovery is best effort in both engines, so only report.
for (const input of ['{"a":1', '[1 2]', '[1,,2]']) {
  const peg: any = root.parse(input, 0, new Map(), mkCtx());
  const lr = parseLr(grammar, table, input);
  console.log(`info ${JSON.stringify(input).padEnd(22)} peg=${peg.ast ? 'tree' : 'none'} (${(peg.recoveredErrors ?? []).length} errors) lr=${lr.ok ? 'tree' : 'none'} (${lr.errors?.length ?? 0} recovered)`);
}

// The real shader grammar: it lowers, builds a table, and GLR parses the
// conformance inputs. This is the scale check for the prototype.
{
  const fs = await import('fs');
  const shaderRoot = loadGrammar(fs.readFileSync('tests/default-grammar.txt', 'utf8'));
  const shaderGrammar = new LrGrammar(shaderRoot);
  const shaderTable = buildLrTable(shaderGrammar);
  console.log(`\nShader grammar: ${shaderGrammar.nonterminals.length} nonterminals, ${shaderGrammar.terminals.size} terminals, ${shaderGrammar.productionCount} productions`);
  console.log(`GLR table: ${shaderTable.stateCount} states, ${shaderTable.conflicts.length} conflicts, ${shaderTable.warnings.length} warnings`);

  const cases: [string, boolean][] = [
    ['valid_shader.txt', true],
    ['invalid_token.txt', false],
    ['missing_subshader_opener.txt', false],
    ['broken_structure.txt', false],
  ];
  for (const [file, expectOk] of cases) {
    const text = fs.readFileSync(`tests/conformance/inputs/${file}`, 'utf8').replace(/\r\n/g, '\n');
    const t0 = performance.now();
    const res = parseLr(shaderGrammar, shaderTable, text);
    const dt = performance.now() - t0;
    const ok = res.ok === expectOk;
    if (!ok) failures++;
    console.log(`${ok ? 'ok  ' : 'DIFF'} ${file.padEnd(28)} ${String(text.length).padStart(5)} chars  ok=${res.ok} (expected ${expectOk})  forks=${res.forks} merges=${res.merges}  ${dt.toFixed(0)} ms`);
    if (!res.ok && res.error) console.log(`     ${res.error}`);
  }
}

// Show one tree for eyeballing.
const sample = parseLr(grammar, table, '{"a":[1]}');
console.log('\nLR tree for {"a":[1]}:');
console.log(dumpProtoTree(sample.node));

console.log(failures === 0 ? '\nall LR checks passed' : `\n${failures} LR check(s) failed`);
process.exit(failures === 0 ? 0 : 1);


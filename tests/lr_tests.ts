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
  SyntaxElement, Sort, Token, DefaultLeadingTrivia, DefaultTrailingTrivia, LiteralMatch, Element, InlinedElement, Regex, RedNode, Required, ExternalScanner,
} from '../src/lib/syntax-element';
import { EXAMPLE_GRAMMARS } from '../src/lib/exampleGrammars';
import {
  LrGrammar, buildLrTable, parseLr, dumpProtoTree, ProtoNode,
  IncrementalLrParser, protoToRedNode, packLrTable, packedGoto, packedActionSlice, packedDecodeOp,
} from '../src/lib/lr-parser';
import { parsePeg } from '../src/lib/peg-parser';
import { CSTQuery } from '../src/lib/query';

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

function protoNodes(node: ProtoNode | null, out: ProtoNode[] = []): ProtoNode[] {
  if (!node) return out;
  out.push(node);
  for (const child of node.children) protoNodes(child, out);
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
  const peg: any = parsePeg(root, input, 0, new Map(), mkCtx());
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
  const peg: any = parsePeg(root, input, 0, new Map(), mkCtx());
  const lr = parseLr(grammar, table, input);
  console.log(`info ${JSON.stringify(input).padEnd(22)} peg=${peg.ast ? 'tree' : 'none'} (${(peg.recoveredErrors ?? []).length} errors) lr=${lr.ok ? 'tree' : 'none'} (${lr.errors?.length ?? 0} recovered)`);
}

// A stray character in an object key must stay localized to one error node;
// valid fields after it should still be represented in the recovered tree.
{
  const input = [
    '{',
    '  "name"d: "SyntaxEngine",',
    '  "version": 1,',
    '  "stable": true,',
    '  "tags": ["parser", "cst", "incremental"],',
    '  "author": { "org": "SubQ", "extra": null },',
    '}',
  ].join('\n');
  const badOffset = input.indexOf('d:');
  const peg: any = parsePeg(root, input, 0, new Map(), mkCtx());
  const lr = parseLr(grammar, table, input);
  const errorNode = protoNodes(lr.node).find(node =>
    node.type === 'error_node' && node.children.some(child => child.type === 'skipped' && child.value === 'd'),
  );
  const pegError = (peg.recoveredErrors ?? []).find((error: any) => error.offset === badOffset);
  const lrError = (lr.errors ?? []).find(error => error.offset === badOffset);
  const leaves = protoLeaves(lr.node);
  const recovered = lr.ok
    && !!errorNode
    && lrError?.recoveredOffset === badOffset + 1
    && pegError?.recoveredOffset === badOffset + 1
    && ['"version"', '"stable"', '"tags"', '"author"', '"extra"'].every(value => leaves.includes(value));
  if (!recovered) failures++;
  console.log(`${recovered ? 'ok  ' : 'DIFF'} malformed JSON recovers only the stray key character`);
}

// The real shader grammar: it lowers, builds a table, and GLR parses the
// conformance inputs. Leaf streams must match the PEG engine on valid input.
{
  const fs = await import('fs');
  const shaderRoot = loadGrammar(fs.readFileSync('tests/default-grammar.txt', 'utf8'));
  const shaderGrammar = new LrGrammar(shaderRoot);
  const shaderTable = buildLrTable(shaderGrammar);
  console.log(`\nShader grammar: ${shaderGrammar.nonterminals.length} nonterminals, ${shaderGrammar.terminals.size} terminals, ${shaderGrammar.productionCount} productions`);
  console.log(`GLR table: ${shaderTable.stateCount} states, ${shaderTable.conflicts.length} conflicts, ${shaderTable.warnings.length} warnings`);

  // Valid input must parse with the same tokens as PEG. Broken input is
  // reported: recovery quality is still below the PEG engine's.
  for (const [file, mustParse] of [['valid_shader.txt', true], ['invalid_token.txt', false], ['missing_subshader_opener.txt', false], ['broken_structure.txt', false]] as [string, boolean][]) {
    const text = fs.readFileSync(`tests/conformance/inputs/${file}`, 'utf8').replace(/\r\n/g, '\n');
    const t0 = performance.now();
    const res = parseLr(shaderGrammar, shaderTable, text);
    const dt = performance.now() - t0;
    const ok = !mustParse || res.ok;
    if (!ok) failures++;
    console.log(`${ok ? 'ok  ' : 'DIFF'} ${file.padEnd(28)} ${String(text.length).padStart(5)} chars  tree=${res.ok ? 'yes' : 'no'}  recovered=${res.errors?.length ?? 0}  end=${res.offset}  ${dt.toFixed(0)} ms`);
  }

  // Token-for-token parity with the PEG engine on the valid input.
  const validText = fs.readFileSync('tests/conformance/inputs/valid_shader.txt', 'utf8').replace(/\r\n/g, '\n');
  const pegValid: any = parsePeg(shaderRoot, validText, 0, new Map(), mkCtx());
  const pegValues = pegValid.ast ? pegLeaves(new RedNode(pegValid.ast, null, 0)) : [];
  const glrValid = parseLr(shaderGrammar, shaderTable, validText);
  const glrValues = protoLeaves(glrValid.node);
  const parity = JSON.stringify(pegValues) === JSON.stringify(glrValues);
  if (!parity) failures++;
  console.log(`${parity ? 'ok  ' : 'DIFF'} leaf parity with PEG: ${pegValues.length} vs ${glrValues.length} leaves${parity ? '' : '\n     ' + JSON.stringify(pegValues.slice(0, 20)) + '\n     ' + JSON.stringify(glrValues.slice(0, 20))}`);

  // Incremental subtree reuse parity on shader edits.
  {
    const inc = new IncrementalLrParser(shaderGrammar, shaderTable);
    inc.parse(validText);
    const edits = [
      validText.replace('Queue', 'RenderType'),
      validText.replace('1.0', '2.5'),
      validText.replace('Off', 'Back'),
    ];
    for (let i = 0; i < edits.length; i++) {
      const incRes = inc.parse(edits[i]);
      const freshRes = parseLr(shaderGrammar, shaderTable, edits[i]);
      const same = dumpProtoTree(incRes.node) === dumpProtoTree(freshRes.node);
      if (!same) failures++;
      console.log(`${same ? 'ok  ' : 'DIFF'} incremental reuse edit ${i}: same=${same} reused=${inc.lastStats?.reusedSubtrees ?? 0}`);
    }
  }

  // Packed CSR table round-trip parity.
  {
    const packed = packLrTable(shaderGrammar, shaderTable);
    let ok = true;
    for (const [s, tm] of shaderTable.actionLists) {
      for (const [tid, list] of tm) {
        const slice = packedActionSlice(packed, s, tid);
        if (!slice || slice[1] - slice[0] !== list.length) { ok = false; break; }
        for (let i = 0; i < list.length; i++) {
          const dec = packedDecodeOp(packed, packed.actionOps[slice[0] + i]);
          const a = list[i];
          if (a.type !== dec.type) ok = false;
          if (a.type === 'shift' && dec.type === 'shift' && a.state !== dec.state) ok = false;
          if (a.type === 'reduce' && dec.type === 'reduce' && a.prod.id !== dec.prodId) ok = false;
        }
      }
      if (!ok) break;
    }
    for (const [s, nm] of shaderTable.gotos) {
      for (const [nid, next] of nm) {
        if (packedGoto(packed, s, nid) !== next) ok = false;
      }
    }
    if (!ok) failures++;
    console.log(`${ok ? 'ok  ' : 'DIFF'} packed CSR table round-trip parity (${packed.stateCount} states)`);
  }

  // CSTQuery sanity checks on GLR protoToRedNode() (note: PEG emits an extra
  // inner wrapper around trivia-padded TagEntry nodes and LeadingTriva inside
  // SubShaderBlock, so GLR produces the cleaner 2 and 1 match counts here).
  if (glrValid.node) {
    const glrRed = protoToRedNode(glrValid.node);
    const expected: [string, number][] = [
      ['(TagEntry)', 2],
      ['(TagsBlock .. (TagEntry) @t)', 1],
      ['(PassBlock .. (BlendCommand) @b)', 1],
      ['(SubShaderBlock (_) @child)', 1],
    ];
    for (const [q, exp] of expected) {
      const gCount = new CSTQuery(q).run(glrRed).length;
      const ok = gCount === exp;
      if (!ok) failures++;
      console.log(`${ok ? 'ok  ' : 'DIFF'} GLR query ${q} got=${gCount} expected=${exp}`);
    }
  }
}

// Precedence & associativity (flat left-recursive expression grammar).
{
  SyntaxElement.Reset();
  const expr = Element('Expr');
  const add = Element('Add').Rule(expr).Expects('+').Left(1).Rule(expr).Left(1);
  const mul = Element('Mul').Rule(expr).Expects('*').Left(2).Rule(expr).Left(2);
  const num = Element('Num').Expects(/[0-9]+/);
  expr.OneOff(add, mul, num);
  const pRoot = Element('Root').Rule(expr).ExpectsEOF();
  const pG = new LrGrammar(pRoot);
  const pT = buildLrTable(pG);
  const pRes = parseLr(pG, pT, '1+2*3');
  const mulUnderAdd = pRes.node?.children[0]?.children[0]?.type === 'Add'
    && pRes.node?.children[0]?.children[0]?.children[2]?.children[0]?.type === 'Mul';
  const ok = pRes.ok && pT.conflicts.length === 0 && (pRes.forks ?? 0) === 0 && mulUnderAdd;
  if (!ok) failures++;
  console.log(`${ok ? 'ok  ' : 'DIFF'} precedence & left recursion: conflicts=${pT.conflicts.length} forks=${pRes.forks ?? 0} mulUnderAdd=${mulUnderAdd}`);
}

// Stateful ExternalScanner shared across PEG and GLR.
{
  const depthScanner: ExternalScanner<{ depth: number }> = {
    name: 'Depth',
    createState: () => ({ depth: 0 }),
    cloneState: s => ({ depth: s.depth }),
    scan: (text, off, s) => {
      if (text[off] === '<') return { width: 1, state: { depth: s.depth + 1 }, tokenType: 'Open' };
      if (text[off] === '>' && s.depth > 0) return { width: 1, state: { depth: s.depth - 1 }, tokenType: 'Close' };
      return null;
    },
  };
  SyntaxElement.Reset();
  const extRoot = Element('ExtRoot').External(depthScanner, 'Open').External(depthScanner, 'Close').ExpectsEOF();
  const pegRes: any = parsePeg(extRoot, '<>', 0, new Map(), mkCtx());
  const extG = new LrGrammar(extRoot);
  const extT = buildLrTable(extG);
  const glrOk = parseLr(extG, extT, '<>');
  const glrBad = parseLr(extG, extT, '><');
  const ok = !!pegRes?.ast && pegRes.newOffset === 2 && glrOk.ok && (glrOk.errors?.length ?? 0) === 0 && (glrBad.errors?.length ?? 0) > 0;
  if (!ok) failures++;
  console.log(`${ok ? 'ok  ' : 'DIFF'} external scanner parity (PEG + GLR)`);
}

// Not / Assert / Required in separated lists: the prototype must agree with the
// PEG engine on whether an input parses cleanly.
{
  const mkCtx = () => ({ maxOffset: -1, maxError: null, expectedPaths: [], expectedRules: [], recoveredErrors: [], cacheHits: 0, cacheMisses: 0, profile: false } as any);
  const cases: { label: string; build: () => SyntaxElement; inputs: string[] }[] = [
    { label: 'Not', build: () => Element('root').Not('-').Token(/[0-9]+/).ExpectsEOF(), inputs: ['123', '-12'] },
    { label: 'Assert', build: () => Element('root').Assert(/[0-9]+/).Token(/[0-9]+/).Optional(';').ExpectsEOF(), inputs: ['12', '12;', 'ab'] },
    { label: 'Required', build: () => Element('root').BeginScope(Token('[')).SeparatedByToken([Required('a'), 'b'], ',').EndScope(Token(']')).ExpectsEOF(), inputs: ['[]', '[a]', '[b]', '[a,b]', '[b,a]', '[b,b]', '[a,a]'] },
  ];
  for (const c of cases) {
    SyntaxElement.Reset();
    const cRoot = c.build();
    const cGrammar = new LrGrammar(cRoot);
    const cTable = buildLrTable(cGrammar);
    for (const input of c.inputs) {
      const peg: any = parsePeg(cRoot, input, 0, new Map(), mkCtx());
      const pegClean = peg?.ast != null && peg?.newOffset === input.length && (peg?.recoveredErrors ?? []).length === 0;
      const lr = parseLr(cGrammar, cTable, input);
      const lrClean = lr.ok && (lr.errors?.length ?? 0) === 0;
      const ok = pegClean === lrClean;
      if (!ok) failures++;
      console.log(`${ok ? 'ok  ' : 'DIFF'} ${c.label.padEnd(9)} ${JSON.stringify(input).padEnd(8)} peg=${pegClean} glr=${lrClean}`);
    }
  }
}

console.log(failures === 0 ? '\nall LR checks passed' : `\n${failures} LR check(s) failed`);
const sample = parseLr(grammar, table, '{"a":[1]}');
console.log('\nLR tree for {"a":[1]}:');
console.log(dumpProtoTree(sample.node));

process.exit(failures === 0 ? 0 : 1);


/**
 * Cross-language conformance harness: TS engine vs generated C# runtime.
 *
 * For every input in tests/conformance/inputs it parses with both engines and
 * compares the normalized results (tree shape/widths, final offset, recovered
 * error offsets). Message text is reported but not compared: the TS and C#
 * recovery payloads deliberately differ (DESIGN-NOTES "Recovery payload
 * parity").
 *
 * Then it runs the C# self-check (incremental edits vs fresh parse across all
 * memo modes).
 *
 * Run:
 *   npx tsx tests/gen_all_targets.ts   # regenerate generated.cs first
 *   npm run test:conformance
 */
import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import { SyntaxElement, Token, DefaultLeadingTrivia, DefaultTrailingTrivia, LiteralMatch, Element, InlinedElement, Regex, Sort, RedNode } from '../src/lib/syntax-element.js';
import { parsePeg } from '../src/lib/peg-parser.js';
import { CSTQuery } from '../src/lib/query.js';

const inputsDir = path.resolve('tests/conformance/inputs');
// Target-specific harnesses live in tests/conformance/<target>; inputs stay shared.
const projectDir = path.resolve('tests/conformance/csharp');
const dllPath = path.join(projectDir, 'bin', 'Release', 'net10.0', 'Conformance.dll');

type Dump = {
  newOffset: number;
  hasError: boolean;
  tree: any;
  recovered: { o: number; r: number }[];
  messages?: string[];
  error?: string | null;
};

function normalize(text: string): string {
  return text.replace(/\r\n/g, '\n');
}

function dumpNode(node: any): any {
  if (!node || typeof node !== 'object') return null;
  const value = node.value;
  if (Array.isArray(value)) {
    return { t: node.type, w: node.width, v: null, c: value.map(dumpNode) };
  }
  return {
    t: node.type,
    w: node.width,
    v: node.type === 'error_node' ? null : (value === undefined || value === null ? null : String(value)),
    c: [],
  };
}

/**
 * The engines name internal nodes differently (TS uses pattern names like
 * 'zeroOrMore'/'token'; C# uses its NodeType enum where generic nodes are
 * 'None'). Keep grammar element names - the meaningful structural identity -
 * and collapse everything else to 'node' (has children) or 'leaf'.
 */
const nameKey = (name: string): string => String(name).replace(/[^a-zA-Z0-9]/g, '').toLowerCase();

function normalizeTree(node: any, elementNames: Map<string, string>): any {
  if (!node) return null;
  // The C# NodeType enum sanitizes element names (`program_block` ->
  // ProgramBlock) and renames keyword clashes (`string` -> String), so names
  // are matched by their alphanumeric key and reported with the grammar's
  // spelling.
  const element = elementNames.get(nameKey(node.t));
  const t = element ?? (node.c && node.c.length ? 'node' : 'leaf');
  return { t, w: node.w, v: node.v, c: (node.c ?? []).map((c: any) => normalizeTree(c, elementNames)) };
}

/**
 * Terminal stream with absolute offsets, ignoring internal node naming.
 * Zero-width terminals are error markers, not tokens, and are dropped:
 * the C# recovery-resume approximation (DESIGN-NOTES "Recovery resume") can
 * emit one where TS jumps straight to the matched rule.
 */
function tokenStream(node: any, start = 0): string[] {
  if (!node) return [];
  if (!node.c || node.c.length === 0) {
    if (node.w === 0) return [];
    return [`${start}:${node.w}:${node.v === null || node.v === undefined ? '<null>' : node.v}`];
  }
  const out: string[] = [];
  let offset = start;
  for (const child of node.c) {
    out.push(...tokenStream(child, offset));
    offset += child ? child.w : 0;
  }
  return out;
}

/** Recovered offsets, de-duplicated (C# may recover twice at one offset; see above). */
function recoveredKey(list: { o: number; r: number }[]): string {
  const seen = new Set<string>();
  for (const e of list) seen.add(`${e.o}->${e.r}`);
  return JSON.stringify([...seen].sort());
}

/** First difference between two normalized trees, as a path + both subtrees. */
function firstTreeDiff(a: any, b: any, path = 'root'): string | null {
  if (a === null || b === null) {
    return a === b ? null : `${path}: ${a === null ? 'TS null' : 'C# null'} vs ${JSON.stringify(a ?? b).slice(0, 200)}`;
  }
  if (a.t !== b.t || a.w !== b.w || a.v !== b.v) {
    return `${path}: TS {t:${a.t}, w:${a.w}, v:${JSON.stringify(a.v)?.slice(0, 80)}} vs C# {t:${b.t}, w:${b.w}, v:${JSON.stringify(b.v)?.slice(0, 80)}}`;
  }
  if (a.c.length !== b.c.length) {
    return `${path}: child count TS ${a.c.length} vs C# ${b.c.length} (TS types: ${a.c.map((c: any) => c?.t).join(',')} | C# types: ${b.c.map((c: any) => c?.t).join(',')})`;
  }
  for (let i = 0; i < a.c.length; i++) {
    const diff = firstTreeDiff(a.c[i], b.c[i], `${path}/${i}`);
    if (diff) return diff;
  }
  return null;
}

function buildRoot(): SyntaxElement {
  const grammarCode = fs.readFileSync('tests/default-grammar.txt', 'utf8');
  SyntaxElement.Reset();
  const codeToRun = `(function(SyntaxElement, Sort, Token, DefaultLeadingTrivia, DefaultTrailingTrivia, LiteralMatch, Element, InlinedElement, Regex) {
` + grammarCode + `
    return typeof root !== 'undefined' ? root : null;
  })`;
  const executionFunc = eval(codeToRun);
  const root = executionFunc(SyntaxElement, Sort, Token, DefaultLeadingTrivia, DefaultTrailingTrivia, LiteralMatch, Element, InlinedElement, Regex);
  root.autoInjectLoopBoundaries();
  return root;
}

function tsDump(root: SyntaxElement, text: string): Dump {
  const ctx: any = {
    maxOffset: -1, maxError: null, expectedPaths: [], expectedRules: [],
    expectedRulesByOffset: {}, recoveredErrors: [], cacheHits: 0, cacheMisses: 0,
  };
  const res: any = parsePeg(root, text, 0, new Map(), ctx);
  const recovered = (res?.recoveredErrors ?? ctx.recoveredErrors ?? []).map((e: any) => ({ o: e.offset, r: e.recoveredOffset ?? -1 }));
  return {
    newOffset: res?.newOffset ?? -1,
    hasError: !res || !!res.error,
    tree: res?.ast ? dumpNode(res.ast) : null,
    recovered,
    messages: (res?.recoveredErrors ?? ctx.recoveredErrors ?? []).map((e: any) => String(e.message ?? '')),
    error: res?.error ?? null,
  };
}

function csDump(file: string): Dump {
  const out = execFileSync('dotnet', [dllPath, '--dump', file], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return JSON.parse(out);
}

/**
 * Queries exercised in both engines on a clean input. They cover node, nested,
 * descendant, wildcard, alternation, literal and quantifier patterns.
 */
const QUERIES = [
  '(TagEntry)',
  '(TagsBlock (TagEntry) @t)',
  '(TagsBlock .. (TagEntry) @t)',
  '(PassBlock (BlendCommand) @b)',
  '(PassBlock .. (BlendCommand) @b)',
  '(SubShaderBlock (_) @child)',
  '(ShaderBody [(PassBlock) (TagsBlock)] @x)',
  '(ShaderBody .. [(PassBlock) (TagsBlock)] @x)',
  '(TagsBlock "Tags" @kw)',
  '(TagEntry (_)+ @parts)',
  '(PassBlock .. (CullCommand) @cull)',
];

function nodeSpan(node: any): { s: number; e: number } | null {
  if (!node) return null;
  if (typeof node.start === 'number' && typeof node.end === 'number') return { s: node.start, e: node.end };
  if (typeof node.offset === 'number' && typeof node.width === 'number') return { s: node.offset, e: node.offset + node.width };
  return null;
}

function tsQueryDump(root: SyntaxElement, text: string, queries: string[]): any[][] {
  const res: any = parsePeg(root, text, 0, new Map(), {
    maxOffset: -1, maxError: null, expectedPaths: [], expectedRules: [],
    expectedRulesByOffset: {}, recoveredErrors: [], cacheHits: 0, cacheMisses: 0,
  });
  const redRoot = new RedNode(res.ast, null, 0);
  return queries.map(queryText => new CSTQuery(queryText).run(redRoot).map(m => ({
    p: m.patternIndex,
    n: nodeSpan(m.node),
    c: m.captures.map(c => ({ n: c.name, ...(nodeSpan(c.node) ?? { s: -1, e: -1 }) })),
  })));
}

function csQueryDump(file: string, queries: string[]): any[][] {
  const out = execFileSync('dotnet', [dllPath, '--query', file, ...queries], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return JSON.parse(out);
}

function main() {
  console.log('Building the C# conformance project...');
  execFileSync('dotnet', ['build', projectDir, '-c', 'Release', '--nologo', '-v', 'q'], { stdio: 'inherit' });

  const root = buildRoot();
  const elementNames = new Map<string, string>(
    (SyntaxElement.allInstances ?? []).map((e: any) => [nameKey(e.name), e.name])
  );
  const files = fs.readdirSync(inputsDir).filter(f => f.endsWith('.txt')).sort();
  let failures = 0;

  for (const file of files) {
    const text = normalize(fs.readFileSync(path.join(inputsDir, file), 'utf8'));
    const ts = tsDump(root, text);
    const cs = csDump(path.join(inputsDir, file));

    const tsTree = normalizeTree(ts.tree, elementNames);
    const csTree = normalizeTree(cs.tree, elementNames);
    const tsTokens = tokenStream(tsTree);
    const csTokens = tokenStream(csTree);

    // Strict invariants: same final offset, same error presence, same recovered
    // offsets, and the same terminal stream. The full tree is compared strictly
    // only for clean parses: on error inputs the recovery point deliberately
    // differs (DESIGN-NOTES "Recovery payload parity").
    const problems: string[] = [];
    if (ts.newOffset !== cs.newOffset) problems.push(`newOffset: TS ${ts.newOffset} vs C# ${cs.newOffset}`);
    if (ts.hasError !== cs.hasError) problems.push(`hasError: TS ${ts.hasError} vs C# ${cs.hasError}`);
    if (recoveredKey(ts.recovered) !== recoveredKey(cs.recovered)) {
      problems.push(`recovered: TS ${JSON.stringify(ts.recovered)} vs C# ${JSON.stringify(cs.recovered)}`);
    }
    if (JSON.stringify(tsTokens) !== JSON.stringify(csTokens)) {
      const i = tsTokens.findIndex((tok, idx) => tok !== csTokens[idx]);
      const at = Math.min(i === -1 ? Math.min(tsTokens.length, csTokens.length) : i, Math.max(0, Math.min(tsTokens.length, csTokens.length) - 1));
      problems.push(`token stream: first difference at #${at}: TS ${JSON.stringify(tsTokens[at])} vs C# ${JSON.stringify(csTokens[at])} (lengths ${tsTokens.length}/${csTokens.length})`);
    }
    const isClean = !ts.hasError && ts.recovered.length === 0 && !cs.hasError && cs.recovered.length === 0;
    const treeDiff = firstTreeDiff(tsTree, csTree);
    if (isClean && treeDiff) problems.push(`tree: ${treeDiff}`);

    if (problems.length > 0) {
      failures++;
      console.log(`FAIL ${file}`);
      for (const p of problems) console.log(`  ${p}`);
    } else {
      console.log(`ok   ${file} (${isClean ? 'tree' : 'tokens'}, offsets, ${ts.recovered.length} recovered error(s))`);
    }
    if (treeDiff && !isClean) {
      console.log(`  info: tree differs on the error input (documented): ${treeDiff}`);
    }

    // Messages are expected to differ; report the first difference as info.
    const tsMsgs = ts.messages ?? [];
    const csMsgs = cs.messages ?? [];
    const firstDiff = tsMsgs.findIndex((m, i) => m !== (csMsgs[i] ?? ''));
    if (firstDiff !== -1) {
      console.log(`  info: message[${firstDiff}] differs (documented)`);
      console.log(`    TS: ${tsMsgs[firstDiff].slice(0, 200)}`);
      console.log(`    C#: ${(csMsgs[firstDiff] ?? '').slice(0, 200)}`);
    }
  }

  console.log('\nComparing CST query results...');
  {
    // Queries are compared on clean parses: match order, pattern index,
    // matched node span, capture names and capture spans. Node type names
    // differ between engines by design, so spans are the parity invariant.
    let queryFailures = 0;
    for (const file of ['valid_shader.txt', 'large_shader.txt']) {
      const queryFile = path.join(inputsDir, file);
      const queryText = normalize(fs.readFileSync(queryFile, 'utf8'));
      const tsQueries = tsQueryDump(root, queryText, QUERIES);
      const csQueries = csQueryDump(queryFile, QUERIES);
      for (let i = 0; i < QUERIES.length; i++) {
        const tsJson = JSON.stringify(tsQueries[i]);
        const csJson = JSON.stringify(csQueries[i]);
        if (tsJson !== csJson) {
          queryFailures++;
          const tsMatches = tsQueries[i] as any[];
          const csMatches = csQueries[i] as any[];
          console.log(`FAIL ${file} query ${JSON.stringify(QUERIES[i])} (TS ${tsMatches.length} matches, C# ${csMatches.length})`);
          const at = tsMatches.findIndex((m, idx) => JSON.stringify(m) !== JSON.stringify(csMatches[idx]));
          if (at !== -1) {
            console.log(`  first difference at match #${at}:`);
            console.log(`    TS: ${JSON.stringify(tsMatches[at])}`);
            console.log(`    C#: ${JSON.stringify(csMatches[at])}`);
          } else if (tsMatches.length !== csMatches.length) {
            console.log(`  extra: ${JSON.stringify((tsMatches.length > csMatches.length ? tsMatches : csMatches).slice(Math.min(tsMatches.length, csMatches.length)))}`);
          }
        } else {
          console.log(`ok   ${file} query ${JSON.stringify(QUERIES[i])} (${(tsQueries[i] as any[]).length} matches)`);
        }
      }
    }
    failures += queryFailures;
  }

  console.log('\nRunning the C# self-check (incremental vs fresh across memo modes)...');
  let selfcheckOk = true;
  try {
    execFileSync('dotnet', [dllPath, '--selfcheck', inputsDir], { stdio: 'inherit' });
  } catch {
    selfcheckOk = false;
  }

  if (failures > 0 || !selfcheckOk) {
    console.log(`\nconformance: FAILED (${failures} cross-language mismatch(es)${selfcheckOk ? '' : ', self-check failed'})`);
    process.exit(1);
  }
  console.log('\nconformance: all inputs match between TS and C#, self-check passed');
}

main();

/**
 * syntax-engine CLI (Phase 3 of the roadmap).
 * The npm bin shebang is added by build-cli.mjs, not here.
 *
 * Commands:
 *   validate <grammar>
 *   generate <grammar> --target <t> [--out <dir>] [--namespace <name>] [--profiler]
 *   parse <grammar> <file> [--errors-only]
 *   check <grammar> <file>
 *
 * A grammar file is the same DSL snippet the workbench editor takes (the
 * contents of src/components/default-grammar.txt): plain statements that
 * define `root` through the SyntaxElement DSL.
 */
import fs from 'fs';
import path from 'path';
import {
  SyntaxElement, Sort, Token, DefaultLeadingTrivia, DefaultTrailingTrivia,
  LiteralMatch, Element, InlinedElement, Regex, RedNode,
} from '../lib/syntax-element';
import { IncrementalParser, ParserOptions, IncrementalMode } from '../lib/spatial-index';
import { runGrammarDiagnostics } from '../lib/diagnostics';
import * as codegenCs from '../lib/codegen-cs';
import * as codegenJava from '../lib/codegen-java';
import * as codegenCpp from '../lib/codegen-cpp';
import * as codegenGo from '../lib/codegen-go';
import * as codegenTs from '../lib/codegen-ts';
import * as codegenJs from '../lib/codegen-js';
import * as codegenPython from '../lib/codegen-python';
import * as codegenDart from '../lib/codegen-dart';
import * as codegenRust from '../lib/codegen-rust';

const USAGE = `syntax-engine <command> [options]

Commands:
  validate <grammar>                     Build the grammar and print its diagnostics.
  generate <grammar> --target <target>    Generate code for a target.
           [--out <dir>] [--namespace <name>] [--profiler]
  parse <grammar> <file> [--errors-only]  Parse a file and print the CST or diagnostics.
  check <grammar> <file>                  Diff incremental vs fresh parses for a file.

Options:
  --target, -t    One of: cs, java, cpp, go, ts, js, python, dart, rust
  --out, -o       Output directory (default: generated/<target>)
  --namespace, -n Namespace/package name for the generated code
                  (default per target: SyntaxEngine for cs/cpp/ts/js, syntaxengine otherwise)
  --profiler      Include the profiler in the generated code
  --errors-only   parse: skip the tree, print only diagnostics
  --help, -h      Show this help
`;

interface GenerateOptions {
  namespace: string;
  profiler: boolean;
}

const TARGETS: Record<string, (root: SyntaxElement, o: GenerateOptions) => { name: string; content: string }[]> = {
  cs: (root, o) => codegenCs.generateModularCSharp(root, { namespace: o.namespace, includeProfiler: o.profiler }),
  java: (root, o) => codegenJava.generateModularJava(root, { package: o.namespace, includeProfiler: o.profiler }),
  cpp: (root, o) => codegenCpp.generateModularCpp(root, { namespace: o.namespace, includeProfiler: o.profiler }),
  go: (root, o) => codegenGo.generateModularGo(root, { package: o.namespace, includeProfiler: o.profiler }),
  ts: (root, o) => codegenTs.generateModularTS(root, { namespace: o.namespace, includeProfiler: o.profiler }),
  js: (root, o) => codegenJs.generateModularJS(root, { namespace: o.namespace, includeProfiler: o.profiler }),
  python: (root, o) => codegenPython.generateModularPython(root, { package: o.namespace, includeProfiler: o.profiler }),
  dart: (root, o) => codegenDart.generateModularDart(root, { package: o.namespace, includeProfiler: o.profiler }),
  rust: (root, o) => codegenRust.generateModularRust(root, { includeProfiler: o.profiler }),
};

const DEFAULT_NAMESPACE: Record<string, string> = {
  cs: 'SyntaxEngine', cpp: 'SyntaxEngine', ts: 'SyntaxEngine', js: 'SyntaxEngine',
  java: 'syntaxengine', go: 'syntaxengine', python: 'syntaxengine',
  dart: 'syntaxengine', rust: 'syntaxengine',
};

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

/** Reads options of the form --name value / --name=value / -n value. */
function parseOptions(args: string[]): Map<string, string | true> {
  const options = new Map<string, string | true>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg.startsWith('-')) continue;
    const eq = arg.indexOf('=');
    if (eq !== -1) {
      options.set(arg.slice(0, eq), arg.slice(eq + 1));
      continue;
    }
    const next = args[i + 1];
    if (next !== undefined && !next.startsWith('-')) {
      options.set(arg, next);
      i++;
    } else {
      options.set(arg, true);
    }
  }
  return options;
}

function option(options: Map<string, string | true>, ...names: string[]): string | undefined {
  for (const name of names) {
    const value = options.get(name);
    if (typeof value === 'string') return value;
  }
  return undefined;
}

function flag(options: Map<string, string | true>, ...names: string[]): boolean {
  return names.some(name => options.get(name) === true || typeof options.get(name) === 'string');
}

function positional(args: string[]): string[] {
  return args.filter(a => !a.startsWith('-'));
}

/**
 * Loads a grammar DSL file: it is evaluated like the workbench editor does,
 * with the DSL entry points in scope, and must end up defining `root`.
 */
function loadGrammar(file: string): SyntaxElement {
  if (!fs.existsSync(file)) fail(`grammar file not found: ${file}`);
  const code = fs.readFileSync(file, 'utf8');
  SyntaxElement.Reset();
  let root: SyntaxElement | null = null;
  try {
    root = eval(`(function(SyntaxElement, Sort, Token, DefaultLeadingTrivia, DefaultTrailingTrivia, LiteralMatch, Element, InlinedElement, Regex) {
${code}
      return typeof root !== 'undefined' ? root : null;
    })`)(SyntaxElement, Sort, Token, DefaultLeadingTrivia, DefaultTrailingTrivia, LiteralMatch, Element, InlinedElement, Regex);
  } catch (e: any) {
    fail(`grammar error: ${e?.message ?? e}`);
  }
  if (!root) fail('the grammar did not define a `root` element');
  root.autoInjectLoopBoundaries();
  return root;
}

/** Context object the reference engine expects for one parse. */
function newParseContext(): any {
  return {
    maxOffset: -1,
    maxError: null,
    expectedPaths: [],
    expectedRules: [],
    recoveredErrors: [],
    cacheHits: 0,
    cacheMisses: 0,
    profile: false,
  };
}

/** Stable text form of a red tree, used to compare two parses. */
function serializeNode(node: RedNode | null): string {
  if (!node) return 'null';
  const value = node.green.value;
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (const child of node.value as (RedNode | null)[]) {
      parts.push(child ? serializeNode(child) : 'null');
    }
    return `${node.type}[${node.width}](${parts.join(',')})`;
  }
  return `${node.type}[${node.width}]${JSON.stringify(value)}`;
}

function printTree(node: RedNode | null, indent: number = 0): void {
  if (!node) return;
  const pad = '  '.repeat(indent);
  const span = `[${node.start}, ${node.end})`;
  const value = node.green.value;
  const leaf = typeof value === 'string' ? ` ${JSON.stringify(value)}` : '';
  console.log(`${pad}${node.type} ${span}${leaf}`);
  for (const child of node.children) {
    printTree(child, indent + 1);
  }
}

function printErrors(result: any): number {
  let count = 0;
  if (result?.error) {
    count++;
    console.log(`error: ${result.error}`);
  }
  for (const e of result?.recoveredErrors ?? []) {
    count++;
    const recovered = typeof e.recoveredOffset === 'number' ? ` (recovered at ${e.recoveredOffset})` : '';
    console.log(`error at ${e.offset}: ${e.message}${recovered}`);
  }
  return count;
}

function cmdValidate(args: string[]): void {
  const [grammarFile] = positional(args);
  if (!grammarFile) fail('usage: syntax-engine validate <grammar>');
  const root = loadGrammar(grammarFile);
  const diagnostics = runGrammarDiagnostics(root);
  let errors = 0;
  for (const d of diagnostics) {
    if (d.type === 'error') errors++;
    console.log(`${d.type}  node: ${d.nodeName}\n      ${d.message}${d.suggestion ? `\n      ${d.suggestion}` : ''}`);
  }
  console.log(`${diagnostics.length} diagnostic(s), ${errors} error(s)`);
  if (errors > 0) process.exit(1);
}

function cmdGenerate(args: string[]): void {
  const options = parseOptions(args);
  const [grammarFile] = positional(args);
  const target = option(options, '--target', '-t');
  if (!grammarFile || !target) fail('usage: syntax-engine generate <grammar> --target <target>');
  const generate = TARGETS[target];
  if (!generate) fail(`unknown target '${target}' (expected one of: ${Object.keys(TARGETS).join(', ')})`);
  const root = loadGrammar(grammarFile);
  const namespace = option(options, '--namespace', '-n', '--package') ?? DEFAULT_NAMESPACE[target];
  const outDir = option(options, '--out', '-o') ?? path.join('generated', target);
  const files = generate(root, { namespace, profiler: flag(options, '--profiler') });
  for (const file of files) {
    const full = path.join(outDir, file.name);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, file.content);
    console.log(`${full} (${file.content.split('\n').length} lines)`);
  }
}

function cmdParse(args: string[]): void {
  const options = parseOptions(args);
  const [grammarFile, sourceFile] = positional(args);
  if (!grammarFile || !sourceFile) fail('usage: syntax-engine parse <grammar> <file>');
  const root = loadGrammar(grammarFile);
  const text = fs.readFileSync(sourceFile, 'utf8').replace(/\r\n/g, '\n');
  const parser = new IncrementalParser(new ParserOptions(IncrementalMode.Both));
  const result: any = parser.parse(root, text, newParseContext(), []);
  const errors = printErrors(result);
  if (!flag(options, '--errors-only')) {
    printTree(result?.ast ?? null);
  }
  console.log(`\nparsed ${result?.newOffset ?? 0}/${text.length} chars, ${errors} error(s)`);
  if (errors > 0 || (result?.newOffset ?? 0) < text.length) process.exit(1);
}

function cmdCheck(args: string[]): void {
  const [grammarFile, sourceFile] = positional(args);
  if (!grammarFile || !sourceFile) fail('usage: syntax-engine check <grammar> <file>');
  const root = loadGrammar(grammarFile);
  const original = fs.readFileSync(sourceFile, 'utf8').replace(/\r\n/g, '\n');

  // Deterministic edit script: insert, delete and replace at spread offsets.
  const editSpecs = [
    { at: (t: string) => Math.min(10, t.length), remove: () => 0, insert: ' ' },
    { at: (t: string) => Math.floor(t.length / 2), remove: (t: string, at: number) => (at < t.length ? 1 : 0), insert: '' },
    { at: (t: string) => Math.floor(t.length * 0.8), remove: (t: string, at: number) => (at < t.length ? 1 : 0), insert: 'x' },
  ];

  let failures = 0;
  for (const mode of [IncrementalMode.PackratMemo, IncrementalMode.Convergence, IncrementalMode.Both]) {
    let text = original;
    const parser = new IncrementalParser(new ParserOptions(mode));
    for (const spec of editSpecs) {
      const at = spec.at(text);
      const remove = spec.remove(text, at);
      const edit = { editOffset: at, removedLength: remove, insertedText: spec.insert };
      text = text.slice(0, at) + spec.insert + text.slice(at + remove);
      const incremental: any = parser.parse(root, text, newParseContext(), [edit]);
      const fresh: any = new IncrementalParser(new ParserOptions(IncrementalMode.None)).parse(root, text, newParseContext(), []);
      const inc = `${incremental?.newOffset}|${serializeNode(incremental?.ast ?? null)}`;
      const ref = `${fresh?.newOffset}|${serializeNode(fresh?.ast ?? null)}`;
      const label = `${IncrementalMode[mode]} edit@${at}`;
      if (inc === ref) {
        console.log(`ok   ${label}`);
      } else {
        failures++;
        console.log(`FAIL ${label}: incremental and fresh parses differ`);
        let i = 0;
        while (i < inc.length && i < ref.length && inc[i] === ref[i]) i++;
        console.log(`     at ${i}: ${JSON.stringify(inc.slice(i, i + 80))} vs ${JSON.stringify(ref.slice(i, i + 80))}`);
      }
    }
  }
  console.log(failures === 0 ? 'check: incremental matches fresh parses' : `check: ${failures} failure(s)`);
  if (failures > 0) process.exit(1);
}

function main(): void {
  const [command, ...rest] = process.argv.slice(2);
  if (!command || command === '--help' || command === '-h' || command === 'help') {
    console.log(USAGE);
    return;
  }
  switch (command) {
    case 'validate': return cmdValidate(rest);
    case 'generate': return cmdGenerate(rest);
    case 'parse': return cmdParse(rest);
    case 'check': return cmdCheck(rest);
    default: fail(`unknown command '${command}'\n\n${USAGE}`);
  }
}

main();

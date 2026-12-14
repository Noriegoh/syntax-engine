import { readFileSync, writeFileSync } from 'node:fs';
import {
  SyntaxElement, Sort, Token, DefaultLeadingTrivia, DefaultTrailingTrivia,
  LiteralMatch, Element, InlinedElement, Regex, RedNode
} from '../src/lib/syntax-element';

const [grammarPath, inputPath, outputPath] = process.argv.slice(2);
const code = readFileSync(grammarPath, 'utf8');
const input = readFileSync(inputPath, 'utf8');

SyntaxElement.Reset();
const evaluate = new Function(
  'SyntaxElement', 'Sort', 'Token', 'DefaultLeadingTrivia', 'DefaultTrailingTrivia',
  'LiteralMatch', 'Element', 'InlinedElement', 'Regex',
  `${code}\nreturn typeof root !== 'undefined' ? root : null;`
);
const root = evaluate(
  SyntaxElement, Sort, Token, DefaultLeadingTrivia, DefaultTrailingTrivia,
  LiteralMatch, Element, InlinedElement, Regex
);
if (!(root instanceof SyntaxElement)) throw new Error('no root');
root.autoInjectLoopBoundaries();

const ctx: any = { maxOffset: -1, maxError: null, expectedPaths: [], expectedRules: [], recoveredErrors: [] };
const started = performance.now();
const res: any = root.parse(input, 0, new Map(), ctx);
const duration = performance.now() - started;

const toPlain = (node: any): any => {
  if (!node || typeof node !== 'object') return node ?? null;
  if (Array.isArray(node)) return node.map(toPlain);
  const out: any = { type: node.type, start: node.start, end: node.end };
  const value = node.value;
  if (value !== undefined) out.value = toPlain(value);
  return out;
};

const red = res && res.ast ? new RedNode(res.ast, null, 0) : null;
const payload = {
  success: red !== null && !res.error,
  error: res && res.error ? res.error : null,
  newOffset: res ? res.newOffset : 0,
  recoveredErrors: (ctx.recoveredErrors || []).map((e: any) => ({
    message: e.message, offset: e.offset, recoveredOffset: e.recoveredOffset ?? null,
  })),
  ast: red ? toPlain(red) : null,
  durationMs: duration,
};
writeFileSync(outputPath, JSON.stringify(payload, null, 2));
console.log(`reference parse: success=${payload.success} recovered=${payload.recoveredErrors.length} duration=${duration.toFixed(2)}ms`);

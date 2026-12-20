/**
 * Tools the grammar-authoring assistant can call.
 *
 * They are plain functions over the workbench's current state (grammar, test
 * input): grammar diagnostics, a trial parse with its error diagnostics, the
 * editor contents, and the SKILL.md authoring guide. The model connects to
 * them through `assistant.ts`; nothing here touches the network.
 */
import { RedNode, SyntaxElement } from './syntax-element';
import { IncrementalParser, ParserOptions, IncrementalMode } from './spatial-index';
import { runGrammarDiagnostics } from './diagnostics';
import skillDoc from '../../docs/SKILL.md?raw';

export interface AssistantToolContext {
  getRoot: () => SyntaxElement | null;
  getGrammarCode: () => string;
  getTestInput: () => string;
  /** Replaces the grammar editor contents (the caller snapshots a checkpoint first). */
  applyGrammar: (source: string) => void;
}

export interface AssistantTool {
  name: string;
  description: string;
  parameters: {
    type: 'object';
    properties: Record<string, unknown>;
    required?: string[];
  };
  run: (args: Record<string, unknown>) => string;
}

/** Parses the test input with the current grammar (a fresh, non-incremental parse). */
function parseTestInput(root: SyntaxElement, text: string): any {
  const parser = new IncrementalParser(new ParserOptions(IncrementalMode.None));
  const ctx = {
    maxOffset: -1, maxError: null, expectedPaths: [], expectedRules: [],
    recoveredErrors: [], cacheHits: 0, cacheMisses: 0, profile: false,
  };
  return parser.parse(root, text.replace(/\r\n/g, '\n'), ctx, []);
}

/** Compact outline of the red tree, bounded in depth and lines. */
function outline(node: RedNode | null, depth = 0, maxDepth = 10, maxLines = 160): string[] {
  const lines: string[] = [];
  const walk = (n: RedNode | null, d: number) => {
    if (!n || lines.length >= maxLines) return;
    const value = typeof n.green.value === 'string' ? ` ${JSON.stringify(n.green.value)}` : '';
    lines.push(`${'  '.repeat(d)}${n.type} [${n.start}, ${n.end})${value}`);
    if (d >= maxDepth) {
      if (n.children.length > 0) lines.push(`${'  '.repeat(d + 1)}... ${n.children.length} child node(s)`);
      return;
    }
    for (const child of n.children) walk(child, d + 1);
  };
  walk(node, depth);
  if (lines.length >= maxLines) lines.push('  ... (truncated)');
  return lines;
}

function formatDiagnostics(root: SyntaxElement | null): string {
  if (!root) return 'No grammar is loaded (the grammar code has not compiled into a root element yet).';
  const diagnostics = runGrammarDiagnostics(root);
  if (diagnostics.length === 0) return 'The grammar has no diagnostics.';
  return diagnostics.map(d =>
    `[${d.type}] ${d.nodeName}: ${d.message}${d.suggestion ? `\n    Fix: ${d.suggestion}` : ''}`
  ).join('\n');
}

function formatParseErrors(result: any): string {
  const parts: string[] = [];
  if (!result) return 'The parse produced no result.';
  parts.push(`stopped at offset ${result.newOffset}`);
  if (result.error) parts.push(`fatal error: ${result.error}`);
  for (const e of result.recoveredErrors ?? []) {
    const recovered = typeof e.recoveredOffset === 'number' ? ` (recovered at ${e.recoveredOffset})` : '';
    parts.push(`error at ${e.offset}: ${e.message}${recovered}`);
  }
  if (parts.length === 1) parts.push('no errors');
  return parts.join('\n');
}

export function createAssistantTools(context: AssistantToolContext): AssistantTool[] {
  const requireRoot = (): SyntaxElement => {
    const root = context.getRoot();
    if (!root) throw new Error('No valid grammar is loaded, so the parser cannot run.');
    return root;
  };

  return [
    {
      name: 'get_grammar_source',
      description: 'Reads the grammar code currently in the workbench editor (the fluent DSL snippet that defines `root`).',
      parameters: { type: 'object', properties: {} },
      run: () => context.getGrammarCode() || '(the grammar editor is empty)',
    },
    {
      name: 'get_test_input',
      description: 'Reads the source text currently in the playground input editor (the text the grammar parses).',
      parameters: { type: 'object', properties: {} },
      run: () => context.getTestInput() || '(the test input is empty)',
    },
    {
      name: 'get_grammar_diagnostics',
      description: 'Runs the grammar analyzer and returns its diagnostics (errors, warnings, infos) with the node they concern and a suggested fix.',
      parameters: { type: 'object', properties: {} },
      run: () => formatDiagnostics(context.getRoot()),
    },
    {
      name: 'parse_test_input',
      parameters: { type: 'object', properties: {} },
      description: 'Parses the current test input with the current grammar and returns the outcome (stopped offset, errors) plus a compact outline of the resulting tree.',
      run: () => {
        const root = requireRoot();
        const result: any = parseTestInput(root, context.getTestInput());
        const tree = outline(result?.ast ?? null);
        return `${formatParseErrors(result)}\n\nTree outline:\n${tree.length ? tree.join('\n') : '(no tree)'}`;
      },
    },
    {
      name: 'get_error_diagnostics',
      description: 'Parses the current test input and returns only the error diagnostics (fatal error and recovered errors with their offsets), without the tree.',
      parameters: { type: 'object', properties: {} },
      run: () => {
        const root = requireRoot();
        return formatParseErrors(parseTestInput(root, context.getTestInput()));
      },
    },
    {
      name: 'set_grammar_source',
      description: 'Replaces the grammar code in the editor with the given complete source (the previous version is kept as a restore checkpoint). Always pass the FULL grammar, not a fragment, and explain the change afterwards.',
      parameters: {
        type: 'object',
        properties: {
          source: { type: 'string', description: 'The complete new grammar DSL code (it must define `root`).' },
        },
        required: ['source'],
      },
      run: (args) => {
        const source = args.source;
        if (typeof source !== 'string' || !source.trim()) throw new Error('set_grammar_source needs a non-empty `source` string.');
        if (!/\broot\b/.test(source)) throw new Error('The grammar must define `root`; write the complete grammar, not a fragment.');
        if (source === context.getGrammarCode()) return 'The grammar is unchanged (the source is identical to the editor contents).';
        context.applyGrammar(source);
        return `Grammar updated (${source.split('\n').length} lines). The editor recompiles it; a checkpoint of the previous version was saved.`;
      },
    },
    {
      name: 'read_skill',
      description: 'Returns the SKILL.md grammar-authoring guide: the SyntaxElement API (Token, LiteralMatch, loops, lists, scopes, As, ...) and idioms for this DSL.',
      parameters: { type: 'object', properties: {} },
      run: () => skillDoc,
    },
  ];
}

/**
 * C# GLR code generator.
 *
 * Emits a compact, table-driven LALR/GLR parser backed by CSR `int[]` arrays
 * (matching `packLrTable` in `lr-parser.ts`), enum-typed `NodeType` ids,
 * `ITextDocument` inputs, compiled DFAs (reusing `codegen-core.ts`), and the
 * `csharp-glr-core.txt` runtime template.
 */
import csharpGlrCoreTemplate from './csharp-glr-core.txt?raw';
import { SyntaxElement } from './syntax-element';
import { LrGrammar, Terminal, buildLrTable, packLrTable } from './lr-parser';
import { sanitize, escapeString, compileDFATransitions, hasLazyQuantifier } from './codegen-core';

function formatIntArray(arr: Int32Array | number[], perLine = 24): string {
  if (arr.length === 0) return 'Array.Empty<int>()';
  const lines: string[] = [];
  for (let i = 0; i < arr.length; i += perLine) {
    const chunk: number[] = [];
    for (let j = i; j < Math.min(arr.length, i + perLine); j++) {
      chunk.push(arr[j]);
    }
    lines.push('            ' + chunk.join(', '));
  }
  return `new int[]\n        {\n${lines.join(',\n')}\n        }`;
}

function formatBoolArray(arr: boolean[]): string {
  if (arr.length === 0) return 'Array.Empty<bool>()';
  return `new bool[] { ${arr.map(b => (b ? 'true' : 'false')).join(', ')} }`;
}

function formatStringArray(arr: string[]): string {
  if (arr.length === 0) return 'Array.Empty<string>()';
  return `new string[]\n        {\n${arr.map(s => `            "${escapeString(s)}"`).join(',\n')}\n        }`;
}

function isSpecificTerminal(t: Terminal): boolean {
  return t.key.startsWith('lit:') || t.key.startsWith('ci:') || t.key.startsWith('lm:');
}

function charRangeExpr(r: { start: number; end: number }): string {
  const start = Math.max(0, Math.min(0xFFFF, r.start));
  const end = Math.max(0, Math.min(0xFFFF, r.end));
  if (start > end) return '';
  if (start === end) return `c == ${start}`;
  return `(c >= ${start} && c <= ${end})`;
}

/**
 * Emits a zero-allocation C# DFA matcher returning `offset + matchLength`, or -1.
 * Reuses `compileDFATransitions` / `hasLazyQuantifier` from `codegen-core.ts`.
 */
function emitDfaMethod(methodName: string, regex: RegExp): string {
  const { acceptingStateIds, transitions } = compileDFATransitions(regex);
  const lazy = hasLazyQuantifier(regex);
  const acceptingCases = acceptingStateIds
    .map(id => lazy
      ? `                case ${id}: finalMatchLength = i; goto end_match;`
      : `                case ${id}: finalMatchLength = i; break;`)
    .join('\n');

  const transitionBlocks: string[] = [];
  for (const trans of transitions) {
    const conditions: string[] = [];
    for (const t of trans.targets) {
      if (t.isFallback) {
        const exclStr = t.excluded.map(charRangeExpr).filter(Boolean).join(' || ');
        const kw = conditions.length === 0 ? 'if' : 'else if';
        if (exclStr.length > 0) {
          conditions.push(`                    ${kw} (!(${exclStr})) { state = ${t.targetId}; break; }`);
        } else {
          conditions.push(`                    else { state = ${t.targetId}; break; }`);
        }
      } else {
        const rangeExprs = t.ranges.map(charRangeExpr).filter(Boolean);
        if (rangeExprs.length === 0) continue;
        const kw = conditions.length === 0 ? 'if' : 'else if';
        conditions.push(`                    ${kw} (${rangeExprs.join(' || ')}) { state = ${t.targetId}; break; }`);
      }
    }
    if (conditions.length > 0 && !conditions[conditions.length - 1].trimStart().startsWith('else {')) {
      conditions.push('                    else goto end_match;');
    } else if (conditions.length === 0) {
      conditions.push('                    goto end_match;');
    }
    transitionBlocks.push(`                case ${trans.dStateId}:\n${conditions.join('\n')}`);
  }

  return `
        private static int ${methodName}(ITextDocument text, int offset)
        {
            int textLength = text.Length;
            if (offset >= textLength) return -1;
            ReadOnlySpan<char> span = text.GetText(offset, textLength - offset).Span;
            int spanLength = span.Length;
            int state = 0;
            int finalMatchLength = -1;
            int i = 0;
            while (i < spanLength)
            {
                switch (state)
                {
${acceptingCases}
                }
                char c = span[i];
                switch (state)
                {
${transitionBlocks.join('\n')}
                    default: goto end_match;
                }
                i++;
            }
            switch (state)
            {
${acceptingCases}
            }
        end_match:
            return finalMatchLength != -1 ? offset + finalMatchLength : -1;
        }`;
}

function getOrCreateDfa(
  regex: RegExp,
  dfaMethods: string[],
  dfaCache: Map<string, string>,
): string {
  const key = `${regex.source}/${regex.flags}`;
  const existing = dfaCache.get(key);
  if (existing) return existing;
  const name = `MatchDfa_${dfaCache.size}`;
  dfaCache.set(key, name);
  dfaMethods.push(emitDfaMethod(name, regex));
  return name;
}

function emitPatternMatcher(
  pattern: any,
  dfaMethods: string[],
  dfaCache: Map<string, string>,
): string {
  if (pattern === undefined || pattern === null) return '-1';
  if (pattern.__isTokenMarker) return emitPatternMatcher(pattern.pattern, dfaMethods, dfaCache);
  if (typeof pattern === 'string') {
    return `MatchLiteral(text, offset, "${escapeString(pattern)}", false)`;
  }
  if (pattern instanceof RegExp) {
    const fn = getOrCreateDfa(pattern, dfaMethods, dfaCache);
    return `${fn}(text, offset)`;
  }
  if (pattern.__isLiteralExp || (typeof pattern === 'object' && 'literal' in pattern && 'pattern' in pattern)) {
    const lit = pattern.literal;
    const isCi = lit instanceof RegExp;
    const expected = isCi ? lit.source : String(lit);
    const pat = pattern.pattern instanceof RegExp ? pattern.pattern : new RegExp(String(pattern.pattern));
    const fn = getOrCreateDfa(pat, dfaMethods, dfaCache);
    return `MatchLiteralExp(${fn}(text, offset), text, offset, "${escapeString(expected)}", ${isCi ? 'true' : 'false'})`;
  }
  if (typeof pattern === 'object' && pattern.type) {
    switch (pattern.type) {
      case 'literal':
      case 'regex':
        return emitPatternMatcher(pattern.value, dfaMethods, dfaCache);
      case 'caseInsensitiveLiteral': {
        if (pattern.value instanceof RegExp) {
          return emitPatternMatcher(pattern.value, dfaMethods, dfaCache);
        }
        return `MatchLiteral(text, offset, "${escapeString(String(pattern.value ?? ''))}", true)`;
      }
      case 'literalMatch':
        return emitPatternMatcher(pattern.value, dfaMethods, dfaCache);
      case 'caseInsensitiveLiteralMatch': {
        const v = pattern.value;
        const expected = v?.literal instanceof RegExp ? v.literal.source : String(v?.literal ?? '');
        const pat = v?.pattern instanceof RegExp ? v.pattern : new RegExp(String(v?.pattern ?? expected));
        const fn = getOrCreateDfa(pat, dfaMethods, dfaCache);
        return `MatchLiteralExp(${fn}(text, offset), text, offset, "${escapeString(expected)}", true)`;
      }
      case 'eof':
        return 'offset == text.Length ? offset : -1';
      default:
        return '-1';
    }
  }
  return '-1';
}

function emitTriviaHelper(
  methodName: string,
  trivia: any,
  dfaMethods: string[],
  dfaCache: Map<string, string>,
): string {
  if (trivia === undefined || trivia === null) {
    return `        public int ${methodName}(ITextDocument text, int offset) => -1;`;
  }
  if (typeof trivia === 'string' || trivia instanceof RegExp) {
    const expr = emitPatternMatcher(trivia, dfaMethods, dfaCache);
    return `        public int ${methodName}(ITextDocument text, int offset) => ${expr};`;
  }
  if (trivia instanceof SyntaxElement) {
    const bodyLines: string[] = [];
    bodyLines.push('            int cur = offset;');
    for (const rule of trivia.rules) {
      if (rule.ignored) continue;
      if (rule.type === 'zeroOrMore' || rule.type === 'oneOrMore') {
        const alts = Array.isArray(rule.value) ? rule.value : [rule.value];
        bodyLines.push('            while (cur < text.Length)');
        bodyLines.push('            {');
        bodyLines.push('                int next = -1;');
        for (const alt of alts) {
          const expr = emitPatternMatcher(alt, dfaMethods, dfaCache);
          bodyLines.push(`                if (next <= cur) { int m = ${expr.replace(/\boffset\b/g, 'cur')}; if (m > cur) next = m; }`);
        }
        bodyLines.push('                if (next <= cur) break;');
        bodyLines.push('                cur = next;');
        bodyLines.push('            }');
      } else if (rule.type === 'optional') {
        const alts = Array.isArray(rule.value) ? rule.value : [rule.value];
        for (const alt of alts) {
          const expr = emitPatternMatcher(alt, dfaMethods, dfaCache);
          bodyLines.push(`            { int m = ${expr.replace(/\boffset\b/g, 'cur')}; if (m > cur) cur = m; }`);
        }
      } else {
        const expr = emitPatternMatcher(rule, dfaMethods, dfaCache);
        bodyLines.push(`            { int m = ${expr.replace(/\boffset\b/g, 'cur')}; if (m > cur) cur = m; else return -1; }`);
      }
    }
    bodyLines.push('            return cur > offset ? cur : -1;');
    return `        public int ${methodName}(ITextDocument text, int offset)\n        {\n${bodyLines.join('\n')}\n        }`;
  }
  return `        public int ${methodName}(ITextDocument text, int offset) => -1;`;
}

/** Minimal ITextDocument + StringTextDocument emitted only for standalone single-file GLR bundles. */
const STANDALONE_TEXT_DOCUMENT_SHIM = `
namespace SyntaxEngine.Core
{
    using System;

    public interface ITextDocument
    {
        int Length { get; }
        ReadOnlyMemory<char> GetText(int start, int length);
        char this[int index] { get; }
        int GetLineEnd(int offset);
        int GetLineEnding(int offset);
    }

    public sealed class StringTextDocument : ITextDocument
    {
        private readonly string _text;
        public StringTextDocument(string text) { _text = text ?? string.Empty; }
        public int Length => _text.Length;
        public char this[int index] => _text[index];
        public ReadOnlyMemory<char> GetText(int start, int length) => _text.AsMemory(start, length);
        public int GetLineEnd(int offset)
        {
            for (int i = offset; i < _text.Length; i++)
            {
                char c = _text[i];
                if (c == '\\r' || c == '\\n') return i;
            }
            return _text.Length;
        }
        public int GetLineEnding(int offset)
        {
            int end = GetLineEnd(offset);
            if (end < _text.Length && _text[end] == '\\r' && end + 1 < _text.Length && _text[end + 1] == '\\n') return end + 2;
            if (end < _text.Length) return end + 1;
            return end;
        }
    }
}
`;

export interface GlrCSharpOptions {
  /** Emit GlrGreenNode / GlrRedNode adapters implementing SyntaxEngine.Core (enables CSTQuery). */
  includeCoreBridge?: boolean;
  /** Omit the shared SyntaxEngine.Core.Glr runtime (when exported separately as SyntaxEngine.Core.Glr.cs). */
  omitCoreRuntime?: boolean;
}

/** Returns only the reusable C# GLR runtime core (for modular exports). */
export function generateGlrCoreCSharpCode(): string {
  return csharpGlrCoreTemplate;
}

/**
 * Generates a C# GLR parser (CSR int[] tables + NodeType enum + compiled DFAs +
 * ITextDocument API) from any SyntaxElement grammar root.
 */
export function generateGlrCSharp(
  rootElement: SyntaxElement,
  namespaceName: string = 'SyntaxEngine.Core.Glr',
  options: GlrCSharpOptions = {},
): string {
  const grammar = new LrGrammar(rootElement);
  const table = buildLrTable(grammar);
  const packed = packLrTable(grammar, table);
  const rootName = sanitize(rootElement.name);

  // Build deduplicated NodeType enum (human-readable names kept only in NodeTypeNames for Dump()).
  const nodeTypeIdByRaw = new Map<string, number>();
  const nodeTypeNames: string[] = [];
  const nodeTypeEnumMembers: string[] = [];
  const usedEnumNames = new Set<string>();
  const internNodeType = (rawName: string): number => {
    const existing = nodeTypeIdByRaw.get(rawName);
    if (existing !== undefined) return existing;
    const id = nodeTypeNames.length;
    nodeTypeIdByRaw.set(rawName, id);
    nodeTypeNames.push(rawName);
    let member = sanitize(rawName) || `Node_${id}`;
    if (/^[0-9]/.test(member)) member = `_${member}`;
    if (usedEnumNames.has(member)) member = `${member}_${id}`;
    usedEnumNames.add(member);
    nodeTypeEnumMembers.push(member);
    return id;
  };

  const nonterminalTypes = grammar.nonterminals.map(nt => internNodeType(nt.name));
  const prodKind: number[] = [];
  const prodNodeTypes: number[] = [];
  for (const nt of grammar.nonterminals) {
    for (const p of nt.productions) {
      prodKind.push(p.kind === 'list' ? 1 : p.kind === 'predicate' ? 2 : 0);
      prodNodeTypes.push(p.nodeType ? internNodeType(p.nodeType) : -1);
    }
  }

  // Terminal metadata arrays
  const maxTermId = [...grammar.terminals.values()].reduce((m, t) => Math.max(m, t.id), 0);
  const terminalNames = new Array<string>(maxTermId + 1).fill('');
  const terminalIsSpecific = new Array<boolean>(maxTermId + 1).fill(false);
  terminalNames[0] = '$';
  const sortedTerms = [...grammar.terminals.values()].sort((a, b) => a.id - b.id);
  for (const t of sortedTerms) {
    terminalNames[t.id] = t.name;
    terminalIsSpecific[t.id] = isSpecificTerminal(t);
  }

  const dfaMethods: string[] = [];
  const dfaCache = new Map<string, string>();
  const termCases: string[] = [];
  for (const t of sortedTerms) {
    const expr = emitPatternMatcher(t.pattern, dfaMethods, dfaCache);
    termCases.push(`                case ${t.id}: return ${expr};`);
  }

  const leadTriviaMethod = emitTriviaHelper('SkipLeadingTrivia', SyntaxElement.defaultLeadingTrivia, dfaMethods, dfaCache);
  const trailTriviaMethod = emitTriviaHelper('MatchTrailingTrivia', SyntaxElement.defaultTrailingTrivia, dfaMethods, dfaCache);

  const preamble = options.omitCoreRuntime
    ? 'using SyntaxEngine.Core;\nusing SyntaxEngine.Core.Glr;\n'
    : `${STANDALONE_TEXT_DOCUMENT_SHIM}\n${csharpGlrCoreTemplate}`;

  const enumBlock = nodeTypeEnumMembers
    .map((m, i) => `        ${m} = ${i}`)
    .join(',\n');

  return `${preamble}
namespace ${namespaceName}
{
    using System;
    using SyntaxEngine.Core;
    using SyntaxEngine.Core.Glr;

    public enum NodeType
    {
${enumBlock}
    }

    public sealed class ${rootName}GlrLexer : IGlrLexer
    {
        private static int MatchLiteral(ITextDocument text, int offset, string literal, bool ignoreCase)
        {
            int len = literal.Length;
            if (offset + len > text.Length) return -1;
            ReadOnlySpan<char> span = text.GetText(offset, len).Span;
            var cmp = ignoreCase ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal;
            return span.Equals(literal.AsSpan(), cmp) ? offset + len : -1;
        }

        private static int MatchLiteralExp(int end, ITextDocument text, int offset, string expected, bool ignoreCase)
        {
            if (end < 0) return -1;
            int len = end - offset;
            if (len != expected.Length) return -1;
            ReadOnlySpan<char> span = text.GetText(offset, len).Span;
            var cmp = ignoreCase ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal;
            return span.Equals(expected.AsSpan(), cmp) ? end : -1;
        }
${dfaMethods.join('\n')}

        public int MatchTerminal(int termId, ITextDocument text, int offset)
        {
            switch (termId)
            {
${termCases.join('\n')}
                default: return -1;
            }
        }

${leadTriviaMethod}

${trailTriviaMethod}
    }

    public static class ${rootName}Parser
    {
        public static readonly GlrPackedTable Table = new GlrPackedTable
        {
            StartNt = ${packed.startNt},
            StateCount = ${packed.stateCount},
            TerminalCount = ${packed.terminalCount},
            NonterminalCount = ${packed.nonterminalCount},
            ProductionCount = ${packed.productionCount},
            TerminalNames = ${formatStringArray(terminalNames)},
            TerminalIsSpecific = ${formatBoolArray(terminalIsSpecific)},
            NodeTypeNames = ${formatStringArray(nodeTypeNames)},
            NonterminalTypes = ${formatIntArray(nonterminalTypes)},
            NonterminalTransparent = ${formatBoolArray(grammar.nonterminals.map(nt => nt.transparent))},
            ProdIds = ${formatIntArray(packed.prodIds)},
            ProdLhs = ${formatIntArray(packed.prodLhs)},
            ProdRhsLen = ${formatIntArray(packed.prodRhsLen)},
            ProdKind = ${formatIntArray(prodKind)},
            ProdNodeTypes = ${formatIntArray(prodNodeTypes)},
            ActionRowOffsets = ${formatIntArray(packed.actionRowOffsets)},
            ActionTerminals = ${formatIntArray(packed.actionTerminals)},
            ActionEntryOffsets = ${formatIntArray(packed.actionEntryOffsets)},
            ActionOps = ${formatIntArray(packed.actionOps)},
            GotoRowOffsets = ${formatIntArray(packed.gotoRowOffsets)},
            GotoNts = ${formatIntArray(packed.gotoNts)},
            GotoStates = ${formatIntArray(packed.gotoStates)}
        };

        private static readonly ${rootName}GlrLexer Lexer = new ${rootName}GlrLexer();
        private static readonly GlrParser Engine = new GlrParser(Table, Lexer);

        public static GlrParseResult Parse(ITextDocument text, GlrReuseIndex reuse = null)
        {
            return Engine.Parse(text, reuse);
        }
    }
${options.includeCoreBridge ? `
    public sealed class GlrGreenNode : SyntaxEngine.Core.GreenNode
    {
        public string NodeTypeName { get; }
        public override object TypeObject => NodeTypeName;

        public GlrGreenNode(string nodeTypeName, object value, int ruleId, int width, SyntaxEngine.Core.NodeStructure structure)
            : base(value, ruleId, width, structure)
        {
            NodeTypeName = nodeTypeName;
        }

        public override SyntaxEngine.Core.GreenNode CreateWith(SyntaxEngine.Core.NodeStructure structure, object value, int width)
            => new GlrGreenNode(NodeTypeName, value, RuleId, width, structure);

        public override SyntaxEngine.Core.RedNode CreateRedNode(SyntaxEngine.Core.RedNode parent, int offset)
            => new GlrRedNode(this, parent, offset);
    }

    public sealed class GlrRedNode : SyntaxEngine.Core.RedNode
    {
        public GlrRedNode(SyntaxEngine.Core.GreenNode green, SyntaxEngine.Core.RedNode parent, int offset)
            : base(green, parent, offset) { }
    }

    public static class GlrNodeCoreExtensions
    {
        public static SyntaxEngine.Core.GreenNode ToGreenNode(this GlrNode node)
        {
            if (node == null) return null;
            if (node.Children.Length == 0)
            {
                return new GlrGreenNode(node.Type, node.Value ?? string.Empty, node.NtId >= 0 ? node.NtId : 0, node.Width, SyntaxEngine.Core.NodeStructure.Token);
            }
            var children = new System.Collections.Generic.List<SyntaxEngine.Core.GreenNode>(node.Children.Length);
            for (int i = 0; i < node.Children.Length; i++)
            {
                children.Add(node.Children[i].ToGreenNode());
            }
            return new GlrGreenNode(node.Type, children, node.NtId >= 0 ? node.NtId : 0, node.Width, SyntaxEngine.Core.NodeStructure.Node);
        }

        public static SyntaxEngine.Core.RedNode ToRedNode(this GlrNode node, int offset = 0)
        {
            var green = node.ToGreenNode();
            return green?.CreateRedNode(null, offset);
        }
    }
` : ''}}
`;
}

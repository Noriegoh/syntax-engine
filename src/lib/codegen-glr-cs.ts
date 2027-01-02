/**
 * C# GLR code generator.
 *
 * Emits a compact, table-driven LALR/GLR parser backed by CSR `int[]` arrays
 * (matching `packLrTable` in `lr-parser.ts`) and the small `csharp-glr-core.txt`
 * runtime template. Regex terminals are compiled with .NET `\G` anchored
 * matching (equivalent to JS sticky `/.../y`).
 */
import csharpGlrCoreTemplate from './csharp-glr-core.txt?raw';
import { SyntaxElement } from './syntax-element';
import { LrGrammar, Terminal, buildLrTable, packLrTable } from './lr-parser';
import { sanitize, escapeString } from './codegen-core';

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

function regexOptionsExpr(flags: string): string {
  const opts = ['RegexOptions.Compiled'];
  if (flags.includes('i')) opts.push('RegexOptions.IgnoreCase');
  if (flags.includes('m')) opts.push('RegexOptions.Multiline');
  if (flags.includes('s')) opts.push('RegexOptions.Singleline');
  return opts.join(' | ');
}

function emitAnchoredRegexField(name: string, re: RegExp): string {
  const anchored = `\\G(?:${re.source})`;
  return `        private static readonly Regex ${name} = new Regex("${escapeString(anchored)}", ${regexOptionsExpr(re.flags)});`;
}

function emitPatternMatcher(
  pattern: any,
  regexFields: string[],
  nextRegexId: () => number,
): string {
  if (pattern === undefined || pattern === null) return '-1';
  if (pattern.__isTokenMarker) return emitPatternMatcher(pattern.pattern, regexFields, nextRegexId);
  if (typeof pattern === 'string') {
    const lit = escapeString(pattern);
    const len = pattern.length;
    return `offset + ${len} <= text.Length && string.CompareOrdinal(text, offset, "${lit}", 0, ${len}) == 0 ? offset + ${len} : -1`;
  }
  if (pattern instanceof RegExp) {
    const fieldName = `_re${nextRegexId()}`;
    regexFields.push(emitAnchoredRegexField(fieldName, pattern));
    return `MatchRegex(${fieldName}, text, offset)`;
  }
  if (pattern.__isLiteralExp || (typeof pattern === 'object' && 'literal' in pattern && 'pattern' in pattern)) {
    const lit = pattern.literal;
    const isCi = lit instanceof RegExp;
    const expected = isCi ? lit.source : String(lit);
    const pat = pattern.pattern instanceof RegExp ? pattern.pattern : new RegExp(String(pattern.pattern));
    const fieldName = `_re${nextRegexId()}`;
    regexFields.push(emitAnchoredRegexField(fieldName, pat));
    return `MatchLiteralExp(${fieldName}, "${escapeString(expected)}", ${isCi ? 'true' : 'false'}, text, offset)`;
  }
  if (typeof pattern === 'object' && pattern.type) {
    switch (pattern.type) {
      case 'literal':
      case 'regex':
        return emitPatternMatcher(pattern.value, regexFields, nextRegexId);
      case 'caseInsensitiveLiteral': {
        if (pattern.value instanceof RegExp) {
          return emitPatternMatcher(pattern.value, regexFields, nextRegexId);
        }
        const s = String(pattern.value ?? '');
        const len = s.length;
        return `offset + ${len} <= text.Length && string.Compare(text, offset, "${escapeString(s)}", 0, ${len}, StringComparison.OrdinalIgnoreCase) == 0 ? offset + ${len} : -1`;
      }
      case 'literalMatch':
        return emitPatternMatcher(pattern.value, regexFields, nextRegexId);
      case 'caseInsensitiveLiteralMatch': {
        const v = pattern.value;
        const expected = v?.literal instanceof RegExp ? v.literal.source : String(v?.literal ?? '');
        const pat = v?.pattern instanceof RegExp ? v.pattern : new RegExp(String(v?.pattern ?? expected));
        const fieldName = `_re${nextRegexId()}`;
        regexFields.push(emitAnchoredRegexField(fieldName, pat));
        return `MatchLiteralExp(${fieldName}, "${escapeString(expected)}", true, text, offset)`;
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
  regexFields: string[],
  nextRegexId: () => number,
): string {
  if (trivia === undefined || trivia === null) {
    return `        public int ${methodName}(string text, int offset) => -1;`;
  }
  if (typeof trivia === 'string' || trivia instanceof RegExp) {
    const expr = emitPatternMatcher(trivia, regexFields, nextRegexId);
    return `        public int ${methodName}(string text, int offset) => ${expr};`;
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
          const expr = emitPatternMatcher(alt, regexFields, nextRegexId);
          bodyLines.push(`                if (next <= cur) { int m = ${expr.replace(/\boffset\b/g, 'cur')}; if (m > cur) next = m; }`);
        }
        bodyLines.push('                if (next <= cur) break;');
        bodyLines.push('                cur = next;');
        bodyLines.push('            }');
      } else if (rule.type === 'optional') {
        const alts = Array.isArray(rule.value) ? rule.value : [rule.value];
        for (const alt of alts) {
          const expr = emitPatternMatcher(alt, regexFields, nextRegexId);
          bodyLines.push(`            { int m = ${expr.replace(/\boffset\b/g, 'cur')}; if (m > cur) cur = m; }`);
        }
      } else {
        const expr = emitPatternMatcher(rule, regexFields, nextRegexId);
        bodyLines.push(`            { int m = ${expr.replace(/\boffset\b/g, 'cur')}; if (m > cur) cur = m; else return -1; }`);
      }
    }
    bodyLines.push('            return cur > offset ? cur : -1;');
    return `        public int ${methodName}(string text, int offset)\n        {\n${bodyLines.join('\n')}\n        }`;
  }
  return `        public int ${methodName}(string text, int offset) => -1;`;
}

export interface GlrCSharpOptions {
  /** Emit GlrGreenNode / GlrRedNode adapters implementing SyntaxEngine.Core (enables CSTQuery). */
  includeCoreBridge?: boolean;
  /** Omit the shared SyntaxEngine.Glr runtime (when exported separately as SyntaxEngine.Glr.Core.cs). */
  omitCoreRuntime?: boolean;
}

/** Returns only the reusable C# GLR runtime core (for modular exports). */
export function generateGlrCoreCSharpCode(): string {
  return csharpGlrCoreTemplate;
}

/**
 * Generates a self-contained C# GLR parser file (runtime + CSR int[] tables +
 * \G-anchored lexer) from any SyntaxElement grammar root.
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

  // Build metadata arrays aligned with packed indices
  const maxTermId = [...grammar.terminals.values()].reduce((m, t) => Math.max(m, t.id), 0);
  const terminalNames = new Array<string>(maxTermId + 1).fill('');
  const terminalIsSpecific = new Array<boolean>(maxTermId + 1).fill(false);
  terminalNames[0] = '$';
  const sortedTerms = [...grammar.terminals.values()].sort((a, b) => a.id - b.id);
  for (const t of sortedTerms) {
    terminalNames[t.id] = t.name;
    terminalIsSpecific[t.id] = isSpecificTerminal(t);
  }

  const ntNames = grammar.nonterminals.map(nt => nt.name);
  const ntTransparent = grammar.nonterminals.map(nt => nt.transparent);

  const prodKind: number[] = [];
  const prodNodeType: string[] = [];
  for (const nt of grammar.nonterminals) {
    for (const p of nt.productions) {
      prodKind.push(p.kind === 'list' ? 1 : p.kind === 'predicate' ? 2 : 0);
      prodNodeType.push(p.nodeType ?? '');
    }
  }

  let regexCounter = 0;
  const nextRegexId = () => regexCounter++;
  const regexFields: string[] = [];
  const termCases: string[] = [];
  for (const t of sortedTerms) {
    const expr = emitPatternMatcher(t.pattern, regexFields, nextRegexId);
    termCases.push(`                case ${t.id}: return ${expr};`);
  }

  const leadTriviaMethod = emitTriviaHelper('SkipLeadingTrivia', SyntaxElement.defaultLeadingTrivia, regexFields, nextRegexId);
  const trailTriviaMethod = emitTriviaHelper('MatchTrailingTrivia', SyntaxElement.defaultTrailingTrivia, regexFields, nextRegexId);

  return `${options.omitCoreRuntime ? 'using SyntaxEngine.Core.Glr;\n' : csharpGlrCoreTemplate}
namespace ${namespaceName}
{
    using System;
    using System.Text.RegularExpressions;

    public sealed class ${rootName}GlrLexer : IGlrLexer
    {
${regexFields.join('\n')}

        private static int MatchRegex(Regex regex, string text, int offset)
        {
            if (offset > text.Length) return -1;
            var m = regex.Match(text, offset);
            return m.Success ? offset + m.Length : -1;
        }

        private static int MatchLiteralExp(Regex regex, string expected, bool ignoreCase, string text, int offset)
        {
            if (offset > text.Length) return -1;
            var m = regex.Match(text, offset);
            if (!m.Success) return -1;
            var cmp = ignoreCase ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal;
            return string.Equals(m.Value, expected, cmp) ? offset + m.Length : -1;
        }

        public int MatchTerminal(int termId, string text, int offset)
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
            NonterminalNames = ${formatStringArray(ntNames)},
            NonterminalTransparent = ${formatBoolArray(ntTransparent)},
            ProdIds = ${formatIntArray(packed.prodIds)},
            ProdLhs = ${formatIntArray(packed.prodLhs)},
            ProdRhsLen = ${formatIntArray(packed.prodRhsLen)},
            ProdKind = ${formatIntArray(prodKind)},
            ProdNodeType = ${formatStringArray(prodNodeType)},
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

        public static GlrParseResult Parse(string text, GlrReuseIndex reuse = null)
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

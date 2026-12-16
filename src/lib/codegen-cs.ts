import { SyntaxElement, unwrapToken, NamedRegExp } from './syntax-element';
import csharpCoreTemplate from './csharp-core.txt?raw';
import { 
  sanitize, 
  compileDFA, 
  formatChar, 
  escapeString, 
  collectElements,
  collectEnumMembers,
  BaseCodeGenerator,
  compileDFATransitions,
  getRegexGeneratedId,
  hasLazyQuantifier
} from './codegen-core';
import { isSimpleCaseInsensitiveRegex } from './utils';

let specIdCounter = 0;
const nextSpecId = () => ++specIdCounter;

export let currentRuleTokenNames: { ruleId: number; tokenName: string }[] = [];

function getCSharpPrimitiveType(primitiveType: string): string {
  switch (primitiveType) {
    case 'Integer': return 'int';
    case 'Float': return 'float';
    case 'Literal': return 'string';
    case 'Text': return 'string';
    case 'Byte': return 'byte';
    case 'SByte': return 'sbyte';
    case 'Int16': return 'short';
    case 'UInt16': return 'ushort';
    case 'Int32': return 'int';
    case 'UInt32': return 'uint';
    case 'Int64': return 'long';
    case 'UInt64': return 'ulong';
    case 'Single': return 'float';
    case 'Double': return 'double';
    case 'Boolean': return 'bool';
    default: return 'string';
  }
}

function generatePropertiesStrForGroups(
  propertyGroups: Map<string, { type: string, isList: boolean, ruleId: number, primitiveType?: string }>,
  elName: string
): string {
  return Array.from(propertyGroups.entries()).map(([label, mapping]) => {
     const capLabel = label.charAt(0).toUpperCase() + label.slice(1);
     if (mapping.isList) {
         return `        public List<${mapping.type}> ${label} => Children.OfType<${mapping.type}>().ToList();
         public ${elName}Node With${capLabel}(List<${mapping.type}> newChildren)
         {
             return this;
         }`;
     } else {
         if (mapping.primitiveType) {
             const primitiveCSharpType = getCSharpPrimitiveType(mapping.primitiveType);
             return `        public ${mapping.type} ${label} => Children.OfType<${mapping.type}>().FirstOrDefault();
         public ${elName}Node With${capLabel}(${primitiveCSharpType} value)
         {
             var oldChild = this.${label}?.Green;
             var newGreen = Green.ReplaceChild(oldChild, SyntaxGreenNode.From${mapping.primitiveType}(value, oldChild?.RuleId ?? ${mapping.ruleId}));
             return new ${elName}Node(newGreen, Parent, Offset);
         }`;
         } else {
             return `        public ${mapping.type} ${label} => Children.OfType<${mapping.type}>().FirstOrDefault();
         public ${elName}Node With${capLabel}(${mapping.type} newNode)
         {
             var oldChild = this.${label}?.Green;
             var newGreen = Green.ReplaceChild(oldChild, newNode?.Green);
             return new ${elName}Node(newGreen, Parent, Offset);
         }`;
         }
     }
  }).join("\n\n");
}


export function generateDFACSharpMethod(methodName: string, regex: RegExp, ruleId: number, type: 'Rule' | 'Spec'): string {
  const patternStr = regex.source;
  
  try {
    const { acceptingStateIds, transitions } = compileDFATransitions(regex);
    // Lazy patterns must stop at the first accepting position: a DFA naturally
    // finds the longest match, which would make /A[\s\S]*?B/ swallow to the
    // last B while the TS engine (a backtracking regex) stops at the first.
    const lazy = hasLazyQuantifier(regex);
    const acceptingCases = acceptingStateIds
      .map(id => lazy ? `                case ${id}: finalMatchLength = i; goto end_match;` : `                case ${id}: finalMatchLength = i; break;`)
      .join('\n');
    const acceptingStatesCases = acceptingCases;
    
    const transitionCasesList: string[] = [];
    // `c` is a char (16-bit), so code points above the BMP can never match.
    const charRangeExpr = (r: { start: number; end: number }): string | null => {
      if (r.start > 0xFFFF) return null;
      const end = Math.min(r.end, 0xFFFF);
      return r.start === end
        ? `c == ${formatChar(r.start)}`
        : `(c >= ${formatChar(r.start)} && c <= ${formatChar(end)})`;
    };
    for (const trans of transitions) {
      const conditions: string[] = [];
      for (const t of trans.targets) {
        if (t.isFallback) {
          const exclStr = t.excluded.map(charRangeExpr).filter(Boolean).join(' || ');
          if (exclStr.length > 0) {
            // Guarded fallback: still cheap, but never accepts excluded chars.
            const ifKeyword = conditions.length === 0 ? 'if' : 'else if';
            conditions.push(`                    ${ifKeyword} (!(${exclStr})) { state = ${t.targetId}; break; } // Guarded fallback`);
          } else {
            conditions.push(`                    else { state = ${t.targetId}; break; } // Fallback transition`);
          }
        } else {
          const rangeExprs = t.ranges.map(charRangeExpr).filter(Boolean);
          if (rangeExprs.length === 0) continue;
          const condStr = rangeExprs.join(' || ');
          const ifKeyword = conditions.length === 0 ? 'if' : 'else if';
          conditions.push(`                    ${ifKeyword} (${condStr}) { state = ${t.targetId}; break; }`);
        }
      }
      
      if (conditions.length > 0) {
        const lastCond = conditions[conditions.length - 1];
        if (!lastCond.includes('// Fallback transition')) {
          conditions.push(`                    else goto end_match;`);
        }
      } else {
        conditions.push(`                    goto end_match;`);
      }
      
      transitionCasesList.push(`            case ${trans.dStateId}:
${conditions.join('\n')}
`);
    }
    const transitionsCases = transitionCasesList.join('\n');
    
    return `
        [MethodImpl(MethodImplOptions.AggressiveInlining)]
        private bool ${methodName}(ITextDocument text, int offset, out string matchedValue)
        {
            matchedValue = string.Empty;
            int textLength = text.Length;
            if (offset >= textLength) return false;
            ReadOnlyMemory<char> mem = text.GetText(offset, textLength - offset);
            ReadOnlySpan<char> span = mem.Span;
            int spanLength = span.Length;
            int state = 0;
            int finalMatchLength = -1;
            int i = 0;
            while (i < spanLength)
            {
                switch (state)
                {
${acceptingStatesCases}
                }
                char c = span[i];
                switch (state)
                {
${transitionsCases}
                    default:goto end_match;
                }
                i++;
            }
            switch (state)
            {
${acceptingStatesCases}
            }
        end_match:
            if (finalMatchLength != -1)
            {
                matchedValue = span.Slice(0, finalMatchLength).ToString();
                return true;
            }
            return false;
        }
`;
  } catch (err: any) {
    console.warn(`DFA compiler fallback for /${patternStr}/:`, err);
    const errMsg = err?.message || String(err);
    const errStackComment = err?.stack ? err.stack.split('\n').map((l: string) => `        // ${l}`).join('\n') : `        // No stack trace available`;
    const escapedErrMsg = escapeString(errMsg);
    return `
        // Regular Expression Fallback
        // DFA Compilation Failed: ${errMsg.replace(/\ng/, ' ')}
${errStackComment}
        #warning "DFA compilation failed for ${methodName} (Pattern: /${escapeRegex(regex)}/): ${escapedErrMsg}"
        private static readonly Regex Regex_Obj_${methodName} = new Regex(@"^${escapeRegex(regex)}", RegexOptions.Compiled);
        [MethodImpl(MethodImplOptions.AggressiveInlining)]
        private bool ${methodName}(ITextDocument text, int offset, out string matchedValue)
        {
            matchedValue = string.Empty;
            if (offset >= text.Length) return false;
            ReadOnlyMemory<char> mem = text.GetText(offset, text.Length - offset);
            string slice = mem.ToString();
            var match = Regex_Obj_${methodName}.Match(slice);
            if (match.Success && match.Index == 0)
            {
                matchedValue = match.Value;
                return true;
            }
            return false;
        }
`;
  }
}

/**
 * Escapes regex pattern for C# verbatims.
 */
function escapeRegex(pattern: RegExp): string {
  return pattern.source.replace(/"/g, '""');
}
/**
 * Formats a speculative match in C# for nested rules like Choice, Optional, ZeroOrMore.
 */
function compileSpeculativeMatch(
  pattern: any,
  ruleId: number,
  varId: number,
  childElements: Set<string>,
  dfaMethodName?: string,
  getOrCreateDfaMethod?: (p: RegExp, type: 'Rule' | 'Spec', fallbackRuleId: number) => string,
  getDfaId?: (p: RegExp) => number
): { code: string; matchedName: string; parsedNodeName: string; newOffsetName: string; maxDepName: string } {
  const mVar = `matched_${varId}`;
  const astVar = `parsedNode_${varId}`;
  const offsetVar = `newOffset_${varId}`;
  let code = "";
  if (pattern && typeof pattern === 'object' && '__isTokenMarker' in pattern) {
    const innerPattern = pattern.pattern;
    const tokenName = pattern.name;
    if (tokenName && ruleId) {
      currentRuleTokenNames.push({ ruleId, tokenName });
    }
    const innerSpecId = nextSpecId();
    const innerSpec = compileSpeculativeMatch(innerPattern, ruleId, innerSpecId, childElements, dfaMethodName, getOrCreateDfaMethod, getDfaId);

    let leadCode = "";
    let leadSpec: any = null;
    if (SyntaxElement.defaultLeadingTrivia) {
      const leadId = nextSpecId();
      let leadDfaName;
      if (SyntaxElement.defaultLeadingTrivia instanceof RegExp) {
         leadDfaName = getOrCreateDfaMethod ? getOrCreateDfaMethod(SyntaxElement.defaultLeadingTrivia, 'Spec', ruleId) : undefined;
      }
      leadSpec = compileSpeculativeMatch(SyntaxElement.defaultLeadingTrivia, ruleId, leadId, childElements, leadDfaName, getOrCreateDfaMethod, getDfaId);
      leadCode = `
        ${leadSpec.code.trim()}
        if (${leadSpec.matchedName}) {
           currentOffset = ${leadSpec.newOffsetName};
        }
      `;
    }

    let trailCode = "";
    let trailSpec: any = null;
    if (SyntaxElement.defaultTrailingTrivia) {
      const trailId = nextSpecId();
      let trailDfaName;
      if (SyntaxElement.defaultTrailingTrivia instanceof RegExp) {
         trailDfaName = getOrCreateDfaMethod ? getOrCreateDfaMethod(SyntaxElement.defaultTrailingTrivia, 'Spec', ruleId) : undefined;
      }
      trailSpec = compileSpeculativeMatch(SyntaxElement.defaultTrailingTrivia, ruleId, trailId, childElements, trailDfaName, getOrCreateDfaMethod, getDfaId);
      trailCode = `
        ${trailSpec.code.trim()}
        if (${trailSpec.matchedName}) {
           currentOffset = ${trailSpec.newOffsetName};
        }
      `;
    }

    let astCode = `GreenNode ${astVar} = ${innerSpec.parsedNodeName};`;
    let astReassign = "";
    if ((leadSpec || trailSpec) && innerPattern instanceof SyntaxElement) {
      // The lead/trail trivia were consumed by this wrapper, so their nodes must be
      // kept in the tree; dropping them leaves a parent width larger than its children.
      // Zero-width trivia are skipped - the direct parse path does not record them either.
      const elName = sanitize(innerPattern.name);
      const parts: string[] = [];
      const conditions: string[] = [];
      if (leadSpec) {
        const cond = `(${leadSpec.matchedName} && ${leadSpec.parsedNodeName} != null && ${leadSpec.parsedNodeName}.Width > 0)`;
        conditions.push(cond);
        parts.push(`(${cond} ? ${leadSpec.parsedNodeName} : null)`);
      }
      parts.push(innerSpec.parsedNodeName);
      if (trailSpec) {
        const cond = `(${trailSpec.matchedName} && ${trailSpec.parsedNodeName} != null && ${trailSpec.parsedNodeName}.Width > 0)`;
        conditions.push(cond);
        parts.push(`(${cond} ? ${trailSpec.parsedNodeName} : null)`);
      }
      astReassign = `if (${conditions.join(" || ")}) { ${astVar} = SyntaxGreenNode.Create(NodeType.${elName}, NodeStructure.Node, new List<GreenNode> { ${parts.join(", ")} }, ${ruleId}, ${offsetVar} - startOffset_${varId}); }`;
    }
    code = `
      int startOffset_${varId} = currentOffset;
      ${leadCode}
      int savedOffsetBefInner_${varId} = currentOffset;
      ${innerSpec.code.trim()}
      bool ${mVar} = ${innerSpec.matchedName};
      int ${offsetVar} = ${innerSpec.newOffsetName};
      ${astCode}
      if (${mVar}) {
          currentOffset = ${offsetVar};
          ${trailCode}
          ${offsetVar} = currentOffset;
          ${astReassign}
          currentOffset = startOffset_${varId};
      } else {
          currentOffset = startOffset_${varId};
      }
      int maxDep_${varId} = ${innerSpec.maxDepName};
    `;
    return { code, matchedName: mVar, parsedNodeName: astVar, newOffsetName: offsetVar, maxDepName: `maxDep_${varId}` };
  }

  if (pattern instanceof RegExp) {
    if (isSimpleCaseInsensitiveRegex(pattern)) {
      const esc = escapeString(pattern.source);
      code = `
                        bool ${mVar} = ParserExtensions.SpeculativeMatchLiteral(text, SyntaxGreenNode.CreateTerminal, ${ruleId}, "${esc}", ${pattern.source.length}, true, currentOffset, ref localMaxOffset, ctx, out GreenNode ${astVar}, out int ${offsetVar});`;
    } else {
      const fnName = dfaMethodName || (getOrCreateDfaMethod ? getOrCreateDfaMethod(pattern, 'Spec', ruleId) : `MatchDFA_Spec_${ruleId}`);
      const dfaId = getDfaId ? getDfaId(pattern) : 0;
      code = `
                        bool ${mVar} = ParserExtensions.SpeculativeMatchDfa(text, SyntaxGreenNode.CreateTerminal, ${ruleId}, ${dfaId}, ${fnName}, currentOffset, ref localMaxOffset, ctx, out GreenNode ${astVar}, out int ${offsetVar});`;
    }
  } else if (pattern != null && typeof pattern === 'object' && 'literal' in pattern && 'pattern' in pattern) {
    const fnName = dfaMethodName || (getOrCreateDfaMethod ? getOrCreateDfaMethod(pattern.pattern, 'Spec', ruleId) : `MatchDFA_Spec_${ruleId}`);
    const targetLiteral = escapeString(pattern.literal);
    const dfaId = getDfaId ? getDfaId(pattern.pattern) : 0;
    code = `
                        bool ${mVar} = ParserExtensions.SpeculativeMatchDfaStrict(text, SyntaxGreenNode.CreateTerminal, ${ruleId}, ${dfaId}, ${fnName}, "${targetLiteral}", false, currentOffset, ref localMaxOffset, ctx, out GreenNode ${astVar}, out int ${offsetVar});`;
  } else if (typeof pattern === 'string') {
    const esc = escapeString(pattern);
    if (pattern.length === 1) {
      const charLit = esc === "\\\\" ? "\\\\" : esc.replace(/'/g, "\\'");
      code = `
                        bool ${mVar} = ParserExtensions.SpeculativeMatchCharacter(text, SyntaxGreenNode.CreateTerminal, ${ruleId}, '${charLit}', "${esc}", false, currentOffset, ref localMaxOffset, ctx, out GreenNode ${astVar}, out int ${offsetVar});`;
    } else {
      code = `
                        bool ${mVar} = ParserExtensions.SpeculativeMatchLiteral(text, SyntaxGreenNode.CreateTerminal, ${ruleId}, "${esc}", ${pattern.length}, false, currentOffset, ref localMaxOffset, ctx, out GreenNode ${astVar}, out int ${offsetVar});`;
    }
  } else {
    // SyntaxElement
    const cname = sanitize(pattern.name);
    childElements.add(cname);
    code = `
                        bool ${mVar} = ParserExtensions.SpeculativeParseElement(text, SyntaxGreenNode.CreateTerminal, ${ruleId}, Parse${cname}, memo, currentOffset, ref localMaxOffset, ctx, out GreenNode ${astVar}, out int ${offsetVar});`;
  }
  return { code, matchedName: mVar, parsedNodeName: astVar, newOffsetName: offsetVar, maxDepName: "localMaxOffset" };
}

/**
 * Generates a helper SyntaxFactory class for manual, elegant AST construction.
 */
function generateSyntaxFactory(visibleElements: SyntaxElement[]): string {
  let factoryMethods: string[] = [];

  const csharpKeywords = new Set([
    "abstract", "as", "base", "bool", "break", "byte", "case", "catch", "char", "checked",
    "class", "const", "continue", "decimal", "default", "delegate", "do", "double", "else",
    "enum", "event", "explicit", "extern", "false", "finally", "fixed", "float", "for",
    "foreach", "goto", "if", "implicit", "in", "int", "interface", "internal", "is", "lock",
    "long", "namespace", "new", "null", "object", "operator", "out", "override", "params",
    "private", "protected", "public", "readonly", "ref", "return", "sbyte", "sealed",
    "short", "sizeof", "stackalloc", "static", "string", "struct", "switch", "this", "throw",
    "true", "try", "typeof", "uint", "ulong", "unchecked", "unsafe", "ushort", "using", "virtual",
    "void", "volatile", "while"
  ]);

  for (const el of visibleElements) {
    const elName = sanitize(el.name);
    
    // We analyze the rules of el to extract signature parameters
    const paramsList: { name: string; type: string; decl: string; rule: any }[] = [];
    const usedNames = new Set<string>();

    for (const rule of el.rules) {
      if (rule.ignored) continue;

      // Determine parameter details if this rule is a parameter
      const isParam = (
        rule.type === 'element' ||
        rule.type === 'optional' ||
        rule.type === 'choice' ||
        rule.type === 'zeroOrMore' ||
        rule.type === 'oneOrMore' ||
        rule.type === 'separatedBy' ||
        rule.type === 'regex' ||
        ((rule.type === 'literalMatch' || rule.type === 'caseInsensitiveLiteralMatch') && rule.label)
      );

      if (!isParam) continue;

      // Resolve parameter name
      let baseName = "";
      if (rule.label) {
        baseName = rule.label;
      } else if (rule.type === 'separatedBy' && rule.value && rule.value.item instanceof SyntaxElement) {
        baseName = sanitize(rule.value.item.name);
      } else if (rule.value instanceof SyntaxElement) {
        baseName = sanitize(rule.value.name);
      } else {
        baseName = `param_${rule.id}`;
      }

      // camelCase and sanitize
      let paramName = baseName.charAt(0).toLowerCase() + baseName.slice(1);
      if (csharpKeywords.has(paramName)) {
        paramName = "@" + paramName;
      }

      // Handle name collisions inside signature
      const rawParamName = paramName.startsWith("@") ? paramName.slice(1) : paramName;
      let checkName = rawParamName;
      let counter = 1;
      while (usedNames.has(checkName)) {
        checkName = rawParamName + counter;
        counter++;
      }
      usedNames.add(checkName);
      paramName = paramName.startsWith("@") ? "@" + checkName : checkName;

      // Resolve C# Type
      let csharpType = "RedNode";
      let isList = false;

      if (rule.type === 'zeroOrMore' || rule.type === 'oneOrMore' || rule.type === 'separatedBy') {
        isList = true;
        const leafValue = rule.type === 'separatedBy' ? (rule.value ? rule.value.item : null) : rule.value;
        if (leafValue instanceof SyntaxElement) {
          csharpType = sanitize(leafValue.name) + "Node";
        } else if (Array.isArray(leafValue)) {
          const elNames = leafValue.filter((v: any) => v instanceof SyntaxElement).map((v: any) => sanitize(v.name) + "Node");
          if (elNames.length > 0) {
            const uniqueNames = Array.from(new Set(elNames));
            if (uniqueNames.length === 1) {
              csharpType = uniqueNames[0];
            }
          }
        }
      } else {
        if (rule.primitiveType) {
          csharpType = getCSharpPrimitiveType(rule.primitiveType);
        } else if (rule.type === 'element' || rule.type === 'optional' || rule.type === 'assert') {
          const leafValue = rule.type === 'assert' ? rule.value : rule.value;
          if (leafValue instanceof SyntaxElement) {
            csharpType = sanitize(leafValue.name) + "Node";
          }
        }
      }

      // If it's a regex rule or literalMatch with a label and no primitiveType, make it a string parameter
      if ((rule.type === 'regex' || rule.type === 'literalMatch' || rule.type === 'caseInsensitiveLiteralMatch') && !rule.primitiveType) {
        csharpType = "string";
      }

      // Generate declaration with defaults
      let decl = "";
      if (isList) {
        decl = `List<${csharpType}> ${paramName} = null`;
      } else if (rule.type === 'optional' || rule.type === 'choice') {
        decl = `${csharpType} ${paramName} = null`;
      } else if (csharpType === "string" || csharpType === "RedNode" || csharpType.endsWith("Node")) {
        decl = `${csharpType} ${paramName} = null`;
      } else {
        decl = `${csharpType} ${paramName}`;
      }

      paramsList.push({ name: paramName, type: csharpType, decl, rule });
    }

    // Now, build factory method body
    const sigStr = paramsList.map(p => p.decl).join(", ");
    
    let bodyStatements: string[] = [];
    const capacityTerms: string[] = [];
    for (const rule of el.rules) {
      if (rule.ignored) continue;

      if (rule.type === 'literal' || rule.type === 'caseInsensitiveLiteral' || rule.type === 'literalMatch' || rule.type === 'caseInsensitiveLiteralMatch') {
        capacityTerms.push("1");
      } else {
        const param = paramsList.find(p => p.rule === rule);
        if (param) {
          const paramName = param.name;
          const csharpType = param.type;
          if (rule.type === 'zeroOrMore' || rule.type === 'oneOrMore') {
            capacityTerms.push(`(${paramName} != null ? ${paramName}.Count : 0)`);
          } else if (rule.type === 'separatedBy') {
            capacityTerms.push(`(${paramName} != null ? ${paramName}.Count * 2 : 0)`);
          } else {
            capacityTerms.push("1");
          }
        }
      }
    }
    const capacityExpr = capacityTerms.join(" + ") || "0";
    bodyStatements.push(`            var children = new List<GreenNode>(${capacityExpr});`);

    // We step through ALL rules in order to construct the Green children array correctly
    for (const rule of el.rules) {
      if (rule.ignored) continue;

      if (rule.type === 'literal') {
        const esc = escapeString(rule.value);
        bodyStatements.push(`            children.Add(SyntaxGreenNode.Create(NodeType.None, NodeStructure.Literal, "${esc}", ${rule.id}, ${rule.value.length}));`);
      } else if (rule.type === 'caseInsensitiveLiteral') {
        const esc = escapeString(rule.value.source);
        bodyStatements.push(`            children.Add(SyntaxGreenNode.Create(NodeType.None, NodeStructure.Literal, "${esc}", ${rule.id}, ${rule.value.source.length}));`);
      } else if (rule.type === 'literalMatch' || rule.type === 'caseInsensitiveLiteralMatch') {
        const esc = escapeString(rule.value.literal);
        bodyStatements.push(`            children.Add(SyntaxGreenNode.Create(NodeType.None, NodeStructure.Literal, "${esc}", ${rule.id}, ${rule.value.literal.length}));`);
      } else {
        // This rule is a parameter. Look up parameter from paramsList
        const param = paramsList.find(p => p.rule === rule);
        if (param) {
          const paramName = param.name;
          if (rule.type === 'zeroOrMore' || rule.type === 'oneOrMore') {
            bodyStatements.push(`            if (${paramName} != null)`);
            bodyStatements.push(`            {`);
            bodyStatements.push(`                foreach (var item in ${paramName})`);
            bodyStatements.push(`                {`);
            bodyStatements.push(`                    if (item != null) children.Add(item.Green);`);
            bodyStatements.push(`                }`);
            bodyStatements.push(`            }`);
          } else if (rule.type === 'separatedBy') {
            let separatorChar = ",";
            if (rule.value && rule.value.separator) {
              if (rule.value.separator instanceof SyntaxElement) {
                const literalRule = rule.value.separator.rules.find((r: any) => r.type === 'literal');
                if (literalRule) separatorChar = literalRule.value;
              } else if (typeof rule.value.separator === 'string') {
                separatorChar = rule.value.separator;
              }
            }
            bodyStatements.push(`            if (${paramName} != null)`);
            bodyStatements.push(`            {`);
            bodyStatements.push(`                for (int i = 0; i < ${paramName}.Count; i++)`);
            bodyStatements.push(`                {`);
            bodyStatements.push(`                    if (i > 0)`);
            bodyStatements.push(`                    {`);
            bodyStatements.push(`                        children.Add(SyntaxGreenNode.Create(NodeType.None, NodeStructure.Literal, "${escapeString(separatorChar)}", ${rule.id}, ${separatorChar.length}));`);
            bodyStatements.push(`                    }`);
            bodyStatements.push(`                    if (${paramName}[i] != null) children.Add(${paramName}[i].Green);`);
            bodyStatements.push(`                }`);
            bodyStatements.push(`            }`);
          } else if (rule.primitiveType) {
            bodyStatements.push(`            children.Add(SyntaxGreenNode.From${rule.primitiveType}(${paramName}, ${rule.id}));`);
          } else if (rule.type === 'regex' && !rule.primitiveType) {
            bodyStatements.push(`            children.Add(SyntaxGreenNode.FromText(${paramName}, ${rule.id}));`);
          } else {
            bodyStatements.push(`            children.Add(${paramName}?.Green);`);
          }
        }
      }
    }

    bodyStatements.push("            int totalWidth = children.Sum(c => c?.Width ?? 0);");
    bodyStatements.push(`            var parentGreen = SyntaxGreenNode.Create(NodeType.${elName}, NodeStructure.Node, children, 0, totalWidth);`);
    bodyStatements.push(`            return new ${elName}Node(parentGreen, null, 0);`);

    factoryMethods.push(`        public static ${elName}Node ${elName}(${sigStr})
        {
${bodyStatements.join("\n")}
        }`);
  }

  return `    public static class SyntaxFactory
    {
${factoryMethods.join("\n\n")}
    }`;
}

/**
 * Generates base NodeVisitor and NodeRewriter classes.
 */
function generateNodeVisitorAndRewriter(visibleElements: SyntaxElement[], rootName: string): string {
  const visitorMethods: string[] = [];
  const rewriterMethods: string[] = [];

  for (const el of visibleElements) {
    const elName = sanitize(el.name);
    visitorMethods.push(`        public virtual void Visit${elName}(${elName}Node node)
        {
            VisitDefault(node);
        }`);
    rewriterMethods.push(`        public virtual SyntaxRedNode Visit${elName}(${elName}Node node)
        {
            return VisitDefault(node);
        }`);
  }

  return `    public class SyntaxVisitor
    {
        public virtual void Visit(RedNode node)
        {
            if (node is SyntaxRedNode syntaxNode) syntaxNode.Accept(this);
        }

        public virtual void VisitDefault(SyntaxRedNode node)
        {
            foreach (var child in node.Children)
            {
                Visit(child);
            }
        }

${visitorMethods.join("\n\n")}
    }

    public class SyntaxRewriter
    {
        public virtual SyntaxRedNode Visit(RedNode node)
        {
            if (node is SyntaxRedNode syntaxNode) return syntaxNode.Accept(this);
            return null;
        }

        public virtual SyntaxRedNode VisitDefault(SyntaxRedNode node)
        {
            bool anyChanged = false;
            var newChildren = new List<GreenNode>();
            
            var greenList = node.Green.Value as List<GreenNode>;
            if (greenList != null)
            {
                int redIndex = 0;
                foreach (var gChild in greenList)
                {
                    if (gChild == null)
                    {
                        newChildren.Add(null);
                    }
                    else
                    {
                        var redChild = node.Children[redIndex];
                        var rewrittenChild = Visit(redChild);
                        if (rewrittenChild != redChild)
                        {
                            anyChanged = true;
                        }
                        newChildren.Add(rewrittenChild?.Green);
                        redIndex++;
                    }
                }
            }

            if (anyChanged)
            {
                int totalWidth = newChildren.Sum(c => c?.Width ?? 0);
                var newGreen = SyntaxGreenNode.Create(${rootName}Parser.GetNodeType(node.Green), node.Green.Structure, newChildren, node.RuleId, totalWidth);
                return (SyntaxRedNode)newGreen.CreateRedNode(null, 0);
            }
            return node;
        }

${rewriterMethods.join("\n\n")}
    }`;
}

/**
 * Generates the strongly-typed AST node class structures.
 */
export function generateStronglyTypedNodeClasses(rootElement: SyntaxElement, namespaceName: string = "SyntaxEngine"): string {
  const elements = collectElements(rootElement);
  const rootName = sanitize(rootElement.name);
  
  // 1. Generate Enums for elements marked with MapToEnum
  let enumsCode = "";
  for (const el of elements) {
    if (el.isEnumTarget && el.enumName) {
      // Shared with the diagnostics pass so every target derives members the
      // same way. No implicit sentinel: a grammar that wants None declares it.
      const enumValues = Array.from(new Set(
        collectEnumMembers(el).map(m => m.member).filter(m => m && m !== "_")
      ));
      const memberLines = enumValues.map(v => `        ${v}`).join(",\n");
      enumsCode += `    public enum ${el.enumName}\n    {\n${memberLines}${memberLines ? "\n" : ""}    }\n\n`;
    }
  }

  const visibleElements = elements.filter(el => !el.isHiddenElement);

  return `using System;
using System.Collections.Generic;
using System.Linq;
using SyntaxEngine.Core;

namespace ${namespaceName}
{
${enumsCode}${visibleElements.map(el => {
    const elName = sanitize(el.name);
    
    let propertiesStr = "";
    
    // Explicit field binding workflow (Method 2)
    const propertyGroups: Map<string, { type: string, isList: boolean, ruleId: number, primitiveType?: string }> = new Map();
    
    let hasExplicitBindings = false;
    for (const rule of el.rules) {
      if (rule.label && !rule.ignored) {
        hasExplicitBindings = true;
        let csharpType = "RedNode";
        let isList = false;
        
        // Determine type based on rule content
        if (rule.type === 'zeroOrMore' || rule.type === 'oneOrMore' || rule.type === 'separatedBy') {
          isList = true;
          const leafValue = rule.type === 'separatedBy' ? rule.value.item : rule.value;
          if (leafValue instanceof SyntaxElement) {
            csharpType = sanitize(leafValue.name) + "Node";
          } else if (Array.isArray(leafValue)) {
            const elNames = leafValue.filter(v => v instanceof SyntaxElement).map(v => sanitize(v.name) + "Node");
            if (elNames.length > 0) {
              const uniqueNames = Array.from(new Set(elNames));
              if (uniqueNames.length === 1) {
                csharpType = uniqueNames[0];
              } else {
                csharpType = "RedNode";
              }
            } else {
              csharpType = "RedNode";
            }
          }
        } else if (rule.type === 'element' || rule.type === 'optional' || rule.type === 'assert') {
          const leafValue = rule.type === 'assert' ? rule.value : rule.value;
          if (leafValue instanceof SyntaxElement) {
            csharpType = sanitize(leafValue.name) + "Node";
          }
        } else if (rule.type === 'choice') {
          csharpType = "RedNode"; // General fallback
        }
        
        propertyGroups.set(rule.label, { type: csharpType, isList, ruleId: rule.id, primitiveType: rule.primitiveType });
      }
    }
    
    if (hasExplicitBindings) {
      propertiesStr = generatePropertiesStrForGroups(propertyGroups, elName);
    } else {
      // Fallback: the old behavior for elements without explicit bindings
      const childrenNodeTypes = new Set<string>();
      for (const rule of el.rules) {
        if (rule.ignored) continue;
        
        if (rule.type === 'element' && rule.value instanceof SyntaxElement) {
          if (!rule.value.isHiddenElement) {
            childrenNodeTypes.add(sanitize(rule.value.name));
          }
        } else if (rule.type === 'choice') {
          for (const child of rule.value) {
            if (child instanceof SyntaxElement) {
              if (!child.isHiddenElement) {
                childrenNodeTypes.add(sanitize(child.name));
              }
            }
          }
        } else if (
          rule.type === 'optional' ||
          rule.type === 'leadingTrivia' ||
          rule.type === 'trailingTrivia' ||
          rule.type === 'zeroOrMore' ||
          rule.type === 'oneOrMore'
        ) {
          if (rule.value instanceof SyntaxElement) {
            if (!rule.value.isHiddenElement) {
              childrenNodeTypes.add(sanitize(rule.value.name));
            }
          } else if (Array.isArray(rule.value)) {
            for (const sub of rule.value) {
              if (sub instanceof SyntaxElement) {
                if (!sub.isHiddenElement) {
                  childrenNodeTypes.add(sanitize(sub.name));
                }
              }
            }
          }
        } else if (rule.type === 'separatedBy' && rule.value) {
          if (rule.value.item instanceof SyntaxElement) {
            if (!rule.value.item.isHiddenElement) {
              childrenNodeTypes.add(sanitize(rule.value.item.name));
            }
          }
          if (rule.value.separator instanceof SyntaxElement) {
            if (!rule.value.separator.isHiddenElement) {
              childrenNodeTypes.add(sanitize(rule.value.separator.name));
            }
          }
        }
      }
      propertiesStr = Array.from(childrenNodeTypes).map(childName => `        public ${childName}Node ${childName} => FindChild<${childName}Node>();\n        public List<${childName}Node> All_${childName} => FindChildren<${childName}Node>();`).join("\n\n");
    }

    // Enum helper logic inside the class
    let enumHelper = "";
    if (el.isEnumTarget && el.enumName) {
       enumHelper = `\n        private ${el.enumName}? _kindCache = null;\n        public ${el.enumName} Kind\n        {\n            get\n            {\n                if (_kindCache.HasValue) return _kindCache.Value;\n                string val = this.Value;\n                ${el.enumName} result;\n                // Unmatched values fall back to default (the first member).\n                Enum.TryParse(val, true, out result);\n                _kindCache = result;\n                return result;\n            }\n        }\n`;
    }

    return `    public class ${elName}Node : SyntaxRedNode
    {
        public ${elName}Node(GreenNode green, RedNode parent, int offset) : base(green, parent, offset)
        {
        }
${propertiesStr}${enumHelper}
        public override void Accept(SyntaxVisitor visitor) => visitor.Visit${elName}(this);
        public override SyntaxRedNode Accept(SyntaxRewriter rewriter) => rewriter.Visit${elName}(this);
    }`;
  }).join("\n\n")}

${generateSyntaxFactory(visibleElements)}

${generateNodeVisitorAndRewriter(visibleElements, rootName)}
}
`;
}
export class CSharpCodeGenerator extends BaseCodeGenerator {
  private namespaceName: string;

  constructor(rootElement: SyntaxElement, namespaceName: string = "SyntaxEngine") {
    super(rootElement);
    this.namespaceName = namespaceName;
  }

  public generate(): string {
    const coreCode = generateCoreCSharpCode("SyntaxEngine.Core");
    const parserCode = generateParserAndNodeCSharpCode(this.rootElement, this.namespaceName);
    const astCode = generateStronglyTypedNodeClasses(this.rootElement, this.namespaceName);

    // Strip usings from parserCode and astCode
    const cleanParser = parserCode
      .replace(/using [a-zA-Z.]+;\s*/g, '')
      .replace(new RegExp(`namespace\\s+${this.namespaceName}\\s*\\{`), '')
      .trim()
      .replace(/\s*\}\s*$/, ''); // remove namespace ending bracket

    const cleanNode = astCode
      .replace(/using [a-zA-Z.]+;\s*/g, '')
      .replace(new RegExp(`namespace\\s+${this.namespaceName}\\s*\\{`), '')
      .trim()
      .replace(/\s*\}\s*$/, ''); // remove namespace ending bracket

    // C# requires every using before any namespace member, so emit one
    // deduplicated block at the top instead of a second block between namespaces.
    const coreUsings = coreCode.match(/^using .+;$/gm) || [];
    const extraUsings = ['using System.Text.RegularExpressions;', 'using SyntaxEngine.Core;'];
    const allUsings = Array.from(new Set([...coreUsings, ...extraUsings]));
    const coreWithoutUsings = coreCode.replace(/^using .+;\s*$/gm, '');

    return `${allUsings.join("\n")}

${coreWithoutUsings}

namespace ${this.namespaceName}
{
    #region Specific Grammar Parser and Red Nodes
${cleanParser}

${cleanNode}
    #endregion
}`;
  }
}

/**
 * Generates the complete, self-contained C# code string in Allman style.
 */
export function generateFullCSharp(rootElement: SyntaxElement, namespaceName: string = "SyntaxEngine"): string {
  const generator = new CSharpCodeGenerator(rootElement, namespaceName);
  return generator.generate();
}
/**
 * Custom file export interface representing independent C# compiler files.
 */
export interface GeneratedFile {
  name: string;
  content: string;
}
/**
 * Generates custom separate file splits so that core classes can stay un-duplicated
 * and strongly-typed nodes can reside in their own folders or single consolidated file.
 */
export function generateModularCSharp(
  rootElement: SyntaxElement,
  options: {
    namespace?: string;
  } = {}
): GeneratedFile[] {
  const ns = options.namespace || "SyntaxEngine";
  const rootName = sanitize(rootElement.name);
  const files: GeneratedFile[] = [];
  // 1. Core classes file
  files.push({
    name: "SyntaxEngine.Core.cs",
    content: generateCoreCSharpCode("SyntaxEngine.Core")
  });
  // 2. Parser specific file combined with strongly-typed AST nodes
  const parserCode = generateParserAndNodeCSharpCode(rootElement, ns);
  const astCode = generateStronglyTypedNodeClasses(rootElement, ns);

  const cleanNode = astCode
    .replace(/using [a-zA-Z.]+;\s*/g, '')
    .replace(new RegExp(`namespace\\s+${ns}\\s*\\{\\s*`), '')
    .replace(/\s*\}\s*$/, '');

  const lastBracketIndex = parserCode.lastIndexOf('}');
  const prefix = parserCode.substring(0, lastBracketIndex);
  const suffix = parserCode.substring(lastBracketIndex);

  const combinedParserContent = `${prefix}
    #region Strongly Typed AST Classes
${cleanNode.trim()}
    #endregion
${suffix}`;

  files.push({
    name: `${rootName}Parser.cs`,
    content: combinedParserContent
  });
  return files;
}
/**
 * Generates core classes independently definitions for modular use.
 */
export function generateCoreCSharpCode(namespaceName: string = "SyntaxEngine.Core"): string {
  return csharpCoreTemplate
    .replace('__NAMESPACE_NAME__', "SyntaxEngine.Core");
}
/**
 * Generates the specific Parser and and supporting AST Node structure.
 */
export function generateParserAndNodeCSharpCode(rootElement: SyntaxElement, namespaceName: string = "SyntaxEngine"): string {
  currentRuleTokenNames = [];
  const elements = collectElements(rootElement);
  let uniqueIdCounter = 1;
  elements.forEach(el => {
    el.rules.forEach(rule => {
      rule.uniqueId = uniqueIdCounter++;
    });
  });
  const rootName = sanitize(rootElement.name);
  const regexFields: string[] = [];
  const speculativeRegexes: string[] = [];

  const rules = elements.flatMap(el => el.rules);
  const nextSiblingsMap = new Map<number, Set<number>>();
  const loopRulesSet = new Set<number>();
  const ruleIdMappingEntries: string[] = [];
  const ruleExpectationEntries: string[] = [];

  elements.forEach(el => {
    el.rules.forEach((rule, idx) => {
      const uId = rule.uniqueId ?? rule.id;
      ruleIdMappingEntries.push(`            { ${uId}, ${rule.id} }`);

      // 1. Next siblings
      const sibs = (rule.nextSiblingRules && rule.nextSiblingRules.length > 0) ? rule.nextSiblingRules : el.rules.slice(idx + 1);
      const sibIds = sibs.filter(r => r && r.type !== 'leadingTrivia' && r.type !== 'trailingTrivia').map(r => r.uniqueId ?? r.id);
      if (sibIds.length > 0) {
        if (!nextSiblingsMap.has(uId)) {
          nextSiblingsMap.set(uId, new Set<number>());
        }
        const sibSet = nextSiblingsMap.get(uId)!;
        sibIds.forEach(id => sibSet.add(id));
      }

      // 2. Loop rules
      const isLoop = rule.type === 'oneOrMore' || rule.type === 'zeroOrMore' || rule.type === 'separatedBy';
      if (isLoop) {
        loopRulesSet.add(uId);
      }

      // 3. Expected rule descriptions, mirroring recordRulesExpectations in the TS engine
      const descriptions: string[] = [];
      if (rule.type === 'choice' && Array.isArray(rule.value)) {
        for (const pat of rule.value) descriptions.push(SyntaxElement.getPatternDescription(pat));
      } else if (rule.type === 'separatedBy' && rule.value) {
        if (rule.value.item) descriptions.push(SyntaxElement.getPatternDescription(rule.value.item));
        if (rule.value.separator) descriptions.push(SyntaxElement.getPatternDescription(rule.value.separator));
      } else if (rule.value !== undefined && rule.value !== null) {
        descriptions.push(SyntaxElement.getPatternDescription(rule.value));
      }
      const templates = descriptions.map(d =>
        `new ExpectedRule { RuleId = ${rule.id}, Description = "${escapeString(d)}", ElementName = "${escapeString(el.name)}" }`
      );
      ruleExpectationEntries.push(`            { ${uId}, new ExpectedRule[] { ${templates.join(", ")} } }`);
    });
  });

  const ruleNextSiblingsMapping = Array.from(nextSiblingsMap.entries()).map(([uId, sibSet]) => {
    const sortedSibIds = Array.from(sibSet);
    return `            { ${uId}, new int[] { ${sortedSibIds.join(', ')} } }`;
  }).join(",\n");

  const ruleIsLoopList = Array.from(loopRulesSet).map(uId => `            ${uId}`).join(",\n");

  const ruleIdMapping = ruleIdMappingEntries.join(",\n");
  const ruleExpectationsMapping = ruleExpectationEntries.join(",\n");

  function getRecoveryErrorExpr(rule: any, defaultMsgExpr: string): string {
    if (rule.customErrorMessage) {
      return `"${escapeString(rule.customErrorMessage)}"`;
    }
    if (rule.type === 'regex' || rule.type === 'caseInsensitiveLiteral') {
      const pat = rule.value;
      if (pat && typeof pat === 'object') {
        if ('overrideName' in pat && typeof pat.overrideName === 'string') {
          return `"${escapeString(`Expected ${pat.overrideName}`)}"`;
        }
        return `"${escapeString(`Expected match for pattern: ${pat.source}`)}"`;
      }
    }
    return defaultMsgExpr;
  }

  function getNodeTypeExpr(varName: string)
  {
    return `${rootName}.GetNodeType(${varName})`;
  }

  function getIsValidNodeExpr(varName: string): string {
    return `(${varName}.Width > 0 || ${varName}.Structure == NodeStructure.Eof)`;
  }

  function getAddNodeIfValidCode(varName: string, listName: string = 'results'): string {
    return `if (${varName} != null && ${getIsValidNodeExpr(varName)}) ${listName}.Add(${varName});`;
  }

  function getRemoveErrorsExpr(baseErrorsVar: string, countExpr?: string): string {
    const count = countExpr ?? `ctx.RecoveredErrors.Count - ${baseErrorsVar}`;
    return `ctx.RecoveredErrors.RemoveRange(${baseErrorsVar}, ${count});`;
  }

  function getTryRecoverExpr(rule: any, expectedMsgExpr: string, startOffsetExpr: string = 'currentOffset'): string {
    const ruleId = rule.id;
    const uniqueId = rule.uniqueId ?? rule.id;
    return `if (!ParserExtensions.TryRecover(text, this, SyntaxGreenNode.CreateTerminal, ${startOffsetExpr}, ${ruleId}, ${uniqueId}, ${getRecoveryErrorExpr(rule, expectedMsgExpr)}, ref localMaxOffset, results, lastStructuralResultsCount, ref currentOffset, ref panicked, hasCommitted || isRoot, ctx, out var failRes))
                        return failRes;`;
  }

  function getRuleComment(rule: any): string {
    const ruleId = rule.id;
    const uniqueId = rule.uniqueId ?? rule.id;
    let desc = '';
    switch (rule.type) {
      case 'literal': {
        const esc = escapeString(rule.value);
        desc = `Literal Rule: "${esc}"`;
        break;
      }
      case 'literalMatch': {
        const targetLiteral = escapeString(rule.value.literal);
        desc = `LiteralMatch Rule: "${targetLiteral}" /${rule.value.pattern.source}/`;
        break;
      }
      case 'caseInsensitiveLiteralMatch': {
        const targetLiteral = escapeString(rule.value.literal);
        desc = `CaseInsensitiveLiteralMatch Rule: "${targetLiteral}" /${rule.value.pattern.source}/`;
        break;
      }
      case 'caseInsensitiveLiteral': {
        const esc = escapeString(rule.value.source);
        desc = `Case-Insensitive Literal Rule: "${esc}"`;
        break;
      }
      case 'regex': {
        desc = `Regex Rule: ${rule.value.source}`;
        break;
      }
      case 'element': {
        desc = `Element Rule: ${rule.value.name}`;
        break;
      }
      case 'choice': {
        desc = `Choice Rule`;
        break;
      }
      case 'optional':
      case 'leadingTrivia':
      case 'trailingTrivia': {
        const isArray = Array.isArray(rule.value);
        if (!isArray) {
          desc = `Optional Rule`;
        } else {
          desc = `Optional List Rule`;
        }
        break;
      }
      case 'zeroOrMore': {
        desc = `Zero Or More Rule`;
        break;
      }
      case 'oneOrMore': {
        desc = `One Or More Rule`;
        break;
      }
      case 'not': {
        desc = `Not Lookahead Rule:`;
        break;
      }
      case 'assert': {
        desc = `Assert Lookahead Rule`;
        break;
      }
      case 'separatedBy': {
        desc = `Separated By List Rule`;
        break;
      }
      case 'eof': {
        desc = `EOF Rule`;
        break;
      }
      default: {
        desc = `Rule`;
        break;
      }
    }
    return `// ${desc} (id: ${ruleId}), (uniqueId: ${uniqueId})`;
  }
  
  const patternToDfaMethodName = new Map<string, string>();
  const patternToDfaId = new Map<string, number>();
  let dfaCount = 0;
  function getDfaId(p: RegExp): number {
    const key = `${p.source}///${p.flags}`;
    if (!patternToDfaId.has(key)) {
      patternToDfaId.set(key, dfaCount++);
    }
    return patternToDfaId.get(key)!;
  }
  // Pre-scan all RegExps to group by pattern key and assign beautiful shared names
  const patternToRuleIds = new Map<string, { regex: RegExp; types: Set<'Rule' | 'Spec'>; ruleIds: Set<number>; overrideName?: string }>();
  function registerPattern(p: RegExp, ruleId: number, type: 'Rule' | 'Spec') {
    const key = `${p.source}///${p.flags}`;
    let match = patternToRuleIds.get(key);
    if (!match) {
      match = { regex: p, types: new Set(), ruleIds: new Set() };
      patternToRuleIds.set(key, match);
    }
    match.types.add(type);
    match.ruleIds.add(ruleId);
    
    let overrideName: string | undefined;
    if (p instanceof NamedRegExp) {
      overrideName = p.overrideName;
    } else if (p && (p as any).overrideName) {
      overrideName = (p as any).overrideName;
    }
    if (overrideName && !match.overrideName) {
      match.overrideName = overrideName;
    }
  }

  function scanPattern(pattern: any, ruleId: number, type: 'Rule' | 'Spec') {
    if (!pattern) return;
    if (pattern instanceof RegExp) {
      if (!isSimpleCaseInsensitiveRegex(pattern)) {
        registerPattern(pattern, ruleId, type);
      }
    } else if (typeof pattern === 'object') {
      if ('__isTokenMarker' in pattern) {
        scanPattern(pattern.pattern, ruleId, type);
      } else if ('literal' in pattern && 'pattern' in pattern) {
        scanPattern(pattern.pattern, ruleId, type);
      } else if (Array.isArray(pattern)) {
        for (const p of pattern) {
          scanPattern(p, ruleId, type);
        }
      } else if ('item' in pattern || 'separator' in pattern) {
        scanPattern(pattern.item, ruleId, type);
        scanPattern(pattern.separator, ruleId, type);
      }
    }
  }

  // Scan default trivia RegExp patterns
  if (SyntaxElement.defaultLeadingTrivia instanceof RegExp) {
    scanPattern(SyntaxElement.defaultLeadingTrivia, 0, 'Spec');
  }
  if (SyntaxElement.defaultTrailingTrivia instanceof RegExp) {
    scanPattern(SyntaxElement.defaultTrailingTrivia, 0, 'Spec');
  }

  // Scan all elements and their rules to find regexes recursively
  for (const el of elements) {
    for (const rule of el.rules) {
      const ruleId = rule.id;
      if (rule.tokenName) {
        currentRuleTokenNames.push({ ruleId, tokenName: rule.tokenName });
      }
      if (rule.type === 'regex') {
        scanPattern(rule.value, ruleId, 'Rule');
      } else if (rule.type === 'literalMatch' || rule.type === 'caseInsensitiveLiteralMatch') {
        scanPattern(rule.value.pattern, ruleId, 'Rule');
      } else {
        scanPattern(rule.value, ruleId, 'Spec');
      }
    }
  }
  // Generate names and C# code for each unique pattern
  for (const [key, match] of patternToRuleIds.entries()) {
    let name: string;
    if (match.overrideName) {
      name = `MatchDFA_${sanitize(match.overrideName)}`;
    } else {
      name = `MatchDFA_${getRegexGeneratedId(match.regex)}`;
    }
    patternToDfaMethodName.set(key, name);
    const fallbackRuleId = Array.from(match.ruleIds)[0] || 0;
    const primaryType = match.types.has('Rule') ? 'Rule' : 'Spec';
    const dfaMethod = generateDFACSharpMethod(name, match.regex, fallbackRuleId, primaryType);
    if (match.types.has('Rule')) {
      regexFields.push(dfaMethod);
    } else {
      speculativeRegexes.push(dfaMethod);
    }
  }
  function getOrCreateDfaMethod(p: RegExp, type: 'Rule' | 'Spec', fallbackRuleId: number): string {
    const key = `${p.source}///${p.flags}`;
    const name = patternToDfaMethodName.get(key);
    return name || `MatchDFA_${type}_${fallbackRuleId}`;
  }

  // ---- Keyword dispatch (mirrors SyntaxElement.keywordCandidates) ----------
  const keywordTrieFields = new Map<string, string>();
  /** Emits (once) the trie field for a choice/loop rule and returns the mask
   *  declaration for one sweep, or null when the rule has no literal-led alts. */
  function buildKeywordDispatch(rule: any, armedExpr: string): { decl: string; maskVar: string } | null {
    const data = SyntaxElement.describeKeywordDispatch(rule);
    if (!data || data.literals.length === 0) return null;
    const alternativeCount = Array.isArray(rule.value) ? rule.value.length : 0;
    if (alternativeCount === 0 || alternativeCount > 64) return null;
    const fieldName = `KeywordTrie_${rule.id}`;
    if (!keywordTrieFields.has(fieldName)) {
      const literals = data.literals
        .map(l => `new KeyValuePair<string, int>("${escapeString(l.text)}", ${l.alternative})`)
        .join(', ');
      const alwaysMask = data.always
        .filter(a => a < 64)
        .map(a => `1UL << ${a}`)
        .join(' | ');
      keywordTrieFields.set(fieldName, `        private static readonly KeywordTrieNode ${fieldName} = KeywordTrieNode.Build(
            new KeyValuePair<string, int>[] { ${literals} },
            ${alwaysMask || '0UL'},
            ${data.hasWhitespaceLiteral ? 'true' : 'false'});`);
    }
    const maskVar = `keywordMask_${rule.id}`;
    const triviaArg = SyntaxElement.defaultLeadingTrivia ? 'DefaultTriviaCanMatchFunc' : 'null';
    return {
      maskVar,
      decl: `ulong ${maskVar} = (${armedExpr}) ? ulong.MaxValue : ParserExtensions.KeywordCandidates(${fieldName}, text, currentOffset, ${triviaArg});`
    };
  }

  /** Pure test: can the default leading trivia match at this offset? Only DFA
   *  calls and literal comparisons - running the trivia parser here would warm
   *  the memo and change later recovery bookkeeping. */
  function buildDefaultTriviaCanMatch(): string {
    if (!SyntaxElement.defaultLeadingTrivia) return '';
    const first = SyntaxElement.computeFirstInfo(SyntaxElement.defaultLeadingTrivia);
    const lines: string[] = [];
    let alwaysTrue = false;
    if (first.unknown) {
      alwaysTrue = true;
    } else {
      if (first.ranges.length > 0) {
        const cond = first.ranges
          .map(([s, e]) => (s === e ? `c == ${formatChar(s)}` : `(c >= ${formatChar(s)} && c <= ${formatChar(e)})`))
          .join(' || ');
        lines.push(`            if (${cond}) return true;`);
      }
      for (const p of first.patterns) {
        if (p instanceof RegExp) {
          if (isSimpleCaseInsensitiveRegex(p)) {
            lines.push(`            if (ParserExtensions.MatchLiteral(text, offset, "${escapeString(p.source)}", ${p.source.length}, true)) return true;`);
          } else if (patternToDfaMethodName.has(`${p.source}///${p.flags}`)) {
            const fn = getOrCreateDfaMethod(p, 'Spec', 0);
            lines.push(`            if (${fn}(text, offset, out _)) return true;`);
          } else {
            alwaysTrue = true;
          }
        } else if (typeof p === 'string') {
          lines.push(`            if (ParserExtensions.MatchLiteral(text, offset, "${escapeString(p)}", ${p.length}, false)) return true;`);
        } else {
          alwaysTrue = true;
        }
      }
    }
    if (alwaysTrue) {
      return `        private bool DefaultTriviaCanMatch(ITextDocument text, int offset) { return true; }
        private Func<ITextDocument, int, bool> _defaultTriviaCanMatch;
        private Func<ITextDocument, int, bool> DefaultTriviaCanMatchFunc => _defaultTriviaCanMatch ??= DefaultTriviaCanMatch;`;
    }
    return `        private bool DefaultTriviaCanMatch(ITextDocument text, int offset)
        {
            if (offset >= text.Length) return true;
            char c = text[offset];
${lines.join('\n')}
            return false;
        }
        private Func<ITextDocument, int, bool> _defaultTriviaCanMatch;
        private Func<ITextDocument, int, bool> DefaultTriviaCanMatchFunc => _defaultTriviaCanMatch ??= DefaultTriviaCanMatch;`;
  }
  // Core & custom nodes elements list mapping to C# NodeType enum
  const visibleParserElements = elements.filter(el => !el.isHiddenElement);
  const customNodeTypes = Array.from(new Set(visibleParserElements.map(el => sanitize(el.name))));
  // Generate switch cases for RedNode mapping
  const factoryCases = visibleParserElements.map(el => {
    const elName = sanitize(el.name);
    return `                case NodeType.${elName}: return new ${elName}Node(this, parent, offset);`;
  }).join("\n");
  // Generate rule-flattened parser methods for each element
  const parserMethods = elements.map(el => {
    const elName = sanitize(el.name);
    const childElements = new Set<string>();

    // Flatten rules inside sequence into linear Allman C# code
    const ruleBlocks = el.rules.map((rule, ruleIndex) => {
      const ruleId = rule.id;
      const uniqueId = rule.uniqueId ?? rule.id;
      
      const structUpdate = ``;
      const startOffsetForFailure = `currentOffset`;
      if (rule.type === 'literal') {
        const esc = escapeString(rule.value);
        if (rule.value.length === 1) {
          const charLit = esc === "\\\\" ? "\\\\" : esc.replace(/'/g, "\\'");
          return `
            ${getRuleComment(rule)}
            if (!ParserExtensions.MatchAndAddCharacter(text, this, SyntaxGreenNode.CreateTerminal, ${ruleId}, ${uniqueId}, '${charLit}', "${esc}", false, ref currentOffset, ref hasCommitted, ref localMaxOffset, results, lastStructuralResultsCount, ref panicked, isRoot, ctx, ${getRecoveryErrorExpr(rule, `"Expected literal: ${esc}"`)}, out var failRes_${ruleId}))
                return failRes_${ruleId};`;
        } else {
          return `
            ${getRuleComment(rule)}
            if (!ParserExtensions.MatchAndAddLiteral(text, this, SyntaxGreenNode.CreateTerminal, ${ruleId}, ${uniqueId}, "${esc}", ${rule.value.length}, false, ref currentOffset, ref hasCommitted, ref localMaxOffset, results, lastStructuralResultsCount, ref panicked, isRoot, ctx, ${getRecoveryErrorExpr(rule, `"Expected literal: ${esc}"`)}, out var failRes_${ruleId}))
                return failRes_${ruleId};`;
        }
      }
      if (rule.type === 'literalMatch') {
        const dfaMethodName = getOrCreateDfaMethod(rule.value.pattern, 'Rule', ruleId);
        const targetLiteral = escapeString(rule.value.literal);
        const dfaId = getDfaId(rule.value.pattern);
        return `
            ${getRuleComment(rule)}
            if (!ParserExtensions.MatchAndAddDfaStrict(text, this, SyntaxGreenNode.CreateTerminal, ${ruleId}, ${uniqueId}, ${dfaId}, ${dfaMethodName}, "${targetLiteral}", false, ref currentOffset, ref hasCommitted, ref localMaxOffset, results, lastStructuralResultsCount, ref panicked, isRoot, ctx, ${getRecoveryErrorExpr(rule, `"Expected strict literal: \\"${targetLiteral}\\""`)}, out var failRes_${ruleId}))
                return failRes_${ruleId};`;
      }
      if (rule.type === 'caseInsensitiveLiteralMatch') {
        const dfaMethodName = getOrCreateDfaMethod(rule.value.pattern, 'Rule', ruleId);
        const targetLiteral = escapeString(rule.value.literal);
        const dfaId = getDfaId(rule.value.pattern);
        return `
            ${getRuleComment(rule)}
            if (!ParserExtensions.MatchAndAddDfaStrict(text, this, SyntaxGreenNode.CreateTerminal, ${ruleId}, ${uniqueId}, ${dfaId}, ${dfaMethodName}, "${targetLiteral}", true, ref currentOffset, ref hasCommitted, ref localMaxOffset, results, lastStructuralResultsCount, ref panicked, isRoot, ctx, ${getRecoveryErrorExpr(rule, `"Expected case-insensitive strict literal : \\"${targetLiteral}\\""`)}, out var failRes_${ruleId}))
                return failRes_${ruleId};`;
      }
      if (rule.type === 'caseInsensitiveLiteral') {
        const esc = escapeString(rule.value.source);
        if (rule.value.source.length === 1) {
          const charLit = esc === "\\\\" ? "\\\\" : esc.replace(/'/g, "\\'");
          return `
            ${getRuleComment(rule)}
            if (!ParserExtensions.MatchAndAddCharacter(text, this, SyntaxGreenNode.CreateTerminal, ${ruleId}, ${uniqueId}, '${charLit}', "${esc}", true, ref currentOffset, ref hasCommitted, ref localMaxOffset, results, lastStructuralResultsCount, ref panicked, isRoot, ctx, ${getRecoveryErrorExpr(rule, `"Expected case-insensitive literal: ${esc}"`)}, out var failRes_${ruleId}))
                return failRes_${ruleId};`;
        } else {
          return `
            ${getRuleComment(rule)}
            if (!ParserExtensions.MatchAndAddLiteral(text, this, SyntaxGreenNode.CreateTerminal, ${ruleId}, ${uniqueId}, "${esc}", ${rule.value.source.length}, true, ref currentOffset, ref hasCommitted, ref localMaxOffset, results, lastStructuralResultsCount, ref panicked, isRoot, ctx, ${getRecoveryErrorExpr(rule, `"Expected case-insensitive literal: ${esc}"`)}, out var failRes_${ruleId}))
                return failRes_${ruleId};`;
        }
      }
      if (rule.type === 'regex') {
        const dfaMethodName = getOrCreateDfaMethod(rule.value, 'Rule', ruleId);
        const dfaId = getDfaId(rule.value);
        return `
            ${getRuleComment(rule)}
            if (!ParserExtensions.MatchAndAddDfa(text, this, SyntaxGreenNode.CreateTerminal, ${ruleId}, ${uniqueId}, ${dfaId}, NodeStructure.Token, ${dfaMethodName}, ref currentOffset, ref hasCommitted, ref localMaxOffset, results, lastStructuralResultsCount, ref panicked, isRoot, ctx, ${getRecoveryErrorExpr(rule, `"Expected match for pattern"`)}, out var failRes_${ruleId}))
                return failRes_${ruleId};`;
      }
      if (rule.type === 'element') {
        const subName = sanitize(rule.value.name);
        childElements.add(subName);
        return `
            ${getRuleComment(rule)}
            if (!ParserExtensions.ParseAndAddElement(text, this, SyntaxGreenNode.CreateTerminal, ${ruleId}, ${uniqueId}, Parse${subName}, memo, ref currentOffset, ref hasCommitted, ref localMaxOffset, results, lastStructuralResultsCount, ref panicked, isRoot, ctx, ${getRecoveryErrorExpr(rule, `"Expected sub-element ${rule.value.name}"`)}, out var failRes_${ruleId}))
                return failRes_${ruleId};`;
      }
      if (rule.type === 'choice') {
        const patterns = rule.value as any[];
        const baseErrorsVar = `baseErrors_${ruleId}`;
        const expectedDesc = patterns.map(p => SyntaxElement.getPatternDescription(p)).join(", ");
        const expectedMsg = `Expected one of: ${expectedDesc}`;
        // A failed choice feeds its furthest-failure offset to recovery, so
        // dispatch is only used when this failure cannot recover.
        const keywordDispatch = buildKeywordDispatch(rule, 'hasCommitted || ctx.ForceRecover || isRoot');
        const choiceChecks: string[] = [];
        patterns.forEach((p, altIdx) => {
          const sId = nextSpecId();
          let specificDfaName: string | undefined;
          if (p instanceof RegExp) {
            specificDfaName = getOrCreateDfaMethod(p, 'Spec', ruleId);
          }
          const spec = compileSpeculativeMatch(p, ruleId, sId, childElements, specificDfaName, getOrCreateDfaMethod, getDfaId);
          choiceChecks.push(`
                // Speculative alternative check ${sId}
                if (!choiceMatched_${ruleId}${keywordDispatch ? ` && (${keywordDispatch.maskVar} & (1UL << ${altIdx})) != 0` : ''})
                {
                    ${spec.code.trim()}
                    if (${spec.matchedName})
                    {
                        int branchErrorsCount_${sId} = ctx.RecoveredErrors.Count - ${baseErrorsVar};
                        if (branchErrorsCount_${sId} == 0)
                        {
                            ${getAddNodeIfValidCode(spec.parsedNodeName)}
                            currentOffset = ${spec.newOffsetName};
                            hasCommitted = true;
                            choiceMatched_${ruleId} = true;
                        }
                        else
                        {
                            if (backupNode_${ruleId} == null)
                            {
                                backupNode_${ruleId} = ${spec.parsedNodeName};
                                backupOffset_${ruleId} = ${spec.newOffsetName};
                                backupErrors_${ruleId} = ctx.RecoveredErrors.GetRange(${baseErrorsVar}, branchErrorsCount_${sId});
                            }
                            ${getRemoveErrorsExpr(baseErrorsVar, `branchErrorsCount_${sId}`)}
                        }
                    }
                    else
                    {
                        ${getRemoveErrorsExpr(baseErrorsVar)}
                    }
                }`);
        });
        return `
            ${getRuleComment(rule)}
            if (!panicked)
            {
                int startOffset_${ruleId} = currentOffset;
                bool choiceMatched_${ruleId} = false;
                int ${baseErrorsVar} = ctx.RecoveredErrors.Count;
                ${keywordDispatch ? keywordDispatch.decl : ''}
                GreenNode backupNode_${ruleId} = null;
                int backupOffset_${ruleId} = -1;
                List<ParseError> backupErrors_${ruleId} = null;
${choiceChecks.join("\n")}
                if (!choiceMatched_${ruleId} && backupNode_${ruleId} != null)
                {
                    ${getAddNodeIfValidCode(`backupNode_${ruleId}`)}
                    currentOffset = backupOffset_${ruleId};
                    hasCommitted = true;
                    ctx.RecoveredErrors.AddRange(backupErrors_${ruleId});
                    choiceMatched_${ruleId} = true;
                }
                if (!choiceMatched_${ruleId})
                {
                    ${getRemoveErrorsExpr(baseErrorsVar)}
                    ${getTryRecoverExpr(rule, `"${escapeString(expectedMsg)}"`)}
                }
            }`;
      }
      if (rule.type === 'optional' || rule.type === 'leadingTrivia' || rule.type === 'trailingTrivia') {
        const isArray = Array.isArray(rule.value);
        if (!isArray) {
          const sId = nextSpecId();
          const escErrorsVar = `optErrors_${ruleId}`;
          let specificDfaName: string | undefined;
          if (rule.value instanceof RegExp) {
            specificDfaName = getOrCreateDfaMethod(rule.value, 'Spec', ruleId);
          }
          const spec = compileSpeculativeMatch(rule.value, ruleId, sId, childElements, specificDfaName, getOrCreateDfaMethod, getDfaId);
          return `
            ${getRuleComment(rule)}
            if (!panicked)
            {
                int startOffset_${ruleId} = currentOffset;
                int ${escErrorsVar} = ctx.RecoveredErrors.Count;
                ${spec.code.trim()}
                if (${spec.matchedName})
                {
                    ${getAddNodeIfValidCode(spec.parsedNodeName)}
                    currentOffset = ${spec.newOffsetName};
                }
                else
                {
                    ${getRemoveErrorsExpr(escErrorsVar)}
                    currentOffset = startOffset_${ruleId};
                }
            }`;
        } else {
          const patterns = rule.value as any[];
          const escErrorsVar = `optListErrors_${ruleId}`;
          const branchChecks: string[] = [];
          
          patterns.forEach((p, idx) => {
            const sId = nextSpecId();
            let specificDfaName: string | undefined;
            if (p instanceof RegExp) {
              specificDfaName = getOrCreateDfaMethod(p, 'Spec', ruleId);
            }
            const spec = compileSpeculativeMatch(p, ruleId, sId, childElements, specificDfaName, getOrCreateDfaMethod, getDfaId);
            branchChecks.push(`
                    if (!matchedItems_${ruleId}[${idx}])
                    {
                        int ${escErrorsVar}_branch = ctx.RecoveredErrors.Count;
                        int savedOffset_${sId} = currentOffset;
                        ${spec.code.trim()}
                        bool isBranchMatched_${sId} = false;
                        if (${spec.matchedName} && ${spec.newOffsetName} > savedOffset_${sId})
                        {
                            matchedValidationVar_${ruleId} = true;
                            matchedItems_${ruleId}[${idx}] = true;
                            ${getAddNodeIfValidCode(spec.parsedNodeName)}
                            currentOffset = ${spec.newOffsetName};
                            isBranchMatched_${sId} = true;
                        }
                        else
                        {
                            ${getRemoveErrorsExpr(`${escErrorsVar}_branch`)}
                            currentOffset = savedOffset_${sId};
                        }

                        if (isBranchMatched_${sId})
                            continue;
                    }
            `);
          });

          const requiredChecks: string[] = [];
          if (rule.requiredIndices && rule.requiredIndices.size > 0) {
            rule.requiredIndices.forEach(idx => {
              const reqPattern = patterns[idx];
              const name = reqPattern instanceof SyntaxElement ? reqPattern.name : String(reqPattern);
              requiredChecks.push(`
                  if (!matchedItems_${ruleId}[${idx}])
                  {
                      allRequiredMatched_${ruleId} = false;
                      missingLabel_${ruleId} = "${escapeString(name)}";
                  }`);
            });
          }

          const validationBlock = requiredChecks.length > 0 ? `
                 bool allRequiredMatched_${ruleId} = true;
                 string missingLabel_${ruleId} = "";
                 ${requiredChecks.join('\n')}
                 if (!allRequiredMatched_${ruleId})
                 {
                     results.RemoveRange(initialResultsCount_${ruleId}, results.Count - initialResultsCount_${ruleId});
                     currentOffset = startOffset_${ruleId};
                     ${getTryRecoverExpr(rule, `"Missing required element in unordered list: " + missingLabel_${ruleId}`, `startOffset_${ruleId}`)}
                 }
          ` : '';

          return `
            ${getRuleComment(rule)}
            if (!panicked)
            {
                int startOffset_${ruleId} = currentOffset;
                int initialResultsCount_${ruleId} = results.Count;
                bool[] matchedItems_${ruleId} = new bool[${patterns.length}];
                bool matchedValidationVar_${ruleId} = true;
                
                while (matchedValidationVar_${ruleId} && currentOffset < text.Length)
                {
                    matchedValidationVar_${ruleId} = false;
                    ${branchChecks.join('\n')}
                }
                ${validationBlock}
            }`;
        }
      }
      if (rule.type === 'zeroOrMore') {
        const isArray = Array.isArray(rule.value);
        if (isArray) {
          const patterns = rule.value as any[];
          const escErrorsVar = `loopErrors_${ruleId}`;
          // Skipped alternatives no longer advance the furthest-failure offset,
          // so dispatch is only used where the loop failure cannot recover.
          const keywordDispatch = buildKeywordDispatch(rule, 'ctx.ForceRecover || isRoot');
          
          const branchChecks: string[] = [];
          patterns.forEach((p, idx) => {
            const sId = nextSpecId();
            let specificDfaName: string | undefined;
            if (p instanceof RegExp) {
              specificDfaName = getOrCreateDfaMethod(p, 'Spec', ruleId);
            }
            const spec = compileSpeculativeMatch(p, ruleId, sId, childElements, specificDfaName, getOrCreateDfaMethod, getDfaId);
            branchChecks.push(`
                    if (${keywordDispatch ? `(${keywordDispatch.maskVar} & (1UL << ${idx})) != 0` : 'true'})
                    {
                        int beforeBranchOffset = currentOffset;
                        int ${escErrorsVar}_branch = ctx.RecoveredErrors.Count;
                        ${spec.code.trim()}
                        if (${spec.matchedName} && ${spec.newOffsetName} > beforeBranchOffset)
                        {
                            matchedBranch = true;
                            matchedNode = ${spec.parsedNodeName};
                            branchNewOffset = ${spec.newOffsetName};
                        }
                        else
                        {
                            ${getRemoveErrorsExpr(`${escErrorsVar}_branch`)}
                        }
                        if (matchedBranch) goto matched_branch_${ruleId};
                    }
            `);
          });

          return `
              ${getRuleComment(rule)}
              if (!panicked)
              {
                  int startOffset_${ruleId} = currentOffset;
                  int startLoopOffset = currentOffset;
                  var loopResults = new List<GreenNode>(8);
                  while (currentOffset < text.Length)
                  {
                      bool matchedBranch = false;
                      GreenNode matchedNode = null;
                      int branchNewOffset = currentOffset;
                      ${keywordDispatch ? keywordDispatch.decl : ''}

                      ${branchChecks.join("\n").trim()}

                      matched_branch_${ruleId}:
                      if (matchedBranch)
                      {
                          loopResults.Add(matchedNode);
                          currentOffset = branchNewOffset;
                      }
                      else break;
                  }
                  if (loopResults.Count > 0)
                  {
                      results.Add(SyntaxGreenNode.Create(NodeType.None, NodeStructure.ZeroOrMore, loopResults, ${ruleId}, currentOffset - startLoopOffset));
                      ${structUpdate}
                  }
              }`;
        } else {
          const sId = nextSpecId();
          const escErrorsVar = `loopErrors_${ruleId}`;
          let specificDfaName: string | undefined;
          if (rule.value instanceof RegExp) {
            specificDfaName = getOrCreateDfaMethod(rule.value, 'Spec', ruleId);
          }
          const spec = compileSpeculativeMatch(rule.value, ruleId, sId, childElements, specificDfaName, getOrCreateDfaMethod, getDfaId);
          return `
              ${getRuleComment(rule)}
              if (!panicked)
              {
                  int startOffset_${ruleId} = currentOffset;
                  int startLoopOffset = currentOffset;
                  var loopResults = new List<GreenNode>(8);
                  while (currentOffset < text.Length)
                  {
                      int beforeIterOffset = currentOffset;
                      int ${escErrorsVar} = ctx.RecoveredErrors.Count;
                      ${spec.code.trim()}
                      if (${spec.matchedName} && ${spec.newOffsetName} > beforeIterOffset)
                      {
                          loopResults.Add(${spec.parsedNodeName});
                          currentOffset = ${spec.newOffsetName};
                      }
                      else
                      {
                          ${getRemoveErrorsExpr(escErrorsVar)}
                          break;
                      }
                  }
                  if (loopResults.Count > 0)
                  {
                      results.Add(SyntaxGreenNode.Create(NodeType.None, NodeStructure.ZeroOrMore, loopResults, ${ruleId}, currentOffset - startLoopOffset));
                      ${structUpdate}
                  }
              }`;
        }
      }
      if (rule.type === 'oneOrMore') {
        const isArray = Array.isArray(rule.value);
        const loopExpected = isArray
          ? (rule.value as any[]).map((p: any) => SyntaxElement.getPatternDescription(p)).join(" or ")
          : SyntaxElement.getPatternDescription(rule.value);
        const loopRecoverMsg = `"${escapeString(`Expected at least one occurrence of ${loopExpected}`)}"`;
        if (isArray) {
          const patterns = rule.value as any[];
          const escErrorsVar = `loopErrors_${ruleId}`;
          // Iteration 0 can inherit ForceRecover (see the loop resets), so the
          // gate keeps the dispatch off whenever recovery could fire.
          const keywordDispatch = buildKeywordDispatch(rule, 'ctx.ForceRecover || isRoot');
          
          const branchChecks: string[] = [];
          patterns.forEach((p, idx) => {
            const sId = nextSpecId();
            let specificDfaName: string | undefined;
            if (p instanceof RegExp) {
              specificDfaName = getOrCreateDfaMethod(p, 'Spec', ruleId);
            }
            const spec = compileSpeculativeMatch(p, ruleId, sId, childElements, specificDfaName, getOrCreateDfaMethod, getDfaId);
            branchChecks.push(`
                    if (${keywordDispatch ? `(${keywordDispatch.maskVar} & (1UL << ${idx})) != 0` : 'true'})
                    {
                        int beforeBranchOffset = currentOffset;
                        int ${escErrorsVar}_branch = ctx.RecoveredErrors.Count;
                        ${spec.code.trim()}
                        if (${spec.matchedName} && ${spec.newOffsetName} > beforeBranchOffset)
                        {
                            matchedBranch = true;
                            matchedNode = ${spec.parsedNodeName};
                            branchNewOffset = ${spec.newOffsetName};
                        }
                        else
                        {
                            ${getRemoveErrorsExpr(`${escErrorsVar}_branch`)}
                        }
                        if (matchedBranch) goto matched_branch_${ruleId};
                    }
            `);
          });

          return `
              ${getRuleComment(rule)}
              if (!panicked)
              {
                  int startOffset_${ruleId} = currentOffset;
                  int startLoopOffset = currentOffset;
                  var loopResults = new List<GreenNode>(8);
                  while (currentOffset < text.Length)
                  {
                      bool matchedBranch = false;
                      GreenNode matchedNode = null;
                      int branchNewOffset = currentOffset;
                      ${keywordDispatch ? keywordDispatch.decl : ''}

                      ${branchChecks.join("\n").trim()}

                      matched_branch_${ruleId}:
                      if (matchedBranch)
                      {
                          loopResults.Add(matchedNode);
                          currentOffset = branchNewOffset;
                      }
                      else break;
                  }
                  if (loopResults.Count > 0)
                  {
                      results.Add(SyntaxGreenNode.Create(NodeType.None, NodeStructure.OneOrMore, loopResults, ${ruleId}, currentOffset - startLoopOffset));
                      hasCommitted = true;
                      ${structUpdate}
                  }
                  else
                  {
                      ${getTryRecoverExpr(rule, loopRecoverMsg)}
                  }
              }`;
        } else {
          const sId = nextSpecId();
          const escErrorsVar = `loopErrors_${ruleId}`;
          let specificDfaName: string | undefined;
          if (rule.value instanceof RegExp) {
            specificDfaName = getOrCreateDfaMethod(rule.value, 'Spec', ruleId);
          }
          const spec = compileSpeculativeMatch(rule.value, ruleId, sId, childElements, specificDfaName, getOrCreateDfaMethod, getDfaId);
          return `
              ${getRuleComment(rule)}
              if (!panicked)
              {
                  int startOffset_${ruleId} = currentOffset;
                  int startLoopOffset = currentOffset;
                  var loopResults = new List<GreenNode>(8);
                  while (currentOffset < text.Length)
                  {
                      int beforeIterOffset = currentOffset;
                      int ${escErrorsVar} = ctx.RecoveredErrors.Count;
                      ${spec.code.trim()}
                      if (${spec.matchedName} && ${spec.newOffsetName} > beforeIterOffset)
                      {
                          loopResults.Add(${spec.parsedNodeName});
                          currentOffset = ${spec.newOffsetName};
                      }
                      else
                      {
                          ${getRemoveErrorsExpr(escErrorsVar)}
                          break;
                      }
                  }
                  if (loopResults.Count > 0)
                  {
                      results.Add(SyntaxGreenNode.Create(NodeType.None, NodeStructure.OneOrMore, loopResults, ${ruleId}, currentOffset - startLoopOffset));
                      hasCommitted = true;
                      ${structUpdate}
                  }
                  else
                  {
                      ${getTryRecoverExpr(rule, loopRecoverMsg)}
                  }
              }`;
        }
      }
      if (rule.type === 'not') {
        const escErrorsVar = `notErrors_${ruleId}`;
        const isArray = Array.isArray(rule.value);

        let seqCode = "";
        let finalMatchCheck = "";
        if (isArray) {
          const patterns = rule.value as any[];
          seqCode = `bool seqMatched_${ruleId} = true;\n`;
          patterns.forEach((p, idx) => {
            const sId = nextSpecId();
            let specificDfaName: string | undefined;
            if (p instanceof RegExp) {
              specificDfaName = getOrCreateDfaMethod(p, 'Spec', ruleId);
            }
            const spec = compileSpeculativeMatch(p, ruleId, sId, childElements, specificDfaName, getOrCreateDfaMethod, getDfaId);
            if (idx === 0) {
              seqCode += `
                {
                    ${spec.code.trim()}
                    if (${spec.matchedName}) currentOffset = ${spec.newOffsetName};
                    else seqMatched_${ruleId} = false;
                }
              `;
            } else {
              seqCode += `
                if (seqMatched_${ruleId})
                {
                    ${spec.code.trim()}
                    if (${spec.matchedName}) currentOffset = ${spec.newOffsetName};
                    else seqMatched_${ruleId} = false;
                }
              `;
            }
          });
          finalMatchCheck = `seqMatched_${ruleId}`;
        } else {
          const sId = nextSpecId();
          let specificDfaName: string | undefined;
          if (rule.value instanceof RegExp) {
            specificDfaName = getOrCreateDfaMethod(rule.value, 'Spec', ruleId);
          }
          const spec = compileSpeculativeMatch(rule.value, ruleId, sId, childElements, specificDfaName, getOrCreateDfaMethod, getDfaId);
          seqCode = spec.code.trim();
          finalMatchCheck = spec.matchedName;
        }

        let triviaSkipCode = "";
        if (SyntaxElement.defaultLeadingTrivia instanceof SyntaxElement) {
          const triviaName = sanitize(SyntaxElement.defaultLeadingTrivia.name);
          childElements.add(triviaName);
          triviaSkipCode = `
                var skipRes_${ruleId} = Parse${triviaName}(text, scanOffset_${ruleId}, memo, ctx);
                if (skipRes_${ruleId}.Success) scanOffset_${ruleId} = skipRes_${ruleId}.NewOffset;`;
        } else if (SyntaxElement.defaultLeadingTrivia instanceof RegExp) {
          const dfaName = getOrCreateDfaMethod(SyntaxElement.defaultLeadingTrivia, 'Spec', ruleId);
          triviaSkipCode = `
                if (${dfaName}(text, scanOffset_${ruleId}, out var matchedVal_${ruleId})) scanOffset_${ruleId} += matchedVal_${ruleId}.Length;`;
        } else if (typeof SyntaxElement.defaultLeadingTrivia === 'string') {
          const escTrivia = escapeString(SyntaxElement.defaultLeadingTrivia);
          triviaSkipCode = `
                if (ParserExtensions.MatchLiteral(text, scanOffset_${ruleId}, ${escTrivia}, ${SyntaxElement.defaultLeadingTrivia.length})) scanOffset_${ruleId} += ${SyntaxElement.defaultLeadingTrivia.length};`;
        }

        return `
            ${getRuleComment(rule)}
            if (!panicked)
            {
                int ${escErrorsVar} = ctx.RecoveredErrors.Count;
                int backupOffset_${ruleId} = currentOffset;
                int scanOffset_${ruleId} = currentOffset;
                // ----- SKIP TRIVIA START -----
                ${triviaSkipCode.trim()}
                // ----- SKIP TRIVIA END -----
                currentOffset = scanOffset_${ruleId};
                ${seqCode.trim()}
                currentOffset = backupOffset_${ruleId};
                if (${finalMatchCheck})
                {
                    ${getRemoveErrorsExpr(escErrorsVar)}
                    return new ParseResult
                    {
                        Success = false,
                        Error = "${escapeString(`Forbidden pattern${Array.isArray(rule.value) ? ' sequence' : ''} matched: ${(Array.isArray(rule.value) ? rule.value : [rule.value]).map((p: any) => SyntaxElement.getPatternDescription(p)).join(' ')}`)}",
                        NewOffset = backupOffset_${ruleId},
                        DependencyLimit = localMaxOffset,
                        RuleId = ${ruleId}
                    };
                }
                else ${getRemoveErrorsExpr(escErrorsVar)}
            }`;
      }
      if (rule.type === 'assert') {
        const escErrorsVar = `assertErrors_${ruleId}`;
        const isArray = Array.isArray(rule.value);

        let seqCode = "";
        let finalMatchCheck = "";
        if (isArray) {
          const patterns = rule.value as any[];
          seqCode = `bool seqMatched_${ruleId} = true;\n`;
          patterns.forEach((p, idx) => {
            const sId = nextSpecId();
            let specificDfaName: string | undefined;
            if (p instanceof RegExp) {
              specificDfaName = getOrCreateDfaMethod(p, 'Spec', ruleId);
            }
            const spec = compileSpeculativeMatch(p, ruleId, sId, childElements, specificDfaName, getOrCreateDfaMethod, getDfaId);
            if (idx === 0) {
              seqCode += `
                {
                    ${spec.code.trim()}
                    if (${spec.matchedName})
                    {
                        currentOffset = ${spec.newOffsetName};
                    }
                    else
                    {
                        seqMatched_${ruleId} = false;
                    }
                }
              `;
            } else {
              seqCode += `
                if (seqMatched_${ruleId})
                {
                    ${spec.code.trim()}
                    if (${spec.matchedName})
                    {
                        currentOffset = ${spec.newOffsetName};
                    }
                    else
                    {
                        seqMatched_${ruleId} = false;
                    }
                }
              `;
            }
          });
          finalMatchCheck = `seqMatched_${ruleId}`;
        } else {
          const sId = nextSpecId();
          let specificDfaName: string | undefined;
          if (rule.value instanceof RegExp) {
            specificDfaName = getOrCreateDfaMethod(rule.value, 'Spec', ruleId);
          }
          const spec = compileSpeculativeMatch(rule.value, ruleId, sId, childElements, specificDfaName, getOrCreateDfaMethod, getDfaId);
          seqCode = spec.code.trim();
          finalMatchCheck = spec.matchedName;
        }

        let triviaSkipCode = "";
        if (SyntaxElement.defaultLeadingTrivia instanceof SyntaxElement) {
          const triviaName = sanitize(SyntaxElement.defaultLeadingTrivia.name);
          childElements.add(triviaName);
          triviaSkipCode = `
                var skipRes_${ruleId} = Parse${triviaName}(text, scanOffset_${ruleId}, memo, ctx);
                if (skipRes_${ruleId}.Success)
                {
                    scanOffset_${ruleId} = skipRes_${ruleId}.NewOffset;
                }`;
        } else if (SyntaxElement.defaultLeadingTrivia instanceof RegExp) {
          const dfaName = getOrCreateDfaMethod(SyntaxElement.defaultLeadingTrivia, 'Spec', ruleId);
          triviaSkipCode = `
                if (${dfaName}(text, scanOffset_${ruleId}, out var matchedVal_${ruleId}))
                {
                    scanOffset_${ruleId} += matchedVal_${ruleId}.Length;
                }`;
        } else if (typeof SyntaxElement.defaultLeadingTrivia === 'string') {
          const escTrivia = escapeString(SyntaxElement.defaultLeadingTrivia);
          triviaSkipCode = `
                const string litTrivia_${ruleId} = "${escTrivia}";
                if (ParserExtensions.MatchLiteral(text, scanOffset_${ruleId}, litTrivia_${ruleId}, ${SyntaxElement.defaultLeadingTrivia.length}))
                {
                    scanOffset_${ruleId} += ${SyntaxElement.defaultLeadingTrivia.length};
                }`;
        }

        return `
            ${getRuleComment(rule)}
            if (!panicked)
            {
                int ${escErrorsVar} = ctx.RecoveredErrors.Count;
                int backupOffset_${ruleId} = currentOffset;
                int scanOffset_${ruleId} = currentOffset;
                // ----- SKIP TRIVIA START -----
                ${triviaSkipCode.trim()}
                // ----- SKIP TRIVIA END -----
                currentOffset = scanOffset_${ruleId};
                ${seqCode.trim()}
                currentOffset = backupOffset_${ruleId};
                if (!${finalMatchCheck})
                {
                    ${getRemoveErrorsExpr(escErrorsVar)}
                    ${getTryRecoverExpr(rule, `"${escapeString(`Assertion${Array.isArray(rule.value) ? ' sequence' : ''} failed: expected ${(Array.isArray(rule.value) ? rule.value : [rule.value]).map((p: any) => SyntaxElement.getPatternDescription(p)).join(' ')}`)}"`)}
                }
                else
                {
                    ${getRemoveErrorsExpr(escErrorsVar)}
                }
            }`;
      }
      if (rule.type === 'separatedBy') {
        const { item, separator } = rule.value;
        const sepExpected = Array.isArray(item)
          ? item.map((p: any) => SyntaxElement.getPatternDescription(p)).join(" or ")
          : SyntaxElement.getPatternDescription(item);
        const sepRecoverMsg = `"${escapeString(`Expected first item (${sepExpected}) in separated list`)}"`;
        const sIdItem1 = nextSpecId();
        const sIdItem2 = nextSpecId();
        const sIdSep = nextSpecId();
        const escErrorsVar = `listErrors_${ruleId}`;

        let itemDfaName: string | undefined;
        if (item instanceof RegExp) {
          itemDfaName = getOrCreateDfaMethod(item, 'Spec', ruleId);
        }
        let sepDfaName: string | undefined;
        if (separator instanceof RegExp) {
          sepDfaName = getOrCreateDfaMethod(separator, 'Spec', ruleId);
        }

        const specItem1 = compileSpeculativeMatch(item, ruleId, sIdItem1, childElements, itemDfaName, getOrCreateDfaMethod, getDfaId);
        const specItem2 = compileSpeculativeMatch(item, ruleId, sIdItem2, childElements, itemDfaName, getOrCreateDfaMethod, getDfaId);
        const specSep = compileSpeculativeMatch(separator, ruleId, sIdSep, childElements, sepDfaName, getOrCreateDfaMethod, getDfaId);

        return `
            ${getRuleComment(rule)}
            if (!panicked)
            {
                int startOffset_${ruleId} = currentOffset;
                var listResults = new List<GreenNode>(8);
                
                int ${escErrorsVar}_first = ctx.RecoveredErrors.Count;
                ${specItem1.code.trim()}
                if (${specItem1.matchedName})
                {
                    ${getAddNodeIfValidCode(specItem1.parsedNodeName, 'listResults')}
                    currentOffset = ${specItem1.newOffsetName};
                    ${structUpdate}

                    while (currentOffset < text.Length)
                    {
                        int beforeSepOffset = currentOffset;
                        int ${escErrorsVar}_sep = ctx.RecoveredErrors.Count;

                        ${specSep.code.trim()}
                        if (${specSep.matchedName})
                        {
                            int postSepOffset = ${specSep.newOffsetName};
                            int ${escErrorsVar}_item = ctx.RecoveredErrors.Count;

                            int orig_currentOffset = currentOffset;
                            currentOffset = postSepOffset;
                            ${specItem2.code.trim()}
                            currentOffset = orig_currentOffset;

                            if (${specItem2.matchedName})
                            {
                                ${getAddNodeIfValidCode(specSep.parsedNodeName, 'listResults')}
                                ${getAddNodeIfValidCode(specItem2.parsedNodeName, 'listResults')}
                                currentOffset = ${specItem2.newOffsetName};
                            }
                            else
                            {
                                ${getRemoveErrorsExpr(`${escErrorsVar}_sep`)}
                                break;
                            }
                        }
                        else
                        {
                            ${getRemoveErrorsExpr(`${escErrorsVar}_sep`)}
                            break;
                        }
                    }

                    if (listResults.Count > 0)
                        results.Add(SyntaxGreenNode.Create(NodeType.None, NodeStructure.ZeroOrMore, listResults, ${ruleId}, currentOffset - startOffset_${ruleId}));
                }
                else
                {
                    ${getRemoveErrorsExpr(`${escErrorsVar}_first`)}
                    ${getTryRecoverExpr(rule, sepRecoverMsg)}
                }
            }`;
      }
      if (rule.type === 'eof') {
         return `
            ${getRuleComment(rule)}
            if (!panicked)
            {
                int startOffset_${ruleId} = currentOffset;
                localMaxOffset = Math.Max(localMaxOffset, currentOffset + 1);
                if (currentOffset == text.Length)
                {
                    results.Add(SyntaxGreenNode.Create(NodeType.None, NodeStructure.Eof, null, ${ruleId}, 0));
                }
                else
                {
                    ${getTryRecoverExpr(rule, `"Expected EOF"`)}
                }
            }`;
      }
      return "            // Unsupported rule type";
    }).map((codeBlock, idx) => {
      const rule = el.rules[idx];
      const uniqueId = rule.uniqueId ?? rule.id;

      // Mirror the TS engine's forceRecover handling: the flag propagates into
      // children once an ancestor committed, but choice/optional/trivia/loops
      // reset it (oneOrMore keeps it for the first iteration only).
      let inner = codeBlock;
      let forceOpen = "";
      let forceClose = "";
      if (rule.type === 'choice' || rule.type === 'optional' || rule.type === 'leadingTrivia' ||
          rule.type === 'trailingTrivia' || rule.type === 'zeroOrMore' || rule.type === 'separatedBy') {
        forceOpen = `bool savedForce_${uniqueId} = ctx.ForceRecover;\n            ctx.ForceRecover = false;`;
        forceClose = `ctx.ForceRecover = savedForce_${uniqueId};`;
      } else if (rule.type === 'oneOrMore') {
        forceOpen = `bool savedForce_${uniqueId} = ctx.ForceRecover;\n            int forceIteration_${uniqueId} = 0;`;
        forceClose = `ctx.ForceRecover = savedForce_${uniqueId};`;
        inner = codeBlock.replace(
          /while \(currentOffset < text\.Length\)\s*\{/,
          (m) => `${m}\n                      ctx.ForceRecover = forceIteration_${uniqueId}++ == 0 && savedForce_${uniqueId};`
        );
      }

      return `
            bool prevForceRecover_${uniqueId} = ctx.ForceRecover;
            ctx.ForceRecover = prevForceRecover_${uniqueId} || hasCommitted;
            ctx.ActiveRuleStack.Add(${uniqueId});
            try {
                  ${forceOpen}
                  ${inner}
                  ${forceClose}
            } finally {
                ctx.ActiveRuleStack.RemoveAt(ctx.ActiveRuleStack.Count - 1);
                ctx.ForceRecover = prevForceRecover_${uniqueId};
            }`;
    }).join("\n");
    const instantiator = `SyntaxGreenNode.Create(NodeType.${elName}, NodeStructure.Node, results, ruleId, currentOffset - offset)`;
    return `        public ParseResult Parse${elName}(ITextDocument text, int offset, SpatialCSTIndex memo, ParserContext ctx)
        {
            // Cooperative cancellation: one token read per element attempt.
            ctx.CheckCancellation(offset);
            // Profiling lives in a thin wrapper so the parse path stays unindented
            // and unchanged; the extra call is negligible next to an element parse.
            if (!ctx.Profile) return Parse${elName}Core(text, offset, memo, ctx);
            var profilerNode = ctx.BeginProfile("${elName}", offset);
            try { return Parse${elName}Core(text, offset, memo, ctx); }
            finally { ctx.EndProfile(profilerNode); }
        }
        private ParseResult Parse${elName}Core(ITextDocument text, int offset, SpatialCSTIndex memo, ParserContext ctx)
        {
            int ruleId = ${el.id};
            if (memo.TryGet(ruleId, offset, out var cached))
            {
                if(cached != null)
                {
                    if (cached.RecoveredErrors != null)
                    {
                        // Mirror the TS engine: the cached errors were already added
                        // to ctx by the original parse, so re-adding them blindly
                        // duplicates every recovered error on a memo hit.
                        foreach (var err in cached.RecoveredErrors)
                        {
                            if (!ctx.RecoveredErrors.Any(e => e.Offset == err.Offset && e.Message == err.Message))
                            {
                                ctx.RecoveredErrors.Add(err);
                            }
                        }
                    }
                    if (ctx.Profile) ctx.ProfileStack[ctx.ProfileStack.Count - 1].CacheHit = true;
                    return cached;
                }
            }
            int currentOffset = offset;
            int localMaxOffset = offset;
            var results = new List<GreenNode>(${el.rules.length});
            bool panicked = false;
            bool hasCommitted = false;
            int initialErrorsLength = ctx.RecoveredErrors.Count;
            bool isRoot = ${el === rootElement ? "true" : "false"};
            
            int lastStructuralOffset = offset;
            int lastStructuralResultsCount = 0;
${ruleBlocks}
            var nextRes = new ParseResult
            {
                Success = true,
                Node = ${instantiator},
                NewOffset = currentOffset,
                DependencyLimit = localMaxOffset,
                RuleId = ruleId,
                RecoveredErrors = ctx.RecoveredErrors.Count > initialErrorsLength ? ctx.RecoveredErrors.GetRange(initialErrorsLength, ctx.RecoveredErrors.Count - initialErrorsLength) : null
            };
            memo.Set(ruleId, offset, nextRes);
            return nextRes;
        }`;
  }).join("\n\n");
  const combinedRegexes = Array.from(new Set([...regexFields, ...speculativeRegexes]));

  const ruleCasesList = elements.map(el => {
    const elName = sanitize(el.name);
    return `                case RuleIdSpace.ElementCaseBase + ${el.id}: return Parse${elName}(text, offset, memo, ctx);`;
  });
  const elementRuleIdsMapping = elements.map(el => `            { NodeType.${sanitize(el.name)}, ${el.id} }`).join(",\n");
  const seenRuleCaseIds = new Set<number>();
  for (const rule of rules) {
    if (seenRuleCaseIds.has(rule.id)) continue;
    seenRuleCaseIds.add(rule.id);
    if (rule.type === 'element' && rule.value instanceof SyntaxElement) {
      ruleCasesList.push(`                case ${rule.id}: return Parse${sanitize(rule.value.name)}(text, offset, memo, ctx);`);
    } else if (rule.type === 'literal') {
      const lit = escapeString(rule.value);
      ruleCasesList.push(`                case ${rule.id}: if (ParserExtensions.MatchLiteral(text, offset, "${lit}", ${rule.value.length}, false)) return new ParseResult { Success = true, NewOffset = offset + ${rule.value.length} }; return null;`);
    } else if (rule.type === 'caseInsensitiveLiteral') {
      const lit = escapeString(rule.value.source);
      ruleCasesList.push(`                case ${rule.id}: if (ParserExtensions.MatchLiteral(text, offset, "${lit}", ${rule.value.source.length}, true)) return new ParseResult { Success = true, NewOffset = offset + ${rule.value.source.length} }; return null;`);
    } else if (rule.type === 'regex') {
      const dfaMethodName = getOrCreateDfaMethod(rule.value, 'Rule', rule.id);
      ruleCasesList.push(`                case ${rule.id}: if (${dfaMethodName}(text, offset, out string mval_${rule.id})) return new ParseResult { Success = true, NewOffset = offset + mval_${rule.id}.Length }; return null;`);
    } else if (rule.type === 'eof') {
      ruleCasesList.push(`                case ${rule.id}: if (offset == text.Length) return new ParseResult { Success = true, NewOffset = offset }; return null;`);
    } else if (rule.type === 'zeroOrMore' || rule.type === 'oneOrMore' || rule.type === 'optional') {
      // A loop can serve as a recovery sync point: it matches when any of its
      // items matches. Single-element loops dispatch directly; multi-item loops
      // try each element item in order.
      const items = (Array.isArray(rule.value) ? rule.value : [rule.value])
        .map((item: any) => SyntaxElement.unwrapPattern(item))
        .filter((item: any) => item instanceof SyntaxElement);
      const uniqueItems: SyntaxElement[] = [];
      for (const item of items) {
        if (!uniqueItems.some(existing => existing.name === item.name)) uniqueItems.push(item);
      }
      // A loop iteration only counts when it advances, so a sync candidate from a
      // loop must advance too (an optional rule may legitimately match nothing).
      const needsProgress = rule.type === 'zeroOrMore' || rule.type === 'oneOrMore';
      const progressCheck = (varName: string) => needsProgress ? ` && ${varName}.NewOffset > offset` : '';
      if (uniqueItems.length === 1) {
        const resVar = `res_${rule.id}`;
        if (needsProgress) {
          ruleCasesList.push(`                case ${rule.id}:
                    {
                        var ${resVar} = Parse${sanitize(uniqueItems[0].name)}(text, offset, memo, ctx);
                        return ${resVar} != null && ${resVar}.Success${progressCheck(resVar)} ? ${resVar} : null;
                    }`);
        } else {
          ruleCasesList.push(`                case ${rule.id}: return Parse${sanitize(uniqueItems[0].name)}(text, offset, memo, ctx);`);
        }
      } else if (uniqueItems.length > 1) {
        const attempts = uniqueItems.map(item =>
          `                        res_${rule.id} = Parse${sanitize(item.name)}(text, offset, memo, ctx);
                        if (res_${rule.id} != null && res_${rule.id}.Success${progressCheck(`res_${rule.id}`)}) return res_${rule.id};`
        ).join("\n");
        ruleCasesList.push(`                case ${rule.id}:
                    {
                        ParseResult res_${rule.id};
${attempts}
                        return null;
                    }`);
      }
    }
  }
  const ruleCases = ruleCasesList.join("\n");
  const parserCode = `using System;
using System.Collections.Generic;
using System.Text.RegularExpressions;
using System.Linq;
using System.Runtime.CompilerServices;
using SyntaxEngine.Core;

namespace ${namespaceName}
{
    public enum NodeType
    {
        None,
        ${customNodeTypes.join(",\n        ")}
    }

    public abstract class SyntaxRedNode : RedNode
    {
      public SyntaxRedNode(GreenNode green, RedNode parent, int offset)
        : base (green, parent, offset) {  }
      
      public abstract void Accept(SyntaxVisitor visitor);
      public abstract SyntaxRedNode Accept(SyntaxRewriter rewriter);
    }

    public class GenericSyntaxRedNode : SyntaxRedNode
    {
        public GenericSyntaxRedNode(GreenNode green, RedNode parent, int offset) : base(green, parent, offset) { }

        public override void Accept(SyntaxVisitor visitor) => visitor.VisitDefault(this);
        public override SyntaxRedNode Accept(SyntaxRewriter rewriter) => rewriter.VisitDefault(this);
    }

    public class SyntaxGreenNode : GreenNode<NodeType>
    {
        public SyntaxGreenNode(NodeType type, NodeStructure structure, object value, int ruleId, int width)
            : base(value, ruleId, width, type, structure)
        {
        }

        public override GreenNode CreateWith(NodeStructure structure, object value, int width)
        {
            return Create(Type, structure, value, RuleId, width);
        }

        public override RedNode CreateRedNode(RedNode parent, int offset)
        {
            switch (Type)
            {
${factoryCases}
                default: return new GenericSyntaxRedNode(this, parent, offset);
            }
        }

        // Thread-local: parsing is typically per-thread and the lock on a shared
        // cache dominated the profile. Sharing across threads only saves memory.
        [ThreadStatic] private static Dictionary<GreenNodeKey<NodeType>, WeakReference<SyntaxGreenNode>> _greenNodeCache;
        [ThreadStatic] private static int _addedSincePrune;

        public static SyntaxGreenNode Create(NodeType type, NodeStructure structure, object value, int ruleId, int width)
        {
            GreenNodeKey<NodeType> key = new GreenNodeKey<NodeType>(type, structure, width, value);
            
            var cache = _greenNodeCache;
            if (cache == null)
            {
                cache = new Dictionary<GreenNodeKey<NodeType>, WeakReference<SyntaxGreenNode>>();
                _greenNodeCache = cache;
            }
            if (cache.TryGetValue(key, out var weakRef))
            {
                if (weakRef.TryGetTarget(out var cachedNode))
                {
                    return cachedNode;
                }
            }
            var newNode = new SyntaxGreenNode(type, structure, value, ruleId, width);
            cache[key] = new WeakReference<SyntaxGreenNode>(newNode);
            
            _addedSincePrune++;
            if (_addedSincePrune > 5000)
            {
                PruneCache(cache);
                _addedSincePrune = 0;
            }
            return newNode;
        }

        private static void PruneCache(Dictionary<GreenNodeKey<NodeType>, WeakReference<SyntaxGreenNode>> cache)
        {
            var deadKeys = new List<GreenNodeKey<NodeType>>();
            foreach (var kvp in cache)
            {
                if (!kvp.Value.TryGetTarget(out _))
                {
                    deadKeys.Add(kvp.Key);
                }
            }
            foreach (var k in deadKeys)
            {
                cache.Remove(k);
            }
        }

        public static SyntaxGreenNode CreateTerminal(NodeStructure structure, string value, int ruleId, int width = -1)
          => Create(NodeType.None, structure, value, ruleId, width == -1 ? value.Length : width);
        
        public static SyntaxGreenNode FromLiteral(string text, int ruleId)
          =>  Create(NodeType.None, NodeStructure.Literal, text, ruleId, text.Length);

        public static SyntaxGreenNode FromText(string text, int ruleId)
          => Create(NodeType.None, NodeStructure.Token, text, ruleId, text.Length);

        public static SyntaxGreenNode FromInteger(long value, int ruleId)
        {
            var text = value.ToString();
            return Create(NodeType.None, NodeStructure.Token, text, ruleId, text.Length);
        }

        public static SyntaxGreenNode FromFloat(double value, int ruleId)
        {
            var text = value.ToString(System.Globalization.CultureInfo.InvariantCulture);
            return Create(NodeType.None, NodeStructure.Token, text, ruleId, text.Length);
        }

        public static SyntaxGreenNode FromByte(byte value, int ruleId)
        {
            var text = value.ToString();
            return Create(NodeType.None, NodeStructure.Token, text, ruleId, text.Length);
        }

        public static SyntaxGreenNode FromSByte(sbyte value, int ruleId)
        {
            var text = value.ToString();
            return Create(NodeType.None, NodeStructure.Token, text, ruleId, text.Length);
        }

        public static SyntaxGreenNode FromInt16(short value, int ruleId)
        {
            var text = value.ToString();
            return Create(NodeType.None, NodeStructure.Token, text, ruleId, text.Length);
        }

        public static SyntaxGreenNode FromUInt16(ushort value, int ruleId)
        {
            var text = value.ToString();
            return Create(NodeType.None, NodeStructure.Token, text, ruleId, text.Length);
        }

        public static SyntaxGreenNode FromInt32(int value, int ruleId)
        {
            var text = value.ToString();
            return Create(NodeType.None, NodeStructure.Token, text, ruleId, text.Length);
        }

        public static SyntaxGreenNode FromUInt32(uint value, int ruleId)
        {
            var text = value.ToString();
            return Create(NodeType.None, NodeStructure.Token, text, ruleId, text.Length);
        }

        public static SyntaxGreenNode FromInt64(long value, int ruleId)
        {
            var text = value.ToString();
            return Create(NodeType.None, NodeStructure.Token, text, ruleId, text.Length);
        }

        public static SyntaxGreenNode FromUInt64(ulong value, int ruleId)
        {
            var text = value.ToString();
            return Create(NodeType.None, NodeStructure.Token, text, ruleId, text.Length);
        }

        public static SyntaxGreenNode FromSingle(float value, int ruleId)
        {
            var text = value.ToString(System.Globalization.CultureInfo.InvariantCulture);
            return Create(NodeType.None, NodeStructure.Token, text, ruleId, text.Length);
        }

        public static SyntaxGreenNode FromDouble(double value, int ruleId)
        {
            var text = value.ToString(System.Globalization.CultureInfo.InvariantCulture);
            return Create(NodeType.None, NodeStructure.Token, text, ruleId, text.Length);
        }

        public static SyntaxGreenNode FromBoolean(bool value, int ruleId)
        {
            var text = value ? "true" : "false";
            return Create(NodeType.None, NodeStructure.Token, text, ruleId, text.Length);
        }
    }

    #region Rule Flattened Parser Engine

    public class ${rootName}Parser : IParserRunner
    {
        public static readonly Dictionary<int, string> QueryInfo = new Dictionary<int, string>
        {
__RULE_TOKEN_NAMES_INIT__
        };

        private static readonly Dictionary<int, int> RuleIdMapping = new Dictionary<int, int>
        {
${ruleIdMapping}
        };

        private static readonly Dictionary<int, int[]> RuleNextSiblings = new Dictionary<int, int[]>
        {
${ruleNextSiblingsMapping}
        };

        private static readonly HashSet<int> RuleIsLoop = new HashSet<int>
        {
${ruleIsLoopList}
        };

        private static readonly Dictionary<int, ExpectedRule[]> RuleExpectations = new Dictionary<int, ExpectedRule[]>
        {
${ruleExpectationsMapping}
        };

        // NodeType (the element's stable identity in a green node) to element id.
        // GreenNode.RuleId cannot be used for this: the node cache key omits it.
        private static readonly Dictionary<NodeType, int> ElementRuleIds = new Dictionary<NodeType, int>
        {
${elementRuleIdsMapping}
        };

${keywordTrieFields.size > 0 ? Array.from(keywordTrieFields.values()).join('\n') + '\n' : ''}${buildDefaultTriviaCanMatch()}
        HashSet<int> IParserRunner.RuleIsLoop => RuleIsLoop;
        Dictionary<int, int[]> IParserRunner.RuleNextSiblings => RuleNextSiblings;
        Dictionary<int, int> IParserRunner.RuleIdMapping => RuleIdMapping;
        Dictionary<int, ExpectedRule[]> IParserRunner.RuleExpectations => RuleExpectations;
        bool IParserRunner.TryGetElementRuleId(object typeObject, out int elementId)
        {
            if (typeObject is NodeType type && ElementRuleIds.TryGetValue(type, out elementId))
            {
                return true;
            }
            elementId = -1;
            return false;
        }

        public static NodeType GetNodeType(GreenNode node)
          => node is GreenNode<NodeType> typed ? typed.Type : NodeType.None;

        public static NodeType GetNodeType(RedNode node)
          => node?.Green is GreenNode<NodeType> typed ? typed.Type : NodeType.None;

${combinedRegexes.join("\n")}
        public ParseResult Parse(ITextDocument text, int offset, SpatialCSTIndex memo, ParserContext ctx)
           => Parse${rootName}(text, offset, memo, ctx);
        public ParseResult ParseRule(int ruleId, ITextDocument text, int offset, SpatialCSTIndex memo, ParserContext ctx)
        {
            switch (ruleId)
            {
${ruleCases}
                default: return null;
            }
        }
${parserMethods}
    }
  #endregion
}
`;

  let ruleTokenNamesInit = "";
  if (currentRuleTokenNames && currentRuleTokenNames.length > 0) {
    const seen = new Set<string>();
    const uniqueTokenNames: typeof currentRuleTokenNames = [];
    for (const item of currentRuleTokenNames) {
      const key = `${item.ruleId}:${item.tokenName}`;
      if (!seen.has(key)) {
        seen.add(key);
        uniqueTokenNames.push(item);
      }
    }
    ruleTokenNamesInit = uniqueTokenNames.map(r => `            { ${r.ruleId}, "${r.tokenName}" }`).join(",\n");
  }
  return parserCode.replace('__RULE_TOKEN_NAMES_INIT__', ruleTokenNamesInit).replace('__ELEMENT_RULE_IDS__', elementRuleIdsMapping);
}

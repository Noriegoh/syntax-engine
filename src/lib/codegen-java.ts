import { SyntaxElement, unwrapToken, NamedRegExp } from './syntax-element';
import javaCoreTemplate from './java-core.txt?raw';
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

// Java target emitter: a direct port of codegen-cs.ts. Java allows a single
// public top-level type per file, so the output is a FILE SET instead of one
// source file (see generateModularJava).
//
// Runtime conventions of the emitted Java (mirrors java-core.txt):
// - runtime types stay nested in SyntaxEngineCore and keep their C# names
//   (GreenNode, TypedGreenNode, NodeStructure, ParserExtensions, ...);
//   generated files import them with `import <pkg>.SyntaxEngineCore.*;`
// - runtime methods keep their C# names (MatchAndAddLiteral, TryRecover, ...)
// - properties that the runtime exposes as fields stay fields (GreenNode.Width,
//   ParseResult.Success, ParserContext.ForceRecover); accessor-backed ones use
//   their Java getter (ITextDocument.getLength(), RedNode.getChildren())
// - `ref`/`out` parameters become holder objects with a public `value` field:
//   IntRef, BoolRef, StringRef, GreenNodeRef and ParseResultRef
// - ParseResult has no constructor taking its fields, so C# object
//   initializers expand to `new ParseResult()` plus field assignments.

let specIdCounter = 0;
const nextSpecId = () => ++specIdCounter;

export let currentRuleTokenNames: { ruleId: number; tokenName: string }[] = [];

function getJavaPrimitiveType(primitiveType: string): string {
  switch (primitiveType) {
    case 'Integer': return 'int';
    case 'Float': return 'float';
    case 'Literal': return 'String';
    case 'Text': return 'String';
    case 'Byte': return 'byte';
    // Java has no signed/unsigned byte split: sbyte folds into byte.
    case 'SByte': return 'byte';
    case 'Int16': return 'short';
    // Java has no unsigned primitives: widen to the next signed type.
    case 'UInt16': return 'int';
    case 'Int32': return 'int';
    case 'UInt32': return 'long';
    case 'Int64': return 'long';
    case 'UInt64': return 'long';
    case 'Single': return 'float';
    case 'Double': return 'double';
    case 'Boolean': return 'boolean';
    default: return 'String';
  }
}

function generatePropertiesStrForGroups(
  propertyGroups: Map<string, { type: string, isList: boolean, ruleId: number, primitiveType?: string }>,
  elName: string
): string {
  return Array.from(propertyGroups.entries()).map(([label, mapping]) => {
     const capLabel = label.charAt(0).toUpperCase() + label.slice(1);
     if (mapping.isList) {
         return `        public List<${mapping.type}> ${label}() { return getChildren().stream().filter(${mapping.type}.class::isInstance).map(${mapping.type}.class::cast).collect(Collectors.toList()); }
         public ${elName}Node with${capLabel}(List<${mapping.type}> newChildren)
         {
             return this;
         }`;
     } else {
         if (mapping.primitiveType) {
             const primitiveJavaType = getJavaPrimitiveType(mapping.primitiveType);
             return `        public ${mapping.type} ${label}() { return getChildren().stream().filter(${mapping.type}.class::isInstance).map(${mapping.type}.class::cast).findFirst().orElse(null); }
         public ${elName}Node with${capLabel}(${primitiveJavaType} value)
         {
             var oldChildNode = this.${label}();
             var oldChild = oldChildNode != null ? oldChildNode.Green : null;
             var newGreen = Green.ReplaceChild(oldChild, SyntaxGreenNode.From${mapping.primitiveType}(value, oldChild != null ? oldChild.RuleId : ${mapping.ruleId}));
             return new ${elName}Node(newGreen, Parent, Offset);
         }`;
         } else {
             return `        public ${mapping.type} ${label}() { return getChildren().stream().filter(${mapping.type}.class::isInstance).map(${mapping.type}.class::cast).findFirst().orElse(null); }
         public ${elName}Node with${capLabel}(${mapping.type} newNode)
         {
             var oldChildNode = this.${label}();
             var oldChild = oldChildNode != null ? oldChildNode.Green : null;
             var newGreen = Green.ReplaceChild(oldChild, newNode != null ? newNode.Green : null);
             return new ${elName}Node(newGreen, Parent, Offset);
         }`;
         }
     }
  }).join("\n\n");
}


export function generateDFAJavaMethod(methodName: string, regex: RegExp, ruleId: number, type: 'Rule' | 'Spec'): string {
  const patternStr = regex.source;
  
  try {
    const { acceptingStateIds, transitions } = compileDFATransitions(regex);
    // Lazy patterns must stop at the first accepting position: a DFA naturally
    // finds the longest match, which would make /A[\s\S]*?B/ swallow to the
    // last B while the TS engine (a backtracking regex) stops at the first.
    const lazy = hasLazyQuantifier(regex);
    const acceptingCases = acceptingStateIds
      .map(id => lazy ? `                            case ${id}: finalMatchLength = i; break end_match;` : `                            case ${id}: finalMatchLength = i; break;`)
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
            conditions.push(`                        ${ifKeyword} (!(${exclStr})) { state = ${t.targetId}; break; } // Guarded fallback`);
          } else {
            conditions.push(`                        else { state = ${t.targetId}; break; } // Fallback transition`);
          }
        } else {
          const rangeExprs = t.ranges.map(charRangeExpr).filter(Boolean);
          if (rangeExprs.length === 0) continue;
          const condStr = rangeExprs.join(' || ');
          const ifKeyword = conditions.length === 0 ? 'if' : 'else if';
          conditions.push(`                        ${ifKeyword} (${condStr}) { state = ${t.targetId}; break; }`);
        }
      }
      
      if (conditions.length > 0) {
        const lastCond = conditions[conditions.length - 1];
        if (!lastCond.includes('// Fallback transition')) {
          conditions.push(`                        else break end_match;`);
        }
      } else {
        conditions.push(`                        break end_match;`);
      }
      
      transitionCasesList.push(`                    case ${trans.dStateId}:
${conditions.join('\n')}
`);
    }
    const transitionsCases = transitionCasesList.join('\n');
    
    return `
        private boolean ${methodName}(ITextDocument text, int offset, StringRef matchedValue)
        {
            matchedValue.value = "";
            int textLength = text.getLength();
            if (offset >= textLength) return false;
            String mem = text.GetText(offset, textLength - offset);
            String span = mem;
            int spanLength = span.length();
            int state = 0;
            int finalMatchLength = -1;
            int i = 0;
            end_match: {
                while (i < spanLength)
                {
                    switch (state)
                    {
${acceptingStatesCases}
                    }
                    char c = span.charAt(i);
                    switch (state)
                    {
${transitionsCases}
                        default: break end_match;
                    }
                    i++;
                }
                switch (state)
                {
${acceptingStatesCases}
                }
            }
            if (finalMatchLength != -1)
            {
                matchedValue.value = span.substring(0, finalMatchLength);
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
        // WARNING: DFA compilation failed for ${methodName} (Pattern: /${escapeRegex(regex)}/): ${escapedErrMsg}
        private static final Pattern Regex_Obj_${methodName} = Pattern.compile("^${escapeRegex(regex)}");
        private boolean ${methodName}(ITextDocument text, int offset, StringRef matchedValue)
        {
            matchedValue.value = "";
            if (offset >= text.getLength()) return false;
            String mem = text.GetText(offset, text.getLength() - offset);
            String slice = mem;
            var match = Regex_Obj_${methodName}.matcher(slice);
            if (match.find() && match.start() == 0)
            {
                matchedValue.value = match.group();
                return true;
            }
            return false;
        }
`;
  }
}

/**
 * Escapes regex pattern for Java string literals.
 */
function escapeRegex(pattern: RegExp): string {
  return pattern.source
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/\t/g, '\\t');
}
/**
 * Formats a speculative match in Java for nested rules like Choice, Optional, ZeroOrMore.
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
           currentOffset.value = ${leadSpec.newOffsetName};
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
           currentOffset.value = ${trailSpec.newOffsetName};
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
      // Arrays.asList (not List.of) because the guarded trivia slots can be null.
      astReassign = `if (${conditions.join(" || ")}) { ${astVar} = SyntaxGreenNode.Create(NodeType.${elName}, NodeStructure.Node, new ArrayList<>(Arrays.asList(${parts.join(", ")})), ${ruleId}, ${offsetVar} - startOffset_${varId}); }`;
    }
    code = `
      int startOffset_${varId} = currentOffset.value;
      ${leadCode}
      int savedOffsetBefInner_${varId} = currentOffset.value;
      ${innerSpec.code.trim()}
      boolean ${mVar} = ${innerSpec.matchedName};
      int ${offsetVar} = ${innerSpec.newOffsetName};
      ${astCode}
      if (${mVar}) {
          currentOffset.value = ${offsetVar};
          ${trailCode}
          ${offsetVar} = currentOffset.value;
          ${astReassign}
          currentOffset.value = startOffset_${varId};
      } else {
          currentOffset.value = startOffset_${varId};
      }
      int maxDep_${varId} = ${innerSpec.maxDepName};
    `;
    return { code, matchedName: mVar, parsedNodeName: astVar, newOffsetName: offsetVar, maxDepName: `maxDep_${varId}` };
  }

  if (pattern instanceof RegExp) {
    if (isSimpleCaseInsensitiveRegex(pattern)) {
      const esc = escapeString(pattern.source);
      code = `
                        GreenNodeRef ${astVar} = new GreenNodeRef();
                        IntRef ${offsetVar} = new IntRef();
                        boolean ${mVar} = ParserExtensions.SpeculativeMatchLiteral(text, SyntaxGreenNode::CreateTerminal, ${ruleId}, "${esc}", ${pattern.source.length}, true, currentOffset.value, localMaxOffset, ctx, ${astVar}, ${offsetVar});`;
    } else {
      const fnName = dfaMethodName || (getOrCreateDfaMethod ? getOrCreateDfaMethod(pattern, 'Spec', ruleId) : `MatchDFA_Spec_${ruleId}`);
      const dfaId = getDfaId ? getDfaId(pattern) : 0;
      code = `
                        GreenNodeRef ${astVar} = new GreenNodeRef();
                        IntRef ${offsetVar} = new IntRef();
                        boolean ${mVar} = ParserExtensions.SpeculativeMatchDfa(text, SyntaxGreenNode::CreateTerminal, ${ruleId}, ${dfaId}, this::${fnName}, currentOffset.value, localMaxOffset, ctx, ${astVar}, ${offsetVar});`;
    }
  } else if (pattern != null && typeof pattern === 'object' && 'literal' in pattern && 'pattern' in pattern) {
    const fnName = dfaMethodName || (getOrCreateDfaMethod ? getOrCreateDfaMethod(pattern.pattern, 'Spec', ruleId) : `MatchDFA_Spec_${ruleId}`);
    const targetLiteral = escapeString(pattern.literal);
    const dfaId = getDfaId ? getDfaId(pattern.pattern) : 0;
    code = `
                        GreenNodeRef ${astVar} = new GreenNodeRef();
                        IntRef ${offsetVar} = new IntRef();
                        boolean ${mVar} = ParserExtensions.SpeculativeMatchDfaStrict(text, SyntaxGreenNode::CreateTerminal, ${ruleId}, ${dfaId}, this::${fnName}, "${targetLiteral}", false, currentOffset.value, localMaxOffset, ctx, ${astVar}, ${offsetVar});`;
  } else if (typeof pattern === 'string') {
    const esc = escapeString(pattern);
    if (pattern.length === 1) {
      const charLit = esc === "\\\\" ? "\\\\" : esc.replace(/'/g, "\\'");
      code = `
                        GreenNodeRef ${astVar} = new GreenNodeRef();
                        IntRef ${offsetVar} = new IntRef();
                        boolean ${mVar} = ParserExtensions.SpeculativeMatchCharacter(text, SyntaxGreenNode::CreateTerminal, ${ruleId}, '${charLit}', "${esc}", false, currentOffset.value, localMaxOffset, ctx, ${astVar}, ${offsetVar});`;
    } else {
      code = `
                        GreenNodeRef ${astVar} = new GreenNodeRef();
                        IntRef ${offsetVar} = new IntRef();
                        boolean ${mVar} = ParserExtensions.SpeculativeMatchLiteral(text, SyntaxGreenNode::CreateTerminal, ${ruleId}, "${esc}", ${pattern.length}, false, currentOffset.value, localMaxOffset, ctx, ${astVar}, ${offsetVar});`;
    }
  } else {
    // SyntaxElement
    const cname = sanitize(pattern.name);
    childElements.add(cname);
    code = `
                        GreenNodeRef ${astVar} = new GreenNodeRef();
                        IntRef ${offsetVar} = new IntRef();
                        boolean ${mVar} = ParserExtensions.SpeculativeParseElement(text, SyntaxGreenNode::CreateTerminal, ${ruleId}, this::Parse${cname}, memo, currentOffset.value, localMaxOffset, ctx, ${astVar}, ${offsetVar});`;
  }
  return { code, matchedName: mVar, parsedNodeName: `${astVar}.value`, newOffsetName: `${offsetVar}.value`, maxDepName: "localMaxOffset.value" };
}

/**
 * Generates a helper SyntaxFactory class for manual, elegant AST construction.
 */
function generateSyntaxFactory(visibleElements: SyntaxElement[]): string {
  let factoryMethods: string[] = [];

  const javaKeywords = new Set([
    "abstract", "assert", "boolean", "break", "byte", "case", "catch", "char", "class", "const",
    "continue", "default", "do", "double", "else", "enum", "extends", "final", "finally", "float",
    "for", "goto", "if", "implements", "import", "instanceof", "int", "interface", "long", "native",
    "new", "package", "private", "protected", "public", "return", "short", "static", "strictfp",
    "super", "switch", "synchronized", "this", "throw", "throws", "transient", "try", "void",
    "volatile", "while", "true", "false", "null",
    // Restricted identifiers that are risky as names.
    "var", "record", "yield", "sealed", "permits", "_"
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
      if (javaKeywords.has(paramName)) {
        paramName = paramName + "_";
      }

      // Handle name collisions inside signature
      let checkName = paramName;
      let counter = 1;
      while (usedNames.has(checkName)) {
        checkName = paramName + counter;
        counter++;
      }
      usedNames.add(checkName);
      paramName = checkName;

      // Resolve Java Type
      let javaType = "RedNode";
      let isList = false;

      if (rule.type === 'zeroOrMore' || rule.type === 'oneOrMore' || rule.type === 'separatedBy') {
        isList = true;
        const leafValue = rule.type === 'separatedBy' ? (rule.value ? rule.value.item : null) : rule.value;
        if (leafValue instanceof SyntaxElement) {
          javaType = sanitize(leafValue.name) + "Node";
        } else if (Array.isArray(leafValue)) {
          const elNames = leafValue.filter((v: any) => v instanceof SyntaxElement).map((v: any) => sanitize(v.name) + "Node");
          if (elNames.length > 0) {
            const uniqueNames = Array.from(new Set(elNames));
            if (uniqueNames.length === 1) {
              javaType = uniqueNames[0];
            }
          }
        }
      } else {
        if (rule.primitiveType) {
          javaType = getJavaPrimitiveType(rule.primitiveType);
        } else if (rule.type === 'element' || rule.type === 'optional' || rule.type === 'assert') {
          const leafValue = rule.type === 'assert' ? rule.value : rule.value;
          if (leafValue instanceof SyntaxElement) {
            javaType = sanitize(leafValue.name) + "Node";
          }
        }
      }

      // If it's a regex rule or literalMatch with a label and no primitiveType, make it a string parameter
      if ((rule.type === 'regex' || rule.type === 'literalMatch' || rule.type === 'caseInsensitiveLiteralMatch') && !rule.primitiveType) {
        javaType = "String";
      }

      // Generate declaration. Java has no default parameter values, so the C#
      // "= null" defaults are dropped: every argument must be passed.
      let decl = "";
      if (isList) {
        decl = `List<${javaType}> ${paramName}`;
      } else {
        decl = `${javaType} ${paramName}`;
      }

      paramsList.push({ name: paramName, type: javaType, decl, rule });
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
          const javaType = param.type;
          if (rule.type === 'zeroOrMore' || rule.type === 'oneOrMore') {
            capacityTerms.push(`(${paramName} != null ? ${paramName}.size() : 0)`);
          } else if (rule.type === 'separatedBy') {
            capacityTerms.push(`(${paramName} != null ? ${paramName}.size() * 2 : 0)`);
          } else {
            capacityTerms.push("1");
          }
        }
      }
    }
    const capacityExpr = capacityTerms.join(" + ") || "0";
    bodyStatements.push(`            var children = new ArrayList<GreenNode>(${capacityExpr});`);

    // We step through ALL rules in order to construct the Green children array correctly
    for (const rule of el.rules) {
      if (rule.ignored) continue;

      if (rule.type === 'literal') {
        const esc = escapeString(rule.value);
        bodyStatements.push(`            children.add(SyntaxGreenNode.Create(NodeType.None, NodeStructure.Literal, "${esc}", ${rule.id}, ${rule.value.length}));`);
      } else if (rule.type === 'caseInsensitiveLiteral') {
        const esc = escapeString(rule.value.source);
        bodyStatements.push(`            children.add(SyntaxGreenNode.Create(NodeType.None, NodeStructure.Literal, "${esc}", ${rule.id}, ${rule.value.source.length}));`);
      } else if (rule.type === 'literalMatch' || rule.type === 'caseInsensitiveLiteralMatch') {
        const esc = escapeString(rule.value.literal);
        bodyStatements.push(`            children.add(SyntaxGreenNode.Create(NodeType.None, NodeStructure.Literal, "${esc}", ${rule.id}, ${rule.value.literal.length}));`);
      } else {
        // This rule is a parameter. Look up parameter from paramsList
        const param = paramsList.find(p => p.rule === rule);
        if (param) {
          const paramName = param.name;
          if (rule.type === 'zeroOrMore' || rule.type === 'oneOrMore') {
            bodyStatements.push(`            if (${paramName} != null)`);
            bodyStatements.push(`            {`);
            bodyStatements.push(`                for (var item : ${paramName})`);
            bodyStatements.push(`                {`);
            bodyStatements.push(`                    if (item != null) children.add(item.Green);`);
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
            bodyStatements.push(`                for (int i = 0; i < ${paramName}.size(); i++)`);
            bodyStatements.push(`                {`);
            bodyStatements.push(`                    if (i > 0)`);
            bodyStatements.push(`                    {`);
            bodyStatements.push(`                        children.add(SyntaxGreenNode.Create(NodeType.None, NodeStructure.Literal, "${escapeString(separatorChar)}", ${rule.id}, ${separatorChar.length}));`);
            bodyStatements.push(`                    }`);
            bodyStatements.push(`                    if (${paramName}.get(i) != null) children.add(${paramName}.get(i).Green);`);
            bodyStatements.push(`                }`);
            bodyStatements.push(`            }`);
          } else if (rule.primitiveType) {
            bodyStatements.push(`            children.add(SyntaxGreenNode.From${rule.primitiveType}(${paramName}, ${rule.id}));`);
          } else if (rule.type === 'regex' && !rule.primitiveType) {
            bodyStatements.push(`            children.add(SyntaxGreenNode.FromText(${paramName}, ${rule.id}));`);
          } else {
            bodyStatements.push(`            children.add(${paramName} != null ? ${paramName}.Green : null);`);
          }
        }
      }
    }

    bodyStatements.push("            int totalWidth = children.stream().mapToInt(c -> c != null ? c.Width : 0).sum();");
    bodyStatements.push(`            var parentGreen = SyntaxGreenNode.Create(NodeType.${elName}, NodeStructure.Node, children, 0, totalWidth);`);
    bodyStatements.push(`            return new ${elName}Node(parentGreen, null, 0);`);

    factoryMethods.push(`        public static ${elName}Node ${elName}(${sigStr})
        {
${bodyStatements.join("\n")}
        }`);
  }

  return `    public class SyntaxFactory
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
    visitorMethods.push(`        public void Visit${elName}(${elName}Node node)
        {
            VisitDefault(node);
        }`);
    rewriterMethods.push(`        public SyntaxRedNode Visit${elName}(${elName}Node node)
        {
            return VisitDefault(node);
        }`);
  }

  return `    public class SyntaxVisitor
    {
        public void Visit(RedNode node)
        {
            if (node instanceof SyntaxRedNode syntaxNode) syntaxNode.Accept(this);
        }

        public void VisitDefault(SyntaxRedNode node)
        {
            for (var child : node.getChildren())
            {
                Visit(child);
            }
        }

${visitorMethods.join("\n\n")}
    }

    public class SyntaxRewriter
    {
        public SyntaxRedNode Visit(RedNode node)
        {
            if (node instanceof SyntaxRedNode syntaxNode) return syntaxNode.Accept(this);
            return null;
        }

        public SyntaxRedNode VisitDefault(SyntaxRedNode node)
        {
            boolean anyChanged = false;
            var newChildren = new ArrayList<GreenNode>();
            
            var greenValue = node.Green.Value;
            // The C# "as List<GreenNode>" cast returns null on mismatch; Java casts
            // throw, so check the runtime type first.
            var greenList = greenValue instanceof List ? (List<GreenNode>) greenValue : null;
            if (greenList != null)
            {
                int redIndex = 0;
                for (var gChild : greenList)
                {
                    if (gChild == null)
                    {
                        newChildren.add(null);
                    }
                    else
                    {
                        var redChild = node.getChildren().get(redIndex);
                        var rewrittenChild = Visit(redChild);
                        if (rewrittenChild != redChild)
                        {
                            anyChanged = true;
                        }
                        newChildren.add(rewrittenChild != null ? rewrittenChild.Green : null);
                        redIndex++;
                    }
                }
            }

            if (anyChanged)
            {
                int totalWidth = newChildren.stream().mapToInt(c -> c != null ? c.Width : 0).sum();
                var newGreen = SyntaxGreenNode.Create(${rootName}Parser.GetNodeType(node.Green), node.Green.Structure, newChildren, node.getRuleId(), totalWidth);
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
export function generateStronglyTypedNodeClasses(rootElement: SyntaxElement, packageName: string = "syntaxengine"): string {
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

  return `package ${packageName};

import java.util.*;
import java.util.stream.*;
import ${packageName}.SyntaxEngineCore.*;

${enumsCode}${visibleElements.map(el => {
    const elName = sanitize(el.name);
    
    let propertiesStr = "";
    
    // Explicit field binding workflow (Method 2)
    const propertyGroups: Map<string, { type: string, isList: boolean, ruleId: number, primitiveType?: string }> = new Map();
    
    let hasExplicitBindings = false;
    for (const rule of el.rules) {
      if (rule.label && !rule.ignored) {
        hasExplicitBindings = true;
        let javaType = "RedNode";
        let isList = false;
        
        // Determine type based on rule content
        if (rule.type === 'zeroOrMore' || rule.type === 'oneOrMore' || rule.type === 'separatedBy') {
          isList = true;
          const leafValue = rule.type === 'separatedBy' ? rule.value.item : rule.value;
          if (leafValue instanceof SyntaxElement) {
            javaType = sanitize(leafValue.name) + "Node";
          } else if (Array.isArray(leafValue)) {
            const elNames = leafValue.filter(v => v instanceof SyntaxElement).map(v => sanitize(v.name) + "Node");
            if (elNames.length > 0) {
              const uniqueNames = Array.from(new Set(elNames));
              if (uniqueNames.length === 1) {
                javaType = uniqueNames[0];
              } else {
                javaType = "RedNode";
              }
            } else {
              javaType = "RedNode";
            }
          }
        } else if (rule.type === 'element' || rule.type === 'optional' || rule.type === 'assert') {
          const leafValue = rule.type === 'assert' ? rule.value : rule.value;
          if (leafValue instanceof SyntaxElement) {
            javaType = sanitize(leafValue.name) + "Node";
          }
        } else if (rule.type === 'choice') {
          javaType = "RedNode"; // General fallback
        }
        
        propertyGroups.set(rule.label, { type: javaType, isList, ruleId: rule.id, primitiveType: rule.primitiveType });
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
      propertiesStr = Array.from(childrenNodeTypes).map(childName => `        public ${childName}Node ${childName}() { return FindChild(${childName}Node.class); }\n        public List<${childName}Node> All_${childName}() { return FindChildren(${childName}Node.class); }`).join("\n\n");
    }

    // Enum helper logic inside the class
    let enumHelper = "";
    if (el.isEnumTarget && el.enumName) {
       enumHelper = `\n        private ${el.enumName} _kindCache = null;\n        public ${el.enumName} getKind()\n        {\n            if (_kindCache != null) return _kindCache;\n            String val = this.getValue();\n            ${el.enumName} result = ${el.enumName}.values().length > 0 ? ${el.enumName}.values()[0] : null;\n            // Unmatched values fall back to default (the first member).\n            for (${el.enumName} candidate : ${el.enumName}.values())\n            {\n                if (candidate.name().equalsIgnoreCase(val))\n                {\n                    result = candidate;\n                    break;\n                }\n            }\n            _kindCache = result;\n            return result;\n        }\n`;
    }

    return `    public class ${elName}Node extends SyntaxRedNode
    {
        public ${elName}Node(GreenNode green, RedNode parent, int offset)
        {
            super(green, parent, offset);
        }
${propertiesStr}${enumHelper}
        @Override public void Accept(SyntaxVisitor visitor) { visitor.Visit${elName}(this); }
        @Override public SyntaxRedNode Accept(SyntaxRewriter rewriter) { return rewriter.Visit${elName}(this); }
    }`;
  }).join("\n\n")}

${generateSyntaxFactory(visibleElements)}

${generateNodeVisitorAndRewriter(visibleElements, rootName)}
`;
}
export class JavaCodeGenerator extends BaseCodeGenerator {
  private packageName: string;

  constructor(rootElement: SyntaxElement, packageName: string = "syntaxengine") {
    super(rootElement);
    this.packageName = packageName;
  }

  public generate(): string {
    // Java cannot hold a whole program in one file. The primary output is the
    // grammar-specific parser file; generateModularJava returns the file set.
    const files = generateModularJava(this.rootElement, { package: this.packageName });
    const rootName = sanitize(this.rootElement.name);
    const mainFile = files.find(f => f.name === `${rootName}Parser.java`);
    return mainFile ? mainFile.content : files.map(f => f.content).join("\n");
  }
}

/**
 * Generates the complete, self-contained Java code string in Allman style.
 */
export function generateFullJava(rootElement: SyntaxElement, packageName: string = "syntaxengine"): string {
  const generator = new JavaCodeGenerator(rootElement, packageName);
  return generator.generate();
}
/**
 * Custom file export interface representing independent Java compiler files.
 */
export interface GeneratedFile {
  name: string;
  content: string;
}
/**
 * Splits a compilation unit into one file per public top-level type, as Java
 * requires. The shared package/import header is copied into every file. This
 * helper is Java-specific: there is no counterpart in codegen-cs.ts.
 */
function splitJavaCompilationUnit(source: string): GeneratedFile[] {
  const files: GeneratedFile[] = [];
  const n = source.length;
  let i = 0;
  let depth = 0;
  let typeStart = -1;
  let typeName = "";
  let atLineStart = true;
  let headerText = "";
  let headerFound = false;

  const skipQuoted = (quote: string): void => {
    i++;
    while (i < n) {
      const c = source[i];
      if (c === '\\') { i += 2; continue; }
      if (c === quote) { i++; return; }
      i++;
    }
  };

  while (i < n) {
    const ch = source[i];
    if (atLineStart && depth === 0 && typeStart === -1) {
      const m = /^[ \t]*(?:public\s+)?(?:abstract\s+|final\s+|sealed\s+)?(class|enum|interface)\s+([A-Za-z_$][A-Za-z0-9_$]*)/.exec(source.slice(i, i + 200));
      if (m) {
        if (!headerFound) {
          headerFound = true;
          const headerLines = source.slice(0, i)
            .split('\n')
            .filter(l => /^\s*(package|import)\b/.test(l))
            .map(l => l.trim());
          headerText = headerLines.length > 0 ? headerLines.join('\n') + '\n\n' : '';
        }
        typeStart = i;
        typeName = m[2];
      }
    }
    if (ch === '/' && source[i + 1] === '/') {
      const nl = source.indexOf('\n', i);
      i = nl === -1 ? n : nl;
      atLineStart = false;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2);
      i = end === -1 ? n : end + 2;
      atLineStart = false;
      continue;
    }
    if (ch === '"' || ch === "'") {
      skipQuoted(ch);
      atLineStart = false;
      continue;
    }
    if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0 && typeStart !== -1) {
        const typeCode = dedent(source.slice(typeStart, i + 1)).trimEnd();
        files.push({ name: `${typeName}.java`, content: `${headerText}${typeCode}\n` });
        typeStart = -1;
      }
    }
    atLineStart = ch === '\n';
    i++;
  }
  return files;
}

/**
 * Removes the common leading indentation from an emitted top-level type so the
 * file starts at column 0.
 */
function dedent(block: string): string {
  const lines = block.split('\n');
  let minIndent = Number.POSITIVE_INFINITY;
  for (const line of lines) {
    if (line.trim().length === 0) continue;
    minIndent = Math.min(minIndent, /^[ \t]*/.exec(line)![0].length);
  }
  if (!isFinite(minIndent) || minIndent === 0) return block;
  return lines.map(line => line.trim().length === 0 ? '' : line.slice(minIndent)).join('\n');
}
/**
 * Generates the Java program as independent compilation units (the C# target
 * emits two files; Java needs one per public top-level type).
 */
export function generateModularJava(
  rootElement: SyntaxElement,
  options: {
    package?: string;
  } = {}
): GeneratedFile[] {
  const pkg = options.package || "syntaxengine";
  const files: GeneratedFile[] = [];
  // 1. Core classes file
  files.push({
    name: "SyntaxEngineCore.java",
    content: generateCoreJavaCode(pkg)
  });
  // 2. Parser specific file, split into one file per public top-level type
  const parserCode = generateParserAndNodeJavaCode(rootElement, pkg);
  files.push(...splitJavaCompilationUnit(parserCode));
  // 3. Strongly-typed AST nodes, enums, factory and visitors
  const astCode = generateStronglyTypedNodeClasses(rootElement, pkg);
  files.push(...splitJavaCompilationUnit(astCode));
  return files;
}
/**
 * Generates core classes independently definitions for modular use.
 */
export function generateCoreJavaCode(packageName: string = "syntaxengine"): string {
  return javaCoreTemplate
    .replace('__PACKAGE_NAME__', packageName);
}

/**
 * Generates the specific Parser and and supporting AST Node structure.
 */
export function generateParserAndNodeJavaCode(rootElement: SyntaxElement, packageName: string = "syntaxengine"): string {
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
      ruleIdMappingEntries.push(`            Map.entry(${uId}, ${rule.id})`);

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
        `new ExpectedRule(${rule.id}, "${escapeString(d)}", "${escapeString(el.name)}")`
      );
      ruleExpectationEntries.push(`            Map.entry(${uId}, new ExpectedRule[] { ${templates.join(", ")} })`);
    });
  });

  const ruleNextSiblingsMapping = Array.from(nextSiblingsMap.entries()).map(([uId, sibSet]) => {
    const sortedSibIds = Array.from(sibSet);
    return `            Map.entry(${uId}, new int[] { ${sortedSibIds.join(', ')} })`;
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
    return `${rootName}Parser.GetNodeType(${varName})`;
  }

  function getIsValidNodeExpr(varName: string): string {
    return `(${varName}.Width > 0 || ${varName}.Structure == NodeStructure.Eof)`;
  }

  function getAddNodeIfValidCode(varName: string, listName: string = 'results'): string {
    return `if (${varName} != null && ${getIsValidNodeExpr(varName)}) ${listName}.add(${varName});`;
  }

  function getRemoveErrorsExpr(baseErrorsVar: string, countExpr?: string): string {
    const count = countExpr ?? `ctx.RecoveredErrors.size() - ${baseErrorsVar}`;
    return `ctx.RecoveredErrors.subList(${baseErrorsVar}, ${baseErrorsVar} + (${count})).clear();`;
  }

  function getTryRecoverExpr(rule: any, expectedMsgExpr: string, startOffsetExpr: string = 'currentOffset.value'): string {
    const ruleId = rule.id;
    const uniqueId = rule.uniqueId ?? rule.id;
    return `ParseResultRef failRes = new ParseResultRef();
                        if (!ParserExtensions.TryRecover(text, this, SyntaxGreenNode::CreateTerminal, ${startOffsetExpr}, ${ruleId}, ${uniqueId}, ${getRecoveryErrorExpr(rule, expectedMsgExpr)}, localMaxOffset, results, lastStructuralResultsCount, currentOffset, panicked, hasCommitted.value || isRoot, ctx, failRes))
                        return failRes.value;`;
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
  // Generate names and Java code for each unique pattern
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
    const dfaMethod = generateDFAJavaMethod(name, match.regex, fallbackRuleId, primaryType);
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
        .map(l => `Map.entry("${escapeString(l.text)}", ${l.alternative})`)
        .join(', ');
      const alwaysMask = data.always
        .filter(a => a < 64)
        .map(a => `1L << ${a}`)
        .join(' | ');
      keywordTrieFields.set(fieldName, `        private static final KeywordTrieNode ${fieldName} = KeywordTrieNode.Build(
            List.of(${literals}),
            ${alwaysMask || '0L'},
            ${data.hasWhitespaceLiteral ? 'true' : 'false'});`);
    }
    const maskVar = `keywordMask_${rule.id}`;
    const triviaArg = SyntaxElement.defaultLeadingTrivia ? 'getDefaultTriviaCanMatchFunc()' : 'null';
    return {
      maskVar,
      decl: `long ${maskVar} = (${armedExpr}) ? ~0L : ParserExtensions.KeywordCandidates(${fieldName}, text, currentOffset.value, ${triviaArg});`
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
            lines.push(`            if (${fn}(text, offset, new StringRef())) return true;`);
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
      return `        private boolean DefaultTriviaCanMatch(ITextDocument text, int offset) { return true; }
        private BiPredicate<ITextDocument, Integer> _defaultTriviaCanMatch;
        private BiPredicate<ITextDocument, Integer> getDefaultTriviaCanMatchFunc() { if (_defaultTriviaCanMatch == null) _defaultTriviaCanMatch = this::DefaultTriviaCanMatch; return _defaultTriviaCanMatch; }`;
    }
    return `        private boolean DefaultTriviaCanMatch(ITextDocument text, int offset)
        {
            if (offset >= text.getLength()) return true;
            char c = text.GetChar(offset);
${lines.join('\n')}
            return false;
        }
        private BiPredicate<ITextDocument, Integer> _defaultTriviaCanMatch;
        private BiPredicate<ITextDocument, Integer> getDefaultTriviaCanMatchFunc() { if (_defaultTriviaCanMatch == null) _defaultTriviaCanMatch = this::DefaultTriviaCanMatch; return _defaultTriviaCanMatch; }`;
  }
  // Core & custom nodes elements list mapping to Java NodeType enum
  const visibleParserElements = elements.filter(el => !el.isHiddenElement);
  const customNodeTypes = Array.from(new Set(visibleParserElements.map(el => sanitize(el.name))));
  // Generate switch cases for RedNode mapping
  const factoryCases = visibleParserElements.map(el => {
    const elName = sanitize(el.name);
    return `                case ${elName}: return new ${elName}Node(this, parent, offset);`;
  }).join("\n");
  // Generate rule-flattened parser methods for each element
  const parserMethods = elements.map(el => {
    const elName = sanitize(el.name);
    const childElements = new Set<string>();

    // Flatten rules inside sequence into linear Allman Java code
    const ruleBlocks = el.rules.map((rule, ruleIndex) => {
      const ruleId = rule.id;
      const uniqueId = rule.uniqueId ?? rule.id;
      
      const structUpdate = ``;
      const startOffsetForFailure = `currentOffset.value`;
      if (rule.type === 'literal') {
        const esc = escapeString(rule.value);
        if (rule.value.length === 1) {
          const charLit = esc === "\\\\" ? "\\\\" : esc.replace(/'/g, "\\'");
          return `
            ${getRuleComment(rule)}
            ParseResultRef failRes_${ruleId} = new ParseResultRef();
            if (!ParserExtensions.MatchAndAddCharacter(text, this, SyntaxGreenNode::CreateTerminal, ${ruleId}, ${uniqueId}, '${charLit}', "${esc}", false, currentOffset, hasCommitted, localMaxOffset, results, lastStructuralResultsCount, panicked, isRoot, ctx, ${getRecoveryErrorExpr(rule, `"Expected literal: ${esc}"`)}, failRes_${ruleId}))
                return failRes_${ruleId}.value;`;
        } else {
          return `
            ${getRuleComment(rule)}
            ParseResultRef failRes_${ruleId} = new ParseResultRef();
            if (!ParserExtensions.MatchAndAddLiteral(text, this, SyntaxGreenNode::CreateTerminal, ${ruleId}, ${uniqueId}, "${esc}", ${rule.value.length}, false, currentOffset, hasCommitted, localMaxOffset, results, lastStructuralResultsCount, panicked, isRoot, ctx, ${getRecoveryErrorExpr(rule, `"Expected literal: ${esc}"`)}, failRes_${ruleId}))
                return failRes_${ruleId}.value;`;
        }
      }
      if (rule.type === 'literalMatch') {
        const dfaMethodName = getOrCreateDfaMethod(rule.value.pattern, 'Rule', ruleId);
        const targetLiteral = escapeString(rule.value.literal);
        const dfaId = getDfaId(rule.value.pattern);
        return `
            ${getRuleComment(rule)}
            ParseResultRef failRes_${ruleId} = new ParseResultRef();
            if (!ParserExtensions.MatchAndAddDfaStrict(text, this, SyntaxGreenNode::CreateTerminal, ${ruleId}, ${uniqueId}, ${dfaId}, this::${dfaMethodName}, "${targetLiteral}", false, currentOffset, hasCommitted, localMaxOffset, results, lastStructuralResultsCount, panicked, isRoot, ctx, ${getRecoveryErrorExpr(rule, `"Expected strict literal: \\"${targetLiteral}\\""`)}, failRes_${ruleId}))
                return failRes_${ruleId}.value;`;
      }
      if (rule.type === 'caseInsensitiveLiteralMatch') {
        const dfaMethodName = getOrCreateDfaMethod(rule.value.pattern, 'Rule', ruleId);
        const targetLiteral = escapeString(rule.value.literal);
        const dfaId = getDfaId(rule.value.pattern);
        return `
            ${getRuleComment(rule)}
            ParseResultRef failRes_${ruleId} = new ParseResultRef();
            if (!ParserExtensions.MatchAndAddDfaStrict(text, this, SyntaxGreenNode::CreateTerminal, ${ruleId}, ${uniqueId}, ${dfaId}, this::${dfaMethodName}, "${targetLiteral}", true, currentOffset, hasCommitted, localMaxOffset, results, lastStructuralResultsCount, panicked, isRoot, ctx, ${getRecoveryErrorExpr(rule, `"Expected case-insensitive strict literal : \\"${targetLiteral}\\""`)}, failRes_${ruleId}))
                return failRes_${ruleId}.value;`;
      }
      if (rule.type === 'caseInsensitiveLiteral') {
        const esc = escapeString(rule.value.source);
        if (rule.value.source.length === 1) {
          const charLit = esc === "\\\\" ? "\\\\" : esc.replace(/'/g, "\\'");
          return `
            ${getRuleComment(rule)}
            ParseResultRef failRes_${ruleId} = new ParseResultRef();
            if (!ParserExtensions.MatchAndAddCharacter(text, this, SyntaxGreenNode::CreateTerminal, ${ruleId}, ${uniqueId}, '${charLit}', "${esc}", true, currentOffset, hasCommitted, localMaxOffset, results, lastStructuralResultsCount, panicked, isRoot, ctx, ${getRecoveryErrorExpr(rule, `"Expected case-insensitive literal: ${esc}"`)}, failRes_${ruleId}))
                return failRes_${ruleId}.value;`;
        } else {
          return `
            ${getRuleComment(rule)}
            ParseResultRef failRes_${ruleId} = new ParseResultRef();
            if (!ParserExtensions.MatchAndAddLiteral(text, this, SyntaxGreenNode::CreateTerminal, ${ruleId}, ${uniqueId}, "${esc}", ${rule.value.source.length}, true, currentOffset, hasCommitted, localMaxOffset, results, lastStructuralResultsCount, panicked, isRoot, ctx, ${getRecoveryErrorExpr(rule, `"Expected case-insensitive literal: ${esc}"`)}, failRes_${ruleId}))
                return failRes_${ruleId}.value;`;
        }
      }
      if (rule.type === 'regex') {
        const dfaMethodName = getOrCreateDfaMethod(rule.value, 'Rule', ruleId);
        const dfaId = getDfaId(rule.value);
        return `
            ${getRuleComment(rule)}
            ParseResultRef failRes_${ruleId} = new ParseResultRef();
            if (!ParserExtensions.MatchAndAddDfa(text, this, SyntaxGreenNode::CreateTerminal, ${ruleId}, ${uniqueId}, ${dfaId}, NodeStructure.Token, this::${dfaMethodName}, currentOffset, hasCommitted, localMaxOffset, results, lastStructuralResultsCount, panicked, isRoot, ctx, ${getRecoveryErrorExpr(rule, `"Expected match for pattern"`)}, failRes_${ruleId}))
                return failRes_${ruleId}.value;`;
      }
      if (rule.type === 'element') {
        const subName = sanitize(rule.value.name);
        childElements.add(subName);
        return `
            ${getRuleComment(rule)}
            ParseResultRef failRes_${ruleId} = new ParseResultRef();
            if (!ParserExtensions.ParseAndAddElement(text, this, SyntaxGreenNode::CreateTerminal, ${ruleId}, ${uniqueId}, this::Parse${subName}, memo, currentOffset, hasCommitted, localMaxOffset, results, lastStructuralResultsCount, panicked, isRoot, ctx, ${getRecoveryErrorExpr(rule, `"Expected sub-element ${rule.value.name}"`)}, failRes_${ruleId}))
                return failRes_${ruleId}.value;`;
      }
      if (rule.type === 'choice') {
        const patterns = rule.value as any[];
        const baseErrorsVar = `baseErrors_${ruleId}`;
        const expectedDesc = patterns.map(p => SyntaxElement.getPatternDescription(p)).join(", ");
        const expectedMsg = `Expected one of: ${expectedDesc}`;
        // A failed choice feeds its furthest-failure offset to recovery, so
        // dispatch is only used when this failure cannot recover.
        const keywordDispatch = buildKeywordDispatch(rule, 'hasCommitted.value || ctx.ForceRecover || isRoot');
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
                if (!choiceMatched_${ruleId}${keywordDispatch ? ` && (${keywordDispatch.maskVar} & (1L << ${altIdx})) != 0` : ''})
                {
                    ${spec.code.trim()}
                    if (${spec.matchedName})
                    {
                        int branchErrorsCount_${sId} = ctx.RecoveredErrors.size() - ${baseErrorsVar};
                        if (branchErrorsCount_${sId} == 0)
                        {
                            ${getAddNodeIfValidCode(spec.parsedNodeName)}
                            currentOffset.value = ${spec.newOffsetName};
                            hasCommitted.value = true;
                            choiceMatched_${ruleId} = true;
                        }
                        else
                        {
                            if (backupNode_${ruleId} == null)
                            {
                                backupNode_${ruleId} = ${spec.parsedNodeName};
                                backupOffset_${ruleId} = ${spec.newOffsetName};
                                backupErrors_${ruleId} = new ArrayList<>(ctx.RecoveredErrors.subList(${baseErrorsVar}, ${baseErrorsVar} + branchErrorsCount_${sId}));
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
            if (!panicked.value)
            {
                int startOffset_${ruleId} = currentOffset.value;
                boolean choiceMatched_${ruleId} = false;
                int ${baseErrorsVar} = ctx.RecoveredErrors.size();
                ${keywordDispatch ? keywordDispatch.decl : ''}
                GreenNode backupNode_${ruleId} = null;
                int backupOffset_${ruleId} = -1;
                List<ParseError> backupErrors_${ruleId} = null;
${choiceChecks.join("\n")}
                if (!choiceMatched_${ruleId} && backupNode_${ruleId} != null)
                {
                    ${getAddNodeIfValidCode(`backupNode_${ruleId}`)}
                    currentOffset.value = backupOffset_${ruleId};
                    hasCommitted.value = true;
                    ctx.RecoveredErrors.addAll(backupErrors_${ruleId});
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
            if (!panicked.value)
            {
                int startOffset_${ruleId} = currentOffset.value;
                int ${escErrorsVar} = ctx.RecoveredErrors.size();
                ${spec.code.trim()}
                if (${spec.matchedName})
                {
                    ${getAddNodeIfValidCode(spec.parsedNodeName)}
                    currentOffset.value = ${spec.newOffsetName};
                }
                else
                {
                    ${getRemoveErrorsExpr(escErrorsVar)}
                    currentOffset.value = startOffset_${ruleId};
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
                        int ${escErrorsVar}_branch = ctx.RecoveredErrors.size();
                        int savedOffset_${sId} = currentOffset.value;
                        ${spec.code.trim()}
                        boolean isBranchMatched_${sId} = false;
                        if (${spec.matchedName} && ${spec.newOffsetName} > savedOffset_${sId})
                        {
                            matchedValidationVar_${ruleId} = true;
                            matchedItems_${ruleId}[${idx}] = true;
                            ${getAddNodeIfValidCode(spec.parsedNodeName)}
                            currentOffset.value = ${spec.newOffsetName};
                            isBranchMatched_${sId} = true;
                        }
                        else
                        {
                            ${getRemoveErrorsExpr(`${escErrorsVar}_branch`)}
                            currentOffset.value = savedOffset_${sId};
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
                 boolean allRequiredMatched_${ruleId} = true;
                 String missingLabel_${ruleId} = "";
                 ${requiredChecks.join('\n')}
                 if (!allRequiredMatched_${ruleId})
                 {
                     results.subList(initialResultsCount_${ruleId}, results.size()).clear();
                     currentOffset.value = startOffset_${ruleId};
                     ${getTryRecoverExpr(rule, `"Missing required element in unordered list: " + missingLabel_${ruleId}`, `startOffset_${ruleId}`)}
                 }
          ` : '';

          return `
            ${getRuleComment(rule)}
            if (!panicked.value)
            {
                int startOffset_${ruleId} = currentOffset.value;
                int initialResultsCount_${ruleId} = results.size();
                boolean[] matchedItems_${ruleId} = new boolean[${patterns.length}];
                boolean matchedValidationVar_${ruleId} = true;
                
                while (matchedValidationVar_${ruleId} && currentOffset.value < text.getLength())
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
                    if (${keywordDispatch ? `(${keywordDispatch.maskVar} & (1L << ${idx})) != 0` : 'true'})
                    {
                        int beforeBranchOffset = currentOffset.value;
                        int ${escErrorsVar}_branch = ctx.RecoveredErrors.size();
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
                        if (matchedBranch) break matched_branch_${ruleId};
                    }
            `);
          });

          return `
              ${getRuleComment(rule)}
              if (!panicked.value)
              {
                  int startOffset_${ruleId} = currentOffset.value;
                  int startLoopOffset = currentOffset.value;
                  var loopResults = new ArrayList<GreenNode>(8);
                  while (currentOffset.value < text.getLength())
                  {
                      boolean matchedBranch = false;
                      GreenNode matchedNode = null;
                      int branchNewOffset = currentOffset.value;
                      ${keywordDispatch ? keywordDispatch.decl : ''}

                      matched_branch_${ruleId}: {
                          ${branchChecks.join("\n").trim()}
                      }

                      if (matchedBranch)
                      {
                          loopResults.add(matchedNode);
                          currentOffset.value = branchNewOffset;
                      }
                      else break;
                  }
                  if (loopResults.size() > 0)
                  {
                      results.add(SyntaxGreenNode.Create(NodeType.None, NodeStructure.ZeroOrMore, loopResults, ${ruleId}, currentOffset.value - startLoopOffset));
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
              if (!panicked.value)
              {
                  int startOffset_${ruleId} = currentOffset.value;
                  int startLoopOffset = currentOffset.value;
                  var loopResults = new ArrayList<GreenNode>(8);
                  while (currentOffset.value < text.getLength())
                  {
                      int beforeIterOffset = currentOffset.value;
                      int ${escErrorsVar} = ctx.RecoveredErrors.size();
                      ${spec.code.trim()}
                      if (${spec.matchedName} && ${spec.newOffsetName} > beforeIterOffset)
                      {
                          loopResults.add(${spec.parsedNodeName});
                          currentOffset.value = ${spec.newOffsetName};
                      }
                      else
                      {
                          ${getRemoveErrorsExpr(escErrorsVar)}
                          break;
                      }
                  }
                  if (loopResults.size() > 0)
                  {
                      results.add(SyntaxGreenNode.Create(NodeType.None, NodeStructure.ZeroOrMore, loopResults, ${ruleId}, currentOffset.value - startLoopOffset));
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
                    if (${keywordDispatch ? `(${keywordDispatch.maskVar} & (1L << ${idx})) != 0` : 'true'})
                    {
                        int beforeBranchOffset = currentOffset.value;
                        int ${escErrorsVar}_branch = ctx.RecoveredErrors.size();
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
                        if (matchedBranch) break matched_branch_${ruleId};
                    }
            `);
          });

          return `
              ${getRuleComment(rule)}
              if (!panicked.value)
              {
                  int startOffset_${ruleId} = currentOffset.value;
                  int startLoopOffset = currentOffset.value;
                  var loopResults = new ArrayList<GreenNode>(8);
                  while (currentOffset.value < text.getLength())
                  {
                      boolean matchedBranch = false;
                      GreenNode matchedNode = null;
                      int branchNewOffset = currentOffset.value;
                      ${keywordDispatch ? keywordDispatch.decl : ''}

                      matched_branch_${ruleId}: {
                          ${branchChecks.join("\n").trim()}
                      }

                      if (matchedBranch)
                      {
                          loopResults.add(matchedNode);
                          currentOffset.value = branchNewOffset;
                      }
                      else break;
                  }
                  if (loopResults.size() > 0)
                  {
                      results.add(SyntaxGreenNode.Create(NodeType.None, NodeStructure.OneOrMore, loopResults, ${ruleId}, currentOffset.value - startLoopOffset));
                      hasCommitted.value = true;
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
              if (!panicked.value)
              {
                  int startOffset_${ruleId} = currentOffset.value;
                  int startLoopOffset = currentOffset.value;
                  var loopResults = new ArrayList<GreenNode>(8);
                  while (currentOffset.value < text.getLength())
                  {
                      int beforeIterOffset = currentOffset.value;
                      int ${escErrorsVar} = ctx.RecoveredErrors.size();
                      ${spec.code.trim()}
                      if (${spec.matchedName} && ${spec.newOffsetName} > beforeIterOffset)
                      {
                          loopResults.add(${spec.parsedNodeName});
                          currentOffset.value = ${spec.newOffsetName};
                      }
                      else
                      {
                          ${getRemoveErrorsExpr(escErrorsVar)}
                          break;
                      }
                  }
                  if (loopResults.size() > 0)
                  {
                      results.add(SyntaxGreenNode.Create(NodeType.None, NodeStructure.OneOrMore, loopResults, ${ruleId}, currentOffset.value - startLoopOffset));
                      hasCommitted.value = true;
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
          seqCode = `boolean seqMatched_${ruleId} = true;\n`;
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
                    if (${spec.matchedName}) currentOffset.value = ${spec.newOffsetName};
                    else seqMatched_${ruleId} = false;
                }
              `;
            } else {
              seqCode += `
                if (seqMatched_${ruleId})
                {
                    ${spec.code.trim()}
                    if (${spec.matchedName}) currentOffset.value = ${spec.newOffsetName};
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
                StringRef matchedVal_${ruleId} = new StringRef();
                if (${dfaName}(text, scanOffset_${ruleId}, matchedVal_${ruleId})) scanOffset_${ruleId} += matchedVal_${ruleId}.value.length();`;
        } else if (typeof SyntaxElement.defaultLeadingTrivia === 'string') {
          const escTrivia = escapeString(SyntaxElement.defaultLeadingTrivia);
          triviaSkipCode = `
                if (ParserExtensions.MatchLiteral(text, scanOffset_${ruleId}, "${escTrivia}", ${SyntaxElement.defaultLeadingTrivia.length}, false)) scanOffset_${ruleId} += ${SyntaxElement.defaultLeadingTrivia.length};`;
        }

        return `
            ${getRuleComment(rule)}
            if (!panicked.value)
            {
                int ${escErrorsVar} = ctx.RecoveredErrors.size();
                int backupOffset_${ruleId} = currentOffset.value;
                int scanOffset_${ruleId} = currentOffset.value;
                // ----- SKIP TRIVIA START -----
                ${triviaSkipCode.trim()}
                // ----- SKIP TRIVIA END -----
                currentOffset.value = scanOffset_${ruleId};
                ${seqCode.trim()}
                currentOffset.value = backupOffset_${ruleId};
                if (${finalMatchCheck})
                {
                    ${getRemoveErrorsExpr(escErrorsVar)}
                    ParseResult notRes_${ruleId} = new ParseResult();
                    notRes_${ruleId}.Success = false;
                    notRes_${ruleId}.Error = "${escapeString(`Forbidden pattern${Array.isArray(rule.value) ? ' sequence' : ''} matched: ${(Array.isArray(rule.value) ? rule.value : [rule.value]).map((p: any) => SyntaxElement.getPatternDescription(p)).join(' ')}`)}";
                    notRes_${ruleId}.NewOffset = backupOffset_${ruleId};
                    notRes_${ruleId}.DependencyLimit = localMaxOffset.value;
                    notRes_${ruleId}.RuleId = ${ruleId};
                    return notRes_${ruleId};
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
          seqCode = `boolean seqMatched_${ruleId} = true;\n`;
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
                        currentOffset.value = ${spec.newOffsetName};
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
                        currentOffset.value = ${spec.newOffsetName};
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
                StringRef matchedVal_${ruleId} = new StringRef();
                if (${dfaName}(text, scanOffset_${ruleId}, matchedVal_${ruleId}))
                {
                    scanOffset_${ruleId} += matchedVal_${ruleId}.value.length();
                }`;
        } else if (typeof SyntaxElement.defaultLeadingTrivia === 'string') {
          const escTrivia = escapeString(SyntaxElement.defaultLeadingTrivia);
          triviaSkipCode = `
                final String litTrivia_${ruleId} = "${escTrivia}";
                if (ParserExtensions.MatchLiteral(text, scanOffset_${ruleId}, litTrivia_${ruleId}, ${SyntaxElement.defaultLeadingTrivia.length}, false))
                {
                    scanOffset_${ruleId} += ${SyntaxElement.defaultLeadingTrivia.length};
                }`;
        }

        return `
            ${getRuleComment(rule)}
            if (!panicked.value)
            {
                int ${escErrorsVar} = ctx.RecoveredErrors.size();
                int backupOffset_${ruleId} = currentOffset.value;
                int scanOffset_${ruleId} = currentOffset.value;
                // ----- SKIP TRIVIA START -----
                ${triviaSkipCode.trim()}
                // ----- SKIP TRIVIA END -----
                currentOffset.value = scanOffset_${ruleId};
                ${seqCode.trim()}
                currentOffset.value = backupOffset_${ruleId};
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
            if (!panicked.value)
            {
                int startOffset_${ruleId} = currentOffset.value;
                var listResults = new ArrayList<GreenNode>(8);
                
                int ${escErrorsVar}_first = ctx.RecoveredErrors.size();
                ${specItem1.code.trim()}
                if (${specItem1.matchedName})
                {
                    ${getAddNodeIfValidCode(specItem1.parsedNodeName, 'listResults')}
                    currentOffset.value = ${specItem1.newOffsetName};
                    ${structUpdate}

                    while (currentOffset.value < text.getLength())
                    {
                        int beforeSepOffset = currentOffset.value;
                        int ${escErrorsVar}_sep = ctx.RecoveredErrors.size();

                        ${specSep.code.trim()}
                        if (${specSep.matchedName})
                        {
                            int postSepOffset = ${specSep.newOffsetName};
                            int ${escErrorsVar}_item = ctx.RecoveredErrors.size();

                            int orig_currentOffset = currentOffset.value;
                            currentOffset.value = postSepOffset;
                            ${specItem2.code.trim()}
                            currentOffset.value = orig_currentOffset;

                            if (${specItem2.matchedName})
                            {
                                ${getAddNodeIfValidCode(specSep.parsedNodeName, 'listResults')}
                                ${getAddNodeIfValidCode(specItem2.parsedNodeName, 'listResults')}
                                currentOffset.value = ${specItem2.newOffsetName};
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

                    if (listResults.size() > 0)
                        results.add(SyntaxGreenNode.Create(NodeType.None, NodeStructure.ZeroOrMore, listResults, ${ruleId}, currentOffset.value - startOffset_${ruleId}));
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
            if (!panicked.value)
            {
                int startOffset_${ruleId} = currentOffset.value;
                localMaxOffset.value = Math.max(localMaxOffset.value, currentOffset.value + 1);
                if (currentOffset.value == text.getLength())
                {
                    results.add(SyntaxGreenNode.Create(NodeType.None, NodeStructure.Eof, null, ${ruleId}, 0));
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
        forceOpen = `boolean savedForce_${uniqueId} = ctx.ForceRecover;\n            ctx.ForceRecover = false;`;
        forceClose = `ctx.ForceRecover = savedForce_${uniqueId};`;
      } else if (rule.type === 'oneOrMore') {
        forceOpen = `boolean savedForce_${uniqueId} = ctx.ForceRecover;\n            int forceIteration_${uniqueId} = 0;`;
        forceClose = `ctx.ForceRecover = savedForce_${uniqueId};`;
        inner = codeBlock.replace(
          /while \(currentOffset\.value < text\.getLength\(\)\)\s*\{/,
          (m) => `${m}\n                      ctx.ForceRecover = forceIteration_${uniqueId}++ == 0 && savedForce_${uniqueId};`
        );
      }

      return `
            boolean prevForceRecover_${uniqueId} = ctx.ForceRecover;
            ctx.ForceRecover = prevForceRecover_${uniqueId} || hasCommitted.value;
            ctx.ActiveRuleStack.add(${uniqueId});
            try {
                  ${forceOpen}
                  ${inner}
                  ${forceClose}
            } finally {
                ctx.ActiveRuleStack.remove(ctx.ActiveRuleStack.size() - 1);
                ctx.ForceRecover = prevForceRecover_${uniqueId};
            }`;
    }).join("\n");
    const instantiator = `SyntaxGreenNode.Create(NodeType.${elName}, NodeStructure.Node, results, ruleId, currentOffset.value - offset)`;
    return `        public ParseResult Parse${elName}(ITextDocument text, int offset, SpatialCSTIndex memo, ParserContext ctx)
        {
            // Cooperative cancellation: one token read per element attempt.
            ctx.CheckCancellation(offset);
            // Profiling lives in a thin wrapper so the parse path stays unindented
            // and unchanged; the extra call is negligible next to an element parse.
            if (!ctx.Profile) return Parse${elName}Core(text, offset, memo, ctx);
            var profilerNode = ctx.BeginProfile("${elName}", offset);
            try { return Parse${elName}Core(text, offset, memo, ctx); } finally { ctx.EndProfile(profilerNode); }
        }
        private ParseResult Parse${elName}Core(ITextDocument text, int offset, SpatialCSTIndex memo, ParserContext ctx)
        {
            int ruleId = ${el.id};
            ParseResultRef cached = new ParseResultRef();
            if (memo.TryGet(ruleId, offset, cached))
            {
                if(cached.value != null)
                {
                    if (cached.value.RecoveredErrors != null)
                    {
                        // Mirror the TS engine: the cached errors were already added
                        // to ctx by the original parse, so re-adding them blindly
                        // duplicates every recovered error on a memo hit.
                        for (var err : cached.value.RecoveredErrors)
                        {
                            if (ctx.RecoveredErrors.stream().noneMatch(e -> e.Offset == err.Offset && e.Message.equals(err.Message)))
                            {
                                ctx.RecoveredErrors.add(err);
                            }
                        }
                    }
                    if (ctx.Profile) ctx.ProfileStack.get(ctx.ProfileStack.size() - 1).CacheHit = true;
                    return cached.value;
                }
            }
            IntRef currentOffset = new IntRef(offset);
            IntRef localMaxOffset = new IntRef(offset);
            var results = new ArrayList<GreenNode>(${el.rules.length});
            BoolRef panicked = new BoolRef(false);
            BoolRef hasCommitted = new BoolRef(false);
            int initialErrorsLength = ctx.RecoveredErrors.size();
            boolean isRoot = ${el === rootElement ? "true" : "false"};
            
            int lastStructuralOffset = offset;
            int lastStructuralResultsCount = 0;
${ruleBlocks}
            var nextRes = new ParseResult();
            nextRes.Success = true;
            nextRes.Node = ${instantiator};
            nextRes.NewOffset = currentOffset.value;
            nextRes.DependencyLimit = localMaxOffset.value;
            nextRes.RuleId = ruleId;
            nextRes.RecoveredErrors = ctx.RecoveredErrors.size() > initialErrorsLength ? new ArrayList<>(ctx.RecoveredErrors.subList(initialErrorsLength, ctx.RecoveredErrors.size())) : null;
            memo.Set(ruleId, offset, nextRes);
            return nextRes;
        }`;
  }).join("\n\n");
  const combinedRegexes = Array.from(new Set([...regexFields, ...speculativeRegexes]));

  const ruleCasesList = elements.map(el => {
    const elName = sanitize(el.name);
    return `                case RuleIdSpace.ElementCaseBase + ${el.id}: return Parse${elName}(text, offset, memo, ctx);`;
  });
  const elementRuleIdsMapping = elements.map(el => `            Map.entry(NodeType.${sanitize(el.name)}, ${el.id})`).join(",\n");
  const seenRuleCaseIds = new Set<number>();
  for (const rule of rules) {
    if (seenRuleCaseIds.has(rule.id)) continue;
    seenRuleCaseIds.add(rule.id);
    if (rule.type === 'element' && rule.value instanceof SyntaxElement) {
      ruleCasesList.push(`                case ${rule.id}: return Parse${sanitize(rule.value.name)}(text, offset, memo, ctx);`);
    } else if (rule.type === 'literal') {
      const lit = escapeString(rule.value);
      // Braces keep the local scoped to this case (Java switch cases share one scope).
      ruleCasesList.push(`                case ${rule.id}: {
                    if (ParserExtensions.MatchLiteral(text, offset, "${lit}", ${rule.value.length}, false)) { ParseResult res = new ParseResult(); res.Success = true; res.NewOffset = offset + ${rule.value.length}; return res; }
                    return null;
                }`);
    } else if (rule.type === 'caseInsensitiveLiteral') {
      const lit = escapeString(rule.value.source);
      ruleCasesList.push(`                case ${rule.id}: {
                    if (ParserExtensions.MatchLiteral(text, offset, "${lit}", ${rule.value.source.length}, true)) { ParseResult res = new ParseResult(); res.Success = true; res.NewOffset = offset + ${rule.value.source.length}; return res; }
                    return null;
                }`);
    } else if (rule.type === 'regex') {
      const dfaMethodName = getOrCreateDfaMethod(rule.value, 'Rule', rule.id);
      ruleCasesList.push(`                case ${rule.id}: {
                    StringRef mval_${rule.id} = new StringRef();
                    if (${dfaMethodName}(text, offset, mval_${rule.id})) { ParseResult res = new ParseResult(); res.Success = true; res.NewOffset = offset + mval_${rule.id}.value.length(); return res; }
                    return null;
                }`);
    } else if (rule.type === 'eof') {
      ruleCasesList.push(`                case ${rule.id}: {
                    if (offset == text.getLength()) { ParseResult res = new ParseResult(); res.Success = true; res.NewOffset = offset; return res; }
                    return null;
                }`);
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
  const parserCode = `package ${packageName};

import java.lang.ref.WeakReference;
import java.util.*;
import java.util.function.*;
import java.util.regex.*;
import ${packageName}.SyntaxEngineCore.*;

    public enum NodeType
    {
        None,
        ${customNodeTypes.join(",\n        ")}
    }

    public abstract class SyntaxRedNode extends RedNode
    {
      public SyntaxRedNode(GreenNode green, RedNode parent, int offset)
        { super(green, parent, offset); }
      
      public abstract void Accept(SyntaxVisitor visitor);
      public abstract SyntaxRedNode Accept(SyntaxRewriter rewriter);
    }

    public class GenericSyntaxRedNode extends SyntaxRedNode
    {
        public GenericSyntaxRedNode(GreenNode green, RedNode parent, int offset) { super(green, parent, offset); }

        @Override public void Accept(SyntaxVisitor visitor) { visitor.VisitDefault(this); }
        @Override public SyntaxRedNode Accept(SyntaxRewriter rewriter) { return rewriter.VisitDefault(this); }
    }

    public class SyntaxGreenNode extends TypedGreenNode<NodeType>
    {
        public SyntaxGreenNode(NodeType type, NodeStructure structure, Object value, int ruleId, int width)
        {
            super(value, ruleId, width, type, structure);
        }

        @Override public GreenNode CreateWith(NodeStructure structure, Object value, int width)
        {
            return Create(Type, structure, value, RuleId, width);
        }

        @Override public RedNode CreateRedNode(RedNode parent, int offset)
        {
            switch (Type)
            {
${factoryCases}
                default: return new GenericSyntaxRedNode(this, parent, offset);
            }
        }

        // Thread-local: parsing is typically per-thread and the lock on a shared
        // cache dominated the profile. Sharing across threads only saves memory.
        private static final ThreadLocal<Map<GreenNodeKey<NodeType>, WeakReference<SyntaxGreenNode>>> _greenNodeCache = new ThreadLocal<>();
        private static final ThreadLocal<Integer> _addedSincePrune = ThreadLocal.withInitial(() -> 0);

        public static SyntaxGreenNode Create(NodeType type, NodeStructure structure, Object value, int ruleId, int width)
        {
            GreenNodeKey<NodeType> key = new GreenNodeKey<NodeType>(type, structure, width, value);
            
            var cache = _greenNodeCache.get();
            if (cache == null)
            {
                cache = new HashMap<>();
                _greenNodeCache.set(cache);
            }
            var weakRef = cache.get(key);
            if (weakRef != null)
            {
                var cachedNode = weakRef.get();
                if (cachedNode != null)
                {
                    return cachedNode;
                }
            }
            var newNode = new SyntaxGreenNode(type, structure, value, ruleId, width);
            cache.put(key, new WeakReference<SyntaxGreenNode>(newNode));
            
            _addedSincePrune.set(_addedSincePrune.get() + 1);
            if (_addedSincePrune.get() > 5000)
            {
                PruneCache(cache);
                _addedSincePrune.set(0);
            }
            return newNode;
        }

        private static void PruneCache(Map<GreenNodeKey<NodeType>, WeakReference<SyntaxGreenNode>> cache)
        {
            var deadKeys = new ArrayList<GreenNodeKey<NodeType>>();
            for (var kvp : cache.entrySet())
            {
                if (kvp.getValue().get() == null)
                {
                    deadKeys.add(kvp.getKey());
                }
            }
            for (var k : deadKeys)
            {
                cache.remove(k);
            }
        }

        public static SyntaxGreenNode CreateTerminal(NodeStructure structure, String value, int ruleId)
        {
            return CreateTerminal(structure, value, ruleId, -1);
        }

        public static SyntaxGreenNode CreateTerminal(NodeStructure structure, String value, int ruleId, int width)
        {
            return Create(NodeType.None, structure, value, ruleId, width == -1 ? value.length() : width);
        }
        
        public static SyntaxGreenNode FromLiteral(String text, int ruleId)
        {
            return Create(NodeType.None, NodeStructure.Literal, text, ruleId, text.length());
        }

        public static SyntaxGreenNode FromText(String text, int ruleId)
        {
            return Create(NodeType.None, NodeStructure.Token, text, ruleId, text.length());
        }

        public static SyntaxGreenNode FromInteger(long value, int ruleId)
        {
            var text = Long.toString(value);
            return Create(NodeType.None, NodeStructure.Token, text, ruleId, text.length());
        }

        public static SyntaxGreenNode FromFloat(double value, int ruleId)
        {
            var text = Double.toString(value);
            return Create(NodeType.None, NodeStructure.Token, text, ruleId, text.length());
        }

        public static SyntaxGreenNode FromByte(byte value, int ruleId)
        {
            var text = Byte.toString(value);
            return Create(NodeType.None, NodeStructure.Token, text, ruleId, text.length());
        }

        public static SyntaxGreenNode FromSByte(byte value, int ruleId)
        {
            var text = Byte.toString(value);
            return Create(NodeType.None, NodeStructure.Token, text, ruleId, text.length());
        }

        public static SyntaxGreenNode FromInt16(short value, int ruleId)
        {
            var text = Short.toString(value);
            return Create(NodeType.None, NodeStructure.Token, text, ruleId, text.length());
        }

        public static SyntaxGreenNode FromUInt16(int value, int ruleId)
        {
            var text = Integer.toString(value);
            return Create(NodeType.None, NodeStructure.Token, text, ruleId, text.length());
        }

        public static SyntaxGreenNode FromInt32(int value, int ruleId)
        {
            var text = Integer.toString(value);
            return Create(NodeType.None, NodeStructure.Token, text, ruleId, text.length());
        }

        public static SyntaxGreenNode FromUInt32(long value, int ruleId)
        {
            var text = Long.toString(value);
            return Create(NodeType.None, NodeStructure.Token, text, ruleId, text.length());
        }

        public static SyntaxGreenNode FromInt64(long value, int ruleId)
        {
            var text = Long.toString(value);
            return Create(NodeType.None, NodeStructure.Token, text, ruleId, text.length());
        }

        public static SyntaxGreenNode FromUInt64(long value, int ruleId)
        {
            var text = Long.toString(value);
            return Create(NodeType.None, NodeStructure.Token, text, ruleId, text.length());
        }

        public static SyntaxGreenNode FromSingle(float value, int ruleId)
        {
            var text = Float.toString(value);
            return Create(NodeType.None, NodeStructure.Token, text, ruleId, text.length());
        }

        public static SyntaxGreenNode FromDouble(double value, int ruleId)
        {
            var text = Double.toString(value);
            return Create(NodeType.None, NodeStructure.Token, text, ruleId, text.length());
        }

        public static SyntaxGreenNode FromBoolean(boolean value, int ruleId)
        {
            var text = value ? "true" : "false";
            return Create(NodeType.None, NodeStructure.Token, text, ruleId, text.length());
        }
    }

    // region Rule Flattened Parser Engine

    public class ${rootName}Parser implements IParserRunner
    {
        // C# dictionary/set initializers become Map.ofEntries/Set.of wrapped in
        // the concrete HashMap/HashSet the IParserRunner contract exposes.
        public static final HashMap<Integer, String> QueryInfo = new HashMap<>(Map.ofEntries(
__RULE_TOKEN_NAMES_INIT__
        ));

        private static final HashMap<Integer, Integer> RuleIdMapping = new HashMap<>(Map.ofEntries(
${ruleIdMapping}
        ));

        private static final HashMap<Integer, int[]> RuleNextSiblings = new HashMap<>(Map.ofEntries(
${ruleNextSiblingsMapping}
        ));

        private static final HashSet<Integer> RuleIsLoop = new HashSet<>(Set.of(
${ruleIsLoopList}
        ));

        private static final HashMap<Integer, ExpectedRule[]> RuleExpectations = new HashMap<>(Map.ofEntries(
${ruleExpectationsMapping}
        ));

        // NodeType (the element's stable identity in a green node) to element id.
        // GreenNode.RuleId cannot be used for this: the node cache key omits it.
        private static final HashMap<NodeType, Integer> ElementRuleIds = new HashMap<>(Map.ofEntries(
${elementRuleIdsMapping}
        ));

${keywordTrieFields.size > 0 ? Array.from(keywordTrieFields.values()).join('\n') + '\n' : ''}${buildDefaultTriviaCanMatch()}
        @Override public HashSet<Integer> getRuleIsLoop() { return RuleIsLoop; }
        @Override public HashMap<Integer, int[]> getRuleNextSiblings() { return RuleNextSiblings; }
        @Override public HashMap<Integer, Integer> getRuleIdMapping() { return RuleIdMapping; }
        @Override public HashMap<Integer, ExpectedRule[]> getRuleExpectations() { return RuleExpectations; }
        @Override public boolean TryGetElementRuleId(Object typeObject, IntRef elementId)
        {
            if (typeObject instanceof NodeType type && ElementRuleIds.containsKey(type))
            {
                elementId.value = ElementRuleIds.get(type);
                return true;
            }
            elementId.value = -1;
            return false;
        }

        public static NodeType GetNodeType(GreenNode node)
        {
            return node != null && node.getTypeObject() instanceof NodeType typed ? typed : NodeType.None;
        }

        public static NodeType GetNodeType(RedNode node)
        {
            return node != null && node.Green != null && node.Green.getTypeObject() instanceof NodeType typed ? typed : NodeType.None;
        }

${combinedRegexes.join("\n")}
        @Override public ParseResult Parse(ITextDocument text, int offset, SpatialCSTIndex memo, ParserContext ctx)
        {
            return Parse${rootName}(text, offset, memo, ctx);
        }
        @Override public ParseResult ParseRule(int ruleId, ITextDocument text, int offset, SpatialCSTIndex memo, ParserContext ctx)
        {
            switch (ruleId)
            {
${ruleCases}
                default: return null;
            }
        }
${parserMethods}
    }
    // endregion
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
    ruleTokenNamesInit = uniqueTokenNames.map(r => `            Map.entry(${r.ruleId}, "${r.tokenName}")`).join(",\n");
  }
  return parserCode.replace('__RULE_TOKEN_NAMES_INIT__', ruleTokenNamesInit).replace('__ELEMENT_RULE_IDS__', elementRuleIdsMapping);
}

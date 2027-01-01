import { SyntaxElement, unwrapToken, NamedRegExp, RuleHelper } from './syntax-element';
import swiftCore from './swift-core.txt?raw';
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
  hasLazyQuantifier,
  DfaRegistry,
  GrammarAnalysis,
  getRuleComment,
  getRecoveryErrorExpr,
  getIsValidNodeExpr,
  charRangeExpr
} from './codegen-core';
import { isSimpleCaseInsensitiveRegex } from './utils';

let specIdCounter = 0;
const nextSpecId = () => ++specIdCounter;

export let currentRuleTokenNames: { ruleId: number; tokenName: string }[] = [];

function getSwiftPrimitiveType(primitiveType: string): string {
  switch (primitiveType) {
    case 'Integer':
    case 'Int32': return 'Int';
    case 'Float':
    case 'Single': return 'Float';
    case 'Literal':
    case 'Text': return 'String';
    case 'Byte': return 'UInt8';
    case 'SByte': return 'Int8';
    case 'Int16': return 'Int16';
    case 'UInt16': return 'UInt16';
    case 'UInt32': return 'UInt32';
    case 'Int64': return 'Int64';
    case 'UInt64': return 'UInt64';
    case 'Double': return 'Double';
    case 'Boolean': return 'Bool';
    default: return 'String';
  }
}

/**
 * Translates a C# char expression emitted by the shared helpers (formatChar /
 * charRangeExpr) into Swift: the runtime compares UTF-16 code units, so a
 * char literal becomes its numeric code unit and `(char)N` becomes `N`.
 */
function swiftCharExpr(expr: string | null): string | null {
  if (!expr) return null;
  return expr
    .replace(/\(char\)(\d+)/g, '$1')
    .replace(/'(\\[nrt'\\]|[^'])'/g, (_m, inner: string) => {
      switch (inner) {
        case '\\n': return '10';
        case '\\r': return '13';
        case '\\t': return '9';
        case "\\'": return '39';
        case '\\\\': return '92';
        default: return String(inner.charCodeAt(0));
      }
    });
}

function generatePropertiesStrForGroups(
  propertyGroups: Map<string, { type: string, isList: boolean, ruleId: number, primitiveType?: string }>,
  elName: string
): string {
  return Array.from(propertyGroups.entries()).map(([label, mapping]) => {
    const capLabel = label.charAt(0).toUpperCase() + label.slice(1);
    if (mapping.isList) {
      return `    var ${swiftName(label)}: [${mapping.type}] { Children.OfType(${mapping.type}.self) }

    func With${capLabel}(_ newChildren: [${mapping.type}]) -> ${elName}Node {
        return self
    }`;
    } else {
      if (mapping.primitiveType) {
        const primitiveSwiftType = getSwiftPrimitiveType(mapping.primitiveType);
        return `    var ${swiftName(label)}: ${mapping.type}? { Children.FirstOfType(${mapping.type}.self) }

    func With${capLabel}(_ value: ${primitiveSwiftType}) -> ${elName}Node {
        let oldChild = self.${swiftName(label)}?.Green
        let newGreen = Green.ReplaceChild(oldChild, SyntaxGreenNode.From${mapping.primitiveType}(value, oldChild?.RuleId ?? ${mapping.ruleId}))
        return ${elName}Node(newGreen, Parent, Offset)
    }`;
      } else {
        return `    var ${swiftName(label)}: ${mapping.type}? { Children.FirstOfType(${mapping.type}.self) }

    func With${capLabel}(_ newNode: ${mapping.type}?) -> ${elName}Node {
        let oldChild = self.${swiftName(label)}?.Green
        let newGreen = Green.ReplaceChild(oldChild, newNode?.Green)
        return ${elName}Node(newGreen, Parent, Offset)
    }`;
      }
    }
  }).join("\n\n");
}

export function generateDFASwiftMethod(methodName: string, regex: RegExp, ruleId: number, type: 'Rule' | 'Spec'): string {
  const patternStr = regex.source;

  try {
    const { acceptingStateIds, transitions } = compileDFATransitions(regex);
    // Lazy patterns must stop at the first accepting position: a DFA naturally
    // finds the longest match, which would make /A[\s\S]*?B/ swallow to the
    // last B while the TS engine (a backtracking regex) stops at the first.
    const lazy = hasLazyQuantifier(regex);
    const acceptingCases = acceptingStateIds
      .map(id => lazy
        ? `            case ${id}: finalMatchLength = i; endMatch = true`
        : `            case ${id}: finalMatchLength = i`)
      .join('\n');

    const transitionCasesList: string[] = [];
    for (const trans of transitions) {
      const conditions: string[] = [];
      for (const t of trans.targets) {
        if (t.isFallback) {
          const exclStr = t.excluded.map(r => swiftCharExpr(charRangeExpr(r))).filter(Boolean).join(' || ');
          if (exclStr.length > 0) {
            // Guarded fallback: still cheap, but never accepts excluded chars.
            const ifKeyword = conditions.length === 0 ? 'if' : 'else if';
            conditions.push(`                ${ifKeyword} !(${exclStr}) { state = ${t.targetId} } // Guarded fallback`);
          } else {
            conditions.push(`                else { state = ${t.targetId} } // Fallback transition`);
          }
        } else {
          const rangeExprs = t.ranges.map(r => swiftCharExpr(charRangeExpr(r))).filter(Boolean);
          if (rangeExprs.length === 0) continue;
          const condStr = rangeExprs.join(' || ');
          const ifKeyword = conditions.length === 0 ? 'if' : 'else if';
          conditions.push(`                ${ifKeyword} (${condStr}) { state = ${t.targetId} }`);
        }
      }

      if (conditions.length > 0) {
        const lastCond = conditions[conditions.length - 1];
        if (!lastCond.includes('// Fallback transition')) {
          conditions.push(`                else { endMatch = true }`);
        }
      } else {
        conditions.push(`                endMatch = true`);
      }

      transitionCasesList.push(`            case ${trans.dStateId}:
${conditions.join('\n')}
`);
    }
    const transitionsCases = transitionCasesList.join('\n');

    return `
    private func ${methodName}(_ text: ITextDocument, _ offset: Int) -> String? {
        let textLength = text.Length
        if offset >= textLength { return nil }
        let spanLength = textLength - offset
        var state = 0
        var finalMatchLength = -1
        var i = 0
        var endMatch = false
        while i < spanLength {
            switch state {
${acceptingCases}
            default: break
            }
            if endMatch { break }
            let c = text[offset + i]
            switch state {
${transitionsCases}
            default: endMatch = true
            }
            if endMatch { break }
            i += 1
        }
        if !endMatch {
            switch state {
${acceptingCases}
            default: break
            }
        }
        if finalMatchLength != -1 {
            return text.GetText(offset, finalMatchLength).ToString()
        }
        return nil
    }
`;
  } catch (err: any) {
    console.warn(`DFA compiler fallback for /${patternStr}/:`, err);
    const errMsg = err?.message || String(err);
    const errStackComment = err?.stack ? err.stack.split('\n').map((l: string) => `    // ${l}`).join('\n') : `    // No stack trace available`;
    const escapedErrMsg = escapeString(errMsg);
    return `
    // Regular Expression Fallback
    // DFA Compilation Failed: ${errMsg.replace(/\n/g, ' ')}
${errStackComment}
    // #warning "DFA compilation failed for ${methodName} (Pattern: /${escapeRegex(regex)}/): ${escapedErrMsg}"
    private static let Regex_Obj_${methodName}: NSRegularExpression = try! NSRegularExpression(pattern: "^${escapeSwiftRegex(regex)}")
    private func ${methodName}(_ text: ITextDocument, _ offset: Int) -> String? {
        if offset >= text.Length { return nil }
        let slice = text.GetText(offset, text.Length - offset).ToString()
        let ns = slice as NSString
        if let match = Regex_Obj_${methodName}.firstMatch(in: slice, range: NSRange(location: 0, length: ns.length)), match.range.location == 0 {
            return ns.substring(with: match.range)
        }
        return nil
    }
`;
  }
}

/**
 * Escapes regex pattern for C# verbatims (kept for the diagnostic comment).
 */
function escapeRegex(pattern: RegExp): string {
  return pattern.source.replace(/"/g, '""');
}

/**
 * Escapes a regex pattern for a Swift string literal.
 */
function escapeSwiftRegex(pattern: RegExp): string {
  return pattern.source
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/\t/g, '\\t');
}

/**
 * Formats a speculative match in Swift for nested rules like Choice, Optional, ZeroOrMore.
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
      if ${leadSpec.matchedName} {
          currentOffset = ${leadSpec.newOffsetName}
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
      if ${trailSpec.matchedName} {
          currentOffset = ${trailSpec.newOffsetName}
      }
      `;
    }

    const astCode = `var ${astVar}: GreenNode? = ${innerSpec.parsedNodeName}`;
    let astReassign = "";
    if ((leadSpec || trailSpec) && innerPattern instanceof SyntaxElement) {
      // The lead/trail trivia were consumed by this wrapper, so their nodes must be
      // kept in the tree; dropping them leaves a parent width larger than its children.
      // Zero-width trivia are skipped - the direct parse path does not record them either.
      const elName = sanitize(innerPattern.name);
      const parts: string[] = [];
      const conditions: string[] = [];
      if (leadSpec) {
        const cond = `(${leadSpec.matchedName} && ${leadSpec.parsedNodeName} != nil && ${leadSpec.parsedNodeName}!.Width > 0)`;
        conditions.push(cond);
        parts.push(`(${cond} ? ${leadSpec.parsedNodeName} : nil)`);
      }
      parts.push(innerSpec.parsedNodeName);
      if (trailSpec) {
        const cond = `(${trailSpec.matchedName} && ${trailSpec.parsedNodeName} != nil && ${trailSpec.parsedNodeName}!.Width > 0)`;
        conditions.push(cond);
        parts.push(`(${cond} ? ${trailSpec.parsedNodeName} : nil)`);
      }
      astReassign = `if ${conditions.join(" || ")} {
          ${astVar} = SyntaxGreenNode.Create(NodeType.${elName}, NodeStructure.Node, [${parts.join(", ")}] as [GreenNode?], ${ruleId}, ${offsetVar} - startOffset_${varId})
      }`;
    }
    code = `
      let startOffset_${varId} = currentOffset
      ${leadCode}
      let savedOffsetBefInner_${varId} = currentOffset
      ${innerSpec.code.trim()}
      let ${mVar} = ${innerSpec.matchedName}
      var ${offsetVar} = ${innerSpec.newOffsetName}
      ${astCode}
      if ${mVar} {
          currentOffset = ${offsetVar}
          ${trailCode}
          ${offsetVar} = currentOffset
          ${astReassign}
          currentOffset = startOffset_${varId}
      } else {
          currentOffset = startOffset_${varId}
      }
      let maxDep_${varId} = ${innerSpec.maxDepName}
    `;
    return { code, matchedName: mVar, parsedNodeName: astVar, newOffsetName: offsetVar, maxDepName: `maxDep_${varId}` };
  }

  if (pattern instanceof RegExp) {
    if (isSimpleCaseInsensitiveRegex(pattern)) {
      const esc = escapeString(pattern.source);
      code = `
      var ${astVar}: GreenNode? = nil
      var ${offsetVar} = 0
      let ${mVar} = ParserExtensions.SpeculativeMatchLiteral(text, SyntaxGreenNode.CreateTerminal, ${ruleId}, "${esc}", ${pattern.source.length}, true, currentOffset, &localMaxOffset, ctx, &${astVar}, &${offsetVar})`;
    } else {
      const fnName = dfaMethodName || (getOrCreateDfaMethod ? getOrCreateDfaMethod(pattern, 'Spec', ruleId) : `MatchDFA_Spec_${ruleId}`);
      const dfaId = getDfaId ? getDfaId(pattern) : 0;
      code = `
      var ${astVar}: GreenNode? = nil
      var ${offsetVar} = 0
      let ${mVar} = ParserExtensions.SpeculativeMatchDfa(text, SyntaxGreenNode.CreateTerminal, ${ruleId}, ${dfaId}, ${fnName}, currentOffset, &localMaxOffset, ctx, &${astVar}, &${offsetVar})`;
    }
  } else if (pattern != null && typeof pattern === 'object' && 'literal' in pattern && 'pattern' in pattern) {
    const fnName = dfaMethodName || (getOrCreateDfaMethod ? getOrCreateDfaMethod(pattern.pattern, 'Spec', ruleId) : `MatchDFA_Spec_${ruleId}`);
    const targetLiteral = escapeString(pattern.literal);
    const dfaId = getDfaId ? getDfaId(pattern.pattern) : 0;
    code = `
      var ${astVar}: GreenNode? = nil
      var ${offsetVar} = 0
      let ${mVar} = ParserExtensions.SpeculativeMatchDfaStrict(text, SyntaxGreenNode.CreateTerminal, ${ruleId}, ${dfaId}, ${fnName}, "${targetLiteral}", false, currentOffset, &localMaxOffset, ctx, &${astVar}, &${offsetVar})`;
  } else if (typeof pattern === 'string') {
    const esc = escapeString(pattern);
    if (pattern.length === 1) {
      code = `
      var ${astVar}: GreenNode? = nil
      var ${offsetVar} = 0
      let ${mVar} = ParserExtensions.SpeculativeMatchCharacter(text, SyntaxGreenNode.CreateTerminal, ${ruleId}, ${pattern.charCodeAt(0)}, "${esc}", false, currentOffset, &localMaxOffset, ctx, &${astVar}, &${offsetVar})`;
    } else {
      code = `
      var ${astVar}: GreenNode? = nil
      var ${offsetVar} = 0
      let ${mVar} = ParserExtensions.SpeculativeMatchLiteral(text, SyntaxGreenNode.CreateTerminal, ${ruleId}, "${esc}", ${pattern.length}, false, currentOffset, &localMaxOffset, ctx, &${astVar}, &${offsetVar})`;
    }
  } else {
    // SyntaxElement
    const cname = sanitize(pattern.name);
    childElements.add(cname);
    code = `
      var ${astVar}: GreenNode? = nil
      var ${offsetVar} = 0
      let ${mVar} = try ParserExtensions.SpeculativeParseElement(text, SyntaxGreenNode.CreateTerminal, ${ruleId}, Parse${cname}, memo, currentOffset, &localMaxOffset, ctx, &${astVar}, &${offsetVar})`;
  }
  return { code, matchedName: mVar, parsedNodeName: astVar, newOffsetName: offsetVar, maxDepName: "localMaxOffset" };
}

/**
 * Generates a helper SyntaxFactory enum for manual, elegant AST construction.
 */
function generateSyntaxFactory(visibleElements: SyntaxElement[]): string {
  const factoryMethods: string[] = [];

  const swiftKeywords = new Set([
    "associatedtype", "class", "deinit", "enum", "extension", "fileprivate", "func", "import",
    "init", "inout", "internal", "let", "open", "operator", "private", "precedencegroup",
    "protocol", "public", "rethrows", "static", "struct", "subscript", "typealias", "var",
    "break", "case", "catch", "continue", "default", "defer", "do", "else", "fallthrough",
    "for", "guard", "if", "in", "repeat", "return", "throw", "switch", "where", "while",
    "Any", "as", "await", "false", "is", "nil", "self", "Self", "super", "throws", "true",
    "try", "some", "any", "borrowing", "consuming", "each", "macro", "package"
  ]);

  for (const el of visibleElements) {
    const elName = sanitize(el.name);

    // We analyze the rules of el to extract signature parameters
    const paramsList: { name: string; type: string; decl: string; rule: any; nullable: boolean }[] = [];
    const usedNames = new Set<string>();

    for (const rule of el.rules) {
      if (rule.ignored) continue;

      // Determine parameter details if this rule is a parameter
      const isParam = RuleHelper.isParam(rule);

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
      if (swiftKeywords.has(paramName)) {
        paramName = "`" + paramName + "`";
      }

      // Handle name collisions inside signature
      const rawParamName = paramName.startsWith("`") ? paramName.slice(1, -1) : paramName;
      let checkName = rawParamName;
      let counter = 1;
      while (usedNames.has(checkName)) {
        checkName = rawParamName + counter;
        counter++;
      }
      usedNames.add(checkName);
      paramName = paramName.startsWith("`") ? "`" + checkName + "`" : checkName;

      // Resolve Swift type
      let swiftType = "RedNode";
      let isList = false;

      if (RuleHelper.isLoop(rule)) {
        isList = true;
        const leafValue = rule.type === 'separatedBy' ? (rule.value ? rule.value.item : null) : rule.value;
        if (leafValue instanceof SyntaxElement) {
          swiftType = sanitize(leafValue.name) + "Node";
        } else if (Array.isArray(leafValue)) {
          const elNames = leafValue.filter((v: any) => v instanceof SyntaxElement).map((v: any) => sanitize(v.name) + "Node");
          if (elNames.length > 0) {
            const uniqueNames = Array.from(new Set(elNames));
            if (uniqueNames.length === 1) {
              swiftType = uniqueNames[0];
            }
          }
        }
      } else {
        if (rule.primitiveType) {
          swiftType = getSwiftPrimitiveType(rule.primitiveType);
        } else if (RuleHelper.isDirectElementRule(rule)) {
          const leafValue = rule.type === 'assert' ? rule.value : rule.value;
          if (leafValue instanceof SyntaxElement) {
            swiftType = sanitize(leafValue.name) + "Node";
          }
        }
      }

      // If it's a regex rule or literalMatch with a label and no primitiveType, make it a string parameter
      if (RuleHelper.yieldsStringParam(rule)) {
        swiftType = "String";
      }

      // Generate declaration with defaults
      let decl = "";
      let nullable = false;
      if (isList) {
        decl = `_ ${paramName}: [${swiftType}]? = nil`;
        nullable = true;
      } else if (RuleHelper.isNullableParam(rule)) {
        decl = `_ ${paramName}: ${swiftType}? = nil`;
        nullable = true;
      } else if (swiftType === "String" || swiftType === "RedNode" || swiftType.endsWith("Node")) {
        decl = `_ ${paramName}: ${swiftType}? = nil`;
        nullable = true;
      } else {
        decl = `_ ${paramName}: ${swiftType}`;
      }

      paramsList.push({ name: paramName, type: swiftType, decl, rule, nullable });
    }

    // Now, build factory method body
    const sigStr = paramsList.map(p => p.decl).join(", ");

    let bodyStatements: string[] = [];
    // The C# emitter pre-sizes the children list from the rules; Swift arrays
    // grow on demand, so that capacity computation has no counterpart here.
    bodyStatements.push(`        var children: [GreenNode?] = []`);
    for (const rule of el.rules) {
      if (rule.ignored) continue;

      if (rule.type === 'literal') {
        const esc = escapeString(rule.value);
        bodyStatements.push(`        children.append(SyntaxGreenNode.Create(NodeType.None, NodeStructure.Literal, "${esc}", ${rule.id}, ${rule.value.length}))`);
      } else if (rule.type === 'caseInsensitiveLiteral') {
        const esc = escapeString(rule.value.source);
        bodyStatements.push(`        children.append(SyntaxGreenNode.Create(NodeType.None, NodeStructure.Literal, "${esc}", ${rule.id}, ${rule.value.source.length}))`);
      } else if (rule.type === 'literalMatch' || rule.type === 'caseInsensitiveLiteralMatch') {
        const esc = escapeString(rule.value.literal);
        bodyStatements.push(`        children.append(SyntaxGreenNode.Create(NodeType.None, NodeStructure.Literal, "${esc}", ${rule.id}, ${rule.value.literal.length}))`);
      } else {
        // This rule is a parameter. Look up parameter from paramsList
        const param = paramsList.find(p => p.rule === rule);
        if (param) {
          const paramName = param.name;
          if (RuleHelper.isSimpleRepetition(rule)) {
            bodyStatements.push(`        if let list = ${paramName} {`);
            bodyStatements.push(`            for item in list {`);
            bodyStatements.push(`                children.append(item.Green)`);
            bodyStatements.push(`            }`);
            bodyStatements.push(`        }`);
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
            bodyStatements.push(`        if let list = ${paramName} {`);
            bodyStatements.push(`            for i in 0..<list.count {`);
            bodyStatements.push(`                if i > 0 {`);
            bodyStatements.push(`                    children.append(SyntaxGreenNode.Create(NodeType.None, NodeStructure.Literal, "${escapeString(separatorChar)}", ${rule.id}, ${separatorChar.length}))`);
            bodyStatements.push(`                }`);
            bodyStatements.push(`                children.append(list[i].Green)`);
            bodyStatements.push(`            }`);
            bodyStatements.push(`        }`);
          } else if (rule.primitiveType) {
            bodyStatements.push(`        children.append(SyntaxGreenNode.From${rule.primitiveType}(${paramName}${param.nullable ? '!' : ''}, ${rule.id}))`);
          } else if (rule.type === 'regex' && !rule.primitiveType) {
            bodyStatements.push(`        children.append(SyntaxGreenNode.FromText(${paramName}${param.nullable ? '!' : ''}, ${rule.id}))`);
          } else {
            bodyStatements.push(`        children.append(${paramName}?.Green)`);
          }
        }
      }
    }

    bodyStatements.push("        let totalWidth = children.reduce(0) { $0 + ($1?.Width ?? 0) }");
    bodyStatements.push(`        let parentGreen = SyntaxGreenNode.Create(NodeType.${elName}, NodeStructure.Node, children, 0, totalWidth)`);
    bodyStatements.push(`        return ${elName}Node(parentGreen, nil, 0)`);

    factoryMethods.push(`    static func ${elName}(${sigStr}) -> ${elName}Node {
${bodyStatements.join("\n")}
    }`);
  }

  return `enum SyntaxFactory {
${factoryMethods.join("\n\n")}
}`;
}

/**
 * Swift keywords (plus `Type`, which Swift forbids as a type member name).
 * Declarations are backticked so the C# member names survive.
 */
const swiftReserved = new Set([
  "associatedtype", "class", "deinit", "enum", "extension", "fileprivate", "func", "import",
  "init", "inout", "internal", "let", "open", "operator", "private", "precedencegroup",
  "protocol", "public", "rethrows", "static", "struct", "subscript", "typealias", "var",
  "break", "case", "catch", "continue", "default", "defer", "do", "else", "fallthrough",
  "for", "guard", "if", "in", "repeat", "return", "throw", "switch", "where", "while",
  "Any", "as", "await", "false", "is", "nil", "self", "Self", "super", "throws", "true",
  "try", "some", "any", "borrowing", "consuming", "each", "macro", "package", "Type"
]);

function swiftName(name: string): string {
  return swiftReserved.has(name) ? '`' + name + '`' : name;
}

/**
 * Generates base NodeVisitor and NodeRewriter classes.
 */
function generateNodeVisitorAndRewriter(visibleElements: SyntaxElement[], rootName: string): string {
  const visitorMethods: string[] = [];
  const rewriterMethods: string[] = [];

  for (const el of visibleElements) {
    const elName = sanitize(el.name);
    visitorMethods.push(`    func Visit${elName}(_ node: ${elName}Node) {
        VisitDefault(node)
    }`);
    rewriterMethods.push(`    func Visit${elName}(_ node: ${elName}Node) -> SyntaxRedNode {
        return VisitDefault(node)
    }`);
  }

  return `class SyntaxVisitor {
    func Visit(_ node: RedNode) {
        if let syntaxNode = node as? SyntaxRedNode { syntaxNode.Accept(self) }
    }

    func VisitDefault(_ node: SyntaxRedNode) {
        for child in node.Children {
            Visit(child)
        }
    }

${visitorMethods.join("\n\n")}
}

class SyntaxRewriter {
    func Visit(_ node: RedNode) -> SyntaxRedNode? {
        if let syntaxNode = node as? SyntaxRedNode { return syntaxNode.AcceptRewriter(self) }
        return nil
    }

    func VisitDefault(_ node: SyntaxRedNode) -> SyntaxRedNode {
        var anyChanged = false
        var newChildren: [GreenNode?] = []

        if let greenList = node.Green.Value as? [GreenNode?] {
            var redIndex = 0
            for gChild in greenList {
                if gChild == nil {
                    newChildren.append(nil)
                } else {
                    let redChild = node.Children[redIndex]
                    let rewrittenChild = Visit(redChild)
                    if rewrittenChild !== redChild {
                        anyChanged = true
                    }
                    newChildren.append(rewrittenChild?.Green)
                    redIndex += 1
                }
            }
        }

        if anyChanged {
            let totalWidth = newChildren.reduce(0) { $0 + ($1?.Width ?? 0) }
            let newGreen = SyntaxGreenNode.Create(${rootName}Parser.GetNodeType(node.Green), node.Green.Structure, newChildren, node.RuleId, totalWidth)
            return newGreen.CreateRedNode(nil, 0) as! SyntaxRedNode
        }
        return node
    }

${rewriterMethods.join("\n\n")}
}`;
}

/**
 * Generates the strongly-typed AST node class structures.
 */
export function generateStronglyTypedNodeClasses(rootElement: SyntaxElement, moduleName: string = "SyntaxEngine"): string {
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
      const memberLines = enumValues.map(v => `    case ${swiftName(v)}`).join("\n");
      enumsCode += `enum ${el.enumName}: CaseIterable {\n${memberLines}${memberLines ? "\n" : ""}}\n\n`;
    }
  }

  const visibleElements = elements.filter(el => !el.isHiddenElement);

  return `${enumsCode}${visibleElements.map(el => {
    const elName = sanitize(el.name);

    let propertiesStr = "";

    // Explicit field binding workflow (Method 2)
    const propertyGroups: Map<string, { type: string, isList: boolean, ruleId: number, primitiveType?: string }> = new Map();

    let hasExplicitBindings = false;
    for (const rule of el.rules) {
      if (rule.label && !rule.ignored) {
        hasExplicitBindings = true;
        let swiftType = "RedNode";
        let isList = false;

        // Determine type based on rule content
        if (RuleHelper.isLoop(rule)) {
          isList = true;
          const leafValue = rule.type === 'separatedBy' ? rule.value.item : rule.value;
          if (leafValue instanceof SyntaxElement) {
            swiftType = sanitize(leafValue.name) + "Node";
          } else if (Array.isArray(leafValue)) {
            const elNames = leafValue.filter(v => v instanceof SyntaxElement).map(v => sanitize(v.name) + "Node");
            if (elNames.length > 0) {
              const uniqueNames = Array.from(new Set(elNames));
              if (uniqueNames.length === 1) {
                swiftType = uniqueNames[0];
              } else {
                swiftType = "RedNode";
              }
            } else {
              swiftType = "RedNode";
            }
          }
        } else if (RuleHelper.isDirectElementRule(rule)) {
          const leafValue = rule.type === 'assert' ? rule.value : rule.value;
          if (leafValue instanceof SyntaxElement) {
            swiftType = sanitize(leafValue.name) + "Node";
          }
        } else if (rule.type === 'choice') {
          swiftType = "RedNode"; // General fallback
        }

        propertyGroups.set(rule.label, { type: swiftType, isList, ruleId: rule.id, primitiveType: rule.primitiveType });
      }
    }

    if (hasExplicitBindings) {
      propertiesStr = generatePropertiesStrForGroups(propertyGroups, elName);
      // C# resolves `field:` query patterns through reflection on the node type.
      // Swift has no runtime property lookup, so the same lookup is emitted as
      // a name switch over this node's labeled properties.
      const fieldCases: string[] = [];
      for (const [label, mapping] of propertyGroups.entries()) {
        if (mapping.isList) {
          fieldCases.push(`        case "${label}":
            return FieldLookup(found: true, value: self.${swiftName(label)}.map { $0 as RedNode })`);
        } else {
          fieldCases.push(`        case "${label}":
            if let v = self.${swiftName(label)} { return FieldLookup(found: true, value: v) }
            return FieldLookup(found: true, value: nil)`);
        }
      }
      propertiesStr += `

    override func GetFieldValue(_ name: String) -> FieldLookup {
        switch name {
${fieldCases.join("\n")}
        default:
            return FieldLookup()
        }
    }`;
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
        } else if (RuleHelper.takesElementChildren(rule)) {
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
      propertiesStr = Array.from(childrenNodeTypes).map(childName => `    var ${childName}: ${childName}Node? { FindChild(${childName}Node.self) }

    var All_${childName}: [${childName}Node] { FindChildren(${childName}Node.self) }`).join("\n\n");
    }

    // Enum helper logic inside the class
    let enumHelper = "";
    if (el.isEnumTarget && el.enumName) {
      enumHelper = `
    private var _kindCache: ${el.enumName}? = nil

    var Kind: ${el.enumName} {
        if let cached = _kindCache { return cached }
        let val = self.Value
        // Unmatched values fall back to default (the first member).
        let result = ParseEnumOrFirst(${el.enumName}.self, val)
        _kindCache = result
        return result
    }
`;
    }

    return `class ${elName}Node: SyntaxRedNode {
    override init(_ green: GreenNode, _ parent: RedNode?, _ offset: Int) {
        super.init(green, parent, offset)
    }

${propertiesStr}${enumHelper}
    override func Accept(_ visitor: SyntaxVisitor) { visitor.Visit${elName}(self) }
    override func AcceptRewriter(_ rewriter: SyntaxRewriter) -> SyntaxRedNode { rewriter.Visit${elName}(self) }
}`;
  }).join("\n\n")}

${generateSyntaxFactory(visibleElements)}

${generateNodeVisitorAndRewriter(visibleElements, rootName)}`;
}

/**
 * Generates the specific Parser and supporting AST Node structure.
 */
export function generateParserAndNodeSwiftCode(rootElement: SyntaxElement, moduleName: string = "SyntaxEngine", includeProfiler: boolean = false): string {
  currentRuleTokenNames = [];
  const elements = collectElements(rootElement);
  const rootName = sanitize(rootElement.name);
  const regexFields: string[] = [];
  const speculativeRegexes: string[] = [];

  // Grammar analysis (shared across targets): unique ids, flat rules, next
  // siblings, loop rules, id mapping and expected descriptions.
  const analysis = new GrammarAnalysis(elements);
  const rules = analysis.rules;

  const ruleNextSiblingsMapping = Array.from(analysis.nextSiblings.entries()).map(([uId, sibSet]) => {
    const sortedSibIds = Array.from(sibSet);
    return `        ${uId}: [${sortedSibIds.join(', ')}]`;
  }).join(",\n");

  const ruleIsLoopList = Array.from(analysis.loopRules).map(uId => `        ${uId}`).join(",\n");

  const ruleFirstRangesMapping = Array.from(analysis.ruleFirstRanges.entries()).map(([uId, flat]) =>
    `        ${uId}: [${flat.join(', ')}]`
  ).join(",\n");

  const ruleIdMapping = analysis.ruleIdMapping
    .map(m => `        ${m.uniqueId}: ${m.ruleId}`)
    .join(",\n");
  const ruleExpectationsMapping = analysis.expectations.map(e => {
    const templates = e.descriptions.map(d =>
      `ExpectedRule(${e.rule.id}, "${escapeString(d)}", "${escapeString(e.elementName)}")`
    );
    return `        ${e.uniqueId}: [${templates.join(", ")}]`;
  }).join(",\n");

  function getAddNodeIfValidCode(varName: string, listName: string = 'results'): string {
    return `if let validNode = ${varName}, ${getIsValidNodeExpr('validNode')} { ${listName}.append(validNode) }`;
  }

  function getRemoveErrorsExpr(baseErrorsVar: string, countExpr?: string): string {
    const count = countExpr ?? `ctx.RecoveredErrors.count - ${baseErrorsVar}`;
    return `ctx.RecoveredErrors.removeSubrange(${baseErrorsVar}..<(${baseErrorsVar} + ${count}))`;
  }

  function getTryRecoverExpr(rule: any, expectedMsgExpr: string, startOffsetExpr: string = 'currentOffset'): string {
    const ruleId = rule.id;
    const uniqueId = rule.uniqueId ?? rule.id;
    return `var failRes_${ruleId}: ParseResult? = nil
                  let recovered_${ruleId} = try ParserExtensions.TryRecover(text, self, SyntaxGreenNode.CreateTerminal, ${startOffsetExpr}, ${ruleId}, ${uniqueId}, ${getRecoveryErrorExpr(rule, expectedMsgExpr)}, &localMaxOffset, &results, lastStructuralResultsCount, &currentOffset, &panicked, hasCommitted || isRoot, ctx, &failRes_${ruleId})
                  if !recovered_${ruleId} {
                      return failRes_${ruleId}
                  }`;
  }

  // DFA pattern registry (shared across targets): scans the grammar, assigns
  // ids, and holds the target-assigned method names.
  const dfaRegistry = new DfaRegistry();
  const getDfaId = (p: RegExp): number => dfaRegistry.getDfaId(p);

  for (const el of elements) {
    for (const rule of el.rules) {
      if (rule.tokenName) {
        currentRuleTokenNames.push({ ruleId: rule.id, tokenName: rule.tokenName });
      }
    }
  }
  dfaRegistry.scanGrammar(elements);

  // Generate names and Swift code for each unique pattern
  for (const [key, match] of dfaRegistry.registeredPatterns.entries()) {
    let name: string;
    if (match.overrideName) {
      name = `MatchDFA_${sanitize(match.overrideName)}`;
    } else {
      name = `MatchDFA_${getRegexGeneratedId(match.regex)}`;
    }
    dfaRegistry.setDfaMethodName(key, name);
    const fallbackRuleId = Array.from(match.ruleIds)[0] || 0;
    const primaryType = match.types.has('Rule') ? 'Rule' : 'Spec';
    const dfaMethod = generateDFASwiftMethod(name, match.regex, fallbackRuleId, primaryType);
    if (match.types.has('Rule')) {
      regexFields.push(dfaMethod);
    } else {
      speculativeRegexes.push(dfaMethod);
    }
  }
  function getOrCreateDfaMethod(p: RegExp, type: 'Rule' | 'Spec', fallbackRuleId: number): string {
    return dfaRegistry.getDfaMethodName(p) || `MatchDFA_${type}_${fallbackRuleId}`;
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
        .map(l => `("${escapeString(l.text)}", ${l.alternative})`)
        .join(', ');
      const alwaysMask = data.always
        .filter(a => a < 64)
        .map(a => `UInt64(1) << ${a}`)
        .join(' | ');
      keywordTrieFields.set(fieldName, `    private static let ${fieldName}: KeywordTrieNode = KeywordTrieNode.Build(
        [${literals}],
        ${alwaysMask || '0'},
        ${data.hasWhitespaceLiteral ? 'true' : 'false'})`);
    }
    const maskVar = `keywordMask_${rule.id}`;
    const triviaArg = SyntaxElement.defaultLeadingTrivia ? 'DefaultTriviaCanMatchFunc' : 'nil';
    return {
      maskVar,
      decl: `let ${maskVar}: UInt64 = (${armedExpr}) ? UInt64.max : ParserExtensions.KeywordCandidates(${rootName}Parser.${fieldName}, text, currentOffset, ${triviaArg})`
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
          .map(([s, e]) => (s === e ? `c == ${swiftCharExpr(formatChar(s))}` : `(c >= ${swiftCharExpr(formatChar(s))} && c <= ${swiftCharExpr(formatChar(e))})`))
          .join(' || ');
        lines.push(`        if ${cond} { return true }`);
      }
      for (const p of first.patterns) {
        if (p instanceof RegExp) {
          if (isSimpleCaseInsensitiveRegex(p)) {
            lines.push(`        if ParserExtensions.MatchLiteral(text, offset, "${escapeString(p.source)}", ${p.source.length}, true) { return true }`);
          } else if (dfaRegistry.hasDfaMethod(p)) {
            const fn = getOrCreateDfaMethod(p, 'Spec', 0);
            lines.push(`        if ${fn}(text, offset) != nil { return true }`);
          } else {
            alwaysTrue = true;
          }
        } else if (typeof p === 'string') {
          lines.push(`        if ParserExtensions.MatchLiteral(text, offset, "${escapeString(p)}", ${p.length}, false) { return true }`);
        } else {
          alwaysTrue = true;
        }
      }
    }
    if (alwaysTrue) {
      return `    func DefaultTriviaCanMatch(_ text: ITextDocument, _ offset: Int) -> Bool { return true }
    private var _defaultTriviaCanMatch: ((ITextDocument, Int) -> Bool)?
    private var DefaultTriviaCanMatchFunc: (ITextDocument, Int) -> Bool {
        if _defaultTriviaCanMatch == nil { _defaultTriviaCanMatch = DefaultTriviaCanMatch }
        return _defaultTriviaCanMatch!
    }`;
    }
    return `    func DefaultTriviaCanMatch(_ text: ITextDocument, _ offset: Int) -> Bool {
        if offset >= text.Length { return true }
        let c = text[offset]
${lines.join('\n')}
        return false
    }
    private var _defaultTriviaCanMatch: ((ITextDocument, Int) -> Bool)?
    private var DefaultTriviaCanMatchFunc: (ITextDocument, Int) -> Bool {
        if _defaultTriviaCanMatch == nil { _defaultTriviaCanMatch = DefaultTriviaCanMatch }
        return _defaultTriviaCanMatch!
    }`;
  }
  // Core & custom nodes elements list mapping to Swift NodeType enum
  const visibleParserElements = elements.filter(el => !el.isHiddenElement);
  const customNodeTypes = Array.from(new Set(visibleParserElements.map(el => sanitize(el.name))));
  // Generate switch cases for RedNode mapping
  const factoryCases = visibleParserElements.map(el => {
    const elName = sanitize(el.name);
    return `        case NodeType.${swiftName(elName)}: return ${elName}Node(self, parent, offset)`;
  }).join("\n");
  // Generate rule-flattened parser methods for each element
  const parserMethods = elements.map(el => {
    const elName = sanitize(el.name);
    const childElements = new Set<string>();

    // Flatten rules inside sequence into linear Swift code
    const ruleBlocks = el.rules.map((rule, ruleIndex) => {
      const ruleId = rule.id;
      const uniqueId = rule.uniqueId ?? rule.id;

      const structUpdate = ``;
      if (rule.type === 'literal') {
        const esc = escapeString(rule.value);
        if (rule.value.length === 1) {
          return `
            ${getRuleComment(rule)}
            var failRes_${ruleId}: ParseResult? = nil
            if !(try ParserExtensions.MatchAndAddCharacter(text, self, SyntaxGreenNode.CreateTerminal, ${ruleId}, ${uniqueId}, ${rule.value.charCodeAt(0)}, "${esc}", false, &currentOffset, &hasCommitted, &localMaxOffset, &results, lastStructuralResultsCount, &panicked, isRoot, ctx, ${getRecoveryErrorExpr(rule, `"Expected literal: ${esc}"`)}, &failRes_${ruleId})) {
                return failRes_${ruleId}
            }`;
        } else {
          return `
            ${getRuleComment(rule)}
            var failRes_${ruleId}: ParseResult? = nil
            if !(try ParserExtensions.MatchAndAddLiteral(text, self, SyntaxGreenNode.CreateTerminal, ${ruleId}, ${uniqueId}, "${esc}", ${rule.value.length}, false, &currentOffset, &hasCommitted, &localMaxOffset, &results, lastStructuralResultsCount, &panicked, isRoot, ctx, ${getRecoveryErrorExpr(rule, `"Expected literal: ${esc}"`)}, &failRes_${ruleId})) {
                return failRes_${ruleId}
            }`;
        }
      }
      if (rule.type === 'literalMatch') {
        const dfaMethodName = getOrCreateDfaMethod(rule.value.pattern, 'Rule', ruleId);
        const targetLiteral = escapeString(rule.value.literal);
        const dfaId = getDfaId(rule.value.pattern);
        return `
            ${getRuleComment(rule)}
            var failRes_${ruleId}: ParseResult? = nil
            if !(try ParserExtensions.MatchAndAddDfaStrict(text, self, SyntaxGreenNode.CreateTerminal, ${ruleId}, ${uniqueId}, ${dfaId}, ${dfaMethodName}, "${targetLiteral}", false, &currentOffset, &hasCommitted, &localMaxOffset, &results, lastStructuralResultsCount, &panicked, isRoot, ctx, ${getRecoveryErrorExpr(rule, `"Expected strict literal: \\"${targetLiteral}\\""`)}, &failRes_${ruleId})) {
                return failRes_${ruleId}
            }`;
      }
      if (rule.type === 'caseInsensitiveLiteralMatch') {
        const dfaMethodName = getOrCreateDfaMethod(rule.value.pattern, 'Rule', ruleId);
        const targetLiteral = escapeString(rule.value.literal);
        const dfaId = getDfaId(rule.value.pattern);
        return `
            ${getRuleComment(rule)}
            var failRes_${ruleId}: ParseResult? = nil
            if !(try ParserExtensions.MatchAndAddDfaStrict(text, self, SyntaxGreenNode.CreateTerminal, ${ruleId}, ${uniqueId}, ${dfaId}, ${dfaMethodName}, "${targetLiteral}", true, &currentOffset, &hasCommitted, &localMaxOffset, &results, lastStructuralResultsCount, &panicked, isRoot, ctx, ${getRecoveryErrorExpr(rule, `"Expected case-insensitive strict literal : \\"${targetLiteral}\\""`)}, &failRes_${ruleId})) {
                return failRes_${ruleId}
            }`;
      }
      if (rule.type === 'caseInsensitiveLiteral') {
        const esc = escapeString(rule.value.source);
        if (rule.value.source.length === 1) {
          return `
            ${getRuleComment(rule)}
            var failRes_${ruleId}: ParseResult? = nil
            if !(try ParserExtensions.MatchAndAddCharacter(text, self, SyntaxGreenNode.CreateTerminal, ${ruleId}, ${uniqueId}, ${rule.value.source.charCodeAt(0)}, "${esc}", true, &currentOffset, &hasCommitted, &localMaxOffset, &results, lastStructuralResultsCount, &panicked, isRoot, ctx, ${getRecoveryErrorExpr(rule, `"Expected case-insensitive literal: ${esc}"`)}, &failRes_${ruleId})) {
                return failRes_${ruleId}
            }`;
        } else {
          return `
            ${getRuleComment(rule)}
            var failRes_${ruleId}: ParseResult? = nil
            if !(try ParserExtensions.MatchAndAddLiteral(text, self, SyntaxGreenNode.CreateTerminal, ${ruleId}, ${uniqueId}, "${esc}", ${rule.value.source.length}, true, &currentOffset, &hasCommitted, &localMaxOffset, &results, lastStructuralResultsCount, &panicked, isRoot, ctx, ${getRecoveryErrorExpr(rule, `"Expected case-insensitive literal: ${esc}"`)}, &failRes_${ruleId})) {
                return failRes_${ruleId}
            }`;
        }
      }
      if (rule.type === 'regex') {
        const dfaMethodName = getOrCreateDfaMethod(rule.value, 'Rule', ruleId);
        const dfaId = getDfaId(rule.value);
        return `
            ${getRuleComment(rule)}
            var failRes_${ruleId}: ParseResult? = nil
            if !(try ParserExtensions.MatchAndAddDfa(text, self, SyntaxGreenNode.CreateTerminal, ${ruleId}, ${uniqueId}, ${dfaId}, NodeStructure.Token, ${dfaMethodName}, &currentOffset, &hasCommitted, &localMaxOffset, &results, lastStructuralResultsCount, &panicked, isRoot, ctx, ${getRecoveryErrorExpr(rule, `"Expected match for pattern"`)}, &failRes_${ruleId})) {
                return failRes_${ruleId}
            }`;
      }
      if (rule.type === 'element') {
        const subName = sanitize(rule.value.name);
        childElements.add(subName);
        return `
            ${getRuleComment(rule)}
            var failRes_${ruleId}: ParseResult? = nil
            if !(try ParserExtensions.ParseAndAddElement(text, self, SyntaxGreenNode.CreateTerminal, ${ruleId}, ${uniqueId}, Parse${subName}, memo, &currentOffset, &hasCommitted, &localMaxOffset, &results, lastStructuralResultsCount, &panicked, isRoot, ctx, ${getRecoveryErrorExpr(rule, `"Expected sub-element ${rule.value.name}"`)}, &failRes_${ruleId})) {
                return failRes_${ruleId}
            }`;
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
                if !choiceMatched_${ruleId}${keywordDispatch ? ` && (${keywordDispatch.maskVar} & (UInt64(1) << ${altIdx})) != 0` : ''} {
                    ${spec.code.trim()}
                    if ${spec.matchedName} {
                        let branchErrorsCount_${sId} = ctx.RecoveredErrors.count - ${baseErrorsVar}
                        if branchErrorsCount_${sId} == 0 {
                            ${getAddNodeIfValidCode(spec.parsedNodeName)}
                            currentOffset = ${spec.newOffsetName}
                            hasCommitted = true
                            choiceMatched_${ruleId} = true
                        } else {
                            if backupNode_${ruleId} == nil {
                                backupNode_${ruleId} = ${spec.parsedNodeName}
                                backupOffset_${ruleId} = ${spec.newOffsetName}
                                backupErrors_${ruleId} = Array(ctx.RecoveredErrors[${baseErrorsVar}..<(${baseErrorsVar} + branchErrorsCount_${sId})])
                            }
                            ${getRemoveErrorsExpr(baseErrorsVar, `branchErrorsCount_${sId}`)}
                        }
                    } else {
                        ${getRemoveErrorsExpr(baseErrorsVar)}
                    }
                }`);
        });
        return `
            ${getRuleComment(rule)}
            if !panicked {
                let startOffset_${ruleId} = currentOffset
                var choiceMatched_${ruleId} = false
                let ${baseErrorsVar} = ctx.RecoveredErrors.count
                ${keywordDispatch ? keywordDispatch.decl : ''}
                var backupNode_${ruleId}: GreenNode? = nil
                var backupOffset_${ruleId} = -1
                var backupErrors_${ruleId}: [ParseError]? = nil
${choiceChecks.join("\n")}
                if !choiceMatched_${ruleId} && backupNode_${ruleId} != nil {
                    ${getAddNodeIfValidCode(`backupNode_${ruleId}`)}
                    currentOffset = backupOffset_${ruleId}
                    hasCommitted = true
                    ctx.RecoveredErrors.append(contentsOf: backupErrors_${ruleId}!)
                    choiceMatched_${ruleId} = true
                }
                if !choiceMatched_${ruleId} {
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
            if !panicked {
                let startOffset_${ruleId} = currentOffset
                let ${escErrorsVar} = ctx.RecoveredErrors.count
                ${spec.code.trim()}
                if ${spec.matchedName} {
                    ${getAddNodeIfValidCode(spec.parsedNodeName)}
                    currentOffset = ${spec.newOffsetName}
                } else {
                    ${getRemoveErrorsExpr(escErrorsVar)}
                    currentOffset = startOffset_${ruleId}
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
                    if !matchedItems_${ruleId}[${idx}] {
                        let ${escErrorsVar}_branch = ctx.RecoveredErrors.count
                        let savedOffset_${sId} = currentOffset
                        ${spec.code.trim()}
                        var isBranchMatched_${sId} = false
                        if ${spec.matchedName} && ${spec.newOffsetName} > savedOffset_${sId} {
                            matchedValidationVar_${ruleId} = true
                            matchedItems_${ruleId}[${idx}] = true
                            ${getAddNodeIfValidCode(spec.parsedNodeName)}
                            currentOffset = ${spec.newOffsetName}
                            isBranchMatched_${sId} = true
                        } else {
                            ${getRemoveErrorsExpr(`${escErrorsVar}_branch`)}
                            currentOffset = savedOffset_${sId}
                        }

                        if isBranchMatched_${sId} { continue }
                    }`);
          });

          const requiredChecks: string[] = [];
          if (rule.requiredIndices && rule.requiredIndices.size > 0) {
            rule.requiredIndices.forEach((idx: number) => {
              const reqPattern = patterns[idx];
              const name = reqPattern instanceof SyntaxElement ? reqPattern.name : String(reqPattern);
              requiredChecks.push(`
                if !matchedItems_${ruleId}[${idx}] {
                    allRequiredMatched_${ruleId} = false
                    missingLabel_${ruleId} = "${escapeString(name)}"
                }`);
            });
          }

          const validationBlock = requiredChecks.length > 0 ? `
                var allRequiredMatched_${ruleId} = true
                var missingLabel_${ruleId} = ""
                ${requiredChecks.join('\n')}
                if !allRequiredMatched_${ruleId} {
                    results.removeSubrange(initialResultsCount_${ruleId}..<results.count)
                    currentOffset = startOffset_${ruleId}
                    ${getTryRecoverExpr(rule, `"Missing required element in unordered list: " + missingLabel_${ruleId}`, `startOffset_${ruleId}`)}
                }
                ` : '';

          return `
            ${getRuleComment(rule)}
            if !panicked {
                let startOffset_${ruleId} = currentOffset
                let initialResultsCount_${ruleId} = results.count
                var matchedItems_${ruleId} = [Bool](repeating: false, count: ${patterns.length})
                var matchedValidationVar_${ruleId} = true

                while matchedValidationVar_${ruleId} && currentOffset < text.Length {
                    matchedValidationVar_${ruleId} = false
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
                    if ${keywordDispatch ? `(${keywordDispatch.maskVar} & (UInt64(1) << ${idx})) != 0` : 'true'} {
                        let beforeBranchOffset = currentOffset
                        let ${escErrorsVar}_branch = ctx.RecoveredErrors.count
                        ${spec.code.trim()}
                        if ${spec.matchedName} && ${spec.newOffsetName} > beforeBranchOffset {
                            matchedBranch = true
                            matchedNode = ${spec.parsedNodeName}
                            branchNewOffset = ${spec.newOffsetName}
                        } else {
                            ${getRemoveErrorsExpr(`${escErrorsVar}_branch`)}
                        }
                        if matchedBranch { break matchedBranch_${ruleId} }
                    }
            `);
          });

          return `
              ${getRuleComment(rule)}
              if !panicked {
                  let startOffset_${ruleId} = currentOffset
                  let startLoopOffset = currentOffset
                  var loopResults: [GreenNode?] = []
                  while currentOffset < text.Length {
                      var matchedBranch = false
                      var matchedNode: GreenNode? = nil
                      var branchNewOffset = currentOffset
                      ${keywordDispatch ? keywordDispatch.decl : ''}

                      matchedBranch_${ruleId}: do {
                          ${branchChecks.join("\n").trim()}
                      }
                      if matchedBranch {
                          loopResults.append(matchedNode)
                          currentOffset = branchNewOffset
                      } else { break }
                  }
                  if !loopResults.isEmpty {
                      results.append(SyntaxGreenNode.Create(NodeType.None, NodeStructure.ZeroOrMore, loopResults, ${ruleId}, currentOffset - startLoopOffset))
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
              if !panicked {
                  let startOffset_${ruleId} = currentOffset
                  let startLoopOffset = currentOffset
                  var loopResults: [GreenNode?] = []
                  while currentOffset < text.Length {
                      let beforeIterOffset = currentOffset
                      let ${escErrorsVar} = ctx.RecoveredErrors.count
                      ${spec.code.trim()}
                      if ${spec.matchedName} && ${spec.newOffsetName} > beforeIterOffset {
                          loopResults.append(${spec.parsedNodeName})
                          currentOffset = ${spec.newOffsetName}
                      } else {
                          ${getRemoveErrorsExpr(escErrorsVar)}
                          break
                      }
                  }
                  if !loopResults.isEmpty {
                      results.append(SyntaxGreenNode.Create(NodeType.None, NodeStructure.ZeroOrMore, loopResults, ${ruleId}, currentOffset - startLoopOffset))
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
                    if ${keywordDispatch ? `(${keywordDispatch.maskVar} & (UInt64(1) << ${idx})) != 0` : 'true'} {
                        let beforeBranchOffset = currentOffset
                        let ${escErrorsVar}_branch = ctx.RecoveredErrors.count
                        ${spec.code.trim()}
                        if ${spec.matchedName} && ${spec.newOffsetName} > beforeBranchOffset {
                            matchedBranch = true
                            matchedNode = ${spec.parsedNodeName}
                            branchNewOffset = ${spec.newOffsetName}
                        } else {
                            ${getRemoveErrorsExpr(`${escErrorsVar}_branch`)}
                        }
                        if matchedBranch { break matchedBranch_${ruleId} }
                    }
            `);
          });

          return `
              ${getRuleComment(rule)}
              if !panicked {
                  let startOffset_${ruleId} = currentOffset
                  let startLoopOffset = currentOffset
                  var loopResults: [GreenNode?] = []
                  while currentOffset < text.Length {
                      var matchedBranch = false
                      var matchedNode: GreenNode? = nil
                      var branchNewOffset = currentOffset
                      ${keywordDispatch ? keywordDispatch.decl : ''}

                      matchedBranch_${ruleId}: do {
                          ${branchChecks.join("\n").trim()}
                      }
                      if matchedBranch {
                          loopResults.append(matchedNode)
                          currentOffset = branchNewOffset
                      } else { break }
                  }
                  if !loopResults.isEmpty {
                      results.append(SyntaxGreenNode.Create(NodeType.None, NodeStructure.OneOrMore, loopResults, ${ruleId}, currentOffset - startLoopOffset))
                      hasCommitted = true
                      ${structUpdate}
                  } else {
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
              if !panicked {
                  let startOffset_${ruleId} = currentOffset
                  let startLoopOffset = currentOffset
                  var loopResults: [GreenNode?] = []
                  while currentOffset < text.Length {
                      let beforeIterOffset = currentOffset
                      let ${escErrorsVar} = ctx.RecoveredErrors.count
                      ${spec.code.trim()}
                      if ${spec.matchedName} && ${spec.newOffsetName} > beforeIterOffset {
                          loopResults.append(${spec.parsedNodeName})
                          currentOffset = ${spec.newOffsetName}
                      } else {
                          ${getRemoveErrorsExpr(escErrorsVar)}
                          break
                      }
                  }
                  if !loopResults.isEmpty {
                      results.append(SyntaxGreenNode.Create(NodeType.None, NodeStructure.OneOrMore, loopResults, ${ruleId}, currentOffset - startLoopOffset))
                      hasCommitted = true
                      ${structUpdate}
                  } else {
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
          seqCode = `var seqMatched_${ruleId} = true\n`;
          patterns.forEach((p, idx) => {
            const sId = nextSpecId();
            let specificDfaName: string | undefined;
            if (p instanceof RegExp) {
              specificDfaName = getOrCreateDfaMethod(p, 'Spec', ruleId);
            }
            const spec = compileSpeculativeMatch(p, ruleId, sId, childElements, specificDfaName, getOrCreateDfaMethod, getDfaId);
            if (idx === 0) {
              seqCode += `
                do {
                    ${spec.code.trim()}
                    if ${spec.matchedName} { currentOffset = ${spec.newOffsetName} }
                    else { seqMatched_${ruleId} = false }
                }
              `;
            } else {
              seqCode += `
                if seqMatched_${ruleId} {
                    ${spec.code.trim()}
                    if ${spec.matchedName} { currentOffset = ${spec.newOffsetName} }
                    else { seqMatched_${ruleId} = false }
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
                let skipRes_${ruleId} = try Parse${triviaName}(text, scanOffset_${ruleId}, memo, ctx)!
                if skipRes_${ruleId}.Success { scanOffset_${ruleId} = skipRes_${ruleId}.NewOffset }`;
        } else if (SyntaxElement.defaultLeadingTrivia instanceof RegExp) {
          const dfaName = getOrCreateDfaMethod(SyntaxElement.defaultLeadingTrivia, 'Spec', ruleId);
          triviaSkipCode = `
                if let matchedVal_${ruleId} = ${dfaName}(text, scanOffset_${ruleId}) { scanOffset_${ruleId} += matchedVal_${ruleId}.utf16.count }`;
        } else if (typeof SyntaxElement.defaultLeadingTrivia === 'string') {
          const escTrivia = escapeString(SyntaxElement.defaultLeadingTrivia);
          triviaSkipCode = `
                if ParserExtensions.MatchLiteral(text, scanOffset_${ruleId}, "${escTrivia}", ${SyntaxElement.defaultLeadingTrivia.length}) { scanOffset_${ruleId} += ${SyntaxElement.defaultLeadingTrivia.length} }`;
        }

        const forbiddenMsg = escapeString(`Forbidden pattern${Array.isArray(rule.value) ? ' sequence' : ''} matched: ${(Array.isArray(rule.value) ? rule.value : [rule.value]).map((p: any) => SyntaxElement.getPatternDescription(p)).join(' ')}`);
        return `
            ${getRuleComment(rule)}
            if !panicked {
                let ${escErrorsVar} = ctx.RecoveredErrors.count
                let backupOffset_${ruleId} = currentOffset
                var scanOffset_${ruleId} = currentOffset
                // ----- SKIP TRIVIA START -----
                ${triviaSkipCode.trim()}
                // ----- SKIP TRIVIA END -----
                currentOffset = scanOffset_${ruleId}
                ${seqCode.trim()}
                currentOffset = backupOffset_${ruleId}
                if ${finalMatchCheck} {
                    ${getRemoveErrorsExpr(escErrorsVar)}
                    let forbidden = ParseResult()
                    forbidden.Success = false
                    forbidden.Error = "${forbiddenMsg}"
                    forbidden.NewOffset = backupOffset_${ruleId}
                    forbidden.DependencyLimit = localMaxOffset
                    forbidden.RuleId = ${ruleId}
                    return forbidden
                } else {
                    ${getRemoveErrorsExpr(escErrorsVar)}
                }
            }`;
      }
      if (rule.type === 'assert') {
        const escErrorsVar = `assertErrors_${ruleId}`;
        const isArray = Array.isArray(rule.value);

        let seqCode = "";
        let finalMatchCheck = "";
        if (isArray) {
          const patterns = rule.value as any[];
          seqCode = `var seqMatched_${ruleId} = true\n`;
          patterns.forEach((p, idx) => {
            const sId = nextSpecId();
            let specificDfaName: string | undefined;
            if (p instanceof RegExp) {
              specificDfaName = getOrCreateDfaMethod(p, 'Spec', ruleId);
            }
            const spec = compileSpeculativeMatch(p, ruleId, sId, childElements, specificDfaName, getOrCreateDfaMethod, getDfaId);
            if (idx === 0) {
              seqCode += `
                do {
                    ${spec.code.trim()}
                    if ${spec.matchedName} {
                        currentOffset = ${spec.newOffsetName}
                    } else {
                        seqMatched_${ruleId} = false
                    }
                }
              `;
            } else {
              seqCode += `
                if seqMatched_${ruleId} {
                    ${spec.code.trim()}
                    if ${spec.matchedName} {
                        currentOffset = ${spec.newOffsetName}
                    } else {
                        seqMatched_${ruleId} = false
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
                let skipRes_${ruleId} = try Parse${triviaName}(text, scanOffset_${ruleId}, memo, ctx)!
                if skipRes_${ruleId}.Success {
                    scanOffset_${ruleId} = skipRes_${ruleId}.NewOffset
                }`;
        } else if (SyntaxElement.defaultLeadingTrivia instanceof RegExp) {
          const dfaName = getOrCreateDfaMethod(SyntaxElement.defaultLeadingTrivia, 'Spec', ruleId);
          triviaSkipCode = `
                if let matchedVal_${ruleId} = ${dfaName}(text, scanOffset_${ruleId}) {
                    scanOffset_${ruleId} += matchedVal_${ruleId}.utf16.count
                }`;
        } else if (typeof SyntaxElement.defaultLeadingTrivia === 'string') {
          const escTrivia = escapeString(SyntaxElement.defaultLeadingTrivia);
          triviaSkipCode = `
                let litTrivia_${ruleId} = "${escTrivia}"
                if ParserExtensions.MatchLiteral(text, scanOffset_${ruleId}, litTrivia_${ruleId}, ${SyntaxElement.defaultLeadingTrivia.length}) {
                    scanOffset_${ruleId} += ${SyntaxElement.defaultLeadingTrivia.length}
                }`;
        }

        const assertMsg = escapeString(`Assertion${Array.isArray(rule.value) ? ' sequence' : ''} failed: expected ${(Array.isArray(rule.value) ? rule.value : [rule.value]).map((p: any) => SyntaxElement.getPatternDescription(p)).join(' ')}`);
        return `
            ${getRuleComment(rule)}
            if !panicked {
                let ${escErrorsVar} = ctx.RecoveredErrors.count
                let backupOffset_${ruleId} = currentOffset
                var scanOffset_${ruleId} = currentOffset
                // ----- SKIP TRIVIA START -----
                ${triviaSkipCode.trim()}
                // ----- SKIP TRIVIA END -----
                currentOffset = scanOffset_${ruleId}
                ${seqCode.trim()}
                currentOffset = backupOffset_${ruleId}
                if !${finalMatchCheck} {
                    ${getRemoveErrorsExpr(escErrorsVar)}
                    ${getTryRecoverExpr(rule, `"${assertMsg}"`)}
                } else {
                    ${getRemoveErrorsExpr(escErrorsVar)}
                }
            }`;
      }
      if (rule.type === 'separatedBy') {
        const { item, separator } = rule.value;
        const alternatives: any[] = Array.isArray(item) ? item : [item];
        const requiredIndices: number[] = rule.requiredIndices
          ? Array.from(rule.requiredIndices as Set<number>).sort((a, b) => a - b)
          : [];
        const allowTrailing = !!rule.value.allowTrailing;
        const allowLeading = !!rule.value.allowLeading;
        const escErrorsVar = `listErrors_${ruleId}`;
        const altName = (p: any) => p instanceof SyntaxElement ? p.name : SyntaxElement.getPatternDescription(p);

        // One speculative attempt per alternative, emitted for each position
        // (after a leading separator, first item, loop item).
        const makeItemAttempt = (suffix: string) => {
          const indexVar = `itemIndex_${ruleId}_${suffix}`;
          const nodeVar = `itemNode_${ruleId}_${suffix}`;
          const offsetVar = `itemOffset_${ruleId}_${suffix}`;
          let code = `var ${indexVar} = -1
                    var ${nodeVar}: GreenNode? = nil
                    var ${offsetVar} = currentOffset`;
          alternatives.forEach((alt, i) => {
            const sId = nextSpecId();
            let dfaName: string | undefined;
            if (alt instanceof RegExp) {
              dfaName = getOrCreateDfaMethod(alt, 'Spec', ruleId);
            }
            const spec = compileSpeculativeMatch(alt, ruleId, sId, childElements, dfaName, getOrCreateDfaMethod, getDfaId);
            code += `
                    ${i === 0 ? '' : `if ${indexVar} < 0 {`}
                    do {
                        let altErrors_${sId} = ctx.RecoveredErrors.count
                        ${spec.code.trim()}
                        if ${spec.matchedName} {
                            ${indexVar} = ${i}
                            ${nodeVar} = ${spec.parsedNodeName}
                            ${offsetVar} = ${spec.newOffsetName}
                        } else {
                            ${getRemoveErrorsExpr(`altErrors_${sId}`)}
                        }
                    }
                    ${i === 0 ? '' : '}'}`;
          });
          return { code, indexVar, nodeVar, offsetVar };
        };

        const commitItem = (attempt: { indexVar: string; nodeVar: string; offsetVar: string }) => `listCount_${ruleId} += 1
                        listSeen_${ruleId}[${attempt.indexVar}] = true
                        ${getAddNodeIfValidCode(attempt.nodeVar, 'listResults')}
                        currentOffset = ${attempt.offsetVar}`;

        const sIdSep = nextSpecId();
        let sepDfaName: string | undefined;
        if (separator instanceof RegExp) {
          sepDfaName = getOrCreateDfaMethod(separator, 'Spec', ruleId);
        }
        const specSep = compileSpeculativeMatch(separator, ruleId, sIdSep, childElements, sepDfaName, getOrCreateDfaMethod, getDfaId);

        const leadAttempt = makeItemAttempt('lead');
        const firstAttempt = makeItemAttempt('first');
        const loopAttempt = makeItemAttempt('loop');

        const requiredCheck = requiredIndices.length === 0 ? '' : `
                var missingLabel_${ruleId} = ""
                ${requiredIndices.map(idx => `if missingLabel_${ruleId} == "" && !listSeen_${ruleId}[${idx}] { missingLabel_${ruleId} = "${escapeString(altName(alternatives[idx]))}" }`).join('\n                ')}
                if listCount_${ruleId} > 0 && missingLabel_${ruleId} != "" {
                    listOk_${ruleId} = false
                    currentOffset = startOffset_${ruleId}
                    ${getRemoveErrorsExpr(escErrorsVar)}
                    ${getTryRecoverExpr(rule, `"Missing required element in separated list: " + missingLabel_${ruleId}`, `startOffset_${ruleId}`)}
                }`;

        return `
            ${getRuleComment(rule)}
            if !panicked {
                let startOffset_${ruleId} = currentOffset
                var listResults: [GreenNode?] = []
                let ${escErrorsVar} = ctx.RecoveredErrors.count
                var listCount_${ruleId} = 0
                var listSeen_${ruleId} = [Bool](repeating: false, count: ${alternatives.length})
                var firstItemDone_${ruleId} = false
                ${allowLeading ? `
                do {
                    let leadErrors_${ruleId} = ctx.RecoveredErrors.count
                    ${specSep.code.trim()}
                    if ${specSep.matchedName} {
                        let leadSepOffset_${ruleId} = ${specSep.newOffsetName}
                        let leadSepNode_${ruleId} = ${specSep.parsedNodeName}
                        currentOffset = leadSepOffset_${ruleId}
                        ${leadAttempt.code}
                        currentOffset = startOffset_${ruleId}
                        if ${leadAttempt.indexVar} >= 0 {
                            ${getAddNodeIfValidCode(`leadSepNode_${ruleId}`, 'listResults')}
                            ${commitItem(leadAttempt)}
                            firstItemDone_${ruleId} = true
                        } else {
                            ${getRemoveErrorsExpr(`leadErrors_${ruleId}`)}
                        }
                    }
                }` : ''}

                if !firstItemDone_${ruleId} {
                    let firstErrors_${ruleId} = ctx.RecoveredErrors.count
                    ${firstAttempt.code}
                    if ${firstAttempt.indexVar} >= 0 {
                        ${commitItem(firstAttempt)}
                    } else {
                        // Zero-or-more: an empty list is valid (e.g. {} or []).
                        ${getRemoveErrorsExpr(`firstErrors_${ruleId}`)}
                    }
                }

                while currentOffset < text.Length {
                    let beforeSepOffset_${ruleId} = currentOffset
                    let sepErrors_${ruleId} = ctx.RecoveredErrors.count
                    ${specSep.code.trim()}
                    if !${specSep.matchedName} {
                        ${getRemoveErrorsExpr(`sepErrors_${ruleId}`)}
                        break
                    }
                    let sepNodeOffset_${ruleId} = ${specSep.newOffsetName}
                    let sepNode_${ruleId} = ${specSep.parsedNodeName}
                    currentOffset = sepNodeOffset_${ruleId}
                    let itemErrors_${ruleId} = ctx.RecoveredErrors.count
                    ${loopAttempt.code}
                    currentOffset = beforeSepOffset_${ruleId}
                    if ${loopAttempt.indexVar} >= 0 {
                        ${getAddNodeIfValidCode(`sepNode_${ruleId}`, 'listResults')}
                        ${commitItem(loopAttempt)}
                        if currentOffset <= beforeSepOffset_${ruleId} { break }
                    } else {
                        ${getRemoveErrorsExpr(`itemErrors_${ruleId}`)}
                        ${allowTrailing ? `${getAddNodeIfValidCode(`sepNode_${ruleId}`, 'listResults')}
                        currentOffset = sepNodeOffset_${ruleId}` : getRemoveErrorsExpr(`sepErrors_${ruleId}`)}
                        break
                    }
                }

                var listOk_${ruleId} = true
                ${requiredCheck}

                if listOk_${ruleId} && !listResults.isEmpty {
                    results.append(SyntaxGreenNode.Create(NodeType.None, NodeStructure.ZeroOrMore, listResults, ${ruleId}, currentOffset - startOffset_${ruleId}))
                }
            }`;
      }
      if (rule.type === 'eof') {
        return `
            ${getRuleComment(rule)}
            if !panicked {
                let startOffset_${ruleId} = currentOffset
                localMaxOffset = Max(localMaxOffset, currentOffset + 1)
                if currentOffset == text.Length {
                    results.append(SyntaxGreenNode.Create(NodeType.None, NodeStructure.Eof, nil, ${ruleId}, 0))
                } else {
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
      if (RuleHelper.resetsForceRecover(rule)) {
        forceOpen = `let savedForce_${uniqueId} = ctx.ForceRecover
                ctx.ForceRecover = false`;
        forceClose = `ctx.ForceRecover = savedForce_${uniqueId}`;
      } else if (rule.type === 'oneOrMore') {
        forceOpen = `let savedForce_${uniqueId} = ctx.ForceRecover
                var forceIteration_${uniqueId} = 0`;
        forceClose = `ctx.ForceRecover = savedForce_${uniqueId}`;
        inner = codeBlock.replace(
          /while currentOffset < text\.Length \{/,
          (m) => `${m}
                      ctx.ForceRecover = forceIteration_${uniqueId} == 0 && savedForce_${uniqueId}
                      forceIteration_${uniqueId} += 1`
        );
      }

      // C# relies on try/finally here; Swift's defer inside a do block has the
      // same scope, including on `return` and thrown errors.
      return `
            let prevForceRecover_${uniqueId} = ctx.ForceRecover
            ctx.ForceRecover = prevForceRecover_${uniqueId} || hasCommitted
            ctx.ActiveRuleStack!.append(${uniqueId})
            do {
                defer {
                    ctx.ActiveRuleStack!.removeLast()
                    ctx.ForceRecover = prevForceRecover_${uniqueId}
                }
                ${forceOpen}
                ${inner}
                ${forceClose}
            }`;
    }).join("\n");
    const instantiator = `SyntaxGreenNode.Create(NodeType.${elName}, NodeStructure.Node, results, ruleId, currentOffset - offset)`;
    // With the profiler disabled the wrapper disappears entirely: Parse${elName}
    // *is* the core method, so the hot path pays neither the call nor the branch.
    const methodOpener = includeProfiler
      ? `    func Parse${elName}(_ text: ITextDocument, _ offset: Int, _ memo: SpatialCSTIndex, _ ctx: ParserContext) throws -> ParseResult? {
        // Cooperative cancellation: one token read per element attempt.
        try ctx.CheckCancellation(offset)
        // Profiling lives in a thin wrapper so the parse path stays unindented
        // and unchanged; the extra call is negligible next to an element parse.
        if !ctx.Profile { return try Parse${elName}Core(text, offset, memo, ctx) }
        let profilerNode = ctx.BeginProfile("${elName}", offset)
        defer { ctx.EndProfile(profilerNode) }
        return try Parse${elName}Core(text, offset, memo, ctx)
    }

    private func Parse${elName}Core(_ text: ITextDocument, _ offset: Int, _ memo: SpatialCSTIndex, _ ctx: ParserContext) throws -> ParseResult? {
        let ruleId = ${el.id}`
      : `    func Parse${elName}(_ text: ITextDocument, _ offset: Int, _ memo: SpatialCSTIndex, _ ctx: ParserContext) throws -> ParseResult? {
        // Cooperative cancellation: one token read per element attempt.
        try ctx.CheckCancellation(offset)
        let ruleId = ${el.id}`;
    return `${methodOpener}
        var cached: ParseResult? = nil
        if memo.TryGet(ruleId, offset, &cached) {
            if let cached = cached {
                if let recovered = cached.RecoveredErrors {
                    // Mirror the TS engine: the cached errors were already added
                    // to ctx by the original parse, so re-adding them blindly
                    // duplicates every recovered error on a memo hit.
                    for err in recovered {
                        if !ctx.RecoveredErrors.contains(where: { $0.Offset == err.Offset && $0.Message == err.Message }) {
                            ctx.RecoveredErrors.append(err)
                        }
                    }
                }${includeProfiler ? `
                if ctx.Profile { ctx.ProfileStack[ctx.ProfileStack.count - 1].CacheHit = true }` : ''}
                return cached
            }
        }
        var currentOffset = offset
        var localMaxOffset = offset
        var results: [GreenNode?] = []
        var panicked = false
        var hasCommitted = false
        let initialErrorsLength = ctx.RecoveredErrors.count
        let isRoot = ${el === rootElement ? "true" : "false"}

        let lastStructuralResultsCount = 0
${ruleBlocks}
        let nextRes = ParseResult()
        nextRes.Success = true
        nextRes.Node = ${instantiator}
        nextRes.NewOffset = currentOffset
        nextRes.DependencyLimit = localMaxOffset
        nextRes.RuleId = ruleId
        nextRes.RecoveredErrors = ctx.RecoveredErrors.count > initialErrorsLength
            ? Array(ctx.RecoveredErrors[initialErrorsLength..<ctx.RecoveredErrors.count])
            : nil
        memo.Set(ruleId, offset, nextRes)
        return nextRes
    }`;
  }).join("\n\n");
  const combinedRegexes = Array.from(new Set([...regexFields, ...speculativeRegexes]));

  const ruleCasesList = elements.map(el => {
    const elName = sanitize(el.name);
    return `        case ${el.id}:
            return try Parse${elName}(text, offset, memo, ctx)`;
  });
  const elementRuleIdsMapping = elements.map(el => `        NodeType.${swiftName(sanitize(el.name))}: ${el.id}`).join(",\n");
  const seenRuleCaseIds = new Set<number>();
  for (const rule of rules) {
    if (seenRuleCaseIds.has(rule.id)) continue;
    seenRuleCaseIds.add(rule.id);
    if (rule.type === 'element' && rule.value instanceof SyntaxElement) {
      ruleCasesList.push(`        case ${rule.id}:
            return try Parse${sanitize(rule.value.name)}(text, offset, memo, ctx)`);
    } else if (rule.type === 'literal') {
      const lit = escapeString(rule.value);
      ruleCasesList.push(`        case ${rule.id}:
            if ParserExtensions.MatchLiteral(text, offset, "${lit}", ${rule.value.length}, false) {
                let res = ParseResult()
                res.Success = true
                res.NewOffset = offset + ${rule.value.length}
                return res
            }
            return nil`);
    } else if (rule.type === 'caseInsensitiveLiteral') {
      const lit = escapeString(rule.value.source);
      ruleCasesList.push(`        case ${rule.id}:
            if ParserExtensions.MatchLiteral(text, offset, "${lit}", ${rule.value.source.length}, true) {
                let res = ParseResult()
                res.Success = true
                res.NewOffset = offset + ${rule.value.source.length}
                return res
            }
            return nil`);
    } else if (rule.type === 'regex') {
      const dfaMethodName = getOrCreateDfaMethod(rule.value, 'Rule', rule.id);
      ruleCasesList.push(`        case ${rule.id}:
            do {
                if let mval_${rule.id} = ${dfaMethodName}(text, offset) {
                    let res = ParseResult()
                    res.Success = true
                    res.NewOffset = offset + mval_${rule.id}.utf16.count
                    return res
                }
                return nil
            }`);
    } else if (rule.type === 'eof') {
      ruleCasesList.push(`        case ${rule.id}:
            if offset == text.Length {
                let res = ParseResult()
                res.Success = true
                res.NewOffset = offset
                return res
            }
            return nil`);
    } else if (RuleHelper.canServeAsRecoverySync(rule)) {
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
      const needsProgress = RuleHelper.isLoop(rule);
      const progressCheck = (varName: string) => needsProgress ? ` && ${varName}.NewOffset > offset` : '';
      if (uniqueItems.length === 1) {
        const resVar = `res_${rule.id}`;
        if (needsProgress) {
          ruleCasesList.push(`        case ${rule.id}:
            do {
                let ${resVar} = try Parse${sanitize(uniqueItems[0].name)}(text, offset, memo, ctx)
                return ${resVar} != nil && ${resVar}!.Success${progressCheck(`${resVar}!`)} ? ${resVar} : nil
            }`);
        } else {
          ruleCasesList.push(`        case ${rule.id}:
            return try Parse${sanitize(uniqueItems[0].name)}(text, offset, memo, ctx)`);
        }
      } else if (uniqueItems.length > 1) {
        const attempts = uniqueItems.map(item =>
          `                res_${rule.id} = try Parse${sanitize(item.name)}(text, offset, memo, ctx)
                if res_${rule.id} != nil && res_${rule.id}!.Success${progressCheck(`res_${rule.id}!`)} { return res_${rule.id} }`
        ).join("\n");
        ruleCasesList.push(`        case ${rule.id}:
            do {
                var res_${rule.id}: ParseResult? = nil
${attempts}
                return nil
            }`);
      }
    }
  }
  const ruleCases = ruleCasesList.join("\n");
  const parserCode = `enum NodeType: Hashable {
    case None
    case ${customNodeTypes.map(swiftName).join("\n    case ")}
}

class SyntaxRedNode: RedNode {
    override init(_ green: GreenNode, _ parent: RedNode?, _ offset: Int) {
        super.init(green, parent, offset)
    }

    func Accept(_ visitor: SyntaxVisitor) { fatalError("abstract") }
    func AcceptRewriter(_ rewriter: SyntaxRewriter) -> SyntaxRedNode { fatalError("abstract") }
}

final class GenericSyntaxRedNode: SyntaxRedNode {
    override func Accept(_ visitor: SyntaxVisitor) { visitor.VisitDefault(self) }
    override func AcceptRewriter(_ rewriter: SyntaxRewriter) -> SyntaxRedNode { rewriter.VisitDefault(self) }
}

final class WeakGreenRef {
    weak var target: SyntaxGreenNode?

    init(_ target: SyntaxGreenNode) {
        self.target = target
    }
}

final class SyntaxGreenNode: TypedGreenNode<NodeType> {
    init(_ type: NodeType, _ structure: NodeStructure, _ value: Any?, _ ruleId: Int, _ width: Int) {
        super.init(value, ruleId, width, type, structure)
    }

    override func CreateWith(_ structure: NodeStructure, _ value: Any?, _ width: Int) -> GreenNode {
        return SyntaxGreenNode.Create(self.Type, structure, value, RuleId, width)
    }

    override func CreateRedNode(_ parent: RedNode?, _ offset: Int) -> RedNode {
        switch self.Type {
${factoryCases}
        default:
            return GenericSyntaxRedNode(self, parent, offset)
        }
    }

    // Thread-local in C#: parsing is typically per-thread and the lock on a
    // shared cache dominated the profile. Swift statics stand in (like Dart's
    // isolate-local statics): sharing across threads would only save memory.
    private static var _greenNodeCache: [GreenNodeKey<NodeType>: WeakGreenRef]?
    private static var _addedSincePrune = 0

    static func Create(_ type: NodeType, _ structure: NodeStructure, _ value: Any?, _ ruleId: Int, _ width: Int) -> SyntaxGreenNode {
        let key = GreenNodeKey<NodeType>(type, structure, width, value)

        if SyntaxGreenNode._greenNodeCache == nil {
            SyntaxGreenNode._greenNodeCache = [:]
        }
        if let weakRef = SyntaxGreenNode._greenNodeCache![key], let cachedNode = weakRef.target {
            return cachedNode
        }
        let newNode = SyntaxGreenNode(type, structure, value, ruleId, width)
        SyntaxGreenNode._greenNodeCache![key] = WeakGreenRef(newNode)

        SyntaxGreenNode._addedSincePrune += 1
        if SyntaxGreenNode._addedSincePrune > 5000 {
            SyntaxGreenNode.PruneCache()
            SyntaxGreenNode._addedSincePrune = 0
        }
        return newNode
    }

    private static func PruneCache() {
        var deadKeys: [GreenNodeKey<NodeType>] = []
        for (key, weakRef) in SyntaxGreenNode._greenNodeCache! {
            if weakRef.target == nil {
                deadKeys.append(key)
            }
        }
        for k in deadKeys {
            SyntaxGreenNode._greenNodeCache!.removeValue(forKey: k)
        }
    }

    static func CreateTerminal(_ structure: NodeStructure, _ value: String, _ ruleId: Int, _ width: Int) -> SyntaxGreenNode {
        return Create(NodeType.None, structure, value, ruleId, width == -1 ? value.utf16.count : width)
    }

    static func CreateTerminal(_ structure: NodeStructure, _ value: String, _ ruleId: Int) -> SyntaxGreenNode {
        return CreateTerminal(structure, value, ruleId, -1)
    }

    static func FromLiteral(_ text: String, _ ruleId: Int) -> SyntaxGreenNode {
        return Create(NodeType.None, NodeStructure.Literal, text, ruleId, text.utf16.count)
    }

    static func FromText(_ text: String, _ ruleId: Int) -> SyntaxGreenNode {
        return Create(NodeType.None, NodeStructure.Token, text, ruleId, text.utf16.count)
    }

    static func FromInteger(_ value: Int, _ ruleId: Int) -> SyntaxGreenNode {
        let text = String(value)
        return Create(NodeType.None, NodeStructure.Token, text, ruleId, text.utf16.count)
    }

    static func FromFloat(_ value: Float, _ ruleId: Int) -> SyntaxGreenNode {
        let text = String(value)
        return Create(NodeType.None, NodeStructure.Token, text, ruleId, text.utf16.count)
    }

    static func FromByte(_ value: UInt8, _ ruleId: Int) -> SyntaxGreenNode {
        let text = String(value)
        return Create(NodeType.None, NodeStructure.Token, text, ruleId, text.utf16.count)
    }

    static func FromSByte(_ value: Int8, _ ruleId: Int) -> SyntaxGreenNode {
        let text = String(value)
        return Create(NodeType.None, NodeStructure.Token, text, ruleId, text.utf16.count)
    }

    static func FromInt16(_ value: Int16, _ ruleId: Int) -> SyntaxGreenNode {
        let text = String(value)
        return Create(NodeType.None, NodeStructure.Token, text, ruleId, text.utf16.count)
    }

    static func FromUInt16(_ value: UInt16, _ ruleId: Int) -> SyntaxGreenNode {
        let text = String(value)
        return Create(NodeType.None, NodeStructure.Token, text, ruleId, text.utf16.count)
    }

    static func FromInt32(_ value: Int32, _ ruleId: Int) -> SyntaxGreenNode {
        let text = String(value)
        return Create(NodeType.None, NodeStructure.Token, text, ruleId, text.utf16.count)
    }

    static func FromUInt32(_ value: UInt32, _ ruleId: Int) -> SyntaxGreenNode {
        let text = String(value)
        return Create(NodeType.None, NodeStructure.Token, text, ruleId, text.utf16.count)
    }

    static func FromInt64(_ value: Int64, _ ruleId: Int) -> SyntaxGreenNode {
        let text = String(value)
        return Create(NodeType.None, NodeStructure.Token, text, ruleId, text.utf16.count)
    }

    static func FromUInt64(_ value: UInt64, _ ruleId: Int) -> SyntaxGreenNode {
        let text = String(value)
        return Create(NodeType.None, NodeStructure.Token, text, ruleId, text.utf16.count)
    }

    static func FromSingle(_ value: Float, _ ruleId: Int) -> SyntaxGreenNode {
        let text = String(value)
        return Create(NodeType.None, NodeStructure.Token, text, ruleId, text.utf16.count)
    }

    static func FromDouble(_ value: Double, _ ruleId: Int) -> SyntaxGreenNode {
        let text = String(value)
        return Create(NodeType.None, NodeStructure.Token, text, ruleId, text.utf16.count)
    }

    static func FromBoolean(_ value: Bool, _ ruleId: Int) -> SyntaxGreenNode {
        let text = value ? "true" : "false"
        return Create(NodeType.None, NodeStructure.Token, text, ruleId, text.utf16.count)
    }
}

// #region Rule Flattened Parser Engine

final class ${rootName}Parser: IParserRunner {
    static let QueryInfo: [Int: String] = [__RULE_TOKEN_NAMES_INIT__]

    private static let _ruleIdMapping: [Int: Int] = [
${ruleIdMapping}
    ]

    private static let _ruleNextSiblings: [Int: [Int]] = [
${ruleNextSiblingsMapping}
    ]

    private static let _ruleIsLoop: Set<Int> = [
${ruleIsLoopList}
    ]

    private static let _ruleFirstRanges: [Int: [Int]] = ${ruleFirstRangesMapping ? `[
${ruleFirstRangesMapping}
    ]` : '[:]'}

    private static let _ruleExpectations: [Int: [ExpectedRule]] = [
${ruleExpectationsMapping}
    ]

    // NodeType (the element's stable identity in a green node) to element id.
    // GreenNode.RuleId cannot be used for this: the node cache key omits it.
    private static let _elementRuleIds: [NodeType: Int] = [
${elementRuleIdsMapping}
    ]

${keywordTrieFields.size > 0 ? Array.from(keywordTrieFields.values()).join('\n') + '\n' : ''}${buildDefaultTriviaCanMatch()}
    var RuleIsLoop: Set<Int> { ${rootName}Parser._ruleIsLoop }
    var RuleFirstRanges: [Int: [Int]] { ${rootName}Parser._ruleFirstRanges }
    var RuleNextSiblings: [Int: [Int]] { ${rootName}Parser._ruleNextSiblings }
    var RuleIdMapping: [Int: Int] { ${rootName}Parser._ruleIdMapping }
    var RuleExpectations: [Int: [ExpectedRule]] { ${rootName}Parser._ruleExpectations }

    func TryGetElementRuleId(_ typeObject: Any?, _ elementId: inout Int) -> Bool {
        if let type = typeObject as? NodeType, let id = ${rootName}Parser._elementRuleIds[type] {
            elementId = id
            return true
        }
        elementId = -1
        return false
    }

    static func GetNodeType(_ node: GreenNode) -> NodeType {
        if let typed = node as? TypedGreenNode<NodeType> { return typed.Type }
        return NodeType.None
    }

    static func GetNodeType(_ node: RedNode?) -> NodeType {
        if let green = node?.Green as? TypedGreenNode<NodeType> { return green.Type }
        return NodeType.None
    }

${combinedRegexes.join("\n")}
    func Parse(_ text: ITextDocument, _ offset: Int, _ memo: SpatialCSTIndex, _ ctx: ParserContext) throws -> ParseResult? {
        return try Parse${rootName}(text, offset, memo, ctx)
    }

    func ParseRule(_ ruleId: Int, _ text: ITextDocument, _ offset: Int, _ memo: SpatialCSTIndex, _ ctx: ParserContext) throws -> ParseResult? {
        switch ruleId {
${ruleCases}
        default:
            return nil
        }
    }
${parserMethods}
}
// #endregion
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
    ruleTokenNamesInit = uniqueTokenNames.map(r => `        ${r.ruleId}: "${r.tokenName}"`).join(",\n");
  }
  return parserCode.replace('__RULE_TOKEN_NAMES_INIT__', ruleTokenNamesInit || ':');
}

export class SwiftCodeGenerator extends BaseCodeGenerator {
  private moduleName: string;
  private includeProfiler: boolean;

  constructor(rootElement: SyntaxElement, moduleName: string = "SyntaxEngine", includeProfiler: boolean = false) {
    super(rootElement);
    this.moduleName = moduleName;
    this.includeProfiler = includeProfiler;
  }

  public generate(): string {
    const coreCode = generateCoreSwiftCode(this.moduleName, this.includeProfiler);
    const parserCode = generateParserAndNodeSwiftCode(this.rootElement, this.moduleName, this.includeProfiler);
    const astCode = generateStronglyTypedNodeClasses(this.rootElement, this.moduleName);

    // Swift has no namespace braces to splice (one module is one namespace):
    // the parser and AST sections are simply appended to the core template.
    return `${coreCode}

// #region Specific Grammar Parser and Red Nodes
${parserCode}

${astCode}
// #endregion
`;
  }
}

/**
 * Generates the complete, self-contained Swift code string.
 */
export function generateFullSwift(
  rootElement: SyntaxElement,
  options: {
    module?: string;
    includeProfiler?: boolean;
  } = {}
): string {
  const generator = new SwiftCodeGenerator(rootElement, options.module || "SyntaxEngine", options.includeProfiler ?? false);
  return generator.generate();
}

/**
 * Custom file export interface representing independent Swift compiler files.
 */
export interface GeneratedFile {
  name: string;
  content: string;
}

/**
 * Generates separate file splits so that core classes can stay un-duplicated
 * and strongly-typed nodes can reside in their own file.
 */
export function generateModularSwift(
  rootElement: SyntaxElement,
  options: {
    module?: string;
    includeProfiler?: boolean;
  } = {}
): GeneratedFile[] {
  const moduleName = options.module || "SyntaxEngine";
  const includeProfiler = options.includeProfiler ?? false;
  const rootName = sanitize(rootElement.name);
  const files: GeneratedFile[] = [];
  // 1. Core classes file
  files.push({
    name: "syntaxengine_core.swift",
    content: generateCoreSwiftCode(moduleName, includeProfiler)
  });
  // 2. Parser specific file combined with strongly-typed AST nodes
  const parserCode = generateParserAndNodeSwiftCode(rootElement, moduleName, includeProfiler);
  const astCode = generateStronglyTypedNodeClasses(rootElement, moduleName);

  files.push({
    name: `${rootName}_parser.swift`,
    content: `// Generated parser and strongly-typed AST nodes for the ${rootName} grammar.
// Compiled in the same module as syntaxengine_core.swift: Swift has no
// namespaces, so no import is needed here.

${parserCode}

// #region Strongly Typed AST Classes
${astCode}
// #endregion
`
  });
  return files;
}

/**
 * Generates core class definitions for modular use. The profiler members are
 * omitted unless includeProfiler is set: they are a debugging aid with a
 * per-element-parse cost in the hot path.
 */
export function generateCoreSwiftCode(moduleName: string = "SyntaxEngine", includeProfiler: boolean = false): string {
  let template = swiftCore;
  if (!includeProfiler) {
    template = template.replace(/[ \t]*\/\/ __PROFILER_START__[\s\S]*?\/\/ __PROFILER_END__\r?\n?/g, '');
  } else {
    // The markers are generation-only; never emit them.
    template = template.replace(/[ \t]*\/\/ __PROFILER_(START|END)__\r?\n?/g, '');
  }
  return template.replace(/__MODULE_NAME__/g, moduleName);
}

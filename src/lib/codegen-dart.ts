import { SyntaxElement, unwrapToken, NamedRegExp, RuleHelper } from './syntax-element';
import dartCore from './dart-core.txt?raw';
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

function getDartPrimitiveType(primitiveType: string): string {
  switch (primitiveType) {
    case 'Integer':
    case 'Byte':
    case 'SByte':
    case 'Int16':
    case 'UInt16':
    case 'Int32':
    case 'UInt32':
    case 'Int64':
    case 'UInt64': return 'int';
    case 'Float':
    case 'Single':
    case 'Double': return 'double';
    case 'Boolean': return 'bool';
    default: return 'DartString';
  }
}

function generatePropertiesStrForGroups(
  propertyGroups: Map<string, { type: string, isList: boolean, ruleId: number, primitiveType?: string }>,
  elName: string
): string {
  return Array.from(propertyGroups.entries()).map(([label, mapping]) => {
    const capLabel = label.charAt(0).toUpperCase() + label.slice(1);
    if (mapping.isList) {
      return `    List<${mapping.type}> get ${label} => Children.whereType<${mapping.type}>().toList();

    ${elName}Node With${capLabel}(List<${mapping.type}> newChildren) {
      return this;
    }`;
    } else {
      if (mapping.primitiveType) {
        const primitiveDartType = getDartPrimitiveType(mapping.primitiveType);
        return `    ${mapping.type}? get ${label} => FirstOfType<${mapping.type}>(Children);

    ${elName}Node With${capLabel}(${primitiveDartType} value) {
      final oldChild = this.${label}?.Green;
      final newGreen = Green.ReplaceChild(oldChild, SyntaxGreenNode.From${mapping.primitiveType}(value, oldChild?.RuleId ?? ${mapping.ruleId}));
      return ${elName}Node(newGreen, Parent, Offset);
    }`;
      } else {
        return `    ${mapping.type}? get ${label} => FirstOfType<${mapping.type}>(Children);

    ${elName}Node With${capLabel}(${mapping.type}? newNode) {
      final oldChild = this.${label}?.Green;
      final newGreen = Green.ReplaceChild(oldChild, newNode?.Green);
      return ${elName}Node(newGreen, Parent, Offset);
    }`;
      }
    }
  }).join("\n\n");
}

/**
 * Translates a C# char expression emitted by the shared helpers (formatChar /
 * charRangeExpr) into Dart: `(char)N` becomes String.fromCharCode(N); the plain
 * one-code-unit string literals work as-is against ITextDocument's String chars.
 */
function dartCharExpr(expr: string): string {
  return expr.replace(/\(char\)(\d+)/g, 'String.fromCharCode($1)');
}

export function generateDFADartMethod(methodName: string, regex: RegExp, ruleId: number, type: 'Rule' | 'Spec'): string {
  const patternStr = regex.source;

  try {
    const { acceptingStateIds, transitions } = compileDFATransitions(regex);
    // Lazy patterns must stop at the first accepting position: a DFA naturally
    // finds the longest match, which would make /A[\s\S]*?B/ swallow to the
    // last B while the TS engine (a backtracking regex) stops at the first.
    const lazy = hasLazyQuantifier(regex);
    const acceptingCases = acceptingStateIds
      .map(id => lazy
        ? `        case ${id}:
          finalMatchLength = i;
          endMatch = true;
          break;`
        : `        case ${id}:
          finalMatchLength = i;
          break;`)
      .join('\n');

    const transitionCasesList: string[] = [];
    for (const trans of transitions) {
      const conditions: string[] = [];
      for (const t of trans.targets) {
        if (t.isFallback) {
          const exclStr = t.excluded.map(r => {
            const e = charRangeExpr(r);
            return e ? dartCharExpr(e) : null;
          }).filter(Boolean).join(' || ');
          if (exclStr.length > 0) {
            // Guarded fallback: still cheap, but never accepts excluded chars.
            const ifKeyword = conditions.length === 0 ? 'if' : 'else if';
            conditions.push(`          ${ifKeyword} (!(${exclStr})) { state = ${t.targetId}; } // Guarded fallback`);
          } else {
            conditions.push(`          else { state = ${t.targetId}; } // Fallback transition`);
          }
        } else {
          const rangeExprs = t.ranges.map(r => {
            const e = charRangeExpr(r);
            return e ? dartCharExpr(e) : null;
          }).filter(Boolean);
          if (rangeExprs.length === 0) continue;
          const condStr = rangeExprs.join(' || ');
          const ifKeyword = conditions.length === 0 ? 'if' : 'else if';
          conditions.push(`          ${ifKeyword} (${condStr}) { state = ${t.targetId}; }`);
        }
      }

      if (conditions.length > 0) {
        const lastCond = conditions[conditions.length - 1];
        if (!lastCond.includes('// Fallback transition')) {
          conditions.push(`          else { endMatch = true; }`);
        }
      } else {
        conditions.push(`          endMatch = true;`);
      }

      transitionCasesList.push(`        case ${trans.dStateId}:
${conditions.join('\n')}
          break;`);
    }
    const transitionsCases = transitionCasesList.join('\n');

    return `
  static bool ${methodName}(ITextDocument text, int offset, Ref<String?> matchedValue) {
    matchedValue.value = '';
    final textLength = text.Length;
    if (offset >= textLength) return false;
    final span = text.GetText(offset, textLength - offset);
    final spanLength = span.length;
    int state = 0;
    int finalMatchLength = -1;
    int i = 0;
    bool endMatch = false;
    while (i < spanLength) {
      switch (state) {
${acceptingCases}
      }
      if (endMatch) break;
      final c = span[i];
      switch (state) {
${transitionsCases}
        default:
          endMatch = true;
      }
      if (endMatch) break;
      i++;
    }
    if (!endMatch) {
      switch (state) {
${acceptingCases}
      }
    }
    // end_match:
    if (finalMatchLength != -1) {
      matchedValue.value = span.substring(0, finalMatchLength);
      return true;
    }
    return false;
  }
`;
  } catch (err: any) {
    console.warn(`DFA compiler fallback for /${patternStr}/:`, err);
    const errMsg = err?.message || String(err);
    const errStackComment = err?.stack ? err.stack.split('\n').map((l: string) => `  // ${l}`).join('\n') : `  // No stack trace available`;
    const escapedErrMsg = escapeString(errMsg);
    return `
  // Regular Expression Fallback
  // DFA Compilation Failed: ${errMsg.replace(/\n/g, ' ')}
${errStackComment}
  // #warning "DFA compilation failed for ${methodName} (Pattern: /${escapeRegex(regex)}/): ${escapedErrMsg}"
  static final RegExp Regex_Obj_${methodName} = RegExp('^${escapeDartRegex(regex)}');
  static bool ${methodName}(ITextDocument text, int offset, Ref<String?> matchedValue) {
    matchedValue.value = '';
    if (offset >= text.Length) return false;
    final slice = text.GetText(offset, text.Length - offset);
    final match = Regex_Obj_${methodName}.firstMatch(slice);
    if (match != null && match.start == 0) {
      matchedValue.value = match.group(0);
      return true;
    }
    return false;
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
 * Escapes a regex pattern for a Dart single-quoted string literal.
 */
function escapeDartRegex(pattern: RegExp): string {
  return pattern.source
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(/\$/g, '\\$')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/\t/g, '\\t');
}

/**
 * Formats a speculative match in Dart for nested rules like Choice, Optional, ZeroOrMore.
 */
function compileSpeculativeMatch(
  pattern: any,
  ruleId: number,
  varId: number,
  childElements: Set<string>,
  dfaMethodName?: string,
  getOrCreateDfaMethod?: (p: RegExp, type: 'Rule' | 'Spec', fallbackRuleId: number) => string,
  getDfaId?: (p: RegExp) => number
): { code: string; matchedName: string; parsedNodeName: string; parsedNodeNonNull: string; newOffsetName: string; maxDepName: string } {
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

    let astCode = `GreenNode? ${astVar} = ${innerSpec.parsedNodeName};`;
    let astReassign = "";
    if ((leadSpec || trailSpec) && innerPattern instanceof SyntaxElement) {
      // The lead/trail trivia were consumed by this wrapper, so their nodes must be
      // kept in the tree; dropping them leaves a parent width larger than its children.
      // Zero-width trivia are skipped - the direct parse path does not record them either.
      const elName = sanitize(innerPattern.name);
      const parts: string[] = [];
      const conditions: string[] = [];
      if (leadSpec) {
        const cond = `(${leadSpec.matchedName} && ${leadSpec.parsedNodeName} != null && ${leadSpec.parsedNodeNonNull}.Width > 0)`;
        conditions.push(cond);
        parts.push(`(${cond} ? ${leadSpec.parsedNodeName} : null)`);
      }
      parts.push(innerSpec.parsedNodeName);
      if (trailSpec) {
        const cond = `(${trailSpec.matchedName} && ${trailSpec.parsedNodeName} != null && ${trailSpec.parsedNodeNonNull}.Width > 0)`;
        conditions.push(cond);
        parts.push(`(${cond} ? ${trailSpec.parsedNodeName} : null)`);
      }
      astReassign = `if (${conditions.join(" || ")}) { ${astVar} = SyntaxGreenNode.Create(NodeType.${elName}, NodeStructure.Node, <GreenNode?>[${parts.join(", ")}], ${ruleId}, ${offsetVar} - startOffset_${varId}); }`;
    }
    code = `
      int startOffset_${varId} = currentOffset.value;
      ${leadCode}
      int savedOffsetBefInner_${varId} = currentOffset.value;
      ${innerSpec.code.trim()}
      bool ${mVar} = ${innerSpec.matchedName};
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
    return { code, matchedName: mVar, parsedNodeName: astVar, parsedNodeNonNull: astVar, newOffsetName: offsetVar, maxDepName: `maxDep_${varId}` };
  }

  if (pattern instanceof RegExp) {
    if (isSimpleCaseInsensitiveRegex(pattern)) {
      const esc = escapeString(pattern.source);
      code = `
      Ref<GreenNode?> ${astVar} = Ref<GreenNode?>(null);
      Ref<int> ${offsetVar} = Ref<int>(0);
      bool ${mVar} = ParserExtensions.SpeculativeMatchLiteral(text, SyntaxGreenNode.CreateTerminal, ${ruleId}, "${esc}", ${pattern.source.length}, true, currentOffset.value, localMaxOffset, ctx, ${astVar}, ${offsetVar});`;
    } else {
      const fnName = dfaMethodName || (getOrCreateDfaMethod ? getOrCreateDfaMethod(pattern, 'Spec', ruleId) : `MatchDFA_Spec_${ruleId}`);
      const dfaId = getDfaId ? getDfaId(pattern) : 0;
      code = `
      Ref<GreenNode?> ${astVar} = Ref<GreenNode?>(null);
      Ref<int> ${offsetVar} = Ref<int>(0);
      bool ${mVar} = ParserExtensions.SpeculativeMatchDfa(text, SyntaxGreenNode.CreateTerminal, ${ruleId}, ${dfaId}, ${fnName}, currentOffset.value, localMaxOffset, ctx, ${astVar}, ${offsetVar});`;
    }
  } else if (pattern != null && typeof pattern === 'object' && 'literal' in pattern && 'pattern' in pattern) {
    const fnName = dfaMethodName || (getOrCreateDfaMethod ? getOrCreateDfaMethod(pattern.pattern, 'Spec', ruleId) : `MatchDFA_Spec_${ruleId}`);
    const targetLiteral = escapeString(pattern.literal);
    const dfaId = getDfaId ? getDfaId(pattern.pattern) : 0;
    code = `
      Ref<GreenNode?> ${astVar} = Ref<GreenNode?>(null);
      Ref<int> ${offsetVar} = Ref<int>(0);
      bool ${mVar} = ParserExtensions.SpeculativeMatchDfaStrict(text, SyntaxGreenNode.CreateTerminal, ${ruleId}, ${dfaId}, ${fnName}, "${targetLiteral}", false, currentOffset.value, localMaxOffset, ctx, ${astVar}, ${offsetVar});`;
  } else if (typeof pattern === 'string') {
    const esc = escapeString(pattern);
    if (pattern.length === 1) {
      const charLit = esc === "\\\\" ? "\\\\" : esc.replace(/'/g, "\\'");
      code = `
      Ref<GreenNode?> ${astVar} = Ref<GreenNode?>(null);
      Ref<int> ${offsetVar} = Ref<int>(0);
      bool ${mVar} = ParserExtensions.SpeculativeMatchCharacter(text, SyntaxGreenNode.CreateTerminal, ${ruleId}, '${charLit}', "${esc}", false, currentOffset.value, localMaxOffset, ctx, ${astVar}, ${offsetVar});`;
    } else {
      code = `
      Ref<GreenNode?> ${astVar} = Ref<GreenNode?>(null);
      Ref<int> ${offsetVar} = Ref<int>(0);
      bool ${mVar} = ParserExtensions.SpeculativeMatchLiteral(text, SyntaxGreenNode.CreateTerminal, ${ruleId}, "${esc}", ${pattern.length}, false, currentOffset.value, localMaxOffset, ctx, ${astVar}, ${offsetVar});`;
    }
  } else {
    // SyntaxElement
    const cname = sanitize(pattern.name);
    childElements.add(cname);
    code = `
      Ref<GreenNode?> ${astVar} = Ref<GreenNode?>(null);
      Ref<int> ${offsetVar} = Ref<int>(0);
      bool ${mVar} = ParserExtensions.SpeculativeParseElement(text, SyntaxGreenNode.CreateTerminal, ${ruleId}, Parse${cname}, memo, currentOffset.value, localMaxOffset, ctx, ${astVar}, ${offsetVar});`;
  }
  return { code, matchedName: mVar, parsedNodeName: `${astVar}.value`, parsedNodeNonNull: `${astVar}.value!`, newOffsetName: `${offsetVar}.value`, maxDepName: "localMaxOffset.value" };
}
/**
 * Generates a helper SyntaxFactory class for manual, elegant AST construction.
 */
function generateSyntaxFactory(visibleElements: SyntaxElement[]): string {
  const factoryMethods: string[] = [];

  const dartKeywords = new Set([
    "abstract", "as", "assert", "async", "await", "base", "break", "case", "catch", "class", "const",
    "continue", "covariant", "default", "deferred", "do", "dynamic", "else", "enum", "export", "extends",
    "extension", "external", "factory", "false", "final", "finally", "for", "function", "get", "hide",
    "if", "implements", "import", "in", "interface", "is", "late", "library", "mixin", "new", "null",
    "of", "on", "operator", "part", "required", "rethrow", "return", "sealed", "set", "show", "static",
    "super", "switch", "sync", "this", "throw", "true", "try", "type", "typedef", "var", "void", "when",
    "while", "with", "yield"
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
      if (dartKeywords.has(paramName)) {
        paramName = paramName + "_";
      }

      // Handle name collisions inside signature
      const rawParamName = paramName.endsWith("_") ? paramName.slice(0, -1) : paramName;
      let checkName = rawParamName;
      let counter = 1;
      while (usedNames.has(checkName)) {
        checkName = rawParamName + counter;
        counter++;
      }
      usedNames.add(checkName);
      paramName = paramName.endsWith("_") ? checkName + "_" : checkName;

      // Resolve Dart Type
      let dartType = "RedNode";
      let isList = false;

      if (RuleHelper.isLoop(rule)) {
        isList = true;
        const leafValue = rule.type === 'separatedBy' ? (rule.value ? rule.value.item : null) : rule.value;
        if (leafValue instanceof SyntaxElement) {
          dartType = sanitize(leafValue.name) + "Node";
        } else if (Array.isArray(leafValue)) {
          const elNames = leafValue.filter((v: any) => v instanceof SyntaxElement).map((v: any) => sanitize(v.name) + "Node");
          if (elNames.length > 0) {
            const uniqueNames = Array.from(new Set(elNames));
            if (uniqueNames.length === 1) {
              dartType = uniqueNames[0];
            }
          }
        }
      } else {
        if (rule.primitiveType) {
          dartType = getDartPrimitiveType(rule.primitiveType);
        } else if (RuleHelper.isDirectElementRule(rule)) {
          const leafValue = rule.type === 'assert' ? rule.value : rule.value;
          if (leafValue instanceof SyntaxElement) {
            dartType = sanitize(leafValue.name) + "Node";
          }
        }
      }

      // If it's a regex rule or literalMatch with a label and no primitiveType, make it a string parameter
      if (RuleHelper.yieldsStringParam(rule)) {
        dartType = "DartString";
      }

      // Generate declaration: Dart named parameters instead of C# positional
      // defaults (optional parameters must be trailing in Dart). Reference
      // types stay optional; value types become required.
      let decl = "";
      let nullable = false;
      if (isList) {
        decl = `List<${dartType}>? ${paramName}`;
        nullable = true;
      } else if (dartType === "DartString" || dartType === "RedNode" || dartType.endsWith("Node")) {
        decl = `${dartType}? ${paramName}`;
        nullable = true;
      } else {
        decl = `required ${dartType} ${paramName}`;
      }

      paramsList.push({ name: paramName, type: dartType, decl, rule, nullable });
    }

    // Now, build factory method body
    const sigStr = paramsList.length > 0 ? `{${paramsList.map(p => p.decl).join(", ")}}` : "";

    let bodyStatements: string[] = [];
    // The C# emitter pre-sizes the children list from the rules; Dart lists
    // grow on demand, so that capacity computation has no counterpart here.
    bodyStatements.push(`    final children = <GreenNode?>[];`);

    // We step through ALL rules in order to construct the Green children array correctly
    for (const rule of el.rules) {
      if (rule.ignored) continue;

      if (rule.type === 'literal') {
        const esc = escapeString(rule.value);
        bodyStatements.push(`    children.add(SyntaxGreenNode.Create(NodeType.None, NodeStructure.Literal, "${esc}", ${rule.id}, ${rule.value.length}));`);
      } else if (rule.type === 'caseInsensitiveLiteral') {
        const esc = escapeString(rule.value.source);
        bodyStatements.push(`    children.add(SyntaxGreenNode.Create(NodeType.None, NodeStructure.Literal, "${esc}", ${rule.id}, ${rule.value.source.length}));`);
      } else if (rule.type === 'literalMatch' || rule.type === 'caseInsensitiveLiteralMatch') {
        const esc = escapeString(rule.value.literal);
        bodyStatements.push(`    children.add(SyntaxGreenNode.Create(NodeType.None, NodeStructure.Literal, "${esc}", ${rule.id}, ${rule.value.literal.length}));`);
      } else {
        // This rule is a parameter. Look up parameter from paramsList
        const param = paramsList.find(p => p.rule === rule);
        if (param) {
          const paramName = param.name;
          if (RuleHelper.isSimpleRepetition(rule)) {
            bodyStatements.push(`    if (${paramName} != null) {`);
            bodyStatements.push(`      for (final item in ${paramName}) {`);
            bodyStatements.push(`        if (item != null) children.add(item.Green);`);
            bodyStatements.push(`      }`);
            bodyStatements.push(`    }`);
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
            bodyStatements.push(`    if (${paramName} != null) {`);
            bodyStatements.push(`      for (int i = 0; i < ${paramName}.length; i++) {`);
            bodyStatements.push(`        if (i > 0) {`);
            bodyStatements.push(`          children.add(SyntaxGreenNode.Create(NodeType.None, NodeStructure.Literal, "${escapeString(separatorChar)}", ${rule.id}, ${separatorChar.length}));`);
            bodyStatements.push(`        }`);
            bodyStatements.push(`        if (${paramName}[i] != null) children.add(${paramName}[i]!.Green);`);
            bodyStatements.push(`      }`);
            bodyStatements.push(`    }`);
          } else if (rule.primitiveType) {
            bodyStatements.push(`    children.add(SyntaxGreenNode.From${rule.primitiveType}(${paramName}${param.nullable ? '!' : ''}, ${rule.id}));`);
          } else if (rule.type === 'regex' && !rule.primitiveType) {
            bodyStatements.push(`    children.add(SyntaxGreenNode.FromText(${paramName}${param.nullable ? '!' : ''}, ${rule.id}));`);
          } else {
            bodyStatements.push(`    children.add(${paramName}?.Green);`);
          }
        }
      }
    }

    bodyStatements.push("    final totalWidth = children.fold<int>(0, (sum, c) => sum + (c?.Width ?? 0));");
    bodyStatements.push(`    final parentGreen = SyntaxGreenNode.Create(NodeType.${elName}, NodeStructure.Node, children, 0, totalWidth);`);
    bodyStatements.push(`    return ${elName}Node(parentGreen, null, 0);`);

    factoryMethods.push(`  static ${elName}Node ${elName}(${sigStr}) {
${bodyStatements.join("\n")}
  }`);
  }

  return `class SyntaxFactory {
  SyntaxFactory._();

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
    visitorMethods.push(`  void Visit${elName}(${elName}Node node) {
    VisitDefault(node);
  }`);
    rewriterMethods.push(`  SyntaxRedNode Visit${elName}(${elName}Node node) {
    return VisitDefault(node);
  }`);
  }

  return `class SyntaxVisitor {
  void Visit(RedNode node) {
    if (node is SyntaxRedNode) node.Accept(this);
  }

  void VisitDefault(SyntaxRedNode node) {
    for (final child in node.Children) {
      Visit(child);
    }
  }

${visitorMethods.join("\n\n")}
}

class SyntaxRewriter {
  SyntaxRedNode? Visit(RedNode node) {
    if (node is SyntaxRedNode) return node.AcceptRewriter(this);
    return null;
  }

  SyntaxRedNode VisitDefault(SyntaxRedNode node) {
    bool anyChanged = false;
    final newChildren = <GreenNode?>[];

    final greenValue = node.Green.Value;
    if (greenValue is List<GreenNode?>) {
      int redIndex = 0;
      for (final gChild in greenValue) {
        if (gChild == null) {
          newChildren.add(null);
        } else {
          final redChild = node.Children[redIndex];
          final rewrittenChild = Visit(redChild);
          if (rewrittenChild != redChild) {
            anyChanged = true;
          }
          newChildren.add(rewrittenChild?.Green);
          redIndex++;
        }
      }
    }

    if (anyChanged) {
      final totalWidth = newChildren.fold<int>(0, (sum, c) => sum + (c?.Width ?? 0));
      final newGreen = SyntaxGreenNode.Create(${rootName}Parser.GetNodeType(node.Green), node.Green.Structure, newChildren, node.RuleId, totalWidth);
      return newGreen.CreateRedNode(null, 0) as SyntaxRedNode;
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
      const memberLines = enumValues.map(v => `  ${v}`).join(",\n");
      enumsCode += `enum ${el.enumName} {\n${memberLines}${memberLines ? "\n" : ""}}\n\n`;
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
        let dartType = "RedNode";
        let isList = false;

        // Determine type based on rule content
        if (RuleHelper.isLoop(rule)) {
          isList = true;
          const leafValue = rule.type === 'separatedBy' ? rule.value.item : rule.value;
          if (leafValue instanceof SyntaxElement) {
            dartType = sanitize(leafValue.name) + "Node";
          } else if (Array.isArray(leafValue)) {
            const elNames = leafValue.filter(v => v instanceof SyntaxElement).map(v => sanitize(v.name) + "Node");
            if (elNames.length > 0) {
              const uniqueNames = Array.from(new Set(elNames));
              if (uniqueNames.length === 1) {
                dartType = uniqueNames[0];
              } else {
                dartType = "RedNode";
              }
            } else {
              dartType = "RedNode";
            }
          }
        } else if (RuleHelper.isDirectElementRule(rule)) {
          const leafValue = rule.type === 'assert' ? rule.value : rule.value;
          if (leafValue instanceof SyntaxElement) {
            dartType = sanitize(leafValue.name) + "Node";
          }
        } else if (rule.type === 'choice') {
          dartType = "RedNode"; // General fallback
        }

        propertyGroups.set(rule.label, { type: dartType, isList, ruleId: rule.id, primitiveType: rule.primitiveType });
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
      propertiesStr = Array.from(childrenNodeTypes).map(childName => `  ${childName}Node? get ${childName} => FindChild<${childName}Node>();

  List<${childName}Node> get All_${childName} => FindChildren<${childName}Node>();`).join("\n\n");
    }

    // Enum helper logic inside the class
    let enumHelper = "";
    if (el.isEnumTarget && el.enumName) {
      enumHelper = `\n  ${el.enumName}? _kindCache;

  ${el.enumName} get Kind {
    if (_kindCache != null) return _kindCache!;
    final val = this.Value;
    // Unmatched values fall back to default (the first member).
    final result = ParseEnumOrFirst(${el.enumName}.values, val);
    _kindCache = result;
    return result;
  }
`;
    }

    return `class ${elName}Node extends SyntaxRedNode {
  ${elName}Node(GreenNode green, RedNode? parent, int offset) : super(green, parent, offset);

${propertiesStr}${enumHelper}
  @override
  void Accept(SyntaxVisitor visitor) => visitor.Visit${elName}(this);
  @override
  SyntaxRedNode AcceptRewriter(SyntaxRewriter rewriter) => rewriter.Visit${elName}(this);
}`;
  }).join("\n\n")}

${generateSyntaxFactory(visibleElements)}

${generateNodeVisitorAndRewriter(visibleElements, rootName)}`;
}
/**
 * Escapes a string for a Dart string literal (escapeString plus `$`, which
 * Dart interpolates).
 */
function escapeDartString(str: any): string {
  return escapeString(str).replace(/\$/g, '\\$');
}

/**
 * Generates the specific Parser and and supporting AST Node structure.
 */
export function generateParserAndNodeDartCode(rootElement: SyntaxElement, packageName: string = "syntaxengine", includeProfiler: boolean = false): string {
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
    return `    ${uId}: <int>[${sortedSibIds.join(', ')}]`;
  }).join(",\n");

  const ruleIsLoopList = Array.from(analysis.loopRules).map(uId => `    ${uId}`).join(",\n");

  const ruleFirstRangesMapping = Array.from(analysis.ruleFirstRanges.entries()).map(([uId, flat]) =>
    `    ${uId}: const [${flat.join(', ')}]`
  ).join(",\n");

  const ruleIdMapping = analysis.ruleIdMapping
    .map(m => `    ${m.uniqueId}: ${m.ruleId}`)
    .join(",\n");
  const ruleExpectationsMapping = analysis.expectations.map(e => {
    const templates = e.descriptions.map(d =>
      `ExpectedRule()..RuleId = ${e.rule.id}..Description = "${escapeDartString(d)}"..ElementName = "${escapeDartString(e.elementName)}"`
    );
    return `    ${e.uniqueId}: <ExpectedRule>[${templates.join(", ")}]`;
  }).join(",\n");

  function getNodeTypeExpr(varName: string) {
    return `${rootName}.GetNodeType(${varName})`;
  }

  function getAddNodeIfValidCode(varName: string, listName: string = 'results'): string {
    return `if (${varName} != null && ${getIsValidNodeExpr(varName + '!')}) ${listName}.add(${varName}!);`;
  }

  function getRemoveErrorsExpr(baseErrorsVar: string, countExpr?: string): string {
    const count = countExpr ?? `ctx.RecoveredErrors.length - ${baseErrorsVar}`;
    return `ctx.RecoveredErrors.removeRange(${baseErrorsVar}, ${baseErrorsVar} + ${count});`;
  }

  function getTryRecoverExpr(rule: any, expectedMsgExpr: string, startOffsetExpr: string = 'currentOffset.value'): string {
    const ruleId = rule.id;
    const uniqueId = rule.uniqueId ?? rule.id;
    return `final failRes_${ruleId} = Ref<ParseResult?>(null);
                  if (!ParserExtensions.TryRecover(text, this, SyntaxGreenNode.CreateTerminal, ${startOffsetExpr}, ${ruleId}, ${uniqueId}, ${getRecoveryErrorExpr(rule, expectedMsgExpr).replace(/\$/g, '\\$')}, localMaxOffset, results, lastStructuralResultsCount, currentOffset, panicked, hasCommitted.value || isRoot, ctx, failRes_${ruleId}))
                    return failRes_${ruleId}.value;`;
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

  // Generate names and Dart code for each unique pattern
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
    const dfaMethod = generateDFADartMethod(name, match.regex, fallbackRuleId, primaryType);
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
        .map(l => `MapEntry("${escapeDartString(l.text)}", ${l.alternative})`)
        .join(', ');
      const alwaysMask = data.always
        .filter(a => a < 64)
        .map(a => `1 << ${a}`)
        .join(' | ');
      keywordTrieFields.set(fieldName, `  static final KeywordTrieNode ${fieldName} = KeywordTrieNode.Build(
      <MapEntry<String, int>>[${literals}],
      ${alwaysMask || '0'},
      ${data.hasWhitespaceLiteral ? 'true' : 'false'});`);
    }
    const maskVar = `keywordMask_${rule.id}`;
    const triviaArg = SyntaxElement.defaultLeadingTrivia ? 'DefaultTriviaCanMatchFunc' : 'null';
    return {
      maskVar,
      decl: `int ${maskVar} = (${armedExpr}) ? UlongMaxValue : ParserExtensions.KeywordCandidates(${fieldName}, text, currentOffset.value, ${triviaArg});`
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
          .map(([s, e]) => (s === e ? `c == ${dartCharExpr(formatChar(s))}` : `(c >= ${dartCharExpr(formatChar(s))} && c <= ${dartCharExpr(formatChar(e))})`))
          .join(' || ');
        lines.push(`    if (${cond}) return true;`);
      }
      for (const p of first.patterns) {
        if (p instanceof RegExp) {
          if (isSimpleCaseInsensitiveRegex(p)) {
            lines.push(`    if (ParserExtensions.MatchLiteral(text, offset, "${escapeDartString(p.source)}", ${p.source.length}, true)) return true;`);
          } else if (dfaRegistry.hasDfaMethod(p)) {
            const fn = getOrCreateDfaMethod(p, 'Spec', 0);
            lines.push(`    if (${fn}(text, offset, Ref<String?>(null))) return true;`);
          } else {
            alwaysTrue = true;
          }
        } else if (typeof p === 'string') {
          lines.push(`    if (ParserExtensions.MatchLiteral(text, offset, "${escapeDartString(p)}", ${p.length}, false)) return true;`);
        } else {
          alwaysTrue = true;
        }
      }
    }
    if (alwaysTrue) {
      return `  bool DefaultTriviaCanMatch(ITextDocument text, int offset) { return true; }
  bool Function(ITextDocument, int)? _defaultTriviaCanMatch;
  bool Function(ITextDocument, int) get DefaultTriviaCanMatchFunc => _defaultTriviaCanMatch ??= DefaultTriviaCanMatch;`;
    }
    return `  bool DefaultTriviaCanMatch(ITextDocument text, int offset) {
    if (offset >= text.Length) return true;
    final c = text[offset];
${lines.join('\n')}
    return false;
  }
  bool Function(ITextDocument, int)? _defaultTriviaCanMatch;
  bool Function(ITextDocument, int) get DefaultTriviaCanMatchFunc => _defaultTriviaCanMatch ??= DefaultTriviaCanMatch;`;
  }
  // Core & custom nodes elements list mapping to Dart NodeType enum
  const visibleParserElements = elements.filter(el => !el.isHiddenElement);
  const customNodeTypes = Array.from(new Set(visibleParserElements.map(el => sanitize(el.name))));
  // Generate switch cases for RedNode mapping
  const factoryCases = visibleParserElements.map(el => {
    const elName = sanitize(el.name);
    return `      case NodeType.${elName}:
        return ${elName}Node(this, parent, offset);`;
  }).join("\n");
  // Generate rule-flattened parser methods for each element
  const parserMethods = elements.map(el => {
    const elName = sanitize(el.name);
    const childElements = new Set<string>();

    // Flatten rules inside sequence into linear Dart code
    const ruleBlocks = el.rules.map((rule, ruleIndex) => {
      const ruleId = rule.id;
      const uniqueId = rule.uniqueId ?? rule.id;

      const structUpdate = ``;
      if (rule.type === 'literal') {
        const esc = escapeDartString(rule.value);
        if (rule.value.length === 1) {
          const charLit = esc === "\\\\" ? "\\\\" : esc.replace(/'/g, "\\'");
          return `
      ${getRuleComment(rule)}
      final failRes_${ruleId} = Ref<ParseResult?>(null);
      if (!ParserExtensions.MatchAndAddCharacter(text, this, SyntaxGreenNode.CreateTerminal, ${ruleId}, ${uniqueId}, '${charLit}', "${esc}", false, currentOffset, hasCommitted, localMaxOffset, results, lastStructuralResultsCount, panicked, isRoot, ctx, ${getRecoveryErrorExpr(rule, `"Expected literal: ${esc}"`).replace(/\$/g, '\\$')}, failRes_${ruleId}))
        return failRes_${ruleId}.value;`;
        } else {
          return `
      ${getRuleComment(rule)}
      final failRes_${ruleId} = Ref<ParseResult?>(null);
      if (!ParserExtensions.MatchAndAddLiteral(text, this, SyntaxGreenNode.CreateTerminal, ${ruleId}, ${uniqueId}, "${esc}", ${rule.value.length}, false, currentOffset, hasCommitted, localMaxOffset, results, lastStructuralResultsCount, panicked, isRoot, ctx, ${getRecoveryErrorExpr(rule, `"Expected literal: ${esc}"`).replace(/\$/g, '\\$')}, failRes_${ruleId}))
        return failRes_${ruleId}.value;`;
        }
      }
      if (rule.type === 'literalMatch') {
        const dfaMethodName = getOrCreateDfaMethod(rule.value.pattern, 'Rule', ruleId);
        const targetLiteral = escapeDartString(rule.value.literal);
        const dfaId = getDfaId(rule.value.pattern);
        return `
      ${getRuleComment(rule)}
      final failRes_${ruleId} = Ref<ParseResult?>(null);
      if (!ParserExtensions.MatchAndAddDfaStrict(text, this, SyntaxGreenNode.CreateTerminal, ${ruleId}, ${uniqueId}, ${dfaId}, ${dfaMethodName}, "${targetLiteral}", false, currentOffset, hasCommitted, localMaxOffset, results, lastStructuralResultsCount, panicked, isRoot, ctx, ${getRecoveryErrorExpr(rule, `"Expected strict literal: \\"${targetLiteral}\\""`).replace(/\$/g, '\\$')}, failRes_${ruleId}))
        return failRes_${ruleId}.value;`;
      }
      if (rule.type === 'caseInsensitiveLiteralMatch') {
        const dfaMethodName = getOrCreateDfaMethod(rule.value.pattern, 'Rule', ruleId);
        const targetLiteral = escapeDartString(rule.value.literal);
        const dfaId = getDfaId(rule.value.pattern);
        return `
      ${getRuleComment(rule)}
      final failRes_${ruleId} = Ref<ParseResult?>(null);
      if (!ParserExtensions.MatchAndAddDfaStrict(text, this, SyntaxGreenNode.CreateTerminal, ${ruleId}, ${uniqueId}, ${dfaId}, ${dfaMethodName}, "${targetLiteral}", true, currentOffset, hasCommitted, localMaxOffset, results, lastStructuralResultsCount, panicked, isRoot, ctx, ${getRecoveryErrorExpr(rule, `"Expected case-insensitive strict literal : \\"${targetLiteral}\\""`).replace(/\$/g, '\\$')}, failRes_${ruleId}))
        return failRes_${ruleId}.value;`;
      }
      if (rule.type === 'caseInsensitiveLiteral') {
        const esc = escapeDartString(rule.value.source);
        if (rule.value.source.length === 1) {
          const charLit = esc === "\\\\" ? "\\\\" : esc.replace(/'/g, "\\'");
          return `
      ${getRuleComment(rule)}
      final failRes_${ruleId} = Ref<ParseResult?>(null);
      if (!ParserExtensions.MatchAndAddCharacter(text, this, SyntaxGreenNode.CreateTerminal, ${ruleId}, ${uniqueId}, '${charLit}', "${esc}", true, currentOffset, hasCommitted, localMaxOffset, results, lastStructuralResultsCount, panicked, isRoot, ctx, ${getRecoveryErrorExpr(rule, `"Expected case-insensitive literal: ${esc}"`).replace(/\$/g, '\\$')}, failRes_${ruleId}))
        return failRes_${ruleId}.value;`;
        } else {
          return `
      ${getRuleComment(rule)}
      final failRes_${ruleId} = Ref<ParseResult?>(null);
      if (!ParserExtensions.MatchAndAddLiteral(text, this, SyntaxGreenNode.CreateTerminal, ${ruleId}, ${uniqueId}, "${esc}", ${rule.value.source.length}, true, currentOffset, hasCommitted, localMaxOffset, results, lastStructuralResultsCount, panicked, isRoot, ctx, ${getRecoveryErrorExpr(rule, `"Expected case-insensitive literal: ${esc}"`).replace(/\$/g, '\\$')}, failRes_${ruleId}))
        return failRes_${ruleId}.value;`;
        }
      }
      if (rule.type === 'regex') {
        const dfaMethodName = getOrCreateDfaMethod(rule.value, 'Rule', ruleId);
        const dfaId = getDfaId(rule.value);
        return `
      ${getRuleComment(rule)}
      final failRes_${ruleId} = Ref<ParseResult?>(null);
      if (!ParserExtensions.MatchAndAddDfa(text, this, SyntaxGreenNode.CreateTerminal, ${ruleId}, ${uniqueId}, ${dfaId}, NodeStructure.Token, ${dfaMethodName}, currentOffset, hasCommitted, localMaxOffset, results, lastStructuralResultsCount, panicked, isRoot, ctx, ${getRecoveryErrorExpr(rule, `"Expected match for pattern"`).replace(/\$/g, '\\$')}, failRes_${ruleId}))
        return failRes_${ruleId}.value;`;
      }
      if (rule.type === 'element') {
        const subName = sanitize(rule.value.name);
        childElements.add(subName);
        return `
      ${getRuleComment(rule)}
      final failRes_${ruleId} = Ref<ParseResult?>(null);
      if (!ParserExtensions.ParseAndAddElement(text, this, SyntaxGreenNode.CreateTerminal, ${ruleId}, ${uniqueId}, Parse${subName}, memo, currentOffset, hasCommitted, localMaxOffset, results, lastStructuralResultsCount, panicked, isRoot, ctx, ${getRecoveryErrorExpr(rule, `"Expected sub-element ${rule.value.name}"`).replace(/\$/g, '\\$')}, failRes_${ruleId}))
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
          if (!choiceMatched_${ruleId}${keywordDispatch ? ` && (${keywordDispatch.maskVar} & (1 << ${altIdx})) != 0` : ''}) {
            ${spec.code.trim()}
            if (${spec.matchedName}) {
              final branchErrorsCount_${sId} = ctx.RecoveredErrors.length - ${baseErrorsVar};
              if (branchErrorsCount_${sId} == 0) {
                ${getAddNodeIfValidCode(spec.parsedNodeName)}
                currentOffset.value = ${spec.newOffsetName};
                hasCommitted.value = true;
                choiceMatched_${ruleId} = true;
              } else {
                if (backupNode_${ruleId} == null) {
                  backupNode_${ruleId} = ${spec.parsedNodeName};
                  backupOffset_${ruleId} = ${spec.newOffsetName};
                  backupErrors_${ruleId} = ctx.RecoveredErrors.sublist(${baseErrorsVar}, ${baseErrorsVar} + branchErrorsCount_${sId});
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
      if (!panicked.value) {
        final startOffset_${ruleId} = currentOffset.value;
        bool choiceMatched_${ruleId} = false;
        final ${baseErrorsVar} = ctx.RecoveredErrors.length;
        ${keywordDispatch ? keywordDispatch.decl : ''}
        GreenNode? backupNode_${ruleId};
        int backupOffset_${ruleId} = -1;
        List<ParseError>? backupErrors_${ruleId};
${choiceChecks.join("\n")}
        if (!choiceMatched_${ruleId} && backupNode_${ruleId} != null) {
          ${getAddNodeIfValidCode(`backupNode_${ruleId}`)}
          currentOffset.value = backupOffset_${ruleId};
          hasCommitted.value = true;
          ctx.RecoveredErrors.addAll(backupErrors_${ruleId}!);
          choiceMatched_${ruleId} = true;
        }
        if (!choiceMatched_${ruleId}) {
          ${getRemoveErrorsExpr(baseErrorsVar)}
          ${getTryRecoverExpr(rule, `"${escapeDartString(expectedMsg)}"`)}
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
      if (!panicked.value) {
        final startOffset_${ruleId} = currentOffset.value;
        final ${escErrorsVar} = ctx.RecoveredErrors.length;
        ${spec.code.trim()}
        if (${spec.matchedName}) {
          ${getAddNodeIfValidCode(spec.parsedNodeName)}
          currentOffset.value = ${spec.newOffsetName};
        } else {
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
            if (!matchedItems_${ruleId}[${idx}]) {
              final ${escErrorsVar}_branch = ctx.RecoveredErrors.length;
              final savedOffset_${sId} = currentOffset.value;
              ${spec.code.trim()}
              bool isBranchMatched_${sId} = false;
              if (${spec.matchedName} && ${spec.newOffsetName} > savedOffset_${sId}) {
                matchedValidationVar_${ruleId} = true;
                matchedItems_${ruleId}[${idx}] = true;
                ${getAddNodeIfValidCode(spec.parsedNodeName)}
                currentOffset.value = ${spec.newOffsetName};
                isBranchMatched_${sId} = true;
              } else {
                ${getRemoveErrorsExpr(`${escErrorsVar}_branch`)}
                currentOffset.value = savedOffset_${sId};
              }

              if (isBranchMatched_${sId}) continue;
            }`);
          });

          const requiredChecks: string[] = [];
          if (rule.requiredIndices && rule.requiredIndices.size > 0) {
            rule.requiredIndices.forEach((idx: number) => {
              const reqPattern = patterns[idx];
              const name = reqPattern instanceof SyntaxElement ? reqPattern.name : String(reqPattern);
              requiredChecks.push(`
            if (!matchedItems_${ruleId}[${idx}]) {
              allRequiredMatched_${ruleId} = false;
              missingLabel_${ruleId} = "${escapeDartString(name)}";
            }`);
            });
          }

          const validationBlock = requiredChecks.length > 0 ? `
          bool allRequiredMatched_${ruleId} = true;
          String missingLabel_${ruleId} = "";
          ${requiredChecks.join('\n')}
          if (!allRequiredMatched_${ruleId}) {
            results.removeRange(initialResultsCount_${ruleId}, results.length);
            currentOffset.value = startOffset_${ruleId};
            ${getTryRecoverExpr(rule, `"Missing required element in unordered list: " + missingLabel_${ruleId}`, `startOffset_${ruleId}`)}
          }
          ` : '';

          return `
      ${getRuleComment(rule)}
      if (!panicked.value) {
        final startOffset_${ruleId} = currentOffset.value;
        final initialResultsCount_${ruleId} = results.length;
        final matchedItems_${ruleId} = List<bool>.filled(${patterns.length}, false);
        bool matchedValidationVar_${ruleId} = true;

        while (matchedValidationVar_${ruleId} && currentOffset.value < text.Length) {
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
            if (${keywordDispatch ? `(${keywordDispatch.maskVar} & (1 << ${idx})) != 0` : 'true'}) {
              final beforeBranchOffset = currentOffset.value;
              final ${escErrorsVar}_branch = ctx.RecoveredErrors.length;
              ${spec.code.trim()}
              if (${spec.matchedName} && ${spec.newOffsetName} > beforeBranchOffset) {
                matchedBranch = true;
                matchedNode = ${spec.parsedNodeName};
                branchNewOffset = ${spec.newOffsetName};
              } else {
                ${getRemoveErrorsExpr(`${escErrorsVar}_branch`)}
              }
              if (matchedBranch) break matched_branch_${ruleId};
            }
            `);
          });

          return `
      ${getRuleComment(rule)}
      if (!panicked.value) {
        final startOffset_${ruleId} = currentOffset.value;
        final startLoopOffset = currentOffset.value;
        final loopResults = <GreenNode?>[];
        while (currentOffset.value < text.Length) {
          bool matchedBranch = false;
          GreenNode? matchedNode;
          int branchNewOffset = currentOffset.value;
          ${keywordDispatch ? keywordDispatch.decl : ''}

          matched_branch_${ruleId}: {
            ${branchChecks.join("\n").trim()}
          }
          if (matchedBranch) {
            loopResults.add(matchedNode);
            currentOffset.value = branchNewOffset;
          } else {
            break;
          }
        }
        if (loopResults.isNotEmpty) {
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
      if (!panicked.value) {
        final startOffset_${ruleId} = currentOffset.value;
        final startLoopOffset = currentOffset.value;
        final loopResults = <GreenNode?>[];
        while (currentOffset.value < text.Length) {
          final beforeIterOffset = currentOffset.value;
          final ${escErrorsVar} = ctx.RecoveredErrors.length;
          ${spec.code.trim()}
          if (${spec.matchedName} && ${spec.newOffsetName} > beforeIterOffset) {
            loopResults.add(${spec.parsedNodeName});
            currentOffset.value = ${spec.newOffsetName};
          } else {
            ${getRemoveErrorsExpr(escErrorsVar)}
            break;
          }
        }
        if (loopResults.isNotEmpty) {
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
        const loopRecoverMsg = `"${escapeDartString(`Expected at least one occurrence of ${loopExpected}`)}"`;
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
            if (${keywordDispatch ? `(${keywordDispatch.maskVar} & (1 << ${idx})) != 0` : 'true'}) {
              final beforeBranchOffset = currentOffset.value;
              final ${escErrorsVar}_branch = ctx.RecoveredErrors.length;
              ${spec.code.trim()}
              if (${spec.matchedName} && ${spec.newOffsetName} > beforeBranchOffset) {
                matchedBranch = true;
                matchedNode = ${spec.parsedNodeName};
                branchNewOffset = ${spec.newOffsetName};
              } else {
                ${getRemoveErrorsExpr(`${escErrorsVar}_branch`)}
              }
              if (matchedBranch) break matched_branch_${ruleId};
            }
            `);
          });

          return `
      ${getRuleComment(rule)}
      if (!panicked.value) {
        final startOffset_${ruleId} = currentOffset.value;
        final startLoopOffset = currentOffset.value;
        final loopResults = <GreenNode?>[];
        while (currentOffset.value < text.Length) {
          bool matchedBranch = false;
          GreenNode? matchedNode;
          int branchNewOffset = currentOffset.value;
          ${keywordDispatch ? keywordDispatch.decl : ''}

          matched_branch_${ruleId}: {
            ${branchChecks.join("\n").trim()}
          }
          if (matchedBranch) {
            loopResults.add(matchedNode);
            currentOffset.value = branchNewOffset;
          } else {
            break;
          }
        }
        if (loopResults.isNotEmpty) {
          results.add(SyntaxGreenNode.Create(NodeType.None, NodeStructure.OneOrMore, loopResults, ${ruleId}, currentOffset.value - startLoopOffset));
          hasCommitted.value = true;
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
      if (!panicked.value) {
        final startOffset_${ruleId} = currentOffset.value;
        final startLoopOffset = currentOffset.value;
        final loopResults = <GreenNode?>[];
        while (currentOffset.value < text.Length) {
          final beforeIterOffset = currentOffset.value;
          final ${escErrorsVar} = ctx.RecoveredErrors.length;
          ${spec.code.trim()}
          if (${spec.matchedName} && ${spec.newOffsetName} > beforeIterOffset) {
            loopResults.add(${spec.parsedNodeName});
            currentOffset.value = ${spec.newOffsetName};
          } else {
            ${getRemoveErrorsExpr(escErrorsVar)}
            break;
          }
        }
        if (loopResults.isNotEmpty) {
          results.add(SyntaxGreenNode.Create(NodeType.None, NodeStructure.OneOrMore, loopResults, ${ruleId}, currentOffset.value - startLoopOffset));
          hasCommitted.value = true;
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
          if (${spec.matchedName}) currentOffset.value = ${spec.newOffsetName};
          else seqMatched_${ruleId} = false;
        }
        `;
            } else {
              seqCode += `
        if (seqMatched_${ruleId}) {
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
        final skipRes_${ruleId} = Parse${triviaName}(text, scanOffset_${ruleId}, memo, ctx)!;
        if (skipRes_${ruleId}.Success) scanOffset_${ruleId} = skipRes_${ruleId}.NewOffset;`;
        } else if (SyntaxElement.defaultLeadingTrivia instanceof RegExp) {
          const dfaName = getOrCreateDfaMethod(SyntaxElement.defaultLeadingTrivia, 'Spec', ruleId);
          triviaSkipCode = `
        final matchedVal_${ruleId} = Ref<String?>(null);
        if (${dfaName}(text, scanOffset_${ruleId}, matchedVal_${ruleId})) scanOffset_${ruleId} += matchedVal_${ruleId}.value!.length;`;
        } else if (typeof SyntaxElement.defaultLeadingTrivia === 'string') {
          const escTrivia = escapeDartString(SyntaxElement.defaultLeadingTrivia);
          triviaSkipCode = `
        if (ParserExtensions.MatchLiteral(text, scanOffset_${ruleId}, "${escTrivia}", ${SyntaxElement.defaultLeadingTrivia.length})) scanOffset_${ruleId} += ${SyntaxElement.defaultLeadingTrivia.length};`;
        }

        return `
      ${getRuleComment(rule)}
      if (!panicked.value) {
        final ${escErrorsVar} = ctx.RecoveredErrors.length;
        final backupOffset_${ruleId} = currentOffset.value;
        var scanOffset_${ruleId} = currentOffset.value;
        // ----- SKIP TRIVIA START -----
        ${triviaSkipCode.trim()}
        // ----- SKIP TRIVIA END -----
        currentOffset.value = scanOffset_${ruleId};
        ${seqCode.trim()}
        currentOffset.value = backupOffset_${ruleId};
        if (${finalMatchCheck}) {
          ${getRemoveErrorsExpr(escErrorsVar)}
          return ParseResult()
            ..Success = false
            ..Error = "${escapeDartString(`Forbidden pattern${Array.isArray(rule.value) ? ' sequence' : ''} matched: ${(Array.isArray(rule.value) ? rule.value : [rule.value]).map((p: any) => SyntaxElement.getPatternDescription(p)).join(' ')}`)}"
            ..NewOffset = backupOffset_${ruleId}
            ..DependencyLimit = localMaxOffset.value
            ..RuleId = ${ruleId};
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
          if (${spec.matchedName}) {
            currentOffset.value = ${spec.newOffsetName};
          } else {
            seqMatched_${ruleId} = false;
          }
        }
        `;
            } else {
              seqCode += `
        if (seqMatched_${ruleId}) {
          ${spec.code.trim()}
          if (${spec.matchedName}) {
            currentOffset.value = ${spec.newOffsetName};
          } else {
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
        final skipRes_${ruleId} = Parse${triviaName}(text, scanOffset_${ruleId}, memo, ctx)!;
        if (skipRes_${ruleId}.Success) {
          scanOffset_${ruleId} = skipRes_${ruleId}.NewOffset;
        }`;
        } else if (SyntaxElement.defaultLeadingTrivia instanceof RegExp) {
          const dfaName = getOrCreateDfaMethod(SyntaxElement.defaultLeadingTrivia, 'Spec', ruleId);
          triviaSkipCode = `
        final matchedVal_${ruleId} = Ref<String?>(null);
        if (${dfaName}(text, scanOffset_${ruleId}, matchedVal_${ruleId})) {
          scanOffset_${ruleId} += matchedVal_${ruleId}.value!.length;
        }`;
        } else if (typeof SyntaxElement.defaultLeadingTrivia === 'string') {
          const escTrivia = escapeDartString(SyntaxElement.defaultLeadingTrivia);
          triviaSkipCode = `
        const litTrivia_${ruleId} = "${escTrivia}";
        if (ParserExtensions.MatchLiteral(text, scanOffset_${ruleId}, litTrivia_${ruleId}, ${SyntaxElement.defaultLeadingTrivia.length})) {
          scanOffset_${ruleId} += ${SyntaxElement.defaultLeadingTrivia.length};
        }`;
        }

        return `
      ${getRuleComment(rule)}
      if (!panicked.value) {
        final ${escErrorsVar} = ctx.RecoveredErrors.length;
        final backupOffset_${ruleId} = currentOffset.value;
        var scanOffset_${ruleId} = currentOffset.value;
        // ----- SKIP TRIVIA START -----
        ${triviaSkipCode.trim()}
        // ----- SKIP TRIVIA END -----
        currentOffset.value = scanOffset_${ruleId};
        ${seqCode.trim()}
        currentOffset.value = backupOffset_${ruleId};
        if (!${finalMatchCheck}) {
          ${getRemoveErrorsExpr(escErrorsVar)}
          ${getTryRecoverExpr(rule, `"${escapeDartString(`Assertion${Array.isArray(rule.value) ? ' sequence' : ''} failed: expected ${(Array.isArray(rule.value) ? rule.value : [rule.value]).map((p: any) => SyntaxElement.getPatternDescription(p)).join(' ')}`)}"`)}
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
          let code = `int ${indexVar} = -1;
                    GreenNode? ${nodeVar} = null;
                    int ${offsetVar} = currentOffset.value;`;
          alternatives.forEach((alt, i) => {
            const sId = nextSpecId();
            let dfaName: string | undefined;
            if (alt instanceof RegExp) {
              dfaName = getOrCreateDfaMethod(alt, 'Spec', ruleId);
            }
            const spec = compileSpeculativeMatch(alt, ruleId, sId, childElements, dfaName, getOrCreateDfaMethod, getDfaId);
            code += `
                    ${i === 0 ? '' : `if (${indexVar} < 0) {`}
                    {
                        final altErrors_${sId} = ctx.RecoveredErrors.length;
                        ${spec.code.trim()}
                        if (${spec.matchedName}) {
                            ${indexVar} = ${i};
                            ${nodeVar} = ${spec.parsedNodeName};
                            ${offsetVar} = ${spec.newOffsetName};
                        } else {
                            ${getRemoveErrorsExpr(`altErrors_${sId}`)}
                        }
                    }
                    ${i === 0 ? '' : '}'}`;
          });
          return { code, indexVar, nodeVar, offsetVar };
        };

        const addValidNode = (nodeVar: string) => getAddNodeIfValidCode(nodeVar, 'listResults');

        const commitItem = (attempt: { indexVar: string; nodeVar: string; offsetVar: string }) => `
                        listCount_${ruleId}++;
                        listSeen_${ruleId}[${attempt.indexVar}] = true;
                        ${addValidNode(attempt.nodeVar)}
                        currentOffset.value = ${attempt.offsetVar};`;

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
                String missingLabel_${ruleId} = "";
                ${requiredIndices.map(idx => `if (missingLabel_${ruleId} == "" && !listSeen_${ruleId}[${idx}]) missingLabel_${ruleId} = "${escapeDartString(altName(alternatives[idx]))}";`).join('\n                ')}
                if (listCount_${ruleId} > 0 && missingLabel_${ruleId} != "") {
                    listOk_${ruleId} = false;
                    currentOffset.value = startOffset_${ruleId};
                    ${getRemoveErrorsExpr(escErrorsVar)}
                    ${getTryRecoverExpr(rule, `"Missing required element in separated list: " + missingLabel_${ruleId}`, `startOffset_${ruleId}`)}
                }`;

        return `
      ${getRuleComment(rule)}
      if (!panicked.value) {
        final startOffset_${ruleId} = currentOffset.value;
        final listResults = <GreenNode?>[];
        final ${escErrorsVar} = ctx.RecoveredErrors.length;
        int listCount_${ruleId} = 0;
        final listSeen_${ruleId} = List<bool>.filled(${alternatives.length}, false);
        bool firstItemDone_${ruleId} = false;
        ${allowLeading ? `
        {
          final leadErrors_${ruleId} = ctx.RecoveredErrors.length;
          ${specSep.code.trim()}
          if (${specSep.matchedName}) {
            final leadSepOffset_${ruleId} = ${specSep.newOffsetName};
            final GreenNode? leadSepNode_${ruleId} = ${specSep.parsedNodeName};
            currentOffset.value = leadSepOffset_${ruleId};
            ${leadAttempt.code}
            currentOffset.value = startOffset_${ruleId};
            if (${leadAttempt.indexVar} >= 0) {
              ${addValidNode(`leadSepNode_${ruleId}`)}
              ${commitItem(leadAttempt)}
              firstItemDone_${ruleId} = true;
            } else {
              ${getRemoveErrorsExpr(`leadErrors_${ruleId}`)}
            }
          }
        }` : ''}

        if (!firstItemDone_${ruleId}) {
          final firstErrors_${ruleId} = ctx.RecoveredErrors.length;
          ${firstAttempt.code}
          if (${firstAttempt.indexVar} >= 0) {
            ${commitItem(firstAttempt)}
          } else {
            // Zero-or-more: an empty list is valid (e.g. {} or []).
            ${getRemoveErrorsExpr(`firstErrors_${ruleId}`)}
          }
        }

        while (currentOffset.value < text.Length) {
          final beforeSepOffset_${ruleId} = currentOffset.value;
          final sepErrors_${ruleId} = ctx.RecoveredErrors.length;
          ${specSep.code.trim()}
          if (!${specSep.matchedName}) {
            ${getRemoveErrorsExpr(`sepErrors_${ruleId}`)}
            break;
          }
          final sepNodeOffset_${ruleId} = ${specSep.newOffsetName};
          final GreenNode? sepNode_${ruleId} = ${specSep.parsedNodeName};
          currentOffset.value = sepNodeOffset_${ruleId};
          final itemErrors_${ruleId} = ctx.RecoveredErrors.length;
          ${loopAttempt.code}
          currentOffset.value = beforeSepOffset_${ruleId};
          if (${loopAttempt.indexVar} >= 0) {
            ${addValidNode(`sepNode_${ruleId}`)}
            ${commitItem(loopAttempt)}
            if (currentOffset.value <= beforeSepOffset_${ruleId}) break;
          } else {
            ${getRemoveErrorsExpr(`itemErrors_${ruleId}`)}
            ${allowTrailing ? `${addValidNode(`sepNode_${ruleId}`)}
            currentOffset.value = sepNodeOffset_${ruleId};` : getRemoveErrorsExpr(`sepErrors_${ruleId}`)}
            break;
          }
        }

        bool listOk_${ruleId} = true;
        ${requiredCheck}

        if (listOk_${ruleId} && listResults.isNotEmpty)
          results.add(SyntaxGreenNode.Create(NodeType.None, NodeStructure.ZeroOrMore, listResults, ${ruleId}, currentOffset.value - startOffset_${ruleId}));
      }`;
      }
      if (rule.type === 'eof') {
        return `
      ${getRuleComment(rule)}
      if (!panicked.value) {
        final startOffset_${ruleId} = currentOffset.value;
        localMaxOffset.value = Max(localMaxOffset.value, currentOffset.value + 1);
        if (currentOffset.value == text.Length) {
          results.add(SyntaxGreenNode.Create(NodeType.None, NodeStructure.Eof, null, ${ruleId}, 0));
        } else {
          ${getTryRecoverExpr(rule, `"Expected EOF"`)}
        }
      }`;
      }
      return "      // Unsupported rule type";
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
        forceOpen = `bool savedForce_${uniqueId} = ctx.ForceRecover;
        ctx.ForceRecover = false;`;
        forceClose = `ctx.ForceRecover = savedForce_${uniqueId};`;
      } else if (rule.type === 'oneOrMore') {
        forceOpen = `bool savedForce_${uniqueId} = ctx.ForceRecover;
        int forceIteration_${uniqueId} = 0;`;
        forceClose = `ctx.ForceRecover = savedForce_${uniqueId};`;
        inner = codeBlock.replace(
          /while \(currentOffset\.value < text\.Length\)\s*\{/,
          (m) => `${m}\n          ctx.ForceRecover = forceIteration_${uniqueId}++ == 0 && savedForce_${uniqueId};`
        );
      }

      return `
      bool prevForceRecover_${uniqueId} = ctx.ForceRecover;
      ctx.ForceRecover = prevForceRecover_${uniqueId} || hasCommitted.value;
      ctx.ActiveRuleStack!.add(${uniqueId});
      try {
        ${forceOpen}
        ${inner}
        ${forceClose}
      } finally {
        ctx.ActiveRuleStack!.removeAt(ctx.ActiveRuleStack!.length - 1);
        ctx.ForceRecover = prevForceRecover_${uniqueId};
      }`;
    }).join("\n");
    const instantiator = `SyntaxGreenNode.Create(NodeType.${elName}, NodeStructure.Node, results, ruleId, currentOffset.value - offset)`;
    // With the profiler disabled the wrapper disappears entirely: Parse${elName}
    // *is* the core method, so the hot path pays neither the call nor the branch.
    const methodOpener = includeProfiler
      ? `  ParseResult? Parse${elName}(ITextDocument text, int offset, SpatialCSTIndex memo, ParserContext ctx) {
    // Cooperative cancellation: one token read per element attempt.
    ctx.CheckCancellation(offset);
    // Profiling lives in a thin wrapper so the parse path stays unindented
    // and unchanged; the extra call is negligible next to an element parse.
    if (!ctx.Profile) return Parse${elName}Core(text, offset, memo, ctx);
    final profilerNode = ctx.BeginProfile("${elName}", offset);
    try {
      return Parse${elName}Core(text, offset, memo, ctx);
    } finally {
      ctx.EndProfile(profilerNode);
    }
  }

  ParseResult? Parse${elName}Core(ITextDocument text, int offset, SpatialCSTIndex memo, ParserContext ctx) {
    final ruleId = ${el.id};`
      : `  ParseResult? Parse${elName}(ITextDocument text, int offset, SpatialCSTIndex memo, ParserContext ctx) {
    // Cooperative cancellation: one token read per element attempt.
    ctx.CheckCancellation(offset);
    final ruleId = ${el.id};`;
    return `${methodOpener}
    final cachedRef = Ref<ParseResult?>(null);
    if (memo.TryGet(ruleId, offset, cachedRef)) {
      final cached = cachedRef.value;
      if (cached != null) {
        if (cached.RecoveredErrors != null) {
          // Mirror the TS engine: the cached errors were already added
          // to ctx by the original parse, so re-adding them blindly
          // duplicates every recovered error on a memo hit.
          for (final err in cached.RecoveredErrors!) {
            if (!ctx.RecoveredErrors.any((e) => e.Offset == err.Offset && e.Message == err.Message)) {
              ctx.RecoveredErrors.add(err);
            }
          }
        }${includeProfiler ? `
        if (ctx.Profile) ctx.ProfileStack[ctx.ProfileStack.length - 1].CacheHit = true;` : ''}
        return cached;
      }
    }
    final currentOffset = Ref<int>(offset);
    final localMaxOffset = Ref<int>(offset);
    final results = <GreenNode?>[];
    final panicked = Ref<bool>(false);
    final hasCommitted = Ref<bool>(false);
    final initialErrorsLength = ctx.RecoveredErrors.length;
    final isRoot = ${el === rootElement ? "true" : "false"};

    int lastStructuralOffset = offset;
    int lastStructuralResultsCount = 0;
${ruleBlocks}
    final nextRes = ParseResult()
      ..Success = true
      ..Node = ${instantiator}
      ..NewOffset = currentOffset.value
      ..DependencyLimit = localMaxOffset.value
      ..RuleId = ruleId
      ..RecoveredErrors = ctx.RecoveredErrors.length > initialErrorsLength
          ? ctx.RecoveredErrors.sublist(initialErrorsLength, ctx.RecoveredErrors.length)
          : null;
    memo.Set(ruleId, offset, nextRes);
    return nextRes;
  }`;
  }).join("\n\n");
  const combinedRegexes = Array.from(new Set([...regexFields, ...speculativeRegexes]));

  const ruleCasesList = elements.map(el => {
    const elName = sanitize(el.name);
    return `      case ${el.id}:
        return Parse${elName}(text, offset, memo, ctx);`;
  });
  const elementRuleIdsMapping = elements.map(el => `    NodeType.${sanitize(el.name)}: ${el.id}`).join(",\n");
  const seenRuleCaseIds = new Set<number>();
  for (const rule of rules) {
    if (seenRuleCaseIds.has(rule.id)) continue;
    seenRuleCaseIds.add(rule.id);
    if (rule.type === 'element' && rule.value instanceof SyntaxElement) {
      ruleCasesList.push(`      case ${rule.id}:
        return Parse${sanitize(rule.value.name)}(text, offset, memo, ctx);`);
    } else if (rule.type === 'literal') {
      const lit = escapeDartString(rule.value);
      ruleCasesList.push(`      case ${rule.id}:
        if (ParserExtensions.MatchLiteral(text, offset, "${lit}", ${rule.value.length}, false)) {
          return ParseResult()
            ..Success = true
            ..NewOffset = offset + ${rule.value.length};
        }
        return null;`);
    } else if (rule.type === 'caseInsensitiveLiteral') {
      const lit = escapeDartString(rule.value.source);
      ruleCasesList.push(`      case ${rule.id}:
        if (ParserExtensions.MatchLiteral(text, offset, "${lit}", ${rule.value.source.length}, true)) {
          return ParseResult()
            ..Success = true
            ..NewOffset = offset + ${rule.value.source.length};
        }
        return null;`);
    } else if (rule.type === 'regex') {
      const dfaMethodName = getOrCreateDfaMethod(rule.value, 'Rule', rule.id);
      ruleCasesList.push(`      case ${rule.id}:
        {
          final mval_${rule.id} = Ref<String?>(null);
          if (${dfaMethodName}(text, offset, mval_${rule.id})) {
            return ParseResult()
              ..Success = true
              ..NewOffset = offset + mval_${rule.id}.value!.length;
          }
          return null;
        }`);
    } else if (rule.type === 'eof') {
      ruleCasesList.push(`      case ${rule.id}:
        if (offset == text.Length) {
          return ParseResult()
            ..Success = true
            ..NewOffset = offset;
        }
        return null;`);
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
          ruleCasesList.push(`      case ${rule.id}:
        {
          final ${resVar} = Parse${sanitize(uniqueItems[0].name)}(text, offset, memo, ctx);
          return ${resVar} != null && ${resVar}.Success${progressCheck(resVar)} ? ${resVar} : null;
        }`);
        } else {
          ruleCasesList.push(`      case ${rule.id}:
        return Parse${sanitize(uniqueItems[0].name)}(text, offset, memo, ctx);`);
        }
      } else if (uniqueItems.length > 1) {
        const attempts = uniqueItems.map(item =>
          `          ${resVarFor(rule)} = Parse${sanitize(item.name)}(text, offset, memo, ctx);
          if (${resVarFor(rule)} != null && ${resVarFor(rule)}.Success${progressCheck(resVarFor(rule))}) return ${resVarFor(rule)};`
        ).join("\n");
        ruleCasesList.push(`      case ${rule.id}:
        {
          ParseResult? ${resVarFor(rule)};
${attempts}
          return null;
        }`);
      }
    }
  }
  function resVarFor(rule: any): string {
    return `res_${rule.id}`;
  }
  const ruleCases = ruleCasesList.join("\n");
  const parserCode = `enum NodeType {
  None,
  ${customNodeTypes.join(",\n  ")}
}

abstract class SyntaxRedNode extends RedNode {
  SyntaxRedNode(GreenNode green, RedNode? parent, int offset) : super(green, parent, offset);

  void Accept(SyntaxVisitor visitor);
  SyntaxRedNode AcceptRewriter(SyntaxRewriter rewriter);
}

class GenericSyntaxRedNode extends SyntaxRedNode {
  GenericSyntaxRedNode(GreenNode green, RedNode? parent, int offset) : super(green, parent, offset);

  @override
  void Accept(SyntaxVisitor visitor) => visitor.VisitDefault(this);
  @override
  SyntaxRedNode AcceptRewriter(SyntaxRewriter rewriter) => rewriter.VisitDefault(this);
}

class SyntaxGreenNode extends TypedGreenNode<NodeType> {
  SyntaxGreenNode(NodeType type, NodeStructure structure, Object? value, int ruleId, int width)
      : super(value, ruleId, width, type, structure);

  @override
  GreenNode CreateWith(NodeStructure structure, Object? value, int width) {
    return Create(this.Type, structure, value, RuleId, width);
  }

  @override
  RedNode CreateRedNode(RedNode? parent, int offset) {
    switch (this.Type) {
${factoryCases}
      default:
        return GenericSyntaxRedNode(this, parent, offset);
    }
  }

  // Isolate-local: C# used [ThreadStatic] because a shared cache lock dominated
  // the profile; Dart isolates are single-threaded, so a plain static stands in
  // for the per-thread slot (sharing across isolates would only save memory).
  static Map<GreenNodeKey<NodeType>, WeakReference<SyntaxGreenNode>>? _greenNodeCache;
  static int _addedSincePrune = 0;

  static SyntaxGreenNode Create(NodeType type, NodeStructure structure, Object? value, int ruleId, int width) {
    final key = GreenNodeKey<NodeType>(type, structure, width, value);

    var cache = _greenNodeCache;
    if (cache == null) {
      cache = <GreenNodeKey<NodeType>, WeakReference<SyntaxGreenNode>>{};
      _greenNodeCache = cache;
    }
    final weakRef = cache[key];
    if (weakRef != null) {
      final cachedNode = weakRef.target;
      if (cachedNode != null) {
        return cachedNode;
      }
    }
    final newNode = SyntaxGreenNode(type, structure, value, ruleId, width);
    cache[key] = WeakReference<SyntaxGreenNode>(newNode);

    _addedSincePrune++;
    if (_addedSincePrune > 5000) {
      PruneCache(cache);
      _addedSincePrune = 0;
    }
    return newNode;
  }

  static void PruneCache(Map<GreenNodeKey<NodeType>, WeakReference<SyntaxGreenNode>> cache) {
    final deadKeys = <GreenNodeKey<NodeType>>[];
    for (final kvp in cache.entries) {
      if (kvp.value.target == null) {
        deadKeys.add(kvp.key);
      }
    }
    for (final k in deadKeys) {
      cache.remove(k);
    }
  }

  static SyntaxGreenNode CreateTerminal(NodeStructure structure, String value, int ruleId, [int width = -1]) =>
      Create(NodeType.None, structure, value, ruleId, width == -1 ? value.length : width);

  static SyntaxGreenNode FromLiteral(String text, int ruleId) =>
      Create(NodeType.None, NodeStructure.Literal, text, ruleId, text.length);

  static SyntaxGreenNode FromText(String text, int ruleId) =>
      Create(NodeType.None, NodeStructure.Token, text, ruleId, text.length);

  static SyntaxGreenNode FromInteger(int value, int ruleId) {
    final text = value.toString();
    return Create(NodeType.None, NodeStructure.Token, text, ruleId, text.length);
  }

  static SyntaxGreenNode FromFloat(double value, int ruleId) {
    final text = value.toString();
    return Create(NodeType.None, NodeStructure.Token, text, ruleId, text.length);
  }

  static SyntaxGreenNode FromByte(int value, int ruleId) {
    final text = value.toString();
    return Create(NodeType.None, NodeStructure.Token, text, ruleId, text.length);
  }

  static SyntaxGreenNode FromSByte(int value, int ruleId) {
    final text = value.toString();
    return Create(NodeType.None, NodeStructure.Token, text, ruleId, text.length);
  }

  static SyntaxGreenNode FromInt16(int value, int ruleId) {
    final text = value.toString();
    return Create(NodeType.None, NodeStructure.Token, text, ruleId, text.length);
  }

  static SyntaxGreenNode FromUInt16(int value, int ruleId) {
    final text = value.toString();
    return Create(NodeType.None, NodeStructure.Token, text, ruleId, text.length);
  }

  static SyntaxGreenNode FromInt32(int value, int ruleId) {
    final text = value.toString();
    return Create(NodeType.None, NodeStructure.Token, text, ruleId, text.length);
  }

  static SyntaxGreenNode FromUInt32(int value, int ruleId) {
    final text = value.toString();
    return Create(NodeType.None, NodeStructure.Token, text, ruleId, text.length);
  }

  static SyntaxGreenNode FromInt64(int value, int ruleId) {
    final text = value.toString();
    return Create(NodeType.None, NodeStructure.Token, text, ruleId, text.length);
  }

  static SyntaxGreenNode FromUInt64(int value, int ruleId) {
    final text = value.toString();
    return Create(NodeType.None, NodeStructure.Token, text, ruleId, text.length);
  }

  static SyntaxGreenNode FromSingle(double value, int ruleId) {
    final text = value.toString();
    return Create(NodeType.None, NodeStructure.Token, text, ruleId, text.length);
  }

  static SyntaxGreenNode FromDouble(double value, int ruleId) {
    final text = value.toString();
    return Create(NodeType.None, NodeStructure.Token, text, ruleId, text.length);
  }

  static SyntaxGreenNode FromBoolean(bool value, int ruleId) {
    final text = value ? "true" : "false";
    return Create(NodeType.None, NodeStructure.Token, text, ruleId, text.length);
  }
}

// #region Rule Flattened Parser Engine

class ${rootName}Parser implements IParserRunner {
  static final Map<int, String> QueryInfo = <int, String>{
__RULE_TOKEN_NAMES_INIT__
  };

  static final Map<int, int> _ruleIdMapping = <int, int>{
${ruleIdMapping}
  };

  static final Map<int, List<int>> _ruleNextSiblings = <int, List<int>>{
${ruleNextSiblingsMapping}
  };

  static final Set<int> _ruleIsLoop = <int>{
${ruleIsLoopList}
  };

  static final Map<int, List<int>> _ruleFirstRanges = <int, List<int>>{
${ruleFirstRangesMapping}
  };

  static final Map<int, List<ExpectedRule>> _ruleExpectations = <int, List<ExpectedRule>>{
${ruleExpectationsMapping}
  };

  // NodeType (the element's stable identity in a green node) to element id.
  // GreenNode.RuleId cannot be used for this: the node cache key omits it.
  static final Map<NodeType, int> _elementRuleIds = <NodeType, int>{
${elementRuleIdsMapping}
  };

${keywordTrieFields.size > 0 ? Array.from(keywordTrieFields.values()).join('\n') + '\n' : ''}${buildDefaultTriviaCanMatch()}
  @override
  Set<int> get RuleIsLoop => _ruleIsLoop;
  @override
  Map<int, List<int>> get RuleFirstRanges => _ruleFirstRanges;
  @override
  Map<int, List<int>> get RuleNextSiblings => _ruleNextSiblings;
  @override
  Map<int, int> get RuleIdMapping => _ruleIdMapping;
  @override
  Map<int, List<ExpectedRule>> get RuleExpectations => _ruleExpectations;
  @override
  bool TryGetElementRuleId(Object? typeObject, Ref<int> elementId) {
    if (typeObject is NodeType && _elementRuleIds.containsKey(typeObject)) {
      elementId.value = _elementRuleIds[typeObject]!;
      return true;
    }
    elementId.value = -1;
    return false;
  }

  static NodeType GetNodeType(GreenNode node) => node is TypedGreenNode<NodeType> ? node.Type : NodeType.None;

  // C# overloads GetNodeType(GreenNode) / GetNodeType(RedNode); Dart has no
  // overloading, so the red-node variant gets its own name.
  static NodeType GetRedNodeType(RedNode? node) {
    final green = node?.Green;
    if (green is TypedGreenNode<NodeType>) return green.Type;
    return NodeType.None;
  }

${combinedRegexes.join("\n")}
  @override
  ParseResult? Parse(ITextDocument text, int offset, SpatialCSTIndex memo, ParserContext ctx) =>
      Parse${rootName}(text, offset, memo, ctx);

  @override
  ParseResult? ParseRule(int ruleId, ITextDocument text, int offset, SpatialCSTIndex memo, ParserContext ctx) {
    switch (ruleId) {
${ruleCases}
      default:
        return null;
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
    ruleTokenNamesInit = uniqueTokenNames.map(r => `    ${r.ruleId}: "${r.tokenName}"`).join(",\n");
  }
  return parserCode.replace('__RULE_TOKEN_NAMES_INIT__', ruleTokenNamesInit).replace('__ELEMENT_RULE_IDS__', elementRuleIdsMapping);
}

export class DartCodeGenerator extends BaseCodeGenerator {
  private packageName: string;
  private includeProfiler: boolean;

  constructor(rootElement: SyntaxElement, packageName: string = "syntaxengine", includeProfiler: boolean = false) {
    super(rootElement);
    this.packageName = packageName;
    this.includeProfiler = includeProfiler;
  }

  public generate(): string {
    const coreCode = generateCoreDartCode(this.packageName, this.includeProfiler);
    const parserCode = generateParserAndNodeDartCode(this.rootElement, this.packageName, this.includeProfiler);
    const astCode = generateStronglyTypedNodeClasses(this.rootElement, this.packageName);

    // The core template is a complete Dart library (imports included): Dart
    // has no namespace braces to splice, so the parser and AST sections are
    // simply appended to it.
    return `${coreCode}

// #region Specific Grammar Parser and Red Nodes
${parserCode}

${astCode}
// #endregion
`;
  }
}

/**
 * Generates the complete, self-contained Dart code string.
 */
export function generateFullDart(
  rootElement: SyntaxElement,
  options: {
    package?: string;
    includeProfiler?: boolean;
  } = {}
): string {
  const generator = new DartCodeGenerator(rootElement, options.package || "syntaxengine", options.includeProfiler ?? false);
  return generator.generate();
}

/**
 * Custom file export interface representing independent Dart compiler files.
 */
export interface GeneratedFile {
  name: string;
  content: string;
}

/**
 * Generates custom separate file splits so that core classes can stay un-duplicated
 * and strongly-typed nodes can reside in their own folders or single consolidated file.
 */
export function generateModularDart(
  rootElement: SyntaxElement,
  options: {
    package?: string;
    includeProfiler?: boolean;
  } = {}
): GeneratedFile[] {
  const pkg = options.package || "syntaxengine";
  const includeProfiler = options.includeProfiler ?? false;
  const rootName = sanitize(rootElement.name);
  const files: GeneratedFile[] = [];
  // 1. Core classes file
  files.push({
    name: "syntaxengine_core.dart",
    content: generateCoreDartCode(pkg, includeProfiler)
  });
  // 2. Parser specific file combined with strongly-typed AST nodes
  const parserCode = generateParserAndNodeDartCode(rootElement, pkg, includeProfiler);
  const astCode = generateStronglyTypedNodeClasses(rootElement, pkg);

  const combinedParserContent = `import 'syntaxengine_core.dart';

${parserCode}

// #region Strongly Typed AST Classes
${astCode}
// #endregion
`;

  files.push({
    name: `${rootName}_parser.dart`,
    content: combinedParserContent
  });
  return files;
}

/**
 * Generates core classes independently definitions for modular use.
 * The profiler members are omitted unless includeProfiler is set: they are a
 * debugging aid with a per-element-parse cost in the hot path.
 */
export function generateCoreDartCode(packageName: string = "syntaxengine", includeProfiler: boolean = false): string {
  let template = dartCore;
  if (!includeProfiler) {
    template = template.replace(/[ \t]*\/\/ __PROFILER_START__[\s\S]*?\/\/ __PROFILER_END__\r?\n?/g, '');
  } else {
    // The markers are generation-only; never emit them.
    template = template.replace(/[ \t]*\/\/ __PROFILER_(START|END)__\r?\n?/g, '');
  }
  return template.replace(/__NAMESPACE_NAME__/g, packageName);
}



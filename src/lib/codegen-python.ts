import { SyntaxElement, unwrapToken, NamedRegExp, RuleHelper } from './syntax-element';
import pythonCore from './python-core.txt?raw';
import { 
  sanitize, 
  compileDFA, 
  escapeString, 
  collectElements,
  collectEnumMembers,
  BaseCodeGenerator,
  compileDFATransitions,
  getRegexGeneratedId,
  hasLazyQuantifier,
  DfaRegistry,
  GrammarAnalysis,
  getRuleComment as getSharedRuleComment,
  getRecoveryErrorExpr
} from './codegen-core';
import { isSimpleCaseInsensitiveRegex } from './utils';

let specIdCounter = 0;
const nextSpecId = () => ++specIdCounter;

export let currentRuleTokenNames: { ruleId: number; tokenName: string }[] = [];

// ---------------------------------------------------------------------------
// Python-specific formatting helpers (the shared ones emit C# syntax).
// ---------------------------------------------------------------------------

/**
 * Escapes a string for a double-quoted Python literal. escapeString escapes
 * exactly the characters Python also interprets (backslash, quote, newline,
 * CR, tab), so the C# emitter's routine is reused unchanged.
 */
function pyStr(str: any): string {
  return `"${escapeString(str)}"`;
}

/**
 * Comment header describing a rule, emitted above generated parser code. The
 * shared helper produces the C# '//' form; Python uses '#'.
 */
function getRuleComment(rule: any): string {
  return getSharedRuleComment(rule).replace(/^\/\//, '#');
}

/**
 * Length of a string in code points: Python string indices count code points,
 * so generated lengths must too (TS strings are UTF-16 like C#).
 */
function cpLen(s: string): number {
  return Array.from(s).length;
}

/**
 * Python char literal for a code point (the C# formatChar emits C# char
 * syntax such as (char)10, which Python cannot parse).
 */
function formatPythonChar(cp: number): string {
  if (cp === 10) return "'\\n'";
  if (cp === 13) return "'\\r'";
  if (cp === 9) return "'\\t'";
  if (cp === 39) return "\"'\"";
  if (cp === 92) return "'\\\\'";
  if (cp >= 32 && cp <= 126) return `'${String.fromCharCode(cp)}'`;
  return `chr(${cp})`;
}

/**
 * Range test on a char `c`, or null when the range lies beyond the BMP.
 */
function charRangeExprPython(r: { start: number; end: number }): string | null {
  if (r.start > 0xFFFF) return null;
  const end = Math.min(r.end, 0xFFFF);
  return r.start === end
    ? `c == ${formatPythonChar(r.start)}`
    : `(c >= ${formatPythonChar(r.start)} and c <= ${formatPythonChar(end)})`;
}

/**
 * Validity test for a parsed node, shared by every target's parser code.
 */
function getIsValidNodeExprPython(varName: string): string {
  return `(${varName}.Width > 0 or ${varName}.Structure == NodeStructure.Eof)`;
}

/**
 * Shifts every line of a code block by `spaces`, dropping blank leading and
 * trailing lines. Python is indentation-sensitive, so where the C# emitter
 * splices fragments with ${code.trim()} the Python emitter re-indents them
 * relative to their insertion point instead.
 */
function indentBlock(code: string, spaces: number): string {
  const pad = ' '.repeat(spaces);
  return code
    .replace(/^\n+|\n+$/g, '')
    .split('\n')
    .map(l => (l.length ? pad + l : l))
    .join('\n');
}

/**
 * Member/identifier escaping: Python keywords cannot be attribute names, so
 * they get the conventional trailing underscore (the C# emitter escapes with
 * a leading '@' instead).
 */
const PY_KEYWORDS = new Set([
  'False', 'None', 'True', 'and', 'as', 'assert', 'async', 'await', 'break',
  'class', 'continue', 'def', 'del', 'elif', 'else', 'except', 'finally', 'for',
  'from', 'global', 'if', 'import', 'in', 'is', 'lambda', 'nonlocal', 'not',
  'or', 'pass', 'raise', 'return', 'try', 'while', 'with', 'yield'
]);

function pyIdentifier(name: string): string {
  return PY_KEYWORDS.has(name) ? name + '_' : name;
}

/**
 * Reference to the NodeType member with the given C# name. 'None' is a Python
 * keyword, so it is declared as None_ (NodeType.__str__ still prints "None").
 */
function nodeTypeMember(name: string): string {
  return name === 'None' ? 'None_' : name;
}

function nodeTypeRef(name: string): string {
  return `NodeType.${nodeTypeMember(name)}`;
}

export function generateDFAPythonMethod(methodName: string, regex: RegExp, ruleId: number, type: 'Rule' | 'Spec'): string {
  const patternStr = regex.source;
  
  try {
    const { acceptingStateIds, transitions } = compileDFATransitions(regex);
    // Lazy patterns must stop at the first accepting position: a DFA naturally
    // finds the longest match, which would make /A[\s\S]*?B/ swallow to the
    // last B while the TS engine (a backtracking regex) stops at the first.
    const lazy = hasLazyQuantifier(regex);
    // In the loop a lazy accept must leave the loop (the C# goto end_match);
    // after the loop it is already at the end, so it only records the match.
    const acceptingInLoop = acceptingStateIds
      .map(id => lazy
        ? `if state == ${id}:\n    finalMatchLength = i\n    break`
        : `if state == ${id}:\n    finalMatchLength = i`)
      .join('\n');
    const acceptingFinal = acceptingStateIds
      .map(id => `if state == ${id}:\n    finalMatchLength = i`)
      .join('\n');
    
    const transitionCasesList: string[] = [];
    for (const trans of transitions) {
      const conditions: string[] = [];
      for (const t of trans.targets) {
        if (t.isFallback) {
          const exclStr = t.excluded.map(charRangeExprPython).filter(Boolean).join(' or ');
          if (exclStr.length > 0) {
            // Guarded fallback: still cheap, but never accepts excluded chars.
            const ifKeyword = conditions.length === 0 ? 'if' : 'elif';
            conditions.push(`${ifKeyword} not (${exclStr}):\n    state = ${t.targetId}  # Guarded fallback`);
          } else {
            // Fallback transition: always taken, so no break is needed.
            conditions.push(`else:\n    state = ${t.targetId}  # Fallback transition`);
          }
        } else {
          const rangeExprs = t.ranges.map(charRangeExprPython).filter(Boolean);
          if (rangeExprs.length === 0) continue;
          const condStr = rangeExprs.join(' or ');
          const ifKeyword = conditions.length === 0 ? 'if' : 'elif';
          conditions.push(`${ifKeyword} ${condStr}:\n    state = ${t.targetId}`);
        }
      }
      
      if (conditions.length > 0) {
        const lastCond = conditions[conditions.length - 1];
        if (!lastCond.includes('# Fallback transition')) {
          conditions.push(`else:\n    break`);
        }
      } else {
        conditions.push(`break`);
      }
      
      const ifKeyword = transitionCasesList.length === 0 ? 'if' : 'elif';
      transitionCasesList.push(`${ifKeyword} state == ${trans.dStateId}:\n${indentBlock(conditions.join('\n'), 4)}`);
    }
    if (transitionCasesList.length > 0) {
      // default: goto end_match;
      transitionCasesList.push(`else:\n    break`);
    } else {
      transitionCasesList.push(`break`);
    }
    const transitionsCases = transitionCasesList.join('\n');
    
    return `
    def ${methodName}(self, text, offset, matchedValue):
        # DfaMatcher: matchedValue is an out parameter, a Ref.
        matchedValue.value = ""
        textLength = text.Length
        if offset >= textLength:
            return False
        mem = text.GetText(offset, textLength - offset)
        span = mem
        spanLength = len(span)
        state = 0
        finalMatchLength = -1
        i = 0
        while i < spanLength:
${indentBlock(acceptingInLoop, 12)}
            c = span[i]
${indentBlock(transitionsCases, 12)}
            i += 1
        else:
${indentBlock(acceptingFinal, 12)}
        # end_match:
        if finalMatchLength != -1:
            matchedValue.value = span[0:finalMatchLength]
            return True
        return False
`;
  } catch (err: any) {
    console.warn(`DFA compiler fallback for /${patternStr}/:`, err);
    const errMsg = err?.message || String(err);
    const errStackComment = err?.stack ? err.stack.split('\n').map((l: string) => `# ${l}`).join('\n') : `# No stack trace available`;
    const escapedErrMsg = escapeString(errMsg);
    return `
    # Regular Expression Fallback
    # DFA Compilation Failed: ${errMsg.replace(/\ng/, ' ')}
${errStackComment}
    # warning: DFA compilation failed for ${methodName} (Pattern: /${escapeRegex(regex)}/): ${escapedErrMsg}
    Regex_Obj_${methodName} = re.compile("^${escapeString(regex.source)}")
    def ${methodName}(self, text, offset, matchedValue):
        matchedValue.value = ""
        if offset >= text.Length:
            return False
        mem = text.GetText(offset, text.Length - offset)
        slice_ = mem
        match = self.Regex_Obj_${methodName}.search(slice_)
        if match is not None and match.start() == 0:
            matchedValue.value = match.group(0)
            return True
        return False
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
 * Formats a speculative match in Python for nested rules like Choice, Optional, ZeroOrMore.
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
${leadSpec.code}
if ${leadSpec.matchedName}:
    currentOffset.value = ${leadSpec.newOffsetName}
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
${trailSpec.code}
if ${trailSpec.matchedName}:
    currentOffset.value = ${trailSpec.newOffsetName}
`;
    }

    let astCode = `${astVar} = ${innerSpec.parsedNodeName}`;
    let astReassign = "";
    if ((leadSpec || trailSpec) && innerPattern instanceof SyntaxElement) {
      // The lead/trail trivia were consumed by this wrapper, so their nodes must be
      // kept in the tree; dropping them leaves a parent width larger than its children.
      // Zero-width trivia are skipped - the direct parse path does not record them either.
      const elName = sanitize(innerPattern.name);
      const parts: string[] = [];
      const conditions: string[] = [];
      if (leadSpec) {
        const cond = `(${leadSpec.matchedName} and ${leadSpec.parsedNodeName} is not None and ${leadSpec.parsedNodeName}.Width > 0)`;
        conditions.push(cond);
        parts.push(`(${leadSpec.parsedNodeName} if ${cond} else None)`);
      }
      parts.push(innerSpec.parsedNodeName);
      if (trailSpec) {
        const cond = `(${trailSpec.matchedName} and ${trailSpec.parsedNodeName} is not None and ${trailSpec.parsedNodeName}.Width > 0)`;
        conditions.push(cond);
        parts.push(`(${trailSpec.parsedNodeName} if ${cond} else None)`);
      }
      astReassign = `if ${conditions.join(" or ")}:
    ${astVar} = SyntaxGreenNode.Create(${nodeTypeRef(elName)}, NodeStructure.Node, [${parts.join(", ")}], ${ruleId}, ${offsetVar} - startOffset_${varId})`;
    }
    code = `
startOffset_${varId} = currentOffset.value
${leadCode}
savedOffsetBefInner_${varId} = currentOffset.value
${innerSpec.code}
${mVar} = ${innerSpec.matchedName}
${offsetVar} = ${innerSpec.newOffsetName}
${astCode}
if ${mVar}:
    currentOffset.value = ${offsetVar}
${indentBlock(trailCode, 4)}
    ${offsetVar} = currentOffset.value
${indentBlock(astReassign, 4)}
    currentOffset.value = startOffset_${varId}
else:
    currentOffset.value = startOffset_${varId}
maxDep_${varId} = ${innerSpec.maxDepName}
`;
    return { code, matchedName: mVar, parsedNodeName: astVar, newOffsetName: offsetVar, maxDepName: `maxDep_${varId}` };
  }

  if (pattern instanceof RegExp) {
    if (isSimpleCaseInsensitiveRegex(pattern)) {
      const esc = escapeString(pattern.source);
      code = `
${astVar} = Ref()
${offsetVar} = Ref()
${mVar} = ParserExtensions.SpeculativeMatchLiteral(text, SyntaxGreenNode.CreateTerminal, ${ruleId}, "${esc}", ${cpLen(pattern.source)}, True, currentOffset.value, localMaxOffset, ctx, ${astVar}, ${offsetVar})
${astVar} = ${astVar}.value
${offsetVar} = ${offsetVar}.value`;
    } else {
      const fnName = dfaMethodName || (getOrCreateDfaMethod ? getOrCreateDfaMethod(pattern, 'Spec', ruleId) : `MatchDFA_Spec_${ruleId}`);
      const dfaId = getDfaId ? getDfaId(pattern) : 0;
      code = `
${astVar} = Ref()
${offsetVar} = Ref()
${mVar} = ParserExtensions.SpeculativeMatchDfa(text, SyntaxGreenNode.CreateTerminal, ${ruleId}, ${dfaId}, self.${fnName}, currentOffset.value, localMaxOffset, ctx, ${astVar}, ${offsetVar})
${astVar} = ${astVar}.value
${offsetVar} = ${offsetVar}.value`;
    }
  } else if (pattern != null && typeof pattern === 'object' && 'literal' in pattern && 'pattern' in pattern) {
    const fnName = dfaMethodName || (getOrCreateDfaMethod ? getOrCreateDfaMethod(pattern.pattern, 'Spec', ruleId) : `MatchDFA_Spec_${ruleId}`);
    const targetLiteral = escapeString(pattern.literal);
    const dfaId = getDfaId ? getDfaId(pattern.pattern) : 0;
    code = `
${astVar} = Ref()
${offsetVar} = Ref()
${mVar} = ParserExtensions.SpeculativeMatchDfaStrict(text, SyntaxGreenNode.CreateTerminal, ${ruleId}, ${dfaId}, self.${fnName}, "${targetLiteral}", False, currentOffset.value, localMaxOffset, ctx, ${astVar}, ${offsetVar})
${astVar} = ${astVar}.value
${offsetVar} = ${offsetVar}.value`;
  } else if (typeof pattern === 'string') {
    const esc = escapeString(pattern);
    if (pattern.length === 1) {
      code = `
${astVar} = Ref()
${offsetVar} = Ref()
${mVar} = ParserExtensions.SpeculativeMatchCharacter(text, SyntaxGreenNode.CreateTerminal, ${ruleId}, "${esc}", "${esc}", False, currentOffset.value, localMaxOffset, ctx, ${astVar}, ${offsetVar})
${astVar} = ${astVar}.value
${offsetVar} = ${offsetVar}.value`;
    } else {
      code = `
${astVar} = Ref()
${offsetVar} = Ref()
${mVar} = ParserExtensions.SpeculativeMatchLiteral(text, SyntaxGreenNode.CreateTerminal, ${ruleId}, "${esc}", ${cpLen(pattern)}, False, currentOffset.value, localMaxOffset, ctx, ${astVar}, ${offsetVar})
${astVar} = ${astVar}.value
${offsetVar} = ${offsetVar}.value`;
    }
  } else {
    // SyntaxElement
    const cname = sanitize(pattern.name);
    childElements.add(cname);
    code = `
${astVar} = Ref()
${offsetVar} = Ref()
${mVar} = ParserExtensions.SpeculativeParseElement(text, SyntaxGreenNode.CreateTerminal, ${ruleId}, self.Parse${cname}, memo, currentOffset.value, localMaxOffset, ctx, ${astVar}, ${offsetVar})
${astVar} = ${astVar}.value
${offsetVar} = ${offsetVar}.value`;
  }
  return { code, matchedName: mVar, parsedNodeName: astVar, newOffsetName: offsetVar, maxDepName: "localMaxOffset.value" };
}

/**
 * Generates a helper SyntaxFactory class for manual, elegant AST construction.
 */
function generateSyntaxFactory(visibleElements: SyntaxElement[]): string {
  let factoryMethods: string[] = [];

  for (const el of visibleElements) {
    const elName = sanitize(el.name);
    
    // We analyze the rules of el to extract signature parameters
    const paramsList: { name: string; decl: string; rule: any }[] = [];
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
      paramName = pyIdentifier(paramName);

      // Handle name collisions inside signature
      const rawParamName = paramName.endsWith("_") && PY_KEYWORDS.has(paramName.slice(0, -1)) ? paramName.slice(0, -1) : paramName;
      let checkName = rawParamName;
      let counter = 1;
      while (usedNames.has(checkName)) {
        checkName = rawParamName + counter;
        counter++;
      }
      usedNames.add(checkName);
      paramName = pyIdentifier(checkName);

      // Every Python parameter defaults to None: without type declarations a
      // required parameter followed by an optional one would be a SyntaxError,
      // and Python has no overload resolution to tell the callers apart.
      const decl = `${paramName}=None`;

      paramsList.push({ name: paramName, decl, rule });
    }

    // Now, build factory method body
    const sigStr = paramsList.map(p => p.decl).join(", ");
    
    let bodyStatements: string[] = [];
    const capacityTerms: string[] = [];
    for (const rule of el.rules) {
      if (rule.ignored) continue;

      if (RuleHelper.isLiteral(rule)) {
        capacityTerms.push("1");
      } else {
        const param = paramsList.find(p => p.rule === rule);
        if (param) {
          const paramName = param.name;
          if (RuleHelper.isSimpleRepetition(rule)) {
            capacityTerms.push(`(len(${paramName}) if ${paramName} is not None else 0)`);
          } else if (rule.type === 'separatedBy') {
            capacityTerms.push(`(len(${paramName}) * 2 if ${paramName} is not None else 0)`);
          } else {
            capacityTerms.push("1");
          }
        }
      }
    }
    // C# pre-sizes the list from the capacity terms; Python lists grow on
    // demand, so the expression survives only as a comment for comparability.
    const capacityExpr = capacityTerms.join(" + ") || "0";
    bodyStatements.push(`        # capacity: ${capacityExpr}`);
    bodyStatements.push(`        children = []`);

    // We step through ALL rules in order to construct the Green children array correctly
    for (const rule of el.rules) {
      if (rule.ignored) continue;

      if (rule.type === 'literal') {
        const esc = escapeString(rule.value);
        bodyStatements.push(`        children.append(SyntaxGreenNode.Create(${nodeTypeRef('None')}, NodeStructure.Literal, "${esc}", ${rule.id}, ${cpLen(rule.value)}))`);
      } else if (rule.type === 'caseInsensitiveLiteral') {
        const esc = escapeString(rule.value.source);
        bodyStatements.push(`        children.append(SyntaxGreenNode.Create(${nodeTypeRef('None')}, NodeStructure.Literal, "${esc}", ${rule.id}, ${cpLen(rule.value.source)}))`);
      } else if (rule.type === 'literalMatch' || rule.type === 'caseInsensitiveLiteralMatch') {
        const esc = escapeString(rule.value.literal);
        bodyStatements.push(`        children.append(SyntaxGreenNode.Create(${nodeTypeRef('None')}, NodeStructure.Literal, "${esc}", ${rule.id}, ${cpLen(rule.value.literal)}))`);
      } else {
        // This rule is a parameter. Look up parameter from paramsList
        const param = paramsList.find(p => p.rule === rule);
        if (param) {
          const paramName = param.name;
          if (RuleHelper.isSimpleRepetition(rule)) {
            bodyStatements.push(`        if ${paramName} is not None:`);
            bodyStatements.push(`            for item in ${paramName}:`);
            bodyStatements.push(`                if item is not None:`);
            bodyStatements.push(`                    children.append(item.Green)`);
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
            bodyStatements.push(`        if ${paramName} is not None:`);
            bodyStatements.push(`            for i in range(len(${paramName})):`);
            bodyStatements.push(`                if i > 0:`);
            bodyStatements.push(`                    children.append(SyntaxGreenNode.Create(${nodeTypeRef('None')}, NodeStructure.Literal, "${escapeString(separatorChar)}", ${rule.id}, ${cpLen(separatorChar)}))`);
            bodyStatements.push(`                if ${paramName}[i] is not None:`);
            bodyStatements.push(`                    children.append(${paramName}[i].Green)`);
          } else if (rule.primitiveType) {
            bodyStatements.push(`        children.append(SyntaxGreenNode.From${rule.primitiveType}(${paramName}, ${rule.id}))`);
          } else if (rule.type === 'regex' && !rule.primitiveType) {
            bodyStatements.push(`        children.append(SyntaxGreenNode.FromText(${paramName}, ${rule.id}))`);
          } else {
            bodyStatements.push(`        children.append(${paramName}.Green if ${paramName} is not None else None)`);
          }
        }
      }
    }

    // C# sums the children widths before constructing the parent; Python needs
    // the same total width.
    bodyStatements.push("        totalWidth = sum(c.Width if c is not None else 0 for c in children)");
    bodyStatements.push(`        parentGreen = SyntaxGreenNode.Create(${nodeTypeRef(elName)}, NodeStructure.Node, children, 0, totalWidth)`);
    bodyStatements.push(`        return ${elName}Node(parentGreen, None, 0)`);

    factoryMethods.push(`    @staticmethod
    def ${elName}(${sigStr}):
${bodyStatements.join("\n")}`);
  }

  return `class SyntaxFactory:
${factoryMethods.join("\n\n")}`;
}

/**
 * Generates base NodeVisitor and NodeRewriter classes.
 */
function generateNodeVisitorAndRewriter(visibleElements: SyntaxElement[], rootName: string): string {
  const visitorMethods: string[] = [];
  const rewriterMethods: string[] = [];

  for (const el of visibleElements) {
    const elName = sanitize(el.name);
    visitorMethods.push(`    def Visit${elName}(self, node):
        self.VisitDefault(node)`);
    rewriterMethods.push(`    def Visit${elName}(self, node):
        return self.VisitDefault(node)`);
  }

  return `class SyntaxVisitor:
    def Visit(self, node):
        if isinstance(node, SyntaxRedNode):
            node.Accept(self)

    def VisitDefault(self, node):
        for child in node.Children:
            self.Visit(child)

${visitorMethods.join("\n\n")}


class SyntaxRewriter:
    def Visit(self, node):
        if isinstance(node, SyntaxRedNode):
            return node.AcceptRewriter(self)
        return None

    def VisitDefault(self, node):
        anyChanged = False
        newChildren = []

        greenList = node.Green.Value if isinstance(node.Green.Value, list) else None
        if greenList is not None:
            redIndex = 0
            for gChild in greenList:
                if gChild is None:
                    newChildren.append(None)
                else:
                    redChild = node.Children[redIndex]
                    rewrittenChild = self.Visit(redChild)
                    if rewrittenChild is not redChild:
                        anyChanged = True
                    newChildren.append(rewrittenChild.Green if rewrittenChild is not None else None)
                    redIndex += 1

        if anyChanged:
            totalWidth = sum(c.Width if c is not None else 0 for c in newChildren)
            newGreen = SyntaxGreenNode.Create(${rootName}Parser.GetNodeType(node.Green), node.Green.Structure, newChildren, node.RuleId, totalWidth)
            return newGreen.CreateRedNode(None, 0)
        return node

${rewriterMethods.join("\n\n")}`;
}

/**
 * Generates the Python property members for labelled rules.
 */
function generatePropertiesStrForGroups(
  propertyGroups: Map<string, { type: string, isList: boolean, ruleId: number, primitiveType?: string }>,
  elName: string
): string {
  return Array.from(propertyGroups.entries()).map(([label, mapping]) => {
     const memberName = pyIdentifier(label);
     const capLabel = label.charAt(0).toUpperCase() + label.slice(1);
     if (mapping.isList) {
         return `    @property
    def ${memberName}(self):
        return [c for c in self.Children if isinstance(c, ${mapping.type})]

    def With${capLabel}(self, newChildren):
        return self`;
     } else if (mapping.primitiveType) {
         return `    @property
    def ${memberName}(self):
        for c in self.Children:
            if isinstance(c, ${mapping.type}):
                return c
        return None

    def With${capLabel}(self, value):
        oldChild = self.${memberName}.Green if self.${memberName} is not None else None
        newGreen = self.Green.ReplaceChild(oldChild, SyntaxGreenNode.From${mapping.primitiveType}(value, oldChild.RuleId if oldChild is not None else ${mapping.ruleId}))
        return ${elName}Node(newGreen, self.Parent, self.Offset)`;
     } else {
         return `    @property
    def ${memberName}(self):
        for c in self.Children:
            if isinstance(c, ${mapping.type}):
                return c
        return None

    def With${capLabel}(self, newNode):
        oldChild = self.${memberName}.Green if self.${memberName} is not None else None
        newGreen = self.Green.ReplaceChild(oldChild, newNode.Green if newNode is not None else None)
        return ${elName}Node(newGreen, self.Parent, self.Offset)`;
     }
  }).join("\n\n");
}

/**
 * Generates the strongly-typed AST node class structures.
 */
export function generateStronglyTypedNodeClasses(rootElement: SyntaxElement): string {
  const elements = collectElements(rootElement);
  
  // 1. Generate Enums for elements marked with MapToEnum
  let enumsCode = "";
  for (const el of elements) {
    if (el.isEnumTarget && el.enumName) {
      // Shared with the diagnostics pass so every target derives members the
      // same way. No implicit sentinel: a grammar that wants None declares it.
      const enumValues = Array.from(new Set(
        collectEnumMembers(el).map(m => m.member).filter(m => m && m !== "_")
      ));
      const memberLines = enumValues.map((v, idx) => `    ${pyIdentifier(v)} = ${idx}`).join('\n');
      enumsCode += `class ${el.enumName}(IntEnum):
${memberLines}${memberLines ? "\n" : ""}
    @staticmethod
    def _parse(value):
        for member in ${el.enumName}:
            if member.name.lower() == value.lower():
                return member
        for member in ${el.enumName}:
            if member.name.rstrip("_").lower() == value.lower():
                return member
        return next(iter(${el.enumName}))


`;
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
        let pyType = "RedNode";
        let isList = false;
        
        // Determine type based on rule content
        if (RuleHelper.isLoop(rule)) {
          isList = true;
          const leafValue = rule.type === 'separatedBy' ? rule.value.item : rule.value;
          if (leafValue instanceof SyntaxElement) {
            pyType = sanitize(leafValue.name) + "Node";
          } else if (Array.isArray(leafValue)) {
            const elNames = leafValue.filter(v => v instanceof SyntaxElement).map(v => sanitize(v.name) + "Node");
            if (elNames.length > 0) {
              const uniqueNames = Array.from(new Set(elNames));
              if (uniqueNames.length === 1) {
                pyType = uniqueNames[0];
              } else {
                pyType = "RedNode";
              }
            } else {
              pyType = "RedNode";
            }
          }
        } else if (RuleHelper.isDirectElementRule(rule)) {
          const leafValue = rule.type === 'assert' ? rule.value : rule.value;
          if (leafValue instanceof SyntaxElement) {
            pyType = sanitize(leafValue.name) + "Node";
          }
        } else if (rule.type === 'choice') {
          pyType = "RedNode"; // General fallback
        }
        
        propertyGroups.set(rule.label, { type: pyType, isList, ruleId: rule.id, primitiveType: rule.primitiveType });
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
      propertiesStr = Array.from(childrenNodeTypes).map(childName => `    @property
    def ${pyIdentifier(childName)}(self):
        return self.FindChild(${childName}Node)

    @property
    def All_${childName}(self):
        return self.FindChildren(${childName}Node)`).join("\n\n");
    }

    // Enum helper logic inside the class
    let enumHelper = "";
    if (el.isEnumTarget && el.enumName) {
       enumHelper = `
    _kindCache = None

    @property
    def Kind(self):
        if self._kindCache is not None:
            return self._kindCache
        val = self.Value
        # Unmatched values fall back to default (the first member).
        result = ${el.enumName}._parse(val)
        self._kindCache = result
        return result
`;
    }

    return `class ${elName}Node(SyntaxRedNode):
    def __init__(self, green, parent, offset):
        super().__init__(green, parent, offset)

${propertiesStr}${enumHelper}
    def Accept(self, visitor):
        visitor.Visit${elName}(self)

    def AcceptRewriter(self, rewriter):
        return rewriter.Visit${elName}(self)`;
  }).join("\n\n\n")}


${generateSyntaxFactory(visibleElements)}


${generateNodeVisitorAndRewriter(visibleElements, sanitize(rootElement.name))}
`;
}

export class PythonCodeGenerator extends BaseCodeGenerator {
  private packageName: string;
  private includeProfiler: boolean;

  constructor(rootElement: SyntaxElement, packageName: string = "syntaxengine", includeProfiler: boolean = false) {
    super(rootElement);
    this.packageName = packageName;
    this.includeProfiler = includeProfiler;
  }

  public generate(): string {
    const coreCode = generateCorePythonCode(this.packageName, this.includeProfiler);
    const parserCode = generateParserAndNodePythonCode(this.rootElement, this.packageName, this.includeProfiler);
    const astCode = generateStronglyTypedNodeClasses(this.rootElement);

    // Python has no namespace wrapper: the core module's definitions precede
    // the parser in the same file, so the core import header is dropped.
    return `${coreCode}

${stripCoreImport(parserCode)}

# region Strongly Typed AST Classes
${astCode}# endregion`;
  }
}

/**
 * Generates the complete, self-contained Python code string.
 */
export function generateFullPython(
  rootElement: SyntaxElement,
  options: {
    package?: string;
    includeProfiler?: boolean;
  } = {}
): string {
  const generator = new PythonCodeGenerator(rootElement, options.package || "syntaxengine", options.includeProfiler ?? false);
  return generator.generate();
}
/**
 * Custom file export interface representing independent Python modules.
 */
export interface GeneratedFile {
  name: string;
  content: string;
}

/**
 * Removes the core-module import line from generated code so it can be
 * appended to the core module itself (single-file generation).
 */
function stripCoreImport(code: string): string {
  return code.replace(/^from [A-Za-z0-9_]+_core import \*[ \t]*\r?\n/m, '');
}

/**
 * Generates custom separate file splits so that core classes can stay un-duplicated
 * and strongly-typed nodes can reside in their own folders or single consolidated file.
 */
export function generateModularPython(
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
    name: `${pkg}_core.py`,
    content: generateCorePythonCode(pkg, includeProfiler)
  });
  // 2. Parser specific file combined with strongly-typed AST nodes
  const parserCode = generateParserAndNodePythonCode(rootElement, pkg, includeProfiler);
  const astCode = generateStronglyTypedNodeClasses(rootElement);

  // Python has no namespace braces to splice before, so the AST classes
  // simply follow the parser (like the Go target).
  const combinedParserContent = `${parserCode}
# region Strongly Typed AST Classes
${astCode}# endregion
`;

  files.push({
    name: `${rootName}_parser.py`,
    content: combinedParserContent
  });
  return files;
}

/**
 * Generates core classes independently definitions for modular use.
 * The profiler members are omitted unless includeProfiler is set: they are a
 * debugging aid with a per-element-parse cost in the hot path.
 */
export function generateCorePythonCode(packageName: string = "syntaxengine", includeProfiler: boolean = false): string {
  let template = pythonCore;
  if (!includeProfiler) {
    template = template.replace(/[ \t]*# __PROFILER_START__[\s\S]*?# __PROFILER_END__\r?\n?/g, '');
  } else {
    // The markers are generation-only; never emit them.
    template = template.replace(/[ \t]*# __PROFILER_(START|END)__\r?\n?/g, '');
  }
  return template.replace(/__PACKAGE_NAME__/g, packageName);
}

/**
 * Generates the specific Parser and and supporting AST Node structure.
 */
export function generateParserAndNodePythonCode(rootElement: SyntaxElement, packageName: string = "syntaxengine", includeProfiler: boolean = false): string {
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
    `        ${uId}: (${flat.join(', ')}${flat.length === 1 ? ',' : ''})`
  ).join(",\n");

  const ruleIdMapping = analysis.ruleIdMapping
    .map(m => `        ${m.uniqueId}: ${m.ruleId}`)
    .join(",\n");
  const ruleExpectationsMapping = analysis.expectations.map(e => {
    const templates = e.descriptions.map(d =>
      `ExpectedRule(RuleId=${e.rule.id}, Description=${pyStr(d)}, ElementName=${pyStr(e.elementName)})`
    );
    return `        ${e.uniqueId}: [${templates.join(", ")}]`;
  }).join(",\n");

  function getNodeTypeExpr(varName: string)
  {
    return `${rootName}Parser.GetNodeType(${varName})`;
  }

  function getAddNodeIfValidCode(varName: string, listName: string = 'results'): string {
    return `if ${varName} is not None and ${getIsValidNodeExprPython(varName)}: ${listName}.append(${varName})`;
  }

  function getRemoveErrorsExpr(baseErrorsVar: string, countExpr?: string): string {
    const count = countExpr ?? `len(ctx.RecoveredErrors) - ${baseErrorsVar}`;
    return `del ctx.RecoveredErrors[${baseErrorsVar}:${baseErrorsVar} + ${count}]`;
  }

  function getTryRecoverExpr(rule: any, expectedMsgExpr: string, startOffsetExpr: string = 'currentOffset.value'): string {
    const ruleId = rule.id;
    const uniqueId = rule.uniqueId ?? rule.id;
    return `failRes_${ruleId}_recover = Ref()
if not ParserExtensions.TryRecover(text, self, SyntaxGreenNode.CreateTerminal, ${startOffsetExpr}, ${ruleId}, ${uniqueId}, ${getRecoveryErrorExpr(rule, expectedMsgExpr)}, localMaxOffset, results, lastStructuralResultsCount, currentOffset, panicked, hasCommitted.value or isRoot, ctx, failRes_${ruleId}_recover):
    return failRes_${ruleId}_recover.value`;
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

  // Generate names and Python code for each unique pattern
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
    const dfaMethod = generateDFAPythonMethod(name, match.regex, fallbackRuleId, primaryType);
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
        .map(l => `KeyValuePair(${pyStr(l.text)}, ${l.alternative})`)
        .join(', ');
      const alwaysMask = data.always
        .filter(a => a < 64)
        .map(a => `(1 << ${a})`)
        .join(' | ');
      keywordTrieFields.set(fieldName, `    ${fieldName} = KeywordTrieNode.Build(
        [${literals}],
        ${alwaysMask || '0'},
        ${data.hasWhitespaceLiteral ? 'True' : 'False'})`);
    }
    const maskVar = `keywordMask_${rule.id}`;
    const triviaArg = SyntaxElement.defaultLeadingTrivia ? 'self.DefaultTriviaCanMatchFunc' : 'None';
    return {
      maskVar,
      decl: `${maskVar} = ((1 << 64) - 1) if (${armedExpr}) else ParserExtensions.KeywordCandidates(self.${fieldName}, text, currentOffset.value, ${triviaArg})`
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
          .map(([s, e]) => (s === e ? `c == ${formatPythonChar(s)}` : `(c >= ${formatPythonChar(s)} and c <= ${formatPythonChar(e)})`))
          .join(' or ');
        lines.push(`        if ${cond}: return True`);
      }
      for (const p of first.patterns) {
        if (p instanceof RegExp) {
          if (isSimpleCaseInsensitiveRegex(p)) {
            lines.push(`        if ParserExtensions.MatchLiteral(text, offset, ${pyStr(p.source)}, ${cpLen(p.source)}, True): return True`);
          } else if (dfaRegistry.hasDfaMethod(p)) {
            const fn = getOrCreateDfaMethod(p, 'Spec', 0);
            lines.push(`        if self.${fn}(text, offset, Ref()): return True`);
          } else {
            alwaysTrue = true;
          }
        } else if (typeof p === 'string') {
          lines.push(`        if ParserExtensions.MatchLiteral(text, offset, ${pyStr(p)}, ${cpLen(p)}, False): return True`);
        } else {
          alwaysTrue = true;
        }
      }
    }
    if (alwaysTrue) {
      return `    def DefaultTriviaCanMatch(self, text, offset):
        return True

    _defaultTriviaCanMatch = None

    @property
    def DefaultTriviaCanMatchFunc(self):
        if self._defaultTriviaCanMatch is None:
            self._defaultTriviaCanMatch = self.DefaultTriviaCanMatch
        return self._defaultTriviaCanMatch`;
    }
    return `    def DefaultTriviaCanMatch(self, text, offset):
        if offset >= text.Length: return True
        c = text[offset]
${lines.join('\n')}
        return False

    _defaultTriviaCanMatch = None

    @property
    def DefaultTriviaCanMatchFunc(self):
        if self._defaultTriviaCanMatch is None:
            self._defaultTriviaCanMatch = self.DefaultTriviaCanMatch
        return self._defaultTriviaCanMatch`;
  }

  // Core & custom nodes elements list mapping to Python NodeType enum
  const visibleParserElements = elements.filter(el => !el.isHiddenElement);
  const customNodeTypes = Array.from(new Set(visibleParserElements.map(el => sanitize(el.name))));
  // Generate switch cases for RedNode mapping
  const factoryCases = visibleParserElements.map(el => {
    const elName = sanitize(el.name);
    return `        if t == ${nodeTypeRef(elName)}:
            return ${elName}Node(self, parent, offset)`;
  }).join("\n");
  // Generate rule-flattened parser methods for each element
  const parserMethods = elements.map(el => {
    const elName = sanitize(el.name);
    const childElements = new Set<string>();

    // Flatten rules inside sequence into linear Python code
    const ruleBlocks = el.rules.map((rule, ruleIndex) => {
      const ruleId = rule.id;
      const uniqueId = rule.uniqueId ?? rule.id;
      
      const structUpdate = ``;
      const startOffsetForFailure = `currentOffset.value`;
      if (rule.type === 'literal') {
        const esc = escapeString(rule.value);
        if (cpLen(rule.value) === 1) {
          return `
${getRuleComment(rule)}
failRes_${ruleId} = Ref()
if not ParserExtensions.MatchAndAddCharacter(text, self, SyntaxGreenNode.CreateTerminal, ${ruleId}, ${uniqueId}, "${esc}", "${esc}", False, currentOffset, hasCommitted, localMaxOffset, results, lastStructuralResultsCount, panicked, isRoot, ctx, ${getRecoveryErrorExpr(rule, pyStr(`Expected literal: ${rule.value}`))}, failRes_${ruleId}):
    return failRes_${ruleId}.value`;
        } else {
          return `
${getRuleComment(rule)}
failRes_${ruleId} = Ref()
if not ParserExtensions.MatchAndAddLiteral(text, self, SyntaxGreenNode.CreateTerminal, ${ruleId}, ${uniqueId}, "${esc}", ${cpLen(rule.value)}, False, currentOffset, hasCommitted, localMaxOffset, results, lastStructuralResultsCount, panicked, isRoot, ctx, ${getRecoveryErrorExpr(rule, pyStr(`Expected literal: ${rule.value}`))}, failRes_${ruleId}):
    return failRes_${ruleId}.value`;
        }
      }
      if (rule.type === 'literalMatch') {
        const dfaMethodName = getOrCreateDfaMethod(rule.value.pattern, 'Rule', ruleId);
        const targetLiteral = escapeString(rule.value.literal);
        const dfaId = getDfaId(rule.value.pattern);
        return `
${getRuleComment(rule)}
failRes_${ruleId} = Ref()
if not ParserExtensions.MatchAndAddDfaStrict(text, self, SyntaxGreenNode.CreateTerminal, ${ruleId}, ${uniqueId}, ${dfaId}, self.${dfaMethodName}, "${targetLiteral}", False, currentOffset, hasCommitted, localMaxOffset, results, lastStructuralResultsCount, panicked, isRoot, ctx, ${getRecoveryErrorExpr(rule, pyStr(`Expected strict literal: "${rule.value.literal}"`))}, failRes_${ruleId}):
    return failRes_${ruleId}.value`;
      }
      if (rule.type === 'caseInsensitiveLiteralMatch') {
        const dfaMethodName = getOrCreateDfaMethod(rule.value.pattern, 'Rule', ruleId);
        const targetLiteral = escapeString(rule.value.literal);
        const dfaId = getDfaId(rule.value.pattern);
        return `
${getRuleComment(rule)}
failRes_${ruleId} = Ref()
if not ParserExtensions.MatchAndAddDfaStrict(text, self, SyntaxGreenNode.CreateTerminal, ${ruleId}, ${uniqueId}, ${dfaId}, self.${dfaMethodName}, "${targetLiteral}", True, currentOffset, hasCommitted, localMaxOffset, results, lastStructuralResultsCount, panicked, isRoot, ctx, ${getRecoveryErrorExpr(rule, pyStr(`Expected case-insensitive strict literal : "${rule.value.literal}"`))}, failRes_${ruleId}):
    return failRes_${ruleId}.value`;
      }
      if (rule.type === 'caseInsensitiveLiteral') {
        const esc = escapeString(rule.value.source);
        if (cpLen(rule.value.source) === 1) {
          return `
${getRuleComment(rule)}
failRes_${ruleId} = Ref()
if not ParserExtensions.MatchAndAddCharacter(text, self, SyntaxGreenNode.CreateTerminal, ${ruleId}, ${uniqueId}, "${esc}", "${esc}", True, currentOffset, hasCommitted, localMaxOffset, results, lastStructuralResultsCount, panicked, isRoot, ctx, ${getRecoveryErrorExpr(rule, pyStr(`Expected case-insensitive literal: ${rule.value.source}`))}, failRes_${ruleId}):
    return failRes_${ruleId}.value`;
        } else {
          return `
${getRuleComment(rule)}
failRes_${ruleId} = Ref()
if not ParserExtensions.MatchAndAddLiteral(text, self, SyntaxGreenNode.CreateTerminal, ${ruleId}, ${uniqueId}, "${esc}", ${cpLen(rule.value.source)}, True, currentOffset, hasCommitted, localMaxOffset, results, lastStructuralResultsCount, panicked, isRoot, ctx, ${getRecoveryErrorExpr(rule, pyStr(`Expected case-insensitive literal: ${rule.value.source}`))}, failRes_${ruleId}):
    return failRes_${ruleId}.value`;
        }
      }
      if (rule.type === 'regex') {
        const dfaMethodName = getOrCreateDfaMethod(rule.value, 'Rule', ruleId);
        const dfaId = getDfaId(rule.value);
        return `
${getRuleComment(rule)}
failRes_${ruleId} = Ref()
if not ParserExtensions.MatchAndAddDfa(text, self, SyntaxGreenNode.CreateTerminal, ${ruleId}, ${uniqueId}, ${dfaId}, NodeStructure.Token, self.${dfaMethodName}, currentOffset, hasCommitted, localMaxOffset, results, lastStructuralResultsCount, panicked, isRoot, ctx, ${getRecoveryErrorExpr(rule, `"Expected match for pattern"`)}, failRes_${ruleId}):
    return failRes_${ruleId}.value`;
      }
      if (rule.type === 'element') {
        const subName = sanitize(rule.value.name);
        childElements.add(subName);
        return `
${getRuleComment(rule)}
failRes_${ruleId} = Ref()
if not ParserExtensions.ParseAndAddElement(text, self, SyntaxGreenNode.CreateTerminal, ${ruleId}, ${uniqueId}, self.Parse${subName}, memo, currentOffset, hasCommitted, localMaxOffset, results, lastStructuralResultsCount, panicked, isRoot, ctx, ${getRecoveryErrorExpr(rule, pyStr(`Expected sub-element ${rule.value.name}`))}, failRes_${ruleId}):
    return failRes_${ruleId}.value`;
      }
      if (rule.type === 'choice') {
        const patterns = rule.value as any[];
        const baseErrorsVar = `baseErrors_${ruleId}`;
        const expectedDesc = patterns.map(p => SyntaxElement.getPatternDescription(p)).join(", ");
        const expectedMsg = `Expected one of: ${expectedDesc}`;
        // A failed choice feeds its furthest-failure offset to recovery, so
        // dispatch is only used when this failure cannot recover.
        const keywordDispatch = buildKeywordDispatch(rule, 'hasCommitted.value or ctx.ForceRecover or isRoot');
        const choiceChecks: string[] = [];
        patterns.forEach((p, altIdx) => {
          const sId = nextSpecId();
          let specificDfaName: string | undefined;
          if (p instanceof RegExp) {
            specificDfaName = getOrCreateDfaMethod(p, 'Spec', ruleId);
          }
          const spec = compileSpeculativeMatch(p, ruleId, sId, childElements, specificDfaName, getOrCreateDfaMethod, getDfaId);
          choiceChecks.push(`# Speculative alternative check ${sId}
if not choiceMatched_${ruleId}${keywordDispatch ? ` and (${keywordDispatch.maskVar} & (1 << ${altIdx})) != 0` : ''}:
${indentBlock(spec.code, 4)}
    if ${spec.matchedName}:
        branchErrorsCount_${sId} = len(ctx.RecoveredErrors) - ${baseErrorsVar}
        if branchErrorsCount_${sId} == 0:
${indentBlock(getAddNodeIfValidCode(spec.parsedNodeName), 12)}
            currentOffset.value = ${spec.newOffsetName}
            hasCommitted.value = True
            choiceMatched_${ruleId} = True
        else:
            if backupNode_${ruleId} is None:
                backupNode_${ruleId} = ${spec.parsedNodeName}
                backupOffset_${ruleId} = ${spec.newOffsetName}
                backupErrors_${ruleId} = ctx.RecoveredErrors[${baseErrorsVar}:${baseErrorsVar} + branchErrorsCount_${sId}]
            ${getRemoveErrorsExpr(baseErrorsVar, `branchErrorsCount_${sId}`)}
    else:
        ${getRemoveErrorsExpr(baseErrorsVar)}`);
        });
        return `
${getRuleComment(rule)}
if not panicked.value:
    startOffset_${ruleId} = currentOffset.value
    choiceMatched_${ruleId} = False
    ${baseErrorsVar} = len(ctx.RecoveredErrors)
    ${keywordDispatch ? keywordDispatch.decl : ''}
    backupNode_${ruleId} = None
    backupOffset_${ruleId} = -1
    backupErrors_${ruleId} = None
${indentBlock(choiceChecks.join("\n"), 4)}
    if not choiceMatched_${ruleId} and backupNode_${ruleId} is not None:
${indentBlock(getAddNodeIfValidCode(`backupNode_${ruleId}`), 8)}
        currentOffset.value = backupOffset_${ruleId}
        hasCommitted.value = True
        ctx.RecoveredErrors.extend(backupErrors_${ruleId})
        choiceMatched_${ruleId} = True
    if not choiceMatched_${ruleId}:
        ${getRemoveErrorsExpr(baseErrorsVar)}
${indentBlock(getTryRecoverExpr(rule, pyStr(expectedMsg)), 8)}`;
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
if not panicked.value:
    startOffset_${ruleId} = currentOffset.value
    ${escErrorsVar} = len(ctx.RecoveredErrors)
${indentBlock(spec.code, 4)}
    if ${spec.matchedName}:
${indentBlock(getAddNodeIfValidCode(spec.parsedNodeName), 8)}
        currentOffset.value = ${spec.newOffsetName}
    else:
        ${getRemoveErrorsExpr(escErrorsVar)}
        currentOffset.value = startOffset_${ruleId}`;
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
            branchChecks.push(`if not matchedItems_${ruleId}[${idx}]:
    ${escErrorsVar}_branch = len(ctx.RecoveredErrors)
    savedOffset_${sId} = currentOffset.value
${indentBlock(spec.code, 4)}
    isBranchMatched_${sId} = False
    if ${spec.matchedName} and ${spec.newOffsetName} > savedOffset_${sId}:
        matchedValidationVar_${ruleId} = True
        matchedItems_${ruleId}[${idx}] = True
${indentBlock(getAddNodeIfValidCode(spec.parsedNodeName), 8)}
        currentOffset.value = ${spec.newOffsetName}
        isBranchMatched_${sId} = True
    else:
        ${getRemoveErrorsExpr(`${escErrorsVar}_branch`)}
        currentOffset.value = savedOffset_${sId}

    if isBranchMatched_${sId}:
        continue`);
          });

          const requiredChecks: string[] = [];
          if (rule.requiredIndices && rule.requiredIndices.size > 0) {
            rule.requiredIndices.forEach(idx => {
              const reqPattern = patterns[idx];
              const name = reqPattern instanceof SyntaxElement ? reqPattern.name : String(reqPattern);
              requiredChecks.push(`if not matchedItems_${ruleId}[${idx}]:
    allRequiredMatched_${ruleId} = False
    missingLabel_${ruleId} = ${pyStr(name)}`);
            });
          }

          const validationBlock = requiredChecks.length > 0 ? `allRequiredMatched_${ruleId} = True
missingLabel_${ruleId} = ""
${requiredChecks.join('\n')}
if not allRequiredMatched_${ruleId}:
    del results[initialResultsCount_${ruleId}:]
    currentOffset.value = startOffset_${ruleId}
${indentBlock(getTryRecoverExpr(rule, `"Missing required element in unordered list: " + missingLabel_${ruleId}`, `startOffset_${ruleId}`), 4)}
` : '';

          return `
${getRuleComment(rule)}
if not panicked.value:
    startOffset_${ruleId} = currentOffset.value
    initialResultsCount_${ruleId} = len(results)
    matchedItems_${ruleId} = [False] * ${patterns.length}
    matchedValidationVar_${ruleId} = True

    while matchedValidationVar_${ruleId} and currentOffset.value < text.Length:
        matchedValidationVar_${ruleId} = False
${indentBlock(branchChecks.join('\n'), 8)}
${indentBlock(validationBlock, 4)}`;
        }
      }

      if (rule.type === 'zeroOrMore') {
        const isArray = Array.isArray(rule.value);
        if (isArray) {
          const patterns = rule.value as any[];
          const escErrorsVar = `loopErrors_${ruleId}`;
          // Skipped alternatives no longer advance the furthest-failure offset,
          // so dispatch is only used where the loop failure cannot recover.
          const keywordDispatch = buildKeywordDispatch(rule, 'ctx.ForceRecover or isRoot');
          
          const branchChecks: string[] = [];
          patterns.forEach((p, idx) => {
            const sId = nextSpecId();
            let specificDfaName: string | undefined;
            if (p instanceof RegExp) {
              specificDfaName = getOrCreateDfaMethod(p, 'Spec', ruleId);
            }
            const spec = compileSpeculativeMatch(p, ruleId, sId, childElements, specificDfaName, getOrCreateDfaMethod, getDfaId);
            branchChecks.push(`if ${keywordDispatch ? `(${keywordDispatch.maskVar} & (1 << ${idx})) != 0` : 'True'}:
    beforeBranchOffset = currentOffset.value
    ${escErrorsVar}_branch = len(ctx.RecoveredErrors)
${indentBlock(spec.code, 4)}
    if ${spec.matchedName} and ${spec.newOffsetName} > beforeBranchOffset:
        matchedBranch = True
        matchedNode = ${spec.parsedNodeName}
        branchNewOffset = ${spec.newOffsetName}
    else:
        ${getRemoveErrorsExpr(`${escErrorsVar}_branch`)}
    if matchedBranch:
        break`);
          });

          return `
${getRuleComment(rule)}
if not panicked.value:
    startOffset_${ruleId} = currentOffset.value
    startLoopOffset = currentOffset.value
    loopResults = []
    while currentOffset.value < text.Length:
        matchedBranch = False
        matchedNode = None
        branchNewOffset = currentOffset.value
        ${keywordDispatch ? keywordDispatch.decl : ''}

        while True:
${indentBlock(branchChecks.join("\n"), 12)}
            break

        if matchedBranch:
            loopResults.append(matchedNode)
            currentOffset.value = branchNewOffset
        else:
            break
    if len(loopResults) > 0:
        results.append(SyntaxGreenNode.Create(${nodeTypeRef('None')}, NodeStructure.ZeroOrMore, loopResults, ${ruleId}, currentOffset.value - startLoopOffset))
        ${structUpdate}`;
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
if not panicked.value:
    startOffset_${ruleId} = currentOffset.value
    startLoopOffset = currentOffset.value
    loopResults = []
    while currentOffset.value < text.Length:
        beforeIterOffset = currentOffset.value
        ${escErrorsVar} = len(ctx.RecoveredErrors)
${indentBlock(spec.code, 8)}
        if ${spec.matchedName} and ${spec.newOffsetName} > beforeIterOffset:
            loopResults.append(${spec.parsedNodeName})
            currentOffset.value = ${spec.newOffsetName}
        else:
            ${getRemoveErrorsExpr(escErrorsVar)}
            break
    if len(loopResults) > 0:
        results.append(SyntaxGreenNode.Create(${nodeTypeRef('None')}, NodeStructure.ZeroOrMore, loopResults, ${ruleId}, currentOffset.value - startLoopOffset))
        ${structUpdate}`;
        }
      }
      if (rule.type === 'oneOrMore') {
        const isArray = Array.isArray(rule.value);
        const loopExpected = isArray
          ? (rule.value as any[]).map((p: any) => SyntaxElement.getPatternDescription(p)).join(" or ")
          : SyntaxElement.getPatternDescription(rule.value);
        const loopRecoverMsg = pyStr(`Expected at least one occurrence of ${loopExpected}`);
        if (isArray) {
          const patterns = rule.value as any[];
          const escErrorsVar = `loopErrors_${ruleId}`;
          // Iteration 0 can inherit ForceRecover (see the loop resets), so the
          // gate keeps the dispatch off whenever recovery could fire.
          const keywordDispatch = buildKeywordDispatch(rule, 'ctx.ForceRecover or isRoot');
          
          const branchChecks: string[] = [];
          patterns.forEach((p, idx) => {
            const sId = nextSpecId();
            let specificDfaName: string | undefined;
            if (p instanceof RegExp) {
              specificDfaName = getOrCreateDfaMethod(p, 'Spec', ruleId);
            }
            const spec = compileSpeculativeMatch(p, ruleId, sId, childElements, specificDfaName, getOrCreateDfaMethod, getDfaId);
            branchChecks.push(`if ${keywordDispatch ? `(${keywordDispatch.maskVar} & (1 << ${idx})) != 0` : 'True'}:
    beforeBranchOffset = currentOffset.value
    ${escErrorsVar}_branch = len(ctx.RecoveredErrors)
${indentBlock(spec.code, 4)}
    if ${spec.matchedName} and ${spec.newOffsetName} > beforeBranchOffset:
        matchedBranch = True
        matchedNode = ${spec.parsedNodeName}
        branchNewOffset = ${spec.newOffsetName}
    else:
        ${getRemoveErrorsExpr(`${escErrorsVar}_branch`)}
    if matchedBranch:
        break`);
          });

          return `
${getRuleComment(rule)}
if not panicked.value:
    startOffset_${ruleId} = currentOffset.value
    startLoopOffset = currentOffset.value
    loopResults = []
    while currentOffset.value < text.Length:
        matchedBranch = False
        matchedNode = None
        branchNewOffset = currentOffset.value
        ${keywordDispatch ? keywordDispatch.decl : ''}

        while True:
${indentBlock(branchChecks.join("\n"), 12)}
            break

        if matchedBranch:
            loopResults.append(matchedNode)
            currentOffset.value = branchNewOffset
        else:
            break
    if len(loopResults) > 0:
        results.append(SyntaxGreenNode.Create(${nodeTypeRef('None')}, NodeStructure.OneOrMore, loopResults, ${ruleId}, currentOffset.value - startLoopOffset))
        hasCommitted.value = True
        ${structUpdate}
    else:
${indentBlock(getTryRecoverExpr(rule, loopRecoverMsg), 8)}`;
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
if not panicked.value:
    startOffset_${ruleId} = currentOffset.value
    startLoopOffset = currentOffset.value
    loopResults = []
    while currentOffset.value < text.Length:
        beforeIterOffset = currentOffset.value
        ${escErrorsVar} = len(ctx.RecoveredErrors)
${indentBlock(spec.code, 8)}
        if ${spec.matchedName} and ${spec.newOffsetName} > beforeIterOffset:
            loopResults.append(${spec.parsedNodeName})
            currentOffset.value = ${spec.newOffsetName}
        else:
            ${getRemoveErrorsExpr(escErrorsVar)}
            break
    if len(loopResults) > 0:
        results.append(SyntaxGreenNode.Create(${nodeTypeRef('None')}, NodeStructure.OneOrMore, loopResults, ${ruleId}, currentOffset.value - startLoopOffset))
        hasCommitted.value = True
        ${structUpdate}
    else:
${indentBlock(getTryRecoverExpr(rule, loopRecoverMsg), 8)}`;
        }
      }

      if (rule.type === 'not') {
        const escErrorsVar = `notErrors_${ruleId}`;
        const isArray = Array.isArray(rule.value);

        let seqCode = "";
        let finalMatchCheck = "";
        if (isArray) {
          const patterns = rule.value as any[];
          seqCode = `seqMatched_${ruleId} = True\n`;
          patterns.forEach((p, idx) => {
            const sId = nextSpecId();
            let specificDfaName: string | undefined;
            if (p instanceof RegExp) {
              specificDfaName = getOrCreateDfaMethod(p, 'Spec', ruleId);
            }
            const spec = compileSpeculativeMatch(p, ruleId, sId, childElements, specificDfaName, getOrCreateDfaMethod, getDfaId);
            if (idx === 0) {
              seqCode += `
${spec.code}
if ${spec.matchedName}:
    currentOffset.value = ${spec.newOffsetName}
else:
    seqMatched_${ruleId} = False
`;
            } else {
              seqCode += `
if seqMatched_${ruleId}:
${indentBlock(spec.code, 4)}
    if ${spec.matchedName}:
        currentOffset.value = ${spec.newOffsetName}
    else:
        seqMatched_${ruleId} = False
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
          seqCode = spec.code;
          finalMatchCheck = spec.matchedName;
        }

        let triviaSkipCode = "";
        if (SyntaxElement.defaultLeadingTrivia instanceof SyntaxElement) {
          const triviaName = sanitize(SyntaxElement.defaultLeadingTrivia.name);
          childElements.add(triviaName);
          triviaSkipCode = `skipRes_${ruleId} = self.Parse${triviaName}(text, scanOffset_${ruleId}, memo, ctx)
if skipRes_${ruleId}.Success:
    scanOffset_${ruleId} = skipRes_${ruleId}.NewOffset`;
        } else if (SyntaxElement.defaultLeadingTrivia instanceof RegExp) {
          const dfaName = getOrCreateDfaMethod(SyntaxElement.defaultLeadingTrivia, 'Spec', ruleId);
          triviaSkipCode = `matchedVal_${ruleId} = Ref()
if self.${dfaName}(text, scanOffset_${ruleId}, matchedVal_${ruleId}):
    scanOffset_${ruleId} += len(matchedVal_${ruleId}.value)`;
        } else if (typeof SyntaxElement.defaultLeadingTrivia === 'string') {
          const escTrivia = escapeString(SyntaxElement.defaultLeadingTrivia);
          triviaSkipCode = `if ParserExtensions.MatchLiteral(text, scanOffset_${ruleId}, "${escTrivia}", ${cpLen(SyntaxElement.defaultLeadingTrivia)}):
    scanOffset_${ruleId} += ${cpLen(SyntaxElement.defaultLeadingTrivia)}`;
        }

        return `
${getRuleComment(rule)}
if not panicked.value:
    ${escErrorsVar} = len(ctx.RecoveredErrors)
    backupOffset_${ruleId} = currentOffset.value
    scanOffset_${ruleId} = currentOffset.value
    # ----- SKIP TRIVIA START -----
${indentBlock(triviaSkipCode, 4)}
    # ----- SKIP TRIVIA END -----
    currentOffset.value = scanOffset_${ruleId}
${indentBlock(seqCode, 4)}
    currentOffset.value = backupOffset_${ruleId}
    if ${finalMatchCheck}:
        ${getRemoveErrorsExpr(escErrorsVar)}
        return ParseResult(
            Success=False,
            Error=${pyStr(`Forbidden pattern${Array.isArray(rule.value) ? ' sequence' : ''} matched: ${(Array.isArray(rule.value) ? rule.value : [rule.value]).map((p: any) => SyntaxElement.getPatternDescription(p)).join(' ')}`)},
            NewOffset=backupOffset_${ruleId},
            DependencyLimit=localMaxOffset.value,
            RuleId=${ruleId})
    else:
        ${getRemoveErrorsExpr(escErrorsVar)}`;
      }
      if (rule.type === 'assert') {
        const escErrorsVar = `assertErrors_${ruleId}`;
        const isArray = Array.isArray(rule.value);

        let seqCode = "";
        let finalMatchCheck = "";
        if (isArray) {
          const patterns = rule.value as any[];
          seqCode = `seqMatched_${ruleId} = True\n`;
          patterns.forEach((p, idx) => {
            const sId = nextSpecId();
            let specificDfaName: string | undefined;
            if (p instanceof RegExp) {
              specificDfaName = getOrCreateDfaMethod(p, 'Spec', ruleId);
            }
            const spec = compileSpeculativeMatch(p, ruleId, sId, childElements, specificDfaName, getOrCreateDfaMethod, getDfaId);
            if (idx === 0) {
              seqCode += `
${spec.code}
if ${spec.matchedName}:
    currentOffset.value = ${spec.newOffsetName}
else:
    seqMatched_${ruleId} = False
`;
            } else {
              seqCode += `
if seqMatched_${ruleId}:
${indentBlock(spec.code, 4)}
    if ${spec.matchedName}:
        currentOffset.value = ${spec.newOffsetName}
    else:
        seqMatched_${ruleId} = False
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
          seqCode = spec.code;
          finalMatchCheck = spec.matchedName;
        }

        let triviaSkipCode = "";
        if (SyntaxElement.defaultLeadingTrivia instanceof SyntaxElement) {
          const triviaName = sanitize(SyntaxElement.defaultLeadingTrivia.name);
          childElements.add(triviaName);
          triviaSkipCode = `skipRes_${ruleId} = self.Parse${triviaName}(text, scanOffset_${ruleId}, memo, ctx)
if skipRes_${ruleId}.Success:
    scanOffset_${ruleId} = skipRes_${ruleId}.NewOffset`;
        } else if (SyntaxElement.defaultLeadingTrivia instanceof RegExp) {
          const dfaName = getOrCreateDfaMethod(SyntaxElement.defaultLeadingTrivia, 'Spec', ruleId);
          triviaSkipCode = `matchedVal_${ruleId} = Ref()
if self.${dfaName}(text, scanOffset_${ruleId}, matchedVal_${ruleId}):
    scanOffset_${ruleId} += len(matchedVal_${ruleId}.value)`;
        } else if (typeof SyntaxElement.defaultLeadingTrivia === 'string') {
          const escTrivia = escapeString(SyntaxElement.defaultLeadingTrivia);
          triviaSkipCode = `litTrivia_${ruleId} = "${escTrivia}"
if ParserExtensions.MatchLiteral(text, scanOffset_${ruleId}, litTrivia_${ruleId}, ${cpLen(SyntaxElement.defaultLeadingTrivia)}):
    scanOffset_${ruleId} += ${cpLen(SyntaxElement.defaultLeadingTrivia)}`;
        }

        return `
${getRuleComment(rule)}
if not panicked.value:
    ${escErrorsVar} = len(ctx.RecoveredErrors)
    backupOffset_${ruleId} = currentOffset.value
    scanOffset_${ruleId} = currentOffset.value
    # ----- SKIP TRIVIA START -----
${indentBlock(triviaSkipCode, 4)}
    # ----- SKIP TRIVIA END -----
    currentOffset.value = scanOffset_${ruleId}
${indentBlock(seqCode, 4)}
    currentOffset.value = backupOffset_${ruleId}
    if not ${finalMatchCheck}:
        ${getRemoveErrorsExpr(escErrorsVar)}
${indentBlock(getTryRecoverExpr(rule, pyStr(`Assertion${Array.isArray(rule.value) ? ' sequence' : ''} failed: expected ${(Array.isArray(rule.value) ? rule.value : [rule.value]).map((p: any) => SyntaxElement.getPatternDescription(p)).join(' ')}`)), 8)}
    else:
        ${getRemoveErrorsExpr(escErrorsVar)}`;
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
          let code = `${indexVar} = -1
${nodeVar} = None
${offsetVar} = currentOffset.value`;
          alternatives.forEach((alt, i) => {
            const sId = nextSpecId();
            let dfaName: string | undefined;
            if (alt instanceof RegExp) {
              dfaName = getOrCreateDfaMethod(alt, 'Spec', ruleId);
            }
            const spec = compileSpeculativeMatch(alt, ruleId, sId, childElements, dfaName, getOrCreateDfaMethod, getDfaId);
            const attemptErrorsVar = `altErrors_${sId}`;
            const attemptCode = `${attemptErrorsVar} = len(ctx.RecoveredErrors)
${spec.code}
if ${spec.matchedName}:
    ${indexVar} = ${i}
    ${nodeVar} = ${spec.parsedNodeName}
    ${offsetVar} = ${spec.newOffsetName}
else:
    ${getRemoveErrorsExpr(attemptErrorsVar)}`;
            code += i === 0
              ? `\n${attemptCode}`
              : `\nif ${indexVar} < 0:\n${indentBlock(attemptCode, 4)}`;
          });
          return { code, indexVar, nodeVar, offsetVar };
        };

        const addValidNode = (nodeVar: string) => getAddNodeIfValidCode(nodeVar, 'listResults');

        const commitItem = (attempt: { indexVar: string; nodeVar: string; offsetVar: string }) => `listCount_${ruleId} += 1
listSeen_${ruleId}[${attempt.indexVar}] = True
${addValidNode(attempt.nodeVar)}
currentOffset.value = ${attempt.offsetVar}`;

        const leadAttempt = makeItemAttempt('lead');
        const firstAttempt = makeItemAttempt('first');
        const loopAttempt = makeItemAttempt('loop');

        const sIdSep = nextSpecId();
        let sepDfaName: string | undefined;
        if (separator instanceof RegExp) {
          sepDfaName = getOrCreateDfaMethod(separator, 'Spec', ruleId);
        }
        const specSep = compileSpeculativeMatch(separator, ruleId, sIdSep, childElements, sepDfaName, getOrCreateDfaMethod, getDfaId);

        const requiredCheck = requiredIndices.length === 0 ? '' : `missingLabel_${ruleId} = ""
${requiredIndices.map(idx => `if missingLabel_${ruleId} == "" and not listSeen_${ruleId}[${idx}]: missingLabel_${ruleId} = ${pyStr(altName(alternatives[idx]))}`).join('\n')}
if listCount_${ruleId} > 0 and missingLabel_${ruleId} != "":
    listOk_${ruleId} = False
    currentOffset.value = listStartOffset_${ruleId}
    ${getRemoveErrorsExpr(escErrorsVar)}
${indentBlock(getTryRecoverExpr(rule, `"Missing required element in separated list: " + missingLabel_${ruleId}`, `listStartOffset_${ruleId}`), 4)}`;

        const leadCode = allowLeading ? `leadErrors_${ruleId} = len(ctx.RecoveredErrors)
${specSep.code}
if ${specSep.matchedName}:
    leadSepOffset_${ruleId} = ${specSep.newOffsetName}
    leadSepNode_${ruleId} = ${specSep.parsedNodeName}
    currentOffset.value = leadSepOffset_${ruleId}
${indentBlock(leadAttempt.code, 4)}
    currentOffset.value = listStartOffset_${ruleId}
    if ${leadAttempt.indexVar} >= 0:
${indentBlock(`${addValidNode(`leadSepNode_${ruleId}`)}
${commitItem(leadAttempt)}
firstItemDone_${ruleId} = True`, 8)}
    else:
        ${getRemoveErrorsExpr(`leadErrors_${ruleId}`)}` : '';

        const trailingCode = allowTrailing
          ? `${addValidNode(`sepNode_${ruleId}`)}
currentOffset.value = sepNodeOffset_${ruleId}`
          : getRemoveErrorsExpr(`sepErrors_${ruleId}`);

        return `
${getRuleComment(rule)}
if not panicked.value:
    listStartOffset_${ruleId} = currentOffset.value
    listResults = []
    ${escErrorsVar} = len(ctx.RecoveredErrors)
    listCount_${ruleId} = 0
    listSeen_${ruleId} = [False] * ${alternatives.length}
    firstItemDone_${ruleId} = False
${indentBlock(leadCode, 4)}

    if not firstItemDone_${ruleId}:
        firstErrors_${ruleId} = len(ctx.RecoveredErrors)
${indentBlock(firstAttempt.code, 8)}
        if ${firstAttempt.indexVar} >= 0:
${indentBlock(commitItem(firstAttempt), 12)}
        else:
            # Zero-or-more: an empty list is valid (e.g. {} or []).
            ${getRemoveErrorsExpr(`firstErrors_${ruleId}`)}

    while currentOffset.value < text.Length:
        beforeSepOffset_${ruleId} = currentOffset.value
        sepErrors_${ruleId} = len(ctx.RecoveredErrors)
${indentBlock(specSep.code, 8)}
        if ${specSep.matchedName}:
            sepNodeOffset_${ruleId} = ${specSep.newOffsetName}
            sepNode_${ruleId} = ${specSep.parsedNodeName}
            currentOffset.value = sepNodeOffset_${ruleId}
            itemErrors_${ruleId} = len(ctx.RecoveredErrors)
${indentBlock(loopAttempt.code, 12)}
            currentOffset.value = beforeSepOffset_${ruleId}
            if ${loopAttempt.indexVar} >= 0:
${indentBlock(`${addValidNode(`sepNode_${ruleId}`)}
${commitItem(loopAttempt)}
if currentOffset.value <= beforeSepOffset_${ruleId}: break`, 16)}
            else:
                ${getRemoveErrorsExpr(`itemErrors_${ruleId}`)}
${indentBlock(trailingCode, 16)}
                break
        else:
            ${getRemoveErrorsExpr(`sepErrors_${ruleId}`)}
            break

    listOk_${ruleId} = True
${requiredCheck ? indentBlock(requiredCheck, 4) + '\n' : ''}
    if listOk_${ruleId} and len(listResults) > 0:
        results.append(SyntaxGreenNode.Create(${nodeTypeRef('None')}, NodeStructure.ZeroOrMore, listResults, ${ruleId}, currentOffset.value - listStartOffset_${ruleId}))`;
      }
      if (rule.type === 'eof') {
         return `
${getRuleComment(rule)}
if not panicked.value:
    startOffset_${ruleId} = currentOffset.value
    localMaxOffset.value = max(localMaxOffset.value, currentOffset.value + 1)
    if currentOffset.value == text.Length:
        results.append(SyntaxGreenNode.Create(${nodeTypeRef('None')}, NodeStructure.Eof, None, ${ruleId}, 0))
    else:
${indentBlock(getTryRecoverExpr(rule, `"Expected EOF"`), 8)}`;
      }
      return "    # Unsupported rule type";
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
        forceOpen = `savedForce_${uniqueId} = ctx.ForceRecover
ctx.ForceRecover = False`;
        forceClose = `ctx.ForceRecover = savedForce_${uniqueId}`;
      } else if (rule.type === 'oneOrMore') {
        forceOpen = `savedForce_${uniqueId} = ctx.ForceRecover
forceIteration_${uniqueId} = 0`;
        forceClose = `ctx.ForceRecover = savedForce_${uniqueId}`;
        inner = codeBlock.replace(
          /while currentOffset\.value < text\.Length:/,
          (m) => `${m}
        ctx.ForceRecover = forceIteration_${uniqueId} == 0 and savedForce_${uniqueId}
        forceIteration_${uniqueId} += 1`
        );
      }

      return `prevForceRecover_${uniqueId} = ctx.ForceRecover
ctx.ForceRecover = prevForceRecover_${uniqueId} or hasCommitted.value
ctx.ActiveRuleStack.append(${uniqueId})
try:
${indentBlock(`${forceOpen}\n${inner}\n${forceClose}`, 4)}
finally:
    ctx.ActiveRuleStack.pop()
    ctx.ForceRecover = prevForceRecover_${uniqueId}`;
    }).join("\n");
    const instantiator = `SyntaxGreenNode.Create(${nodeTypeRef(elName)}, NodeStructure.Node, results, ruleId, currentOffset.value - offset)`;
    // With the profiler disabled the wrapper disappears entirely: Parse${elName}
    // *is* the core method, so the hot path pays neither the call nor the branch.
    const methodOpener = includeProfiler
      ? `    def Parse${elName}(self, text, offset, memo, ctx):
        # Cooperative cancellation: one token read per element attempt.
        ctx.CheckCancellation(offset)
        # Profiling lives in a thin wrapper so the parse path stays unindented
        # and unchanged; the extra call is negligible next to an element parse.
        if not ctx.Profile:
            return self.Parse${elName}Core(text, offset, memo, ctx)
        profilerNode = ctx.BeginProfile("${elName}", offset)
        try:
            return self.Parse${elName}Core(text, offset, memo, ctx)
        finally:
            ctx.EndProfile(profilerNode)

    def Parse${elName}Core(self, text, offset, memo, ctx):
        ruleId = ${el.id}`
      : `    def Parse${elName}(self, text, offset, memo, ctx):
        # Cooperative cancellation: one token read per element attempt.
        ctx.CheckCancellation(offset)
        ruleId = ${el.id}`;
    return `${methodOpener}
        cachedRef = Ref()
        if memo.TryGet(ruleId, offset, cachedRef):
            cached = cachedRef.value
            if cached is not None:
                if cached.RecoveredErrors is not None:
                    # Mirror the TS engine: the cached errors were already added
                    # to ctx by the original parse, so re-adding them blindly
                    # duplicates every recovered error on a memo hit.
                    for err in cached.RecoveredErrors:
                        if not any(e.Offset == err.Offset and e.Message == err.Message for e in ctx.RecoveredErrors):
                            ctx.RecoveredErrors.append(err)${includeProfiler ? `
                if ctx.Profile:
                    ctx.ProfileStack[len(ctx.ProfileStack) - 1].CacheHit = True` : ''}
                return cached
        currentOffset = Ref(offset)
        localMaxOffset = Ref(offset)
        results = []
        panicked = Ref(False)
        hasCommitted = Ref(False)
        initialErrorsLength = len(ctx.RecoveredErrors)
        isRoot = ${el === rootElement ? "True" : "False"}

        lastStructuralOffset = offset
        lastStructuralResultsCount = 0
${indentBlock(ruleBlocks, 8)}
        nextRes = ParseResult(
            Success=True,
            Node=${instantiator},
            NewOffset=currentOffset.value,
            DependencyLimit=localMaxOffset.value,
            RuleId=ruleId,
            RecoveredErrors=ctx.RecoveredErrors[initialErrorsLength:] if len(ctx.RecoveredErrors) > initialErrorsLength else None)
        memo.Set(ruleId, offset, nextRes)
        return nextRes
`;
  }).join("\n\n");

  const combinedRegexes = Array.from(new Set([...regexFields, ...speculativeRegexes]));

  const ruleCasesList: string[] = [];
  for (const el of elements) {
    ruleCasesList.push(`        if ruleId == ${el.id}:
            return self.Parse${sanitize(el.name)}(text, offset, memo, ctx)`);
  }
  const elementRuleIdsMapping = elements.map(el => `        ${nodeTypeRef(sanitize(el.name))}: ${el.id}`).join(",\n");
  const seenRuleCaseIds = new Set<number>();
  for (const rule of rules) {
    if (seenRuleCaseIds.has(rule.id)) continue;
    seenRuleCaseIds.add(rule.id);
    if (rule.type === 'element' && rule.value instanceof SyntaxElement) {
      ruleCasesList.push(`        if ruleId == ${rule.id}:
            return self.Parse${sanitize(rule.value.name)}(text, offset, memo, ctx)`);
    } else if (rule.type === 'literal') {
      const lit = escapeString(rule.value);
      ruleCasesList.push(`        if ruleId == ${rule.id}:
            if ParserExtensions.MatchLiteral(text, offset, "${lit}", ${cpLen(rule.value)}, False):
                return ParseResult(Success=True, NewOffset=offset + ${cpLen(rule.value)})
            return None`);
    } else if (rule.type === 'caseInsensitiveLiteral') {
      const lit = escapeString(rule.value.source);
      ruleCasesList.push(`        if ruleId == ${rule.id}:
            if ParserExtensions.MatchLiteral(text, offset, "${lit}", ${cpLen(rule.value.source)}, True):
                return ParseResult(Success=True, NewOffset=offset + ${cpLen(rule.value.source)})
            return None`);
    } else if (rule.type === 'regex') {
      const dfaMethodName = getOrCreateDfaMethod(rule.value, 'Rule', rule.id);
      ruleCasesList.push(`        if ruleId == ${rule.id}:
            mval_${rule.id} = Ref()
            if self.${dfaMethodName}(text, offset, mval_${rule.id}):
                return ParseResult(Success=True, NewOffset=offset + len(mval_${rule.id}.value))
            return None`);
    } else if (rule.type === 'eof') {
      ruleCasesList.push(`        if ruleId == ${rule.id}:
            if offset == text.Length:
                return ParseResult(Success=True, NewOffset=offset)
            return None`);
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
      const progressCheck = (varName: string) => needsProgress ? ` and ${varName}.NewOffset > offset` : '';
      if (uniqueItems.length === 1) {
        const resVar = `res_${rule.id}`;
        if (needsProgress) {
          ruleCasesList.push(`        if ruleId == ${rule.id}:
            ${resVar} = self.Parse${sanitize(uniqueItems[0].name)}(text, offset, memo, ctx)
            return ${resVar} if ${resVar} is not None and ${resVar}.Success${progressCheck(resVar)} else None`);
        } else {
          ruleCasesList.push(`        if ruleId == ${rule.id}:
            return self.Parse${sanitize(uniqueItems[0].name)}(text, offset, memo, ctx)`);
        }
      } else if (uniqueItems.length > 1) {
        const attempts = uniqueItems.map(item =>
          `            res_${rule.id} = self.Parse${sanitize(item.name)}(text, offset, memo, ctx)
            if res_${rule.id} is not None and res_${rule.id}.Success${progressCheck(`res_${rule.id}`)}:
                return res_${rule.id}`
        ).join("\n");
        ruleCasesList.push(`        if ruleId == ${rule.id}:
            res_${rule.id} = None
${attempts}
            return None`);
      }
    }
  }
  const ruleCases = ruleCasesList.join("\n");
  const parserCode = `from ${packageName}_core import *


class NodeType(IntEnum):
    None_ = 0
    ${customNodeTypes.map((n, i) => `${nodeTypeMember(n)} = ${i + 1}`).join('\n    ')}

    def __str__(self):
        # C# enum ToString() returns the member name; 'None' is spelled None_.
        return "None" if self.name == "None_" else self.name


class SyntaxRedNode(RedNode, ABC):
    def __init__(self, green, parent, offset):
        super().__init__(green, parent, offset)

    @abstractmethod
    def Accept(self, visitor):
        raise NotImplementedError

    # C# overloads Accept(SyntaxVisitor) and Accept(SyntaxRewriter); Python
    # has no overloads, so the rewriter entry point gets its own name.
    @abstractmethod
    def AcceptRewriter(self, rewriter):
        raise NotImplementedError


class GenericSyntaxRedNode(SyntaxRedNode):
    def __init__(self, green, parent, offset):
        super().__init__(green, parent, offset)

    def Accept(self, visitor):
        visitor.VisitDefault(self)

    def AcceptRewriter(self, rewriter):
        return rewriter.VisitDefault(self)


class SyntaxGreenNode(GreenNodeGeneric):
    def __init__(self, type, structure, value, ruleId, width):
        super().__init__(value, ruleId, width, type, structure)

    def CreateWith(self, structure, value, width):
        return SyntaxGreenNode.Create(self.Type, structure, value, self.RuleId, width)

    def CreateRedNode(self, parent, offset):
        t = self.Type
${factoryCases}
        return GenericSyntaxRedNode(self, parent, offset)

    # Thread-local: parsing is typically per-thread and the lock on a shared
    # cache dominated the profile. Sharing across threads only saves memory.
    _threadLocal = threading.local()

    @staticmethod
    def Create(type, structure, value, ruleId, width):
        key = GreenNodeKey(type, structure, width, value)

        cache = getattr(SyntaxGreenNode._threadLocal, "cache", None)
        if cache is None:
            cache = {}
            SyntaxGreenNode._threadLocal.cache = cache
        weakRef = cache.get(key)
        if weakRef is not None:
            cachedNode = weakRef()
            if cachedNode is not None:
                return cachedNode
        newNode = SyntaxGreenNode(type, structure, value, ruleId, width)
        cache[key] = weakref.ref(newNode)

        added = getattr(SyntaxGreenNode._threadLocal, "addedSincePrune", 0) + 1
        SyntaxGreenNode._threadLocal.addedSincePrune = added
        if added > 5000:
            SyntaxGreenNode.PruneCache(cache)
            SyntaxGreenNode._threadLocal.addedSincePrune = 0
        return newNode

    @staticmethod
    def PruneCache(cache):
        deadKeys = []
        for key, weakRef in cache.items():
            if weakRef() is None:
                deadKeys.append(key)
        for k in deadKeys:
            del cache[k]

    @staticmethod
    def CreateTerminal(structure, value, ruleId, width=-1):
        return SyntaxGreenNode.Create(${nodeTypeRef('None')}, structure, value, ruleId, len(value) if width == -1 else width)

    @staticmethod
    def FromLiteral(text, ruleId):
        return SyntaxGreenNode.Create(${nodeTypeRef('None')}, NodeStructure.Literal, text, ruleId, len(text))

    @staticmethod
    def FromText(text, ruleId):
        return SyntaxGreenNode.Create(${nodeTypeRef('None')}, NodeStructure.Token, text, ruleId, len(text))

    @staticmethod
    def FromInteger(value, ruleId):
        text = str(value)
        return SyntaxGreenNode.Create(${nodeTypeRef('None')}, NodeStructure.Token, text, ruleId, len(text))

    @staticmethod
    def FromFloat(value, ruleId):
        # C# formats with the invariant culture; Python's repr of a float is the
        # shortest round-trip form too (exponent digits are lowercase here).
        text = repr(value)
        return SyntaxGreenNode.Create(${nodeTypeRef('None')}, NodeStructure.Token, text, ruleId, len(text))

    @staticmethod
    def FromByte(value, ruleId):
        text = str(value)
        return SyntaxGreenNode.Create(${nodeTypeRef('None')}, NodeStructure.Token, text, ruleId, len(text))

    @staticmethod
    def FromSByte(value, ruleId):
        text = str(value)
        return SyntaxGreenNode.Create(${nodeTypeRef('None')}, NodeStructure.Token, text, ruleId, len(text))

    @staticmethod
    def FromInt16(value, ruleId):
        text = str(value)
        return SyntaxGreenNode.Create(${nodeTypeRef('None')}, NodeStructure.Token, text, ruleId, len(text))

    @staticmethod
    def FromUInt16(value, ruleId):
        text = str(value)
        return SyntaxGreenNode.Create(${nodeTypeRef('None')}, NodeStructure.Token, text, ruleId, len(text))

    @staticmethod
    def FromInt32(value, ruleId):
        text = str(value)
        return SyntaxGreenNode.Create(${nodeTypeRef('None')}, NodeStructure.Token, text, ruleId, len(text))

    @staticmethod
    def FromUInt32(value, ruleId):
        text = str(value)
        return SyntaxGreenNode.Create(${nodeTypeRef('None')}, NodeStructure.Token, text, ruleId, len(text))

    @staticmethod
    def FromInt64(value, ruleId):
        text = str(value)
        return SyntaxGreenNode.Create(${nodeTypeRef('None')}, NodeStructure.Token, text, ruleId, len(text))

    @staticmethod
    def FromUInt64(value, ruleId):
        text = str(value)
        return SyntaxGreenNode.Create(${nodeTypeRef('None')}, NodeStructure.Token, text, ruleId, len(text))

    @staticmethod
    def FromSingle(value, ruleId):
        text = repr(value)
        return SyntaxGreenNode.Create(${nodeTypeRef('None')}, NodeStructure.Token, text, ruleId, len(text))

    @staticmethod
    def FromDouble(value, ruleId):
        text = repr(value)
        return SyntaxGreenNode.Create(${nodeTypeRef('None')}, NodeStructure.Token, text, ruleId, len(text))

    @staticmethod
    def FromBoolean(value, ruleId):
        text = "true" if value else "false"
        return SyntaxGreenNode.Create(${nodeTypeRef('None')}, NodeStructure.Token, text, ruleId, len(text))


# region Rule Flattened Parser Engine

class ${rootName}Parser(IParserRunner):
    QueryInfo = {
__RULE_TOKEN_NAMES_INIT__
    }

    RuleIdMapping = {
${ruleIdMapping}
    }

    RuleNextSiblings = {
${ruleNextSiblingsMapping}
    }

    RuleIsLoop = ${ruleIsLoopList ? `{
${ruleIsLoopList}
    }` : 'set()'}

    RuleFirstRanges = {
${ruleFirstRangesMapping}
    }

    RuleExpectations = {
${ruleExpectationsMapping}
    }

    # NodeType (the element's stable identity in a green node) to element id.
    # GreenNode.RuleId cannot be used for this: the node cache key omits it.
    ElementRuleIds = {
${elementRuleIdsMapping}
    }

${keywordTrieFields.size > 0 ? Array.from(keywordTrieFields.values()).join('\n') + '\n' : ''}${buildDefaultTriviaCanMatch()}
    def TryGetElementRuleId(self, typeObject, elementId):
        if isinstance(typeObject, NodeType) and typeObject in self.ElementRuleIds:
            elementId.value = self.ElementRuleIds[typeObject]
            return True
        elementId.value = -1
        return False

    @staticmethod
    def GetNodeType(node):
        # C# overloads GetNodeType(GreenNode) and GetNodeType(RedNode); Python
        # has no overloads, so one method dispatches on the argument type.
        if isinstance(node, GreenNodeGeneric):
            return node.Type
        if isinstance(node, RedNode):
            return node.Green.Type if isinstance(node.Green, GreenNodeGeneric) else ${nodeTypeRef('None')}
        return ${nodeTypeRef('None')}

${combinedRegexes.join("\n")}
    def Parse(self, text, offset, memo, ctx):
        return self.Parse${rootName}(text, offset, memo, ctx)

    def ParseRule(self, ruleId, text, offset, memo, ctx):
${ruleCases}
        return None

${parserMethods}
# endregion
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
    ruleTokenNamesInit = uniqueTokenNames.map(r => `        ${r.ruleId}: ${pyStr(r.tokenName)}`).join(",\n");
  }
  return parserCode.replace('__RULE_TOKEN_NAMES_INIT__', ruleTokenNamesInit);
}

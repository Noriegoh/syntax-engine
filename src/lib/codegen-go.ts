import { SyntaxElement, unwrapToken, NamedRegExp } from './syntax-element';
import goCoreTemplate from './go-core.txt?raw';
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
  getRuleComment,
  getRecoveryErrorExpr,
  getIsValidNodeExpr
} from './codegen-core';
import { isSimpleCaseInsensitiveRegex } from './utils';

// Go target emitter: a direct port of codegen-cs.ts.
//
// Runtime conventions of the emitted Go (mirrors go-core.txt):
// - the runtime keeps its C# type and member names (GreenNode, NodeStructure,
//   ParseResult, ParserContext, TryRecover, ...); generated code lives in the
//   same package as the runtime, so it uses them unqualified
// - static classes become package-level declarations: NodeType is an int enum
//   type, SyntaxGreenNode's statics become package functions (CreateTerminal,
//   FromInteger, ...) and the parser's static tables become package vars
// - ref/out parameters become pointers or extra return values, exactly as the
//   runtime declares them (see go-core.txt)
// - the red tree stores *RedNode; the strongly typed node classes are wrapper
//   structs embedding SyntaxRedNode, and virtual Accept dispatch becomes a
//   NodeType switch (Go embedding has no dynamic dispatch)
// - C# goto is replaced by labeled break / an immediately-invoked closure
// - List<T> becomes []T, Dictionary<K,V> becomes map[K]V and
//   HashSet<T> becomes map[T]struct{}
// - char offsets count runes, so every emitted length is a rune count

let specIdCounter = 0;
const nextSpecId = () => ++specIdCounter;

export let currentRuleTokenNames: { ruleId: number; tokenName: string }[] = [];

function getGoPrimitiveType(primitiveType: string): string {
  switch (primitiveType) {
    case 'Integer': return 'int';
    case 'Float': return 'float32';
    case 'Literal': return 'string';
    case 'Text': return 'string';
    case 'Byte': return 'byte';
    case 'SByte': return 'int8';
    case 'Int16': return 'int16';
    case 'UInt16': return 'uint16';
    case 'Int32': return 'int';
    case 'UInt32': return 'uint32';
    case 'Int64': return 'int64';
    case 'UInt64': return 'uint64';
    case 'Single': return 'float32';
    case 'Double': return 'float64';
    case 'Boolean': return 'bool';
    default: return 'string';
  }
}

/**
 * Rune length of a generated literal. The C# emitter uses .Length (UTF-16
 * code units); Go offsets count runes, so lengths are code points instead.
 */
function runeLength(str: string): number {
  return Array.from(str).length;
}

/**
 * formatChar speaks C#: the (char)N fallback cast becomes rune(N) in Go.
 */
function goFormatChar(cp: number): string {
  const formatted = formatChar(cp);
  return formatted.startsWith('(char)') ? `rune(${cp})` : formatted;
}

/**
 * Range test on a rune `c`, or null when the range lies beyond the BMP.
 */
function charRangeGoExpr(r: { start: number; end: number }): string | null {
  if (r.start > 0xFFFF) return null;
  const end = Math.min(r.end, 0xFFFF);
  return r.start === end
    ? `c == ${goFormatChar(r.start)}`
    : `(c >= ${goFormatChar(r.start)} && c <= ${goFormatChar(end)})`;
}

/**
 * A Go rune literal for one character. Double quotes appear unescaped (the
 * escape \" is only legal inside Go string literals) and non-printable code
 * points use the rune(N) conversion.
 */
function goRuneLiteral(ch: string): string {
  switch (ch) {
    case '\\': return "'\\\\'";
    case "'": return "'\\''";
    case '\n': return "'\\n'";
    case '\r': return "'\\r'";
    case '\t': return "'\\t'";
    default: {
      const cp = ch.codePointAt(0) ?? 0;
      if (cp >= 32 && cp <= 126) return `'${ch}'`;
      return `rune(${cp})`;
    }
  }
}

/**
 * The shared validity helper is target-neutral except for the C# enum
 * access; Go spells the constant NodeStructureEof.
 */
function getIsValidNodeGoExpr(varName: string): string {
  return getIsValidNodeExpr(varName).replace(/NodeStructure\.Eof/g, 'NodeStructureEof');
}

/**
 * NodeType constant for a generated node class name ("BarNode" -> NodeTypeBar).
 */
function nodeTypeNameFor(typeName: string): string {
  return `NodeType${typeName.replace(/Node$/, '')}`;
}

const goKeywords = new Set([
  "break", "case", "chan", "const", "continue", "default", "defer", "else",
  "fallthrough", "for", "func", "go", "goto", "if", "import", "interface",
  "map", "package", "range", "return", "select", "struct", "switch", "type",
  "var"
]);

/**
 * Go identifier for a grammar label or parameter name: a keyword gets a
 * trailing underscore (Go has no @-escaping like C#).
 */
function escapeGoIdentifier(name: string): string {
  return goKeywords.has(name) ? name + "_" : name;
}

function generatePropertiesStrForGroups(
  propertyGroups: Map<string, { type: string, isList: boolean, ruleId: number, primitiveType?: string }>,
  elName: string
): string {
  return Array.from(propertyGroups.entries()).map(([label, mapping]) => {
     const capLabel = label.charAt(0).toUpperCase() + label.slice(1);
     // A label may be a Go keyword ("type", "func"); the C# property name has
     // no such constraint, so only the Go method name is escaped.
     const labelName = escapeGoIdentifier(label);
     if (mapping.isList) {
         if (mapping.type === 'RedNode') {
             return `func (n *${elName}Node) ${labelName}() []*RedNode {
	return n.Children()
}

func (n *${elName}Node) With${capLabel}(newChildren []*RedNode) *${elName}Node {
	return n
}`;
         }
         return `func (n *${elName}Node) ${labelName}() []*${mapping.type} {
	result := []*${mapping.type}{}
	for _, child := range n.Children() {
		if child.TypeObject() == ${nodeTypeNameFor(mapping.type)} {
			result = append(result, As${mapping.type}(child))
		}
	}
	return result
}

func (n *${elName}Node) With${capLabel}(newChildren []*${mapping.type}) *${elName}Node {
	return n
}`;
     } else {
         if (mapping.primitiveType) {
             const primitiveGoType = getGoPrimitiveType(mapping.primitiveType);
             return `func (n *${elName}Node) ${labelName}() ${mapping.type} {
	return FindChild[${mapping.type}](n.RedNode)
}

func (n *${elName}Node) With${capLabel}(value ${primitiveGoType}) *${elName}Node {
	// Children.OfType<${mapping.type}>() never matches a red node child, so
	// oldChild is always nil here (same shape as the C# emitter's output).
	var oldChild *GreenNode
	ruleId := ${mapping.ruleId}
	if oldChild != nil {
		ruleId = oldChild.RuleId
	}
	newGreen := n.Green.ReplaceChild(oldChild, From${mapping.primitiveType}(value, ruleId))
	return New${elName}Node(newGreen, n.Parent, n.Offset)
}`;
         } else {
             const childExpr = mapping.type === 'RedNode' ? 'child' : `As${mapping.type}(child)`;
             const firstMatch = mapping.type === 'RedNode'
               ? `if children := n.Children(); len(children) > 0 {
		return children[0]
	}
	return nil`
               : `for _, child := range n.Children() {
		if child.TypeObject() == ${nodeTypeNameFor(mapping.type)} {
			return ${childExpr}
		}
	}
	return nil`;
             return `func (n *${elName}Node) ${labelName}() *${mapping.type} {
	${firstMatch}
}

func (n *${elName}Node) With${capLabel}(newNode *${mapping.type}) *${elName}Node {
	var oldChild *GreenNode
	if old := n.${labelName}(); old != nil {
		oldChild = old.Green
	}
	var newChildGreen *GreenNode
	if newNode != nil {
		newChildGreen = newNode.Green
	}
	newGreen := n.Green.ReplaceChild(oldChild, newChildGreen)
	return New${elName}Node(newGreen, n.Parent, n.Offset)
}`;
         }
     }
  }).join("\n\n");
}

/**
 * Renders one DFA state's transition chain as Go if/else-if statements. The C#
 * emitter writes a chain of one-line `if (...) { ...; break; }` statements; Go
 * requires `} else if ...` on the same line, so the chain is rendered here.
 */
function renderGoTransitionChain(entries: { cond: string | null; targetId: number }[]): string {
  if (entries.length === 0) {
    return '\t\t\tbreak endMatch';
  }
  const first = entries[0];
  if (first.cond === null) {
    return `\t\t\tstate = ${first.targetId}`;
  }
  const lines: string[] = [];
  lines.push(`\t\t\tif ${first.cond} {`);
  lines.push(`\t\t\t\tstate = ${first.targetId}`);
  for (let i = 1; i < entries.length; i++) {
    const entry = entries[i];
    if (entry.cond === null) {
      lines.push(`\t\t\t} else {`);
    } else {
      lines.push(`\t\t\t} else if ${entry.cond} {`);
    }
    lines.push(`\t\t\t\tstate = ${entry.targetId}`);
  }
  const last = entries[entries.length - 1];
  if (last.cond !== null) {
    lines.push(`\t\t\t} else {`);
    lines.push(`\t\t\t\tbreak endMatch`);
  }
  lines.push(`\t\t\t}`);
  return lines.join('\n');
}

export function generateDFAGoMethod(methodName: string, regex: RegExp, ruleId: number, type: 'Rule' | 'Spec'): string {
  const patternStr = regex.source;
  
  try {
    const { acceptingStateIds, transitions } = compileDFATransitions(regex);
    // Lazy patterns must stop at the first accepting position: a DFA naturally
    // finds the longest match, which would make /A[\s\S]*?B/ swallow to the
    // last B while the TS engine (a backtracking regex) stops at the first.
    const lazy = hasLazyQuantifier(regex);
    const acceptingCases = acceptingStateIds
      .map(id => lazy ? `\t\t\tcase ${id}:\n\t\t\t\tfinalMatchLength = i\n\t\t\t\tbreak endMatch` : `\t\t\tcase ${id}:\n\t\t\t\tfinalMatchLength = i`)
      .join('\n');
    const acceptingStatesCases = acceptingCases;
    // After the scan loop the final switch is the last statement before the
    // epilogue, so a plain break is equivalent to the C# goto end_match there.
    const finalAcceptingCases = acceptingStateIds
      .map(id => `\t\t\tcase ${id}:\n\t\t\t\tfinalMatchLength = i`)
      .join('\n');
    
    const transitionCasesList: string[] = [];
    for (const trans of transitions) {
      const conditions: { cond: string | null; targetId: number }[] = [];
      for (const t of trans.targets) {
        if (t.isFallback) {
          const exclStr = t.excluded.map(charRangeGoExpr).filter(Boolean).join(' || ');
          if (exclStr.length > 0) {
            // Guarded fallback: still cheap, but never accepts excluded chars.
            conditions.push({ cond: `!(${exclStr})`, targetId: t.targetId });
          } else {
            conditions.push({ cond: null, targetId: t.targetId });
          }
        } else {
          const rangeExprs = t.ranges.map(charRangeGoExpr).filter(Boolean);
          if (rangeExprs.length === 0) continue;
          const condStr = rangeExprs.join(' || ');
          conditions.push({ cond: condStr, targetId: t.targetId });
        }
      }
      
      transitionCasesList.push(`\t\tcase ${trans.dStateId}:
${renderGoTransitionChain(conditions)}`);
    }
    const transitionsCases = transitionCasesList.join('\n');
    
    return `
func ${methodName}(text ITextDocument, offset int) (matchedValue string, ok bool) {
	textLength := text.Length()
	if offset >= textLength {
		return "", false
	}
	span := text.GetText(offset, textLength-offset)
	spanLength := len(span)
	state := 0
	finalMatchLength := -1
	i := 0
endMatch:
	for i < spanLength {
		switch state {
${acceptingStatesCases}
		}
		c := span[i]
		_ = c
		switch state {
${transitionsCases}
		default:
			break endMatch
		}
		i++
	}
	switch state {
${finalAcceptingCases}
	}
	if finalMatchLength != -1 {
		matchedValue = string(span[:finalMatchLength])
		return matchedValue, true
	}
	return "", false
}
`;
  } catch (err: any) {
    console.warn(`DFA compiler fallback for /${patternStr}/:`, err);
    const errMsg = err?.message || String(err);
    // Comments cannot span lines in Go, so every line is folded to one.
    const safeErrMsg = errMsg.replace(/\r?\n/g, ' ');
    const errStackComment = err?.stack ? err.stack.split('\n').map((l: string) => `\t// ${l.replace(/\r$/, '')}`).join('\n') : `\t// No stack trace available`;
    const escapedErrMsg = escapeString(errMsg);
    return `
	// Regular Expression Fallback
	// DFA Compilation Failed: ${safeErrMsg}
${errStackComment}
	// #warning: DFA compilation failed for ${methodName} (Pattern: /${escapeRegex(regex)}/): ${escapedErrMsg}
var regexObj${methodName}, _ = regexp.Compile("^${escapeRegex(regex)}")

func ${methodName}(text ITextDocument, offset int) (matchedValue string, ok bool) {
	if offset >= text.Length() {
		return "", false
	}
	slice := string(text.GetText(offset, text.Length()-offset))
	// The C# Regex constructor throws on an invalid pattern; Go has no
	// exception channel here, so an uncompilable fallback simply never matches.
	if regexObj${methodName} != nil {
		match := regexObj${methodName}.FindStringIndex(slice)
		if match != nil && match[0] == 0 {
			return slice[match[0]:match[1]], true
		}
	}
	return "", false
}
`;
  }
}

/**
 * Escapes regex pattern for Go interpreted string literals.
 */
function escapeRegex(pattern: RegExp): string {
  return escapeString(pattern.source);
}

/**
 * Formats a speculative match in Go for nested rules like Choice, Optional, ZeroOrMore.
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

    const astCode = `${astVar} := ${innerSpec.parsedNodeName}`;
    let astReassign = "";
    if ((leadSpec || trailSpec) && innerPattern instanceof SyntaxElement) {
      // The lead/trail trivia were consumed by this wrapper, so their nodes must be
      // kept in the tree; dropping them leaves a parent width larger than its children.
      // Zero-width trivia are skipped - the direct parse path does not record them either.
      const elName = sanitize(innerPattern.name);
      const partsVar = `triviaParts_${varId}`;
      const conditions: string[] = [];
      let partsCode = `\t${partsVar} := []*GreenNode{}\n`;
      if (leadSpec) {
        const cond = `(${leadSpec.matchedName} && ${leadSpec.parsedNodeName} != nil && ${leadSpec.parsedNodeName}.Width > 0)`;
        conditions.push(cond);
        partsCode += `\tif ${cond} {\n\t\t${partsVar} = append(${partsVar}, ${leadSpec.parsedNodeName})\n\t} else {\n\t\t${partsVar} = append(${partsVar}, nil)\n\t}\n`;
      }
      partsCode += `\t${partsVar} = append(${partsVar}, ${innerSpec.parsedNodeName})\n`;
      if (trailSpec) {
        const cond = `(${trailSpec.matchedName} && ${trailSpec.parsedNodeName} != nil && ${trailSpec.parsedNodeName}.Width > 0)`;
        conditions.push(cond);
        partsCode += `\tif ${cond} {\n\t\t${partsVar} = append(${partsVar}, ${trailSpec.parsedNodeName})\n\t} else {\n\t\t${partsVar} = append(${partsVar}, nil)\n\t}\n`;
      }
      astReassign = `${partsCode}\tif ${conditions.join(" || ")} {\n\t\t${astVar} = NewSyntaxGreenNode(NodeType${elName}, NodeStructureNode, ${partsVar}, ${ruleId}, ${offsetVar}-startOffset_${varId})\n\t}`;
    }
    code = `
	startOffset_${varId} := currentOffset
	${leadCode}
	savedOffsetBefInner_${varId} := currentOffset
	_ = savedOffsetBefInner_${varId}
	${innerSpec.code.trim()}
	${mVar} := ${innerSpec.matchedName}
	${offsetVar} := ${innerSpec.newOffsetName}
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
	maxDep_${varId} := ${innerSpec.maxDepName}
	_ = maxDep_${varId}
`;
    code += `\n\t_ = ${astVar}`;
    return { code, matchedName: mVar, parsedNodeName: astVar, newOffsetName: offsetVar, maxDepName: `maxDep_${varId}` };
  }

  if (pattern instanceof RegExp) {
    if (isSimpleCaseInsensitiveRegex(pattern)) {
      const esc = escapeString(pattern.source);
      code = `
	${mVar}, ${astVar}, ${offsetVar} := SpeculativeMatchLiteral(text, CreateTerminal, ${ruleId}, "${esc}", ${runeLength(pattern.source)}, true, currentOffset, &localMaxOffset, ctx)`;
    } else {
      const fnName = dfaMethodName || (getOrCreateDfaMethod ? getOrCreateDfaMethod(pattern, 'Spec', ruleId) : `MatchDFA_Spec_${ruleId}`);
      const dfaId = getDfaId ? getDfaId(pattern) : 0;
      code = `
	${mVar}, ${astVar}, ${offsetVar} := SpeculativeMatchDfa(text, CreateTerminal, ${ruleId}, ${dfaId}, ${fnName}, currentOffset, &localMaxOffset, ctx)`;
    }
  } else if (pattern != null && typeof pattern === 'object' && 'literal' in pattern && 'pattern' in pattern) {
    const fnName = dfaMethodName || (getOrCreateDfaMethod ? getOrCreateDfaMethod(pattern.pattern, 'Spec', ruleId) : `MatchDFA_Spec_${ruleId}`);
    const targetLiteral = escapeString(pattern.literal);
    const dfaId = getDfaId ? getDfaId(pattern.pattern) : 0;
    code = `
	${mVar}, ${astVar}, ${offsetVar} := SpeculativeMatchDfaStrict(text, CreateTerminal, ${ruleId}, ${dfaId}, ${fnName}, "${targetLiteral}", false, currentOffset, &localMaxOffset, ctx)`;
  } else if (typeof pattern === 'string') {
    const esc = escapeString(pattern);
    if (pattern.length === 1) {
      const charLit = goRuneLiteral(pattern);
      code = `
	${mVar}, ${astVar}, ${offsetVar} := SpeculativeMatchCharacter(text, CreateTerminal, ${ruleId}, ${charLit}, "${esc}", false, currentOffset, &localMaxOffset, ctx)`;
    } else {
      code = `
	${mVar}, ${astVar}, ${offsetVar} := SpeculativeMatchLiteral(text, CreateTerminal, ${ruleId}, "${esc}", ${runeLength(pattern)}, false, currentOffset, &localMaxOffset, ctx)`;
    }
  } else {
    // SyntaxElement
    const cname = sanitize(pattern.name);
    childElements.add(cname);
    code = `
	${mVar}, ${astVar}, ${offsetVar} := SpeculativeParseElement(text, CreateTerminal, ${ruleId}, p.Parse${cname}, memo, currentOffset, &localMaxOffset, ctx)`;
  }
  // The node variable is unused when the caller only inspects the boolean
  // (not/assert lookaheads); Go rejects unused locals, and a blank assignment
  // is harmless in every other context.
  code += `\n\t_ = ${astVar}\n\t_ = ${offsetVar}`;
  return { code, matchedName: mVar, parsedNodeName: astVar, newOffsetName: offsetVar, maxDepName: "localMaxOffset" };
}

/**
 * Generates a helper SyntaxFactory for manual, elegant AST construction.
 */
function generateSyntaxFactory(visibleElements: SyntaxElement[]): string {
  let factoryMethods: string[] = [];

  const goParamType = (csharpType: string, isList: boolean): string => {
    if (isList) return `[]*${csharpType}`;
    if (csharpType === 'RedNode' || csharpType.endsWith('Node')) return `*${csharpType}`;
    return csharpType;
  };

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
      if (goKeywords.has(paramName)) {
        // Go has no @-escaping: a keyword parameter gets a trailing underscore.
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

      // Resolve Go type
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
          csharpType = getGoPrimitiveType(rule.primitiveType);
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

      // Generate declaration (Go has no default parameter values)
      const decl = `${paramName} ${goParamType(csharpType, isList)}`;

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
          if (rule.type === 'zeroOrMore' || rule.type === 'oneOrMore') {
            capacityTerms.push(`len(${paramName})`);
          } else if (rule.type === 'separatedBy') {
            capacityTerms.push(`len(${paramName}) * 2`);
          } else {
            capacityTerms.push("1");
          }
        }
      }
    }
    const capacityExpr = capacityTerms.join(" + ") || "0";
    bodyStatements.push(`\tchildren := make([]*GreenNode, 0, ${capacityExpr})`);

    // We step through ALL rules in order to construct the Green children array correctly
    for (const rule of el.rules) {
      if (rule.ignored) continue;

      if (rule.type === 'literal') {
        const esc = escapeString(rule.value);
        bodyStatements.push(`\tchildren = append(children, NewSyntaxGreenNode(NodeTypeNone, NodeStructureLiteral, "${esc}", ${rule.id}, ${runeLength(rule.value)}))`);
      } else if (rule.type === 'caseInsensitiveLiteral') {
        const esc = escapeString(rule.value.source);
        bodyStatements.push(`\tchildren = append(children, NewSyntaxGreenNode(NodeTypeNone, NodeStructureLiteral, "${esc}", ${rule.id}, ${runeLength(rule.value.source)}))`);
      } else if (rule.type === 'literalMatch' || rule.type === 'caseInsensitiveLiteralMatch') {
        const esc = escapeString(rule.value.literal);
        bodyStatements.push(`\tchildren = append(children, NewSyntaxGreenNode(NodeTypeNone, NodeStructureLiteral, "${esc}", ${rule.id}, ${runeLength(rule.value.literal)}))`);
      } else {
        // This rule is a parameter. Look up parameter from paramsList
        const param = paramsList.find(p => p.rule === rule);
        if (param) {
          const paramName = param.name;
          if (rule.type === 'zeroOrMore' || rule.type === 'oneOrMore') {
            bodyStatements.push(`\tif ${paramName} != nil {`);
            bodyStatements.push(`\t\tfor _, item := range ${paramName} {`);
            bodyStatements.push(`\t\t\tif item != nil {`);
            bodyStatements.push(`\t\t\t\tchildren = append(children, item.Green)`);
            bodyStatements.push(`\t\t\t}`);
            bodyStatements.push(`\t\t}`);
            bodyStatements.push(`\t}`);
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
            bodyStatements.push(`\tif ${paramName} != nil {`);
            bodyStatements.push(`\t\tfor i := 0; i < len(${paramName}); i++ {`);
            bodyStatements.push(`\t\t\tif i > 0 {`);
            bodyStatements.push(`\t\t\t\tchildren = append(children, NewSyntaxGreenNode(NodeTypeNone, NodeStructureLiteral, "${escapeString(separatorChar)}", ${rule.id}, ${runeLength(separatorChar)}))`);
            bodyStatements.push(`\t\t\t}`);
            bodyStatements.push(`\t\t\tif ${paramName}[i] != nil {`);
            bodyStatements.push(`\t\t\t\tchildren = append(children, ${paramName}[i].Green)`);
            bodyStatements.push(`\t\t\t}`);
            bodyStatements.push(`\t\t}`);
            bodyStatements.push(`\t}`);
          } else if (rule.primitiveType) {
            bodyStatements.push(`\tchildren = append(children, From${rule.primitiveType}(${paramName}, ${rule.id}))`);
          } else if (rule.type === 'regex' && !rule.primitiveType) {
            bodyStatements.push(`\tchildren = append(children, FromText(${paramName}, ${rule.id}))`);
          } else {
            bodyStatements.push(`\tif ${paramName} != nil {`);
            bodyStatements.push(`\t\tchildren = append(children, ${paramName}.Green)`);
            bodyStatements.push(`\t} else {`);
            bodyStatements.push(`\t\tchildren = append(children, nil)`);
            bodyStatements.push(`\t}`);
          }
        }
      }
    }

    bodyStatements.push("\ttotalWidth := 0");
    bodyStatements.push("\tfor _, c := range children {");
    bodyStatements.push("\t\tif c != nil {");
    bodyStatements.push("\t\t\ttotalWidth += c.Width");
    bodyStatements.push("\t\t}");
    bodyStatements.push("\t}");
    bodyStatements.push(`\tparentGreen := NewSyntaxGreenNode(NodeType${elName}, NodeStructureNode, children, 0, totalWidth)`);
    bodyStatements.push(`\treturn New${elName}Node(parentGreen, nil, 0)`);

    factoryMethods.push(`func (SyntaxFactoryType) ${elName}(${sigStr}) *${elName}Node {
${bodyStatements.join("\n")}
}`);
  }

  return `type SyntaxFactoryType struct{}

var SyntaxFactory = SyntaxFactoryType{}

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
    visitorMethods.push(`func (v *SyntaxVisitor) Visit${elName}(node *${elName}Node) {
	v.VisitDefault(&node.SyntaxRedNode)
}`);
    rewriterMethods.push(`func (r *SyntaxRewriter) Visit${elName}(node *${elName}Node) *SyntaxRedNode {
	return r.VisitDefault(&node.SyntaxRedNode)
}`);
  }

  // GetNodeType is package-level in Go, so rootName only survives in the
  // C#-shaped call site below as documentation of the owning parser.
  return `type SyntaxVisitor struct{}

func (v *SyntaxVisitor) Visit(node *RedNode) {
	if node != nil {
		NewSyntaxRedNode(node).Accept(v)
	}
}

func (v *SyntaxVisitor) VisitDefault(node *SyntaxRedNode) {
	for _, child := range node.Children() {
		v.Visit(child)
	}
}

${visitorMethods.join("\n\n")}

type SyntaxRewriter struct{}

func (r *SyntaxRewriter) Visit(node *RedNode) *SyntaxRedNode {
	if node != nil {
		return NewSyntaxRedNode(node).AcceptRewriter(r)
	}
	return nil
}

func (r *SyntaxRewriter) VisitDefault(node *SyntaxRedNode) *SyntaxRedNode {
	anyChanged := false
	newChildren := []*GreenNode{}

	if greenList, ok := node.Green.Value.([]*GreenNode); ok {
		redIndex := 0
		children := node.Children()
		for _, gChild := range greenList {
			if gChild == nil {
				newChildren = append(newChildren, nil)
			} else {
				var redChild *RedNode
				if redIndex < len(children) {
					redChild = children[redIndex]
				}
				rewrittenChild := r.Visit(redChild)
				// The C# compares references; the wrapper layer has no shared
				// identity, so an untouched child is one with the same green
				// node at the same offset.
				unchanged := rewrittenChild == nil && redChild == nil
				if !unchanged && rewrittenChild != nil && redChild != nil &&
					rewrittenChild.Green == redChild.Green && rewrittenChild.Offset == redChild.Offset {
					unchanged = true
				}
				if !unchanged {
					anyChanged = true
				}
				var rewrittenGreen *GreenNode
				if rewrittenChild != nil {
					rewrittenGreen = rewrittenChild.Green
				}
				newChildren = append(newChildren, rewrittenGreen)
				redIndex++
			}
		}
	}

	if anyChanged {
		totalWidth := 0
		for _, c := range newChildren {
			if c != nil {
				totalWidth += c.Width
			}
		}
		newGreen := NewSyntaxGreenNode(GetNodeType(node.Green), node.Green.Structure, newChildren, node.RuleId(), totalWidth)
		return NewSyntaxRedNode(newGreen.CreateRedNode(nil, 0))
	}
	return node
}

${rewriterMethods.join("\n\n")}`;
}

/**
 * Generates the strongly-typed AST node struct structures.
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
      const memberLines = enumValues.map(v => `\t${el.enumName}${v} ${el.enumName} = "${v}"`).join("\n");
      enumsCode += `type ${el.enumName} string\n`;
      if (memberLines) {
        enumsCode += `\nconst (\n${memberLines}\n)\n`;
      }
      enumsCode += `\n`;
    }
  }

  const visibleElements = elements.filter(el => !el.isHiddenElement);

  return `package ${packageName}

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
            const elNames = leafValue.filter((v: any) => v instanceof SyntaxElement).map((v: any) => sanitize(v.name) + "Node");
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
      propertiesStr = Array.from(childrenNodeTypes).map(childName => `func (n *${elName}Node) ${childName}() *${childName}Node {
	for _, child := range n.Children() {
		if child.TypeObject() == NodeType${childName} {
			return As${childName}Node(child)
		}
	}
	return nil
}

func (n *${elName}Node) All_${childName}() []*${childName}Node {
	result := []*${childName}Node{}
	for _, child := range n.Children() {
		if child.TypeObject() == NodeType${childName} {
			result = append(result, As${childName}Node(child))
		}
	}
	return result
}`).join("\n\n");
    }

    // Enum helper logic inside the class
    let enumHelperFields = "";
    let enumHelperMethods = "";
    if (el.isEnumTarget && el.enumName) {
       const enumValues = Array.from(new Set(
         collectEnumMembers(el).map(m => m.member).filter(m => m && m !== "_")
       ));
       const parseCases = enumValues.map(v => `\tcase strings.EqualFold(value, "${escapeString(v)}"):
		return ${el.enumName}${v}, true`).join("\n");
       const defaultInit = enumValues.length > 0
         ? `result = ${el.enumName}${enumValues[0]}`
         : `var zero ${el.enumName}
		result = zero`;
       enumHelperFields = `\tkindCache *${el.enumName}
`;
       enumHelperMethods = `
func parse${el.enumName}(value string) (${el.enumName}, bool) {
	switch {
${parseCases}
	}
	var zero ${el.enumName}
	return zero, false
}

func (n *${elName}Node) Kind() ${el.enumName} {
	if n.kindCache != nil {
		return *n.kindCache
	}
	val := n.Value()
	result, ok := parse${el.enumName}(val)
	if !ok {
		// Unmatched values fall back to default (the first member).
		${defaultInit}
	}
	n.kindCache = &result
	return result
}
`;
    }

    return `type ${elName}Node struct {
	SyntaxRedNode
${enumHelperFields}}

func New${elName}Node(green *GreenNode, parent *RedNode, offset int) *${elName}Node {
	return &${elName}Node{SyntaxRedNode: *NewSyntaxRedNode(NewRedNode(green, parent, offset))}
}

func As${elName}Node(red *RedNode) *${elName}Node {
	if red == nil {
		return nil
	}
	return &${elName}Node{SyntaxRedNode: *NewSyntaxRedNode(red)}
}
${propertiesStr}${enumHelperMethods}
func (n *${elName}Node) Accept(visitor *SyntaxVisitor) { visitor.Visit${elName}(n) }
func (n *${elName}Node) AcceptRewriter(rewriter *SyntaxRewriter) *SyntaxRedNode { return rewriter.Visit${elName}(n) }`;
  }).join("\n\n")}

${generateSyntaxFactory(visibleElements)}

${generateNodeVisitorAndRewriter(visibleElements, rootName)}
`;
}

/**
 * Generates the complete, self-contained Go code string.
 */
export function generateFullGo(rootElement: SyntaxElement, packageName: string = "syntaxengine", includeProfiler: boolean = false): string {
  const generator = new GoCodeGenerator(rootElement, packageName, includeProfiler);
  return generator.generate();
}
/**
 * Custom file export interface representing independent Go compiler files.
 */
export interface GeneratedFile {
  name: string;
  content: string;
}

/**
 * Removes the package clause and import block from generated code so it can be
 * appended to another file of the same package (Go has no namespace braces).
 */
function stripPackageAndImports(code: string): string {
  return code
    .replace(/^package [A-Za-z0-9_]+[ \t]*\r?\n/m, '')
    .replace(/^import \([\s\S]*?\n\)[ \t]*\r?\n/m, '')
    .trim();
}

/**
 * Imports a generated Go file needs, detected from package-qualified uses.
 */
function detectGoImports(code: string): string[] {
  const result: string[] = [];
  if (/\bmath\./.test(code)) result.push('math');
  if (/\bregexp\./.test(code)) result.push('regexp');
  if (/\bstrconv\./.test(code)) result.push('strconv');
  if (/\bstrings\./.test(code)) result.push('strings');
  if (/\bsync\./.test(code)) result.push('sync');
  return result;
}

function goImportBlock(imports: string[]): string {
  const unique = Array.from(new Set(imports)).sort();
  if (unique.length === 0) return '';
  return `import (\n${unique.map(i => `\t"${i}"`).join('\n')}\n)\n\n`;
}

/**
 * Generates custom separate file splits so that core classes can stay un-duplicated
 * and strongly-typed nodes can reside in their own folders or single consolidated file.
 */
export function generateModularGo(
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
    name: "syntaxengine_core.go",
    content: generateCoreGoCode(pkg, includeProfiler)
  });
  // 2. Parser specific file combined with strongly-typed AST nodes
  const parserCode = generateParserAndNodeGoCode(rootElement, pkg, includeProfiler);
  const astCode = generateStronglyTypedNodeClasses(rootElement, pkg);

  const parserBody = stripPackageAndImports(parserCode);
  const cleanNode = stripPackageAndImports(astCode);

  // Go has no namespace braces to splice before, so the AST classes simply
  // follow the parser; imports are recomputed for the combined body.
  const combinedBody = `${parserBody}

// #region Strongly Typed AST Classes
${cleanNode.trim()}
// #endregion
`;

  const combinedParserContent = `package ${pkg}

${goImportBlock(detectGoImports(combinedBody))}${combinedBody}`;

  files.push({
    name: `${rootName}_parser.go`,
    content: combinedParserContent
  });
  return files;
}
/**
 * Generates core classes independently definitions for modular use.
 * The profiler members are omitted unless includeProfiler is set: they are a
 * debugging aid with a per-element-parse cost in the hot path.
 */
export function generateCoreGoCode(packageName: string = "syntaxengine", includeProfiler: boolean = false): string {
  let template = goCoreTemplate;
  if (!includeProfiler) {
    template = template.replace(/[ \t]*\/\/ __PROFILER_START__[\s\S]*?\/\/ __PROFILER_END__\r?\n?/g, '');
  } else {
    // The markers are generation-only; never emit them.
    template = template.replace(/[ \t]*\/\/ __PROFILER_(START|END)__\r?\n?/g, '');
  }
  // __NAMESPACE_NAME__ only survives in the template's header comment; the
  // Go package clause is __PACKAGE_NAME__.
  return template.replace(/__PACKAGE_NAME__/g, packageName).replace(/__NAMESPACE_NAME__/g, packageName);
}

export class GoCodeGenerator extends BaseCodeGenerator {
  private packageName: string;
  private includeProfiler: boolean;

  constructor(rootElement: SyntaxElement, packageName: string = "syntaxengine", includeProfiler: boolean = false) {
    super(rootElement);
    this.packageName = packageName;
    this.includeProfiler = includeProfiler;
  }

  public generate(): string {
    const coreCode = generateCoreGoCode(this.packageName, this.includeProfiler);
    const parserCode = generateParserAndNodeGoCode(this.rootElement, this.packageName, this.includeProfiler);
    const astCode = generateStronglyTypedNodeClasses(this.rootElement, this.packageName);

    // Strip the package clause and imports from parserCode and astCode: the
    // core template already carries them at the top of the single file.
    const cleanParser = stripPackageAndImports(parserCode);

    const cleanNode = stripPackageAndImports(astCode);

    // Go has one package file header, so the generated sections are appended
    // after the core declarations instead of being wrapped in a namespace.
    return `${coreCode}

// #region Specific Grammar Parser and Red Nodes
${cleanParser}

${cleanNode}
// #endregion
`;
  }
}

/**
 * Generates the specific Parser and and supporting AST Node structure.
 */
export function generateParserAndNodeGoCode(rootElement: SyntaxElement, packageName: string = "syntaxengine", includeProfiler: boolean = false): string {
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
      ruleIdMappingEntries.push(`\t${uId}: ${rule.id}`);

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
        `{RuleId: ${rule.id}, Description: "${escapeString(d)}", ElementName: "${escapeString(el.name)}"}`
      );
      ruleExpectationEntries.push(`\t${uId}: {${templates.join(", ")}}`);
    });
  });

  const ruleNextSiblingsMapping = Array.from(nextSiblingsMap.entries()).map(([uId, sibSet]) => {
    const sortedSibIds = Array.from(sibSet);
    return `\t${uId}: {${sortedSibIds.join(', ')}}`;
  }).join(",\n") + (nextSiblingsMap.size > 0 ? "," : "");

  const ruleIsLoopList = Array.from(loopRulesSet).map(uId => `\t${uId}: {}`).join(",\n") + (loopRulesSet.size > 0 ? "," : "");

  const ruleIdMapping = ruleIdMappingEntries.join(",\n") + (ruleIdMappingEntries.length > 0 ? "," : "");
  const ruleExpectationsMapping = ruleExpectationEntries.join(",\n") + (ruleExpectationEntries.length > 0 ? "," : "");

  function getNodeTypeExpr(varName: string)
  {
    return `GetNodeType(${varName})`;
  }

  function getAddNodeIfValidCode(varName: string, listName: string = 'results'): string {
    return `if ${varName} != nil && ${getIsValidNodeGoExpr(varName)} {
	${listName} = append(${listName}, ${varName})
}`;
  }

  function getRemoveErrorsExpr(baseErrorsVar: string, countExpr?: string): string {
    const count = countExpr ?? `len(ctx.RecoveredErrors) - ${baseErrorsVar}`;
    return `ctx.RecoveredErrors = append(ctx.RecoveredErrors[:${baseErrorsVar}], ctx.RecoveredErrors[${baseErrorsVar}+(${count}):]...)`;
  }

  function getTryRecoverExpr(rule: any, expectedMsgExpr: string, startOffsetExpr: string = 'currentOffset'): string {
    const ruleId = rule.id;
    const uniqueId = rule.uniqueId ?? rule.id;
    return `if recovered, failRes := TryRecover(text, p, CreateTerminal, ${startOffsetExpr}, ${ruleId}, ${uniqueId}, ${getRecoveryErrorExpr(rule, expectedMsgExpr)}, &localMaxOffset, &results, lastStructuralResultsCount, &currentOffset, &panicked, hasCommitted || isRoot, ctx); !recovered {
	return failRes
}`;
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
        // The LiteralMatch path always goes through the DFA matcher, so a
        // simple case-insensitive pattern still needs a generated DFA method -
        // even though simple patterns are inlined elsewhere and skipped below.
        if (pattern.pattern instanceof RegExp && isSimpleCaseInsensitiveRegex(pattern.pattern)) {
          registerPattern(pattern.pattern, ruleId, type);
        } else {
          scanPattern(pattern.pattern, ruleId, type);
        }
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
  // Generate names and Go code for each unique pattern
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
    const dfaMethod = generateDFAGoMethod(name, match.regex, fallbackRuleId, primaryType);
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
        .map(l => `{Key: "${escapeString(l.text)}", Value: ${l.alternative}}`)
        .join(', ');
      const alwaysMask = data.always
        .filter(a => a < 64)
        .map(a => `uint64(1) << ${a}`)
        .join(' | ');
      keywordTrieFields.set(fieldName, `var ${fieldName} = BuildKeywordTrie(
	[]KeyValuePair[string, int]{${literals}},
	${alwaysMask || 'uint64(0)'},
	${data.hasWhitespaceLiteral ? 'true' : 'false'})`);
    }
    const maskVar = `keywordMask_${rule.id}`;
    const triviaArg = SyntaxElement.defaultLeadingTrivia ? 'DefaultTriviaCanMatchFunc()' : 'nil';
    return {
      maskVar,
      decl: `${maskVar} := uint64(math.MaxUint64)
	if !(${armedExpr}) {
		${maskVar} = KeywordCandidates(${fieldName}, text, currentOffset, ${triviaArg})
	}`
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
          .map(([s, e]) => (s === e ? `c == ${goFormatChar(s)}` : `(c >= ${goFormatChar(s)} && c <= ${goFormatChar(e)})`))
          .join(' || ');
        lines.push(`\tif ${cond} {
		return true
	}`);
      }
      for (const p of first.patterns) {
        if (p instanceof RegExp) {
          if (isSimpleCaseInsensitiveRegex(p)) {
            lines.push(`\tif MatchLiteral(text, offset, "${escapeString(p.source)}", ${runeLength(p.source)}, true) {
		return true
	}`);
          } else if (patternToDfaMethodName.has(`${p.source}///${p.flags}`)) {
            const fn = getOrCreateDfaMethod(p, 'Spec', 0);
            lines.push(`\tif _, ok := ${fn}(text, offset); ok {
		return true
	}`);
          } else {
            alwaysTrue = true;
          }
        } else if (typeof p === 'string') {
          lines.push(`\tif MatchLiteral(text, offset, "${escapeString(p)}", ${runeLength(p)}, false) {
		return true
	}`);
        } else {
          alwaysTrue = true;
        }
      }
    }
    const accessor = `var defaultTriviaCanMatch func(ITextDocument, int) bool

func DefaultTriviaCanMatchFunc() func(ITextDocument, int) bool {
	if defaultTriviaCanMatch == nil {
		defaultTriviaCanMatch = DefaultTriviaCanMatch
	}
	return defaultTriviaCanMatch
}`;
    if (alwaysTrue) {
      return `func DefaultTriviaCanMatch(text ITextDocument, offset int) bool { return true }

${accessor}`;
    }
    return `func DefaultTriviaCanMatch(text ITextDocument, offset int) bool {
	if offset >= text.Length() {
		return true
	}
	c := text.At(offset)
	_ = c
${lines.join('\n')}
	return false
}

${accessor}`;
  }
  // Core & custom nodes elements list mapping to Go NodeType enum
  const visibleParserElements = elements.filter(el => !el.isHiddenElement);
  const customNodeTypes = Array.from(new Set(visibleParserElements.map(el => sanitize(el.name))));
  // Generate switch cases for RedNode mapping
  const factoryCases = visibleParserElements.map(el => {
    const elName = sanitize(el.name);
    return `\tcase NodeType${elName}:
		return New${elName}Node(green, parent, offset).RedNode`;
  }).join("\n");

  // Generate rule-flattened parser methods for each element
  const parserMethods = elements.map(el => {
    const elName = sanitize(el.name);
    const childElements = new Set<string>();

    // Flatten rules inside sequence into linear Go code
    const ruleBlocks = el.rules.map((rule, ruleIndex) => {
      const ruleId = rule.id;
      const uniqueId = rule.uniqueId ?? rule.id;
      
      const structUpdate = ``;
      const startOffsetForFailure = `currentOffset`;
      if (rule.type === 'literal') {
        const esc = escapeString(rule.value);
        if (rule.value.length === 1) {
          const charLit = goRuneLiteral(rule.value);
          return `
	${getRuleComment(rule)}
	if ok, failRes_${ruleId} := MatchAndAddCharacter(text, p, CreateTerminal, ${ruleId}, ${uniqueId}, ${charLit}, "${esc}", false, &currentOffset, &hasCommitted, &localMaxOffset, &results, lastStructuralResultsCount, &panicked, isRoot, ctx, ${getRecoveryErrorExpr(rule, `"Expected literal: ${esc}"`)}); !ok {
		return failRes_${ruleId}
	}`;
        } else {
          return `
	${getRuleComment(rule)}
	if ok, failRes_${ruleId} := MatchAndAddLiteral(text, p, CreateTerminal, ${ruleId}, ${uniqueId}, "${esc}", ${runeLength(rule.value)}, false, &currentOffset, &hasCommitted, &localMaxOffset, &results, lastStructuralResultsCount, &panicked, isRoot, ctx, ${getRecoveryErrorExpr(rule, `"Expected literal: ${esc}"`)}); !ok {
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
	if ok, failRes_${ruleId} := MatchAndAddDfaStrict(text, p, CreateTerminal, ${ruleId}, ${uniqueId}, ${dfaId}, ${dfaMethodName}, "${targetLiteral}", false, &currentOffset, &hasCommitted, &localMaxOffset, &results, lastStructuralResultsCount, &panicked, isRoot, ctx, ${getRecoveryErrorExpr(rule, `"Expected strict literal: \\"${targetLiteral}\\""`)}); !ok {
		return failRes_${ruleId}
	}`;
      }
      if (rule.type === 'caseInsensitiveLiteralMatch') {
        const dfaMethodName = getOrCreateDfaMethod(rule.value.pattern, 'Rule', ruleId);
        const targetLiteral = escapeString(rule.value.literal);
        const dfaId = getDfaId(rule.value.pattern);
        return `
	${getRuleComment(rule)}
	if ok, failRes_${ruleId} := MatchAndAddDfaStrict(text, p, CreateTerminal, ${ruleId}, ${uniqueId}, ${dfaId}, ${dfaMethodName}, "${targetLiteral}", true, &currentOffset, &hasCommitted, &localMaxOffset, &results, lastStructuralResultsCount, &panicked, isRoot, ctx, ${getRecoveryErrorExpr(rule, `"Expected case-insensitive strict literal : \\"${targetLiteral}\\""`)}); !ok {
		return failRes_${ruleId}
	}`;
      }
      if (rule.type === 'caseInsensitiveLiteral') {
        const esc = escapeString(rule.value.source);
        if (rule.value.source.length === 1) {
          const charLit = goRuneLiteral(rule.value.source);
          return `
	${getRuleComment(rule)}
	if ok, failRes_${ruleId} := MatchAndAddCharacter(text, p, CreateTerminal, ${ruleId}, ${uniqueId}, ${charLit}, "${esc}", true, &currentOffset, &hasCommitted, &localMaxOffset, &results, lastStructuralResultsCount, &panicked, isRoot, ctx, ${getRecoveryErrorExpr(rule, `"Expected case-insensitive literal: ${esc}"`)}); !ok {
		return failRes_${ruleId}
	}`;
        } else {
          return `
	${getRuleComment(rule)}
	if ok, failRes_${ruleId} := MatchAndAddLiteral(text, p, CreateTerminal, ${ruleId}, ${uniqueId}, "${esc}", ${runeLength(rule.value.source)}, true, &currentOffset, &hasCommitted, &localMaxOffset, &results, lastStructuralResultsCount, &panicked, isRoot, ctx, ${getRecoveryErrorExpr(rule, `"Expected case-insensitive literal: ${esc}"`)}); !ok {
		return failRes_${ruleId}
	}`;
        }
      }
      if (rule.type === 'regex') {
        const dfaMethodName = getOrCreateDfaMethod(rule.value, 'Rule', ruleId);
        const dfaId = getDfaId(rule.value);
        return `
	${getRuleComment(rule)}
	if ok, failRes_${ruleId} := MatchAndAddDfa(text, p, CreateTerminal, ${ruleId}, ${uniqueId}, ${dfaId}, NodeStructureToken, ${dfaMethodName}, &currentOffset, &hasCommitted, &localMaxOffset, &results, lastStructuralResultsCount, &panicked, isRoot, ctx, ${getRecoveryErrorExpr(rule, `"Expected match for pattern"`)}); !ok {
		return failRes_${ruleId}
	}`;
      }
      if (rule.type === 'element') {
        const subName = sanitize(rule.value.name);
        childElements.add(subName);
        return `
	${getRuleComment(rule)}
	if ok, failRes_${ruleId} := ParseAndAddElement(text, p, CreateTerminal, ${ruleId}, ${uniqueId}, p.Parse${subName}, memo, &currentOffset, &hasCommitted, &localMaxOffset, &results, lastStructuralResultsCount, &panicked, isRoot, ctx, ${getRecoveryErrorExpr(rule, `"Expected sub-element ${rule.value.name}"`)}); !ok {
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
		if !choiceMatched_${ruleId}${keywordDispatch ? ` && (${keywordDispatch.maskVar} & (uint64(1) << ${altIdx})) != 0` : ''} {
			${spec.code.trim()}
			if ${spec.matchedName} {
				branchErrorsCount_${sId} := len(ctx.RecoveredErrors) - ${baseErrorsVar}
				if branchErrorsCount_${sId} == 0 {
					${getAddNodeIfValidCode(spec.parsedNodeName)}
					currentOffset = ${spec.newOffsetName}
					hasCommitted = true
					choiceMatched_${ruleId} = true
				} else {
					if backupNode_${ruleId} == nil {
						backupNode_${ruleId} = ${spec.parsedNodeName}
						backupOffset_${ruleId} = ${spec.newOffsetName}
						backupErrors_${ruleId} = append([]*ParseError{}, ctx.RecoveredErrors[${baseErrorsVar}:${baseErrorsVar}+branchErrorsCount_${sId}]...)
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
		startOffset_${ruleId} := currentOffset
		_ = startOffset_${ruleId}
		choiceMatched_${ruleId} := false
		${baseErrorsVar} := len(ctx.RecoveredErrors)
		${keywordDispatch ? keywordDispatch.decl : ''}
		var backupNode_${ruleId} *GreenNode
		backupOffset_${ruleId} := -1
		var backupErrors_${ruleId} []*ParseError
${choiceChecks.join("\n")}
		if !choiceMatched_${ruleId} && backupNode_${ruleId} != nil {
			${getAddNodeIfValidCode(`backupNode_${ruleId}`)}
			currentOffset = backupOffset_${ruleId}
			hasCommitted = true
			ctx.RecoveredErrors = append(ctx.RecoveredErrors, backupErrors_${ruleId}...)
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
		startOffset_${ruleId} := currentOffset
		${escErrorsVar} := len(ctx.RecoveredErrors)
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
				${escErrorsVar}_branch := len(ctx.RecoveredErrors)
				savedOffset_${sId} := currentOffset
				${spec.code.trim()}
				isBranchMatched_${sId} := false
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

				if isBranchMatched_${sId} {
					continue
				}
			}
			`);
          });

          const requiredChecks: string[] = [];
          if (rule.requiredIndices && rule.requiredIndices.size > 0) {
            rule.requiredIndices.forEach(idx => {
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
			allRequiredMatched_${ruleId} := true
			missingLabel_${ruleId} := ""
			${requiredChecks.join('\n')}
			if !allRequiredMatched_${ruleId} {
				results = results[:initialResultsCount_${ruleId}]
				currentOffset = startOffset_${ruleId}
				${getTryRecoverExpr(rule, `"Missing required element in unordered list: " + missingLabel_${ruleId}`, `startOffset_${ruleId}`)}
			}
	` : '';

          return `
	${getRuleComment(rule)}
	if !panicked {
		startOffset_${ruleId} := currentOffset
		_ = startOffset_${ruleId}
		initialResultsCount_${ruleId} := len(results)
		_ = initialResultsCount_${ruleId}
		matchedItems_${ruleId} := make([]bool, ${patterns.length})
		matchedValidationVar_${ruleId} := true
		
		for matchedValidationVar_${ruleId} && currentOffset < text.Length() {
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
				if ${keywordDispatch ? `(${keywordDispatch.maskVar} & (uint64(1) << ${idx})) != 0` : 'true'} {
					beforeBranchOffset := currentOffset
					${escErrorsVar}_branch := len(ctx.RecoveredErrors)
					${spec.code.trim()}
					if ${spec.matchedName} && ${spec.newOffsetName} > beforeBranchOffset {
						matchedBranch = true
						matchedNode = ${spec.parsedNodeName}
						branchNewOffset = ${spec.newOffsetName}
					} else {
						${getRemoveErrorsExpr(`${escErrorsVar}_branch`)}
					}
					if matchedBranch {
						return
					}
				}
			`);
          });

          return `
	${getRuleComment(rule)}
	if !panicked {
		startOffset_${ruleId} := currentOffset
		_ = startOffset_${ruleId}
		startLoopOffset := currentOffset
		loopResults := make([]*GreenNode, 0, 8)
		for currentOffset < text.Length() {
			matchedBranch := false
			var matchedNode *GreenNode
			branchNewOffset := currentOffset
			${keywordDispatch ? keywordDispatch.decl : ''}

			func() {
				${branchChecks.join("\n").trim()}
			}()

			if matchedBranch {
				loopResults = append(loopResults, matchedNode)
				currentOffset = branchNewOffset
			} else {
				break
			}
		}
		if len(loopResults) > 0 {
			results = append(results, NewSyntaxGreenNode(NodeTypeNone, NodeStructureZeroOrMore, loopResults, ruleId, currentOffset-startLoopOffset))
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
		startOffset_${ruleId} := currentOffset
		_ = startOffset_${ruleId}
		startLoopOffset := currentOffset
		loopResults := make([]*GreenNode, 0, 8)
		for currentOffset < text.Length() {
			beforeIterOffset := currentOffset
			${escErrorsVar} := len(ctx.RecoveredErrors)
			${spec.code.trim()}
			if ${spec.matchedName} && ${spec.newOffsetName} > beforeIterOffset {
				loopResults = append(loopResults, ${spec.parsedNodeName})
				currentOffset = ${spec.newOffsetName}
			} else {
				${getRemoveErrorsExpr(escErrorsVar)}
				break
			}
		}
		if len(loopResults) > 0 {
			results = append(results, NewSyntaxGreenNode(NodeTypeNone, NodeStructureZeroOrMore, loopResults, ruleId, currentOffset-startLoopOffset))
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
				if ${keywordDispatch ? `(${keywordDispatch.maskVar} & (uint64(1) << ${idx})) != 0` : 'true'} {
					beforeBranchOffset := currentOffset
					${escErrorsVar}_branch := len(ctx.RecoveredErrors)
					${spec.code.trim()}
					if ${spec.matchedName} && ${spec.newOffsetName} > beforeBranchOffset {
						matchedBranch = true
						matchedNode = ${spec.parsedNodeName}
						branchNewOffset = ${spec.newOffsetName}
					} else {
						${getRemoveErrorsExpr(`${escErrorsVar}_branch`)}
					}
					if matchedBranch {
						return
					}
				}
			`);
          });

          return `
	${getRuleComment(rule)}
	if !panicked {
		startOffset_${ruleId} := currentOffset
		_ = startOffset_${ruleId}
		startLoopOffset := currentOffset
		loopResults := make([]*GreenNode, 0, 8)
		for currentOffset < text.Length() {
			matchedBranch := false
			var matchedNode *GreenNode
			branchNewOffset := currentOffset
			${keywordDispatch ? keywordDispatch.decl : ''}

			func() {
				${branchChecks.join("\n").trim()}
			}()

			if matchedBranch {
				loopResults = append(loopResults, matchedNode)
				currentOffset = branchNewOffset
			} else {
				break
			}
		}
		if len(loopResults) > 0 {
			results = append(results, NewSyntaxGreenNode(NodeTypeNone, NodeStructureOneOrMore, loopResults, ruleId, currentOffset-startLoopOffset))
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
		startOffset_${ruleId} := currentOffset
		_ = startOffset_${ruleId}
		startLoopOffset := currentOffset
		loopResults := make([]*GreenNode, 0, 8)
		for currentOffset < text.Length() {
			beforeIterOffset := currentOffset
			${escErrorsVar} := len(ctx.RecoveredErrors)
			${spec.code.trim()}
			if ${spec.matchedName} && ${spec.newOffsetName} > beforeIterOffset {
				loopResults = append(loopResults, ${spec.parsedNodeName})
				currentOffset = ${spec.newOffsetName}
			} else {
				${getRemoveErrorsExpr(escErrorsVar)}
				break
			}
		}
		if len(loopResults) > 0 {
			results = append(results, NewSyntaxGreenNode(NodeTypeNone, NodeStructureOneOrMore, loopResults, ruleId, currentOffset-startLoopOffset))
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
          seqCode = `seqMatched_${ruleId} := true\n`;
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
		skipRes_${ruleId} := p.Parse${triviaName}(text, scanOffset_${ruleId}, memo, ctx)
		if skipRes_${ruleId}.Success {
			scanOffset_${ruleId} = skipRes_${ruleId}.NewOffset
		}`;
        } else if (SyntaxElement.defaultLeadingTrivia instanceof RegExp) {
          const dfaName = getOrCreateDfaMethod(SyntaxElement.defaultLeadingTrivia, 'Spec', ruleId);
          triviaSkipCode = `
		if matchedVal_${ruleId}, ok := ${dfaName}(text, scanOffset_${ruleId}); ok {
			scanOffset_${ruleId} += len([]rune(matchedVal_${ruleId}))
		}`;
        } else if (typeof SyntaxElement.defaultLeadingTrivia === 'string') {
          const escTrivia = escapeString(SyntaxElement.defaultLeadingTrivia);
          triviaSkipCode = `
		if MatchLiteral(text, scanOffset_${ruleId}, "${escTrivia}", ${runeLength(SyntaxElement.defaultLeadingTrivia)}) {
			scanOffset_${ruleId} += ${runeLength(SyntaxElement.defaultLeadingTrivia)}
		}`;
        }

        return `
	${getRuleComment(rule)}
	if !panicked {
		${escErrorsVar} := len(ctx.RecoveredErrors)
		backupOffset_${ruleId} := currentOffset
		scanOffset_${ruleId} := currentOffset
		// ----- SKIP TRIVIA START -----
		${triviaSkipCode.trim()}
		// ----- SKIP TRIVIA END -----
		currentOffset = scanOffset_${ruleId}
		${seqCode.trim()}
		currentOffset = backupOffset_${ruleId}
		if ${finalMatchCheck} {
			${getRemoveErrorsExpr(escErrorsVar)}
			return &ParseResult{
				Success: false,
				Error: "${escapeString(`Forbidden pattern${Array.isArray(rule.value) ? ' sequence' : ''} matched: ${(Array.isArray(rule.value) ? rule.value : [rule.value]).map((p: any) => SyntaxElement.getPatternDescription(p)).join(' ')}`)}",
				NewOffset: backupOffset_${ruleId},
				DependencyLimit: localMaxOffset,
				RuleId: ruleId,
			}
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
          seqCode = `seqMatched_${ruleId} := true\n`;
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
		skipRes_${ruleId} := p.Parse${triviaName}(text, scanOffset_${ruleId}, memo, ctx)
		if skipRes_${ruleId}.Success {
			scanOffset_${ruleId} = skipRes_${ruleId}.NewOffset
		}`;
        } else if (SyntaxElement.defaultLeadingTrivia instanceof RegExp) {
          const dfaName = getOrCreateDfaMethod(SyntaxElement.defaultLeadingTrivia, 'Spec', ruleId);
          triviaSkipCode = `
		if matchedVal_${ruleId}, ok := ${dfaName}(text, scanOffset_${ruleId}); ok {
			scanOffset_${ruleId} += len([]rune(matchedVal_${ruleId}))
		}`;
        } else if (typeof SyntaxElement.defaultLeadingTrivia === 'string') {
          const escTrivia = escapeString(SyntaxElement.defaultLeadingTrivia);
          triviaSkipCode = `
		litTrivia_${ruleId} := "${escTrivia}"
		if MatchLiteral(text, scanOffset_${ruleId}, litTrivia_${ruleId}, ${runeLength(SyntaxElement.defaultLeadingTrivia)}) {
			scanOffset_${ruleId} += ${runeLength(SyntaxElement.defaultLeadingTrivia)}
		}`;
        }

        return `
	${getRuleComment(rule)}
	if !panicked {
		${escErrorsVar} := len(ctx.RecoveredErrors)
		backupOffset_${ruleId} := currentOffset
		scanOffset_${ruleId} := currentOffset
		// ----- SKIP TRIVIA START -----
		${triviaSkipCode.trim()}
		// ----- SKIP TRIVIA END -----
		currentOffset = scanOffset_${ruleId}
		${seqCode.trim()}
		currentOffset = backupOffset_${ruleId}
		if !${finalMatchCheck} {
			${getRemoveErrorsExpr(escErrorsVar)}
			${getTryRecoverExpr(rule, `"${escapeString(`Assertion${Array.isArray(rule.value) ? ' sequence' : ''} failed: expected ${(Array.isArray(rule.value) ? rule.value : [rule.value]).map((p: any) => SyntaxElement.getPatternDescription(p)).join(' ')}`)}"`)}
		} else {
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
	if !panicked {
		startOffset_${ruleId} := currentOffset
		listResults := make([]*GreenNode, 0, 8)
		
		${escErrorsVar}_first := len(ctx.RecoveredErrors)
		${specItem1.code.trim()}
		if ${specItem1.matchedName} {
			${getAddNodeIfValidCode(specItem1.parsedNodeName, 'listResults')}
			currentOffset = ${specItem1.newOffsetName}
			${structUpdate}

			for currentOffset < text.Length() {
				beforeSepOffset := currentOffset
				_ = beforeSepOffset
				${escErrorsVar}_sep := len(ctx.RecoveredErrors)

				${specSep.code.trim()}
				if ${specSep.matchedName} {
					postSepOffset := ${specSep.newOffsetName}
					${escErrorsVar}_item := len(ctx.RecoveredErrors)
					_ = ${escErrorsVar}_item

					orig_currentOffset := currentOffset
					currentOffset = postSepOffset
					${specItem2.code.trim()}
					currentOffset = orig_currentOffset

					if ${specItem2.matchedName} {
						${getAddNodeIfValidCode(specSep.parsedNodeName, 'listResults')}
						${getAddNodeIfValidCode(specItem2.parsedNodeName, 'listResults')}
						currentOffset = ${specItem2.newOffsetName}
					} else {
						${getRemoveErrorsExpr(`${escErrorsVar}_sep`)}
						break
					}
				} else {
					${getRemoveErrorsExpr(`${escErrorsVar}_sep`)}
					break
				}
			}

			if len(listResults) > 0 {
				results = append(results, NewSyntaxGreenNode(NodeTypeNone, NodeStructureZeroOrMore, listResults, ruleId, currentOffset-startOffset_${ruleId}))
			}
		} else {
			${getRemoveErrorsExpr(`${escErrorsVar}_first`)}
			${getTryRecoverExpr(rule, sepRecoverMsg)}
		}
	}`;
      }
      if (rule.type === 'eof') {
         return `
	${getRuleComment(rule)}
	if !panicked {
		startOffset_${ruleId} := currentOffset
		_ = startOffset_${ruleId}
		localMaxOffset = max(localMaxOffset, currentOffset+1)
		if currentOffset == text.Length() {
			results = append(results, NewSyntaxGreenNode(NodeTypeNone, NodeStructureEof, nil, ruleId, 0))
		} else {
			${getTryRecoverExpr(rule, `"Expected EOF"`)}
		}
	}`;
      }
      return "\t// Unsupported rule type";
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
        forceOpen = `savedForce_${uniqueId} := ctx.ForceRecover
			ctx.ForceRecover = false`;
        forceClose = `ctx.ForceRecover = savedForce_${uniqueId}`;
      } else if (rule.type === 'oneOrMore') {
        forceOpen = `savedForce_${uniqueId} := ctx.ForceRecover
			forceIteration_${uniqueId} := 0`;
        forceClose = `ctx.ForceRecover = savedForce_${uniqueId}`;
        inner = codeBlock.replace(
          /for currentOffset < text\.Length\(\)\s*\{/,
          (m) => `${m}\n				ctx.ForceRecover = forceIteration_${uniqueId} == 0 && savedForce_${uniqueId}\n				forceIteration_${uniqueId}++`
        );
      }

      // C# try/finally becomes an immediately-invoked closure: an early
      // return inside it still restores the rule stack and ForceRecover.
      return `
	{
		prevForceRecover_${uniqueId} := ctx.ForceRecover
		ctx.ForceRecover = prevForceRecover_${uniqueId} || hasCommitted
		ctx.ActiveRuleStack = append(ctx.ActiveRuleStack, ${uniqueId})
		ruleResult_${uniqueId} := func() *ParseResult {
			${forceOpen}
			${inner}
			${forceClose}
			return nil
		}()
		ctx.ActiveRuleStack = ctx.ActiveRuleStack[:len(ctx.ActiveRuleStack)-1]
		ctx.ForceRecover = prevForceRecover_${uniqueId}
		if ruleResult_${uniqueId} != nil {
			return ruleResult_${uniqueId}
		}
	}`;
    }).join("\n");
    const instantiator = `NewSyntaxGreenNode(NodeType${elName}, NodeStructureNode, results, ruleId, currentOffset-offset)`;
    // With the profiler disabled the wrapper disappears entirely: Parse${elName}
    // *is* the core method, so the hot path pays neither the call nor the branch.
    const methodOpener = includeProfiler
      ? `func (p *${rootName}Parser) Parse${elName}(text ITextDocument, offset int, memo *SpatialCSTIndex, ctx *ParserContext) *ParseResult {
	// Cooperative cancellation: one token read per element attempt.
	ctx.CheckCancellation(offset)
	// Profiling lives in a thin wrapper so the parse path stays unindented
	// and unchanged; the extra call is negligible next to an element parse.
	if !ctx.Profile {
		return p.Parse${elName}Core(text, offset, memo, ctx)
	}
	profilerNode := ctx.BeginProfile("${elName}", offset)
	defer ctx.EndProfile(profilerNode)
	return p.Parse${elName}Core(text, offset, memo, ctx)
}

func (p *${rootName}Parser) Parse${elName}Core(text ITextDocument, offset int, memo *SpatialCSTIndex, ctx *ParserContext) *ParseResult {
	ruleId := ${el.id}`
      : `func (p *${rootName}Parser) Parse${elName}(text ITextDocument, offset int, memo *SpatialCSTIndex, ctx *ParserContext) *ParseResult {
	// Cooperative cancellation: one token read per element attempt.
	ctx.CheckCancellation(offset)
	ruleId := ${el.id}`;
    return `${methodOpener}
	if cached, ok := memo.TryGet(ruleId, offset); ok {
		if cached != nil {
			if cached.RecoveredErrors != nil {
				// Mirror the TS engine: the cached errors were already added
				// to ctx by the original parse, so re-adding them blindly
				// duplicates every recovered error on a memo hit.
				for _, err := range cached.RecoveredErrors {
					alreadyKnown := false
					for _, existing := range ctx.RecoveredErrors {
						if existing.Offset == err.Offset && existing.Message == err.Message {
							alreadyKnown = true
							break
						}
					}
					if !alreadyKnown {
						ctx.RecoveredErrors = append(ctx.RecoveredErrors, err)
					}
				}
			}${includeProfiler ? `
			if ctx.Profile {
				ctx.ProfileStack[len(ctx.ProfileStack)-1].CacheHit = true
			}` : ''}
			return cached
		}
	}
	currentOffset := offset
	localMaxOffset := offset
	results := make([]*GreenNode, 0, ${el.rules.length})
	panicked := false
	hasCommitted := false
	initialErrorsLength := len(ctx.RecoveredErrors)
	isRoot := ${el === rootElement ? "true" : "false"}
	_ = panicked
	_ = hasCommitted
	_ = isRoot
	
	lastStructuralOffset := offset
	lastStructuralResultsCount := 0
	_ = lastStructuralOffset
	_ = lastStructuralResultsCount
${ruleBlocks}
	var recoveredErrors []*ParseError
	if len(ctx.RecoveredErrors) > initialErrorsLength {
		recoveredErrors = append([]*ParseError{}, ctx.RecoveredErrors[initialErrorsLength:]...)
	}
	nextRes := &ParseResult{
		Success: true,
		Node: ${instantiator},
		NewOffset: currentOffset,
		DependencyLimit: localMaxOffset,
		RuleId: ruleId,
		RecoveredErrors: recoveredErrors,
	}
	memo.Set(ruleId, offset, nextRes)
	return nextRes
}`;
  }).join("\n\n");
  const combinedRegexes = Array.from(new Set([...regexFields, ...speculativeRegexes]));

  const ruleCasesList = elements.map(el => {
    const elName = sanitize(el.name);
    return `\tcase ElementCaseBase + ${el.id}: return p.Parse${elName}(text, offset, memo, ctx)`;
  });
  const elementRuleIdsMapping = elements.map(el => `\tNodeType${sanitize(el.name)}: ${el.id}`).join(",\n") + (elements.length > 0 ? "," : "");
  const seenRuleCaseIds = new Set<number>();
  for (const rule of rules) {
    if (seenRuleCaseIds.has(rule.id)) continue;
    seenRuleCaseIds.add(rule.id);
    if (rule.type === 'element' && rule.value instanceof SyntaxElement) {
      ruleCasesList.push(`\tcase ${rule.id}: return p.Parse${sanitize(rule.value.name)}(text, offset, memo, ctx)`);
    } else if (rule.type === 'literal') {
      const lit = escapeString(rule.value);
      ruleCasesList.push(`\tcase ${rule.id}:
		if MatchLiteral(text, offset, "${lit}", ${runeLength(rule.value)}, false) {
			return &ParseResult{Success: true, NewOffset: offset + ${runeLength(rule.value)}}
		}
		return nil`);
    } else if (rule.type === 'caseInsensitiveLiteral') {
      const lit = escapeString(rule.value.source);
      ruleCasesList.push(`\tcase ${rule.id}:
		if MatchLiteral(text, offset, "${lit}", ${runeLength(rule.value.source)}, true) {
			return &ParseResult{Success: true, NewOffset: offset + ${runeLength(rule.value.source)}}
		}
		return nil`);
    } else if (rule.type === 'regex') {
      const dfaMethodName = getOrCreateDfaMethod(rule.value, 'Rule', rule.id);
      ruleCasesList.push(`\tcase ${rule.id}:
		if mval_${rule.id}, ok := ${dfaMethodName}(text, offset); ok {
			return &ParseResult{Success: true, NewOffset: offset + len([]rune(mval_${rule.id}))}
		}
		return nil`);
    } else if (rule.type === 'eof') {
      ruleCasesList.push(`\tcase ${rule.id}:
		if offset == text.Length() {
			return &ParseResult{Success: true, NewOffset: offset}
		}
		return nil`);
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
          ruleCasesList.push(`\tcase ${rule.id}:
		{
			${resVar} := p.Parse${sanitize(uniqueItems[0].name)}(text, offset, memo, ctx)
			if ${resVar} != nil && ${resVar}.Success${progressCheck(resVar)} {
				return ${resVar}
			}
			return nil
		}`);
        } else {
          ruleCasesList.push(`\tcase ${rule.id}: return p.Parse${sanitize(uniqueItems[0].name)}(text, offset, memo, ctx)`);
        }
      } else if (uniqueItems.length > 1) {
        const attempts = uniqueItems.map(item =>
          `\t\t\tres_${rule.id} = p.Parse${sanitize(item.name)}(text, offset, memo, ctx)
			if res_${rule.id} != nil && res_${rule.id}.Success${progressCheck(`res_${rule.id}`)} {
				return res_${rule.id}
			}`
        ).join("\n");
        ruleCasesList.push(`\tcase ${rule.id}:
		{
			var res_${rule.id} *ParseResult
${attempts}
			return nil
		}`);
      }
    }
  }
  const ruleCases = ruleCasesList.join("\n");

  const acceptCases = visibleParserElements.map(el => {
    const elName = sanitize(el.name);
    return `\tcase NodeType${elName}:
		visitor.Visit${elName}(As${elName}Node(n.RedNode))`;
  }).join("\n");
  const acceptRewriterCases = visibleParserElements.map(el => {
    const elName = sanitize(el.name);
    return `\tcase NodeType${elName}:
		return rewriter.Visit${elName}(As${elName}Node(n.RedNode))`;
  }).join("\n");

  const greenNodeCreateCode = `func NewSyntaxGreenNode(nodeType NodeType, structure NodeStructure, value any, ruleId int, width int) *GreenNode {
	key := NewGreenNodeKey(nodeType, structure, width, value)
	hash := key.GetHashCode()
	greenNodeCacheMu.Lock()
	for _, cached := range greenNodeCache[hash] {
		cachedKey := NewGreenNodeKey(cached.Type, cached.Structure, cached.Width, cached.Value)
		if cachedKey.Equals(key) {
			greenNodeCacheMu.Unlock()
			return &cached.GreenNode
		}
	}
	newNode := newSyntaxGreenNodeUncached(nodeType, structure, value, ruleId, width)
	greenNodeCache[hash] = append(greenNodeCache[hash], newNode)
	addedSincePrune++
	if addedSincePrune > 5000 {
		pruneGreenNodeCache()
		addedSincePrune = 0
	}
	greenNodeCacheMu.Unlock()
	return &newNode.GreenNode
}

func newSyntaxGreenNodeUncached(nodeType NodeType, structure NodeStructure, value any, ruleId int, width int) *SyntaxGreenNode {
	n := &SyntaxGreenNode{GreenNodeGeneric: *NewGreenNodeGeneric(value, ruleId, width, nodeType, structure)}
	n.createWith = func(structure NodeStructure, value any, width int) *GreenNode {
		return NewSyntaxGreenNode(nodeType, structure, value, ruleId, width)
	}
	n.createRedNode = func(parent *RedNode, offset int) *RedNode {
		return CreateRedNodeForNodeType(nodeType, &n.GreenNode, parent, offset)
	}
	return n
}`;

  const greenNodeCacheCode = `// The C# template keeps a [ThreadStatic] cache of weak references; Go has
// neither thread-static storage nor weak references, so one mutex-guarded map
// is pruned wholesale every 5000 insertions instead.
var greenNodeCacheMu sync.Mutex
var greenNodeCache = map[int][]*SyntaxGreenNode{}
var addedSincePrune int

func pruneGreenNodeCache() {
	greenNodeCache = map[int][]*SyntaxGreenNode{}
}`;

  const fromPrimitiveFunctions = `func FromLiteral(text string, ruleId int) *GreenNode {
	return NewSyntaxGreenNode(NodeTypeNone, NodeStructureLiteral, text, ruleId, len([]rune(text)))
}

func FromText(text string, ruleId int) *GreenNode {
	return NewSyntaxGreenNode(NodeTypeNone, NodeStructureToken, text, ruleId, len([]rune(text)))
}

func FromInteger(value int, ruleId int) *GreenNode {
	text := strconv.Itoa(value)
	return NewSyntaxGreenNode(NodeTypeNone, NodeStructureToken, text, ruleId, len([]rune(text)))
}

func FromFloat(value float32, ruleId int) *GreenNode {
	text := strconv.FormatFloat(float64(value), 'g', -1, 32)
	return NewSyntaxGreenNode(NodeTypeNone, NodeStructureToken, text, ruleId, len([]rune(text)))
}

func FromByte(value byte, ruleId int) *GreenNode {
	text := strconv.FormatUint(uint64(value), 10)
	return NewSyntaxGreenNode(NodeTypeNone, NodeStructureToken, text, ruleId, len([]rune(text)))
}

func FromSByte(value int8, ruleId int) *GreenNode {
	text := strconv.FormatInt(int64(value), 10)
	return NewSyntaxGreenNode(NodeTypeNone, NodeStructureToken, text, ruleId, len([]rune(text)))
}

func FromInt16(value int16, ruleId int) *GreenNode {
	text := strconv.FormatInt(int64(value), 10)
	return NewSyntaxGreenNode(NodeTypeNone, NodeStructureToken, text, ruleId, len([]rune(text)))
}

func FromUInt16(value uint16, ruleId int) *GreenNode {
	text := strconv.FormatUint(uint64(value), 10)
	return NewSyntaxGreenNode(NodeTypeNone, NodeStructureToken, text, ruleId, len([]rune(text)))
}

func FromInt32(value int, ruleId int) *GreenNode {
	text := strconv.Itoa(value)
	return NewSyntaxGreenNode(NodeTypeNone, NodeStructureToken, text, ruleId, len([]rune(text)))
}

func FromUInt32(value uint32, ruleId int) *GreenNode {
	text := strconv.FormatUint(uint64(value), 10)
	return NewSyntaxGreenNode(NodeTypeNone, NodeStructureToken, text, ruleId, len([]rune(text)))
}

func FromInt64(value int64, ruleId int) *GreenNode {
	text := strconv.FormatInt(value, 10)
	return NewSyntaxGreenNode(NodeTypeNone, NodeStructureToken, text, ruleId, len([]rune(text)))
}

func FromUInt64(value uint64, ruleId int) *GreenNode {
	text := strconv.FormatUint(value, 10)
	return NewSyntaxGreenNode(NodeTypeNone, NodeStructureToken, text, ruleId, len([]rune(text)))
}

func FromSingle(value float32, ruleId int) *GreenNode {
	text := strconv.FormatFloat(float64(value), 'g', -1, 32)
	return NewSyntaxGreenNode(NodeTypeNone, NodeStructureToken, text, ruleId, len([]rune(text)))
}

func FromDouble(value float64, ruleId int) *GreenNode {
	text := strconv.FormatFloat(value, 'g', -1, 64)
	return NewSyntaxGreenNode(NodeTypeNone, NodeStructureToken, text, ruleId, len([]rune(text)))
}

func FromBoolean(value bool, ruleId int) *GreenNode {
	text := "false"
	if value {
		text = "true"
	}
	return NewSyntaxGreenNode(NodeTypeNone, NodeStructureToken, text, ruleId, len([]rune(text)))
}`;

  const parserCode = `package ${packageName}

type NodeType int

const (
	NodeTypeNone NodeType = iota
	${customNodeTypes.map(n => `NodeType${n}`).join('\n\t')}
)

type SyntaxRedNode struct {
	*RedNode
}

func NewSyntaxRedNode(red *RedNode) *SyntaxRedNode {
	return &SyntaxRedNode{RedNode: red}
}

func (n *SyntaxRedNode) Accept(visitor *SyntaxVisitor) {
	switch n.TypeObject() {
${acceptCases}
	default:
		visitor.VisitDefault(n)
	}
}

func (n *SyntaxRedNode) AcceptRewriter(rewriter *SyntaxRewriter) *SyntaxRedNode {
	switch n.TypeObject() {
${acceptRewriterCases}
	default:
		return rewriter.VisitDefault(n)
	}
}

type GenericSyntaxRedNode struct {
	SyntaxRedNode
}

func NewGenericSyntaxRedNode(green *GreenNode, parent *RedNode, offset int) *GenericSyntaxRedNode {
	return &GenericSyntaxRedNode{SyntaxRedNode: *NewSyntaxRedNode(NewRedNode(green, parent, offset))}
}

func (n *GenericSyntaxRedNode) Accept(visitor *SyntaxVisitor) {
	visitor.VisitDefault(&n.SyntaxRedNode)
}

func (n *GenericSyntaxRedNode) AcceptRewriter(rewriter *SyntaxRewriter) *SyntaxRedNode {
	return rewriter.VisitDefault(&n.SyntaxRedNode)
}

type SyntaxGreenNode struct {
	GreenNodeGeneric[NodeType]
}

${greenNodeCreateCode}

func CreateRedNodeForNodeType(nodeType NodeType, green *GreenNode, parent *RedNode, offset int) *RedNode {
	switch nodeType {
${factoryCases}
	default:
		return NewGenericSyntaxRedNode(green, parent, offset).RedNode
	}
}

${greenNodeCacheCode}

func CreateTerminal(structure NodeStructure, value string, ruleId int, width int) *GreenNode {
	return NewSyntaxGreenNode(NodeTypeNone, structure, value, ruleId, width)
}

${fromPrimitiveFunctions}

// #region Rule Flattened Parser Engine

type ${rootName}Parser struct {
	defaultTriviaCanMatch func(ITextDocument, int) bool
}

func New${rootName}Parser() *${rootName}Parser {
	return &${rootName}Parser{}
}

var QueryInfo = map[int]string{
__RULE_TOKEN_NAMES_INIT__
}

var ruleIdMapping = map[int]int{
${ruleIdMapping}
}

var ruleNextSiblings = map[int][]int{
${ruleNextSiblingsMapping}
}

var ruleIsLoop = map[int]struct{}{
${ruleIsLoopList}
}

var ruleExpectations = map[int][]ExpectedRule{
${ruleExpectationsMapping}
}

// NodeType (the element's stable identity in a green node) to element id.
// GreenNode.RuleId cannot be used for this: the node cache key omits it.
var elementRuleIds = map[NodeType]int{
${elementRuleIdsMapping}
}

${keywordTrieFields.size > 0 ? Array.from(keywordTrieFields.values()).join('\n') + '\n' : ''}${buildDefaultTriviaCanMatch()}

func (p *${rootName}Parser) RuleIsLoop() map[int]struct{} { return ruleIsLoop }
func (p *${rootName}Parser) RuleNextSiblings() map[int][]int { return ruleNextSiblings }
func (p *${rootName}Parser) RuleIdMapping() map[int]int { return ruleIdMapping }
func (p *${rootName}Parser) RuleExpectations() map[int][]ExpectedRule { return ruleExpectations }
func (p *${rootName}Parser) TryGetElementRuleId(typeObject any) (elementId int, ok bool) {
	if typeObj, isType := typeObject.(NodeType); isType {
		if id, found := elementRuleIds[typeObj]; found {
			return id, true
		}
	}
	return -1, false
}

func GetNodeType(green *GreenNode) NodeType {
	if green == nil {
		return NodeTypeNone
	}
	if typed, isTyped := green.TypeObject().(NodeType); isTyped {
		return typed
	}
	return NodeTypeNone
}

func GetNodeTypeFromRed(node *RedNode) NodeType {
	if node != nil {
		return GetNodeType(node.Green)
	}
	return NodeTypeNone
}

var _ IParserRunner = (*${rootName}Parser)(nil)

${combinedRegexes.join("\n")}
func (p *${rootName}Parser) Parse(text ITextDocument, offset int, memo *SpatialCSTIndex, ctx *ParserContext) *ParseResult {
	return p.Parse${rootName}(text, offset, memo, ctx)
}

func (p *${rootName}Parser) ParseRule(ruleId int, text ITextDocument, offset int, memo *SpatialCSTIndex, ctx *ParserContext) *ParseResult {
	switch ruleId {
${ruleCases}
	default:
		return nil
	}
}
${parserMethods}
// #endregion
`;

  let ruleTokenNamesInit = "";
  if (currentRuleTokenNames && currentRuleTokenNames.length > 0) {
    const seen = new Set<string>();
    const uniqueTokenNames: typeof currentRuleTokenNames = [];
    for (const item of currentRuleTokenNames) {
      // Keyed by rule id alone: rule ids repeat across elements and a Go map
      // literal with duplicate constant keys does not compile (the C#
      // Dictionary initializer would instead throw on the duplicate Add).
      const key = `${item.ruleId}`;
      if (!seen.has(key)) {
        seen.add(key);
        uniqueTokenNames.push(item);
      }
    }
    ruleTokenNamesInit = uniqueTokenNames.map(r => `\t${r.ruleId}: "${r.tokenName}"`).join(",\n") + ",";
  }
  return parserCode.replace('__RULE_TOKEN_NAMES_INIT__', ruleTokenNamesInit).replace('__ELEMENT_RULE_IDS__', elementRuleIdsMapping);
}

import { SyntaxElement, RuleHelper } from './syntax-element';
import rustCore from './rust-core.txt?raw';
import {
  sanitize,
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
  getRecoveryErrorExpr
} from './codegen-core';
import { isSimpleCaseInsensitiveRegex } from './utils';

// Rust target emitter: a direct port of codegen-cs.ts.
//
// Runtime conventions of the emitted Rust (mirrors rust-core.txt):
// - the runtime keeps its C# type and member names with Rust casing rules for
//   fields and methods (GreenNode, NodeStructure, ParseResult, ParserContext,
//   TryRecover, ...); generated code lives in the same crate as the runtime,
//   so it imports them with `use super::syntaxengine_core::*;`
// - static classes become structs with associated functions
//   (ParserExtensions::MatchLiteral, GreenNode::<NodeType>::Create, ...)
// - ref parameters become &mut references and out parameters become extra
//   tuple return values, exactly as the runtime declares them
// - the red tree is a single Rc<RedNodeData<NodeType>>; the strongly typed
//   node classes are wrapper structs over that handle (the C# inheritance
//   hierarchy is flattened)
// - C# goto is replaced by an immediately-invoked closure and labeled breaks
// - List<T> becomes Vec<T>, Dictionary<K,V> becomes HashMap<K,V> and
//   HashSet<T> becomes HashSet<T>
// - char offsets count Unicode scalar values, so every emitted length is a
//   character count

let specIdCounter = 0;
const nextSpecId = () => ++specIdCounter;

export let currentRuleTokenNames: { ruleId: number; tokenName: string }[] = [];

/**
 * Length of a generated literal in characters. The C# emitter uses .Length
 * (UTF-16 code units); Rust offsets count characters, so lengths are code
 * points instead.
 */
function charLength(str: string): number {
  return Array.from(str).length;
}

function getRustPrimitiveType(primitiveType: string): string {
  switch (primitiveType) {
    case 'Integer': return 'i32';
    case 'Float': return 'f32';
    case 'Literal': return '&str';
    case 'Text': return '&str';
    case 'Byte': return 'u8';
    case 'SByte': return 'i8';
    case 'Int16': return 'i16';
    case 'UInt16': return 'u16';
    case 'Int32': return 'i32';
    case 'UInt32': return 'u32';
    case 'Int64': return 'i64';
    case 'UInt64': return 'u64';
    case 'Single': return 'f32';
    case 'Double': return 'f64';
    case 'Boolean': return 'bool';
    default: return '&str';
  }
}

/**
 * formatChar speaks C#: printable chars stay literals, everything else uses
 * Rust's \u{...} escape.
 */
function rustFormatChar(cp: number): string {
  if (cp === 10) return "'\\n'";
  if (cp === 13) return "'\\r'";
  if (cp === 9) return "'\\t'";
  if (cp === 39) return "'\\''";
  if (cp === 92) return "'\\\\'";
  if (cp >= 32 && cp <= 126) return `'${String.fromCharCode(cp)}'`;
  return `'\\u{${cp.toString(16).toUpperCase()}}'`;
}

/**
 * Range test on a char `c`, or null when the range lies beyond the BMP (the
 * same truncation as the C# emitter, whose char is a UTF-16 code unit).
 */
function charRangeRustExpr(r: { start: number; end: number }): string | null {
  if (r.start > 0xFFFF) return null;
  const end = Math.min(r.end, 0xFFFF);
  return r.start === end
    ? `c == ${rustFormatChar(r.start)}`
    : `(c >= ${rustFormatChar(r.start)} && c <= ${rustFormatChar(end)})`;
}

/** A Rust char literal for one character. */
function rustCharLiteral(ch: string): string {
  switch (ch) {
    case '\\': return "'\\\\'";
    case "'": return "'\\''";
    case '\n': return "'\\n'";
    case '\r': return "'\\r'";
    case '\t': return "'\\t'";
    default: {
      const cp = ch.codePointAt(0) ?? 0;
      if (cp >= 32 && cp <= 126) return `'${ch}'`;
      return `'\\u{${cp.toString(16).toUpperCase()}}'`;
    }
  }
}

const rustKeywords = new Set([
  'as', 'break', 'const', 'continue', 'crate', 'dyn', 'else', 'enum', 'extern',
  'false', 'fn', 'for', 'if', 'impl', 'in', 'let', 'loop', 'match', 'mod',
  'move', 'mut', 'pub', 'ref', 'return', 'self', 'Self', 'static', 'struct',
  'super', 'trait', 'true', 'type', 'unsafe', 'use', 'where', 'while', 'async',
  'await', 'abstract', 'become', 'box', 'do', 'final', 'macro', 'override',
  'priv', 'typeof', 'unsized', 'virtual', 'yield', 'try', 'union', 'gen'
]);

/** Rust identifier for a grammar label or parameter name (keywords get a
 *  trailing underscore; Rust has no @-escaping like C#). */
function escapeRustIdentifier(name: string): string {
  return rustKeywords.has(name) ? name + '_' : name;
}

/** NodeType variant for a generated node class name ("BarNode" -> Bar). */
function nodeTypeNameFor(elName: string): string {
  return `NodeType::${elName.replace(/Node$/, '')}`;
}

/** Option<GreenNodeRef<NodeType>> is the nullable C# GreenNode. */
const GREEN_REF = 'Option<GreenNodeRef<NodeType>>';
const PARSE_RESULT = 'Option<ParseResult<NodeType>>';

function decideTreeExpr(listName: string, children: string[]): string {
  return `${listName}.push(${children.join(', ')});`;
}

function generatePropertiesStrForGroups(
  propertyGroups: Map<string, { type: string, isList: boolean, ruleId: number, primitiveType?: string }>,
  elName: string
): string {
  return Array.from(propertyGroups.entries()).map(([label, mapping]) => {
    const capLabel = label.charAt(0).toUpperCase() + label.slice(1);
    const labelName = escapeRustIdentifier(label);
    const parentExpr = 'self.0.Parent.as_ref().and_then(|w| w.upgrade())';
    if (mapping.isList) {
      const filtered = mapping.type === 'RedNode'
        ? `self.0.Children().to_vec()`
        : `self.0.Children().iter().filter(|child| child.TypeObject() == ${nodeTypeNameFor(mapping.type)}).cloned().collect()`;
      return `    pub fn ${labelName}(&self) -> Vec<RedNodeRef<NodeType>> {
        ${filtered}
    }

    pub fn With${capLabel}(&self, _newChildren: Vec<RedNodeRef<NodeType>>) -> Self {
        ${elName}Node(self.0.clone())
    }`;
    } else {
      if (mapping.primitiveType) {
        const primitiveRustType = getRustPrimitiveType(mapping.primitiveType);
        const firstMatch = `self.0.Children().iter().find(|child| child.TypeObject() == ${nodeTypeNameFor(mapping.type)}).cloned()`;
        return `    pub fn ${labelName}(&self) -> Option<RedNodeRef<NodeType>> {
        ${firstMatch}
    }

    pub fn With${capLabel}(&self, value: ${primitiveRustType}) -> Self {
        let oldChild: Option<GreenNodeRef<NodeType>> = self.${labelName}().map(|c| c.Green.clone());
        let ruleId: i32 = oldChild.as_ref().map(|c| c.rule_id).unwrap_or(${mapping.ruleId});
        let newGreen = self.0.Green.ReplaceChild(oldChild.as_ref(), Some(GreenNode::<NodeType>::From${mapping.primitiveType}(value, ruleId)));
        ${elName}Node::new(newGreen, ${parentExpr}, self.0.Offset)
    }`;
      } else {
        const firstMatch = mapping.type === 'RedNode'
          ? `self.0.Children().first().cloned()`
          : `self.0.Children().iter().find(|child| child.TypeObject() == ${nodeTypeNameFor(mapping.type)}).cloned()`;
        return `    pub fn ${labelName}(&self) -> Option<RedNodeRef<NodeType>> {
        ${firstMatch}
    }

    pub fn With${capLabel}(&self, newNode: Option<RedNodeRef<NodeType>>) -> Self {
        let oldChild: Option<GreenNodeRef<NodeType>> = self.${labelName}().map(|c| c.Green.clone());
        let newGreen = self.0.Green.ReplaceChild(oldChild.as_ref(), newNode.map(|n| n.Green.clone()));
        ${elName}Node::new(newGreen, ${parentExpr}, self.0.Offset)
    }`;
      }
    }
  }).join('\n\n');
}

/**
 * Renders one DFA state's transition chain as Rust if/else-if statements.
 */
function renderRustTransitionChain(entries: { cond: string | null; targetId: number }[]): string {
  if (entries.length === 0) {
    return '                    break \'end_match;';
  }
  const lines: string[] = [];
  const first = entries[0];
  if (first.cond === null) {
    lines.push(`                    state = ${first.targetId};`);
  } else {
    lines.push(`                    if ${first.cond} {`);
    lines.push(`                        state = ${first.targetId};`);
    for (let i = 1; i < entries.length; i++) {
      const entry = entries[i];
      if (entry.cond === null) {
        lines.push(`                    } else {`);
      } else {
        lines.push(`                    } else if ${entry.cond} {`);
      }
      lines.push(`                        state = ${entry.targetId};`);
    }
    const last = entries[entries.length - 1];
    if (last.cond !== null) {
      lines.push(`                    } else {`);
      lines.push(`                        break 'end_match;`);
    }
    lines.push(`                    }`);
  }
  return lines.join('\n');
}

export function generateDFARustMethod(methodName: string, regex: RegExp, ruleId: number, type: 'Rule' | 'Spec'): string {
  const patternStr = regex.source;

  try {
    const { acceptingStateIds, transitions } = compileDFATransitions(regex);
    // Lazy patterns must stop at the first accepting position: a DFA naturally
    // finds the longest match, which would make /A[\s\S]*?B/ swallow to the
    // last B while the TS engine (a backtracking regex) stops at the first.
    const lazy = hasLazyQuantifier(regex);
    const acceptingCases = acceptingStateIds
      .map(id => lazy
        ? `                    ${id} => { finalMatchLength = i as i32; break 'end_match; }`
        : `                    ${id} => { finalMatchLength = i as i32; }`)
      .join('\n');
    // After the scan loop the final match is the last statement before the
    // epilogue, so a plain assignment is equivalent to the C# goto end_match.
    const finalAcceptingCases = acceptingStateIds
      .map(id => `            ${id} => { finalMatchLength = i as i32; }`)
      .join('\n');

    const transitionCasesList: string[] = [];
    for (const trans of transitions) {
      const conditions: { cond: string | null; targetId: number }[] = [];
      for (const t of trans.targets) {
        if (t.isFallback) {
          const exclStr = t.excluded.map(charRangeRustExpr).filter(Boolean).join(' || ');
          if (exclStr.length > 0) {
            // Guarded fallback: still cheap, but never accepts excluded chars.
            conditions.push({ cond: `!(${exclStr})`, targetId: t.targetId });
          } else {
            conditions.push({ cond: null, targetId: t.targetId });
          }
        } else {
          const rangeExprs = t.ranges.map(charRangeRustExpr).filter(Boolean);
          if (rangeExprs.length === 0) continue;
          conditions.push({ cond: rangeExprs.join(' || '), targetId: t.targetId });
        }
      }
      transitionCasesList.push(`                ${trans.dStateId} => {
${renderRustTransitionChain(conditions)}
                }`);
    }
    const transitionsCases = transitionCasesList.join('\n');

    return `
    pub fn ${methodName}(text: &dyn ITextDocument, offset: i32) -> Option<String> {
        let textLength = text.Length();
        if offset >= textLength {
            return None;
        }
        let span = text.GetText(offset, textLength - offset);
        let spanLength = span.len();
        let mut state: usize = 0;
        let mut finalMatchLength: i32 = -1;
        let mut i: usize = 0;
        'end_match: while i < spanLength {
            match state {
${acceptingCases}
                _ => {}
            }
            let c = span[i];
            let _ = c;
            match state {
${transitionsCases}
                _ => break 'end_match,
            }
            i += 1;
        }
        match state {
${finalAcceptingCases}
            _ => {}
        }
        if finalMatchLength != -1 {
            return Some(span[..finalMatchLength as usize].iter().collect());
        }
        None
    }
`;
  } catch (err: any) {
    console.warn(`DFA compiler fallback for /${patternStr}/:`, err);
    const errMsg = err?.message || String(err);
    const safeErrMsg = errMsg.replace(/\r?\n/g, ' ');
    const errStackComment = err?.stack ? err.stack.split('\n').map((l: string) => `    // ${l.replace(/\r$/, '')}`).join('\n') : `    // No stack trace available`;
    const escapedErrMsg = escapeString(errMsg);
    // The Rust runtime has no regex engine (no external crates), so the
    // fallback matcher never matches. The DFA compiler only fails on patterns
    // it cannot model, which the conformance grammar does not contain.
    return `
    // Regular Expression Fallback
    // DFA Compilation Failed: ${safeErrMsg}
${errStackComment}
    // DFA compilation failed for ${methodName} (Pattern: /${escapeString(patternStr)}/): ${escapedErrMsg}
    pub fn ${methodName}(_text: &dyn ITextDocument, _offset: i32) -> Option<String> {
        None
    }
`;
  }
}

/**
 * Formats a speculative match in Rust for nested rules like Choice, Optional,
 * ZeroOrMore.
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
  let code = '';
  if (pattern && typeof pattern === 'object' && '__isTokenMarker' in pattern) {
    const innerPattern = pattern.pattern;
    const tokenName = pattern.name;
    if (tokenName && ruleId) {
      currentRuleTokenNames.push({ ruleId, tokenName });
    }
    const innerSpecId = nextSpecId();
    const innerSpec = compileSpeculativeMatch(innerPattern, ruleId, innerSpecId, childElements, dfaMethodName, getOrCreateDfaMethod, getDfaId);

    const buildTrivia = (trivia: any, kind: 'lead' | 'trail') => {
      if (!trivia) return { code: '', spec: null as any };
      const triviaId = nextSpecId();
      let dfaName;
      if (trivia instanceof RegExp) {
        dfaName = getOrCreateDfaMethod ? getOrCreateDfaMethod(trivia, 'Spec', ruleId) : undefined;
      }
      const spec = compileSpeculativeMatch(trivia, ruleId, triviaId, childElements, dfaName, getOrCreateDfaMethod, getDfaId);
      const triviaCode = `
        ${spec.code.trim()}
        if ${spec.matchedName} {
            currentOffset = ${spec.newOffsetName};
        }
      `;
      return { code: triviaCode, spec };
    };

    const lead = buildTrivia(SyntaxElement.defaultLeadingTrivia, 'lead');
    const trail = buildTrivia(SyntaxElement.defaultTrailingTrivia, 'trail');
    const leadCode = lead.code;
    const trailCode = trail.code;
    const leadSpec = lead.spec;
    const trailSpec = trail.spec;

    let astReassign = '';
    if ((leadSpec || trailSpec) && innerPattern instanceof SyntaxElement) {
      // The lead/trail trivia were consumed by this wrapper, so their nodes
      // must be kept in the tree; dropping them leaves a parent width larger
      // than its children. Zero-width trivia are skipped - the direct parse
      // path does not record them either.
      const elName = sanitize(innerPattern.name);
      const partsVar = `triviaParts_${varId}`;
      const conditions: string[] = [];
      let partsCode = `        let mut ${partsVar}: Vec<${GREEN_REF}> = Vec::new();\n`;
      if (leadSpec) {
        const cond = `(${leadSpec.matchedName} && ${leadSpec.parsedNodeName}.is_some() && ${leadSpec.parsedNodeName}.as_ref().unwrap().width > 0)`;
        conditions.push(cond);
        partsCode += `        if ${cond} {\n            ${partsVar}.push(${leadSpec.parsedNodeName}.clone());\n        } else {\n            ${partsVar}.push(None);\n        }\n`;
      }
      partsCode += `        ${partsVar}.push(${innerSpec.parsedNodeName}.clone());\n`;
      if (trailSpec) {
        const cond = `(${trailSpec.matchedName} && ${trailSpec.parsedNodeName}.is_some() && ${trailSpec.parsedNodeName}.as_ref().unwrap().width > 0)`;
        conditions.push(cond);
        partsCode += `        if ${cond} {\n            ${partsVar}.push(${trailSpec.parsedNodeName}.clone());\n        } else {\n            ${partsVar}.push(None);\n        }\n`;
      }
      astReassign = `${partsCode}        if ${conditions.join(' || ')} {
            ${astVar} = Some(GreenNode::<NodeType>::Create(NodeType::${elName}, NodeStructure::Node, GreenValue::Children(${partsVar}), ${ruleId}, ${offsetVar} - startOffset_${varId}));
        }`;
    }
    code = `
        let startOffset_${varId}: i32 = currentOffset;
        ${leadCode}
        let savedOffsetBefInner_${varId}: i32 = currentOffset;
        let _ = savedOffsetBefInner_${varId};
        ${innerSpec.code.trim()}
        let ${mVar}: bool = ${innerSpec.matchedName};
        let mut ${offsetVar}: i32 = ${innerSpec.newOffsetName};
        let mut ${astVar}: ${GREEN_REF} = ${innerSpec.parsedNodeName}.clone();
        if ${mVar} {
            currentOffset = ${offsetVar};
            ${trailCode}
            ${offsetVar} = currentOffset;
            ${astReassign}
            currentOffset = startOffset_${varId};
        } else {
            currentOffset = startOffset_${varId};
        }
        let maxDep_${varId}: i32 = ${innerSpec.maxDepName};
        let _ = maxDep_${varId};
`;
    return { code, matchedName: mVar, parsedNodeName: astVar, newOffsetName: offsetVar, maxDepName: `maxDep_${varId}` };
  }

  if (pattern instanceof RegExp) {
    if (isSimpleCaseInsensitiveRegex(pattern)) {
      const esc = escapeString(pattern.source);
      code = `
        let (${mVar}, ${astVar}, ${offsetVar}) = ParserExtensions::SpeculativeMatchLiteral(text, CreateTerminal, ${ruleId}, "${esc}", ${charLength(pattern.source)}, true, currentOffset, &mut localMaxOffset, &mut *ctx);`;
    } else {
      const fnName = dfaMethodName || (getOrCreateDfaMethod ? getOrCreateDfaMethod(pattern, 'Spec', ruleId) : `MatchDFA_Spec_${ruleId}`);
      const dfaId = getDfaId ? getDfaId(pattern) : 0;
      code = `
        let (${mVar}, ${astVar}, ${offsetVar}) = ParserExtensions::SpeculativeMatchDfa(text, CreateTerminal, ${ruleId}, ${dfaId}, ${fnName}, currentOffset, &mut localMaxOffset, &mut *ctx);`;
    }
  } else if (pattern != null && typeof pattern === 'object' && 'literal' in pattern && 'pattern' in pattern) {
    const fnName = dfaMethodName || (getOrCreateDfaMethod ? getOrCreateDfaMethod(pattern.pattern, 'Spec', ruleId) : `MatchDFA_Spec_${ruleId}`);
    const targetLiteral = escapeString(pattern.literal);
    const dfaId = getDfaId ? getDfaId(pattern.pattern) : 0;
    code = `
        let (${mVar}, ${astVar}, ${offsetVar}) = ParserExtensions::SpeculativeMatchDfaStrict(text, CreateTerminal, ${ruleId}, ${dfaId}, ${fnName}, "${targetLiteral}", false, currentOffset, &mut localMaxOffset, &mut *ctx);`;
  } else if (typeof pattern === 'string') {
    const esc = escapeString(pattern);
    if (pattern.length === 1) {
      const charLit = rustCharLiteral(pattern);
      code = `
        let (${mVar}, ${astVar}, ${offsetVar}) = ParserExtensions::SpeculativeMatchCharacter(text, CreateTerminal, ${ruleId}, ${charLit}, "${esc}", false, currentOffset, &mut localMaxOffset, &mut *ctx);`;
    } else {
      code = `
        let (${mVar}, ${astVar}, ${offsetVar}) = ParserExtensions::SpeculativeMatchLiteral(text, CreateTerminal, ${ruleId}, "${esc}", ${charLength(pattern)}, false, currentOffset, &mut localMaxOffset, &mut *ctx);`;
    }
  } else {
    // SyntaxElement
    const cname = sanitize(pattern.name);
    childElements.add(cname);
    code = `
        let (${mVar}, ${astVar}, ${offsetVar}) = ParserExtensions::SpeculativeParseElement(text, CreateTerminal, ${ruleId}, |text, offset, memo, ctx| self.Parse${cname}(text, offset, memo, ctx), &mut *memo, currentOffset, &mut localMaxOffset, &mut *ctx);`;
  }
  code += `
        let _ = ${astVar};
        let _ = ${offsetVar};`;
  return { code, matchedName: mVar, parsedNodeName: astVar, newOffsetName: offsetVar, maxDepName: 'localMaxOffset' };
}

/**
 * Generates a helper SyntaxFactory for manual AST construction.
 */
function generateSyntaxFactory(visibleElements: SyntaxElement[]): string {
  const factoryMethods: string[] = [];

  const rustParamType = (type: string, isList: boolean): string => {
    if (isList) return type === 'RedNode' ? 'Vec<RedNodeRef<NodeType>>' : `Vec<${type}>`;
    if (type === 'RedNode') return 'Option<RedNodeRef<NodeType>>';
    if (type.endsWith('Node')) return `Option<${type}>`;
    if (type === 'string') return '&str';
    return type;
  };

  const greenOf = (expr: string, type: string): string =>
    type === 'RedNode' ? `${expr}.Green.clone()` : `${expr}.0.Green.clone()`;

  for (const el of visibleElements) {
    const elName = sanitize(el.name);

    const paramsList: { name: string; type: string; decl: string; rule: any }[] = [];
    const usedNames = new Set<string>();

    for (const rule of el.rules) {
      if (rule.ignored) continue;
      if (!RuleHelper.isParam(rule)) continue;

      let baseName = '';
      if (rule.label) {
        baseName = rule.label;
      } else if (rule.type === 'separatedBy' && rule.value && rule.value.item instanceof SyntaxElement) {
        baseName = sanitize(rule.value.item.name);
      } else if (rule.value instanceof SyntaxElement) {
        baseName = sanitize(rule.value.name);
      } else {
        baseName = `param_${rule.id}`;
      }

      let paramName = baseName.charAt(0).toLowerCase() + baseName.slice(1);
      paramName = escapeRustIdentifier(paramName);
      const keywordSuffix = paramName.endsWith('_') ? '_' : '';
      const rawParamName = keywordSuffix ? paramName.slice(0, -1) : paramName;
      let checkName = rawParamName;
      let counter = 1;
      while (usedNames.has(checkName)) {
        checkName = rawParamName + counter;
        counter++;
      }
      usedNames.add(checkName);
      paramName = keywordSuffix ? checkName + '_' : checkName;

      let rustType = 'RedNode';
      let isList = false;

      if (RuleHelper.isLoop(rule)) {
        isList = true;
        const leafValue = rule.type === 'separatedBy' ? (rule.value ? rule.value.item : null) : rule.value;
        if (leafValue instanceof SyntaxElement) {
          rustType = sanitize(leafValue.name) + 'Node';
        } else if (Array.isArray(leafValue)) {
          const elNames = leafValue.filter((v: any) => v instanceof SyntaxElement).map((v: any) => sanitize(v.name) + 'Node');
          if (elNames.length > 0) {
            const uniqueNames = Array.from(new Set(elNames));
            if (uniqueNames.length === 1) {
              rustType = uniqueNames[0];
            }
          }
        }
      } else {
        if (rule.primitiveType) {
          rustType = getRustPrimitiveType(rule.primitiveType);
        } else if (RuleHelper.isDirectElementRule(rule)) {
          const leafValue = rule.type === 'assert' ? rule.value : rule.value;
          if (leafValue instanceof SyntaxElement) {
            rustType = sanitize(leafValue.name) + 'Node';
          }
        }
      }

      if (RuleHelper.yieldsStringParam(rule)) {
        rustType = 'string';
      }

      const decl = `${paramName}: ${rustParamType(rustType, isList)}`;
      paramsList.push({ name: paramName, type: rustType, decl, rule });
    }

    const sigStr = paramsList.map(p => p.decl).join(', ');

    const bodyStatements: string[] = [];
    const capacityTerms: string[] = [];
    for (const rule of el.rules) {
      if (rule.ignored) continue;
      if (RuleHelper.isLiteral(rule)) {
        capacityTerms.push('1');
      } else {
        const param = paramsList.find(p => p.rule === rule);
        if (param) {
          if (RuleHelper.isSimpleRepetition(rule)) {
            capacityTerms.push(`${param.name}.len()`);
          } else if (rule.type === 'separatedBy') {
            capacityTerms.push(`${param.name}.len() * 2`);
          } else {
            capacityTerms.push('1');
          }
        }
      }
    }
    const capacityExpr = capacityTerms.join(' + ') || '0';
    bodyStatements.push(`        let mut children: Vec<${GREEN_REF}> = Vec::with_capacity(${capacityExpr});`);

    for (const rule of el.rules) {
      if (rule.ignored) continue;
      if (rule.type === 'literal') {
        const esc = escapeString(rule.value);
        bodyStatements.push(`        children.push(Some(GreenNode::<NodeType>::CreateTerminal(NodeStructure::Literal, "${esc}", ${rule.id}, ${charLength(rule.value)})));`);
      } else if (rule.type === 'caseInsensitiveLiteral') {
        const esc = escapeString(rule.value.source);
        bodyStatements.push(`        children.push(Some(GreenNode::<NodeType>::CreateTerminal(NodeStructure::Literal, "${esc}", ${rule.id}, ${charLength(rule.value.source)})));`);
      } else if (rule.type === 'literalMatch' || rule.type === 'caseInsensitiveLiteralMatch') {
        const esc = escapeString(rule.value.literal);
        bodyStatements.push(`        children.push(Some(GreenNode::<NodeType>::CreateTerminal(NodeStructure::Literal, "${esc}", ${rule.id}, ${charLength(rule.value.literal)})));`);
      } else {
        const param = paramsList.find(p => p.rule === rule);
        if (param) {
          const paramName = param.name;
          if (RuleHelper.isSimpleRepetition(rule)) {
            bodyStatements.push(`        for item in &${paramName} {`);
            bodyStatements.push(`            children.push(Some(${greenOf('item', param.type)}));`);
            bodyStatements.push(`        }`);
          } else if (rule.type === 'separatedBy') {
            let separatorChar = ',';
            if (rule.value && rule.value.separator) {
              if (rule.value.separator instanceof SyntaxElement) {
                const literalRule = rule.value.separator.rules.find((r: any) => r.type === 'literal');
                if (literalRule) separatorChar = literalRule.value;
              } else if (typeof rule.value.separator === 'string') {
                separatorChar = rule.value.separator;
              }
            }
            bodyStatements.push(`        for (i, item) in ${paramName}.iter().enumerate() {`);
            bodyStatements.push(`            if i > 0 {`);
            bodyStatements.push(`                children.push(Some(GreenNode::<NodeType>::CreateTerminal(NodeStructure::Literal, "${escapeString(separatorChar)}", ${rule.id}, ${charLength(separatorChar)})));`);
            bodyStatements.push(`            }`);
            bodyStatements.push(`            children.push(Some(${greenOf('item', param.type)}));`);
            bodyStatements.push(`        }`);
          } else if (rule.primitiveType) {
            bodyStatements.push(`        children.push(Some(GreenNode::<NodeType>::From${rule.primitiveType}(${paramName}, ${rule.id})));`);
          } else if (rule.type === 'regex' && !rule.primitiveType) {
            bodyStatements.push(`        children.push(Some(GreenNode::<NodeType>::FromText(${paramName}, ${rule.id})));`);
          } else {
            if (param.type === 'RedNode') {
              bodyStatements.push(`        children.push(${paramName}.as_ref().map(|n| n.Green.clone()));`);
            } else {
              bodyStatements.push(`        children.push(${paramName}.as_ref().map(|n| n.0.Green.clone()));`);
            }
          }
        }
      }
    }

    bodyStatements.push(`        let totalWidth: i32 = children.iter().map(|c| c.as_ref().map(|n| n.width).unwrap_or(0)).sum();`);
    bodyStatements.push(`        let parentGreen = GreenNode::<NodeType>::Create(NodeType::${elName}, NodeStructure::Node, GreenValue::Children(children), 0, totalWidth);`);
    bodyStatements.push(`        ${elName}Node::new(parentGreen, None, 0)`);

    factoryMethods.push(`    pub fn ${elName}(${sigStr}) -> ${elName}Node {
${bodyStatements.join('\n')}
    }`);
  }

  return `pub struct SyntaxFactory;

impl SyntaxFactory {
${factoryMethods.join('\n\n')}
}`;
}

/**
 * Generates base NodeVisitor and NodeRewriter types.
 */
function generateNodeVisitorAndRewriter(visibleElements: SyntaxElement[], _rootName: string): string {
  const visitorMethods: string[] = [];
  const rewriterMethods: string[] = [];

  for (const el of visibleElements) {
    const elName = sanitize(el.name);
    visitorMethods.push(`    pub fn Visit${elName}(&mut self, node: &RedNodeRef<NodeType>) {
        self.VisitDefault(node);
    }`);
    rewriterMethods.push(`    pub fn Visit${elName}(&mut self, node: &RedNodeRef<NodeType>) -> Option<RedNodeRef<NodeType>> {
        self.VisitDefault(node)
    }`);
  }

  const visitorCases = visibleElements.map(el => {
    const elName = sanitize(el.name);
    return `            NodeType::${elName} => self.Visit${elName}(node),`;
  }).join('\n');
  const rewriterCases = visibleElements.map(el => {
    const elName = sanitize(el.name);
    return `            NodeType::${elName} => self.Visit${elName}(&n),`;
  }).join('\n');

  return `pub struct SyntaxVisitor;

impl SyntaxVisitor {
    pub fn Visit(&mut self, node: &RedNodeRef<NodeType>) {
        match node.TypeObject() {
${visitorCases}
            _ => self.VisitDefault(node),
        }
    }

    pub fn VisitDefault(&mut self, node: &RedNodeRef<NodeType>) {
        for child in node.Children().to_vec() {
            self.Visit(&child);
        }
    }

${visitorMethods.join('\n\n')}
}

pub struct SyntaxRewriter;

impl SyntaxRewriter {
    pub fn Visit(&mut self, node: Option<RedNodeRef<NodeType>>) -> Option<RedNodeRef<NodeType>> {
        match node {
            Some(n) => match n.TypeObject() {
${rewriterCases}
                _ => self.VisitDefault(&n),
            },
            None => None,
        }
    }

    pub fn VisitDefault(&mut self, node: &RedNodeRef<NodeType>) -> Option<RedNodeRef<NodeType>> {
        let mut anyChanged = false;
        let mut newChildren: Vec<${GREEN_REF}> = Vec::new();

        if let GreenValue::Children(greenList) = &node.Green.value {
            let mut redIndex = 0;
            let children = node.Children().to_vec();
            for gChild in greenList {
                match gChild {
                    None => newChildren.push(None),
                    Some(_) => {
                        let redChild = children.get(redIndex).cloned();
                        let rewrittenChild = self.Visit(redChild.clone());
                        let unchanged = match (&rewrittenChild, &redChild) {
                            (None, None) => true,
                            (Some(a), Some(b)) => Rc::ptr_eq(&a.Green, &b.Green) && a.Offset == b.Offset,
                            _ => false,
                        };
                        if !unchanged {
                            anyChanged = true;
                        }
                        newChildren.push(rewrittenChild.map(|c| c.Green.clone()));
                        redIndex += 1;
                    }
                }
            }
        }

        if anyChanged {
            let totalWidth: i32 = newChildren.iter().map(|c| c.as_ref().map(|n| n.width).unwrap_or(0)).sum();
            let newGreen = GreenNode::<NodeType>::Create(GetNodeType(&node.Green), node.Green.structure, GreenValue::Children(newChildren), node.RuleId(), totalWidth);
            return Some(CreateRedNode(newGreen, None, 0));
        }
        Some(node.clone())
    }

${rewriterMethods.join('\n\n')}
}`;
}

/**
 * Generates the strongly-typed AST node classes.
 */
export function generateStronglyTypedNodeClasses(rootElement: SyntaxElement, _namespaceName: string = 'syntaxengine'): string {
  const elements = collectElements(rootElement);

  let enumsCode = '';
  for (const el of elements) {
    if (el.isEnumTarget && el.enumName) {
      const enumValues = Array.from(new Set(
        collectEnumMembers(el).map(m => m.member).filter(m => m && m !== '_')
      ));
      enumsCode += `#[derive(Clone, Copy, PartialEq, Eq, Debug)]\npub enum ${el.enumName} {\n${enumValues.map(v => `    ${v},`).join('\n')}${enumValues.length ? '\n' : ''}}\n\n`;
    }
  }

  const visibleElements = elements.filter(el => !el.isHiddenElement);

  const body = visibleElements.map(el => {
    const elName = sanitize(el.name);

    let propertiesStr = '';
    const propertyGroups: Map<string, { type: string, isList: boolean, ruleId: number, primitiveType?: string }> = new Map();

    let hasExplicitBindings = false;
    for (const rule of el.rules) {
      if (rule.label && !rule.ignored) {
        hasExplicitBindings = true;
        let rustType = 'RedNode';
        let isList = false;

        if (RuleHelper.isLoop(rule)) {
          isList = true;
          const leafValue = rule.type === 'separatedBy' ? rule.value.item : rule.value;
          if (leafValue instanceof SyntaxElement) {
            rustType = sanitize(leafValue.name) + 'Node';
          } else if (Array.isArray(leafValue)) {
            const elNames = leafValue.filter(v => v instanceof SyntaxElement).map(v => sanitize(v.name) + 'Node');
            if (elNames.length > 0) {
              const uniqueNames = Array.from(new Set(elNames));
              rustType = uniqueNames.length === 1 ? uniqueNames[0] : 'RedNode';
            }
          }
        } else if (RuleHelper.isDirectElementRule(rule)) {
          const leafValue = rule.type === 'assert' ? rule.value : rule.value;
          if (leafValue instanceof SyntaxElement) {
            rustType = sanitize(leafValue.name) + 'Node';
          }
        } else if (rule.type === 'choice') {
          rustType = 'RedNode';
        }

        propertyGroups.set(rule.label, { type: rustType, isList, ruleId: rule.id, primitiveType: rule.primitiveType });
      }
    }

    if (hasExplicitBindings) {
      propertiesStr = generatePropertiesStrForGroups(propertyGroups, elName);
    } else {
      const childrenNodeTypes = new Set<string>();
      for (const rule of el.rules) {
        if (rule.ignored) continue;
        if (rule.type === 'element' && rule.value instanceof SyntaxElement) {
          if (!rule.value.isHiddenElement) childrenNodeTypes.add(sanitize(rule.value.name));
        } else if (rule.type === 'choice') {
          for (const child of rule.value) {
            if (child instanceof SyntaxElement && !child.isHiddenElement) childrenNodeTypes.add(sanitize(child.name));
          }
        } else if (RuleHelper.takesElementChildren(rule)) {
          if (rule.value instanceof SyntaxElement) {
            if (!rule.value.isHiddenElement) childrenNodeTypes.add(sanitize(rule.value.name));
          } else if (Array.isArray(rule.value)) {
            for (const sub of rule.value) {
              if (sub instanceof SyntaxElement && !sub.isHiddenElement) childrenNodeTypes.add(sanitize(sub.name));
            }
          }
        } else if (rule.type === 'separatedBy' && rule.value) {
          if (rule.value.item instanceof SyntaxElement && !rule.value.item.isHiddenElement) childrenNodeTypes.add(sanitize(rule.value.item.name));
          if (rule.value.separator instanceof SyntaxElement && !rule.value.separator.isHiddenElement) childrenNodeTypes.add(sanitize(rule.value.separator.name));
        }
      }
      propertiesStr = Array.from(childrenNodeTypes).map(childName => `    pub fn ${childName}(&self) -> Option<${childName}Node> {
        ${childName}Node::FromRed(self.0.Children().iter().find(|child| child.TypeObject() == NodeType::${childName}).cloned())
    }

    pub fn All_${childName}(&self) -> Vec<${childName}Node> {
        self.0.Children().iter().filter(|child| child.TypeObject() == NodeType::${childName}).filter_map(|child| ${childName}Node::FromRed(Some(child.clone()))).collect()
    }`).join('\n\n');
    }

    let enumHelper = '';
    if (el.isEnumTarget && el.enumName) {
      const enumValues = Array.from(new Set(
        collectEnumMembers(el).map(m => m.member).filter(m => m && m !== '_')
      ));
      const parseCases = enumValues.map(v => `            "${escapeString(v.toLowerCase())}" => Some(${el.enumName}::${v}),`).join('\n');
      const defaultInit = enumValues.length > 0
        ? `${el.enumName}::${enumValues[0]}`
        : `panic!("empty enum")`;
      enumHelper = `
    pub fn Kind(&self) -> ${el.enumName} {
        let val = self.0.Value();
        match Parse${el.enumName}(val) {
            Some(result) => result,
            // Unmatched values fall back to default (the first member).
            None => ${defaultInit},
        }
    }
`;
      enumsCode += `\nfn Parse${el.enumName}(value: &str) -> Option<${el.enumName}> {
    match value.to_lowercase().as_str() {
${parseCases}
        _ => None,
    }
}
`;
    }

    return `#[derive(Clone)]
pub struct ${elName}Node(pub RedNodeRef<NodeType>);

impl ${elName}Node {
    pub fn new(green: GreenNodeRef<NodeType>, parent: Option<RedNodeRef<NodeType>>, offset: i32) -> Self {
        ${elName}Node(CreateRedNode(green, parent, offset))
    }

    pub fn FromRed(red: Option<RedNodeRef<NodeType>>) -> Option<${elName}Node> {
        match red {
            Some(red) => {
                if red.TypeObject() == NodeType::${elName} { Some(${elName}Node(red)) } else { None }
            }
            None => None,
        }
    }

${propertiesStr}${enumHelper}
    pub fn Accept(&self, visitor: &mut SyntaxVisitor) {
        visitor.Visit${elName}(&self.0);
    }

    pub fn AcceptRewriter(&self, rewriter: &mut SyntaxRewriter) -> Option<RedNodeRef<NodeType>> {
        rewriter.Visit${elName}(&self.0)
    }
}`;
  }).join('\n\n');

  return `${enumsCode}${body}

${generateSyntaxFactory(visibleElements)}

${generateNodeVisitorAndRewriter(visibleElements, sanitize(rootElement.name))}
`;
}

/**
 * Generates the specific Parser and supporting AST Node structure.
 */
export function generateParserAndNodeRustCode(rootElement: SyntaxElement, _namespaceName: string = 'syntaxengine', includeProfiler: boolean = false): string {
  currentRuleTokenNames = [];
  const elements = collectElements(rootElement);
  const rootName = sanitize(rootElement.name);
  const regexFields: string[] = [];
  const speculativeRegexes: string[] = [];

  // Grammar analysis (shared across targets): unique ids, flat rules, next
  // siblings, loop rules, id mapping and expected descriptions.
  const analysis = new GrammarAnalysis(elements);
  const rules = analysis.rules;

  const ruleNextSiblingsMapping = Array.from(analysis.nextSiblings.entries())
    .map(([uId, sibSet]) => `    m.insert(${uId}, vec![${Array.from(sibSet).join(', ')}]);`)
    .join('\n');
  const ruleIsLoopList = Array.from(analysis.loopRules).map(uId => `    m.insert(${uId});`).join('\n');
  const ruleFirstRangesMapping = Array.from(analysis.ruleFirstRanges.entries()).map(([uId, flat]) =>
    `    m.insert(${uId}, &[${flat.join(', ')}] as &[i32]);`
  ).join('\n');
  const ruleIdMapping = analysis.ruleIdMapping.map(m => `    m.insert(${m.uniqueId}, ${m.ruleId});`).join('\n');
  const ruleExpectationsMapping = analysis.expectations.map(e => {
    const templates = e.descriptions.map(d =>
      `ExpectedRule { RuleId: ${e.rule.id}, Description: "${escapeString(d)}".to_string(), ElementName: "${escapeString(e.elementName)}".to_string() }`
    );
    return `    m.insert(${e.uniqueId}, vec![${templates.join(', ')}]);`;
  }).join('\n');

  function getAddNodeIfValidCode(varName: string, listName: string = 'results'): string {
    return `AddNodeIfValid(&mut ${listName}, ${varName}.clone());`;
  }

  const truncate = (baseErrorsVar: string, countExpr?: string): string =>
    countExpr
      ? `ctx.RecoveredErrors.drain(${baseErrorsVar} as usize..(${baseErrorsVar} + ${countExpr}) as usize);`
      : `ctx.RecoveredErrors.truncate(${baseErrorsVar} as usize);`;

  // DFA pattern registry (shared across targets): scans the grammar, assigns
  // ids and holds the target-assigned method names.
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
    const dfaMethod = generateDFARustMethod(name, match.regex, fallbackRuleId, primaryType);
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
  function buildKeywordDispatch(rule: any, armedExpr: string): { decl: string; maskVar: string } | null {
    const data = SyntaxElement.describeKeywordDispatch(rule);
    if (!data || data.literals.length === 0) return null;
    const alternativeCount = Array.isArray(rule.value) ? rule.value.length : 0;
    if (alternativeCount === 0 || alternativeCount > 64) return null;
    const fieldName = `KeywordTrie_${rule.id}`;
    if (!keywordTrieFields.has(fieldName)) {
      const literals = data.literals
        .map(l => `("${escapeString(l.text)}".to_string(), ${l.alternative})`)
        .join(', ');
      const alwaysMask = data.always
        .filter(a => a < 64)
        .map(a => `1u64 << ${a}`)
        .join(' | ');
      keywordTrieFields.set(fieldName, `pub static ${fieldName}: std::sync::LazyLock<KeywordTrieNode> = std::sync::LazyLock::new(|| {
    KeywordTrieNode::Build(vec![${literals}], ${alwaysMask || '0'}, ${data.hasWhitespaceLiteral ? 'true' : 'false'})
});`);
    }
    const maskVar = `keywordMask_${rule.id}`;
    const triviaArg = SyntaxElement.defaultLeadingTrivia ? 'Some(DefaultTriviaCanMatchFunc())' : 'None';
    return {
      maskVar,
      decl: `let ${maskVar}: u64 = if ${armedExpr} { u64::MAX } else { ParserExtensions::KeywordCandidates(Some(&${fieldName}), text, currentOffset, ${triviaArg}) };`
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
          .map(([s, e]) => (s === e ? `c == ${rustFormatChar(s)}` : `(c >= ${rustFormatChar(s)} && c <= ${rustFormatChar(e)})`))
          .join(' || ');
        lines.push(`    if ${cond} { return true; }`);
      }
      for (const p of first.patterns) {
        if (p instanceof RegExp) {
          if (isSimpleCaseInsensitiveRegex(p)) {
            lines.push(`    if ParserExtensions::MatchLiteral(text, offset, "${escapeString(p.source)}", ${charLength(p.source)}, true) { return true; }`);
          } else if (dfaRegistry.hasDfaMethod(p)) {
            const fn = getOrCreateDfaMethod(p, 'Spec', 0);
            lines.push(`    if ${fn}(text, offset).is_some() { return true; }`);
          } else {
            alwaysTrue = true;
          }
        } else if (typeof p === 'string') {
          lines.push(`    if ParserExtensions::MatchLiteral(text, offset, "${escapeString(p)}", ${charLength(p)}, false) { return true; }`);
        } else {
          alwaysTrue = true;
        }
      }
    }
    if (alwaysTrue) {
      return `pub fn DefaultTriviaCanMatch(_text: &dyn ITextDocument, _offset: i32) -> bool { true }
pub fn DefaultTriviaCanMatchFunc() -> fn(&dyn ITextDocument, i32) -> bool { DefaultTriviaCanMatch }`;
    }
    return `pub fn DefaultTriviaCanMatch(text: &dyn ITextDocument, offset: i32) -> bool {
    if offset >= text.Length() { return true; }
    let c = text.At(offset);
    let _ = c;
${lines.join('\n')}
    false
}
pub fn DefaultTriviaCanMatchFunc() -> fn(&dyn ITextDocument, i32) -> bool { DefaultTriviaCanMatch }`;
  }

  // Core & custom nodes elements list mapping to NodeType enum
  const visibleParserElements = elements.filter(el => !el.isHiddenElement);
  const customNodeTypes = Array.from(new Set(visibleParserElements.map(el => sanitize(el.name))));

  // Generate rule-flattened parser methods for each element
  const parserMethods = elements.map(el => {
    const elName = sanitize(el.name);
    const childElements = new Set<string>();

    const ruleBlocks = el.rules.map((rule, ruleIndex) => {
      const ruleId = rule.id;
      const uniqueId = rule.uniqueId ?? rule.id;
      const ruleResultVar = `ruleResult_${uniqueId}`;
      const ruleReturnVar = `ruleReturn_${uniqueId}`;
      const ruleLabel = `rule_${uniqueId}`;
      const doReturn = (expr: string) => `${ruleResultVar} = ${expr};
                    ${ruleReturnVar} = true;
                    break '${ruleLabel};`;

      const matchAndCheck = (call: string) => `let (ok, failRes) = ${call};
                    if !ok {
                        ${doReturn('failRes')}
                    }`;

      const tryRecover = (expectedMsgExpr: string, startOffsetExpr = 'currentOffset') => `let (recovered, failRes) = ParserExtensions::TryRecover(text, self, CreateTerminal, ${startOffsetExpr}, ${ruleId}, ${uniqueId}, ${expectedMsgExpr}, &mut localMaxOffset, &mut results, lastStructuralResultsCount, &mut currentOffset, &mut panicked, hasCommitted || isRoot, &mut *ctx);
                    if !recovered {
                        ${doReturn('failRes')}
                    }`;

      // ---- rule type handlers (mirrors codegen-cs.ts) ----
      if (rule.type === 'literal') {
        const esc = escapeString(rule.value);
        if (rule.value.length === 1) {
          const charLit = rustCharLiteral(rule.value);
          return `
                // ${getRuleComment(rule)}
                ${matchAndCheck(`ParserExtensions::MatchAndAddCharacter(text, self, CreateTerminal, ${ruleId}, ${uniqueId}, ${charLit}, "${esc}", false, &mut currentOffset, &mut hasCommitted, &mut localMaxOffset, &mut results, lastStructuralResultsCount, &mut panicked, isRoot, &mut *ctx, ${getRecoveryErrorExpr(rule, `"Expected literal: ${esc}"`)})`)}`;
        }
        return `
                // ${getRuleComment(rule)}
                ${matchAndCheck(`ParserExtensions::MatchAndAddLiteral(text, self, CreateTerminal, ${ruleId}, ${uniqueId}, "${esc}", ${charLength(rule.value)}, false, &mut currentOffset, &mut hasCommitted, &mut localMaxOffset, &mut results, lastStructuralResultsCount, &mut panicked, isRoot, &mut *ctx, ${getRecoveryErrorExpr(rule, `"Expected literal: ${esc}"`)})`)}`;
      }
      if (rule.type === 'literalMatch') {
        const dfaMethodName = getOrCreateDfaMethod(rule.value.pattern, 'Rule', ruleId);
        const targetLiteral = escapeString(rule.value.literal);
        const dfaId = getDfaId(rule.value.pattern);
        return `
                // ${getRuleComment(rule)}
                ${matchAndCheck(`ParserExtensions::MatchAndAddDfaStrict(text, self, CreateTerminal, ${ruleId}, ${uniqueId}, ${dfaId}, ${dfaMethodName}, "${targetLiteral}", false, &mut currentOffset, &mut hasCommitted, &mut localMaxOffset, &mut results, lastStructuralResultsCount, &mut panicked, isRoot, &mut *ctx, ${getRecoveryErrorExpr(rule, `"Expected strict literal: \\"${targetLiteral}\\""`)})`)}`;
      }
      if (rule.type === 'caseInsensitiveLiteralMatch') {
        const dfaMethodName = getOrCreateDfaMethod(rule.value.pattern, 'Rule', ruleId);
        const targetLiteral = escapeString(rule.value.literal);
        const dfaId = getDfaId(rule.value.pattern);
        return `
                // ${getRuleComment(rule)}
                ${matchAndCheck(`ParserExtensions::MatchAndAddDfaStrict(text, self, CreateTerminal, ${ruleId}, ${uniqueId}, ${dfaId}, ${dfaMethodName}, "${targetLiteral}", true, &mut currentOffset, &mut hasCommitted, &mut localMaxOffset, &mut results, lastStructuralResultsCount, &mut panicked, isRoot, &mut *ctx, ${getRecoveryErrorExpr(rule, `"Expected case-insensitive strict literal : \\"${targetLiteral}\\""`)})`)}`;
      }
      if (rule.type === 'caseInsensitiveLiteral') {
        const esc = escapeString(rule.value.source);
        if (rule.value.source.length === 1) {
          const charLit = rustCharLiteral(rule.value.source);
          return `
                // ${getRuleComment(rule)}
                ${matchAndCheck(`ParserExtensions::MatchAndAddCharacter(text, self, CreateTerminal, ${ruleId}, ${uniqueId}, ${charLit}, "${esc}", true, &mut currentOffset, &mut hasCommitted, &mut localMaxOffset, &mut results, lastStructuralResultsCount, &mut panicked, isRoot, &mut *ctx, ${getRecoveryErrorExpr(rule, `"Expected case-insensitive literal: ${esc}"`)})`)}`;
        }
        return `
                // ${getRuleComment(rule)}
                ${matchAndCheck(`ParserExtensions::MatchAndAddLiteral(text, self, CreateTerminal, ${ruleId}, ${uniqueId}, "${esc}", ${charLength(rule.value.source)}, true, &mut currentOffset, &mut hasCommitted, &mut localMaxOffset, &mut results, lastStructuralResultsCount, &mut panicked, isRoot, &mut *ctx, ${getRecoveryErrorExpr(rule, `"Expected case-insensitive literal: ${esc}"`)})`)}`;
      }
      if (rule.type === 'regex') {
        const dfaMethodName = getOrCreateDfaMethod(rule.value, 'Rule', ruleId);
        const dfaId = getDfaId(rule.value);
        return `
                // ${getRuleComment(rule)}
                ${matchAndCheck(`ParserExtensions::MatchAndAddDfa(text, self, CreateTerminal, ${ruleId}, ${uniqueId}, ${dfaId}, NodeStructure::Token, ${dfaMethodName}, &mut currentOffset, &mut hasCommitted, &mut localMaxOffset, &mut results, lastStructuralResultsCount, &mut panicked, isRoot, &mut *ctx, ${getRecoveryErrorExpr(rule, `"Expected match for pattern"`)})`)}`;
      }
      if (rule.type === 'element') {
        const subName = sanitize(rule.value.name);
        childElements.add(subName);
        return `
                // ${getRuleComment(rule)}
                ${matchAndCheck(`ParserExtensions::ParseAndAddElement(text, self, CreateTerminal, ${ruleId}, ${uniqueId}, |text, offset, memo, ctx| self.Parse${subName}(text, offset, memo, ctx), &mut *memo, &mut currentOffset, &mut hasCommitted, &mut localMaxOffset, &mut results, lastStructuralResultsCount, &mut panicked, isRoot, &mut *ctx, ${getRecoveryErrorExpr(rule, `"Expected sub-element ${rule.value.name}"`)})`)}`;
      }
      if (rule.type === 'choice') {
        const patterns = rule.value as any[];
        const baseErrorsVar = `baseErrors_${ruleId}`;
        const expectedDesc = patterns.map(p => SyntaxElement.getPatternDescription(p)).join(', ');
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
                if !choiceMatched_${ruleId}${keywordDispatch ? ` && (${keywordDispatch.maskVar} & (1u64 << ${altIdx})) != 0` : ''} {
                    ${spec.code.trim()}
                    if ${spec.matchedName} {
                        let branchErrorsCount_${sId}: i32 = ctx.RecoveredErrors.len() as i32 - ${baseErrorsVar};
                        if branchErrorsCount_${sId} == 0 {
                            ${getAddNodeIfValidCode(spec.parsedNodeName)}
                            currentOffset = ${spec.newOffsetName};
                            hasCommitted = true;
                            choiceMatched_${ruleId} = true;
                        } else {
                            if backupNode_${ruleId}.is_none() {
                                backupNode_${ruleId} = ${spec.parsedNodeName}.clone();
                                backupOffset_${ruleId} = ${spec.newOffsetName};
                                backupErrors_${ruleId} = Some(ctx.RecoveredErrors[${baseErrorsVar} as usize..(${baseErrorsVar} + branchErrorsCount_${sId}) as usize].to_vec());
                            }
                            ${truncate(baseErrorsVar, `branchErrorsCount_${sId}`)}
                        }
                    } else {
                        ${truncate(baseErrorsVar)}
                    }
                }`);
        });
        return `
                // ${getRuleComment(rule)}
                if !panicked {
                    let startOffset_${ruleId}: i32 = currentOffset;
                    let _ = startOffset_${ruleId};
                    let mut choiceMatched_${ruleId}: bool = false;
                    let ${baseErrorsVar}: i32 = ctx.RecoveredErrors.len() as i32;
                    ${keywordDispatch ? keywordDispatch.decl : ''}
                    let mut backupNode_${ruleId}: ${GREEN_REF} = None;
                    let mut backupOffset_${ruleId}: i32 = -1;
                    let mut backupErrors_${ruleId}: Option<Vec<ParseError>> = None;
${choiceChecks.join('\n')}
                    if !choiceMatched_${ruleId} && backupNode_${ruleId}.is_some() {
                        ${getAddNodeIfValidCode(`backupNode_${ruleId}`)}
                        currentOffset = backupOffset_${ruleId};
                        hasCommitted = true;
                        if let Some(errors) = backupErrors_${ruleId}.take() {
                            ctx.RecoveredErrors.extend(errors);
                        }
                        choiceMatched_${ruleId} = true;
                    }
                    if !choiceMatched_${ruleId} {
                        ${truncate(baseErrorsVar)}
                        ${tryRecover(`"${escapeString(expectedMsg)}"`)}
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
                // ${getRuleComment(rule)}
                if !panicked {
                    let startOffset_${ruleId}: i32 = currentOffset;
                    let ${escErrorsVar}: i32 = ctx.RecoveredErrors.len() as i32;
                    ${spec.code.trim()}
                    if ${spec.matchedName} {
                        ${getAddNodeIfValidCode(spec.parsedNodeName)}
                        currentOffset = ${spec.newOffsetName};
                    } else {
                        ${truncate(escErrorsVar)}
                        currentOffset = startOffset_${ruleId};
                    }
                }`;
        }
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
                            let ${escErrorsVar}_branch: i32 = ctx.RecoveredErrors.len() as i32;
                            let savedOffset_${sId}: i32 = currentOffset;
                            ${spec.code.trim()}
                            let mut isBranchMatched_${sId}: bool = false;
                            if ${spec.matchedName} && ${spec.newOffsetName} > savedOffset_${sId} {
                                matchedValidationVar_${ruleId} = true;
                                matchedItems_${ruleId}[${idx}] = true;
                                ${getAddNodeIfValidCode(spec.parsedNodeName)}
                                currentOffset = ${spec.newOffsetName};
                                isBranchMatched_${sId} = true;
                            } else {
                                ${truncate(`${escErrorsVar}_branch`)}
                                currentOffset = savedOffset_${sId};
                            }

                            if isBranchMatched_${sId} {
                                continue;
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
                            allRequiredMatched_${ruleId} = false;
                            missingLabel_${ruleId} = "${escapeString(name)}".to_string();
                        }`);
          });
        }

        const validationBlock = requiredChecks.length > 0 ? `
                    let mut allRequiredMatched_${ruleId}: bool = true;
                    let mut missingLabel_${ruleId}: String = String::new();
                    ${requiredChecks.join('\n')}
                    if !allRequiredMatched_${ruleId} {
                        results.truncate(initialResultsCount_${ruleId});
                        currentOffset = startOffset_${ruleId};
                        ${tryRecover(`&format!("Missing required element in unordered list: {}", missingLabel_${ruleId})`, `startOffset_${ruleId}`)}
                    }
        ` : '';

        return `
                // ${getRuleComment(rule)}
                if !panicked {
                    let startOffset_${ruleId}: i32 = currentOffset;
                    let _ = startOffset_${ruleId};
                    let initialResultsCount_${ruleId}: usize = results.len();
                    let _ = initialResultsCount_${ruleId};
                    let mut matchedItems_${ruleId}: Vec<bool> = vec![false; ${patterns.length}];
                    let mut matchedValidationVar_${ruleId}: bool = true;

                    while matchedValidationVar_${ruleId} && currentOffset < text.Length() {
                        matchedValidationVar_${ruleId} = false;
                        ${branchChecks.join('\n')}
                    }
                    ${validationBlock}
                }`;
      }
      if (rule.type === 'zeroOrMore') {
        const isArray = Array.isArray(rule.value);
        if (isArray) {
          const patterns = rule.value as any[];
          const escErrorsVar = `loopErrors_${ruleId}`;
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
                        if ${keywordDispatch ? `(${keywordDispatch.maskVar} & (1u64 << ${idx})) != 0` : 'true'} {
                            let beforeBranchOffset = currentOffset;
                            let ${escErrorsVar}_branch: i32 = ctx.RecoveredErrors.len() as i32;
                            ${spec.code.trim()}
                            if ${spec.matchedName} && ${spec.newOffsetName} > beforeBranchOffset {
                                matchedBranch = true;
                                matchedNode = ${spec.parsedNodeName}.clone();
                                branchNewOffset = ${spec.newOffsetName};
                            } else {
                                ${truncate(`${escErrorsVar}_branch`)}
                            }
                            if matchedBranch { return; }
                        }
            `);
          });

          return `
                // ${getRuleComment(rule)}
                if !panicked {
                    let startOffset_${ruleId}: i32 = currentOffset;
                    let _ = startOffset_${ruleId};
                    let startLoopOffset: i32 = currentOffset;
                    let mut loopResults: Vec<${GREEN_REF}> = Vec::with_capacity(8);
                    while currentOffset < text.Length() {
                        let mut matchedBranch: bool = false;
                        let mut matchedNode: ${GREEN_REF} = None;
                        let mut branchNewOffset: i32 = currentOffset;
                        ${keywordDispatch ? keywordDispatch.decl : ''}
                        (|| {
                            ${branchChecks.join('\n').trim()}
                        })();
                        if matchedBranch {
                            loopResults.push(matchedNode.clone());
                            currentOffset = branchNewOffset;
                        } else {
                            break;
                        }
                    }
                    if !loopResults.is_empty() {
                        results.push(Some(GreenNode::<NodeType>::Create(NodeType::None, NodeStructure::ZeroOrMore, GreenValue::Children(loopResults), ${ruleId}, currentOffset - startLoopOffset)));
                    }
                }`;
        }
        const sId = nextSpecId();
        const escErrorsVar = `loopErrors_${ruleId}`;
        let specificDfaName: string | undefined;
        if (rule.value instanceof RegExp) {
          specificDfaName = getOrCreateDfaMethod(rule.value, 'Spec', ruleId);
        }
        const spec = compileSpeculativeMatch(rule.value, ruleId, sId, childElements, specificDfaName, getOrCreateDfaMethod, getDfaId);
        return `
                // ${getRuleComment(rule)}
                if !panicked {
                    let startOffset_${ruleId}: i32 = currentOffset;
                    let _ = startOffset_${ruleId};
                    let startLoopOffset: i32 = currentOffset;
                    let mut loopResults: Vec<${GREEN_REF}> = Vec::with_capacity(8);
                    while currentOffset < text.Length() {
                        let beforeIterOffset = currentOffset;
                        let ${escErrorsVar}: i32 = ctx.RecoveredErrors.len() as i32;
                        ${spec.code.trim()}
                        if ${spec.matchedName} && ${spec.newOffsetName} > beforeIterOffset {
                            loopResults.push(${spec.parsedNodeName}.clone());
                            currentOffset = ${spec.newOffsetName};
                        } else {
                            ${truncate(escErrorsVar)}
                            break;
                        }
                    }
                    if !loopResults.is_empty() {
                        results.push(Some(GreenNode::<NodeType>::Create(NodeType::None, NodeStructure::ZeroOrMore, GreenValue::Children(loopResults), ${ruleId}, currentOffset - startLoopOffset)));
                    }
                }`;
      }
      if (rule.type === 'oneOrMore') {
        const isArray = Array.isArray(rule.value);
        const loopExpected = isArray
          ? (rule.value as any[]).map((p: any) => SyntaxElement.getPatternDescription(p)).join(' or ')
          : SyntaxElement.getPatternDescription(rule.value);
        const loopRecoverMsg = `"${escapeString(`Expected at least one occurrence of ${loopExpected}`)}"`;
        if (isArray) {
          const patterns = rule.value as any[];
          const escErrorsVar = `loopErrors_${ruleId}`;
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
                        if ${keywordDispatch ? `(${keywordDispatch.maskVar} & (1u64 << ${idx})) != 0` : 'true'} {
                            let beforeBranchOffset = currentOffset;
                            let ${escErrorsVar}_branch: i32 = ctx.RecoveredErrors.len() as i32;
                            ${spec.code.trim()}
                            if ${spec.matchedName} && ${spec.newOffsetName} > beforeBranchOffset {
                                matchedBranch = true;
                                matchedNode = ${spec.parsedNodeName}.clone();
                                branchNewOffset = ${spec.newOffsetName};
                            } else {
                                ${truncate(`${escErrorsVar}_branch`)}
                            }
                            if matchedBranch { return; }
                        }
            `);
          });

          return `
                // ${getRuleComment(rule)}
                if !panicked {
                    let startOffset_${ruleId}: i32 = currentOffset;
                    let _ = startOffset_${ruleId};
                    let startLoopOffset: i32 = currentOffset;
                    let mut loopResults: Vec<${GREEN_REF}> = Vec::with_capacity(8);
                    while currentOffset < text.Length() {
                        let mut matchedBranch: bool = false;
                        let mut matchedNode: ${GREEN_REF} = None;
                        let mut branchNewOffset: i32 = currentOffset;
                        ${keywordDispatch ? keywordDispatch.decl : ''}
                        (|| {
                            ${branchChecks.join('\n').trim()}
                        })();
                        if matchedBranch {
                            loopResults.push(matchedNode.clone());
                            currentOffset = branchNewOffset;
                        } else {
                            break;
                        }
                    }
                    if !loopResults.is_empty() {
                        results.push(Some(GreenNode::<NodeType>::Create(NodeType::None, NodeStructure::OneOrMore, GreenValue::Children(loopResults), ${ruleId}, currentOffset - startLoopOffset)));
                        hasCommitted = true;
                    } else {
                        ${tryRecover(loopRecoverMsg)}
                    }
                }`;
        }
        const sId = nextSpecId();
        const escErrorsVar = `loopErrors_${ruleId}`;
        let specificDfaName: string | undefined;
        if (rule.value instanceof RegExp) {
          specificDfaName = getOrCreateDfaMethod(rule.value, 'Spec', ruleId);
        }
        const spec = compileSpeculativeMatch(rule.value, ruleId, sId, childElements, specificDfaName, getOrCreateDfaMethod, getDfaId);
        return `
                // ${getRuleComment(rule)}
                if !panicked {
                    let startOffset_${ruleId}: i32 = currentOffset;
                    let _ = startOffset_${ruleId};
                    let startLoopOffset: i32 = currentOffset;
                    let mut loopResults: Vec<${GREEN_REF}> = Vec::with_capacity(8);
                    while currentOffset < text.Length() {
                        let beforeIterOffset = currentOffset;
                        let ${escErrorsVar}: i32 = ctx.RecoveredErrors.len() as i32;
                        ${spec.code.trim()}
                        if ${spec.matchedName} && ${spec.newOffsetName} > beforeIterOffset {
                            loopResults.push(${spec.parsedNodeName}.clone());
                            currentOffset = ${spec.newOffsetName};
                        } else {
                            ${truncate(escErrorsVar)}
                            break;
                        }
                    }
                    if !loopResults.is_empty() {
                        results.push(Some(GreenNode::<NodeType>::Create(NodeType::None, NodeStructure::OneOrMore, GreenValue::Children(loopResults), ${ruleId}, currentOffset - startLoopOffset)));
                        hasCommitted = true;
                    } else {
                        ${tryRecover(loopRecoverMsg)}
                    }
                }`;
      }
      if (rule.type === 'not') {
        const escErrorsVar = `notErrors_${ruleId}`;
        const isArray = Array.isArray(rule.value);

        let seqCode = '';
        let finalMatchCheck = '';
        if (isArray) {
          const patterns = rule.value as any[];
          seqCode = `let mut seqMatched_${ruleId}: bool = true;\n`;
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
                        if ${spec.matchedName} { currentOffset = ${spec.newOffsetName}; } else { seqMatched_${ruleId} = false; }
                    }
            `;
            } else {
              seqCode += `
                    if seqMatched_${ruleId} {
                        ${spec.code.trim()}
                        if ${spec.matchedName} { currentOffset = ${spec.newOffsetName}; } else { seqMatched_${ruleId} = false; }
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

        let triviaSkipCode = '';
        if (SyntaxElement.defaultLeadingTrivia instanceof SyntaxElement) {
          const triviaName = sanitize(SyntaxElement.defaultLeadingTrivia.name);
          childElements.add(triviaName);
          triviaSkipCode = `
                    let skipRes_${ruleId} = self.Parse${triviaName}(text, scanOffset_${ruleId}, memo, ctx);
                    if let Some(skipRes) = &skipRes_${ruleId} { if skipRes.Success { scanOffset_${ruleId} = skipRes.NewOffset; } }`;
        } else if (SyntaxElement.defaultLeadingTrivia instanceof RegExp) {
          const dfaName = getOrCreateDfaMethod(SyntaxElement.defaultLeadingTrivia, 'Spec', ruleId);
          triviaSkipCode = `
                    if let Some(matchedVal_${ruleId}) = ${dfaName}(text, scanOffset_${ruleId}) { scanOffset_${ruleId} += matchedVal_${ruleId}.chars().count() as i32; }`;
        } else if (typeof SyntaxElement.defaultLeadingTrivia === 'string') {
          const escTrivia = escapeString(SyntaxElement.defaultLeadingTrivia);
          triviaSkipCode = `
                    if ParserExtensions::MatchLiteral(text, scanOffset_${ruleId}, "${escTrivia}", ${charLength(SyntaxElement.defaultLeadingTrivia)}, false) { scanOffset_${ruleId} += ${charLength(SyntaxElement.defaultLeadingTrivia)}; }`;
        }

        const forbiddenDesc = `Forbidden pattern${Array.isArray(rule.value) ? ' sequence' : ''} matched: ${(Array.isArray(rule.value) ? rule.value : [rule.value]).map((p: any) => SyntaxElement.getPatternDescription(p)).join(' ')}`;
        return `
                // ${getRuleComment(rule)}
                if !panicked {
                    let ${escErrorsVar}: i32 = ctx.RecoveredErrors.len() as i32;
                    let backupOffset_${ruleId}: i32 = currentOffset;
                    let mut scanOffset_${ruleId}: i32 = currentOffset;
                    // ----- SKIP TRIVIA START -----
                    ${triviaSkipCode.trim()}
                    // ----- SKIP TRIVIA END -----
                    currentOffset = scanOffset_${ruleId};
                    ${seqCode.trim()}
                    currentOffset = backupOffset_${ruleId};
                    if ${finalMatchCheck} {
                        ${truncate(escErrorsVar)}
                        ${doReturn(`Some(ParseResult { Success: false, Error: Some("${escapeString(forbiddenDesc)}".to_string()), NewOffset: backupOffset_${ruleId}, DependencyLimit: localMaxOffset, RuleId: ${ruleId}, ..Default::default() })`)}
                    } else {
                        ${truncate(escErrorsVar)}
                    }
                }`;
      }
      if (rule.type === 'assert') {
        const escErrorsVar = `assertErrors_${ruleId}`;
        const isArray = Array.isArray(rule.value);

        let seqCode = '';
        let finalMatchCheck = '';
        if (isArray) {
          const patterns = rule.value as any[];
          seqCode = `let mut seqMatched_${ruleId}: bool = true;\n`;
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
                        if ${spec.matchedName} { currentOffset = ${spec.newOffsetName}; } else { seqMatched_${ruleId} = false; }
                    }
            `;
            } else {
              seqCode += `
                    if seqMatched_${ruleId} {
                        ${spec.code.trim()}
                        if ${spec.matchedName} { currentOffset = ${spec.newOffsetName}; } else { seqMatched_${ruleId} = false; }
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

        let triviaSkipCode = '';
        if (SyntaxElement.defaultLeadingTrivia instanceof SyntaxElement) {
          const triviaName = sanitize(SyntaxElement.defaultLeadingTrivia.name);
          childElements.add(triviaName);
          triviaSkipCode = `
                    let skipRes_${ruleId} = self.Parse${triviaName}(text, scanOffset_${ruleId}, memo, ctx);
                    if let Some(skipRes) = &skipRes_${ruleId} { if skipRes.Success { scanOffset_${ruleId} = skipRes.NewOffset; } }`;
        } else if (SyntaxElement.defaultLeadingTrivia instanceof RegExp) {
          const dfaName = getOrCreateDfaMethod(SyntaxElement.defaultLeadingTrivia, 'Spec', ruleId);
          triviaSkipCode = `
                    if let Some(matchedVal_${ruleId}) = ${dfaName}(text, scanOffset_${ruleId}) { scanOffset_${ruleId} += matchedVal_${ruleId}.chars().count() as i32; }`;
        } else if (typeof SyntaxElement.defaultLeadingTrivia === 'string') {
          const escTrivia = escapeString(SyntaxElement.defaultLeadingTrivia);
          triviaSkipCode = `
                    let litTrivia_${ruleId} = "${escTrivia}";
                    if ParserExtensions::MatchLiteral(text, scanOffset_${ruleId}, litTrivia_${ruleId}, ${charLength(SyntaxElement.defaultLeadingTrivia)}, false) { scanOffset_${ruleId} += ${charLength(SyntaxElement.defaultLeadingTrivia)}; }`;
        }

        const assertionDesc = `Assertion${Array.isArray(rule.value) ? ' sequence' : ''} failed: expected ${(Array.isArray(rule.value) ? rule.value : [rule.value]).map((p: any) => SyntaxElement.getPatternDescription(p)).join(' ')}`;
        return `
                // ${getRuleComment(rule)}
                if !panicked {
                    let ${escErrorsVar}: i32 = ctx.RecoveredErrors.len() as i32;
                    let backupOffset_${ruleId}: i32 = currentOffset;
                    let mut scanOffset_${ruleId}: i32 = currentOffset;
                    // ----- SKIP TRIVIA START -----
                    ${triviaSkipCode.trim()}
                    // ----- SKIP TRIVIA END -----
                    currentOffset = scanOffset_${ruleId};
                    ${seqCode.trim()}
                    currentOffset = backupOffset_${ruleId};
                    if !${finalMatchCheck} {
                        ${truncate(escErrorsVar)}
                        ${tryRecover(`"${escapeString(assertionDesc)}"`)}
                    } else {
                        ${truncate(escErrorsVar)}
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
          let code = `let mut ${indexVar}: i32 = -1;
                    let mut ${nodeVar}: ${GREEN_REF} = None;
                    let mut ${offsetVar}: i32 = currentOffset;`;
          alternatives.forEach((alt, i) => {
            const sId = nextSpecId();
            let dfaName: string | undefined;
            if (alt instanceof RegExp) {
              dfaName = getOrCreateDfaMethod(alt, 'Spec', ruleId);
            }
            const spec = compileSpeculativeMatch(alt, ruleId, sId, childElements, dfaName, getOrCreateDfaMethod, getDfaId);
            code += `
                    ${i === 0 ? '' : `if ${indexVar} < 0 {`}
                    {
                        let altErrors_${sId}: i32 = ctx.RecoveredErrors.len() as i32;
                        ${spec.code.trim()}
                        if ${spec.matchedName} {
                            ${indexVar} = ${i};
                            ${nodeVar} = ${spec.parsedNodeName}.clone();
                            ${offsetVar} = ${spec.newOffsetName};
                        } else {
                            ${truncate(`altErrors_${sId}`)}
                        }
                    }
                    ${i === 0 ? '' : '}'}`;
          });
          return { code, indexVar, nodeVar, offsetVar };
        };

        const addValidNode = (nodeVar: string) => getAddNodeIfValidCode(nodeVar, 'listResults');

        const commitItem = (attempt: { indexVar: string; nodeVar: string; offsetVar: string }) => `
                        listCount_${ruleId} += 1;
                        listSeen_${ruleId}[${attempt.indexVar} as usize] = true;
                        ${addValidNode(attempt.nodeVar)}
                        currentOffset = ${attempt.offsetVar};`;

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
                let mut missingLabel_${ruleId}: String = String::new();
                ${requiredIndices.map(idx => `if missingLabel_${ruleId}.is_empty() && !listSeen_${ruleId}[${idx}] { missingLabel_${ruleId} = "${escapeString(altName(alternatives[idx]))}".to_string(); }`).join('\n                ')}
                if listCount_${ruleId} > 0 && !missingLabel_${ruleId}.is_empty() {
                    listOk_${ruleId} = false;
                    currentOffset = startOffset_${ruleId};
                    ${truncate(escErrorsVar)}
                    ${tryRecover(`&format!("Missing required element in separated list: {}", missingLabel_${ruleId})`, `startOffset_${ruleId}`)}
                }`;

        return `
                // ${getRuleComment(rule)}
                if !panicked {
                    let startOffset_${ruleId}: i32 = currentOffset;
                    let mut listResults: Vec<${GREEN_REF}> = Vec::with_capacity(8);
                    let ${escErrorsVar}: i32 = ctx.RecoveredErrors.len() as i32;
                    ${requiredIndices.length === 0 ? `let _ = ${escErrorsVar};` : ''}
                    let mut listCount_${ruleId}: i32 = 0;
                    let mut listSeen_${ruleId}: [bool; ${alternatives.length}] = [false; ${alternatives.length}];
                    let ${allowLeading ? 'mut ' : ''}firstItemDone_${ruleId}: bool = false;
                    ${allowLeading ? `{
                        let leadErrors_${ruleId}: i32 = ctx.RecoveredErrors.len() as i32;
                        ${specSep.code.trim()}
                        if ${specSep.matchedName} {
                            let leadSepOffset_${ruleId}: i32 = ${specSep.newOffsetName};
                            let leadSepNode_${ruleId}: ${GREEN_REF} = ${specSep.parsedNodeName}.clone();
                            currentOffset = leadSepOffset_${ruleId};
                            ${leadAttempt.code}
                            currentOffset = startOffset_${ruleId};
                            if ${leadAttempt.indexVar} >= 0 {
                                ${addValidNode(`leadSepNode_${ruleId}`)}
                                ${commitItem(leadAttempt)}
                                firstItemDone_${ruleId} = true;
                            } else {
                                ${truncate(`leadErrors_${ruleId}`)}
                            }
                        }
                    }` : ''}

                    if !firstItemDone_${ruleId} {
                        let firstErrors_${ruleId}: i32 = ctx.RecoveredErrors.len() as i32;
                        ${firstAttempt.code}
                        if ${firstAttempt.indexVar} >= 0 {
                            ${commitItem(firstAttempt)}
                        } else {
                            // Zero-or-more: an empty list is valid (e.g. {} or []).
                            ${truncate(`firstErrors_${ruleId}`)}
                        }
                    }

                    while currentOffset < text.Length() {
                        let beforeSepOffset_${ruleId}: i32 = currentOffset;
                        let sepErrors_${ruleId}: i32 = ctx.RecoveredErrors.len() as i32;
                        ${specSep.code.trim()}
                        if !${specSep.matchedName} {
                            ${truncate(`sepErrors_${ruleId}`)}
                            break;
                        }
                        let sepNodeOffset_${ruleId}: i32 = ${specSep.newOffsetName};
                        let sepNode_${ruleId}: ${GREEN_REF} = ${specSep.parsedNodeName}.clone();
                        currentOffset = sepNodeOffset_${ruleId};
                        let itemErrors_${ruleId}: i32 = ctx.RecoveredErrors.len() as i32;
                        ${loopAttempt.code}
                        currentOffset = beforeSepOffset_${ruleId};
                        if ${loopAttempt.indexVar} >= 0 {
                            ${addValidNode(`sepNode_${ruleId}`)}
                            ${commitItem(loopAttempt)}
                            if currentOffset <= beforeSepOffset_${ruleId} { break; }
                        } else {
                            ${truncate(`itemErrors_${ruleId}`)}
                            ${allowTrailing ? `${addValidNode(`sepNode_${ruleId}`)}
                            currentOffset = sepNodeOffset_${ruleId};` : `${truncate(`sepErrors_${ruleId}`)}`}
                            break;
                        }
                    }

                    let ${requiredIndices.length === 0 ? '' : 'mut '}listOk_${ruleId}: bool = true;
                    ${requiredCheck}

                    if listOk_${ruleId} && !listResults.is_empty() {
                        results.push(Some(GreenNode::<NodeType>::Create(NodeType::None, NodeStructure::ZeroOrMore, GreenValue::Children(listResults), ${ruleId}, currentOffset - startOffset_${ruleId})));
                    }
                }`;
      }
      if (rule.type === 'eof') {
        return `
                // ${getRuleComment(rule)}
                if !panicked {
                    let startOffset_${ruleId}: i32 = currentOffset;
                    let _ = startOffset_${ruleId};
                    localMaxOffset = localMaxOffset.max(currentOffset + 1);
                    if currentOffset == text.Length() {
                        results.push(Some(GreenNode::<NodeType>::Create(NodeType::None, NodeStructure::Eof, GreenValue::None, ${ruleId}, 0)));
                    } else {
                        ${tryRecover(`"Expected EOF"`)}
                    }
                }`;
      }
      return '                // Unsupported rule type';
    }).map((codeBlock, idx) => {
      const rule = el.rules[idx];
      const uniqueId = rule.uniqueId ?? rule.id;
      const ruleResultVar = `ruleResult_${uniqueId}`;
      const ruleReturnVar = `ruleReturn_${uniqueId}`;
      const ruleLabel = `rule_${uniqueId}`;

      // Mirror the TS engine's forceRecover handling: the flag propagates into
      // children once an ancestor committed, but choice/optional/trivia/loops
      // reset it (oneOrMore keeps it for the first iteration only).
      let inner = codeBlock;
      let forceOpen = '';
      let forceClose = '';
      if (RuleHelper.resetsForceRecover(rule)) {
        forceOpen = `let savedForce_${uniqueId} = ctx.ForceRecover;
            ctx.ForceRecover = false;`;
        forceClose = `ctx.ForceRecover = savedForce_${uniqueId};`;
      } else if (rule.type === 'oneOrMore') {
        forceOpen = `let savedForce_${uniqueId} = ctx.ForceRecover;
            let mut forceIteration_${uniqueId}: i32 = 0;`;
        forceClose = `ctx.ForceRecover = savedForce_${uniqueId};`;
        inner = codeBlock.replace(
          /while currentOffset < text\.Length\(\)\s*\{/,
          (m) => `${m}
                        ctx.ForceRecover = forceIteration_${uniqueId} == 0 && savedForce_${uniqueId};
                        forceIteration_${uniqueId} += 1;`
        );
      }

      return `
                let mut ${ruleResultVar}: ${PARSE_RESULT} = None;
                let mut ${ruleReturnVar}: bool = false;
                {
                    let prevForceRecover_${uniqueId} = ctx.ForceRecover;
                    ctx.ForceRecover = prevForceRecover_${uniqueId} || hasCommitted;
                    ctx.ActiveRuleStack.push(${uniqueId});
                    '${ruleLabel}: {
                        ${forceOpen}
                        ${inner}
                        ${forceClose}
                    }
                    ctx.ActiveRuleStack.pop();
                    ctx.ForceRecover = prevForceRecover_${uniqueId};
                }
                if ${ruleReturnVar} { return ${ruleResultVar}; }`;
    }).join('\n');

    const instantiator = `Some(GreenNode::<NodeType>::Create(NodeType::${elName}, NodeStructure::Node, GreenValue::Children(results), ruleId, currentOffset - offset))`;
    // With the profiler disabled the wrapper disappears entirely.
    const methodOpener = includeProfiler
      ? `    pub fn Parse${elName}(&self, text: &dyn ITextDocument, offset: i32, memo: &mut dyn MemoIndex<NodeType>, ctx: &mut ParserContext) -> ${PARSE_RESULT} {
        // Cooperative cancellation: one token read per element attempt.
        ctx.CheckCancellation(offset);
        // Profiling lives in a thin wrapper so the parse path stays unindented
        // and unchanged.
        if !ctx.Profile {
            return self.Parse${elName}Core(text, offset, memo, ctx);
        }
        ctx.BeginProfile("${elName}", offset);
        let result = self.Parse${elName}Core(text, offset, memo, ctx);
        ctx.EndProfile();
        result
    }

    fn Parse${elName}Core(&self, text: &dyn ITextDocument, offset: i32, memo: &mut dyn MemoIndex<NodeType>, ctx: &mut ParserContext) -> ${PARSE_RESULT} {
        let ruleId: i32 = ${el.id};`
      : `    pub fn Parse${elName}(&self, text: &dyn ITextDocument, offset: i32, memo: &mut dyn MemoIndex<NodeType>, ctx: &mut ParserContext) -> ${PARSE_RESULT} {
        // Cooperative cancellation: one token read per element attempt.
        ctx.CheckCancellation(offset);
        let ruleId: i32 = ${el.id};`;

    const memoHitProfiler = includeProfiler
      ? `
                if ctx.Profile {
                    if let Some(top) = ctx.ProfileStack.last_mut() { top.CacheHit = true; }
                }`
      : '';

    return `${methodOpener}
        if let Some(cached) = memo.TryGet(ruleId, offset) {
            if let Some(errors) = &cached.RecoveredErrors {
                // Mirror the TS engine: the cached errors were already added
                // to ctx by the original parse, so re-adding them blindly
                // duplicates every recovered error on a memo hit.
                for err in errors {
                    let mut alreadyKnown = false;
                    for existing in &ctx.RecoveredErrors {
                        if existing.Offset == err.Offset && existing.Message == err.Message {
                            alreadyKnown = true;
                            break;
                        }
                    }
                    if !alreadyKnown {
                        ctx.RecoveredErrors.push(err.clone());
                    }
                }
            }${memoHitProfiler}
            return Some(cached);
        }
        let mut currentOffset: i32 = offset;
        let mut localMaxOffset: i32 = offset;
        let mut results: Vec<${GREEN_REF}> = Vec::with_capacity(${el.rules.length});
        let mut panicked: bool = false;
        let mut hasCommitted: bool = false;
        let initialErrorsLength: i32 = ctx.RecoveredErrors.len() as i32;
        let isRoot: bool = ${el === rootElement ? 'true' : 'false'};
        let _ = panicked;
        let _ = hasCommitted;
        let _ = isRoot;

        let lastStructuralOffset: i32 = offset;
        let mut lastStructuralResultsCount: i32 = 0;
        let _ = lastStructuralOffset;
        let _ = lastStructuralResultsCount;
${ruleBlocks}
        let mut recoveredErrors: Option<Vec<ParseError>> = None;
        if ctx.RecoveredErrors.len() as i32 > initialErrorsLength {
            recoveredErrors = Some(ctx.RecoveredErrors[initialErrorsLength as usize..].to_vec());
        }
        let nextRes = ParseResult {
            Success: true,
            Node: ${instantiator},
            NewOffset: currentOffset,
            DependencyLimit: localMaxOffset,
            RuleId: ruleId,
            RecoveredErrors: recoveredErrors,
            ..Default::default()
        };
        memo.Set(ruleId, offset, nextRes.clone());
        Some(nextRes)
    }`;
  }).join('\n\n');

  const combinedRegexes = Array.from(new Set([...regexFields, ...speculativeRegexes]));

  const ruleCasesList: string[] = elements.map(el => {
    const elName = sanitize(el.name);
    return `        ${el.id} => { return parser.Parse${elName}(text, offset, memo, ctx); }`;
  });
  const seenRuleCaseIds = new Set<number>();
  for (const rule of rules) {
    if (seenRuleCaseIds.has(rule.id)) continue;
    seenRuleCaseIds.add(rule.id);
    if (rule.type === 'element' && rule.value instanceof SyntaxElement) {
      ruleCasesList.push(`        ${rule.id} => { return parser.Parse${sanitize(rule.value.name)}(text, offset, memo, ctx); }`);
    } else if (rule.type === 'literal') {
      const lit = escapeString(rule.value);
      ruleCasesList.push(`        ${rule.id} => {
            if ParserExtensions::MatchLiteral(text, offset, "${lit}", ${charLength(rule.value)}, false) {
                return Some(ParseResult { Success: true, NewOffset: offset + ${charLength(rule.value)}, ..Default::default() });
            }
            return None;
        }`);
    } else if (rule.type === 'caseInsensitiveLiteral') {
      const lit = escapeString(rule.value.source);
      ruleCasesList.push(`        ${rule.id} => {
            if ParserExtensions::MatchLiteral(text, offset, "${lit}", ${charLength(rule.value.source)}, true) {
                return Some(ParseResult { Success: true, NewOffset: offset + ${charLength(rule.value.source)}, ..Default::default() });
            }
            return None;
        }`);
    } else if (rule.type === 'regex') {
      const dfaMethodName = getOrCreateDfaMethod(rule.value, 'Rule', rule.id);
      ruleCasesList.push(`        ${rule.id} => {
            if let Some(mval_${rule.id}) = ${dfaMethodName}(text, offset) {
                return Some(ParseResult { Success: true, NewOffset: offset + mval_${rule.id}.chars().count() as i32, ..Default::default() });
            }
            return None;
        }`);
    } else if (rule.type === 'eof') {
      ruleCasesList.push(`        ${rule.id} => {
            if offset == text.Length() {
                return Some(ParseResult { Success: true, NewOffset: offset, ..Default::default() });
            }
            return None;
        }`);
    } else if (RuleHelper.canServeAsRecoverySync(rule)) {
      // A loop can serve as a recovery sync point: it matches when any of its
      // items matches. Single-element loops dispatch directly; multi-item
      // loops try each element item in order.
      const items = (Array.isArray(rule.value) ? rule.value : [rule.value])
        .map((item: any) => SyntaxElement.unwrapPattern(item))
        .filter((item: any) => item instanceof SyntaxElement);
      const uniqueItems: SyntaxElement[] = [];
      for (const item of items) {
        if (!uniqueItems.some(existing => existing.name === item.name)) uniqueItems.push(item);
      }
      // A loop iteration only counts when it advances, so a sync candidate
      // from a loop must advance too (an optional rule may legitimately match
      // nothing).
      const needsProgress = RuleHelper.isLoop(rule);
      const progressCheck = (varName: string) => needsProgress ? ` && ${varName}.as_ref().unwrap().NewOffset > offset` : '';
      if (uniqueItems.length === 1) {
        const resVar = `res_${rule.id}`;
        if (needsProgress) {
          ruleCasesList.push(`        ${rule.id} => {
            let ${resVar} = parser.Parse${sanitize(uniqueItems[0].name)}(text, offset, memo, ctx);
            if ${resVar}.is_some() && ${resVar}.as_ref().unwrap().Success${progressCheck(resVar)} {
                return ${resVar};
            }
            return None;
        }`);
        } else {
          ruleCasesList.push(`        ${rule.id} => { return parser.Parse${sanitize(uniqueItems[0].name)}(text, offset, memo, ctx); }`);
        }
      } else if (uniqueItems.length > 1) {
        const attempts = uniqueItems.map(item =>
          `            ${resName(rule)} = parser.Parse${sanitize(item.name)}(text, offset, memo, ctx);
            if ${resName(rule)}.is_some() && ${resName(rule)}.as_ref().unwrap().Success${progressCheck(resName(rule))} {
                return ${resName(rule)};
            }`
        ).join('\n');
        ruleCasesList.push(`        ${rule.id} => {
            let mut ${resName(rule)}: ${PARSE_RESULT};
${attempts}
            return None;
        }`);
      }
    }
  }
  function resName(rule: any): string { return `res_${rule.id}`; }
  const ruleCases = ruleCasesList.join('\n');

  const acceptCases = visibleParserElements.map(el => {
    const elName = sanitize(el.name);
    return `            NodeType::${elName} => visitor.Visit${elName}(n),`;
  }).join('\n');
  const acceptRewriterCases = visibleParserElements.map(el => {
    const elName = sanitize(el.name);
    return `            NodeType::${elName} => rewriter.Visit${elName}(n),`;
  }).join('\n');

  const greenNodeCreateCode = `impl GreenNode<NodeType> {
    /// Interned green node creation: the cache is keyed by the structural key
    /// (type, structure, width, value identity) exactly like the C# one, and
    /// holds Weak references so unused greens drop.
    pub fn Create(nodeType: NodeType, structure: NodeStructure, value: GreenValue<NodeType>, ruleId: i32, width: i32) -> GreenNodeRef<NodeType> {
        GREEN_NODE_CACHE.with(|cache| {
            let mut cache = cache.borrow_mut();
            let key = GreenNodeKey::new(nodeType, structure, width, value.clone());
            if let Some(weak) = cache.get(&key) {
                if let Some(existing) = weak.upgrade() {
                    return existing;
                }
            }
            let newNode = Rc::new(GreenNode::<NodeType>::new(value, ruleId, width, nodeType, structure, NewSyntaxGreenNode));
            cache.insert(key, Rc::downgrade(&newNode));
            ADDED_SINCE_PRUNE.with(|added| {
                let mut count = added.get();
                count += 1;
                added.set(count);
                if count > 5000 {
                    cache.retain(|_, weak| weak.upgrade().is_some());
                    added.set(0);
                }
            });
            newNode
        })
    }

    pub fn CreateTerminal(structure: NodeStructure, value: &str, ruleId: i32, width: i32) -> GreenNodeRef<NodeType> {
        GreenNode::<NodeType>::Create(NodeType::None, structure, GreenValue::Text(value.to_string()), ruleId, width)
    }

    pub fn FromLiteral(text: &str, ruleId: i32) -> GreenNodeRef<NodeType> {
        GreenNode::<NodeType>::Create(NodeType::None, NodeStructure::Literal, GreenValue::Text(text.to_string()), ruleId, text.chars().count() as i32)
    }

    pub fn FromText(text: &str, ruleId: i32) -> GreenNodeRef<NodeType> {
        GreenNode::<NodeType>::Create(NodeType::None, NodeStructure::Token, GreenValue::Text(text.to_string()), ruleId, text.chars().count() as i32)
    }

    pub fn FromInteger(value: i32, ruleId: i32) -> GreenNodeRef<NodeType> {
        let text = value.to_string();
        GreenNode::<NodeType>::Create(NodeType::None, NodeStructure::Token, GreenValue::Text(text.clone()), ruleId, text.chars().count() as i32)
    }

    pub fn FromFloat(value: f32, ruleId: i32) -> GreenNodeRef<NodeType> {
        let text = format!("{}", value);
        GreenNode::<NodeType>::Create(NodeType::None, NodeStructure::Token, GreenValue::Text(text.clone()), ruleId, text.chars().count() as i32)
    }

    pub fn FromByte(value: u8, ruleId: i32) -> GreenNodeRef<NodeType> {
        let text = value.to_string();
        GreenNode::<NodeType>::Create(NodeType::None, NodeStructure::Token, GreenValue::Text(text.clone()), ruleId, text.chars().count() as i32)
    }

    pub fn FromSByte(value: i8, ruleId: i32) -> GreenNodeRef<NodeType> {
        let text = value.to_string();
        GreenNode::<NodeType>::Create(NodeType::None, NodeStructure::Token, GreenValue::Text(text.clone()), ruleId, text.chars().count() as i32)
    }

    pub fn FromInt16(value: i16, ruleId: i32) -> GreenNodeRef<NodeType> {
        let text = value.to_string();
        GreenNode::<NodeType>::Create(NodeType::None, NodeStructure::Token, GreenValue::Text(text.clone()), ruleId, text.chars().count() as i32)
    }

    pub fn FromUInt16(value: u16, ruleId: i32) -> GreenNodeRef<NodeType> {
        let text = value.to_string();
        GreenNode::<NodeType>::Create(NodeType::None, NodeStructure::Token, GreenValue::Text(text.clone()), ruleId, text.chars().count() as i32)
    }

    pub fn FromInt32(value: i32, ruleId: i32) -> GreenNodeRef<NodeType> {
        let text = value.to_string();
        GreenNode::<NodeType>::Create(NodeType::None, NodeStructure::Token, GreenValue::Text(text.clone()), ruleId, text.chars().count() as i32)
    }

    pub fn FromUInt32(value: u32, ruleId: i32) -> GreenNodeRef<NodeType> {
        let text = value.to_string();
        GreenNode::<NodeType>::Create(NodeType::None, NodeStructure::Token, GreenValue::Text(text.clone()), ruleId, text.chars().count() as i32)
    }

    pub fn FromInt64(value: i64, ruleId: i32) -> GreenNodeRef<NodeType> {
        let text = value.to_string();
        GreenNode::<NodeType>::Create(NodeType::None, NodeStructure::Token, GreenValue::Text(text.clone()), ruleId, text.chars().count() as i32)
    }

    pub fn FromUInt64(value: u64, ruleId: i32) -> GreenNodeRef<NodeType> {
        let text = value.to_string();
        GreenNode::<NodeType>::Create(NodeType::None, NodeStructure::Token, GreenValue::Text(text.clone()), ruleId, text.chars().count() as i32)
    }

    pub fn FromSingle(value: f32, ruleId: i32) -> GreenNodeRef<NodeType> {
        let text = format!("{}", value);
        GreenNode::<NodeType>::Create(NodeType::None, NodeStructure::Token, GreenValue::Text(text.clone()), ruleId, text.chars().count() as i32)
    }

    pub fn FromDouble(value: f64, ruleId: i32) -> GreenNodeRef<NodeType> {
        let text = format!("{}", value);
        GreenNode::<NodeType>::Create(NodeType::None, NodeStructure::Token, GreenValue::Text(text.clone()), ruleId, text.chars().count() as i32)
    }

    pub fn FromBoolean(value: bool, ruleId: i32) -> GreenNodeRef<NodeType> {
        let text = if value { "true" } else { "false" };
        GreenNode::<NodeType>::Create(NodeType::None, NodeStructure::Token, GreenValue::Text(text.to_string()), ruleId, text.chars().count() as i32)
    }
}

fn NewSyntaxGreenNode(nodeType: NodeType, structure: NodeStructure, value: GreenValue<NodeType>, ruleId: i32, width: i32) -> GreenNodeRef<NodeType> {
    GreenNode::<NodeType>::Create(nodeType, structure, value, ruleId, width)
}

/// CreateTerminal is the CreateTerminalFunc the runtime calls back into.
pub fn CreateTerminal(structure: NodeStructure, value: &str, ruleId: i32, width: i32) -> GreenNodeRef<NodeType> {
    GreenNode::<NodeType>::CreateTerminal(structure, value, ruleId, width)
}

thread_local! {
    static GREEN_NODE_CACHE: RefCell<HashMap<GreenNodeKey<NodeType>, Weak<GreenNode<NodeType>>>> = RefCell::new(HashMap::new());
    static ADDED_SINCE_PRUNE: std::cell::Cell<i32> = std::cell::Cell::new(0);
}

pub fn GetNodeType(green: &GreenNodeRef<NodeType>) -> NodeType {
    green.TypeObject()
}

pub fn GetNodeTypeFromRed(node: &RedNodeRef<NodeType>) -> NodeType {
    node.TypeObject()
}

pub fn CreateRedNodeForNodeType(_nodeType: NodeType, green: GreenNodeRef<NodeType>, parent: Option<RedNodeRef<NodeType>>, offset: i32) -> RedNodeRef<NodeType> {
    // The C# dispatches on NodeType to a strongly typed red node class. The
    // Rust red tree is one node type, so the generated wrapper structs are
    // created on demand from this handle instead.
    CreateRedNode(green, parent, offset)
}

pub fn AddNodeIfValid<T>(results: &mut Vec<Option<GreenNodeRef<T>>>, node: Option<GreenNodeRef<T>>) {
    if let Some(n) = &node {
        if n.width > 0 || n.structure == NodeStructure::Eof {
            results.push(node);
        }
    }
}`;

  const parserCode = `${combinedRegexes.join('\n')}
#[derive(Clone, Copy, PartialEq, Eq, Hash, Debug)]
pub enum NodeType {
    None,
    ${customNodeTypes.join(',\n    ')},
}

pub type SyntaxGreenNode = GreenNode<NodeType>;
pub type SyntaxRedNode = RedNodeRef<NodeType>;
pub type GenericSyntaxRedNode = RedNodeRef<NodeType>;

${greenNodeCreateCode}

pub struct ${rootName}Parser;

impl ${rootName}Parser {
    pub fn new() -> Self {
        ${rootName}Parser
    }
}

impl Default for ${rootName}Parser {
    fn default() -> Self {
        ${rootName}Parser::new()
    }
}

pub static QueryInfo: std::sync::LazyLock<HashMap<i32, String>> = std::sync::LazyLock::new(|| {
    let mut m: HashMap<i32, String> = HashMap::new();
__RULE_TOKEN_NAMES_INIT__
    m
});

pub static RULE_ID_MAPPING: std::sync::LazyLock<HashMap<i32, i32>> = std::sync::LazyLock::new(|| {
    let mut m: HashMap<i32, i32> = HashMap::new();
${ruleIdMapping}
    m
});

pub static RULE_NEXT_SIBLINGS: std::sync::LazyLock<HashMap<i32, Vec<i32>>> = std::sync::LazyLock::new(|| {
    let mut m: HashMap<i32, Vec<i32>> = HashMap::new();
${ruleNextSiblingsMapping}
    m
});

pub static RULE_IS_LOOP: std::sync::LazyLock<HashSet<i32>> = std::sync::LazyLock::new(|| {
    let mut m: HashSet<i32> = HashSet::new();
${ruleIsLoopList}
    m
});

pub static RULE_FIRST_RANGES: std::sync::LazyLock<HashMap<i32, &'static [i32]>> = std::sync::LazyLock::new(|| {
    let mut m: HashMap<i32, &'static [i32]> = HashMap::new();
${ruleFirstRangesMapping}
    m
});

pub static RULE_EXPECTATIONS: std::sync::LazyLock<HashMap<i32, Vec<ExpectedRule>>> = std::sync::LazyLock::new(|| {
    let mut m: HashMap<i32, Vec<ExpectedRule>> = HashMap::new();
${ruleExpectationsMapping}
    m
});

// NodeType (the element's stable identity in a green node) to element id.
// GreenNode.RuleId cannot be used for this: the node cache key omits it.
pub static ELEMENT_RULE_IDS: std::sync::LazyLock<HashMap<NodeType, i32>> = std::sync::LazyLock::new(|| {
    let mut m: HashMap<NodeType, i32> = HashMap::new();
${elements.map(el => `    m.insert(NodeType::${sanitize(el.name)}, ${el.id});`).join('\n')}
    m
});

${keywordTrieFields.size > 0 ? Array.from(keywordTrieFields.values()).join('\n') + '\n' : ''}${buildDefaultTriviaCanMatch()}

impl IParserRunner<NodeType> for ${rootName}Parser {
    fn RuleIsLoop(&self) -> &HashSet<i32> { &RULE_IS_LOOP }
    fn RuleFirstRanges(&self) -> &HashMap<i32, &'static [i32]> { &RULE_FIRST_RANGES }
    fn RuleNextSiblings(&self) -> &HashMap<i32, Vec<i32>> { &RULE_NEXT_SIBLINGS }
    fn RuleIdMapping(&self) -> &HashMap<i32, i32> { &RULE_ID_MAPPING }
    fn RuleExpectations(&self) -> &HashMap<i32, Vec<ExpectedRule>> { &RULE_EXPECTATIONS }
    fn TryGetElementRuleId(&self, typeObject: NodeType) -> Option<i32> {
        ELEMENT_RULE_IDS.get(&typeObject).copied()
    }

    fn Parse(&self, text: &dyn ITextDocument, offset: i32, memo: &mut dyn MemoIndex<NodeType>, ctx: &mut ParserContext) -> ${PARSE_RESULT} {
        self.Parse${rootName}(text, offset, memo, ctx)
    }

    fn ParseRule(&self, ruleId: i32, text: &dyn ITextDocument, offset: i32, memo: &mut dyn MemoIndex<NodeType>, ctx: &mut ParserContext) -> ${PARSE_RESULT} {
        ParseRuleDispatch(self, ruleId, text, offset, memo, ctx)
    }
}

pub fn ParseRuleDispatch(parser: &${rootName}Parser, ruleId: i32, text: &dyn ITextDocument, offset: i32, memo: &mut dyn MemoIndex<NodeType>, ctx: &mut ParserContext) -> ${PARSE_RESULT} {
    match ruleId {
${ruleCases}
        _ => { return None; }
    }
}

impl ${rootName}Parser {
    pub fn ParseRule(&self, ruleId: i32, text: &dyn ITextDocument, offset: i32, memo: &mut dyn MemoIndex<NodeType>, ctx: &mut ParserContext) -> ${PARSE_RESULT} {
        ParseRuleDispatch(self, ruleId, text, offset, memo, ctx)
    }

${parserMethods}
}
`;

  let ruleTokenNamesInit = '';
  if (currentRuleTokenNames && currentRuleTokenNames.length > 0) {
    const seen = new Set<string>();
    const uniqueTokenNames: typeof currentRuleTokenNames = [];
    for (const item of currentRuleTokenNames) {
      // Keyed by rule id alone: rule ids repeat across elements and a map
      // literal with duplicate constant keys does not compile (the C#
      // Dictionary initializer would instead throw on the duplicate Add).
      const key = `${item.ruleId}`;
      if (!seen.has(key)) {
        seen.add(key);
        uniqueTokenNames.push(item);
      }
    }
    ruleTokenNamesInit = uniqueTokenNames.map(r => `    m.insert(${r.ruleId}, "${r.tokenName}".to_string());`).join('\n');
  }
  return parserCode.replace('__RULE_TOKEN_NAMES_INIT__', ruleTokenNamesInit);
}

/**
 * Generates the complete, self-contained Rust code string.
 */
export function generateFullRust(rootElement: SyntaxElement, options: { includeProfiler?: boolean } = {}): string {
  const includeProfiler = options.includeProfiler ?? false;
  const coreCode = generateCoreRustCode(includeProfiler);
  const parserCode = generateParserAndNodeRustCode(rootElement, 'syntaxengine', includeProfiler);
  const astCode = generateStronglyTypedNodeClasses(rootElement, 'syntaxengine');
  return `#![allow(non_snake_case, non_camel_case_types, dead_code, unused_variables, unused_mut, unused_imports, unused_parens)]

${coreCode}

// ---------------------------------------------------------------------------
// Specific grammar parser and red nodes
// ---------------------------------------------------------------------------
${parserCode}

${astCode}
`;
}

/**
 * Custom file export interface representing independent Rust compiler files.
 */
export interface GeneratedFile {
  name: string;
  content: string;
}

/**
 * Generates custom separate file splits so that core classes can stay
 * un-duplicated and strongly-typed nodes can reside in their own file.
 */
export function generateModularRust(
  rootElement: SyntaxElement,
  options: {
    includeProfiler?: boolean;
  } = {}
): GeneratedFile[] {
  const includeProfiler = options.includeProfiler ?? false;
  const rootName = sanitize(rootElement.name);
  const rootModuleName = rootName.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
  const files: GeneratedFile[] = [];

  // 1. Core classes file
  files.push({
    name: 'syntaxengine_core.rs',
    content: `#![allow(non_snake_case, non_camel_case_types, dead_code, unused_variables, unused_mut, unused_imports, unused_parens)]

${generateCoreRustCode(includeProfiler)}`
  });

  // 2. Parser specific file combined with strongly-typed AST nodes
  const parserCode = generateParserAndNodeRustCode(rootElement, 'syntaxengine', includeProfiler);
  const astCode = generateStronglyTypedNodeClasses(rootElement, 'syntaxengine');

  files.push({
    name: `${rootModuleName}_parser.rs`,
    content: `#![allow(non_snake_case, non_camel_case_types, dead_code, unused_variables, unused_mut, unused_imports, unused_parens)]

use super::syntaxengine_core::*;
use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::rc::{Rc, Weak};

${parserCode}

// region Strongly Typed AST Classes
${astCode}
// endregion
`
  });

  // 3. Module root
  files.push({
    name: 'mod.rs',
    content: `pub mod syntaxengine_core;
pub mod ${rootModuleName}_parser;

pub use syntaxengine_core::*;
pub use ${rootModuleName}_parser::*;
`
  });

  return files;
}

/**
 * Generates the core runtime independently for modular use. The profiler
 * members are omitted unless includeProfiler is set.
 */
export function generateCoreRustCode(includeProfiler: boolean = false): string {
  let template = rustCore;
  if (!includeProfiler) {
    template = template.replace(/[ \t]*\/\/ __PROFILER_START__[\s\S]*?\/\/ __PROFILER_END__\r?\n?/g, '');
  } else {
    // The markers are generation-only; never emit them.
    template = template.replace(/[ \t]*\/\/ __PROFILER_(START|END)__\r?\n?/g, '');
  }
  return template;
}

export class RustCodeGenerator extends BaseCodeGenerator {
  private includeProfiler: boolean;

  constructor(rootElement: SyntaxElement, includeProfiler: boolean = false) {
    super(rootElement);
    this.includeProfiler = includeProfiler;
  }

  public generate(): string {
    const coreCode = generateCoreRustCode(this.includeProfiler);
    const parserCode = generateParserAndNodeRustCode(this.rootElement, 'syntaxengine', this.includeProfiler);
    const astCode = generateStronglyTypedNodeClasses(this.rootElement, 'syntaxengine');
    return `${coreCode}

${parserCode}

${astCode}
`;
  }
}


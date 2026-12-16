import { SyntaxElement } from './syntax-element';
import javaCoreTemplate from './java-core.txt?raw';
import {
  sanitize,
  escapeString,
  collectElements,
  compileDFATransitions,
  formatChar
} from './codegen-core';

export interface GeneratedJavaFile {
  name: string;
  content: string;
}

/**
 * Emits the Java target: the runtime (java-core.txt), the element enum and the
 * parser. Java needs one public top-level type per file, so the output is a
 * file set rather than a single artifact.
 */
export function generateJavaFiles(rootElement: SyntaxElement, packageName = 'syntaxengine'): GeneratedJavaFile[] {
  const elements = collectElements(rootElement);
  const rootName = sanitize(rootElement.name);
  const usable = elements.filter(el => sanitize(el.name) !== '');

  const files: GeneratedJavaFile[] = [];
  files.push({ name: 'SyntaxEngineCore.java', content: javaCoreTemplate.replace(/__PACKAGE_NAME__/g, packageName) });

  const enumMembers = ['None', ...usable.map(el => sanitize(el.name))];
  files.push({
    name: 'NodeType.java',
    content: `package ${packageName};

public enum NodeType
{
    ${enumMembers.join(',\n    ')}
}
`
  });

  files.push({
    name: `${rootName}Parser.java`,
    content: generateParser(usable, rootElement, rootName, packageName)
  });
  return files;
}

function generateParser(elements: SyntaxElement[], rootElement: SyntaxElement, rootName: string, packageName: string): string {
  let uniqueIdCounter = 1;
  elements.forEach(el => {
    el.rules.forEach(rule => { rule.uniqueId = uniqueIdCounter++; });
  });

  const dfaMethods: string[] = [];
  const dfaNames = new Map<string, string>();
  function getDfaName(p: RegExp): string {
    const key = `${p.source}///${p.flags}`;
    let name = dfaNames.get(key);
    if (name) return name;
    name = `matchDfa_${dfaNames.size}`;
    dfaNames.set(key, name);
    dfaMethods.push(generateJavaDfaMethod(name, p));
    return name;
  }

  const elementIds = elements.map(el => `        Map.entry(NodeType.${sanitize(el.name)}, ${el.id})`).join(',\n');

  const parseMethods = elements.map(el => generateElementParser(el, rootElement, getDfaName)).join('\n\n') + `

    private static ParseResult fail(String message, int offset, int ruleId, ParserContext ctx)
    {
        ParseResult res = new ParseResult();
        res.success = false;
        res.error = message;
        res.newOffset = offset;
        res.ruleId = ruleId;
        res.dependencyLimit = offset + 1;
        return res;
    }
`;

  const ruleCases: string[] = [];
  const seen = new Set<number>();
  for (const el of elements) {
    ruleCases.push(`            case RuleIdSpace.ElementCaseBase + ${el.id}: return parse${sanitize(el.name)}(text, offset, memo, ctx);`);
    for (const rule of el.rules) {
      if (seen.has(rule.id)) continue;
      seen.add(rule.id);
      if (rule.type === 'element' && rule.value instanceof SyntaxElement) {
        ruleCases.push(`            case ${rule.id}: return parse${sanitize(rule.value.name)}(text, offset, memo, ctx);`);
      }
    }
  }

  return `package ${packageName};

import java.util.*;
import java.util.regex.Pattern;
import ${packageName}.SyntaxEngineCore.*;

public final class ${rootName}Parser implements IParserRunner
{
    private static final Map<Integer, Integer> RuleIds = Map.ofEntries(
${elements.flatMap(el => el.rules.map(r => `        Map.entry(${r.uniqueId ?? r.id}, ${r.id})`)).join(',\n')}
    );

    private static final Map<Integer, int[]> NextSiblings = new HashMap<>();
    private static final Set<Integer> LoopRules = new HashSet<>();
    private static final Map<Integer, ExpectedRule[]> Expectations = new HashMap<>();

    private static final Map<NodeType, Integer> ElementRuleIds = Map.ofEntries(
${elementIds}
    );

    public ParseResult parse(TextDocument text, int offset, SpatialCSTIndex memo, ParserContext ctx)
    {
        return parse${rootName}(text, offset, memo, ctx);
    }

    public ParseResult parseRule(int ruleId, TextDocument text, int offset, SpatialCSTIndex memo, ParserContext ctx)
    {
        switch (ruleId)
        {
${ruleCases.join('\n')}
            default: return null;
        }
    }

    public Map<Integer, Integer> ruleIdMapping() { return RuleIds; }
    public Map<Integer, int[]> ruleNextSiblings() { return NextSiblings; }
    public Set<Integer> ruleIsLoop() { return LoopRules; }
    public Map<Integer, ExpectedRule[]> ruleExpectations() { return Expectations; }
    public int getElementRuleId(Object typeObject)
    {
        if (typeObject instanceof NodeType t && ElementRuleIds.containsKey(t)) return ElementRuleIds.get(t);
        return -1;
    }

${dfaMethods.join('\n')}

${parseMethods}
}
`;
}

/** Mirrors generateDFACSharpMethod: a char-by-char DFA, returns the match
 *  length or -1. Lazy patterns stop at the first accepting position. */
function generateJavaDfaMethod(methodName: string, regex: RegExp): string {
  const { acceptingStateIds, transitions } = compileDFATransitions(regex);
  const accepting = acceptingStateIds.map(id => `                case ${id}: finalMatchLength = i; break;`).join('\n');
  const transitionCases: string[] = [];
  for (const trans of transitions) {
    const conditions: string[] = [];
    for (const t of trans.targets) {
      if (t.isFallback) {
        const excl = t.excluded.map(r => r.start > 0xFFFF ? null : (r.start === Math.min(r.end, 0xFFFF)
          ? `c == ${formatChar(r.start)}`
          : `(c >= ${formatChar(r.start)} && c <= ${formatChar(Math.min(r.end, 0xFFFF))})`)).filter(Boolean).join(' || ');
        conditions.push(excl.length > 0
          ? `                    ${conditions.length === 0 ? 'if' : 'else if'} (!(${excl})) { state = ${t.targetId}; break; }`
          : `                    else { state = ${t.targetId}; break; }`);
      } else {
        const ranges = t.ranges.map(r => r.start > 0xFFFF ? null : (r.start === Math.min(r.end, 0xFFFF)
          ? `c == ${formatChar(r.start)}`
          : `(c >= ${formatChar(r.start)} && c <= ${formatChar(Math.min(r.end, 0xFFFF))})`)).filter(Boolean);
        if (ranges.length === 0) continue;
        conditions.push(`                    ${conditions.length === 0 ? 'if' : 'else if'} (${ranges.join(' || ')}) { state = ${t.targetId}; break; }`);
      }
    }
    if (conditions.length > 0 && !conditions[conditions.length - 1].includes('// Fallback')) {
      conditions.push('                    else break scan;');
    } else if (conditions.length === 0) {
      conditions.push('                    break scan;');
    }
    transitionCases.push(`            case ${trans.dStateId}:
${conditions.join('\n')}`);
  }

  return `    private static int ${methodName}(TextDocument text, int offset)
    {
        int textLength = text.length();
        if (offset >= textLength) return -1;
        String span = text.text();
        int spanLength = textLength - offset;
        int state = 0;
        int finalMatchLength = -1;
        int i = 0;
        scan:
        while (i < spanLength)
        {
            switch (state)
            {
${accepting}
            }
            char c = span.charAt(offset + i);
            switch (state)
            {
${transitionCases.join('\n')}
                default: break scan;
            }
            i++;
        }
        switch (state)
        {
${accepting}
        }
        return finalMatchLength;
    }`;
}

/** Emits a rule's Java code inside parseX. Minimal slice: no recovery. */
function emitRule(rule: any, getDfaName: (p: RegExp) => string): string {
  const id = rule.id;
  const uniqueId = rule.uniqueId ?? rule.id;
  const fail = (msg: string) => `return fail(${msg}, currentOffset, ${id}, ctx);`;

  if (rule.type === 'literal' || rule.type === 'caseInsensitiveLiteral') {
    const value = rule.type === 'literal' ? String(rule.value) : rule.value.source;
    const ignoreCase = rule.type !== 'literal';
    return `
            if (ParserExtensions.matchLiteral(text, currentOffset, "${escapeString(value)}", ${ignoreCase}))
            {
                results.add(SyntaxGreenNode.createTerminal(NodeStructure.Literal, "${escapeString(value)}", ${id}, ${value.length}));
                currentOffset += ${value.length};
            }
            else
            {
                ${fail(`"Expected literal: ${escapeString(value)}"`)}
            }`;
  }
  if (rule.type === 'regex') {
    const dfa = getDfaName(rule.value);
    return `
            int matched_${id} = ${dfa}(text, currentOffset);
            if (matched_${id} >= 0)
            {
                results.add(SyntaxGreenNode.createTerminal(NodeStructure.Token, text.text().substring(currentOffset, currentOffset + matched_${id}), ${id}, matched_${id}));
                currentOffset += matched_${id};
            }
            else
            {
                ${fail(`"Expected match for pattern: ${escapeString(rule.value.source)}"`)}
            }`;
  }
  if (rule.type === 'element') {
    const name = sanitize(rule.value.name);
    return `
            ParseResult sub_${id} = parse${name}(text, currentOffset, memo, ctx);
            if (sub_${id} != null && sub_${id}.error == null)
            {
                if (sub_${id}.node != null) results.add(sub_${id}.node);
                currentOffset = sub_${id}.newOffset;
            }
            else
            {
                ${fail(`"Expected sub-element ${escapeString(rule.value.name)}"`)}
            }`;
  }
  if (rule.type === 'eof') {
    return `
            if (currentOffset == text.length())
            {
                results.add(SyntaxGreenNode.createTerminal(NodeStructure.Eof, "", ${id}, 0));
            }
            else
            {
                ${fail('"Expected end of file"')}
            }`;
  }
  if (rule.type === 'choice' || rule.type === 'zeroOrMore' || rule.type === 'oneOrMore') {
    const alts: any[] = Array.isArray(rule.value) ? rule.value : [rule.value];
    const isLoop = rule.type !== 'choice';
    const minIterations = rule.type === 'oneOrMore' ? 1 : 0;
    const branches = alts.map((alt, idx) => {
      const altCode = emitAlternative(alt, getDfaName, `${id}_${idx}`);
      return `
                if (!matched_${id})
                {
                    int altStart_${id}_${idx} = currentOffset;
                    int altResults_${id}_${idx} = results.size();
                    boolean altMatched_${id}_${idx} = false;
${altCode.replace('__MATCHED__', `altMatched_${id}_${idx}`)}
                    if (altMatched_${id}_${idx})
                    {
                        matched_${id} = true;
                    }
                    else
                    {
                        currentOffset = altStart_${id}_${idx};
                        while (results.size() > altResults_${id}_${idx}) results.remove(results.size() - 1);
                    }
                }`;
    }).join('\n');
    if (!isLoop) {
      return `
            int choiceStart_${id} = currentOffset;
            boolean matched_${id} = false;
${branches}
            if (!matched_${id})
            {
                currentOffset = choiceStart_${id};
                ${fail(`"Expected one of: ${alts.map(a => escapeString(SyntaxElement.getPatternDescription(a))).join(', ')}"`)}
            }`;
    }
    const nodeType = rule.type === 'oneOrMore' ? 'OneOrMore' : 'ZeroOrMore';
    return `
            int loopStart_${id} = currentOffset;
            List<GreenNode> loopMatches_${id} = new ArrayList<>();
            int iterations_${id} = 0;
            while (currentOffset < text.length())
            {
                boolean matched_${id} = false;
${branches}
                if (!matched_${id}) break;
                iterations_${id}++;
            }
            ${minIterations > 0 ? `
            if (iterations_${id} == 0)
            {
                ${fail(`"Expected at least one occurrence"`)}
            }` : ''}
            if (loopMatches_${id}.size() > 0 || ${minIterations > 0})
            {
                results.add(SyntaxGreenNode.create(NodeType.None, NodeStructure.${nodeType}, loopMatches_${id}, ${id}, currentOffset - loopStart_${id}));
            }`;
  }
  if (rule.type === 'optional' || rule.type === 'leadingTrivia' || rule.type === 'trailingTrivia') {
    const patterns: any[] = Array.isArray(rule.value) ? rule.value : [rule.value];
    const branches = patterns.map((p, idx) => {
      const code = emitAlternative(p, getDfaName, `${id}_${idx}`);
      return `
            if (!matched_${id})
            {
                int optStart_${id}_${idx} = currentOffset;
                int optResults_${id}_${idx} = results.size();
                boolean altMatched_${id}_${idx} = false;
${code.replace('__MATCHED__', `altMatched_${id}_${idx}`)}
                if (altMatched_${id}_${idx})
                {
                    matched_${id} = true;
                }
                else
                {
                    currentOffset = optStart_${id}_${idx};
                    while (results.size() > optResults_${id}_${idx}) results.remove(results.size() - 1);
                }
            }`;
    }).join('\n');
    return `
            boolean matched_${id} = false;
${branches}`;
  }
  if (rule.type === 'separatedBy') {
    const item = rule.value.item;
    const separator = rule.value.separator;
    const allowTrailing = !!rule.value.allowTrailing;
    const itemCode = emitAlternative(item, getDfaName, `${id}_item`);
    const sepCode = emitAlternative(separator, getDfaName, `${id}_sep`);
    return `
            int sepStart_${id} = currentOffset;
            List<GreenNode> sepMatches_${id} = new ArrayList<>();
            {
                int firstResults_${id} = results.size();
                boolean altMatched_${id}_first = false;
${itemCode.replace('__MATCHED__', `altMatched_${id}_first`)}
                if (!altMatched_${id}_first)
                {
                    ${fail('"Expected first item in separated list"')}
                }
            }
            while (currentOffset < text.length())
            {
                int beforeSep_${id} = currentOffset;
                int beforeSepResults_${id} = results.size();
                boolean sepMatched_${id} = false;
${sepCode.replace('__MATCHED__', `sepMatched_${id}`)}
                if (!sepMatched_${id})
                {
                    currentOffset = beforeSep_${id};
                    break;
                }
                int afterSep_${id} = currentOffset;
                boolean itemMatched_${id} = false;
${itemCode.replace('__MATCHED__', `itemMatched_${id}`)}
                if (!itemMatched_${id})
                {
                    if (${allowTrailing})
                    {
                        break;
                    }
                    currentOffset = beforeSep_${id};
                    while (results.size() > beforeSepResults_${id}) results.remove(results.size() - 1);
                    break;
                }
            }`;
  }
  return `// unsupported rule type ${rule.type} (id ${id})`;
}

/** One alternative inside a choice/loop/optional: sets __MATCHED__ on success. */
function emitAlternative(pattern: any, getDfaName: (p: RegExp) => string, varSuffix: string): string {
  if (pattern && typeof pattern === 'object' && '__isTokenMarker' in pattern) {
    // Token marker: leading trivia, inner pattern, trailing trivia.
    const inner = emitAlternative(pattern.pattern, getDfaName, `${varSuffix}_inner`);
    const lead = SyntaxElement.defaultLeadingTrivia
      ? `
                    ParseResult lead_${varSuffix} = parseLeadingTrivia(text, currentOffset, memo, ctx);
                    if (lead_${varSuffix} != null && lead_${varSuffix}.error == null) currentOffset = lead_${varSuffix}.newOffset;`
      : '';
    const trail = SyntaxElement.defaultTrailingTrivia
      ? `
                    ParseResult trail_${varSuffix} = parseTrailingTrivia(text, currentOffset, memo, ctx);
                    if (trail_${varSuffix} != null && trail_${varSuffix}.error == null) currentOffset = trail_${varSuffix}.newOffset;`
      : '';
    return `${lead}
                    boolean innerMatched_${varSuffix} = false;
${inner.replace('__MATCHED__', `innerMatched_${varSuffix}`)}
                    if (innerMatched_${varSuffix}) {${trail}
                        __MATCHED__ = true;
                    }`;
  }
  if (pattern instanceof SyntaxElement) {
    return `
                    ParseResult alt_${varSuffix} = parse${sanitize(pattern.name)}(text, currentOffset, memo, ctx);
                    if (alt_${varSuffix} != null && alt_${varSuffix}.error == null)
                    {
                        if (alt_${varSuffix}.node != null) results.add(alt_${varSuffix}.node);
                        currentOffset = alt_${varSuffix}.newOffset;
                        __MATCHED__ = true;
                    }`;
  }
  if (typeof pattern === 'string') {
    return `
                    if (ParserExtensions.matchLiteral(text, currentOffset, "${escapeString(pattern)}", false))
                    {
                        results.add(SyntaxGreenNode.createTerminal(NodeStructure.Literal, "${escapeString(pattern)}", 0, ${pattern.length}));
                        currentOffset += ${pattern.length};
                        __MATCHED__ = true;
                    }`;
  }
  if (pattern instanceof RegExp) {
    const dfa = getDfaName(pattern);
    return `
                    int altLen_${varSuffix} = ${dfa}(text, currentOffset);
                    if (altLen_${varSuffix} >= 0)
                    {
                        results.add(SyntaxGreenNode.createTerminal(NodeStructure.Token, text.text().substring(currentOffset, currentOffset + altLen_${varSuffix}), 0, altLen_${varSuffix}));
                        currentOffset += altLen_${varSuffix};
                        __MATCHED__ = true;
                    }`;
  }
  return `// unsupported alternative`;
}

function generateElementParser(el: SyntaxElement, rootElement: SyntaxElement, getDfaName: (p: RegExp) => string): string {
  const elName = sanitize(el.name);
  const blocks = el.rules.map(rule => emitRule(rule, getDfaName)).join('\n');
  return `    private ParseResult parse${elName}(TextDocument text, int offset, SpatialCSTIndex memo, ParserContext ctx)
    {
        int ruleId = ${el.id};
        ctx.checkCancellation(offset);
        ParseResult cached = memo.tryGet(ruleId, offset);
        if (cached != null) return cached;
        int currentOffset = offset;
        List<GreenNode> results = new ArrayList<>(${el.rules.length});
${blocks}
        ParseResult nextRes = new ParseResult();
        nextRes.success = true;
        nextRes.node = SyntaxGreenNode.create(NodeType.${elName}, NodeStructure.Node, results, ruleId, currentOffset - offset);
        nextRes.newOffset = currentOffset;
        nextRes.ruleId = ruleId;
        memo.trySet(ruleId, offset, nextRes);
        return nextRes;
    }
`;
}

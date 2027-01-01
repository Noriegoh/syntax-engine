import { SyntaxElement, unwrapToken, NamedRegExp, RuleHelper } from './syntax-element';
import tsCore from './ts-core.txt?raw';
import {
  sanitize,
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

function getTSPrimitiveType(primitiveType: string): string {
  switch (primitiveType) {
    case 'Integer': return 'number';
    case 'Float': return 'number';
    case 'Literal': return 'string';
    case 'Text': return 'string';
    case 'Byte': return 'number';
    case 'SByte': return 'number';
    case 'Int16': return 'number';
    case 'UInt16': return 'number';
    case 'Int32': return 'number';
    case 'UInt32': return 'number';
    case 'Int64': return 'number';
    case 'UInt64': return 'number';
    case 'Single': return 'number';
    case 'Double': return 'number';
    case 'Boolean': return 'boolean';
    default: return 'string';
  }
}

/**
 * charRangeExpr renders C# char literals; JS turns non-printable code points
 * into String.fromCharCode calls.
 */
function tsCharRangeExpr(r: { start: number; end: number }): string | null {
  const expr = charRangeExpr(r);
  if (expr == null) return null;
  return expr.replace(/\(char\)(\d+)/g, 'String.fromCharCode($1)');
}

/** One character literal (C# formatChar) as a TS string literal. */
function tsFormatChar(cp: number): string {
  return formatChar(cp).replace(/\(char\)(\d+)/g, 'String.fromCharCode($1)');
}

function generatePropertiesStrForGroups(
  propertyGroups: Map<string, { type: string, isList: boolean, ruleId: number, primitiveType?: string }>,
  elName: string
): string {
  return Array.from(propertyGroups.entries()).map(([label, mapping]) => {
    const capLabel = label.charAt(0).toUpperCase() + label.slice(1);
    if (mapping.isList) {
      return `    public get ${label}(): ${mapping.type}[] { return this.FindChildren(${mapping.type}); }
    public With${capLabel}(newChildren: ${mapping.type}[] | null): ${elName}Node
    {
        return this;
    }`;
    } else {
      if (mapping.primitiveType) {
        const primitiveTSType = getTSPrimitiveType(mapping.primitiveType);
        return `    public get ${label}(): ${mapping.type} | null { return this.FindChild(${mapping.type}); }
    public With${capLabel}(value: ${primitiveTSType}): ${elName}Node
    {
        const oldChild = this.${label}?.Green ?? null;
        const newGreen = this.Green.ReplaceChild(oldChild, SyntaxGreenNode.From${mapping.primitiveType}(value, oldChild?.RuleId ?? ${mapping.ruleId}));
        return new ${elName}Node(newGreen, this.Parent, this.Offset);
    }`;
      } else {
        return `    public get ${label}(): ${mapping.type} | null { return this.FindChild(${mapping.type}); }
    public With${capLabel}(newNode: ${mapping.type} | null): ${elName}Node
    {
        const oldChild = this.${label}?.Green ?? null;
        const newGreen = this.Green.ReplaceChild(oldChild, newNode?.Green ?? null);
        return new ${elName}Node(newGreen, this.Parent, this.Offset);
    }`;
      }
    }
  }).join("\n\n");
}

export function generateDFATSMethod(methodName: string, regex: RegExp, ruleId: number, type: 'Rule' | 'Spec'): string {
  const patternStr = regex.source;

  try {
    const { acceptingStateIds, transitions } = compileDFATransitions(regex);
    // Lazy patterns must stop at the first accepting position: a DFA naturally
    // finds the longest match, which would make /A[\s\S]*?B/ swallow to the
    // last B while the TS engine (a backtracking regex) stops at the first.
    const lazy = hasLazyQuantifier(regex);
    const acceptingCases = acceptingStateIds
      .map(id => lazy ? `                case ${id}: finalMatchLength = i; break end_match;` : `                case ${id}: finalMatchLength = i; break;`)
      .join('\n');
    const acceptingStatesCases = acceptingCases;

    const transitionCasesList: string[] = [];
    for (const trans of transitions) {
      const conditions: string[] = [];
      for (const t of trans.targets) {
        if (t.isFallback) {
          const exclStr = t.excluded.map(tsCharRangeExpr).filter(Boolean).join(' || ');
          if (exclStr.length > 0) {
            // Guarded fallback: still cheap, but never accepts excluded chars.
            const ifKeyword = conditions.length === 0 ? 'if' : 'else if';
            conditions.push(`                    ${ifKeyword} (!(${exclStr})) { state = ${t.targetId}; break; } // Guarded fallback`);
          } else {
            conditions.push(`                    else { state = ${t.targetId}; break; } // Fallback transition`);
          }
        } else {
          const rangeExprs = t.ranges.map(tsCharRangeExpr).filter(Boolean);
          if (rangeExprs.length === 0) continue;
          const condStr = rangeExprs.join(' || ');
          const ifKeyword = conditions.length === 0 ? 'if' : 'else if';
          conditions.push(`                    ${ifKeyword} (${condStr}) { state = ${t.targetId}; break; }`);
        }
      }

      if (conditions.length > 0) {
        const lastCond = conditions[conditions.length - 1];
        if (!lastCond.includes('// Fallback transition')) {
          conditions.push(`                    else break end_match;`);
        }
      } else {
        conditions.push(`                    break end_match;`);
      }

      transitionCasesList.push(`            case ${trans.dStateId}:
${conditions.join('\n')}
`);
    }
    const transitionsCases = transitionCasesList.join('\n');

    return `
    private ${methodName}(text: ITextDocument, offset: number): string | null
    {
        let textLength = text.Length;
        if (offset >= textLength) return null;
        const span = text.GetText(offset, textLength - offset);
        let spanLength = span.length;
        let state = 0;
        let finalMatchLength = -1;
        let i = 0;
        end_match: {
            while (i < spanLength)
            {
                switch (state)
                {
${acceptingStatesCases}
                }
                const c = span[i];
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
        if (finalMatchLength !== -1)
        {
            return span.substring(0, finalMatchLength);
        }
        return null;
    }
`;
  } catch (err: any) {
    console.warn(`DFA compiler fallback for /${patternStr}/:`, err);
    const errMsg = err?.message || String(err);
    const errStackComment = err?.stack ? err.stack.split('\n').map((l: string) => `        // ${l}`).join('\n') : `        // No stack trace available`;
    const escapedErrMsg = escapeString(errMsg);
    return `
    // Regular Expression Fallback
    // DFA Compilation Failed: ${errMsg.replace(/\n/g, ' ')}
${errStackComment}
    // Instance field (not static): static members are not in scope unqualified in a TS method.
    private readonly Regex_Obj_${methodName}: RegExp = new RegExp(${escapeRegex(regex)});
    private ${methodName}(text: ITextDocument, offset: number): string | null
    {
        if (offset >= text.Length) return null;
        const slice = text.GetText(offset, text.Length - offset);
        const match = this.Regex_Obj_${methodName}.exec(slice);
        if (match != null && match.index === 0)
        {
            return match[0];
        }
        return null;
    }
`;
  }
}

/**
 * Escapes regex pattern into a JS string literal (the C# verbatim equivalent).
 */
function escapeRegex(pattern: RegExp): string {
  return JSON.stringify('^' + pattern.source);
}

/**
 * Formats a speculative match in TS for nested rules like Choice, Optional, ZeroOrMore.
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
           st.currentOffset = ${leadSpec.newOffsetName};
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
           st.currentOffset = ${trailSpec.newOffsetName};
        }
      `;
    }

    let astCode = `let ${astVar}: GreenNode | null = ${innerSpec.parsedNodeName};`;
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
      astReassign = `if (${conditions.join(" || ")}) { ${astVar} = SyntaxGreenNode.Create(NodeType.${elName}, NodeStructure.Node, [ ${parts.join(", ")} ], ${ruleId}, ${offsetVar} - startOffset_${varId}); }`;
    }
    code = `
      const startOffset_${varId} = st.currentOffset;
      ${leadCode}
      const savedOffsetBefInner_${varId} = st.currentOffset;
      ${innerSpec.code.trim()}
      const ${mVar} = ${innerSpec.matchedName};
      let ${offsetVar} = ${innerSpec.newOffsetName};
      ${astCode}
      if (${mVar}) {
          st.currentOffset = ${offsetVar};
          ${trailCode}
          ${offsetVar} = st.currentOffset;
          ${astReassign}
          st.currentOffset = startOffset_${varId};
      } else {
          st.currentOffset = startOffset_${varId};
      }
      const maxDep_${varId} = ${innerSpec.maxDepName};
    `;
    return { code, matchedName: mVar, parsedNodeName: astVar, newOffsetName: offsetVar, maxDepName: `maxDep_${varId}` };
  }

  if (pattern instanceof RegExp) {
    if (isSimpleCaseInsensitiveRegex(pattern)) {
      const esc = escapeString(pattern.source);
      code = `
                    const spec_${varId} = ParserExtensions.SpeculativeMatchLiteral(text, SyntaxGreenNode.CreateTerminal, ${ruleId}, "${esc}", ${pattern.source.length}, true, st.currentOffset, st, ctx);`;
    } else {
      const fnName = dfaMethodName || (getOrCreateDfaMethod ? getOrCreateDfaMethod(pattern, 'Spec', ruleId) : `MatchDFA_Spec_${ruleId}`);
      const dfaId = getDfaId ? getDfaId(pattern) : 0;
      code = `
                    const spec_${varId} = ParserExtensions.SpeculativeMatchDfa(text, SyntaxGreenNode.CreateTerminal, ${ruleId}, ${dfaId}, this.${fnName}, st.currentOffset, st, ctx);`;
    }
  } else if (pattern != null && typeof pattern === 'object' && 'literal' in pattern && 'pattern' in pattern) {
    const fnName = dfaMethodName || (getOrCreateDfaMethod ? getOrCreateDfaMethod(pattern.pattern, 'Spec', ruleId) : `MatchDFA_Spec_${ruleId}`);
    const targetLiteral = escapeString(pattern.literal);
    const dfaId = getDfaId ? getDfaId(pattern.pattern) : 0;
    code = `
                    const spec_${varId} = ParserExtensions.SpeculativeMatchDfaStrict(text, SyntaxGreenNode.CreateTerminal, ${ruleId}, ${dfaId}, this.${fnName}, "${targetLiteral}", false, st.currentOffset, st, ctx);`;
  } else if (typeof pattern === 'string') {
    const esc = escapeString(pattern);
    if (pattern.length === 1) {
      const charLit = esc === "\\\\" ? "\\\\" : esc.replace(/'/g, "\\'");
      code = `
                    const spec_${varId} = ParserExtensions.SpeculativeMatchCharacter(text, SyntaxGreenNode.CreateTerminal, ${ruleId}, '${charLit}', "${esc}", false, st.currentOffset, st, ctx);`;
    } else {
      code = `
                    const spec_${varId} = ParserExtensions.SpeculativeMatchLiteral(text, SyntaxGreenNode.CreateTerminal, ${ruleId}, "${esc}", ${pattern.length}, false, st.currentOffset, st, ctx);`;
    }
  } else {
    // SyntaxElement
    const cname = sanitize(pattern.name);
    childElements.add(cname);
    code = `
                    const spec_${varId} = ParserExtensions.SpeculativeParseElement(text, SyntaxGreenNode.CreateTerminal, ${ruleId}, (t, o, m, c) => this.Parse${cname}(t, o, m, c), memo, st.currentOffset, st, ctx);`;
  }
  code += `
                    const ${mVar} = spec_${varId}.Matched;
                    const ${astVar} = spec_${varId}.ParsedNode;
                    const ${offsetVar} = spec_${varId}.NewOffset;`;
  return { code, matchedName: mVar, parsedNodeName: astVar, newOffsetName: offsetVar, maxDepName: "st.localMaxOffset" };
}

/**
 * Generates a helper SyntaxFactory class for manual, elegant AST construction.
 */
function generateSyntaxFactory(visibleElements: SyntaxElement[]): string {
  const factoryMethods: string[] = [];

  const tsKeywords = new Set([
    "break", "case", "catch", "class", "const", "continue", "debugger", "default", "delete", "do",
    "else", "enum", "export", "extends", "false", "finally", "for", "function", "if", "import", "in",
    "instanceof", "new", "null", "return", "super", "switch", "this", "throw", "true", "try",
    "typeof", "var", "void", "while", "with", "as", "implements", "interface", "let", "package",
    "private", "protected", "public", "static", "yield", "any", "boolean", "constructor", "declare",
    "get", "module", "require", "number", "set", "string", "symbol", "type", "from", "of"
  ]);

  for (const el of visibleElements) {
    const elName = sanitize(el.name);

    // We analyze the rules of el to extract signature parameters
    const paramsList: { name: string; type: string; decl: string; rule: any }[] = [];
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
      if (tsKeywords.has(paramName)) {
        paramName = "_" + paramName;
      }

      // Handle name collisions inside signature
      const rawParamName = paramName.startsWith("_") ? paramName.slice(1) : paramName;
      let checkName = rawParamName;
      let counter = 1;
      while (usedNames.has(checkName)) {
        checkName = rawParamName + counter;
        counter++;
      }
      usedNames.add(checkName);
      paramName = paramName.startsWith("_") ? "_" + checkName : checkName;

      // Resolve TS type
      let tsType = "RedNode";
      let isList = false;

      if (RuleHelper.isLoop(rule)) {
        isList = true;
        const leafValue = rule.type === 'separatedBy' ? (rule.value ? rule.value.item : null) : rule.value;
        if (leafValue instanceof SyntaxElement) {
          tsType = sanitize(leafValue.name) + "Node";
        } else if (Array.isArray(leafValue)) {
          const elNames = leafValue.filter((v: any) => v instanceof SyntaxElement).map((v: any) => sanitize(v.name) + "Node");
          if (elNames.length > 0) {
            const uniqueNames = Array.from(new Set(elNames));
            if (uniqueNames.length === 1) {
              tsType = uniqueNames[0];
            }
          }
        }
      } else {
        if (rule.primitiveType) {
          tsType = getTSPrimitiveType(rule.primitiveType);
        } else if (RuleHelper.isDirectElementRule(rule)) {
          const leafValue = rule.type === 'assert' ? rule.value : rule.value;
          if (leafValue instanceof SyntaxElement) {
            tsType = sanitize(leafValue.name) + "Node";
          }
        }
      }

      // If it's a regex rule or literalMatch with a label and no primitiveType, make it a string parameter
      if (RuleHelper.yieldsStringParam(rule)) {
        tsType = "string";
      }

      // Generate declaration with defaults
      let decl = "";
      if (isList) {
        decl = `${paramName}: ${tsType}[] | null = null`;
      } else if (RuleHelper.isNullableParam(rule)) {
        decl = `${paramName}: ${tsType} | null = null`;
      } else if (tsType === "string" || tsType === "RedNode" || tsType.endsWith("Node")) {
        decl = `${paramName}: ${tsType} | null = null`;
      } else {
        decl = `${paramName}: ${tsType}`;
      }

      paramsList.push({ name: paramName, type: tsType, decl, rule });
    }

    // Now, build factory method body
    const sigStr = paramsList.map(p => p.decl).join(", ");

    const bodyStatements: string[] = [];
    bodyStatements.push(`        const children: (GreenNode | null)[] = [];`);

    // We step through ALL rules in order to construct the Green children array correctly
    for (const rule of el.rules) {
      if (rule.ignored) continue;

      if (rule.type === 'literal') {
        const esc = escapeString(rule.value);
        bodyStatements.push(`        children.push(SyntaxGreenNode.Create(NodeType.None, NodeStructure.Literal, "${esc}", ${rule.id}, ${rule.value.length}));`);
      } else if (rule.type === 'caseInsensitiveLiteral') {
        const esc = escapeString(rule.value.source);
        bodyStatements.push(`        children.push(SyntaxGreenNode.Create(NodeType.None, NodeStructure.Literal, "${esc}", ${rule.id}, ${rule.value.source.length}));`);
      } else if (rule.type === 'literalMatch' || rule.type === 'caseInsensitiveLiteralMatch') {
        const esc = escapeString(rule.value.literal);
        bodyStatements.push(`        children.push(SyntaxGreenNode.Create(NodeType.None, NodeStructure.Literal, "${esc}", ${rule.id}, ${rule.value.literal.length}));`);
      } else {
        // This rule is a parameter. Look up parameter from paramsList
        const param = paramsList.find(p => p.rule === rule);
        if (param) {
          const paramName = param.name;
          if (RuleHelper.isSimpleRepetition(rule)) {
            bodyStatements.push(`        if (${paramName} != null)`);
            bodyStatements.push(`        {`);
            bodyStatements.push(`            for (const item of ${paramName})`);
            bodyStatements.push(`            {`);
            bodyStatements.push(`                if (item != null) children.push(item.Green);`);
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
            bodyStatements.push(`        if (${paramName} != null)`);
            bodyStatements.push(`        {`);
            bodyStatements.push(`            for (let i = 0; i < ${paramName}.length; i++)`);
            bodyStatements.push(`            {`);
            bodyStatements.push(`                if (i > 0)`);
            bodyStatements.push(`                {`);
            bodyStatements.push(`                    children.push(SyntaxGreenNode.Create(NodeType.None, NodeStructure.Literal, "${escapeString(separatorChar)}", ${rule.id}, ${separatorChar.length}));`);
            bodyStatements.push(`                }`);
            bodyStatements.push(`                if (${paramName}[i] != null) children.push(${paramName}[i]!.Green);`);
            bodyStatements.push(`            }`);
            bodyStatements.push(`        }`);
          } else if (rule.primitiveType) {
            bodyStatements.push(`        children.push(SyntaxGreenNode.From${rule.primitiveType}(${paramName}, ${rule.id}));`);
          } else if (rule.type === 'regex' && !rule.primitiveType) {
            bodyStatements.push(`        children.push(SyntaxGreenNode.FromText(${paramName}!, ${rule.id}));`);
          } else {
            bodyStatements.push(`        children.push(${paramName}?.Green ?? null);`);
          }
        }
      }
    }

    bodyStatements.push("        const totalWidth = children.reduce((sum, c) => sum + (c?.Width ?? 0), 0);");
    bodyStatements.push(`        const parentGreen = SyntaxGreenNode.Create(NodeType.${elName}, NodeStructure.Node, children, 0, totalWidth);`);
    bodyStatements.push(`        return new ${elName}Node(parentGreen, null, 0);`);

    factoryMethods.push(`    public static ${elName}(${sigStr}): ${elName}Node
    {
${bodyStatements.join("\n")}
    }`);
  }

  return `export class SyntaxFactory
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
    visitorMethods.push(`    public Visit${elName}(node: ${elName}Node): void
    {
        this.VisitDefault(node);
    }`);
    rewriterMethods.push(`    public Visit${elName}(node: ${elName}Node): SyntaxRedNode
    {
        return this.VisitDefault(node);
    }`);
  }

  return `export class SyntaxVisitor
{
    public Visit(node: RedNode | null): void
    {
        if (node instanceof SyntaxRedNode) node.Accept(this);
    }

    public VisitDefault(node: SyntaxRedNode): void
    {
        for (const child of node.Children)
        {
            this.Visit(child);
        }
    }

${visitorMethods.join("\n\n")}
}

export class SyntaxRewriter
{
    public Visit(node: RedNode | null): SyntaxRedNode | null
    {
        if (node instanceof SyntaxRedNode) return node.AcceptRewriter(this);
        return null;
    }

    public VisitDefault(node: SyntaxRedNode): SyntaxRedNode
    {
        let anyChanged = false;
        const newChildren: (GreenNode | null)[] = [];

        const greenList = Array.isArray(node.Green.Value) ? node.Green.Value as (GreenNode | null)[] : null;
        if (greenList != null)
        {
            let redIndex = 0;
            for (const gChild of greenList)
            {
                if (gChild == null)
                {
                    newChildren.push(null);
                }
                else
                {
                    const redChild = node.Children[redIndex];
                    const rewrittenChild = this.Visit(redChild);
                    if (rewrittenChild !== redChild)
                    {
                        anyChanged = true;
                    }
                    newChildren.push(rewrittenChild?.Green ?? null);
                    redIndex++;
                }
            }
        }

        if (anyChanged)
        {
            const totalWidth = newChildren.reduce((sum, c) => sum + (c?.Width ?? 0), 0);
            const newGreen = SyntaxGreenNode.Create(${rootName}Parser.GetNodeType(node.Green), node.Green.Structure, newChildren, node.RuleId, totalWidth);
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
export function generateStronglyTypedNodeClasses(rootElement: SyntaxElement, namespaceName: string = "SyntaxEngine"): string {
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
      const memberLines = enumValues.map(v => `    ${v} = "${v}"`).join(",\n");
      enumsCode += `export enum ${el.enumName}\n{\n${memberLines}${memberLines ? "\n" : ""}}\n\n`;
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
        let tsType = "RedNode";
        let isList = false;

        // Determine type based on rule content
        if (RuleHelper.isLoop(rule)) {
          isList = true;
          const leafValue = rule.type === 'separatedBy' ? rule.value.item : rule.value;
          if (leafValue instanceof SyntaxElement) {
            tsType = sanitize(leafValue.name) + "Node";
          } else if (Array.isArray(leafValue)) {
            const elNames = leafValue.filter(v => v instanceof SyntaxElement).map(v => sanitize(v.name) + "Node");
            if (elNames.length > 0) {
              const uniqueNames = Array.from(new Set(elNames));
              if (uniqueNames.length === 1) {
                tsType = uniqueNames[0];
              } else {
                tsType = "RedNode";
              }
            } else {
              tsType = "RedNode";
            }
          }
        } else if (RuleHelper.isDirectElementRule(rule)) {
          const leafValue = rule.type === 'assert' ? rule.value : rule.value;
          if (leafValue instanceof SyntaxElement) {
            tsType = sanitize(leafValue.name) + "Node";
          }
        } else if (rule.type === 'choice') {
          tsType = "RedNode"; // General fallback
        }

        propertyGroups.set(rule.label, { type: tsType, isList, ruleId: rule.id, primitiveType: rule.primitiveType });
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
      propertiesStr = Array.from(childrenNodeTypes).map(childName => `    public get ${childName}(): ${childName}Node | null { return this.FindChild(${childName}Node); }\n    public get All_${childName}(): ${childName}Node[] { return this.FindChildren(${childName}Node); }`).join("\n\n");
    }

    // Enum helper logic inside the class
    let enumHelper = "";
    if (el.isEnumTarget && el.enumName) {
      const members = Array.from(new Set(
        collectEnumMembers(el).map(m => m.member).filter(m => m && m !== "_")
      ));
      const firstMember = members.length > 0 ? `${el.enumName}.${members[0]}` : `undefined as unknown as ${el.enumName}`;
      enumHelper = `
    private _kindCache: ${el.enumName} | null = null;
    public get Kind(): ${el.enumName}
    {
        if (this._kindCache != null) return this._kindCache;
        const val = this.Value;
        let result: ${el.enumName} = ${firstMember};
        // Unmatched values fall back to default (the first member).
        const parsed = (Object.values(${el.enumName}) as string[]).find(m => m.toLowerCase() === val.toLowerCase());
        if (parsed !== undefined) result = parsed as ${el.enumName};
        this._kindCache = result;
        return result;
    }
`;
    }

    return `export class ${elName}Node extends SyntaxRedNode
{
    constructor(green: GreenNode, parent: RedNode | null, offset: number)
    {
        super(green, parent, offset);
    }
${propertiesStr}${enumHelper}
    public Accept(visitor: SyntaxVisitor): void { visitor.Visit${elName}(this); }
    public AcceptRewriter(rewriter: SyntaxRewriter): SyntaxRedNode { return rewriter.Visit${elName}(this); }
}`;
  }).join("\n\n")}

${generateSyntaxFactory(visibleElements)}

${generateNodeVisitorAndRewriter(visibleElements, sanitize(rootElement.name))}
`;
}

/**
 * Names exported by ts-core.txt that the generated parser code may reference.
 * Only the ones that occur in the body are imported (Go's detectGoImports).
 */
const CORE_EXPORT_NAMES = [
  'Char', 'CancellationToken', 'CancellationTokenNone', 'OperationCanceledError', 'ITextDocument',
  'KeywordTrieNode', 'ULongMax', 'CreateTerminalFunc', 'DfaMatcher', 'TriviaCanMatchFunc', 'MatchState',
  'SpeculativeResult', 'ParserExtensions', 'StringTextDocument', 'ExpectedRule', 'ParseError',
  'ParseResult', 'NodeStructure', 'GreenNode', 'GreenNodeGeneric', 'GreenNodeKey', 'CSTNode',
  'SpatialCSTIndex', 'TransactionalCSTIndex', 'PendingEdit', 'MemoOffsetMap', 'TranslatedCSTIndex',
  'IncrementalMode', 'ParserOptions', 'ParserContext', 'TextEdit', 'IParserRunner', 'IncrementalParser',
  'QueryCapture', 'QueryMatch', 'QueryPatternType', 'QueryPattern', 'QueryPredicateOperator',
  'QueryPredicate', 'RelativeQueryCapture', 'RelativeQueryMatch', 'CandInfo', 'CSTQuery',
  'CandidateCursor', 'RedNode', 'ProfilerNode', 'GetPreOrderCandidates', 'hashString'
];

function detectCoreImports(code: string): string[] {
  // IncrementalParser and the query engine are not referenced by the parser
  // body; only import names that actually occur as identifiers.
  return CORE_EXPORT_NAMES.filter(name => new RegExp(`\\b${name}\\b`).test(code));
}

/**
 * Generates the specific Parser and supporting AST Node structure for TS.
 */
export function generateParserAndNodeTSCode(rootElement: SyntaxElement, namespaceName: string = "SyntaxEngine", includeProfiler: boolean = false): string {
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
    return `    [${uId}, [${sortedSibIds.join(', ')}]]`;
  }).join(",\n");

  const ruleIsLoopList = Array.from(analysis.loopRules).map(uId => `    ${uId}`).join(",\n");

  const ruleFirstRangesMapping = Array.from(analysis.ruleFirstRanges.entries()).map(([uId, flat]) =>
    `    [${uId}, [${flat.join(', ')}]]`
  ).join(",\n");

  const ruleIdMapping = analysis.ruleIdMapping
    .map(m => `    [${m.uniqueId}, ${m.ruleId}]`)
    .join(",\n");
  const ruleExpectationsMapping = analysis.expectations.map(e => {
    const templates = e.descriptions.map(d =>
      `{ RuleId: ${e.rule.id}, Description: "${escapeString(d)}", ElementName: "${escapeString(e.elementName)}" }`
    );
    return `    [${e.uniqueId}, [${templates.join(", ")}]]`;
  }).join(",\n");

  function getNodeTypeExpr(varName: string): string {
    return `${rootName}Parser.GetNodeType(${varName})`;
  }

  function getAddNodeIfValidCode(varName: string, listName: string = 'results'): string {
    return `if (${varName} != null && ${getIsValidNodeExpr(varName)}) ${listName}.push(${varName});`;
  }

  function getRemoveErrorsExpr(baseErrorsVar: string, countExpr?: string): string {
    const count = countExpr ?? `ctx.RecoveredErrors.length - ${baseErrorsVar}`;
    return `ctx.RecoveredErrors.splice(${baseErrorsVar}, ${count});`;
  }

  function getTryRecoverExpr(rule: any, expectedMsgExpr: string, startOffsetExpr: string = 'st.currentOffset'): string {
    const ruleId = rule.id;
    const uniqueId = rule.uniqueId ?? rule.id;
    return `const failRes_${ruleId} = ParserExtensions.TryRecover(text, this, SyntaxGreenNode.CreateTerminal, ${startOffsetExpr}, ${ruleId}, ${uniqueId}, ${getRecoveryErrorExpr(rule, expectedMsgExpr)}, st, results, lastStructuralResultsCount, (st.hasCommitted || isRoot), ctx);
                        if (failRes_${ruleId}) return failRes_${ruleId};`;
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

  // Generate names and TS code for each unique pattern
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
    const dfaMethod = generateDFATSMethod(name, match.regex, fallbackRuleId, primaryType);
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
  /**
   * Emits (once) the trie field for a choice/loop rule and returns the mask
   * declaration for one sweep, or null when the rule has no literal-led alts.
   */
  function buildKeywordDispatch(rule: any, armedExpr: string): { decl: string; maskVar: string } | null {
    const data = SyntaxElement.describeKeywordDispatch(rule);
    if (!data || data.literals.length === 0) return null;
    const alternativeCount = Array.isArray(rule.value) ? rule.value.length : 0;
    if (alternativeCount === 0 || alternativeCount > 64) return null;
    const fieldName = `KeywordTrie_${rule.id}`;
    if (!keywordTrieFields.has(fieldName)) {
      const literals = data.literals
        .map((l: any) => `["${escapeString(l.text)}", ${l.alternative}]`)
        .join(', ');
      const alwaysMask = data.always
        .filter((a: number) => a < 64)
        .map((a: number) => `1n << ${a}n`)
        .join(' | ');
      keywordTrieFields.set(fieldName, `const ${fieldName}: KeywordTrieNode = KeywordTrieNode.Build(
        [${literals}],
        ${alwaysMask || '0n'},
        ${data.hasWhitespaceLiteral ? 'true' : 'false'});`);
    }
    const maskVar = `keywordMask_${rule.id}`;
    const triviaArg = SyntaxElement.defaultLeadingTrivia ? 'this.DefaultTriviaCanMatchFunc' : 'null';
    return {
      maskVar,
      decl: `const ${maskVar}: bigint = (${armedExpr}) ? ULongMax : ParserExtensions.KeywordCandidates(${fieldName}, text, st.currentOffset, ${triviaArg});`
    };
  }

  /**
   * Pure test: can the default leading trivia match at this offset? Only DFA
   * calls and literal comparisons - running the trivia parser here would warm
   * the memo and change later recovery bookkeeping.
   */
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
          .map(([s, e]) => (s === e ? `c === ${tsFormatChar(s)}` : `(c >= ${tsFormatChar(s)} && c <= ${tsFormatChar(e)})`))
          .join(' || ');
        lines.push(`        if (${cond}) return true;`);
      }
      for (const p of first.patterns) {
        if (p instanceof RegExp) {
          if (isSimpleCaseInsensitiveRegex(p)) {
            lines.push(`        if (ParserExtensions.MatchLiteral(text, offset, "${escapeString(p.source)}", ${p.source.length}, true)) return true;`);
          } else if (dfaRegistry.hasDfaMethod(p)) {
            const fn = getOrCreateDfaMethod(p, 'Spec', 0);
            lines.push(`        if (this.${fn}(text, offset) != null) return true;`);
          } else {
            alwaysTrue = true;
          }
        } else if (typeof p === 'string') {
          lines.push(`        if (ParserExtensions.MatchLiteral(text, offset, "${escapeString(p)}", ${p.length}, false)) return true;`);
        } else {
          alwaysTrue = true;
        }
      }
    }
    if (alwaysTrue) {
      return `    private DefaultTriviaCanMatch(text: ITextDocument, offset: number): boolean { return true; }
    private _defaultTriviaCanMatch: TriviaCanMatchFunc | null = null;
    private get DefaultTriviaCanMatchFunc(): TriviaCanMatchFunc { return this._defaultTriviaCanMatch ??= (t, o) => this.DefaultTriviaCanMatch(t, o); }`;
    }
    return `    private DefaultTriviaCanMatch(text: ITextDocument, offset: number): boolean
    {
        if (offset >= text.Length) return true;
        const c = text.At(offset);
${lines.join('\n')}
        return false;
    }
    private _defaultTriviaCanMatch: TriviaCanMatchFunc | null = null;
    private get DefaultTriviaCanMatchFunc(): TriviaCanMatchFunc { return this._defaultTriviaCanMatch ??= (t, o) => this.DefaultTriviaCanMatch(t, o); }`;
  }

  // Core & custom nodes elements list mapping to TS NodeType enum
  const visibleParserElements = elements.filter(el => !el.isHiddenElement);
  const customNodeTypes = Array.from(new Set(visibleParserElements.map(el => sanitize(el.name))));
  // Generate switch cases for RedNode mapping
  const factoryCases = visibleParserElements.map(el => {
    const elName = sanitize(el.name);
    return `            case NodeType.${elName}: return new ${elName}Node(this, parent, offset);`;
  }).join("\n");
  // Generate rule-flattened parser methods for each element
  const parserMethods = elements.map(el => {
    const elName = sanitize(el.name);
    const childElements = new Set<string>();

    // Flatten rules inside sequence into linear TS code
    const ruleBlocks = el.rules.map((rule, ruleIndex) => {
      const ruleId = rule.id;
      const uniqueId = rule.uniqueId ?? rule.id;

      const structUpdate = ``;
      const startOffsetForFailure = `st.currentOffset`;
      if (rule.type === 'literal') {
        const esc = escapeString(rule.value);
        if (rule.value.length === 1) {
          const charLit = esc === "\\\\" ? "\\\\" : esc.replace(/'/g, "\\'");
          return `
            ${getRuleComment(rule)}
            const failRes_${ruleId} = ParserExtensions.MatchAndAddCharacter(text, this, SyntaxGreenNode.CreateTerminal, ${ruleId}, ${uniqueId}, '${charLit}', "${esc}", false, st, results, lastStructuralResultsCount, isRoot, ctx, ${getRecoveryErrorExpr(rule, `"Expected literal: ${esc}"`)});
            if (failRes_${ruleId}) return failRes_${ruleId};`;
        } else {
          return `
            ${getRuleComment(rule)}
            const failRes_${ruleId} = ParserExtensions.MatchAndAddLiteral(text, this, SyntaxGreenNode.CreateTerminal, ${ruleId}, ${uniqueId}, "${esc}", ${rule.value.length}, false, st, results, lastStructuralResultsCount, isRoot, ctx, ${getRecoveryErrorExpr(rule, `"Expected literal: ${esc}"`)});
            if (failRes_${ruleId}) return failRes_${ruleId};`;
        }
      }
      if (rule.type === 'literalMatch') {
        const dfaMethodName = getOrCreateDfaMethod(rule.value.pattern, 'Rule', ruleId);
        const targetLiteral = escapeString(rule.value.literal);
        const dfaId = getDfaId(rule.value.pattern);
        return `
            ${getRuleComment(rule)}
            const failRes_${ruleId} = ParserExtensions.MatchAndAddDfaStrict(text, this, SyntaxGreenNode.CreateTerminal, ${ruleId}, ${uniqueId}, ${dfaId}, this.${dfaMethodName}, "${targetLiteral}", false, st, results, lastStructuralResultsCount, isRoot, ctx, ${getRecoveryErrorExpr(rule, `"Expected strict literal: \\"${targetLiteral}\\""`)});
            if (failRes_${ruleId}) return failRes_${ruleId};`;
      }
      if (rule.type === 'caseInsensitiveLiteralMatch') {
        const dfaMethodName = getOrCreateDfaMethod(rule.value.pattern, 'Rule', ruleId);
        const targetLiteral = escapeString(rule.value.literal);
        const dfaId = getDfaId(rule.value.pattern);
        return `
            ${getRuleComment(rule)}
            const failRes_${ruleId} = ParserExtensions.MatchAndAddDfaStrict(text, this, SyntaxGreenNode.CreateTerminal, ${ruleId}, ${uniqueId}, ${dfaId}, this.${dfaMethodName}, "${targetLiteral}", true, st, results, lastStructuralResultsCount, isRoot, ctx, ${getRecoveryErrorExpr(rule, `"Expected case-insensitive strict literal : \\"${targetLiteral}\\""`)});
            if (failRes_${ruleId}) return failRes_${ruleId};`;
      }
      if (rule.type === 'caseInsensitiveLiteral') {
        const esc = escapeString(rule.value.source);
        if (rule.value.source.length === 1) {
          const charLit = esc === "\\\\" ? "\\\\" : esc.replace(/'/g, "\\'");
          return `
            ${getRuleComment(rule)}
            const failRes_${ruleId} = ParserExtensions.MatchAndAddCharacter(text, this, SyntaxGreenNode.CreateTerminal, ${ruleId}, ${uniqueId}, '${charLit}', "${esc}", true, st, results, lastStructuralResultsCount, isRoot, ctx, ${getRecoveryErrorExpr(rule, `"Expected case-insensitive literal: ${esc}"`)});
            if (failRes_${ruleId}) return failRes_${ruleId};`;
        } else {
          return `
            ${getRuleComment(rule)}
            const failRes_${ruleId} = ParserExtensions.MatchAndAddLiteral(text, this, SyntaxGreenNode.CreateTerminal, ${ruleId}, ${uniqueId}, "${esc}", ${rule.value.source.length}, true, st, results, lastStructuralResultsCount, isRoot, ctx, ${getRecoveryErrorExpr(rule, `"Expected case-insensitive literal: ${esc}"`)});
            if (failRes_${ruleId}) return failRes_${ruleId};`;
        }
      }
      if (rule.type === 'regex') {
        const dfaMethodName = getOrCreateDfaMethod(rule.value, 'Rule', ruleId);
        const dfaId = getDfaId(rule.value);
        return `
            ${getRuleComment(rule)}
            const failRes_${ruleId} = ParserExtensions.MatchAndAddDfa(text, this, SyntaxGreenNode.CreateTerminal, ${ruleId}, ${uniqueId}, ${dfaId}, NodeStructure.Token, this.${dfaMethodName}, st, results, lastStructuralResultsCount, isRoot, ctx, ${getRecoveryErrorExpr(rule, `"Expected match for pattern"`)});
            if (failRes_${ruleId}) return failRes_${ruleId};`;
      }
      if (rule.type === 'element') {
        const subName = sanitize(rule.value.name);
        childElements.add(subName);
        return `
            ${getRuleComment(rule)}
            const failRes_${ruleId} = ParserExtensions.ParseAndAddElement(text, this, SyntaxGreenNode.CreateTerminal, ${ruleId}, ${uniqueId}, (t, o, m, c) => this.Parse${subName}(t, o, m, c), memo, st, results, lastStructuralResultsCount, isRoot, ctx, ${getRecoveryErrorExpr(rule, `"Expected sub-element ${rule.value.name}"`)});
            if (failRes_${ruleId}) return failRes_${ruleId};`;
      }
      if (rule.type === 'choice') {
        const patterns = rule.value as any[];
        const baseErrorsVar = `baseErrors_${ruleId}`;
        const expectedDesc = patterns.map(p => SyntaxElement.getPatternDescription(p)).join(", ");
        const expectedMsg = `Expected one of: ${expectedDesc}`;
        // A failed choice feeds its furthest-failure offset to recovery, so
        // dispatch is only used when this failure cannot recover.
        const keywordDispatch = buildKeywordDispatch(rule, '(st.hasCommitted || ctx.ForceRecover || isRoot)');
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
                if (!choiceMatched_${ruleId}${keywordDispatch ? ` && (${keywordDispatch.maskVar} & (1n << ${altIdx}n)) !== 0n` : ''})
                {
                    ${spec.code.trim()}
                    if (${spec.matchedName})
                    {
                        const branchErrorsCount_${sId} = ctx.RecoveredErrors.length - ${baseErrorsVar};
                        if (branchErrorsCount_${sId} === 0)
                        {
                            ${getAddNodeIfValidCode(spec.parsedNodeName)}
                            st.currentOffset = ${spec.newOffsetName};
                            st.hasCommitted = true;
                            choiceMatched_${ruleId} = true;
                        }
                        else
                        {
                            if (backupNode_${ruleId} == null)
                            {
                                backupNode_${ruleId} = ${spec.parsedNodeName};
                                backupOffset_${ruleId} = ${spec.newOffsetName};
                                backupErrors_${ruleId} = ctx.RecoveredErrors.slice(${baseErrorsVar}, ${baseErrorsVar} + branchErrorsCount_${sId});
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
            if (!st.panicked)
            {
                const startOffset_${ruleId} = st.currentOffset;
                let choiceMatched_${ruleId} = false;
                const ${baseErrorsVar} = ctx.RecoveredErrors.length;
                ${keywordDispatch ? keywordDispatch.decl : ''}
                let backupNode_${ruleId}: GreenNode | null = null;
                let backupOffset_${ruleId} = -1;
                let backupErrors_${ruleId}: ParseError[] | null = null;
${choiceChecks.join("\n")}
                if (!choiceMatched_${ruleId} && backupNode_${ruleId} != null)
                {
                    ${getAddNodeIfValidCode(`backupNode_${ruleId}`)}
                    st.currentOffset = backupOffset_${ruleId};
                    st.hasCommitted = true;
                    ctx.RecoveredErrors.push(...backupErrors_${ruleId}!);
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
            if (!st.panicked)
            {
                const startOffset_${ruleId} = st.currentOffset;
                const ${escErrorsVar} = ctx.RecoveredErrors.length;
                ${spec.code.trim()}
                if (${spec.matchedName})
                {
                    ${getAddNodeIfValidCode(spec.parsedNodeName)}
                    st.currentOffset = ${spec.newOffsetName};
                }
                else
                {
                    ${getRemoveErrorsExpr(escErrorsVar)}
                    st.currentOffset = startOffset_${ruleId};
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
                        const ${escErrorsVar}_branch = ctx.RecoveredErrors.length;
                        const savedOffset_${sId} = st.currentOffset;
                        ${spec.code.trim()}
                        let isBranchMatched_${sId} = false;
                        if (${spec.matchedName} && ${spec.newOffsetName} > savedOffset_${sId})
                        {
                            matchedValidationVar_${ruleId} = true;
                            matchedItems_${ruleId}[${idx}] = true;
                            ${getAddNodeIfValidCode(spec.parsedNodeName)}
                            st.currentOffset = ${spec.newOffsetName};
                            isBranchMatched_${sId} = true;
                        }
                        else
                        {
                            ${getRemoveErrorsExpr(`${escErrorsVar}_branch`)}
                            st.currentOffset = savedOffset_${sId};
                        }

                        if (isBranchMatched_${sId})
                            continue;
                    }
            `);
          });

          const requiredChecks: string[] = [];
          if (rule.requiredIndices && rule.requiredIndices.size > 0) {
            rule.requiredIndices.forEach((idx: number) => {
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
                 let allRequiredMatched_${ruleId} = true;
                 let missingLabel_${ruleId} = "";
                 ${requiredChecks.join('\n')}
                 if (!allRequiredMatched_${ruleId})
                 {
                     results.splice(initialResultsCount_${ruleId}, results.length - initialResultsCount_${ruleId});
                     st.currentOffset = startOffset_${ruleId};
                     ${getTryRecoverExpr(rule, `"Missing required element in unordered list: " + missingLabel_${ruleId}`, `startOffset_${ruleId}`)}
                 }
          ` : '';

          return `
            ${getRuleComment(rule)}
            if (!st.panicked)
            {
                const startOffset_${ruleId} = st.currentOffset;
                const initialResultsCount_${ruleId} = results.length;
                const matchedItems_${ruleId}: boolean[] = new Array(${patterns.length}).fill(false);
                let matchedValidationVar_${ruleId} = true;
                
                while (matchedValidationVar_${ruleId} && st.currentOffset < text.Length)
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
          const keywordDispatch = buildKeywordDispatch(rule, '(ctx.ForceRecover || isRoot)');

          const branchChecks: string[] = [];
          patterns.forEach((p, idx) => {
            const sId = nextSpecId();
            let specificDfaName: string | undefined;
            if (p instanceof RegExp) {
              specificDfaName = getOrCreateDfaMethod(p, 'Spec', ruleId);
            }
            const spec = compileSpeculativeMatch(p, ruleId, sId, childElements, specificDfaName, getOrCreateDfaMethod, getDfaId);
            branchChecks.push(`
                    if (${keywordDispatch ? `(${keywordDispatch.maskVar} & (1n << ${idx}n)) !== 0n` : 'true'})
                    {
                        const beforeBranchOffset = st.currentOffset;
                        const ${escErrorsVar}_branch = ctx.RecoveredErrors.length;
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
              if (!st.panicked)
              {
                  const startOffset_${ruleId} = st.currentOffset;
                  const startLoopOffset = st.currentOffset;
                  const loopResults: (GreenNode | null)[] = [];
                  while (st.currentOffset < text.Length)
                  {
                      let matchedBranch = false;
                      let matchedNode: GreenNode | null = null;
                      let branchNewOffset = st.currentOffset;
                      ${keywordDispatch ? keywordDispatch.decl : ''}

                      matched_branch_${ruleId}: {
                          ${branchChecks.join("\n").trim()}
                      }

                      if (matchedBranch)
                      {
                          loopResults.push(matchedNode);
                          st.currentOffset = branchNewOffset;
                      }
                      else break;
                  }
                  if (loopResults.length > 0)
                  {
                      results.push(SyntaxGreenNode.Create(NodeType.None, NodeStructure.ZeroOrMore, loopResults, ${ruleId}, st.currentOffset - startLoopOffset));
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
              if (!st.panicked)
              {
                  const startOffset_${ruleId} = st.currentOffset;
                  const startLoopOffset = st.currentOffset;
                  const loopResults: (GreenNode | null)[] = [];
                  while (st.currentOffset < text.Length)
                  {
                      const beforeIterOffset = st.currentOffset;
                      const ${escErrorsVar} = ctx.RecoveredErrors.length;
                      ${spec.code.trim()}
                      if (${spec.matchedName} && ${spec.newOffsetName} > beforeIterOffset)
                      {
                          loopResults.push(${spec.parsedNodeName});
                          st.currentOffset = ${spec.newOffsetName};
                      }
                      else
                      {
                          ${getRemoveErrorsExpr(escErrorsVar)}
                          break;
                      }
                  }
                  if (loopResults.length > 0)
                  {
                      results.push(SyntaxGreenNode.Create(NodeType.None, NodeStructure.ZeroOrMore, loopResults, ${ruleId}, st.currentOffset - startLoopOffset));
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
          const keywordDispatch = buildKeywordDispatch(rule, '(ctx.ForceRecover || isRoot)');

          const branchChecks: string[] = [];
          patterns.forEach((p, idx) => {
            const sId = nextSpecId();
            let specificDfaName: string | undefined;
            if (p instanceof RegExp) {
              specificDfaName = getOrCreateDfaMethod(p, 'Spec', ruleId);
            }
            const spec = compileSpeculativeMatch(p, ruleId, sId, childElements, specificDfaName, getOrCreateDfaMethod, getDfaId);
            branchChecks.push(`
                    if (${keywordDispatch ? `(${keywordDispatch.maskVar} & (1n << ${idx}n)) !== 0n` : 'true'})
                    {
                        const beforeBranchOffset = st.currentOffset;
                        const ${escErrorsVar}_branch = ctx.RecoveredErrors.length;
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
              if (!st.panicked)
              {
                  const startOffset_${ruleId} = st.currentOffset;
                  const startLoopOffset = st.currentOffset;
                  const loopResults: (GreenNode | null)[] = [];
                  while (st.currentOffset < text.Length)
                  {
                      let matchedBranch = false;
                      let matchedNode: GreenNode | null = null;
                      let branchNewOffset = st.currentOffset;
                      ${keywordDispatch ? keywordDispatch.decl : ''}

                      matched_branch_${ruleId}: {
                          ${branchChecks.join("\n").trim()}
                      }

                      if (matchedBranch)
                      {
                          loopResults.push(matchedNode);
                          st.currentOffset = branchNewOffset;
                      }
                      else break;
                  }
                  if (loopResults.length > 0)
                  {
                      results.push(SyntaxGreenNode.Create(NodeType.None, NodeStructure.OneOrMore, loopResults, ${ruleId}, st.currentOffset - startLoopOffset));
                      st.hasCommitted = true;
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
              if (!st.panicked)
              {
                  const startOffset_${ruleId} = st.currentOffset;
                  const startLoopOffset = st.currentOffset;
                  const loopResults: (GreenNode | null)[] = [];
                  while (st.currentOffset < text.Length)
                  {
                      const beforeIterOffset = st.currentOffset;
                      const ${escErrorsVar} = ctx.RecoveredErrors.length;
                      ${spec.code.trim()}
                      if (${spec.matchedName} && ${spec.newOffsetName} > beforeIterOffset)
                      {
                          loopResults.push(${spec.parsedNodeName});
                          st.currentOffset = ${spec.newOffsetName};
                      }
                      else
                      {
                          ${getRemoveErrorsExpr(escErrorsVar)}
                          break;
                      }
                  }
                  if (loopResults.length > 0)
                  {
                      results.push(SyntaxGreenNode.Create(NodeType.None, NodeStructure.OneOrMore, loopResults, ${ruleId}, st.currentOffset - startLoopOffset));
                      st.hasCommitted = true;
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
          seqCode = `let seqMatched_${ruleId} = true;\n`;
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
                    if (${spec.matchedName}) st.currentOffset = ${spec.newOffsetName};
                    else seqMatched_${ruleId} = false;
                }
              `;
            } else {
              seqCode += `
                if (seqMatched_${ruleId})
                {
                    ${spec.code.trim()}
                    if (${spec.matchedName}) st.currentOffset = ${spec.newOffsetName};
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
                const skipRes_${ruleId} = this.Parse${triviaName}(text, scanOffset_${ruleId}, memo, ctx);
                if (skipRes_${ruleId}.Success) scanOffset_${ruleId} = skipRes_${ruleId}.NewOffset;`;
        } else if (SyntaxElement.defaultLeadingTrivia instanceof RegExp) {
          const dfaName = getOrCreateDfaMethod(SyntaxElement.defaultLeadingTrivia, 'Spec', ruleId);
          triviaSkipCode = `
                const matchedVal_${ruleId} = this.${dfaName}(text, scanOffset_${ruleId});
                if (matchedVal_${ruleId} != null) scanOffset_${ruleId} += matchedVal_${ruleId}.length;`;
        } else if (typeof SyntaxElement.defaultLeadingTrivia === 'string') {
          const escTrivia = escapeString(SyntaxElement.defaultLeadingTrivia);
          // The C# emitter interpolated the literal unquoted here (a latent bug
          // on a path no grammar takes); the TS port quotes it so it compiles.
          triviaSkipCode = `
                if (ParserExtensions.MatchLiteral(text, scanOffset_${ruleId}, "${escTrivia}", ${SyntaxElement.defaultLeadingTrivia.length})) scanOffset_${ruleId} += ${SyntaxElement.defaultLeadingTrivia.length};`;
        }

        return `
            ${getRuleComment(rule)}
            if (!st.panicked)
            {
                const ${escErrorsVar} = ctx.RecoveredErrors.length;
                const backupOffset_${ruleId} = st.currentOffset;
                let scanOffset_${ruleId} = st.currentOffset;
                // ----- SKIP TRIVIA START -----
                ${triviaSkipCode.trim()}
                // ----- SKIP TRIVIA END -----
                st.currentOffset = scanOffset_${ruleId};
                ${seqCode.trim()}
                st.currentOffset = backupOffset_${ruleId};
                if (${finalMatchCheck})
                {
                    ${getRemoveErrorsExpr(escErrorsVar)}
                    return new ParseResult({ Success: false, Error: "${escapeString(`Forbidden pattern${Array.isArray(rule.value) ? ' sequence' : ''} matched: ${(Array.isArray(rule.value) ? rule.value : [rule.value]).map((p: any) => SyntaxElement.getPatternDescription(p)).join(' ')}`)}", NewOffset: backupOffset_${ruleId}, DependencyLimit: st.localMaxOffset, RuleId: ${ruleId} });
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
          seqCode = `let seqMatched_${ruleId} = true;\n`;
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
                        st.currentOffset = ${spec.newOffsetName};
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
                        st.currentOffset = ${spec.newOffsetName};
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
                const skipRes_${ruleId} = this.Parse${triviaName}(text, scanOffset_${ruleId}, memo, ctx);
                if (skipRes_${ruleId}.Success)
                {
                    scanOffset_${ruleId} = skipRes_${ruleId}.NewOffset;
                }`;
        } else if (SyntaxElement.defaultLeadingTrivia instanceof RegExp) {
          const dfaName = getOrCreateDfaMethod(SyntaxElement.defaultLeadingTrivia, 'Spec', ruleId);
          triviaSkipCode = `
                const matchedVal_${ruleId} = this.${dfaName}(text, scanOffset_${ruleId});
                if (matchedVal_${ruleId} != null)
                {
                    scanOffset_${ruleId} += matchedVal_${ruleId}.length;
                }`;
        } else if (typeof SyntaxElement.defaultLeadingTrivia === 'string') {
          const escTrivia = escapeString(SyntaxElement.defaultLeadingTrivia);
          triviaSkipCode = `
                const litTrivia_${ruleId} = "${escTrivia}";
                if (ParserExtensions.MatchLiteral(text, scanOffset_${ruleId}, litTrivia_${ruleId}, ${SyntaxElement.defaultLeadingTrivia.length}))
                {
                    scanOffset_${ruleId} += ${SyntaxElement.defaultLeadingTrivia.length};
                }`;
        }

        return `
            ${getRuleComment(rule)}
            if (!st.panicked)
            {
                const ${escErrorsVar} = ctx.RecoveredErrors.length;
                const backupOffset_${ruleId} = st.currentOffset;
                let scanOffset_${ruleId} = st.currentOffset;
                // ----- SKIP TRIVIA START -----
                ${triviaSkipCode.trim()}
                // ----- SKIP TRIVIA END -----
                st.currentOffset = scanOffset_${ruleId};
                ${seqCode.trim()}
                st.currentOffset = backupOffset_${ruleId};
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
          let code = `let ${indexVar} = -1;\n                    let ${nodeVar}: GreenNode | null = null;\n                    let ${offsetVar} = st.currentOffset;`;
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
                        const altErrors_${sId} = ctx.RecoveredErrors.length;
                        ${spec.code.trim()}
                        if (${spec.matchedName})
                        {
                            ${indexVar} = ${i};
                            ${nodeVar} = ${spec.parsedNodeName};
                            ${offsetVar} = ${spec.newOffsetName};
                        }
                        else
                        {
                            ${getRemoveErrorsExpr(`altErrors_${sId}`)}
                        }
                    }
                    ${i === 0 ? '' : '}'}`;
          });
          return { code, indexVar, nodeVar, offsetVar };
        };

        const commitItem = (attempt: { indexVar: string; nodeVar: string; offsetVar: string }) => `
                        listCount_${ruleId}++;
                        listSeen_${ruleId}[${attempt.indexVar}] = true;
                        ${getAddNodeIfValidCode(attempt.nodeVar, 'listResults')}
                        st.currentOffset = ${attempt.offsetVar};`;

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
                let missingLabel_${ruleId} = "";
                ${requiredIndices.map(idx => `if (missingLabel_${ruleId} === "" && !listSeen_${ruleId}[${idx}]) missingLabel_${ruleId} = "${escapeString(altName(alternatives[idx]))}";`).join('\n                ')}
                if (listCount_${ruleId} > 0 && missingLabel_${ruleId} !== "")
                {
                    listOk_${ruleId} = false;
                    st.currentOffset = startOffset_${ruleId};
                    ${getRemoveErrorsExpr(escErrorsVar)}
                    ${getTryRecoverExpr(rule, `"Missing required element in separated list: " + missingLabel_${ruleId}`, `startOffset_${ruleId}`)}
                }`;

        return `
            ${getRuleComment(rule)}
            if (!st.panicked)
            {
                const startOffset_${ruleId} = st.currentOffset;
                const listResults: GreenNode[] = [];
                const ${escErrorsVar} = ctx.RecoveredErrors.length;
                let listCount_${ruleId} = 0;
                const listSeen_${ruleId}: boolean[] = new Array(${alternatives.length}).fill(false);
                let firstItemDone_${ruleId} = false;
                ${allowLeading ? `
                {
                    const leadErrors_${ruleId} = ctx.RecoveredErrors.length;
                    ${specSep.code.trim()}
                    if (${specSep.matchedName})
                    {
                        const leadSepOffset_${ruleId} = ${specSep.newOffsetName};
                        const leadSepNode_${ruleId} = ${specSep.parsedNodeName};
                        st.currentOffset = leadSepOffset_${ruleId};
                        ${leadAttempt.code}
                        st.currentOffset = startOffset_${ruleId};
                        if (${leadAttempt.indexVar} >= 0)
                        {
                            ${getAddNodeIfValidCode(`leadSepNode_${ruleId}`, 'listResults')}
                            ${commitItem(leadAttempt)}
                            firstItemDone_${ruleId} = true;
                        }
                        else
                        {
                            ${getRemoveErrorsExpr(`leadErrors_${ruleId}`)}
                        }
                    }
                }` : ''}

                if (!firstItemDone_${ruleId})
                {
                    const firstErrors_${ruleId} = ctx.RecoveredErrors.length;
                    ${firstAttempt.code}
                    if (${firstAttempt.indexVar} >= 0)
                    {
                        ${commitItem(firstAttempt)}
                    }
                    else
                    {
                        // Zero-or-more: an empty list is valid (e.g. {} or []).
                        ${getRemoveErrorsExpr(`firstErrors_${ruleId}`)}
                    }
                }

                while (st.currentOffset < text.Length)
                {
                    const beforeSepOffset_${ruleId} = st.currentOffset;
                    const sepErrors_${ruleId} = ctx.RecoveredErrors.length;
                    ${specSep.code.trim()}
                    if (!${specSep.matchedName})
                    {
                        ${getRemoveErrorsExpr(`sepErrors_${ruleId}`)}
                        break;
                    }
                    const sepNodeOffset_${ruleId} = ${specSep.newOffsetName};
                    const sepNode_${ruleId} = ${specSep.parsedNodeName};
                    st.currentOffset = sepNodeOffset_${ruleId};
                    const itemErrors_${ruleId} = ctx.RecoveredErrors.length;
                    ${loopAttempt.code}
                    st.currentOffset = beforeSepOffset_${ruleId};
                    if (${loopAttempt.indexVar} >= 0)
                    {
                        ${getAddNodeIfValidCode(`sepNode_${ruleId}`, 'listResults')}
                        ${commitItem(loopAttempt)}
                        if (st.currentOffset <= beforeSepOffset_${ruleId}) break;
                    }
                    else
                    {
                        ${getRemoveErrorsExpr(`itemErrors_${ruleId}`)}
                        ${allowTrailing ? `${getAddNodeIfValidCode(`sepNode_${ruleId}`, 'listResults')}
                        st.currentOffset = sepNodeOffset_${ruleId};` : `${getRemoveErrorsExpr(`sepErrors_${ruleId}`)}`}
                        break;
                    }
                }

                let listOk_${ruleId} = true;
                ${requiredCheck}

                if (listOk_${ruleId} && listResults.length > 0)
                    results.push(SyntaxGreenNode.Create(NodeType.None, NodeStructure.ZeroOrMore, listResults, ${ruleId}, st.currentOffset - startOffset_${ruleId}));
            }`;
      }
      if (rule.type === 'eof') {
        return `
            ${getRuleComment(rule)}
            if (!st.panicked)
            {
                const startOffset_${ruleId} = st.currentOffset;
                st.localMaxOffset = Math.max(st.localMaxOffset, st.currentOffset + 1);
                if (st.currentOffset === text.Length)
                {
                    results.push(SyntaxGreenNode.Create(NodeType.None, NodeStructure.Eof, null, ${ruleId}, 0));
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
      if (RuleHelper.resetsForceRecover(rule)) {
        forceOpen = `const savedForce_${uniqueId} = ctx.ForceRecover;\n            ctx.ForceRecover = false;`;
        forceClose = `ctx.ForceRecover = savedForce_${uniqueId};`;
      } else if (rule.type === 'oneOrMore') {
        forceOpen = `const savedForce_${uniqueId} = ctx.ForceRecover;\n            let forceIteration_${uniqueId} = 0;`;
        forceClose = `ctx.ForceRecover = savedForce_${uniqueId};`;
        inner = codeBlock.replace(
          /while \(st\.currentOffset < text\.Length\)\s*\{/,
          (m) => `${m}\n                      ctx.ForceRecover = forceIteration_${uniqueId}++ === 0 && savedForce_${uniqueId};`
        );
      }

      return `
            const prevForceRecover_${uniqueId} = ctx.ForceRecover;
            ctx.ForceRecover = prevForceRecover_${uniqueId} || st.hasCommitted;
            ctx.ActiveRuleStack.push(${uniqueId});
            try {
                  ${forceOpen}
                  ${inner}
                  ${forceClose}
            } finally {
                ctx.ActiveRuleStack.pop();
                ctx.ForceRecover = prevForceRecover_${uniqueId};
            }`;
    }).join("\n");
    const instantiator = `SyntaxGreenNode.Create(NodeType.${elName}, NodeStructure.Node, results, ruleId, st.currentOffset - offset)`;
    // With the profiler disabled the wrapper disappears entirely: Parse${elName}
    // *is* the core method, so the hot path pays neither the call nor the branch.
    const methodOpener = includeProfiler
      ? `    public Parse${elName}(text: ITextDocument, offset: number, memo: SpatialCSTIndex, ctx: ParserContext): ParseResult
    {
        // Cooperative cancellation: one token read per element attempt.
        ctx.CheckCancellation(offset);
        // Profiling lives in a thin wrapper so the parse path stays unindented
        // and unchanged; the extra call is negligible next to an element parse.
        if (!ctx.Profile) return this.Parse${elName}Core(text, offset, memo, ctx);
        const profilerNode = ctx.BeginProfile("${elName}", offset);
        try { return this.Parse${elName}Core(text, offset, memo, ctx); }
        finally { ctx.EndProfile(profilerNode); }
    }
    private Parse${elName}Core(text: ITextDocument, offset: number, memo: SpatialCSTIndex, ctx: ParserContext): ParseResult
    {
        const ruleId = ${el.id};`
      : `    public Parse${elName}(text: ITextDocument, offset: number, memo: SpatialCSTIndex, ctx: ParserContext): ParseResult
    {
        // Cooperative cancellation: one token read per element attempt.
        ctx.CheckCancellation(offset);
        const ruleId = ${el.id};`;
    return `${methodOpener}
        const cached = memo.TryGet(ruleId, offset);
        if (cached !== undefined)
        {
            if (cached !== null)
            {
                if (cached.RecoveredErrors != null)
                {
                    // Mirror the TS engine: the cached errors were already added
                    // to ctx by the original parse, so re-adding them blindly
                    // duplicates every recovered error on a memo hit.
                    for (const err of cached.RecoveredErrors)
                    {
                        if (!ctx.RecoveredErrors.some(e => e.Offset === err.Offset && e.Message === err.Message))
                        {
                            ctx.RecoveredErrors.push(err);
                        }
                    }
                }${includeProfiler ? `
                if (ctx.Profile) ctx.ProfileStack[ctx.ProfileStack.length - 1].CacheHit = true;` : ''}
                return cached;
            }
        }
        const st = new MatchState(offset);
        const results: (GreenNode | null)[] = [];
        const initialErrorsLength = ctx.RecoveredErrors.length;
        const isRoot = ${el === rootElement ? "true" : "false"};
        
        const lastStructuralOffset = offset;
        const lastStructuralResultsCount = 0;
${ruleBlocks}
        const nextRes = new ParseResult();
        nextRes.Success = true;
        nextRes.Node = ${instantiator};
        nextRes.NewOffset = st.currentOffset;
        nextRes.DependencyLimit = st.localMaxOffset;
        nextRes.RuleId = ruleId;
        nextRes.RecoveredErrors = ctx.RecoveredErrors.length > initialErrorsLength ? ctx.RecoveredErrors.slice(initialErrorsLength) : null;
        memo.Set(ruleId, offset, nextRes);
        return nextRes;
    }`;
  }).join("\n\n");
  const combinedRegexes = Array.from(new Set([...regexFields, ...speculativeRegexes]));

  const ruleCasesList = elements.map(el => {
    const elName = sanitize(el.name);
    return `            case ${el.id}: return this.Parse${elName}(text, offset, memo, ctx);`;
  });
  const elementRuleIdsMapping = elements.map(el => `    [NodeType.${sanitize(el.name)}, ${el.id}]`).join(",\n");
  const seenRuleCaseIds = new Set<number>();
  for (const rule of rules) {
    if (seenRuleCaseIds.has(rule.id)) continue;
    seenRuleCaseIds.add(rule.id);
    if (rule.type === 'element' && rule.value instanceof SyntaxElement) {
      ruleCasesList.push(`            case ${rule.id}: return this.Parse${sanitize(rule.value.name)}(text, offset, memo, ctx);`);
    } else if (rule.type === 'literal') {
      const lit = escapeString(rule.value);
      ruleCasesList.push(`            case ${rule.id}: if (ParserExtensions.MatchLiteral(text, offset, "${lit}", ${rule.value.length}, false)) return new ParseResult({ Success: true, NewOffset: offset + ${rule.value.length} }); return null;`);
    } else if (rule.type === 'caseInsensitiveLiteral') {
      const lit = escapeString(rule.value.source);
      ruleCasesList.push(`            case ${rule.id}: if (ParserExtensions.MatchLiteral(text, offset, "${lit}", ${rule.value.source.length}, true)) return new ParseResult({ Success: true, NewOffset: offset + ${rule.value.source.length} }); return null;`);
    } else if (rule.type === 'regex') {
      const dfaMethodName = getOrCreateDfaMethod(rule.value, 'Rule', rule.id);
      ruleCasesList.push(`            case ${rule.id}: { const mval_${rule.id} = this.${dfaMethodName}(text, offset); if (mval_${rule.id} != null) return new ParseResult({ Success: true, NewOffset: offset + mval_${rule.id}.length }); return null; }`);
    } else if (rule.type === 'eof') {
      ruleCasesList.push(`            case ${rule.id}: if (offset === text.Length) return new ParseResult({ Success: true, NewOffset: offset }); return null;`);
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
          ruleCasesList.push(`            case ${rule.id}:
                {
                    const ${resVar} = this.Parse${sanitize(uniqueItems[0].name)}(text, offset, memo, ctx);
                    return ${resVar} != null && ${resVar}.Success${progressCheck(resVar)} ? ${resVar} : null;
                }`);
        } else {
          ruleCasesList.push(`            case ${rule.id}: return this.Parse${sanitize(uniqueItems[0].name)}(text, offset, memo, ctx);`);
        }
      } else if (uniqueItems.length > 1) {
        const attempts = uniqueItems.map(item =>
          `                        res_${rule.id} = this.Parse${sanitize(item.name)}(text, offset, memo, ctx);
                        if (res_${rule.id} != null && res_${rule.id}.Success${progressCheck(`res_${rule.id}`)}) return res_${rule.id};`
        ).join("\n");
        ruleCasesList.push(`            case ${rule.id}:
                {
                    let res_${rule.id}: ParseResult | null;
${attempts}
                    return null;
                }`);
      }
    }
  }
  const ruleCases = ruleCasesList.join("\n");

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
    ruleTokenNamesInit = uniqueTokenNames.map(r => `    [${r.ruleId}, "${r.tokenName}"]`).join(",\n");
  }

  const parserCode = `export enum NodeType
{
    None = "None",
    ${customNodeTypes.map(t => `${t} = "${t}"`).join(",\n    ")}
}

export abstract class SyntaxRedNode extends RedNode
{
    constructor(green: GreenNode, parent: RedNode | null, offset: number)
    {
        super(green, parent, offset);
    }

    public abstract Accept(visitor: SyntaxVisitor): void;
    public abstract AcceptRewriter(rewriter: SyntaxRewriter): SyntaxRedNode;
}

export class GenericSyntaxRedNode extends SyntaxRedNode
{
    constructor(green: GreenNode, parent: RedNode | null, offset: number) { super(green, parent, offset); }

    public Accept(visitor: SyntaxVisitor): void { visitor.VisitDefault(this); }
    public AcceptRewriter(rewriter: SyntaxRewriter): SyntaxRedNode { return rewriter.VisitDefault(this); }
}

export class SyntaxGreenNode extends GreenNodeGeneric<NodeType>
{
    constructor(type: NodeType, structure: NodeStructure, value: unknown, ruleId: number, width: number)
    {
        super(value, ruleId, width, type, structure);
    }

    public CreateWith(structure: NodeStructure, value: unknown, width: number): GreenNode
    {
        return SyntaxGreenNode.Create(this.Type, structure, value, this.RuleId, width);
    }

    public CreateRedNode(parent: RedNode | null, offset: number): RedNode
    {
        switch (this.Type)
        {
${factoryCases}
            default: return new GenericSyntaxRedNode(this, parent, offset);
        }
    }

    // Thread-local in C#: parsing is typically per-thread and the lock on a
    // shared cache dominated the profile. Sharing across threads only saves memory.
    private static _greenNodeCache: Map<number, { Key: GreenNodeKey<NodeType>; Ref: WeakRef<SyntaxGreenNode> }[]> | null = null;
    private static _addedSincePrune: number = 0;

    public static Create(type: NodeType, structure: NodeStructure, value: unknown, ruleId: number, width: number): SyntaxGreenNode
    {
        const key = new GreenNodeKey<NodeType>(type, structure, width, value);
        const hashCode = key.GetHashCode();
        
        let cache = SyntaxGreenNode._greenNodeCache;
        if (cache == null)
        {
            cache = new Map();
            SyntaxGreenNode._greenNodeCache = cache;
        }
        const bucket = cache.get(hashCode);
        if (bucket != null)
        {
            for (const entry of bucket)
            {
                if (entry.Key.Equals(key))
                {
                    const cachedNode = entry.Ref.deref();
                    if (cachedNode !== undefined)
                    {
                        return cachedNode;
                    }
                }
            }
        }
        const newNode = new SyntaxGreenNode(type, structure, value, ruleId, width);
        if (bucket == null)
        {
            cache.set(hashCode, [{ Key: key, Ref: new WeakRef(newNode) }]);
        }
        else
        {
            const existing = bucket.find(e => e.Key.Equals(key));
            if (existing != null) existing.Ref = new WeakRef(newNode);
            else bucket.push({ Key: key, Ref: new WeakRef(newNode) });
        }
        
        SyntaxGreenNode._addedSincePrune++;
        if (SyntaxGreenNode._addedSincePrune > 5000)
        {
            SyntaxGreenNode.PruneCache(cache);
            SyntaxGreenNode._addedSincePrune = 0;
        }
        return newNode;
    }

    private static PruneCache(cache: Map<number, { Key: GreenNodeKey<NodeType>; Ref: WeakRef<SyntaxGreenNode> }[]>): void
    {
        for (const [hashCode, bucket] of cache)
        {
            const alive = bucket.filter(entry => entry.Ref.deref() !== undefined);
            if (alive.length === 0) cache.delete(hashCode);
            else cache.set(hashCode, alive);
        }
    }

    public static CreateTerminal(structure: NodeStructure, value: string | null, ruleId: number, width: number = -1): SyntaxGreenNode
    {
        return SyntaxGreenNode.Create(NodeType.None, structure, value, ruleId, width === -1 ? value!.length : width);
    }
    
    public static FromLiteral(text: string, ruleId: number): SyntaxGreenNode
    {
        return SyntaxGreenNode.Create(NodeType.None, NodeStructure.Literal, text, ruleId, text.length);
    }

    public static FromText(text: string, ruleId: number): SyntaxGreenNode
    {
        return SyntaxGreenNode.Create(NodeType.None, NodeStructure.Token, text, ruleId, text.length);
    }

    public static FromInteger(value: number, ruleId: number): SyntaxGreenNode
    {
        const text = String(value);
        return SyntaxGreenNode.Create(NodeType.None, NodeStructure.Token, text, ruleId, text.length);
    }

    public static FromFloat(value: number, ruleId: number): SyntaxGreenNode
    {
        const text = String(value);
        return SyntaxGreenNode.Create(NodeType.None, NodeStructure.Token, text, ruleId, text.length);
    }

    public static FromByte(value: number, ruleId: number): SyntaxGreenNode
    {
        const text = String(value);
        return SyntaxGreenNode.Create(NodeType.None, NodeStructure.Token, text, ruleId, text.length);
    }

    public static FromSByte(value: number, ruleId: number): SyntaxGreenNode
    {
        const text = String(value);
        return SyntaxGreenNode.Create(NodeType.None, NodeStructure.Token, text, ruleId, text.length);
    }

    public static FromInt16(value: number, ruleId: number): SyntaxGreenNode
    {
        const text = String(value);
        return SyntaxGreenNode.Create(NodeType.None, NodeStructure.Token, text, ruleId, text.length);
    }

    public static FromUInt16(value: number, ruleId: number): SyntaxGreenNode
    {
        const text = String(value);
        return SyntaxGreenNode.Create(NodeType.None, NodeStructure.Token, text, ruleId, text.length);
    }

    public static FromInt32(value: number, ruleId: number): SyntaxGreenNode
    {
        const text = String(value);
        return SyntaxGreenNode.Create(NodeType.None, NodeStructure.Token, text, ruleId, text.length);
    }

    public static FromUInt32(value: number, ruleId: number): SyntaxGreenNode
    {
        const text = String(value);
        return SyntaxGreenNode.Create(NodeType.None, NodeStructure.Token, text, ruleId, text.length);
    }

    public static FromInt64(value: number, ruleId: number): SyntaxGreenNode
    {
        const text = String(value);
        return SyntaxGreenNode.Create(NodeType.None, NodeStructure.Token, text, ruleId, text.length);
    }

    public static FromUInt64(value: number, ruleId: number): SyntaxGreenNode
    {
        const text = String(value);
        return SyntaxGreenNode.Create(NodeType.None, NodeStructure.Token, text, ruleId, text.length);
    }

    public static FromSingle(value: number, ruleId: number): SyntaxGreenNode
    {
        const text = String(value);
        return SyntaxGreenNode.Create(NodeType.None, NodeStructure.Token, text, ruleId, text.length);
    }

    public static FromDouble(value: number, ruleId: number): SyntaxGreenNode
    {
        const text = String(value);
        return SyntaxGreenNode.Create(NodeType.None, NodeStructure.Token, text, ruleId, text.length);
    }

    public static FromBoolean(value: boolean, ruleId: number): SyntaxGreenNode
    {
        const text = value ? "true" : "false";
        return SyntaxGreenNode.Create(NodeType.None, NodeStructure.Token, text, ruleId, text.length);
    }
}

// #region Rule Flattened Parser Engine

export const QueryInfo: Map<number, string> = new Map<number, string>([
${ruleTokenNamesInit}
]);

const ruleIdMapping: Map<number, number> = new Map<number, number>([
${ruleIdMapping}
]);

const ruleNextSiblings: Map<number, number[]> = new Map<number, number[]>([
${ruleNextSiblingsMapping}
]);

const ruleIsLoop: Set<number> = new Set<number>([
${ruleIsLoopList}
]);

const ruleFirstRanges: Map<number, number[]> = new Map<number, number[]>([
${ruleFirstRangesMapping}
]);

const ruleExpectations: Map<number, ExpectedRule[]> = new Map<number, ExpectedRule[]>([
${ruleExpectationsMapping}
]);

// NodeType (the element's stable identity in a green node) to element id.
// GreenNode.RuleId cannot be used for this: the node cache key omits it.
const elementRuleIds: Map<NodeType, number> = new Map<NodeType, number>([
${elementRuleIdsMapping}
]);

${keywordTrieFields.size > 0 ? Array.from(keywordTrieFields.values()).join('\n') + '\n' : ''}
export class ${rootName}Parser implements IParserRunner
{
    public get RuleIsLoop(): Set<number> { return ruleIsLoop; }
    public get RuleFirstRanges(): Map<number, number[]> { return ruleFirstRanges; }
    public get RuleNextSiblings(): Map<number, number[]> { return ruleNextSiblings; }
    public get RuleIdMapping(): Map<number, number> { return ruleIdMapping; }
    public get RuleExpectations(): Map<number, ExpectedRule[]> { return ruleExpectations; }
${buildDefaultTriviaCanMatch()}
    public TryGetElementRuleId(typeObject: unknown): number | null
    {
        if (typeof typeObject === 'string')
        {
            const elementId = elementRuleIds.get(typeObject as NodeType);
            if (elementId !== undefined)
            {
                return elementId;
            }
        }
        return null;
    }

    public static GetNodeType(node: GreenNode): NodeType;
    public static GetNodeType(node: RedNode | null): NodeType;
    public static GetNodeType(node: GreenNode | RedNode | null): NodeType
    {
        if (node instanceof GreenNode)
        {
            return node instanceof GreenNodeGeneric ? (node as GreenNodeGeneric<NodeType>).Type : NodeType.None;
        }
        const green = node?.Green ?? null;
        return green instanceof GreenNodeGeneric ? (green as GreenNodeGeneric<NodeType>).Type : NodeType.None;
    }

${combinedRegexes.join("\n")}
    public Parse(text: ITextDocument, offset: number, memo: SpatialCSTIndex, ctx: ParserContext): ParseResult
    {
        return this.Parse${rootName}(text, offset, memo, ctx);
    }
    public ParseRule(ruleId: number, text: ITextDocument, offset: number, memo: SpatialCSTIndex, ctx: ParserContext): ParseResult | null
    {
        switch (ruleId)
        {
${ruleCases}
            default: return null;
        }
    }
${parserMethods}
}
// #endregion
`;
  return parserCode;
}

/**
 * Import preamble of the generated parser module: the core names the body
 * references, plus the core re-export so a driver imports everything from the
 * parser module.
 */
function buildParserPreamble(body: string): string {
  const names = detectCoreImports(body);
  const importLine = names.length > 0 ? `import { ${names.join(', ')} } from './syntaxengine-core.js';\n` : '';
  return `${importLine}export * from './syntaxengine-core.js';\n\n`;
}

/**
 * Removes the import preamble so the parser body can be concatenated with the
 * core declarations in one file (the TS equivalent of Go's stripPackageAndImports).
 */
function stripParserPreamble(code: string): string {
  return code
    .replace(/^import \{[^}]*\} from '\.\/syntaxengine-core\.js';\r?\n/m, '')
    .replace(/^export \* from '\.\/syntaxengine-core\.js';\r?\n/m, '')
    .replace(/^\r?\n/, '');
}

export interface TSOptions {
  namespace?: string;
  includeProfiler?: boolean;
}

export class TSCodeGenerator extends BaseCodeGenerator {
  private namespaceName: string;
  private includeProfiler: boolean;

  constructor(rootElement: SyntaxElement, namespaceName: string = "SyntaxEngine", includeProfiler: boolean = false) {
    super(rootElement);
    this.namespaceName = namespaceName;
    this.includeProfiler = includeProfiler;
  }

  public generate(): string {
    const coreCode = generateCoreTSCode(this.namespaceName, this.includeProfiler);
    const parserCode = generateParserAndNodeTSCode(this.rootElement, this.namespaceName, this.includeProfiler);
    const astCode = generateStronglyTypedNodeClasses(this.rootElement, this.namespaceName);

    // The core declarations precede the parser: drop the module preamble that
    // would import them from a second file.
    const cleanParser = stripParserPreamble(parserCode);

    return `${coreCode}

// #region Specific Grammar Parser and Red Nodes
${cleanParser}

${astCode}
// #endregion
`;
  }
}

/**
 * Generates the complete, self-contained TS code string.
 */
export function generateFullTS(rootElement: SyntaxElement, options: TSOptions = {}): string {
  const generator = new TSCodeGenerator(rootElement, options.namespace ?? "SyntaxEngine", options.includeProfiler ?? false);
  return generator.generate();
}

/**
 * Custom file export interface representing independent TS compiler files.
 */
export interface GeneratedFile {
  name: string;
  content: string;
}

/**
 * Generates custom separate file splits so that core classes can stay un-duplicated
 * and strongly-typed nodes can reside in their own module.
 */
export function generateModularTS(
  rootElement: SyntaxElement,
  options: TSOptions = {}
): GeneratedFile[] {
  const ns = options.namespace || "SyntaxEngine";
  const includeProfiler = options.includeProfiler ?? false;
  const rootName = sanitize(rootElement.name);
  const files: GeneratedFile[] = [];
  // 1. Core classes file
  files.push({
    name: "syntaxengine-core.ts",
    content: generateCoreTSCode(ns, includeProfiler)
  });
  // 2. Parser specific file combined with strongly-typed AST nodes
  const parserCode = generateParserAndNodeTSCode(rootElement, ns, includeProfiler);
  const astCode = generateStronglyTypedNodeClasses(rootElement, ns);

  const parserBody = stripParserPreamble(parserCode);
  const cleanNode = astCode;

  // TS modules have no namespace braces to splice before, so the AST classes
  // simply follow the parser; the import preamble is recomputed over the
  // combined body.
  const combinedBody = `${parserBody}

// #region Strongly Typed AST Classes
${cleanNode.trim()}
// #endregion
`;

  const combinedParserContent = `${buildParserPreamble(combinedBody)}${combinedBody}`;

  files.push({
    name: `${rootName}Parser.ts`,
    content: combinedParserContent
  });
  return files;
}

/**
 * Generates core classes independently for modular use.
 * The profiler members are omitted unless includeProfiler is set: they are a
 * debugging aid with a per-element-parse cost in the hot path.
 */
export function generateCoreTSCode(namespaceName: string = "SyntaxEngine", includeProfiler: boolean = false): string {
  let template = tsCore;
  if (!includeProfiler) {
    template = template.replace(/[ \t]*\/\/ __PROFILER_START__[\s\S]*?\/\/ __PROFILER_END__\r?\n?/g, '');
  } else {
    // The markers are generation-only; never emit them.
    template = template.replace(/[ \t]*\/\/ __PROFILER_(START|END)__\r?\n?/g, '');
  }
  return template.replace(/__NAMESPACE_NAME__/g, namespaceName);
}


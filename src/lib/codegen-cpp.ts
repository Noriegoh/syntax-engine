import { SyntaxElement, unwrapToken, NamedRegExp } from './syntax-element';
import cppCoreTemplate from './cpp-core.txt?raw';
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
  charRangeExpr
} from './codegen-core';
import { isSimpleCaseInsensitiveRegex } from './utils';

let specIdCounter = 0;
const nextSpecId = () => ++specIdCounter;

export let currentRuleTokenNames: { ruleId: number; tokenName: string }[] = [];

const CPP_KEYWORDS = new Set([
  "alignas", "alignof", "and", "and_eq", "asm", "atomic_cancel", "atomic_commit", "atomic_noexcept", "auto",
  "bitand", "bitor", "bool", "break", "case", "catch", "char", "char8_t", "char16_t", "char32_t", "class",
  "compl", "concept", "const", "consteval", "constexpr", "constinit", "const_cast", "continue", "co_await",
  "co_return", "co_yield", "decltype", "default", "delete", "do", "double", "dynamic_cast", "else", "enum",
  "explicit", "export", "extern", "false", "float", "for", "friend", "goto", "if", "inline", "int", "long",
  "mutable", "namespace", "new", "noexcept", "not", "not_eq", "nullptr", "operator", "or", "or_eq",
  "private", "protected", "public", "reflexpr", "register", "reinterpret_cast", "requires", "return",
  "short", "signed", "sizeof", "static", "static_assert", "static_cast", "struct", "switch",
  "synchronized", "template", "this", "thread_local", "throw", "true", "try", "typedef", "typeid",
  "typename", "union", "unsigned", "using", "virtual", "void", "volatile", "wchar_t", "while", "xor", "xor_eq"
]);

/** C++ has no `@identifier` escape: keyword clashes get a trailing underscore. */
function cppIdentifier(name: string): string {
  return CPP_KEYWORDS.has(name) ? name + "_" : name;
}

function getCppPrimitiveType(primitiveType: string): string {
  switch (primitiveType) {
    case 'Integer': return 'int';
    case 'Float': return 'float';
    case 'Literal': return 'std::string';
    case 'Text': return 'std::string';
    case 'Byte': return 'uint8_t';
    case 'SByte': return 'int8_t';
    case 'Int16': return 'int16_t';
    case 'UInt16': return 'uint16_t';
    case 'Int32': return 'int';
    case 'UInt32': return 'uint32_t';
    case 'Int64': return 'int64_t';
    case 'UInt64': return 'uint64_t';
    case 'Single': return 'float';
    case 'Double': return 'double';
    case 'Boolean': return 'bool';
    default: return 'std::string';
  }
}

/** C# reference types become C++ pointer types (the runtime owns nodes via shared_ptr). */
function cppPtrType(type: string): string {
  if (type === 'RedNode') return 'RedNodePtr';
  if (type === 'string') return 'std::string';
  if (type.endsWith('Node')) return `std::shared_ptr<${type}>`;
  return getCppPrimitiveType(type);
}

// C++ resolves names in order, so members that mention other red node classes
// are only declared inside the class and defined after every node class exists.
function generatePropertiesStrForGroups(
  propertyGroups: Map<string, { type: string, isList: boolean, ruleId: number, primitiveType?: string }>,
  elName: string
): { decls: string; defs: string } {
  const decls: string[] = [];
  const defs: string[] = [];
  for (const [label, mapping] of propertyGroups.entries()) {
     const capLabel = label.charAt(0).toUpperCase() + label.slice(1);
     const propName = cppIdentifier(label);
     if (mapping.isList) {
         decls.push(`        std::vector<${cppPtrType(mapping.type)}> ${propName}();`);
         decls.push(`        std::shared_ptr<${elName}Node> With${capLabel}(std::vector<${cppPtrType(mapping.type)}> newChildren);`);
         defs.push(`    inline std::vector<${cppPtrType(mapping.type)}> ${elName}Node::${propName}() { return FindChildren<${mapping.type}>(); }`);
         defs.push(`    inline std::shared_ptr<${elName}Node> ${elName}Node::With${capLabel}(std::vector<${cppPtrType(mapping.type)}> newChildren)
    {
        return std::static_pointer_cast<${elName}Node>(shared_from_this());
    }`);
     } else {
         if (mapping.primitiveType) {
             const primitiveCppType = getCppPrimitiveType(mapping.primitiveType);
             decls.push(`        ${cppPtrType(mapping.type)} ${propName}();`);
             decls.push(`        std::shared_ptr<${elName}Node> With${capLabel}(${primitiveCppType} value);`);
             defs.push(`    inline ${cppPtrType(mapping.type)} ${elName}Node::${propName}() { return FindChild<${mapping.type}>(); }`);
             defs.push(`    inline std::shared_ptr<${elName}Node> ${elName}Node::With${capLabel}(${primitiveCppType} value)
    {
        GreenNodePtr oldChild = ${propName}() != nullptr ? ${propName}()->Green : nullptr;
        GreenNodePtr newGreen = Green->ReplaceChild(oldChild, SyntaxGreenNode::From${mapping.primitiveType}(value, oldChild != nullptr ? oldChild->RuleId : ${mapping.ruleId}));
        return std::make_shared<${elName}Node>(newGreen, Parent.lock(), Offset);
    }`);
         } else {
             decls.push(`        ${cppPtrType(mapping.type)} ${propName}();`);
             decls.push(`        std::shared_ptr<${elName}Node> With${capLabel}(${cppPtrType(mapping.type)} newNode);`);
             defs.push(`    inline ${cppPtrType(mapping.type)} ${elName}Node::${propName}() { return FindChild<${mapping.type}>(); }`);
             defs.push(`    inline std::shared_ptr<${elName}Node> ${elName}Node::With${capLabel}(${cppPtrType(mapping.type)} newNode)
    {
        GreenNodePtr oldChild = ${propName}() != nullptr ? ${propName}()->Green : nullptr;
        GreenNodePtr newGreen = Green->ReplaceChild(oldChild, newNode != nullptr ? newNode->Green : nullptr);
        return std::make_shared<${elName}Node>(newGreen, Parent.lock(), Offset);
    }`);
         }
     }
  }
  return { decls: decls.join("\n"), defs: defs.join("\n\n") };
}

/**
 * C++ has no reflection, so red nodes expose their named fields to CST queries
 * explicitly (C# resolves the property through QueryPattern.GetFieldProperty).
 */
function generateFieldNodesDefStrForGroups(
  propertyGroups: Map<string, { type: string, isList: boolean, ruleId: number, primitiveType?: string }>,
  elName: string
): string {
  const cases = Array.from(propertyGroups.entries()).map(([label, mapping]) => {
    const propName = cppIdentifier(label);
    if (mapping.isList) {
      return `            if (field == "${label}")
            {
                std::vector<RedNodePtr> nodes;
                for (const auto& item : ${propName}()) nodes.push_back(item);
                return nodes;
            }`;
    }
    return `            if (field == "${label}") return { ${propName}() };`;
  }).join("\n");
  return `    inline std::vector<RedNodePtr> ${elName}Node::GetFieldNodes(const std::string& field)
    {
${cases}
        return {};
    }`;
}

export function generateDFACppMethod(methodName: string, regex: RegExp, ruleId: number, type: 'Rule' | 'Spec'): string {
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
        bool ${methodName}(ITextDocument* text, int offset, std::string& matchedValue)
        {
            matchedValue = std::string();
            int textLength = text->getLength();
            if (offset >= textLength) return false;
            std::string_view span = text->GetText(offset, textLength - offset);
            int spanLength = static_cast<int>(span.length());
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
                    default: goto end_match;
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
                matchedValue = std::string(span.substr(0, finalMatchLength));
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
        #pragma message("DFA compilation failed for ${methodName} (Pattern: /${escapeRegex(regex)}/): ${escapedErrMsg}")
        inline static const std::regex Regex_Obj_${methodName} = std::regex("^${escapeRegex(regex)}");
        bool ${methodName}(ITextDocument* text, int offset, std::string& matchedValue)
        {
            matchedValue = std::string();
            if (offset >= text->getLength()) return false;
            std::string slice(text->GetText(offset, text->getLength() - offset));
            std::smatch match;
            if (std::regex_search(slice, match, Regex_Obj_${methodName}) && match.position() == 0)
            {
                matchedValue = match.str();
                return true;
            }
            return false;
        }
`;
  }
}

/**
 * Escapes regex pattern for C++ string literals.
 */
function escapeRegex(pattern: RegExp): string {
  return escapeString(pattern.source);
}
/**
 * Formats a speculative match in C++ for nested rules like Choice, Optional, ZeroOrMore.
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

    let astCode = `GreenNodePtr ${astVar} = ${innerSpec.parsedNodeName};`;
    let astReassign = "";
    if ((leadSpec || trailSpec) && innerPattern instanceof SyntaxElement) {
      // The lead/trail trivia were consumed by this wrapper, so their nodes must be
      // kept in the tree; dropping them leaves a parent width larger than its children.
      // Zero-width trivia are skipped - the direct parse path does not record them either.
      const elName = sanitize(innerPattern.name);
      const parts: string[] = [];
      const conditions: string[] = [];
      if (leadSpec) {
        const cond = `(${leadSpec.matchedName} && ${leadSpec.parsedNodeName} != nullptr && ${leadSpec.parsedNodeName}->Width > 0)`;
        conditions.push(cond);
        parts.push(`(${cond} ? ${leadSpec.parsedNodeName} : nullptr)`);
      }
      parts.push(innerSpec.parsedNodeName);
      if (trailSpec) {
        const cond = `(${trailSpec.matchedName} && ${trailSpec.parsedNodeName} != nullptr && ${trailSpec.parsedNodeName}->Width > 0)`;
        conditions.push(cond);
        parts.push(`(${cond} ? ${trailSpec.parsedNodeName} : nullptr)`);
      }
      astReassign = `if (${conditions.join(" || ")}) { ${astVar} = SyntaxGreenNode::Create(NodeType::${elName}, NodeStructure::Node, std::vector<GreenNodePtr> { ${parts.join(", ")} }, ${ruleId}, ${offsetVar} - startOffset_${varId}); }`;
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
                        GreenNodePtr ${astVar};
                        int ${offsetVar};
                        bool ${mVar} = ParserExtensions::SpeculativeMatchLiteral(text, SyntaxGreenNode::CreateTerminal, ${ruleId}, "${esc}", ${pattern.source.length}, true, currentOffset, localMaxOffset, ctx, ${astVar}, ${offsetVar});`;
    } else {
      const fnName = dfaMethodName || (getOrCreateDfaMethod ? getOrCreateDfaMethod(pattern, 'Spec', ruleId) : `MatchDFA_Spec_${ruleId}`);
      const dfaId = getDfaId ? getDfaId(pattern) : 0;
      code = `
                        GreenNodePtr ${astVar};
                        int ${offsetVar};
                        bool ${mVar} = ParserExtensions::SpeculativeMatchDfa(text, SyntaxGreenNode::CreateTerminal, ${ruleId}, ${dfaId}, [this](ITextDocument* specText, int specOffset, std::string& specMatch) { return ${fnName}(specText, specOffset, specMatch); }, currentOffset, localMaxOffset, ctx, ${astVar}, ${offsetVar});`;
    }
  } else if (pattern != null && typeof pattern === 'object' && 'literal' in pattern && 'pattern' in pattern) {
    const fnName = dfaMethodName || (getOrCreateDfaMethod ? getOrCreateDfaMethod(pattern.pattern, 'Spec', ruleId) : `MatchDFA_Spec_${ruleId}`);
    const targetLiteral = escapeString(pattern.literal);
    const dfaId = getDfaId ? getDfaId(pattern.pattern) : 0;
    code = `
                        GreenNodePtr ${astVar};
                        int ${offsetVar};
                        bool ${mVar} = ParserExtensions::SpeculativeMatchDfaStrict(text, SyntaxGreenNode::CreateTerminal, ${ruleId}, ${dfaId}, [this](ITextDocument* specText, int specOffset, std::string& specMatch) { return ${fnName}(specText, specOffset, specMatch); }, "${targetLiteral}", false, currentOffset, localMaxOffset, ctx, ${astVar}, ${offsetVar});`;
  } else if (typeof pattern === 'string') {
    const esc = escapeString(pattern);
    if (pattern.length === 1) {
      const charLit = esc === "\\\\" ? "\\\\" : esc.replace(/'/g, "\\'");
      code = `
                        GreenNodePtr ${astVar};
                        int ${offsetVar};
                        bool ${mVar} = ParserExtensions::SpeculativeMatchCharacter(text, SyntaxGreenNode::CreateTerminal, ${ruleId}, '${charLit}', "${esc}", false, currentOffset, localMaxOffset, ctx, ${astVar}, ${offsetVar});`;
    } else {
      code = `
                        GreenNodePtr ${astVar};
                        int ${offsetVar};
                        bool ${mVar} = ParserExtensions::SpeculativeMatchLiteral(text, SyntaxGreenNode::CreateTerminal, ${ruleId}, "${esc}", ${pattern.length}, false, currentOffset, localMaxOffset, ctx, ${astVar}, ${offsetVar});`;
    }
  } else {
    // SyntaxElement
    const cname = sanitize(pattern.name);
    childElements.add(cname);
    code = `
                        GreenNodePtr ${astVar};
                        int ${offsetVar};
                        bool ${mVar} = ParserExtensions::SpeculativeParseElement(text, SyntaxGreenNode::CreateTerminal, ${ruleId}, [this](ITextDocument* elementText, int elementOffset, SpatialCSTIndex* elementMemo, ParserContext* elementCtx) { return Parse${cname}(elementText, elementOffset, elementMemo, elementCtx); }, memo, currentOffset, localMaxOffset, ctx, ${astVar}, ${offsetVar});`;
  }
  return { code, matchedName: mVar, parsedNodeName: astVar, newOffsetName: offsetVar, maxDepName: "localMaxOffset" };
}

/**
 * Generates a helper SyntaxFactory class for manual, elegant AST construction.
 */
function generateSyntaxFactory(visibleElements: SyntaxElement[]): string {
  let factoryMethods: string[] = [];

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
      const isKeyword = CPP_KEYWORDS.has(paramName);

      // Handle name collisions inside signature
      const rawParamName = paramName;
      let checkName = rawParamName;
      let counter = 1;
      while (usedNames.has(checkName)) {
        checkName = rawParamName + counter;
        counter++;
      }
      usedNames.add(checkName);
      paramName = isKeyword ? checkName + "_" : checkName;

      // Resolve C++ Type
      let cppType = "RedNodePtr";
      let isList = false;

      if (rule.type === 'zeroOrMore' || rule.type === 'oneOrMore' || rule.type === 'separatedBy') {
        isList = true;
        const leafValue = rule.type === 'separatedBy' ? (rule.value ? rule.value.item : null) : rule.value;
        if (leafValue instanceof SyntaxElement) {
          cppType = `std::shared_ptr<${sanitize(leafValue.name)}Node>`;
        } else if (Array.isArray(leafValue)) {
          const elNames = leafValue.filter((v: any) => v instanceof SyntaxElement).map((v: any) => `std::shared_ptr<${sanitize(v.name)}Node>`);
          if (elNames.length > 0) {
            const uniqueNames = Array.from(new Set(elNames));
            if (uniqueNames.length === 1) {
              cppType = uniqueNames[0];
            }
          }
        }
      } else {
        if (rule.primitiveType) {
          cppType = getCppPrimitiveType(rule.primitiveType);
        } else if (rule.type === 'element' || rule.type === 'optional' || rule.type === 'assert') {
          const leafValue = rule.type === 'assert' ? rule.value : rule.value;
          if (leafValue instanceof SyntaxElement) {
            cppType = `std::shared_ptr<${sanitize(leafValue.name)}Node>`;
          }
        }
      }

      // If it's a regex rule or literalMatch with a label and no primitiveType, make it a string parameter
      if ((rule.type === 'regex' || rule.type === 'literalMatch' || rule.type === 'caseInsensitiveLiteralMatch') && !rule.primitiveType) {
        cppType = "std::string";
      }

      // Generate declaration with defaults
      const isPointerType = cppType === 'RedNodePtr' || cppType.startsWith('std::shared_ptr');
      let decl = "";
      if (isList) {
        decl = `std::vector<${cppType}> ${paramName} = {}`;
      } else if (rule.type === 'optional' || rule.type === 'choice') {
        decl = `${cppType} ${paramName} = {}`;
      } else if (isPointerType) {
        decl = `${cppType} ${paramName} = nullptr`;
      } else if (cppType === "std::string") {
        decl = `std::string ${paramName} = std::string()`;
      } else {
        decl = `${cppType} ${paramName}`;
      }

      paramsList.push({ name: paramName, type: cppType, decl, rule });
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
          const cppType = param.type;
          if (rule.type === 'zeroOrMore' || rule.type === 'oneOrMore') {
            capacityTerms.push(`static_cast<int>(${paramName}.size())`);
          } else if (rule.type === 'separatedBy') {
            capacityTerms.push(`static_cast<int>(${paramName}.size()) * 2`);
          } else {
            capacityTerms.push("1");
          }
        }
      }
    }
    const capacityExpr = capacityTerms.join(" + ") || "0";
    bodyStatements.push(`            std::vector<GreenNodePtr> children = NewList(${capacityExpr});`);

    // We step through ALL rules in order to construct the Green children array correctly
    for (const rule of el.rules) {
      if (rule.ignored) continue;

      if (rule.type === 'literal') {
        const esc = escapeString(rule.value);
        bodyStatements.push(`            children.push_back(SyntaxGreenNode::Create(NodeType::None, NodeStructure::Literal, "${esc}", ${rule.id}, ${rule.value.length}));`);
      } else if (rule.type === 'caseInsensitiveLiteral') {
        const esc = escapeString(rule.value.source);
        bodyStatements.push(`            children.push_back(SyntaxGreenNode::Create(NodeType::None, NodeStructure::Literal, "${esc}", ${rule.id}, ${rule.value.source.length}));`);
      } else if (rule.type === 'literalMatch' || rule.type === 'caseInsensitiveLiteralMatch') {
        const esc = escapeString(rule.value.literal);
        bodyStatements.push(`            children.push_back(SyntaxGreenNode::Create(NodeType::None, NodeStructure::Literal, "${esc}", ${rule.id}, ${rule.value.literal.length}));`);
      } else {
        // This rule is a parameter. Look up parameter from paramsList
        const param = paramsList.find(p => p.rule === rule);
        if (param) {
          const paramName = param.name;
          if (rule.type === 'zeroOrMore' || rule.type === 'oneOrMore') {
            bodyStatements.push(`            if (!${paramName}.empty())`);
            bodyStatements.push(`            {`);
            bodyStatements.push(`                for (const auto& item : ${paramName})`);
            bodyStatements.push(`                {`);
            bodyStatements.push(`                    if (item != nullptr) children.push_back(item->Green);`);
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
            bodyStatements.push(`            if (!${paramName}.empty())`);
            bodyStatements.push(`            {`);
            bodyStatements.push(`                for (int i = 0; i < static_cast<int>(${paramName}.size()); i++)`);
            bodyStatements.push(`                {`);
            bodyStatements.push(`                    if (i > 0)`);
            bodyStatements.push(`                    {`);
            bodyStatements.push(`                        children.push_back(SyntaxGreenNode::Create(NodeType::None, NodeStructure::Literal, "${escapeString(separatorChar)}", ${rule.id}, ${separatorChar.length}));`);
            bodyStatements.push(`                    }`);
            bodyStatements.push(`                    if (${paramName}[i] != nullptr) children.push_back(${paramName}[i]->Green);`);
            bodyStatements.push(`                }`);
            bodyStatements.push(`            }`);
          } else if (rule.primitiveType) {
            bodyStatements.push(`            children.push_back(SyntaxGreenNode::From${rule.primitiveType}(${paramName}, ${rule.id}));`);
          } else if (rule.type === 'regex' && !rule.primitiveType) {
            bodyStatements.push(`            children.push_back(SyntaxGreenNode::FromText(${paramName}, ${rule.id}));`);
          } else {
            bodyStatements.push(`            children.push_back(${paramName} != nullptr ? ${paramName}->Green : nullptr);`);
          }
        }
      }
    }

    bodyStatements.push("            int totalWidth = std::accumulate(children.begin(), children.end(), 0, [](int sum, const GreenNodePtr& c) { return sum + (c != nullptr ? c->Width : 0); });");
    bodyStatements.push(`            auto parentGreen = SyntaxGreenNode::Create(NodeType::${elName}, NodeStructure::Node, children, 0, totalWidth);`);
    bodyStatements.push(`            return std::make_shared<${elName}Node>(parentGreen, nullptr, 0);`);

    factoryMethods.push(`        static std::shared_ptr<${elName}Node> ${elName}(${sigStr})
        {
${bodyStatements.join("\n")}
        }`);
  }

  return `    class SyntaxFactory
    {
    public:
${factoryMethods.join("\n\n")}
    };`;
}

/**
 * Generates base NodeVisitor and NodeRewriter classes.
 */
function generateNodeVisitorAndRewriter(visibleElements: SyntaxElement[], rootName: string): string {
  const visitorMethods: string[] = [];
  const rewriterMethods: string[] = [];

  for (const el of visibleElements) {
    const elName = sanitize(el.name);
    visitorMethods.push(`        virtual void Visit${elName}(std::shared_ptr<${elName}Node> node)
        {
            VisitDefault(node);
        }`);
    rewriterMethods.push(`        virtual SyntaxRedNodePtr Visit${elName}(std::shared_ptr<${elName}Node> node)
        {
            return VisitDefault(node);
        }`);
  }

  return `    class SyntaxVisitor
    {
    public:
        virtual ~SyntaxVisitor() = default;

        virtual void Visit(RedNodePtr node)
        {
            if (auto syntaxNode = std::dynamic_pointer_cast<SyntaxRedNode>(node)) syntaxNode->Accept(this);
        }

        virtual void VisitDefault(SyntaxRedNodePtr node)
        {
            for (const auto& child : node->Children())
            {
                Visit(child);
            }
        }

${visitorMethods.join("\n\n")}
    };

    class SyntaxRewriter
    {
    public:
        virtual ~SyntaxRewriter() = default;

        virtual SyntaxRedNodePtr Visit(RedNodePtr node)
        {
            if (auto syntaxNode = std::dynamic_pointer_cast<SyntaxRedNode>(node)) return syntaxNode->Accept(this);
            return nullptr;
        }

        virtual SyntaxRedNodePtr VisitDefault(SyntaxRedNodePtr node)
        {
            bool anyChanged = false;
            std::vector<GreenNodePtr> newChildren;
            
            auto* greenList = std::get_if<std::vector<GreenNodePtr>>(&node->Green->Value);
            if (greenList != nullptr)
            {
                int redIndex = 0;
                for (const auto& gChild : *greenList)
                {
                    if (gChild == nullptr)
                    {
                        newChildren.push_back(nullptr);
                    }
                    else
                    {
                        RedNodePtr redChild = node->Children()[redIndex];
                        SyntaxRedNodePtr rewrittenChild = Visit(redChild);
                        if (rewrittenChild != redChild)
                        {
                            anyChanged = true;
                        }
                        newChildren.push_back(rewrittenChild != nullptr ? rewrittenChild->Green : nullptr);
                        redIndex++;
                    }
                }
            }

            if (anyChanged)
            {
                int totalWidth = std::accumulate(newChildren.begin(), newChildren.end(), 0, [](int sum, const GreenNodePtr& c) { return sum + (c != nullptr ? c->Width : 0); });
                auto newGreen = SyntaxGreenNode::Create(${rootName}Parser::GetNodeType(node->Green), node->Green->Structure, newChildren, node->Green->RuleId, totalWidth);
                return std::dynamic_pointer_cast<SyntaxRedNode>(newGreen->CreateRedNode(nullptr, 0));
            }
            return node;
        }

${rewriterMethods.join("\n\n")}
    };

    // C++ resolves names in order, so the generic red node's Accept members are
    // defined after the visitor and rewriter classes they call into.
    inline void GenericSyntaxRedNode::Accept(SyntaxVisitor* visitor)
    {
        visitor->VisitDefault(std::static_pointer_cast<SyntaxRedNode>(shared_from_this()));
    }
    inline SyntaxRedNodePtr GenericSyntaxRedNode::Accept(SyntaxRewriter* rewriter)
    {
        return rewriter->VisitDefault(std::static_pointer_cast<SyntaxRedNode>(shared_from_this()));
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
      enumsCode += `    enum class ${el.enumName}\n    {\n${memberLines}${memberLines ? "\n" : ""}    };\n\n`;
      // C# Enum.TryParse(value, true, out result) ignores case and leaves the
      // default for unknown names; this mirrors both.
      enumsCode += `    inline ${el.enumName} ${el.enumName}FromString(const std::string& value)\n    {\n${enumValues.map(v => `        if (detail::EqualsIgnoreCase(value, "${v}")) return ${el.enumName}::${v};`).join("\n")}${enumValues.length > 0 ? "\n" : ""}        return static_cast<${el.enumName}>(0);\n    }\n\n`;
    }
  }

  const visibleElements = elements.filter(el => !el.isHiddenElement);
  // C++ resolves names in order: members that mention other red node classes
  // are declared inside the class and defined after every node class exists.
  const memberDefinitions: string[] = [];

  return `#include <memory>
#include <optional>
#include <string>
#include <unordered_map>
#include <variant>
#include <vector>

namespace ${namespaceName}
{
    using namespace SyntaxEngine::Core;

    class SyntaxVisitor;
    class SyntaxRewriter;

    // Forward declarations: node classes cross-reference each other (and
    // themselves), so declarations precede the definitions.
${visibleElements.map(el => `    class ${sanitize(el.name)}Node;`).join('\n')}

${enumsCode}${visibleElements.map(el => {
    const elName = sanitize(el.name);
    
    let propertiesStr = "";
    
    // Explicit field binding workflow (Method 2)
    const propertyGroups: Map<string, { type: string, isList: boolean, ruleId: number, primitiveType?: string }> = new Map();
    
    let hasExplicitBindings = false;
    for (const rule of el.rules) {
      if (rule.label && !rule.ignored) {
        hasExplicitBindings = true;
        let cppType = "RedNode";
        let isList = false;
        
        // Determine type based on rule content
        if (rule.type === 'zeroOrMore' || rule.type === 'oneOrMore' || rule.type === 'separatedBy') {
          isList = true;
          const leafValue = rule.type === 'separatedBy' ? rule.value.item : rule.value;
          if (leafValue instanceof SyntaxElement) {
            cppType = sanitize(leafValue.name) + "Node";
          } else if (Array.isArray(leafValue)) {
            const elNames = leafValue.filter(v => v instanceof SyntaxElement).map(v => sanitize(v.name) + "Node");
            if (elNames.length > 0) {
              const uniqueNames = Array.from(new Set(elNames));
              if (uniqueNames.length === 1) {
                cppType = uniqueNames[0];
              } else {
                cppType = "RedNode";
              }
            } else {
              cppType = "RedNode";
            }
          }
        } else if (rule.type === 'element' || rule.type === 'optional' || rule.type === 'assert') {
          const leafValue = rule.type === 'assert' ? rule.value : rule.value;
          if (leafValue instanceof SyntaxElement) {
            cppType = sanitize(leafValue.name) + "Node";
          }
        } else if (rule.type === 'choice') {
          cppType = "RedNode"; // General fallback
        }
        
        propertyGroups.set(rule.label, { type: cppType, isList, ruleId: rule.id, primitiveType: rule.primitiveType });
      }
    }
    
    let fieldNodesDecl = "";
    if (hasExplicitBindings) {
      const generatedProperties = generatePropertiesStrForGroups(propertyGroups, elName);
      propertiesStr = generatedProperties.decls;
      memberDefinitions.push(generatedProperties.defs);
      // C++ has no reflection: the named fields are exposed for CST queries.
      fieldNodesDecl = "\n        std::vector<RedNodePtr> GetFieldNodes(const std::string& field) override;";
      memberDefinitions.push(generateFieldNodesDefStrForGroups(propertyGroups, elName));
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
      propertiesStr = Array.from(childrenNodeTypes).map(childName => `        std::shared_ptr<${childName}Node> ${childName}();\n        std::vector<std::shared_ptr<${childName}Node>> All_${childName}();`).join("\n\n");
      for (const childName of childrenNodeTypes) {
        memberDefinitions.push(`    inline std::shared_ptr<${childName}Node> ${elName}Node::${childName}() { return FindChild<${childName}Node>(); }`);
        memberDefinitions.push(`    inline std::vector<std::shared_ptr<${childName}Node>> ${elName}Node::All_${childName}() { return FindChildren<${childName}Node>(); }`);
      }
      const fieldCases = Array.from(childrenNodeTypes).map(childName => `            if (field == "${childName}") return { ${childName}() };
            if (field == "All_${childName}")
            {
                std::vector<RedNodePtr> nodes;
                for (const auto& item : All_${childName}()) nodes.push_back(item);
                return nodes;
            }`).join("\n");
      fieldNodesDecl = `
        std::vector<RedNodePtr> GetFieldNodes(const std::string& field) override;`;
      memberDefinitions.push(`    inline std::vector<RedNodePtr> ${elName}Node::GetFieldNodes(const std::string& field)
    {
${fieldCases}
        return {};
    }`);
    }

    // Enum helper logic inside the class
    let enumHelper = "";
    if (el.isEnumTarget && el.enumName) {
       enumHelper = `\n    private:\n        std::optional<${el.enumName}> _kindCache;\n    public:\n        ${el.enumName} getKind()\n        {\n            if (_kindCache.has_value()) return _kindCache.value();\n            std::string val = getValue();\n            ${el.enumName} result = ${el.enumName}FromString(val);\n            // Unmatched values fall back to default (the first member).\n            _kindCache = result;\n            return result;\n        }\n`;
    }

    return `    class ${elName}Node : public SyntaxRedNode
    {
    public:
        ${elName}Node(GreenNodePtr green, RedNodePtr parent, int offset) : SyntaxRedNode(green, parent, offset)
        {
        }
${propertiesStr}${enumHelper}${fieldNodesDecl}
        void Accept(SyntaxVisitor* visitor) override;
        SyntaxRedNodePtr Accept(SyntaxRewriter* rewriter) override;
    };`;
  }).join("\n\n")}

${memberDefinitions.join("\n\n")}

    // C++ resolves names in order, so the green node's red-node factory switch
    // is defined once the red node classes exist (C# needs no ordering).
    inline RedNodePtr SyntaxGreenNode::CreateRedNode(RedNodePtr parent, int offset)
    {
        switch (Type)
        {
${visibleElements.map(el => {
    const elName = sanitize(el.name);
    return `            case NodeType::${elName}: return std::make_shared<${elName}Node>(shared_from_this(), parent, offset);`;
  }).join("\n")}
            default: return std::make_shared<GenericSyntaxRedNode>(shared_from_this(), parent, offset);
        }
    }

${generateSyntaxFactory(visibleElements)}

${generateNodeVisitorAndRewriter(visibleElements, rootName)}

${visibleElements.map(el => {
    const elName = sanitize(el.name);
    // C++ resolves names in order, so Accept is defined after the visitor and
    // rewriter classes it calls into (C# needs no such ordering).
    return `    inline void ${elName}Node::Accept(SyntaxVisitor* visitor)
    {
        visitor->Visit${elName}(std::static_pointer_cast<${elName}Node>(shared_from_this()));
    }
    inline SyntaxRedNodePtr ${elName}Node::Accept(SyntaxRewriter* rewriter)
    {
        return rewriter->Visit${elName}(std::static_pointer_cast<${elName}Node>(shared_from_this()));
    }`;
  }).join("\n\n")}
}
`;
}

/**
 * Generates the specific Parser and and supporting AST Node structure.
 */
export function generateParserAndNodeCppCode(rootElement: SyntaxElement, namespaceName: string = "SyntaxEngine", includeProfiler: boolean = false): string {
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
        `ExpectedRule{ ${rule.id}, "${escapeString(d)}", "${escapeString(el.name)}" }`
      );
      ruleExpectationEntries.push(`            { ${uId}, std::vector<ExpectedRule>{ ${templates.join(", ")} } }`);
    });
  });

  const ruleNextSiblingsMapping = Array.from(nextSiblingsMap.entries()).map(([uId, sibSet]) => {
    const sortedSibIds = Array.from(sibSet);
    return `            { ${uId}, std::vector<int>{ ${sortedSibIds.join(', ')} } }`;
  }).join(",\n");

  const ruleIsLoopList = Array.from(loopRulesSet).map(uId => `            ${uId}`).join(",\n");

  const ruleIdMapping = ruleIdMappingEntries.join(",\n");
  const ruleExpectationsMapping = ruleExpectationEntries.join(",\n");

  function getNodeTypeExpr(varName: string)
  {
    return `${rootName}Parser::GetNodeType(${varName})`;
  }

  function getIsValidNodeExprCpp(varName: string): string {
    return `(${varName}->Width > 0 || ${varName}->Structure == NodeStructure::Eof)`;
  }

  function getAddNodeIfValidCode(varName: string, listName: string = 'results'): string {
    return `if (${varName} != nullptr && ${getIsValidNodeExprCpp(varName)}) ${listName}.push_back(${varName});`;
  }

  function getRemoveErrorsExpr(baseErrorsVar: string, countExpr?: string): string {
    const count = countExpr ?? `static_cast<int>(ctx->RecoveredErrors.size()) - ${baseErrorsVar}`;
    return `ctx->RecoveredErrors.erase(ctx->RecoveredErrors.begin() + ${baseErrorsVar}, ctx->RecoveredErrors.begin() + ${baseErrorsVar} + (${count}));`;
  }

  function getTryRecoverExpr(rule: any, expectedMsgExpr: string, startOffsetExpr: string = 'currentOffset'): string {
    const ruleId = rule.id;
    const uniqueId = rule.uniqueId ?? rule.id;
    return `ParseResultPtr failRes_${ruleId};
                        if (!ParserExtensions::TryRecover(text, this, SyntaxGreenNode::CreateTerminal, ${startOffsetExpr}, ${ruleId}, ${uniqueId}, ${getRecoveryErrorExpr(rule, expectedMsgExpr)}, localMaxOffset, results, lastStructuralResultsCount, currentOffset, panicked, hasCommitted || isRoot, ctx, failRes_${ruleId}))
                        return failRes_${ruleId};`;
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
  // Generate names and C++ code for each unique pattern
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
    const dfaMethod = generateDFACppMethod(name, match.regex, fallbackRuleId, primaryType);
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
        .map(l => `std::pair<std::string, int>("${escapeString(l.text)}", ${l.alternative})`)
        .join(', ');
      const alwaysMask = data.always
        .filter(a => a < 64)
        .map(a => `1ULL << ${a}`)
        .join(' | ');
      keywordTrieFields.set(fieldName, `        inline static KeywordTrieNode ${fieldName} = KeywordTrieNode::Build(
            std::vector<std::pair<std::string, int>> { ${literals} },
            ${alwaysMask || '0ULL'},
            ${data.hasWhitespaceLiteral ? 'true' : 'false'});`);
    }
    const maskVar = `keywordMask_${rule.id}`;
    const triviaArg = SyntaxElement.defaultLeadingTrivia ? 'DefaultTriviaCanMatchFunc()' : 'nullptr';
    return {
      maskVar,
      decl: `uint64_t ${maskVar} = (${armedExpr}) ? std::numeric_limits<uint64_t>::max() : ParserExtensions::KeywordCandidates(&${fieldName}, text, currentOffset, ${triviaArg});`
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
    let probeIndex = 0;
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
            lines.push(`            if (ParserExtensions::MatchLiteral(text, offset, "${escapeString(p.source)}", ${p.source.length}, true)) return true;`);
          } else if (patternToDfaMethodName.has(`${p.source}///${p.flags}`)) {
            const fn = getOrCreateDfaMethod(p, 'Spec', 0);
            lines.push(`            std::string triviaProbe_${probeIndex}; if (${fn}(text, offset, triviaProbe_${probeIndex})) return true;`);
            probeIndex++;
          } else {
            alwaysTrue = true;
          }
        } else if (typeof p === 'string') {
          lines.push(`            if (ParserExtensions::MatchLiteral(text, offset, "${escapeString(p)}", ${p.length}, false)) return true;`);
        } else {
          alwaysTrue = true;
        }
      }
    }
    if (alwaysTrue) {
      return `        bool DefaultTriviaCanMatch(ITextDocument* text, int offset) { return true; }
        std::function<bool(ITextDocument*, int)> _defaultTriviaCanMatch;
        std::function<bool(ITextDocument*, int)> DefaultTriviaCanMatchFunc()
        {
            if (!_defaultTriviaCanMatch) _defaultTriviaCanMatch = [this](ITextDocument* text, int offset) { return DefaultTriviaCanMatch(text, offset); };
            return _defaultTriviaCanMatch;
        }`;
    }
    return `        bool DefaultTriviaCanMatch(ITextDocument* text, int offset)
        {
            if (offset >= text->getLength()) return true;
            char c = (*text)[offset];
${lines.join('\n')}
            return false;
        }
        std::function<bool(ITextDocument*, int)> _defaultTriviaCanMatch;
        std::function<bool(ITextDocument*, int)> DefaultTriviaCanMatchFunc()
        {
            if (!_defaultTriviaCanMatch) _defaultTriviaCanMatch = [this](ITextDocument* text, int offset) { return DefaultTriviaCanMatch(text, offset); };
            return _defaultTriviaCanMatch;
        }`;
  }
  // Core & custom nodes elements list mapping to C++ NodeType enum
  const visibleParserElements = elements.filter(el => !el.isHiddenElement);
  const customNodeTypes = Array.from(new Set(visibleParserElements.map(el => sanitize(el.name))));
  // Generate rule-flattened parser methods for each element
  const parserMethods = elements.map(el => {
    const elName = sanitize(el.name);
    const childElements = new Set<string>();

    // Flatten rules inside sequence into linear Allman C++ code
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
            ParseResultPtr failRes_${ruleId};
            if (!ParserExtensions::MatchAndAddCharacter(text, this, SyntaxGreenNode::CreateTerminal, ${ruleId}, ${uniqueId}, '${charLit}', "${esc}", false, currentOffset, hasCommitted, localMaxOffset, results, lastStructuralResultsCount, panicked, isRoot, ctx, ${getRecoveryErrorExpr(rule, `"Expected literal: ${esc}"`)}, failRes_${ruleId}))
                return failRes_${ruleId};`;
        } else {
          return `
            ${getRuleComment(rule)}
            ParseResultPtr failRes_${ruleId};
            if (!ParserExtensions::MatchAndAddLiteral(text, this, SyntaxGreenNode::CreateTerminal, ${ruleId}, ${uniqueId}, "${esc}", ${rule.value.length}, false, currentOffset, hasCommitted, localMaxOffset, results, lastStructuralResultsCount, panicked, isRoot, ctx, ${getRecoveryErrorExpr(rule, `"Expected literal: ${esc}"`)}, failRes_${ruleId}))
                return failRes_${ruleId};`;
        }
      }
      if (rule.type === 'literalMatch') {
        const dfaMethodName = getOrCreateDfaMethod(rule.value.pattern, 'Rule', ruleId);
        const targetLiteral = escapeString(rule.value.literal);
        const dfaId = getDfaId(rule.value.pattern);
        return `
            ${getRuleComment(rule)}
            ParseResultPtr failRes_${ruleId};
            if (!ParserExtensions::MatchAndAddDfaStrict(text, this, SyntaxGreenNode::CreateTerminal, ${ruleId}, ${uniqueId}, ${dfaId}, [this](ITextDocument* dfaText, int dfaOffset, std::string& dfaMatch) { return ${dfaMethodName}(dfaText, dfaOffset, dfaMatch); }, "${targetLiteral}", false, currentOffset, hasCommitted, localMaxOffset, results, lastStructuralResultsCount, panicked, isRoot, ctx, ${getRecoveryErrorExpr(rule, `"Expected strict literal: \\"${targetLiteral}\\""`)}, failRes_${ruleId}))
                return failRes_${ruleId};`;
      }
      if (rule.type === 'caseInsensitiveLiteralMatch') {
        const dfaMethodName = getOrCreateDfaMethod(rule.value.pattern, 'Rule', ruleId);
        const targetLiteral = escapeString(rule.value.literal);
        const dfaId = getDfaId(rule.value.pattern);
        return `
            ${getRuleComment(rule)}
            ParseResultPtr failRes_${ruleId};
            if (!ParserExtensions::MatchAndAddDfaStrict(text, this, SyntaxGreenNode::CreateTerminal, ${ruleId}, ${uniqueId}, ${dfaId}, [this](ITextDocument* dfaText, int dfaOffset, std::string& dfaMatch) { return ${dfaMethodName}(dfaText, dfaOffset, dfaMatch); }, "${targetLiteral}", true, currentOffset, hasCommitted, localMaxOffset, results, lastStructuralResultsCount, panicked, isRoot, ctx, ${getRecoveryErrorExpr(rule, `"Expected case-insensitive strict literal : \\"${targetLiteral}\\""`)}, failRes_${ruleId}))
                return failRes_${ruleId};`;
      }
      if (rule.type === 'caseInsensitiveLiteral') {
        const esc = escapeString(rule.value.source);
        if (rule.value.source.length === 1) {
          const charLit = esc === "\\\\" ? "\\\\" : esc.replace(/'/g, "\\'");
          return `
            ${getRuleComment(rule)}
            ParseResultPtr failRes_${ruleId};
            if (!ParserExtensions::MatchAndAddCharacter(text, this, SyntaxGreenNode::CreateTerminal, ${ruleId}, ${uniqueId}, '${charLit}', "${esc}", true, currentOffset, hasCommitted, localMaxOffset, results, lastStructuralResultsCount, panicked, isRoot, ctx, ${getRecoveryErrorExpr(rule, `"Expected case-insensitive literal: ${esc}"`)}, failRes_${ruleId}))
                return failRes_${ruleId};`;
        } else {
          return `
            ${getRuleComment(rule)}
            ParseResultPtr failRes_${ruleId};
            if (!ParserExtensions::MatchAndAddLiteral(text, this, SyntaxGreenNode::CreateTerminal, ${ruleId}, ${uniqueId}, "${esc}", ${rule.value.source.length}, true, currentOffset, hasCommitted, localMaxOffset, results, lastStructuralResultsCount, panicked, isRoot, ctx, ${getRecoveryErrorExpr(rule, `"Expected case-insensitive literal: ${esc}"`)}, failRes_${ruleId}))
                return failRes_${ruleId};`;
        }
      }
      if (rule.type === 'regex') {
        const dfaMethodName = getOrCreateDfaMethod(rule.value, 'Rule', ruleId);
        const dfaId = getDfaId(rule.value);
        return `
            ${getRuleComment(rule)}
            ParseResultPtr failRes_${ruleId};
            if (!ParserExtensions::MatchAndAddDfa(text, this, SyntaxGreenNode::CreateTerminal, ${ruleId}, ${uniqueId}, ${dfaId}, NodeStructure::Token, [this](ITextDocument* dfaText, int dfaOffset, std::string& dfaMatch) { return ${dfaMethodName}(dfaText, dfaOffset, dfaMatch); }, currentOffset, hasCommitted, localMaxOffset, results, lastStructuralResultsCount, panicked, isRoot, ctx, ${getRecoveryErrorExpr(rule, `"Expected match for pattern"`)}, failRes_${ruleId}))
                return failRes_${ruleId};`;
      }
      if (rule.type === 'element') {
        const subName = sanitize(rule.value.name);
        childElements.add(subName);
        return `
            ${getRuleComment(rule)}
            ParseResultPtr failRes_${ruleId};
            if (!ParserExtensions::ParseAndAddElement(text, this, SyntaxGreenNode::CreateTerminal, ${ruleId}, ${uniqueId}, [this](ITextDocument* elementText, int elementOffset, SpatialCSTIndex* elementMemo, ParserContext* elementCtx) { return Parse${subName}(elementText, elementOffset, elementMemo, elementCtx); }, memo, currentOffset, hasCommitted, localMaxOffset, results, lastStructuralResultsCount, panicked, isRoot, ctx, ${getRecoveryErrorExpr(rule, `"Expected sub-element ${rule.value.name}"`)}, failRes_${ruleId}))
                return failRes_${ruleId};`;
      }
      if (rule.type === 'choice') {
        const patterns = rule.value as any[];
        const baseErrorsVar = `baseErrors_${ruleId}`;
        const expectedDesc = patterns.map(p => SyntaxElement.getPatternDescription(p)).join(", ");
        const expectedMsg = `Expected one of: ${expectedDesc}`;
        // A failed choice feeds its furthest-failure offset to recovery, so
        // dispatch is only used when this failure cannot recover.
        const keywordDispatch = buildKeywordDispatch(rule, 'hasCommitted || ctx->ForceRecover || isRoot');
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
                if (!choiceMatched_${ruleId}${keywordDispatch ? ` && (${keywordDispatch.maskVar} & (1ULL << ${altIdx})) != 0` : ''})
                {
                    ${spec.code.trim()}
                    if (${spec.matchedName})
                    {
                        int branchErrorsCount_${sId} = static_cast<int>(ctx->RecoveredErrors.size()) - ${baseErrorsVar};
                        if (branchErrorsCount_${sId} == 0)
                        {
                            ${getAddNodeIfValidCode(spec.parsedNodeName)}
                            currentOffset = ${spec.newOffsetName};
                            hasCommitted = true;
                            choiceMatched_${ruleId} = true;
                        }
                        else
                        {
                            if (backupNode_${ruleId} == nullptr)
                            {
                                backupNode_${ruleId} = ${spec.parsedNodeName};
                                backupOffset_${ruleId} = ${spec.newOffsetName};
                                backupErrors_${ruleId} = std::vector<ParseError>(ctx->RecoveredErrors.begin() + ${baseErrorsVar}, ctx->RecoveredErrors.begin() + ${baseErrorsVar} + branchErrorsCount_${sId});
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
                int ${baseErrorsVar} = static_cast<int>(ctx->RecoveredErrors.size());
                ${keywordDispatch ? keywordDispatch.decl : ''}
                GreenNodePtr backupNode_${ruleId} = nullptr;
                int backupOffset_${ruleId} = -1;
                std::vector<ParseError> backupErrors_${ruleId};
${choiceChecks.join("\n")}
                if (!choiceMatched_${ruleId} && backupNode_${ruleId} != nullptr)
                {
                    ${getAddNodeIfValidCode(`backupNode_${ruleId}`)}
                    currentOffset = backupOffset_${ruleId};
                    hasCommitted = true;
                    ctx->RecoveredErrors.insert(ctx->RecoveredErrors.end(), backupErrors_${ruleId}.begin(), backupErrors_${ruleId}.end());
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
                int ${escErrorsVar} = static_cast<int>(ctx->RecoveredErrors.size());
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
                        int ${escErrorsVar}_branch = static_cast<int>(ctx->RecoveredErrors.size());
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
                 std::string missingLabel_${ruleId} = "";
                 ${requiredChecks.join('\n')}
                 if (!allRequiredMatched_${ruleId})
                 {
                     results.erase(results.begin() + initialResultsCount_${ruleId}, results.end());
                     currentOffset = startOffset_${ruleId};
                     ${getTryRecoverExpr(rule, `std::string("Missing required element in unordered list: ") + missingLabel_${ruleId}`, `startOffset_${ruleId}`)}
                 }
          ` : '';

          return `
            ${getRuleComment(rule)}
            if (!panicked)
            {
                int startOffset_${ruleId} = currentOffset;
                int initialResultsCount_${ruleId} = static_cast<int>(results.size());
                std::vector<bool> matchedItems_${ruleId}(${patterns.length});
                bool matchedValidationVar_${ruleId} = true;
                
                while (matchedValidationVar_${ruleId} && currentOffset < text->getLength())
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
          const keywordDispatch = buildKeywordDispatch(rule, 'ctx->ForceRecover || isRoot');
          
          const branchChecks: string[] = [];
          patterns.forEach((p, idx) => {
            const sId = nextSpecId();
            let specificDfaName: string | undefined;
            if (p instanceof RegExp) {
              specificDfaName = getOrCreateDfaMethod(p, 'Spec', ruleId);
            }
            const spec = compileSpeculativeMatch(p, ruleId, sId, childElements, specificDfaName, getOrCreateDfaMethod, getDfaId);
            branchChecks.push(`
                    if (${keywordDispatch ? `(${keywordDispatch.maskVar} & (1ULL << ${idx})) != 0` : 'true'})
                    {
                        int beforeBranchOffset = currentOffset;
                        int ${escErrorsVar}_branch = static_cast<int>(ctx->RecoveredErrors.size());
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
                  std::vector<GreenNodePtr> loopResults = NewList(8);
                  while (currentOffset < text->getLength())
                  {
                      bool matchedBranch = false;
                      GreenNodePtr matchedNode = nullptr;
                      int branchNewOffset = currentOffset;
                      ${keywordDispatch ? keywordDispatch.decl : ''}

                      ${branchChecks.join("\n").trim()}

                      matched_branch_${ruleId}:
                      if (matchedBranch)
                      {
                          loopResults.push_back(matchedNode);
                          currentOffset = branchNewOffset;
                      }
                      else break;
                  }
                  if (!loopResults.empty())
                  {
                      results.push_back(SyntaxGreenNode::Create(NodeType::None, NodeStructure::ZeroOrMore, loopResults, ${ruleId}, currentOffset - startLoopOffset));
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
                  std::vector<GreenNodePtr> loopResults = NewList(8);
                  while (currentOffset < text->getLength())
                  {
                      int beforeIterOffset = currentOffset;
                      int ${escErrorsVar} = static_cast<int>(ctx->RecoveredErrors.size());
                      ${spec.code.trim()}
                      if (${spec.matchedName} && ${spec.newOffsetName} > beforeIterOffset)
                      {
                          loopResults.push_back(${spec.parsedNodeName});
                          currentOffset = ${spec.newOffsetName};
                      }
                      else
                      {
                          ${getRemoveErrorsExpr(escErrorsVar)}
                          break;
                      }
                  }
                  if (!loopResults.empty())
                  {
                      results.push_back(SyntaxGreenNode::Create(NodeType::None, NodeStructure::ZeroOrMore, loopResults, ${ruleId}, currentOffset - startLoopOffset));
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
          const keywordDispatch = buildKeywordDispatch(rule, 'ctx->ForceRecover || isRoot');
          
          const branchChecks: string[] = [];
          patterns.forEach((p, idx) => {
            const sId = nextSpecId();
            let specificDfaName: string | undefined;
            if (p instanceof RegExp) {
              specificDfaName = getOrCreateDfaMethod(p, 'Spec', ruleId);
            }
            const spec = compileSpeculativeMatch(p, ruleId, sId, childElements, specificDfaName, getOrCreateDfaMethod, getDfaId);
            branchChecks.push(`
                    if (${keywordDispatch ? `(${keywordDispatch.maskVar} & (1ULL << ${idx})) != 0` : 'true'})
                    {
                        int beforeBranchOffset = currentOffset;
                        int ${escErrorsVar}_branch = static_cast<int>(ctx->RecoveredErrors.size());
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
                  std::vector<GreenNodePtr> loopResults = NewList(8);
                  while (currentOffset < text->getLength())
                  {
                      bool matchedBranch = false;
                      GreenNodePtr matchedNode = nullptr;
                      int branchNewOffset = currentOffset;
                      ${keywordDispatch ? keywordDispatch.decl : ''}

                      ${branchChecks.join("\n").trim()}

                      matched_branch_${ruleId}:
                      if (matchedBranch)
                      {
                          loopResults.push_back(matchedNode);
                          currentOffset = branchNewOffset;
                      }
                      else break;
                  }
                  if (!loopResults.empty())
                  {
                      results.push_back(SyntaxGreenNode::Create(NodeType::None, NodeStructure::OneOrMore, loopResults, ${ruleId}, currentOffset - startLoopOffset));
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
                  std::vector<GreenNodePtr> loopResults = NewList(8);
                  while (currentOffset < text->getLength())
                  {
                      int beforeIterOffset = currentOffset;
                      int ${escErrorsVar} = static_cast<int>(ctx->RecoveredErrors.size());
                      ${spec.code.trim()}
                      if (${spec.matchedName} && ${spec.newOffsetName} > beforeIterOffset)
                      {
                          loopResults.push_back(${spec.parsedNodeName});
                          currentOffset = ${spec.newOffsetName};
                      }
                      else
                      {
                          ${getRemoveErrorsExpr(escErrorsVar)}
                          break;
                      }
                  }
                  if (!loopResults.empty())
                  {
                      results.push_back(SyntaxGreenNode::Create(NodeType::None, NodeStructure::OneOrMore, loopResults, ${ruleId}, currentOffset - startLoopOffset));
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
                ParseResultPtr skipRes_${ruleId} = Parse${triviaName}(text, scanOffset_${ruleId}, memo, ctx);
                if (skipRes_${ruleId}->Success) scanOffset_${ruleId} = skipRes_${ruleId}->NewOffset;`;
        } else if (SyntaxElement.defaultLeadingTrivia instanceof RegExp) {
          const dfaName = getOrCreateDfaMethod(SyntaxElement.defaultLeadingTrivia, 'Spec', ruleId);
          triviaSkipCode = `
                std::string matchedVal_${ruleId};
                if (${dfaName}(text, scanOffset_${ruleId}, matchedVal_${ruleId})) scanOffset_${ruleId} += static_cast<int>(matchedVal_${ruleId}.length());`;
        } else if (typeof SyntaxElement.defaultLeadingTrivia === 'string') {
          const escTrivia = escapeString(SyntaxElement.defaultLeadingTrivia);
          triviaSkipCode = `
                if (ParserExtensions::MatchLiteral(text, scanOffset_${ruleId}, ${escTrivia}, ${SyntaxElement.defaultLeadingTrivia.length})) scanOffset_${ruleId} += ${SyntaxElement.defaultLeadingTrivia.length};`;
        }

        return `
            ${getRuleComment(rule)}
            if (!panicked)
            {
                int ${escErrorsVar} = static_cast<int>(ctx->RecoveredErrors.size());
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
                    auto forbiddenResult_${ruleId} = std::make_shared<ParseResult>();
                    forbiddenResult_${ruleId}->Success = false;
                    forbiddenResult_${ruleId}->Error = "${escapeString(`Forbidden pattern${Array.isArray(rule.value) ? ' sequence' : ''} matched: ${(Array.isArray(rule.value) ? rule.value : [rule.value]).map((p: any) => SyntaxElement.getPatternDescription(p)).join(' ')}`)}";
                    forbiddenResult_${ruleId}->NewOffset = backupOffset_${ruleId};
                    forbiddenResult_${ruleId}->DependencyLimit = localMaxOffset;
                    forbiddenResult_${ruleId}->RuleId = ${ruleId};
                    return forbiddenResult_${ruleId};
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
                ParseResultPtr skipRes_${ruleId} = Parse${triviaName}(text, scanOffset_${ruleId}, memo, ctx);
                if (skipRes_${ruleId}->Success)
                {
                    scanOffset_${ruleId} = skipRes_${ruleId}->NewOffset;
                }`;
        } else if (SyntaxElement.defaultLeadingTrivia instanceof RegExp) {
          const dfaName = getOrCreateDfaMethod(SyntaxElement.defaultLeadingTrivia, 'Spec', ruleId);
          triviaSkipCode = `
                std::string matchedVal_${ruleId};
                if (${dfaName}(text, scanOffset_${ruleId}, matchedVal_${ruleId}))
                {
                    scanOffset_${ruleId} += static_cast<int>(matchedVal_${ruleId}.length());
                }`;
        } else if (typeof SyntaxElement.defaultLeadingTrivia === 'string') {
          const escTrivia = escapeString(SyntaxElement.defaultLeadingTrivia);
          triviaSkipCode = `
                const std::string litTrivia_${ruleId} = "${escTrivia}";
                if (ParserExtensions::MatchLiteral(text, scanOffset_${ruleId}, litTrivia_${ruleId}, ${SyntaxElement.defaultLeadingTrivia.length}))
                {
                    scanOffset_${ruleId} += ${SyntaxElement.defaultLeadingTrivia.length};
                }`;
        }

        return `
            ${getRuleComment(rule)}
            if (!panicked)
            {
                int ${escErrorsVar} = static_cast<int>(ctx->RecoveredErrors.size());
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
                std::vector<GreenNodePtr> listResults = NewList(8);
                
                int ${escErrorsVar}_first = static_cast<int>(ctx->RecoveredErrors.size());
                ${specItem1.code.trim()}
                if (${specItem1.matchedName})
                {
                    ${getAddNodeIfValidCode(specItem1.parsedNodeName, 'listResults')}
                    currentOffset = ${specItem1.newOffsetName};
                    ${structUpdate}

                    while (currentOffset < text->getLength())
                    {
                        int beforeSepOffset = currentOffset;
                        int ${escErrorsVar}_sep = static_cast<int>(ctx->RecoveredErrors.size());

                        ${specSep.code.trim()}
                        if (${specSep.matchedName})
                        {
                            int postSepOffset = ${specSep.newOffsetName};
                            int ${escErrorsVar}_item = static_cast<int>(ctx->RecoveredErrors.size());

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

                    if (!listResults.empty())
                        results.push_back(SyntaxGreenNode::Create(NodeType::None, NodeStructure::ZeroOrMore, listResults, ${ruleId}, currentOffset - startOffset_${ruleId}));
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
                localMaxOffset = std::max(localMaxOffset, currentOffset + 1);
                if (currentOffset == text->getLength())
                {
                    results.push_back(SyntaxGreenNode::Create(NodeType::None, NodeStructure::Eof, GreenValue(), ${ruleId}, 0));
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
        forceOpen = `bool savedForce_${uniqueId} = ctx->ForceRecover;\n            ctx->ForceRecover = false;`;
        forceClose = `ctx->ForceRecover = savedForce_${uniqueId};`;
      } else if (rule.type === 'oneOrMore') {
        forceOpen = `bool savedForce_${uniqueId} = ctx->ForceRecover;\n            int forceIteration_${uniqueId} = 0;`;
        forceClose = `ctx->ForceRecover = savedForce_${uniqueId};`;
        inner = codeBlock.replace(
          /while \(currentOffset < text->getLength\(\)\)\s*\{/,
          (m) => `${m}\n                      ctx->ForceRecover = forceIteration_${uniqueId}++ == 0 && savedForce_${uniqueId};`
        );
      }

      // C++ has no finally: RuleScopeGuard restores the rule stack and the flag.
      return `
            RuleScopeGuard ruleScope_${uniqueId}(ctx, ${uniqueId}, hasCommitted);
            {
                  ${forceOpen}
                  ${inner}
                  ${forceClose}
            }`;
    }).join("\n");
    const instantiator = `SyntaxGreenNode::Create(NodeType::${elName}, NodeStructure::Node, results, ruleId, currentOffset - offset)`;
    // With the profiler disabled the wrapper disappears entirely: Parse${elName}
    // *is* the core method, so the hot path pays neither the call nor the branch.
    const methodOpener = includeProfiler
      ? `        ParseResultPtr Parse${elName}(ITextDocument* text, int offset, SpatialCSTIndex* memo, ParserContext* ctx)
        {
            // Cooperative cancellation: one token read per element attempt.
            ctx->CheckCancellation(offset);
            // Profiling lives in a thin wrapper so the parse path stays unindented
            // and unchanged; the extra call is negligible next to an element parse.
            if (!ctx->Profile) return Parse${elName}Core(text, offset, memo, ctx);
            auto profilerNode = ctx->BeginProfile("${elName}", offset);
            try
            {
                ParseResultPtr profiledResult = Parse${elName}Core(text, offset, memo, ctx);
                ctx->EndProfile(profilerNode);
                return profiledResult;
            }
            catch (...)
            {
                ctx->EndProfile(profilerNode);
                throw;
            }
        }
        ParseResultPtr Parse${elName}Core(ITextDocument* text, int offset, SpatialCSTIndex* memo, ParserContext* ctx)
        {
            int ruleId = ${el.id};`
      : `        ParseResultPtr Parse${elName}(ITextDocument* text, int offset, SpatialCSTIndex* memo, ParserContext* ctx)
        {
            // Cooperative cancellation: one token read per element attempt.
            ctx->CheckCancellation(offset);
            int ruleId = ${el.id};`;
    return `${methodOpener}
            ParseResultPtr cached;
            if (memo->TryGet(ruleId, offset, cached))
            {
                if(cached != nullptr)
                {
                    if (!cached->RecoveredErrors.empty())
                    {
                        // Mirror the TS engine: the cached errors were already added
                        // to ctx by the original parse, so re-adding them blindly
                        // duplicates every recovered error on a memo hit.
                        for (const auto& err : cached->RecoveredErrors)
                        {
                            if (std::none_of(ctx->RecoveredErrors.begin(), ctx->RecoveredErrors.end(), [&](const ParseError& e) { return e.Offset == err.Offset && e.Message == err.Message; }))
                            {
                                ctx->RecoveredErrors.push_back(err);
                            }
                        }
                    }${includeProfiler ? `
                    if (ctx->Profile) ctx->ProfileStack[ctx->ProfileStack.size() - 1]->CacheHit = true;` : ''}
                    return cached;
                }
            }
            int currentOffset = offset;
            int localMaxOffset = offset;
            std::vector<GreenNodePtr> results = NewList(${el.rules.length});
            bool panicked = false;
            bool hasCommitted = false;
            int initialErrorsLength = static_cast<int>(ctx->RecoveredErrors.size());
            bool isRoot = ${el === rootElement ? "true" : "false"};
            
            int lastStructuralOffset = offset;
            int lastStructuralResultsCount = 0;
${ruleBlocks}
            auto nextRes = std::make_shared<ParseResult>();
            nextRes->Success = true;
            nextRes->Node = ${instantiator};
            nextRes->NewOffset = currentOffset;
            nextRes->DependencyLimit = localMaxOffset;
            nextRes->RuleId = ruleId;
            if (static_cast<int>(ctx->RecoveredErrors.size()) > initialErrorsLength)
            {
                nextRes->RecoveredErrors = std::vector<ParseError>(ctx->RecoveredErrors.begin() + initialErrorsLength, ctx->RecoveredErrors.end());
            }
            memo->Set(ruleId, offset, nextRes);
            return nextRes;
        }`;
  }).join("\n\n");

  const combinedRegexes = Array.from(new Set([...regexFields, ...speculativeRegexes]));

  const ruleCasesList = elements.map(el => {
    const elName = sanitize(el.name);
    return `                case RuleIdSpace::ElementCaseBase + ${el.id}: return Parse${elName}(text, offset, memo, ctx);`;
  });
  const elementRuleIdsMapping = elements.map(el => `            { NodeType::${sanitize(el.name)}, ${el.id} }`).join(",\n");
  const seenRuleCaseIds = new Set<number>();
  for (const rule of rules) {
    if (seenRuleCaseIds.has(rule.id)) continue;
    seenRuleCaseIds.add(rule.id);
    if (rule.type === 'element' && rule.value instanceof SyntaxElement) {
      ruleCasesList.push(`                case ${rule.id}: return Parse${sanitize(rule.value.name)}(text, offset, memo, ctx);`);
    } else if (rule.type === 'literal') {
      const lit = escapeString(rule.value);
      ruleCasesList.push(`                case ${rule.id}: if (ParserExtensions::MatchLiteral(text, offset, "${lit}", ${rule.value.length}, false)) return MakeResult(true, offset + ${rule.value.length}); return nullptr;`);
    } else if (rule.type === 'caseInsensitiveLiteral') {
      const lit = escapeString(rule.value.source);
      ruleCasesList.push(`                case ${rule.id}: if (ParserExtensions::MatchLiteral(text, offset, "${lit}", ${rule.value.source.length}, true)) return MakeResult(true, offset + ${rule.value.source.length}); return nullptr;`);
    } else if (rule.type === 'regex') {
      const dfaMethodName = getOrCreateDfaMethod(rule.value, 'Rule', rule.id);
      ruleCasesList.push(`                case ${rule.id}: { std::string mval_${rule.id}; if (${dfaMethodName}(text, offset, mval_${rule.id})) return MakeResult(true, offset + static_cast<int>(mval_${rule.id}.length())); return nullptr; }`);
    } else if (rule.type === 'eof') {
      ruleCasesList.push(`                case ${rule.id}: if (offset == text->getLength()) return MakeResult(true, offset); return nullptr;`);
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
      const progressCheck = (varName: string) => needsProgress ? ` && ${varName}->NewOffset > offset` : '';
      if (uniqueItems.length === 1) {
        const resVar = `res_${rule.id}`;
        if (needsProgress) {
          ruleCasesList.push(`                case ${rule.id}:
                    {
                        ParseResultPtr ${resVar} = Parse${sanitize(uniqueItems[0].name)}(text, offset, memo, ctx);
                        return ${resVar} != nullptr && ${resVar}->Success${progressCheck(resVar)} ? ${resVar} : nullptr;
                    }`);
        } else {
          ruleCasesList.push(`                case ${rule.id}: return Parse${sanitize(uniqueItems[0].name)}(text, offset, memo, ctx);`);
        }
      } else if (uniqueItems.length > 1) {
        const attempts = uniqueItems.map(item =>
          `                        ${`res_${rule.id}`} = Parse${sanitize(item.name)}(text, offset, memo, ctx);
                        if (res_${rule.id} != nullptr && res_${rule.id}->Success${progressCheck(`res_${rule.id}`)}) return res_${rule.id};`
        ).join("\n");
        ruleCasesList.push(`                case ${rule.id}:
                    {
                        ParseResultPtr res_${rule.id};
${attempts}
                        return nullptr;
                    }`);
      }
    }
  }
  const ruleCases = ruleCasesList.join("\n");
  const keywordTrieCode = keywordTrieFields.size > 0 ? Array.from(keywordTrieFields.values()).join('\n') + '\n' : '';
  const defaultTriviaCanMatchCode = buildDefaultTriviaCanMatch();
  const parserCode = `#include <algorithm>
#include <charconv>
#include <functional>
#include <limits>
#include <memory>
#include <numeric>
#include <optional>
#include <regex>
#include <string>
#include <unordered_map>
#include <unordered_set>
#include <variant>
#include <vector>

#include "SyntaxEngine.Core.h"

namespace ${namespaceName}
{
    using namespace SyntaxEngine::Core;

    enum class NodeType
    {
        None,
        ${customNodeTypes.join(",\n        ")}
    };

    // C# boxes the NodeType enum and calls ToString(); C++ has no reflection, so
    // the member names are emitted explicitly for CST queries and element identity.
    inline std::string NodeTypeToString(NodeType value)
    {
        switch (value)
        {
${['None', ...customNodeTypes].map(t => `            case NodeType::${t}: return "${t}";`).join('\n')}
        }
        return std::to_string(static_cast<int>(value));
    }
    inline std::optional<NodeType> NodeTypeFromString(const std::string& value)
    {
${['None', ...customNodeTypes].map(t => `        if (value == "${t}") return NodeType::${t};`).join('\n')}
        return std::nullopt;
    }

    // C# \`new List<T>(capacity)\` -> a vector with the same reserved capacity.
    inline std::vector<GreenNodePtr> NewList(int capacity)
    {
        std::vector<GreenNodePtr> list;
        list.reserve(capacity);
        return list;
    }

    class SyntaxVisitor;
    class SyntaxRewriter;

    class SyntaxRedNode : public RedNode
    {
    public:
      SyntaxRedNode(GreenNodePtr green, RedNodePtr parent, int offset)
        : RedNode(green, parent, offset) { }
      
      virtual void Accept(SyntaxVisitor* visitor) = 0;
      virtual std::shared_ptr<SyntaxRedNode> Accept(SyntaxRewriter* rewriter) = 0;
    };
    using SyntaxRedNodePtr = std::shared_ptr<SyntaxRedNode>;

    class GenericSyntaxRedNode : public SyntaxRedNode
    {
    public:
        GenericSyntaxRedNode(GreenNodePtr green, RedNodePtr parent, int offset) : SyntaxRedNode(green, parent, offset) { }

        void Accept(SyntaxVisitor* visitor) override;
        SyntaxRedNodePtr Accept(SyntaxRewriter* rewriter) override;
    };

    class SyntaxGreenNode : public TypedGreenNode<NodeType>
    {
    public:
        SyntaxGreenNode(NodeType type, NodeStructure structure, const GreenValue& value, int ruleId, int width)
            : TypedGreenNode<NodeType>(value, ruleId, width, type, structure)
        {
        }

        std::string getTypeObject() const override { return NodeTypeToString(Type); }

        GreenNodePtr CreateWith(NodeStructure structure, const GreenValue& value, int width) override
        {
            return Create(Type, structure, value, RuleId, width);
        }

        RedNodePtr CreateRedNode(RedNodePtr parent, int offset) override;

        // Thread-local: parsing is typically per-thread and the lock on a shared
        // cache dominated the profile. Sharing across threads only saves memory.
        // (C# Dictionary hashes the key implicitly; std::unordered_map needs the functor.)
        struct GreenNodeKeyHasher
        {
            size_t operator()(const GreenNodeKey<NodeType>& key) const
            {
                return static_cast<size_t>(key.GetHashCode());
            }
        };
        inline static thread_local std::unordered_map<GreenNodeKey<NodeType>, std::weak_ptr<SyntaxGreenNode>, GreenNodeKeyHasher> _greenNodeCache;
        inline static thread_local int _addedSincePrune = 0;

        static std::shared_ptr<SyntaxGreenNode> Create(NodeType type, NodeStructure structure, const GreenValue& value, int ruleId, int width)
        {
            GreenNodeKey<NodeType> key(type, structure, width, value);
            
            auto& cache = _greenNodeCache;
            auto cached = cache.find(key);
            if (cached != cache.end())
            {
                auto cachedNode = cached->second.lock();
                if (cachedNode != nullptr)
                {
                    return cachedNode;
                }
            }
            auto newNode = std::make_shared<SyntaxGreenNode>(type, structure, value, ruleId, width);
            cache[key] = newNode;
            
            _addedSincePrune++;
            if (_addedSincePrune > 5000)
            {
                PruneCache(cache);
                _addedSincePrune = 0;
            }
            return newNode;
        }

        static void PruneCache(std::unordered_map<GreenNodeKey<NodeType>, std::weak_ptr<SyntaxGreenNode>, GreenNodeKeyHasher>& cache)
        {
            for (auto it = cache.begin(); it != cache.end();)
            {
                if (it->second.expired())
                {
                    it = cache.erase(it);
                }
                else
                {
                    ++it;
                }
            }
        }

        static std::shared_ptr<SyntaxGreenNode> CreateTerminal(NodeStructure structure, const std::string& value, int ruleId, int width = -1)
        {
            return Create(NodeType::None, structure, value, ruleId, width == -1 ? static_cast<int>(value.length()) : width);
        }
        
        static std::shared_ptr<SyntaxGreenNode> FromLiteral(const std::string& text, int ruleId)
        {
            return Create(NodeType::None, NodeStructure::Literal, text, ruleId, static_cast<int>(text.length()));
        }

        static std::shared_ptr<SyntaxGreenNode> FromText(const std::string& text, int ruleId)
        {
            return Create(NodeType::None, NodeStructure::Token, text, ruleId, static_cast<int>(text.length()));
        }

        // C# value.ToString(CultureInfo.InvariantCulture) -> std::to_chars: the
        // shortest round-trip form, independent of the process locale.
        template <typename T>
        static std::string ToInvariantString(T value)
        {
            char buffer[64];
            auto result = std::to_chars(buffer, buffer + sizeof(buffer), value);
            return std::string(buffer, result.ptr);
        }

        static std::shared_ptr<SyntaxGreenNode> FromInteger(int64_t value, int ruleId)
        {
            std::string text = ToInvariantString(value);
            return Create(NodeType::None, NodeStructure::Token, text, ruleId, static_cast<int>(text.length()));
        }

        static std::shared_ptr<SyntaxGreenNode> FromFloat(double value, int ruleId)
        {
            std::string text = ToInvariantString(value);
            return Create(NodeType::None, NodeStructure::Token, text, ruleId, static_cast<int>(text.length()));
        }

        static std::shared_ptr<SyntaxGreenNode> FromByte(uint8_t value, int ruleId)
        {
            std::string text = ToInvariantString(value);
            return Create(NodeType::None, NodeStructure::Token, text, ruleId, static_cast<int>(text.length()));
        }

        static std::shared_ptr<SyntaxGreenNode> FromSByte(int8_t value, int ruleId)
        {
            std::string text = ToInvariantString(value);
            return Create(NodeType::None, NodeStructure::Token, text, ruleId, static_cast<int>(text.length()));
        }

        static std::shared_ptr<SyntaxGreenNode> FromInt16(int16_t value, int ruleId)
        {
            std::string text = ToInvariantString(value);
            return Create(NodeType::None, NodeStructure::Token, text, ruleId, static_cast<int>(text.length()));
        }

        static std::shared_ptr<SyntaxGreenNode> FromUInt16(uint16_t value, int ruleId)
        {
            std::string text = ToInvariantString(value);
            return Create(NodeType::None, NodeStructure::Token, text, ruleId, static_cast<int>(text.length()));
        }

        static std::shared_ptr<SyntaxGreenNode> FromInt32(int value, int ruleId)
        {
            std::string text = ToInvariantString(value);
            return Create(NodeType::None, NodeStructure::Token, text, ruleId, static_cast<int>(text.length()));
        }

        static std::shared_ptr<SyntaxGreenNode> FromUInt32(uint32_t value, int ruleId)
        {
            std::string text = ToInvariantString(value);
            return Create(NodeType::None, NodeStructure::Token, text, ruleId, static_cast<int>(text.length()));
        }

        static std::shared_ptr<SyntaxGreenNode> FromInt64(int64_t value, int ruleId)
        {
            std::string text = ToInvariantString(value);
            return Create(NodeType::None, NodeStructure::Token, text, ruleId, static_cast<int>(text.length()));
        }

        static std::shared_ptr<SyntaxGreenNode> FromUInt64(uint64_t value, int ruleId)
        {
            std::string text = ToInvariantString(value);
            return Create(NodeType::None, NodeStructure::Token, text, ruleId, static_cast<int>(text.length()));
        }

        static std::shared_ptr<SyntaxGreenNode> FromSingle(float value, int ruleId)
        {
            std::string text = ToInvariantString(value);
            return Create(NodeType::None, NodeStructure::Token, text, ruleId, static_cast<int>(text.length()));
        }

        static std::shared_ptr<SyntaxGreenNode> FromDouble(double value, int ruleId)
        {
            std::string text = ToInvariantString(value);
            return Create(NodeType::None, NodeStructure::Token, text, ruleId, static_cast<int>(text.length()));
        }

        static std::shared_ptr<SyntaxGreenNode> FromBoolean(bool value, int ruleId)
        {
            std::string text = value ? "true" : "false";
            return Create(NodeType::None, NodeStructure::Token, text, ruleId, static_cast<int>(text.length()));
        }
    };

    // #region Rule Flattened Parser Engine

    class ${rootName}Parser : public IParserRunner
    {
    public:
        inline static const std::unordered_map<int, std::string> QueryInfo = {
__RULE_TOKEN_NAMES_INIT__
        };

        inline static const std::unordered_map<int, int> RuleIdMapping = {
${ruleIdMapping}
        };

        inline static const std::unordered_map<int, std::vector<int>> RuleNextSiblings = {
${ruleNextSiblingsMapping}
        };

        inline static const std::unordered_set<int> RuleIsLoop = {
${ruleIsLoopList}
        };

        inline static const std::unordered_map<int, std::vector<ExpectedRule>> RuleExpectations = {
${ruleExpectationsMapping}
        };

        // NodeType (the element's stable identity in a green node) to element id.
        // GreenNode.RuleId cannot be used for this: the node cache key omits it.
        inline static const std::unordered_map<NodeType, int> ElementRuleIds = {
${elementRuleIdsMapping}
        };

${keywordTrieCode ? '    private:\n' + keywordTrieCode : ''}${defaultTriviaCanMatchCode}
    public:
        const std::unordered_set<int>& getRuleIsLoop() const override { return RuleIsLoop; }
        const std::unordered_map<int, std::vector<int>>& getRuleNextSiblings() const override { return RuleNextSiblings; }
        const std::unordered_map<int, int>& getRuleIdMapping() const override { return RuleIdMapping; }
        const std::unordered_map<int, std::vector<ExpectedRule>>& getRuleExpectations() const override { return RuleExpectations; }
        bool TryGetElementRuleId(const std::string& typeObject, int& elementId) override
        {
            std::optional<NodeType> type = NodeTypeFromString(typeObject);
            if (type.has_value())
            {
                auto it = ElementRuleIds.find(type.value());
                if (it != ElementRuleIds.end())
                {
                    elementId = it->second;
                    return true;
                }
            }
            elementId = -1;
            return false;
        }

        static NodeType GetNodeType(GreenNodePtr node)
        {
            auto typed = std::dynamic_pointer_cast<TypedGreenNode<NodeType>>(node);
            return typed != nullptr ? typed->Type : NodeType::None;
        }

        static NodeType GetNodeType(RedNodePtr node)
        {
            auto typed = node != nullptr ? std::dynamic_pointer_cast<TypedGreenNode<NodeType>>(node->Green) : nullptr;
            return typed != nullptr ? typed->Type : NodeType::None;
        }

    private:
${combinedRegexes.join("\n")}
    public:
        ParseResultPtr Parse(ITextDocument* text, int offset, SpatialCSTIndex* memo, ParserContext* ctx) override
        {
            return Parse${rootName}(text, offset, memo, ctx);
        }
        ParseResultPtr ParseRule(int ruleId, ITextDocument* text, int offset, SpatialCSTIndex* memo, ParserContext* ctx) override
        {
            switch (ruleId)
            {
${ruleCases}
                default: return nullptr;
            }
        }

        // C# object initializers \`new ParseResult { ... }\` have no C++ counterpart.
        static ParseResultPtr MakeResult(bool success, int newOffset)
        {
            auto result = std::make_shared<ParseResult>();
            result->Success = success;
            result->NewOffset = newOffset;
            return result;
        }

        // C++ has no finally: this guard reproduces the try/finally that keeps
        // the active rule stack and the ForceRecover flag balanced on every return.
        struct RuleScopeGuard
        {
            ParserContext* Ctx;
            bool PreviousForceRecover;
            RuleScopeGuard(ParserContext* ctx, int uniqueId, bool hasCommitted)
                : Ctx(ctx), PreviousForceRecover(ctx->ForceRecover)
            {
                Ctx->ForceRecover = PreviousForceRecover || hasCommitted;
                Ctx->ActiveRuleStack.push_back(uniqueId);
            }
            ~RuleScopeGuard()
            {
                Ctx->ActiveRuleStack.pop_back();
                Ctx->ForceRecover = PreviousForceRecover;
            }
        };

${parserMethods}
    };
  // #endregion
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

export class CppCodeGenerator extends BaseCodeGenerator {
  private namespaceName: string;
  private includeProfiler: boolean;

  constructor(rootElement: SyntaxElement, namespaceName: string = "SyntaxEngine", includeProfiler: boolean = false) {
    super(rootElement);
    this.namespaceName = namespaceName;
    this.includeProfiler = includeProfiler;
  }

  public generate(): string {
    const coreCode = generateCoreCppCode("SyntaxEngine::Core", this.includeProfiler);
    const parserCode = generateParserAndNodeCppCode(this.rootElement, this.namespaceName, this.includeProfiler);
    const astCode = generateStronglyTypedNodeClasses(this.rootElement, this.namespaceName);

    // Strip includes from parserCode and astCode
    const cleanParser = parserCode
      .replace(/^#include .+\r?\n/gm, '')
      .replace(new RegExp(`namespace\\s+${this.namespaceName}\\s*\\{`), '')
      .trim()
      .replace(/\s*\}\s*$/, ''); // remove namespace ending brace

    const cleanNode = astCode
      .replace(/^#include .+\r?\n/gm, '')
      .replace(new RegExp(`namespace\\s+${this.namespaceName}\\s*\\{`), '')
      .trim()
      .replace(/\s*\}\s*$/, ''); // remove namespace ending brace

    // C++ needs every #include before any declaration, so emit one
    // deduplicated block at the top instead of a second block between namespaces.
    const coreIncludes = coreCode.match(/^#include .+$/gm) || [];
    const extraIncludes = ['#include <charconv>', '#include <numeric>', '#include <regex>'];
    const allIncludes = Array.from(new Set([...coreIncludes, ...extraIncludes]));
    const coreWithoutIncludes = coreCode.replace(/^#include .+\s*$/gm, '');

    return `${allIncludes.join("\n")}

${coreWithoutIncludes}

namespace ${this.namespaceName}
{
    // #region Specific Grammar Parser and Red Nodes
${cleanParser}

${cleanNode}
    // #endregion
}`;
  }
}

/**
 * Generates the complete, self-contained C++ code string in Allman style.
 */
export function generateFullCpp(rootElement: SyntaxElement, namespaceName: string = "SyntaxEngine", includeProfiler: boolean = false): string {
  const generator = new CppCodeGenerator(rootElement, namespaceName, includeProfiler);
  return generator.generate();
}
/**
 * Custom file export interface representing independent C++ compiler files.
 */
export interface GeneratedFile {
  name: string;
  content: string;
}
/**
 * Generates custom separate file splits so that core classes can stay un-duplicated
 * and strongly-typed nodes can reside in their own folders or single consolidated file.
 */
export function generateModularCpp(
  rootElement: SyntaxElement,
  options: {
    namespace?: string;
    includeProfiler?: boolean;
  } = {}
): GeneratedFile[] {
  const ns = options.namespace || "SyntaxEngine";
  const includeProfiler = options.includeProfiler ?? false;
  const rootName = sanitize(rootElement.name);
  const files: GeneratedFile[] = [];
  // 1. Core classes file
  files.push({
    name: "SyntaxEngine.Core.h",
    content: generateCoreCppCode("SyntaxEngine::Core", includeProfiler)
  });
  // 2. Parser specific file combined with strongly-typed AST nodes
  const parserCode = generateParserAndNodeCppCode(rootElement, ns, includeProfiler);
  const astCode = generateStronglyTypedNodeClasses(rootElement, ns);

  const cleanNode = astCode
    .replace(/^#include .+\r?\n/gm, '')
    .replace(new RegExp(`namespace\\s+${ns}\\s*\\{\\s*`), '')
    .replace(/\s*\}\s*$/, '');

  const lastBracketIndex = parserCode.lastIndexOf('}');
  const prefix = parserCode.substring(0, lastBracketIndex);
  const suffix = parserCode.substring(lastBracketIndex);

  const combinedParserContent = `${prefix}
    // #region Strongly Typed AST Classes
${cleanNode.trim()}
    // #endregion
${suffix}`;

  files.push({
    name: `${rootName}Parser.h`,
    content: combinedParserContent
  });
  return files;
}
/**
 * Generates core classes independently definitions for modular use.
 * The profiler members are omitted unless includeProfiler is set: they are a
 * debugging aid with a per-element-parse cost in the hot path.
 */
export function generateCoreCppCode(namespaceName: string = "SyntaxEngine::Core", includeProfiler: boolean = false): string {
  let template = cppCoreTemplate;
  if (!includeProfiler) {
    template = template.replace(/[ \t]*\/\/ __PROFILER_START__[\s\S]*?\/\/ __PROFILER_END__\r?\n?/g, '');
  } else {
    // The markers are generation-only; never emit them.
    template = template.replace(/[ \t]*\/\/ __PROFILER_(START|END)__\r?\n?/g, '');
  }
  return template.replace('__NAMESPACE_NAME__', namespaceName);
}

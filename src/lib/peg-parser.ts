/**
 * PEG parser & panic-recovery runtime extracted from SyntaxElement.
 * Mirrors `src/lib/lr-parser.ts` so both parser engines live as separate
 * modules over the shared `SyntaxElement` grammar IR and `cst.ts` nodes.
 */
import { matchRegex, isSimpleCaseInsensitiveRegex } from './utils';
import { GreenNode } from './cst';
import {
  SyntaxElement,
  Rule,
  RuleHelper,
  FirstInfo,
  ParseResult,
  ParseError,
  ExternalScanner,
  getUnexpectedToken,
  unexpectedTokenDependencyEnd,
} from './syntax-element';

class PegRuntime {
  id!: number;
  name!: string;
  rules!: Rule[];
  // ==========================================
  // SECTION 4: CORE PARSING MECHANICS (REFACTORED OOD DECOUPLED)
  // ==========================================

  private parsePattern(
    pattern: any, 
    text: string, 
    currentOffset: number, 
    memo: Map<string, ParseResult>, 
    ruleId: number, 
    context?: any
  ) {
    if (pattern && typeof pattern === 'object' && '__isTokenMarker' in pattern) {
      const innerPattern = pattern.pattern;
      const tokenName = pattern.name;

      let scanOffset = currentOffset;
      let maxLimit = currentOffset;

      let leadAst = null;
      if (SyntaxElement.defaultLeadingTrivia) {
        const leadRes = this.parsePattern(SyntaxElement.defaultLeadingTrivia, text, scanOffset, memo, ruleId, context);
        if (leadRes.success && leadRes.newOffset > scanOffset) {
           scanOffset = leadRes.newOffset;
           leadAst = leadRes.value;
        }
      }

      const innerStartOffset = scanOffset;
      const innerRes = this.parsePattern(innerPattern, text, scanOffset, memo, ruleId, context);
      maxLimit = Math.max(maxLimit, innerRes.dependencyLimit);

      if (!innerRes.success) {
         return { success: false, newOffset: currentOffset, dependencyLimit: maxLimit };
      }

      scanOffset = innerRes.newOffset;
      let ast = innerRes.value;

      let trailAst = null;
      if (SyntaxElement.defaultTrailingTrivia) {
         const trailRes = this.parsePattern(SyntaxElement.defaultTrailingTrivia, text, scanOffset, memo, ruleId, context);
         if (trailRes.success && trailRes.newOffset > scanOffset) {
            scanOffset = trailRes.newOffset;
            trailAst = trailRes.value;
         }
      }

      if (tokenName && ast) {
          const wrapped = {
             type: 'struct',
             start: innerStartOffset,
             end: innerRes.newOffset,
             width: innerRes.newOffset - innerStartOffset,
             _fields: { [tokenName]: ast },
             value: ast
          };
          ast = wrapped;
      }

      if (leadAst || trailAst) {
         const children = [leadAst, ast, trailAst].filter(Boolean);
         ast = GreenNode.create(ast ? (ast.type || 'token') : 'token', children, ruleId, scanOffset - currentOffset);
      }

      return { success: true, newOffset: scanOffset, value: ast, dependencyLimit: maxLimit };
    }

    if (pattern instanceof SyntaxElement) {
      const subResult = parsePeg(pattern, text, currentOffset, memo, context);
      if (subResult && !subResult.error) {
        if (subResult.ast) {
          (subResult.ast as any).parentRuleId = ruleId;
        }
        return { success: true, value: subResult.ast, newOffset: subResult.newOffset, skipped: false, dependencyLimit: subResult.dependencyLimit !== undefined ? subResult.dependencyLimit : subResult.newOffset };
      } else {
        return { success: false, error: subResult?.error || `Failed sub-element: ${pattern.name}`, newOffset: subResult ? subResult.newOffset : currentOffset, dependencyLimit: subResult ? (subResult.dependencyLimit !== undefined ? subResult.dependencyLimit : subResult.newOffset) : currentOffset };
      }
    } else if (pattern && typeof pattern === 'object' && '__isLiteralExp' in pattern) {
      const marker = pattern as any;
      const lit = marker.literal;
      const pat = marker.pattern;
      
      let litVal = "";
      let isCaseInsensitive = false;
      if (lit instanceof RegExp) {
        litVal = lit.source;
        isCaseInsensitive = true;
      } else {
        litVal = String(lit);
      }
      
      const regex = pat instanceof RegExp ? pat : new RegExp(pat);
      const match = matchRegex(regex, text, currentOffset);
      
      const matchSuccess = isCaseInsensitive 
        ? (match && match[0].toLowerCase() === litVal.toLowerCase())
        : (match && match[0] === litVal);

      if (matchSuccess) {
        const matchedValue = match![0];
        return { success: true, value: GreenNode.create('literal', matchedValue, ruleId, matchedValue.length), newOffset: currentOffset + matchedValue.length, dependencyLimit: currentOffset + matchedValue.length };
      } else {
        return { success: false, error: `Expected strict literal: "${litVal}"`, newOffset: currentOffset, dependencyLimit: currentOffset + 1 };
      }
    } else if (pattern instanceof RegExp) {
      if (isSimpleCaseInsensitiveRegex(pattern)) {
        const source = pattern.source;
        const slice = text.slice(currentOffset, currentOffset + source.length);
        if (slice.toLowerCase() === source.toLowerCase()) {
          return { success: true, value: GreenNode.create('literal', slice, ruleId, source.length), newOffset: currentOffset + source.length, dependencyLimit: currentOffset + source.length };
        } else {
          const hasOverride = 'overrideName' in pattern && typeof (pattern as any).overrideName === 'string';
          const errMsg = hasOverride ? `Expected ${(pattern as any).overrideName}` : `Expected case-insensitive literal: ${source}`;
          return { success: false, error: errMsg, newOffset: currentOffset, dependencyLimit: currentOffset + source.length };
        }
      }
      const match = matchRegex(pattern, text, currentOffset);
      if (match) {
        return { success: true, value: GreenNode.create('token', match[0], ruleId, match[0].length), newOffset: currentOffset + match[0].length, dependencyLimit: currentOffset + match[0].length };
      } else {
        const hasOverride = 'overrideName' in pattern && typeof (pattern as any).overrideName === 'string';
        const errMsg = hasOverride ? `Expected ${(pattern as any).overrideName}` : `Expected match for pattern: ${pattern.source}`;
        return { success: false, error: errMsg, newOffset: currentOffset, dependencyLimit: currentOffset + 1 };
      }
    } else {
      if (text.startsWith(pattern as string, currentOffset)) {
        return { success: true, value: GreenNode.create('literal', pattern, ruleId, (pattern as string).length), newOffset: currentOffset + (pattern as string).length, dependencyLimit: currentOffset + (pattern as string).length };
      } else {
        return { success: false, error: `Expected literal: ${pattern}`, newOffset: currentOffset, dependencyLimit: currentOffset + (pattern as string).length };
      }
    }
  }

  parse(
    text: string, 
    offset: number = 0, 
    memo: Map<string, ParseResult> = new Map(), 
    context?: any
  ): ParseResult | null {
    const ctx: any = context || { maxOffset: -1, maxError: null, expectedPaths: [], recoveredErrors: [] };
    if (ctx.maxOffset === undefined) ctx.maxOffset = -1;
    if (ctx.maxError === undefined) ctx.maxError = null;
    if (ctx.expectedPaths === undefined) ctx.expectedPaths = [];
    if (ctx.recoveredErrors === undefined) ctx.recoveredErrors = [];

    if (ctx._ruleRegistryVersion !== SyntaxElement.grammarVersion) {
      for (const el of SyntaxElement.registry.values()) {
        for (let i = 0; i < el.rules.length; i++) {
          const rule = el.rules[i];
          rule.parentElement = el;
          if (!rule.nextSiblingRules) rule.nextSiblingRules = el.rules.slice(i + 1);
          SyntaxElement.ruleRegistry.set(rule.id, rule);
        }
      }
      ctx._ruleRegistryVersion = SyntaxElement.grammarVersion;
    }
    const self = this as unknown as SyntaxElement;
    if (this.rules.length > 0 && this.rules[0].parentElement !== self) {
      for (let i = 0; i < this.rules.length; i++) {
        const rule = this.rules[i];
        rule.parentElement = self;
        if (!rule.nextSiblingRules) rule.nextSiblingRules = this.rules.slice(i + 1);
        SyntaxElement.ruleRegistry.set(rule.id, rule);
      }
    }

    const isSpatial = 'tryGet' in memo && typeof (memo as any).tryGet === 'function';
    let cached: ParseResult | undefined = undefined;
    if (isSpatial) {
      cached = (memo as any).tryGet(this.id, offset);
    } else {
      cached = memo.get(`${this.id}-${offset}`);
    }

    let profilerNode: any = null;
    let profilerStartTime = 0;
    if (ctx.profile) {
      profilerNode = {
        name: this.name,
        id: this.id,
        offset: offset,
        duration: 0,
        selfTime: 0,
        cacheHit: false,
        children: []
      };
      if (ctx.profileStack && ctx.profileStack.length > 0) {
        ctx.profileStack[ctx.profileStack.length - 1].children.push(profilerNode);
      } else {
        ctx.profileRoot = profilerNode;
      }
      ctx.profileStack = ctx.profileStack || [];
      ctx.profileStack.push(profilerNode);
      profilerStartTime = performance.now();
    }

    if (cached !== undefined) {
      const cachedRecovered = !!(cached as any).forceRecover;
      const currentRecover = !!ctx.forceRecover;
      
      let invalidateCache = false;
      if (!cached.error && !currentRecover && cachedRecovered && cached.recoveredErrors && cached.recoveredErrors.length > 0) {
        invalidateCache = true;
      } else if (cached.error && currentRecover && !cachedRecovered) {
        invalidateCache = true;
      }

      if (!invalidateCache) {
        if (typeof ctx.cacheHits === 'number') {
          ctx.cacheHits++;
        }
        
        if (cached.astDelta && cached.astDelta !== 0) {
          const d = cached.astDelta;
          if (cached.recoveredErrors) {
            cached.recoveredErrors = cached.recoveredErrors.map(err => ({
              ...err,
              offset: err.offset + d,
              recoveredOffset: typeof err.recoveredOffset === 'number' ? err.recoveredOffset + d : undefined
            }));
          }
          cached.astDelta = 0;
        }

        if (ctx.recoveredErrors && cached.recoveredErrors) {
          for (const err of cached.recoveredErrors) {
            if (!ctx.recoveredErrors.some((e: any) => e.offset === err.offset && e.message === err.message)) {
              ctx.recoveredErrors.push(err);
            }
          }
        }

        if (ctx.profile && profilerNode) {
          profilerNode.duration = performance.now() - profilerStartTime;
          profilerNode.selfTime = profilerNode.duration;
          profilerNode.cacheHit = true;
          ctx.profileStack.pop();
        }

        return cached;
      }
    }

    if (typeof ctx.cacheMisses === 'number') {
      ctx.cacheMisses++;
    }

    const initialErrorsLength = ctx.recoveredErrors.length;
    const res = this.parseInternal(text, offset, memo, ctx);
    if (res) {
      (res as any).forceRecover = !!ctx.forceRecover;
    }

    if (res && res.error) {
      ctx.recoveredErrors.length = initialErrorsLength;
    } else if (res) {
      const newErrors = ctx.recoveredErrors.slice(initialErrorsLength);
      if (newErrors.length > 0) {
        res.recoveredErrors = newErrors.map((err: any) => ({ ...err }));
      } else {
        res.recoveredErrors = undefined;
      }
    }

    if (isSpatial) {
      (memo as any).trySet(this.id, offset, res);
    } else {
      memo.set(`${this.id}-${offset}`, res);
    }

    if (ctx.profile && profilerNode) {
      profilerNode.duration = performance.now() - profilerStartTime;
      const childrenDuration = profilerNode.children.reduce((acc: number, c: any) => acc + c.duration, 0);
      profilerNode.selfTime = Math.max(0, profilerNode.duration - childrenDuration);
      ctx.profileStack.pop();
    }

    return res;
  }

  private parseInternal(
    text: string, 
    offset: number, 
    memo: Map<string, ParseResult>, 
    ctx: any
  ): ParseResult {
    let currentOffset = offset;
    let localMaxOffset = offset;
    let results: any[] = [];
    let panicked = false;
    let hasCommitted = false;
    const prevForceRecover = !!ctx.forceRecover;

    try {
      for (let rIdx = 0; rIdx < this.rules.length; rIdx++) {
        const rule = this.rules[rIdx];
        if (panicked) break;
        ctx.forceRecover = prevForceRecover || hasCommitted;

        if (!ctx.activeRuleStack) {
          ctx.activeRuleStack = [];
        }
        ctx.activeRuleStack.push(rule.id);
        try {
          const ruleIsStructural = RuleHelper.isStructural(rule);
          const startOffset = currentOffset;

        type RuleResult = {
          success: boolean;
          newOffset: number;
          dependencyLimit: number;
          error?: string;
          panicked?: boolean;
          hasCommittedUpdate?: boolean;
        };

        let res: RuleResult;

        switch (rule.type) {
          case 'element':
          case 'literal':
          case 'caseInsensitiveLiteral':
          case 'regex':
            res = this.evaluatePatternRule(rule, text, currentOffset, memo, ctx, results);
            break;

          case 'literalMatch':
            res = this.evaluateLiteralMatchRule(rule, text, currentOffset, memo, ctx, results);
            break;

          case 'caseInsensitiveLiteralMatch':
            res = this.evaluateCaseInsensitiveLiteralMatchRule(rule, text, currentOffset, memo, ctx, results);
            break;

          case 'choice': {
            // A failed choice feeds its furthest-failure offset to recovery,
            // so keyword dispatch (which skips attempts) is only safe when
            // this failure cannot trigger recovery.
            const prevArmed = ctx.recoveryArmed;
            ctx.recoveryArmed = hasCommitted || !!ctx.forceRecover || ctx.rootElement === this;
            try {
              res = this.evaluateChoiceRule(rule, text, currentOffset, memo, ctx, results);
            } finally {
              ctx.recoveryArmed = prevArmed;
            }
            break;
          }

          case 'optional':
          case 'leadingTrivia':
          case 'trailingTrivia':
            res = this.evaluateOptionalRule(rule, text, currentOffset, memo, ctx, results);
            break;

          case 'zeroOrMore': {
            // The loop swallows failures (it always succeeds), so only the
            // force-recover/root cases can turn a skipped attempt into a
            // recovery difference.
            const prevArmed = ctx.recoveryArmed;
            ctx.recoveryArmed = !!ctx.forceRecover || ctx.rootElement === this;
            try {
              res = this.evaluateZeroOrMoreRule(rule, text, currentOffset, memo, ctx, results);
            } finally {
              ctx.recoveryArmed = prevArmed;
            }
            break;
          }

          case 'oneOrMore': {
            const prevArmed = ctx.recoveryArmed;
            ctx.recoveryArmed = !!ctx.forceRecover || ctx.rootElement === this;
            try {
              res = this.evaluateOneOrMoreRule(rule, text, currentOffset, memo, ctx, results);
            } finally {
              ctx.recoveryArmed = prevArmed;
            }
            break;
          }

          case 'eof':
            res = this.evaluateEofRule(rule, text, currentOffset, results);
            break;

          case 'external':
            res = this.evaluateExternalRule(rule, text, currentOffset, ctx, results);
            break;

          case 'not':
            res = this.evaluateNotRule(rule, text, currentOffset, memo, ctx);
            break;

          case 'assert':
            res = this.evaluateAssertRule(rule, text, currentOffset, memo, ctx);
            break;

          case 'separatedBy':
            res = this.evaluateSeparatedByRule(rule, text, currentOffset, memo, ctx, results);
            break;

          default:
            res = { success: false, newOffset: currentOffset, dependencyLimit: currentOffset + 1, error: `Unknown rule type: ${rule.type}` };
            break;
        }

        localMaxOffset = Math.max(localMaxOffset, res.dependencyLimit);
        
        if (res.success) {
          currentOffset = res.newOffset;
          if (ruleIsStructural && (res.hasCommittedUpdate || currentOffset > startOffset)) {
            hasCommitted = true;
          }
        } else {
          currentOffset = res.newOffset;
          if (res.panicked) {
            panicked = true;
            
            if (res.newOffset > offset) hasCommitted = true;
            break;
          }

          const errorMsgToUse = rule.customErrorMessage || res.error || "Match failed";
          
          let shouldRecover = !ctx.disableErrorRecovery && (hasCommitted || ctx.forceRecover);
          if (ctx.isRecoveringSkip) shouldRecover = false;
          let recovered = false;
          if (!ctx.disableErrorRecovery && !shouldRecover && ctx.rootElement === this && !ctx.isRecoveringSkip) {
            shouldRecover = true;
          }

          if (shouldRecover) {
            let r = this.attemptRecovery(text, currentOffset, rule, memo, ctx);

            if (r) {
              localMaxOffset = Math.max(localMaxOffset, r.dependencyLimit);
              const matchedOffset = r.newOffset;
              const matchedRule = r.matchedRule;

              let refinedErrorMsg = errorMsgToUse;
              // Derive the message from the failed rule and its statically known
              // following rules only. Accumulated expected-path state depends on
              // exploration history (memo hits, subtree re-parses), so using it
              // here makes the message differ between incremental and fresh parses.
              // Trivia siblings are excluded to match the generated C# next-sibling table.
              const expectedForMsg = [rule, ...(rule.nextSiblingRules || []).filter(r => r.type !== 'leadingTrivia' && r.type !== 'trailingTrivia')];
              const uniqueDescriptions = Array.from(new Set(
                expectedForMsg.flatMap(r => SyntaxElement.describeRulePatterns(r)).filter(Boolean)
              )) as string[];
              if (uniqueDescriptions.length > 0) {
                const unexpected = getUnexpectedToken(text, currentOffset, matchedOffset);
                localMaxOffset = Math.max(localMaxOffset, unexpectedTokenDependencyEnd(text, currentOffset, matchedOffset));

                if (uniqueDescriptions.length > 1) {
                  refinedErrorMsg = `Expected one of: ${uniqueDescriptions.join(', ')}, got '${unexpected}'`;
                } else if (uniqueDescriptions.length === 1) {
                  const expectedDesc = uniqueDescriptions[0];
                  const prefix = expectedDesc.toLowerCase().startsWith('expected') ? '' : 'Expected ';
                  refinedErrorMsg = `${prefix}${expectedDesc}, got '${unexpected}'`;
                }
              }

              const expectedList = r.expectedRules || ctx.expectedRulesByOffset?.[currentOffset] || [];
              // No absolute offsets in the node text: memoized nodes are shifted on
              // later edits but their embedded message cannot be, so offsets would
              // go stale. The error node's position/width already encode them.
              const msg = `Syntax Error in ${this.name}: ${refinedErrorMsg}`;
              ctx.recoveredErrors.push({ 
                message: msg, 
                offset: currentOffset, 
                recoveredOffset: matchedOffset,
                expectedRules: expectedList
              });
              const errNode = GreenNode.create('error_node', msg, 0, matchedOffset - currentOffset);
              results.push(errNode);

              currentOffset = matchedOffset;
              panicked = false;
              recovered = true; // Mark as successfully recovered

              const matchedIndex = this.rules.findIndex(x => x.id === matchedRule.id);
              if (matchedIndex !== -1) {
                rIdx = matchedIndex - 1; // It will increment to matchedIndex on the next iteration
              } else {
                break; // Recovered to a parent rule, exit this loop
              }
            } else {
              localMaxOffset = Math.max(localMaxOffset, text.length);
            }
          }

          if (recovered) {
            continue; // ✅ Skip returning the fatal error and continue parsing the next sequence rules!
          }

          const err = this.fail(errorMsgToUse, currentOffset, rule.id, ctx);
          localMaxOffset = Math.max(localMaxOffset, err.dependencyLimit);
          err.dependencyLimit = localMaxOffset;
          return err;
        }
      } finally {
        ctx.activeRuleStack.pop();
      }
    }
    } finally {
      ctx.forceRecover = prevForceRecover;
    }

    const finalResult: ParseResult = { 
      ast: GreenNode.create(this.name, results, this.id, currentOffset - offset), 
      newOffset: currentOffset,
      recoveredErrors: [...ctx.recoveredErrors],
      dependencyLimit: localMaxOffset
    };

    return finalResult;
  }

  // ==========================================
  // SECTION 5: MODULAR PRIVATE RULE EVALUATORS
  // ==========================================

  private evaluateLiteralMatchRule(
    rule: Rule,
    text: string,
    currentOffset: number,
    memo: Map<string, ParseResult>,
    ctx: any,
    results: any[]
  ) {
    const literal = rule.value?.literal !== undefined && rule.value?.literal !== null ? String(rule.value.literal) : "";
    const pattern = rule.value?.pattern || new RegExp(literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    const match = matchRegex(pattern, text, currentOffset);
    if (match && match[0] === literal) {
      const node = GreenNode.create('literal', literal, rule.id, literal.length);
      results.push(node);
      return { success: true, newOffset: currentOffset + literal.length, dependencyLimit: currentOffset + literal.length };
    } else {
      const errorMsg = `Expected strict literal: "${literal}"`;
      return { success: false, newOffset: currentOffset, dependencyLimit: currentOffset + 1, error: errorMsg };
    }
  }

  private evaluateCaseInsensitiveLiteralMatchRule(
    rule: Rule,
    text: string,
    currentOffset: number,
    memo: Map<string, ParseResult>,
    ctx: any,
    results: any[]
  ) {
    const literal = rule.value?.literal !== undefined && rule.value?.literal !== null ? String(rule.value.literal) : "";
    const pattern = rule.value?.pattern || new RegExp(literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    const match = matchRegex(pattern, text, currentOffset);
    if (match && match[0].toLowerCase() === literal.toLowerCase()) {
      const matchedValue = match[0];
      const node = GreenNode.create('literal', matchedValue, rule.id, matchedValue.length);
      results.push(node);
      return { success: true, newOffset: currentOffset + matchedValue.length, dependencyLimit: currentOffset + matchedValue.length };
    } else {
      const errorMsg = `Expected case-insensitive strict literal : "${literal}"`;
      return { success: false, newOffset: currentOffset, dependencyLimit: currentOffset + 1, error: errorMsg };
    }
  }

  private evaluatePatternRule(
    rule: Rule,
    text: string,
    currentOffset: number,
    memo: Map<string, ParseResult>,
    ctx: any,
    results: any[]
  ) {
    const res = this.parsePattern(rule.value, text, currentOffset, memo, rule.id, ctx);
    if (res.success) {
      if (res.value && (res.value.width > 0 || res.value.type === 'eof')) {
        results.push(res.value);
      }
      return { success: true, newOffset: res.newOffset, dependencyLimit: res.dependencyLimit };
    } else {
      let offsetToUse = currentOffset;
      if (res.newOffset && res.newOffset > currentOffset) {
        offsetToUse = res.newOffset;
      }
      return { success: false, newOffset: offsetToUse, dependencyLimit: res.dependencyLimit, error: res.error };
    }
  }

  private evaluateChoiceRule(
    rule: Rule,
    text: string,
    currentOffset: number,
    memo: Map<string, ParseResult>,
    ctx: any,
    results: any[]
  ) {
    if (ctx) ctx.choiceDepth = (ctx.choiceDepth || 0) + 1;
    const prevForceRecover = ctx ? ctx.forceRecover : false;
    if (ctx) ctx.forceRecover = false;
    try {
      const startOffset = currentOffset;
      const patterns = rule.value as (string | RegExp | SyntaxElement)[];
      let matched = false;
      let maxFailedOffset = currentOffset;
      let choiceErrorMsg = `Expected one of: ${patterns.map(p => SyntaxElement.getPatternDescription(p)).join(", ")}`;
      let localMaxOffset = currentOffset;

      const baseErrorsLength = ctx.recoveredErrors.length;

      let backupMatch: { 
        resVal: any; 
        pattern: any;
        newOffset: number; 
        errors: ParseError[]; 
      } | null = null;

      const triviaMayMatch = SyntaxElement.canStartAfterTrivia(text, currentOffset);
      const keywordCandidates = SyntaxElement.keywordCandidates(rule, text, currentOffset, triviaMayMatch, !!ctx.recoveryArmed);
      for (let patIdx = 0; patIdx < patterns.length; patIdx++) {
        const pattern = patterns[patIdx];
        // Keyword dispatch and first-set filtering: both only skip
        // alternatives that provably cannot match here.
        if (keywordCandidates && !keywordCandidates.has(patIdx)) {
          localMaxOffset = Math.max(localMaxOffset, currentOffset + 1);
          continue;
        }
        // Skip alternatives that provably cannot start here (first-set dispatch).
        if (!SyntaxElement.canStartPattern(SyntaxElement.getAlternativeFirstInfo(rule, patIdx), text, currentOffset, triviaMayMatch)) {
          localMaxOffset = Math.max(localMaxOffset, currentOffset + 1);
          continue;
        }
        const beforeBranchErrors = ctx.recoveredErrors.length;
        const res = this.parsePattern(pattern, text, currentOffset, memo, rule.id, ctx);
        localMaxOffset = Math.max(localMaxOffset, res.dependencyLimit);
        
        if (res.success) {
          const branchErrorsCount = ctx.recoveredErrors.length - beforeBranchErrors;
          if (branchErrorsCount === 0) {
            if (res.value && (res.value.width > 0 || res.value.type === 'eof')) {
              results.push(res.value);
            }
            currentOffset = res.newOffset;
            matched = true;
            break;
          } else {
            if (!backupMatch) {
              backupMatch = {
                resVal: res.value,
                pattern: pattern,
                newOffset: res.newOffset,
                errors: ctx.recoveredErrors.slice(beforeBranchErrors)
              };
            }
            ctx.recoveredErrors.length = beforeBranchErrors;
          }
        } else {
          if (res.newOffset && res.newOffset > maxFailedOffset) {
            maxFailedOffset = res.newOffset;
            choiceErrorMsg = res.error || choiceErrorMsg;
          }
          ctx.recoveredErrors.length = baseErrorsLength;
        }
      }

      if (!matched && backupMatch) {
        if (backupMatch.resVal && (backupMatch.resVal.width > 0 || backupMatch.resVal.type === 'eof')) {
          results.push(backupMatch.resVal);
        }
        currentOffset = backupMatch.newOffset;
        ctx.recoveredErrors.push(...backupMatch.errors);
        matched = true;
      }

      if (matched) {
        return { success: true, newOffset: currentOffset, dependencyLimit: localMaxOffset };
      } else {
        let offsetToUse = currentOffset;
        if (maxFailedOffset > currentOffset) {
          offsetToUse = maxFailedOffset;
        }
        return { success: false, newOffset: offsetToUse, dependencyLimit: localMaxOffset, error: choiceErrorMsg };
      }
    } finally {
      if (ctx) ctx.forceRecover = prevForceRecover;
      if (ctx) ctx.choiceDepth--;
    }
  }

  private evaluateOptionalRule(
    rule: Rule,
    text: string,
    currentOffset: number,
    memo: Map<string, ParseResult>,
    ctx: any,
    results: any[]
  ) {
    const isArray = Array.isArray(rule.value);
    const initialResultsCount = results.length;
    const prevForceRecover = ctx ? ctx.forceRecover : false;
    if (ctx) ctx.forceRecover = false;
    
    try {
      if (!isArray) {
      const beforeOptErrorsLength = ctx.recoveredErrors.length;
      const res = this.parsePattern(rule.value, text, currentOffset, memo, rule.id, ctx);
      if (res.success) {
        if (res.value && (res.value.width > 0 || res.value.type === 'eof')) {
          results.push(res.value);
        }
        return { success: true, newOffset: res.newOffset, dependencyLimit: res.dependencyLimit };
      } else {
        ctx.recoveredErrors.length = beforeOptErrorsLength;
        // If single item was somehow required
        if (rule.requiredIndices && rule.requiredIndices.has(0)) {
          const reqPattern = rule.value;
          const name = reqPattern instanceof SyntaxElement ? reqPattern.name : String(reqPattern);
          return {
            success: false,
            newOffset: currentOffset,
            dependencyLimit: res.dependencyLimit,
            error: `Missing required element: ${name}`
          };
        }
        return { success: true, newOffset: currentOffset, dependencyLimit: res.dependencyLimit };
      }
    } else {
      let scanOffset = currentOffset;
      let globalMaxDependencyLimit = currentOffset;
      const patterns = rule.value as any[];
      const matchedIndices = new Set<number>();
      
      let matchedSomething = true;
      while (matchedSomething && scanOffset < text.length && matchedIndices.size < patterns.length) {
        matchedSomething = false;
        
        for (let i = 0; i < patterns.length; i++) {
          if (matchedIndices.has(i)) continue;
          
          const beforeErrorsLength = ctx.recoveredErrors.length;
          const res = this.parsePattern(patterns[i], text, scanOffset, memo, rule.id, ctx);
          globalMaxDependencyLimit = Math.max(globalMaxDependencyLimit, res.dependencyLimit);
          
          if (res.success && res.newOffset > scanOffset) {
            matchedSomething = true;
            matchedIndices.add(i);
            if (res.value && (res.value.width > 0 || res.value.type === 'eof')) {
              results.push(res.value);
            }
            scanOffset = res.newOffset;
            break; // restart check for remaining items to maintain any order
          } else {
            ctx.recoveredErrors.length = beforeErrorsLength;
          }
        }
      }
      
      if (rule.requiredIndices) {
        for (const reqIdx of rule.requiredIndices) {
          if (!matchedIndices.has(reqIdx)) {
            // Unwind any added results
            results.splice(initialResultsCount, results.length - initialResultsCount);
            const reqPattern = patterns[reqIdx];
            const name = reqPattern instanceof SyntaxElement ? reqPattern.name : String(reqPattern);
            return {
              success: false,
              newOffset: currentOffset,
              dependencyLimit: globalMaxDependencyLimit,
              error: `Missing required element: ${name}`
            };
          }
        }
      }

      return { success: true, newOffset: scanOffset, dependencyLimit: globalMaxDependencyLimit };
    }
    } finally {
      if (ctx) ctx.forceRecover = prevForceRecover;
    }
  }

  private evaluateZeroOrMoreRule(
    rule: Rule,
    text: string,
    currentOffset: number,
    memo: Map<string, ParseResult>,
    ctx: any,
    results: any[]
  ) {
    const prevForceRecover = ctx ? ctx.forceRecover : false;
    if (ctx) ctx.forceRecover = false;
    try {
      const matches = [];
    const loopStartOffset = currentOffset;
    let localMaxOffset = currentOffset;
    const isArray = Array.isArray(rule.value);

    while (currentOffset < text.length) {
      let matchedBranch = false;
      let matchedRes: any = null;
      let branchNewOffset = currentOffset;
      const beforeLoopErrorsLength = ctx.recoveredErrors.length;

      if (isArray) {
        if (ctx) ctx.choiceDepth = (ctx.choiceDepth || 0) + 1;
        try {
          const triviaMayMatch = SyntaxElement.canStartAfterTrivia(text, currentOffset);
          const keywordCandidates = SyntaxElement.keywordCandidates(rule, text, currentOffset, triviaMayMatch, !!ctx.recoveryArmed);
          for (let altIdx = 0; altIdx < rule.value.length; altIdx++) {
            const pattern = rule.value[altIdx];
            if (keywordCandidates && !keywordCandidates.has(altIdx)) {
              localMaxOffset = Math.max(localMaxOffset, currentOffset + 1);
              continue;
            }
            if (!SyntaxElement.canStartPattern(SyntaxElement.getAlternativeFirstInfo(rule, altIdx), text, currentOffset, triviaMayMatch)) {
              localMaxOffset = Math.max(localMaxOffset, currentOffset + 1);
              continue;
            }
            const res = this.parsePattern(pattern, text, currentOffset, memo, rule.id, ctx);
            localMaxOffset = Math.max(localMaxOffset, res.dependencyLimit);
            if (res.success && res.newOffset > currentOffset) {
              matchedBranch = true;
              matchedRes = res.value;
              branchNewOffset = res.newOffset;
              break;
            } else {
              ctx.recoveredErrors.length = beforeLoopErrorsLength;
            }
          }
        } finally {
          if (ctx) ctx.choiceDepth--;
        }
      } else {
        const res = this.parsePattern(rule.value, text, currentOffset, memo, rule.id, ctx);
        localMaxOffset = Math.max(localMaxOffset, res.dependencyLimit);
        if (res.success && res.newOffset > currentOffset) {
          matchedBranch = true;
          matchedRes = res.value;
          branchNewOffset = res.newOffset;
        } else {
          ctx.recoveredErrors.length = beforeLoopErrorsLength;
        }
      }

      if (!matchedBranch) {
        break;
      }

      if (matchedRes && (matchedRes.width > 0 || matchedRes.type === 'eof')) {
        matches.push(matchedRes);
      }
      currentOffset = branchNewOffset;
    }

    if (matches.length > 0) {
      const loopWidth = currentOffset - loopStartOffset;
      if (loopWidth > 0) {
        results.push(GreenNode.create('zeroOrMore', matches, rule.id, loopWidth));
      }
    }
    return { success: true, newOffset: currentOffset, dependencyLimit: localMaxOffset };
    } finally {
      if (ctx) ctx.forceRecover = prevForceRecover;
    }
  }

  private evaluateOneOrMoreRule(
    rule: Rule,
    text: string,
    currentOffset: number,
    memo: Map<string, ParseResult>,
    ctx: any,
    results: any[]
  ) {
    const prevForceRecover = ctx ? ctx.forceRecover : false;
    let iteration = 0;
    try {
      const matches = [];
    const loopStartOffset = currentOffset;
    let localMaxOffset = currentOffset;
    const isArray = Array.isArray(rule.value);

    while (currentOffset < text.length) {
      if (ctx) ctx.forceRecover = (iteration === 0) ? prevForceRecover : false;
      let matchedBranch = false;
      let matchedRes: any = null;
      let branchNewOffset = currentOffset;
      const beforeLoopErrorsLength = ctx.recoveredErrors.length;
      const baseActiveScopeEndsLength = ctx.activeScopeEnds ? ctx.activeScopeEnds.length : 0;

      if (isArray) {
        if (ctx) ctx.choiceDepth = (ctx.choiceDepth || 0) + 1;
        try {
          const triviaMayMatch = SyntaxElement.canStartAfterTrivia(text, currentOffset);
          const keywordCandidates = SyntaxElement.keywordCandidates(rule, text, currentOffset, triviaMayMatch, !!ctx.recoveryArmed);
          for (let altIdx = 0; altIdx < rule.value.length; altIdx++) {
            const pattern = rule.value[altIdx];
            if (keywordCandidates && !keywordCandidates.has(altIdx)) {
              localMaxOffset = Math.max(localMaxOffset, currentOffset + 1);
              continue;
            }
            if (!SyntaxElement.canStartPattern(SyntaxElement.getAlternativeFirstInfo(rule, altIdx), text, currentOffset, triviaMayMatch)) {
              localMaxOffset = Math.max(localMaxOffset, currentOffset + 1);
              continue;
            }
            const res = this.parsePattern(pattern, text, currentOffset, memo, rule.id, ctx);
            localMaxOffset = Math.max(localMaxOffset, res.dependencyLimit);
            if (res.success && res.newOffset > currentOffset) {
              matchedBranch = true;
              matchedRes = res.value;
              branchNewOffset = res.newOffset;
              break;
            } else {
              ctx.recoveredErrors.length = beforeLoopErrorsLength;
              if (ctx.activeScopeEnds) {
                ctx.activeScopeEnds.length = baseActiveScopeEndsLength;
              }
            }
          }
        } finally {
          if (ctx) ctx.choiceDepth--;
        }
      } else {
        const res = this.parsePattern(rule.value, text, currentOffset, memo, rule.id, ctx);
        localMaxOffset = Math.max(localMaxOffset, res.dependencyLimit);
        if (res.success && res.newOffset > currentOffset) {
          matchedBranch = true;
          matchedRes = res.value;
          branchNewOffset = res.newOffset;
        } else {
          ctx.recoveredErrors.length = beforeLoopErrorsLength;
        }
      }

      if (!matchedBranch) {
        break;
      }

      iteration++;
      if (matchedRes && (matchedRes.width > 0 || matchedRes.type === 'eof')) {
        matches.push(matchedRes);
      }
      currentOffset = branchNewOffset;
    }

    if (matches.length > 0) {
      const loopWidth = currentOffset - loopStartOffset;
      if (loopWidth > 0) {
        results.push(GreenNode.create('oneOrMore', matches, rule.id, loopWidth));
      }
      return { success: true, newOffset: currentOffset, dependencyLimit: localMaxOffset, hasCommittedUpdate: true };
    } else {
      const expected = Array.isArray(rule.value) 
        ? rule.value.map(p => SyntaxElement.getPatternDescription(p)).join(" or ") 
        : SyntaxElement.getPatternDescription(rule.value);
      return { success: false, newOffset: currentOffset, dependencyLimit: localMaxOffset, error: `Expected at least one occurrence of ${expected}` };
    }
    } finally {
      if (ctx) ctx.forceRecover = prevForceRecover;
    }
  }

  private evaluateExternalRule(
    rule: Rule,
    text: string,
    currentOffset: number,
    ctx: any,
    results: any[]
  ) {
    const scanner = rule.value as ExternalScanner;
    if (!scanner || typeof scanner.scan !== 'function') {
      return { success: false, newOffset: currentOffset, dependencyLimit: currentOffset + 1, error: 'Invalid external scanner' };
    }
    if (!ctx.scannerStates) {
      ctx.scannerStates = new Map<string, any>();
    }
    if (!ctx.scannerStates.has(scanner.name)) {
      ctx.scannerStates.set(scanner.name, scanner.createState());
    }
    const prevState = ctx.scannerStates.get(scanner.name);
    const workingState = scanner.cloneState ? scanner.cloneState(prevState) : prevState;
    const match = scanner.scan(text, currentOffset, workingState);
    if (!match || match.width < 0 || currentOffset + match.width > text.length) {
      return {
        success: false,
        newOffset: currentOffset,
        dependencyLimit: currentOffset + 1,
        error: `Expected ${rule.tokenName ?? scanner.name}`,
      };
    }
    const nextState = match.state !== undefined ? match.state : workingState;
    ctx.scannerStates.set(scanner.name, nextState);
    const end = currentOffset + match.width;
    const slice = text.slice(currentOffset, end);
    const nodeType = match.tokenType ?? rule.tokenName ?? scanner.name;
    results.push(GreenNode.create(nodeType, slice, rule.id, match.width));
    return { success: true, newOffset: end, dependencyLimit: end };
  }

  private evaluateEofRule(
    rule: Rule,
    text: string,
    currentOffset: number,
    results: any[]
  ) {
    if (currentOffset === text.length) {
      results.push(GreenNode.create('eof', null, rule.id, 0));
      return { success: true, newOffset: currentOffset, dependencyLimit: currentOffset + 1 };
    } else {
      return { success: false, newOffset: currentOffset, dependencyLimit: currentOffset + 1, error: "Expected EOF" };
    }
  }

  private evaluateNotRule(
    rule: Rule,
    text: string,
    currentOffset: number,
    memo: Map<string, ParseResult>,
    ctx: any
  ) {
    let scanOffset = currentOffset;
    if (SyntaxElement.defaultLeadingTrivia) {
      const skipRes = this.parsePattern(SyntaxElement.defaultLeadingTrivia, text, scanOffset, memo, rule.id, ctx);
      if (skipRes.success) {
        scanOffset = skipRes.newOffset;
      }
    }
    const isArray = Array.isArray(rule.value);
    if (isArray) {
      let tempOffset = scanOffset;
      let allSuccess = true;
      let dependencyLimit = tempOffset;
      for (const pattern of rule.value) {
        const res = this.parsePattern(pattern, text, tempOffset, memo, rule.id, ctx);
        dependencyLimit = Math.max(dependencyLimit, res.dependencyLimit);
        if (res.success) {
          tempOffset = res.newOffset;
        } else {
          allSuccess = false;
          break;
        }
      }
      if (allSuccess) {
        const desc = rule.value.map((p: any) => SyntaxElement.getPatternDescription(p)).join(' ');
        return { success: false, newOffset: currentOffset, dependencyLimit, error: `Forbidden pattern sequence matched: ${desc}` };
      }
      return { success: true, newOffset: currentOffset, dependencyLimit };
    } else {
      const res = this.parsePattern(rule.value, text, scanOffset, memo, rule.id, ctx);
      if (res.success) {
        return { success: false, newOffset: currentOffset, dependencyLimit: res.dependencyLimit, error: `Forbidden pattern matched: ${SyntaxElement.getPatternDescription(rule.value)}` };
      }
      return { success: true, newOffset: currentOffset, dependencyLimit: res.dependencyLimit };
    }
  }

  private evaluateAssertRule(
    rule: Rule,
    text: string,
    currentOffset: number,
    memo: Map<string, ParseResult>,
    ctx: any
  ) {
    let scanOffset = currentOffset;
    if (SyntaxElement.defaultLeadingTrivia) {
      const skipRes = this.parsePattern(SyntaxElement.defaultLeadingTrivia, text, scanOffset, memo, rule.id, ctx);
      if (skipRes.success) {
        scanOffset = skipRes.newOffset;
      }
    }
    const isArray = Array.isArray(rule.value);
    if (isArray) {
      let tempOffset = scanOffset;
      let allSuccess = true;
      let dependencyLimit = tempOffset;
      for (const pattern of rule.value) {
        const res = this.parsePattern(pattern, text, tempOffset, memo, rule.id, ctx);
        dependencyLimit = Math.max(dependencyLimit, res.dependencyLimit);
        if (res.success) {
          tempOffset = res.newOffset;
        } else {
          allSuccess = false;
          break;
        }
      }
      if (allSuccess) {
        return { success: true, newOffset: currentOffset, dependencyLimit };
      }
      const desc = rule.value.map((p: any) => SyntaxElement.getPatternDescription(p)).join(' ');
      return { success: false, newOffset: currentOffset, dependencyLimit, error: `Assertion sequence failed: expected ${desc}` };
    } else {
      const res = this.parsePattern(rule.value, text, scanOffset, memo, rule.id, ctx);
      if (res.success) {
        return { success: true, newOffset: currentOffset, dependencyLimit: res.dependencyLimit };
      }
      return { success: false, newOffset: currentOffset, dependencyLimit: res.dependencyLimit, error: `Assertion failed: expected ${SyntaxElement.getPatternDescription(rule.value)}` };
    }
  }

  private evaluateSeparatedByRule(
    rule: Rule,
    text: string,
    currentOffset: number,
    memo: Map<string, ParseResult>,
    ctx: any,
    results: any[]
  ) {
    const prevForceRecover = ctx ? ctx.forceRecover : false;
    if (ctx) ctx.forceRecover = false;
    try {
      const { item, separator, allowTrailing, allowLeading } = rule.value;
    const requiredIndices: Set<number> | undefined = rule.requiredIndices;
    const matches = [];
    const matchedIndices = new Set<number>();
    let itemCount = 0;
    const loopStartOffset = currentOffset;
    const initialErrors = ctx ? ctx.recoveredErrors.length : 0;
    let localMaxOffset = currentOffset;

    // Returns the index of the matched alternative, for Required().
    const parsePatternOrArray = (pat: any, offset: number) => {
      const isPatArray = Array.isArray(pat);

      if (isPatArray) {
        for (let i = 0; i < pat.length; i++) {
          const beforeErrLength = ctx.recoveredErrors.length;
          const res = this.parsePattern(pat[i], text, offset, memo, rule.id, ctx);
          localMaxOffset = Math.max(localMaxOffset, res.dependencyLimit);
          if (res.success) {
            return { success: true, res, index: i };
          }
          ctx.recoveredErrors.length = beforeErrLength;
        }
        return { success: false, res: null, index: -1 };
      } else {
        const res = this.parsePattern(pat, text, offset, memo, rule.id, ctx);
        localMaxOffset = Math.max(localMaxOffset, res.dependencyLimit);
        return { success: res.success, res, index: 0 };
      }
    };

    let firstItemMatched = false;

    // Optional leading separator
    if (allowLeading) {
      const beforeLeadSepOffset = currentOffset;
      const beforeLeadSepErrorsLength = ctx.recoveredErrors.length;

      const resSep = parsePatternOrArray(separator, currentOffset);
      if (resSep.success && resSep.res) {
        // Separator matched, now we must match the item
        const resItem = parsePatternOrArray(item, resSep.res.newOffset);
        if (resItem.success && resItem.res) {
          // Both matches succeeded, commit!
          if (resSep.res.value && (resSep.res.value.width > 0 || resSep.res.value.type === 'eof')) {
            matches.push(resSep.res.value);
          }
          if (resItem.res.value && (resItem.res.value.width > 0 || resItem.res.value.type === 'eof')) {
            matches.push(resItem.res.value);
          }
          currentOffset = resItem.res.newOffset;
          matchedIndices.add(resItem.index);
          itemCount++;
          firstItemMatched = true;
        } else {
          // If the item failed after the leading separator, backtrack completely and try parsing item directly
          ctx.recoveredErrors.length = beforeLeadSepErrorsLength;
        }
      }
    }

    if (!firstItemMatched) {
      // Parse first item directly
      const resItem = parsePatternOrArray(item, currentOffset);
      if (!resItem.success || !resItem.res) {
        // Zero-or-more: an empty list is valid (e.g. {} or []).
        ctx.recoveredErrors.length = initialErrors;
        return { success: true, newOffset: currentOffset, dependencyLimit: localMaxOffset };
      }
      matchedIndices.add(resItem.index);
      itemCount++;
      if (resItem.res.value && (resItem.res.value.width > 0 || resItem.res.value.type === 'eof')) {
        matches.push(resItem.res.value);
      }
      currentOffset = resItem.res.newOffset;
    }

    // Loop for (separator item)*
    while (currentOffset < text.length) {
      const beforeSepOffset = currentOffset;
      const beforeSepErrorsLength = ctx.recoveredErrors.length;

      // Parse separator
      const resSep = parsePatternOrArray(separator, currentOffset);
      if (!resSep.success || !resSep.res) {
        ctx.recoveredErrors.length = beforeSepErrorsLength;
        break;
      }
      const beforeItemErrorsLength = ctx.recoveredErrors.length;

      // Parse subsequent item
      const resItem = parsePatternOrArray(item, resSep.res.newOffset);
      if (resItem.success && resItem.res) {
        // Succeeded matching both separator and item!
        if (resSep.res.value && (resSep.res.value.width > 0 || resSep.res.value.type === 'eof')) {
          matches.push(resSep.res.value);
        }
        if (resItem.res.value && (resItem.res.value.width > 0 || resItem.res.value.type === 'eof')) {
          matches.push(resItem.res.value);
        }
        currentOffset = resItem.res.newOffset;
        matchedIndices.add(resItem.index);
        itemCount++;
        // Zero-width items or separators must not loop forever.
        if (currentOffset <= beforeSepOffset) break;
      } else {
        ctx.recoveredErrors.length = beforeItemErrorsLength;
        // Separator matched but subsequent item failed
        if (allowTrailing) {
          // Consume the trailing separator, update offset, and stop
          if (resSep.res.value && (resSep.res.value.width > 0 || resSep.res.value.type === 'eof')) {
            matches.push(resSep.res.value);
          }
          currentOffset = resSep.res.newOffset;
        } else {
          // Backtrack separator parsing and stop
          ctx.recoveredErrors.length = beforeSepErrorsLength;
        }
        break;
      }
    }

    // Required() is only enforced once the list has at least one item.
    if (itemCount > 0 && requiredIndices) {
      for (const reqIdx of requiredIndices) {
        if (!matchedIndices.has(reqIdx)) {
          const alternatives = Array.isArray(item) ? item : [item];
          const reqPattern = alternatives[reqIdx];
          const name = reqPattern instanceof SyntaxElement ? reqPattern.name : String(reqPattern);
          ctx.recoveredErrors.length = initialErrors;
          return {
            success: false,
            newOffset: loopStartOffset,
            dependencyLimit: localMaxOffset,
            error: `Missing required element: ${name}`
          };
        }
      }
    }

    if (matches.length > 0) {
      const loopWidth = currentOffset - loopStartOffset;
      if (loopWidth > 0) {
        results.push(GreenNode.create('zeroOrMore', matches, rule.id, loopWidth));
      }
    }
    return { success: true, newOffset: currentOffset, dependencyLimit: localMaxOffset };
    } finally {
      if (ctx) ctx.forceRecover = prevForceRecover;
    }
  }

  private collectFollowRules(failedRule: Rule, ctx: any): Rule[] {
    if (!failedRule.followRulesByStack) {
      failedRule.followRulesByStack = new Map<string, Rule[]>();
    }
    const stackKey = ctx && ctx.activeRuleStack && ctx.activeRuleStack.length > 0 ? ctx.activeRuleStack.join(',') : '';
    let followRules = failedRule.followRulesByStack.get(stackKey);
    if (followRules) {
      return followRules;
    }

    followRules = [];
    const addedRuleIds = new Set<number>();

    const addRule = (r: Rule) => {
      if (!r || addedRuleIds.has(r.id)) return;
      addedRuleIds.add(r.id);
      followRules!.push(r);
    };

    // 1. Get subsequent rules of the current element
    if (failedRule.nextSiblingRules) {
      for (const r of failedRule.nextSiblingRules) {
        addRule(r);
      }
    } else {
      const currentElement = this;
      const k = currentElement.rules.findIndex(r => r.id === failedRule.id);
      if (k !== -1) {
        for (let j = k + 1; j < currentElement.rules.length; j++) {
          addRule(currentElement.rules[j]);
        }
      }
    }

    // 2. Look up the active parent rules stack
    const stack = ctx.activeRuleStack || [];
    for (let i = stack.length - 1; i >= 0; i--) {
      const ruleId = stack[i];
      const r = SyntaxElement.ruleRegistry.get(ruleId);
      if (r) {
        if (RuleHelper.isLoop(r)) {
          addRule(r);
        }
        if (r.nextSiblingRules) {
          for (const sib of r.nextSiblingRules) {
            addRule(sib);
          }
        } else if (r.parentElement) {
          const parentEl = r.parentElement;
          const pIdx = parentEl.rules.findIndex(x => x.id === r.id);
          if (pIdx !== -1) {
            for (let j = pIdx + 1; j < parentEl.rules.length; j++) {
              addRule(parentEl.rules[j]);
            }
          }
        }
      }
    }

    failedRule.followRulesByStack.set(stackKey, followRules);
    return followRules;
  }

  private evaluateRuleSpeculative(
    rule: Rule,
    text: string,
    offset: number,
    memo: Map<string, ParseResult>,
    ctx: any
  ): { success: boolean; newOffset: number; dependencyLimit: number } {
    const dummyResults: any[] = [];
    let res: any;
    switch (rule.type) {
      case 'element':
      case 'literal':
      case 'caseInsensitiveLiteral':
      case 'regex':
        res = this.evaluatePatternRule(rule, text, offset, memo, ctx, dummyResults);
        break;
      case 'literalMatch':
        res = this.evaluateLiteralMatchRule(rule, text, offset, memo, ctx, dummyResults);
        break;
      case 'caseInsensitiveLiteralMatch':
        res = this.evaluateCaseInsensitiveLiteralMatchRule(rule, text, offset, memo, ctx, dummyResults);
        break;
      case 'choice':
        res = this.evaluateChoiceRule(rule, text, offset, memo, ctx, dummyResults);
        break;
      case 'optional':
      case 'leadingTrivia':
      case 'trailingTrivia':
        res = this.evaluateOptionalRule(rule, text, offset, memo, ctx, dummyResults);
        break;
      case 'zeroOrMore':
        res = this.evaluateZeroOrMoreRule(rule, text, offset, memo, ctx, dummyResults);
        break;
      case 'oneOrMore':
        res = this.evaluateOneOrMoreRule(rule, text, offset, memo, ctx, dummyResults);
        break;
      case 'separatedBy':
        res = this.evaluateSeparatedByRule(rule, text, offset, memo, ctx, dummyResults);
        break;
      case 'eof':
        res = this.evaluateEofRule(rule, text, offset, dummyResults);
        break;
      case 'external':
        res = this.evaluateExternalRule(rule, text, offset, ctx, dummyResults);
        break;
      default:
        res = { success: false, newOffset: offset, dependencyLimit: offset + 1 };
        break;
    }
    return {
      success: !!res.success,
      newOffset: res.newOffset !== undefined ? res.newOffset : offset,
      dependencyLimit: res.dependencyLimit !== undefined ? res.dependencyLimit : offset
    };
  }

  private attemptRecovery(
    text: string,
    offset: number,
    failedRule: Rule,
    memo: Map<string, ParseResult>,
    ctx: any
  ): { newOffset: number; matchedRule: Rule; dependencyLimit: number; expectedRules: any[] } | null {
    const candidates = this.collectFollowRules(failedRule, ctx);
    // Trivia is excluded from both the scan and the reported payload: it is not
    // something the user can meaningfully "expect" at an error, and the generated
    // C# next-sibling table excludes it too (see CODEGEN-GUIDE.md).
    const filteredCandidates = [failedRule, ...candidates]
      .filter(r => r.type !== 'leadingTrivia' && r.type !== 'trailingTrivia');
    if (filteredCandidates.length === 0) return null;

    const expectedRules = this.recordRulesExpectations(offset, filteredCandidates, ctx);

    const speculativeCtx = {
      ...ctx,
      recoveredErrors: [],
      isRecoveringSkip: true,
      forceRecover: false
    };

    // Shared across all recovery attempts of one parse: a speculative result
    // depends only on (rule, offset, text) under the skip context, so a later
    // attempt reuses what earlier scans already explored instead of redoing it.
    const recoveryMemo: Map<string, ParseResult> =
      ctx.recoveryMemo ?? (ctx.recoveryMemo = new Map<string, ParseResult>());

    // Precompute first-sets once per recovery call (not per scanned character)
    // and skip EOF inside the body loop (it can only match at text.length).
    const scanCandidates: Array<{ rule: Rule; first: FirstInfo }> = [];
    for (const fRule of filteredCandidates) {
      if (fRule.type === 'eof') continue;
      const cachedFirst = (fRule as any).cachedRecoveryFirst;
      const first: FirstInfo = cachedFirst && cachedFirst.version === SyntaxElement.grammarVersion
        ? cachedFirst.info
        : ((fRule as any).cachedRecoveryFirst = { version: SyntaxElement.grammarVersion, info: SyntaxElement.computeRuleFirstInfo(fRule, new Set()) }).info;
      scanCandidates.push({ rule: fRule, first });
    }

    let maxScanDep = offset;
    let i = offset;
    while (i < text.length) {
      const triviaMayMatch = SyntaxElement.canStartAfterTrivia(text, i);
      for (let c = 0; c < scanCandidates.length; c++) {
        const { rule: fRule, first } = scanCandidates[c];
        // Skip candidates that provably cannot start here (first-set pruning):
        // a zero-width match is useless to recovery anyway, so even a nullable
        // candidate is skipped when no alternative can consume a character.
        if (!first.unknown && SyntaxElement.firstMatches(first, text, i) === false && !triviaMayMatch) continue;

        const res = this.evaluateRuleSpeculative(fRule, text, i, recoveryMemo, speculativeCtx);
        if (res.dependencyLimit > maxScanDep) maxScanDep = res.dependencyLimit;
        if (res.success && res.newOffset > i) {
          return {
            newOffset: i,
            matchedRule: fRule,
            dependencyLimit: Math.max(maxScanDep, res.dependencyLimit),
            expectedRules
          };
        }
      }

      i++;
    }

    // Also check EOF if it's in the candidates
    const eofRule = filteredCandidates.find(r => r.type === 'eof');
    if (eofRule) {
      return {
        newOffset: text.length,
        matchedRule: eofRule,
        dependencyLimit: text.length,
        expectedRules
      };
    }

    return null;
  }

  private recordRulesExpectations(
    offset: number,
    rules: Rule[],
    context?: any,
    errorMsg?: string
  ): any[] {
    if (!context) return [];
    if (!context.expectedRulesByOffset) {
      context.expectedRulesByOffset = {};
    }
    if (!context.expectedRulesByOffset[offset]) {
      context.expectedRulesByOffset[offset] = [];
    }

    const getEntries = (r: Rule): any[] => {
      if (!r) return [];
      let templates = r.cachedExpectations;
      if (!templates) {
        const elName = r.parentElement ? r.parentElement.name : this.name;
        if (r.type === 'choice' && Array.isArray(r.value)) {
          templates = r.value.map(pat => ({
            ruleId: r.id,
            ruleType: r.type,
            pattern: pat,
            description: SyntaxElement.getPatternDescription(pat),
            elementName: elName
          }));
        } else if (r.type === 'separatedBy' && r.value) {
          const entries: any[] = [];
          if (r.value.item) {
            entries.push({
              ruleId: r.id,
              ruleType: r.type,
              pattern: r.value.item,
              description: SyntaxElement.getPatternDescription(r.value.item),
              elementName: elName
            });
          }
          if (r.value.separator) {
            entries.push({
              ruleId: r.id,
              ruleType: r.type,
              pattern: r.value.separator,
              description: SyntaxElement.getPatternDescription(r.value.separator),
              elementName: elName
            });
          }
          templates = entries;
        } else {
          templates = [{
            ruleId: r.id,
            ruleType: r.type,
            pattern: r.value,
            description: SyntaxElement.getPatternDescription(r.value),
            elementName: elName
          }];
        }
        r.cachedExpectations = templates;
      }
      return templates.map(t => ({ ...t, offset }));
    };

    if (!context._seenRuleKeysByOffset) {
      context._seenRuleKeysByOffset = {};
    }
    if (!context._seenRuleKeysByOffset[offset]) {
      context._seenRuleKeysByOffset[offset] = new Set<string>();
    }
    const seenAtOffset: Set<string> = context._seenRuleKeysByOffset[offset];

    const newEntries: any[] = [];
    for (const r of rules) {
      newEntries.push(...getEntries(r));
    }

    for (const entry of newEntries) {
      const key = `${entry.ruleId}|${entry.description}|${entry.elementName}`;
      if (!seenAtOffset.has(key)) {
        seenAtOffset.add(key);
        context.expectedRulesByOffset[offset].push(entry);
      }
    }

    const firstRule = rules[0];
    const finalMessage = (firstRule && firstRule.customErrorMessage) || errorMsg || "Match failed";
    if (!context.expectedRules) {
      context.expectedRules = [];
    }
    if (!context.expectedPaths) {
      context.expectedPaths = [];
    }
    if (!context._seenExpectedRuleKeys) {
      context._seenExpectedRuleKeys = new Set<string>();
    }

    if (offset > context.maxOffset) {
      context.maxOffset = offset;
      context.expectedPaths = [finalMessage];
      context.expectedRules = [...context.expectedRulesByOffset[offset]];
      context._seenExpectedRuleKeys.clear();
      for (const e of context.expectedRules) {
        context._seenExpectedRuleKeys.add(`${e.ruleId}|${e.description}|${e.elementName}|${e.offset}`);
      }
    } else if (offset === context.maxOffset) {
      if (!context.expectedPaths.includes(finalMessage)) {
        context.expectedPaths.push(finalMessage);
      }
      for (const entry of newEntries) {
        const key = `${entry.ruleId}|${entry.description}|${entry.elementName}|${entry.offset}`;
        if (!context._seenExpectedRuleKeys.has(key)) {
          context._seenExpectedRuleKeys.add(key);
          context.expectedRules.push(entry);
        }
      }
    }

    return context.expectedRulesByOffset[offset];
  }

  private recordExpectations(
    offset: number, 
    ruleId: number, 
    context?: any,
    errorMsg?: string
  ): void {
    if (!context) return;
    const rule = SyntaxElement.ruleRegistry.get(ruleId);
    if (!rule) return;
    this.recordRulesExpectations(offset, [rule], context, errorMsg);
  }

  private fail(
    message: string, 
    offset: number, 
    ruleId: number, 
    context?: any
  ): ParseResult {
    const rule = SyntaxElement.ruleRegistry.get(ruleId);
    const finalMessage = (rule && rule.customErrorMessage) ? rule.customErrorMessage : message;

    const error = {
      ast: null,
      newOffset: offset,
      error: finalMessage,
      ruleId,
      dependencyLimit: offset + 1
    };

    if (context) {
      this.recordExpectations(offset, ruleId, context, finalMessage);
      context.maxError = error;
    }

    return error;
  }

}

let _installed = false;
let _parseEntry: any = null;

/**
 * Installs the PEG runtime methods onto SyntaxElement.prototype.
 * Called once by syntax-element.ts after the class definition to avoid
 * circular-import initialization order (TDZ) issues.
 */
export function installPegRuntime(ctor: typeof SyntaxElement): void {
  if (_installed) return;
  _installed = true;
  const pegProto = PegRuntime.prototype as any;
  const targetProto = ctor.prototype as any;
  _parseEntry = pegProto.parse;
  for (const key of Object.getOwnPropertyNames(pegProto)) {
    if (key === 'constructor' || key === 'parse' || key === 'parseEntry') continue;
    targetProto[key] = pegProto[key];
  }
}

/** Parses `text` starting at `offset` using the PEG engine. */
export function parsePeg(
  element: SyntaxElement,
  text: string,
  offset: number = 0,
  memo: Map<string, ParseResult> = new Map(),
  context?: any
): ParseResult | null {
  if (!_installed) installPegRuntime(SyntaxElement);
  return _parseEntry.call(element, text, offset, memo, context);
}

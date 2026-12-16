import { ParseResult, ParseError, RedNode, GreenNode } from './syntax-element';
import { findDiff } from './utils';
import { SyntaxElement } from './syntax-element';

export enum IncrementalMode {
  None = 0,
  PackratMemo = 1,
  Convergence = 2,
  Both = 3
}

/** Events emitted during an IncrementalParser.parse call (observability only). */
export type IncrementalParseEvent =
  | { type: 'first-parse'; textLength: number }
  | { type: 'invalidated'; start: number; end: number; discardedNodes: number }
  | { type: 'converged'; element: string; start: number; end: number }
  | { type: 'fallback'; reason: 'no-candidate' | 'candidate-failed' | 'previous-parse-incomplete' };

/** Summary of the last parse call. Always populated; cheap to read. */
export interface IncrementalParseStats {
  mode: IncrementalMode;
  /** The edit was resolved by splicing one re-parsed node into the old tree. */
  converged: boolean;
  /** Why the parser fell back to a full parse (null when it converged). */
  fallbackReason: 'no-candidate' | 'candidate-failed' | 'previous-parse-incomplete' | null;
  /** The convergence candidate that was attempted, if any. */
  candidate: { element: string; start: number; end: number } | null;
  /** Memo nodes invalidated by the edit(s) in this call. */
  discardedNodes: number;
  cacheHits: number;
  cacheMisses: number;
  memoSize: number;
  durationMs: number;
}

export class ParserOptions {
  public mode: IncrementalMode;
  /**
   * Optional observer for incremental events (perf panel, tests, debugging).
   * Exceptions thrown by the observer are swallowed: it must never affect
   * parsing.
   */
  public onParseEvent?: (event: IncrementalParseEvent) => void;

  constructor(mode: IncrementalMode = IncrementalMode.Both) {
    this.mode = mode;
  }
}

export interface CSTNode {
  ruleId: number;
  start: number;
  end: number;
  dependencyLimit: number;
  result: ParseResult;
}

export class SpatialCSTIndex extends Map<string, ParseResult> {
  private nodesByOffset = new Map<number, Map<number, CSTNode>>();
  private totalNodes = 0;

  public lastInvalidatedStart = Infinity;
  public lastInvalidatedEnd = -1;
  public lastDiscardedNodes: CSTNode[] = [];

  tryGet(ruleId: number, offset: number): ParseResult | undefined {
    return this.nodesByOffset.get(offset)?.get(ruleId)?.result;
  }

  trySet(ruleId: number, offset: number, value: ParseResult): void {
    const dependencyLimit = value.dependencyLimit !== undefined ? value.dependencyLimit : value.newOffset;
    const cstNode: CSTNode = {
      ruleId,
      start: offset,
      end: value.newOffset,
      dependencyLimit,
      result: value
    };

    let ruleMap = this.nodesByOffset.get(offset);
    if (!ruleMap) {
      ruleMap = new Map<number, CSTNode>();
      this.nodesByOffset.set(offset, ruleMap);
    }
    if (!ruleMap.has(ruleId)) {
      this.totalNodes++;
    }
    ruleMap.set(ruleId, cstNode);
  }

  override has(key: string): boolean {
    const dashIndex = key.lastIndexOf('-');
    if (dashIndex === -1) return false;
    const ruleId = parseInt(key.substring(0, dashIndex), 10);
    const offset = parseInt(key.substring(dashIndex + 1), 10);
    return this.nodesByOffset.get(offset)?.has(ruleId) ?? false;
  }

  override get(key: string): ParseResult | undefined {
    const dashIndex = key.lastIndexOf('-');
    if (dashIndex === -1) return undefined;
    const ruleId = parseInt(key.substring(0, dashIndex), 10);
    const offset = parseInt(key.substring(dashIndex + 1), 10);
    return this.nodesByOffset.get(offset)?.get(ruleId)?.result;
  }

  override set(key: string, value: ParseResult): this {
    const dashIndex = key.lastIndexOf('-');
    if (dashIndex === -1) return this;
    const ruleId = parseInt(key.substring(0, dashIndex), 10);
    const offset = parseInt(key.substring(dashIndex + 1), 10);

    const dependencyLimit = value.dependencyLimit !== undefined ? value.dependencyLimit : value.newOffset;
    const cstNode: CSTNode = {
      ruleId,
      start: offset,
      end: value.newOffset,
      dependencyLimit,
      result: value
    };

    let ruleMap = this.nodesByOffset.get(offset);
    if (!ruleMap) {
      ruleMap = new Map<number, CSTNode>();
      this.nodesByOffset.set(offset, ruleMap);
    }
    if (!ruleMap.has(ruleId)) {
      this.totalNodes++;
    }
    ruleMap.set(ruleId, cstNode);
    return this;
  }

  override clear(): void {
    this.nodesByOffset.clear();
    this.totalNodes = 0;
    this.lastInvalidatedStart = Infinity;
    this.lastInvalidatedEnd = -1;
    this.lastDiscardedNodes = [];
  }

  evictTainted(): void {
    const nextNodesByOffset = new Map<number, Map<number, CSTNode>>();
    let nextTotalNodes = 0;

    for (const [startOffset, ruleMap] of this.nodesByOffset.entries()) {
      for (const [ruleId, node] of ruleMap.entries()) {
        const res = node.result;
        if (res.error || (res.recoveredErrors && res.recoveredErrors.length > 0)) {
          continue;
        }
        let nextRuleMap = nextNodesByOffset.get(startOffset);
        if (!nextRuleMap) {
          nextRuleMap = new Map<number, CSTNode>();
          nextNodesByOffset.set(startOffset, nextRuleMap);
        }
        nextRuleMap.set(ruleId, node);
        nextTotalNodes++;
      }
    }

    this.nodesByOffset = nextNodesByOffset;
    this.totalNodes = nextTotalNodes;
  }

  override get size(): number {
    return this.totalNodes;
  }

  override *entries(): IterableIterator<[string, ParseResult]> {
    for (const [startOffset, ruleMap] of this.nodesByOffset.entries()) {
      for (const [ruleId, node] of ruleMap.entries()) {
        yield [`${ruleId}-${startOffset}`, node.result];
      }
    }
  }

  override *keys(): IterableIterator<string> {
    for (const [startOffset, ruleMap] of this.nodesByOffset.entries()) {
      for (const ruleId of ruleMap.keys()) {
        yield `${ruleId}-${startOffset}`;
      }
    }
  }

  override *values(): IterableIterator<ParseResult> {
    for (const ruleMap of this.nodesByOffset.values()) {
      for (const node of ruleMap.values()) {
        yield node.result;
      }
    }
  }

  override [Symbol.iterator](): IterableIterator<[string, ParseResult]> {
    return this.entries();
  }

  applyEdit(editOffset: number, removedLength: number, delta: number) {
    const nextNodesByOffset = new Map<number, Map<number, CSTNode>>();
    let nextTotalNodes = 0;

    let minInvalidStart = Infinity;
    let maxInvalidEnd = -1;
    const discarded: CSTNode[] = [];

    for (const [startOffset, ruleMap] of this.nodesByOffset.entries()) {
      for (const [ruleId, node] of ruleMap.entries()) {
        const dependencyLimit = node.dependencyLimit;

        // Scenario 1: Parse started before the edit point
        if (node.start < editOffset) {
          if (dependencyLimit >= editOffset) {
            if (node.start < minInvalidStart) minInvalidStart = node.start;
            if (node.end > maxInvalidEnd) maxInvalidEnd = node.end;
            discarded.push(node);
            continue; // Overlaps with edit, discard
          }
          let nextRuleMap = nextNodesByOffset.get(node.start);
          if (!nextRuleMap) {
            nextRuleMap = new Map<number, CSTNode>();
            nextNodesByOffset.set(node.start, nextRuleMap);
          }
          nextRuleMap.set(ruleId, node);
          nextTotalNodes++;
        }
        // Scenario 2: Parse started inside the edited/deleted range
        else if (node.start >= editOffset && node.start < editOffset + removedLength) {
          if (node.start < minInvalidStart) minInvalidStart = node.start;
          if (node.end > maxInvalidEnd) maxInvalidEnd = node.end;
          discarded.push(node);
          continue; // Discard completely
        }
        // Scenario 3: Parse started after the edited/deleted range
        else {
          const newStart = node.start + delta;
          const newEnd = node.end + delta;
          const newDependencyLimit = node.dependencyLimit + delta;

          // Eagerly shift the offsets in result, AST and errors
          const shiftedResult: ParseResult = {
            ...node.result,
            newOffset: node.result.newOffset + delta,
            dependencyLimit: newDependencyLimit,
            astDelta: 0,
            ast: node.result.ast // Red-Green trees do not require shifting immutable AST nodes
          };

          if (node.result.recoveredErrors) {
            shiftedResult.recoveredErrors = node.result.recoveredErrors.map(err => ({
              ...err,
              offset: err.offset + delta,
              recoveredOffset: typeof err.recoveredOffset === 'number' ? err.recoveredOffset + delta : undefined
            }));
          }

          const shiftedNode: CSTNode = {
            ruleId,
            start: newStart,
            end: newEnd,
            dependencyLimit: newDependencyLimit,
            result: shiftedResult
          };

          let nextRuleMap = nextNodesByOffset.get(newStart);
          if (!nextRuleMap) {
            nextRuleMap = new Map<number, CSTNode>();
            nextNodesByOffset.set(newStart, nextRuleMap);
          }
          nextRuleMap.set(ruleId, shiftedNode);
          nextTotalNodes++;
        }
      }
    }

    this.nodesByOffset = nextNodesByOffset;
    this.totalNodes = nextTotalNodes;
    this.lastInvalidatedStart = minInvalidStart;
    this.lastInvalidatedEnd = maxInvalidEnd;
    this.lastDiscardedNodes = discarded;
  }
}

function getElementById(id: number): SyntaxElement | undefined {
  for (const el of SyntaxElement.registry.values()) {
    if (el.id === id) {
      return el;
    }
  }
  return undefined;
}

function getElementByName(name: string): SyntaxElement | undefined {
  for (const el of SyntaxElement.registry.values()) {
    if (el.name === name) {
      return el;
    }
  }
  return undefined;
}

/**
 * Walks the parse tree along the path containing the edited span and returns the
 * deepest node that maps to a registered SyntaxElement and fully contains that
 * span, so it can be re-parsed.
 */
function findTreeCandidate(root: GreenNode, editStart: number, editEnd: number): { element: SyntaxElement; start: number; end: number } | null {
  const path: { node: GreenNode; start: number }[] = [];
  let current: GreenNode | null = root;
  let currentOffset = 0;

  while (current && editStart >= currentOffset && editStart <= currentOffset + current.width) {
    path.push({ node: current, start: currentOffset });
    let next: GreenNode | null = null;
    let nextOffset = currentOffset;
    const value = current.value;
    if (Array.isArray(value)) {
      let childOffset = currentOffset;
      for (const child of value) {
        if (child instanceof GreenNode) {
          if (editStart >= childOffset && editStart <= childOffset + child.width) {
            next = child;
            nextOffset = childOffset;
            break;
          }
          childOffset += child.width;
        }
      }
    } else if (value instanceof GreenNode) {
      next = value;
    }
    current = next;
    currentOffset = nextOffset;
  }

  for (let i = path.length - 1; i >= 0; i--) {
    const { node, start } = path[i];
    // Zero-width nodes (e.g. trivia) are ambiguous targets for replacement, so
    // require a non-empty span and let the enclosing element be re-parsed instead.
    if (node.width <= 0) continue;
    // The node must fully contain the edited span, or the untouched suffix
    // would start inside changed text.
    if (start > editStart || start + node.width < editEnd) continue;
    // GreenNode's cache key omits ruleId, so node.ruleId may belong to a structurally
    // identical node created earlier; the node type is the element's stable name.
    const element = getElementByName(node.type);
    if (element) {
      return { element, start, end: start + node.width };
    }
  }
  return null;
}

function replaceInGreenTree(
  node: GreenNode,
  currentOffset: number,
  targetStart: number,
  targetWidth: number,
  replacement: GreenNode | null,
  candidateElement: SyntaxElement
): { node: GreenNode | null; matched: boolean; widthDelta: number } {
  // GreenNode's cache key omits ruleId, so node.ruleId may belong to a structurally
  // identical node created earlier; the node type (element name) is the stable identity.
  const isMatch = currentOffset === targetStart &&
                  node.width === targetWidth &&
                  node.type === candidateElement.name;

  if (isMatch) {
    const replacementWidth = replacement ? replacement.width : 0;
    return { node: replacement, matched: true, widthDelta: replacementWidth - node.width };
  }

  // If the target is completely outside this node's span, skip
  if (targetStart >= currentOffset + node.width || targetStart < currentOffset) {
    return { node, matched: false, widthDelta: 0 };
  }

  const value = node.value;
  if (Array.isArray(value)) {
    let childOffset = currentOffset;
    const newChildren: any[] = [];
    let matchedAny = false;
    let accumulatedDelta = 0;

    for (const child of value) {
      if (child instanceof GreenNode) {
        const res = replaceInGreenTree(child, childOffset, targetStart, targetWidth, replacement, candidateElement);
        if (res.node !== null) {
          newChildren.push(res.node);
        }
        if (res.matched) {
          matchedAny = true;
          accumulatedDelta += res.widthDelta;
        }
        childOffset += child.width;
      } else {
        newChildren.push(child);
      }
    }

    if (matchedAny) {
      const newNode = GreenNode.create(node.type, newChildren, node.ruleId, node.width + accumulatedDelta);
      return { node: newNode, matched: true, widthDelta: accumulatedDelta };
    }
  } else if (value instanceof GreenNode) {
    const res = replaceInGreenTree(value, currentOffset, targetStart, targetWidth, replacement, candidateElement);
    if (res.matched) {
      const newNode = res.node ? GreenNode.create(node.type, res.node, node.ruleId, node.width + res.widthDelta) : null;
      return { node: newNode, matched: true, widthDelta: res.widthDelta };
    }
  }

  return { node, matched: false, widthDelta: 0 };
}

class TransactionalMemo extends Map<string, ParseResult> {
  private localMap = new Map<string, ParseResult>();
  constructor(private parent: SpatialCSTIndex) {
    super();
  }
  tryGet(ruleId: number, offset: number): ParseResult | undefined {
    const key = `${ruleId}-${offset}`;
    if (this.localMap.has(key)) return this.localMap.get(key);
    return this.parent.tryGet(ruleId, offset);
  }
  trySet(ruleId: number, offset: number, value: ParseResult): void {
    this.localMap.set(`${ruleId}-${offset}`, value);
  }
  get(key: string): ParseResult | undefined {
    if (this.localMap.has(key)) return this.localMap.get(key);
    return this.parent.get(key);
  }
  set(key: string, value: ParseResult): this {
    this.localMap.set(key, value);
    return this;
  }
  has(key: string): boolean {
    return this.localMap.has(key) || this.parent.has(key);
  }
  commit() {
    for (const [key, value] of this.localMap.entries()) {
      this.parent.set(key, value);
      const parts = key.split('-');
      if (parts.length === 2) {
        this.parent.trySet(parseInt(parts[0]), parseInt(parts[1]), value);
      }
    }
  }
}

export class IncrementalParser {
  private lastText: string = "";
  private memo: SpatialCSTIndex = new SpatialCSTIndex();
  private lastResult: ParseResult | null = null;
  private lastContext: any = null;
  // Offset where the last parse stopped failing, or -1 after a clean parse.
  // Entries at or after it were explored against broken text.
  private failedParseEnd: number = -1;
  /** Summary of the last parse call (see IncrementalParseStats). */
  public lastStats: IncrementalParseStats = IncrementalParser.emptyStats(IncrementalMode.Both);
  public options: ParserOptions;

  constructor(options: ParserOptions = new ParserOptions(IncrementalMode.Both)) {
    this.options = options;
  }

  private static emptyStats(mode: IncrementalMode): IncrementalParseStats {
    return {
      mode, converged: false, fallbackReason: null, candidate: null,
      discardedNodes: 0, cacheHits: 0, cacheMisses: 0, memoSize: 0, durationMs: 0,
    };
  }

  getMemoTable(): SpatialCSTIndex {
    return this.memo;
  }

  get lastParseConverged(): boolean {
    return this.lastStats.converged;
  }

  private emit(event: IncrementalParseEvent) {
    try {
      this.options.onParseEvent?.(event);
    } catch {
      // Observers must never break parsing.
    }
  }

  private finishStats(ctx: any, started: number) {
    this.lastStats.cacheHits = ctx?.cacheHits ?? 0;
    this.lastStats.cacheMisses = ctx?.cacheMisses ?? 0;
    this.lastStats.memoSize = this.memo.size;
    this.lastStats.durationMs = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - started;
  }

  clear() {
    this.lastText = "";
    this.memo.clear();
    this.lastResult = null;
    this.lastContext = null;
    this.failedParseEnd = -1;
    this.lastStats = IncrementalParser.emptyStats(this.options.mode);
  }

  parse(
    root: SyntaxElement,
    newText: string,
    context?: {
      maxOffset: number;
      maxError: ParseResult | null;
      expectedPaths: string[];
      recoveredErrors: ParseError[];
      cacheHits?: number;
      cacheMisses?: number;
    },
    edits?: { editOffset: number; removedLength: number; insertedText: string }[]
  ): ParseResult {
    const ctx: any = context || {
      maxOffset: -1,
      maxError: null,
      expectedPaths: [],
      recoveredErrors: [],
      cacheHits: 0,
      cacheMisses: 0
    };
    if (!ctx.rootElement) {
      ctx.rootElement = root;
    }
    const started = typeof performance !== 'undefined' ? performance.now() : Date.now();
    this.lastStats = IncrementalParser.emptyStats(this.options.mode);

    // Baseline Mode (None): Perform standard full top-down parse without persistent/backtracking memo cache
    if (this.options.mode === IncrementalMode.None) {
      const freshMemo = new Map<string, ParseResult>();
      const res = root.parse(newText, 0, freshMemo, ctx);
      this.lastText = newText;
      this.lastResult = res || { ast: null, newOffset: 0, error: "Parsing failed", dependencyLimit: 0 };
      this.lastContext = ctx;
      this.finishStats(ctx, started);
      return this.lastResult.ast ? ({ ...this.lastResult, ast: new RedNode(this.lastResult.ast, null, 0) } as any) : this.lastResult;
    }

    if (this.lastText === "") {
      // First parse: build full memo
      ctx.cacheHits = 0;
      ctx.cacheMisses = 0;
      this.emit({ type: 'first-parse', textLength: newText.length });
      
      const res = root.parse(newText, 0, this.memo, ctx);
      this.lastText = newText;
      this.lastResult = res || { ast: null, newOffset: 0, error: "Parsing failed", dependencyLimit: 0 };
      this.lastContext = ctx;

      if (!res || res.error || !res.ast || res.newOffset < newText.length || (res.recoveredErrors && res.recoveredErrors.length > 0)) {
        this.failedParseEnd = this.lastResult.newOffset;
      } else {
        this.failedParseEnd = -1;
      }
      
      const finalResult = this.lastResult.ast ? ({ ...this.lastResult, ast: new RedNode(this.lastResult.ast, null, 0) } as any) : this.lastResult;
      
      // Clear memo if in non-persistent mode
      if (this.options.mode === IncrementalMode.Convergence) {
        this.memo.clear();
      }

      this.finishStats(ctx, started);
      return finalResult;
    }

    // Accumulate invalidation across all edits for the stats/event.
    let invalidStart = Infinity;
    let invalidEnd = -1;
    let discarded = 0;
    const recordInvalidation = () => {
      discarded += this.memo.lastDiscardedNodes.length;
      invalidStart = Math.min(invalidStart, this.memo.lastInvalidatedStart);
      invalidEnd = Math.max(invalidEnd, this.memo.lastInvalidatedEnd);
    };

    if (edits && edits.length > 0) {
      // Eagerly apply the precise event-driven edits
      for (const edit of edits) {
        const delta = edit.insertedText.length - edit.removedLength;
        this.memo.applyEdit(edit.editOffset, edit.removedLength, delta);
        recordInvalidation();
      }
    } else {
      // Fallback: calculate the diff
      const { editOffset, removedLength, insertedText } = findDiff(this.lastText, newText);
      const delta = insertedText.length - removedLength;

      // Shift/invalidate the spatial CST index
      if (removedLength > 0 || insertedText.length > 0) {
        this.memo.applyEdit(editOffset, removedLength, delta);
        recordInvalidation();
      }
    }
    this.lastStats.discardedNodes = discarded;
    if (discarded > 0) {
      this.emit({ type: 'invalidated', start: invalidStart, end: invalidEnd, discardedNodes: discarded });
    }

    // Entries in the failed tail (or produced via recovery/failure) can under-report
    // dependencyLimit or encode context-dependent truncation, and survive edits that
    // do not overlap them. An edit at or before the failure point can repair that
    // tail, so evict only tainted (error/recovered) memo entries while preserving valid
    // prefix nodes; an edit after it cannot affect the failure, so everything stays cached.
    if (this.failedParseEnd >= 0) {
      const editStart = edits && edits.length > 0
        ? Math.min(...edits.map(e => e.editOffset))
        : findDiff(this.lastText, newText).editOffset;
      if (editStart <= this.failedParseEnd) {
        this.memo.evictTainted();
      }
    }

    // --- INCREMENTAL PARSE BY CONVERGENCE ---
    // Only perform convergence check in Convergence or Both modes
    const performConvergenceCheck = this.options.mode === IncrementalMode.Convergence || this.options.mode === IncrementalMode.Both;
    // Only converge from a complete, error-free previous parse: a partial or
    // recovered error tree has no trustworthy suffix to keep (e.g., error_nodes
    // embed lookahead snippets from following siblings).
    const lastParseComplete = !!this.lastResult &&
      !this.lastResult.error &&
      (!this.lastResult.recoveredErrors || this.lastResult.recoveredErrors.length === 0) &&
      this.lastResult.newOffset === this.lastText.length;
    if (performConvergenceCheck && lastParseComplete && this.lastResult && this.lastResult.ast) {
      // Span of the changed text. A patch is only sound when the re-parsed node
      // fully contains it: otherwise the untouched suffix starts inside (or right
      // at) changed text and its old tree cannot be trusted.
      let editStart = 0;
      let editEnd = 0;
      let delta = 0;
      if (edits && edits.length > 0) {
        editStart = Math.min(...edits.map(e => e.editOffset));
        editEnd = Math.max(...edits.map(e => e.editOffset + e.removedLength));
        delta = edits.reduce((acc, e) => acc + e.insertedText.length - e.removedLength, 0);
      } else {
        const diff = findDiff(this.lastText, newText);
        editStart = diff.editOffset;
        editEnd = diff.editOffset + diff.removedLength;
        delta = diff.insertedText.length - diff.removedLength;
      }

      // Both keeps the memo across edits, so the invalidated nodes are known there.
      // Convergence clears its memo after every parse, so it derives the candidate
      // from the previous parse tree instead.
      let candidate: { element: SyntaxElement; start: number; end: number } | null = null;
      if (this.options.mode === IncrementalMode.Both) {
        const candidates = this.memo.lastDiscardedNodes.filter(node => {
          // Zero-width nodes are ambiguous replacement targets.
          if (node.start === node.end) return false;
          const el = getElementById(node.ruleId);
          if (!el) return false;
          return node.start <= editStart && node.end >= editEnd;
        });

        // Sort candidates: deepest first (smallest width)
        candidates.sort((a, b) => (a.end - a.start) - (b.end - b.start));

        // Only the deepest (smallest) candidate is worth re-parsing: if it does not
        // converge, every larger candidate re-parses the same region with the same
        // failure, which costs more than the fallback full parse below.
        const candidateNode = candidates[0];
        if (candidateNode) {
          candidate = { element: getElementById(candidateNode.ruleId)!, start: candidateNode.start, end: candidateNode.end };
        }
      } else {
        const oldRoot = (this.lastResult.ast as any).green || this.lastResult.ast;
        candidate = findTreeCandidate(oldRoot, editStart, editEnd);
      }

      if (candidate) {
        const { element: candidateElement, start: candidateStart, end: candidateEnd } = candidate;
        this.lastStats.candidate = { element: candidateElement.name, start: candidateStart, end: candidateEnd };

        ctx.cacheHits = 0;
        ctx.cacheMisses = 0;

        // Re-parse candidate at its original start offset
        const txMemo = new TransactionalMemo(this.memo);
        const result = candidateElement.parse(newText, candidateStart, txMemo, ctx);

        // Check if the result converged. A zero-width result is rejected: it
        // can shrink trivia to nothing without re-checking the token boundary
        // it was attached to (removing the space in "ZWrite On" made
        // "ZWriteOn" parse cleanly), and a patch that adds nothing buys
        // nothing anyway.
        if (result && !result.error && (!result.recoveredErrors || result.recoveredErrors.length === 0) && result.newOffset > candidateStart && result.newOffset === candidateEnd + delta) {
          const oldRoot = (this.lastResult.ast as any).green || this.lastResult.ast;
          const replaceRes = replaceInGreenTree(
            oldRoot,
            0,
            candidateStart,
            candidateEnd - candidateStart,
            result.ast,
            candidateElement
          );

          if (replaceRes.matched && replaceRes.node) {
            txMemo.commit();
            const finalResult: ParseResult = {
              ...this.lastResult,
              ast: replaceRes.node,
              newOffset: this.lastResult.newOffset + delta,
              dependencyLimit: this.lastResult.dependencyLimit + delta
            };

            this.lastText = newText;
            this.lastResult = finalResult;
            this.lastContext = ctx;
            this.failedParseEnd = -1;
            this.lastStats.converged = true;

            const returnedResult = finalResult.ast ? ({ ...finalResult, ast: new RedNode(finalResult.ast, null, 0) } as any) : finalResult;

            // Clear memo if non-persistent
            if (this.options.mode === IncrementalMode.Convergence) {
              this.memo.clear();
            }

            this.emit({ type: 'converged', element: candidateElement.name, start: candidateStart, end: candidateEnd });
            this.finishStats(ctx, started);
            return returnedResult;
          }
        }
        this.lastStats.fallbackReason = 'candidate-failed';
        this.emit({ type: 'fallback', reason: 'candidate-failed' });
      } else {
        this.lastStats.fallbackReason = 'no-candidate';
        this.emit({ type: 'fallback', reason: 'no-candidate' });
      }
    } else if (performConvergenceCheck) {
      this.lastStats.fallbackReason = 'previous-parse-incomplete';
      this.emit({ type: 'fallback', reason: 'previous-parse-incomplete' });
    }

    // Fallback: Full top-down parse with the updated memo cache
    ctx.cacheHits = 0;
    ctx.cacheMisses = 0;
    ctx.expectedPaths = [];
    ctx.recoveredErrors = [];
    ctx.maxOffset = -1;
    ctx.maxError = null;

    const res = root.parse(newText, 0, this.memo, ctx);

    this.lastText = newText;
    this.lastResult = res || { ast: null, newOffset: 0, error: "Parsing failed", dependencyLimit: 0 };
    this.lastContext = ctx;

    if (!res || res.error || !res.ast || res.newOffset < newText.length || (res.recoveredErrors && res.recoveredErrors.length > 0)) {
      // Remember where the parse stopped: an edit at or before this point can
      // repair the failed tail, so it must evict tainted memo entries then (see above). An
      // edit after it cannot affect the failure, so everything stays cached.
      this.failedParseEnd = this.lastResult.newOffset;
    } else {
      this.failedParseEnd = -1;
    }

    const finalResult = this.lastResult.ast ? ({ ...this.lastResult, ast: new RedNode(this.lastResult.ast, null, 0) } as any) : this.lastResult;

    // Clear memo if non-persistent
    if (this.options.mode === IncrementalMode.Convergence) {
      this.memo.clear();
    }

    this.finishStats(ctx, started);
    return finalResult;
  }
}

import { GreenNode, RedNode, Rule, SyntaxElement } from './syntax-element';

export interface QueryCapture {
  name: string;
  node: any;
}

export interface QueryMatch {
  patternIndex: number;
  captures: QueryCapture[];
  node?: any;
}

interface RelativeQueryMatch {
  patternIndex: number;
  nodePath: number[];
  captures: Array<{
    name: string;
    nodePath: number[];
  }>;
}

// Matches relative to a green node, shared across RedNode instances and
// CSTQuery objects. The key includes the grammar version: green nodes are
// hash-consed in a process-wide cache, so one can survive a grammar reload.
const greenQueryCache = new WeakMap<object, Map<string, RelativeQueryMatch[]>>();

/** Counters for tests and diagnostics. */
export const queryCacheStats = { hits: 0, misses: 0, matchAttempts: 0 };

// ---------------------------------------------------------------------------
// Rule token names: Token(pattern, "Name") / Regex(pattern, "Name") make a
// terminal matchable by name. Mirrors the C# QueryInfo table.
// ---------------------------------------------------------------------------
let tokenNameCache: { version: number; names: Map<number, string> } = { version: -1, names: new Map() };

function findTokenName(value: any): string | undefined {
  if (!value || value instanceof SyntaxElement) return undefined;
  if (Array.isArray(value)) {
    for (const item of value) {
      const name = findTokenName(item);
      if (name) return name;
    }
    return undefined;
  }
  if (typeof value === 'object') {
    if ('__isTokenMarker' in value) {
      if (typeof value.name === 'string' && value.name) return value.name;
      return findTokenName(value.pattern);
    }
    if ('literal' in value && 'pattern' in value) return findTokenName(value.pattern);
    if ('item' in value || 'separator' in value) return findTokenName(value.item) ?? findTokenName(value.separator);
  }
  return undefined;
}

function getRuleTokenNames(): Map<number, string> {
  if (tokenNameCache.version === SyntaxElement.grammarVersion) return tokenNameCache.names;
  const names = new Map<number, string>();
  for (const [ruleId, rule] of SyntaxElement.ruleRegistry) {
    const name = rule.tokenName ?? findTokenName(rule.value);
    if (name) names.set(ruleId, name);
  }
  tokenNameCache = { version: SyntaxElement.grammarVersion, names };
  return names;
}

// ---------------------------------------------------------------------------
// Capture stack: one list mutated in place. Backtracking truncates it back to
// a saved mark instead of copying the captures for every candidate. Predicate
// evaluation and result extraction read it in place (count/indexer) so no
// intermediate list is allocated.
// ---------------------------------------------------------------------------
class CaptureStack {
  private items: QueryCapture[] = [];
  get count(): number { return this.items.length; }
  at(index: number): QueryCapture { return this.items[index]; }
  mark(): number { return this.items.length; }
  push(capture: QueryCapture): void { this.items.push(capture); }
  rollback(mark: number): void { this.items.length = mark; }
  appendTo(target: QueryCapture[]): void {
    for (let i = 0; i < this.items.length; i++) target.push(this.items[i]);
  }
}

function getPathFromRoot(node: RedNode, root: RedNode): number[] {
  const path: number[] = [];
  let curr = node;
  while (curr !== root && curr.parent !== null) {
    const parentVal = curr.parent.value;
    if (Array.isArray(parentVal)) {
      const idx = parentVal.indexOf(curr);
      if (idx !== -1) {
        path.push(idx);
      } else {
        break;
      }
    } else {
      break;
    }
    curr = curr.parent;
  }
  return path.reverse();
}

function resolveNodePath(root: RedNode, path: number[]): RedNode {
  let current: RedNode = root;
  for (const idx of path) {
    const val = current.value;
    if (Array.isArray(val) && idx < val.length) {
      current = val[idx];
    } else {
      break;
    }
  }
  return current;
}

export interface Predicate {
  operator: string;
  capture: string;
  value: string;
}

export interface QueryPattern {
  type: 'node' | 'literal' | 'wildcard' | 'alternation';
  nodeType?: string;
  literalValue?: string;
  children?: QueryPattern[];
  alternatives?: QueryPattern[];
  capture?: string;
  field?: string;
  quantifier?: '*' | '+' | '?';
  isDescendant?: boolean;
  predicates?: Predicate[];
}

export function getStructuralNodes(node: any): any[] {
  const result: any[] = [];
  pushStructuralNodes(node, result);
  return result;
}

// Appends instead of returning a new array per level (flatMap allocated one
// array for every nested list).
function pushStructuralNodes(node: any, result: any[]): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) pushStructuralNodes(item, result);
    return;
  }
  if (node.type && node.type !== 'zeroOrMore' && node.type !== 'oneOrMore' && node.type !== 'choice' && node.type !== 'optional' && node.type !== 'whitespace') {
    result.push(node);
    return;
  }
  if (node.value !== undefined) {
    pushStructuralNodes(node.value, result);
  }
}

/** Source text of a node: the terminal's text, or the concatenated text of
 *  its descendants. Accepts RedNodes, GreenNodes and plain wrappers. */
function getNodeText(node: any): string {
  if (node == null) return '';
  if (typeof node === 'string') return node;
  const value = node.value;
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(getNodeText).join('');
  if (value && typeof value === 'object' && value !== node) return getNodeText(value);
  return '';
}

function normalizeQueryName(name: string): string {
  return name.toLowerCase().replace(/_/g, '');
}

/** Type check for node patterns: element name, green type, or rule token name.
 *  Case and underscores are ignored so `(tagentry)` and `(TagEntry)` agree. */
function nodeTypeMatches(node: any, target: string): boolean {
  const wanted = normalizeQueryName(target);
  if (typeof node.type === 'string' && normalizeQueryName(node.type) === wanted) return true;
  const green = node.green;
  if (green && typeof green.type === 'string' && normalizeQueryName(green.type) === wanted) return true;
  const ruleId = green && typeof green.ruleId === 'number' ? green.ruleId : (typeof node.ruleId === 'number' ? node.ruleId : undefined);
  if (ruleId !== undefined) {
    const tokenName = getRuleTokenNames().get(ruleId);
    if (tokenName && normalizeQueryName(tokenName) === wanted) return true;
  }
  return false;
}

enum TokenType {
  LPAREN,
  RPAREN,
  LBRACKET,
  RBRACKET,
  STRING,
  IDENTIFIER,
  CAPTURE,
  FIELD,
  QUANTIFIER,
  WILDCARD,
  PREDICATE
}

interface Token {
  type: TokenType;
  value: string;
}

function tokenizeQuery(queryStr: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < queryStr.length) {
    if (/\s/.test(queryStr[i])) {
      i++;
      continue;
    }
    
    if (queryStr[i] === '(') { tokens.push({ type: TokenType.LPAREN, value: '(' }); i++; continue; }
    if (queryStr[i] === ')') { tokens.push({ type: TokenType.RPAREN, value: ')' }); i++; continue; }
    if (queryStr[i] === '[') { tokens.push({ type: TokenType.LBRACKET, value: '[' }); i++; continue; }
    if (queryStr[i] === ']') { tokens.push({ type: TokenType.RBRACKET, value: ']' }); i++; continue; }
    
    if (queryStr.substring(i, i + 2) === '..') {
      tokens.push({ type: TokenType.IDENTIFIER, value: '..' });
      i += 2;
      continue;
    }
    
    if (['+', '?'].includes(queryStr[i])) {
      tokens.push({ type: TokenType.QUANTIFIER, value: queryStr[i] });
      i++;
      continue;
    }
    
    if (queryStr[i] === '*') {
      tokens.push({ type: TokenType.WILDCARD, value: '*' });
      i++;
      continue;
    }
    
    if (queryStr[i] === '"' || queryStr[i] === "'") {
      const quote = queryStr[i];
      i++;
      let val = "";
      while (i < queryStr.length && queryStr[i] !== quote) {
        if (queryStr[i] === '\\') {
           val += queryStr[i+1] || '';
           i += 2;
        } else {
           val += queryStr[i];
           i++;
        }
      }
      if (i < queryStr.length) i++;
      tokens.push({ type: TokenType.STRING, value: val });
      continue;
    }
    
    if (queryStr[i] === '@') {
      i++;
      let val = "";
      while (i < queryStr.length && /[a-zA-Z0-9_\-]/.test(queryStr[i])) {
        val += queryStr[i];
        i++;
      }
      tokens.push({ type: TokenType.CAPTURE, value: val });
      continue;
    }
    
    if (queryStr[i] === ';') {
      while (i < queryStr.length && queryStr[i] !== '\n') i++;
      continue;
    }
    
    let start = i;
    while (i < queryStr.length && /[a-zA-Z0-9_\-\.\#]/.test(queryStr[i])) {
      i++;
    }
    
    if (i < queryStr.length && queryStr[i] === '?') {
      i++;
    }
       
    if (i < queryStr.length && queryStr[i] === ':') {
      tokens.push({ type: TokenType.FIELD, value: queryStr.substring(start, i) });
      i++;
      continue;
    }
    
    const val = queryStr.substring(start, i);
    if (!val) { 
      i++;
      continue;
    }
    
    if (val === '_') {
      tokens.push({ type: TokenType.WILDCARD, value: '_' });
    } else if (val.startsWith('#')) {
      tokens.push({ type: TokenType.PREDICATE, value: val });
    } else {
      tokens.push({ type: TokenType.IDENTIFIER, value: val });
    }
  }
  return tokens;
}

function parsePattern(tokens: Token[], pos: { current: number }): QueryPattern | null {
  if (pos.current >= tokens.length) return null;
  
  let pattern: QueryPattern | null = null;
  let field: string | undefined;
  
  if (tokens[pos.current].type === TokenType.FIELD) {
    field = tokens[pos.current].value;
    pos.current++;
  }
  
  if (pos.current >= tokens.length) return null;
  const token = tokens[pos.current];
  
  if (token.type === TokenType.WILDCARD) {
    pattern = { type: 'wildcard' };
    pos.current++;
  } else if (token.type === TokenType.STRING) {
    pattern = { type: 'literal', literalValue: token.value };
    pos.current++;
  } else if (token.type === TokenType.IDENTIFIER) {
    pattern = { type: 'node', nodeType: token.value };
    pos.current++;
  } else if (token.type === TokenType.LBRACKET) {
    pos.current++;
    const alts: QueryPattern[] = [];
    while (pos.current < tokens.length && tokens[pos.current].type !== TokenType.RBRACKET) {
      const alt = parsePattern(tokens, pos);
      if (alt) alts.push(alt);
      else pos.current++;
    }
    if (pos.current < tokens.length) pos.current++;
    pattern = { type: 'alternation', alternatives: alts };
  } else if (token.type === TokenType.LPAREN) {
    pos.current++;
    if (pos.current >= tokens.length) return null;
    
    const nextToken = tokens[pos.current];
    if (nextToken.type === TokenType.IDENTIFIER || nextToken.type === TokenType.WILDCARD) {
      const nodeType = (nextToken.value === '_' || nextToken.value === '*') ? undefined : nextToken.value;
      const type = (nextToken.value === '_' || nextToken.value === '*') ? 'wildcard' : 'node';
      pos.current++;
      
      const children: QueryPattern[] = [];
      const predicates: Predicate[] = [];
      let innerCapture: string | undefined;
      let nextIsDescendant = false;
      
      while (pos.current < tokens.length && tokens[pos.current].type !== TokenType.RPAREN) {
        if (tokens[pos.current].type === TokenType.LPAREN && 
            pos.current + 1 < tokens.length && 
            tokens[pos.current + 1].type === TokenType.PREDICATE) {
          pos.current += 2;
          const operator = tokens[pos.current - 1].value;
          let cap = "";
          let val = "";
          
          while (pos.current < tokens.length && tokens[pos.current].type !== TokenType.RPAREN) {
              if (tokens[pos.current].type === TokenType.CAPTURE) {
                  cap = tokens[pos.current].value;
                  pos.current++;
              } else if (tokens[pos.current].type === TokenType.STRING) {
                  val = tokens[pos.current].value;
                  pos.current++;
              } else {
                  pos.current++;
              }
          }
          if (pos.current < tokens.length) pos.current++;
          predicates.push({ operator, capture: cap, value: val });
        } else if (tokens[pos.current].type === TokenType.CAPTURE) {
           innerCapture = tokens[pos.current].value;
           pos.current++;
        } else if (tokens[pos.current].type === TokenType.IDENTIFIER && tokens[pos.current].value === '..') {
           nextIsDescendant = true;
           pos.current++;
        } else {
           const child = parsePattern(tokens, pos);
           if (child) {
             if (nextIsDescendant) {
               child.isDescendant = true;
               nextIsDescendant = false;
             }
             children.push(child);
           } else {
             pos.current++;
           }
        }
      }
      if (pos.current < tokens.length) pos.current++;
      
      pattern = { type: type as any, nodeType, children, predicates };
      if (innerCapture) pattern.capture = innerCapture;
    } else {
      pattern = parsePattern(tokens, pos);
      if (pattern) {
        while (pos.current < tokens.length && tokens[pos.current].type !== TokenType.RPAREN) {
          if (tokens[pos.current].type === TokenType.LPAREN && 
              pos.current + 1 < tokens.length && 
              tokens[pos.current + 1].type === TokenType.PREDICATE) {
            pos.current += 2;
            const operator = tokens[pos.current - 1].value;
            let cap = "";
            let val = "";
            
            while (pos.current < tokens.length && tokens[pos.current].type !== TokenType.RPAREN) {
                if (tokens[pos.current].type === TokenType.CAPTURE) {
                    cap = tokens[pos.current].value;
                    pos.current++;
                } else if (tokens[pos.current].type === TokenType.STRING) {
                    val = tokens[pos.current].value;
                    pos.current++;
                } else {
                    pos.current++;
                }
            }
            if (pos.current < tokens.length) pos.current++;
            if (!pattern.predicates) pattern.predicates = [];
            pattern.predicates.push({ operator, capture: cap, value: val });
          } else {
            pos.current++;
          }
        }
        if (pos.current < tokens.length) pos.current++;
      }
    }
  } else {
    pos.current++;
  }
  
  if (!pattern) return null;
  if (field) pattern.field = field;
  
  while (pos.current < tokens.length) {
    const postToken = tokens[pos.current];
    if (postToken.type === TokenType.QUANTIFIER || (postToken.type === TokenType.WILDCARD && postToken.value === '*')) {
      pattern.quantifier = postToken.value as any;
      pos.current++;
    } else if (postToken.type === TokenType.CAPTURE) {
      pattern.capture = postToken.value;
      pos.current++;
    } else {
      break;
    }
  }
  
  return pattern;
}

export function parseQuery(queryStr: string): QueryPattern[] {
  const tokens = tokenizeQuery(queryStr);
  const patterns: QueryPattern[] = [];
  let pos = { current: 0 };
  while (pos.current < tokens.length) {
    const pat = parsePattern(tokens, pos);
    if (pat) patterns.push(pat);
    else pos.current++;
  }
  return patterns;
}

function evaluatePredicates(pat: QueryPattern, captures: CaptureStack, startIndex = 0): boolean {
  if (!pat.predicates || pat.predicates.length === 0) return true;

  for (const pred of pat.predicates) {
    // Iterate in place: no filtered copy per predicate, and only the captures
    // added since the pattern began are considered.
    for (let i = startIndex; i < captures.count; i++) {
       const cap = captures.at(i);
       if (cap.name !== pred.capture) continue;
       const val = getNodeText(cap.node);
       
       if (pred.operator === '#eq?') {
         if (val !== pred.value) return false;
       } else if (pred.operator === '#not-eq?') {
         if (val === pred.value) return false;
       } else if (pred.operator === '#match?') {
         try {
           const regex = new RegExp(pred.value);
           if (!regex.test(val)) return false;
         } catch { return false; }
       }
    }
  }
  return true;
}

export interface Candidate {
  node: any;
  isDirect: boolean;
}

/**
 * Pre-order walk over structural nodes, materialized on demand. Matching only
 * needs candidates up to the position it is testing, so a failed pattern at a
 * shallow node no longer walks its whole subtree (the eager version was
 * O(subtree) per node and O(n^2) overall on typical queries).
 */
class CandidateCursor {
  private items: Candidate[] = [];
  private stack: { list: any[]; index: number; isDirect: boolean }[];
  private exhausted = false;

  constructor(nodes: any[]) {
    this.stack = [{ list: nodes, index: 0, isDirect: true }];
  }

  /** Materialize up to `index`; false when the stream is shorter. */
  ensure(index: number): boolean {
    while (this.items.length <= index && !this.exhausted) this.step();
    return index < this.items.length;
  }

  get(index: number): Candidate {
    return this.items[index];
  }

  private step(): void {
    while (this.stack.length > 0) {
      const top = this.stack[this.stack.length - 1];
      if (top.index >= top.list.length) {
        this.stack.pop();
        continue;
      }
      const node = top.list[top.index++];
      if (!node || typeof node !== 'object') continue;
      if (Array.isArray(node)) {
        this.stack.push({ list: node, index: 0, isDirect: top.isDirect });
        continue;
      }
      this.items.push({ node, isDirect: top.isDirect });
      const children = node.children !== undefined ? node.children : node.value;
      this.stack.push({ list: getStructuralNodes(children), index: 0, isDirect: false });
      return;
    }
    this.exhausted = true;
  }
}

export function getPreOrderCandidates(nodes: any[]): Candidate[] {
  const cursor = new CandidateCursor(nodes);
  const result: Candidate[] = [];
  for (let i = 0; cursor.ensure(i); i++) {
    result.push(cursor.get(i));
  }
  return result;
}

function getFieldValue(parent: any, field: string): any {
  if (!parent || typeof parent !== 'object') return undefined;
  // RedNode exposes fields through getField (which also forces lazy resolution).
  if (typeof parent.getField === 'function') return parent.getField(field);
  if (parent._fields && parent._fields[field] !== undefined) return parent._fields[field];
  if (parent[field] !== undefined) return parent[field];
  return undefined;
}

function matchChildren(
   parent: any,
   candidates: CandidateCursor,
   childPatterns: QueryPattern[],
   childIdx: number,
   nodeIdx: number,
   captures: CaptureStack,
   repeating = false
): boolean {
  if (childIdx >= childPatterns.length) {
     return true;
  }
  
  const pat = childPatterns[childIdx];
  // Inside a repeat the pattern behaves like '*': zero or more.
  const quantifier = repeating ? '*' : pat.quantifier;
  const isDescendantPat = pat.isDescendant || false;
  
  if (pat.field) {
    const target = getFieldValue(parent, pat.field);
    if (target !== undefined) {
      // No one-element array for the common single-node field.
      if (Array.isArray(target)) {
        for (const tn of target) {
          const mark = captures.mark();
          if (matchPattern(tn, pat, captures) &&
              matchChildren(parent, candidates, childPatterns, childIdx + 1, nodeIdx, captures)) {
            return true;
          }
          captures.rollback(mark);
        }
      } else {
        const mark = captures.mark();
        if (matchPattern(target, pat, captures) &&
            matchChildren(parent, candidates, childPatterns, childIdx + 1, nodeIdx, captures)) {
          return true;
        }
        captures.rollback(mark);
      }
    }
    // If it has a '*' or '?' quantifier, it implies the field is optional
    if (quantifier === '*' || quantifier === '?') {
      return matchChildren(parent, candidates, childPatterns, childIdx + 1, nodeIdx, captures);
    }
    return false;
  }
  
  for (let i = nodeIdx; candidates.ensure(i); i++) {
     const cand = candidates.get(i);
     
     if (!isDescendantPat && !cand.isDirect) {
        continue;
     }
     
     const mark = captures.mark();
     if (matchPattern(cand.node, pat, captures)) {
        if (quantifier === '*' || quantifier === '+') {
           // Greedily repeat, then fall through to the next pattern once the
           // repeat is exhausted (the repeating call ends with that fallthrough).
           if (matchChildren(parent, candidates, childPatterns, childIdx, i + 1, captures, true)) {
             return true;
           }
        } else if (matchChildren(parent, candidates, childPatterns, childIdx + 1, i + 1, captures)) {
           return true;
        }
     }
     captures.rollback(mark);
  }

  if (quantifier === '*' || quantifier === '?') {
    return matchChildren(parent, candidates, childPatterns, childIdx + 1, nodeIdx, captures);
  }

  return false;
}

/** Matches one pattern against one node. Atomic: on failure the capture stack
 *  is rolled back to where it was before the call. */
function matchPattern(node: any, pat: QueryPattern, stack: CaptureStack): boolean {
  const start = stack.mark();
  if (matchPatternInner(node, pat, stack)) {
    return true;
  }
  stack.rollback(start);
  return false;
}

function matchPatternInner(node: any, pat: QueryPattern, stack: CaptureStack): boolean {
  if (!node && pat.type !== 'wildcard') return false;
  if (!node || typeof node !== 'object') return false;
  
  const start = stack.mark();

  if (pat.type === 'wildcard') {
    if (pat.capture) stack.push({ name: pat.capture, node });
    return evaluatePredicates(pat, stack, start);
  }
  
  if (pat.type === 'literal') {
    const textVal = typeof node === 'string' ? node : (node.value && typeof node.value === 'string' ? node.value : null);
    if (textVal === pat.literalValue) {
      if (pat.capture) stack.push({ name: pat.capture, node });
      return evaluatePredicates(pat, stack, start);
    }
    return false;
  }
  
  if (pat.type === 'alternation') {
    for (const alt of pat.alternatives || []) {
      if (matchPattern(node, alt, stack)) {
        if (pat.capture) stack.push({ name: pat.capture, node });
        return evaluatePredicates(pat, stack, start);
      }
    }
    return false;
  }
  
  if (pat.type === 'node') {
    queryCacheStats.matchAttempts++;
    if (pat.nodeType && pat.nodeType !== '_' && !nodeTypeMatches(node, pat.nodeType)) {
      return false;
    }
    
    if (pat.children && pat.children.length > 0) {
      const children = node.children !== undefined ? node.children : node.value;
      const candidates = new CandidateCursor(getStructuralNodes(children));
      if (!matchChildren(node, candidates, pat.children, 0, 0, stack)) {
        return false;
      }
    }
    
    if (pat.capture) stack.push({ name: pat.capture, node });
    return evaluatePredicates(pat, stack, start);
  }
  
  return false;
}

export function executePatternMatch(node: any, pat: QueryPattern, captures: QueryCapture[]): boolean {
  const stack = new CaptureStack();
  if (!matchPattern(node, pat, stack)) return false;
  stack.appendTo(captures);
  return true;
}

export class CSTQuery {
  /** Original query text; also the cache key. */
  public readonly source: string;
  public readonly patterns: QueryPattern[];

  constructor(queryString: string) {
    this.source = queryString;
    this.patterns = parseQuery(queryString);
  }

  private get cacheKey(): string {
    return `${SyntaxElement.grammarVersion}:${this.source}`;
  }

  /**
   * Matches for this node and everything below it, stored relative to the node
   * itself (child indices, not absolute offsets). Cached per green node, so
   * repeated runs and subtrees untouched by an edit reuse earlier work.
   */
  private getMatchesForNode(node: RedNode): RelativeQueryMatch[] {
    const green: object = (node.green as any) || node;
    let cacheMap = greenQueryCache.get(green);
    if (!cacheMap) {
      cacheMap = new Map();
      greenQueryCache.set(green, cacheMap);
    }
    const key = this.cacheKey;
    const cached = cacheMap.get(key);
    if (cached) {
      queryCacheStats.hits++;
      return cached;
    }
    queryCacheStats.misses++;

    const matches: RelativeQueryMatch[] = [];
    // One captures buffer reused across patterns: the captures are consumed
    // immediately after each successful match.
    const captures: QueryCapture[] = [];
    for (let i = 0; i < this.patterns.length; i++) {
      captures.length = 0;
      if (executePatternMatch(node, this.patterns[i], captures)) {
        matches.push({
          patternIndex: i,
          nodePath: [],
          captures: captures.map(capture => ({
            name: capture.name,
            nodePath: getPathFromRoot(capture.node, node)
          }))
        });
      }
    }

    // Paths index the raw value arrays (which may contain null slots), not the
    // filtered `children`, so walk value directly.
    const value = node.value;
    if (Array.isArray(value)) {
      for (let index = 0; index < value.length; index++) {
        const child = value[index];
        if (!(child instanceof RedNode)) continue;
        for (const childMatch of this.getMatchesForNode(child)) {
          matches.push({
            patternIndex: childMatch.patternIndex,
            nodePath: [index, ...childMatch.nodePath],
            captures: childMatch.captures.map(capture => ({
              name: capture.name,
              nodePath: [index, ...capture.nodePath]
            }))
          });
        }
      }
    }

    cacheMap.set(key, matches);
    return matches;
  }

  rawRun(ast: any, into?: QueryMatch[]): QueryMatch[] {
    const matches: QueryMatch[] = into ?? [];
    // Scratch captures reused across attempts; a successful match gets a copy
    // because each match owns its capture list.
    const scratch: QueryCapture[] = [];
    
    const traverse = (node: any) => {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) {
        for (const item of node) {
          traverse(item);
        }
        return;
      }
      
      for (let i = 0; i < this.patterns.length; i++) {
        const pat = this.patterns[i];
        scratch.length = 0;
        if (executePatternMatch(node, pat, scratch)) {
          matches.push({
            patternIndex: i,
            captures: scratch.slice(),
            node
          });
        }
      }
      
      const childrenToTraverse = (node.children !== undefined) ? node.children : node.value;
      if (childrenToTraverse !== undefined) {
        traverse(childrenToTraverse);
      }
    };
    
    traverse(ast);
    return matches;
  }

  /**
   * Appends matches to `into` when given (merging several queries into one list
   * costs no extra lists), otherwise to a new list.
   */
  run(ast: any, into?: QueryMatch[]): QueryMatch[] {
    if (!(ast instanceof RedNode)) {
      return this.rawRun(ast, into);
    }

    const results: QueryMatch[] = into ?? [];
    for (const match of this.getMatchesForNode(ast)) {
      results.push({
        patternIndex: match.patternIndex,
        node: resolveNodePath(ast, match.nodePath),
        captures: match.captures.map(capture => ({
          name: capture.name,
          node: resolveNodePath(ast, capture.nodePath)
        }))
      });
    }
    return results;
  }
}

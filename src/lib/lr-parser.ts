/**
 * Experimental LALR(1) parser generated from the fluent grammar DSL.
 *
 * Prototype for the `experiment/parser-algorithm` branch. It lowers the
 * element graph into productions, builds LALR(1) tables, and parses with a
 * scannerless, on-demand lexer (the terminals are the grammar's own
 * literals/regexes). It is selectable in the workbench, but is not yet a
 * first-class engine or wired into the code generators.
 *
 * The lowering maps every PEG-flavoured construct to plain productions:
 * - sequence / choice      -> one production / one production per alternative
 * - optional              -> `O -> p | ??` (arrays become a permutation FSM)
 * - zeroOrMore/oneOrMore   -> left-recursive list productions
 * - separatedBy           -> left-recursive list with separators
 * `Not`/`Assert` are represented as zero-width path predicates.
 */
import { SyntaxElement, Rule, GreenNode, RedNode, ExternalScanner } from './syntax-element';
import { parsePeg } from './peg-parser';

export interface ProtoNode {
  type: string;
  children: ProtoNode[];
  value?: string;
  width: number;
  /** Fields from grammar labels (`As("key")`), resolved on the parent node. */
  fields?: Record<string, ProtoNode>;
  /** LR entry state before pushing goto(entryState, ntId); used for incremental reuse. */
  entryState?: number;
  /** Nonterminal id that produced this node; used for incremental reuse. */
  ntId?: number;
  /** True when this node or any descendant came from error recovery. */
  hasError?: boolean;
}

export interface Terminal {
  id: number;
  key: string;
  pattern: any;
  name: string;
  /** Optional operator precedence / associativity from the DSL (GLR conflict resolution). */
  precedence?: number;
  associativity?: 'left' | 'right' | 'none';
  /** Optional stateful external scanner (e.g. INDENT/DEDENT). */
  external?: ExternalScanner;
}

export interface Nonterminal {
  id: number;
  name: string;
  transparent: boolean;
  productions: Production[];
}

export type SymbolRef = { kind: 'nt'; nt: Nonterminal } | { kind: 'term'; term: Terminal };

export interface Production {
  id: number;
  lhs: Nonterminal;
  rhs: SymbolRef[];
  /**
   * 'list': gather the children into one flat node of `nodeType`, merging with
   * a leading node of that type (separated lists and repetition loops).
   * 'predicate': zero-width check - 'not' fails if `guard` matches here,
   * 'assert' fails unless it does. Lookahead is checked after leading trivia.
   */
  kind?: 'list' | 'predicate';
  nodeType?: string;
  guard?: SymbolRef[];
  predicate?: 'not' | 'assert';
  /** RHS index -> label, from `As("label")` on the rule that produced it. */
  labels?: Map<number, string>;
  /** Required-list check: these marker types must appear once the list is non-empty. */
  requiredMarkers?: string[];
  /** Optional precedence / associativity metadata from the DSL (GLR conflict resolution). */
  precedence?: number;
  associativity?: 'left' | 'right' | 'none';
}

// ---------------------------------------------------------------------------
// Grammar lowering
// ---------------------------------------------------------------------------

export class LrGrammar {
  readonly nonterminals: Nonterminal[] = [];
  readonly terminals = new Map<string, Terminal>();
  readonly externalScanners = new Map<string, ExternalScanner>();
  readonly start: Nonterminal;

  private readonly elementNts = new Map<number, Nonterminal>();
  private readonly terminalIndex = new Map<number, Terminal>();
  private nextNtId = 0;
  private nextTermId = 1;

  constructor(readonly root: SyntaxElement) {
    this.start = this.lowerElement(root);
  }

  get productionCount(): number {
    return this.nonterminals.reduce((n, nt) => n + nt.productions.length, 0);
  }

  terminalById(id: number): Terminal | undefined {
    return this.terminalIndex.get(id);
  }

  private newNt(name: string, transparent: boolean): Nonterminal {
    const nt: Nonterminal = { id: this.nextNtId++, name, transparent, productions: [] };
    this.nonterminals.push(nt);
    return nt;
  }

  private prod(lhs: Nonterminal, rhs: SymbolRef[], kind?: 'list', nodeType?: string): Production {
    const p: Production = { id: lhs.productions.length * 1000 + lhs.id, lhs, rhs };
    if (kind) p.kind = kind;
    if (nodeType) p.nodeType = nodeType;
    lhs.productions.push(p);
    return p;
  }

  private lowerElement(el: SyntaxElement): Nonterminal {
    const existing = this.elementNts.get(el.id);
    if (existing) return existing;
    // Hidden/inlined elements are flattened into their parent, like the PEG tree.
    const nt = this.newNt(el.name, el.isHiddenElement);
    this.elementNts.set(el.id, nt);
    const rhs: SymbolRef[] = [];
    const labels = new Map<number, string>();
    for (const rule of el.rules) {
      if (rule.ignored) continue;
      try {
        const before = rhs.length;
        rhs.push(...this.lowerRule(rule));
        // A label addresses the last symbol the rule produced.
        if (rule.label && rhs.length > before) labels.set(rhs.length - 1, rule.label);
      } catch (e: any) {
        throw new Error(`${e.message} (in element '${el.name}')`);
      }
    }
    const p = this.prod(nt, rhs);
    if (labels.size > 0) p.labels = labels;
    if (el.precedence !== undefined) p.precedence = el.precedence;
    if (el.associativity !== undefined) p.associativity = el.associativity;
    return nt;
  }

  private lowerRule(rule: Rule): SymbolRef[] {
    switch (rule.type) {
      case 'literal':
      case 'caseInsensitiveLiteral':
      case 'regex':
      case 'literalMatch':
      case 'caseInsensitiveLiteralMatch':
      case 'eof':
      case 'external':
        return [{ kind: 'term', term: this.terminalFor(rule) }];
      case 'element':
        return [{ kind: 'nt', nt: this.lowerElement(rule.value) }];
      case 'leadingTrivia':
      case 'trailingTrivia':
        // Trivia is consumed by the lexer around every terminal.
        return [];
      case 'choice':
        return [{ kind: 'nt', nt: this.lowerChoice(rule.value) }];
      case 'optional':
        return [{ kind: 'nt', nt: this.lowerOptional(rule) }];
      case 'zeroOrMore':
      case 'oneOrMore':
        return [{ kind: 'nt', nt: this.lowerLoop(rule) }];
      case 'separatedBy':
        return [{ kind: 'nt', nt: this.lowerSeparated(rule) }];
      case 'not':
      case 'assert':
        return [{ kind: 'nt', nt: this.lowerPredicate(rule) }];
      default:
        throw new Error(`LR prototype: rule type '${rule.type}' has no CFG lowering yet`);
    }
  }

  /**
   * Not/Assert are PEG lookahead, which a CFG cannot express. They become a
   * zero-width nonterminal whose production is a 'predicate': the driver
   * checks `guard` at the current offset (after leading trivia) and keeps or
   * drops the branch. Not/Assert always succeed at consuming nothing, so the
   * grammar stays sound - the check only filters paths.
   */
  private lowerPredicate(rule: Rule): Nonterminal {
    const nt = this.newNt(rule.type, true);
    const patterns = Array.isArray(rule.value) ? rule.value : [rule.value];
    const guard: SymbolRef[] = [];
    for (const p of patterns) guard.push(...this.lowerPattern(p));
    const p = this.prod(nt, []);
    p.kind = 'predicate';
    p.predicate = rule.type === 'not' ? 'not' : 'assert';
    p.guard = guard;
    return nt;
  }

  private lowerPattern(pattern: any): SymbolRef[] {
    if (pattern === undefined || pattern === null) return [];
    if (pattern.__isRequiredRule) return this.lowerPattern(pattern.pattern);
    if (pattern.__isTokenMarker) return this.lowerPattern(pattern.pattern);
    if (pattern instanceof SyntaxElement) return [{ kind: 'nt', nt: this.lowerElement(pattern) }];
    if (Array.isArray(pattern)) return [{ kind: 'nt', nt: this.lowerChoice(pattern) }];
    if (pattern.__isLiteralExp || typeof pattern === 'string' || pattern instanceof RegExp) {
      return [{ kind: 'term', term: this.terminalFor(pattern) }];
    }
    throw new Error(`LR prototype: unsupported pattern ${String(pattern)}`);
  }

  private lowerChoice(alts: any): Nonterminal {
    const list = Array.isArray(alts) ? alts : [alts];
    const nt = this.newNt('choice', true);
    for (const alt of list) this.prod(nt, this.lowerPattern(alt));
    return nt;
  }

  private lowerOptional(rule: Rule): Nonterminal {
    if (!Array.isArray(rule.value)) {
      const nt = this.newNt('optional', true);
      this.prod(nt, this.lowerPattern(rule.value));
      this.prod(nt, []);
      return nt;
    }

    // Unordered/optional list: a permutation FSM over subsets, so each
    // alternative matches at most once, in any order. The empty production is
    // only reachable from states that contain every Required() alternative.
    const alts = rule.value as any[];
    const required = rule.requiredIndices ? Array.from(rule.requiredIndices as Set<number>) : [];
    const states: Nonterminal[] = [];
    const count = 1 << alts.length;
    for (let m = 0; m < count; m++) states.push(this.newNt('unordered', true));
    for (let m = 0; m < count; m++) {
      for (let i = 0; i < alts.length; i++) {
        if (m & (1 << i)) continue;
        this.prod(states[m], [...this.lowerPattern(alts[i]), { kind: 'nt', nt: states[m | (1 << i)] }]);
      }
      if (required.every(r => m & (1 << r))) this.prod(states[m], []);
    }
    return states[0];
  }

  private lowerLoop(rule: Rule): Nonterminal {
    const nodeType = rule.type === 'zeroOrMore' ? 'zeroOrMore' : 'oneOrMore';
    const nt = this.newNt(nodeType, false);
    const body = this.lowerPattern(rule.value);
    this.prod(nt, body, 'list', nodeType);
    this.prod(nt, [{ kind: 'nt', nt }, ...body], 'list', nodeType);
    if (rule.type === 'zeroOrMore') this.prod(nt, [], 'list', nodeType);
    return nt;
  }

  private lowerSeparated(rule: Rule): Nonterminal {
    const { item, separator, allowTrailing, allowLeading } = rule.value;
    const nt = this.newNt('separatedList', true);
    const alternatives: any[] = Array.isArray(item) ? item : [item];
    const requiredIndices: number[] = rule.requiredIndices
      ? Array.from(rule.requiredIndices as Set<number>).sort((a, b) => a - b)
      : [];

    // Each alternative is lowered on its own so the item nonterminal records
    // which alternative matched (a marker nonterminal), which Required needs.
    const itemNts = alternatives.map((alt, i) => {
      const altNt = this.newNt(`listItem${i}`, true);
      const marker = this.newNt(`#item${i}`, false);
      this.prod(marker, []);
      this.prod(altNt, [...this.lowerPattern(alt), { kind: 'nt', nt: marker }]);
      return altNt;
    });
    // One item per iteration: the alternatives are a choice, not a sequence.
    const itemChoice = this.newNt('listItem', true);
    for (const nt of itemNts) this.prod(itemChoice, [{ kind: 'nt', nt }]);
    const itemSyms: SymbolRef[] = [{ kind: 'nt', nt: itemChoice }];
    const sepSyms = this.lowerPattern(separator);

    this.prod(nt, itemSyms, 'list', 'zeroOrMore');
    this.prod(nt, [{ kind: 'nt', nt }, ...sepSyms, ...itemSyms], 'list', 'zeroOrMore');
    if (allowLeading) this.prod(nt, [...sepSyms, ...itemSyms], 'list', 'zeroOrMore');
    if (allowTrailing) this.prod(nt, [{ kind: 'nt', nt }, ...sepSyms], 'list', 'zeroOrMore');
    this.prod(nt, [], 'list', 'zeroOrMore');

    if (requiredIndices.length > 0) {
      // The list node keeps one marker child per matched alternative, so the
      // driver can check Required after the list is complete. Required is only
      // enforced when the list is non-empty, as in the TS engine.
      const reqNt = this.newNt('separatedListRequired', true);
      this.prod(reqNt, [{ kind: 'nt', nt: this.lowerRequiredCheck(nt, requiredIndices) }]);
      return reqNt;
    }
    return nt;
  }

  /** Wraps a list so that, once it matched an item, every Required alternative appeared. */
  private lowerRequiredCheck(list: Nonterminal, required: number[]): Nonterminal {
    const nt = this.newNt('requiredCheck', true);
    const p = this.prod(nt, [{ kind: 'nt', nt: list }]);
    p.requiredMarkers = required.map(i => `#item${i}`);
    return nt;
  }

  private terminalFor(pattern: any): Terminal {
    const key = terminalKey(pattern);
    let term = this.terminals.get(key);
    if (!term) {
      const ext: ExternalScanner | undefined = pattern && pattern.type === 'external' ? pattern.value : undefined;
      if (ext) this.externalScanners.set(ext.name, ext);
      term = {
        id: this.nextTermId++,
        key,
        pattern,
        name: terminalName(pattern),
        ...(ext ? { external: ext } : {}),
      };
      this.terminals.set(key, term);
      this.terminalIndex.set(term.id, term);
    }
    if (pattern && typeof pattern === 'object') {
      if (pattern.precedence !== undefined) term.precedence = pattern.precedence;
      if (pattern.associativity !== undefined) term.associativity = pattern.associativity;
    }
    return term;
  }
}

function terminalKey(pattern: any): string {
  if (pattern && pattern.__isTokenMarker) return terminalKey(pattern.pattern);
  if (pattern && pattern.__isRequiredRule) return terminalKey(pattern.pattern);
  if (typeof pattern === 'string') return `lit:${pattern}`;
  if (pattern instanceof RegExp) return `re:${pattern.source}/${pattern.flags}`;
  if (pattern && pattern.__isLiteralExp) return `lm:${String(pattern.literal)}:${patternKey(pattern.pattern)}`;
  if (pattern && typeof pattern === 'object' && 'literal' in pattern && 'pattern' in pattern) {
    return `lm:${String(pattern.literal)}:${patternKey(pattern.pattern)}`;
  }
  if (pattern && pattern.type !== undefined) {
    switch (pattern.type) {
      case 'literal':
      case 'regex':
      case 'caseInsensitiveLiteral':
        return terminalKey(pattern.value);
      case 'literalMatch':
      case 'caseInsensitiveLiteralMatch':
        return terminalKey(pattern.value);
      case 'eof':
        return 'eof';
      case 'external':
        return `ext:${pattern.value?.name ?? 'unknown'}:${pattern.tokenName ?? pattern.value?.name ?? ''}`;
      default:
        return `rule:${pattern.type}:${pattern.id}`;
    }
  }
  return `other:${String(pattern)}`;
}

function patternKey(p: any): string {
  return p instanceof RegExp ? `re:${p.source}/${p.flags}` : `lit:${String(p)}`;
}

function terminalName(pattern: any): string {
  if (pattern && pattern.__isTokenMarker) return terminalName(pattern.pattern);
  if (typeof pattern === 'string') return `"${pattern}"`;
  if (pattern instanceof RegExp) return pattern.source;
  if (pattern && pattern.__isLiteralExp) return `${pattern.literal}`;
  if (pattern && pattern.tokenName) return pattern.tokenName;
  if (pattern && typeof pattern === 'object' && 'literal' in pattern) return `${pattern.literal}`;
  if (pattern && pattern.type === 'eof') return 'EOF';
  if (pattern && pattern.type !== undefined && pattern.value !== undefined) return terminalName(pattern.value);
  return String(pattern);
}

// ---------------------------------------------------------------------------
// Terminal matching (the scannerless lexer)
// ---------------------------------------------------------------------------

const stickyCache = new Map<string, RegExp>();

function sticky(re: RegExp): RegExp {
  const key = `${re.source}/${re.flags}`;
  let out = stickyCache.get(key);
  if (!out) {
    out = new RegExp(re.source, re.flags.replace(/[gy]/g, '') + 'y');
    stickyCache.set(key, out);
  }
  return out;
}

/** Matches one terminal at the offset; returns the end offset or null. */
export function matchTerminal(term: Terminal, text: string, offset: number): number | null {
  if (term.key === 'eof' || term.key === '$') return offset === text.length ? offset : null;
  return matchPattern(term.pattern, text, offset);
}

/** Matches a grammar pattern (literal, regex, literal-match or a rule wrapping one). */
function matchPattern(p: any, text: string, offset: number): number | null {
  if (p === undefined || p === null) return null;
  if (p.__isTokenMarker) return matchPattern(p.pattern, text, offset);
  if (typeof p === 'string') return text.startsWith(p, offset) ? offset + p.length : null;
  if (p instanceof RegExp) {
    const re = sticky(p);
    re.lastIndex = offset;
    const m = re.exec(text);
    return m ? offset + m[0].length : null;
  }
  if (p.__isLiteralExp) return matchLiteralExp(p.literal, p.pattern, text, offset, false);
  if (typeof p === 'object' && 'literal' in p && 'pattern' in p) {
    return matchLiteralExp(p.literal, p.pattern, text, offset, false);
  }
  if (typeof p === 'object' && p.type) {
    switch (p.type) {
      case 'literal':
      case 'regex':
      case 'caseInsensitiveLiteral':
        return matchPattern(p.value, text, offset);
      case 'literalMatch':
        return matchLiteralExp(p.value?.literal, p.value?.pattern, text, offset, false);
      case 'caseInsensitiveLiteralMatch':
        return matchLiteralExp(p.value?.literal, p.value?.pattern, text, offset, true);
      case 'eof':
        return offset === text.length ? offset : null;
      default:
        return null;
    }
  }
  return null;
}

function matchLiteralExp(literal: any, pattern: any, text: string, offset: number, ignoreCase: boolean): number | null {
  const re = sticky(pattern instanceof RegExp ? pattern : new RegExp(String(pattern), 'y'));
  re.lastIndex = offset;
  const m = re.exec(text);
  if (!m) return null;
  // A RegExp literal is matched case-insensitively against its source, like
  // SyntaxElement.parsePattern does: LiteralMatch(/ZWrite/i, id) accepts "zwrite".
  let expected: string;
  let ci = ignoreCase;
  if (literal instanceof RegExp) {
    expected = literal.source;
    ci = true;
  } else {
    expected = String(literal);
  }
  const got = m[0];
  const same = ci ? got.toLowerCase() === expected.toLowerCase() : got === expected;
  return same ? offset + got.length : null;
}

// ---------------------------------------------------------------------------
// LR(1) table construction
// ---------------------------------------------------------------------------

export type LrAction =
  | { type: 'shift'; state: number }
  | { type: 'reduce'; prod: Production }
  | { type: 'accept' };

export interface LrConflict {
  state: number;
  terminal: string;
  existing: string;
  incoming: string;
  resolved: string;
}

export interface LrStateLexer {
  byFirstChar: Map<number, Terminal[]>;
  fallback: Terminal[];
  hasEof: boolean;
}

export interface LrTable {
  /** One resolved action per (state, terminal) - what a deterministic driver uses. */
  actions: Map<number, Map<number, LrAction>>;
  /** Every action per (state, terminal), unresolved - what the GLR driver forks on. */
  actionLists: Map<number, Map<number, LrAction[]>>;
  gotos: Map<number, Map<number, number>>;
  stateCount: number;
  conflicts: LrConflict[];
  warnings: string[];
  /** Lazily built per-state first-char dispatch tables for fast lexing. */
  stateLexers?: Map<number, LrStateLexer>;
}

interface LrItem {
  prod: Production;
  dot: number;
  lookahead: Terminal;
}

/** Virtual end-of-input terminal used as the accept lookahead. */
const EOF_TERMINAL: Terminal = { id: 0, key: '$', pattern: null, name: '$' };

const itemKey = (i: LrItem) => `${i.prod.id}:${i.dot}:${i.lookahead.id}`;
const symbolKey = (s: SymbolRef) => (s.kind === 'nt' ? `n${s.nt.id}` : `t${s.term.id}`);
const actionLabel = (a: LrAction) =>
  a.type === 'shift' ? `shift(${a.state})` : a.type === 'reduce' ? `reduce(p${a.prod.id})` : 'accept';

/**
 * Builds LALR(1) tables: the LR(0) automaton plus lookaheads computed by
 * spontaneous generation and propagation (Dragon book 4.7.4). LALR has far
 * fewer states than canonical LR(1) on large grammars; any extra conflicts
 * that merging introduces are just branches for the GLR driver.
 */
export function buildLrTable(grammar: LrGrammar): LrTable {
  // FIRST and nullable sets over nonterminals.
  const first = new Map<number, Set<number>>();
  const nullable = new Map<number, boolean>();
  for (const nt of grammar.nonterminals) {
    first.set(nt.id, new Set());
    nullable.set(nt.id, false);
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const nt of grammar.nonterminals) {
      const set = first.get(nt.id)!;
      for (const prod of nt.productions) {
        let allNullable = true;
        for (const s of prod.rhs) {
          if (s.kind === 'term') {
            if (!set.has(s.term.id)) { set.add(s.term.id); changed = true; }
            allNullable = false;
            break;
          }
          for (const t of first.get(s.nt.id)!) {
            if (!set.has(t)) { set.add(t); changed = true; }
          }
          if (!nullable.get(s.nt.id)) { allNullable = false; break; }
        }
        if (allNullable && !nullable.get(nt.id)) { nullable.set(nt.id, true); changed = true; }
      }
    }
  }

  // A loop or list production whose body can match empty cannot reduce forever
  // under GLR (the driver's configuration guard drops the cycle), but it is
  // worth reporting: it usually means the grammar has a pointless empty iteration.
  const warnings: string[] = [];
  for (const nt of grammar.nonterminals) {
    for (const prod of nt.productions) {
      if (!prod.kind) continue;
      const body = prod.rhs.filter(s => !(s.kind === 'nt' && s.nt === nt));
      const allNullable = body.every(s => (s.kind === 'term' ? false : nullable.get(s.nt.id)));
      if (body.length > 0 && allNullable) {
        warnings.push(`'${nt.name}' has a repetition body that can match empty input; empty iterations are dropped`);
      }
    }
  }

  const startPrime: Nonterminal = { id: -1, name: "$accept", transparent: false, productions: [] };
  const startProd: Production = { id: -1, lhs: startPrime, rhs: [{ kind: 'nt', nt: grammar.start }] };

  /** FIRST of a symbol sequence, and whether it can be empty. */
  const firstOf = (seq: SymbolRef[]): { set: Set<number>; nullable: boolean } => {
    const set = new Set<number>();
    for (const s of seq) {
      if (s.kind === 'term') { set.add(s.term.id); return { set, nullable: false }; }
      for (const t of first.get(s.nt.id)!) set.add(t);
      if (!nullable.get(s.nt.id)) return { set, nullable: false };
    }
    return { set, nullable: true };
  };

  // ---- LR(0) automaton: states are kernel item sets ----
  type KernelItem = { prod: Production; dot: number };
  const kernelKey = (items: KernelItem[]) => items.map(k => `${k.prod.id}:${k.dot}`).sort().join('|');
  const states: KernelItem[][] = [];
  const stateIndex = new Map<string, number>();
  const transitions = new Map<number, Map<string, number>>();

  const addState = (kernel: KernelItem[]): number => {
    const key = kernelKey(kernel);
    const existing = stateIndex.get(key);
    if (existing !== undefined) return existing;
    const id = states.length;
    states.push(kernel);
    stateIndex.set(key, id);
    return id;
  };

  const closure0 = (kernel: KernelItem[]): KernelItem[] => {
    const seen = new Map<string, KernelItem>();
    for (const k of kernel) seen.set(`${k.prod.id}:${k.dot}`, k);
    const queue = [...seen.values()];
    while (queue.length) {
      const item = queue.pop()!;
      const sym = item.prod.rhs[item.dot];
      if (!sym || sym.kind !== 'nt') continue;
      for (const prod of sym.nt.productions) {
        const key = `${prod.id}:0`;
        if (!seen.has(key)) {
          const next = { prod, dot: 0 };
          seen.set(key, next);
          queue.push(next);
        }
      }
    }
    return [...seen.values()];
  };

  addState([{ prod: startProd, dot: 0 }]);
  for (let i = 0; i < states.length; i++) {
    const bySymbol = new Map<string, { items: KernelItem[] }>();
    for (const item of closure0(states[i])) {
      const sym = item.prod.rhs[item.dot];
      if (!sym) continue;
      const key = symbolKey(sym);
      let entry = bySymbol.get(key);
      if (!entry) { entry = { items: [] }; bySymbol.set(key, entry); }
      entry.items.push({ prod: item.prod, dot: item.dot + 1 });
    }
    const row = new Map<string, number>();
    transitions.set(i, row);
    for (const [key, entry] of bySymbol) row.set(key, addState(entry.items));
  }

  // ---- LALR lookaheads: spontaneous generation and propagation ----
  const HASH = -1; // the '#' lookahead used only to discover propagation links
  const itemKey = (prod: Production, dot: number) => `${prod.id}:${dot}`;
  const lookaheads: Set<number>[][] = states.map(k => k.map(() => new Set<number>()));
  const propagation: { toState: number; toKernel: number }[][][] = states.map(k => k.map(() => []));

  interface LookaheadItem { prod: Production; dot: number; las: Set<number> }

  /** Expands one seed item, collecting lookahead sets per closure item. */
  const expandLookaheads = (seeds: LookaheadItem[]): Map<string, LookaheadItem> => {
    const sets = new Map<string, LookaheadItem>();
    const queue: LookaheadItem[] = [];
    for (const seed of seeds) {
      const key = itemKey(seed.prod, seed.dot);
      const entry = sets.get(key);
      if (entry) { for (const la of seed.las) entry.las.add(la); }
      else { sets.set(key, seed); queue.push(seed); }
    }
    while (queue.length) {
      const item = queue.pop()!;
      const sym = item.prod.rhs[item.dot];
      if (!sym || sym.kind !== 'nt') continue;
      const rest = firstOf(item.prod.rhs.slice(item.dot + 1));
      for (const prod of sym.nt.productions) {
        const key = itemKey(prod, 0);
        let entry = sets.get(key);
        if (!entry) { entry = { prod, dot: 0, las: new Set() }; sets.set(key, entry); queue.push(entry); }
        const before = entry.las.size;
        for (const t of rest.set) entry.las.add(t);
        if (rest.nullable) for (const la of item.las) entry.las.add(la);
        if (entry.las.size !== before && !queue.includes(entry)) queue.push(entry);
      }
    }
    return sets;
  };

  for (let i = 0; i < states.length; i++) {
    for (let ki = 0; ki < states[i].length; ki++) {
      const start = states[i][ki];
      const sets = expandLookaheads([{ prod: start.prod, dot: start.dot, las: new Set([HASH]) }]);
      for (const entry of sets.values()) {
        const sym = entry.prod.rhs[entry.dot];
        if (!sym) continue;
        const toState = transitions.get(i)!.get(symbolKey(sym));
        if (toState === undefined) continue;
        const toKernel = states[toState].findIndex(k => k.prod === entry.prod && k.dot === entry.dot + 1);
        if (toKernel < 0) continue;
        for (const la of entry.las) {
          if (la === HASH) propagation[i][ki].push({ toState, toKernel });
          else lookaheads[toState][toKernel].add(la);
        }
      }
    }
  }

  // The start item looks ahead at the end of input.
  lookaheads[0][0].add(0);
  let propagating = true;
  while (propagating) {
    propagating = false;
    for (let i = 0; i < states.length; i++) {
      for (let ki = 0; ki < states[i].length; ki++) {
        const source = lookaheads[i][ki];
        if (source.size === 0) continue;
        for (const link of propagation[i][ki]) {
          const target = lookaheads[link.toState][link.toKernel];
          for (const la of source) {
            if (!target.has(la)) { target.add(la); propagating = true; }
          }
        }
      }
    }
  }

  // ---- ACTION and GOTO ----
  const actions = new Map<number, Map<number, LrAction>>();
  const actionLists = new Map<number, Map<number, LrAction[]>>();
  const gotos = new Map<number, Map<number, number>>();
  const conflicts: LrConflict[] = [];

  const recordAction = (state: number, termId: number, action: LrAction) => {
    let listRow = actionLists.get(state);
    if (!listRow) { listRow = new Map(); actionLists.set(state, listRow); }
    const list = listRow.get(termId) ?? [];
    if (list.some(a => actionLabel(a) === actionLabel(action))) return;

    const row = actions.get(state)!;
    const existing = row.get(termId);
    if (!existing) {
      list.push(action);
      listRow.set(termId, list);
      row.set(termId, action);
      return;
    }

    // Explicit DSL precedence / associativity resolves conflicts statically AND
    // prunes the losing action from actionLists so GLR does not fork on it.
    const resolveWithPrec = (a: LrAction, b: LrAction): { winner: LrAction | null; prune: boolean } | null => {
      const term = termId === 0 ? undefined : grammar.terminalById(termId);
      if (a.type === 'shift' && b.type === 'reduce') {
        const sPrec = term?.precedence;
        const rPrec = b.prod.precedence;
        if (sPrec !== undefined && rPrec !== undefined) {
          if (sPrec > rPrec) return { winner: a, prune: true };
          if (rPrec > sPrec) return { winner: b, prune: true };
          const assoc = b.prod.associativity ?? term?.associativity;
          if (assoc === 'left') return { winner: b, prune: true };
          if (assoc === 'right') return { winner: a, prune: true };
          if (assoc === 'none') return { winner: null, prune: true };
        }
      } else if (a.type === 'reduce' && b.type === 'shift') {
        return resolveWithPrec(b, a);
      } else if (a.type === 'reduce' && b.type === 'reduce') {
        const aPrec = a.prod.precedence;
        const bPrec = b.prod.precedence;
        if (aPrec !== undefined && bPrec !== undefined && aPrec !== bPrec) {
          return { winner: aPrec > bPrec ? a : b, prune: true };
        }
      }
      return null;
    };

    const precDecision = resolveWithPrec(existing, action);
    if (precDecision) {
      if (precDecision.winner === null) {
        row.delete(termId);
        listRow.set(termId, []);
      } else {
        row.set(termId, precDecision.winner);
        listRow.set(termId, [precDecision.winner]);
      }
      return;
    }

    list.push(action);
    listRow.set(termId, list);

    // Fallback resolution: accept > shift > the earlier production (PEG order).
    let resolved: LrAction;
    if (existing.type === 'accept') resolved = existing;
    else if (action.type === 'accept') resolved = action;
    else if (existing.type === 'shift') resolved = existing;
    else if (action.type === 'shift') resolved = action;
    else resolved = existing.prod.id <= action.prod.id ? existing : action;
    row.set(termId, resolved);
    conflicts.push({
      state,
      terminal: termId === 0 ? '$' : (grammar.terminalById(termId)?.name ?? String(termId)),
      existing: actionLabel(existing),
      incoming: actionLabel(action),
      resolved: actionLabel(resolved),
    });
  };

  for (let i = 0; i < states.length; i++) {
    actions.set(i, new Map());
    const gotoRow = new Map<number, number>();
    gotos.set(i, gotoRow);

    // Shifts and GOTOs from the LR(0) transitions.
    for (const [key, target] of transitions.get(i)!) {
      const id = parseInt(key.slice(1), 10);
      if (key.startsWith('t')) recordAction(i, id, { type: 'shift', state: target });
      else gotoRow.set(id, target);
    }

    // Reduces from the kernel lookaheads expanded through the closure.
    const seeds: LookaheadItem[] = states[i].map((k, ki) => ({ prod: k.prod, dot: k.dot, las: new Set(lookaheads[i][ki]) }));
    for (const entry of expandLookaheads(seeds).values()) {
      if (entry.dot !== entry.prod.rhs.length) continue;
      if (entry.prod === startProd) {
        for (const la of entry.las) recordAction(i, la, { type: 'accept' });
        continue;
      }
      for (const la of entry.las) recordAction(i, la, { type: 'reduce', prod: entry.prod });
    }
  }

  return { actions, actionLists, gotos, stateCount: states.length, conflicts, warnings };
}
// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

export interface LrReuseEntry {
  node: ProtoNode;
  entryState: number;
  ntId: number;
  gotoState: number;
  newStart: number;
  newEnd: number;
}

export interface LrReuseIndex {
  /** Keyed by newStart offset -> list of reusable subtrees starting there (largest first). */
  byOffset: Map<number, LrReuseEntry[]>;
}

/**
 * Walks a previous clean/partial parse tree and indexes subtrees whose entire
 * span is strictly outside [editStart, editOldEnd] (with shifted coordinates
 * for subtrees after the edit).
 */
export function buildLrReuseIndex(
  root: ProtoNode,
  table: LrTable,
  editStart: number,
  editOldEnd: number,
  editNewEnd: number,
): LrReuseIndex {
  const byOffset = new Map<number, LrReuseEntry[]>();
  const delta = editNewEnd - editOldEnd;

  const visit = (node: ProtoNode, oldStart: number): void => {
    const oldEnd = oldStart + node.width;
    if (node.width > 0 && !node.hasError && node.entryState !== undefined && node.ntId !== undefined) {
      // Require strict separation from the edited span so boundary trivia,
      // longest-match lexing and lookahead tokens are untouched.
      const before = oldEnd < editStart;
      const after = oldStart > editOldEnd;
      if (before || after) {
        const gotoState = table.gotos.get(node.entryState)?.get(node.ntId);
        if (gotoState !== undefined) {
          const newStart = before ? oldStart : oldStart + delta;
          const newEnd = before ? oldEnd : oldEnd + delta;
          let list = byOffset.get(newStart);
          if (!list) {
            list = [];
            byOffset.set(newStart, list);
          }
          list.push({ node, entryState: node.entryState, ntId: node.ntId, gotoState, newStart, newEnd });
          // Don't recurse inside a reusable subtree: skipping the largest node
          // saves the most work.
          return;
        }
      }
    }
    // Overlaps the edit (or is transparent/non-reusable): descend into children.
    let childOffset = oldStart;
    for (let i = 0; i < node.children.length; i++) {
      const child = node.children[i];
      if (childOffset <= editOldEnd && childOffset + child.width >= editStart) {
        visit(child, childOffset);
      } else {
        visit(child, childOffset);
      }
      childOffset += child.width;
    }
  };

  visit(root, 0);
  // Sort each bucket largest-first so the parser prefers skipping big subtrees.
  for (const list of byOffset.values()) {
    if (list.length > 1) list.sort((a, b) => b.node.width - a.node.width);
  }
  return { byOffset };
}

export interface LrParseResult {
  ok: boolean;
  node: ProtoNode | null;
  offset: number;
  error?: string;
  /** GLR statistics: branches forked and branches merged. */
  forks?: number;
  merges?: number;
  /** Number of untouched subtrees skipped via incremental reuse. */
  reusedSubtrees?: number;
  /** Recovered errors: where the parser skipped text and where it resumed. */
  errors?: { offset: number; recoveredOffset: number; message: string }[];
}

/**
/**
 * GLR driver: keeps a set of parse branches. Branches fork on table conflicts
 * and merge when they reach the same state stack (ambiguity packing keeps the
 * branch that consumed more input). Reducing to an already visited
 * configuration is a cycle (e.g. a nullable loop body), so it is dropped.
 *
 * Branches mutate in place; only a fork copies one. The cycle set resets on
 * every shift, because a cycle cannot cross a shift (configurations include
 * the offset, which only grows).
 *
 * On a dead end, panic-mode recovery resumes the furthest branches: it skips
 * text until the parser state expects a terminal that matches, records a
 * recovered error, and continues. Unlike PEG recovery, this never re-parses
 * candidates speculatively - it only tests the expected terminal set.
 */
export function parseLr(grammar: LrGrammar, table: LrTable, text: string, reuse?: LrReuseIndex): LrParseResult {
  // Interned state-stack trie (GSS backbone): equal state stacks share the
  // exact same StateNode and integer id, so branch merging is O(1) with no
  // `states.join(',')` string allocations.
  interface StateNode {
    readonly id: number;
    readonly state: number;
    readonly depth: number; // 0 for initial state 0
    readonly parent: StateNode | null;
    children: Map<number, StateNode> | null;
  }

  // Persistent linked list of shifted/reduced node entries: cloning a branch
  // is O(1) with no array copy.
  interface NodeFrame {
    readonly parent: NodeFrame | null;
    readonly nodes: ProtoNode[];
  }

  let nextStateNodeId = 1;
  const rootState: StateNode = { id: nextStateNodeId++, state: 0, depth: 0, parent: null, children: null };
  const pushState = (parent: StateNode, state: number): StateNode => {
    let children = parent.children;
    if (children === null) {
      children = new Map<number, StateNode>();
      parent.children = children;
    }
    let child = children.get(state);
    if (child === undefined) {
      child = { id: nextStateNodeId++, state, depth: parent.depth + 1, parent, children: null };
      children.set(state, child);
    }
    return child;
  };
  const popState = (node: StateNode, count: number): StateNode => {
    let cur = node;
    for (let i = 0; i < count; i++) cur = cur.parent!;
    return cur;
  };
  const collectFrames = (frame: NodeFrame | null): ProtoNode[][] => {
    const out: ProtoNode[][] = [];
    for (let cur = frame; cur !== null; cur = cur.parent) out.push(cur.nodes);
    out.reverse();
    return out;
  };
  const mergeKeyStride = text.length + 1;
  const branchMergeKey = (b: Branch): number | string => {
    // Use exact integer arithmetic whenever it fits in IEEE-754 safe range.
    const id = b.stack.id;
    return id < 8_000_000 && mergeKeyStride < 1_000_000_000
      ? id * mergeKeyStride + b.offset
      : `${id}:${b.offset}`;
  };

  interface Branch {
    stack: StateNode;
    frame: NodeFrame | null;
    offset: number;
    /** Configurations (state stack + offset) reached since the last shift. */
    visited: Set<string>;
    /** Skipped text not yet attached to the tree. */
    pending: ProtoNode | null;
    errors: { offset: number; recoveredOffset: number; message: string }[];
    /** Cumulative recovery penalty (0 for clean parses); lower wins on merges. */
    errorCost: number;
    /** Per-branch snapshots for stateful external scanners (null when unused). */
    scannerStates: Map<string, any> | null;
  }

  const hasExternalScanners = grammar.externalScanners.size > 0;
  const initScannerStates = (): Map<string, any> | null => {
    if (!hasExternalScanners) return null;
    const states = new Map<string, any>();
    for (const [name, scanner] of grammar.externalScanners) {
      states.set(name, scanner.createState());
    }
    return states;
  };
  const cloneScannerStates = (states: Map<string, any> | null): Map<string, any> | null => {
    if (states === null) return null;
    const copy = new Map<string, any>();
    for (const [name, value] of states) {
      const scanner = grammar.externalScanners.get(name);
      copy.set(name, scanner?.cloneState ? scanner.cloneState(value) : value);
    }
    return copy;
  };

  const triviaMemo = new Map<string, any>();
  // The same offset is trivia-scanned by many branches and steps.
  const triviaEndCache = new Map<number, number>();
  const skipTrivia = (o: number): number => {
    const cached = triviaEndCache.get(o);
    if (cached !== undefined) return cached;
    const trivia = SyntaxElement.defaultLeadingTrivia;
    if (trivia === undefined) return o;
    let at = o;
    for (;;) {
      const m = matchTrivia(trivia, text, at, triviaMemo);
      if (m === null || m === at) break;
      at = m;
    }
    triviaEndCache.set(o, at);
    return at;
  };

  const MAX_BRANCHES = 256;
  const MAX_STEPS = 100_000;
  const MAX_RECOVERY_BRANCHES = 8;
  const MAX_RECOVERED_ERRORS = 16;
  const MAX_INSERTIONS = 8;
  const MAX_INSERTION_CANDIDATES = 6;
  const MAX_INSERTION_DEPTHS = 4;
  const MAX_RECOVERY_FORKS = 1;
  // Tree-sitter-inspired error cost model: lower cost wins during branch
  // merging and candidate ranking.
  const ERROR_COST_BASE = 500;
  const ERROR_COST_INSERT = 110;
  const ERROR_COST_SKIP_CHAR = 2;
  const ERROR_COST_UNWIND_FRAME = 100;
  const MAX_RECOVERY_COST_SLACK = 1500;
  /** Failures this close to the previous one are one broken region. */
  const STICKY_ERROR_GAP = 8;
  const EMPTY_VISITED: Set<string> = new Set();

  const expectedNames = (row: Map<number, LrAction>): string =>
    [...row.keys()].map(id => (id === 0 ? '$' : grammar.terminalById(id)?.name ?? String(id))).join(', ');

  /**
   * Adds an error, merging it into the previous one when the regions are
   * close (STICKY_ERROR_GAP): nearby failures are one broken region, as in
   * tree-sitter's single ERROR node.
   */
  const appendError = (
    errors: { offset: number; recoveredOffset: number; message: string }[],
    next: { offset: number; recoveredOffset: number; message: string },
  ): { offset: number; recoveredOffset: number; message: string }[] => {
    const last = errors[errors.length - 1];
    if (last && next.offset <= last.recoveredOffset + STICKY_ERROR_GAP) {
      return [...errors.slice(0, -1), {
        offset: last.offset,
        recoveredOffset: Math.max(last.recoveredOffset, next.recoveredOffset),
        message: last.message,
      }];
    }
    return [...errors, next];
  };

  // Cache terminal matches per (lexOffset, termId) and resolved best-terminal
  // lists per (state, lexOffset): many GLR branches share the same state and offset.
  const termMatchCache = new Map<number, Map<number, number | null>>();
  const bestTermsCache = new Map<number | string, { term: Terminal; end: number }[]>();
  const trailEndCache = new Map<number, number | null>();
  const matchTerminalCached = (term: Terminal, lexOffset: number, scannerStates: Map<string, any> | null = null): { end: number; nextState?: any } | null => {
    if (term.external) {
      const scanner = term.external;
      const baseState = scannerStates?.get(scanner.name) ?? scanner.createState();
      const workingState = scanner.cloneState ? scanner.cloneState(baseState) : baseState;
      const match = scanner.scan(text, lexOffset, workingState);
      if (!match || match.width < 0 || lexOffset + match.width > text.length) return null;
      return { end: lexOffset + match.width, nextState: match.state !== undefined ? match.state : workingState };
    }
    let atOffset = termMatchCache.get(lexOffset);
    if (atOffset === undefined) {
      atOffset = new Map<number, number | null>();
      termMatchCache.set(lexOffset, atOffset);
    }
    const cached = atOffset.get(term.id);
    if (cached !== undefined) return cached === null ? null : { end: cached };
    const end = matchTerminal(term, text, lexOffset);
    atOffset.set(term.id, end);
    return end === null ? null : { end };
  };

  const getStateLexer = (stateId: number, row: Map<number, LrAction>): LrStateLexer => {
    let lexers = table.stateLexers;
    if (lexers === undefined) {
      lexers = new Map<number, LrStateLexer>();
      table.stateLexers = lexers;
    }
    let lexer = lexers.get(stateId);
    if (lexer !== undefined) return lexer;
    const byFirstChar = new Map<number, Terminal[]>();
    const fallback: Terminal[] = [];
    let hasEof = false;
    const addChar = (code: number, term: Terminal) => {
      let list = byFirstChar.get(code);
      if (!list) { list = []; byFirstChar.set(code, list); }
      list.push(term);
    };
    const addLiteralStart = (lit: string, ci: boolean, term: Terminal): boolean => {
      if (lit.length === 0) return false;
      const ch = lit[0];
      if (ci) {
        addChar(ch.toLowerCase().charCodeAt(0), term);
        const up = ch.toUpperCase().charCodeAt(0);
        if (up !== ch.toLowerCase().charCodeAt(0)) addChar(up, term);
      } else {
        addChar(ch.charCodeAt(0), term);
      }
      return true;
    };
    const indexPattern = (p: any, term: Terminal, ci: boolean = false): boolean => {
      if (p === undefined || p === null) return false;
      if (p.__isTokenMarker) return indexPattern(p.pattern, term, ci);
      if (typeof p === 'string') return addLiteralStart(p, ci, term);
      if (p.__isLiteralExp || (typeof p === 'object' && 'literal' in p && 'pattern' in p)) {
        const lit = p.literal;
        if (lit instanceof RegExp) return addLiteralStart(lit.source, true, term);
        if (typeof lit === 'string') return addLiteralStart(lit, ci, term);
        return false;
      }
      if (typeof p === 'object' && p.type) {
        switch (p.type) {
          case 'literal':
            return indexPattern(p.value, term, false);
          case 'caseInsensitiveLiteral':
            return indexPattern(p.value, term, true);
          case 'literalMatch':
            return indexPattern(p.value, term, false);
          case 'caseInsensitiveLiteralMatch':
            return indexPattern(p.value, term, true);
          default:
            return false;
        }
      }
      return false;
    };
    for (const termId of row.keys()) {
      if (termId === 0) { hasEof = true; continue; }
      const term = grammar.terminalById(termId);
      if (!term) continue;
      if (indexPattern(term.pattern, term)) continue;
      fallback.push(term);
    }
    lexer = { byFirstChar, fallback, hasEof };
    lexers.set(stateId, lexer);
    return lexer;
  };

  /** All terminals achieving the longest match among those this state expects. */
  const bestTerminals = (
    row: Map<number, LrAction>,
    lexOffset: number,
    stateId?: number,
    scannerStates: Map<string, any> | null = null,
  ): { term: Terminal; end: number; nextState?: any }[] => {
    const cacheKey = stateId !== undefined && !hasExternalScanners
      ? (stateId < 8_000_000 && mergeKeyStride < 1_000_000_000 ? stateId * mergeKeyStride + lexOffset : `${stateId}:${lexOffset}`)
      : undefined;
    if (cacheKey !== undefined) {
      const cached = bestTermsCache.get(cacheKey);
      if (cached !== undefined) return cached;
    }
    let bestEnd = -1;
    const matches: { term: Terminal; end: number; nextState?: any }[] = [];
    const testCandidate = (term: Terminal) => {
      const res = matchTerminalCached(term, lexOffset, scannerStates);
      if (res === null) return;
      const end = res.end;
      if (end > bestEnd) {
        matches.length = 0;
        matches.push({ term, end, ...(res.nextState !== undefined ? { nextState: res.nextState } : {}) });
        bestEnd = end;
      } else if (end === bestEnd && term.key !== 'eof') {
        // Keep all tied longest matches so GLR explores both keyword and
        // identifier interpretations instead of picking map insertion order.
        matches.push({ term, end, ...(res.nextState !== undefined ? { nextState: res.nextState } : {}) });
      }
    };
    if (stateId !== undefined) {
      const lexer = getStateLexer(stateId, row);
      if (lexOffset < text.length) {
        const bucket = lexer.byFirstChar.get(text.charCodeAt(lexOffset));
        if (bucket !== undefined) {
          for (let i = 0; i < bucket.length; i++) testCandidate(bucket[i]);
        }
      }
      for (let i = 0; i < lexer.fallback.length; i++) testCandidate(lexer.fallback[i]);
      if (lexer.hasEof && lexOffset === text.length && bestEnd < lexOffset) {
        matches.length = 0;
        matches.push({ term: EOF_TERMINAL, end: lexOffset });
        bestEnd = lexOffset;
      }
    } else {
      for (const termId of row.keys()) {
        if (termId === 0) {
          if (lexOffset === text.length && bestEnd < lexOffset) {
            matches.length = 0;
            matches.push({ term: EOF_TERMINAL, end: lexOffset });
            bestEnd = lexOffset;
          }
          continue;
        }
        const term = grammar.terminalById(termId);
        if (term) testCandidate(term);
      }
    }
    if (matches.length > 1) {
      // Prefer literal / keyword terminals over regexes when tied.
      const isSpecific = (t: Terminal) => t.key.startsWith('lit:') || t.key.startsWith('ci:') || t.key.startsWith('lm:');
      matches.sort((a, b) => Number(isSpecific(b.term)) - Number(isSpecific(a.term)));
    }
    if (cacheKey !== undefined) bestTermsCache.set(cacheKey, matches);
    return matches;
  };

  /** Single best terminal (prefers literals/keywords over regexes on ties). */
  const bestTerminal = (
    row: Map<number, LrAction>,
    lexOffset: number,
    scannerStates: Map<string, any> | null = null,
  ): { term: Terminal; end: number; nextState?: any } | null => {
    const all = bestTerminals(row, lexOffset, undefined, scannerStates);
    return all.length > 0 ? all[0] : null;
  };

  const cloneBranch = (b: Branch): Branch => ({
    stack: b.stack,
    frame: b.frame,
    offset: b.offset,
    visited: b.visited === EMPTY_VISITED ? EMPTY_VISITED : new Set(b.visited),
    pending: b.pending,
    errors: b.errors,
    errorCost: b.errorCost,
    scannerStates: cloneScannerStates(b.scannerStates),
  });

  /**
   * Applies one action to the branch in place. Returns false when the action is
   * impossible (a cycle). Sets `accepted` for the accept action.
   */
  const applyAction = (
    b: Branch,
    action: LrAction,
    term: Terminal,
    end: number,
    lexOffset: number,
    accepted: { value: boolean },
    inserted = false,
    nextScannerState?: any,
  ): boolean => {
    if (action.type === 'accept') {
      accepted.value = true;
      return true;
    }
    if (action.type === 'shift') {
      // An inserted token is zero-width and marked, so the editor can point at
      // exactly where text is missing.
      if (inserted) {
        b.frame = { parent: b.frame, nodes: [{ type: `missing ${term.name}`, children: [], value: '', width: 0 }] };
      } else {
        if (term.external && nextScannerState !== undefined) {
          if (b.scannerStates === null) b.scannerStates = initScannerStates() ?? new Map<string, any>();
          b.scannerStates.set(term.external.name, nextScannerState);
        }
        // Trivia skipped before this token is kept in the tree as its own node,
        // so node widths add up to the document length.
        const triviaWidth = lexOffset - b.offset;
        const terminal: ProtoNode = { type: term.name, children: [], value: text.slice(lexOffset, end), width: end - lexOffset };
        const entry: ProtoNode[] = triviaWidth > 0
          ? [{ type: 'LeadingTrivia', children: [], value: text.slice(b.offset, lexOffset), width: triviaWidth }, terminal]
          : [terminal];
        b.offset = end;
        // Trailing trivia belongs to this token (Roslyn's line rule), not to
        // the next one's leading trivia.
        const trailing = SyntaxElement.defaultTrailingTrivia;
        if (trailing !== undefined) {
          let trailEnd = trailEndCache.get(end);
          if (trailEnd === undefined) {
            trailEnd = matchTrivia(trailing, text, end, triviaMemo);
            trailEndCache.set(end, trailEnd);
          }
          if (trailEnd !== null && trailEnd > end) {
            entry.push({ type: 'TrailingTrivia', children: [], value: text.slice(end, trailEnd), width: trailEnd - end });
            b.offset = trailEnd;
          }
        }
        b.frame = { parent: b.frame, nodes: entry };
      }
      b.stack = pushState(b.stack, action.state);
      b.visited = EMPTY_VISITED;
      return true;
    }

    // Reduce. Everything that can fail is checked before mutating, so a
    // failed action leaves the branch untouched (the caller may still use it).
    const prod = action.prod;
    if (prod.kind === 'predicate') {
      // Zero-width lookahead: keep the path only when the guard matches
      // (assert) or fails (not) at the current offset, after leading trivia.
      const guardOk = matchSequence(prod.guard ?? [], skipTrivia(b.offset)) !== null;
      if (prod.predicate === 'not' ? guardOk : !guardOk) return false;
      // Falls through: the empty production still pushes its goto state.
    }
    const count = prod.rhs.length;
    const baseStack = popState(b.stack, count);
    const gotoState = table.gotos.get(baseStack.state)?.get(prod.lhs.id);
    if (gotoState === undefined) return false;
    const nextStack = pushState(baseStack, gotoState);
    const configKey = `${nextStack.id}:${b.offset}`;
    if (b.visited.has(configKey)) return false;

    const raw: ProtoNode[][] = count > 0 ? new Array(count) : [];
    let frameCursor = b.frame;
    for (let i = count - 1; i >= 0; i--) {
      raw[i] = frameCursor!.nodes;
      frameCursor = frameCursor!.parent;
    }
    // Required in separated lists: enforced only when the list has items.
    // Checked before mutating so a failed check leaves the branch intact.
    if (prod.requiredMarkers) {
      const listNode = raw.flat().find(c => c.type === 'zeroOrMore');
      const markers = listNode ? listNode.children.filter(c => c.type.startsWith('#')).map(c => c.type) : [];
      if (markers.length > 0 && prod.requiredMarkers.some(m => !markers.includes(m))) return false;
    }
    let children = count === 0 ? [] : count === 1 ? raw[0] : raw.flat();
    let width = 0;
    for (let i = 0; i < children.length; i++) width += children[i].width;
    // The skipped text belongs inside the next reduced node.
    if (b.pending) {
      children = [b.pending, ...children];
      width += b.pending.width;
    }

    let outNodes: ProtoNode[];
    if (prod.kind === 'list') {
      const nodeType = prod.nodeType ?? 'list';
      const lead = children[0];
      if (lead && lead.type === nodeType) {
        const merged = [...lead.children, ...children.slice(1)];
        const hasError = !!lead.hasError || children.slice(1).some(c => c.hasError || c.type === 'error_node');
        outNodes = [{ type: nodeType, children: merged, width: lead.width + children.slice(1).reduce((w, c) => w + c.width, 0), ...(hasError ? { hasError: true } : {}) }];
      } else if (children.length > 0) {
        const hasError = children.some(c => c.hasError || c.type === 'error_node');
        outNodes = [{ type: nodeType, children, width, ...(hasError ? { hasError: true } : {}) }];
      } else {
        outNodes = [];
      }
    } else if (prod.lhs.transparent) {
      outNodes = children;
    } else {
      const hasError = !!b.pending || children.some(c => c.hasError || c.type === 'error_node');
      const node: ProtoNode = {
        type: prod.lhs.name,
        children,
        width,
        entryState: baseStack.state,
        ntId: prod.lhs.id,
        ...(hasError ? { hasError: true } : {}),
      };
      // Resolve `As("label")` fields, addressed by RHS symbol index.
      if (prod.labels && raw.length > 0) {
        const fields: Record<string, ProtoNode> = {};
        for (const [idx, label] of prod.labels) {
          const entry = raw[idx];
          const child = entry?.[entry.length - 1];
          if (child) fields[label] = child;
        }
        if (Object.keys(fields).length > 0) node.fields = fields;
      }
      outNodes = [node];
    }

    b.stack = nextStack;
    b.frame = { parent: frameCursor, nodes: outNodes };
    b.pending = null;
    if (b.visited === EMPTY_VISITED) b.visited = new Set();
    b.visited.add(configKey);
    return true;
  };

  let branches: Branch[] = [{
    stack: rootState,
    frame: null,
    offset: 0,
    visited: EMPTY_VISITED,
    pending: null,
    errors: [],
    errorCost: 0,
    scannerStates: initScannerStates(),
  }];
  let furthest = 0;
  let forks = 0;
  let merges = 0;
  let reusedSubtrees = 0;

  const finish = (b: Branch): LrParseResult => {
    let node = b.frame?.nodes[0] ?? null;
    if (node && b.pending) {
      node = { ...node, children: [b.pending, ...node.children], width: node.width + b.pending.width };
    }
    node = stripMarkers(node);
    return { ok: true, node, offset: b.offset, forks, merges, reusedSubtrees, errors: b.errors };
  };

  /**
   * Bounded recursive matcher for Not/Assert guards. Returns the end offset
   * when the symbol sequence matches at `offset`, else null. Nonterminals try
   * their productions in order (PEG-style), bounded by a step budget so a
   * pathological guard cannot hang the parse.
   */
  const matchSequence = (refs: SymbolRef[], offset: number): number | null => {
    const memo = new Map<string, number | null>();
    let budget = 5000;
    const matchFrom = (idx: number, at: number): number | null => {
      if (idx === refs.length) return at;
      if (budget-- <= 0) return null;
      const ref = refs[idx];
      if (ref.kind === 'term') {
        const lex = skipTrivia(at);
        const end = matchTerminal(ref.term, text, lex);
        return end === null ? null : matchFrom(idx + 1, end);
      }
      const key = `${ref.nt.id}@${at}:${idx}`;
      if (memo.has(key)) {
        const cached = memo.get(key)!;
        return cached === null ? null : matchFrom(idx + 1, cached);
      }
      for (const prod of ref.nt.productions) {
        const prodRefs: SymbolRef[] = [...prod.rhs, ...refs.slice(idx + 1)];
        const end = matchProd(prodRefs, at);
        if (end !== null) {
          memo.set(key, end);
          return end;
        }
      }
      memo.set(key, null);
      return null;
    };
    // Matches one production body followed by the remaining refs.
    const matchProd = (prodRefs: SymbolRef[], at: number): number | null => {
      if (prodRefs.length === 0) return at;
      if (budget-- <= 0) return null;
      const [head, ...rest] = prodRefs;
      if (head.kind === 'term') {
        const lex = skipTrivia(at);
        const end = matchTerminal(head.term, text, lex);
        return end === null ? null : matchProd(rest, end);
      }
      for (const prod of head.nt.productions) {
        const end = matchProd([...prod.rhs, ...rest], at);
        if (end !== null) return end;
      }
      return null;
    };
    return matchFrom(0, offset);
  };

  for (let step = 0; step < MAX_STEPS; step++) {
    const next: Branch[] = [];
    const merged = new Map<number | string, number>();
    const accepted = { value: false };
    let acceptedBranch: Branch | null = null;

    for (const branch of branches) {
      // Incremental subtree reuse: if a clean untouched subtree from the
      // previous parse starts at this exact offset with the same LR entry state,
      // skip straight over it in O(1) instead of re-shifting/re-reducing.
      if (reuse && branch.pending === null) {
        const bucket = reuse.byOffset.get(branch.offset);
        if (bucket !== undefined) {
          let hit: LrReuseEntry | undefined;
          for (let i = 0; i < bucket.length; i++) {
            const cand = bucket[i];
            if (cand.entryState === branch.stack.state && cand.newEnd <= text.length) {
              hit = cand;
              break;
            }
          }
          if (hit !== undefined) {
            const nextState = pushState(branch.stack, hit.gotoState);
            branch.stack = nextState;
            branch.frame = { parent: branch.frame, nodes: [hit.node] };
            branch.offset = hit.newEnd;
            branch.visited = EMPTY_VISITED;
            furthest = Math.max(furthest, hit.newEnd);
            reusedSubtrees++;
            const key = branchMergeKey(branch);
            const existing = merged.get(key);
            if (existing === undefined) {
              merged.set(key, next.length);
              next.push(branch);
            } else {
              merges++;
              if (
                branch.errorCost < next[existing].errorCost ||
                (branch.errorCost === next[existing].errorCost && branch.errors.length < next[existing].errors.length)
              ) {
                next[existing] = branch;
              }
            }
            continue;
          }
        }
      }
      const row = table.actions.get(branch.stack.state);
      if (!row) continue;
      const lexOffset = skipTrivia(branch.offset);
      furthest = Math.max(furthest, lexOffset);
      const stateActions = table.actionLists.get(branch.stack.state);
      const bestList = bestTerminals(row, lexOffset, branch.stack.state, branch.scannerStates);
      if (bestList.length === 0 || !stateActions) continue;

      const actionsToRun: { term: Terminal; end: number; action: LrAction; nextState?: any }[] = [];
      for (const cand of bestList) {
        const list = stateActions.get(cand.term.id);
        if (!list) continue;
        for (const action of list) {
          actionsToRun.push({ term: cand.term, end: cand.end, action, nextState: cand.nextState });
        }
      }
      if (actionsToRun.length === 0) continue;

      const lastActionIndex = actionsToRun.length - 1;
      for (let ai = 0; ai < actionsToRun.length; ai++) {
        const { term, end, action, nextState } = actionsToRun[ai];
        // Clone before mutating so later actions see the original branch;
        // reuse the original only for the final action.
        const b = ai === lastActionIndex ? branch : cloneBranch(branch);
        if (!applyAction(b, action, term, end, lexOffset, accepted, false, nextState)) continue;
        if (accepted.value) { acceptedBranch = b; break; }
        // A single branch with a single action has nothing to merge with.
        if (branches.length === 1 && actionsToRun.length === 1) { next.push(b); continue; }
        const key = branchMergeKey(b);
        const existing = merged.get(key);
        if (existing === undefined) {
          merged.set(key, next.length);
          next.push(b);
        } else {
          merges++;
          // Same state stack and offset: prefer lowest error cost, then fewer errors.
          if (
            b.errorCost < next[existing].errorCost ||
            (b.errorCost === next[existing].errorCost && b.errors.length < next[existing].errors.length)
          ) {
            next[existing] = b;
          }
        }
      }
      if (accepted.value) break;
    }

    if (acceptedBranch) return finish(acceptedBranch);
    if (next.length > 0) {
      forks += Math.max(0, next.length - branches.length);
      branches = next.length > MAX_BRANCHES ? next.slice(0, MAX_BRANCHES) : next;
      continue;
    }

    // ---- Forced accept at end of input ----
    // Nothing left to skip or insert, but the stack cannot reduce to the start
    // symbol (e.g. an unterminated block). An editor still wants the tree, so
    // accept the most complete branch and report the errors it carries.
    const atEof = branches.filter(b => skipTrivia(b.offset) >= text.length);
    if (atEof.length > 0) {
      const best = atEof.reduce((a, b) => (b.stack.depth > a.stack.depth ? b : a));
      const children = collectFrames(best.frame).flat();
      let width = children.reduce((w, c) => w + c.width, 0);
      if (best.pending) {
        children.unshift(best.pending);
        width += best.pending.width;
      }
      const node: ProtoNode | null = children.length === 1
        ? children[0]
        : children.length > 0 ? { type: 'incomplete', children, width } : null;
      const errors = best.errors.length > 0 && best.errors[best.errors.length - 1].offset === best.offset
        ? best.errors
        : appendError(best.errors, { offset: best.offset, recoveredOffset: best.offset, message: 'Unexpected end of input' });
      return { ok: true, node, offset: best.offset, forks, merges, errors };
    }

    // ---- Panic-mode recovery ----
    // Like PEG recovery, search down the state stack: any state on it is a
    // possible resync point, so a dead end inside a nested block can unwind to
    // the enclosing construct instead of giving up.
    // Every live branch is a candidate: rank by furthest progress, then lowest
    // cumulative error cost, then deepest stack.
    const survivors = [...branches]
      .sort((a, b) =>
        skipTrivia(b.offset) - skipTrivia(a.offset) ||
        a.errorCost - b.errorCost ||
        b.stack.depth - a.stack.depth,
      )
      .slice(0, MAX_RECOVERY_BRANCHES);

    let recovered: Branch[] = [];
    for (const branch of survivors) {
      // Materialize stack/frame slices once per recovering branch (rare path).
      const stackNodes: StateNode[] = new Array(branch.stack.depth + 1);
      for (let cur: StateNode | null = branch.stack; cur !== null; cur = cur.parent) {
        stackNodes[cur.depth] = cur;
      }
      const frameList: (NodeFrame | null)[] = new Array(branch.stack.depth + 1);
      frameList[0] = null;
      let fc = branch.frame;
      for (let d = branch.stack.depth; d >= 1; d--) {
        frameList[d] = fc;
        fc = fc ? fc.parent : null;
      }

      // Candidate resync points: the earliest match for each stack depth,
      const furthestHere = skipTrivia(branch.offset);
      // from the top down, within a bounded window, plus token insertions
      // (a missing closer can never be found by skipping text).
      interface Candidate { depth: number; resumeOffset: number; term: Terminal; end: number; insert?: boolean }
      const candidates: Candidate[] = [];
      const WINDOW = 1000;
      const MAX_CANDIDATES = 12;
      for (let depth = stackNodes.length - 1; depth >= 0 && candidates.length < MAX_CANDIDATES; depth--) {
        const row = table.actions.get(stackNodes[depth].state);
        if (!row) continue;
        for (let d = furthestHere; d <= Math.min(text.length, furthestHere + WINDOW); d++) {
          const lexOffset = skipTrivia(d);
          const term = bestTerminal(row, lexOffset);
          if (!term) continue;
          candidates.push({ depth, resumeOffset: lexOffset, term: term.term, end: term.end });
          break;
        }
      }

      const insertions = branch.errors.filter(e => e.offset === e.recoveredOffset).length;
      if (insertions < MAX_INSERTIONS) {
        let added = 0;
        // Insertions at several depths: a missing opener (e.g. `SubShader {`)
        // belongs to an enclosing construct, not to the top of the stack.
        for (let depth = stackNodes.length - 1; depth >= Math.max(0, stackNodes.length - MAX_INSERTION_DEPTHS) && added < MAX_INSERTION_CANDIDATES; depth--) {
          const row = table.actions.get(stackNodes[depth].state);
          if (!row) continue;
          let perDepth = 0;
          for (const termId of row.keys()) {
            if (perDepth >= 2 || added >= MAX_INSERTION_CANDIDATES) break;
            if (termId === 0) continue;
            if (row.get(termId)?.type !== 'shift') continue;
            const term = grammar.terminalById(termId);
            if (!term) continue;
            candidates.push({ depth, resumeOffset: furthestHere, term, end: furthestHere, insert: true });
            perDepth++;
            added++;
          }
        }
      }

      // Score a candidate by how far the parse continues after resuming there.
      const PROBE_STEPS = 400;
      const computeRepairCost = (c: Candidate): number => {
        const unwindFrames = Math.max(0, stackNodes.length - 1 - c.depth);
        const skippedChars = c.insert ? 0 : Math.max(0, c.resumeOffset - furthestHere);
        return (
          ERROR_COST_BASE +
          (c.insert ? ERROR_COST_INSERT : skippedChars * ERROR_COST_SKIP_CHAR) +
          unwindFrames * ERROR_COST_UNWIND_FRAME
        );
      };
      const score = (c: Candidate): number => {
        const probe: Branch = {
          stack: stackNodes[c.depth],
          frame: frameList[c.depth],
          offset: c.resumeOffset,
          visited: new Set(),
          pending: null,
          errors: [],
          errorCost: 0,
          scannerStates: cloneScannerStates(branch.scannerStates),
        };
        const acc = { value: false };
        const startAction = table.actions.get(probe.stack.state)?.get(c.term.id);
        if (!startAction) return -1;
        if (!applyAction(probe, startAction, c.term, c.end, c.resumeOffset, acc, c.insert)) return -1;
        for (let step = 0; step < PROBE_STEPS; step++) {
          if (acc.value) return 1e9;
          const row = table.actions.get(probe.stack.state);
          if (!row) break;
          const lex = skipTrivia(probe.offset);
          const term = bestTerminal(row, lex);
          if (!term) break;
          const action = row.get(term.term.id);
          if (!action) break;
          if (!applyAction(probe, action, term.term, term.end, lex, acc)) break;
        }
        return acc.value ? 1e9 : probe.offset;
      };

      // Rank viable recoveries by probe reachability and repair cost, then
      // prune candidates that exceed the best repair cost by more than the
      // allowed slack (cost-bounded search).
      const evaluated = candidates
        .map(c => {
          const s = score(c);
          const repairCost = computeRepairCost(c);
          return { c, s, repairCost, totalCost: branch.errorCost + repairCost };
        })
        .filter(x => x.s >= 0)
        .sort((a, b) => {
          const aAcc = a.s === 1e9;
          const bAcc = b.s === 1e9;
          if (aAcc !== bAcc) return aAcc ? -1 : 1;
          if (aAcc) return a.totalCost - b.totalCost || a.c.resumeOffset - b.c.resumeOffset;
          // Prefer further progress while penalizing costly unwinds/skips.
          if (b.s !== a.s) return b.s - a.s;
          return a.totalCost - b.totalCost || a.c.resumeOffset - b.c.resumeOffset;
        });
      const bestRepairCost = evaluated[0]?.repairCost ?? Infinity;
      const scored = evaluated
        .filter(x => x.repairCost <= bestRepairCost + MAX_RECOVERY_COST_SLACK)
        .slice(0, MAX_RECOVERY_FORKS);
      if (scored.length === 0) continue;
      // Repeated zero-width recoveries can loop forever; cap them per branch.
      if (branch.errors.length >= MAX_RECOVERED_ERRORS) continue;

      const recoveredMerged = new Map<number | string, number>();
      for (const { c: best, totalCost } of scored) {
        const skippedWidth = best.resumeOffset - furthestHere;
        const row = table.actions.get(stackNodes[best.depth].state)!;
        // Nodes above the resync point are not thrown away: like tree-sitter's
        // ERROR node, they become children of the error region, so the tree
        // still covers the whole document.
        const discarded: ProtoNode[] = [];
        for (let d = best.depth + 1; d < frameList.length; d++) {
          const f = frameList[d];
          if (f) discarded.push(...f.nodes);
        }
        const skippedNode = skippedWidth > 0
          ? { type: 'skipped', children: [], value: text.slice(furthestHere, best.resumeOffset), width: skippedWidth }
          : null;
        const extra = [...discarded, ...(skippedNode ? [skippedNode] : [])];
        let pending = branch.pending;
        if (extra.length > 0) {
          const children = pending && pending.type === 'error_node' ? [...pending.children, ...extra] : extra;
          pending = { type: 'error_node', children, width: children.reduce((w, c) => w + c.width, 0) };
        }
        const recoveredBranch: Branch = {
          stack: stackNodes[best.depth],
          frame: frameList[best.depth],
          offset: best.resumeOffset,
          visited: EMPTY_VISITED,
          pending,
          errors: appendError(branch.errors, {
            offset: furthestHere,
            recoveredOffset: best.resumeOffset,
            message: best.insert
              ? `Syntax error: missing ${best.term.name}`
              : `Syntax error: unexpected ${JSON.stringify(text.slice(best.resumeOffset, best.resumeOffset + 12))} (expected ${expectedNames(row)})`,
          }),
          errorCost: totalCost,
          scannerStates: cloneScannerStates(branch.scannerStates),
        };
        const actionList = table.actionLists.get(recoveredBranch.stack.state)?.get(best.term.id) ?? [];
        const lastRecActionIndex = actionList.length - 1;
        for (let ai = 0; ai < actionList.length; ai++) {
          const b = ai === lastRecActionIndex ? recoveredBranch : cloneBranch(recoveredBranch);
          const acc = { value: false };
          if (!applyAction(b, actionList[ai], best.term, best.end, best.resumeOffset, acc, best.insert)) continue;
          if (acc.value) return finish(b);
          const key = branchMergeKey(b);
          if (!recoveredMerged.has(key)) {
            recoveredMerged.set(key, recovered.length);
            recovered.push(b);
          }
        }
      }
    }

    if (recovered.length === 0) {
      const top = survivors[0];
      const topOffset = top ? skipTrivia(top.offset) : furthest;
      const row = top ? table.actions.get(top.stack.state) : undefined;
      const expected = row ? expectedNames(row) : '';
      return {
        ok: false, node: null, offset: topOffset,
        error: `unexpected input at ${topOffset}: ${JSON.stringify(text.slice(topOffset, topOffset + 20))}${expected ? ` (expected ${expected})` : ''}`,
        forks, merges, errors: top?.errors ?? [],
      };
    }
    branches = recovered.slice(0, MAX_BRANCHES);
  }

  return { ok: false, node: null, offset: furthest, error: 'step limit exceeded', forks, merges };
}

/** Matches the trivia pattern with the same terminal rules as the grammar. */
function matchTrivia(trivia: any, text: string, offset: number, memo: Map<string, any>): number | null {
  if (typeof trivia === 'string') return text.startsWith(trivia, offset) ? offset + trivia.length : null;
  if (trivia instanceof RegExp) {
    const re = sticky(trivia);
    re.lastIndex = offset;
    const m = re.exec(text);
    return m && m[0].length > 0 ? offset + m[0].length : null;
  }
  if (trivia instanceof SyntaxElement) {
    // Element trivia (e.g. ZeroOrMore(ws, comment)): run the grammar's own
    // PEG parse for it, sharing one memo across the whole LR parse.
    const ctx = {
      maxOffset: -1, maxError: null, expectedPaths: [], expectedRules: [],
      recoveredErrors: [], cacheHits: 0, cacheMisses: 0,
    };
    const res: any = parsePeg(trivia, text, offset, memo, ctx);
    const end = res?.newOffset;
    return typeof end === 'number' && end > offset ? end : null;
  }
  return null;
}

/**
 * Removes the internal marker nodes (#itemN) used for Required checks, so they
 * never appear in the delivered tree.
 */
function stripMarkers(node: ProtoNode | null): ProtoNode | null {
  if (!node) return null;
  if (node.type.startsWith('#')) return null;
  if (node.children.length === 0) return node;
  const children = node.children.map(stripMarkers).filter((c): c is ProtoNode => c !== null);
  const width = children.reduce((w, c) => w + c.width, 0);
  return { ...node, children, width };
}

/** Indented text dump of a prototype tree, for debugging. */
export function dumpProtoTree(node: ProtoNode | null, indent = 0): string {
  if (!node) return '<null>';
  const lines = [`${'  '.repeat(indent)}${node.type} [${node.width}]${node.value !== undefined && node.children.length === 0 ? ` ${JSON.stringify(node.value)}` : ''}`];
  for (const child of node.children) lines.push(dumpProtoTree(child, indent + 1));
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// GreenNode / RedNode bridge
// ---------------------------------------------------------------------------

/**
 * Converts a GLR ProtoNode tree into the shared GreenNode representation
 * so CST queries, visualizers and conformance helpers can consume GLR output.
 * Leaf nodes carry their matched text string; interior nodes carry their
 * converted child GreenNode array.
 */
export function protoToGreenNode(node: ProtoNode, ruleId: number = 0): GreenNode {
  if (node.children.length === 0) {
    return GreenNode.create(node.type, node.value ?? '', ruleId, node.width);
  }
  const children = node.children.map(child => protoToGreenNode(child, ruleId));
  return GreenNode.create(node.type, children, ruleId, node.width);
}

/** Converts a GLR ProtoNode tree into a RedNode rooted at offset 0. */
export function protoToRedNode(node: ProtoNode, offset: number = 0): RedNode {
  const red = new RedNode(protoToGreenNode(node), null, offset);
  if (node.fields) {
    for (const [k, v] of Object.entries(node.fields)) {
      red._fields[k] = new RedNode(protoToGreenNode(v), red, offset);
    }
  }
  return red;
}

// ---------------------------------------------------------------------------
// Incremental GLR wrapper
// ---------------------------------------------------------------------------

export interface LrIncrementalStats {
  reused: boolean;
  reusedSubtrees: number;
  editStart: number;
  editOldEnd: number;
  editNewEnd: number;
  durationMs: number;
  forks: number;
  merges: number;
}

export interface LrTextEdit {
  offset: number;
  oldLength: number;
  newText: string;
}

/**
 * Stateful incremental driver over the LALR/GLR tables.
 * Caches the previous parse result and skips re-parsing when the text is
 * unchanged; tracks the edited region for future subtree-splice reuse.
 */
export class IncrementalLrParser {
  private lastText: string | null = null;
  private lastResult: LrParseResult | null = null;
  public lastStats: LrIncrementalStats | null = null;

  constructor(
    public readonly grammar: LrGrammar,
    public readonly table: LrTable,
  ) {}

  reset(): void {
    this.lastText = null;
    this.lastResult = null;
    this.lastStats = null;
  }

  parse(text: string, edit?: LrTextEdit): LrParseResult {
    const t0 = performance.now();
    if (this.lastText === text && this.lastResult !== null) {
      this.lastStats = {
        reused: true,
        reusedSubtrees: 0,
        editStart: 0,
        editOldEnd: 0,
        editNewEnd: 0,
        durationMs: performance.now() - t0,
        forks: 0,
        merges: 0,
      };
      return this.lastResult;
    }

    let editStart = 0;
    let editOldEnd = this.lastText ? this.lastText.length : 0;
    let editNewEnd = text.length;
    if (edit) {
      editStart = edit.offset;
      editOldEnd = edit.offset + edit.oldLength;
      editNewEnd = edit.offset + edit.newText.length;
    } else if (this.lastText !== null) {
      const oldText = this.lastText;
      let prefix = 0;
      const minLen = Math.min(oldText.length, text.length);
      while (prefix < minLen && oldText.charCodeAt(prefix) === text.charCodeAt(prefix)) prefix++;
      let suffix = 0;
      while (
        suffix < minLen - prefix &&
        oldText.charCodeAt(oldText.length - 1 - suffix) === text.charCodeAt(text.length - 1 - suffix)
      ) {
        suffix++;
      }
      editStart = prefix;
      editOldEnd = oldText.length - suffix;
      editNewEnd = text.length - suffix;
    }

    const reuse = this.lastResult?.node && this.lastText !== null
      ? buildLrReuseIndex(this.lastResult.node, this.table, editStart, editOldEnd, editNewEnd)
      : undefined;
    const res = parseLr(this.grammar, this.table, text, reuse);
    this.lastText = text;
    this.lastResult = res;
    this.lastStats = {
      reused: false,
      reusedSubtrees: res.reusedSubtrees ?? 0,
      editStart,
      editOldEnd,
      editNewEnd,
      durationMs: performance.now() - t0,
      forks: res.forks,
      merges: res.merges,
    };
    return res;
  }

  parseToRedNode(text: string, edit?: LrTextEdit): { result: LrParseResult; redNode: RedNode | null } {
    const result = this.parse(text, edit);
    return { result, redNode: result.node ? protoToRedNode(result.node) : null };
  }
}

// ---------------------------------------------------------------------------
// Serializable LALR/GLR tables for multi-target codegen
// ---------------------------------------------------------------------------

export interface SerializedLrTerminal {
  id: number;
  key: string;
  name: string;
}

export interface SerializedLrNonterminal {
  id: number;
  name: string;
  transparent: boolean;
}

export interface SerializedLrProduction {
  id: number;
  lhs: number;
  /** Encoded symbols: >= 0 for terminal id, < 0 for -(nt.id + 1). */
  rhs: number[];
  kind?: 'list' | 'predicate';
  nodeType?: string;
}

/** Encoded action tuple: ['s', state] | ['r', prodId] | ['a'] */
export type SerializedLrAction = ['s', number] | ['r', number] | ['a'];

export interface SerializedLrTable {
  startNt: number;
  stateCount: number;
  terminals: SerializedLrTerminal[];
  nonterminals: SerializedLrNonterminal[];
  productions: SerializedLrProduction[];
  /** state -> terminalId -> unresolved action list (for GLR runtimes). */
  actions: Record<number, Record<number, SerializedLrAction[]>>;
  /** state -> nonterminalId -> target state. */
  gotos: Record<number, Record<number, number>>;
}

/** Converts an LrGrammar + LrTable into plain JSON-serializable data for target emitters. */
export function serializeLrTable(grammar: LrGrammar, table: LrTable): SerializedLrTable {
  const terminals: SerializedLrTerminal[] = [...grammar.terminals.values()]
    .sort((a, b) => a.id - b.id)
    .map(t => ({ id: t.id, key: t.key, name: t.name }));

  const nonterminals: SerializedLrNonterminal[] = grammar.nonterminals.map(nt => ({
    id: nt.id,
    name: nt.name,
    transparent: nt.transparent,
  }));

  const productions: SerializedLrProduction[] = [];
  for (const nt of grammar.nonterminals) {
    for (const p of nt.productions) {
      productions.push({
        id: p.id,
        lhs: p.lhs.id,
        rhs: p.rhs.map(sym => (sym.kind === 'term' ? sym.term.id : -(sym.nt.id + 1))),
        ...(p.kind ? { kind: p.kind } : {}),
        ...(p.nodeType ? { nodeType: p.nodeType } : {}),
      });
    }
  }

  const actions: Record<number, Record<number, SerializedLrAction[]>> = {};
  for (const [state, termMap] of table.actionLists) {
    const row: Record<number, SerializedLrAction[]> = {};
    for (const [termId, list] of termMap) {
      row[termId] = list.map(a =>
        a.type === 'shift' ? ['s', a.state] : a.type === 'reduce' ? ['r', a.prod.id] : ['a']
      );
    }
    actions[state] = row;
  }

  const gotos: Record<number, Record<number, number>> = {};
  for (const [state, ntMap] of table.gotos) {
    const row: Record<number, number> = {};
    for (const [ntId, nextState] of ntMap) row[ntId] = nextState;
    gotos[state] = row;
  }

  return {
    startNt: grammar.start.id,
    stateCount: table.stateCount,
    terminals,
    nonterminals,
    productions,
    actions,
    gotos,
  };
}

// ---------------------------------------------------------------------------
// Compact packed integer tables (CSR Int32Array format for fast runtimes)
// ---------------------------------------------------------------------------

/**
 * Flat CSR-encoded LALR/GLR tables backed purely by Int32Arrays.
 * Zero nested Maps/objects: directly mirrors static `int[]` / `i32[]` tables
 * for generated runtimes in C#, Java, C++, Go, Rust, Swift, Dart, Python, TS/JS.
 *
 * Action op encoding:
 * - `0`      -> accept
 * - `op > 0` -> shift to state `op - 1`
 * - `op < 0` -> reduce production index `-op - 1` (into prodIds/prodLhs/prodRhsLen)
 */
export interface PackedLrTable {
  startNt: number;
  stateCount: number;
  terminalCount: number;
  nonterminalCount: number;
  productionCount: number;
  // Productions (indexed by prodIndex = 0..productionCount-1)
  prodIds: Int32Array;
  prodLhs: Int32Array;
  prodRhsLen: Int32Array;
  // CSR action table (unresolved GLR action lists; terminals sorted per row)
  actionRowOffsets: Int32Array;   // length: stateCount + 1
  actionTerminals: Int32Array;    // length: entryCount
  actionEntryOffsets: Int32Array; // length: entryCount + 1
  actionOps: Int32Array;          // length: totalOps
  // CSR goto table (nonterminal ids sorted per row)
  gotoRowOffsets: Int32Array;     // length: stateCount + 1
  gotoNts: Int32Array;            // length: gotoEntryCount
  gotoStates: Int32Array;         // length: gotoEntryCount
}

/** Packs an LrGrammar + LrTable into compact flat Int32Arrays (CSR layout). */
export function packLrTable(grammar: LrGrammar, table: LrTable): PackedLrTable {
  const prodIndexById = new Map<number, number>();
  const prodIdsArr: number[] = [];
  const prodLhsArr: number[] = [];
  const prodRhsLenArr: number[] = [];

  for (const nt of grammar.nonterminals) {
    for (const p of nt.productions) {
      const idx = prodIdsArr.length;
      prodIndexById.set(p.id, idx);
      prodIdsArr.push(p.id);
      prodLhsArr.push(p.lhs.id);
      prodRhsLenArr.push(p.rhs.length);
    }
  }

  const stateCount = table.stateCount;
  const actionRowOffsets = new Int32Array(stateCount + 1);
  const actionTerminalsArr: number[] = [];
  const actionEntryOffsetsArr: number[] = [0];
  const actionOpsArr: number[] = [];

  for (let s = 0; s < stateCount; s++) {
    actionRowOffsets[s] = actionTerminalsArr.length;
    const termMap = table.actionLists.get(s);
    if (!termMap || termMap.size === 0) continue;
    const sortedTerms = Array.from(termMap.keys()).sort((a, b) => a - b);
    for (let i = 0; i < sortedTerms.length; i++) {
      const termId = sortedTerms[i];
      const list = termMap.get(termId)!;
      actionTerminalsArr.push(termId);
      for (let j = 0; j < list.length; j++) {
        const a = list[j];
        if (a.type === 'accept') {
          actionOpsArr.push(0);
        } else if (a.type === 'shift') {
          actionOpsArr.push(a.state + 1);
        } else {
          const pIdx = prodIndexById.get(a.prod.id);
          if (pIdx === undefined) throw new Error(`Missing production id ${a.prod.id} while packing LR table`);
          actionOpsArr.push(-(pIdx + 1));
        }
      }
      actionEntryOffsetsArr.push(actionOpsArr.length);
    }
  }
  actionRowOffsets[stateCount] = actionTerminalsArr.length;

  const gotoRowOffsets = new Int32Array(stateCount + 1);
  const gotoNtsArr: number[] = [];
  const gotoStatesArr: number[] = [];

  for (let s = 0; s < stateCount; s++) {
    gotoRowOffsets[s] = gotoNtsArr.length;
    const ntMap = table.gotos.get(s);
    if (!ntMap || ntMap.size === 0) continue;
    const sortedNts = Array.from(ntMap.keys()).sort((a, b) => a - b);
    for (let i = 0; i < sortedNts.length; i++) {
      const ntId = sortedNts[i];
      gotoNtsArr.push(ntId);
      gotoStatesArr.push(ntMap.get(ntId)!);
    }
  }
  gotoRowOffsets[stateCount] = gotoNtsArr.length;

  return {
    startNt: grammar.start.id,
    stateCount,
    terminalCount: grammar.terminals.size,
    nonterminalCount: grammar.nonterminals.length,
    productionCount: prodIdsArr.length,
    prodIds: Int32Array.from(prodIdsArr),
    prodLhs: Int32Array.from(prodLhsArr),
    prodRhsLen: Int32Array.from(prodRhsLenArr),
    actionRowOffsets,
    actionTerminals: Int32Array.from(actionTerminalsArr),
    actionEntryOffsets: Int32Array.from(actionEntryOffsetsArr),
    actionOps: Int32Array.from(actionOpsArr),
    gotoRowOffsets,
    gotoNts: Int32Array.from(gotoNtsArr),
    gotoStates: Int32Array.from(gotoStatesArr),
  };
}

function binarySearchRow(keys: Int32Array, lo: number, hi: number, target: number): number {
  let l = lo;
  let r = hi - 1;
  while (l <= r) {
    const mid = (l + r) >>> 1;
    const v = keys[mid];
    if (v === target) return mid;
    if (v < target) l = mid + 1;
    else r = mid - 1;
  }
  return -1;
}

/** O(log k) goto lookup on a PackedLrTable; returns -1 if no transition exists. */
export function packedGoto(packed: PackedLrTable, state: number, ntId: number): number {
  const lo = packed.gotoRowOffsets[state];
  const hi = packed.gotoRowOffsets[state + 1];
  const idx = binarySearchRow(packed.gotoNts, lo, hi, ntId);
  return idx === -1 ? -1 : packed.gotoStates[idx];
}

/** O(log k) action lookup on a PackedLrTable; returns `[start, end)` in `actionOps`, or null. */
export function packedActionSlice(packed: PackedLrTable, state: number, termId: number): [number, number] | null {
  const lo = packed.actionRowOffsets[state];
  const hi = packed.actionRowOffsets[state + 1];
  const entry = binarySearchRow(packed.actionTerminals, lo, hi, termId);
  if (entry === -1) return null;
  return [packed.actionEntryOffsets[entry], packed.actionEntryOffsets[entry + 1]];
}

/** Decodes a single encoded action integer from `PackedLrTable.actionOps`. */
export function packedDecodeOp(
  packed: PackedLrTable,
  op: number,
): { type: 'accept' } | { type: 'shift'; state: number } | { type: 'reduce'; prodIndex: number; prodId: number; lhs: number; rhsLen: number } {
  if (op === 0) return { type: 'accept' };
  if (op > 0) return { type: 'shift', state: op - 1 };
  const prodIndex = -op - 1;
  return {
    type: 'reduce',
    prodIndex,
    prodId: packed.prodIds[prodIndex],
    lhs: packed.prodLhs[prodIndex],
    rhsLen: packed.prodRhsLen[prodIndex],
  };
}

/** Total backing memory of all Int32Arrays in a PackedLrTable, in bytes. */
export function packedByteSize(packed: PackedLrTable): number {
  return (
    packed.prodIds.byteLength +
    packed.prodLhs.byteLength +
    packed.prodRhsLen.byteLength +
    packed.actionRowOffsets.byteLength +
    packed.actionTerminals.byteLength +
    packed.actionEntryOffsets.byteLength +
    packed.actionOps.byteLength +
    packed.gotoRowOffsets.byteLength +
    packed.gotoNts.byteLength +
    packed.gotoStates.byteLength
  );
}
















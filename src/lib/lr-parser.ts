/**
 * Experimental LR(1) parser generated from the fluent grammar DSL.
 *
 * Prototype for the `experiment/parser-algorithm` branch. It lowers the
 * element graph into productions, builds canonical LR(1) tables, and parses
 * with a scannerless, on-demand lexer (the terminals are the grammar's own
 * literals/regexes). Not wired into the workbench or the code generators yet.
 *
 * The lowering maps every PEG-flavoured construct to plain productions:
 * - sequence / choice      -> one production / one production per alternative
 * - optional              -> `O -> p | ??` (arrays become a permutation FSM)
 * - zeroOrMore/oneOrMore   -> left-recursive list productions
 * - separatedBy           -> left-recursive list with separators
 * `Not`/`Assert` have no CFG equivalent and are rejected for now.
 */
import { SyntaxElement, Rule } from './syntax-element';

export interface ProtoNode {
  type: string;
  children: ProtoNode[];
  value?: string;
  width: number;
}

export interface Terminal {
  id: number;
  key: string;
  pattern: any;
  name: string;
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
   */
  kind?: 'list';
  nodeType?: string;
}

// ---------------------------------------------------------------------------
// Grammar lowering
// ---------------------------------------------------------------------------

export class LrGrammar {
  readonly nonterminals: Nonterminal[] = [];
  readonly terminals = new Map<string, Terminal>();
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
    const nt = this.newNt(el.name, false);
    this.elementNts.set(el.id, nt);
    const rhs: SymbolRef[] = [];
    for (const rule of el.rules) {
      if (rule.ignored) continue;
      try {
        rhs.push(...this.lowerRule(rule));
      } catch (e: any) {
        throw new Error(`${e.message} (in element '${el.name}')`);
      }
    }
    this.prod(nt, rhs);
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
      default:
        throw new Error(`LR prototype: rule type '${rule.type}' has no CFG lowering yet`);
    }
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
    const itemSyms = this.lowerPattern(item);
    const sepSyms = this.lowerPattern(separator);
    this.prod(nt, itemSyms, 'list', 'zeroOrMore');
    this.prod(nt, [{ kind: 'nt', nt }, ...sepSyms, ...itemSyms], 'list', 'zeroOrMore');
    if (allowLeading) this.prod(nt, [...sepSyms, ...itemSyms], 'list', 'zeroOrMore');
    if (allowTrailing) this.prod(nt, [{ kind: 'nt', nt }, ...sepSyms], 'list', 'zeroOrMore');
    this.prod(nt, [], 'list', 'zeroOrMore');
    return nt;
  }

  private terminalFor(pattern: any): Terminal {
    const key = terminalKey(pattern);
    const existing = this.terminals.get(key);
    if (existing) return existing;
    const term: Terminal = {
      id: this.nextTermId++,
      key,
      pattern,
      name: terminalName(pattern),
    };
    this.terminals.set(key, term);
    this.terminalIndex.set(term.id, term);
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

export interface LrTable {
  /** One resolved action per (state, terminal) - what a deterministic driver uses. */
  actions: Map<number, Map<number, LrAction>>;
  /** Every action per (state, terminal), unresolved - what the GLR driver forks on. */
  actionLists: Map<number, Map<number, LrAction[]>>;
  gotos: Map<number, Map<number, number>>;
  stateCount: number;
  conflicts: LrConflict[];
  warnings: string[];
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
    if (!list.some(a => actionLabel(a) === actionLabel(action))) list.push(action);
    listRow.set(termId, list);

    const row = actions.get(state)!;
    const existing = row.get(termId);
    if (!existing) { row.set(termId, action); return; }
    if (actionLabel(existing) === actionLabel(action)) return;

    // Resolve: accept > shift > the earlier production (PEG alternative order).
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

export interface LrParseResult {
  ok: boolean;
  node: ProtoNode | null;
  offset: number;
  error?: string;
  /** GLR statistics: branches forked and branches merged. */
  forks?: number;
  merges?: number;
  /** Recovered errors: where the parser skipped text and where it resumed. */
  errors?: { offset: number; recoveredOffset: number; message: string }[];
}

/**
/**
 * GLR driver: keeps a set of parse branches. Branches fork on table conflicts
 * and merge when they reach the same state stack (ambiguity packing keeps the
 * first). A no-progress guard drops reductions that repeat the same production
 * at the same offset, which is what makes nullable loop bodies terminate.
 *
 * On a dead end, panic-mode recovery resumes the furthest branches: it skips
 * text until the parser state expects a terminal that matches, records a
 * recovered error, and continues. Unlike PEG recovery, this never re-parses
 * candidates speculatively - it only tests the expected terminal set.
 */
export function parseLr(grammar: LrGrammar, table: LrTable, text: string): LrParseResult {
  interface Branch {
    states: number[];
    nodes: ProtoNode[][];
    offset: number;
    /**
     * Configurations (state stack + offset) already reached by this branch.
     * Reaching one again means a cycle (e.g. a nullable loop body reducing to
     * nothing), so that successor is dropped.
     */
    visited: Set<string>;
    /** Skipped text not yet attached to the tree. */
    pending: ProtoNode | null;
    errors: { offset: number; recoveredOffset: number; message: string }[];
  }

  const triviaMemo = new Map<string, any>();
  const skipTrivia = (o: number): number => {
    const trivia = SyntaxElement.defaultLeadingTrivia;
    if (trivia === undefined) return o;
    let at = o;
    for (;;) {
      const m = matchTrivia(trivia, text, at, triviaMemo);
      if (m === null || m === at) return at;
      at = m;
    }
  };

  const MAX_BRANCHES = 256;
  const MAX_STEPS = 100_000;
  const MAX_RECOVERY_BRANCHES = 8;

  const expectedNames = (row: Map<number, LrAction>): string =>
    [...row.keys()].map(id => (id === 0 ? '$' : grammar.terminalById(id)?.name ?? String(id))).join(', ');

  /** The longest terminal match among the terminals this state expects. */
  const bestTerminal = (row: Map<number, LrAction>, lexOffset: number): { term: Terminal; end: number } | null => {
    let best: { term: Terminal; end: number } | null = null;
    for (const termId of row.keys()) {
      const term = termId === 0 ? EOF_TERMINAL : grammar.terminalById(termId);
      if (!term) continue;
      if (termId === 0) {
        if (lexOffset === text.length && !best) best = { term, end: lexOffset };
        continue;
      }
      const end = matchTerminal(term, text, lexOffset);
      if (end === null) continue;
      if (!best || end > best.end || (end === best.end && term.key === 'eof')) best = { term, end };
    }
    return best;
  };

  /** Applies every action the table lists for one terminal in one branch. */
  const applyActions = (branch: Branch, term: Terminal, end: number, lexOffset: number, merged: Map<string, number>, out: Branch[]): boolean => {
    const state = branch.states[branch.states.length - 1];
    const actionList = table.actionLists.get(state)?.get(term.id) ?? [];
    let accepted = false;
    for (const action of actionList) {
      let successor: Branch | null = null;

      if (action.type === 'shift') {
        const value = text.slice(lexOffset, end);
        successor = {
          states: [...branch.states, action.state],
          nodes: [...branch.nodes, [{ type: term.name, children: [], value, width: end - lexOffset }]],
          offset: end,
          visited: branch.visited,
          pending: branch.pending,
          errors: branch.errors,
        };
      } else if (action.type === 'reduce') {
        const prod = action.prod;
        const count = prod.rhs.length;
        const states = count > 0 ? branch.states.slice(0, branch.states.length - count) : [...branch.states];
        const raw = count > 0 ? branch.nodes.slice(branch.nodes.length - count) : [];
        let children = raw.flat();
        let width = children.reduce((w, c) => w + c.width, 0);
        // The skipped text belongs inside the next reduced node.
        if (branch.pending) {
          children = [branch.pending, ...children];
          width += branch.pending.width;
        }

        let outNodes: ProtoNode[];
        if (prod.kind === 'list') {
          const nodeType = prod.nodeType ?? 'list';
          const lead = children[0];
          if (lead && lead.type === nodeType) {
            outNodes = [{ type: nodeType, children: [...lead.children, ...children.slice(1)], width: lead.width + children.slice(1).reduce((w, c) => w + c.width, 0) }];
          } else if (children.length > 0) {
            outNodes = [{ type: nodeType, children, width }];
          } else {
            outNodes = [];
          }
        } else if (prod.lhs.transparent) {
          outNodes = children;
        } else {
          outNodes = [{ type: prod.lhs.name, children, width }];
        }

        const gotoState = table.gotos.get(states[states.length - 1])?.get(prod.lhs.id);
        if (gotoState === undefined) continue;
        const nextStates = [...states, gotoState];
        const configKey = `${nextStates.join(',')}@${branch.offset}`;
        if (branch.visited.has(configKey)) continue; // cycle: no progress
        successor = {
          states: nextStates,
          nodes: [...branch.nodes.slice(0, branch.nodes.length - count), outNodes],
          offset: branch.offset,
          visited: new Set([...branch.visited, configKey]),
          pending: null,
          errors: branch.errors,
        };
      } else {
        accepted = true;
        continue;
      }

      if (!successor) continue;
      const key = successor.states.join(',');
      const existing = merged.get(key);
      if (existing === undefined) {
        merged.set(key, out.length);
        out.push(successor);
      } else if (successor.offset > out[existing].offset) {
        out[existing] = successor;
      } else {
        merges++;
      }
    }
    return accepted;
  };

  let branches: Branch[] = [{ states: [0], nodes: [], offset: 0, visited: new Set(['0@0']), pending: null, errors: [] }];
  let furthest = 0;
  let forks = 0;
  let merges = 0;

  const finish = (b: Branch): LrParseResult => {
    let node = b.nodes[b.nodes.length - 1]?.[0] ?? null;
    if (node && b.pending) {
      node = { ...node, children: [b.pending, ...node.children], width: node.width + b.pending.width };
    }
    return { ok: true, node, offset: b.offset, forks, merges, errors: b.errors };
  };

  for (let step = 0; step < MAX_STEPS; step++) {
    const next: Branch[] = [];
    const merged = new Map<string, number>();
    let accepted: Branch | null = null;

    for (const branch of branches) {
      const state = branch.states[branch.states.length - 1];
      const row = table.actions.get(state);
      if (!row) continue;
      const lexOffset = skipTrivia(branch.offset);
      furthest = Math.max(furthest, lexOffset);
      const best = bestTerminal(row, lexOffset);
      if (!best) continue;
      if (applyActions(branch, best.term, best.end, lexOffset, merged, next)) accepted = branch;
    }

    if (accepted) return finish(accepted);

    if (next.length > 0) {
      forks += Math.max(0, next.length - branches.length);
      branches = next.length > MAX_BRANCHES ? next.slice(0, MAX_BRANCHES) : next;
      continue;
    }

    // ---- Panic-mode recovery ----
    // Resume the furthest branches by skipping text until the state expects a
    // terminal that matches there.
    const lexOffsets = branches.map(b => skipTrivia(b.offset));
    const furthestHere = Math.max(...lexOffsets, furthest);
    const survivors = branches
      .filter(b => skipTrivia(b.offset) === furthestHere)
      .sort((a, b) => b.states.length - a.states.length)
      .slice(0, MAX_RECOVERY_BRANCHES);

    let recovered: Branch[] = [];
    for (let d = furthestHere; d <= text.length && recovered.length === 0; d++) {
      const lexOffset = skipTrivia(d);
      for (const branch of survivors) {
        const row = table.actions.get(branch.states[branch.states.length - 1]);
        if (!row) continue;
        const best = bestTerminal(row, lexOffset);
        if (!best) continue;
        const skippedWidth = lexOffset - furthestHere;
        const message = `Syntax error: unexpected ${JSON.stringify(text.slice(lexOffset, lexOffset + 12))} (expected ${expectedNames(row)})`;
        const recoveredBranch: Branch = {
          ...branch,
          offset: lexOffset,
          pending: skippedWidth > 0
            ? { type: 'error_node', children: [], value: text.slice(furthestHere, lexOffset), width: skippedWidth }
            : branch.pending,
          errors: [...branch.errors, { offset: furthestHere, recoveredOffset: lexOffset, message }],
        };
        const mergedRecovery = new Map<string, number>();
        applyActions(recoveredBranch, best.term, best.end, lexOffset, mergedRecovery, recovered);
        if (recovered.length > 0) break;
      }
    }

    if (recovered.length === 0) {
      const row = table.actions.get(survivors[0]?.states[survivors[0].states.length - 1] ?? 0);
      const expected = row ? expectedNames(row) : '';
      return {
        ok: false, node: null, offset: furthestHere,
        error: `unexpected input at ${furthestHere}: ${JSON.stringify(text.slice(furthestHere, furthestHere + 20))}${expected ? ` (expected ${expected})` : ''}`,
        forks, merges, errors: survivors[0]?.errors ?? [],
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
    const res: any = trivia.parse(text, offset, memo, ctx);
    const end = res?.newOffset;
    return typeof end === 'number' && end > offset ? end : null;
  }
  return null;
}

/** Indented text dump of a prototype tree, for debugging. */
export function dumpProtoTree(node: ProtoNode | null, indent = 0): string {
  if (!node) return '<null>';
  const lines = [`${'  '.repeat(indent)}${node.type} [${node.width}]${node.value !== undefined && node.children.length === 0 ? ` ${JSON.stringify(node.value)}` : ''}`];
  for (const child of node.children) lines.push(dumpProtoTree(child, indent + 1));
  return lines.join('\n');
}


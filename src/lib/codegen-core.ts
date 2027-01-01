import regexpTree from 'regexp-tree';
import { SyntaxElement, RuleHelper, Rule, NamedRegExp } from './syntax-element';
import { isSimpleCaseInsensitiveRegex } from './utils';

/**
 * Normalizes a string to be a safe C# or TS identifier.
 */
export function sanitize(name: any): string {
  if (name === null || name === undefined) return "";
  const actualName = String(name);
  if (!actualName) return "";
  const parts = actualName
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2') // split camelCase
    .replace(/[^a-zA-Z0-9]/g, ' ')          // replace non-alphanumeric with spaces
    .split(/\s+/)
    .filter(Boolean);
  
  if (parts.length === 0) return "_";
  
  const result = parts
    .map(p => p.charAt(0).toUpperCase() + p.slice(1))
    .join("");
  
  if (/^[0-9]/.test(result)) {
    return '_' + result;
  }
  return result;
}

/**
 * Escapes strings for code literal initialization.
 */
export function escapeString(str: any): string {
  if (str === null || str === undefined) return '';
  const actualStr = str instanceof RegExp ? str.source : String(str);
  return actualStr
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/\t/g, '\\t');
}

/**
 * Enum members derived from an element's choice alternatives, as every target
 * sees them: strings are sanitized, chained elements use the label of their
 * last rule (or their sanitized name). `source` is the alternative as written,
 * for diagnostics. Members that sanitize to nothing are returned too (as ""
 * or "_") so callers can report or drop them explicitly.
 */
export function collectEnumMembers(el: SyntaxElement): { member: string; source: string }[] {
  const members: { member: string; source: string }[] = [];
  for (const rule of el.rules) {
    if (rule.type !== 'choice' || !Array.isArray(rule.value)) continue;
    for (const choice of rule.value) {
      if (typeof choice === 'string') {
        members.push({ member: sanitize(choice), source: choice });
      } else if (choice instanceof SyntaxElement) {
        const label = choice.rules.length > 0 ? choice.rules[choice.rules.length - 1].label : null;
        members.push({ member: label || sanitize(choice.name), source: label || choice.name });
      }
    }
  }
  return members;
}

/**
 * Collects all unique SyntaxElements reachable from root.
 */
export function collectElements(root: SyntaxElement): SyntaxElement[] {
  const visited = new Set<number>();
  const elements: SyntaxElement[] = [];

  function extractSyntaxElements(val: any): SyntaxElement[] {
    if (!val) return [];
    if (val instanceof SyntaxElement) {
      return [val];
    }
    if (Array.isArray(val)) {
      const res: SyntaxElement[] = [];
      for (const item of val) {
        res.push(...extractSyntaxElements(item));
      }
      return res;
    }
    if (typeof val === 'object') {
      if (val.__isTokenMarker && val.pattern) {
        return extractSyntaxElements(val.pattern);
      }
      if (val.item !== undefined || val.separator !== undefined) {
        return [
          ...extractSyntaxElements(val.item),
          ...extractSyntaxElements(val.separator)
        ];
      }
    }
    return [];
  }

  function visit(el: SyntaxElement) {
    if (!el || visited.has(el.id)) return;
    visited.add(el.id);
    elements.push(el);
    for (const rule of el.rules) {
      const children = extractSyntaxElements(rule.value);
      for (const child of children) {
        visit(child);
      }
    }
  }
  visit(root);

  // Also collect default leading and trailing trivias to make sure they are compiled if they are SyntaxElements!
  if (SyntaxElement.defaultLeadingTrivia instanceof SyntaxElement) {
    visit(SyntaxElement.defaultLeadingTrivia);
  }
  if (SyntaxElement.defaultTrailingTrivia instanceof SyntaxElement) {
    visit(SyntaxElement.defaultTrailingTrivia);
  }

  return elements;
}

export interface ICodeGenerator {
  generate(): string;
}

export abstract class BaseCodeGenerator implements ICodeGenerator {
  protected rootElement: SyntaxElement;
  protected elements: SyntaxElement[];

  constructor(rootElement: SyntaxElement) {
    this.rootElement = rootElement;
    this.elements = collectElements(rootElement);
  }

  public abstract generate(): string;

  protected getSanitizedName(el: SyntaxElement): string {
    return sanitize(el.name);
  }

  protected isTokenElement(el: SyntaxElement): boolean {
    return el.rules.some(r => r.isToken === true);
  }
}

class NState {
  id: number;
  transitions: { range: [number, number]; target: NState }[] = [];
  epsilonTransitions: NState[] = [];
  isAccepting = false;
  constructor(id: number) {
    this.id = id;
  }
}
function foldRange(start: number, end: number): [number, number][] {
  const result: [number, number][] = [[start, end]];
  
  const startLower = Math.max(97, Math.min(122, start));
  const endLower = Math.max(97, Math.min(122, end));
  if (startLower <= endLower && startLower >= 97) {
    result.push([startLower - 32, endLower - 32]);
  }
  
  const startUpper = Math.max(65, Math.min(90, start));
  const endUpper = Math.max(65, Math.min(90, end));
  if (startUpper <= endUpper && startUpper >= 65) {
    result.push([startUpper + 32, endUpper + 32]);
  }
  
  return result;
}
function invertRanges(ranges: [number, number][]): [number, number][] {
  const sorted = [...ranges].sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [];
  for (const r of sorted) {
    if (merged.length === 0) {
      merged.push([r[0], r[1]]);
    } else {
      const last = merged[merged.length - 1];
      if (r[0] <= last[1] + 1) {
        last[1] = Math.max(last[1], r[1]);
      } else {
        merged.push([r[0], r[1]]);
      }
    }
  }
  const inverted: [number, number][] = [];
  let current = 0;
  for (const r of merged) {
    if (r[0] > current) {
      inverted.push([current, r[0] - 1]);
    }
    current = r[1] + 1;
  }
  if (current <= 0xFFFF) {
    inverted.push([current, 0xFFFF]);
  }
  return inverted;
}
function buildNFA(patternStr: string, flags: string = ""): NState {
  const parsed = regexpTree.parse(`/${patternStr}/${flags}`);
  const isCaseInsensitive = flags.includes('i');
  
  let stateCount = 0;
  function createState() {
    return new NState(stateCount++);
  }
  function getMetaRanges(value: string): [number, number][] {
    if (value === '.') {
      return [[0, 9], [11, 12], [14, 0xFFFF]];
    }
    if (value === '\\d') {
      return [[48, 57]];
    }
    if (value === '\\D') {
      return invertRanges([[48, 57]]);
    }
    if (value === '\\w') {
      return [[48, 57], [65, 90], [95, 95], [97, 122]];
    }
    if (value === '\\W') {
      return invertRanges([[48, 57], [65, 90], [95, 95], [97, 122]]);
    }
    if (value === '\\s') {
      return [[9, 13], [32, 32]];
    }
    if (value === '\\S') {
      return invertRanges([[9, 13], [32, 32]]);
    }
    if (value.startsWith('\\')) {
      const c = value.slice(1);
      if (c === 'n') return [[10, 10]];
      if (c === 'r') return [[13, 13]];
      if (c === 't') return [[9, 9]];
      const code = c.charCodeAt(0);
      return [[code, code]];
    }
    const code = value.charCodeAt(0);
    return [[code, code]];
  }
  function toNFA(node: any): { entry: NState; exit: NState } {
    if (!node) {
      const entry = createState();
      const exit = createState();
      entry.epsilonTransitions.push(exit);
      return { entry, exit };
    }
    if (node.type === 'Char') {
      const entry = createState();
      const exit = createState();
      if (node.kind === 'simple') {
        const code = node.value.charCodeAt(0);
        const folded: [number, number][] = isCaseInsensitive ? foldRange(code, code) : [[code, code]];
        for (const r of folded) {
          entry.transitions.push({ range: r, target: exit });
        }
      } else if (node.kind === 'meta' || node.kind === 'escaped') {
        const ranges = getMetaRanges(node.value);
        for (const r of ranges) {
          entry.transitions.push({ range: r, target: exit });
        }
      }
      return { entry, exit };
    }
    if (node.type === 'CharacterClass') {
      const entry = createState();
      const exit = createState();
      let rawRanges: [number, number][] = [];
      const exprs = node.expressions || [];
      for (const expr of exprs) {
        if (expr.type === 'Char') {
          if (expr.kind === 'simple') {
            const code = expr.value.charCodeAt(0);
            rawRanges.push([code, code]);
          } else {
            rawRanges.push(...getMetaRanges(expr.value));
          }
        } else if (expr.type === 'ClassRange') {
          const fromCode = expr.from.value.charCodeAt(0);
          const toCode = expr.to.value.charCodeAt(0);
          rawRanges.push([fromCode, toCode]);
        }
      }
      if (isCaseInsensitive) {
        const folded: [number, number][] = [];
        for (const r of rawRanges) {
          folded.push(...foldRange(r[0], r[1]));
        }
        rawRanges = folded;
      }
      const finalRanges = node.negative ? invertRanges(rawRanges) : rawRanges;
      for (const r of finalRanges) {
        entry.transitions.push({ range: r, target: exit });
      }
      return { entry, exit };
    }
    if (node.type === 'Alternative') {
      const exprs = node.expressions || [];
      if (exprs.length === 0) {
        const entry = createState();
        const exit = createState();
        entry.epsilonTransitions.push(exit);
        return { entry, exit };
      }
      let prev = toNFA(exprs[0]);
      const entry = prev.entry;
      for (let i = 1; i < exprs.length; i++) {
        const cur = toNFA(exprs[i]);
        prev.exit.epsilonTransitions.push(cur.entry);
        prev = cur;
      }
      const exit = prev.exit;
      return { entry, exit };
    }
    if (node.type === 'Disjunction') {
      const left = toNFA(node.left);
      const right = toNFA(node.right);
      const entry = createState();
      const exit = createState();
      entry.epsilonTransitions.push(left.entry);
      entry.epsilonTransitions.push(right.entry);
      left.exit.epsilonTransitions.push(exit);
      right.exit.epsilonTransitions.push(exit);
      return { entry, exit };
    }
    if (node.type === 'Repetition') {
      const quant = node.quantifier || {};
      // regexp-tree uses `kind` ('*', '+', '?', 'Range'); older shapes used `value`.
      const kind = quant.kind ?? quant.value;

      let from: number;
      let to: number | undefined;
      if (kind === '*') { from = 0; to = undefined; }
      else if (kind === '+') { from = 1; to = undefined; }
      else if (kind === '?') { from = 0; to = 1; }
      else { from = quant.from ?? 0; to = quant.to; }

      const entry = createState();
      const exit = createState();

      // Concatenate `from` required copies.
      let cursor = entry;
      for (let i = 0; i < from; i++) {
        const body = toNFA(node.expression);
        cursor.epsilonTransitions.push(body.entry);
        cursor = body.exit;
      }

      if (to === undefined) {
        // Unbounded: a star over one more copy.
        const body = toNFA(node.expression);
        cursor.epsilonTransitions.push(body.entry);
        cursor.epsilonTransitions.push(exit);
        body.exit.epsilonTransitions.push(body.entry);
        body.exit.epsilonTransitions.push(exit);
      } else {
        // Bounded: chain the remaining copies as optionals, each skippable to the exit.
        for (let i = from; i < to; i++) {
          const body = toNFA(node.expression);
          cursor.epsilonTransitions.push(body.entry);
          cursor.epsilonTransitions.push(exit);
          body.exit.epsilonTransitions.push(exit);
          cursor = body.exit;
        }
        cursor.epsilonTransitions.push(exit);
      }
      return { entry, exit };
    }
    if (node.type === 'Group') {
      return toNFA(node.expression);
    }
    if (node.type === 'Assertion') {
      const entry = createState();
      const exit = createState();
      entry.epsilonTransitions.push(exit);
      return { entry, exit };
    }
    const entry = createState();
    const exit = createState();
    entry.epsilonTransitions.push(exit);
    return { entry, exit };
  }
  const rootNFA = toNFA(parsed.body);
  rootNFA.exit.isAccepting = true;
  return rootNFA.entry;
}
export function formatChar(cp: number): string {
  if (cp === 10) return "'\\n'";
  if (cp === 13) return "'\\r'";
  if (cp === 9) return "'\\t'";
  if (cp === 39) return "'\\''";
  if (cp === 92) return "'\\\\'";
  if (cp >= 32 && cp <= 126) return `'${String.fromCharCode(cp)}'`;
  return `(char)${cp}`;
}

export class DFAState {
  id: number;
  nfaStates: Set<NState>;
  transitions = new Map<number, DFAState>();
  isAccepting = false;
  constructor(id: number, nfaStates: Set<NState>) {
    this.id = id;
    this.nfaStates = nfaStates;
    for (const s of nfaStates) {
      if (s.isAccepting) {
        this.isAccepting = true;
        break;
      }
    }
  }
}

export interface MinimizedDFA {
  dfaStates: DFAState[];
  intervals: [number, number][];
}

export function compileDFA(regex: RegExp): MinimizedDFA {
  const patternStr = regex.source;
  const flags = regex.flags;
  const startState = buildNFA(patternStr, flags);
  const allRanges: [number, number][] = [];
  const visited = new Set<number>();
  
  function collectRanges(state: NState) {
    if (visited.has(state.id)) return;
    visited.add(state.id);
    for (const t of state.transitions) {
      allRanges.push(t.range);
    }
    for (const t of state.transitions) {
      collectRanges(t.target);
    }
    for (const next of state.epsilonTransitions) {
      collectRanges(next);
    }
  }
  collectRanges(startState);
  
  const splitPointsSet = new Set<number>();
  splitPointsSet.add(0);
  splitPointsSet.add(0x10000);
  for (const r of allRanges) {
    splitPointsSet.add(r[0]);
    splitPointsSet.add(r[1] + 1);
  }
  const splitPoints = Array.from(splitPointsSet).sort((a, b) => a - b);
  
  const intervals: [number, number][] = [];
  for (let i = 0; i < splitPoints.length - 1; i++) {
    intervals.push([splitPoints[i], splitPoints[i+1] - 1]);
  }
  
  function getEpsilonClosure(states: Iterable<NState>): Set<NState> {
    const closure = new Set<NState>(states);
    const queue = Array.from(states);
    while (queue.length > 0) {
      const s = queue.shift()!;
      for (const next of s.epsilonTransitions) {
        if (!closure.has(next)) {
          closure.add(next);
          queue.push(next);
        }
      }
    }
    return closure;
  }
  
  function getDFAStateKey(states: Set<NState>): string {
    return Array.from(states).map(s => s.id).sort((a, b) => a - b).join(',');
  }
  
  const dfaStates: DFAState[] = [];
  const stateMap = new Map<string, DFAState>();
  
  const startClosure = getEpsilonClosure([startState]);
  const startDFAState = new DFAState(0, startClosure);
  dfaStates.push(startDFAState);
  stateMap.set(getDFAStateKey(startClosure), startDFAState);
  
  const queue = [startDFAState];
  while (queue.length > 0) {
    const currentDFA = queue.shift()!;
    
    for (let intervalIdx = 0; intervalIdx < intervals.length; intervalIdx++) {
      const [startCp] = intervals[intervalIdx];
      const targets = new Set<NState>();
      
      for (const nState of currentDFA.nfaStates) {
        for (const t of nState.transitions) {
          if (startCp >= t.range[0] && startCp <= t.range[1]) {
            targets.add(t.target);
          }
        }
      }
      
      if (targets.size > 0) {
        const closure = getEpsilonClosure(targets);
        const key = getDFAStateKey(closure);
        
        let targetDFA = stateMap.get(key);
        if (!targetDFA) {
          targetDFA = new DFAState(dfaStates.length, closure);
          dfaStates.push(targetDFA);
          stateMap.set(key, targetDFA);
          queue.push(targetDFA);
        }
        currentDFA.transitions.set(intervalIdx, targetDFA);
      }
    }
  }

  // MINIMIZATION (MOORE'S ALGORITHM)
  let partition: DFAState[][] = [];
  const nonAccepting = dfaStates.filter(s => !s.isAccepting);
  const accepting = dfaStates.filter(s => s.isAccepting);
  if (nonAccepting.length > 0) partition.push(nonAccepting);
  if (accepting.length > 0) partition.push(accepting);

  const stateToGroupId = new Map<number, number>();
  function updateGroupIds() {
    stateToGroupId.clear();
    for (let gId = 0; gId < partition.length; gId++) {
      for (const state of partition[gId]) {
        stateToGroupId.set(state.id, gId);
      }
    }
  }
  updateGroupIds();

  let partitionChanged = true;
  while (partitionChanged) {
    partitionChanged = false;
    const newPartition: DFAState[][] = [];
    for (const group of partition) {
      if (group.length <= 1) {
        newPartition.push(group);
        continue;
      }

      const sigMap = new Map<string, DFAState[]>();
      for (const s of group) {
        const sig = Array.from({ length: intervals.length }, (_, idx) => {
          const target = s.transitions.get(idx);
          return target ? stateToGroupId.get(target.id)! : -1;
        }).join(',');

        if (!sigMap.has(sig)) {
          sigMap.set(sig, []);
        }
        sigMap.get(sig)!.push(s);
      }

      if (sigMap.size > 1) {
        partitionChanged = true;
      }
      for (const subset of sigMap.values()) {
        newPartition.push(subset);
      }
    }
    partition = newPartition;
    updateGroupIds();
  }

  const startGroupIdx = partition.findIndex(group => group.some(s => s.id === 0));
  if (startGroupIdx !== -1 && startGroupIdx !== 0) {
    const [startGroup] = partition.splice(startGroupIdx, 1);
    partition.unshift(startGroup);
  }

  const originalIdToMinId = new Map<number, number>();
  for (let minId = 0; minId < partition.length; minId++) {
    for (const s of partition[minId]) {
      originalIdToMinId.set(s.id, minId);
    }
  }

  const minDFAStates: DFAState[] = [];
  for (let minId = 0; minId < partition.length; minId++) {
    const rep = partition[minId][0];
    const combinedNFAStates = new Set<NState>();
    for (const s of partition[minId]) {
      for (const ns of s.nfaStates) {
        combinedNFAStates.add(ns);
      }
    }
    const minState = new DFAState(minId, combinedNFAStates);
    minState.isAccepting = rep.isAccepting;
    minDFAStates.push(minState);
  }

  for (let minId = 0; minId < partition.length; minId++) {
    const minState = minDFAStates[minId];
    const rep = partition[minId][0];
    for (const [intervalIdx, targetState] of rep.transitions.entries()) {
      const targetMinId = originalIdToMinId.get(targetState.id)!;
      minState.transitions.set(intervalIdx, minDFAStates[targetMinId]);
    }
  }

  return { dfaStates: minDFAStates, intervals };
}

export interface CompiledDFATransitionConfig {
  dStateId: number;
  isAccepting: boolean;
  targets: {
    targetId: number;
    ranges: { start: number; end: number }[];
    isFallback: boolean;
    excluded: { start: number; end: number }[];
  }[];
}

/**
 * True when the pattern contains a lazy quantifier (*?, +?, ??, {n,m}?).
 * A DFA is inherently longest-match; for lazy patterns the target matcher must
 * stop at the first accepting position instead (Perl-like leftmost-first for
 * the common "scan until terminator" idiom, e.g. /CGPROGRAM[\s\S]*?ENDCG/).
 */
export function hasLazyQuantifier(regex: RegExp): boolean {
  try {
    const ast = regexpTree.parse(`/${regex.source}/${regex.flags.replace(/[gy]/g, '')}`);
    let found = false;
    regexpTree.traverse(ast, {
      Repetition(path: any) {
        const node = path.node ?? path;
        if (node.quantifier && node.quantifier.greedy === false) found = true;
      }
    });
    return found;
  } catch {
    return false;
  }
}

export function compileDFATransitions(regex: RegExp): {
  acceptingStateIds: number[];
  transitions: CompiledDFATransitionConfig[];
} {
  const { dfaStates, intervals } = compileDFA(regex);
  const acceptingStateIds = dfaStates.filter(s => s.isAccepting).map(s => s.id);

  const transitions: CompiledDFATransitionConfig[] = [];
  for (const dState of dfaStates) {
    const targetGroups = new Map<number, {start: number; end: number}[]>();
    for (const [intervalIdx, targetDFA] of dState.transitions.entries()) {
      const interval = intervals[intervalIdx];
      if (!targetGroups.has(targetDFA.id)) {
        targetGroups.set(targetDFA.id, []);
      }
      targetGroups.get(targetDFA.id)!.push({start: interval[0], end: interval[1]});
    }
    
    for (const [targetId, ranges] of targetGroups.entries()) {
      const sorted = [...ranges].sort((a, b) => a.start - b.start);
      const merged: {start: number; end: number}[] = [];
      for (const r of sorted) {
        if (merged.length === 0) {
          merged.push({start: r.start, end: r.end});
        } else {
          const last = merged[merged.length - 1];
          if (r.start <= last.end + 1) {
            last.end = Math.max(last.end, r.end);
          } else {
            merged.push({start: r.start, end: r.end});
          }
        }
      }
      targetGroups.set(targetId, merged);
    }
    
    const sortedTargets = Array.from(targetGroups.entries()).sort((a, b) => {
      const aWidth = a[1].reduce((sum, r) => sum + (r.end - r.start + 1), 0);
      const bWidth = b[1].reduce((sum, r) => sum + (r.end - r.start + 1), 0);
      return aWidth - bWidth;
    });

    // Complement of every transition range in this state: characters that must
    // NOT be accepted by the fallback transition.
    const covered: { start: number; end: number }[] = [];
    for (const ranges of targetGroups.values()) covered.push(...ranges);
    covered.sort((a, b) => a.start - b.start);
    const excluded: { start: number; end: number }[] = [];
    let cursor = 0;
    for (const r of covered) {
      if (r.start > cursor) excluded.push({ start: cursor, end: r.start - 1 });
      cursor = Math.max(cursor, r.end + 1);
    }
    if (cursor <= 0x10FFFF) excluded.push({ start: cursor, end: 0x10FFFF });

    const targets = sortedTargets.map(([targetId, ranges], j) => {
      // A fallback transition matches any char, so only use it when the excluded
      // set is small enough to guard cheaply (or empty).
      const width = ranges.reduce((sum, r) => sum + (r.end - r.start + 1), 0);
      const isFallback = j === sortedTargets.length - 1 && width > 30000 && excluded.length <= 16;
      return { targetId, ranges, isFallback, excluded };
    });

    transitions.push({
      dStateId: dState.id,
      isAccepting: dState.isAccepting,
      targets
    });
  }

  return { acceptingStateIds, transitions };
}

/**
 * Generates a clean, unique, and safe identifier from a RegExp pattern.
 */
export function getRegexGeneratedId(p: RegExp): string {
  const src = p.source;
  
  // Custom semantic mappings for common regex constructs to make them highly readable
  let cleaned = src
    .replace(/\[a-zA-Z0-9_\]/g, 'Word')
    .replace(/\[a-zA-Z_\]/g, 'Alpha')
    .replace(/\[a-zA-Z0-9\]/g, 'Alphanum')
    .replace(/\[a-zA-Z\]/g, 'Letter')
    .replace(/\[0-9a-fA-F\]/g, 'HexDigit')
    .replace(/\[0-9\]/g, 'Digit')
    .replace(/\\d/g, 'Digit')
    .replace(/\\w/g, 'Word')
    .replace(/\\s/g, 'Space')
    .replace(/\\t/g, 'Tab')
    .replace(/\\r/g, 'CarriageReturn')
    .replace(/\\n/g, 'Newline');
  
  // Replace non-alphanumeric characters with underscores
  cleaned = cleaned.replace(/[^a-zA-Z0-9]/g, '_');
  
  // Collapse consecutive underscores
  cleaned = cleaned.replace(/_+/g, '_');
  
  // Trim leading/trailing underscores
  cleaned = cleaned.replace(/^_+|_+$/g, '');
  
  // Fallback if empty
  if (!cleaned) {
    cleaned = 'Regex';
  }
  
  // Truncate to reasonable length (e.g. 24 chars) to prevent oversized identifiers
  if (cleaned.length > 24) {
    cleaned = cleaned.slice(0, 24);
  }
  
  // Ensure it doesn't start with a digit
  if (/^[0-9]/.test(cleaned)) {
    cleaned = '_' + cleaned;
  }
  
  // Calculate a 32-bit stable hash of the source & flags for absolute uniqueness
  const hashKey = `${p.source}///${p.flags}`;
  let hash = 0;
  for (let i = 0; i < hashKey.length; i++) {
    hash = (hash << 5) - hash + hashKey.charCodeAt(i);
    hash |= 0;
  }
  const unsignedHash = hash >>> 0;
  const hexHash = unsignedHash.toString(16).toUpperCase();
  
  return `${cleaned}_${hexHash}`;
}

// ---------------------------------------------------------------------------
// Shared emitter helpers: identical logic used by every target emitter.
// Only target-neutral code belongs here - no C#/Java/... specific output.
// ---------------------------------------------------------------------------

/**
 * Comment header describing a rule, emitted above generated parser code.
 */
export function getRuleComment(rule: any): string {
  const ruleId = rule.id;
  const uniqueId = rule.uniqueId ?? rule.id;
  let desc = '';
  switch (rule.type) {
    case 'literal': {
      const esc = escapeString(rule.value);
      desc = `Literal Rule: "${esc}"`;
      break;
    }
    case 'literalMatch': {
      const targetLiteral = escapeString(rule.value.literal);
      desc = `LiteralMatch Rule: "${targetLiteral}" /${rule.value.pattern.source}/`;
      break;
    }
    case 'caseInsensitiveLiteralMatch': {
      const targetLiteral = escapeString(rule.value.literal);
      desc = `CaseInsensitiveLiteralMatch Rule: "${targetLiteral}" /${rule.value.pattern.source}/`;
      break;
    }
    case 'caseInsensitiveLiteral': {
      const esc = escapeString(rule.value.source);
      desc = `Case-Insensitive Literal Rule: "${esc}"`;
      break;
    }
    case 'regex': {
      desc = `Regex Rule: ${rule.value.source}`;
      break;
    }
    case 'element': {
      desc = `Element Rule: ${rule.value.name}`;
      break;
    }
    case 'choice': {
      desc = `Choice Rule`;
      break;
    }
    case 'optional':
    case 'leadingTrivia':
    case 'trailingTrivia': {
      const isArray = Array.isArray(rule.value);
      if (!isArray) {
        desc = `Optional Rule`;
      } else {
        desc = `Optional List Rule`;
      }
      break;
    }
    case 'zeroOrMore': {
      desc = `Zero Or More Rule`;
      break;
    }
    case 'oneOrMore': {
      desc = `One Or More Rule`;
      break;
    }
    case 'not': {
      desc = `Not Lookahead Rule:`;
      break;
    }
    case 'assert': {
      desc = `Assert Lookahead Rule`;
      break;
    }
    case 'separatedBy': {
      desc = `Separated By List Rule`;
      break;
    }
    case 'eof': {
      desc = `EOF Rule`;
      break;
    }
    default: {
      desc = `Rule`;
      break;
    }
  }
  return `// ${desc} (id: ${ruleId}), (uniqueId: ${uniqueId})`;
}

/**
 * Expected-token message expression used by parser recovery code.
 */
export function getRecoveryErrorExpr(rule: any, defaultMsgExpr: string): string {
  if (rule.customErrorMessage) {
    return `"${escapeString(rule.customErrorMessage)}"`;
  }
  if (rule.type === 'regex' || rule.type === 'caseInsensitiveLiteral') {
    const pat = rule.value;
    if (pat && typeof pat === 'object') {
      if ('overrideName' in pat && typeof pat.overrideName === 'string') {
        return `"${escapeString(`Expected ${pat.overrideName}`)}"`;
      }
      return `"${escapeString(`Expected match for pattern: ${pat.source}`)}"`;
    }
  }
  return defaultMsgExpr;
}

/**
 * Validity test for a parsed node, shared by every target's parser code.
 */
export function getIsValidNodeExpr(varName: string): string {
  return `(${varName}.Width > 0 || ${varName}.Structure == NodeStructure.Eof)`;
}

/**
 * Range test on a char `c`, or null when the range lies beyond the BMP.
 */
export function charRangeExpr(r: { start: number; end: number }): string | null {
  if (r.start > 0xFFFF) return null;
  const end = Math.min(r.end, 0xFFFF);
  return r.start === end
    ? `c == ${formatChar(r.start)}`
    : `(c >= ${formatChar(r.start)} && c <= ${formatChar(end)})`;
}
// ===========================================================================
// Shared grammar analysis (used by every codegen target)
// ===========================================================================

export type DfaPatternType = 'Rule' | 'Spec';

export interface RegisteredDfaPattern {
  regex: RegExp;
  types: Set<DfaPatternType>;
  ruleIds: Set<number>;
  overrideName?: string;
}

/**
 * Registry of regex patterns seen in a grammar, shared by all targets.
 *
 * `scanPattern` walks a pattern value and registers every regex that needs a
 * generated DFA matcher (simple case-insensitive regexes are inlined by the
 * normal matching paths, except inside LiteralMatch where the DFA matcher is
 * always used). Each target then names the registered patterns and emits its
 * own DFA code.
 */
export class DfaRegistry {
  private readonly patternToDfaId = new Map<string, number>();
  private readonly patternToRuleIds = new Map<string, RegisteredDfaPattern>();
  private readonly patternToDfaMethodName = new Map<string, string>();
  private dfaCount = 0;

  static key(p: RegExp): string {
    return `${p.source}///${p.flags}`;
  }

  getDfaId(p: RegExp): number {
    const key = DfaRegistry.key(p);
    if (!this.patternToDfaId.has(key)) {
      this.patternToDfaId.set(key, this.dfaCount++);
    }
    return this.patternToDfaId.get(key)!;
  }

  registerPattern(p: RegExp, ruleId: number, type: DfaPatternType): void {
    const key = DfaRegistry.key(p);
    let match = this.patternToRuleIds.get(key);
    if (!match) {
      match = { regex: p, types: new Set(), ruleIds: new Set() };
      this.patternToRuleIds.set(key, match);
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

  scanPattern(pattern: any, ruleId: number, type: DfaPatternType): void {
    if (!pattern) return;
    if (pattern instanceof RegExp) {
      if (!isSimpleCaseInsensitiveRegex(pattern)) {
        this.registerPattern(pattern, ruleId, type);
      }
    } else if (typeof pattern === 'object') {
      if ('__isTokenMarker' in pattern) {
        this.scanPattern(pattern.pattern, ruleId, type);
      } else if ('literal' in pattern && 'pattern' in pattern) {
        // The LiteralMatch path always goes through the DFA matcher, so a
        // simple case-insensitive pattern still needs a generated DFA method -
        // even though simple patterns are inlined elsewhere and skipped above.
        if (pattern.pattern instanceof RegExp && isSimpleCaseInsensitiveRegex(pattern.pattern)) {
          this.registerPattern(pattern.pattern, ruleId, type);
        } else {
          this.scanPattern(pattern.pattern, ruleId, type);
        }
      } else if (Array.isArray(pattern)) {
        for (const p of pattern) this.scanPattern(p, ruleId, type);
      } else if ('item' in pattern || 'separator' in pattern) {
        this.scanPattern(pattern.item, ruleId, type);
        this.scanPattern(pattern.separator, ruleId, type);
      }
    }
  }

  /** Scans the default trivia patterns and every rule of every element. */
  scanGrammar(elements: SyntaxElement[]): void {
    if (SyntaxElement.defaultLeadingTrivia instanceof RegExp) this.scanPattern(SyntaxElement.defaultLeadingTrivia, 0, 'Spec');
    if (SyntaxElement.defaultTrailingTrivia instanceof RegExp) this.scanPattern(SyntaxElement.defaultTrailingTrivia, 0, 'Spec');
    for (const el of elements) {
      for (const rule of el.rules) {
        const ruleId = rule.id;
        if (rule.type === 'regex') {
          this.scanPattern(rule.value, ruleId, 'Rule');
        } else if (rule.type === 'literalMatch' || rule.type === 'caseInsensitiveLiteralMatch') {
          this.scanPattern(rule.value.pattern, ruleId, 'Rule');
        } else {
          this.scanPattern(rule.value, ruleId, 'Spec');
        }
      }
    }
  }

  get registeredPatterns(): Map<string, RegisteredDfaPattern> {
    return this.patternToRuleIds;
  }

  setDfaMethodName(key: string, name: string): void {
    this.patternToDfaMethodName.set(key, name);
  }

  getDfaMethodName(p: RegExp): string | undefined {
    return this.patternToDfaMethodName.get(DfaRegistry.key(p));
  }

  hasDfaMethod(p: RegExp): boolean {
    return this.patternToDfaMethodName.has(DfaRegistry.key(p));
  }
}

function mergeCharRanges(ranges: [number, number][]): [number, number][] {
  if (ranges.length <= 1) return ranges.map(r => [r[0], r[1]]);
  const sorted = [...ranges].sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [[sorted[0][0], sorted[0][1]]];
  for (let i = 1; i < sorted.length; i++) {
    const r = sorted[i];
    const last = merged[merged.length - 1];
    if (r[0] <= last[1] + 1) {
      if (r[1] > last[1]) last[1] = r[1];
    } else {
      merged.push([r[0], r[1]]);
    }
  }
  return merged;
}

function totalRangeWidth(ranges: [number, number][]): number {
  let total = 0;
  for (const [lo, hi] of ranges) total += hi - lo + 1;
  return total;
}

interface FirstRangeResult {
  ranges: [number, number][];
  nullable: boolean;
}

function extractRegexFirstRanges(regex: RegExp): FirstRangeResult | null {
  try {
    const start = buildNFA(regex.source, regex.flags);
    const visited = new Set<NState>([start]);
    const queue: NState[] = [start];
    const raw: [number, number][] = [];
    let nullable = false;
    while (queue.length > 0) {
      const s = queue.pop()!;
      if (s.isAccepting) nullable = true;
      for (const t of s.transitions) {
        const lo = Math.max(0, Math.min(0xFFFF, t.range[0]));
        const hi = Math.max(0, Math.min(0xFFFF, t.range[1]));
        if (lo <= hi) raw.push([lo, hi]);
      }
      for (const eps of s.epsilonTransitions) {
        if (!visited.has(eps)) {
          visited.add(eps);
          queue.push(eps);
        }
      }
    }
    const merged = mergeCharRanges(raw);
    if (totalRangeWidth(merged) > 60000) return null;
    return { ranges: merged, nullable };
  } catch {
    return null;
  }
}

function computePatternFirstRanges(
  pattern: any,
  visited: Set<number>,
  caseInsensitive: boolean = false
): FirstRangeResult | null {
  if (pattern === undefined || pattern === null) return { ranges: [], nullable: true };
  if (typeof pattern === 'string') {
    if (pattern.length === 0) return { ranges: [], nullable: true };
    const code = pattern.charCodeAt(0);
    const raw: [number, number][] = [[code, code]];
    if (caseInsensitive) {
      raw.push(...foldRange(code, code));
    }
    return { ranges: mergeCharRanges(raw), nullable: false };
  }
  if (pattern instanceof RegExp) {
    return extractRegexFirstRanges(pattern);
  }
  if (Array.isArray(pattern)) {
    const raw: [number, number][] = [];
    let nullable = false;
    for (const p of pattern) {
      const r = computePatternFirstRanges(p, visited, caseInsensitive);
      if (!r) return null;
      raw.push(...r.ranges);
      if (r.nullable) nullable = true;
    }
    return { ranges: mergeCharRanges(raw), nullable };
  }
  if (pattern instanceof SyntaxElement) {
    if (visited.has(pattern.id)) return null;
    visited.add(pattern.id);
    try {
      const raw: [number, number][] = [];
      let allNullable = true;
      for (const rule of pattern.rules) {
        const r = computeRuleFirstRanges(rule, visited);
        if (!r) return null;
        raw.push(...r.ranges);
        if (!r.nullable) {
          allNullable = false;
          break;
        }
      }
      return { ranges: mergeCharRanges(raw), nullable: allNullable };
    } finally {
      visited.delete(pattern.id);
    }
  }
  if (typeof pattern === 'object') {
    if ('__isTokenMarker' in pattern) {
      return computePatternFirstRanges((pattern as any).pattern, visited, caseInsensitive);
    }
    if ('__isLiteralExp' in pattern) {
      const marker = pattern as any;
      return computePatternFirstRanges(marker.literal, visited, caseInsensitive);
    }
  }
  return null;
}

function computeRuleFirstRanges(rule: Rule, visited: Set<number>): FirstRangeResult | null {
  switch (rule.type) {
    case 'literal':
    case 'regex':
      return computePatternFirstRanges(rule.value, visited, false);
    case 'caseInsensitiveLiteral':
      return computePatternFirstRanges(rule.value, visited, true);
    case 'literalMatch':
      return computePatternFirstRanges(rule.value?.literal, visited, false);
    case 'caseInsensitiveLiteralMatch':
      return computePatternFirstRanges(rule.value?.literal, visited, true);
    case 'element':
    case 'choice':
    case 'oneOrMore':
      return computePatternFirstRanges(rule.value, visited, false);
    case 'separatedBy':
      return computePatternFirstRanges(rule.value?.item, visited, false);
    case 'leadingTrivia':
      return SyntaxElement.isDefaultTrivia(rule.value, true) ? { ranges: [], nullable: true } : null;
    case 'trailingTrivia':
      return SyntaxElement.isDefaultTrivia(rule.value, false) ? { ranges: [], nullable: true } : null;
    case 'optional':
    case 'zeroOrMore': {
      const r = computePatternFirstRanges(rule.value, visited, false);
      if (!r) return null;
      return { ranges: r.ranges, nullable: true };
    }
    default:
      return null;
  }
}

export interface GrammarExpectation {
  uniqueId: number;
  rule: Rule;
  elementName: string;
  descriptions: string[];
}

/**
 * Whole-grammar analysis shared by every target: assigns rule uniqueIds, then
 * derives the flat rule list, next-sibling sets, loop rules, uniqueId -> ruleId
 * mapping, expected-rule descriptions and sound recovery first-set char ranges.
 * Targets only format these into their own syntax.
 */
export class GrammarAnalysis {
  public readonly rules: Rule[];
  public readonly nextSiblings = new Map<number, Set<number>>();
  public readonly loopRules = new Set<number>();
  public readonly ruleIdMapping: { uniqueId: number; ruleId: number }[] = [];
  public readonly expectations: GrammarExpectation[] = [];
  /**
   * Recovery first-set filter keyed by uniqueId. Values are flat inclusive
   * UTF-16 code unit pairs [lo0, hi0, lo1, hi1, ...].
   * - Missing key: unknown / unpruned (always attempt).
   * - Empty array []: EOF rule (only attempt when offset == text.length).
   * - Non-empty array: attempt only when offset == text.length or text[offset]
   *   falls inside at least one [lo, hi] pair (already unioned with default
   *   leading trivia start chars).
   */
  public readonly ruleFirstRanges = new Map<number, number[]>();

  constructor(elements: SyntaxElement[]) {
    let uniqueIdCounter = 1;
    for (const el of elements) {
      for (const rule of el.rules) {
        rule.uniqueId = uniqueIdCounter++;
      }
    }

    this.rules = elements.flatMap(el => el.rules);

    // Default leading trivia can precede any token/element match, so its start
    // chars are unioned into every non-EOF rule entry (soundness). If custom
    // trivia has unknown start chars, we skip emitting non-EOF filters.
    const triviaFirst = SyntaxElement.defaultLeadingTrivia
      ? computePatternFirstRanges(SyntaxElement.defaultLeadingTrivia, new Set())
      : { ranges: [] as [number, number][], nullable: true };

    for (const el of elements) {
      el.rules.forEach((rule, idx) => {
        const uId = rule.uniqueId ?? rule.id;
        this.ruleIdMapping.push({ uniqueId: uId, ruleId: rule.id });

        // 1. Next siblings
        const sibs = (rule.nextSiblingRules && rule.nextSiblingRules.length > 0) ? rule.nextSiblingRules : el.rules.slice(idx + 1);
        const sibIds = sibs.filter(r => r && !RuleHelper.isTrivia(r)).map(r => r.uniqueId ?? r.id);
        if (sibIds.length > 0) {
          if (!this.nextSiblings.has(uId)) this.nextSiblings.set(uId, new Set());
          const sibSet = this.nextSiblings.get(uId)!;
          for (const id of sibIds) sibSet.add(id);
        }

        // 2. Loop rules
        if (RuleHelper.isLoop(rule)) this.loopRules.add(uId);

        // 3. Recovery first-set char ranges
        if (rule.type === 'eof') {
          this.ruleFirstRanges.set(uId, []);
        } else if (triviaFirst !== null) {
          const rf = computeRuleFirstRanges(rule, new Set());
          if (rf !== null) {
            const merged = mergeCharRanges([...rf.ranges, ...triviaFirst.ranges]);
            if (totalRangeWidth(merged) <= 32768) {
              const flat: number[] = [];
              for (const [lo, hi] of merged) {
                flat.push(lo, hi);
              }
              this.ruleFirstRanges.set(uId, flat);
            }
          }
        }

        // 4. Expected rule descriptions
        const descriptions: string[] = [];
        if (rule.type === 'choice' && Array.isArray(rule.value)) {
          for (const pat of rule.value) descriptions.push(SyntaxElement.getPatternDescription(pat));
        } else if (rule.type === 'separatedBy' && rule.value) {
          if (rule.value.item) descriptions.push(SyntaxElement.getPatternDescription(rule.value.item));
          if (rule.value.separator) descriptions.push(SyntaxElement.getPatternDescription(rule.value.separator));
        } else if (rule.value !== undefined && rule.value !== null) {
          descriptions.push(SyntaxElement.getPatternDescription(rule.value));
        }
        this.expectations.push({ uniqueId: uId, rule, elementName: el.name, descriptions });
      });
    }
  }
}

import { parsePeg, installPegRuntime } from './peg-parser';
import { matchRegex, WS_REGEX, nextRuleId, isSimpleCaseInsensitiveRegex } from './utils';

export interface SuggestionItem {
  label: string;
  insertText: string;
  type: 'method' | 'class' | 'variable' | 'keyword';
  description: string;
}

export const GRAMMAR_SUGGESTIONS: SuggestionItem[] = [
  { label: 'Expects', insertText: 'Expects(', type: 'method', description: 'Schedule standard terminal literal / sub-element rule' },
  { label: 'OneOff', insertText: 'OneOff(', type: 'method', description: 'Schedule a speculative choice selection (any matched pattern)' },
  { label: 'OneOffToken', insertText: 'OneOffToken(', type: 'method', description: 'Schedule speculative choice branch match while automatically handling skipped trivias' },
  { label: 'Element', insertText: 'Element(', type: 'method', description: 'Helper to return a new named SyntaxElement' },
  { label: 'LiteralMatch', insertText: 'LiteralMatch(', type: 'method', description: 'Match strict terminal word/keyword/literal' },
  { label: 'Token', insertText: 'Token(', type: 'method', description: 'Inject clean terminal lexical Token marker (wraps literals/regexes)' },
  { label: 'Optional', insertText: 'Optional(', type: 'method', description: 'Mark element rule as fully optional' },
  { label: 'ZeroOrMore', insertText: 'ZeroOrMore(', type: 'method', description: 'Repetition: loop consecutive matches. Overloaded to support choices if passed array/multiple parameters' },
  { label: 'ZeroOrMoreToken', insertText: 'ZeroOrMoreToken(', type: 'method', description: 'Repetition loops through matches, automatically skipping default leading/trailing trivia around each loop item' },
  { label: 'OneOrMore', insertText: 'OneOrMore(', type: 'method', description: 'Repetition: loop consecutive matches requires at least 1 match. Overloaded to support choices if passed array/multiple parameters' },
  { label: 'OneOrMoreToken', insertText: 'OneOrMoreToken(', type: 'method', description: 'Repetition loops through matches (at least 1 required), automatically skipping default leading/trailing trivia around each loop item' },
  { label: 'LeadingTrivia', insertText: 'LeadingTrivia(', type: 'method', description: 'Define expected default preceding layout whitespaces or comments' },
  { label: 'TrailingTrivia', insertText: 'TrailingTrivia(', type: 'method', description: 'Define expected default trailing layout whitespaces or comments' },
  { label: 'Whitespace', insertText: 'Whitespace()', type: 'method', description: 'Consume contiguous space layouts' },
  { label: 'EnumTarget', insertText: 'EnumTarget()', type: 'method', description: 'Flag elements for C# enum compilation structures' },
  { label: 'BeginScope', insertText: 'BeginScope(', type: 'method', description: 'Signal local lexical namespace creation (e.g., matching brace "{" )' },
  { label: 'EndScope', insertText: 'EndScope(', type: 'method', description: 'Signal local lexical namespace termination (e.g., matching brace "}" )' },
  { label: 'ExpectsEOF', insertText: 'ExpectsEOF()', type: 'method', description: 'Enforce complete final end-of-file condition' },
  { label: 'As', insertText: 'As(', type: 'method', description: 'Assign field property name/label to the matched result' },
  { label: 'WithError', insertText: 'WithError(', type: 'method', description: 'Attach a custom user-defined manual error message to the last defined rule' },
  { label: 'Inline', insertText: 'Inline()', type: 'method', description: 'Inline this element, copying its rules directly into any receiving element at runtime' },
  { label: 'InlinedElement', insertText: 'InlinedElement()', type: 'method', description: 'Helper to return a new anonymous, inlined SyntaxElement' },
  { label: 'MapToEnum', insertText: 'MapToEnum(', type: 'method', description: 'Map matched string tokens to target C# compilation enumerations' },
  { label: 'SeparatedBy', insertText: 'SeparatedBy(', type: 'method', description: 'Sequence matcher for elements separated by distinct separator literal/token' },
  { label: 'SeparatedByToken', insertText: 'SeparatedByToken(', type: 'method', description: 'Sequence matcher for elements separated by separator while skipping trivia' },
  { label: 'Assert', insertText: 'Assert(', type: 'method', description: 'Lookahead assertion checker: verify ahead without consuming incoming layout streams' },
  { label: 'SyntaxElement', insertText: 'SyntaxElement', type: 'class', description: 'Compiler blueprint construct initializer' },
  { label: 'Sort', insertText: 'Sort(', type: 'keyword', description: 'Sort array inputs descending by pattern length' },
  { label: 'DefaultLeadingTrivia', insertText: 'DefaultLeadingTrivia', type: 'variable', description: 'Pre-registered standard spacer elements container' },
  { label: 'DefaultTrailingTrivia', insertText: 'DefaultTrailingTrivia', type: 'variable', description: 'Pre-registered standard spacer elements container' },
  { label: 'Required', insertText: 'Required(', type: 'method', description: 'Mark element rule as required in an unordered or optional list rule' },
  { label: 'Unordered', insertText: 'Unordered(', type: 'method', description: 'Match zero, one, or multiple rules in any order' },
  { label: 'Regex', insertText: 'Regex(', type: 'method', description: 'Create a named or standard regular expression pattern' },
];

export function Required(pattern: any): any {
  if (pattern && typeof pattern === 'object' && '__isRequiredRule' in pattern) {
    return pattern;
  }
  return { __isRequiredRule: true, pattern };
}

function getUnexpectedToken(text: string, offset: number, recoveredOffset?: number): string {
  export function getUnexpectedToken(text: string, offset: number, recoveredOffset?: number): string {
    if (recoveredOffset !== undefined && recoveredOffset > offset) {
      return text.slice(offset, recoveredOffset).trim();
    }
    const slice = text.slice(offset).trim();
    return slice.split(/\s+/)[0] || "EOF";
  }

  // End of the text region getUnexpectedToken reads: the message embeds this
  // text, so a cached result carrying it must declare the dependency or an edit
  // inside the quoted snippet leaves a stale message behind.
  function unexpectedTokenDependencyEnd(text: string, offset: number, recoveredOffset?: number): number {
    export function unexpectedTokenDependencyEnd(text: string, offset: number, recoveredOffset?: number): number {
      if (recoveredOffset !== undefined && recoveredOffset > offset) {
        return recoveredOffset;
      }
      const rest = text.slice(offset);
      const leading = rest.length - rest.trimStart().length;
      const trimmed = rest.trimStart();
      const firstSpace = trimmed.search(/\s/);
      return offset + leading + (firstSpace === -1 ? trimmed.length : firstSpace);
    }

    // ==========================================
    // SECTION 1: GLOBAL TYPE & INTERFACE DEFINITIONS
    // ==========================================

    export type RuleType =
      | 'literal'
      | 'caseInsensitiveLiteral'
      | 'regex'
      | 'element'
      | 'not'
      | 'assert'
      | 'separatedBy'
      | 'choice'
      | 'optional'
      | 'leadingTrivia'
      | 'trailingTrivia'
      | 'zeroOrMore'
      | 'oneOrMore'
      | 'eof'
      | 'literalMatch'
      | 'caseInsensitiveLiteralMatch'
      | 'external';

    /**
     * Stateful external scanner shared by both the PEG and GLR engines (e.g. for
     * Python INDENT/DEDENT, heredocs, or raw string delimiters).
     * Implement `cloneState` whenever `TState` is mutated in place so backtracking
     * (PEG) and parallel branches (GLR) remain isolated.
     */
    export interface ExternalScanner<TState = any> {
      /** Unique identifier used for diagnostics and codegen. */
      name: string;
      /** Creates the initial scanner state at offset 0. */
      createState(): TState;
      /** Attempts to match a token at `offset`. Returns null when it does not match. */
      scan(text: string, offset: number, state: TState): { width: number; state?: TState; tokenType?: string } | null;
      /** Optional snapshot hook for backtracking / parallel GLR branches. */
      cloneState?(state: TState): TState;
    }

    export interface Rule {
      id: number;
      uniqueId?: number;
      type: RuleType;
      value?: any;
      label?: string;
      ignored?: boolean;
      isToken?: boolean;
      hasTokenWarning?: boolean; // Set when Token wraps choice elements inside OneOff
      hasLiteralMatchWarning?: boolean; // Set when LiteralMatch wraps choice elements inside OneOff
      primitiveType?: string;
      requiredIndices?: Set<number>;
      customErrorMessage?: string;
      /** Name of the token marker this rule was built from, e.g. Token(re, "Identifier"). */
      tokenName?: string;
      /** Optional operator precedence used by the GLR table builder (ignored by PEG). */
      precedence?: number;
      /** Optional associativity used by the GLR table builder (ignored by PEG). */
      associativity?: 'left' | 'right' | 'none';
      isBeginScope?: boolean;
      isEndScope?: boolean;
      parentElement?: SyntaxElement;

      // Cached properties directly on Rule for fast lookup and codegen inspection
      cachedExpectations?: any[];
      nextSiblingRules?: Rule[];
      followRulesByStack?: Map<string, Rule[]>;
      /** First-set info per alternative (choice / loop array values), see FirstInfo. */
      cachedAltFirsts?: (FirstInfo | null)[];
      /** Keyword dispatch for alternatives with literal starts (null = none). */
      cachedKeywordDispatch?: KeywordTrieNode | null;
      cachedKeywordAlways?: number[];
    }

    /**
     * What can start a pattern: the character ranges a match can begin with,
     * whether it can match empty input, or whether nothing can be proven
     * (regex starts, recursion). Only `unknown: false, nullable: false` enables
     * skipping an alternative that cannot start at the current offset.
     */
    export interface FirstInfo {
      ranges: [number, number][];
      /** Regex/string starts, tested exactly at runtime (side-effect free). */
      patterns: (string | RegExp)[];
      /** Exact literal prefixes a match can start with (drives keyword dispatch). */
      literals: { text: string; ignoreCase: boolean }[];
      nullable: boolean;
      unknown: boolean;
    }

    /** Trie of lowercased literal prefixes; `alternatives` are rule alternatives
     *  whose required prefix ends at this node. */
    export interface KeywordTrieNode {
      children: Map<number, KeywordTrieNode>;
      alternatives: number[];
      /** Any inserted literal starts with a whitespace char (disables the
       *  post-whitespace dispatch, where the token could start inside the run). */
      hasWhitespaceLiteral: boolean;
    }

    export class RuleHelper {
      public static isList(rule: Rule): boolean {
        return rule.type == "choice" || rule.type === 'zeroOrMore' || rule.type === 'oneOrMore' || rule.type === 'separatedBy';
      }

      public static isTrivia(rule: Rule): boolean {
        return rule.type === 'leadingTrivia' || rule.type === 'trailingTrivia';
      }

      public static isOptional(rule: Rule): boolean {
        return rule.type === 'optional' || rule.type === 'zeroOrMore' || rule.type === 'leadingTrivia' || rule.type === 'trailingTrivia';
      }

      public static isLiteral(rule: Rule): boolean {
        return rule.type == "literal" || rule.type == "caseInsensitiveLiteral" || rule.type == "literalMatch" || rule.type == "caseInsensitiveLiteralMatch";
      }

      public static isStructural(rule: Rule): boolean {
        if (rule.type === 'leadingTrivia' || rule.type === 'trailingTrivia') return false;
        if (rule.type === 'optional' || rule.type === 'zeroOrMore') return false;
        if (rule.type === 'not' || rule.type === 'assert') return false;
        return true;
      }

      public static isLoop(rule: Rule): boolean {
        return rule.type === 'zeroOrMore' || rule.type === 'oneOrMore' || rule.type == "separatedBy";
      }

      // ---------------------------------------------------------------------
      // Classification predicates. Code generators (and anything else walking
      // rules) must use these instead of comparing rule.type by hand: a new rule
      // type is then classified once, here, rather than in every target.
      // ---------------------------------------------------------------------

      public static isChoice(rule: Rule): boolean {
        return rule.type === 'choice';
      }

      /** element | optional | assert: rules whose value is one element. */
      public static isDirectElementRule(rule: Rule): boolean {
        return rule.type === 'element' || rule.type === 'optional' || rule.type === 'assert';
      }

      /** zeroOrMore | oneOrMore: flat repetition (separatedBy interleaves separators). */
      public static isSimpleRepetition(rule: Rule): boolean {
        return rule.type === 'zeroOrMore' || rule.type === 'oneOrMore';
      }

      /** Rules that contribute a factory-method parameter. */
      public static isParam(rule: Rule): boolean {
        return (
          rule.type === 'element' ||
          rule.type === 'optional' ||
          rule.type === 'choice' ||
          rule.type === 'zeroOrMore' ||
          rule.type === 'oneOrMore' ||
          rule.type === 'separatedBy' ||
          rule.type === 'regex' ||
          ((rule.type === 'literalMatch' || rule.type === 'caseInsensitiveLiteralMatch') && !!rule.label)
        );
      }

      /** Parameters that default to null: optional and choice (plus reference types). */
      public static isNullableParam(rule: Rule): boolean {
        return rule.type === 'optional' || rule.type === 'choice';
      }

      /** Parameters typed as their matched text. */
      public static yieldsStringParam(rule: Rule): boolean {
        return (rule.type === 'regex' || rule.type === 'literalMatch' || rule.type === 'caseInsensitiveLiteralMatch') && !rule.primitiveType;
      }

      /** Rules that may hold an element (or array of elements) as children, beyond
       *  the element/choice cases handled separately. */
      public static takesElementChildren(rule: Rule): boolean {
        return rule.type === 'optional' || rule.type === 'leadingTrivia' || rule.type === 'trailingTrivia'
          || rule.type === 'zeroOrMore' || rule.type === 'oneOrMore';
      }

      /** Rules that reset ctx.ForceRecover when entered (oneOrMore resets per
       *  iteration instead, so it is excluded). Mirrors the TS engine. */
      public static resetsForceRecover(rule: Rule): boolean {
        return rule.type === 'choice' || rule.type === 'optional' || rule.type === 'leadingTrivia'
          || rule.type === 'trailingTrivia' || rule.type === 'zeroOrMore' || rule.type === 'separatedBy';
      }

      /** Rules a recovery scan may synchronize on in ParseRule. */
      public static canServeAsRecoverySync(rule: Rule): boolean {
        return rule.type === 'zeroOrMore' || rule.type === 'oneOrMore' || rule.type === 'optional';
      }

      public static hasArrayValue(rule: Rule): boolean {
        return (rule.type === 'choice' || rule.type === 'zeroOrMore' || rule.type === 'oneOrMore') && Array.isArray(rule.value);
      }

      public static hasSubPatterns(rule: Rule): boolean {
        return rule.type === 'choice' || rule.type === 'zeroOrMore' || rule.type === 'oneOrMore';
      }

      public static isTerminalTextValue(rule: Rule): boolean {
        return (rule.type === 'literal' || rule.type === 'caseInsensitiveLiteral') && typeof rule.value === 'string';
      }

      public static getTerminalString(rule: Rule): string | null {
        if ((rule.type === 'literal' || rule.type === 'caseInsensitiveLiteral') && typeof rule.value === 'string') {
          return rule.value;
        }
        if (rule.type === 'literalMatch' || rule.type === 'caseInsensitiveLiteralMatch') {
          const lit = rule.value?.literal;
          if (lit !== undefined && lit !== null && typeof lit === 'string') {
            return lit;
          }
        }
        return null;
      }

      public static hasOptionalOrTriviaOrLoop(rule: Rule): boolean {
        return rule.type === 'optional' || rule.type === 'leadingTrivia' || rule.type === 'trailingTrivia' || rule.type === 'zeroOrMore';
      }

      public static isOptionOrTriviaOrLoopOrNot(rule: Rule): boolean {
        return rule.type === 'optional' || rule.type === 'leadingTrivia' || rule.type === 'trailingTrivia' || rule.type === 'zeroOrMore' || rule.type === 'oneOrMore' || rule.type === 'not';
      }

      public static isRepetitionOrOptional(rule: Rule): boolean {
        return rule.type === 'optional' || rule.type === 'zeroOrMore' || rule.type === 'oneOrMore';
      }
    }

    export interface ParseError {
      message: string;
      offset: number;
      recoveredOffset?: number;
    }

    export interface ParseResult {
      ast: GreenNode | null;
      newOffset: number;
      error?: string;
      ruleId?: number;
      dependencyLimit: number;
      recoveredErrors?: ParseError[];
      astDelta?: number;
    }

    // ==========================================
    // SECTION 2: GREEN NODE & RED NODE (moved to ./cst.ts)
    // ==========================================
    import { GreenNode, RedNode, setCstRuleLookup } from './cst';
    export { GreenNode, RedNode, setCstRuleLookup } from './cst';
    export { GreenNode, RedNode, setCstRuleLookup } from './cst';

    // ==========================================
    // SECTION 3: SYNTAXELEMENT (ENGINE BACKBONE)
    // ==========================================

    export class SyntaxElement {

      public static Reset() {
        SyntaxElement.registry.clear();
        SyntaxElement.ruleRegistry.clear();
        SyntaxElement.allInstances = [];
        SyntaxElement.defaultLeadingTrivia = undefined;
        SyntaxElement.defaultTrailingTrivia = undefined;
        // Ids come from the shared nextRuleId registry, which is intentionally not
        // reset: ids stay unique across grammar reloads (memo and dispatch keys).
        // Green nodes are hash-consed in a process-wide cache that survives a
        // reload, so caches keyed by green identity (e.g. query matches) also key
        // on this version to avoid serving results from the previous grammar.
        SyntaxElement.grammarVersion++;
      }

      public static grammarVersion = 0;

      public static defaultLeadingTrivia?: string | RegExp | SyntaxElement;
      public static defaultTrailingTrivia?: string | RegExp | SyntaxElement;

      public static registry = new Map<string, SyntaxElement>();
      public static ruleRegistry = new Map<number, Rule>();
      public static allInstances: SyntaxElement[] = [];

      public readonly id: number;
      public readonly name: string;
      public readonly rules: Rule[] = [];

      public isInlined: boolean = false;
      public warnings: string[] = [];

      public get isHiddenElement(): boolean {
        return this.isInlined;
      }
      public set isHiddenElement(val: boolean) {
        this.isInlined = val;
      }

      public enumName: string | null = null;
      /** Optional precedence / associativity metadata for the GLR table builder (ignored by PEG). */
      public precedence: number | undefined = undefined;
      public associativity: 'left' | 'right' | 'none' | undefined = undefined;

      public addWarning(message: string): void {
        if (!this.warnings.includes(message)) {
          this.warnings.push(message);
        }
      }

      private checkInliningRecursion(source: any): void {
        const checkSingle = (item: any) => {
          const unwrapped = SyntaxElement.unwrapPattern(item);
          if (unwrapped instanceof SyntaxElement) {
            if (unwrapped.isInlined || this.isInlined) {
              if (this.detectEndlessInliningRecursion(unwrapped)) {
                throw new Error(`Endless recursion prohibited: inlining loop detected on element '${unwrapped.name || "Inlined"}'`);
              }
            }
          }
        };

        if (Array.isArray(source)) {
          source.forEach(checkSingle);
        } else {
          checkSingle(source);
        }
      }

      private detectEndlessInliningRecursion(source: SyntaxElement, visited = new Set<SyntaxElement>()): boolean {
        if (source === this) return true;
        if (visited.has(source)) return false;
        visited.add(source);

        for (const rule of source.rules) {
          if (rule.type === 'element' && rule.value instanceof SyntaxElement) {
            if (this.detectEndlessInliningRecursion(rule.value, visited)) return true;
          } else if (rule.type === 'choice' || rule.type === 'zeroOrMore' || rule.type === 'oneOrMore' || rule.type === 'optional') {
            const vals = Array.isArray(rule.value) ? rule.value : [rule.value];
            for (const val of vals) {
              const unwrapped = SyntaxElement.unwrapPattern(val);
              if (unwrapped instanceof SyntaxElement) {
                if (this.detectEndlessInliningRecursion(unwrapped, visited)) return true;
              }
            }
          } else if (rule.type === 'separatedBy' && rule.value) {
            const itemUnwrapped = SyntaxElement.unwrapPattern(rule.value.item);
            const checkElement = (p: any): boolean => {
              if (p instanceof SyntaxElement) {
                return this.detectEndlessInliningRecursion(p, visited);
              } else if (Array.isArray(p)) {
                return p.some(checkElement);
              }
              return false;
            };
            if (checkElement(itemUnwrapped)) return true;
            const sepUnwrapped = SyntaxElement.unwrapPattern(rule.value.separator);
            if (sepUnwrapped instanceof SyntaxElement && this.detectEndlessInliningRecursion(sepUnwrapped, visited)) return true;
          }
        }
        return false;
      }

      private inlineElementRules(source: SyntaxElement): void {
        this.checkInliningRecursion(source);

        // copy warnings too so they bubble up if any
        for (const warn of source.warnings) {
          this.addWarning(warn);
        }

        for (const rule of source.rules) {
          const newId = nextRuleId(rule);
          if (rule.type === 'element' && rule.value instanceof SyntaxElement && rule.value.isInlined) {
            this.inlineElementRules(rule.value);
          } else {
            this.rules.push({
              ...rule,
              id: newId,
              value: this.cloneRuleValue(rule.value)
            });
          }
        }
      }

      private cloneRuleValue(val: any): any {
        if (val === null || val === undefined) return val;
        if (val instanceof SyntaxElement) {
          return val;
        }
        // RegExp has no enumerable own keys, so cloning it key-by-key would turn it
        // into {}. It is immutable and safe to share.
        if (val instanceof RegExp) {
          return val;
        }
        // Class instances must keep their prototype: a cloned LiteralExp would
        // become a plain object and fail the instanceof checks in Token() and
        // LiteralMatch(), even though its fields survived.
        if (val instanceof LiteralExp) {
          return new LiteralExp(this.cloneRuleValue(val.literal), this.cloneRuleValue(val.pattern));
        }
        if (Array.isArray(val)) {
          return val.map(item => this.cloneRuleValue(item));
        }
        if (typeof val === 'object') {
          const cloned: any = {};
          for (const k of Object.keys(val)) {
            cloned[k] = this.cloneRuleValue(val[k]);
          }
          return cloned;
        }
        return val;
      }

      public get isEnumTarget(): boolean {
        return this.enumName !== null;
      }

      constructor(name: string) {
        this.name = name;
        // Elements and rules share one id space (see nextRuleId): element ids are
        // handed out by the same registry, so an element id can never equal a rule
        // id. That is what lets ParseRule dispatch on a single integer.
        this.id = nextRuleId(this);
        SyntaxElement.registry.set(name, this);
        SyntaxElement.allInstances.push(this);
        SyntaxElement.grammarVersion++;
      }

      public get structuralRules(): Rule[] {
        return this.rules.filter(rule => {
          return (
            rule.type !== 'optional' &&
            rule.type !== 'leadingTrivia' &&
            rule.type !== 'trailingTrivia'
          );
        });
      }

      public static getPatternDescription(pat: any): string {
        if (!pat) return "unknown";
        if (pat instanceof SyntaxElement) return pat.name || "anonymous element";
        if (typeof pat === 'object') {
          if ('__isTokenMarker' in pat) return pat.name || SyntaxElement.getPatternDescription(pat.pattern);
          if ('__isLiteralExp' in pat) return `"${pat.literal}"`;
        }
        if (pat instanceof RegExp) {
          if ('overrideName' in pat && typeof (pat as any).overrideName === 'string') {
            return (pat as any).overrideName;
          }
          return pat.source;
        }
        return `"${String(pat)}"`;
      }

      /**
       * Describes the patterns a rule can match, purely from the rule itself.
       * Deterministic: unlike expected-path context, it never depends on what the
       * parser explored before reaching this rule.
       */
      public static describeRulePatterns(rule: Rule | null | undefined): string[] {
        if (!rule) return [];
        if (rule.type === 'choice' && Array.isArray(rule.value)) {
          return rule.value.map(p => SyntaxElement.getPatternDescription(p));
        }
        if (rule.type === 'separatedBy' && rule.value) {
          const descriptions: string[] = [];
          if (rule.value.item) descriptions.push(SyntaxElement.getPatternDescription(rule.value.item));
          if (rule.value.separator) descriptions.push(SyntaxElement.getPatternDescription(rule.value.separator));
          return descriptions;
        }
        if (rule.value === undefined || rule.value === null) return [];
        return [SyntaxElement.getPatternDescription(rule.value)];
      }

      public static unwrapPattern(p: any): any {
        if (p && typeof p === 'object') {
          if ('__isTokenMarker' in p) {
            return SyntaxElement.unwrapPattern(p.pattern);
          }
          if ('__isLiteralExp' in p || ('literal' in p && 'pattern' in p)) {
            return p.literal;
          }
          if ('pattern' in p) {
            return p.pattern;
          }
        }
        return p;
      }

      public static arePatternsEquivalent(a: any, b: any): boolean {
        if (a === b) return true;
        if (!a || !b) return false;

        const ua = SyntaxElement.unwrapPattern(a);
        const ub = SyntaxElement.unwrapPattern(b);

        if (ua === ub) return true;
        if (!ua || !ub) return false;

        if (ua instanceof RegExp && ub instanceof RegExp) {
          return ua.source === ub.source && ua.flags === ub.flags;
        }

        if (ua instanceof SyntaxElement && ub instanceof SyntaxElement) {
          return ua.name === ub.name;
        }

        if (Array.isArray(ua) && Array.isArray(ub)) {
          if (ua.length !== ub.length) return false;
          for (let i = 0; i < ua.length; i++) {
            if (!SyntaxElement.arePatternsEquivalent(ua[i], ub[i])) return false;
          }
          return true;
        }

        return false;
      }

      public static isPatternNullable(pattern: any, nullable: Map<SyntaxElement, boolean>): boolean {
        if (!pattern) return true;
        if (pattern instanceof SyntaxElement) {
          return nullable.get(pattern) === true;
        }
        if (typeof pattern === 'string') {
          return pattern === ""; // Only empty string is nullable
        }
        if (pattern instanceof RegExp) {
          try {
            const anchored = new RegExp('^(?:' + pattern.source + ')');
            return anchored.test("");
          } catch (_) {
            return false;
          }
        }
        return false;
      }

      public static isRuleNullable(rule: Rule, nullable: Map<SyntaxElement, boolean>): boolean {
        switch (rule.type) {
          case 'literal':
          case 'regex':
          case 'element':
            return SyntaxElement.isPatternNullable(SyntaxElement.unwrapPattern(rule.value), nullable);
          case 'not':
          case 'assert':
          case 'eof':
          case 'leadingTrivia':
          case 'trailingTrivia':
            return true; // zero-width
          case 'optional':
          case 'zeroOrMore':
            return true;
          case 'separatedBy': {
            const itemUnwrapped = SyntaxElement.unwrapPattern(rule.value.item);
            if (Array.isArray(itemUnwrapped)) {
              return itemUnwrapped.some((alt: any) => SyntaxElement.isPatternNullable(SyntaxElement.unwrapPattern(alt), nullable));
            }
            return SyntaxElement.isPatternNullable(itemUnwrapped, nullable);
          }
          case 'oneOrMore':
            if (Array.isArray(rule.value)) {
              return rule.value.some((alt: any) => SyntaxElement.isPatternNullable(SyntaxElement.unwrapPattern(alt), nullable));
            }
            return SyntaxElement.isPatternNullable(SyntaxElement.unwrapPattern(rule.value), nullable);
          case 'choice':
            if (Array.isArray(rule.value)) {
              return rule.value.some((alt: any) => SyntaxElement.isPatternNullable(SyntaxElement.unwrapPattern(alt), nullable));
            }
            return false;
          default:
            return false;
        }
      }

      public getFirstReachableElements(nullable: Map<SyntaxElement, boolean>): Set<SyntaxElement> {
        const referenced = new Set<SyntaxElement>();
        if (!this.rules) return referenced;

        for (const rule of this.rules) {
          if (rule.type === 'element' && rule.value instanceof SyntaxElement) {
            referenced.add(rule.value);
          } else if (
            rule.type === 'choice' ||
            rule.type === 'zeroOrMore' ||
            rule.type === 'oneOrMore'
          ) {
            if (Array.isArray(rule.value)) {
              for (const alt of rule.value) {
                const unwrapped = SyntaxElement.unwrapPattern(alt);
                if (unwrapped instanceof SyntaxElement) {
                  referenced.add(unwrapped);
                }
              }
            } else {
              const unwrapped = SyntaxElement.unwrapPattern(rule.value);
              if (unwrapped instanceof SyntaxElement) {
                referenced.add(unwrapped);
              }
            }
          } else if (
            rule.type === 'optional' ||
            rule.type === 'leadingTrivia' ||
            rule.type === 'trailingTrivia' ||
            rule.type === 'not' ||
            rule.type === 'assert'
          ) {
            const unwrapped = SyntaxElement.unwrapPattern(rule.value);
            if (unwrapped instanceof SyntaxElement) {
              referenced.add(unwrapped);
            }
          } else if (rule.type === 'separatedBy' && rule.value) {
            const unwrappedItem = SyntaxElement.unwrapPattern(rule.value.item);
            const addReachable = (p: any) => {
              if (p instanceof SyntaxElement) {
                referenced.add(p);
              } else if (Array.isArray(p)) {
                p.forEach(addReachable);
              }
            };
            addReachable(unwrappedItem);

            let isItemNullable = false;
            if (Array.isArray(unwrappedItem)) {
              isItemNullable = unwrappedItem.some((alt: any) => SyntaxElement.isPatternNullable(SyntaxElement.unwrapPattern(alt), nullable));
            } else {
              isItemNullable = SyntaxElement.isPatternNullable(unwrappedItem, nullable);
            }

            if (isItemNullable) {
              const unwrappedSep = SyntaxElement.unwrapPattern(rule.value.separator);
              addReachable(unwrappedSep);
            }
          }

          if (!SyntaxElement.isRuleNullable(rule, nullable)) {
            break;
          }
        }

        return referenced;
      }

      // Builder Methods

      MapToEnum(enumName: string): this {
        if (this.isInlined) {
          this.addWarning(`Calling MapToEnum("${enumName}") on an inlined syntax element has no effect, as the element will be flattened and its node will never be created in the AST.`);
          console.warn(`Calling MapToEnum("${enumName}") on an inlined syntax element has no effect.`);
        }
        this.enumName = enumName;
        return this;
      }

      As(fieldName: string): this {
        if (this.rules.length > 0) {
          let targetRule = this.rules[this.rules.length - 1];
          for (let i = this.rules.length - 1; i >= 0; i--) {
            const r = this.rules[i];
            if (!RuleHelper.isTrivia(r)) {
              targetRule = r;
              break;
            }
          }
          targetRule.label = fieldName;
        }
        return this;
      }

      WithError(errorMessage: string): this {
        if (this.rules.length > 0) {
          let targetRule = this.rules[this.rules.length - 1];
          for (let i = this.rules.length - 1; i >= 0; i--) {
            const r = this.rules[i];
            if (!RuleHelper.isTrivia(r)) {
              targetRule = r;
              break;
            }
          }
          targetRule.customErrorMessage = errorMessage;
        }
        return this;
      }

      AsInteger(fieldName: string): this {
        this.As(fieldName);
        this.setLastRulePrimitiveType('Integer');
        return this;
      }

      AsFloat(fieldName: string): this {
        this.As(fieldName);
        this.setLastRulePrimitiveType('Float');
        return this;
      }

      AsLiteral(fieldName: string): this {
        this.As(fieldName);
        this.setLastRulePrimitiveType('Literal');
        return this;
      }

      AsText(fieldName: string): this {
        this.As(fieldName);
        this.setLastRulePrimitiveType('Text');
        return this;
      }

      AsByte(fieldName: string): this {
        this.As(fieldName);
        this.setLastRulePrimitiveType('Byte');
        return this;
      }

      AsSByte(fieldName: string): this {
        this.As(fieldName);
        this.setLastRulePrimitiveType('SByte');
        return this;
      }

      AsInt16(fieldName: string): this {
        this.As(fieldName);
        this.setLastRulePrimitiveType('Int16');
        return this;
      }

      AsUInt16(fieldName: string): this {
        this.As(fieldName);
        this.setLastRulePrimitiveType('UInt16');
        return this;
      }

      AsInt32(fieldName: string): this {
        this.As(fieldName);
        this.setLastRulePrimitiveType('Int32');
        return this;
      }

      AsUInt32(fieldName: string): this {
        this.As(fieldName);
        this.setLastRulePrimitiveType('UInt32');
        return this;
      }

      AsInt64(fieldName: string): this {
        this.As(fieldName);
        this.setLastRulePrimitiveType('Int64');
        return this;
      }

      AsUInt64(fieldName: string): this {
        this.As(fieldName);
        this.setLastRulePrimitiveType('UInt64');
        return this;
      }

      AsSingle(fieldName: string): this {
        this.As(fieldName);
        this.setLastRulePrimitiveType('Single');
        return this;
      }

      AsDouble(fieldName: string): this {
        this.As(fieldName);
        this.setLastRulePrimitiveType('Double');
        return this;
      }

      AsBoolean(fieldName: string): this {
        this.As(fieldName);
        this.setLastRulePrimitiveType('Boolean');
        return this;
      }

      private setLastRulePrimitiveType(type: string): void {
        if (this.rules.length > 0) {
          let targetRule = this.rules[this.rules.length - 1];
          for (let i = this.rules.length - 1; i >= 0; i--) {
            const r = this.rules[i];
            if (!RuleHelper.isTrivia(r)) {
              targetRule = r;
              break;
            }
          }
          targetRule.primitiveType = type;
        }
      }

      Inline(): this {
        this.isInlined = true;
        if (this.name && this.name !== "Inlined" && this.name !== "") {
          this.addWarning(`Defining a custom name "${this.name}" for an inlined syntax element has no effect, as the element will be flattened and its node will never be created in the AST.`);
          console.warn(`Defining a custom name "${this.name}" for an inlined syntax element has no effect.`);
        }
        return this;
      }

      BeginScope(pattern: string | RegExp | SyntaxElement | TokenMarker): this {
        const startIdx = this.rules.length;
        this.Expects(pattern);
        const endIdx = this.rules.length;
        for (let i = startIdx; i < endIdx; i++) {
          this.rules[i].isBeginScope = true;
        }
        return this;
      }

      EndScope(pattern: string | RegExp | SyntaxElement | TokenMarker): this {
        const startIdx = this.rules.length;
        this.Expects(pattern);
        const endIdx = this.rules.length;
        for (let i = startIdx; i < endIdx; i++) {
          this.rules[i].isEndScope = true;
        }
        return this;
      }

      Expects(pattern: any): this {
        if (pattern === undefined || pattern === null) {
          pattern = "";
        }
        if (Array.isArray(pattern)) {
          for (const item of pattern) {
            this.Expects(item);
          }
          return this;
        }
        if (pattern && typeof pattern === 'object' && ('__isTokenMarker' in pattern || '__isLiteralExp' in pattern)) {
          return this.Token(pattern);
        }
        if (pattern instanceof SyntaxElement) {
          return this.Rule(pattern);
        }
        if (pattern instanceof RegExp) {
          return this.Match(pattern);
        }
        return this.Literal(String(pattern));
      }

      Rule(element: any): this {
        if (element && typeof element === 'object' && ('__isTokenMarker' in element || '__isLiteralExp' in element)) {
          return this.Token(element);
        }
        if (!(element instanceof SyntaxElement)) {
          throw new Error("Rule parameter must be a SyntaxElement instance.");
        }
        this.checkInliningRecursion(element);

        if (element.isInlined) {
          this.inlineElementRules(element);
        } else {
          const rule = { type: 'element' as RuleType, value: element };
          const id = nextRuleId(rule);
          this.rules.push({ id, ...rule });
        }
        return this;
      }

      Match(regex: any): this {
        if (regex && typeof regex === 'object' && ('__isTokenMarker' in regex || '__isLiteralExp' in regex)) {
          return this.Token(regex);
        }
        if (!(regex instanceof RegExp)) {
          throw new Error("Match parameter must be a RegExp instance.");
        }
        const isSimple = isSimpleCaseInsensitiveRegex(regex);
        const rule = isSimple
          ? { type: 'caseInsensitiveLiteral' as RuleType, value: regex }
          : { type: 'regex' as RuleType, value: regex };
        const id = nextRuleId(rule);
        this.rules.push({ id, ...rule });
        return this;
      }

      Literal(value: any): this {
        if (value && typeof value === 'object' && ('__isTokenMarker' in value || '__isLiteralExp' in value)) {
          return this.Token(value);
        }
        const rule = { type: 'literal' as RuleType, value: String(value) };
        const id = nextRuleId(rule);
        this.rules.push({ id, ...rule });
        return this;
      }

      LiteralMatch(literal: any, pattern?: RegExp | string): this {
        if (literal && typeof literal === 'object' && '__isTokenMarker' in literal) {
          return this.Token(literal);
        }
        let lit: string | RegExp;
        let pat: string | RegExp;
        if (literal instanceof LiteralExp) {
          lit = literal.literal;
          pat = literal.pattern;
        } else {
          if (pattern === undefined || pattern === null) {
            throw new Error("Regex pattern for LiteralMatch must be specified.");
          }
          lit = literal;
          pat = pattern;
        }

        let litVal = "";
        let ruleType: RuleType = 'literalMatch';

        if (lit instanceof RegExp) {
          if (!isSimpleCaseInsensitiveRegex(lit)) {
            throw new Error("Regex pattern for LiteralMatch must be a simple case-insensitive regex pattern (have 'i' flag and no regex special chars).");
          }
          litVal = lit.source;
          ruleType = 'caseInsensitiveLiteralMatch';
        } else {
          litVal = String(lit);
        }

        const regex = typeof pat === 'string' ? new RegExp(pat) : pat;
        const rule = { type: ruleType, value: { literal: litVal, pattern: regex } };
        const id = nextRuleId(rule);
        this.rules.push({ id, ...rule });
        return this;
      }

      Not(pattern: any, ...additional: any[]): this {
        if (pattern === undefined || pattern === null) {
          pattern = "";
        }
        const flatten = (arr: any[]): any[] => {
          const res: any[] = [];
          for (const item of arr) {
            if (Array.isArray(item)) {
              res.push(...flatten(item));
            } else {
              res.push(item);
            }
          }
          return res;
        };

        const hasAdditional = additional.length > 0;
        const isArrayInput = Array.isArray(pattern);
        const allPatterns = isArrayInput ? flatten(pattern) : (hasAdditional ? flatten([pattern, ...additional]) : [pattern]);

        const unwrapped: (string | RegExp | SyntaxElement)[] = [];
        for (const p of allPatterns) {
          if (p && typeof p === 'object' && '__isTokenMarker' in p) {
            unwrapped.push(unwrapToken(p));
          } else {
            unwrapped.push(p as any);
          }
        }

        const valueToWrite = unwrapped.length === 1 && !isArrayInput && !hasAdditional ? unwrapped[0] : unwrapped;

        const rule = { type: 'not' as RuleType, value: valueToWrite };
        const id = nextRuleId(rule);
        this.rules.push({ id, ...rule });
        return this;
      }

      OneOff(...patterns: any[]): this {
        this.checkInliningRecursion(patterns);
        if (patterns.length === 0) {
          patterns = [""];
        }
        const flatten = (arr: any[]): any[] => {
          const res: any[] = [];
          for (const item of arr) {
            if (Array.isArray(item)) {
              res.push(...flatten(item));
            } else {
              res.push(item);
            }
          }
          return res;
        };

        const flatPatterns = flatten(patterns);

        let hasToken = false;
        let hasLiteralMatch = false;
        const unwrapped: any[] = [];
        for (const p of flatPatterns) {
          if (p && typeof p === 'object' && '__isTokenMarker' in p) {
            hasToken = true;
            unwrapped.push(unwrapToken(p));
          } else if (p && typeof p === 'object' && '__isLiteralExp' in p) {
            hasLiteralMatch = true;
            unwrapped.push(p as any);
          } else {
            unwrapped.push(p as any);
          }
        }

        if (hasToken || hasLiteralMatch) {
          const lead = SyntaxElement.defaultLeadingTrivia;
          const trail = SyntaxElement.defaultTrailingTrivia;
          if (lead) this.LeadingTrivia(lead);

          const rule = { type: 'choice' as RuleType, value: unwrapped, hasTokenWarning: hasToken, hasLiteralMatchWarning: hasLiteralMatch };
          const id = nextRuleId(rule);
          this.rules.push({ id, ...rule });

          if (trail) this.TrailingTrivia(trail);
        } else {
          const rule = { type: 'choice' as RuleType, value: unwrapped as any };
          const id = nextRuleId(rule);
          this.rules.push({ id, ...rule });
        }
        return this;
      }

      OneOffToken(...patterns: any[]): this {
        return this.OneOff(...patterns.map(p => Token(p)));
      }

      Optional(pattern: any, ...additional: any[]): this {
        this.checkInliningRecursion(pattern);
        this.checkInliningRecursion(additional);
        if (pattern === undefined || pattern === null) {
          pattern = "";
        }
        const flatten = (arr: any[]): any[] => {
          const res: any[] = [];
          for (const item of arr) {
            if (Array.isArray(item)) {
              res.push(...flatten(item));
            } else {
              res.push(item);
            }
          }
          return res;
        };

        const hasAdditional = additional.length > 0;
        const isArrayInput = Array.isArray(pattern);
        const allPatterns = isArrayInput ? flatten(pattern) : (hasAdditional ? flatten([pattern, ...additional]) : [pattern]);

        const requiredIndices = new Set<number>();
        let hasLiteralMatch = false;
        const unwrapped: any[] = [];
        for (let i = 0; i < allPatterns.length; i++) {
          let p = allPatterns[i];
          if (p && typeof p === 'object' && '__isRequiredRule' in p) {
            requiredIndices.add(i);
            p = p.pattern;
          }
          if (p && typeof p === 'object' && '__isLiteralExp' in p) {
            hasLiteralMatch = true;
            unwrapped.push(p);
          } else {
            unwrapped.push(p as any);
          }
        }

        const valueToWrite = unwrapped.length === 1 && !isArrayInput && !hasAdditional ? unwrapped[0] : unwrapped;

        const ruleObj: any = { type: 'optional' as RuleType, value: valueToWrite };
        if (requiredIndices.size > 0) {
          ruleObj.requiredIndices = requiredIndices;
        }
        const id = nextRuleId(ruleObj);
        ruleObj.id = id;

        if (hasLiteralMatch) {
          const lead = SyntaxElement.defaultLeadingTrivia;
          const trail = SyntaxElement.defaultTrailingTrivia;
          if (lead) this.LeadingTrivia(lead);
          this.rules.push(ruleObj as Rule);
          if (trail) this.TrailingTrivia(trail);
        } else {
          this.rules.push(ruleObj as Rule);
        }
        return this;
      }

      Unordered(pattern: any, ...additional: any[]): this {
        return this.Optional(pattern, ...additional);
      }

      Required(): any {
        return Required(this);
      }

      ZeroOrMore(pattern: any, ...additional: any[]): this {
        this.checkInliningRecursion(pattern);
        this.checkInliningRecursion(additional);
        if (pattern === undefined || pattern === null) {
          pattern = "";
        }
        const flatten = (arr: any[]): any[] => {
          const res: any[] = [];
          for (const item of arr) {
            if (Array.isArray(item)) {
              res.push(...flatten(item));
            } else {
              res.push(item);
            }
          }
          return res;
        };

        const hasAdditional = additional.length > 0;
        const isArrayInput = Array.isArray(pattern);
        const allPatterns = isArrayInput ? flatten(pattern) : (hasAdditional ? flatten([pattern, ...additional]) : [pattern]);

        let hasLiteralMatch = false;
        const unwrapped: any[] = [];
        for (const p of allPatterns) {
          if (p && typeof p === 'object' && '__isLiteralExp' in p) {
            hasLiteralMatch = true;
            unwrapped.push(p);
          } else {
            unwrapped.push(p as any);
          }
        }

        const valueToWrite = unwrapped.length === 1 && !isArrayInput && !hasAdditional ? unwrapped[0] : unwrapped;

        if (hasLiteralMatch) {
          const lead = SyntaxElement.defaultLeadingTrivia;
          const trail = SyntaxElement.defaultTrailingTrivia;
          if (lead) this.LeadingTrivia(lead);

          const rule = { type: 'zeroOrMore' as RuleType, value: valueToWrite, hasLiteralMatchWarning: hasLiteralMatch };
          const id = nextRuleId(rule);
          this.rules.push({ id, ...rule });

          if (trail) this.TrailingTrivia(trail);
        } else {
          const rule = { type: 'zeroOrMore' as RuleType, value: valueToWrite };
          const id = nextRuleId(rule);
          this.rules.push({ id, ...rule });
        }
        return this;
      }

      ZeroOrMoreToken(pattern: any, ...additional: any[]): this {
        return this.ZeroOrMore(Token(pattern), ...additional.map(p => Token(p)));
      }

      OneOrMore(pattern: any, ...additional: any[]): this {
        this.checkInliningRecursion(pattern);
        this.checkInliningRecursion(additional);
        if (pattern === undefined || pattern === null) {
          pattern = "";
        }
        const flatten = (arr: any[]): any[] => {
          const res: any[] = [];
          for (const item of arr) {
            if (Array.isArray(item)) {
              res.push(...flatten(item));
            } else {
              res.push(item);
            }
          }
          return res;
        };

        const hasAdditional = additional.length > 0;
        const isArrayInput = Array.isArray(pattern);
        const allPatterns = isArrayInput ? flatten(pattern) : (hasAdditional ? flatten([pattern, ...additional]) : [pattern]);

        let hasLiteralMatch = false;
        const unwrapped: any[] = [];
        for (const p of allPatterns) {
          if (p && typeof p === 'object' && '__isLiteralExp' in p) {
            hasLiteralMatch = true;
            unwrapped.push(p);
          } else {
            unwrapped.push(p as any);
          }
        }

        const valueToWrite = unwrapped.length === 1 && !isArrayInput && !hasAdditional ? unwrapped[0] : unwrapped;

        if (hasLiteralMatch) {
          const lead = SyntaxElement.defaultLeadingTrivia;
          const trail = SyntaxElement.defaultTrailingTrivia;
          if (lead) this.LeadingTrivia(lead);

          const rule = { type: 'oneOrMore' as RuleType, value: valueToWrite, hasLiteralMatchWarning: hasLiteralMatch };
          const id = nextRuleId(rule);
          this.rules.push({ id, ...rule });

          if (trail) this.TrailingTrivia(trail);
        } else {
          const rule = { type: 'oneOrMore' as RuleType, value: valueToWrite };
          const id = nextRuleId(rule);
          this.rules.push({ id, ...rule });
        }
        return this;
      }

      OneOrMoreToken(pattern: any, ...additional: any[]): this {
        return this.OneOrMore(Token(pattern), ...additional.map(p => Token(p)));
      }

      ExpectEOF(): this {
        const rule = { type: 'eof' as RuleType };
        const id = nextRuleId(rule);
        this.rules.push({ id, ...rule });
        return this;
      }

      ExpectsEOF(): this {
        return this.ExpectEOF();
      }

      /**
       * Declares precedence for this element (or the last added rule if called
       * immediately after a rule). Used by the GLR engine to resolve shift/reduce
       * and reduce/reduce conflicts; ignored by the PEG engine.
       */
      Prec(level: number, assoc?: 'left' | 'right' | 'none'): this {
        this.precedence = level;
        if (assoc !== undefined) this.associativity = assoc;
        if (this.rules.length > 0) {
          const last = this.rules[this.rules.length - 1];
          last.precedence = level;
          if (assoc !== undefined) last.associativity = assoc;
        }
        return this;
      }

      /** Shorthand for left-associative precedence (GLR conflict resolution). */
      Left(level?: number): this {
        const nextLevel = level !== undefined ? level : (this.precedence ?? 0);
        return this.Prec(nextLevel, 'left');
      }

      /** Shorthand for right-associative precedence (GLR conflict resolution). */
      Right(level?: number): this {
        const nextLevel = level !== undefined ? level : (this.precedence ?? 0);
        return this.Prec(nextLevel, 'right');
      }

      /** Shorthand for non-associative precedence (GLR conflict resolution). */
      NonAssoc(level?: number): this {
        const nextLevel = level !== undefined ? level : (this.precedence ?? 0);
        return this.Prec(nextLevel, 'none');
      }

      /** Matches a stateful external scanner token (shared by PEG and GLR). */
      External(scanner: ExternalScanner, tokenName?: string): this {
        const rule: Omit<Rule, 'id'> = {
          type: 'external' as RuleType,
          value: scanner,
          tokenName: tokenName ?? scanner.name,
        };
        const id = nextRuleId(rule);
        this.rules.push({ id, ...rule });
        return this;
      }

      LeadingTrivia(pattern?: string | RegExp | SyntaxElement): this {
        const val = pattern !== undefined ? pattern : (SyntaxElement.defaultLeadingTrivia || "");
        const rule = { type: 'leadingTrivia' as RuleType, value: val };
        const id = nextRuleId(rule);
        this.rules.push({ id, ...rule });
        return this;
      }

      TrailingTrivia(pattern?: string | RegExp | SyntaxElement): this {
        const val = pattern !== undefined ? pattern : (SyntaxElement.defaultTrailingTrivia || "");
        const rule = { type: 'trailingTrivia' as RuleType, value: val };
        const id = nextRuleId(rule);
        this.rules.push({ id, ...rule });
        return this;
      }

      SeparatedBy(
        item: any,
        separator: any,
        optionsOrAllowTrailing?: boolean | { allowLeading?: boolean; allowTrailing?: boolean },
        allowLeading?: boolean
      ): this {
        if (item === undefined || item === null) {
          item = "";
        }
        if (separator === undefined || separator === null) {
          separator = "";
        }

        let allowTrailing = false;
        let computedAllowLeading = false;
        if (typeof optionsOrAllowTrailing === 'boolean') {
          allowTrailing = optionsOrAllowTrailing;
          computedAllowLeading = !!allowLeading;
        } else if (optionsOrAllowTrailing && typeof optionsOrAllowTrailing === 'object') {
          allowTrailing = !!optionsOrAllowTrailing.allowTrailing;
          computedAllowLeading = !!optionsOrAllowTrailing.allowLeading;
        }

        const flatten = (arr: any[]): any[] => {
          const res: any[] = [];
          for (const x of arr) {
            if (Array.isArray(x)) {
              res.push(...flatten(x));
            } else {
              res.push(x);
            }
          }
          return res;
        };

        const isArrayInput = Array.isArray(item);
        const allItems = isArrayInput ? flatten(item) : [item];
        const unwrappedItems: any[] = [];
        const requiredIndices = new Set<number>();
        for (let i = 0; i < allItems.length; i++) {
          let p = allItems[i];
          if (p && typeof p === 'object' && '__isRequiredRule' in p) {
            requiredIndices.add(i);
            p = p.pattern;
          }
          this.checkInliningRecursion(p);
          unwrappedItems.push(p);
        }
        const itemToWrite = unwrappedItems.length === 1 && !isArrayInput ? unwrappedItems[0] : unwrappedItems;

        this.checkInliningRecursion(separator);

        const rule: any = {
          type: 'separatedBy' as RuleType,
          value: { item: itemToWrite, separator, allowTrailing, allowLeading: computedAllowLeading }
        };
        if (requiredIndices.size > 0) {
          rule.requiredIndices = requiredIndices;
        }
        const id = nextRuleId(rule);
        this.rules.push({
          id,
          ...rule
        });
        return this;
      }

      SeparatedByToken(
        item: any,
        separator: any,
        optionsOrAllowTrailing?: boolean | { allowLeading?: boolean; allowTrailing?: boolean },
        allowLeading?: boolean
      ): this {
        // Keep a Required(...) marker outermost: SeparatedBy looks for it.
        const wrap = (p: any) =>
          p && typeof p === 'object' && '__isRequiredRule' in p ? Required(Token(p.pattern)) : Token(p);
        const isArrayInput = Array.isArray(item);
        const processedItem = isArrayInput ? item.map(wrap) : wrap(item);
        return this.SeparatedBy(processedItem, Token(separator), optionsOrAllowTrailing, allowLeading);
      }

      Assert(pattern: any, ...additional: any[]): this {
        if (pattern === undefined || pattern === null) {
          pattern = "";
        }
        const flatten = (arr: any[]): any[] => {
          const res: any[] = [];
          for (const item of arr) {
            if (Array.isArray(item)) {
              res.push(...flatten(item));
            } else {
              res.push(item);
            }
          }
          return res;
        };

        const hasAdditional = additional.length > 0;
        const isArrayInput = Array.isArray(pattern);
        const allPatterns = isArrayInput ? flatten(pattern) : (hasAdditional ? flatten([pattern, ...additional]) : [pattern]);

        const unwrapped: (string | RegExp | SyntaxElement)[] = [];
        for (const p of allPatterns) {
          if (p && typeof p === 'object' && '__isTokenMarker' in p) {
            unwrapped.push(unwrapToken(p));
          } else {
            unwrapped.push(p as any);
          }
        }

        const valueToWrite = unwrapped.length === 1 && !isArrayInput && !hasAdditional ? unwrapped[0] : unwrapped;

        const rule = { type: 'assert' as RuleType, value: valueToWrite };
        const id = nextRuleId(rule);
        this.rules.push({ id, ...rule });
        return this;
      }

      Token(pattern: string | RegExp | SyntaxElement | LiteralExp | TokenMarker, leading?: string | RegExp | SyntaxElement, trailing?: string | RegExp | SyntaxElement): this {
        const lead = leading !== undefined ? leading : SyntaxElement.defaultLeadingTrivia;
        const trail = trailing !== undefined ? trailing : SyntaxElement.defaultTrailingTrivia;
        if (lead) this.LeadingTrivia(lead);

        const markerName = (pattern && typeof pattern === 'object' && '__isTokenMarker' in pattern) ? pattern.name : undefined;
        const realPattern = (pattern && typeof pattern === 'object' && '__isTokenMarker' in pattern) ? pattern.pattern : pattern;

        let rule: any;
        if (realPattern instanceof SyntaxElement) {
          rule = { type: 'element' as RuleType, value: realPattern };
        } else if (realPattern instanceof RegExp) {
          if (isSimpleCaseInsensitiveRegex(realPattern)) {
            rule = { type: 'caseInsensitiveLiteral' as RuleType, value: realPattern };
          } else {
            rule = { type: 'regex' as RuleType, value: realPattern };
          }
        } else if (realPattern instanceof LiteralExp) {
          let litVal = "";
          let ruleType: RuleType = 'literalMatch';
          if (realPattern.literal instanceof RegExp) {
            if (!isSimpleCaseInsensitiveRegex(realPattern.literal)) {
              throw new Error("Regex pattern for LiteralMatch must be a simple case-insensitive regex pattern (have 'i' flag and no regex special chars).");
            }
            litVal = realPattern.literal.source;
            ruleType = 'caseInsensitiveLiteralMatch';
          } else {
            litVal = String(realPattern.literal);
          }
          const regexVal = typeof realPattern.pattern === 'string' ? new RegExp(realPattern.pattern) : realPattern.pattern;
          rule = { type: ruleType, value: { literal: litVal, pattern: regexVal } };
        } else {
          rule = { type: 'literal' as RuleType, value: realPattern };
        }
        const id = nextRuleId(rule);
        rule.id = id;
        if (markerName) rule.tokenName = markerName;
        this.rules.push(rule);

        if (trail) this.TrailingTrivia(trail);
        return this;
      }

      getHierarchy(visited = new Set<number>()): any {
        // One shared set for the whole walk: a grammar is a graph, so expanding
        // each element once keeps the hierarchy linear. Expanding per path is
        // exponential on interconnected grammars and freezes the workbench.
        if (visited.has(this.id)) return { name: this.name, id: this.id, isLoop: true };
        visited.add(this.id);

        const mapVal = (item: any): any => {
          if (!item) return item;
          if (item instanceof SyntaxElement) {
            return item.getHierarchy(visited);
          }
          if (Array.isArray(item)) {
            return item.map(mapVal);
          }
          if (typeof item === 'object') {
            if (item.__isTokenMarker && item.pattern) {
              return {
                ...item,
                pattern: mapVal(item.pattern)
              };
            }
            if (item.item !== undefined || item.separator !== undefined) {
              return {
                ...item,
                item: mapVal(item.item),
                separator: mapVal(item.separator)
              };
            }
          }
          return item;
        };

        return {
          id: this.id,
          name: this.name,
          isInlineElement: this.isHiddenElement,
          rules: this.rules.map(r => {
            return {
              ...r,
              value: mapVal(r.value)
            };
          })
        };
      }

      // Code Generation Helpers
      getAllElements(visited = new Set<number>()): SyntaxElement[] {
        if (visited.has(this.id)) return [];
        visited.add(this.id);
        let elements = [this as SyntaxElement];
        for (const rule of this.rules) {
          if (rule.type === 'element') {
            elements = [...elements, ...rule.value.getAllElements(visited)];
          }
        }
        return elements;
      }

      autoInjectLoopBoundaries(visited: Set<number> = new Set()): void {
        const isRootCall = visited.size === 0;
        if (visited.has(this.id)) return;
        visited.add(this.id);

        const patternOverlaps = (startPat: any, followPat: any): boolean => {
          if (!startPat || !followPat) return false;

          const sp = unwrapToken(startPat);
          const fp = unwrapToken(followPat);

          if (typeof sp === 'string' && typeof fp === 'string') {
            return sp === fp || fp.startsWith(sp) || sp.startsWith(fp);
          }

          if (sp instanceof RegExp && typeof fp === 'string') {
            try {
              const anchored = new RegExp('^(?:' + sp.source + ')');
              const m = anchored.exec(fp);
              return m !== null && m[0].length > 0;
            } catch (_) {
              return true;
            }
          }

          if (typeof sp === 'string' && fp instanceof RegExp) {
            try {
              const anchored = new RegExp('^(?:' + fp.source + ')');
              const m = anchored.exec(sp);
              return m !== null && m[0].length > 0;
            } catch (_) {
              return true;
            }
          }

          if (sp instanceof RegExp && fp instanceof RegExp) {
            if (sp.source === fp.source) return true;
            return true;
          }

          return false;
        };

        // 1. Process all sub-elements first
        for (const rule of this.rules) {
          const unwrappedValue = unwrapToken(rule.value);
          if (unwrappedValue instanceof SyntaxElement) {
            unwrappedValue.autoInjectLoopBoundaries(visited);
          } else if (RuleHelper.hasArrayValue(rule)) {
            for (const choice of rule.value) {
              const unwrappedChoice = unwrapToken(choice);
              if (unwrappedChoice instanceof SyntaxElement) {
                unwrappedChoice.autoInjectLoopBoundaries(visited);
              }
            }
          } else if (RuleHelper.isLoop(rule)) {
            if (unwrappedValue instanceof SyntaxElement) {
              unwrappedValue.autoInjectLoopBoundaries(visited);
            } else if (Array.isArray(rule.value)) {
              for (const choice of rule.value) {
                const unwrappedChoice = unwrapToken(choice);
                if (unwrappedChoice instanceof SyntaxElement) {
                  unwrappedChoice.autoInjectLoopBoundaries(visited);
                }
              }
            }
          } else if (rule.type === 'optional' && unwrappedValue instanceof SyntaxElement) {
            unwrappedValue.autoInjectLoopBoundaries(visited);
          }
        }

        const someStartPatternOverlaps = (loopElement: SyntaxElement, followPat: any): boolean => {
          const startingPats = this.collectElementStartPatterns(loopElement, new Set());
          for (const startPat of startingPats) {
            if (patternOverlaps(startPat, followPat)) {
              return true;
            }
          }
          return false;
        };

        // 2. Scan for loops to inject boundaries
        for (let i = 0; i < this.rules.length; i++) {
          const rule = this.rules[i];
          if (RuleHelper.isLoop(rule)) {
            if (rule.value instanceof SyntaxElement) {
              const loopChild = rule.value;
              const followPatterns = this.gatherFollowPatterns(this.rules, i + 1, new Set())[0];
              if (followPatterns.length > 0) {
                for (const rawPattern of followPatterns) {
                  const pattern = unwrapToken(rawPattern);
                  if (typeof pattern === 'string' || pattern instanceof RegExp) {
                    if (someStartPatternOverlaps(loopChild, pattern)) {
                      const alreadyHasNot = loopChild.rules.some(r => r.type === 'not' && r.value === pattern);
                      if (!alreadyHasNot) {
                        const rule = { type: 'not' as RuleType, value: pattern };
                        const notRuleId = nextRuleId(rule);
                        loopChild.rules.unshift({ id: notRuleId, ...rule });
                      }
                    }
                  }
                }
              }
            } else if (Array.isArray(rule.value)) {
              const followPatterns = this.gatherFollowPatterns(this.rules, i + 1, new Set())[0];
              if (followPatterns.length > 0) {
                for (const rawPattern of followPatterns) {
                  const pattern = unwrapToken(rawPattern);
                  if (typeof pattern === 'string' || pattern instanceof RegExp) {
                    for (const choice of rule.value) {
                      if (choice instanceof SyntaxElement) {
                        if (someStartPatternOverlaps(choice, pattern)) {
                          const alreadyHasNot = choice.rules.some(r => r.type === 'not' && r.value === pattern);
                          if (!alreadyHasNot) {
                            const rule = { type: 'not' as RuleType, value: pattern };
                            const notRuleId = nextRuleId(rule);
                            choice.rules.unshift({ id: notRuleId, ...rule });
                          }
                        }
                      }
                    }
                  }
                }
              }
            }
          }
        }

        if (isRootCall) {
          this.precomputeRecoveryBoundaries();
        }
      }

      public precomputeRecoveryBoundaries(visited: Set<number> = new Set()): void {
        if (visited.has(this.id)) return;
        visited.add(this.id);

        // 1. Recurse sub-elements and register/parent rules
        for (let i = 0; i < this.rules.length; i++) {
          const rule = this.rules[i];
          rule.parentElement = this;
          if (!rule.nextSiblingRules) rule.nextSiblingRules = this.rules.slice(i + 1);
          SyntaxElement.ruleRegistry.set(rule.id, rule);

          const unwrappedValue = unwrapToken(rule.value);
          if (unwrappedValue instanceof SyntaxElement) {
            unwrappedValue.precomputeRecoveryBoundaries(visited);
          } else if (RuleHelper.hasArrayValue(rule)) {
            for (const choice of rule.value) {
              const unwrappedChoice = unwrapToken(choice);
              if (unwrappedChoice instanceof SyntaxElement) {
                unwrappedChoice.precomputeRecoveryBoundaries(visited);
              }
            }
          } else if (RuleHelper.isLoop(rule)) {
            if (unwrappedValue instanceof SyntaxElement) {
              unwrappedValue.precomputeRecoveryBoundaries(visited);
            } else if (Array.isArray(rule.value)) {
              for (const choice of rule.value) {
                const unwrappedChoice = unwrapToken(choice);
                if (unwrappedChoice instanceof SyntaxElement) {
                  unwrappedChoice.precomputeRecoveryBoundaries(visited);
                }
              }
            }
          } else if (rule.type === 'optional' && unwrappedValue instanceof SyntaxElement) {
            unwrappedValue.precomputeRecoveryBoundaries(visited);
          }
        }
      }

      // ---- First-set dispatch ---------------------------------------------------
      // Before trying an alternative in a choice or loop, check whether it can
      // start at the offset. That is what makes a 16-way loop like RenderState
      // cheap: alternatives that provably cannot start are skipped without a
      // speculative element parse. The analysis is conservative - when nothing can
      // be proven the alternative is attempted as before - and the runtime test is
      // side-effect free (no parser run, no memo or context writes).

      private static readonly UNKNOWN_FIRST: FirstInfo = { ranges: [], patterns: [], literals: [], nullable: false, unknown: true };
      private static readonly NULLABLE_FIRST: FirstInfo = { ranges: [], patterns: [], literals: [], nullable: true, unknown: false };

      private static unionRanges(a: [number, number][], b: [number, number][]): [number, number][] {
        if (b.length === 0) return a;
        if (a.length === 0) return b.slice();
        const all = [...a, ...b].sort((x, y) => x[0] - y[0]);
        const merged: [number, number][] = [all[0].slice() as [number, number]];
        for (let i = 1; i < all.length; i++) {
          const last = merged[merged.length - 1];
          if (all[i][0] <= last[1] + 1) {
            last[1] = Math.max(last[1], all[i][1]);
          } else {
            merged.push(all[i].slice() as [number, number]);
          }
        }
        return merged;
      }

      private static literalFirst(text: string, caseInsensitive: boolean): FirstInfo {
        if (text.length === 0) return SyntaxElement.NULLABLE_FIRST;
        const code = text.charCodeAt(0);
        let ranges: [number, number][] = [[code, code]];
        if (caseInsensitive) {
          const ch = String.fromCharCode(code);
          const lower = ch.toLowerCase().charCodeAt(0);
          const upper = ch.toUpperCase().charCodeAt(0);
          ranges = SyntaxElement.unionRanges(ranges, [[lower, lower], [upper, upper]]);
        }
        return { ranges, patterns: [], literals: [{ text, ignoreCase: caseInsensitive }], nullable: false, unknown: false };
      }

      /** Union of two possible starts (choice branches / alternatives). */
      private static mergeFirst(a: FirstInfo, b: FirstInfo): FirstInfo {
        return {
          ranges: SyntaxElement.unionRanges(a.ranges, b.ranges),
          patterns: b.patterns.length === 0 ? a.patterns : [...a.patterns, ...b.patterns],
          literals: b.literals.length === 0 ? a.literals : [...a.literals, ...b.literals],
          nullable: a.nullable || b.nullable,
          unknown: a.unknown || b.unknown
        };
      }

      /** Concatenation: everything nullable so far also exposes the next part's start. */
      private static sequenceFirst(parts: FirstInfo[]): FirstInfo {
        let merged: FirstInfo = { ranges: [], patterns: [], literals: [], nullable: true, unknown: false };
        for (const part of parts) {
          merged = SyntaxElement.mergeFirst(merged, part);
          if (part.unknown) return merged;
          if (!part.nullable) return { ...merged, nullable: false };
        }
        return merged;
      }

      public static isDefaultTrivia(pattern: any, isLeading: boolean): boolean {
        const def = isLeading ? SyntaxElement.defaultLeadingTrivia : SyntaxElement.defaultTrailingTrivia;
        if (def === undefined) return false;
        if (pattern === def) return true;
        if (pattern instanceof RegExp && def instanceof RegExp) {
          return pattern.source === def.source && pattern.flags === def.flags;
        }
        return String(pattern) === String(def);
      }

      /** First-set info for any pattern (string, RegExp, element, token marker, array). */
      public static computeFirstInfo(pattern: any, visited: Set<number> = new Set()): FirstInfo {
        if (pattern === undefined || pattern === null) return SyntaxElement.NULLABLE_FIRST;
        if (typeof pattern === 'string') return SyntaxElement.literalFirst(pattern, false);
        if (pattern instanceof RegExp) {
          if (isSimpleCaseInsensitiveRegex(pattern)) return SyntaxElement.literalFirst(pattern.source, true);
          // Exact test at runtime via matchRegex - the same anchored matcher the
          // parser uses, so it cannot be more permissive than the real match.
          return { ranges: [], patterns: [pattern], literals: [], nullable: false, unknown: false };
        }
        if (Array.isArray(pattern)) {
          return pattern.reduce(
            (acc: FirstInfo, p: any) => SyntaxElement.mergeFirst(acc, SyntaxElement.computeFirstInfo(p, visited)),
            { ranges: [], patterns: [], literals: [], nullable: false, unknown: false }
          );
        }
        if (pattern instanceof SyntaxElement) {
          if (visited.has(pattern.id)) return SyntaxElement.UNKNOWN_FIRST;
          visited.add(pattern.id);
          return SyntaxElement.sequenceFirst(pattern.rules.map(rule => SyntaxElement.computeRuleFirstInfo(rule, visited)));
        }
        if (typeof pattern === 'object') {
          if ('__isTokenMarker' in pattern) {
            return SyntaxElement.computeFirstInfo((pattern as any).pattern, visited);
          }
          if ('__isLiteralExp' in pattern) {
            const marker = pattern as any;
            if (typeof marker.literal === 'string') return SyntaxElement.literalFirst(marker.literal, false);
            if (marker.literal instanceof RegExp) return SyntaxElement.literalFirst(marker.literal.source, true);
            return SyntaxElement.UNKNOWN_FIRST;
          }
        }
        return SyntaxElement.UNKNOWN_FIRST;
      }

      private static computeRuleFirstInfo(rule: Rule, visited: Set<number>): FirstInfo {
  public static computeRuleFirstInfo(rule: Rule, visited: Set<number>): FirstInfo {
        switch (rule.type) {
          case 'literal':
          case 'caseInsensitiveLiteral':
          case 'regex':
            return SyntaxElement.computeFirstInfo(rule.value, visited);
          case 'literalMatch':
            return SyntaxElement.computeFirstInfo(rule.value?.literal, visited);
          case 'caseInsensitiveLiteralMatch': {
            const lit = rule.value?.literal;
            return typeof lit === 'string' ? SyntaxElement.literalFirst(lit, true) : SyntaxElement.UNKNOWN_FIRST;
          }
          case 'element':
          case 'choice':
          case 'oneOrMore':
            return SyntaxElement.computeFirstInfo(rule.value, visited);
          case 'separatedBy':
            return SyntaxElement.computeFirstInfo(rule.value?.item, visited);
          case 'leadingTrivia':
            // Default trivia is handled at runtime; custom trivia could consume
            // arbitrary text, so it stays unknown.
            return SyntaxElement.isDefaultTrivia(rule.value, true) ? SyntaxElement.NULLABLE_FIRST : SyntaxElement.UNKNOWN_FIRST;
          case 'trailingTrivia':
            return SyntaxElement.isDefaultTrivia(rule.value, false) ? SyntaxElement.NULLABLE_FIRST : SyntaxElement.UNKNOWN_FIRST;
          case 'optional':
          case 'zeroOrMore': {
            const f = SyntaxElement.computeFirstInfo(rule.value, visited);
            return { ...f, nullable: true };
          }
          default:
            return SyntaxElement.UNKNOWN_FIRST;
        }
      }

      /** First-set info for alternative `index` of a choice or loop rule (cached). */
      public static getAlternativeFirstInfo(rule: Rule, index: number): FirstInfo | null {
        if (!rule.cachedAltFirsts) {
          const alternatives = Array.isArray(rule.value) ? rule.value : [];
          rule.cachedAltFirsts = alternatives.map((alt: any) => {
            try {
              return SyntaxElement.computeFirstInfo(alt);
            } catch {
              return null;
            }
          });
        }
        return rule.cachedAltFirsts[index] ?? null;
      }

      /** Exact test of a FirstInfo at an offset: true/false, or null when a
       *  pattern cannot be decided. Never runs the parser or touches the memo. */
      private static firstMatches(first: FirstInfo, text: string, offset: number): boolean | null {
  public static firstMatches(first: FirstInfo, text: string, offset: number): boolean | null {
        if (offset >= text.length) return null; // EOF: let the normal parse decide
        const code = text.charCodeAt(offset);
        for (const [start, end] of first.ranges) {
          if (code >= start && code <= end) return true;
        }
        let result: boolean | null = false;
        for (const p of first.patterns) {
          if (typeof p === 'string') {
            if (text.startsWith(p, offset)) return true;
          } else if (p instanceof RegExp) {
            if (matchRegex(p, text, offset) !== null) return true;
          } else {
            result = null;
          }
        }
        return result;
      }

      private static triviaFirstCache: { version: number; info: FirstInfo | null } = { version: -1, info: null };

      private static getDefaultTriviaFirstInfo(): FirstInfo | null {
        if (SyntaxElement.defaultLeadingTrivia === undefined) return null;
        if (SyntaxElement.triviaFirstCache.version === SyntaxElement.grammarVersion) {
          return SyntaxElement.triviaFirstCache.info;
        }
        const info = SyntaxElement.computeFirstInfo(SyntaxElement.defaultLeadingTrivia);
        SyntaxElement.triviaFirstCache = { version: SyntaxElement.grammarVersion, info };
        return info;
      }

      /** Can default leading trivia match at this offset? Computed once per
       *  alternative sweep, not once per alternative. */
      public static canStartAfterTrivia(text: string, offset: number): boolean {
        const triviaFirst = SyntaxElement.getDefaultTriviaFirstInfo();
        if (!triviaFirst) return false;
        if (triviaFirst.unknown) return true;
        return SyntaxElement.firstMatches(triviaFirst, text, offset) !== false;
      }

      /** False only when the alternative provably cannot start at the offset. */
      private static canStartPattern(first: FirstInfo | null, text: string, offset: number, triviaMayMatch: boolean): boolean {
  public static canStartPattern(first: FirstInfo | null, text: string, offset: number, triviaMayMatch: boolean): boolean {
        if (!first || first.unknown) return true;
        if (SyntaxElement.firstMatches(first, text, offset) !== false) return true;
        if (first.nullable) return true;
        // Leading trivia may precede the token: the sweep computed this once.
        return triviaMayMatch;
      }

      /**
       * Builds (once) a trie of the alternatives' required literal prefixes.
       * An alternative is inserted only when its start is fully literal - a
       * regex start could match text that extends no literal, so those stay
       * always-attempt.
       */
      private static getKeywordDispatch(rule: Rule): KeywordTrieNode | null {
        if (rule.cachedKeywordDispatch !== undefined) return rule.cachedKeywordDispatch;
        const alternatives = Array.isArray(rule.value) ? rule.value : [];
        const always: number[] = [];
        if (alternatives.length < 2) {
          rule.cachedKeywordDispatch = null;
          rule.cachedKeywordAlways = [];
          return null;
        }
        const root: KeywordTrieNode = { children: new Map(), alternatives: [], hasWhitespaceLiteral: false };
        let literalCount = 0;
        for (let i = 0; i < alternatives.length; i++) {
          const first = SyntaxElement.getAlternativeFirstInfo(rule, i);
          // A nullable alternative can succeed without consuming, so it must always
          // be attempted. A regex start could match text extending no literal.
          if (!first || first.unknown || first.nullable || first.patterns.length > 0 || first.literals.length === 0) {
            always.push(i);
            continue;
          }
          for (const lit of first.literals) {
            let codes: number[] = [];
            let ok = lit.text.length > 0;
            for (const ch of lit.text) {
              const lower = ch.length === 1 ? ch.toLowerCase() : '';
              if (lower.length !== 1) { ok = false; break; }
              codes.push(lower.charCodeAt(0));
            }
            if (!ok) { always.push(i); continue; }
            if (/\s/.test(lit.text[0])) root.hasWhitespaceLiteral = true;
            let node = root;
            for (const c of codes) {
              let child = node.children.get(c);
              if (!child) {
                child = { children: new Map(), alternatives: [], hasWhitespaceLiteral: false };
                node.children.set(c, child);
              }
              node = child;
            }
            if (!node.alternatives.includes(i)) node.alternatives.push(i);
            literalCount++;
          }
        }
        if (literalCount === 0) {
          rule.cachedKeywordDispatch = null;
          rule.cachedKeywordAlways = [];
          return null;
        }
        rule.cachedKeywordAlways = [...new Set(always)];
        rule.cachedKeywordDispatch = root;
        return root;
      }

      /**
       * Alternatives that may match at the offset, or null when no filtering is
       * safe. Walks the trie over the text; every alternative on the path is a
       * candidate (a shorter literal that is a prefix of the input can still
       * match, so the deepest node alone is not enough).
       */
      public static keywordCandidates(rule: Rule, text: string, offset: number, triviaMayMatch: boolean, recoveryArmed: boolean): Set<number> | null {
        // Skipped attempts would change the furthest-failure offset recovery uses.
        if (recoveryArmed) return null;
        const root = SyntaxElement.getKeywordDispatch(rule);
        if (!root) return null;
        let from = offset;
        if (triviaMayMatch) {
          // Trivia sits between the offset and the token. With no whitespace-led
          // literal, the token cannot start inside a whitespace run, so test after
          // it - but only if nothing there can start trivia either.
          if (root.hasWhitespaceLiteral) return null;
          let p = offset;
          while (p < text.length && /\s/.test(text[p])) p++;
          if (p === offset) return null;
          if (SyntaxElement.canStartAfterTrivia(text, p)) return null;
          from = p;
        }
        const candidates = new Set<number>(rule.cachedKeywordAlways || []);
        let node: KeywordTrieNode | undefined = root;
        for (let i = from; i < text.length && node; i++) {
          const lower = text[i].toLowerCase();
          if (lower.length !== 1) return null;
          node = node.children.get(lower.charCodeAt(0));
          if (node) {
            for (const alt of node.alternatives) candidates.add(alt);
          }
        }
        return candidates;
      }

      /** Flattens the keyword trie into data a code generator can emit
       *  (lowercased literal -> alternative index), or null when there is none. */
      public static describeKeywordDispatch(rule: Rule): { literals: { text: string; alternative: number }[]; always: number[]; hasWhitespaceLiteral: boolean } | null {
        const root = SyntaxElement.getKeywordDispatch(rule);
        if (!root) return null;
        const literals: { text: string; alternative: number }[] = [];
        const walk = (node: KeywordTrieNode, prefix: string) => {
          for (const alt of node.alternatives) literals.push({ text: prefix, alternative: alt });
          for (const [code, child] of node.children) walk(child, prefix + String.fromCharCode(code));
        };
        walk(root, '');
        return { literals, always: rule.cachedKeywordAlways || [], hasWhitespaceLiteral: root.hasWhitespaceLiteral };
      }

      public gatherFollowPatterns(rules: Rule[], startIndex: number, visitedElements: Set<number>): [any[], number] {
        const patterns: any[] = [];
        let structuralBreak: number = undefined;
        for (let j = startIndex; j < rules.length; j++) {
          const rule = rules[j];
          const subPatterns = this.collectStartPatterns(rule, visitedElements);
          patterns.push(...subPatterns);
          if (structuralBreak === undefined && RuleHelper.isStructural(rule) && !RuleHelper.isRepetitionOrOptional(rule)) {
            structuralBreak = patterns.length - 1;
          }
        }
        return [patterns, structuralBreak];
      }

      private collectStartPatterns(rule: Rule, visitedElements: Set<number>): any[] {
        if (!rule) return [];
        if (rule.type === 'literal') {
          return [rule.value];
        }
        if (rule.type === 'regex' || rule.type === 'caseInsensitiveLiteral') {
          return [rule.value];
        }
        if (rule.type === 'literalMatch') {
          return [rule.value.literal];
        }
        if (rule.type === 'caseInsensitiveLiteralMatch') {
          return [new RegExp(rule.value.literal, 'i')];
        }
        if (RuleHelper.isList(rule) && Array.isArray(rule.value)) {
          const pats: any[] = [];
          for (const rawChoice of rule.value) {
            const choice = unwrapToken(rawChoice);
            if (choice instanceof SyntaxElement) {
              pats.push(...this.collectElementStartPatterns(choice, visitedElements));
            } else {
              pats.push(rawChoice);
            }
          }
          return pats;
        }
        if (rule.type === 'element') {
          const unwrapped = unwrapToken(rule.value);
          if (unwrapped instanceof SyntaxElement) {
            return this.collectElementStartPatterns(unwrapped, visitedElements);
          }
        }
        if (RuleHelper.isRepetitionOrOptional(rule) && rule.value) {
          if (Array.isArray(rule.value)) {
            const pats: any[] = [];
            for (const rawChoice of rule.value) {
              const choice = unwrapToken(rawChoice);
              if (choice instanceof SyntaxElement) {
                pats.push(...this.collectElementStartPatterns(choice, visitedElements));
              } else {
                pats.push(rawChoice);
              }
            }
            return pats;
          } else {
            const unwrapped = unwrapToken(rule.value);
            if (unwrapped instanceof SyntaxElement) {
              return this.collectElementStartPatterns(unwrapped, visitedElements);
            } else {
              return [rule.value];
            }
          }
        }
        return [];
      }

      private collectElementStartPatterns(element: SyntaxElement, visitedElements: Set<number>): any[] {
        if (visitedElements.has(element.id)) return [];
        visitedElements.add(element.id);
        const pats: any[] = [];
        for (let i = 0; i < element.rules.length; i++) {
          const r = element.rules[i];
          const startPats = this.collectStartPatterns(r, visitedElements);
          pats.push(...startPats);
          if (!this.isOptionalRule(r)) {
            break;
          }
        }
        return pats;
      }

      private isOptionalRule(rule: Rule): boolean {
        return RuleHelper.isOptional(rule);
      }

      // ==========================================
      // SECTION 4: CORE PARSING MECHANICS (REFACTORED OOD DECOUPLED)
      // SECTION 4: PEG PARSING ENTRY (runtime lives in ./peg-parser.ts)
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
          const subResult = pattern.parse(text, currentOffset, memo, context);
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
        if (this.rules.length > 0 && this.rules[0].parentElement !== this) {
          for (let i = 0; i < this.rules.length; i++) {
            const rule = this.rules[i];
            rule.parentElement = this;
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
        return parsePeg(this, text, offset, memo, context);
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

      getTerminalLiterals(visited: Set<number> = new Set()): string[] {
        if (visited.has(this.id)) return [];
        visited.add(this.id);
        const literals: string[] = [];
        for (const rule of this.rules) {
          if (RuleHelper.isTerminalTextValue(rule)) {
            if (!literals.includes(rule.value)) {
              literals.push(rule.value);
            }
          } else if (rule.type === 'element' && rule.value instanceof SyntaxElement) {
            for (const lit of rule.value.getTerminalLiterals(visited)) {
              if (!literals.includes(lit)) {
                literals.push(lit);
              }
            }
          } else if (RuleHelper.hasArrayValue(rule)) {
            for (const option of rule.value) {
              if (option instanceof SyntaxElement) {
                for (const lit of option.getTerminalLiterals(visited)) {
                  if (!literals.includes(lit)) {
                    literals.push(lit);
                  }
                }
              } else if (typeof option === 'string') {
                if (!literals.includes(option)) {
                  literals.push(option);
                }
              }
            }
          } else if (RuleHelper.isOptionOrTriviaOrLoopOrNot(rule) && rule.value) {
            if (rule.value instanceof SyntaxElement) {
              for (const lit of rule.value.getTerminalLiterals(visited)) {
                if (!literals.includes(lit)) {
                  literals.push(lit);
                }
              }
            } else if (typeof rule.value === 'string') {
              if (!literals.includes(rule.value)) {
                literals.push(rule.value);
              }
            }
          }
        }
        return literals;
      }
    }

    // ==========================================
    // SECTION 6: GLOBAL FUNCTIONS & BUILDER ACCENTS
    // ==========================================

    setCstRuleLookup(
      (ruleId) => SyntaxElement.ruleRegistry.get(ruleId),
      (rule) => RuleHelper.isList(rule as Rule)
    );
    installPegRuntime(SyntaxElement);

    export function Sort(...patterns: (string | RegExp | SyntaxElement)[] | [(string | RegExp | SyntaxElement)[]]): (string | RegExp | SyntaxElement)[] {
      const list = (patterns.length === 1 && Array.isArray(patterns[0]))
        ? patterns[0]
        : patterns as (string | RegExp | SyntaxElement)[];

      return [...list].sort((a, b) => {
        const lenA = typeof a === 'string' ? a.length : (a instanceof RegExp ? a.source.length : (a instanceof SyntaxElement ? a.name.length : 0));
        const lenB = typeof b === 'string' ? b.length : (b instanceof RegExp ? b.source.length : (b instanceof SyntaxElement ? b.name.length : 0));
        return lenB - lenA;
      });
    }

    export function DefaultLeadingTrivia(pattern: string | RegExp | SyntaxElement): void {
      SyntaxElement.defaultLeadingTrivia = pattern;
    }

    export function DefaultTrailingTrivia(pattern: string | RegExp | SyntaxElement): void {
      SyntaxElement.defaultTrailingTrivia = pattern;
    }

    export interface TokenMarker {
      __isTokenMarker: true;
      pattern: string | RegExp | SyntaxElement | LiteralExp;
      name?: string;
    }

    export function Token(pattern: string | RegExp | SyntaxElement | LiteralExp, name?: string): TokenMarker {
      return {
        __isTokenMarker: true,
        pattern,
        name
      };
    }

    export function unwrapToken(pattern: any): any {
      if (pattern && typeof pattern === 'object' && '__isTokenMarker' in pattern) {
        return unwrapToken(pattern.pattern);
      }
      return pattern;
    }

    export class LiteralExp {
      public readonly __isLiteralExp = true;
      constructor(public literal: string | RegExp, public pattern: string | RegExp) { }
    }

    export function LiteralMatch(literal: string | RegExp, pattern: string | RegExp): LiteralExp {
      return new LiteralExp(literal, pattern);
    }

    export function Element(name: string): SyntaxElement {
      return new SyntaxElement(name);
    }

    export function InlinedElement(): SyntaxElement {
      const el = new SyntaxElement("Inlined");
      el.Inline();
      return el;
    }

    export class NamedRegExp extends RegExp {
      public overrideName: string;
      constructor(pattern: RegExp | string, name: string) {
        if (pattern instanceof RegExp) {
          super(pattern.source, pattern.flags);
        } else {
          super(pattern);
        }
        this.overrideName = name;
      }
    }

    export function Regex(pattern: RegExp | string, name?: string): RegExp {
      if (name !== undefined) {
        return new NamedRegExp(pattern, name);
      }
      return pattern instanceof RegExp ? pattern : new RegExp(pattern);
    }

    export { findDiff } from './utils';
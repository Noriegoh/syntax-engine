/**
 * Shared immutable GreenNode and offset-aware RedNode CST structures
 * used by both the PEG and GLR parser engines.
 */

export interface CstRuleInfo {
  label?: string;
  type: string;
}

let _ruleLookup: ((ruleId: number) => CstRuleInfo | undefined) | null = null;
let _isListRule: (rule: CstRuleInfo) => boolean = () => false;

/**
 * Registers the rule-metadata resolver used by RedNode to populate _fields
 * from grammar labels without importing SyntaxElement (avoids circular deps).
 */
export function setCstRuleLookup(
  lookup: (ruleId: number) => CstRuleInfo | undefined,
  isList: (rule: CstRuleInfo) => boolean
): void {
  _ruleLookup = lookup;
  _isListRule = isList;
}
// ==========================================
// SECTION 2: GREEN NODE & RED NODE DATA STRUCTURES
// ==========================================

export class GreenNode {
  private static cache = new Map<string, GreenNode>();
  private static lastId = 0;

  public readonly id: number;

  private constructor(
    public readonly type: string,
    public readonly value: any,
    public readonly ruleId: number,
    public readonly width: number
  ) {
    this.id = ++GreenNode.lastId;
  }

  public static create(
    type: string,
    value: any,
    ruleId: number,
    width: number
  ): GreenNode {
    let valueKey = "";
    if (value === null || value === undefined) {
      valueKey = "null";
    } else if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      valueKey = String(value);
    } else if (Array.isArray(value)) {
      valueKey = `[${value.map((c) => (c ? (c as any).id || "0" : "0")).join(",")}]`;
    } else {
      valueKey = "obj";
    }

    // SPEED REMEDY: ruleId removed from the GreenNode hash key to leverage structural caching reuse
    const key = `${type}:${width}:${valueKey}`;
    let cached = GreenNode.cache.get(key);
    if (!cached) {
      cached = new GreenNode(type, value, ruleId, width);
      GreenNode.cache.set(key, cached);
    }
    return cached;
  }

  public static clearCache() {
    GreenNode.cache.clear();
  }
}

export class RedNode {
  public readonly type: string;
  public readonly width: number;
  public readonly _fields: Record<string, any> = {};
  private _value: any = null;
  private _isResolved = false;

  constructor(
    public readonly green: GreenNode,
    public readonly parent: RedNode | null,
    public readonly offset: number
  ) {
    this.type = green.type;
    this.width = green.width;
  }

  public get start(): number {
    return this.offset;
  }

  public get end(): number {
    return this.offset + this.width;
  }

  public get value(): any {
    if (this._isResolved) {
      return this._value;
    }
    const val = this.green.value;
    if (Array.isArray(val)) {
      let currentOffset = this.offset;
      this._value = val.map((g) => {
        if (!g) return null;
        const redChild = new RedNode(g, this, currentOffset);
        currentOffset += g.width;

        // Dynamic attribute mapping based on rule labels. _fields is the only
        // destination: assigning labels directly on the node would collide with
        // built-in members (and throw on getters), and duplicates the data.
        const parentRuleId = (g as any).parentRuleId !== undefined ? (g as any).parentRuleId : g.ruleId;
        const rule = _ruleLookup?.(parentRuleId);
        if (rule && rule.label) {
          const label = rule.label;
          const isList = _isListRule(rule);

          if (isList) {
            if (!this._fields[label]) {
              this._fields[label] = [];
            }
            if (Array.isArray(this._fields[label])) {
              this._fields[label].push(redChild);
            }
          } else {
            this._fields[label] = redChild;
          }
        }

        return redChild;
      });
    } else {
      this._value = val;
    }
    this._isResolved = true;
    return this._value;
  }

  public get text(): string {
    const val = this.green.value;
    if (typeof val === "string") return val;
    if (Array.isArray(val)) {
      return this.value.map((c: RedNode) => c ? c.text : "").join("");
    }
    return "";
  }

  /** Resolved child nodes (terminals have none). */
  public get children(): RedNode[] {
    const val = this.value;
    if (!Array.isArray(val)) return [];
    return val.filter((c: any): c is RedNode => c instanceof RedNode);
  }

  /**
   * All `.As(...)` fields by label. Works for every label, including ones
   * that collide with built-in members (`node.fields.text`), so a grammar
   * never has to avoid a name.
   */
  public get fields(): Record<string, RedNode | RedNode[]> {
    void this.value; // Fields are populated while the children resolve.
    return this._fields;
  }

  /** Field assigned via `.As(...)` (a single node, a list for list rules, or undefined). */
  public getField(name: string): RedNode | RedNode[] | undefined {
    void this.value;
    return this._fields[name];
  }

  public childAt(index: number): RedNode | null {
    return this.children[index] ?? null;
  }

  public findChild(type: string): RedNode | null {
    return this.children.find(c => c.type === type) ?? null;
  }

  public findChildren(type: string): RedNode[] {
    return this.children.filter(c => c.type === type);
  }

  public findAncestor(type: string): RedNode | null {
    let current = this.parent;
    while (current) {
      if (current.type === type) return current;
      current = current.parent;
    }
    return null;
  }

  /** The parent chain, nearest first. */
  public get ancestors(): RedNode[] {
    const list: RedNode[] = [];
    let current = this.parent;
    while (current) {
      list.push(current);
      current = current.parent;
    }
    return list;
  }

  /** Pre-order walk over every descendant. */
  public *descendants(): IterableIterator<RedNode> {
    for (const child of this.children) {
      yield child;
      yield* child.descendants();
    }
  }

  private ensureTerminal(): void {
    if (typeof this.green.value !== "string") {
      throw new Error("This operation is only valid on a terminal token.");
    }
  }

  public asText(): string {
    this.ensureTerminal();
    return this.text;
  }

  public asLiteral(): string {
    this.ensureTerminal();
    return this.text;
  }

  public asInteger(): number {
    this.ensureTerminal();
    return parseInt(this.text, 10);
  }

  public asFloat(): number {
    this.ensureTerminal();
    return parseFloat(this.text);
  }

  public asByte(): number {
    this.ensureTerminal();
    return parseInt(this.text, 10);
  }

  public asSByte(): number {
    this.ensureTerminal();
    return parseInt(this.text, 10);
  }

  public asInt16(): number {
    this.ensureTerminal();
    return parseInt(this.text, 10);
  }

  public asUInt16(): number {
    this.ensureTerminal();
    return parseInt(this.text, 10);
  }

  public asInt32(): number {
    this.ensureTerminal();
    return parseInt(this.text, 10);
  }

  public asUInt32(): number {
    this.ensureTerminal();
    return parseInt(this.text, 10);
  }

  public asInt64(): number {
    this.ensureTerminal();
    return parseInt(this.text, 10);
  }

  public asUInt64(): number {
    this.ensureTerminal();
    return parseInt(this.text, 10);
  }

  public asSingle(): number {
    this.ensureTerminal();
    return parseFloat(this.text);
  }

  public asDouble(): number {
    this.ensureTerminal();
    return parseFloat(this.text);
  }

  public asBoolean(): boolean {
    this.ensureTerminal();
    return this.text === "true";
  }

  public static asLiteral(text: string): RedNode {
    const green = GreenNode.create("Literal", text, 0, text.length);
    return new RedNode(green, null, 0);
  }

  public static asText(text: string): RedNode {
    const green = GreenNode.create("Token", text, 0, text.length);
    return new RedNode(green, null, 0);
  }

  public static asInteger(value: number): RedNode {
    const green = GreenNode.create("Token", String(value), 0, String(value).length);
    return new RedNode(green, null, 0);
  }

  public static asFloat(value: number): RedNode {
    const green = GreenNode.create("Token", String(value), 0, String(value).length);
    return new RedNode(green, null, 0);
  }

  public static asByte(value: number): RedNode {
    const green = GreenNode.create("Token", String(value), 0, String(value).length);
    return new RedNode(green, null, 0);
  }

  public static asSByte(value: number): RedNode {
    const green = GreenNode.create("Token", String(value), 0, String(value).length);
    return new RedNode(green, null, 0);
  }

  public static asInt16(value: number): RedNode {
    const green = GreenNode.create("Token", String(value), 0, String(value).length);
    return new RedNode(green, null, 0);
  }

  public static asUInt16(value: number): RedNode {
    const green = GreenNode.create("Token", String(value), 0, String(value).length);
    return new RedNode(green, null, 0);
  }

  public static asInt32(value: number): RedNode {
    const green = GreenNode.create("Token", String(value), 0, String(value).length);
    return new RedNode(green, null, 0);
  }

  public static asUInt32(value: number): RedNode {
    const green = GreenNode.create("Token", String(value), 0, String(value).length);
    return new RedNode(green, null, 0);
  }

  public static asInt64(value: number): RedNode {
    const green = GreenNode.create("Token", String(value), 0, String(value).length);
    return new RedNode(green, null, 0);
  }

  public static asUInt64(value: number): RedNode {
    const green = GreenNode.create("Token", String(value), 0, String(value).length);
    return new RedNode(green, null, 0);
  }

  public static asSingle(value: number): RedNode {
    const green = GreenNode.create("Token", String(value), 0, String(value).length);
    return new RedNode(green, null, 0);
  }

  public static asDouble(value: number): RedNode {
    const green = GreenNode.create("Token", String(value), 0, String(value).length);
    return new RedNode(green, null, 0);
  }

  public static asBoolean(value: boolean): RedNode {
    const str = value ? "true" : "false";
    const green = GreenNode.create("Token", str, 0, str.length);
    return new RedNode(green, null, 0);
  }
}

// AST Transformer cache helpers
export function wrapASTTransformerWithIncrementalCache(userAstCode: string): string {
  return `
    if (!globalThis.__astCache) {
      globalThis.__astCache = new WeakMap();
    }
    const cache = globalThis.__astCache;
    
    function transform(node, fullText) {
      if (!node) return null;
      if (node.green && typeof node.green === 'object' && cache.has(node.green)) {
        return cache.get(node.green);
      }
      
      const innerTransform = (cst, fullText) => {
        ${userAstCode}
      };
      
      const res = innerTransform(node, fullText);
      if (node.green && typeof node.green === 'object') {
        cache.set(node.green, res);
      }
      return res;
    }
    
    return transform(cst, fullText);
  `;
}


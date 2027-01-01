# SyntaxEngine Grammar Rule Authoring Skill

This guide covers the architecture, API and code-first idioms for authoring error-resilient, scannerless parsers with **SyntaxEngine**'s fluent TypeScript/JavaScript API.

A grammar is a plain snippet of TypeScript that builds the parser tree and ends by defining `root`:

```typescript
const root = Element("Root")
  .Token("hello")
  .ExpectsEOF();
```

---

## 🎯 Core Concepts

### 1. Scannerless, single-phase parser
Unlike traditional parsers that separate lexical tokenization from syntactic parsing, **SyntaxEngine operates directly on the raw text**.
* **Direct matching:** patterns are string literals, regular expressions (`RegExp`) or sub-elements, evaluated character by character.
* **Zero-loss representation:** trivia (spaces, tabs, line breaks, comments) is kept in the tree with exact offsets.

### 2. Symmetrical trivia integration
Trivia is woven between elements without cluttering the grammar:
* **Builder call (`.Token(pattern)`):** matches default leading trivia, the pattern, then trailing trivia.
* **Global wrapper (`Token(pattern)`):** creates a token marker that, inside `.Expects()` or `.Token()`, wraps the pattern with trivia handling.
* **Field labels (`.As(name)`):** maps the last matched (non-trivia) rule's result into a typed field of the parent node.

### 3. Trivia assignment (Roslyn's line rule)
The engine never assigns trivia by itself - it matches whatever your trivia patterns match. But the convention that makes the resulting tree pleasant to consume is Roslyn's **line rule**:

> A token's **trailing trivia** runs to the end of its line - including the newline. Everything after that newline is the **leading trivia** of the next token.

```ts
int x = 5; // Comment 2   <- "// Comment 2" is trailing trivia of ';'
// Comment 1              <- and this is leading trivia of 'int' on the next line
int y = 6;
```

The recommended definitions (this is what the c# grammar does):

```typescript
const ws = /\s+/;              // any layout, vertical included
const lineWs = /[ \t]+/;       // horizontal layout only
const comment = /\/\/.*|\/\*[\s\S]*?\*\//;

const leadingTrivia = Element('LeadingTriva')
  .ZeroOrMore(ws, comment);
const trailingTrivia = Element('TrailingTriva')
  .ZeroOrMore(lineWs, comment)
  .Optional(/\r?\n/);          // the line ends here

DefaultLeadingTrivia(leadingTrivia);
DefaultTrailingTrivia(trailingTrivia);
```

Why it matters: a comment at the end of a line belongs to the token before it (trailing), not to the token on the next line - so folding, comment toggling, hover and highlighting all attach to the right thing, and each newline is consumed exactly once (no token owns two lines).

This is a convention, not a requirement. A grammar may use a single broad pattern instead - e.g. everything as leading trivia (`DefaultLeadingTrivia(/\s+|\/\/[^\n]*/)` with empty trailing trivia) - which parses the same text but attaches comments to the following token. Offsets stay exact either way, since trivia is part of the tree.

---

## 🛑 The Symmetrical Triad: `Token`, `LiteralMatch` and `Literal`

Getting boundary checks and trivia skipping right is the most important part of scannerless parsing.

### 1. `Token` (builder `.Token(...)` or wrapper `Token(pattern)`)
* **Core job:** injects leading/trailing trivia handling around the match, so whitespace and comments are skipped automatically.
* **When to use:** almost always - identifiers, operators, keywords and symbols that stand as distinct tokens.
* **Note:** a bare `.LiteralMatch(...)` or `.Literal(...)` does *not* skip trivia. Use `.Token(LiteralMatch(/Properties/i, id_exp))` or `.Token(/Properties/i)` when it should.

### 2. `LiteralMatch` (builder `.LiteralMatch(literal, pattern?)` or global `LiteralMatch(literal, pattern)`)
* **Core job:** matches a literal while checking the boundary against a pattern (so `Properties` doesn't blend into `PropertiesFoo`).
* **When to use:** **only** when the next rule has an overlapping character set. If the next thing is `{`, `(`, whitespace or similar, the boundary check is redundant.
* **Regex compatibility:** the literal must satisfy the boundary regex at offset 0, or a grammar diagnostic ("Impossible Literal Match") is raised.
* ❌ *Redundant:* `.Token(LiteralMatch(/Properties/i, id_exp)).BeginScope(Token("{"))`
* ✅ *Better:* `.Token(/Properties/i).BeginScope(Token("{"))`
* ✅ *Needed:* `.Token(/ZWrite/i, id_exp).Token(/On/i, id_exp)` (ensures `ZWrite On`, not `ZWriteOn`)

### 3. `Literal` (builder `.Literal(value)`)
* **Core job:** matches characters value-for-value, with no boundary checks.

### 4. `Regex` (global `Regex(pattern, name?)`)
* **Core job:** a regular expression, optionally named so error messages read as a friendly term.
* **Example:** `Regex(/[a-zA-Z_][a-zA-Z0-9_]*/, "Identifier")` makes messages say `Expected Identifier` instead of the raw pattern.

---

## 🧩 API Reference

The exact public contract of `SyntaxElement`, in the order you normally use it.

### 1. Defining an element
| Method | Description |
| :--- | :--- |
| `Element(name)` | Creates (or returns) the named element. |
| `InlinedElement()` | An anonymous element flattened into its parent (or call `.Inline()`). |
| `DefaultLeadingTrivia(pattern)` / `DefaultTrailingTrivia(pattern)` | Global default trivia used by `.LeadingTrivia()` / `.TrailingTrivia()` and token wrappers. |
| `Sort(...patterns)` | Groups alternative patterns into a choice array (for list items etc.). |

### 2. Terminals and primitives
| Method | Description | Example |
| :--- | :--- | :--- |
| **`.Token(pattern, leading?, trailing?)`** | Trivia-aware terminal match. `pattern` may be a string, `RegExp`, element, `Token(...)` marker or `LiteralMatch(...)`. | `.Token(/[a-z]+/)` |
| **`.Match(regex)`** | Raw regex terminal, no trivia handling. | `.Match(/[0-9]+/)` |
| **`.Literal(value)`** | Exact characters, no trivia handling. | `.Literal("{")` |
| **`.LiteralMatch(literal, pattern?)`** | Exact literal with a boundary check. | `.LiteralMatch(/if/i, id_exp)` |

### 3. Sequences
| Method | Description | Example |
| :--- | :--- | :--- |
| **`.Expects(pattern)`** | Sequenced match for a regex, literal or sub-element. | `.Expects(id).As("varName")` |
| **`.Rule(element)`** | Invokes a sub-element (same as `Expects` for elements). | `.Rule(expression)` |

### 4. Choice
| Method | Description | Example |
| :--- | :--- | :--- |
| **`.OneOff(...patterns)`** | Speculative ordered choice: first matching branch wins. | `.OneOff("public", "private")` |
| **`.OneOffToken(...patterns)`** | Ordered choice where each pattern is wrapped in `Token(...)`. | `.OneOffToken("+", "-", "*", "/")` |

### 5. Repetition and optionals
| Method | Description | Example |
| :--- | :--- | :--- |
| **`.Optional(pattern, ...additional?)`** | Zero or one match. **Multiple arguments form an unordered/optional list** (see below). | `.Optional(Token(";"))` |
| **`.Unordered(pattern, ...additional?)`** | Alias of multi-argument `.Optional()`: items in any order, at most once. | `.Unordered(Token("public"), Token("static"))` |
| **`.ZeroOrMore(pattern, ...additional?)`** | Greedy loop, zero or more. Multiple arguments are an inlined choice. | `.ZeroOrMore(lineWs, comment)` |
| **`.ZeroOrMoreToken(...)`** | Same, with each pattern wrapped in `Token(...)`. | `.ZeroOrMoreToken(statement)` |
| **`.OneOrMore(pattern, ...additional?)`** | Greedy loop, at least one. | `.OneOrMore(subShaderBlock)` |
| **`.OneOrMoreToken(...)`** | Same, with each pattern wrapped in `Token(...)`. | `.OneOrMoreToken(statement)` |

### 6. Separated lists
| Method | Description | Example |
| :--- | :--- | :--- |
| **`.SeparatedBy(item(s), separator, optionsOrAllowTrailing?, allowLeading?)`** | Zero or more items separated by a delimiter, with optional leading/trailing separators, array-choice items and `Required(...)` items. | `.SeparatedBy([arg1, arg2], Token(","), { allowTrailing: true })` |
| **`.SeparatedByToken(...)`** | Same, with items and separator wrapped in `Token(...)`. | `.SeparatedByToken([id, num], ",", { allowTrailing: true })` |

### 7. Lookahead
| Method | Description | Example |
| :--- | :--- | :--- |
| **`.Not(pattern, ...additional?)`** | Negative lookahead: fails when the pattern matches here. | `.Not(Token("/"))` |
| **`.Assert(pattern, ...additional?)`** | Positive assertion without consuming input. | `.Assert(Token("("))` |

### 8. Scopes and layout
| Method | Description | Example |
| :--- | :--- | :--- |
| **`.BeginScope(pattern)`** | Declares a nesting entrance (registers matching scopes for recovery/folds). | `.BeginScope(Token("{"))` |
| **`.EndScope(pattern)`** | Declares a nesting exit. | `.EndScope(Token("}"))` |
| **`.LeadingTrivia(pattern?)`** | Explicit leading trivia (defaults to `DefaultLeadingTrivia`). | `.LeadingTrivia()` |
| **`.TrailingTrivia(pattern?)`** | Explicit trailing trivia (defaults to `DefaultTrailingTrivia`). | `.TrailingTrivia()` |
| **`.Inline()`** | Flattens this element's node into its parent. | `.Inline()` |

### 9. End of input
| Method | Description |
| :--- | :--- |
| **`.ExpectEOF()`** | Requires the end of the input here. |
| **`.ExpectsEOF()`** | Alias of `ExpectEOF()`. |

### 10. Fields, enums and error messages
| Method | Description | Example |
| :--- | :--- | :--- |
| **`.As(fieldName)`** | Labels the last matched (non-trivia) rule; the child becomes a field of the parent node. | `.Expects(id).As("identifier")` |
| **`.AsInteger / AsFloat / AsLiteral / AsText / AsByte / AsSByte / AsInt16 / AsUInt16 / AsInt32 / AsUInt32 / AsInt64 / AsUInt64 / AsSingle / AsDouble / AsBoolean(fieldName)`** | `.As()` plus a primitive type for strongly-typed accessors in the generated nodes. | `.Token(/[0-9]+/).AsInteger("value")` |
| **`.WithError(message)`** | Custom error message for the last matched rule. | `.Expects(CurlyOpen).WithError("Missing '{'")` |
| **`.MapToEnum(enumName)`** | Emits this element's alternatives as an enum. | `.MapToEnum("Kind")` |
| **`.Required()`** | Marks an item as required inside an unordered/optional list or a separated list (also `Required(pattern)`). | `.Unordered(Token("public"), staticKw.Required())` |

---

## 💎 Authoring Idioms

### 1. Token wrapper vs pure regex/literal
Use **`Token(...)`** for structural terminals, operators, keywords and identifiers that may be surrounded by layout. Keep `.Match()`/`.Literal()` for inner fragments where trivia must not be skipped.

### 2. Structural scopes (`BeginScope` / `EndScope`)
Wrapping grouping characters in scopes unlocks bracket matching, code folds and cursor-aware error recovery. Prefer them over plain `.Token(...)` for `{}`, `()`, `[]` blocks.

```typescript
// ❌ BASIC (no structural scope bounds)
const vectorLiteral = Element("VectorLiteral")
  .Token("(")
  .Expects(number).As("x")
  .Token(",")
  .Expects(number).As("y")
  .Token(")");

// ✅ CORRECT (scope declarations)
const vectorLiteral = Element("VectorLiteral")
  .BeginScope(Token("("))
  .Expects(number).As("x")
  .Token(",")
  .Expects(number).As("y")
  .EndScope(Token(")"));
```

### 3. Choice ordering (greedy resolution)
`.OneOff(...)` and `.OneOffToken(...)` resolve on the *first matching branch*, so put specific/longer prefixes before general/shorter ones - otherwise `<` can match before `<=`:

```typescript
const op = Element("op").OneOffToken(/<=/, />=/, /</, />/);
```
Many alternatives slow parsing down: order them by how common they are, or group alternatives that share a prefix.

---

## ⚡ Real-Time Parsing Optimizations

### 1. Multi-argument loops instead of nested elements
Pass the alternatives straight to a loop; the engine inlines them as one choice instead of building wrapper elements:

```typescript
// ❌ INEFFICIENT (a secondary element per iteration)
const trailingTrivia = Element('TrailingTriva')
  .ZeroOrMore(Element('t_elem').OneOff(lineWs, comment))
  .Optional(/\r?\n/);

// ✅ OPTIMIZED (inline choice)
const trailingTrivia = Element('TrailingTriva')
  .ZeroOrMore(lineWs, comment)
  .Optional(/\r?\n/);
```

### 2. Automatic synced backups
Don't add custom recovery to every element: the engine derives healing paths from grammar structure and resynchronizes on active `.EndScope(...)` boundaries when a defect is found.

---

## 🔄 Unordered / Optional List Rule (Permutation Parsing)

`.Unordered(...)` - and `.Optional(...)` with multiple arguments (they are the same rule) - parses an **unordered/optional list**:

* **Order-independence:** items may appear in any order.
* **Uniqueness:** each item matches at most once.
* **Required items:** wrap any item in `Required(pattern)` or call `.Required()` on an element to make it mandatory.
* **Use cases:** modifier lists (`public static readonly`), optional attributes, flexible metadata.

```typescript
const memberModifiers = Element("Modifiers")
  .Unordered(
    Token("public"),
    Token("static"),
    Token("readonly")   // all optional, any order
  );

const requiredSet = Element("Modifiers")
  .Unordered(
    Token("public"),
    Required(Token("readonly"))   // readonly must appear
  );
```

---

## 🔗 Separated-By Lists (`SeparatedBy` / `SeparatedByToken`)

`.SeparatedBy(item, separator, options?, allowLeading?)` parses delimiter-separated lists. A list may be **empty** (zero items), so `{}` or `[]` match inside a scope:

```typescript
const object = Element("Object")
  .BeginScope(Token("{"))
  .SeparatedByToken(pair, ",", { allowTrailing: true })
  .EndScope(Token("}"));
```

### 1. Leading and trailing separators
* Options object: `{ allowLeading?: boolean; allowTrailing?: boolean }`
* Shorthand: third argument = `allowTrailing`, fourth argument = `allowLeading`.

```typescript
const listWithTrailing = Element("List")
  .SeparatedBy(item, Token(","), { allowTrailing: true });

const paths = Element("Paths")
  .SeparatedByToken(segment, "/", { allowLeading: true, allowTrailing: true });
```

### 2. Multi-element items
`item` may be an **array** of patterns - an inlined speculative choice, no explicit `.OneOff(...)` needed:

```typescript
const config = Element("Config")
  .SeparatedByToken([stringLiteral, numericLiteral, identifier], ",");
```

### 3. Required items
Wrap an alternative in `Required(...)` to demand it at least once. It is only enforced once the list has at least one item - an empty list always matches:

```typescript
const modifiers = Element("Modifiers")
  .SeparatedByToken([Required("public"), "static"], " ");
// "" and "static" match; "static static" does not (public is missing)
```

---

## ⚖️ Precedence & Associativity (GLR)

When targeting the **GLR** engine, you can write flat left-recursive expression grammars instead of factoring them into precedence layers, and disambiguate shift/reduce or reduce/reduce conflicts directly on the DSL:

| Method | Description | Example |
| :--- | :--- | :--- |
| **`.Prec(level, assoc?)`** | Assigns a precedence level (higher binds tighter) and optional associativity (`'left' \| 'right' \| 'none'`) to the element and the last added rule. | `.Expects("+").Prec(1, "left")` |
| **`.Left(level?)`** | Shorthand for `.Prec(level, "left")`. | `.Expects("+").Left(1)` |
| **`.Right(level?)`** | Shorthand for `.Prec(level, "right")`. | `.Expects("=").Right(0)` |
| **`.NonAssoc(level?)`** | Shorthand for `.Prec(level, "none")` (drops both sides on an equal-precedence conflict). | `.Expects("==").NonAssoc(1)` |

```typescript
const expr = Element("Expr");
const add = Element("Add").Rule(expr).Expects("+").Left(1).Rule(expr).Left(1);
const mul = Element("Mul").Rule(expr).Expects("*").Left(2).Rule(expr).Left(2);
const num = Element("Num").Expects(/[0-9]+/);
expr.OneOff(add, mul, num); // 1+2*3 -> Add(1, Mul(2, 3)) with 0 conflicts
```

> **PEG vs GLR note:** The **PEG** engine uses ordered choice (first matching `.OneOff(...)` branch wins, greedy loops) and **ignores** `.Prec()`/`.Left()`/`.Right()`/`.NonAssoc()` (it also cannot execute direct left recursion). If a grammar must run on both engines, keep precedence factored into separate elements (like `Additive` -> `Multiplicative` -> `Primary`).

---

## 🔌 External Scanners (PEG & GLR)

For tokens whose boundary depends on dynamic state (e.g. Python `INDENT`/`DEDENT`, heredocs, raw strings with variable delimiters), attach a stateful `ExternalScanner<TState>` with `.External(scanner, tokenName?)`. Both the PEG and GLR engines invoke it:

```typescript
interface ExternalScanner<TState = any> {
  name: string;
  createState(): TState;
  scan(text: string, offset: number, state: TState): { width: number; state?: TState; tokenType?: string } | null;
  cloneState?(state: TState): TState; // implement when TState is mutated in place
}

const depthScanner: ExternalScanner<{ depth: number }> = {
  name: "Depth",
  createState: () => ({ depth: 0 }),
  cloneState: (s) => ({ depth: s.depth }),
  scan: (text, off, s) => {
    if (text[off] === "<") return { width: 1, state: { depth: s.depth + 1 }, tokenType: "Open" };
    if (text[off] === ">" && s.depth > 0) return { width: 1, state: { depth: s.depth - 1 }, tokenType: "Close" };
    return null;
  },
};

const root = Element("Root")
  .External(depthScanner, "Open")
  .External(depthScanner, "Close")
  .ExpectsEOF();
```

* Implement `cloneState` whenever `TState` is mutable — PEG uses it for backtracking and GLR uses it to isolate parallel branches.
* Return `null` when the token does not match at `offset`.

---
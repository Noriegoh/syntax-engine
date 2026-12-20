# SyntaxEngine Workbench

An interactive developer environment and debugger for designing **scannerless, error-resilient parsers** with a code-first, fluent JavaScript/TypeScript API.

The **SyntaxEngine Workbench** empowers language and tool creators to rapidly prototype, visualize, and debug complex context-free grammars.

One grammar can be exported as an optimized parser for **ten languages**: C#, Java, C++, Go, TypeScript, JavaScript, Python 3, Dart, Rust and Swift. Each generated runtime is a verified 1:1 port of the C# reference runtime, and every target is checked against C# with a `--dump` conformance driver.

This project is still in its development phase; bugs are inevitable.

---

## ⚙️ Technical Features

### Scannerless, single-phase parsing

Conventional compilers separate lexing (tokenizing) and grammatical parsing into two passes. SyntaxEngine parses the **raw character stream directly**: every rule is a character-level literal, a regular expression, or a fluent chain of rules, so there is no hidden lexer and no second grammar to keep in sync.

Trivia (whitespace, comments) is not stripped before parsing - it is explicit grammar (`DefaultLeadingTrivia` / `DefaultTrailingTrivia`), which keeps every offset in the tree aligned with the source text. It also removes the classic lexer/parser mismatch bugs (context-sensitive tokens, keyword-vs-identifier, indentation), and makes it natural to model languages whose tokens depend on context.

### Red-green trees (inspired by Roslyn)

The syntax tree is the two-layer design Roslyn popularized:

- **Green nodes** are immutable, structure-only nodes (`GreenNode`): type, value, width, children. They are **hash-consed** in a process-wide cache, so structurally identical subtrees share one instance, and an edit never mutates a green node - it produces a new one for the changed path only.
- **Red nodes** (`RedNode`) are lightweight facades over a green node plus a parent pointer and an absolute offset. They are created lazily, only for the parts of the tree you actually walk, and resolve children on demand. Grammar labels become typed fields (`node.fields['key']`, `As("key")`).

The architectural payoff is incremental work: positions live only on red nodes, so after an edit no offsets need shifting in the green tree; untouched subtrees are reused by identity (pointer equality); and comparing two trees is comparing green references. This is the same reason Roslyn's IDE can reparse a keystroke in a million-line document.

### DFA-compiled terminals

Each regex terminal is compiled **at code generation time** into an NFA and then a **minimized DFA**, emitted as a state-machine `switch` (one method per distinct pattern, shared across rules by a `DfaRegistry`). At runtime there is no regex engine on the hot path - just table-driven character comparisons, with longest-match semantics and first-accept handling for lazy quantifiers; very large transitions are emitted guarded by the complement of their ranges.

### The DFA cache

Backtracking and speculative parsing retry the same terminal at the same offset over and over. During a parse, every terminal match result is therefore cached in `ParserContext.DfaCache`, keyed by `(offset, dfa id)` (a single packed `long`), so a retry is a dictionary hit instead of re-running the state machine. It is per parse (never stale across edits) and toggleable with `ParserOptions.EnableDfaCache`.

### The green-node cache

Separately from the DFA cache, green nodes are **hash-consed** in a process-wide cache keyed by `(type, structure, width, value)`: structurally identical subtrees share one instance. This is what gives incremental parsing identity-based reuse - an unchanged subtree is the *same object* after an edit, so the new tree reuses it by pointer equality, and the cache survives reparses.

### Keyword trie and first-set dispatch

Before trying the alternatives of a choice or loop, the parser consults a **keyword trie** built from the literal prefixes each alternative must start with (plus first-set character ranges). Alternatives whose start cannot possibly match at the current offset are skipped entirely, turning long keyword-led choices into a single trie walk.

Dispatch is deliberately side-effect free and only active when recovery is armed in a way that cannot change the furthest-failure bookkeeping - a skipped alternative must never change which error is reported.

### Built-in error recovery

When a rule fails after the parser has committed, it does not unwind to a crash. Instead it:

1. derives **synchronization candidates** from the static next siblings of the failed rule, enclosing loop rules and the active rule stack;
2. scans forward for the first offset where one of those candidate rules parses successfully;
3. inserts an **error node** carrying the skipped text and records a recovered error (offset, recovered offset, expected rules);
4. continues parsing from the recovered position.

Error messages are canonical: they come from the grammar's expected-rule descriptions refined by static next siblings - never from accumulated exploration state - so the same broken input always reports the same message. The result is a valid tree with structured error nodes even for badly broken input, which is exactly what an IDE needs.

### Packrat memoization

Every rule result is memoized by `(rule id, offset)` in a **spatial index** (`SpatialCSTIndex`): successes, failures, recovered errors and dependency limits. Re-parsing the same rule at the same offset is never repeated, which bounds backtracking cost. The index is organized by offset, so an edit invalidates exactly the entries whose span it touched, and queued edits are translated lazily on lookup and compacted periodically instead of rebuilding the whole memo per keystroke.

### Convergence incremental parsing

After an edit, the parser finds the **smallest element containing the change** and re-parses only that element, at its start offset, against a transactional view of the memo:

- If the re-parse succeeds and ends exactly where the old node ended (plus the edit delta), the new green node is **spliced into the old tree** - the rest of the document is reused untouched.
- Otherwise it falls back to a full parse, with the failed attempt discarded safely.

Incremental modes are selectable per parser (`None`, `PackratMemo`, `Convergence`, `Both`), and batched edits (several keystrokes at once) are supported. The invariants are enforced by a fuzz harness: after random edit scripts, the incremental tree must equal a fresh parse.

### CST query engine

The generated runtime (and the TS engine) ships a query engine over the red tree with a tree-sitter-style S-expression language: node patterns `(TagEntry)`, captures `@name`, descendant `..`, alternation `[(PassBlock) (TagsBlock)]`, quantifiers `* + ?`, field patterns `key: (Identifier)`, wildcards `_`, literals `"Tags"`, and predicates `(#eq? @x "text")`, `(#not-eq? ...)`, `(#match? @x "regex")`.

It is built for speed: results are cached per green node and keyed by query text plus grammar version (so a fresh `CSTQuery` per render is cheap and untouched subtrees are never re-walked), matches are stored relative to the node so any red-tree instance with the same green tree reuses them, candidate traversal is lazy, and backtracking truncates one capture stack instead of copying arrays.

### Multi-target code generation

The grammar is analyzed once (`GrammarAnalysis`, `DfaRegistry` in `codegen-core.ts`), then each target emitter formats the result into its own language. The C# runtime/emitter pair is the reference; every other target is a 1:1 port of it, and `tests/gen_all_targets.ts --compile` generates all targets, compiles them and requires each `--dump` output to match C#.

---

## 🆚 How it compares

| | **SyntaxEngine** | **tree-sitter** | **ANTLR 4** |
| --- | --- | --- | --- |
| **Parsing strategy** | Scannerless recursive descent with ordered choice, packrat memoization, DFA-compiled terminals | Bottom-up LR/GLR over a generated C parser | Adaptive LL(*) over a token stream (ALL(*)) |
| **Lexing** | None - rules match raw text | Separate lexer rules, plus an optional C external scanner | Separate lexer grammar, often a combined `.g4` |
| **Grammar language** | Fluent JavaScript/TypeScript DSL | `grammar.js` DSL | ANTLR `.g4` notation |
| **Tree model** | Red-green (Roslyn-inspired): immutable hash-consed green nodes, lazy red facades | Immutable CST with incremental node reuse | Mutable parse tree, usually reduced to an AST with listeners/visitors |
| **Tree kind** | CST (plus typed AST views and `.Hide()`) | CST | Parse tree, consumed as an AST |
| **Walkable / modifiable** | Yes - generated `SyntaxVisitor` and `SyntaxRewriter` (rewriting produces a new tree) | Read-only; edits come from incremental reparsing | Yes - mutable tree with visitor/listener |
| **Input** | `ITextDocument` (length + indexed access), so a piece table / piece tree plugs in directly | `TSInput` read callback | `CharStream` (usually a plain string) |
| **Incremental parsing** | Yes - unchanged subtrees are reused by identity (hash-consing), plus packrat memoization and convergence splicing | Yes - node reuse is a design goal | No - full reparse |
| **Large file edits** | Yes - work per edit is bounded by the changed element, and batched edits are supported | Yes - built for large files in editors | No - reparses the whole input |
| **Error recovery** | Sync-set scanning with structured error nodes and canonical messages | Heuristic error recovery | Error strategies (sync/follow sets, bail) |
| **Tree queries** | Yes - S-expression query language (captures, predicates, fields, quantifiers) with per-green-node caching | Yes - S-expression query language, highly optimized | No native query DSL (XPath-like matching via the `tree.xpath` package) |
| **Parse speed** | Fast interactive speed: DFA terminals, keyword dispatch, memoization | Very fast - a small, tuned C runtime | Typically the slowest of the three: ALL(*) prediction can be expensive on ambiguous grammars |
| **Indentation-sensitive languages** | Needs an external matcher rule (roadmap); a fixed indent unit works today | External scanner | Handled by the lexer (e.g. the Python3 lexer) |
| **Output languages** | 10 targets from one grammar (C#, Java, C++, Go, TS, JS, Python, Dart, Rust, Swift) | Generated C parser with bindings | Many targets via StringTemplate |

Short version: **ANTLR** is the mature general-purpose parser generator with excellent tooling, but it is token-based, reparses every keystroke from scratch, and yields a parse tree you typically consume as an AST. **tree-sitter** is optimized for fast, incremental highlighting in editors, but its grammar and runtime are C-centric with a separate lexer, and its trees are read-only. **SyntaxEngine** aims at the combination: scannerless parsing over characters, editor-grade incremental parsing on a red-green tree (subtree reuse by identity like tree-sitter, plus memoized `(rule, offset)` results and single-element splicing), real error recovery, walkable and modifiable trees, a fast S-expression query engine like tree-sitter's, and a single grammar that emits native parsers for many languages.

---

## 🧠 Built with SubQ Savant's long-context model analysis

The project - the reference engine, the workbench, the CLI, the docs, the conformance harnesses and the ten-language runtime matrix - was built with **SubQ Savant's long-context analysis**

The scale is what matters: porting a single target requires reading the complete reference pair - [csharp-core.txt](src/lib/csharp-core.txt) (~3,100 lines, 130 KB) and [codegen-cs.ts](src/lib/codegen-cs.ts) (~2,300 lines, 105 KB) - plus the generated output (the shader parser alone is ~30,000 lines, over 1.5 MB per target), while staying consistent with every target ported before it. That is almost two megabytes of code that must be held at once to produce one faithful port. A long-context model can read all of it in a single pass instead of relying on a lossy summary of the reference, which is what keeps every target behaviorally identical rather than approximately similar.

---

## 🛠️ Workbench Modules

The workbench is divided into two highly tailored workflows, optimized for development, visualization, and validation:

### 1. Grammar Designer View
The primary environment for writing and mapping syntax element logic:
*   **Live Fluent Rule Editor**: An embedded code editor featuring syntax highlighting, matching helper brackets, and reactive compiling. As you change your fluent chains, the engine rebuilds.
*   **Visual Rule Inspector**: Stagger-animated rule detail panels, visual dependency lists, and custom cross-rule references (`referencedBy` and `references`).

### 2. Interactive Parser Playground
A live feedback loop for pasting and checking actual source scripts:
*   **Code Input Console**: Drag-and-drop or select sample source files.
*   **Diagnostics Panel**: View real-time parse statistics (e.g., byte length parsed, AST nodes generated, specific compilation performance timing, and deep error trace records).
*   **Concrete Syntax Tree (CST) Canvas**: An interactive high-performance node explorer driven by `react-zoom-pan-pinch`.
    *   **Zoom & Pan Controls**: Glide, drag, and scale through expansive structures easily.
    *   **Node Highlighting**: Select any parsed tree element to see the exact corresponding source span highlighted.
    *   **Compact Mode**: Quickly collapse leaf nodes to visualize complex hierarchical boundaries.
*   **Abstract Syntax Tree (AST) Explorer**: Visualizes the finalized AST hierarchy. Uses `.Hide()` instructions to discard metadata of token layout (such as whitespaces and comments) for a cleaner representation.

---

## 🧩 Grammar authoring

Grammars are written with the fluent builder API (`Element`, `Token`, `Expects`, `OneOffToken`, `SeparatedByToken`, `BeginScope`/`EndScope`, `As`, `WithError`, ...).
See [SKILL.md](SKILL.md) for the full API reference and guidance.

---

## 💻 CLI

The workbench is also available as a command-line tool (`syntax-engine`, bundled to `dist/cli.cjs`):

```bash
# Install globally (or run with npx syntax-engine ...)
npm install -g syntax-engine

# Analyze a grammar and print its diagnostics
syntax-engine validate grammar.txt

# Generate code for a target (cs, java, cpp, go, ts, js, python, dart, rust, swift)
syntax-engine generate grammar.txt --target cs
syntax-engine generate grammar.txt --target rust --combined --out generated/rust

# Parse a file with a grammar: print the diagnostics and the CST
syntax-engine parse grammar.txt shader.shader
syntax-engine parse grammar.txt shader.shader --errors-only
```

Options:

| Option | Meaning |
| --- | --- |
| `--target, -t <target>` | Target language: `cs`, `java`, `cpp`, `go`, `ts`, `js`, `python`, `dart`, `rust`, `swift` |
| `--out, -o <dir>` | Output directory (default `generated/<target>`) |
| `--namespace, -n <name>` | Namespace/package (default `SyntaxEngine.<RootName>`, adapted per language) |
| `--combined` / `--full` | One self-contained file instead of the modular split (not available for Java) |
| `--profiler` | Include the per-element profiler in the generated code |
| `--errors-only` | `parse`: print only the diagnostics, not the CST |

A grammar file is the same DSL snippet you write in the workbench editor - read [SKILL.md](SKILL.md) for how to author one.
To build and run the code it emits, see [USING-GENERATED-CODE.md](USING-GENERATED-CODE.md).

---

### Project Scripts

Run the development environment locally:

```bash
# Install dependencies
npm install

# Run the live development server on port 3000
npm run dev

# Compile the application for production build
npm run build

# Run the TypeScript type check and linter
npm run lint

# Desktop app (Tauri): dev window, or a packaged build
npm run tauri dev
npm run tauri build

# Build the syntax-engine CLI (npm bin, dist/cli.cjs)
npm run build:cli
```

---

## 🎯 What it is for

SyntaxEngine was built for **designing programming languages and IDE features**. A parser you can inspect, query, edit incrementally and recover errors from is the foundation for both: language design needs quick iterations over a grammar plus a real implementation to try, and IDE features need exactly what the engine provides - a lossless CST, a red-green tree that survives edits, structured error nodes with precise squiggle ranges, a query engine for syntax highlighting and structural search, and visitors/rewriters for refactorings and code actions.

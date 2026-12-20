# SyntaxEngine Workbench (Experimental)

A developer environment and debugger for designing **scannerless, error-resilient grammar/language parsers**, using a code-first, fluent TypeScript API.

The **SyntaxEngine Workbench** empowers language and tool creators to rapidly prototype, visualize, and debug complex context-free grammars — You write a grammar in TypeScript, The workbench shows you what your parser does with real input: the tree it builds, the errors it finds, and how long it takes.

You can also export one grammar as an optimized parser for **ten languages**: C#, Java, C++, Go, TypeScript, JavaScript, Python 3, Dart, Rust and Swift. Each generated runtime is a verified 1:1 port of the C# reference runtime.

The project is still in development.

New here? Start with the grammar authoring section below, then run the workbench with `npm run dev`. The technical details explain how the engine works - you do not need them to use it.

---

## ⚙️ Technical Features

This section explains how the engine works. Each part starts with a plain sentence, so you can read just the first line of each and skip the rest.

### Scannerless, single-phase parsing

Most compilers parse in two passes: first a lexer splits the text into tokens, then the parser works on those tokens. SyntaxEngine skips the lexer. It parses the **raw character stream directly**: every rule is a character-level literal, a regular expression, or a fluent chain of other rules. There is no hidden lexer, and no second grammar to keep in sync.

### Red-green trees (inspired by Roslyn)

The syntax tree has two layers, a design popularized by Roslyn (the C# compiler):

- **Green nodes** are immutable and store structure only (`GreenNode`): type, value, width, children. Identical subtrees are stored once in a shared cache (**hash-consing**), so they share memory. An edit never mutates a green node: only the changed path gets new nodes.
- **Red nodes** (`RedNode`) are lightweight wrappers around a green node. They add a parent pointer and an absolute offset. They are created lazily, only for the parts of the tree you actually visit, and children are resolved on demand. Grammar labels become typed fields (`As("key")`).

Why this matters: positions of the source text buffer lives only on red nodes, so after an edit, no offsets need shifting in the green tree. Untouched subtrees are reused by identity (pointer equality), and comparing two trees means comparing green references. This is the same reason Roslyn's IDE can reparse a keystroke in a million-line document.

### Regex terminals compiled to DFAs

Each regex rule is compiled **at code generation time**: first into an NFA (Non-Deterministic Finite Automaton), then into a **minimized DFA (Deterministic Finite Automaton)**. The DFA is emitted as a state-machine `switch` (one method per distinct pattern, shared across rules). At runtime there is no regex engine on the hot path - just table-driven character comparisons. Matching is longest-match, with first-accept handling for lazy quantifiers; very large transitions are emitted guarded by the complement of their ranges.

### The DFA cache

Backtracking and speculative parsing try the same regex terminal at the same offset over and over. To avoid repeated work, every match result is cached during a parse in `ParserContext.DfaCache`, keyed by `(offset, dfa id)` packed into a single `long`. A retry becomes a dictionary hit instead of re-running the state machine. The cache lives for one parse only (so it never goes stale across edits), and you can disable it with `ParserOptions.EnableDfaCache`.

### Keyword trie and first-set dispatch

Before trying the alternatives of a choice or a loop, the parser consults a **keyword trie**. It is built from the literal prefixes each alternative must start with (plus first-set character ranges). Alternatives that cannot match at the current offset are skipped entirely, so a long keyword-led choice becomes a single trie walk.

Dispatch has no side effects. It only runs when recovery is armed, and only in a way that cannot change the furthest-failure bookkeeping - a skipped alternative must never change which error is reported.

### The green-node cache

Separately from the DFA cache, green nodes are **hash-consed** in a shared cache keyed by `(type, structure, width, value)`: structurally identical subtrees share one instance. This is what enables incremental parsing by identity - after an edit, an unchanged subtree is the *same object*, so the new tree reuses it by pointer equality. The cache survives reparses.



### Built-in error recovery

When a rule fails, the parser does not crash. Instead it:

1. collects **synchronization candidates** from the static next siblings of the failed rule, from enclosing loop rules, and from the active rule stack;
2. scans forward to the first offset where one of those candidates parses successfully;
3. inserts an **error node** with the skipped text, and records the recovered error (offset, recovered offset, expected rules);
4. continues parsing from the recovered position.

Error messages are canonical: they come from the grammar's expected-rule descriptions, refined by static next siblings - never from accumulated exploration state. The same broken input always reports the same message. The result is a valid tree with structured error nodes even for badly broken input, which is exactly what an IDE needs.

### Packrat memoization

Every rule result is memoized by `(rule id, offset)` in a **spatial index** (`SpatialCSTIndex`): successes, failures, recovered errors and dependency limits. The same rule is never parsed twice at the same offset, which bounds the cost of backtracking. Because the index is organized by offset, an edit invalidates exactly the entries whose span it touched. Queued edits are translated lazily on lookup and compacted from time to time, instead of rebuilding the whole memo on every keystroke.

### Convergence incremental parsing

After an edit, the parser finds the **smallest element containing the change** and re-parses only that element, at its start offset, against a transactional view of the memo:

- If the re-parse succeeds and ends exactly where the old node ended (plus the edit delta), the new green node is **spliced into the old tree**. The rest of the document is reused untouched.
- If not, it falls back to a full parse, and the failed attempt is discarded safely.

Incremental mode is chosen per parser (`None`, `PackratMemo`, `Convergence`, `Both`), and batched edits (several keystrokes at once) are supported. A fuzz harness enforces the invariants: after random edit scripts, the incremental tree must equal a fresh parse.

### CST query engine

The generated runtime (and the TS engine) includes a query engine over the red tree, using a tree-sitter-style S-expression language: node patterns `(TagEntry)`, captures `@name`, descendant `..`, alternation `[(PassBlock) (TagsBlock)]`, quantifiers `* + ?`, field patterns `key: (Identifier)`, wildcards `_`, literals `"Tags"`, and predicates `(#eq? @x "text")`, `(#not-eq? ...)`, `(#match? @x "regex")`.

It is built for speed. Results are cached per green node, keyed by query text plus grammar version (so a fresh `CSTQuery` per render is cheap, subsequent query execution are even more cheap and untouched subtrees are never walked again). Matches are stored relative to the node, so any red-tree instance with the same green tree reuses them. Candidate traversal is lazy, and backtracking truncates one capture stack instead of copying arrays.

### Multi-target code generation

The grammar is analyzed once (`GrammarAnalysis`, `DfaRegistry` in `codegen-core.ts`), then each target emitter formats the result into its own language (one of C#, Java, C++, Go, TS, JS, Python, Dart, Rust and Swift). The C# runtime/emitter pair is the reference; every other target is a 1:1 port of it. `tests/gen_all_targets.ts --compile` generates all targets, compiles them, and requires every `--dump` output to match C#.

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
| **Output languages** | 10 targets from one grammar (C#, Java, C++, Go, TS, JS, Python, Dart, Rust, Swift) | Generated C parser with bindings | 9 official targets (C#, Java, C++, Go, TS, JS, Python, Dart, Swift)|

Short version: **ANTLR** is the mature general-purpose parser generator with excellent tooling. But it works on tokens, reparses every keystroke from scratch, and produces a parse tree that you usually consume as an AST. **tree-sitter** is optimized for fast, incremental highlighting in editors. But its grammar and runtime are C-centric with a separate lexer, and its trees are read-only. **SyntaxEngine** aims at the combination: scannerless parsing over characters, editor-grade incremental parsing on a red-green tree (subtree reuse by identity like tree-sitter, plus memoized `(rule, offset)` results and single-element splicing), real error recovery, trees you can walk and modify, a fast S-expression query engine, and one grammar that emits native parsers for many languages.

---

## 🧠 Built with SubQ Savant's long-context model analysis

The project - the reference engine, the workbench, the CLI, the docs, the conformance harnesses and the ten-language runtime matrix - was built with **SubQ Savant's long-context analysis**.

The scale is what matters. Porting one target means reading the complete reference pair - [csharp-core.txt](../src/lib/csharp-core.txt) (~3,100 lines, 130 KB) and [codegen-cs.ts](../src/lib/codegen-cs.ts) (~2,300 lines, 105 KB) - plus the generated output (the shader parser alone is ~30,000 lines, over 1.5 MB per target), while staying consistent with every target ported before it. That is almost two megabytes of code that must be held at once to produce one faithful port. A long-context model can read all of it in a single pass, instead of relying on a lossy summary of the reference. That is what keeps every target behaviorally identical, rather than approximately similar.

---

## 🛠️ Workbench Modules

The workbench has two tailored workflows, for development, visualization and validation:

### 1. Grammar Designer View
The main environment for writing and mapping syntax element logic:
*   **Live Fluent Rule Editor**: an embedded code editor with syntax highlighting, bracket matching and reactive compiling. As you change your fluent chains, the engine rebuilds.
*   **Visual Rule Inspector**: animated rule detail panels, visual dependency lists, and cross-rule references (`referencedBy` and `references`).

### 2. Interactive Parser Playground
A live feedback loop for pasting and checking real source files:
*   **Code Input Console**: drag and drop, or select sample source files.
*   **Diagnostics Panel**: real-time parse statistics (byte length parsed, AST nodes generated, compilation timings, and detailed error traces).
*   **Concrete Syntax Tree (CST) Canvas**: a fast interactive node explorer powered by `react-zoom-pan-pinch`.
    *   **Zoom & Pan Controls**: glide, drag and scale through large structures.
    *   **Node Highlighting**: select any parsed tree element to see its exact source span highlighted.
    *   **Compact Mode**: collapse leaf nodes to see complex hierarchical boundaries.
*   **Abstract Syntax Tree (AST) Explorer**: shows the final AST hierarchy. `.Hide()` instructions drop token layout details (such as whitespace and comments) for a cleaner view.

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

### Releasing a desktop version

Desktop releases are built by GitHub Actions ([release.yml](../.github/workflows/release.yml)). Pushing a version tag builds the Windows, macOS (Apple Silicon and Intel) and Linux installers, then publishes them as a GitHub release:

```bash
# 1. Bump the version in package.json, src-tauri/tauri.conf.json and src-tauri/Cargo.toml
# 2. Commit the bump, then tag and push it
git tag v0.1.0
git push origin v0.1.0
```

You can also start the workflow manually from the Actions tab. The installers are also built locally by `npm run tauri build` (output in `src-tauri/target/release/bundle/`).

---

## 🎯 What it is for

SyntaxEngine was built for **designing programming languages and IDE features**.

A parser that you can inspect, query, edit incrementally and recover errors from is the foundation for both:

- **Language design** needs fast iterations over a grammar, plus a real implementation to try.
- **IDE features** need exactly what the engine provides: a lossless CST, a red-green tree that survives edits, structured error nodes with precise squiggle ranges, a query engine for highlighting and structural search, and visitors/rewriters for refactorings and code actions.

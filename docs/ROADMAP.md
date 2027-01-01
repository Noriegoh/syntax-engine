# Syntax Engine Roadmap

Grammar-first parser workbench: a TypeScript reference engine plus
generated runtimes for other languages. This roadmap is ordered by
dependency, not by preference - correctness gates performance, and
conformance gates new targets.

## Ordering rationale

- **Correctness before performance.** Optimizing a target that does not
  compile or does not match the reference parse just hides bugs.
- **One conformance harness before many targets.** Every new codegen target
  needs the same "same grammar, same input, same tree" test.
- **Parallel tracks.** Workbench UI work is independent of engine/runtime
  work and can proceed at any time.

## Phase 0 - Make the C# target real (highest priority)

- [x] Fix generated C# compilation - all 8 blocker groups below are resolved;
      the generated project builds with 0 errors / 0 warnings.
- [x] Add a real compile check for generated C# (now in
      `tests/gen_all_targets.ts --compile`):
      after generating, it builds the `conformance` project (which compiles
      `generated.cs`) and fails if the build fails.
- [x] Build a cross-language conformance harness: `tests/conformance/` (C# dump +
      self-check) driven by `tests/conformance_csharp.ts`
      (`npm run test:conformance`). It parses `tests/conformance/inputs/*.txt` with
      both engines and compares the final offset, error presence, recovered
      offsets and the terminal stream; the full normalized tree is compared
      strictly for clean parses. Message text is reported as info only (see
      "Recovery payload parity" in DESIGN-NOTES).
- [x] Fix known C#/TS tree divergence: a leading-trivia whitespace span was
      consumed (counted in the parent width) but not emitted as a child node in
      the C# tree. Fixed by folding the speculation wrapper's lead/trail trivia
      nodes into the returned node (zero-width trivia are skipped).
- [x] C# runtime conformance gaps found by the token-stream harness:
      - [x] `Category` block: fixed by continuing the element's remaining rules
        at the recovered offset instead of setting `panicked` and skipping them.
      - [x] Invalid-token input (`Blend SrcAlpha Nope`): fixed by keying element
        cases in their own id space inside `ParseRule`. Element ids and rule ids
        are independent counters and collided, so a `}` EndScope rule could
        dispatch to an unrelated element parser and could never serve as a sync
        point.
      - Inputs a, b and c now produce token streams identical to the TS engine.
- [x] Add C# runtime tests (incremental edits, error recovery, memo modes):
      the conformance program's `--selfcheck` runs a deterministic edit script
      over valid, invalid-token and unbalanced inputs in every memo mode
      (`None`, `PackratMemo`, `Convergence`, `Both` - now ported to the C#
      `IncrementalParser`) and requires each incremental result to equal a
      fresh parse (tree, offset, recovered errors and messages).
      Known allowances, both from the documented C# recovery-resume
      approximation: C# may recover twice at one offset, and the error-node
      tree may differ on error inputs.

## Phase 1 - Engine correctness and robustness

- [x] Automate the incremental invariant: after random edits, incremental
      results must equal a fresh parse (shape, offsets, error text).
      `fuzz_incremental.ts` (`npm run test:fuzz`) checks all three memo modes.
- [x] Fuzz harness over the default grammar (random edit scripts).
- [x] Error-recovery payload parity: resolved by decision.
      Measured on the default shader grammar with `Blend SrcAlpha Nope`:
      both sides agree on the error offset (296), the recovered offset (300)
      and the `got 'Nope'` token. The payload shape is now canonical on both
      sides (static derivation only, trivia excluded - TS was updated to
      filter trivia like the generated C# next-sibling table).
      Deliberate remaining difference: TS recovers inside `BlendFactor` (the
      deepest element, 54 expected entries) while C# recovers in `BlendArgs`
      (10 entries). Cause: TS propagates a `forceRecover` flag into child
      elements once any ancestor committed, while C# passes only the current
      element's `hasCommitted`. Aligning C# would touch every generated rule
      block and the choice/loop resets with no C# parity harness to guard it,
      so it stays documented (see DESIGN-NOTES.md "Recovery payload parity").
- [ ] Document invariants as they are discovered (see `AGENTS.md`).
      Ongoing - every engine change in this project adds its invariant there.

## Phase 2 - Performance

Two independent tracks. C# optimization only starts once Phase 0/1 give it
tests to guard regressions.

### Workbench UI performance (active)

- [x] Reduce re-renders:
      - CodeMirror extension packages are now identity-stable
        (`useRichEditor.getRichExtensions`, `TestCodeMirror.customExtensions`)
        so the editors stop reconfiguring on every keystroke and hover;
        callbacks read the latest props through refs.
      - The test-input parse effect only runs while the playground tab is
        visible (grammar edits on the designer tab no longer re-parse it).
      - The JSON CST view is memoized instead of rebuilt on every panel render.
- [x] Limit CST tree rendering: `collectVisiblePaths` caps the visual tree at
      1200 nodes by default, with "Show 2× more" / "Show all" controls.
- [ ] Profile the playground on large grammars and documents with a React
      profiler and record baseline numbers.
- [ ] Code-split the production bundle (currently one ~2 MB chunk / ~573 KB
      gzip): lazy-load heavy tabs and modals (C# export, query, scopes,
      investigator, performance) and split vendor chunks.

Before moving to multi-target codegen, the C# codegen knowledge (architecture,
invariants, bug log, perf history) is captured in `CODEGEN-GUIDE.md`.

### C# runtime performance

- [x] Benchmark suite (parse, incremental edit, error-heavy input):
      `tests/benchmarks/csharp` (`dotnet run -c Release --project tests/benchmarks/csharp`).
- [x] Profile hot paths with `dotnet-trace` (installed as a global tool;
      `dotnet-trace report <trace> topN` on a `dotnet-sampled-thread-time`
      collection).
- [x] First optimization pass: thread-local green node cache (was a global
      lock - 31% of samples), nullable `ParseResult.RecoveredErrors` (no eager
      list per element parse), lazily built recovery payloads, list-based
      dedupe instead of a per-call HashSet. Full parse ~35-50% faster,
      incremental edits ~50-60% faster, allocations down ~35%.
- [x] Revisit `ApplyEdit` (full memo shift per edit): an in-place
      remove/reinsert variant measured slower and was reverted; lazy offset
      translation needs a two-space index with an interval index to pay off.
      See DESIGN-NOTES.md ("ApplyEdit strategy").
- [x] ParserOptions feature toggles on `ParserContext`: `EnableRecovery`,
      `PopulateExpectedRules`, `EnableDfaCache` (all default true). Verified:
      disabling recovery makes broken input fail instead of recovering;
      disabling the payload leaves `ExpectedRules` null; disabling the DFA
      cache yields identical trees.
- [x] Pre-size loop result lists (DFA cache pre-sizing showed no measurable
      gain and was reverted).
- [x] Sync the recovery-speed fixes from the TS engine to every target
      (`syntax-element.ts` commit `55655a0`): every runtime template now shares
      one recovery memo per parse instead of rebuilding it per attempt
      (C# `55000c2`, then Java, C++, Go, TS/JS, Python, Dart, Rust, Swift).
      Verified: all 10 targets compile and their dumps match C#.
      The first-set pruning part is still open - it needs first-set data
      emitted into the generated runtimes.

## Phase 3 - CLI tooling

- [x] `syntax-engine` CLI: validate a grammar file.
- [x] Generate for a target (`--target cs`, later others).
- [x] Parse a file and print the CST/AST or diagnostics.
- [x] Self-check: diff incremental vs fresh parse for a file (covered by
      `tests/fuzz_incremental.ts` and the per-target conformance self-checks,
      not exposed as a CLI command).
- [x] Package as an npm `bin`.

## Phase 4 - Multi-target codegen

Target languages (planned): **C++, C#, Dart, Go, Java, JavaScript, PHP,
Python 3, Swift, TypeScript and Rust.**

- [x] First generated target: C# (runtime in `src/lib/csharp-core.txt`,
      emitter in `src/lib/codegen-cs.ts`, harness in `tests/conformance/csharp/`).
- [ ] Extract shared codegen layers (grammar model -> target emitters);
      avoid duplicating structure between targets.
- [x] Recreate the TypeScript codegen from scratch on the shared layers
      (`ts-core.txt` + `codegen-ts.ts`, harness in `tests/conformance/ts/`).
- [x] Add further targets from the list above: Java, C++, Go, Python 3, Dart,
      Rust, Swift and JavaScript (transpiled from the TypeScript output) are
      generated and verified against C# by
      `tests/gen_all_targets.ts --compile`. PHP was dropped (not relevant for
      this project).
- [x] Each target ships with a compile check and the conformance harness
      (`tests/conformance/<target>/`, inputs shared in `tests/conformance/inputs/`).
- [ ] Benchmarks and CST query tests for every target: today only C# has
      benchmarks and query parity, so each generated target should get both
      (query drivers in its conformance folder, a benchmark project mirroring
      `tests/benchmarks/csharp`).

## Phase 5 - DSL / SyntaxElement exploration

Idea backlog (not committed):

- [x] Richer field APIs (TS `RedNode`): `children`, `childAt`, `findChild`,
      `findChildren`, `fields`, `getField`, `findAncestor`, `ancestors`,
      `descendants`.
      Field labels are never restricted: `_fields` is the source of truth and
      every label is reachable as `node.fields['label']` (direct properties
      such as `node.text` are convenience only, and reserved labels are
      centralized in `RedNode.RESERVED_FIELD_NAMES` and reported by a
      diagnostic).
      (C# red nodes have no `_fields` map - fields are typed properties - so
      there is nothing to mirror.)
- [x] Enum mapping diagnostics and shared derivation:
      `collectEnumMembers` (codegen-core) is the single source of truth for
      how targets derive enum members from choice alternatives; the C# emitter
      and diagnostics both use it. Diagnostics reports members that sanitize
      to nothing, equal the enum's own name (invalid C#: CS0542), or collapse
      several alternatives into one member - only for elements that actually
      emit an enum (`MapToEnum` with a name). The generator no longer adds a
      `None` sentinel: a grammar that wants it declares it, and the `Kind`
      helper falls back to `default`. (Scope APIs were removed with the scope
      pipeline.)
- [x] More expressive assertions / lookahead / negative matching (messages
      and validation; capturing lookahead is out of scope, see below):
      - `Not`/`Assert` failure messages now name the pattern(s), in both the
        TS engine and the generated C# (`Forbidden pattern matched: <desc>`,
        `Assertion failed: expected <desc>`).
      - New diagnostic for degenerate lookaheads: `Not(x)`/`Assert(x)` where
        `x` can match empty input (the Not can never succeed, the Assert
        verifies nothing).
- [x] CST query engine rework: the match cache is keyed by query text and
      grammar version (a new `CSTQuery` instance no longer re-walks the tree)
      and is populated for every visited node, so subtrees untouched by an
      edit are reused; candidate traversal is lazy (no whole-subtree
      materialization per tested node); backtracking truncates one capture
      stack instead of copying arrays; field patterns use the public
      `RedNode` field API; node types match case/underscore-insensitively,
      and TS gained token-name matching (`Rule.tokenName` now survives
      `Token(...)` unwrapping). `npm run test:query` covers TS behavior and
      `npm run test:conformance` compares query results across TS and C#.
- [x] C# query fixes found by the parity harness: `GetPreOrderCandidates`
      recursed forever (it re-added each node as its own child), and the
      child-pattern scan could match the parent node itself.
- [x] External matcher / semantic-predicate rule (`ExternalScanner` interface +
      `.External(scanner, tokenName?)` builder method): shared by both the PEG
      and GLR engines with optional `cloneState()` snapshots for backtracking
      and parallel GLR branches (indentation, heredocs, raw strings).
- [ ] Left recursion in the PEG engine (Warth et al. memo-seeding): seed
      `(rule, offset)` with failure and grow the match iteratively so flat
      left-recursive rules (`Expr = Expr '+' Expr | Num`) work on PEG as well
      as GLR, carefully keeping incremental memo shifting, `dependencyLimit`,
      and error recovery consistent.
- [ ] Capturing lookahead (e.g. `Peek` that fills an AST field without
      consuming): blocked by the tree invariant - fields are derived from
      children, and a captured node with width would make a parent's width
      smaller than the sum of its children. Needs a field side-channel keyed
      by rule id, not a tree node.
- [x] Custom error messages per element (`WithError`), wired into TS errors
      and the generated C# recovery messages. Per-element recovery hints were
      dropped: `RecoverWith` was never consumed by the recovery scan, which
      derives sync points from static follow rules instead.
- [x] Incremental observation hooks: `IncrementalParser.lastStats`
      (`IncrementalParseStats`: converged, fallbackReason, candidate,
      discardedNodes, cache hits/misses, memo size, duration) and an optional
      `ParserOptions.onParseEvent` callback emitting `first-parse`,
      `invalidated`, `converged` and `fallback` events. Observer exceptions are
      swallowed. TS-only: this is observability, not parsing semantics, and
      the C# side has no consumer yet.
- [x] Cooperative cancellation in the C# runtime:
      `IncrementalParser.CancellationToken` (defaulted into every
      `ParserContext`), checked at every element entry. A cancelled parse
      throws `OperationCanceledException` and leaves the parser consistent -
      the next parse equals a fresh one (verified in the self-check). The TS
      engine has no token: a synchronous main-thread parse cannot observe a
      flag mid-parse, so it would be dead code until parsing moves to a worker.
- [ ] Fine-grained invalidation hints (client-declared invalidation) - needs
      an interval index to pay off (DESIGN-NOTES "ApplyEdit strategy").
- [x] Grammar diagnostics expansion (first pass):
      - dead elements: defined but unreachable from the root
        (`SyntaxElement.allInstances` minus the reachability walk)
      - loop bodies that can match empty input: a `ZeroOrMore`/`OneOrMore`
        iteration that consumes nothing, so the loop stops after the empty
        match (found a real case in the default grammar:
        `CategoryBlock.OneOrMore(renderState)` where `renderState` is
        `ZeroOrMore`)
      - duplicate choice alternatives were already covered by the existing
        check (verified, not re-implemented)
- [x] Ambiguity reporting beyond duplicates: choice alternatives are compared
      by the patterns they can start with (existing `getStartingPatterns`).
      A provably shadowed alternative (its starts are covered by an earlier
      one) is a warning; partial overlaps involving a concrete literal are
      info. Regex-only overlaps are skipped as expected PEG noise, and
      repeated pattern pairs are reported once. Real findings on the default
      grammar: `/Int/i` after `/Integer/i`, `/2D/i` after `/2DArray/i`, etc.

## Phase 5 - GLR parser engine (experiment: `experiment/parser-algorithm`)

The GLR prototype (LALR(1) tables generated from the fluent DSL, generalized
parsing with error recovery) is being evaluated against the PEG engine. The
current state is a workbench option in the playground (Parser: PEG | GLR).
The remaining work is to make it a first-class engine everywhere:

- [x] Lower trivia as scanner behavior, enforce `Required()` in separated
      lists, and support `Not()` / `Assert()` as zero-width path predicates.
- [x] Terminal match caching, longest-match tie forking, `ProtoNode` ->
      `GreenNode`/`RedNode` bridge, `IncrementalLrParser` wrapper, and
      `serializeLrTable` export.
- [ ] Tree-sitter-level GLR architecture (before codegen):
      - [x] Structural/persistent GSS stack + O(1) state-stack hash merging
            (replace full `states`/`nodes` array clones and `states.join(',')`),
            plus per-state terminal-list caching and trailing-trivia caching.
      - [x] Precedence & associativity (`.Prec(level, assoc)` / `.Left()` /
            `.Right()` / `.NonAssoc()`) with static conflict resolution and
            action-list pruning in `buildLrTable()` (ignored by PEG).
      - [x] True incremental subtree reuse (match entry LR state across edits,
            re-parse only the dirty window via `buildLrReuseIndex` +
            `IncrementalLrParser`).
      - [x] Per-state first-char lexer dispatch table (`LrStateLexer`, lazily
            built once per state to skip non-matching literals/keywords in O(1)).
      - [x] Cost-bounded error recovery (rank skip/insert/unwind/error-node
            costs across surviving branches, prune candidates beyond cost slack,
            and keep lowest-cost branches on merges).
      - [x] External scanner hook (`ExternalScanner` + `.External()`) shared
            by both PEG and GLR with per-branch state snapshots.
      - [x] Compact packed integer tables (`PackedLrTable`, CSR `Int32Array`
            action/goto/production tables with binary-search lookups).
- [ ] Fully incorporate the GLR engine into the TS engine
      (`src/lib/lr-parser.ts` becomes part of the engine surface: public
      entry point, incremental parsing, and tree/API parity with the PEG red
      tree).
- [ ] Port the GLR engine to the 10 codegen targets (C#, Java, C++, Go,
      TypeScript, JavaScript, Python, Dart, Rust, Swift): emit the LALR
      tables from `codegen-core` and a small table-driven runtime per target,
      with the same cross-target dump parity gate as the PEG runtimes.
      - [x] C# (`csharp-core.txt` split into shared + `csharp-peg-core.txt`;
            `csharp-glr-core.txt` + `codegen-glr-cs.ts` verified 194/194 lines
            byte-for-byte against TS `parseLr()` on `valid_shader.txt`).
      - [ ] Remaining targets: Java, C++, Go, TypeScript, JavaScript, Python,
            Dart, Rust, Swift.
- [ ] Decide the default engine per surface (workbench, CLI, generated
      parsers) once both are at parity, or keep both selectable.

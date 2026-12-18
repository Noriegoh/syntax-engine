# Codegen guide: targets and porting notes

Durable summary of how the codegen targets are built, which bugs they hit,
and what was measured. Written before adding more targets so the knowledge
survives context loss. Pairs with `AGENTS.md` (engine invariants) and
`DESIGN-NOTES.md` (decisions and alternatives).

## Targets

`csharp-core.txt` + `codegen-cs.ts` are the reference target; every other
target is a 1:1 port of them (semantic 1:1 for Rust, which has no GC or
inheritance), verified by `tests/gen_all_targets.ts --compile`, which
generates every target and compares each `--dump` output against C#.

| Target | Runtime template | Emitter | Driver |
| --- | --- | --- | --- |
| C# (reference) | `csharp-core.txt` | `codegen-cs.ts` | `tests/conformance/csharp/` |
| Java | `java-core.txt` | `codegen-java.ts` | `tests/conformance/java/` |
| C++ | `cpp-core.txt` | `codegen-cpp.ts` | `tests/conformance/cpp/` |
| Go | `go-core.txt` | `codegen-go.ts` | `tests/conformance/go/` |
| TypeScript | `ts-core.txt` | `codegen-ts.ts` | `tests/conformance/ts/` |
| Python 3 | `python-core.txt` | `codegen-python.ts` | `tests/conformance/python/` |
| Dart | `dart-core.txt` | `codegen-dart.ts` | `tests/conformance/dart/` |
| Rust | `rust-core.txt` | `codegen-rust.ts` | `tests/conformance/rust/` |
| Swift | `swift-core.txt` | `codegen-swift.ts` | `tests/conformance/swift/` |
| JavaScript | (transpiled from TS) | `codegen-js.ts` | `tests/conformance/js/` |

JavaScript is produced by transpiling the TypeScript output per module
(`codegen-js.ts` uses the TypeScript compiler's `transpileModule`), so there is
one emitter, not two. The TS emitter must stay `isolatedModules`-safe: ESM
imports with explicit `.js` extensions, no const enums, namespaces or
decorators. `codegen-js.ts` is tooling-only (it imports the TypeScript
compiler); the workbench never imports it.


## File map

| File | Role |
| --- | --- |
| `src/lib/codegen-core.ts` | Target-neutral codegen: element collection, `ICodeGenerator`/`BaseCodeGenerator`, NFA construction, DFA minimization, DFA transition compilation, regex ids, `sanitize`/`escapeString`. |
| `src/lib/codegen-cs.ts` | C# emitter (~2.2k lines): DFA methods, strongly-typed node classes, `CSharpCodeGenerator`, `generateFullCSharp`, `generateModularCSharp`, the `ParseRule` switch, `RuleExpectations` table, green cache, options. |
| `src/lib/csharp-core.txt` | Hand-written C# runtime template (~2.2k lines), imported as raw text and spliced into the output: `GreenNode` + cache, `SpatialCSTIndex`, `ParserContext`/`ParserOptions`, `IncrementalParser` (with the convergence check), `CSTQuery`, `RedNode`, `ParserExtensions` (speculation helpers, `MatchLiteral`, trivia). |
| `tests/gen_all_targets.ts` | Generates every target and prints hashes; with `--compile` it builds each target and compares its `--dump` output against C#. This is the cross-target gate. |
| `generated.cs` | Build artifact (git-ignored, kept locally). Never hand-edit or commit manual changes. |
| `tests/conformance/csharp/` | C# side of the conformance harness: `Program.cs` (`--dump <file>` normalized parse JSON, `--selfcheck <dir>` incremental-vs-fresh across memo modes, `--query` for query parity, `--profile`/`--bench` for timing). Inputs are shared under `tests/conformance/inputs/`; one folder per target. |
| `tests/conformance_csharp.ts` | Node driver (`npm run test:conformance`): builds the C# project, compares TS vs C# per input and for CST queries, then runs the C# self-check. |
| `tests/benchmarks/csharp/` | Runtime benchmarks (full parse, incremental edits, error-heavy input, option toggles). |

## Pipeline

```
SyntaxElement grammar
  -> collectElements(root)                  (codegen-core)
  -> per-element red/green node classes     (codegen-cs)
  -> per-element flattened parser methods   (codegen-cs)
  -> DFA methods from each RegExp           (codegen-core builds DFA, codegen-cs emits C#)
  -> ParseRule switch (rules + elements)    (codegen-cs)
  -> RuleExpectations table                (codegen-cs)
  -> spliced into csharp-core.txt template  (codegen-cs)
  -> generated.cs
```

The TS engine (`src/lib/syntax-element.ts` + `spatial-index.ts`) is the
reference. When its semantics change, `csharp-core.txt` and `codegen-cs.ts`
must be checked for the mirror of that change.

## Invariants the C# target must preserve

1. **Green node identity is content, not rule id.** The cache key excludes
   `ruleId`, so never dispatch on it. Match by the element type name
   (`TypeObject` in C#). See `AGENTS.md`.
2. **Element ids and rule ids share one space.** `ParseRule(int)` serves both
   the recovery scan (rule ids) and convergence/re-parse (element ids), and
   element parse functions memoize under the same id. `SyntaxElement` allocates
   element ids through the `nextRuleId` registry, so the spaces can never
   collide - never reintroduce a second counter or an offset base.
3. **Error text is canonical.** `error_node` text comes only from the failed
   rule plus its static next siblings, never from accumulated exploration
   state, and never contains absolute offsets. The C# mirror is the generated
   `RuleExpectations` table; wording changes must touch the TS runtime
   (`describeRulePatterns`) and the emitter together.
4. **DFA fallbacks are guarded.** Transitions covering >30k chars must be
   emitted with the complement of the state's ranges, not an unguarded
   `state = target`. `char` is 16-bit, so clamp ranges to the BMP.
5. **Quantifiers come from `regexp-tree`'s `kind`** (`*`, `+`, `?`, `Range`),
   not `value`.
6. **Lazy quantifiers need first-accept matching.** A DFA finds the longest
   match, but `/A[\s\S]*?B/` must stop at the first `B` (the TS engine uses a
   backtracking regex). `hasLazyQuantifier` detects `*?`/`+?`/`??`/`{n,m}?`
   from the regexp-tree AST and the emitted matcher then returns on the first
   accepting position. Without this, C# swallowed to the last terminator in
   multi-block documents (found by `large_shader.txt`: one CGPROGRAM token of
   30072 chars instead of 1033).
7. **Profiling is opt-in and lives in a wrapper.** Every `Parse<Element>` is
   split into a thin `Parse<Element>` wrapper and `Parse<Element>Core`; the
   wrapper only allocates a `ProfilerNode` when `ParserContext.Profile` is set
   (`--profile` in the conformance tool). The non-profile path pays one extra
   call per element parse.
8. **Consumed trivia must stay in the tree.** When a speculation wrapper
   consumes lead/trail trivia, fold those nodes into the returned node
   (zero-width trivia are skipped). Otherwise the parent width exceeds its
   children.
9. **Incremental result == fresh parse.** `fuzz_incremental.ts` compares tree
   shape, offsets and error text for every memo mode. The C# convergence check
   mirrors the TS one: deepest candidate only, and the candidate must fully
   contain the edited span. `tests/conformance/ --selfcheck` enforces the same
   invariant in C# for every memo mode.
10. **Cross-language: same terminals, same offsets.** `npm run test:conformance`
   requires identical terminal streams, final offsets and recovered offsets
   between TS and C#, and identical normalized trees for clean parses.
   Zero-width error markers and duplicate recovered entries are normalized
   away (C# recovery resume approximation, DESIGN-NOTES "Recovery resume").

## Bug log (root cause -> fix)

| Symptom | Root cause | Fix |
| --- | --- | --- |
| Generated C# had 643 unique compile errors in 16 groups | Usings emitted after namespace members; unqualified `Speculative*`/`MatchLiteral`; `SyntaxGreenNode` ctor; abstract `SyntaxRedNode` instantiated; `RedNode` vs `SyntaxRedNode`; `GetNodeType` pattern-matching the red node; `VisitDefault` referencing a grammar-specific type | Emitter and template fixes; the generated project now builds with 0 errors / 0 warnings |
| `Parse(parser, string)` crashed on first use | The string overload used a null `_lastText` | Initialize from the string document |
| `[^"\\]` matched `"` | >30k-char fallback transition was emitted unguarded, accepting any char | Guard with the complement set; clamp to the BMP |
| Every DFA accepted the empty string | NFA read `quantifier.value`; `regexp-tree` stores `{ kind: '+' }` | Map `kind` to `from`/`to`; concatenate required copies then optional stages |
| Invalid-token input diverged from TS (`}` dispatched to `ParseUsePass`) | Element ids and rule ids came from independent counters and collided in `ParseRule` and memo keys | Allocate element ids from the shared `nextRuleId` registry |
| `Category` block lost the rest of the element after recovery | `panicked = true` skipped the remaining rules | Continue at the recovered offset (`panicked = false`) |
| Parent width larger than its children after a speculative parse | Wrapper consumed lead/trail trivia but dropped their nodes | Fold trivia into the returned node, skipping zero-width |
| C# error messages differed from TS | No shared expectation data; grammar-specific names missing | `RuleExpectations` table, real element names, description-based refinement, `got` token, aligned fallback wording |
| Incremental tree diverged from fresh parse | Convergence patched by `ruleId` (shared node carried another rule's id) | Match by type name / `TypeObject`; containment check; deepest candidate only |

## Performance log

Measured on the shader grammar (`tests/benchmarks/csharp`). Numbers are
approximate and methodology-dependent.

- **Thread-local green node cache** (was one global cache behind a lock,
  31% of `dotnet-trace` samples): full parse ~35-50% faster, edits ~50-60%
  faster, allocations ~35% lower.
- **Lazy recovery data:** nullable `ParseResult.RecoveredErrors`, payload
  built only when recovery actually reports, list-based dedupe instead of a
  per-call `HashSet`.
- **Pre-sized loop result lists.**
- **`ParserOptions` toggles:** `EnableRecovery`, `PopulateExpectedRules`,
  `EnableDfaCache` (all default true). They are correctness/feature switches,
  not measured wins; toggles measured within noise on the benchmark.
- **Reverted:** in-place `ApplyEdit` (slower than rebuilding: 13.2 vs
  11.3 ms/edit), DFA cache pre-sizing (no gain), including `ruleId` in the
  green cache key (less sharing; the old fast path had been patching the
  wrong node).
- **CST query engine** (valid_shader, 8 queries, best-of-8):
  - Cache keyed by query text (plus token names) instead of the `CSTQuery`
    instance: a fresh query per render used to re-walk the tree. Warm runs
    went from ~420 ms to ~2.7 ms for 800 query runs (~150x).
  - Lazy candidate traversal (a wrapper-flattening cursor) instead of
    materializing each node's subtree: cold queries ~30% faster.
  - Capture stack mutated in place (backtracking truncates it), normalized
    name memoization, compiled predicate regexes cached, field reflection
    cached per pattern.
  - `RedNode.Children` returns a shared empty list for terminals.
- **`ParserContext.Options` points at a shared `ParserOptions.Default`**
  instead of allocating one per context (the parser assigns its own
  `Options` into the contexts it creates). No measurable parse-time win on
  its own; it removes a per-context allocation and makes the parser the
  single owner of the setting.
- **`ExpectedRule` is one readonly struct** shared by the static
  expectation table and the per-error payload (was two identical classes).
- **Benchmark methodology matters:** global warm-up plus best-of-10-rounds
  reporting. Tiered JIT and CPU frequency drift make averages
  non-comparable across scenarios. A measured "3x parse regression" from
  these changes disappeared with `DOTNET_TieredCompilation=0` (old 0.56-0.60
  vs new 0.54-0.55 ms), i.e. it was tier-up timing in the microbenchmark,
  not code cost. Compare with tiering off when a change looks suspiciously
  slow.
- **Sampled profile of large_shader.txt** (`dotnet-trace collect --profile
  dotnet-sampled-thread-time` around `--bench`; `dotnet-trace report topN`):
  - `SpatialCSTIndex.ApplyEdit` 24% inclusive (plus Array.Copy/Memmove under
    it): the per-edit memo rebuild dominates incremental edits at 30 KB.
    Pre-sizing the rebuilt dictionaries cut Both-mode allocations ~8%
    (16.0 -> 14.7 MB per 20 edits); time stayed within noise.
  - `ParserExtensions.TryRecover` ~2.4% exclusive even on valid input
    (speculative branches run the recovery scan).
  - `ParseRenderStateCore` 22% inclusive - a 16-way choice in a loop; the
    cost is spread over its alternatives, not in its own frame.
  - Trivia is ~11% (`ParseLeadingTrivaCore` 5.4%, `ParseTrailingTrivaCore` 6%).
  - `DestroyScout.Finalize` showed 18.8% - finalizer/loader work, not parse
    work; treat it as noise when reading topN reports.
- **`--bench` also reports allocated bytes** (deterministic, unlike time):
  full parse of large_shader.txt allocates ~2.4 MB; a Both-mode edit
  allocates ~0.7 MB (mostly the memo rebuild's shifted ParseResult/CSTNode
  copies).

## Porting checklist for a new target

1. Reuse `codegen-core.ts` for element collection and NFA/DFA construction;
   implement only the target emitter and runtime template.
2. Mirror the invariants above - especially node identity, id spaces,
   canonical error text, guarded DFA fallback, and quantifiers.
3. Ship a compile check for the generated source and a conformance harness
   that compares token streams/tree with the TS engine on the same grammar
   and inputs.
4. Add a benchmark project with global warm-up and best-of-rounds reporting.
5. Keep generated output a build artifact; never hand-edit it.
6. Update this guide, `AGENTS.md` and `DESIGN-NOTES.md` with new caveats.

## Profiler

The per-element profiler (`ParserContext.Profile` + `ProfilerNode`, consumed
by `--profile`) is a generation-time option, off by default:
`generateFullCSharp(root, ns, true)` / `generateModularJava(root, { includeProfiler: true })`.
When off, the `Parse<Element>` wrapper and the runtime profiler members are
not emitted at all (marker regions in the runtime templates), so the hot path
pays neither the call nor the branch. The conformance generation in
`tests/gen_all_targets.ts` enables it for C#, Java, Dart and Swift (so
`--profile`/`--bench` keep working there); the workbench export uses the
default.

## Verification commands

```powershell
npx tsc --noEmit                  # type check
npm run test:fuzz                # incremental == fresh parse (TS)
npm run test:query               # CST query engine (TS)
npm run test:conformance         # TS vs C# per input + query parity + C# self-check
npx tsx tests/gen_all_targets.ts --compile   # all targets: generate, compile, dump parity
dotnet run -c Release --project tests/benchmarks/csharp

# Parsing-time deep dive (after generating):
dotnet tests/conformance/csharp/bin/Release/net10.0/Conformance.dll --bench <file> [rounds]
dotnet tests/conformance/csharp/bin/Release/net10.0/Conformance.dll --profile <file> [top]
```

Benchmark caveat: tiered JIT makes microbenchmarks non-comparable run to run.
Re-run suspicious numbers with `$env:DOTNET_TieredCompilation = '0'`.

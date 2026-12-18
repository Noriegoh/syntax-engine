# Notes for editors and agents

Caveats to keep in mind when changing this codebase. Written for both human
editors and AI agents.

## Grammar engine (`src/lib`)

- **`GreenNode.ruleId` is not node identity.** `GreenNode.create` hash-conses
  nodes by content (type, width, value) and deliberately excludes `ruleId` from
  the cache key for sharing speed. A cached node therefore keeps the `ruleId`
  of whichever rule created it first, even when reused by another rule. Never
  match or dispatch on `greenNode.ruleId`; use `greenNode.type` (the element
  name) instead.
  - Real example: the convergence patch in `replaceInGreenTree`
    (`spatial-index.ts`) matched by `ruleId`, so a `LeadingTriva` candidate
    matched the `zeroOrMore` inside `TrailingTriva` (that child had inherited
    `LeadingTriva`'s ruleId from the cache). The patch produced a tree no full
    parse could produce - same offsets, different structure.
- **Inlining deep-clones rule values.** `cloneRuleValue` copies objects by
  their enumerable keys, so anything without enumerable state (RegExp!) must
  be preserved explicitly. A cloned `RegExp` became `{}`, so every regex in an
  inlined element silently stopped matching.
- **Zero-width nodes are ambiguous replacement targets.** `LeadingTriva` and
  `TrailingTriva` can both be zero-width at the same offset, so
  `findTreeCandidate` skips zero-width nodes and lets the enclosing element be
  re-parsed. Trivia candidates are skipped too: patching trivia can change a
  token boundary without re-checking it (removing the space in `ZWrite On`
  made `ZWriteOn` parse cleanly).
- **Convergence requires a complete previous parse.** `newOffset` is where the
  parse stopped; if it is less than the text length the tree has an
  untrustworthy tail and no suffix may be kept from it.
- **A failed parse remembers its failed tail.** The next edit drops the memo
  only when it starts at or before the failure offset - that edit can repair
  the tail. Clearing on every error would rescan the document per keystroke;
  never clearing it kept undoing a mistake broken.
- **Only the deepest convergence candidate is worth re-parsing.** Trying
  ancestor candidates re-parses the same failing region with the same failure;
  each attempt costs roughly a full parse (measured: 1,864 re-parses / 711ms
  for one edit before this was fixed).
- **Batched edit offsets are in sequence coordinates.** The workbench queues
  keystrokes until the debounce fires and sends them together; each offset is
  relative to the document after the preceding edits. Map them back to the
  previous text's coordinates before selecting a convergence candidate (or
  every check after the first edit compares against the wrong span and the
  batch falls back to a full parse). Candidate selection is tree-based for
  every memo mode; the memo's `lastDiscardedNodes` only holds the last edit's
  discards. The C# `IncrementalParser` exposes the same batch overload
  (`Parse(parser, newText, IReadOnlyList<TextEdit>)`); the single-edit overload
  delegates to it. `ApplyEdit` only queues edits: the next `Parse(parser)`
  consumes the queue through the convergence path, and mixing it with the
  explicit-edit overloads throws.
- **A failed convergence candidate must not poison the memo.** The TS engine
  re-parses candidates through `TransactionalMemo` and commits only on success
  (a memo key is `(ruleId, offset)` with no context, so a context-dependent
  partial result would be reused by the fallback). The C# runtime has no
  transactional memo, so it parses the candidate into a throwaway
  `SpatialCSTIndex` instead. Observed before the fix: a candidate parse cached
  a truncated root result that made the fallback full parse stop early.
- **Text embedded in error messages is a memo dependency.** The
  `got '<snippet>'` part of a recovery message reads the document, so the
  result's `dependencyLimit` must cover the end of that snippet
  (`unexpectedTokenDependencyEnd`). Otherwise a memoized error survives an
  edit inside the snippet and keeps quoting stale text, and the incremental
  tree no longer matches a fresh parse. `csharp-core.txt` mirrors this in
  `TryRecover` by folding the snippet end into `localMaxOffset`.
- **Incremental results must match a fresh parse.** After an edit, compare the
  incremental tree against a full parse (`IncrementalMode.None`): shape,
  offsets and `error_node` text must be identical. `fuzz_incremental.ts`
  enforces this for every memo mode. Error text is canonical precisely so it
  can match (see the next bullet); if a case disagrees, fix the message
  derivation rather than relaxing the comparison.
- **Error messages embedded in the tree must be canonical.** `error_node` text
  is built only from the failed rule's own patterns and its static next
  siblings - never from accumulated exploration state, and never with absolute
  offsets (shared nodes are shifted across edits but their text cannot be).
  The generated C# mirrors this through the `RuleExpectations` table emitted in
  `codegen-cs.ts`; when changing message wording or expected-rule
  descriptions, update the TS runtime and the C# emitter together.

- **Cancellation must leave the parser consistent.** A cancelled C# parse
  throws `OperationCanceledException` from an element entry check. The memo
  is already in the new text's coordinates (queued edits are committed on
  fallback), so the catch records `_lastText = newText`, drops `_lastResult`
  and marks the parse failed; the next edit evicts tainted entries and the
  next parse must equal a fresh one (asserted by the self-check). There is no
  cancellation in the TS engine: a synchronous main-thread parse cannot
  observe a flag set by anything else, so a token there would be dead code
  until parsing runs in a worker.
- **Recovery payloads are canonical and trivia-free.** `expectedRules` is
  derived from the failed rule plus static follow rules - never from
  accumulated exploration state - and excludes leading/trailing trivia. The
  TS and C# payloads intentionally differ in breadth (see DESIGN-NOTES.md
  "Recovery payload parity"); offsets and recovered offsets are the parity
  invariant, not the entry count.
- **First-set dispatch must stay conservative.** Before trying a choice or
  loop alternative the TS engine checks whether it can start at the offset
  (`computeFirstInfo` / `canStartPattern`): literal char ranges, exact
  anchored regex tests via `matchRegex`, and the default leading trivia's own
  first set. Unknown starts (recursion, custom trivia) and nullable patterns
  are always attempted. The runtime test must stay side-effect free - an
  early trivia *parse* warmed the memo and changed recovery bookkeeping
  (maxOffset only updates on memo misses), which broke TS/C# parity on error
  inputs. The C# target does not filter yet (alternatives are inlined code,
  so it needs emitted guards).
- **Keyword dispatch is only safe where a failure cannot recover.** The
  keyword trie (`keywordCandidates`, mirrored by the generated C#
  `KeywordCandidates` + `KeywordTrieNode`) narrows a sweep to alternatives
  whose literal prefix extends the text, but skipped attempts no longer
  advance the furthest-failure offset that recovery uses to position itself.
  It is gated on `ctx.recoveryArmed`: for choices that means `hasCommitted ||
  forceRecover || root`, for loops only `forceRecover || root` (a loop
  swallows its failure). Ignoring the gate changed recovered offsets on
  broken inputs and broke TS/C# parity. The trie may only skip when an
  alternative's start is fully literal (regex-led and nullable alternatives
  stay always-attempt), and candidates are every alternative on the trie
  path - a shorter literal that is a prefix of the input can still match.
  The C# mirror emits the trie as static data per rule and guards each
  inlined alternative with a bit mask; the whitespace probe is shared.

- **CST query matches are cached per green node.** The key is query text plus
  `SyntaxElement.grammarVersion`: green nodes are hash-consed in a
  process-wide cache that survives grammar reloads, so a cache without the
  version could serve matches computed with another grammar's rule names.
  Results are stored relative to the node (child-index paths), so they are
  valid for any RedNode instance with the same green tree - that is what makes
  a fresh `CSTQuery` per render cheap.
- **Token names live on the rule.** `Token(pattern, "Name")` unwraps the
  marker before storing the rule, so it records the name in `Rule.tokenName`.
  Dropping it silently disabled `(Identifier)`-style query patterns (and the
  C# `QueryInfo` table). Query type matching is case/underscore-insensitive,
  so `(tagentry)` and `(TagEntry)` agree.
- **C# query traversal must use `GetStructuralChildren`.** `GetStructuralNodes`
  returns the node itself for non-wrapper nodes; feeding that back into a
  traversal recurses forever (this is exactly what happened before the
  query parity harness exercised the C# engine).
- **Query results append into caller lists.** `Run(ast, into)` (`run` in TS,
  overloads in Java, `RunInto` in C++/Go) appends to a caller-provided list and
  returns it, so merging several queries costs one list, not one per query.
  Predicate evaluation and capture extraction read the capture stack in place
  (`Count`/indexer, `AppendTo`) - never slice or filter it per match attempt.

## C# runtime mirror

- `src/lib/csharp-core.txt` (runtime) and `src/lib/codegen-cs.ts` (emitter)
  mirror the TypeScript engine. Semantic changes to `spatial-index.ts` or
  `syntax-element.ts` (convergence loop, `ReplaceInGreenTree`, node caching,
  recovery propagation) must be synced there too. `CODEGEN-GUIDE.md` records
  the codegen architecture, invariants, bug log and performance history.
- Every other target (`java-core.txt`, `cpp-core.txt`, `go-core.txt`,
  `ts-core.txt`, `python-core.txt`, `dart-core.txt`, `rust-core.txt` and their
  emitters) is a 1:1 port of the C# pair. A semantic change to the C# runtime
  or emitter must be ported to all of them, and
  `npx tsx tests/gen_all_targets.ts --compile` (needs `JDK_HOME`, `DART_HOME`
  and the MSVC toolchain) is the gate: it compiles every target and compares
  each `--dump` output against C#.

- `ParserContext.ForceRecover` (C#) mirrors TS `forceRecover`: it propagates
  into child elements once an ancestor committed, and is reset by
  choice/optional/trivia/loops (oneOrMore keeps it for the first iteration).
  Generated code sets it per rule in `codegen-cs.ts`; keep the two in step.
- `generated.cs` is a build artifact of `tests/gen_all_targets.ts`; don't
  hand-edit or commit manual changes to it.
- The generated C# now compiles with 0 errors / 0 warnings and produces token
  streams identical to the TS engine on the conformance inputs. When
  validating C# changes, regenerate and build the generated project (see
  `CODEGEN-GUIDE.md`) instead of assuming a broken build.

## Checking your work

- `npx tsc --noEmit` - type check.
- `npm run test:fuzz` - incremental results must equal fresh parses (TS).
- `npm run test:query` - CST query patterns, caching, incremental reuse and
  grammar-reload invalidation (TS).
- `npx tsx tests/gen_all_targets.ts --compile` - generates every target,
  compiles each one and requires each `--dump` output to match C# (needs
  `JDK_HOME`, `DART_HOME`, `SWIFT_SDK` and the MSVC toolchain). Without
  `--compile` it only generates and prints per-target hashes.
- `npm run test:conformance` - parses the same inputs with TS and C# and
  requires matching terminal streams, offsets and recovered offsets; compares
  CST query matches across both engines; then runs the C# self-check
  (incremental vs fresh in every memo mode, single edits and edit batches).
  Known allowances are documented in `CODEGEN-GUIDE.md`.
- The default shader grammar (`tests/default-grammar.txt`) is the
  best stress input: parse it, edit it, and diff incremental results against a
  fresh parse.
- The workbench's `src/components/default-grammar.txt` is intentionally empty
  for now (the UI default is being reworked); the shader grammar lives in
  `tests/default-grammar.txt`.

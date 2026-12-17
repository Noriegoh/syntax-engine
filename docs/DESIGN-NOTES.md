# Design notes: alternatives and decisions

Records the approaches considered for non-obvious implementation choices,
which one we picked, and how to switch later. Keep entries short: context,
options, chosen, why, where the code lives.

## C# recovery sync points

**Context.** `TryRecover` scans forward from a failure for a position where a
candidate rule matches. TS recovery can evaluate any rule object; the C#
`ParseRule` is a generated switch, so only rules with a case can be sync
points.

**Options**

1. *Generated helper per loop.* For each multi-item loop emit
   `SpeculativeLoopMatch_<id>` built on `compileSpeculativeMatch` and
   dispatch to it from `ParseRule`.
   - Pros: faithful to the loop (handles regex/literal items, trivia wrapper,
     `newOffset > beforeIterOffset`).
   - Cons: more generated code; helper must roll back `ctx.RecoveredErrors`
     between failed items.
   - How: extend the `ruleCasesList` loop in `codegen-cs.ts` and emit the
     helper next to the other per-element methods.
2. *Inline per-item cases (chosen).* The `ParseRule` case for a loop tries each
   unwrapped element item in order and returns the first success.
   - Pros: tiny diff; no new methods; no ctx side effects.
   - Cons: only element items; approximates the loop as "an item could start
     here".
   - Location: `codegen-cs.ts`, `ruleCasesList` generation.
3. *Extend `RuleNextSiblings` with loop items.* Rejected: the table is keyed by
   rule `uniqueId` while items are elements (separate id space), and it also
   feeds error message refinement.

## Element ids vs rule ids in `ParseRule`

**Context.** `ParseRule(int)` is a generated switch shared by the recovery scan
(rule ids), the re-parse path and the convergence check (element ids from memo
keys). Element ids used to come from a separate counter (`SyntaxElement.lastId`)
while rule ids came from the content-keyed `nextRuleId` registry, so `case 61:`
could mean either an element or a rule - one of them silently lost its case, and
a `}` EndScope rule dispatched to `ParseUsePass`, making it useless as a sync
point. The same collision applied to memo keys: an element parse function
memoized under its raw element id, which could hit a plain rule's cached result.

**Chosen.** One shared id space at the source: `SyntaxElement` hands out its id
through the same `nextRuleId` registry as rules (`utils.ts`), keyed by
`element:<name>` for elements. Element ids and rule ids are therefore unique by
construction, across grammar reloads too (`Reset()` no longer restarts a
counter). `ParseRule` dispatches on plain ids for both kinds; there is no
`RuleIdSpace`/`ElementCaseBase` in any target, and `TryGetElementRuleId` maps a
`NodeType` to the element's own id.

**Alternative.** Keep two counters and two separate switches (one for elements,
one for rules) - more generated code and still two id spaces in memo keys. The
shared registry is simpler and fixes dispatch and memo keys at once.

## Recovery resume

**Context.** After `TryRecover` recovers, the old code set `panicked = true`,
and rules are wrapped in `if (!panicked)`, so the rest of the element was
skipped.

**Options**

1. *Continue at the recovered offset (chosen).* Set `panicked = false` after a
   successful recovery. The rule sequence is finite, so it terminates.
   - Pros: two-line change; fixed the `Category` conformance case.
   - Cons: does not re-run the exact matched rule (TS repositions with
     `rIdx = matchedIndex - 1`).
   - Location: `csharp-core.txt`, `TryRecover`.
2. *Goto dispatch to the matched rule.* Emit a label before each rule block,
   a shared `recovery_dispatch` switch, and a `pendingResume` variable.
   - Pros: exact TS semantics.
   - Cons: must route `pendingResume` through helpers; a recovery inside a
     rolled-back speculative branch leaves a stale resume unless saved and
     restored; needs a resume-count guard.
   - How: `TryRecover` sets `ctx.PendingResume`; each rule block checks it
     after its `try/finally`; dispatch is emitted before the final result.
3. *Re-parse the element from the recovered offset.* Rejected: wrong
   semantics (loses already-committed prefix).

## Green node identity

**Context.** `GreenNode.create` hash-conses by content only; `ruleId` is not in
the key, so a shared node can carry another rule's `ruleId`.

**Options**

1. *Match by node type name (chosen).* Element names are unique.
   - Location: `replaceInGreenTree`, `findTreeCandidate` (`spatial-index.ts`);
     C# mirrors via `TypeObject` comparison.
2. *Include `ruleId` in the cache key.* Makes `ruleId` truthful everywhere at
   the cost of less sharing. Measured on the default grammar: 127 vs 128 cache
   entries, Both-mode whitespace edits slower (1.64ms vs 0.2ms - the old fast
   path was patching the wrong node).
3. *Mutate the cached node's `ruleId` on reuse.* Rejected: nodes are shared
   across trees, so old trees would change retroactively.

## DFA fallback transitions

**Context.** Transitions covering >30k chars were emitted as an unguarded
`state = target;` that accepts any char, so `[^"\\]` also matched `"`.

**Options**

1. *Guard the fallback with the complement set (chosen).* Emit
   `else if (!(c == ...)) { ... }`; clamp ranges to the BMP since `c` is a
   `char`. Location: `compileDFATransitions` (`codegen-core.ts`) and
   `generateDFACSharpMethod` (`codegen-cs.ts`).
2. *Drop the fallback.* Correct but can produce huge `if` chains for
   near-full-range classes.
3. *Emit exact ranges.* Same as 2 in size terms.

## DFA quantifiers

**Context.** `regexp-tree` stores `{ kind: '+', ... }`, but the NFA builder read
`quantifier.value`, so every quantifier fell through to star semantics and all
DFAs accepted the empty string.

**Implementation.** Map `kind` to `from`/`to` (`*` 0..∞, `+` 1..∞, `?` 0..1,
`Range` uses `from`/`to`), concatenate `from` required copies, then either a
star (unbounded) or chained optional copies (bounded). Each optional stage has
a skip edge to the exit. Location: `buildNFA` (`codegen-core.ts`).

## Error message canonicalization

**Context.** `error_node` text must be identical for incremental and fresh
parses, because nodes are memoized and shifted across edits.

**Options**

1. *Accumulated expected paths (original).* Non-canonical: depends on
   exploration history, memo hits, and subtree context.
2. *Deterministic from the failed rule (chosen).* Use the failed rule plus its
   static next siblings, and never embed absolute offsets in the node text.
   - Location: `syntax-element.ts` (`describeRulePatterns`, recovery block);
     C# mirrors through the `RuleExpectations` table.
3. *Replay recorded expectations on memo hits.* Faithful but needs expectation
   data stored per memo entry - much more memory and complexity.

## Recovery payload parity (TS vs C#)

**Context.** Recovered errors carry a payload (`expectedRules`). TS derived it
from the runtime rule graph and the active rule stack; C# from the generated
`RuleExpectations` table. On `Blend SrcAlpha Nope` the offsets, recovered
offsets and `got` token already agreed, but TS reported the failure in
`BlendFactor` with 56 entries while C# reported `BlendArgs` with 10.

**Chosen.** Keep both payloads statically derived (never from accumulated
exploration state) and exclude trivia from both - TS now filters trivia from
the payload like the generated C# next-sibling table. Accept the remaining
difference as deliberate:

- TS recovers in the deepest element because `forceRecover` propagates into
  children once an ancestor committed; C# passes only the current element's
  `hasCommitted`, so it recovers one level up.
- Payload breadth differs because TS walks the runtime stack's
  `nextSiblingRules` (choice alternatives included) while C#'s table is a
  static per-rule approximation.

**Alternative.** Aligning C# recovery semantics (`ctx.ForceRecover`, resets in
choice/loop) would touch every generated rule block and has no C# parity
harness to catch regressions - revisit once the cross-language conformance
harness exists.

## ApplyEdit strategy

**Context.** Every edit shifts/invalidates the whole memo (`SpatialCSTIndex.ApplyEdit`), which is O(nodes) per edit.

**Options**

1. *Full rebuild per edit (chosen - unchanged).* New dictionary, shifted
   `ParseResult`/`CSTNode` per moved node.
2. *In-place removal and reinsertion.* Scan, `Map.delete` invalidated and
   shifted entries, reinsert shifted ones.
   - Measured **slower**: Both mode 13.2ms vs 11.3ms average over 100 edits on
     a 6.8KB shader input (Packrat 20.1 vs 18.1). Map mutation overhead beats
     rebuilding. Reverted.
3. *Lazy offset translation with a pending-edit list (implemented).* The
   memo stays in the coordinates of the last compaction; edits are queued and
   lookups go through `TranslatedMemo` (TS) / `TranslatedCSTIndex` (C#), which
   inverse-map offsets, reject entries that could have observed edited text
   (span + `dependencyLimit` checks mirroring `applyEdit`'s discard rules),
   and forward-shift served results. Writes from a candidate parse stay in
   the view and are discarded with it. Compaction (the O(memo) rebuild)
   happens once every `MAX_PENDING` edits or before a fallback full parse.
   - Measured (TS, 30 KB shader, 20 single-char edits): Both 39.4 -> 14.0 ms,
     Convergence 1.9 -> 0.75 ms. C#: 16.0 -> 12.2 MB allocated per 20 edits.
   - Invariants learned the hard way (the fuzz harness caught each):
     - Compaction must apply queued edits at their *sequence* offsets: each
       `applyEdit` transforms the index into the next coordinate space. The
       base-mapped offset is only for validity checks.
     - A lookup is served only if `forward(base) == requested offset`. The
       mapping is ambiguous at insertion boundaries (a lookup exactly at an
       insertion point maps to the entry that now starts after the inserted
       text).
     - An edit offset inside previously inserted text clamps to that edit's
       start when mapped back.

## Convergence patch soundness

**Context.** After an edit, the convergence check re-parses one invalidated node
and, if it ends at the expected offset, splices it into the old tree and trusts
the untouched suffix.

**Invariant.** The candidate must fully contain the edited span
(`start <= editStart && end >= editEnd`). A node that merely *ends at* the edit
offset can re-parse to the same width while the suffix now starts in changed
text - the patch then silently drops characters. The fuzz harness
(`fuzz_incremental.ts`) found exactly this case. Location: `spatial-index.ts`
candidate filters and `findTreeCandidate`.

**Also required.** The re-parsed node must end at `candidateEnd + delta`, and
only the deepest candidate is attempted (see below).

**Trivia and zero-width candidates are excluded.** A `TrailingTriva` candidate
can shrink to zero width and "converge" without re-checking the token boundary
it was attached to. Real case: removing the space in `ZWrite On` made
`ZWriteOn` parse cleanly even though a full parse rejects it (`ZWrite` is
followed by an identifier char). Trivia is not a semantic unit; skip it and
let a real element (or the full parse) decide. Zero-width candidates are
ambiguous targets for the same reason.

**Convergence only starts from a complete parse.** The previous result must
have consumed all of its text (`newOffset == lastText.length`); a partial or
error tree has no trustworthy suffix to keep.

**A failed or recovered parse evicts tainted memo entries instead of clearing everything.**
Failure and panic-recovery entries cached at offsets outside the next edit
can survive `applyEdit` and break subsequent parses (for example, undoing a
mistake kept failing against stale memo entries). There are three root causes:

1. *Under-reported `dependencyLimit`*: when panic recovery (`attemptRecovery` /
   `TryRecover`) scans forward and fails, its lookahead reaches `text.length`;
   unless that scan extent is propagated back to `err.dependencyLimit` (and
   `localMaxOffset`), `applyEdit` misses edits past `failedParseEnd` that
   would allow recovery to succeed.
2. *Context-sensitive truncation*: recovery synchronizes against
   `ctx.activeRuleStack` and can `break` out of a child element early on a
   parent's follow token, caching a truncated subtree under a context-free
   `(ruleId, offset)` key.
3. *Speculative branch leftovers*: failed branches in choices, optionals, and
   loops write child entries into the shared memo before rolling back
   `recoveredErrors`.

**Options**

1. *Evict only tainted entries + propagate recovery `dependencyLimit` (chosen).*
   Keep tracking `failedParseEnd`: when an edit starts at or before it, call
   `evictTainted()` instead of `memo.clear()`, dropping only entries where
   `res.error` is set or `res.recoveredErrors` is non-empty. Also propagate the
   recovery scan extent into `dependencyLimit` and clear `res.recoveredErrors`
   on clean sibling nodes so they do not inherit prior errors from `ctx`.
   - Pros: preserves the entire clean prefix memo across errors (edits at or
     before `failedParseEnd` no longer rescan from offset 0); tiny diff in
     both TS and C#.
   - Cons / caveats: `ctx.forceRecover` is set on committed parent rules for
     normal subsequent rules, so it **cannot** be used as a taint marker.
     Also, speculative branch leftovers whose local sub-parse looked clean
     remain cached if `editStart > entry.dependencyLimit`, though in practice
     such leftovers are disjoint from the repaired error region unless
     context-sensitive truncation cached a shortened rule.
   - Location: `spatial-index.ts` (`SpatialCSTIndex.evictTainted`,
     `IncrementalParser.parse`), `syntax-element.ts` (`SyntaxElement.parse`,
     `parseInternal`, `attemptRecovery`), and the C# mirror in
     `csharp-core.txt` (`EvictTainted`, `TryRecover`, `IncrementalParser.Parse`).
2. *Transactional memo overlay (`TransactionalMemo` selective commit).*
   Execute parses (or speculative branches / recovery) against an overlay and
   either discard or tag-and-roll-back entries written during failed or
   recovered parses.
   - Pros: exact prevention of speculative leftovers; zero stale entries left
     by failed attempts.
   - Cons: every parse step pays overlay lookup/write overhead on the hot
     path, and `Both` mode's `lastDiscardedNodes` / C# memory model must account
     for uncommitted writes; still needs context-sensitive or follow-set checks
     for truncated-but-succeeding recovery nodes unless recovery itself skips
     writing to the persistent memo.
3. *Exact `dependencyLimit` + isolated recovery & speculative rollback.*
   Propagate exact high-water marks through every choice/loop/recovery path,
   run `attemptRecovery` against a throwaway/read-only memo, and key or reject
   memo reuse when `activeRuleStack` truncation occurred.
   - Pros: eliminates the root causes without any post-error eviction pass.
   - Cons: invasive across every combinator and the C# emitter (`codegen-cs.ts`),
     requires passing or hashing caller sync context in memo keys or disabling
     memoization under active recovery stacks.
4. *Clear the whole memo on `editStart <= failedParseEnd` (previous).* Correct,
   but forces a full document rescan on every edit at or before an error.
   Discarding all entries by position at/after `failedParseEnd` was also tested
   earlier and does **not** work because recovery can cache entries ending before
   the failure point.

## Convergence candidate selection

**Context.** The convergence check re-parses invalidated nodes after an edit.

**Options**

1. *Try all candidates, deepest first (original).* Measured 1,864 re-parses /
   711ms for a single edit: each ancestor attempt repeats the failing region at
   roughly full-parse cost.
2. *Only the deepest candidate (chosen).* If it does not converge, fall back
   to a full parse. Location: `spatial-index.ts`, `IncrementalParser.Parse`.

## CodeMirror extension identity

**Context.** `@uiw/react-codemirror` reconfigures the editor whenever the
`extensions` array identity changes. `TestCodeMirror.customExtensions`
depended on the `parserState` object (recreated every render) and on
`setCursorPosition` (a new function every render), and
`useRichEditor.getRichExtensions` was a new function every render, so every
keystroke and every CST hover reconfigured CodeMirror.

**Chosen.** Keep the extension packages stable (`useMemo([])` /
`useCallback([])`) and read the latest values through refs inside the
extension callbacks. Location: `TestCodeMirror.tsx`, `useRichEditor.tsx`.

**Alternative.** `useMemo` with the full dependency list - correct but still
reconfigures whenever any parser state changes, which is every parse and
every hover.

## CST tree node budget

**Context.** `CstVisualizer` renders the whole CST recursively; a large tree
mounts tens of thousands of DOM nodes and freezes the panel.

**Options**

1. *Precomputed visible-path set (chosen).* `collectVisiblePaths` walks the
   tree depth-first up to a node limit and returns the allowed paths plus a
   truncated flag; the visualizer skips paths outside the set. Pure and
   deterministic (StrictMode double-renders are harmless). Limit defaults to
   1200 with "Show 2× more" / "Show all" controls.
2. *Mutable render budget passed down.* Simpler, but mutating during render
   breaks under StrictMode and concurrent rendering.
3. *True virtualization.* Hard under zoom/pan transforms and variable node
   sizes; revisit if the limit proves insufficient.

## Investigate tab rendering

**Context.** The tab renders one span per character and walks the whole CST on
every render, so hovering re-rendered the entire document and re-walked the
tree each time.

**Chosen.** Three independent fixes in `CstInvestigatorTab.tsx`:

1. Each line is a memoized `CodeLine` that receives offsets *clipped to its
   own range* (-1 when outside), so a hover only re-renders the line it is on.
2. `content-visibility: auto` (with `contain-intrinsic-size`) skips
   layout/paint for off-screen lines without changing the DOM structure.
3. The CST walk that builds the rule stack is memoized on
   `[parseResult, currentOffset]` instead of running per render.

**Alternative for 1.** Keep one flat list and wrap every span - memo cannot
help because the hovered offset prop changes for all of them. Splitting per
line makes the prop change local.

## Green node cache lifetime

- C# uses `WeakReference` entries plus periodic pruning (`codegen-cs.ts`
  emits the cache).
- TS uses an unbounded static `Map` cleared only by `GreenNode.clearCache()`.
  A long-running session grows it; if that becomes a problem, prune by
  generation or size.

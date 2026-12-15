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
keys). Element ids and rule ids are independent counters, so `case 61:` could
mean either an element or a rule - one of them silently lost its case, and a
`}` EndScope rule dispatched to `ParseUsePass`, making it useless as a sync
point.

**Chosen.** Keys for element cases are offset by
`RuleIdSpace.ElementCaseBase` (a constant in `csharp-core.txt`, 1,000,000) in
both the emitter and the convergence call site; rule cases keep raw ids.
Rule cases are deduplicated by id with a separate set. Location:
`codegen-cs.ts` (`ruleCasesList`), `csharp-core.txt` (`RuleIdSpace`,
convergence check).

**Alternative.** Two separate switches (one for elements, one for rules) - more
generated code, but no magic constant. If the id range ever approaches the
base, switch to this.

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
3. *Lazy offset translation.* Keep the index in the last full-parse coordinate
   space plus a pending-edit list; translate offsets on lookup.
   - Pros: `applyEdit` becomes O(1).
   - Cons: every memo hit pays translation; newly parsed nodes live in current
     coordinates, so the index would mix coordinate spaces (needs epoch tags);
     invalidation still needs an O(nodes) scan without an interval index, and
     Both mode scans for discarded nodes on every edit anyway. Likely a
     regression for the default mode.
   - If pursued: needs an interval index over node spans and epoch-tagged
     entries - a project, not a tweak.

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

**A failed parse remembers its failed tail instead of clearing everything.**
Failure entries cached at offsets outside the next edit survive it, so undoing
the mistake kept failing against stale results. Clearing the whole memo would
be correct but rescans the document on every syntax error. Instead the parser
records where the failed parse stopped: the next edit drops the memo only when
it starts at or before that offset (it can repair the failed tail); an edit
after it cannot affect the failure, so the prefix cache stays valid. Verified:
restoring the space now matches a fresh parse, while continued typing after an
error keeps the prefix. Location: `spatial-index.ts`
`IncrementalParser.parse`, and the C# mirror in `csharp-core.txt`.

Discarding only the failed tail (entries at/after the failure offset) was
tested and does **not** work: recovery caches successful-looking entries that
end before the failure point, so a position-based discard leaves them behind
and the next parse still fails. A sound refinement would tag entries added
during a parse and roll them back on failure (a memo transaction); that is a
bigger design and is not implemented.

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

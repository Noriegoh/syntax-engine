# TEMPORARY incremental self-check (deleted when the port is done), mirroring
# the C# harness's --selfcheck: after each edit the incremental result must
# equal a fresh parse, for every incremental mode and for batched edits.
import glob
import json
import os
import sys

here = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(here, "generated"))
sys.setrecursionlimit(50000)

from syntaxengine_core import *  # noqa
from ShaderBody_parser import *  # noqa


def dump_node(n):
    if n is None:
        return None
    d = {"t": str(n.TypeObject), "w": n.Width, "v": None, "c": []}
    if isinstance(n.Value, str):
        if n.Structure == NodeStructure.ErrorNode:
            d["v"] = None
        else:
            d["v"] = n.Value
    if isinstance(n.Value, list):
        d["c"] = [dump_node(c) for c in n.Value if c is not None]
    return d


def dump_result(res):
    return json.dumps({
        "newOffset": -1 if res is None else res.NewOffset,
        "hasError": res is None or (not res.Success) or (res.Error is not None),
        "error": None if res is None else res.Error,
        "tree": None if res is None else dump_node(res.Node),
        "recovered": [] if res is None or res.RecoveredErrors is None else [
            {"o": e.Offset, "r": e.RecoveredOffset, "m": e.Message} for e in res.RecoveredErrors
        ],
    })


def edits(text):
    out = []

    def insert_at(anchor, shift, inserted):
        idx = text.find(anchor)
        if idx >= 0:
            out.append((idx + shift, 0, inserted))

    def remove_at(anchor, shift, count):
        idx = text.find(anchor)
        if idx >= 0:
            out.append((idx + shift, count, ""))

    insert_at("ZWrite", 0, " ")
    remove_at("ZWrite", 0, 1)
    insert_at("ZWrite", 6, "x")
    remove_at("ZWrite", 6, 1)
    remove_at("{", 0, 1)
    insert_at("{", 0, "{")
    insert_at("Pass", 0, "\n")
    remove_at("Pass", 0, 1)
    insert_at("Cull", 0, "// note\n")
    remove_at("// note", 0, 8)
    insert_at("Blend", 5, " SrcAlpha")
    remove_at("Blend SrcAlpha SrcAlpha", len("Blend SrcAlpha"), len(" SrcAlpha"))
    # At the very end (EOF boundary).
    out.append((len(text), 0, " "))
    out.append((len(text) + 1, 1, ""))
    return out


def main():
    modes = [IncrementalMode.None_, IncrementalMode.PackratMemo, IncrementalMode.Convergence, IncrementalMode.Both]
    failures = 0
    for path in sorted(glob.glob(os.path.join(here, "..", "inputs", "*.txt"))):
        text = open(path, encoding="utf-8", newline="").read().replace("\r\n", "\n")
        for mode in modes:
            runner = ShaderBodyParser()
            parser = IncrementalParser()
            parser.Mode = mode
            current = text
            parser.Parse(runner, current)
            step = 0
            modeFailures = 0
            for offset, removed, inserted in edits(text):
                step += 1
                if offset > len(current) or offset + removed > len(current):
                    continue
                current = current[:offset] + inserted + current[offset + removed:]
                inc = parser.ParseWithEdit(runner, StringTextDocument(current), offset, removed, len(inserted))
                fresh = IncrementalParser()
                fresh.Mode = IncrementalMode.None_
                freshRes = fresh.Parse(runner, current)
                if dump_result(inc) != dump_result(freshRes):
                    modeFailures += 1
                    failures += 1
                    print(f"FAIL {os.path.basename(path)} [{mode.name}] step {step} (+{len(inserted)} -{removed} @{offset})")
            if modeFailures == 0:
                print(f"ok   {os.path.basename(path)} [{mode.name}] {step} edits")
    # Batched pass: several edits per parse call (ApplyEdits + ParsePending,
    # and explicit edit lists).
    for path in sorted(glob.glob(os.path.join(here, "..", "inputs", "*.txt"))):
        text = open(path, encoding="utf-8", newline="").read().replace("\r\n", "\n")
        for mode in modes:
            runner = ShaderBodyParser()
            parser = IncrementalParser()
            parser.Mode = mode
            current = text
            parser.Parse(runner, current)
            batches = 0
            modeFailures = 0
            groupSize = 1
            batch = []
            editList = edits(text)

            def flush(batches, batch, groupSize):
                nonlocal current, modeFailures
                if batches % 2 == 0:
                    inc = parser.ParseEdits(runner, StringTextDocument(current), batch)
                else:
                    parser.ApplyEdits(batch, StringTextDocument(current))
                    inc = parser.ParsePending(runner)
                fresh = IncrementalParser()
                fresh.Mode = IncrementalMode.None_
                freshRes = fresh.Parse(runner, current)
                if dump_result(inc) != dump_result(freshRes):
                    modeFailures += 1
                    return 1
                return 0

            failuresHere = 0
            for offset, removed, inserted in editList:
                if offset > len(current) or offset + removed > len(current):
                    continue
                current = current[:offset] + inserted + current[offset + removed:]
                batch.append(TextEdit(offset, removed, len(inserted)))
                if len(batch) == groupSize:
                    failuresHere += flush(batches, batch, groupSize)
                    batch = []
                    groupSize = groupSize % 3 + 1
                    batches += 1
            if batch:
                failuresHere += flush(batches, batch, groupSize)
                batches += 1
            failures += failuresHere + modeFailures
            if failuresHere == 0:
                print(f"ok   batched {os.path.basename(path)} [{mode.name}] {batches} batches")
    print("selfcheck: all modes match fresh parses" if failures == 0 else f"selfcheck: {failures} mismatch(es)")
    return 0 if failures == 0 else 1


if __name__ == "__main__":
    sys.exit(main())

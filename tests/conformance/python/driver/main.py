# Conformance driver for the generated Python parser (hand-written, not generated).
#
#   --dump <file>   print the normalized parse result as JSON, matching the C#
#                   harness format: { newOffset, hasError, tree, recovered }
#                   where tree is { t: type, w: width, v: leaf value, c: children }.
#
# Mirrors tests/conformance/go/driver/main.go.
import json
import os
import sys

# The generated modules live in ../generated; put them on the import path.
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "generated"))

# The generated parser recurses once per grammar element; Python's default
# limit is far below what a large shader needs.
sys.setrecursionlimit(50000)

from syntaxengine_core import *  # noqa: E402,F401,F403
from ShaderBody_parser import *  # noqa: E402,F401,F403


def dump_node(n):
    if n is None:
        return None
    d = {"t": str(n.TypeObject), "w": n.Width, "v": None, "c": []}
    if isinstance(n.Value, str):
        # Error node text is normalized away: TS and C# messages differ.
        if n.Structure == NodeStructure.ErrorNode:
            d["v"] = None
        else:
            d["v"] = n.Value
    if isinstance(n.Value, list):
        # C# may keep null child slots; the TS dump drops them.
        d["c"] = [dump_node(c) for c in n.Value if c is not None]
    return d


def main():
    if len(sys.argv) < 3 or sys.argv[1] != "--dump":
        print("usage: conformance --dump <file>", file=sys.stderr)
        return 2
    try:
        with open(sys.argv[2], "r", encoding="utf-8", newline="") as f:
            raw = f.read()
    except OSError as e:
        print(e, file=sys.stderr)
        return 2
    # Normalize CRLF like the other harnesses.
    text = raw.replace("\r\n", "\n")

    parser = ShaderBodyParser()
    res = parser.Parse(StringTextDocument(text), 0, SpatialCSTIndex(), ParserContext())

    newOffset = -1
    hasError = True
    if res is not None:
        newOffset = res.NewOffset
        hasError = (not res.Success) or (res.Error is not None)
    out = {
        "newOffset": newOffset,
        "hasError": hasError,
        "tree": None if res is None else dump_node(res.Node),
        "recovered": [],
    }
    if res is not None and res.RecoveredErrors is not None:
        for e in res.RecoveredErrors:
            recovered = -1
            if e.RecoveredOffset is not None:
                recovered = e.RecoveredOffset
            out["recovered"].append({"o": e.Offset, "r": recovered})
    print(json.dumps(out))
    return 0


if __name__ == "__main__":
    sys.exit(main())

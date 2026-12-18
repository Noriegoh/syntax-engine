# TEMPORARY driver for the generateFullPython single-file variant (deleted
# when the port is done). Same dump format as driver/main.py.
import json
import os
import sys

here = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(here, "generated_full"))
sys.setrecursionlimit(50000)

import syntaxengine as se  # noqa

text = open(sys.argv[1], encoding="utf-8", newline="").read().replace("\r\n", "\n")
res = se.ShaderBodyParser().Parse(se.StringTextDocument(text), 0, se.SpatialCSTIndex(), se.ParserContext())


def dump_node(n):
    if n is None:
        return None
    d = {"t": str(n.TypeObject), "w": n.Width, "v": None, "c": []}
    if isinstance(n.Value, str):
        if n.Structure == se.NodeStructure.ErrorNode:
            d["v"] = None
        else:
            d["v"] = n.Value
    if isinstance(n.Value, list):
        d["c"] = [dump_node(c) for c in n.Value if c is not None]
    return d


out = {
    "newOffset": res.NewOffset if res is not None else -1,
    "hasError": True if res is None else ((not res.Success) or (res.Error is not None)),
    "tree": None if res is None else dump_node(res.Node),
    "recovered": [] if res is None or res.RecoveredErrors is None else [
        {"o": e.Offset, "r": -1 if e.RecoveredOffset is None else e.RecoveredOffset} for e in res.RecoveredErrors
    ],
}
print(json.dumps(out))

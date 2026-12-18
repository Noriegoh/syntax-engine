# TEMPORARY comparison script (deleted when the port is done).
# Runs the C# and Python conformance drivers on every input and compares their
# dumps with the same normalization as compareDumps() in tests/gen_all_targets.ts.
import glob
import json
import os
import re
import subprocess
import sys

IS_ELEM = re.compile(r'^[A-Z][a-zA-Z0-9]*$')


def norm(n):
    if not n:
        return None
    is_elem = bool(IS_ELEM.match(n["t"])) and n["t"] != "None" and n["t"] != "String"
    children = n.get("c") or []
    return {
        "t": n["t"].lower() if is_elem else ("node" if children else "leaf"),
        "w": n["w"],
        "v": n["v"],
        "c": [norm(c) for c in children],
    }


def walk(x, y, path):
    if x is None or y is None:
        if x == y:
            return None
        return f"{path}: {json.dumps(x)[:80]} vs {json.dumps(y)[:80]}"
    if x["t"] != y["t"] or x["w"] != y["w"] or x["v"] != y["v"]:
        return f"{path}: {json.dumps(x)[:100]} vs {json.dumps(y)[:100]}"
    if len(x["c"]) != len(y["c"]):
        return f"{path}: child count {len(x['c'])} vs {len(y['c'])}"
    for i in range(len(x["c"])):
        d = walk(x["c"][i], y["c"][i], f"{path}/{i}")
        if d:
            return d
    return None


def compare(a, b):
    if a["newOffset"] != b["newOffset"]:
        return f"newOffset {a['newOffset']} vs {b['newOffset']}"
    if json.dumps(a["recovered"]) != json.dumps(b["recovered"]):
        return f"recovered {json.dumps(a['recovered'])} vs {json.dumps(b['recovered'])}"
    return walk(norm(a["tree"]), norm(b["tree"]), "root")


def main():
    mismatches = 0
    for path in sorted(glob.glob("tests/conformance/inputs/*.txt")):
        cs_raw = subprocess.run(
            ["dotnet", "tests/conformance/csharp/bin/Release/net10.0/Conformance.dll", "--dump", path],
            capture_output=True, text=True, check=True).stdout
        py_raw = subprocess.run(
            [sys.executable, "tests/conformance/python/driver/main.py", "--dump", path],
            capture_output=True, text=True, check=True).stdout
        cs = json.loads(cs_raw)
        py = json.loads(py_raw)
        diff = compare(cs, py)
        if diff:
            mismatches += 1
            print(f"FAIL {path}: {diff}")
        else:
            print(f"ok   {path}")
    print("all match" if mismatches == 0 else f"{mismatches} mismatch(es)")
    return 1 if mismatches else 0


if __name__ == "__main__":
    sys.exit(main())

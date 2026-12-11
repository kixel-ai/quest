"""Build the inverted index: function span -> tests whose process tree executed it.
Usage: index.py LLVM_BIN LIST_COV.json COV_LOG FUNCMAP.json BASE_SHA OUT.json
Output: {"base_sha", "tests": [test_id], "files": {path: [[line_start, line_end, [test_idx...]], ...]}}
Test ids are "<nextest binary-id> <test name>"."""
import json, subprocess, sys
from concurrent.futures import ThreadPoolExecutor

llvm, listp, logp, funcp, base, out = sys.argv[1:]
bid = {s["binary-path"]: s["binary-id"] for s in json.load(open(listp))["rust-suites"].values()}
rows = [l.rstrip("\n").split("\t") for l in open(logp)]

def covered(row):
    p = subprocess.run([llvm + "/llvm-profdata", "show", "--covered", row[5] + ".profdata"],
                       capture_output=True, text=True, check=True)
    return [l for l in p.stdout.splitlines() if l and not l.startswith(("Instrumentation level", "Functions shown", "Total functions", "Maximum", "Total number"))]

tests = [f"{bid[r[0]]} {r[1]}" for r in rows]
import os
cache = out + ".covered.json"
if os.path.exists(cache):
    fn_tests = json.load(open(cache))
else:
    fn_tests = {}
    with ThreadPoolExecutor(4) as ex:
        for i, names in enumerate(ex.map(covered, rows)):
            for n in names:
                fn_tests.setdefault(n, []).append(i)
    json.dump(fn_tests, open(cache, "w"))
funcs = json.load(open(funcp))["functions"]
missing = [n for n in fn_tests if n not in funcs]
print(f"tests={len(tests)} covered_functions={len(fn_tests)} unmapped={len(missing)}", file=sys.stderr)
files = {}
for name, spans in funcs.items():
    t = sorted(set(fn_tests.get(name, [])))
    # A function owns its whole extent in each file it has regions in, so a
    # changed line between two regions still selects it.
    ext = {}
    for path, ls, le in spans:
        a, b = ext.get(path, (ls, le))
        ext[path] = (min(a, ls), max(b, le))
    for path, (ls, le) in ext.items():
        files.setdefault(path, []).append([ls, le, t])
# Merge identical spans (one per generic instantiation) into one entry.
for path, spans in files.items():
    m = {}
    for ls, le, t in spans:
        m.setdefault((ls, le), set()).update(t)
    files[path] = sorted([ls, le, sorted(t)] for (ls, le), t in m.items())
json.dump({"base_sha": base, "tests": tests, "files": files}, open(out, "w"), separators=(",", ":"))

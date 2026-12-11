"""Map every instrumented function (PGO name) to the source lines its
coverage regions span, across all test and spawned binaries.
Usage: funcmap.py LLVM_BIN PROFDATA REPO_ROOT OUT.json OBJECT_LIST_FILE
Output: {"functions": {name: [[file, line_start, line_end], ...]}}"""
import json, os, subprocess, sys

llvm, prof, root, out, objlist = sys.argv[1:]
objs = open(objlist).read().split()
root = os.path.realpath(root) + "/"
funcs = {}
for obj in objs:
    p = subprocess.run([llvm + "/llvm-cov", "export", "-format=text", "-skip-expansions",
                        "-instr-profile", prof, obj], capture_output=True)
    if p.returncode and b"no coverage data found" in p.stderr:
        continue  # a binary with no instrumented code
    if p.returncode:
        sys.exit(p.stderr.decode())
    data = json.loads(p.stdout)
    for d in data["data"]:
        for f in d["functions"]:
            names = f["filenames"]
            spans = funcs.setdefault(f["name"], set())
            for r in f["regions"]:
                ls, cs, le, ce, count, fid, efid, kind = r[:8]
                if kind == 2:  # skipped (cfg'd out)
                    continue
                path = os.path.realpath(names[fid])
                if not path.startswith(root):
                    continue
                spans.add((path[len(root):], ls, le))
    print(obj, len(funcs), file=sys.stderr)
json.dump({"functions": {k: sorted(v) for k, v in funcs.items() if v}}, open(out, "w"))

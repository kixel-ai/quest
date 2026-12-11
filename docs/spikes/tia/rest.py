"""Resolve mutants whose selected tests all passed (survived_selected): does
the rest of their affected-crate suite catch them (a TIA miss) or not?

Batches up to N mutants in distinct files, applies them together, and runs the
union of their rest sets once without fail-fast. A clean batch resolves every
member as survived. A failing batch is bisected on the failing tests until
each failure is pinned to one mutant (caught_rest) or reproduces with none
(flake, recorded and ignored). Masking between batched mutants is possible but
needs one mutant to undo another's effect on a test neither selected.

Usage: rest.py REPO INDEX.json MUTANTS.json METADATA.json OUT.jsonl RECORDS.jsonl... [--batch N] [--budget-min N]
"""
import json, os, random, subprocess, sys, time

sys.path.insert(0, os.path.dirname(__file__))
import mutate
from mutate import BUILD_FAILED, KNOWN_BAD, PKG_ID, SEED, affected, apply, check_disk, pkg_of, run_tests
from tia import Index


def opt(name, default):
    return type(default)(sys.argv[sys.argv.index(name) + 1]) if name in sys.argv else default


def main():
    repo, index_p, mutants_p, meta_p, out = sys.argv[1:6]
    records = [a for a in sys.argv[6:] if a.endswith(".jsonl")]
    batch_n, budget = opt("--batch", 12), opt("--budget-min", 45.0) * 60
    idx = Index(index_p)
    meta = json.load(open(meta_p))
    tested = {pkg_of(t) for t in idx.tests}
    own = json.loads(subprocess.run(["cargo", "metadata", "--format-version", "1", "--no-deps"], cwd=repo,
                                    capture_output=True, check=True).stdout)
    PKG_ID.update({p["name"]: p["id"] for p in own["packages"]})
    mutants = [m for m in json.load(open(mutants_p)) if m["package"] in tested]
    random.Random(SEED).shuffle(mutants)
    done = {json.loads(l)["i"] for l in open(out)} if os.path.exists(out) else set()
    pending = sorted({r["i"] for f in records for r in map(json.loads, open(f))
                      if r["outcome"] == "survived_selected"} - done)

    def rest_of(i):
        m = mutants[i]
        lines = range(m["span"]["start"]["line"], m["span"]["end"]["line"] + 1)
        sel = {idx.tests[j] for j in idx.lookup(m["file"], lines)[0]}
        full = {t for t in idx.tests if pkg_of(t) in affected(meta, {m["package"]})}
        return full - sel - KNOWN_BAD

    def trial(group, tests):
        """Apply GROUP together, run TESTS; return failed tests or BUILD_FAILED."""
        check_disk()
        try:
            for i in group:
                apply(repo, mutants[i])
            failed, _ = run_tests(repo, tests, {pkg_of(t) for t in tests} | {mutants[i]["package"] for i in group},
                                  fail_fast=False)
            return failed
        finally:
            if group:
                subprocess.run(["git", "checkout", "--", *{mutants[i]["file"] for i in group}], cwd=repo, check=True)

    def resolve(group, tests, emit):
        """Pin each failing test in TESTS to the mutants in GROUP that alone make it fail."""
        failed = trial(group, tests)
        if failed == BUILD_FAILED and len(group) > 1:
            h = len(group) // 2
            resolve(group[:h], tests, emit)
            resolve(group[h:], tests, emit)
            return
        if failed == BUILD_FAILED:
            emit(group[0], "unviable_in_rest", [])
            return
        if len(group) == 1:
            i = group[0]
            hits = sorted(set(failed) & rest_of(i))
            if hits and trial([], hits) == []:  # passes unmutated: not a flake of the base
                again = trial([i], hits)
                emit(i, "caught_rest" if again and again != BUILD_FAILED else "flaky_rest", hits)
            else:
                emit(i, "survived", [])
            return
        if not failed:
            for i in group:
                emit(i, "survived", [])
            return
        h = len(group) // 2
        resolve(group[:h], sorted(set(failed)), emit)
        resolve(group[h:], sorted(set(failed)), emit)

    def emit(i, outcome, failed):
        with open(out, "a") as f:
            f.write(json.dumps(dict(i=i, outcome=outcome, failed=failed)) + "\n")
        print(i, outcome, failed[:3], flush=True)

    t0 = time.monotonic()
    while pending and time.monotonic() - t0 < budget:
        group, files = [], set()
        for i in pending:
            if mutants[i]["file"] not in files and len(group) < batch_n:
                group.append(i)
                files.add(mutants[i]["file"])
        pending = [i for i in pending if i not in group]
        tests = sorted(set().union(*(rest_of(i) for i in group)))
        print("batch", group, len(tests), flush=True)
        resolve(group, tests, emit)


if __name__ == "__main__":
    main()

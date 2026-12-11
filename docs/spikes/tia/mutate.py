"""Mutation replay: for each sampled cargo-mutants mutant, apply it, build the
workspace's test binaries, run the index-selected tests (fail fast), and when
they all pass, run the rest of the affected-crate suite to find misses.

Usage: mutate.py REPO INDEX.json MUTANTS.json METADATA.json OUT.jsonl [--budget-min N] [--limit N] [--shard START:STRIDE:OFFSET | --fill RECORDS.jsonl...]

Mutants are processed in a fixed seeded shuffle of those in crates with tests,
so every prefix of OUT.jsonl is a uniform random sample. Rerunning resumes
after the last recorded mutant.

Record fields: i (shuffle position), name, package, file, lines, selected
(test count from function-level lookup), nospan (mutated lines outside every
indexed function), outcome: unviable | caught_selected | caught_rest | survived,
failed (tests that failed in the phase that caught it), test_cpu (build + run).
survived_selected records are resolved to caught_rest | survived by rest.py.
"""
import json, os, random, re, resource, shutil, subprocess, sys, time

sys.path.insert(0, os.path.dirname(__file__))
from tia import Index

SEED = 20261210
# Fails at base on macOS (moq-rtmp receive limit assertion); never selected.
KNOWN_BAD = {"moq-rtmp receive::tests::receive_follows_the_limit_after_the_stream_is_open"}
ENV = dict(os.environ, KIO_DENY_HOST_TIMERS="1", TOKIO_WORKER_THREADS="2")


def affected(meta, seed_pkgs):
    """sh/rs/select.sh's closure: walk normal/build edges backwards; a
    dev-dependency adds only the crate taking it."""
    edges = [(p["name"], d["name"], d.get("kind") or "normal") for p in meta["packages"] for d in p["dependencies"]]
    want = set(seed_pkgs)
    grew = True
    while grew:
        grew = False
        for pkg, dep, kind in edges:
            if kind != "dev" and dep in want and pkg not in want:
                want.add(pkg)
                grew = True
    want |= {pkg for pkg, dep, kind in edges if kind == "dev" and dep in want}
    return want


def pkg_of(test_id):
    return test_id.split(" ")[0].split("::")[0]


def filterset(tests):
    by_bin = {}
    for t in tests:
        b, n = t.split(" ", 1)
        by_bin.setdefault(b, []).append(n)
    return " | ".join(f"(binary_id(={b}) & ({' | '.join(f'test(={n})' for n in ns)}))" for b, ns in by_bin.items())


def children_cpu():
    r = resource.getrusage(resource.RUSAGE_CHILDREN)
    return r.ru_utime + r.ru_stime


def run(cmd, repo):
    c0 = children_cpu()
    p = subprocess.run(cmd, cwd=repo, env=ENV, capture_output=True, text=True)
    return p, children_cpu() - c0


BUILD_FAILED = 101
PKG_ID = {}


def run_tests(repo, tests, packages, fail_fast=True):
    """Build PACKAGES' test binaries and run TESTS among them.
    Return (BUILD_FAILED or sorted failed test ids, cpu). A timeout counts as a failure."""
    filt = filterset(tests) if tests else "none()"
    cmd = ["cargo", "nextest", "run", "--locked", "--tests", "--no-tests=pass", "-j", "4",
           "--fail-fast" if fail_fast else "--no-fail-fast", "-E", filt]
    # Package ids, not names: `-p kio` is ambiguous with crates.io's kio.
    for pkg in sorted(packages):
        cmd += ["-p", PKG_ID[pkg]]
    p, cpu = run(cmd, repo)
    if p.returncode == 0:
        return [], cpu
    if p.returncode == BUILD_FAILED:
        return BUILD_FAILED, cpu
    failed = re.findall(r"^\s+(?:FAIL|TIMEOUT|SIG[A-Z]+)[^\]]*\]\s+\([^)]*\)\s+(\S+)\s+(\S+)", p.stderr, re.M)
    if p.returncode != 100 or not failed:
        raise RuntimeError(f"nextest exit {p.returncode}:\n{p.stderr[-3000:]}")
    return sorted({f"{b} {n}" for b, n in failed}), cpu


def apply(repo, m):
    path = os.path.join(repo, m["file"])
    src = open(path).read().split("\n")
    s, e = m["span"]["start"], m["span"]["end"]
    a = src[s["line"] - 1][: s["column"] - 1]
    b = src[e["line"] - 1][e["column"] - 1 :]
    src[s["line"] - 1 : e["line"]] = [a + m["replacement"] + b]
    open(path, "w").write("\n".join(src))


def check_disk():
    """A full disk turns builds into false "unviable" and tests into false catches."""
    free = shutil.disk_usage(os.path.expanduser("~")).free
    if free < 10 * 2**30:
        sys.exit(f"only {free / 2**30:.1f} GiB free; stopping before results go bad")


def main():
    repo, index_p, mutants_p, meta_p, out = sys.argv[1:6]
    budget = float(sys.argv[sys.argv.index("--budget-min") + 1]) * 60 if "--budget-min" in sys.argv else 45 * 60
    limit = int(sys.argv[sys.argv.index("--limit") + 1]) if "--limit" in sys.argv else 10**9
    idx = Index(index_p)
    meta = json.load(open(meta_p))
    tested_pkgs = {pkg_of(t) for t in idx.tests}
    # Ids embed the checkout's path, so read them from this checkout.
    own = json.loads(subprocess.run(["cargo", "metadata", "--format-version", "1", "--no-deps"], cwd=repo,
                                    capture_output=True, check=True).stdout)
    PKG_ID.update({p["name"]: p["id"] for p in own["packages"]})
    # Fail loud on a checkout that cannot build unmutated: every mutant would read as unviable.
    if run_tests(repo, set(), set(PKG_ID) & tested_pkgs)[0] != []:
        sys.exit(f"{repo}: the unmutated base does not build")
    mutants = [m for m in json.load(open(mutants_p)) if m["package"] in tested_pkgs]
    random.Random(SEED).shuffle(mutants)
    # --shard START:STRIDE:OFFSET processes positions START+OFFSET, +STRIDE, ...
    # so several drivers (own checkouts) split one shuffle.
    start, stride, offset = map(int, sys.argv[sys.argv.index("--shard") + 1].split(":")) if "--shard" in sys.argv else (0, 1, 0)
    positions = range(start + offset, len(mutants), stride)
    # --fill FILES...: process, in order, every position no record file holds yet.
    if "--fill" in sys.argv:
        have = {json.loads(l)["i"] for f in sys.argv[sys.argv.index("--fill") + 1:] if os.path.exists(f) for l in open(f)}
        positions = [i for i in range(len(mutants)) if i not in have]
    elif os.path.exists(out):
        last = max(json.loads(l)["i"] for l in open(out))
        positions = [i for i in positions if i > last]
    t0 = time.monotonic()
    for i in list(positions)[:limit]:
        if time.monotonic() - t0 > budget:
            break
        check_disk()
        m = mutants[i]
        lines = list(range(m["span"]["start"]["line"], m["span"]["end"]["line"] + 1))
        sel_idx, unc = idx.lookup(m["file"], lines)
        sel = {idx.tests[j] for j in sel_idx} - KNOWN_BAD
        full = {t for t in idx.tests if pkg_of(t) in affected(meta, {m["package"]})} - KNOWN_BAD
        rec = dict(i=i, name=m["name"], package=m["package"], file=m["file"], lines=[lines[0], lines[-1]],
                   genre=m["genre"], selected=len(sel), full=len(full), nospan=len(unc) == len(lines),
                   failed=[], test_cpu=0.0)
        apply(repo, m)
        try:
            # Build only the mutated crate (viability) and the crates owning
            # selected tests; workspace-hack keeps their features identical to
            # a workspace-wide build. Survivors get the rest of the affected
            # suite later, batched (rest.py).
            # Own-crate tests first, building only that crate: most catches
            # land there, and its dependents never rebuild.
            own = {t for t in sel if pkg_of(t) == m["package"]}
            failed, cpu = run_tests(repo, own, {m["package"]})
            rec["test_cpu"] = cpu
            if failed == [] and sel - own:
                failed, cpu = run_tests(repo, sel - own, {pkg_of(t) for t in sel - own})
                rec["test_cpu"] += cpu
            if failed == BUILD_FAILED:
                rec["outcome"] = "unviable"
            elif failed:
                rec["outcome"], rec["failed"] = "caught_selected", failed
            else:
                rec["outcome"] = "survived_selected"
        finally:
            subprocess.run(["git", "checkout", "--", m["file"]], cwd=repo, check=True)
        with open(out, "a") as f:
            f.write(json.dumps(rec) + "\n")
        print(i, rec["outcome"], rec["package"], rec["selected"], rec["full"], f"{rec['test_cpu']:.0f}s", flush=True)


if __name__ == "__main__":
    main()

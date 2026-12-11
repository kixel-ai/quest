"""Historical PR replay: for each first-parent commit (a squash-merged PR) after
the index's base, compare test CPU of moq's own affected-crate selection
(sh/rs/select.sh at that commit) against coverage-indexed selection.

Usage: replay.py REPLAY_CHECKOUT INDEX.json COSTS.json UNTIL_ISO OUT.jsonl

COSTS.json maps test id -> plain (uninstrumented) CPU seconds at base.

Selection variants per PR:
- pr: the PR's own diff (M^..M), its lines mapped back to base coordinates
  through base..M^; lines the drift changed map to the base lines that drift
  replaced (or both neighbours of a pure insertion).
- stale: the diff base..M, as a fresh-checkout implementation without line
  mapping would compute it (all drift since base included).
Fallbacks (both variants): a workspace-wide trigger (select.sh's list, e.g.
Cargo.lock) selects every test; a Rust line outside every indexed function,
a new Rust file, a file absent at base, a build script, a proc-macro crate, or
a non-Rust file select.sh maps to a crate selects select.sh's crate closure
for those files. Hunks touching only blank or `//` comment lines are skipped.
Each variant also reports `file`: the same but a Rust line outside every
indexed function selects the tests of every function in its file, and
`ideal`: only the tests of indexed functions the diff touches, with no
fallback at all (both unsound upper bounds on savings, not go/no-go inputs).
"""
import json, os, re, subprocess, sys

sys.path.insert(0, os.path.dirname(__file__))
from tia import Index

ALL_RE = re.compile(r"^(\.cargo/.*|sh/local\.(sh|ts)|Cargo\.(toml|lock)|clippy\.toml|rust-toolchain\.toml|rs/justfile|sh/rs/(select|platform|cross-lint|zig-(cc|c\+\+|ar)|nextest)\.sh|\.config/(nextest|hakari)\.toml)$")
TRIVIAL = re.compile(r"^\s*(//.*)?$")
TEST_ATTR = re.compile(r"^\+\s*#\[(?:[a-z_:]*::)?test\b")


def git(repo, *args):
    return subprocess.run(["git", *args], cwd=repo, capture_output=True, text=True, check=True).stdout


def hunks(repo, a, b, path):
    """[(old_start, old_len, new_start, new_len, minus_lines, plus_lines)] for one file."""
    out, cur = [], None
    for line in git(repo, "diff", "-U0", "--no-renames", a, b, "--", path).splitlines():
        m = re.match(r"^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@", line)
        if m:
            cur = [int(m[1]), int(m[2] or 1), int(m[3]), int(m[4] or 1), [], []]
            out.append(cur)
        elif cur and line.startswith("-") and not line.startswith("---"):
            cur[4].append(line[1:])
        elif cur and line.startswith("+") and not line.startswith("+++"):
            cur[5].append(line[1:])
    return out


def old_lines(h):
    os_, ol = h[0], h[1]
    return list(range(os_, os_ + ol)) if ol else [os_, os_ + 1]


def map_to_base(lines, drift):
    """Map lines of M^ to base through base..M^ hunks."""
    out = set()
    for n in lines:
        shift = 0
        for h in drift:
            ns, nl = h[2], h[3]
            if nl and ns <= n < ns + nl:
                out.update(old_lines(h))
                break
            if (ns + nl - 1 if nl else ns) < n:
                shift = (h[0] + h[1] - 1 if h[1] else h[0]) - (ns + nl - 1 if nl else ns)
        else:
            out.add(n + shift)
    return out


def select_crates(checkout, files):
    """sh/rs/select.sh's selection at the checkout's commit: 'ALL', or a set of crate names."""
    if not files:
        return set()
    script = open(os.path.join(checkout, "sh/rs/select.sh")).read()
    head, sep, _ = script.partition('\n    *) echo "rs: selecting $names" ;;\nesac\n')
    assert sep, "select.sh no longer prints its selection where expected"
    lst = os.path.join(checkout, ".git-tia-list")
    open(lst, "w").write("\n".join(files) + "\n")
    p = subprocess.run(["bash", "-c", head + sep, "select.sh", "test", lst], cwd=checkout, capture_output=True, text=True)
    os.remove(lst)
    if p.returncode:
        raise RuntimeError(p.stderr)
    last = p.stdout.strip().splitlines()[-1]
    if last == "rs: selecting the workspace":
        return "ALL"
    if last.startswith("rs: no crates affected"):
        return set()
    return set(last.removeprefix("rs: selecting ").split())


def main():
    checkout, index_p, costs_p, until, out = sys.argv[1:6]
    idx = Index(index_p)
    cost = json.load(open(costs_p))
    pkg_of = lambda t: t.split(" ")[0].split("::")[0]
    by_pkg = {}
    for t in idx.tests:
        by_pkg.setdefault(pkg_of(t), []).append(t)
    all_tests = set(idx.tests)
    base = idx.base
    meta = json.loads(git(checkout, "show", f"{base}:Cargo.toml") and subprocess.run(
        ["cargo", "metadata", "--format-version", "1", "--no-deps"], cwd=checkout, capture_output=True, check=True).stdout)
    procmacro = {os.path.relpath(os.path.dirname(p["manifest_path"]), meta["workspace_root"]) + "/"
                 for p in meta["packages"] if any("proc-macro" in t["kind"] for t in p["targets"])}
    base_files = set(git(checkout, "ls-tree", "-r", "--name-only", base).split())
    commits = git(checkout, "log", "--first-parent", "--reverse", "--format=%H %cI", f"--until={until}", f"{base}..origin/main").split("\n")
    done = {json.loads(l)["sha"] for l in open(out)} if os.path.exists(out) else set()

    def tests_of(crates):
        return all_tests if crates == "ALL" else {t for c in crates for t in by_pkg.get(c, [])}

    def selection(a, b, files, mapped_from):
        """Return {'policy': test set} for the diff a..b (lines mapped to base when mapped_from is set)."""
        sel, file_sel, fallback, file_fallback, why = set(), set(), [], [], {}
        trig = [f for f in files if ALL_RE.match(f)]
        if trig and not mapped_from:
            return {"function": all_tests, "file": all_tests, "ideal": all_tests}, {f: "all" for f in trig}
        everything = bool(trig)
        for f in files:
            if ALL_RE.match(f):
                everything = True
                why[f] = "all"
                continue
            if not f.endswith(".rs"):
                fallback.append(f)
                file_fallback.append(f)
                continue
            if f.endswith("/build.rs") or any(f.startswith(d) for d in procmacro) or f not in base_files:
                fallback.append(f)
                file_fallback.append(f)
                why[f] = "build/proc-macro" if f in base_files else "new-file"
                continue
            hs = [h for h in hunks(checkout, a, b, f) if not all(TRIVIAL.match(x) for x in h[4] + h[5])]
            lines = {n for h in hs for n in old_lines(h)}
            if mapped_from:
                lines = map_to_base(lines, hunks(checkout, base, mapped_from, f))
            t, unc = idx.lookup(f, lines)
            got = {idx.tests[i] for i in t}
            sel |= got
            file_sel |= got
            if unc:
                fallback.append(f)
                why[f] = sorted(unc)[:50]
                spans = idx.files.get(f, [])
                if spans:
                    file_sel |= {idx.tests[i] for s in spans for i in s[2]}
                else:
                    file_fallback.append(f)
        if everything:
            return {"function": all_tests, "file": all_tests, "ideal": sel}, why
        non_rust = [f for f in fallback if not f.endswith(".rs")]
        if select_crates(checkout, non_rust):
            why["non-rust"] = non_rust
        fb = select_crates(checkout, fallback)
        ffb = select_crates(checkout, file_fallback)
        return {"function": sel | tests_of(fb), "file": file_sel | tests_of(ffb), "ideal": sel}, why

    for line in commits:
        if not line:
            continue
        sha, date = line.split()
        if sha in done:
            continue
        parent = git(checkout, "rev-parse", f"{sha}^1").strip()
        files = git(checkout, "diff", "--name-only", "--no-renames", parent, sha).split()
        git(checkout, "checkout", "-q", "--detach", sha)
        baseline = select_crates(checkout, files)
        base_tests = tests_of(baseline)
        # New tests (absent from the base list) run under both; estimate each
        # at its crate's mean base cost.
        diff = git(checkout, "diff", "-U0", "--no-renames", parent, sha)
        new_tests = len([l for l in diff.splitlines() if TEST_ATTR.match(l)])
        files_since_base = git(checkout, "diff", "--name-only", "--no-renames", base, sha).split()
        pr, pr_fb = selection(parent, sha, files, parent)
        stale, stale_fb = selection(base, sha, files_since_base, None)
        c = lambda ts: sum(cost.get(t, 0.0) for t in ts)
        rec = dict(sha=sha, date=date, subject=git(checkout, "log", "-1", "--format=%s", sha).strip(),
                   files=len(files), baseline="ALL" if baseline == "ALL" else sorted(baseline),
                   baseline_tests=len(base_tests), baseline_cpu=c(base_tests), new_tests=new_tests,
                   pr_fallback=pr_fb, stale_fallback=sorted(stale_fb)[:50])
        for name, s in (("pr", pr), ("stale", stale)):
            for pol, ts in s.items():
                rec[f"{name}_{pol}_tests"] = len(ts)
                rec[f"{name}_{pol}_cpu"] = c(ts)
                # Selected tests outside the PR's affected crates (drift or index reach).
                rec[f"{name}_{pol}_outside"] = len(ts - base_tests)
        with open(out, "a") as f:
            f.write(json.dumps(rec) + "\n")
        print(sha[:10], date[:10], len(base_tests), f"{rec['baseline_cpu']:.0f}", f"{rec['pr_function_cpu']:.0f}", f"{rec['stale_function_cpu']:.0f}", rec["subject"][:60], flush=True)


if __name__ == "__main__":
    main()

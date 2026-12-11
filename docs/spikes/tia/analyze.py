"""Summarize the spike: PR replay savings and mutant recall.
Usage: analyze.py REPLAY.jsonl REST.jsonl MUTANT_RECORDS.jsonl..."""
import collections, datetime, json, math, statistics, sys


def cp_upper(k, n, conf=0.95):
    """One-sided Clopper-Pearson upper bound on a binomial rate (k of n)."""
    if k >= n:
        return 1.0
    lo, hi = k / n, 1.0
    for _ in range(100):
        mid = (lo + hi) / 2
        # P(X <= k | p=mid)
        cdf = sum(math.comb(n, j) * mid**j * (1 - mid) ** (n - j) for j in range(k + 1))
        lo, hi = (mid, hi) if cdf > 1 - conf else (lo, mid)
    return hi


replay_p, rest_p, *recs = sys.argv[1:]
rows = [json.loads(l) for l in open(replay_p)]
mean_test = 543.258902 / 12550
print(f"## PR replay ({len(rows)} first-parent commits)")
rust = [r for r in rows if r["baseline_tests"] > 0]
print(f"PRs selecting any Rust test under select.sh: {len(rust)}")
for var in ("pr_function", "pr_file", "pr_ideal", "stale_function"):
    base = sum(r["baseline_cpu"] + r["new_tests"] * mean_test for r in rust)
    tia = sum(min(r[f"{var}_cpu"], 10**9) + r["new_tests"] * mean_test for r in rust)
    per = [1 - (r[f"{var}_cpu"] + r["new_tests"] * mean_test) / (r["baseline_cpu"] + r["new_tests"] * mean_test) for r in rust]
    full = sum(1 for r in rust if r[f"{var}_cpu"] >= r["baseline_cpu"] - 1e-9)
    print(f"{var}: aggregate CPU savings {100 * (1 - tia / base):.1f}% ({tia:.0f} of {base:.0f} CPU-s); "
          f"median per-PR {100 * statistics.median(per):.1f}%; PRs with no saving {full}/{len(rust)}")
reasons = collections.Counter()
for r in rust:
    kinds = set()
    for f, why in r["pr_fallback"].items():
        kinds.add(why if isinstance(why, str) else "rust-line-outside-function")
    for k in kinds:
        reasons[k] += 1
print("PRs hitting each fallback (pr variant):", dict(reasons))
t0 = datetime.datetime.fromisoformat("2026-12-03T07:23:15+00:00")
by_day = collections.defaultdict(list)
for r in rust:
    by_day[(datetime.datetime.fromisoformat(r["date"]) - t0).days + 1].append(r)
for d in sorted(by_day):
    rr = by_day[d]
    b = sum(r["baseline_cpu"] for r in rr)
    print(f"  day {d}: {len(rr)} PRs, pr_function savings {100 * (1 - sum(r['pr_function_cpu'] for r in rr) / b):.1f}%, "
          f"stale_function savings {100 * (1 - sum(r['stale_function_cpu'] for r in rr) / b):.1f}%")

print("\n## Mutants")
m = {}
for f in recs:
    for l in open(f):
        r = json.loads(l)
        m[r["i"]] = r
rest = {}
for l in open(rest_p):
    r = json.loads(l)
    rest[r["i"]] = r
outcome = collections.Counter()
misses = []
for i, r in m.items():
    o = r["outcome"]
    if o == "survived_selected":
        o = rest[i]["outcome"] if i in rest else "pending"
        if o == "caught_rest":
            misses.append((r, rest[i]))
    outcome[o] += 1
print(f"sampled {len(m)}: {dict(outcome)}")
caught = outcome["caught_selected"] + outcome["caught_rest"]
# The sound policy falls back to the crate closure for a line outside every
# indexed function (nospan), so a rest catch there is still a catch.
for label, k in (("sound (function + fallback)", sum(1 for r, _ in misses if not r["nospan"])),
                 ("ideal (function only, no fallback)", len(misses))):
    if caught:
        print(f"{label}: defects {caught}; misses {k}; recall {100 * (1 - k / caught):.2f}%; "
              f"95% upper bound on miss rate {100 * cp_upper(k, caught):.2f}%")
for r, rr in misses:
    print("MISS", r["name"], "nospan" if r["nospan"] else "", r["selected"], rr["failed"][:5])
nospan_caught = sum(1 for r in m.values() if r["nospan"] and r["outcome"] == "caught_selected")
print(f"selected-caught with no indexed span: {nospan_caught}")

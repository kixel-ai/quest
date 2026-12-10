"""Scores the blind verdicts in grade/: per model, verdict counts and recall of the union of major issues."""
import collections, glob, json, os

here = os.path.dirname(os.path.abspath(__file__))
key = json.load(open(f"{here}/key.json"))
counts = collections.defaultdict(collections.Counter)
found = collections.defaultdict(set)
majors = set()
for arm in key.values():
    counts[arm]  # A model that reported nothing still gets a row.
for path in sorted(glob.glob(f"{here}/grade/*.verdict.json")):
    verdicts = json.load(open(path))["verdicts"]
    pr = os.path.basename(path).split(".")[0]
    packet = json.load(open(f"{here}/grade/{pr}.json"))

    def tally(arm, v):
        counts[arm][v["verdict"]] += 1
        if v["verdict"] == "major":
            majors.add((pr, v["issue"]))
            found[arm].add((pr, v["issue"]))

    for h in packet["historical"]:
        tally("historical (sol + opus)", verdicts[h["id"]])
    for label, findings in packet["reviewers"].items():
        arm = key[f"{pr}/{label}"]
        if findings == "FAILED":
            counts[arm]["failed"] += 1
            continue
        for f in findings:
            # Reviewer H's ids collide with the historical H1..; judges keyed them apart.
            ids = [f"H/{f['id']}", f"reviewer:H:{f['id']}"] if label == "H" and packet["historical"] else []
            tally(arm, next(verdicts[i] for i in ids + [f["id"]] if i in verdicts))

print(f"{'model':26}{'major':>6}{'minor':>6}{'invalid':>8}{'failed':>7}  recall")
for arm in sorted(counts, key=lambda a: -len(found[a])):
    c = counts[arm]
    print(f"{arm:26}{c['major']:6}{c['minor']:6}{c['invalid']:8}{c['failed']:7}  {len(found[arm])}/{len(majors)}")

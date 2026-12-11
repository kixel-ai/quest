"""Shared index lookup for the spike."""
import bisect, json

class Index:
    def __init__(self, path):
        d = json.load(open(path))
        self.base = d["base_sha"]
        self.tests = d["tests"]
        self.files = d["files"]  # path -> sorted [[ls, le, [test_idx]]]

    def lookup(self, path, lines):
        """Return (selected test idx set, lines with no enclosing function)."""
        spans = self.files.get(path, [])
        sel, uncovered = set(), set()
        for ln in lines:
            hit = False
            # spans are sorted by start; scan those starting at or before ln
            i = bisect.bisect_right(spans, [ln, float("inf")])
            for ls, le, t in spans[:i]:
                if le >= ln:
                    hit = True
                    sel.update(t)
            if not hit:
                uncovered.add(ln)
        return sel, uncovered

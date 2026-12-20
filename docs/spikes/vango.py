import re
import subprocess
from collections import defaultdict
from pathlib import Path
from statistics import median
from tempfile import TemporaryDirectory

commands = {
    "mir": "vango test --mir --no-cache",
    "native": "vango test --lib --no-cache --no-clippy",
    "nextest": "cargo nextest run --lib",
}
results = defaultdict(list)


def run(root, runner, name, expected, failure=False):
    cmd = [*commands[runner].split(), "-p", "sample", name]
    p = subprocess.run(
        ["/usr/bin/time", "-lp", *cmd],
        cwd=root,
        check=False,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
    )
    if (p.returncode != 0) != failure or expected not in p.stdout:
        raise RuntimeError(f"{cmd}: {p.returncode}\n{p.stdout}")
    match = re.search(
        r"^real ([\d.]+)\nuser ([\d.]+)\nsys ([\d.]+)\s+(\d+)  maximum resident",
        p.stdout,
        re.MULTILINE,
    )
    if not match:
        raise RuntimeError(p.stdout)
    wall, user, system, rss = match.groups()
    return float(wall), float(user) + float(system), int(rss) / 2**20


for trial in range(6):
    order = list(commands)
    offset = trial % 3
    order = order[offset:] + order[:offset]
    for runner in order if trial < 3 else reversed(order):
        with TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "Cargo.toml").write_text(
                '[package]\nname="sample"\nversion="0.1.0"\nedition="2021"\n'
            )
            (root / "src").mkdir()
            src = root / "src/lib.rs"
            for phase, n in [("cold", 3), ("edit", 4)]:
                src.write_text(f"""
fn square(x: i32) -> i32 {{ x * x }}
#[test] fn pure_zero() {{ assert_eq!(square(0), 0); }}
#[test] fn pure_signed() {{ assert_eq!(square(-{n}), {n * n}); }}
#[test] fn broken() {{ assert_eq!(square(3), 8); }}
#[test] fn threaded() {{ std::thread::spawn(|| {{}}).join().unwrap(); }}
""")
                expected = "tier=mir pass tests=2" if runner == "mir" else "2 passed"
                results[runner, phase].append(run(root, runner, "pure_", expected))
            if trial == 0:
                mir = runner == "mir"
                run(
                    root,
                    runner,
                    "broken",
                    'tests=1 kind="Panic"' if mir else "1 failed",
                    True,
                )
                run(
                    root,
                    runner,
                    "threaded",
                    'tests=0 kind="Refusal"' if mir else "1 passed",
                    mir,
                )
                if mir:
                    run(root, runner, "absent", "tier=mir pass tests=0")

for key, rows in results.items():
    print(
        *key, *(f"{median(xs):.3f} ({min(xs):.2f}–{max(xs):.2f})" for xs in zip(*rows))
    )

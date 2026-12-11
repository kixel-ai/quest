#!/nix/store/8300vahrrhky5gal8kxgxgaqjc1rwwpv-python3-3.14.10/bin/python3 -IS
"""Cargo target runner for nextest: run one test process, log its CPU (rusage of
it and everything it waited on), and when TIA_PROF is set, route every LLVM
profile written by it or any process it spawns into a per-test directory.
Log line: binary \t test \t exit \t cpu_seconds \t wall_seconds \t dir"""
import os, re, sys, time

argv = sys.argv[1:]
name = next((argv[i + 1] for i, a in enumerate(argv[:-1]) if a == "--exact"), None)
env = dict(os.environ)
d = ""
if name and env.get("TIA_PROF"):
    key = os.path.basename(argv[0]) + "__" + re.sub(r"[^A-Za-z0-9_]", "_", name)
    d = os.path.join(env["TIA_PROF"], key)
    os.makedirs(d, exist_ok=True)
    env["LLVM_PROFILE_FILE"] = os.path.join(d, "%p-%m.profraw")
t0 = time.monotonic()
pid = os.fork()
if pid == 0:
    try:
        os.execvpe(argv[0], argv, env)
    finally:
        os._exit(127)
_, status, ru = os.wait4(pid, 0)
wall = time.monotonic() - t0
# Include grandchildren the test reaped (spawned binaries).
ch = __import__("resource").getrusage(__import__("resource").RUSAGE_CHILDREN)
cpu = ch.ru_utime + ch.ru_stime
rc = os.waitstatus_to_exitcode(status)
if d:
    # Keep only a sparse merged profile per test: raw profiles hold every
    # counter of the binary (MBs each), the sparse merge only executed ones.
    import glob, subprocess
    raws = glob.glob(os.path.join(d, "*.profraw"))
    if raws:
        subprocess.run([env["TIA_LLVM"] + "/llvm-profdata", "merge", "-sparse", "-o", d + ".profdata", *raws], check=True)
    for r in raws:
        os.remove(r)
    os.rmdir(d)
if name:
    with open(env["TIA_LOG"], "a") as f:
        f.write(f"{argv[0]}\t{name}\t{rc}\t{cpu:.6f}\t{wall:.6f}\t{d}\n")
sys.exit(rc if rc >= 0 else 128 - rc)

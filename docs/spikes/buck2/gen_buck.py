#!/usr/bin/env python3
"""Generate third-party/Cargo.toml and first-party BUCK files from `cargo metadata`.

Each first-party crate gets one library target built with the workspace-unified feature set
(cargo metadata's resolve), a unit-test target, one target per integration test, and one per
example. Benches are skipped, as `cargo nextest run` skips them by default.
"""
import json, os, subprocess, sys
from collections import defaultdict

root = os.path.abspath(sys.argv[1] if len(sys.argv) > 1 else ".")
meta = json.loads(subprocess.check_output(
    ["cargo", "metadata", "--format-version", "1", "--locked",
     "--filter-platform", "x86_64-unknown-linux-gnu"], cwd=root))
pkgs = {p["id"]: p for p in meta["packages"]}
nodes = {n["id"]: n for n in meta["resolve"]["nodes"]}
members = set(meta["workspace_members"])

def is_local(pid): return pkgs[pid]["source"] is None

# Third-party direct deps of any member, any kind, with unified features.
direct = {}
for m in members:
    for d in nodes[m]["deps"]:
        if not is_local(d["pkg"]):
            direct[d["pkg"]] = pkgs[d["pkg"]]
by_name = defaultdict(list)
for pid, p in direct.items():
    by_name[p["name"]].append(pid)
alias = {}
for name, pids in by_name.items():
    for pid in pids:
        v = pkgs[pid]["version"]
        alias[pid] = name if len(pids) == 1 else f"{name}-{v.split('.')[0] if not v.startswith('0.') else '0.' + v.split('.')[1]}"

lines = ['[workspace]', '', '[package]', 'name = "third-party-root"', 'version = "0.0.0"', 'edition = "2024"', 'publish = false',
         '', '[lib]', 'path = "top.rs"', '', '[dependencies]']
for pid in sorted(alias, key=lambda p: alias[p]):
    p = pkgs[pid]
    feats = sorted(nodes[pid]["features"])
    lines.append(f'{alias[pid]} = {{ package = "{p["name"]}", version = "={p["version"]}", default-features = false, features = {json.dumps(feats)} }}')
os.makedirs(f"{root}/third-party", exist_ok=True)
open(f"{root}/third-party/Cargo.toml", "w").write("\n".join(lines) + "\n")
open(f"{root}/third-party/top.rs", "w").write("")

def label(pid):
    p = pkgs[pid]
    if is_local(pid):
        d = os.path.relpath(os.path.dirname(p["manifest_path"]), root)
        return f"//{d}:{p['name']}"
    return f"//third-party:{alias[pid]}"

def lib_target(pid):
    return next((t for t in pkgs[pid]["targets"] if set(t["kind"]) & {"lib", "proc-macro", "rlib"}), None)

def deps_for(pid, kinds):
    plain, named = [], {}
    for d in nodes[pid]["deps"]:
        if d["pkg"] == pid:
            continue  # self dev-dependency only turns on features, which the unified set has
        if not any((k["kind"] or "normal") in kinds for k in d["dep_kinds"]):
            continue
        lt = lib_target(d["pkg"])
        if lt is None:
            continue
        if d["name"] == lt["name"].replace("-", "_"):
            plain.append(label(d["pkg"]))
        else:
            named[d["name"]] = label(d["pkg"])
    return sorted(set(plain)), named

def q(x): return json.dumps(x)

for pid in sorted(members, key=lambda p: pkgs[p]["name"]):
    p = pkgs[pid]
    d = os.path.dirname(p["manifest_path"])
    rel = os.path.relpath(d, root)
    name, ed = p["name"], p["edition"]
    feats = sorted(nodes[pid]["features"])
    env = {"CARGO_MANIFEST_DIR": rel, "CARGO_PKG_NAME": name, "CARGO_PKG_VERSION": p["version"],
           "CARGO_CRATE_NAME": name.replace("-", "_")}
    srcs = 'glob(["**/*"], exclude = ["BUCK", "target/**", "fuzz/**", "benches/**"])'
    out = []
    lt = lib_target(pid)
    ndeps, nnamed = deps_for(pid, {"normal"})
    adeps, anamed = deps_for(pid, {"normal", "dev"})
    def rel_root(path): return os.path.relpath(path, d)
    if lt:
        out.append(f"""rust_library(
    name = {q(name)},
    crate = {q(lt['name'].replace('-', '_'))},
    crate_root = {q(rel_root(lt['src_path']))},
    srcs = {srcs},
    edition = {q(ed)},
    features = {q(feats)},
    proc_macro = {"proc-macro" in lt["kind"]},
    deps = {q(ndeps)},
    named_deps = {q(nnamed)},
    env = {q(env)},
    visibility = ["PUBLIC"],
)
""")
        if lt.get("test", True):
            out.append(f"""rust_test(
    name = {q(name + "-unittest")},
    crate = {q(lt['name'].replace('-', '_'))},
    crate_root = {q(rel_root(lt['src_path']))},
    srcs = {srcs},
    edition = {q(ed)},
    features = {q(feats)},
    deps = {q(adeps)},
    named_deps = {q(anamed)},
    env = {q(env)},
)
""") if "proc-macro" not in lt["kind"] else out.append(f"""rust_test(
    name = {q(name + "-unittest")},
    crate = {q(lt['name'].replace('-', '_'))},
    crate_root = {q(rel_root(lt['src_path']))},
    srcs = {srcs},
    edition = {q(ed)},
    features = {q(feats)},
    deps = {q(adeps)},
    named_deps = {q(anamed)},
    rustc_flags = ["--extern", "proc_macro"],
    env = {q(env)},
)
""")
    self_dep = [f":{name}"] if lt else []
    for t in p["targets"]:
        kind = t["kind"][0]
        if kind not in ("test", "example", "bin"):
            continue
        if not set(t.get("required-features", [])) <= set(feats):
            continue
        if name == "kio-macros" and t["name"] == "ui":
            continue  # trybuild shells out to Cargo; excluded from both sides of the spike
        rule = "rust_test" if kind == "test" else "rust_binary"
        out.append(f"""{rule}(
    name = {q(f"{name}-{kind}-{t['name']}")},
    crate = {q(t['name'].replace('-', '_'))},
    crate_root = {q(rel_root(t['src_path']))},
    srcs = {srcs},
    edition = {q(ed)},
    features = {q(feats)},
    deps = {q(sorted(set(adeps + self_dep)))},
    named_deps = {q(anamed)},
    env = {q(env)},
)
""")
    open(f"{d}/BUCK", "w").write("# @generated by gen_buck.py\n\n" + "\n".join(out))
print(f"{len(members)} crates, {len(alias)} direct third-party deps")

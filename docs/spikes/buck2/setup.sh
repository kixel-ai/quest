#!/usr/bin/env bash
# Build the spike's scratch checkout: moq at a pinned commit, trimmed to the kio/moq-net slice,
# with a quest.toml for the Cargo side and Buck2 + reindeer files for the Buck2 side.
# Usage: setup.sh <moq clone URL or path> <new directory>
# Needs nix; changes nothing outside <new directory> except Nix and Cargo caches.
set -euo pipefail

src=$1
dest=$2
commit=2a6256fba7
here=$(dirname "$(realpath "$0")")
slice=(bench-harness kio kio/macros kongest moq-json moq-loc moq-msf moq-net moq-stats test-env)

git clone -q --no-checkout "$src" "$dest"
git -C "$dest" checkout -q "$commit"
dest=$(realpath "$dest")
cd "$dest"

# One workspace of the slice. workspace-hack (cargo hakari) lists the whole workspace's
# third-party graph, so both sides drop it to build the same crates.
python3 - "${slice[@]}" <<'EOF'
import sys
s = open("Cargo.toml").read()
start, end = s.index("[workspace]"), s.index("[workspace.package]")
members = "".join(f'    "rs/{c}",\n' for c in sorted(sys.argv[1:]))
open("Cargo.toml", "w").write(s[:start] + f'[workspace]\nmembers = [\n{members}]\nresolver = "3"\n\n' + s[end:])
s = open(".config/nextest.toml").read()
head, rest = s.split("[[profile.default.overrides]]", 1)
open(".config/nextest.toml", "w").write(head + "# Spike: overrides for crates outside the slice removed.\n\n" + rest[rest.index("[test-groups]"):])
EOF
for crate in "${slice[@]}"; do sed -i '/^workspace-hack = /d' "rs/$crate/Cargo.toml"; done

# trybuild runs Cargo itself, so its UI test is left out on both sides.
cat >quest.toml <<'EOF'
# Spike baseline: one cached nextest run per crate of the trimmed slice.
[repo]
invalidate_all = ["flake.nix", "flake.lock", "nix/", "rust-toolchain.toml"]

[tasks.test]
tier = "gate"
cargo = true
run = 'cargo nextest run --locked -p "$QUEST_CRATE" --no-tests=pass -E "not (package(kio-macros) and binary(ui))"'
EOF

touch .buckroot
echo '/buck-out' >>.gitignore
cat >.buckconfig <<'EOF'
[cells]
  root = .
  prelude = prelude
  toolchains = toolchains
  none = none

[cell_aliases]
  config = prelude
  ovr_config = prelude
  fbcode = none
  fbsource = none
  fbcode_macros = none
  buck = none

[external_cells]
  prelude = bundled

[parser]
  target_platform_detector_spec = target:root//...->prelude//platforms:default \
    target:prelude//...->prelude//platforms:default \
    target:toolchains//...->prelude//platforms:default

[build]
  execution_platforms = prelude//platforms:default

[rust]
  default_edition = 2024
  remap_src_paths = yes

[project]
  ignore = .git, target, js, node_modules
EOF
mkdir -p toolchains
cat >toolchains/BUCK <<'EOF'
load("@prelude//tests:test_toolchain.bzl", "noop_test_toolchain")
load("@prelude//toolchains:cxx.bzl", "system_cxx_toolchain")
load("@prelude//toolchains:genrule.bzl", "system_genrule_toolchain")
load("@prelude//toolchains:python.bzl", "remote_python_toolchain", "system_python_bootstrap_toolchain")
load("@prelude//toolchains:remote_test_execution.bzl", "remote_test_execution_toolchain")
load("@prelude//toolchains:rust.bzl", "system_rust_toolchain")
load("@prelude//toolchains:zip_file.bzl", "zip_file_toolchain")

# rustc, cc, and python come from the Nix dev shell's PATH.
system_cxx_toolchain(
    name = "cxx",
    compiler = "cc",
    cxx_compiler = "c++",
    linker = "c++",
    archiver = "ar",
    compiler_type = "gcc",
    visibility = ["PUBLIC"],
)
system_genrule_toolchain(name = "genrule", visibility = ["PUBLIC"])
remote_python_toolchain(name = "python", bootstrap = False, visibility = ["PUBLIC"])
system_python_bootstrap_toolchain(name = "python_bootstrap", visibility = ["PUBLIC"])
remote_test_execution_toolchain(name = "remote_test_execution", visibility = ["PUBLIC"])
noop_test_toolchain(name = "test", visibility = ["PUBLIC"])
zip_file_toolchain(name = "zip_file", visibility = ["PUBLIC"])

# Matches the workspace's dev profile: opt-level 0 with line tables only.
system_rust_toolchain(
    name = "rust",
    default_edition = "2024",
    rustc_flags = ["-Cdebuginfo=line-tables-only"],
    visibility = ["PUBLIC"],
)
EOF
cat >reindeer.toml <<'EOF'
third_party_dir = "third-party"
precise_srcs = true

[platform.linux-x86_64]
target = "x86_64-unknown-linux-gnu"

[buck]
file_name = "BUCK"
rust_library = "cargo.rust_library"
rust_binary = "cargo.rust_binary"
buildscript_genrule = "buildscript_run"
cxx_library = "cxx_library"
buckfile_imports = """
load("@prelude//rust:cargo_buildscript.bzl", "buildscript_run")
load("@prelude//rust:cargo_package.bzl", "cargo")
"""
EOF

# The dev shell for cargo and rustc, and a pinned reindeer and buck2 beside it.
nix print-dev-env --accept-flake-config >"$dest.env.sh"
{
    echo "export B2=$(nix build --no-link --print-out-paths nixpkgs#buck2)/bin/buck2"
    echo "export RD=$(nix build --no-link --print-out-paths nixpkgs#reindeer)/bin/reindeer"
} >>"$dest.env.sh"
# shellcheck disable=SC1090
source "$dest.env.sh"
real_cargo=$(dirname "$(readlink -f "$(command -v rustc)")")/cargo

# Prune Cargo.lock to the slice, keeping every version.
"$real_cargo" metadata --format-version 1 >/dev/null
python3 "$here/gen_buck.py" .
cp Cargo.lock third-party/Cargo.lock
"$real_cargo" metadata --format-version 1 --manifest-path third-party/Cargo.toml >/dev/null

# Fixups: Cargo's CARGO_PKG_* variables for every crate, alloca's C file as a Buck library
# (its build script compiles it relative to a working directory Buck leaves empty), and
# zlib-rs at opt-level 3 as the workspace's dev profile has it.
awk '/^name =/{gsub(/"/,"",$3); print $3}' third-party/Cargo.lock | sort -u | while read -r name; do
    [[ $name == third-party-root ]] && continue
    mkdir -p "third-party/fixups/$name"
    echo 'cargo_env = true' >"third-party/fixups/$name/fixups.toml"
done
cat >>third-party/fixups/alloca/fixups.toml <<'EOF'
buildscript.run = false

[[cxx_library]]
name = "calloca"
srcs = ["alloca.c"]
compiler_flags = ["-O2"]
EOF
echo 'rustc_flags = ["-Copt-level=3"]' >>third-party/fixups/zlib-rs/fixups.toml

# Run every other build script as Cargo would: reindeer names each crate it needs a choice for.
buckify() { "$RD" --cargo-path "$real_cargo" --rustc-path "$(command -v rustc)" buckify 2>&1; }
for crate in $(buckify | sed -n 's|.*fixups/\([^/]*\)/fixups.toml does not say.*|\1|p'); do
    echo 'buildscript.run = true' >>"third-party/fixups/$crate/fixups.toml"
done
if buckify | grep 'does not say'; then
    echo "setup.sh: build scripts still lack fixups" >&2
    exit 1
fi
git add -A
git -c user.name=spike -c user.email=spike@localhost commit -qm "spike: kio/moq-net slice with quest.toml and Buck2"
echo "$dest ready; environment in $dest.env.sh"

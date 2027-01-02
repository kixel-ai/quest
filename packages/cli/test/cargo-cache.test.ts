// Fail-closed Cargo cache key checks across Cargo config files and keyed Cargo environment variables.

import { expect, test } from "bun:test";
import { cargoConfigInputs } from "../src/ci/cargo-cache";
import { tempDir } from "./fixture";
import { posix, ran, repository, runIn, write } from "./test-shared";

const top = "/work/repo";
const config = (toml: string): [string, string][] => [["repo:config.toml", toml]];

test("bare relative rustflags and rustdocflags in Cargo config fail closed", () => {
	for (const toml of [
		'[build]\nrustflags = ["-L", "libs"]\n',
		'[build]\nrustflags = ["--sysroot", "sysroot"]\n',
		'[build]\nrustflags = "-L libs"\n',
		'[build]\nrustflags = "--sysroot=sysroot"\n',
		'[build]\nrustflags = ["-C", "link-arg=-Tscript.ld"]\n',
		'[build]\nrustflags = ["-C", "linker=my-linker"]\n',
		'[build]\nrustflags = ["-C", "target-cpu=native"]\n',
		'[build]\nrustflags = ["@args"]\n',
		'[build]\nrustflags = ["-D"]\n',
		'[build]\nrustflags = ["-D", "-L"]\n',
		'[build]\nrustdocflags = ["--html-in-header", "header"]\n',
		'[target.x86_64-unknown-linux-gnu]\nrustflags = ["-L", "libs"]\n',
		'[target.x86_64-unknown-linux-gnu.foo]\nrustc-flags = "-l foo"\n',
		'[target.x86_64-unknown-linux-gnu.foo]\nrustc-cdylib-link-arg = ["-Wl,--export-dynamic"]\n',
	])
		expect(cargoConfigInputs(top, config(toml)), toml).toEqual({ uncached: expect.any(String) });
});

test("known non-path compiler flags in Cargo config remain cacheable", () => {
	for (const toml of [
		"[build]\nrustflags = []\n",
		'[build]\nrustflags = ""\n',
		'[build]\nrustflags = ["-D", "warnings"]\n',
		'[build]\nrustflags = "-W clippy::all --cfg feature_flag"\n',
		'[build]\nrustflags = ["--cap-lints=warn", "-A", "dead_code", "-F", "unsafe_code"]\n',
		'[build]\nrustflags = ["-C", "link-arg=-lm", "-C", "link-arg=-fuse-ld=mold", "-C", "link-arg=-Wl,--as-needed", "-C", "opt-level=2", "-C", "debuginfo=2", "-C", "split-debuginfo=unpacked", "-C", "relocation-model=pic", "-C", "symbol-mangling-version=v0", "-C", "target-cpu=x86-64-v3"]\n',
		'[build]\nrustdocflags = ["-D", "warnings"]\n',
		'[target.x86_64-unknown-linux-gnu.foo]\nrustc-flags = ""\n',
		"[target.x86_64-unknown-linux-gnu.foo]\nrustc-cdylib-link-arg = []\n",
	])
		expect(cargoConfigInputs(top, config(toml)), toml).toEqual([]);
});

test.if(posix)("bare relative Cargo flag and path environment variables fail closed from every source", async () => {
	const dir = repository({
		"flake.nix": "{}",
		"Cargo.toml": "[workspace]\nmembers = []\n",
		"quest.toml": [
			'[tests.cargo]\ntier = "pr"\nrun = \'echo "cargo flags=$RUSTFLAGS"\'\ninputs = ["Cargo.toml"]\n',
			'[tests.envflag]\ntier = "pr"\nrun = "echo envflag"\ninputs = ["Cargo.toml"]\nenvironment = { RUSTFLAGS = "-L libs" }\n',
			'[tests.plain]\ntier = "pr"\nrun = "echo plain"\npaths = ["flake.nix"]\n',
		].join("\n"),
	});
	const cache = { XDG_CACHE_HOME: tempDir() };

	// Caller environment: unsafe bare relative flags and local path/linker overrides fail closed,
	// while still passing caller flags through over the dev shell's RUSTFLAGS.
	for (const extra of [
		{ RUSTFLAGS: "-D warnings -L libs" },
		{ RUSTFLAGS: "--sysroot sysroot" },
		{ RUSTDOCFLAGS: "--html-in-header header" },
		{ CARGO_ENCODED_RUSTFLAGS: "-L\x1flibs" },
		{ CARGO_BUILD_RUSTFLAGS: "-L libs" },
		{ CARGO_BUILD_RUSTDOCFLAGS: "--html-in-header header" },
		{ CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUSTFLAGS: "-L libs" },
		{ CARGO_PROFILE_DEV_RUSTFLAGS: "-L libs" },
		{ CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_LINKER: "./tools/ld" },
		{ CARGO_BUILD_TARGET: "custom.json" },
	]) {
		const out = await runIn(dir, { only: ["cargo"], all: true, cache: true }, { ...cache, ...extra });
		expect(out.code, out.stderr).toBe(0);
		expect(out.stderr, JSON.stringify(extra)).toContain("quest: cargo is not cached, since");
		const expectedFlags = "RUSTFLAGS" in extra ? extra.RUSTFLAGS : "--cfg=shell";
		expect(ran(out), JSON.stringify(extra)).toEqual([`cargo | cargo flags=${expectedFlags}`]);
	}

	// Task environment: RUSTFLAGS = "-L libs" fails closed.
	const taskEnv = await runIn(dir, { only: ["envflag"], all: true, cache: true }, cache);
	expect(taskEnv.code, taskEnv.stderr).toBe(0);
	expect(taskEnv.stderr).toContain("quest: envflag is not cached, since");

	// Dev shell hook: RUSTFLAGS = "--sysroot sysroot" fails closed.
	write(dir, { ".git/stub-rustflags": "--sysroot sysroot" });
	const shellFlag = await runIn(
		dir,
		{ only: ["cargo"], all: true, cache: true },
		{ ...cache, QUEST_NO_SHELL_ENV_CACHE: "1" },
	);
	expect(shellFlag.code, shellFlag.stderr).toBe(0);
	expect(shellFlag.stderr).toContain("quest: cargo is not cached, since");
	write(dir, { ".git/stub-rustflags": "-D warnings" });

	// Portable flags in env vars remain cacheable and hit on rerun.
	for (const extra of [
		{ RUSTFLAGS: "-D warnings" },
		{ CARGO_ENCODED_RUSTFLAGS: "-D\x1fwarnings" },
		{ CARGO_ENCODED_RUSTFLAGS: "" },
		{ CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUSTFLAGS: "-D warnings" },
		{ CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_LINKER: "lld" },
		{ CARGO_BUILD_TARGET: "x86_64-unknown-linux-gnu" },
	]) {
		const runCache = { XDG_CACHE_HOME: tempDir(), QUEST_NO_SHELL_ENV_CACHE: "1" };
		const first = await runIn(dir, { only: ["cargo"], all: true, cache: true }, { ...runCache, ...extra });
		expect(first.code, first.stderr).toBe(0);
		expect(first.stderr, JSON.stringify(extra)).not.toContain("is not cached");
		const second = await runIn(dir, { only: ["cargo"], all: true, cache: true }, { ...runCache, ...extra });
		expect(second.stderr, JSON.stringify(extra)).toContain("cached (hit) cargo");
	}

	// A task that does not use Cargo is unaffected by caller RUSTFLAGS.
	const plainCache = { XDG_CACHE_HOME: tempDir(), QUEST_NO_SHELL_ENV_CACHE: "1", RUSTFLAGS: "-L libs" };
	expect((await runIn(dir, { only: ["plain"], all: true, cache: true }, plainCache)).code).toBe(0);
	expect((await runIn(dir, { only: ["plain"], all: true, cache: true }, plainCache)).stderr).toContain(
		"cached (hit) plain",
	);
});

test.if(posix)(
	"Cargo cache bypass preserves caller flags across setup/producers without stripping caller env on unrelated bypasses",
	async () => {
		const dir = repository({
			"flake.nix": "{}",
			"Cargo.toml": "[workspace]\nmembers = []\n",
			"quest.toml": [
				'[setup.prep]\ninputs = ["Cargo.toml"]\nrun = \'echo "prep flags=$RUSTFLAGS db=$DATABASE_URL"\'\n',
				'[tests.build]\ntier = "pr"\nafter = ["prep"]\ninputs = ["Cargo.toml"]\nrun = \'echo "build flags=$RUSTFLAGS db=$DATABASE_URL"\'\n',
				'[tests.cargo]\ntier = "pr"\nafter = ["build"]\ninputs = ["Cargo.toml"]\nrun = \'echo "cargo flags=$RUSTFLAGS db=$DATABASE_URL"\'\n',
				"[setup.host_prep]\nnix = false\nrun = 'echo \"host_prep db=$DATABASE_URL\"'\n",
				'[tests.after_host]\ntier = "pr"\nafter = ["host_prep"]\nrun = \'echo "after_host db=$DATABASE_URL"\'\n',
				'[tests.uses_base]\ntier = "pr"\nrun = \'echo "uses_base base=$QUEST_BASE db=$DATABASE_URL"\'\n',
			].join("\n"),
		});
		const env = {
			XDG_CACHE_HOME: tempDir(),
			DATABASE_URL: "postgres://local",
			RUSTFLAGS: "-D warnings -L libs",
		};

		// Setup step, uncached producer test, and dependent cached test all receive caller's RUSTFLAGS and DATABASE_URL.
		const chain = await runIn(dir, { only: ["cargo"], all: true, cache: true }, env);
		expect(chain.code, chain.stderr).toBe(0);
		expect(chain.stderr).toContain("quest: cargo is not cached, since");
		expect(ran(chain)).toEqual([
			"build | build flags=-D warnings -L libs db=postgres://local",
			"cargo | cargo flags=-D warnings -L libs db=postgres://local",
			"prep  | prep flags=-D warnings -L libs db=postgres://local",
		]);

		// Unrelated uncached reasons (after a host step, or reading $QUEST_BASE) still keep the caller's environment.
		const hostAfter = await runIn(
			dir,
			{ only: ["after_host"], all: true, cache: true },
			{ XDG_CACHE_HOME: tempDir(), DATABASE_URL: "postgres://local" },
		);
		expect(hostAfter.code, hostAfter.stderr).toBe(0);
		expect(hostAfter.stderr).toContain("after_host is not cached, since it runs after host_prep");
		expect(ran(hostAfter)).toEqual([
			"after_host | after_host db=postgres://local",
			"host_prep  | host_prep db=postgres://local",
		]);

		const baseTask = await runIn(
			dir,
			{ only: ["uses_base"], all: true, cache: true },
			{ XDG_CACHE_HOME: tempDir(), DATABASE_URL: "postgres://local" },
		);
		expect(baseTask.code, baseTask.stderr).toBe(0);
		expect(baseTask.stderr).toContain("uses_base is not cached, since its run reads QUEST_TIER or QUEST_BASE");
		expect(ran(baseTask)).toEqual(["uses_base | uses_base base= db=postgres://local"]);
	},
);

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "bun:test";

import {
	BIOME_BASE,
	EDITORCONFIG,
	RUSTFMT,
	TSCONFIG_BASE,
	configDriftFindings,
	configInvariantFindings,
	detectRepo,
	hasManagedConfigs,
} from "../packages/core/src/core";
import { LARGE_BINARY_LIMIT, formatLintFinding, lintRepo } from "../packages/cli/src/lint";
import { main } from "../packages/cli/src/main";
import { scaffoldRepo } from "../packages/cli/src/scaffold";
import { init, repoCheckout, stubFindings } from "../packages/cli/src/setup";
import { tempDir } from "./fixture";
import { stubEnv } from "./stubs";

function runCli(argv: string[]): { code: number; stdout: string; stderr: string } {
	let stdout = "";
	let stderr = "";
	const result = main(argv, {
		stdout: (text) => {
			stdout += text;
		},
		stderr: (text) => {
			stderr += text;
		},
	});
	if (typeof result !== "number") throw new Error(`expected sync CLI exit for ${argv.join(" ")}`);
	return { code: result, stdout, stderr };
}

test("init --configs auto-detects languages, refuses unmanaged files without --force, and catches drift", () => {
	const dir = tempDir();
	writeFileSync(join(dir, "flake.nix"), "{ }\n");
	writeFileSync(
		join(dir, "Cargo.toml"),
		'[package]\nname = "demo"\nversion = "0.1.0"\nedition = "2024"\n[lints.clippy]\nallow_attributes_without_reason = "warn"\n[profile.dev]\ndebug = "line-tables-only"\n',
	);
	writeFileSync(join(dir, "package.json"), "{}\n");
	writeFileSync(join(dir, "biome.jsonc"), '{ "extends": ["./.quest/biome-base.jsonc"] }\n');
	writeFileSync(join(dir, "tsconfig.json"), '{ "extends": "./.quest/tsconfig.json" }\n');
	mkdirSync(join(dir, ".github", "workflows"), { recursive: true });
	writeFileSync(join(dir, ".editorconfig"), "root = true\n");
	writeFileSync(join(dir, ".gitattributes"), "* text=auto\n*.bat text eol=crlf\n");

	// Having `.quest/large-files.allow` alone must NOT opt the repository into managed configs.
	mkdirSync(join(dir, ".quest"), { recursive: true });
	writeFileSync(join(dir, ".quest/large-files.allow"), "# allowlist\n");
	expect(hasManagedConfigs(repoCheckout(dir))).toBe(false);
	expect(configDriftFindings(repoCheckout(dir))).toEqual([]);

	// Unmanaged .editorconfig refuses without --force and leaves the directory untouched.
	expect(() => init(dir, { configs: true })).toThrow(".editorconfig exists and is not managed by quest");
	expect(hasManagedConfigs(repoCheckout(dir))).toBe(false);

	// With --force, all auto-detected managed configs are written and idempotent on rerun.
	const changes = init(dir, { configs: true, force: true });
	expect(changes).toContain(".editorconfig");
	expect(changes).toContain(".envrc");
	expect(changes).toContain(".rustfmt.toml");
	expect(changes).toContain(".quest/biome-base.jsonc");
	expect(changes).toContain(".quest/tsconfig.json");
	expect(readFileSync(join(dir, ".editorconfig"), "utf8")).toBe(EDITORCONFIG);
	expect(readFileSync(join(dir, ".rustfmt.toml"), "utf8")).toBe(RUSTFMT);
	expect(readFileSync(join(dir, ".quest/biome-base.jsonc"), "utf8")).toBe(BIOME_BASE);
	expect(readFileSync(join(dir, ".quest/tsconfig.json"), "utf8")).toBe(TSCONFIG_BASE);
	// `* text=auto eol=lf` must come BEFORE existing repo exceptions so it never overrides `*.bat eol=crlf`.
	const attrs = readFileSync(join(dir, ".gitattributes"), "utf8");
	expect(attrs.indexOf("* text=auto eol=lf")).toBeLessThan(attrs.indexOf("*.bat text eol=crlf"));
	expect(attrs).toContain("quest/**/*.md merge=quest");
	expect(detectRepo(repoCheckout(dir))).toEqual({
		rust: true,
		ts: true,
		biome: true,
		python: false,
		nix: true,
		github: true,
	});
	expect(init(dir)).toEqual([]);
	expect(stubFindings(dir)).toEqual([]);

	// Drifting a managed config fails stubFindings / configDriftFindings, and plain `init` restores it.
	writeFileSync(join(dir, ".rustfmt.toml"), "# Managed by quest init\nhard_tabs = false\n");
	expect(configDriftFindings(repoCheckout(dir))).toEqual([
		".rustfmt.toml: has drifted from quest's managed config; run `quest init` and commit the result",
	]);
	expect(stubFindings(dir)).toContain(
		".rustfmt.toml: has drifted from quest's managed config; run `quest init` and commit the result",
	);
	expect(init(dir)).toEqual([".rustfmt.toml"]);
	expect(stubFindings(dir)).toEqual([]);

	// Removing biome.jsonc, Cargo.toml, and flake.nix retires all formerly managed files.
	rmSync(join(dir, "biome.jsonc"));
	rmSync(join(dir, "Cargo.toml"));
	rmSync(join(dir, "flake.nix"));
	const retired = init(dir);
	expect(retired).toContain(".quest/biome-base.jsonc");
	expect(retired).toContain(".rustfmt.toml");
	expect(retired).toContain(".envrc");
	expect(existsSync(join(dir, ".quest/biome-base.jsonc"))).toBe(false);
	expect(existsSync(join(dir, ".rustfmt.toml"))).toBe(false);
	expect(existsSync(join(dir, ".envrc"))).toBe(false);
});

test.skipIf(process.platform === "win32")("managed config writes refuse symlinked parent directories", () => {
	const dir = tempDir();
	const outside = tempDir();
	writeFileSync(join(dir, "package.json"), "{}\n");
	writeFileSync(join(dir, "biome.jsonc"), '{ "extends": ["./.quest/biome-base.jsonc"] }\n');
	symlinkSync(outside, join(dir, ".quest"));
	expect(() => init(dir, { configs: true })).toThrow(".quest is not a real directory");
	expect(existsSync(join(outside, "biome-base.jsonc"))).toBe(false);
});

test("configInvariantFindings catches Rust, Biome, TypeScript, and Dependabot drift", () => {
	const dir = tempDir();
	writeFileSync(join(dir, "flake.nix"), 'inputs.nixpkgs.follows = "quest/nixpkgs";\n');
	writeFileSync(join(dir, "Cargo.toml"), '[package]\nname = "bad"\nversion = "0.1.0"\n');
	writeFileSync(join(dir, "rustfmt.toml"), "hard_tabs = true\n");
	mkdirSync(join(dir, ".config"), { recursive: true });
	writeFileSync(join(dir, ".config/nextest.toml"), "[profile.default]\nretries = 2\n");
	writeFileSync(join(dir, "deny.toml"), '[advisories]\nyanked = "warn"\n');
	writeFileSync(join(dir, "package.json"), "{}\n");
	writeFileSync(join(dir, "biome.jsonc"), "{}\n");
	writeFileSync(join(dir, "tsconfig.json"), "{}\n");
	mkdirSync(join(dir, ".quest"), { recursive: true });
	writeFileSync(join(dir, ".quest/biome-base.jsonc"), BIOME_BASE);
	writeFileSync(join(dir, ".quest/tsconfig.json"), TSCONFIG_BASE);
	mkdirSync(join(dir, ".github"), { recursive: true });
	writeFileSync(
		join(dir, ".github/dependabot.yml"),
		[
			"version: 2",
			"updates:",
			"  - package-ecosystem: nix",
			"    cooldown:",
			"      default-days: 0",
			"    allow:",
			"      - dependency-name: nixpkgs",
			"  - package-ecosystem: cargo",
			"    cooldown:",
			"      default-days: 7",
			"    ignore:",
			"      - dependency-name: nixpkgs",
			"",
		].join("\n"),
	);

	const findings = configInvariantFindings(repoCheckout(dir));
	expect(findings.some((f) => f.includes("rustfmt.toml: rename to .rustfmt.toml"))).toBe(true);
	expect(findings.some((f) => f.includes("allow_attributes_without_reason"))).toBe(true);
	expect(findings.some((f) => f.includes("line-tables-only"))).toBe(true);
	expect(findings.some((f) => f.includes("retries = 0"))).toBe(true);
	expect(findings.some((f) => f.includes("slow-timeout"))).toBe(true);
	expect(findings.some((f) => f.includes('yanked = "deny"'))).toBe(true);
	expect(findings.some((f) => f.includes("biome.jsonc: extend `./.quest/biome-base.jsonc`"))).toBe(true);
	expect(findings.some((f) => f.includes("tsconfig.json: extend `./.quest/tsconfig.json`"))).toBe(true);
	expect(findings.some((f) => f.includes("update `nix` must configure a positive `cooldown.default-days`"))).toBe(
		true,
	);
	expect(findings.some((f) => f.includes("dependabot.yml: ignore `nixpkgs` under the `nix` update"))).toBe(true);
});

test("lintRepo catches em dashes, oversized/compiled binaries, allowlist errors, and scoped Rust hygiene violations", () => {
	const dir = tempDir();
	const emDash = String.fromCharCode(0x2014);
	writeFileSync(
		join(dir, "Cargo.toml"),
		'[package]\nname = "demo"\nversion = "0.1.0"\n[lints.clippy]\nallow_attributes_without_reason = "warn"\n[profile.dev]\ndebug = "line-tables-only"\n[patch.crates-io]\nfoo = { path = "../foo" }\n',
	);
	mkdirSync(join(dir, ".cargo"), { recursive: true });
	writeFileSync(join(dir, ".cargo/config.toml"), 'paths = ["../foo"]\n');
	mkdirSync(join(dir, ".config"), { recursive: true });
	writeFileSync(
		join(dir, ".config/nextest.toml"),
		'[profile.default]\nretries = 0\nslow-timeout = { period = "30s", terminate-after = 2 }\n',
	);
	mkdirSync(join(dir, "src"), { recursive: true });
	writeFileSync(
		join(dir, "src/lib.rs"),
		[
			`// bad ${emDash} dash`,
			"#[doc(hidden)]",
			"// #[doc(hidden)] in comment is ignored",
			"#![doc(hidden)]",
			'#[cfg_attr(feature = "x", doc(hidden))]',
			"#[doc(inline, hidden)]",
			"pub fn nope(ctx: &mut Ctx) {",
			"    let _ = '\"';",
			'    let _ = env!("CARGO_MANIFEST_DIR");',
			"    let _ = include_str!(concat!(",
			'        env!("CARGO_MANIFEST_DIR"),',
			'        "/ok.txt"',
			"    ));",
			'    let _ = include_bytes!(concat!(env!("CARGO_MANIFEST_DIR"), "/ok.bin"));',
			'    ctx.set_var("ok", "method");',
			'    std::env::set_var("A", "B");',
			"}",
			"// quest-lint: allow `$crate::__private` must stay public for exported macros",
			"#[doc(hidden)]",
			"#[doc(hidden)] // quest-lint: allow",
			"",
		].join("\n"),
	);
	// Lockfiles may contain em dashes without failing.
	writeFileSync(join(dir, "demo.lock"), `note ${emDash} ok\n`);
	// Compiled artifacts must fail even if allowlisted; non-compiled oversized fixtures may be allowlisted.
	const big = Buffer.alloc(LARGE_BINARY_LIMIT + 1, 0);
	writeFileSync(join(dir, "huge.bin"), big);
	writeFileSync(join(dir, "allowed.bin"), big);
	writeFileSync(join(dir, "native.so"), Buffer.from([0, 1, 2, 3]));
	mkdirSync(join(dir, ".quest"), { recursive: true });
	writeFileSync(
		join(dir, ".quest/large-files.allow"),
		"allowed.bin test fixture\nnative.so should not bypass compiled ban\nstale.bin no longer exists\nnoreason.bin\n",
	);

	const formatted = lintRepo(dir).map(formatLintFinding);
	expect(formatted.some((f) => f.includes("src/lib.rs:1: em dash is forbidden"))).toBe(true);
	expect(formatted.some((f) => f.includes("demo.lock"))).toBe(false);
	expect(formatted.some((f) => f.includes("src/lib.rs:2: #[doc(hidden)] is forbidden"))).toBe(true);
	expect(formatted.some((f) => f.includes("src/lib.rs:3:"))).toBe(false);
	expect(formatted.some((f) => f.includes("src/lib.rs:4: #[doc(hidden)] is forbidden"))).toBe(true);
	expect(formatted.some((f) => f.includes("src/lib.rs:5: #[doc(hidden)] is forbidden"))).toBe(true);
	expect(formatted.some((f) => f.includes("src/lib.rs:6: #[doc(hidden)] is forbidden"))).toBe(true);
	expect(formatted.some((f) => f.includes("src/lib.rs:9:") && f.includes("CARGO_MANIFEST_DIR"))).toBe(true);
	expect(formatted.some((f) => f.includes("src/lib.rs:11:"))).toBe(false);
	expect(formatted.some((f) => f.includes("src/lib.rs:14:"))).toBe(false);
	expect(formatted.some((f) => f.includes("src/lib.rs:15:"))).toBe(false);
	expect(formatted.some((f) => f.includes("src/lib.rs:16:") && f.includes("set_var/remove_var"))).toBe(true);
	expect(formatted.some((f) => f.includes("Cargo.toml:8: tracked [patch] overrides are forbidden"))).toBe(true);
	expect(formatted.some((f) => f.includes(".cargo/config.toml:1: tracked .cargo/config.toml `paths`"))).toBe(true);
	expect(formatted.some((f) => f.includes("huge.bin:") && f.includes("over the"))).toBe(true);
	expect(formatted.some((f) => f.includes("allowed.bin"))).toBe(false);
	expect(formatted.some((f) => f.includes("native.so: compiled binary artifact (.so) must not be committed"))).toBe(
		true,
	);
	expect(formatted.some((f) => f.includes(".quest/large-files.allow:3: stale.bin is not an oversized binary"))).toBe(
		true,
	);
	expect(formatted.some((f) => f.includes(".quest/large-files.allow:4: noreason.bin needs a reason"))).toBe(true);
	// A reasoned `quest-lint: allow` on or above the line suppresses it; a bare one suppresses nothing and is flagged.
	expect(formatted.some((f) => f.includes("src/lib.rs:19:"))).toBe(false);
	expect(formatted.some((f) => f.includes("src/lib.rs:20: #[doc(hidden)] is forbidden"))).toBe(true);
	expect(formatted.some((f) => f.includes("src/lib.rs:20: `quest-lint: allow` needs a reason"))).toBe(true);
});

test("lintRepo never reads an allowlist through a symlink out of the checkout", () => {
	const dir = tempDir();
	const outside = join(tempDir(), "secret");
	writeFileSync(outside, "hunter2\n");
	mkdirSync(join(dir, ".quest"), { recursive: true });
	symlinkSync(outside, join(dir, ".quest/large-files.allow"));
	const formatted = lintRepo(dir).map(formatLintFinding);
	expect(formatted).toContain(
		".quest/large-files.allow: must be a regular file reached through real directories (no symlinks)",
	);
	expect(formatted.some((f) => f.includes("hunter2"))).toBe(false);
});

test("init --configs names every file --force would replace and refuses managed configs git ignores", () => {
	const dir = tempDir();
	writeFileSync(join(dir, "flake.nix"), "{ }\n");
	writeFileSync(join(dir, ".editorconfig"), "root = true\n");
	writeFileSync(join(dir, ".envrc"), "export API_TOKEN=secret\n");
	expect(() => init(dir, { configs: true })).toThrow(".editorconfig, .envrc exist and are not managed by quest");
	expect(readFileSync(join(dir, ".envrc"), "utf8")).toBe("export API_TOKEN=secret\n");

	const ignored = tempDir();
	execFileSync("git", ["init", "-q", ignored]);
	writeFileSync(join(ignored, "flake.nix"), "{ }\n");
	writeFileSync(join(ignored, ".gitignore"), ".envrc\n");
	expect(() => init(ignored, { configs: true })).toThrow(".envrc is ignored by git");
	expect(existsSync(join(ignored, ".envrc"))).toBe(false);
	expect(runCli(["--root", ignored, "init", "--force"]).stderr).toContain("--force only applies with --configs");
});

test("quest new writes Taplo's config for every starter and rejects Cargo names starting with a digit", () => {
	const ts = join(tempDir(), "app");
	expect(scaffoldRepo(ts, { ts: true, git: false })).toContain(".taplo.toml");
	expect(() => scaffoldRepo(join(tempDir(), "3d-viewer"), { rust: true, git: false })).toThrow(
		"Cargo package names cannot start with a digit: 3d-viewer",
	);
});

test("quest new bootstraps a full Rust+TS+Python repo (and fresh .git clone) passing check, lint, and starter tests", () => {
	const dir = join(tempDir(), "my.app");
	mkdirSync(join(dir, ".git"), { recursive: true });
	const written = scaffoldRepo(dir, {
		description: "Drift-free starter",
		rust: true,
		ts: true,
		python: true,
		git: false,
	});
	expect(written).toContain("flake.nix");
	expect(written).toContain("quest.toml");
	expect(written).toContain("Cargo.lock");
	expect(written).toContain(".editorconfig");
	expect(written).toContain(".rustfmt.toml");
	expect(written).toContain(".quest/biome-base.jsonc");
	expect(written).toContain(".quest/tsconfig.json");
	expect(written).toContain("test/index.test.ts");
	expect(written).toContain("pyproject.toml");
	expect(written).toContain("uv.lock");
	expect(written).toContain("src/my_app/py.typed");
	expect(written).toContain("tests/test_smoke.py");
	expect(readFileSync(join(dir, "Cargo.toml"), "utf8")).toContain('name = "my-app"');
	expect(readFileSync(join(dir, "quest.toml"), "utf8")).toContain('shell = ["rust-toolchain.toml"]');
	expect(readFileSync(join(dir, "quest.toml"), "utf8")).toContain("[setup.uv-sync]");
	expect(readFileSync(join(dir, "quest.toml"), "utf8")).toContain('after = ["uv-sync"]');
	expect(readFileSync(join(dir, "quest.toml"), "utf8")).toContain("tsc --emitDeclarationOnly");
	expect(readFileSync(join(dir, "quest.toml"), "utf8")).not.toContain("quest fmt --fail-on-change");

	// Refuses a non-empty directory.
	expect(() => scaffoldRepo(dir, { rust: true })).toThrow("is not empty");

	// Both `quest check` and `quest lint` pass out of the box.
	const checked = runCli(["--root", dir, "check"]);
	expect(checked.code, checked.stderr).toBe(0);
	const linted = runCli(["--root", dir, "lint"]);
	expect(linted.code, linted.stderr).toBe(0);

	// Editing a managed file breaks both `quest check` and `quest lint`, and `quest init` heals it.
	writeFileSync(join(dir, ".editorconfig"), "# Managed by quest init\nroot = false\n");
	expect(runCli(["--root", dir, "check"]).code).toBe(1);
	expect(runCli(["--root", dir, "lint"]).code).toBe(1);
	expect(runCli(["--root", dir, "init"]).code).toBe(0);
	expect(runCli(["--root", dir, "check"]).code).toBe(0);
	expect(runCli(["--root", dir, "lint"]).code).toBe(0);
});

test("quest new un-ignores .envrc a global gitignore lists, and a refusal leaves nothing behind", () => {
	const home = tempDir();
	const excludes = join(home, "ignore");
	writeFileSync(excludes, ".envrc\n");
	const global = join(home, "gitconfig");
	execFileSync("git", ["config", "--file", global, "core.excludesFile", excludes]);
	stubEnv("GIT_CONFIG_GLOBAL", global);

	const dir = join(tempDir(), "app");
	expect(scaffoldRepo(dir)).toContain(".envrc");
	expect(execFileSync("git", ["-C", dir, "ls-files", "--", ".envrc"], { encoding: "utf8" })).toBe(".envrc\n");
	const commit = ["-c", "user.name=t", "-c", "user.email=t@t", "-C", dir, "commit", "-qm", "init"];
	execFileSync("git", commit);
	// Only the root `.envrc` is un-ignored; nested ones still follow the global rule.
	expect(execFileSync("git", ["-C", dir, "check-ignore", "services/.envrc"], { encoding: "utf8" })).toBe(
		"services/.envrc\n",
	);
	expect(execFileSync("git", ["-C", dir, "status", "--porcelain"], { encoding: "utf8" })).toBe("");

	// `--no-git` writes the same starter, rule included, with no repository.
	const plain = join(tempDir(), "plain");
	expect(scaffoldRepo(plain, { git: false })).toContain(".envrc");
	expect(readFileSync(join(plain, ".gitignore"), "utf8")).toContain("!/.envrc\n");
	expect(existsSync(join(plain, ".git"))).toBe(false);

	// A managed config the starter does not un-ignore refuses, removing the new directory and its parents.
	writeFileSync(excludes, ".editorconfig\n");
	const parent = join(tempDir(), "nested");
	expect(() => scaffoldRepo(join(parent, "app"))).toThrow(".editorconfig is ignored by git");
	expect(existsSync(parent)).toBe(false);

	// In a fresh clone, the refusal removes everything but the clone's own `.git`.
	const clone = tempDir();
	execFileSync("git", ["init", "-q", clone]);
	expect(() => scaffoldRepo(clone)).toThrow(".editorconfig is ignored by git");
	expect(readdirSync(clone)).toEqual([".git"]);
	expect(execFileSync("git", ["-C", clone, "status", "--porcelain"], { encoding: "utf8" })).toBe("");
});

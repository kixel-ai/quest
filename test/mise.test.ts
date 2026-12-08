import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { parse } from "smol-toml";

import { checkLock, mappedTools, mise, withTools } from "../packages/cli/src/mise";
import { nixSystem } from "../packages/cli/src/task-cache";
import { initRepository, tempDir } from "./fixture";

const bun = { pname: "bun", version: "1.4.4", name: "bun-1.4.4" };
const bunLock = `lockfile_version = 3
[[tools.bun]]
version = "1.4.4"
backend = "core:bun"
specifiers = ["1.4.4"]
[tools.bun."platforms.linux-x64"]
url = "https://example.com/bun.zip"
[tools.bun."platforms.linux-arm64"]
url = "https://example.com/bun-arm64.zip"
[tools.bun."platforms.macos-arm64"]
url = "https://example.com/bun-macos.zip"
`;

test("maps published versions and tag prefixes, skipping wrappers and explicitly ignored packages", () => {
	const tools = mappedTools([
		bun,
		bun,
		{ pname: "nodejs", version: "24.22.2" },
		{ pname: "ShellCheck", version: "0.11.0" },
		{ pname: "biome", version: "2.6.8" },
		{ pname: "cargo-audit", version: "0.23.0" },
		{ pname: "cargo-deny", version: "0.21.0" },
		{ pname: "cargo-hakari", version: "0.9.39" },
		{ pname: "cargo-nextest", version: "0.9.149" },
		{ pname: "cargo-shear", version: "1.14.1" },
		{ pname: "cargo-sort", version: "2.1.5" },
		{ pname: "ruff", version: "0.17.4" },
		{ pname: "taplo", version: "0.10.0" },
		{ pname: "bws", version: "2.1.0" },
		{ pname: null, version: null, name: "bws" },
		{ pname: "quest", version: "24601ee" },
		{ pname: "token-max", version: "0.1.1" },
		{ pname: "mise", version: "2026.10.17" },
		{ pname: "clickhouse", version: "26.10.4.207-stable" },
		{ pname: "rustc", version: "1.95.0" },
		{ pname: "rust-minimal", version: "1.98.1" },
	]);
	const config = parse(withTools(undefined, tools));
	expect(config.tools).toEqual({
		"aqua:EmbarkStudios/cargo-deny": "0.21.0",
		"aqua:astral-sh/ruff": "0.17.4",
		"aqua:biomejs/biome": "2.6.8",
		"aqua:koalaman/shellcheck": "0.11.0",
		"aqua:tamasfe/taplo": "0.10.0",
		"github:Boshen/cargo-shear": "1.14.1",
		"github:RustSec/rustsec": { version: "0.23.0", version_prefix: "cargo-audit/v" },
		"github:devinr528/cargo-sort": "2.1.5",
		"github:guppy-rs/guppy": { version: "0.9.39", version_prefix: "cargo-hakari-" },
		"github:bitwarden/sdk-sm": { version: "2.1.0", version_prefix: "bws-v" },
		"github:nextest-rs/nextest": { version: "0.9.149", version_prefix: "cargo-nextest-" },
		bun: "1.4.4",
		node: "24.22.2",
	});
	expect(config.settings).toEqual({ lockfile_platforms: ["linux-x64", "linux-arm64", "macos-arm64", "windows-x64"] });
	expect(() => mappedTools([bun, { ...bun, version: "1.4.3" }])).toThrow("conflicting versions");
	expect(() => mappedTools([{ pname: "ztool" }, { pname: "atool" }])).toThrow(
		"unclassified dev shell packages: atool, ztool",
	);
});

// moq-dev/moq.pro's default dev shell (3405c1a), pnames and versions only.
const moqPro: { pname: string | null; version?: string }[] = JSON.parse(
	readFileSync(new URL("fixtures/moqpro-shell.json", import.meta.url), "utf8"),
);
// Awaiting a maintainer decision: kotlin's release assets need asset_pattern/bin_path and a JDK, and pipx locks
// carry no per-platform download URLs.
const moqProUnclassified = ["kotlin", "linode-cli"];

test("classifies moq.pro's dev shell", () => {
	expect(() => mappedTools(moqPro)).toThrow(
		`unclassified dev shell packages: ${moqProUnclassified.join(", ")}; classify them in Quest`,
	);
	const tools = mappedTools(moqPro.filter(({ pname }) => !moqProUnclassified.includes(pname ?? "")));
	expect(parse(withTools(undefined, tools)).tools).toEqual({
		"aqua:BurntSushi/ripgrep": "15.2.0",
		"aqua:FiloSottile/age": "1.3.2",
		"aqua:Kitware/CMake": "4.4.4",
		"aqua:astral-sh/ruff": "0.17.4",
		"aqua:astral-sh/uv": "0.13.9",
		"aqua:casey/just": "1.59.0",
		"aqua:gitleaks/gitleaks": "8.30.1",
		"aqua:jqlang/jq": "1.8.2",
		"aqua:koalaman/shellcheck": "0.11.0",
		"aqua:mvdan/sh": "3.14.1",
		"aqua:opentofu/opentofu": "1.13.9",
		"aqua:rclone/rclone": "1.76.0",
		"aqua:rhysd/actionlint": "1.7.12",
		"aqua:zizmorcore/zizmor": "1.32.0",
		bun: "1.4.4",
		"github:Boshen/cargo-shear": "1.14.1",
		"github:direnv/direnv": { version: "2.38.2", bin: "direnv" },
		"github:nextest-rs/nextest": { version: "0.9.149", version_prefix: "cargo-nextest-" },
		"github:PyO3/maturin": "1.15.0",
		"github:RustSec/rustsec": { version: "0.22.2", version_prefix: "cargo-audit/v" },
		"github:slackhq/nebula": "1.12.0",
		"github:versity/versitygw": "1.11.0",
		go: "1.27.3",
		node: "24.22.2",
	});
	// Each new mapping was verified to lock downloads for every default platform.
	for (const name of [
		"aqua:BurntSushi/ripgrep",
		"aqua:FiloSottile/age",
		"aqua:Kitware/CMake",
		"aqua:gitleaks/gitleaks",
		"aqua:opentofu/opentofu",
		"aqua:rclone/rclone",
		"github:PyO3/maturin",
		"github:slackhq/nebula",
		"github:versity/versitygw",
		"go",
	])
		expect(tools.get(name)?.supportedPlatforms).toEqual(["linux-x64", "linux-arm64", "macos-arm64", "windows-x64"]);
});

test("rewrites tools while preserving comments, settings, tasks, and multiline values", () => {
	const before = `# Root comment
minimum_version = "2026.10.17"

[settings]
lockfile_platforms = ["linux-x64"]

`;
	const after = `
# Task comment
[tasks.check]
run = """
[tools]
quest mise --check
"""

[env]
CI = "1"
`;
	const previous = `${before}[ "tools" ] # Previous pins
bun = "1.2.0"
[tools."github:example/old"]
version = "1.0.0"
${after}`.replaceAll("\n", "\r\n");
	const tools = mappedTools([bun]);
	const next = withTools(previous, tools);
	expect(next).toBe(`${before}${after}\n[tools]\nbun = "1.4.4"\n`.replaceAll("\n", "\r\n"));
	expect(withTools(next, tools)).toBe(next);
	expect(parse(withTools('tools.bun = "1.2.0"\n[env]\nCI = "1"\n', tools))).toEqual({
		env: { CI: "1" },
		tools: { bun: "1.4.4" },
	});
});

test("checks exact lock versions, backends, specifiers, options, and available downloads", () => {
	const tools = mappedTools([bun]);
	checkLock(bunLock, tools);
	for (const drift of [
		bunLock.replace('version = "1.4.4"', 'version = "1.4.3"'),
		bunLock.replace("core:bun", "github:oven-sh/bun"),
		bunLock.replace('specifiers = ["1.4.4"]', 'specifiers = ["1"]'),
		bunLock.replace("[[tools.bun]]", "[[tools.bun]]\noptions = { version_prefix = 'v' }"),
		"",
	])
		expect(() => checkLock(drift, tools)).toThrow("does not lock bun@1.4.4");
	expect(() => checkLock(bunLock.replace('url = "https://example.com/bun.zip"', ""), tools)).toThrow(
		"missing download URLs",
	);
	expect(() => checkLock(bunLock, tools, { platforms: ["linux-x64", "windows-x64"] })).toThrow(
		"mise.lock has no downloads for bun@1.4.4 on windows-x64",
	);
	const withTask =
		bunLock +
		`[[tools.bun]]
version = "1.4.3"
backend = "core:bun"
specifiers = ["1.4.3"]
[[tools.node]]
version = "24.22.2"
backend = "core:node"
specifiers = ["24"]
`;
	expect(() => checkLock(withTask, tools)).toThrow("stale entry for bun");
	checkLock(withTask, tools, { config: parse('[tasks.compat]\ntools = { bun = "1.4.3", node = "24" }\n') });
});

function setup() {
	const root = initRepository();
	const subdir = join(root, "subdir");
	const bin = tempDir();
	const log = join(bin, "commands");
	const stub = (name: string, script: string) =>
		writeFileSync(
			join(bin, name),
			`#!/bin/sh
printf '%s ' "${name}" "$@" >> "${log}"
printf '\\n' >> "${log}"
${script}
`,
			{ mode: 0o755 },
		);
	mkdirSync(subdir);
	writeFileSync(join(root, "flake.nix"), "{}");
	stub(
		"nix",
		`if [ "$3" = --offline ]; then
	[ "$GIT_ALLOW_PROTOCOL" = file ] && [ "$https_proxy" = http://127.0.0.1:0 ] && [ -z "$NO_PROXY" ] || exit 91
fi
printf '%s\\n' "$NIX_PACKAGES"`,
	);
	stub("mise", `printf '%s' '${bunLock}' > "$3/mise.lock"`);
	return {
		root,
		subdir,
		env: { PATH: bin, NIX_PACKAGES: JSON.stringify([bun]) },
		stub,
		runLog: () => readFileSync(log, "utf8"),
	};
}

test.if(process.platform !== "win32")("syncs from a selected shell and checks without running mise", async () => {
	const { root, subdir, env, runLog, stub } = setup();
	const selected = { shell: "tools", lock: true };
	const configPath = join(root, "mise.toml");
	const lockPath = join(root, "mise.lock");
	await expect(mise(subdir, { ...selected, check: true }, env)).rejects.toThrow(
		"mise.toml is missing\nRegenerate from the repository root with `quest mise --shell tools`",
	);
	writeFileSync(configPath, '[settings]\nlockfile_platforms = ["linux-x64"]\n');
	await mise(subdir, selected, env);
	expect(runLog()).toContain(`.#devShells.${nixSystem()}.tools`);
	expect(runLog()).toContain(`mise -y -C ${root} lock --platform linux-x64`);
	await mise(subdir, { ...selected, platform: "linux-arm64, macos-arm64" }, env);
	expect(runLog()).toContain("lock --platform linux-arm64,macos-arm64");

	stub("mise", "exit 90");
	const config = readFileSync(configPath, "utf8");
	await mise(subdir, { ...selected, check: true }, env);
	await expect(mise(subdir, { ...selected, check: true, platform: "windows-x64" }, env)).rejects.toThrow(
		"quest mise --shell tools --platform windows-x64",
	);
	expect(runLog().match(/^mise /gm)).toHaveLength(2);
	expect(runLog()).toContain("nix eval --no-update-lock-file --offline");
	expect(readFileSync(configPath, "utf8")).toBe(config);
	expect(readFileSync(lockPath, "utf8")).toBe(bunLock);
	rmSync(lockPath);
	await expect(mise(subdir, { ...selected, check: true }, env)).rejects.toThrow("mise.lock is missing");
	await mise(subdir, { ...selected, lock: false, check: true }, env);
	await mise(subdir, { ...selected, lock: false }, env);
	expect(existsSync(lockPath)).toBe(false);

	const prefixed = { ...env, NIX_PACKAGES: '[{"pname":"bws","version":"2.1.0"}]' };
	await mise(subdir, { ...selected, lock: false }, prefixed);
	await mise(subdir, { ...selected, lock: false, check: true }, prefixed);
});

test.if(process.platform !== "win32")("preserves an unchanged lock when all tools are declared in tasks", async () => {
	const { root, env } = setup();
	const options = { shell: "default", lock: true };
	const taskEnv = { ...env, NIX_PACKAGES: '[{"pname":"rustc"}]' };
	const lockPath = join(root, "mise.lock");
	writeFileSync(join(root, "mise.toml"), '[tasks.compat]\ntools.bun = "1.4.4"\nrun = "bun --version"\n');
	await mise(root, options, taskEnv);
	await mise(root, options, taskEnv);
	await mise(root, { ...options, check: true }, taskEnv);
	expect(readFileSync(lockPath, "utf8")).toBe(bunLock);
});

test.if(process.platform !== "win32")(
	"refuses unknown packages and restores the files if mise lock fails",
	async () => {
		const { root, env, runLog, stub } = setup();
		const options = { shell: "default", lock: true };
		const configPath = join(root, "mise.toml");
		const lockPath = join(root, "mise.lock");
		const oldConfig = '[tools]\nbun = "1.2.0"\n';
		const oldLock = bunLock.replaceAll("1.4.4", "1.2.0");
		writeFileSync(configPath, oldConfig);
		writeFileSync(lockPath, oldLock);
		await expect(
			mise(root, { ...options, check: true }, { ...env, NIX_PACKAGES: '[{"pname":"unexpected"}]' }),
		).rejects.toThrow("unclassified dev shell packages: unexpected");
		expect(runLog()).not.toContain("\nmise ");

		writeFileSync(join(root, "package.json"), '{"repository":"github:kixel-ai/quest"}');
		await expect(mise(root, { ...options, check: true }, env)).rejects.toThrow(
			"Regenerate from the repository root with `bun run --silent quest mise`",
		);
		stub("mise", 'printf "incomplete" > "$3/mise.lock"\nexit 2');
		await expect(mise(root, options, env)).rejects.toThrow("mise lock failed (2)");
		expect(readFileSync(configPath, "utf8")).toBe(oldConfig);
		expect(readFileSync(lockPath, "utf8")).toBe(oldLock);
	},
);

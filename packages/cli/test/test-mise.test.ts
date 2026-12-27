// `quest test` and `quest fmt` with `toolchain = "mise"`, against a stub mise that behaves as mise 2026.11.6 was seen to:
// `env` succeeds with a warning when a tool is not locked, so only `install --locked` refuses it.
import { expect, test } from "bun:test";
import { execFile, execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { delimiter, dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { fmt } from "../src/ci/fmt";
import { manifestProblems } from "../src/ci/manifest";
import { miseEnvironment } from "../src/ci/mise";
import { miseProblem } from "../src/ci/mise-problem";
import { applyShellEnvironmentDelta } from "../src/ci/task-cache";
import type { RootFile, TestOptions } from "../src/ci/test";
import { which } from "../src/sys/program";
import { tempDir } from "./fixture";
import { posix, quote, ran, remoteFixture, repository, runIn, SH, write } from "./test-shared";

const MISE_TOML = '[tools]\ntool = "1"\n';
const LOCK = "# locked 1\n";

/** A mise.lock entry for `tool`, as mise 2026.11.6 was seen to write it: a checksum per platform where it pins one. */
const locked = (tool: string, backend: string, checksum = true) =>
	`[[tools."${tool}"]]\nversion = "1"\nbackend = "${backend}"\n${
		checksum ? `[tools."${tool}"."platforms.linux-x64"]\nchecksum = "sha256:0"\nurl = "https://example.com"\n` : ""
	}`;

/** A PATH directory whose `mise` installs a `tool` printing the lock's text, unless the lock says `unlocked`. */
function miseStub(): { bin: string; tools: string; version(text: string): void } {
	const bin = tempDir();
	const tools = join(bin, "installs");
	mkdirSync(tools);
	const version = (text: string) => writeFileSync(join(bin, "version"), text);
	version("2026.12.0 linux-x64 (2026-12-01)\n");
	writeFileSync(
		join(bin, "mise"),
		`${SH}
env | grep -E '^(__)?MISE_' | sort > ${quote(join(bin, "settings"))}
echo "$*" >> ${quote(join(bin, "calls"))}
case "$*" in
--version) cat ${quote(join(bin, "version"))} ;;
"install --locked --dry-run-code")
	if grep -q unlocked mise.lock; then echo "tool@1 is not in the lockfile" >&2; exit 1; fi
	if [ -n "$STUB_MISSING" ] || ! grep -qF "$(cat mise.lock)" ${quote(join(tools, "tool"))} 2>/dev/null; then
		echo "tool@1 would install"
		exit 1
	fi ;;
"install --locked")
	mkdir ${quote(join(bin, "installing"))} || exit 96
	sleep "\${STUB_INSTALL_SECONDS:-0}"
	rmdir ${quote(join(bin, "installing"))}
	if grep -q unlocked mise.lock; then echo "tool@1 is not in the lockfile" >&2; exit 1; fi
	printf '#!/bin/sh\\necho "tool %s"\\n' "$(cat mise.lock)" > ${quote(join(tools, "tool"))}
	chmod +x ${quote(join(tools, "tool"))} ;;
"env --json")
	if grep -q '^MISE_ACTIVATE_AGGRESSIVE=1$' ${quote(join(bin, "settings"))}; then
		path=${quote(tools)}:$PATH
	else
		path=$PATH:${quote(tools)}
	fi
	printf '{"PATH":"%s","TOOL_HOME":"%s"}' "$path" ${quote(tools)} ;;
*) exit 97 ;;
esac
`,
		{ mode: 0o755 },
	);
	return { bin, tools, version };
}

const miseTask = (name: string, script: string, extra = "") =>
	`[tests.${name}]\ntier = "pr"\ntoolchain = "mise"\nrun = ${JSON.stringify(script)}\n${extra}\n`;

/** Runs `quest test --all` with the stub mise, a `quest` whose gate runs its command at once, and a cache of its own. */
function harness() {
	const mise = miseStub();
	const cache = tempDir();
	writeFileSync(join(mise.bin, "quest"), `${SH}\nshift\nexec "$@"\n`, { mode: 0o755 });
	return {
		...mise,
		run: (dir: string, env: NodeJS.ProcessEnv = {}, options: Partial<TestOptions> = {}) =>
			runIn(
				dir,
				{ all: true, cache: true, remoteCache: false, ...options },
				{
					PATH: `${mise.bin}:${process.env.PATH}`,
					XDG_CACHE_HOME: cache,
					MISE_DATA_DIR: join(mise.bin, "data"),
					...env,
				},
			),
	};
}

test.if(posix)(
	"a mise task runs on the locked tools, reuses its pass, and runs again when the lock changes",
	async () => {
		const { run, tools, version } = harness();
		const dir = repository({
			"mise.toml": MISE_TOML,
			"mise.lock": LOCK,
			"src/a": "",
			// Excluded, as the lock still names the task's tools.
			"quest.toml": miseTask(
				"a",
				'tool; command -v tool; echo "$TOOL_HOME"',
				'paths = ["src/"]\nexclude = ["mise.lock"]',
			),
		});
		const first = await run(dir);
		expect(first.code, first.stderr).toBe(0);
		expect(ran(first)).toEqual([`a | ${tools}`, `a | ${join(tools, "tool")}`, "a | tool # locked 1"]);
		const hit = await run(dir);
		expect(ran(hit)).toEqual([]);
		expect(hit.stderr).toContain("cached (hit) a");

		write(dir, { "mise.lock": "# locked 2\n" });
		expect(ran(await run(dir))).toContain("a | tool # locked 2");
		write(dir, { "mise.lock": LOCK });
		expect(ran(await run(dir))).toEqual([]);
		write(dir, { "mise.toml": `${MISE_TOML}# note\n` });
		expect(ran(await run(dir))).not.toEqual([]);
		version("2026.12.1 linux-x64 (2026-12-02)\n");
		expect(ran(await run(dir))).not.toEqual([]);
	},
);

test.if(posix)("mise moves locked tools ahead of an early host directory and its shims", async () => {
	const { run, bin, tools } = harness();
	const early = tempDir();
	writeFileSync(join(early, "tool"), `${SH}\necho host\n`, { mode: 0o755 });
	const dir = repository({
		"mise.toml": MISE_TOML,
		"mise.lock": LOCK,
		"quest.toml": miseTask("a", "tool; command -v tool"),
	});
	const out = await run(dir, { PATH: `${early}${delimiter}${bin}${delimiter}${process.env.PATH}` });
	expect(out.code, out.stderr).toBe(0);
	expect(ran(out)).toContain(`a | tool # locked 1`);
	expect(ran(out)).toContain(`a | ${join(tools, "tool")}`);
	expect(ran(out)).not.toContain("a | host");
});

test.if(posix)("a mise pass replays its report", async () => {
	const { run } = harness();
	const xml = '<testsuite name="s"><testcase name="t"/></testsuite>';
	const dir = repository({
		"mise.toml": MISE_TOML,
		"mise.lock": LOCK,
		".gitignore": "out.xml\n",
		"quest.toml": miseTask("a", `echo '${xml}' > out.xml`, 'junit = "out.xml"'),
	});
	expect((await run(dir)).code).toBe(0);
	rmSync(join(dir, "out.xml"));
	const report = join(tempDir(), "report");
	const hit = await run(dir, {}, { report });
	expect(hit.stderr).toContain("cached (hit) a");
	for (const path of [join(dir, "out.xml"), join(report, "a", "junit.xml")])
		expect(readFileSync(path, "utf8")).toBe(`${xml}\n`);
});

test.if(posix)("a tool the lock lacks, or no mise, fails the run before any task starts", async () => {
	const { run } = harness();
	const dir = repository({
		"mise.toml": MISE_TOML,
		"mise.lock": "# unlocked\n",
		"quest.toml": miseTask("a", "echo ran"),
	});
	for (const cache of [true, false])
		await expect(run(dir, {}, { cache })).rejects.toThrow(
			"mise install --locked failed:\ntool@1 is not in the lockfile",
		);
	await expect(run(dir, { PATH: tempDir() })).rejects.toThrow("mise is not installed");
});

test.if(posix)("mbx's Cargo shim stays ahead of mise's tools, cached or not", async () => {
	const { run, tools } = harness();
	const shim = tempDir();
	const dir = repository({
		"mise.toml": MISE_TOML,
		"mise.lock": LOCK,
		"quest.toml": miseTask("a", 'echo "$PATH" | cut -d: -f1,2'),
	});
	for (const cache of [true, false])
		expect(ran(await run(dir, { MBX_CARGO_SHIM_DIR: shim }, { cache }))).toEqual([`a | ${shim}${delimiter}${tools}`]);
});

test.if(posix)(
	"a cached mise task gets nothing its digest omits, and an uncached one the caller's environment",
	async () => {
		const { run, bin } = harness();
		const dir = repository({
			"mise.toml": MISE_TOML,
			"mise.lock": LOCK,
			"quest.toml": miseTask("a", 'echo "secret=$SECRET"'),
		});
		const data = join(bin, "elsewhere");
		const env = { SECRET: "s", MISE_TOOL_VERSION: "2", __MISE_DIFF: "x", MISE_ENV: "prod", MISE_DATA_DIR: data };
		expect(ran(await run(dir, env))).toEqual(["a | secret="]);
		// Nor does mise get the caller's settings, which could name another version.
		const settings = readFileSync(join(bin, "settings"), "utf8");
		expect(settings).not.toMatch(/MISE_TOOL_VERSION|__MISE_DIFF|MISE_ENV/);
		expect(settings).toContain(`MISE_DATA_DIR=${data}\n`);
		expect(settings).toContain("MISE_IDIOMATIC_VERSION_FILE_ENABLE_TOOLS=none\n");
		expect(settings).toContain("MISE_LOCKED=1\n");
		expect(ran(await run(dir, env, { cache: false }))).toEqual(["a | secret=s"]);
	},
);

test.if(posix)("a mise task is not cached while Git does not track its lock, and a host task never is", async () => {
	const { run } = harness();
	const dir = repository({
		"mise.toml": MISE_TOML,
		"mise.lock": LOCK,
		"quest.toml": `${miseTask("a", "tool")}[tests.h]\ntier = "pr"\ntoolchain = "host"\nrun = "echo h"\n`,
	});
	execFileSync("git", ["-C", dir, "rm", "-q", "--cached", "mise.lock"]);
	for (let i = 0; i < 2; i++) {
		const out = await run(dir);
		expect(out.stderr).toContain("quest: a is not cached, since Git does not track mise.lock\n");
		expect(ran(out)).toEqual(["a | tool # locked 1", "h | h"]);
	}
	const why = await run(dir, {}, { explainKey: "h", only: ["h"] });
	expect(why.stdout).toBe("h uncached it runs on the host's own tools, which nothing pins\n");
});

test.if(posix)("[fmt] runs on mise's tools", async () => {
	const { bin } = miseStub();
	const dir = repository({
		"mise.toml": MISE_TOML,
		"mise.lock": LOCK,
		"quest.toml": '[fmt]\ntoolchain = "mise"\nrun = "tool > out"\n',
	});
	const env = { PATH: `${bin}:${process.env.PATH}`, MISE_DATA_DIR: join(bin, "data") };
	expect(await fmt(dir, [], env)).toBe(0);
	expect(readFileSync(join(dir, "out"), "utf8")).toBe("tool # locked 1\n");
	rmSync(join(dir, "mise.lock"));
	await expect(fmt(dir, [], env)).rejects.toThrow("mise is needed by [fmt], but there is no mise.lock");
	symlinkSync("mise.toml", join(dir, "mise.lock"));
	await expect(fmt(dir, [], env)).rejects.toThrow("mise.lock is a symlink");
});

/**
 * A directory with a `mise` that runs on every platform, and answers `env` as mise 2026.12.0 was seen to: `tools` first
 * on PATH, then the caller's entries without repeats or trailing slashes, less `STUB_DROP`. On Windows it names the
 * variable `Path` and changes its case. It writes its environment to `seen`.
 */
function nativeMise(): { bin: string; tools: string; seen(): Record<string, string> } {
	const bin = tempDir();
	const tools = join(bin, "installs");
	mkdirSync(tools);
	const seen = join(bin, "seen.json");
	const script = join(bin, "mise.js");
	writeFileSync(
		script,
		`#!${process.execPath}
const { writeFileSync } = require("node:fs");
const { delimiter } = require("node:path");
const win32 = process.platform === "win32";
const args = process.argv.slice(2).join(" ");
if (args === "--version") console.log("2026.12.0 (2026-12-01)");
else if (args === "env --json") {
	writeFileSync(${JSON.stringify(seen)}, JSON.stringify(process.env));
	const tools = ${JSON.stringify(tools)};
	const trimmed = process.env.PATH.split(delimiter).map((entry) => entry.replace(/[\\\\/]+$/, ""));
	const rest = [...new Set(trimmed)].filter((entry) => entry !== tools && entry !== process.env.STUB_DROP);
	const path = [tools, ...rest.map((entry) => (win32 ? entry.toUpperCase() : entry))].join(delimiter);
	console.log(JSON.stringify({ [win32 ? "Path" : "PATH"]: path }));
} else if (args !== "install --locked") process.exit(97);
`,
		{ mode: 0o755 },
	);
	// Windows starts no script, and Node no batch file.
	if (posix) symlinkSync("mise.js", join(bin, "mise"));
	else
		execFileSync(process.execPath, ["build", "--compile", script, "--outfile", join(bin, "mise.exe")], {
			cwd: bin,
			stdio: "ignore",
		});
	return { bin, tools, seen: () => JSON.parse(readFileSync(seen, "utf8")) };
}

/** This process's environment with `path` as its only PATH, under the name Windows shells give it there. */
function callerWith(path: string[]): Record<string, string> {
	const env = Object.entries(process.env).filter(([name]) => name.toUpperCase() !== "PATH");
	const own = Object.fromEntries(env) as Record<string, string>;
	return { ...own, MISE_DATA_DIR: join(path[0]!, "mise-data"), [posix ? "PATH" : "Path"]: path.join(delimiter) };
}

/** The names under which `env` holds a PATH. */
const pathNames = (env: Record<string, string>) => Object.keys(env).filter((name) => name.toUpperCase() === "PATH");

test("mise reads no configuration of the host's, in a main checkout or a linked worktree", async () => {
	const mise = nativeMise();
	const main = repository({ "mise.toml": MISE_TOML, "mise.lock": LOCK });
	const linked = join(tempDir(), "linked");
	execFileSync("git", ["-C", main, "worktree", "add", "-q", linked], { stdio: "ignore" });
	expect(statSync(join(linked, ".git")).isFile()).toBe(true);
	const alias = join(tempDir(), "alias");
	symlinkSync(linked, alias, "junction");
	for (const [top, gitDir] of [
		[main, join(main, ".git")],
		[linked, join(main, ".git", "worktrees", "linked")],
		[alias, join(main, ".git", "worktrees", "linked")],
	] as const) {
		await miseEnvironment(top, callerWith([mise.bin]));
		const canonical = top === alias ? linked : top;
		expect(mise.seen().MISE_TRUSTED_CONFIG_PATHS).toBe(canonical);
		expect(mise.seen().MISE_CEILING_PATHS).toBe(dirname(canonical));
		const { MISE_CONFIG_DIR, MISE_SYSTEM_CONFIG_DIR, MISE_GLOBAL_CONFIG_FILE } = mise.seen();
		expect(MISE_SYSTEM_CONFIG_DIR).toBe(MISE_CONFIG_DIR!);
		expect(dirname(MISE_GLOBAL_CONFIG_FILE!)).toBe(MISE_CONFIG_DIR!);
		// Its parent is a directory, so mise finds nothing there, rather than failing to look inside a file.
		expect(realpathSync(dirname(MISE_CONFIG_DIR!))).toBe(realpathSync(gitDir));
		expect(() => statSync(MISE_CONFIG_DIR!)).toThrow("ENOENT");
	}
});

test("a tool directory mise moves ahead of the host's is prepended to the caller's one PATH", async () => {
	const { bin, tools } = nativeMise();
	const [host, last] = [tempDir(), tempDir()];
	const tool = posix ? "tool" : "tool.exe";
	for (const dir of [host, tools]) writeFileSync(join(dir, tool), "", { mode: 0o755 });
	const top = repository({ "mise.toml": MISE_TOML, "mise.lock": LOCK });
	// `host` repeats, and `last` ends in a slash, neither of which mise keeps.
	const caller = callerWith([host, bin, host, tools, `${last}${sep}`]);
	expect(dirname(which("tool", caller)!)).toBe(realpathSync(host));

	const { delta } = await miseEnvironment(top, caller);
	expect(pathNames(delta.set)).toEqual([]);
	const same = (entry: string) => (posix ? entry : entry.toUpperCase());
	expect(delta.prepend.PATH!.split(delimiter)).toEqual([tools, same(host), same(bin)]);
	const env = applyShellEnvironmentDelta(caller, delta, top);
	expect(pathNames(env)).toEqual(["PATH"]);
	expect(dirname(which("tool", env)!)).toBe(realpathSync(tools));
});

test("a PATH mise drops an entry from, or whose last entry it moves, replaces the caller's", async () => {
	const { bin, tools } = nativeMise();
	const [host, last] = [tempDir(), tempDir()];
	const top = repository({ "mise.toml": MISE_TOML, "mise.lock": LOCK });
	const same = (entry: string) => (posix ? entry : entry.toUpperCase());
	for (const [caller, expected] of [
		[{ ...callerWith([host, bin, last]), STUB_DROP: host }, [tools, same(bin), same(last)]],
		[callerWith([host, bin, tools]), [tools, same(host), same(bin)]],
	] as const) {
		const { delta } = await miseEnvironment(top, caller);
		expect(delta.prepend).toEqual({});
		const env = applyShellEnvironmentDelta(caller, delta, top);
		expect(pathNames(env)).toEqual(["PATH"]);
		expect(env.PATH!.split(delimiter)).toEqual([...expected]);
	}
});

test("quest check asks a mise task for its two files, in the shape a digest can name, and not for Nix", () => {
	const problems = (files: Record<string, string>, manifest = miseTask("a", "x")) =>
		manifestProblems((path): RootFile => {
			const text = { "quest.toml": manifest, ...files }[path];
			return text === undefined ? null : { kind: "file", text };
		});
	const good = { "mise.toml": MISE_TOML, "mise.lock": LOCK };
	expect(problems(good)).toEqual([]);
	expect(problems(good, `[repo]\ntask_cache = "public"\n${miseTask("a", "x")}`)).toEqual([]);
	expect(problems({ "mise.lock": LOCK }, `${miseTask("a", "x")}[fmt]\nrun = "x"\ntoolchain = "mise"\n`)).toEqual([
		expect.stringContaining("mise is needed by a, [fmt], but there is no mise.toml at its root"),
	]);
	expect(problems({ "mise.toml": MISE_TOML })).toEqual([expect.stringContaining("there is no mise.lock at its root")]);
	expect(miseProblem(() => ({ kind: "link" }), ["a"])).toContain("mise.toml is a symlink");
	expect(problems({ ...good, "mise.toml": "[tools" })).toEqual([expect.stringContaining("mise.toml does not parse")]);
	for (const [extra, name] of [
		['[env]\nA = "1"\n', "env"],
		['[settings]\nenv_file = ".env"\n', "settings.env_file"],
		["[settings.python]\nuv_venv_auto = true\n", "settings.python.uv_venv_auto"],
		['[hooks]\nenter = "x"\n', "hooks"],
		// Each takes a version, tool, or variable from what no digest names, though none is spelled like it.
		['[settings]\nidiomatic_version_file_enable_tools = ["node"]\n', "settings.idiomatic_version_file_enable_tools"],
		["[settings]\nall_compile = true\n", "settings.all_compile"],
		['[settings.python]\ndefault_packages_file = "a"\n', "settings.python.default_packages_file"],
		["[settings]\nmade_up_later = 1\n", "settings.made_up_later"],
		["settings = 1\n", "settings"],
	] as const)
		expect(problems({ ...good, "mise.toml": extra.startsWith("[") ? MISE_TOML + extra : extra })).toEqual([
			expect.stringContaining(`mise.toml sets ${name}, which no digest names`),
		]);
	// Even locked, mise 2026.11.6 takes these from the host.
	for (const value of ['"system"', '"path:/usr"', '["1", "system"]', '{ path = "/usr" }', '{ version = "path:/usr" }'])
		expect(problems({ ...good, "mise.toml": `[tools]\ntool = ${value}\nother = "1"\n` })).toEqual([
			expect.stringContaining("mise.toml takes tool from the host, which mise.lock does not pin"),
		]);
	expect(problems({ ...good, "mise.toml": `${MISE_TOML}[settings]\nlockfile = false\n` })).toEqual([
		expect.stringContaining("mise.toml sets settings.lockfile"),
	]);
	const settings = "[settings]\nexperimental = true\nlockfile = true\njobs = 4\n[settings.aqua]\ncosign = true\n";
	expect(problems({ ...good, "mise.toml": MISE_TOML + settings })).toEqual([]);
	// Both toolchains' problems at once.
	expect(problems({}, `${miseTask("a", "x")}[tests.n]\ntier = "pr"\nrun = "x"\n`)).toEqual([
		expect.stringContaining("mise is needed by a,"),
		expect.stringContaining("Nix is needed by n,"),
	]);
});

test("quest check refuses what mise.lock does not pin: hooks, templates, and backends without checksums", () => {
	const problem = (toml: string, lock = LOCK) =>
		miseProblem((path) => ({ kind: "file", text: path === "mise.toml" ? toml : lock }), ["a"]);
	expect(problem(MISE_TOML, locked("tool", "aqua:o/tool"))).toBeNull();
	// This repository's own files, which name real backends.
	const root = fileURLToPath(new URL("../../..", import.meta.url));
	expect(miseProblem((path) => ({ kind: "file", text: readFileSync(join(root, path), "utf8") }), ["a"])).toBeNull();

	for (const [value, key] of [
		['{ version = "1", postinstall = "curl example.com | sh" }', "postinstall"],
		['["1", { version = "2", postinstall = "x" }]', "postinstall"],
		['{ version = "1", virtualenv = ".venv" }', "virtualenv"],
	])
		expect(problem(`[tools]\ntool = ${value}\n`)).toContain(`mise.toml sets tool.${key}, which mise.lock does not pin`);
	expect(problem("[tools]\ntool = \"{{ exec(command='date') }}\"\n")).toContain("uses a template in tools");
	expect(problem(`${MISE_TOML}[tool_alias]\ntool = "{% if true %}a{% endif %}"\n`)).toContain("in tool_alias");
	// A [tasks] table's templates render only under `mise run`.
	expect(problem(`${MISE_TOML}[tasks.x]\nrun = "{{ env.HOME }}"\n`)).toBeNull();

	for (const backend of ["npm", "cargo", "pipx", "go", "gem", "asdf", "vfox", "ubi"]) {
		expect(problem(`[tools]\n"${backend}:x" = "1"\n`)).toContain(`mise.toml takes ${backend}:x from a backend`);
		expect(problem(`${MISE_TOML}[tool_alias]\ntool = "${backend}:x"\n`)).toContain(`takes ${backend}:x from`);
		// A bare name, such as prettier, tells its backend only in the lock.
		expect(problem(MISE_TOML, locked("tool", `${backend}:x`))).toContain(`mise.lock takes tool (${backend}:x) from`);
	}
	for (const backend of ["core:node", "aqua:o/r", "github:o/r"]) {
		expect(problem(MISE_TOML, locked("tool", backend))).toBeNull();
		expect(problem(MISE_TOML, locked("tool", backend, false))).toContain("mise.lock takes tool (");
	}
	// rustup, not mise, downloads and verifies Rust.
	const rust = (version: string) =>
		locked("rust", "core:rust", false).replace('version = "1"', `version = "${version}"`);
	for (const version of ["1.90.0", "nightly-2026-12-01", "beta-2026-12-01"])
		expect(problem(MISE_TOML, rust(version)), version).toBeNull();
	// But a channel's name says nothing about which release it is.
	for (const version of ["stable", "beta", "nightly"])
		expect(problem(MISE_TOML, rust(version))).toContain(`mise.lock locks rust at ${version}, whose release changes`);
	expect(problem(MISE_TOML, "[[tools")).toContain("mise.lock does not parse");
});

test.if(posix)("--explain-key installs nothing, and refuses to name a key without the locked tools", async () => {
	const { run, bin } = harness();
	const dir = repository({ "mise.toml": MISE_TOML, "mise.lock": LOCK, "quest.toml": miseTask("a", "tool") });
	const calls = () => readFileSync(join(bin, "calls"), "utf8").trim().split("\n");
	const explain = () => run(dir, {}, { explainKey: "a" });
	await expect(explain()).rejects.toThrow(/explaining a key installs nothing.*\ntool@1 would install$/s);
	expect(calls()).toEqual(["--version", "install --locked --dry-run-code"]);
	expect(existsSync(join(bin, "data"))).toBe(false);

	expect((await run(dir)).code).toBe(0);
	rmSync(join(bin, "calls"));
	expect((await explain()).stdout).toMatch(/^a digest [0-9a-f]{64}$/m);
	expect(calls()).toEqual(["--version", "install --locked --dry-run-code", "env --json"]);
	// Nor does a run install when there is nothing to, so its tools may be in a directory it cannot write.
	rmSync(join(bin, "data"), { recursive: true });
	rmSync(join(bin, "calls"));
	expect((await run(dir, {}, { remoteCache: false })).code).toBe(0);
	expect(calls()).not.toContain("install --locked");
	expect(existsSync(join(bin, "data"))).toBe(false);

	write(dir, { "mise.lock": "# unlocked\n" });
	await expect(explain()).rejects.toThrow("tool@1 is not in the lockfile");
});

test.if(posix)("runs sharing a mise data directory install one at a time", async () => {
	const { bin } = miseStub();
	const top = repository({ "mise.toml": MISE_TOML, "mise.lock": LOCK });
	// The stub fails an install that starts during another.
	const env = {
		PATH: `${bin}:${process.env.PATH}`,
		MISE_DATA_DIR: join(bin, "data"),
		STUB_INSTALL_SECONDS: "0.2",
		// Every run finds the tool missing, even one that starts after another installed it.
		STUB_MISSING: "1",
	};
	const script = `const { miseEnvironment } = await import(${JSON.stringify(new URL("../src/ci/mise.ts", import.meta.url).href)});
await miseEnvironment(${JSON.stringify(top)}, ${JSON.stringify(env)});`;
	await Promise.all(Array.from({ length: 3 }, () => promisify(execFile)(process.execPath, ["-e", script])));
	expect(readFileSync(join(bin, "calls"), "utf8").match(/^install --locked$/gm)).toHaveLength(3);
});

test.if(posix)('mise passes reach the remote cache only under cache = "remote"', async () => {
	for (const [scope, operations] of [
		["", []],
		["cache = true", []],
		['cache = "local"', []],
		['cache = "remote"', ["lookup", "upload", "lookup", "download"]],
	] as const) {
		const mise = miseStub();
		const { dir, calls, fetch, producer } = remoteFixture("public", {
			"mise.toml": MISE_TOML,
			"mise.lock": LOCK,
			"quest.toml": `[repo]\ntask_cache = "public"\n${miseTask("a", "tool", scope)}`,
		});
		const run = (cache: string) =>
			runIn(
				dir,
				{ all: true, cache: true },
				{
					PATH: `${mise.bin}:${process.env.PATH}`,
					MISE_DATA_DIR: join(mise.bin, "data"),
					XDG_CACHE_HOME: cache,
					...producer,
				},
				fetch,
			);
		const cache = tempDir();
		expect(ran(await run(cache)), scope).toEqual(["a | tool # locked 1"]);
		// This host replays its own pass whatever the scope, and another only a shared one.
		expect((await run(cache)).stderr).toContain("cached (hit) a");
		const other = await run(tempDir());
		expect(other.stderr.includes("cached (hit) a"), scope).toBe(scope === 'cache = "remote"');
		expect(calls.map(({ op }) => op)).toEqual([...operations]);
	}
});

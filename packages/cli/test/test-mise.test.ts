// `quest test` and `quest fmt` with `toolchain = "mise"`, against a stub mise that behaves as mise 2026.11.6 was seen to:
// `env` succeeds with a warning when a tool is not locked, so only `install --locked` refuses it.
import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { fmt } from "../src/ci/fmt";
import { manifestProblems } from "../src/ci/manifest";
import { miseProblem } from "../src/ci/mise-problem";
import type { RootFile, TestOptions } from "../src/ci/test";
import { tempDir } from "./fixture";
import { posix, quote, ran, repository, runIn, SH, write } from "./test-shared";

const MISE_TOML = '[tools]\ntool = "1"\n';
const LOCK = "# locked 1\n";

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
case "$*" in
--version) cat ${quote(join(bin, "version"))} ;;
"install --locked")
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
				{ PATH: `${mise.bin}:${process.env.PATH}`, XDG_CACHE_HOME: cache, ...env },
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
		"mise.lock": "unlocked\n",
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
		const env = { SECRET: "s", MISE_TOOL_VERSION: "2", __MISE_DIFF: "x", MISE_ENV: "prod", MISE_DATA_DIR: "/data" };
		expect(ran(await run(dir, env))).toEqual(["a | secret="]);
		// Nor does mise get the caller's settings, which could name another version.
		const settings = readFileSync(join(bin, "settings"), "utf8");
		expect(settings).not.toMatch(/MISE_TOOL_VERSION|__MISE_DIFF|MISE_ENV/);
		expect(settings).toContain("MISE_DATA_DIR=/data\n");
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

test.if(posix)("[fmt] runs on mise's tools", () => {
	const { bin } = miseStub();
	const dir = repository({
		"mise.toml": MISE_TOML,
		"mise.lock": LOCK,
		"quest.toml": '[fmt]\ntoolchain = "mise"\nrun = "tool > out"\n',
	});
	const env = { PATH: `${bin}:${process.env.PATH}` };
	expect(fmt(dir, [], env)).toBe(0);
	expect(readFileSync(join(dir, "out"), "utf8")).toBe("tool # locked 1\n");
	rmSync(join(dir, "mise.lock"));
	expect(() => fmt(dir, [], env)).toThrow("mise is needed by [fmt], but there is no mise.lock");
	symlinkSync("mise.toml", join(dir, "mise.lock"));
	expect(() => fmt(dir, [], env)).toThrow("mise.lock is a symlink");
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
	] as const)
		expect(problems({ ...good, "mise.toml": MISE_TOML + extra })).toEqual([
			expect.stringContaining(`mise.toml sets ${name}, which no digest names`),
		]);
	// Even locked, mise 2026.11.6 takes these from the host.
	for (const value of ['"system"', '"path:/usr"', '["1", "system"]', '{ path = "/usr" }', '{ version = "path:/usr" }'])
		expect(problems({ ...good, "mise.toml": `[tools]\ntool = ${value}\nother = "1"\n` })).toEqual([
			expect.stringContaining("mise.toml takes tool from the host, which mise.lock does not pin"),
		]);
	expect(problems({ ...good, "mise.toml": `${MISE_TOML}[settings]\nexperimental = true\n` })).toEqual([]);
	// Both toolchains' problems at once.
	expect(problems({}, `${miseTask("a", "x")}[tests.n]\ntier = "pr"\nrun = "x"\n`)).toEqual([
		expect.stringContaining("mise is needed by a,"),
		expect.stringContaining("Nix is needed by n,"),
	]);
});

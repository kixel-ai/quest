// `quest test`'s dev shells: which one a task enters, and its cached lookup and environment.

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { nixSystem } from "../src/ci/nix-drv-cache";
import { DEV_SHELL_ENV_SCHEMA_VERSION } from "../src/ci/shell-delta-cache";
import { tempDir } from "./fixture";
import {
	entered,
	metadata,
	posix,
	quote,
	ran,
	remoteFixture,
	repository,
	runIn,
	shellFiles,
	shellLookup,
	stubs,
	task,
	write,
} from "./test-shared";

test.if(posix)("inside nix develop, mbx's Cargo shim goes back in front of the dev shell's tools", async () => {
	const dir = repository({
		"flake.nix": "{}",
		// biome-ignore lint/suspicious/noTemplateCurlyInString: shell or Nix syntax the test runs or parses
		"quest.toml": '[tests.nixed]\ntier = "pr"\nrun = "echo first=${PATH%%:*}"\nenvironment = { A = "1" }\n',
	});
	// The launcher runs an inherited BASH_ENV no second time before the task's own Bash.
	const counter = join(tempDir(), "count");
	const startup = join(tempDir(), "startup.sh");
	writeFileSync(startup, `echo ran >> ${quote(counter)}\n`);
	const out = await runIn(dir, { all: true }, { MBX_CARGO_SHIM_DIR: "/shim", BASH_ENV: startup });
	expect(out.code, out.stderr).toBe(0);
	expect(out.stdout).toBe("nixed | first=/shim\n");
	expect(readFileSync(counter, "utf8")).toBe("ran\n");
	// Without it, the command is the shell's own.
	const plain = await runIn(dir, { all: true });
	expect(plain.log).toContain(`nix develop ${dir} --command env A=1 bash -eo pipefail -c echo first=\${PATH%%:*}`);
});

test.if(posix)("an uncached task reuses its shell's capture, and enters the shell without one", async () => {
	const dir = repository({
		"flake.nix": "{}",
		"quest.toml": [
			'[tests.job]\ntier="pr"\ndev_shell="server"\ncache=false\nrun="echo $STUB_NAME"\n',
			'[tests.web]\ntier="pr"\nrun="echo ok"\n',
		].join(""),
	});
	// Its shell names nothing in the checkout, or each run's own stub directory on PATH would key its own capture.
	write(dir, { ".git/stub-state": tempDir() });
	const env = { XDG_CACHE_HOME: tempDir(), ...entered(dir) };
	const go = async (cache: boolean, extra: NodeJS.ProcessEnv = {}) => {
		const out = await runIn(dir, { all: true, cache }, { ...env, ...extra });
		expect(out.code, out.stderr).toBe(0);
		expect(out.stdout).toContain("job | server\n");
		return out.log.filter((line) => line.startsWith(`nix develop ${dir}#devShells.${nixSystem()}.server`));
	};
	const enters = [`nix develop ${dir}#devShells.${nixSystem()}.server --command bash -eo pipefail -c echo $STUB_NAME`];
	expect(await go(true)).toEqual([expect.stringContaining("quest-env")]);
	expect(await go(true)).toEqual([]);
	expect(await go(false)).toEqual(enters);
	expect(await go(true, { QUEST_NO_SHELL_ENV_CACHE: "1" })).toEqual(enters);
	// A hook exporting a secret reproduces only live, which its capture finds out once.
	write(dir, { ".git/stub-hook": "export GH_TOKEN=hook" });
	env.XDG_CACHE_HOME = tempDir();
	expect(await go(true)).toEqual([expect.stringContaining("quest-env"), ...enters]);
	expect(await go(true)).toEqual(enters);
});

test.if(posix)("Cargo metadata comes from the workspace task's named shell", async () => {
	const dir = repository({
		"flake.nix": "{}",
		"Cargo.toml": "[workspace]",
		"Cargo.lock": "",
		"a/Cargo.toml": "",
		"b/Cargo.toml": "",
		"quest.toml": ["one", "two"]
			.map(
				(name) =>
					`[tests.${name}]\ntier="pr"\nworkspace="cargo"\ndev_shell="${name}"\nrun="echo $QUEST_UNITS $STUB_NAME"\n`,
			)
			.join(""),
	});
	write(dir, {
		".git/stub-hook": 'export STUB_METADATA="$PWD/.git/$STUB_NAME.json"',
		".git/one.json": metadata(dir, { a: {} }),
		".git/two.json": metadata(dir, { b: {} }),
	});
	for (const cache of [true, false]) {
		const out = await runIn(dir, { all: true, cache }, { XDG_CACHE_HOME: tempDir() });
		expect(ran(out)).toEqual(["one | a one", "two | b two"]);
	}
});

test.if(posix)("dev-shell lookup verifies and keys tracked relative path inputs, including submodules", async () => {
	const lock = (path: string) => JSON.stringify({ nodes: { dep: { parent: [], locked: { type: "path", path } } } });
	const dir = repository({
		...shellFiles,
		"quest.toml": shellFiles["quest.toml"].replace('"nix/"', '"dep/"'),
		"flake.lock": lock("./dep"),
	});
	const inner = repository({ "tool.nix": "1" });
	execFileSync("git", ["-C", dir, "-c", "protocol.file.allow=always", "submodule", "add", "-q", inner, "dep"]);
	const { calls } = shellLookup();
	const lookup = () => calls(dir, { STUB_READ: "dep/tool.nix" });
	expect(await lookup()).toBe(2);
	write(dir, { "src/a": "dirty" });
	expect(await lookup()).toBe(0);
	for (const value of ["2", "3"]) {
		write(dir, { "dep/tool.nix": value });
		expect(await lookup()).toBe(2);
		expect(await lookup()).toBe(0);
	}
	write(dir, { "flake.nix": "different store path" });
	for (const extra of [{ STUB_PROBE: "src/a" }, { STUB_READ: "src/a" }]) {
		expect(await calls(dir, extra)).toBe(2);
		expect(await calls(dir, extra)).toBe(2);
	}
	write(dir, { "flake.lock": lock("./src"), "quest.toml": shellFiles["quest.toml"] });
	expect(await calls(dir, { STUB_READ: "src/a" })).toBe(2);
	expect(await calls(dir)).toBe(0);
	write(dir, { "src/a": "changed" });
	expect(await calls(dir)).toBe(2);
	// A probe inside a path input sees files no key covers, so its shell stays live.
	write(dir, { "src/a": "builtins.pathExists ../optional" });
	expect(await calls(dir)).toBe(1);
	expect(await calls(dir)).toBe(1);
	write(dir, { "untracked/file": "" });
	for (const path of ["../outside", inner, "./untracked", "./missing"]) {
		write(dir, { "flake.lock": lock(path) });
		expect(await calls(dir), path).toBe(1);
		expect(await calls(dir), path).toBe(1);
	}
});

test.if(posix)("dev-shell lookup keeps each named shell's verified derivation apart", async () => {
	const dir = repository({
		...shellFiles,
		"quest.toml": `${shellFiles["quest.toml"]}[tests.rust]\ntier = "pr"\nrun = "true"\npaths = ["src/"]\ndev_shell = "rust"\n`,
	});
	const { env, calls } = shellLookup();
	const shells = dirname(env.STUB_SHELL);
	writeFileSync(join(shells, "rust.drv"), "");
	// Each shell is looked up and verified against the filtered flake once, then both hit.
	expect(await calls(dir, { STUB_SHELLS: shells })).toBe(4);
	expect(await calls(dir, { STUB_SHELLS: shells })).toBe(0);
});

test.if(posix)(
	"dev-shell lookup diagnoses undeclared reads and probes, including a probe absent on the first run",
	async () => {
		const dir = repository({
			...shellFiles,
			"flake.nix": "builtins.pathExists ./optional",
			"missing.lock": "tracked",
		});
		const { calls } = shellLookup();
		const run = () => calls(dir, { STUB_PROBE: "optional" });
		expect(await run()).toBe(2);
		write(dir, { optional: "tracked" });
		execFileSync("git", ["-C", dir, "add", "optional"]);
		await expect(run()).rejects.toThrow(/\[repo\] shell/);
		write(dir, { "flake.nix": "builtins.readFile ./missing.lock" });
		await expect(calls(dir, { STUB_READ: "missing.lock" })).rejects.toThrow(/\[repo\] shell[\s\S]*missing.lock/);
		write(dir, { "quest.toml": shellFiles["quest.toml"].replace('"nix/"', '"nix/", "missing.lock"') });
		expect(await calls(dir, { STUB_READ: "missing.lock" })).toBe(2);
		expect(await calls(dir)).toBe(0);
	},
);

test.if(posix)(
	"a change to the flake picks every Nix test, and only a new shell or the test's own files miss its pass",
	async () => {
		const dir = repository({
			"flake.nix": "{}\n",
			"flake.lock": "{}\n",
			"nix/shell.nix": "{}\n",
			"package.json": "{}\n",
			"quest.toml": [
				'[repo]\ninvalidate_all = ["package.json"]\nshell = ["nix/"]\n',
				'[tests.check]\ntier = "pr"\nrun = "echo checked"\npaths = ["src/"]\n',
				'[tests.format]\ntier = "pr"\nrun = "echo formatted"\npaths = ["**/*.nix"]\n',
				task("host", "echo host", 'paths = ["src/"]'),
			].join(""),
			"src/a": "1",
		});
		const env = { XDG_CACHE_HOME: tempDir() };
		const go = (extra: NodeJS.ProcessEnv = {}) => runIn(dir, { cache: true }, { ...env, ...extra });
		const cached = (out: { stderr: string }) =>
			out.stderr
				.split("\n")
				.filter((line) => line.startsWith("quest: cached (hit) "))
				.sort();
		expect(ran(await runIn(dir, { all: true, cache: true }, env))).toEqual([
			"check  | checked",
			"format | formatted",
			"host   | host",
		]);
		// The shell's derivation is unchanged, so check takes its pass while format, whose paths name the files, reruns.
		for (const [path, text] of [
			["flake.nix", "# a comment\n{}\n"],
			["flake.lock", '{"nodes": {}}\n'],
			["nix/shell.nix", "# a comment\n{}\n"],
		]) {
			write(dir, { [path!]: text! });
			const out = await go();
			expect(ran(out), path).toEqual(path === "flake.lock" ? [] : ["format | formatted"]);
			expect(cached(out), path).toEqual(
				path === "flake.lock"
					? ["quest: cached (hit) check", "quest: cached (hit) format"]
					: ["quest: cached (hit) check"],
			);
		}
		// A change to the shell's derivation misses every Nix test's pass, and still leaves the task without Nix alone.
		expect(ran(await go({ STUB_SHELL: "/nix/store/other-shell.drv" }))).toEqual([
			"check  | checked",
			"format | formatted",
		]);
		// An invalidate_all file is in every digest.
		execFileSync("git", ["-C", dir, "checkout", "-q", "--", "."]);
		write(dir, { "package.json": '{"name": "a"}\n' });
		expect(ran(await go())).toEqual(["check  | checked", "format | formatted", "host   | host"]);
	},
);

test.if(posix)("setup runs only for cache misses and explicit requests", async () => {
	const dir = repository({
		"flake.nix": "{}",
		"quest.toml": [
			'[tests.check]\ntier = "pr"\nrun = "cat out/gen src/check"\nafter = ["gen"]\npaths = ["src/check"]\n',
			'[tests.other]\ntier = "pr"\nrun = "cat out/gen"\nafter = ["gen"]\npaths = ["src/other"]\n',
			'[tests.alone]\ntier = "pr"\nrun = "echo alone"\npaths = ["src/alone"]\n',
			'[setup.prepare]\nrun = "mkdir -p out; echo prepared"\n',
			'[setup.gen]\nrun = "cat schema/a > out/gen; echo generated"\ninputs = ["schema/"]\nafter = ["prepare"]\n',
		].join(""),
		"src/check": "first\n",
		"src/other": "other\n",
		"schema/a": "one\n",
		".gitignore": "out/\n",
	});
	const env = { XDG_CACHE_HOME: tempDir() };
	const go = (only: string[] | null = null) => runIn(dir, { all: true, cache: true, only }, env);
	expect((await go()).code).toBe(0);
	rmSync(join(dir, "out"), { recursive: true });

	const warm = await go();
	expect(warm.code).toBe(0);
	expect(ran(warm)).toEqual([]);
	expect(warm.stderr).toContain("quest: 3 passed (3 cached)\n");
	expect(existsSync(join(dir, "out"))).toBe(false);

	// Only check misses. Its command reads the output of both steps through the setup chain.
	write(dir, { "src/check": "second\n" });
	const miss = await go(["check", "other"]);
	expect(miss.code).toBe(0);
	expect(ran(miss)).toEqual(["check   | one", "check   | second", "gen     | generated", "prepare | prepared"]);
	expect(miss.stderr).toContain("quest: cached (hit) other\n");
	rmSync(join(dir, "out"), { recursive: true });

	const explicit = await go(["check", "gen"]);
	expect(explicit.code).toBe(0);
	expect(ran(explicit)).toEqual(["gen     | generated", "prepare | prepared"]);
	expect(explicit.stderr).toContain("quest: cached (hit) check\n");

	// A cached consumer still waits for a retained prerequisite through a setup it can skip.
	const ancestor = await go(["check", "prepare"]);
	expect(ancestor.code).toBe(0);
	expect(ran(ancestor)).toEqual(["prepare | prepared"]);
	expect(ancestor.stderr).toMatch(/quest: prepare passed[^\n]*\nquest: check passed, cached/);

	// A change to a setup input invalidates both consumers' passes.
	write(dir, { "schema/a": "two\n" });
	const changed = await go();
	expect(changed.code).toBe(0);
	expect(ran(changed)).toEqual([
		"check   | second",
		"check   | two",
		"gen     | generated",
		"other   | two",
		"prepare | prepared",
	]);
	expect(changed.stderr).toContain("quest: cached (hit) alone\n");
});

test.if(posix)("a keyed shell preserves live-only hook exports and rechecks the stock mbx shim", async () => {
	const stockHook = readFileSync(new URL("../../../nix/mbx-shell-hook.sh", import.meta.url), "utf8");
	const dir = repository({
		"flake.nix": "{}",
		"src/a": "1",
		"quest.toml":
			'[tests.check]\ntier = "pr"\npaths = ["src/"]\nrun = \'printf "%s:%s\\n" "$(cargo)" "$AWS_REGION"\'\n',
	});
	const { bin, log } = stubs();
	const cacheHome = tempDir();
	const shim = join(dir, ".git/mbx/cargo");
	writeFileSync(join(bin, "cargo"), "#!/bin/sh\necho toolchain\n", { mode: 0o755 });
	writeFileSync(join(bin, "mbx"), `#!/bin/sh\nprintf 'mbx shim: %s\\n' ${quote(shim)}\nexit 1\n`, { mode: 0o755 });
	const env = { PATH: `${bin}:${process.env.PATH}`, XDG_CACHE_HOME: cacheHome };
	const run = async (change: string, extraEnv: NodeJS.ProcessEnv = {}) => {
		write(dir, { "src/a": change });
		writeFileSync(log, "");
		const out = await runIn(dir, { all: true, cache: true }, { ...env, ...extraEnv });
		const captures = readFileSync(log, "utf8")
			.split("\n")
			.filter((line) => line.startsWith("nix develop ")).length;
		expect(out.code, out.stderr).toBe(0);
		return { stdout: out.stdout, captures };
	};
	write(dir, { ".git/stub-hook": stockHook });
	expect(await run("initial")).toEqual({ stdout: "check | toolchain:\n", captures: 1 });

	write(dir, { ".git/mbx/cargo": "#!/bin/sh\necho shim\n" });
	chmodSync(shim, 0o755);
	expect(await run("installed")).toEqual({ stdout: "check | shim:\n", captures: 1 });
	expect(await run("warm")).toEqual({ stdout: "check | shim:\n", captures: 0 });

	rmSync(shim);
	expect(await run("removed")).toEqual({ stdout: "check | toolchain:\n", captures: 1 });

	const freshCache = tempDir();
	write(dir, { ".git/stub-hook": 'export AWS_REGION="hook-$AWS_REGION"\n' });
	expect(await run("live", { XDG_CACHE_HOME: freshCache, AWS_REGION: "caller" })).toEqual({
		stdout: "check | toolchain:hook-caller\n",
		captures: 2,
	});
	// The shell is marked live, with nothing of the hook's, so a later run enters it live at once.
	const database = new Database(join(freshCache, "quest/dev-shell-env.sqlite"));
	const value = database.query<{ value: string }, []>("SELECT value FROM entries").get()!.value;
	database.close();
	expect(JSON.parse(value)).toEqual({
		version: DEV_SHELL_ENV_SCHEMA_VERSION,
		kind: "live",
	});
	expect(await run("again", { XDG_CACHE_HOME: freshCache, AWS_REGION: "later" })).toEqual({
		stdout: "check | toolchain:hook-later\n",
		captures: 1,
	});
});

test.if(posix)(
	"every checkout of a dev shell shares its captured environment unless the shell names the checkout",
	async () => {
		const state = tempDir();
		const cache = { XDG_CACHE_HOME: tempDir() };
		const checkout = (hook = "") => {
			const dir = repository({
				"flake.nix": "{}",
				"quest.toml":
					// biome-ignore lint/suspicious/noTemplateCurlyInString: shell or Nix syntax the test runs or parses
					'[tests.where]\ntier = "pr"\ncache = false\nrun = \'echo "root=$QUEST_DEV_SHELL out=$out foo=${FOO-unset} last=${PATH##*:}"\'\n' +
					// A cached task, so the run captures the shell.
					'[tests.keyed]\ntier = "pr"\nrun = "true"\n',
			});
			write(dir, { ".git/stub-state": state, ".git/stub-hook": hook });
			return dir;
		};
		const run = async (dir: string, shell: string) => {
			const out = await runIn(dir, { all: true, cache: true }, { ...cache, STUB_SHELL: shell });
			expect(out.code, out.stderr).toBe(0);
			return { stdout: out.stdout, captures: out.log.filter((line) => line.startsWith("nix develop ")).length };
		};
		const tail = process.env.PATH!.split(":").at(-1)!;
		const where = (dir: string, foo = "unset", last = tail) =>
			`where | root=${dir} out=${dir}/outputs/out foo=${foo} last=${last}\n`;
		// The stock root and output point at whichever checkout applies the shell, which the first captured alone, and a
		// task the cache keys none of runs in it without entering the shell.
		const [a, b] = [checkout(), checkout()];
		expect(await run(a, "/nix/store/shared.drv")).toEqual({ stdout: where(a), captures: 1 });
		expect(await run(b, "/nix/store/shared.drv")).toEqual({ stdout: where(b), captures: 0 });
		// A hook pointing anything else at its checkout keeps the capture to that checkout.
		const rooted = 'export FOO="$PWD/x"\n';
		const [c, d] = [checkout(rooted), checkout(rooted)];
		expect(await run(c, "/nix/store/rooted.drv")).toEqual({ stdout: where(c, `${c}/x`), captures: 1 });
		expect(await run(d, "/nix/store/rooted.drv")).toEqual({ stdout: where(d, `${d}/x`), captures: 1 });
		// So does one that rewrites the caller's PATH rather than only putting its tools in front of it.
		const appended = 'export PATH="$PATH:/appended"\n';
		const [e, f] = [checkout(appended), checkout(appended)];
		expect(await run(e, "/nix/store/appended.drv")).toEqual({
			stdout: where(e, "unset", "/appended"),
			captures: 1,
		});
		expect(await run(f, "/nix/store/appended.drv")).toEqual({
			stdout: where(f, "unset", "/appended"),
			captures: 1,
		});
	},
);

test.if(posix)("checkouts share a shell whose hook moves the caller's mbx shim to the front", async () => {
	const stockHook = readFileSync(new URL("../../../nix/mbx-shell-hook.sh", import.meta.url), "utf8");
	const { bin, log } = stubs();
	const [shims, state] = [tempDir(), tempDir()];
	writeFileSync(join(shims, "cargo"), "#!/bin/sh\necho shim\n", { mode: 0o755 });
	writeFileSync(join(bin, "cargo"), "#!/bin/sh\necho toolchain\n", { mode: 0o755 });
	writeFileSync(join(bin, "mbx"), `#!/bin/sh\nprintf 'mbx shim: %s\\n' ${quote(join(shims, "cargo"))}\n`, {
		mode: 0o755,
	});
	const cache = { XDG_CACHE_HOME: tempDir() };
	const captures: number[] = [];
	for (const PATH of [
		// As an agent's own dev shell leaves it, the shim's directory in the middle included.
		`${shims}:${bin}:${shims}:${process.env.PATH}`,
		`${shims}:${bin}:${shims}:${process.env.PATH}`,
		// The stock hook reads no more of PATH than its mbx, so callers with other entries share the capture too.
		`${bin}:${process.env.PATH}`,
		`${tempDir()}:${bin}:${shims}:${process.env.PATH}`,
	]) {
		const dir = repository({
			"flake.nix": "{}",
			"quest.toml":
				'[tests.check]\ntier = "pr"\ncache = false\nrun = "cargo"\n' +
				// A cached task, so the run captures the shell.
				'[tests.keyed]\ntier = "pr"\nrun = "true"\n',
		});
		write(dir, { ".git/stub-state": state, ".git/stub-hook": stockHook });
		writeFileSync(log, "");
		const out = await runIn(dir, { all: true, cache: true }, { ...cache, PATH, STUB_SHELL: "/nix/store/shim.drv" });
		expect(out.code, out.stderr).toBe(0);
		expect(out.stdout).toBe("check | shim\n");
		captures.push(
			readFileSync(log, "utf8")
				.split("\n")
				.filter((line) => line.startsWith("nix develop ")).length,
		);
	}
	expect(captures).toEqual([1, 0, 0, 0]);
});

test.if(posix)("a cached shell runs the Cargo its live one does, however its hook rewrites PATH", async () => {
	const stockHook = readFileSync(new URL("../../../nix/mbx-shell-hook.sh", import.meta.url), "utf8");
	const { bin } = stubs();
	const shims = tempDir();
	writeFileSync(join(shims, "cargo"), "#!/bin/sh\necho shim\n", { mode: 0o755 });
	writeFileSync(join(bin, "cargo"), "#!/bin/sh\necho toolchain\n", { mode: 0o755 });
	writeFileSync(join(bin, "mbx"), `#!/bin/sh\nprintf 'mbx shim: %s\\n' ${quote(join(shims, "cargo"))}\n`, {
		mode: 0o755,
	});
	const caller = `${shims}:${bin}:${process.env.PATH}`;
	for (const [hook, cargo] of [
		// Without the stock hook, only the caller's own PATH puts the shim first.
		['export PATH="$PATH:/appended"\n', "shim"],
		[`export PATH="${bin}:$PATH:/appended"\n`, "toolchain"],
		// What the stock hook chose, its shell's own hook can still append to or take back.
		[`${stockHook}export PATH="$PATH:/appended"\n`, "shim"],
		[`${stockHook}export PATH="\${PATH#*:}"\n`, "toolchain"],
	] as const) {
		const dir = repository({ "flake.nix": "{}", "quest.toml": '[tests.check]\ntier = "pr"\nrun = "cargo"\n' });
		write(dir, { ".git/stub-hook": hook });
		const env = { PATH: caller, XDG_CACHE_HOME: tempDir() };
		const live = await runIn(dir, { all: true }, env);
		expect(live.stdout, live.stderr).toBe(`check | ${cargo}\n`);
		// The second run applies the first's capture to the caller's PATH.
		for (const extra of ["1", "2"]) {
			write(dir, { extra });
			const cached = await runIn(dir, { all: true, cache: true }, env);
			expect(cached.stdout, `${hook}${cached.stderr}`).toBe(live.stdout);
		}
	}
});

test.if(posix)("a Cargo selection replays from the remote cache only when every crate in it hits", async () => {
	const { dir, producer, fetch, passes } = remoteFixture("public", {
		"Cargo.toml": '[workspace]\nmembers = ["a", "b"]\n',
		"a/Cargo.toml": "",
		"a/src/lib.rs": "",
		"b/Cargo.toml": "",
		"b/src/lib.rs": "",
		"Cargo.lock": "version = 4\n",
		"quest.toml": `[repo]\ntask_cache = "public"\n\n[tests.test]\ntier = "pr"\nrun = 'echo "testing $QUEST_UNITS"'\nworkspace = "cargo"\n`,
	});
	const file = join(dir, ".git", "stub-metadata.json");
	writeFileSync(file, metadata(dir, { a: {}, b: {} }));
	const go = (extra: NodeJS.ProcessEnv) =>
		runIn(dir, { all: true, cache: true }, { STUB_METADATA: file, XDG_CACHE_HOME: tempDir(), ...extra }, fetch);

	const first = await go(producer);
	expect(first.code, first.stderr).toBe(0);
	expect(ran(first)).toEqual(["test | testing a b"]);
	expect(passes.size).toBe(2);

	// Another host takes the whole selection under the keys the producer uploaded.
	const second = await go({});
	expect(second.code, second.stderr).toBe(0);
	expect(ran(second)).toEqual([]);
	expect(second.stderr).toContain("quest: 2 passed (2 cached)\n");

	// One crate's pass alone cannot replay part of a selection Cargo builds together.
	passes.delete([...passes.keys()].find((path) => path.includes("/test/b/"))!);
	const third = await go({});
	expect(third.code, third.stderr).toBe(0);
	expect(ran(third)).toEqual(["test | testing a b"]);
});

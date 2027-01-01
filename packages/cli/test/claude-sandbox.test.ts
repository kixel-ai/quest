import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { stubEnv } from "@kixel-ai/quest-test-support/stubs";
import { worktreeEnvironment } from "../src/review/base";
import { claudeSandbox, confinementDeniedRead, confinementPaths, inside } from "../src/review/claude-sandbox";
import { ReviewerUnavailableError } from "../src/review/errors";
import { linuxReviewDirectory } from "../src/review/harness";
import { agySettings } from "../src/review/harnesses/agy";
import { claude, claudeFlags } from "../src/review/harnesses/claude";
import { codexPermissions } from "../src/review/harnesses/codex";
import { cachedReadiness } from "../src/review/host";
import { gitSettings } from "../src/review/sandbox-env";
import { reviewDirectory, withScratch } from "../src/review/scratch";
import { onTestEnd, tempDir } from "./fixture";
import { fakes, git, inProcess, quest, setup } from "./review-fakes";

/** A home holding a clone and a linked worktree of it, whose shared repository lies outside the worktree. */
function layout() {
	const home = join(realpathSync(tempDir()), "home");
	const main = join(home, "work", "main");
	mkdirSync(main, { recursive: true });
	git(main, "init", "-q", "-b", "main");
	writeFileSync(join(main, "a.ts"), "export const a = 1;\n");
	git(main, "add", ".");
	git(main, "-c", "user.name=t", "-c", "user.email=t@localhost", "commit", "-qm", "base");
	const root = join(home, "work", "wt");
	git(main, "worktree", "add", "-q", "--detach", root);
	return { home, main, root };
}

const confine = (root: string, env: NodeJS.ProcessEnv, trusted = true, readable?: string) =>
	claudeSandbox({
		root,
		temporary: "/turn",
		env,
		credentials: ["ANTHROPIC_API_KEY"],
		trusted,
		...(readable && { readable }),
	});

test.skipIf(process.platform === "win32")(
	"commands read the checkout and dependencies in an otherwise hidden home",
	() => {
		const { home, main, root } = layout();
		const readable = join(home, "diffs");
		const registry = join(home, ".cargo", "registry");
		const bin = join(home, "bin");
		for (const dir of [readable, registry, bin, join(main, ".git", "quest"), join(home, ".ssh")])
			mkdirSync(dir, { recursive: true });
		writeFileSync(join(bin, "rg"), "", { mode: 0o755 });
		const { permissions, sandbox } = confine(root, { HOME: home, PATH: `${bin}:relative:/usr/bin` }, true, readable);
		const { denyRead, allowRead, denyWrite } = sandbox.filesystem;
		expect(denyRead).toEqual(expect.arrayContaining([home, join(main, ".git", "quest")]));
		expect(allowRead.filter((path) => path.startsWith(home) || path === "/turn").sort()).toEqual(
			["/turn", registry, bin, readable, join(main, ".git"), join(main, ".git", "config"), root].sort(),
		);
		// Claude Code would otherwise open each of these to writes.
		expect(denyWrite).toEqual(expect.arrayContaining([root, join(main, ".git"), readable, home]));
		// File tools run outside the sandbox, so their rules name no place under home but the dependencies.
		expect(permissions.allow.filter((rule) => rule.includes(home))).toEqual([`Read(/${registry}/**)`]);
		expect(permissions.allow).toContain("Bash");
		for (const dir of ["/usr", "/nix/store", "/opt/homebrew"]) {
			expect(permissions.allow.includes(`Read(/${dir}/**)`)).toBe(existsSync(dir));
			if (existsSync(dir)) expect(permissions.allow).toContain(`Read(/${realpathSync(dir)}/**)`);
		}
	},
);

test.skipIf(process.platform === "win32")(
	"commands read no Quest token, nor what a broker minted, wherever they lie",
	() => {
		const { home, root } = layout();
		const outside = realpathSync(tempDir());
		const [secrets, cache] = [join(outside, "secrets"), join(outside, "cache")];
		const config = join(home, ".config", "quest");
		for (const dir of [secrets, cache, config]) mkdirSync(dir, { recursive: true });
		for (const name of ["ingest.json", "github-broker.json", "query.json", "app.pem"]) {
			writeFileSync(join(secrets, name), "{}");
			symlinkSync(join(secrets, name), join(config, name));
		}
		const env = {
			HOME: home,
			XDG_CONFIG_HOME: join(home, ".config"),
			XDG_CACHE_HOME: cache,
			QUEST_GITHUB_APP_KEY: join(config, "app.pem"),
		};
		expect(confine(root, env).sandbox.filesystem.denyRead).toEqual(
			expect.arrayContaining([
				home,
				cache,
				...["ingest.json", "github-broker.json", "query.json", "app.pem"].map((name) => join(secrets, name)),
			]),
		);
	},
);

test.skipIf(process.platform === "win32")("a checkout's commands read the objects it borrows", () => {
	const { home, main } = layout();
	const checkout = join(home, "checkout");
	git(home, "clone", "-q", "--shared", main, checkout);
	const { sandbox } = confine(checkout, { HOME: home });
	expect(sandbox.filesystem.allowRead).toContain(join(main, ".git", "objects"));
	expect(sandbox.filesystem.allowRead).not.toContain(join(main, ".git"));
});

test.skipIf(process.platform === "win32")("commands inherit no variable but the plain ones", () => {
	const { home, root } = layout();
	const env = { HOME: home, PATH: "/usr/bin", LC_ALL: "C", GH_TOKEN: "x", DATABASE_URL: "x" };
	const names = confine(root, env).sandbox.credentials.envVars.map(({ name }) => name);
	expect(names).toEqual(["ANTHROPIC_API_KEY", "DATABASE_URL", "GH_TOKEN"]);
});

test.skipIf(process.platform === "win32")("a checkout holding the home directory cannot be confined", () => {
	const { main } = layout();
	const inner = join(main, "home");
	mkdirSync(inner);
	const link = join(tempDir(), "home");
	symlinkSync(inner, link);
	for (const home of [main, inner, link]) expect(() => confine(main, { HOME: home })).toThrow(ReviewerUnavailableError);
});

/** The mode and settings a reviewer of `root` runs with. */
function flags(root: string, home: string, extra: { trusted?: boolean; tools?: string }) {
	const argv = claudeFlags({
		mergeBase: "",
		root,
		scratch: join(home, "scratch"),
		instructions: "i",
		model: "m",
		effort: "low",
		schema: {},
		schemaFile: join(tempDir(), "s.json"),
		env: { HOME: home },
		...extra,
	});
	const at = (flag: string) => argv[argv.indexOf(flag) + 1]!;
	return { mode: at("--permission-mode"), settings: JSON.parse(at("--settings")) };
}

test.skipIf(process.platform === "win32")("only a change by a known writer runs commands on the sandbox's word", () => {
	const { home, root } = layout();
	const writer = flags(root, home, { trusted: true });
	expect(writer.mode).toBe("default");
	expect(writer.settings.sandbox.autoAllowBashIfSandboxed).toBe(true);
	for (const extra of [{}, { trusted: false }]) {
		const { mode, settings } = flags(root, home, extra);
		expect(mode).toBe("dontAsk");
		expect(settings.permissions.allow).toEqual([]);
		expect(settings.sandbox.autoAllowBashIfSandboxed).toBe(false);
	}
	for (const { settings } of [writer, flags(root, home, {})]) {
		expect(settings.crossSessionInbound).toBe("refuse");
		expect(settings.sandbox).toMatchObject({
			enabled: true,
			failIfUnavailable: true,
			allowUnsandboxedCommands: false,
			network: { allowedDomains: [], strictAllowlist: true },
		});
	}
});

const missing = "bubblewrap (bwrap) not installed";

test.skipIf(process.platform === "win32")("only a refused Linux sandbox names missing packages", async () => {
	const refused = "Sandbox required but unavailable";
	const bin = tempDir();
	const probe = (stderr: string) =>
		claude.supported!(async () => ({ code: 1, signal: null, stderr, forwarded: false }), bin, { PATH: bin });
	// Some Claude installs supply their own sandbox even with an empty PATH.
	await probe("no prompt provided");
	for (const [program, packages] of [
		["", "bubblewrap (bwrap) and socat"],
		["bwrap", "socat"],
		["socat", ""],
	] as const) {
		if (program) writeFileSync(join(bin, program), "", { mode: 0o755 });
		const hint = process.platform === "linux" && packages ? ` Install ${packages} on PATH.` : "";
		await expect(probe(refused)).rejects.toMatchObject({ reason: "not supported", message: refused + hint });
	}
});

fakes("a host whose sandbox Claude Code cannot start is not ready, and runs no turn", async () => {
	const s = setup();
	stubEnv("FAKE_NO_SANDBOX", missing);
	expect((await cachedReadiness(process.env, { transport: inProcess })).claude).toMatchObject({
		state: "unsupported",
		error: expect.stringContaining(missing),
	});
	const result = await quest("--root", s.repo, "review", "--harness", "claude");
	expect(result.code).toBe(3);
	expect(result.stderr).toContain(missing);
	expect(s.calls().filter((call) => call.argv.includes("--session-id"))).toEqual([]);
});

fakes("a sandbox lost after the check counts Claude unavailable", async () => {
	const s = setup();
	stubEnv(
		"FAKE_REVIEW_RESULT",
		JSON.stringify({ is_error: true, startup_failure_reason: "sandbox_required_unavailable", errors: [missing] }),
	);
	const result = await quest("--root", s.repo, "review", "--harness", "claude");
	expect(result.code).toBe(3);
	expect(result.stderr).toContain(missing);
});

test.skipIf(process.platform === "win32")(
	"no spelling of home on PATH opens it, and logins kept elsewhere stay hidden",
	() => {
		const { home, root } = layout();
		const codex = join(realpathSync(tempDir()), "codex");
		mkdirSync(codex);
		symlinkSync(home, join(home, "loop"));
		const env = { HOME: home, PATH: `${home}/:${home}/work/..:${home}/loop`, CODEX_HOME: codex };
		const { denyRead, allowRead } = confine(root, env).sandbox.filesystem;
		expect(allowRead.filter((path) => realpathSync(existsSync(path) ? path : "/") === home)).toEqual([]);
		expect(denyRead).toContain(codex);
	},
);

test.skipIf(process.platform === "win32")("commands keep the Git settings quest makes, but none of the user's", () => {
	const { home, main, root } = layout();
	git(main, "config", "filter.gen.clean", "./tools/clean.sh");
	const withheld = (env: NodeJS.ProcessEnv) =>
		confine(root, env)
			.sandbox.credentials.envVars.map(({ name }) => name)
			.filter((name) => name.startsWith("GIT_"));
	expect(withheld(worktreeEnvironment({ HOME: home, PATH: process.env.PATH }))).toEqual([]);
	const user = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.extraHeader", GIT_CONFIG_VALUE_0: "Authorization: x" };
	expect(withheld({ HOME: home, ...user })).toEqual(Object.keys(user));
});

test("required programs under home stay readable without admitting arbitrary PATH directories", () => {
	const { root, home } = layout();
	const bin = join(home, ".local", "bin");
	const privateBin = join(home, "private-bin");
	const cache = join(home, "cache");
	const runtime = join(home, "run");
	for (const dir of [bin, privateBin, cache, runtime]) mkdirSync(dir, { recursive: true });
	const install = join(home, "versions", "node");
	if (process.platform === "win32") {
		writeFileSync(join(bin, "node.exe"), "");
	} else {
		mkdirSync(install, { recursive: true });
		const executable = join(install, "node");
		writeFileSync(executable, "", { mode: 0o755 });
		symlinkSync(executable, join(bin, "node"));
	}
	const { programs } = confinementPaths(root, {
		HOME: home,
		XDG_RUNTIME_DIR: runtime,
		XDG_CACHE_HOME: cache,
		PATH: [bin, privateBin, home, cache, runtime].join(delimiter),
	});
	expect(programs).toContain(bin);
	if (process.platform !== "win32") expect(programs).toContain(install);
	for (const denied of [privateBin, home, cache, runtime]) expect(programs).not.toContain(denied);
});

test.skipIf(process.platform === "win32")("QUEST_REVIEW_DIR is hidden beside the shared review directory", () => {
	const { home, root } = layout();
	// Outside the home and temporary directories, so no other rule hides it.
	const reviews = realpathSync(mkdtempSync("/var/tmp/quest-test-"));
	onTestEnd(async () => rmSync(reviews, { recursive: true }));
	const bin = join(reviews, "bin");
	mkdirSync(bin);
	writeFileSync(join(bin, "rg"), "", { mode: 0o755 });
	const env = { HOME: home, QUEST_REVIEW_DIR: reviews, PATH: [bin, process.env.PATH].join(delimiter) };
	expect(reviewDirectory(env)).toBe(reviews);
	const { filesystem, credentials } = confine(root, env).sandbox;
	expect(filesystem.denyRead).toContain(reviews);
	expect(filesystem.allowRead).not.toContain(bin);
	expect(credentials.envVars).toContainEqual({ name: "QUEST_REVIEW_DIR", mode: "deny" });
	const denied = confinementDeniedRead(confinementPaths(root, env), env);
	expect(denied).toContain(reviews);
	if (linuxReviewDirectory) expect(denied).toContain(linuxReviewDirectory);
});

test.skipIf(process.platform !== "linux")("nested denied temporary paths collapse to their outer mask", () => {
	const { home, root } = layout();
	const outer = join(home, "runtime");
	const nested = join(outer, "nested");
	mkdirSync(nested, { recursive: true });
	const filesystem = codexPermissions(root, {
		HOME: home,
		XDG_RUNTIME_DIR: outer,
		TMPDIR: nested,
	});
	const profile = filesystem.find((arg) => arg.startsWith("permissions.quest_review.filesystem="));
	expect(profile).toContain(`${JSON.stringify(outer)}="deny"`);
	expect(profile).not.toContain(`${JSON.stringify(nested)}="deny"`);
});

test.skipIf(process.platform !== "linux")("hides the rest of its run's tree and every other run's from Claude", () => {
	const { root, home } = layout();
	return withScratch({}, (sibling) =>
		withScratch({}, async (scratch) => {
			const readable = join(scratch, "pick", "diff");
			const second = join(scratch, "second", "diff");
			for (const dir of [readable, second]) mkdirSync(dir, { recursive: true });
			for (const dir of [sibling, second]) writeFileSync(join(dir, "rg"), "", { mode: 0o755 });
			const env = { HOME: home, PATH: [sibling, second].join(delimiter) };
			const { denyRead, allowRead } = confine(root, env, true, readable).sandbox.filesystem;
			expect(denyRead).toContain(dirname(sibling));
			expect(allowRead).toContain(readable);
			for (const hidden of [sibling, second, join(scratch, "pick", "claude")])
				expect(allowRead.some((dir) => inside(hidden, dir))).toBe(false);
		}),
	);
});

test.skipIf(process.platform !== "linux")("keeps the Codex executable when its install is under CODEX_HOME", () => {
	const { root, home } = layout();
	const bin = join(home, "bin");
	const install = join(home, ".codex", "packages", "standalone", "bin");
	mkdirSync(bin, { recursive: true });
	mkdirSync(install, { recursive: true });
	writeFileSync(join(install, "codex"), "", { mode: 0o755 });
	symlinkSync(join(install, "codex"), join(bin, "codex"));
	const env = { HOME: home, CODEX_HOME: join(home, ".codex"), PATH: [bin, process.env.PATH].join(delimiter) };
	const runtime = join(home, "runtime");
	mkdirSync(runtime);
	const settings = { ...env, XDG_RUNTIME_DIR: runtime };
	const readable = join(reviewDirectory(settings), "review-nested", "pick", "diff");
	const filesystem = codexPermissions(root, settings, readable);
	const profile = filesystem.find((arg) => arg.startsWith("permissions.quest_review.filesystem="));
	for (const path of [join(install, "codex"), readable, root])
		expect(profile).toContain(`${JSON.stringify(path)}="read"`);
	for (const path of [
		runtime,
		...["auth.json", "config.toml", "sessions", "history.jsonl", "log", "tmp"].map((name) =>
			join(env.CODEX_HOME, name),
		),
	])
		expect(profile).toContain(`${JSON.stringify(path)}="deny"`);
	expect(profile).not.toContain(`${JSON.stringify(env.CODEX_HOME)}="deny"`);
});

test.skipIf(process.platform !== "linux")("masks the default Codex home around a symlinked standalone install", () => {
	const { root, home } = layout();
	const release = join(home, ".codex", "packages", "standalone", "releases", "0.1.0");
	const current = join(home, ".codex", "packages", "standalone", "current");
	const bin = join(home, "bin");
	mkdirSync(release, { recursive: true });
	mkdirSync(bin, { recursive: true });
	writeFileSync(join(release, "codex"), "", { mode: 0o755 });
	symlinkSync(release, current);
	symlinkSync(join(current, "codex"), join(bin, "codex"));
	writeFileSync(join(home, ".codex", "auth.json"), "private");
	const env = { HOME: home, PATH: [bin, process.env.PATH].join(delimiter) };
	const profile = codexPermissions(root, env).find((arg) => arg.startsWith("permissions.quest_review.filesystem="));
	expect(profile).toContain(`${JSON.stringify(join(release, "codex"))}="read"`);
	expect(profile).toContain(`${JSON.stringify(join(home, ".codex", "auth.json"))}="deny"`);
	expect(profile).not.toContain(`${JSON.stringify(join(home, ".codex"))}="deny"`);
	expect(profile).not.toContain(`${JSON.stringify(current)}="deny"`);
});

test.skipIf(process.platform !== "linux")("masks links in the Codex home that lead nowhere", () => {
	const { root, home } = layout();
	const codex = join(home, ".codex");
	const install = join(codex, "packages", "bin");
	const bin = join(home, "bin");
	for (const dir of [install, bin]) mkdirSync(dir, { recursive: true });
	writeFileSync(join(install, "codex"), "", { mode: 0o755 });
	symlinkSync(join(install, "codex"), join(bin, "codex"));
	symlinkSync(join(home, "gone"), join(codex, "dangling"));
	symlinkSync("loop", join(codex, "loop"));
	symlinkSync(join(install, "codex", "child"), join(codex, "through-file"));
	const env = { HOME: home, PATH: [bin, process.env.PATH].join(delimiter) };
	const profile = codexPermissions(root, env).find((arg) => arg.startsWith("permissions.quest_review.filesystem="));
	for (const name of ["dangling", "loop", "through-file"])
		expect(profile).toContain(`${JSON.stringify(join(codex, name))}="deny"`);
	expect(profile).toContain(`${JSON.stringify(join(install, "codex"))}="read"`);
});

test.skipIf(process.platform !== "darwin")("keeps CODEX_HOME denied around its canonical standalone executable", () => {
	const { root, home } = layout();
	const realCodexHome = join(home, "codex-home");
	const codexHome = join(home, ".codex");
	const install = join(realCodexHome, "packages", "standalone", "bin");
	const bin = join(home, "bin");
	mkdirSync(install, { recursive: true });
	mkdirSync(bin, { recursive: true });
	writeFileSync(join(install, "codex"), "", { mode: 0o755 });
	symlinkSync(realCodexHome, codexHome);
	symlinkSync(join(install, "codex"), join(bin, "codex"));
	const runtime = join(home, "runtime");
	mkdirSync(runtime);
	const env = {
		HOME: home,
		CODEX_HOME: codexHome,
		XDG_RUNTIME_DIR: runtime,
		PATH: [bin, process.env.PATH].join(delimiter),
	};
	const readable = join(reviewDirectory(env), "review-nested", "pick", "diff");
	const profile = codexPermissions(root, env, readable).find((arg) =>
		arg.startsWith("permissions.quest_review.filesystem="),
	);
	for (const path of [codexHome, realCodexHome]) expect(profile).toContain(`${JSON.stringify(path)}="deny"`);
	for (const path of [join(install, "codex"), readable, root])
		expect(profile).toContain(`${JSON.stringify(path)}="read"`);
});

test("a reviewer's commands keep every Git setting its snapshot was checked out with", () => {
	const env = worktreeEnvironment(process.env);
	expect(Object.values(env)).toContain("core.longpaths");
	expect(gitSettings(env)).toHaveLength(2 * Number(env.GIT_CONFIG_COUNT) + 1);
});

test("no reviewer runs on a clone inside a directory its rules let it read", () => {
	const { home, main, root } = layout();
	const cargo = join(home, "cargo");
	const clone = join(cargo, "git", "clone");
	mkdirSync(clone, { recursive: true });
	const env = { HOME: home, CARGO_HOME: cargo, PATH: process.env.PATH };
	const unused = { mergeBase: "", instructions: "", model: "", effort: "", schema: {}, schemaFile: "", scratch: "" };
	const context = { ...unused, root, env };
	for (const run of [
		(parent: string[]) => claudeSandbox({ root, parent, env, temporary: "/turn", credentials: [], trusted: true }),
		(parent: string[]) => codexPermissions(root, env, undefined, parent),
		(parent: string[]) => agySettings({ ...context, parent }),
	]) {
		expect(() => run([main, clone])).toThrow("cannot be kept out of");
		expect(() => run([main, join(main, ".git")])).not.toThrow();
	}
});

test("a home alias resolving inside the checkout is refused by both profiles", () => {
	const { main } = layout();
	const link = join(tempDir(), "alias");
	symlinkSync(main, link, "junction");
	expect(() => confine(main, { HOME: link })).toThrow(ReviewerUnavailableError);
	expect(() => codexPermissions(main, { HOME: link })).toThrow(ReviewerUnavailableError);
});

test.if(process.platform === "win32")("MXC hides native Windows profile, app and temp roots with MSYS HOME", () => {
	const { root, home } = layout();
	const windows = { USERPROFILE: home, APPDATA: tempDir(), LOCALAPPDATA: tempDir(), TEMP: tempDir(), TMP: tempDir() };
	const env = { HOME: "/c/Users/runner", ...windows };
	expect(confinementPaths(root, env).home).toBe(home);
	const flags = codexPermissions(root, env).join("\n");
	for (const path of Object.values(windows)) expect(flags).toContain(`${JSON.stringify(path)}="deny"`);
	expect(flags).toContain('"GIT_CONFIG_GLOBAL"="NUL"');
	expect(worktreeEnvironment(env).GIT_CONFIG_GLOBAL).toBe("NUL");
});

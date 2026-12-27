import { expect, test } from "bun:test";
import { existsSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { stubEnv } from "@kixel-ai/quest-test-support/stubs";
import { worktreeEnvironment } from "../src/review/base";
import { claudeSandbox, confinementPaths, embeddedGitCredential } from "../src/review/claude-sandbox";
import { ReviewerUnavailableError } from "../src/review/errors";
import { claude, claudeFlags } from "../src/review/harnesses/claude";
import { codexPermissions } from "../src/review/harnesses/codex";
import { cachedReadiness } from "../src/review/host";
import { tempDir } from "./fixture";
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
	expect(withheld(worktreeEnvironment(root, { HOME: home, PATH: process.env.PATH }))).toEqual([]);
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

test.skipIf(process.platform !== "linux")("keeps the Codex executable when its install is under CODEX_HOME", () => {
	const { root, home } = layout();
	const bin = join(home, "bin");
	const install = join(home, ".codex", "packages", "standalone", "bin");
	mkdirSync(bin, { recursive: true });
	mkdirSync(install, { recursive: true });
	writeFileSync(join(install, "codex"), "", { mode: 0o755 });
	symlinkSync(join(install, "codex"), join(bin, "codex"));
	const env = { HOME: home, CODEX_HOME: join(home, ".codex"), PATH: [bin, process.env.PATH].join(delimiter) };
	const filesystem = codexPermissions(root, env);
	const profile = filesystem.find((arg) => arg.startsWith("permissions.quest_review.filesystem="));
	expect(profile).toContain(`${JSON.stringify(realpathSync(join(install, "codex")))}="read"`);
});

test("Git credential inspection leaves .git/config readable and catches URL userinfo and extraHeader", () => {
	const { main, root } = layout();
	git(main, "config", "core.extraHeader", "unrelated");
	expect(embeddedGitCredential(root)).toBeUndefined();
	expect(git(root, "show", "HEAD:a.ts")).toBe("export const a = 1;");
	writeFileSync(join(main, ".git", "config"), '[remote "origin"]\n\turl = https://user:secret@example.com/repo.git\n');
	expect(embeddedGitCredential(root)).toContain("URL with embedded credentials");
	writeFileSync(join(main, ".git", "config"), '[remote "origin"]\n\turl = https://ghp_token@example.com/repo.git\n');
	expect(embeddedGitCredential(root)).toContain("URL with embedded credentials");
	writeFileSync(
		join(main, ".git", "config"),
		'[http "https://example.com"]\n\textraHeader = Authorization: Bearer secret\n',
	);
	expect(embeddedGitCredential(root)).toContain("http.*.extraHeader");
	// The audit only reads the file. Git still resolves the worktree afterward.
	expect(realpathSync(git(root, "rev-parse", "--show-toplevel"))).toBe(realpathSync(root));
});

import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
	agyHome,
	agyProfile,
	agyPrograms,
	agyToken,
	confined,
	SANDBOX_EXEC,
} from "../packages/cli/src/review/seatbelt";
import { which } from "../packages/cli/src/sys/program";
import { tempDir } from "./fixture";

/** The confined program in these tests: a shell whose builtins read, write, and connect without starting another. */
const BASH = "/bin/bash";

const macos = test.if(process.platform === "darwin" && existsSync(SANDBOX_EXEC));

/**
 * A turn's directory holding the run's own home, made from a user's home that holds agy's state, configuration, login
 * file, login scope, and keychain, and a secret beside them, each holding its name.
 */
function layout() {
	const root = tempDir();
	const turn = join(root, "turn");
	const user = join(root, "user");
	const home = join(turn, "home");
	const state = join(user, ".gemini", "antigravity-cli");
	const scope = join(user, "Library", "Application Support", "antigravity");
	for (const dir of [
		join(turn, "head"),
		state,
		join(user, ".gemini", "config"),
		scope,
		join(user, "Library", "Keychains"),
	])
		mkdirSync(dir, { recursive: true });
	const files = {
		inside: join(turn, "head", "lib.ts"),
		summaries: join(state, "conversation_summaries.db"),
		mcp: join(user, ".gemini", "config", "mcp_config.json"),
		token: agyToken(user),
		credential: join(user, ".gemini", "oauth_creds.json"),
		scope: join(scope, "credential-user-scope"),
		keychain: join(user, "Library", "Keychains", "login.keychain-db"),
		secret: join(root, "secret.txt"),
	};
	for (const [name, path] of Object.entries(files)) writeFileSync(path, `${name}\n`);
	agyHome(user, home);
	// A link the export could hold, pointing out of the turn.
	symlinkSync(files.secret, join(turn, "head", "link"));
	return { root, turn, user, home, files };
}

/** `script` run by bash with `args` on the run's own home, under the profile for `turn` and `home` unless `open`. */
function shell(at: ReturnType<typeof layout>, script: string, args: string[], open = false) {
	const argv = ["--noprofile", "--norc", "-c", script, "bash", ...args];
	const command = open
		? { file: BASH, args: argv }
		: confined(agyProfile({ programs: [BASH], turn: at.turn, home: at.home }), BASH, argv);
	const ran = spawnSync(command.file, command.args, {
		cwd: at.turn,
		env: { ...process.env, HOME: at.home },
		encoding: "utf8",
		timeout: 30_000,
	});
	return { code: ran.status, out: ran.stdout.trim(), err: ran.stderr.trim() };
}

const READ = 'IFS= read -r line < "$1" && printf %s "$line"';

/** `path` with every letter's case swapped, which a case-insensitive volume resolves to the same file. */
const swapped = (path: string) =>
	[...path].map((c) => (c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase())).join("");

test("the profile quotes paths as SBPL strings and refuses a control character", () => {
	const turn = realpathSync(tempDir());
	const program = join(turn, 'a"b\\c', "agy");
	const at = { programs: [program] as [string], turn, home: join(turn, "home") };
	expect(agyProfile(at)).toContain(`(subpath ${JSON.stringify(program)})`);
	expect(() => agyProfile({ ...at, turn: `${turn}\nx` })).toThrow("control character");
});

test("the run's home holds a copy of the login's scope and a link to the keychains, and nothing else of the user's", () => {
	const at = layout();
	const scope = join(at.home, "Library", "Application Support", "antigravity", "credential-user-scope");
	expect(lstatSync(scope).isFile()).toBe(true);
	expect(readFileSync(scope, "utf8")).toBe("scope\n");
	expect(readlinkSync(join(at.home, "Library", "Keychains"))).toBe(join(at.user, "Library", "Keychains"));
	expect(existsSync(join(at.home, ".gemini"))).toBe(false);
});

macos("Seatbelt lets agy read only the turn's directory and its own home, however a path is spelled", () => {
	const at = layout();
	// agy's state, configuration, and login under the user's own home.
	const user = [at.files.summaries, at.files.mcp, at.files.token, at.files.credential, at.files.scope];
	// Unconfined, each read succeeds, so a denial below is the sandbox's.
	for (const path of [at.files.secret, ...user, at.files.keychain, join(at.turn, "head", "link")])
		expect(shell(at, READ, [path], true).code).toBe(0);
	const insensitive = existsSync(swapped(at.files.secret));
	expect(shell(at, READ, [at.files.inside])).toMatchObject({ code: 0, out: "inside" });
	const scope = join(at.home, "Library", "Application Support", "antigravity", "credential-user-scope");
	expect(shell(at, READ, [scope])).toMatchObject({ code: 0, out: "scope" });
	const outside = [
		at.files.secret,
		...user,
		// Through the home's link to the keychains, which only the unconfined keychain helper reads.
		join(at.home, "Library", "Keychains", "login.keychain-db"),
		// Through a symlink in the export, and by climbing out of it.
		join(at.turn, "head", "link"),
		join(at.turn, "head", "..", "..", "secret.txt"),
		// The data volume's firmlink, which leads to the same file from under /System.
		`/System/Volumes/Data${at.files.secret}`,
		// Spellings agy's own rules miss on a case-insensitive volume, which reach the same files.
		...(insensitive ? [at.files.secret, ...user].map(swapped) : []),
	];
	for (const path of outside) {
		const read = shell(at, READ, [path]);
		expect(read.code, path).not.toBe(0);
		expect(read.err, path).toContain("Operation not permitted");
		expect(read.out, path).toBe("");
	}
	if (insensitive) expect(shell(at, READ, [swapped(at.files.inside)])).toMatchObject({ code: 0, out: "inside" });
});

macos("Seatbelt lets agy write only its own home, start no other program, and connect only to HTTPS", () => {
	const at = layout();
	const WRITE = 'printf x > "$1"';
	expect(shell(at, WRITE, [join(at.home, "log")]).code).toBe(0);
	for (const path of [
		join(at.turn, "new"),
		at.files.inside,
		join(at.root, "new"),
		at.files.summaries,
		swapped(at.files.summaries),
		join(at.home, "Library", "Keychains", "new"),
	]) {
		const write = shell(at, WRITE, [path]);
		expect(write.code, path).not.toBe(0);
		expect(write.err, path).toContain("Operation not permitted");
	}
	// A program other than agy, even one of the system's own.
	expect(shell(at, "/bin/echo started", [], true).out).toBe("started");
	const started = shell(at, "/bin/echo started", []);
	expect(started.out).toBe("");
	expect(started.err).toContain("Operation not permitted");
	// The proxy settings agy reads through scutil before each request, which hangs it when refused.
	expect(shell(at, "/usr/sbin/scutil --proxy", [])).toMatchObject({
		code: 0,
		out: expect.stringContaining("<dictionary>"),
	});
	// A connection outside HTTPS is refused before it leaves the host; one to agy's own local server is let through,
	// so a closed local port refuses it.
	const CONNECT = 'exec 3<>"/dev/tcp/$1/$2"';
	expect(shell(at, CONNECT, ["192.0.2.1", "80"]).err).toContain("Operation not permitted");
	expect(shell(at, CONNECT, ["127.0.0.1", "9"]).err).toContain("Connection refused");
});

macos("Seatbelt starts what agy's install starts, and nothing outside it", () => {
	const at = layout();
	// A launcher that starts the real program from another path, as a Nix wrapper starts its interpreter and then
	// agy's binary. The system's own programs, since macOS first assesses a freshly written one, slowly under load.
	const ENV = "/usr/bin/env";
	const run = (programs: [string, ...string[]], script: string) => {
		const command = confined(agyProfile({ programs, turn: at.turn, home: at.home }), ENV, ["/bin/zsh", "-fc", script]);
		const ran = spawnSync(command.file, command.args, { cwd: at.turn, encoding: "utf8", timeout: 30_000 });
		return { code: ran.status, out: ran.stdout.trim(), err: ran.stderr.trim() };
	};
	const install: [string, ...string[]] = [ENV, "/bin/zsh"];
	expect(run(install, "printf started")).toMatchObject({ code: 0, out: "started" });
	// The launcher alone, as when only the program agy resolves to is allowed, cannot start the program.
	const alone = run([ENV], "printf started");
	expect(alone.out).toBe("");
	expect(alone.err).toContain("Operation not permitted");
	// A program outside the install stays refused.
	const outside = run(install, "/bin/echo started");
	expect(outside.out).toBe("");
	expect(outside.err).toContain("operation not permitted: /bin/echo");
});

test("agy outside the Nix store runs from its resolved program alone", () => {
	const at = layout();
	const program = join(at.root, "antigravity");
	writeFileSync(program, "");
	const link = join(at.root, "agy");
	symlinkSync(program, link);
	expect(agyPrograms(link, process.env)).toEqual([realpathSync(program)]);
});

// The dev shell's git, a store program whose closure holds the libraries it loads from other store paths.
const storeGit = (() => {
	const git = which("git", process.env);
	return git && which("nix-store", process.env) ? realpathSync(git) : undefined;
})();

test.if(storeGit?.startsWith("/nix/store/") === true)(
	"agy in the Nix store runs from its whole runtime closure",
	() => {
		const git = storeGit!;
		const programs = agyPrograms(git, process.env);
		expect(programs).toContain(git.split("/").slice(0, 4).join("/"));
		expect(programs.length).toBeGreaterThan(1);
		for (const path of programs) expect(path).toMatch(/^\/nix\/store\/[^/]+$/);
	},
);

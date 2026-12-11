import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { expect, test } from "bun:test";

import { SANDBOX_EXEC, agyProfile, agyPrograms, agyToken, confined } from "../packages/cli/src/seatbelt";
import { which } from "../packages/cli/src/program";
import { tempDir } from "./fixture";

/** The confined program in these tests: a shell whose builtins read, write, and connect without starting another. */
const BASH = "/bin/bash";

const macos = test.if(process.platform === "darwin" && existsSync(SANDBOX_EXEC));

/** A turn's directory, a home holding agy's state, its login file, and a secret beside them, each holding its name. */
function layout() {
	const root = tempDir();
	const turn = join(root, "turn");
	const home = join(root, "home");
	const state = join(home, ".gemini", "antigravity-cli");
	mkdirSync(join(turn, "head"), { recursive: true });
	mkdirSync(state, { recursive: true });
	const files = {
		inside: join(turn, "head", "lib.ts"),
		state: join(state, "installation_id"),
		token: agyToken(home),
		secret: join(root, "secret.txt"),
		credential: join(home, ".gemini", "oauth_creds.json"),
	};
	for (const [name, path] of Object.entries(files)) writeFileSync(path, `${name}\n`);
	// A link the export could hold, pointing out of the turn.
	symlinkSync(files.secret, join(turn, "head", "link"));
	return { root, turn, home, files };
}

/** `script` run by bash with `args`, under the profile for `turn` and `home` unless `open`. */
function shell(at: ReturnType<typeof layout>, script: string, args: string[], open = false) {
	const argv = ["--noprofile", "--norc", "-c", script, "bash", ...args];
	const command = open
		? { file: BASH, args: argv }
		: confined(agyProfile({ programs: [BASH], turn: at.turn, home: at.home }), BASH, argv);
	const ran = spawnSync(command.file, command.args, { cwd: at.turn, encoding: "utf8", timeout: 30_000 });
	return { code: ran.status, out: ran.stdout.trim(), err: ran.stderr.trim() };
}

const READ = 'IFS= read -r line < "$1" && printf %s "$line"';

/** `path` with every letter's case swapped, which a case-insensitive volume resolves to the same file. */
const swapped = (path: string) =>
	[...path].map((c) => (c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase())).join("");

test("the profile quotes paths as SBPL strings and refuses a control character", () => {
	const at = { programs: ['/opt/a"b\\c/agy'] as [string], turn: "/t", home: "/h" };
	expect(agyProfile(at)).toContain('(subpath "/opt/a\\"b\\\\c/agy")');
	expect(() => agyProfile({ ...at, turn: "/t\nx" })).toThrow("control character");
	// The login file's denial follows the state directory's allowance, since Seatbelt's last matching rule wins.
	const profile = agyProfile(at);
	expect(profile.lastIndexOf("(deny file-read* file-write* (literal")).toBeGreaterThan(
		profile.lastIndexOf('(subpath "/h/.gemini/antigravity-cli")'),
	);
});

macos("Seatbelt lets agy read only the turn's directory and its own state, however a path is spelled", () => {
	const at = layout();
	// Unconfined, each read succeeds, so a denial below is the sandbox's.
	for (const path of [at.files.secret, at.files.token, at.files.credential, join(at.turn, "head", "link")])
		expect(shell(at, READ, [path], true).code).toBe(0);
	const insensitive = existsSync(swapped(at.files.secret));
	expect(shell(at, READ, [at.files.inside])).toMatchObject({ code: 0, out: "inside" });
	expect(shell(at, READ, [at.files.state])).toMatchObject({ code: 0, out: "state" });
	const outside = [
		at.files.secret,
		at.files.token,
		at.files.credential,
		// Through a symlink in the export, and by climbing out of it.
		join(at.turn, "head", "link"),
		join(at.turn, "head", "..", "..", "secret.txt"),
		// The data volume's firmlink, which leads to the same file from under /System.
		`/System/Volumes/Data${at.files.secret}`,
		// Spellings agy's own rules miss on a case-insensitive volume, which reach the same files.
		...(insensitive ? [swapped(at.files.secret), swapped(at.files.token), swapped(at.files.credential)] : []),
	];
	for (const path of outside) {
		const read = shell(at, READ, [path]);
		expect(read.code, path).not.toBe(0);
		expect(read.err, path).toContain("Operation not permitted");
		expect(read.out, path).toBe("");
	}
	if (insensitive) expect(shell(at, READ, [swapped(at.files.inside)])).toMatchObject({ code: 0, out: "inside" });
});

macos("Seatbelt lets agy write only its own state, start no other program, and connect only to HTTPS", () => {
	const at = layout();
	const WRITE = 'printf x > "$1"';
	expect(shell(at, WRITE, [join(at.home, ".gemini", "antigravity-cli", "log")]).code).toBe(0);
	for (const path of [
		join(at.turn, "new"),
		at.files.inside,
		join(at.root, "new"),
		at.files.token,
		swapped(at.files.token),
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

macos(
	"Seatbelt starts a wrapper's interpreter and the binary it starts from agy's install, and nothing outside it",
	() => {
		const at = layout();
		// A Nix-style install: a wrapper script in one store path whose interpreter and target sit in others, here the
		// system's own shells, since macOS kills a copy of one.
		const wrapper = join(at.root, "store", "agy");
		mkdirSync(join(wrapper, "bin"), { recursive: true });
		const program = join(wrapper, "bin", "agy");
		writeFileSync(program, `#!${BASH}\nexec /bin/zsh "$@"\n`);
		chmodSync(program, 0o755);
		const run = (programs: [string, ...string[]], script: string) => {
			const command = confined(agyProfile({ programs, turn: at.turn, home: at.home }), program, ["-fc", script]);
			const ran = spawnSync(command.file, command.args, { cwd: at.turn, encoding: "utf8", timeout: 30_000 });
			return { code: ran.status, out: ran.stdout.trim(), err: ran.stderr.trim() };
		};
		const install: [string, ...string[]] = [wrapper, BASH, "/bin/zsh"];
		expect(run(install, "printf started")).toMatchObject({ code: 0, out: "started" });
		// The wrapper alone, as when only the program agy resolves to is allowed, cannot start its interpreter.
		const alone = run([wrapper], "printf started");
		expect(alone.out).toBe("");
		expect(alone.err).toContain("Operation not permitted");
		// A program outside the install stays refused.
		const outside = run(install, "/bin/echo started");
		expect(outside.out).toBe("");
		expect(outside.err).toContain("operation not permitted: /bin/echo");
	},
);

test("agy outside the Nix store runs from its resolved program alone", () => {
	const at = layout();
	const link = join(at.root, "agy");
	symlinkSync(BASH, link);
	expect(agyPrograms(link, process.env)).toEqual([BASH]);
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

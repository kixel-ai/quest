// What a confined CLI may read: the paths beside its directory to deny, and whether this host can enforce that.

import { existsSync, lstatSync, readdirSync, readlinkSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { ReviewerUnavailableError } from "./errors";
import { agyToken, SANDBOX_EXEC } from "./seatbelt";

/**
 * Where, under the home directory, CLIs and tools keep a login or key, denied even before one exists: the rules hold
 * only what a turn's start lists, so a sign-in while the turn runs, as to Codex, would otherwise be readable where
 * the turn's directory lies under the home directory, as when TMPDIR does.
 */
export const HOME_CREDENTIALS = [
	".aws",
	".azure",
	".claude",
	".claude.json",
	".codex",
	".config",
	".docker",
	".gemini",
	".git-credentials",
	".gnupg",
	".grok",
	".kube",
	".local",
	".netrc",
	".npmrc",
	".ssh",
	"Library",
];

/**
 * Every path beside the directories leading to `root`, so a path outside it lies under one, since it parts from
 * them in some directory those lead through, and each of `later`, paths that may appear while a turn runs, that leads
 * to `root` and lies outside it, but no symlink back to `root` or a directory leading to it. `root` is resolved.
 */
export function beside(root: string, later: string[] = []): string[] {
	const through: string[] = [];
	for (let up = dirname(root); !through.includes(up); up = dirname(up)) through.push(up);
	const outside = (path: string) => !through.includes(path) && path !== root && !path.startsWith(`${root}/`);
	const listed = through.flatMap((dir) => {
		const names = entries(dir);
		// Seatbelt denies a read by the path it resolves to, however it is spelled.
		if (!SEATBELT) caseSensitive(dir, names);
		return names.map((name) => join(dir, name));
	});
	// agy 1.6.1 and later deny what a rule's path resolves to, so one naming a link to a directory leading to `root`, as
	// Fedora's `/run/host` to `/`, would deny `root` too. A read through such a link resolves to a path the rest judge.
	return [...new Set([...listed, ...later].filter((path) => outside(path) && outside(linked(path))))].sort();
}

/**
 * What the symlink `path` resolves to; `path` itself where it is no symlink or resolves to nothing. It opens nothing,
 * as Bun's `realpathSync` does on macOS, where opening `/home`, an automount, never returns under a LaunchAgent.
 */
function linked(path: string): string {
	try {
		if (!lstatSync(path).isSymbolicLink()) return path;
		let at = "/";
		let links = 0;
		const rest = path.split("/");
		while (rest.length > 0) {
			const next = join(at, rest.shift()!);
			if (!lstatSync(next).isSymbolicLink()) {
				at = next;
				continue;
			}
			// A loop, by the bound Linux sets.
			if (++links > 40) return path;
			const target = readlinkSync(next);
			if (isAbsolute(target)) at = "/";
			rest.unshift(...target.split("/"));
		}
		return at;
	} catch {
		return path;
	}
}

/**
 * Whether agy runs under Seatbelt, as on macOS, whose default volume matches names case-insensitively: its rules then
 * keep agy's reads to the turn's directory and agy's own files, whatever spelling a read uses.
 */
export const SEATBELT = process.platform === "darwin";

/** The home directory agy keeps its state under, resolved. */
export function userHome(env: NodeJS.ProcessEnv): string {
	if (!env.HOME || !existsSync(env.HOME))
		throw new ReviewerUnavailableError(
			"agy",
			"not supported",
			"agy cannot be confined without HOME, under which it keeps its state",
		);
	return realpathSync(env.HOME);
}

/**
 * Refuse a host where Seatbelt cannot confine agy: one without `sandbox-exec`, or where agy keeps its login in a file,
 * as when signed in over ssh with the keychain locked, since agy must read that file and a read of it under another
 * spelling passes agy's rules, so the sandbox denies it.
 */
export function seatbelt(env: NodeJS.ProcessEnv): void {
	if (!existsSync(SANDBOX_EXEC))
		throw new ReviewerUnavailableError("agy", "not supported", `agy cannot be confined without ${SANDBOX_EXEC}`);
	const token = agyToken(userHome(env));
	if (existsSync(token))
		throw new ReviewerUnavailableError(
			"agy",
			"not supported",
			`agy keeps its login in ${token}, which its file tool could read under another spelling of the path; ` +
				"sign in to agy where the login keychain is unlocked, as in a desktop session, and remove that file",
		);
}

/** `name` with each letter's case swapped, as `Users` to `uSERS`. */
const swapped = (name: string) =>
	[...name].map((c) => (c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase())).join("");

/**
 * Refuse a directory whose names match case-insensitively, as on macOS's default volume: agy compares its
 * read rules with a path's case as written, so a read of `/USERS/...` passes a rule naming `/Users`. One of `names`
 * shows it, by reaching the same entry with its case swapped.
 */
function caseSensitive(dir: string, names: string[]): void {
	// The first name still there, since another run's directory can go between the listing and the check.
	for (const name of [...names].sort().filter((each) => swapped(each) !== each)) {
		const entry = lstatSync(join(dir, name), { throwIfNoEntry: false });
		if (entry === undefined) continue;
		const variant = lstatSync(join(dir, swapped(name)), { throwIfNoEntry: false });
		if (variant === undefined || variant.ino !== entry.ino || variant.dev !== entry.dev) return;
		throw new ReviewerUnavailableError(
			"agy",
			"not supported",
			`agy cannot be kept to its workspace, since ${dir} matches names case-insensitively and agy matches its ` +
				`read rules case-sensitively; run agy only where every directory leading to quest's agent directory is case-sensitive, as on Linux, or on macOS, where Seatbelt confines it`,
		);
	}
}

/** The names in `dir`, which must be listed, since a path in it that no rule names could be read. */
function entries(dir: string): string[] {
	try {
		return readdirSync(dir);
	} catch (error) {
		// This host cannot confine the CLI, so the question passes to the next model, as on a case-insensitive volume.
		throw new ReviewerUnavailableError(
			"agy",
			"not supported",
			`the reviewer's reads cannot be kept to its workspace, since ${dir} cannot be listed ` +
				`(${(error as Error).message}); set XDG_RUNTIME_DIR, or TMPDIR without it, to a directory whose every parent you can list`,
		);
	}
}

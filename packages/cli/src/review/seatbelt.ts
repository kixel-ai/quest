// macOS's Seatbelt keeps an agy turn to its directory where agy's own read rules cannot: they compare paths with
// their case as written, so on a case-insensitive volume `/USERS/...` passes a rule naming `/Users`, while Seatbelt
// matches the path the kernel resolved a file to, whatever spelling, symlink, or `..` reached it.
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, realpathSync, symlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import { programEnvironment, requireProgram } from "../sys/program";

/** The launcher that applies a Seatbelt profile to the program it starts. */
export const SANDBOX_EXEC = "/usr/bin/sandbox-exec";

/** The program agy's keychain library starts to read its login, which runs outside the sandbox. */
const SECURITY = "/usr/bin/security";

/**
 * The program agy starts before each request to read the system's proxy settings. Denied, the start intermittently
 * never returns, hanging every request agy makes.
 */
const SCUTIL = "/usr/sbin/scutil";

/** Where agy keeps its state under the home directory. */
const STATE = [".gemini", "antigravity-cli"];

/** The file in agy's state directory that holds its login where no keychain does, as over ssh. */
const TOKEN = "antigravity-oauth-token";

/** The file under a home directory naming the scope of agy's keychain login, which agy reads at start. */
const SCOPE = ["Library", "Application Support", "antigravity", "credential-user-scope"];

/** What a confined agy run may reach, resolved. */
export interface Confined {
	/** What agy runs from, from {@link agyPrograms}: the only files the sandbox starts, which it may also read. */
	programs: [string, ...string[]];
	/** The turn's directory, which it reads and never writes but for `home`. */
	turn: string;
	/** The run's own home directory, from {@link agyHome}, inside `turn`: the only place it writes. */
	home: string;
}

/**
 * Make `home`, a new directory, the home of one confined agy run on the login of the user whose home is `user`: it
 * holds a copy of the login's scope and a link to the user's keychains, which `/usr/bin/security`, running unconfined,
 * finds through HOME, and none of the user's agy state or configuration, such as conversation summaries or MCP
 * servers, which a read under another spelling could otherwise reach.
 */
export function agyHome(user: string, home: string): void {
	const scope = join(user, ...SCOPE);
	mkdirSync(join(home, ...SCOPE.slice(0, -1)), { recursive: true, mode: 0o700 });
	if (existsSync(scope)) copyFileSync(scope, join(home, ...SCOPE));
	symlinkSync(join(user, "Library", "Keychains"), join(home, "Library", "Keychains"));
}

/** `path` resolved past symlinks where it exists, else its resolved parent's, since Seatbelt matches resolved paths. */
function resolved(path: string): string {
	if (existsSync(path)) return realpathSync(path);
	const parent = dirname(path);
	return parent === path ? path : join(resolved(parent), basename(path));
}

/** `path` as an SBPL string. */
function quote(path: string): string {
	// SBPL strings take Scheme escapes, so a control character, which no real path in these needs, is refused.
	// biome-ignore lint/suspicious/noControlCharactersInRegex: matches control characters to refuse or strip them
	if (/[\u0000-\u001f\u007f]/.test(path))
		throw new Error(`cannot confine agy: ${JSON.stringify(path)} holds a control character`);
	return `"${path.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

/**
 * The paths agy at `program` runs from: under Nix, its store path's runtime closure, since agy there is a wrapper
 * script that starts its interpreter and then the real binary, each from another store path; elsewhere, the program.
 */
export function agyPrograms(program: string, env: NodeJS.ProcessEnv): [string, ...string[]] {
	const path = resolved(program);
	if (!path.startsWith("/nix/store/")) return [path];
	// Found only through PATH's absolute entries, so a checkout under review cannot plant it.
	const nixStore = requireProgram("nix-store", env);
	const queried = spawnSync(nixStore, ["--query", "--requisites", path], {
		// Found resolved to Nix's one binary, which picks its command by the name it was started as.
		argv0: "nix-store",
		encoding: "utf8",
		env: programEnvironment(env),
	});
	if (queried.error || queried.status !== 0)
		throw new Error(
			`cannot confine agy: \`nix-store --query --requisites ${path}\` failed: ${queried.error?.message ?? queried.stderr.trim()}`,
		);
	const [first, ...rest] = queried.stdout.split("\n").filter((line) => line.startsWith("/nix/store/"));
	if (first === undefined)
		throw new Error(`cannot confine agy: \`nix-store --query --requisites ${path}\` printed no path`);
	return [first, ...rest];
}

/** The file holding agy's login under `home`, which a confined run never reads, having a home of its own. */
export const agyToken = (home: string) => resolved(join(home, ...STATE, TOKEN));

/**
 * The Seatbelt profile for one agy run: everything is denied but starting agy's install; reading it, the system's own
 * files, and the turn's directory, which holds the run's own home; writing that home; local connections to agy's own
 * server; HTTPS, which Seatbelt can bound only by port; and `scutil`, confined too, which agy starts to read the
 * system's proxy settings. The keychain helper runs unconfined, so agy itself never reads the keychain's files, and
 * nothing in the user's own home is readable, however a read spells it.
 */
export function agyProfile(paths: Confined): string {
	const programs = paths.programs.map((path) => `(subpath ${quote(resolved(path))})`).join(" ");
	return `(version 1)
(deny default)
(allow process-exec ${programs})
(allow process-exec (with no-sandbox) (literal ${quote(SECURITY)}))
(allow process-exec (literal ${quote(SCUTIL)}))
(allow process-fork)
(allow signal (target self))
(allow process-info* (target self))
(allow sysctl-read)
(allow file-read-metadata)
(allow file-read*
  (literal "/")
  ${programs}
  (literal ${quote(SCUTIL)})
  (subpath "/System/Library")
  (subpath "/System/Cryptexes")
  (subpath "/System/Volumes/Preboot/Cryptexes")
  (subpath "/usr/lib")
  (subpath "/usr/share")
  (subpath "/private/var/db/timezone")
  (literal "/private/etc/apache2/mime.types")
  (literal "/dev/null")
  (literal "/dev/random")
  (literal "/dev/urandom")
  (literal "/dev/autofs_nowait")
  (literal "/dev/dtracehelper")
  (subpath ${quote(resolved(paths.turn))}))
(allow file-write*
  (literal "/dev/null")
  (literal "/dev/dtracehelper")
  (subpath ${quote(resolved(paths.home))}))
(allow ipc-posix-shm-read-data (ipc-posix-name "apple.shm.notification_center"))
(allow network-bind network-inbound (local ip "localhost:*"))
(allow network-outbound
  (remote ip "localhost:*")
  (remote tcp "*:443")
  (literal "/private/var/run/mDNSResponder")
  (literal "/private/var/run/syslog"))
(allow mach-lookup
  (global-name "com.apple.dnssd.service")
  (global-name "com.apple.logd")
  (global-name "com.apple.SecurityServer")
  (global-name "com.apple.SystemConfiguration.configd")
  (global-name "com.apple.system.notification_center")
  (global-name "com.apple.system.opendirectoryd.libinfo")
  (global-name "com.apple.trustd")
  (global-name "com.apple.trustd.agent"))
`;
}

/** `file` started with `args` under `profile`. */
export const confined = (profile: string, file: string, args: string[]) => ({
	file: SANDBOX_EXEC,
	args: ["-p", profile, file, ...args],
});

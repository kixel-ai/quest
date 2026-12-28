// The settings that confine a Claude reviewer: Claude Code's own sandbox around every Bash command, which unlike a
// wrapper around the whole CLI keeps the CLI's network and login out of the commands' reach.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { readTokenCacheDirectory } from "../pr/read-token";
import { git } from "../sys/git";
import { nativeRealpath } from "../sys/path";
import { pathProgram } from "../sys/program";
import { privateDirectory } from "../sys/state-io";
import { queryPath } from "../telemetry/query";
import { brokerPath, ingestPath } from "../telemetry/tokens";
import { ReviewerUnavailableError } from "./errors";
import { linuxReviewDirectory, type ReviewHarness } from "./harness";
import { gitSettings, KEPT_ENVIRONMENT } from "./sandbox-env";

/** The variables a reviewer's commands keep; every other is withheld, since any may hold a credential. */
export { KEPT_ENVIRONMENT } from "./sandbox-env";

/** The variables naming directories or files that hold a login, which may lie outside the home directory. */
export const LOGIN_PATHS = [
	"CLAUDE_CONFIG_DIR",
	"CODEX_HOME",
	"XDG_CONFIG_HOME",
	// Quest caches the read tokens its broker mints there.
	"XDG_CACHE_HOME",
	"GH_CONFIG_DIR",
	"QUEST_GITHUB_APP_KEY",
	"AWS_CONFIG_FILE",
	"AWS_SHARED_CREDENTIALS_FILE",
	"AZURE_CONFIG_DIR",
	"CLOUDSDK_CONFIG",
	"GOOGLE_APPLICATION_CREDENTIALS",
	"DOCKER_CONFIG",
	"KUBECONFIG",
	"GNUPGHOME",
	"NETRC",
	"NPM_CONFIG_USERCONFIG",
];

/** Paths shared by Claude and Codex's native permission profiles. */
export interface ConfinementPaths {
	home: string;
	checkout: string;
	common: string;
	readable?: string;
	own: string[];
	sources: string[];
	programs: string[];
	/** Executable files that must remain launchable even when their install directory is a login root. */
	executables: string[];
	alternates: string[];
}

/** Files outside the home directory that a reviewer's file tools may read, besides the checkout. */
const SYSTEM = ["/nix/store", "/usr", "/opt/homebrew"];

/** Where package managers keep dependencies' sources, by the variable that moves each and its place under home. */
const DEPENDENCIES: [string | undefined, string, string[]][] = [
	["CARGO_HOME", ".cargo", ["registry", "git"]],
	["RUSTUP_HOME", ".rustup", ["toolchains"]],
	["BUN_INSTALL", ".bun", ["install/cache"]],
	["GOPATH", "go", ["pkg/mod"]],
	[undefined, ".local/share/pnpm", ["store"]],
	[undefined, "Library/pnpm", ["store"]],
];

/** The sandbox a turn needs, on a host that has none of which Claude Code refuses to start. */
const REQUIRED = { enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false };

/** The settings that ask only whether that sandbox can start. */
export const requiredSandbox = JSON.stringify({ sandbox: REQUIRED });

/** Whether the sandbox's settings can name the variable to withhold it. */
export const nameable = (name: string) => /^\w+$/.test(name);

/** What a turn's sandbox is built from. */
interface Confinement {
	/** The checkout under review. */
	root: string;
	/** A directory outside it that the reviewer also reads. */
	readable?: string;
	/** The turn's own temporary directory, which its commands read and write. */
	temporary: string;
	/** The CLI's environment. */
	env: NodeJS.ProcessEnv;
	/** Credentials the CLI or its launcher may add to that environment, withheld whether or not it holds them. */
	credentials: string[];
	/**
	 * Whether the change's author can push to the base, so commands run on the sandbox's word alone. Another author's
	 * run only when Claude Code also judges them read-only, so nothing the change plants runs at all.
	 */
	trusted: boolean;
}

/** Whether this platform has a sandbox Claude Code confines commands with; Windows has none it supports by default. */
export const confinable = (platform: NodeJS.Platform = process.platform) =>
	platform === "linux" || platform === "darwin";

export function inside(path: string, dir: string): boolean {
	const child = relative(dir, path);
	return child !== ".." && !child.startsWith(`..${sep}`) && !isAbsolute(child);
}

/** Each existing path, with what it resolves to, since a rule matches a path as written on one platform or the other. */
const present = (paths: string[]) => [
	...new Set(paths.filter((path) => existsSync(path)).flatMap((path) => [path, nativeRealpath(path)])),
];

/** What each existing path resolves to. */
const resolved = (paths: (string | undefined)[]) => [
	...new Set(paths.filter((path) => path && existsSync(path)).map((path) => nativeRealpath(path!))),
];

/** Resolve the checkout, shared Git store, dependency sources, and executable directories once. */
export function confinementPaths(root: string, env: NodeJS.ProcessEnv, readable?: string): ConfinementPaths {
	const configuredHome = env.HOME || env.USERPROFILE || homedir();
	const home = nativeRealpath(
		process.platform === "win32" && configuredHome.startsWith("/")
			? env.USERPROFILE || configuredHome.replace(/^\/([a-z])\//i, "$1:/")
			: configuredHome,
	);
	const [rawCheckout, rawCommon] = git(root, [
		"rev-parse",
		"--path-format=absolute",
		"--show-toplevel",
		"--git-common-dir",
	]).split("\n") as [string, string];
	const checkout = nativeRealpath(rawCheckout);
	const common = nativeRealpath(rawCommon);
	const canonicalReadable = readable === undefined ? undefined : nativeRealpath(readable);
	const own = present([checkout, common, ...(canonicalReadable === undefined ? [] : [canonicalReadable])]);
	const sources = present(
		DEPENDENCIES.flatMap(([variable, place, dirs]) =>
			dirs.map((dir) => join((variable && env[variable]) || join(home, place), dir)),
		),
	);
	const homes = present([home]);
	const hidden = resolved([
		tmpdir(),
		"/tmp",
		env.TMPDIR,
		env.XDG_RUNTIME_DIR,
		env.TEMP,
		env.TMP,
		linuxReviewDirectory,
	]).filter((dir) => !homes.some((each) => inside(each, dir)));
	hidden.push(
		...resolved([
			env.CODEX_HOME || join(home, ".codex"),
			env.APPDATA,
			env.LOCALAPPDATA,
			...LOGIN_PATHS.map((name) => env[name]),
		]),
	);
	// A PATH entry can reopen a program directory under home, never home itself or a private runtime directory.
	const tools = ["codex", "git", "rg", "grep", "find", "sh", "bash", "node"].flatMap((name) => {
		const file = pathProgram(name, env);
		return file === undefined ? [] : [{ file, real: nativeRealpath(file) }];
	});
	const programs = present([
		...tools.flatMap(({ file, real }) => [dirname(file), dirname(real)]),
		join(home, ".local", "share", "claude", "versions"),
		"/opt/homebrew",
		"/usr/local",
		"/home/linuxbrew/.linuxbrew",
	]).filter((dir) => {
		const real = nativeRealpath(dir);
		return (
			!homes.some((each) => inside(each, real)) && !hidden.some((root) => inside(root, real) || inside(real, root))
		);
	});
	return {
		home,
		checkout,
		common,
		...(canonicalReadable !== undefined && { readable: canonicalReadable }),
		own,
		sources,
		programs,
		// bwrap cannot bind over a symlink in an already-mounted PATH directory.
		executables: tools.flatMap(({ file, real }) => (programs.some((dir) => inside(file, dir)) ? [real] : [file, real])),
		alternates: present(alternates(join(common, "objects"))),
	};
}

export function confinementDeniedRead(paths: ConfinementPaths, env: NodeJS.ProcessEnv): string[] {
	return [
		linuxReviewDirectory,
		paths.home,
		...(process.platform === "win32" ? [] : [env.HOME]),
		env.CODEX_HOME || join(paths.home, ".codex"),
		env.USERPROFILE,
		env.APPDATA,
		env.LOCALAPPDATA,
		env.TEMP,
		env.TMP,
		tmpdir(),
		"/tmp",
		env.TMPDIR,
		env.XDG_RUNTIME_DIR,
		...LOGIN_PATHS.map((name) => env[name]),
		brokerPath(env),
		ingestPath(env),
		queryPath(env),
		readTokenCacheDirectory(env),
		join(paths.common, "quest"),
	].filter((path): path is string => path !== undefined && path !== "" && isAbsolute(path));
}

export function assertHomeOutside(paths: ConfinementPaths, harness: ReviewHarness): void {
	const home = present([paths.home]).find((dir) => paths.own.some((path) => inside(dir, path)));
	if (home !== undefined)
		throw new ReviewerUnavailableError(
			harness,
			"not supported",
			`${harness} cannot be confined in ${paths.checkout}, which holds the home directory ${home}`,
		);
}

/** The shared store is readable, including metadata of the main checkout and every linked worktree. */
export function embeddedGitCredential(root: string): string | undefined {
	const common = git(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
	const worktrees = join(common, "worktrees");
	const dirs = [common];
	if (existsSync(worktrees))
		for (const entry of readdirSync(worktrees, { withFileTypes: true }))
			if (entry.isDirectory()) dirs.push(join(worktrees, entry.name));
	for (const dir of dirs) {
		for (const name of dir === common
			? ["config", "config.worktree", "FETCH_HEAD"]
			: ["config.worktree", "FETCH_HEAD"]) {
			const file = join(dir, name);
			if (!existsSync(file)) continue;
			const text = readFileSync(file, "utf8");
			if (/https?:\/\/[^\s/@]+@/i.test(text)) return `${file} contains a URL with embedded credentials`;
			if (name === "FETCH_HEAD") continue;
			// Git handles quoted and legacy dot subsections, inline keys, escapes and line continuations.
			// Never run helpers or include other files. Diagnostics must not echo the value.
			const entries = git(root, ["config", "--file", file, "--no-includes", "--null", "--list"]);
			for (const entry of entries.split("\0")) {
				const at = entry.indexOf("\n");
				if (at < 0) continue;
				const key = entry.slice(0, at);
				const value = entry.slice(at + 1).trim();
				if (/^http(?:\..*)?\.extraheader$/i.test(key)) return `${file} contains http.*.extraHeader`;
				if (
					/^credential(?:\..*)?\.helper$/i.test(key) &&
					(value.startsWith("!") || /(?:password|passphrase|token|secret|authorization|bearer)\s*=/i.test(value))
				)
					return `${file} contains an inline credential.helper command`;
				if (
					key === "core.sshcommand" &&
					/(?:sshpass\b.*(?:^|\s)-[pef](?:\s|=)|(?:password|passphrase|token|secret)\s*[=:])/i.test(value)
				)
					return `${file} contains an inline core.sshCommand`;
			}
		}
	}
	return undefined;
}

/** The object stores the store at `objects` borrows from, themselves borrowing or not, as a scratch checkout's does. */
function alternates(objects: string, found = new Set<string>()): string[] {
	const file = join(objects, "info", "alternates");
	if (existsSync(file))
		for (const line of readFileSync(file, "utf8").split("\n")) {
			if (line === "" || line.startsWith("#")) continue;
			const store = resolve(objects, line);
			if (found.has(store)) continue;
			found.add(store);
			alternates(store, found);
		}
	return [...found];
}

/**
 * The `sandbox` and `permissions` settings of one turn. Commands reach no network, write only the session's own
 * temporary directory, and find the home, runtime, and temporary directories empty but for the checkout, its
 * repository, installed programs, and dependencies' sources. File tools, which run outside the sandbox, read only the
 * checkout and those sources, by Claude Code's own rules, which resolve symlinks first.
 */
export function claudeSandbox({ root, readable, temporary, env, credentials, trusted }: Confinement) {
	const paths = confinementPaths(root, env, readable);
	const { home, common, own, sources, programs, alternates } = paths;
	assertHomeOutside(paths, "claude");
	const homes = present([home]);
	// On macOS a command's shell keeps its own files in this one fixed directory, beside other sessions' output, each in
	// a directory named for its working directory's path, which starts with the `-` its leading slash becomes.
	const shell = process.platform === "darwin" ? present([privateDirectory(`/tmp/claude-${process.getuid!()}`)]) : [];
	const kept = gitSettings(env);
	const withheld = new Set([...Object.keys(env).filter(nameable), ...credentials]);
	return {
		permissions: {
			allow: trusted ? ["Bash", ...[...present(SYSTEM), ...sources].map((dir) => `Read(/${dir}/**)`)] : [],
		},
		sandbox: {
			...REQUIRED,
			autoAllowBashIfSandboxed: trusted,
			filesystem: {
				// Claude Code opens the working and added directories to writes, and a worktree's shared repository.
				denyWrite: [...own, ...homes],
				// Resolved, since Seatbelt would otherwise deny following a link such as macOS's `/tmp`, and so every path
				// through it.
				denyRead: [...resolved(confinementDeniedRead(paths, env)), ...shell.map((dir) => `${dir}/-*/**`)],
				allowRead: [...own, join(common, "config"), temporary, ...shell, ...alternates, ...sources, ...programs],
			},
			network: { allowedDomains: [], strictAllowlist: true },
			credentials: {
				envVars: [...withheld]
					.filter((name) => !KEPT_ENVIRONMENT.test(name) && !kept.includes(name))
					.sort()
					.map((name) => ({ name, mode: "deny" })),
			},
		},
	};
}

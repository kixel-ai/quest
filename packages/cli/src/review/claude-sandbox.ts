// The settings that confine a Claude reviewer: Claude Code's own sandbox around every Bash command, which unlike a
// wrapper around the whole CLI keeps the CLI's network and login out of the commands' reach.

import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { readTokenCacheDirectory } from "../pr/read-token";
import { git } from "../sys/git";
import { privateDirectory } from "../sys/state-io";
import { queryPath } from "../telemetry/query";
import { brokerPath, ingestPath } from "../telemetry/tokens";
import { ReviewerUnavailableError } from "./errors";
import { KEPT_ENVIRONMENT } from "./sandbox-env";

/** The variables a reviewer's commands keep; every other is withheld, since any may hold a credential. */
export { KEPT_ENVIRONMENT } from "./sandbox-env";

/** The Git settings quest makes for a detached checkout, so a reviewer's `git` there runs no filter or hook. */
const GIT_SETTING =
	/^(?:filter\..+|submodule\.recurse|core\.(?:hooksPath|fsmonitor|symlinks|attributesFile|sparseCheckout|autocrlf))$/i;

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
	alternates: string[];
}

/** Files outside the home directory that a reviewer's file tools may read, besides the checkout. */
const SYSTEM = ["/nix/store", "/usr"];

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

/**
 * The names of `env`'s own Git configuration, when it holds only settings quest makes; the user's could hold a
 * credential, such as an `http.extraHeader`.
 */
function gitSettings(env: NodeJS.ProcessEnv): string[] {
	const names = Object.keys(env).filter((name) => /^GIT_CONFIG_(?:COUNT|KEY_\d+|VALUE_\d+)$/.test(name));
	const keys = names.filter((name) => name.startsWith("GIT_CONFIG_KEY_"));
	return keys.every((name) => GIT_SETTING.test(env[name] ?? "")) ? names : [];
}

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

const inside = (path: string, dir: string) => path === dir || path.startsWith(dir.endsWith("/") ? dir : `${dir}/`);

/** Each existing path, with what it resolves to, since a rule matches a path as written on one platform or the other. */
const present = (paths: string[]) => [
	...new Set(paths.filter((path) => existsSync(path)).flatMap((path) => [path, realpathSync(path)])),
];

/** What each existing path resolves to. */
const resolved = (paths: (string | undefined)[]) => [
	...new Set(paths.filter((path) => path && existsSync(path)).map((path) => realpathSync(path!))),
];

/** Resolve the checkout, shared Git store, dependency sources, and executable directories once. */
export function confinementPaths(root: string, env: NodeJS.ProcessEnv, readable?: string): ConfinementPaths {
	const home = env.HOME || homedir();
	const [checkout, common] = git(root, [
		"rev-parse",
		"--path-format=absolute",
		"--show-toplevel",
		"--git-common-dir",
	]).split("\n") as [string, string];
	const own = present([checkout, common, ...(readable === undefined ? [] : [readable])]);
	const sources = present(
		DEPENDENCIES.flatMap(([variable, place, dirs]) =>
			dirs.map((dir) => join((variable && env[variable]) || join(home, place), dir)),
		),
	);
	const homes = present([home]);
	const programs = present(
		(env.PATH ?? "")
			.split(delimiter)
			.filter(isAbsolute)
			.map((dir) => resolve(dir)),
	).filter((dir) => !homes.some((each) => inside(each, realpathSync(dir))));
	return {
		home,
		checkout,
		common,
		...(readable !== undefined && { readable }),
		own,
		sources,
		programs,
		alternates: present(alternates(join(common, "objects"))),
	};
}

/** A Git config entry that would let a reviewer exfiltrate a credential. */
export function embeddedGitCredential(root: string): string | undefined {
	const { common } = confinementPaths(root, {});
	const file = join(common, "config");
	if (!existsSync(file)) return undefined;
	const text = readFileSync(file, "utf8");
	if (/https?:\/\/[^\s/@]+(?::[^\s/@]*)?@/i.test(text)) return `${file} contains a URL with embedded credentials`;
	let section = "";
	for (const line of text.split(/\r?\n/)) {
		const header = /^\s*\[([^\]]+)\]/.exec(line);
		if (header) {
			section = header[1]!.trim().toLowerCase();
			continue;
		}
		if (/^\s*extraheader\s*=/i.test(line) && /^http(?:\s|$)/i.test(section))
			return `${file} contains http.*.extraHeader`;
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
	for (const dir of present([home]))
		if (own.some((path) => inside(dir, path)))
			throw new ReviewerUnavailableError(
				"claude",
				"not supported",
				`claude cannot be confined in ${root}, which holds the home directory ${dir}`,
			);
	const homes = present([home]);
	const claudePrograms = present([
		...(env.PATH ?? "")
			.split(delimiter)
			.filter(isAbsolute)
			.map((dir) => resolve(dir))
			.filter((dir) => homes.some((each) => inside(dir, each))),
		join(home, ".local", "share", "claude", "versions"),
		// None that is, or leads to, the home directory or one above it, which would open it again.
	]).filter((dir) => !homes.some((each) => inside(each, realpathSync(dir))));
	const allPrograms = [...new Set([...programs, ...claudePrograms])];
	// On macOS a command's shell keeps its own files in this one fixed directory, beside other sessions' output, each in
	// a directory named for its working directory's path, which starts with the `-` its leading slash becomes.
	const shell = process.platform === "darwin" ? present([privateDirectory(`/tmp/claude-${process.getuid!()}`)]) : [];
	const kept = gitSettings(env);
	const withheld = new Set([...Object.keys(env).filter(nameable), ...credentials]);
	return {
		permissions: {
			allow: trusted ? ["Bash", ...[...SYSTEM, ...sources].map((dir) => `Read(/${dir}/**)`)] : [],
		},
		sandbox: {
			...REQUIRED,
			autoAllowBashIfSandboxed: trusted,
			filesystem: {
				// Claude Code opens the working and added directories to writes, and a worktree's shared repository.
				denyWrite: [...own, ...homes],
				// Resolved, since Seatbelt would otherwise deny following a link such as macOS's `/tmp`, and so every path
				// through it.
				denyRead: [
					...resolved([home, tmpdir(), "/tmp", env.TMPDIR, env.XDG_RUNTIME_DIR]),
					...resolved(LOGIN_PATHS.map((name) => env[name])),
					// Quest's own tokens, which a link may keep outside those directories.
					...resolved([brokerPath(env), ingestPath(env), queryPath(env), readTokenCacheDirectory(env)]),
					// Quest's own state, with the other reviewer's findings, which this one judges only once shown them.
					...resolved([join(common, "quest")]),
					...shell.map((dir) => `${dir}/-*/**`),
				],
				allowRead: [...own, join(common, "config"), temporary, ...shell, ...alternates, ...sources, ...allPrograms],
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

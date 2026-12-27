// The base a branch is reviewed against, and fetching it or a selected PR's head.

import { randomUUID } from "node:crypto";
import type { GitContext } from "../pr/github";
import { discoveryEnv, git } from "../sys/git";
import { signalProcess, spawnPiped } from "../sys/program";
import { ReviewFailure, ReviewInputError } from "./errors";
import { ABORT_GRACE_MS } from "./process";
import { gitNull } from "./sandbox-env";
import type { ReviewOptions } from "./types";

/** `env` for the review directory, where no shell launched should source a hook from the calling shell. */
export function withoutHooks(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	return Object.fromEntries(Object.entries(env).filter(([key]) => !/^(BASH_ENV$|ENV$|ZDOTDIR$|DIRENV_)/i.test(key)));
}

/** `<remote>/<branch>` split at the longest remote name it starts with. */
export function parseBase(context: GitContext, base: string): { remote: string; branch: string } {
	const remote = context.remoteNames
		.filter((name) => base.startsWith(`${name}/`))
		.sort((a, b) => b.length - a.length)[0];
	if (remote === undefined || base.length === remote.length + 1) {
		throw new ReviewInputError(`--base must be <remote>/<branch> with a configured remote: ${base}`);
	}
	return { remote, branch: base.slice(remote.length + 1) };
}

/** `git` without blocking the event loop, for the calls that reach a remote. */
async function remoteGit(root: string, args: string[], signal?: AbortSignal): Promise<string> {
	// A cancellable call runs in its own process group and stops the whole group, since Git leaves its transport,
	// such as ssh, running when only Git is killed. Without a signal it stays in ours, so an interrupt reaches it.
	const windows = process.platform === "win32";
	// On macOS a fast Git can exit inside node:child_process.spawn(), before a close listener can be attached.
	const child = spawnPiped(["git", "-C", root, ...args], {
		env: { ...withoutHooks(discoveryEnv()), GIT_TERMINAL_PROMPT: "0" },
		stdin: "ignore",
		detached: !windows && signal !== undefined,
	});
	const signalGroup = (name: NodeJS.Signals) => {
		try {
			process.kill(-child.pid, name);
		} catch {
			// The group already exited.
		}
	};
	// As `run` stops a CLI: SIGTERM, then SIGKILL after a grace period, for a transport that ignores the first.
	let killing: ReturnType<typeof setTimeout> | undefined;
	let stopError: unknown;
	const stop = () => {
		if (windows) {
			try {
				if (child.exitCode === null) signalProcess(child.pid, "SIGTERM");
			} catch (error) {
				stopError = error;
			}
		} else {
			signalGroup("SIGTERM");
			killing = setTimeout(() => signalGroup("SIGKILL"), ABORT_GRACE_MS);
		}
	};
	signal?.addEventListener("abort", stop, { once: true });
	if (signal?.aborted) stop();
	try {
		const [code, stdout, stderr] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
		// An interrupt stops a stalled remote, which reads as the interrupt, not as Git failing.
		if (stopError !== undefined) throw stopError;
		if (signal?.aborted) throw signal.reason;
		if (code !== 0) throw new Error(`git ${args[0]} failed${stderr.trim() ? `: ${stderr.trim()}` : ""}`);
		return stdout.trim();
	} finally {
		signal?.removeEventListener("abort", stop);
		clearTimeout(killing);
	}
}

/**
 * Fetch `base`, or origin's default branch, into its remote-tracking ref in
 * the checkout, and return it as `<remote>/<branch>` with the commit the fetch returned.
 * Another writer of the tracking ref, such as a concurrent fetch or a daemon that keeps it at a track's tip, can
 * move it before a later read, so the same fetch also writes a ref private to this process and the commit is read
 * from that one.
 */
export async function fetchBase(
	context: GitContext,
	base?: string,
	signal?: AbortSignal,
): Promise<{ ref: string; sha: string }> {
	const { root } = context;
	let ref = base;
	if (ref === undefined) {
		const line = (await remoteGit(root, ["ls-remote", "--symref", "origin", "HEAD"], signal)).split("\n")[0] ?? "";
		const match = /^ref: refs\/heads\/(\S+)\tHEAD$/.exec(line);
		if (!match) throw new Error("could not read origin's default branch; pass --base");
		ref = `origin/${match[1]}`;
	}
	const { remote, branch } = parseBase(context, ref);
	const pinned = `refs/quest/base/${process.pid}-${randomUUID()}`;
	// A fetch that fails on the tracking ref can still have written the private one, so cleanup covers the fetch.
	try {
		await remoteGit(
			root,
			[
				"fetch",
				"--quiet",
				"--no-tags",
				remote,
				`+refs/heads/${branch}:refs/remotes/${remote}/${branch}`,
				`+refs/heads/${branch}:${pinned}`,
			],
			signal,
		);
		return { ref, sha: git(root, ["rev-parse", "--verify", `${pinned}^{commit}`]) };
	} finally {
		git(root, ["update-ref", "-d", pinned]);
	}
}

const NO_HOOKS = { "core.hooksPath": gitNull, "core.fsmonitor": "false", "submodule.recurse": "false" };

/** Fetch the two refs together. Publish only the head GitHub named, even across a concurrent force-push. */
export async function fetchPull(
	context: GitContext,
	pull: NonNullable<ReviewOptions["selected"]>,
	signal?: AbortSignal,
) {
	const { root } = context;
	const { remote, branch } = parseBase(context, pull.ref);
	git(root, ["check-ref-format", `refs/heads/${branch}`]);
	const pin = `refs/quest/fetch/${process.pid}-${randomUUID()}`;
	const flags = Object.entries(NO_HOOKS).flatMap(([key, value]) => ["-c", `${key}=${value}`]);
	const local = (...args: string[]) => git(root, [...flags, ...args]);
	try {
		await remoteGit(
			root,
			[
				...flags,
				"fetch",
				"--quiet",
				"--no-tags",
				"--no-recurse-submodules",
				"--no-write-fetch-head",
				"--refmap=",
				"--",
				remote,
				`+refs/heads/${branch}:${pin}/base`,
				`+refs/pull/${pull.number}/head:${pin}/head`,
			],
			signal,
		);
		const sha = local("rev-parse", "--verify", `${pin}/base^{commit}`);
		const head = local("rev-parse", "--verify", `${pin}/head^{commit}`);
		if (head !== pull.head)
			throw new ReviewFailure(
				"head changed, rerun",
				`PR ${pull.number} moved: GitHub named ${pull.head}, fetched ${head}; review it again`,
			);
		// An amended head may be unreachable by the time another round needs its incremental diff.
		local("update-ref", `refs/quest/reviewed/${head}`, head);
		local("update-ref", `refs/quest/pr/${pull.number}`, head);
		return { ref: pull.ref, sha };
	} finally {
		local("update-ref", "-d", `${pin}/base`);
		local("update-ref", "-d", `${pin}/head`);
	}
}

/** A linked worktree still reads local config and info/attributes even with an empty attribute source.
 * Disable those filters for both the export and Git commands a reviewer launches. */
export function worktreeEnvironment(root: string, env: NodeJS.ProcessEnv) {
	// Git reads no configuration or attributes but the repository's own, nor any the caller's variables carry.
	const clean: NodeJS.ProcessEnv = {
		...Object.fromEntries(Object.entries(withoutHooks(env)).filter(([key]) => !/^GIT_/i.test(key))),
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_CONFIG_GLOBAL: gitNull,
		GIT_ATTR_NOSYSTEM: "1",
		GIT_TERMINAL_PROMPT: "0",
	};
	const keys = git(
		root,
		["config", "-z", "--name-only", "--get-regexp", "^filter\\..*\\.(clean|smudge|process|required)$"],
		{ base: clean },
	);
	const settings: Record<string, string> = {
		...NO_HOOKS,
		"core.symlinks": "false",
		"core.attributesFile": gitNull,
		"core.sparseCheckout": "false",
		"core.autocrlf": "false",
	};
	for (const key of keys.split("\0")) if (key) settings[key] = key.endsWith(".required") ? "false" : "";
	const entries = Object.entries(settings);
	clean.GIT_CONFIG_COUNT = String(entries.length);
	for (const [i, [key, value]] of entries.entries()) {
		clean[`GIT_CONFIG_KEY_${i}`] = key;
		clean[`GIT_CONFIG_VALUE_${i}`] = value;
	}
	return clean;
}

/** The commit of `base`'s remote-tracking ref in `root`. */
export function trackedBase(context: GitContext, base: string): string {
	const { root } = context;
	const { remote, branch } = parseBase(context, base);
	return git(root, ["rev-parse", "--verify", `refs/remotes/${remote}/${branch}^{commit}`]);
}

/**
 * The branch whose session a round continues: `name`, checked as a branch
 * name, or else the checked-out branch's upstream branch, without its remote,
 * so a temporary branch tracking the PR's head continues the head's session.
 * An upstream that is the base `baseBranch` names no PR, so such a branch keys
 * by its own name. A detached `HEAD`, such as a checkout of a branch another
 * worktree holds, has none of its own.
 */
export function sessionBranch(root: string, name: string | undefined, baseBranch: string): string {
	if (name !== undefined) {
		try {
			return git(root, ["check-ref-format", "--branch", name]);
		} catch {
			throw new ReviewInputError(`--branch is not a valid branch name: ${name}`);
		}
	}
	let local: string;
	try {
		local = git(root, ["symbolic-ref", "--short", "HEAD"]);
	} catch {
		throw new ReviewInputError(
			"HEAD is detached; pass --branch to name the branch whose review session this continues",
		);
	}
	let merge = "";
	try {
		merge = git(root, ["config", "--get", `branch.${local}.merge`]);
	} catch {
		// No upstream.
	}
	const upstream = merge.startsWith("refs/heads/") ? merge.slice("refs/heads/".length) : "";
	return upstream === "" || upstream === baseBranch ? local : upstream;
}

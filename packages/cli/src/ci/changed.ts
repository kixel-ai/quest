// What a change touches: the base ref `quest changed` and `quest test` diff against, and the paths changed since their
// merge base.
import { spawnSync } from "node:child_process";

import { discoveryEnv, git } from "@kixel-ai/quest-local/sys/git";
import { programCommand, which } from "@kixel-ai/quest-local/sys/program";

/** Long-lived branches: tracking one makes it the base, and a PR from one, such as a promotion, never decides it. */
const TRUNKS = ["main", "stable", "release"];

/** How long each optional `gh` lookup may take, as in the `sh/changed.sh` this replaced: a hung network costs no more. */
const LOOKUP_TIMEOUT = 3_000;

/** How {@link resolveBase} finds a base nothing names outright. */
export interface BaseOptions {
	/** The branch of `origin` to fall back to, read only when nothing else decides. */
	merge: () => string;
	/** Ask `gh` for the open PR's base, telling `warn` when it cannot say; off, resolving reads only local state. */
	lookupPr: boolean;
	/** How long one lookup may take, in milliseconds. */
	timeout?: number;
	warn?: (line: string) => void;
}

/**
 * The ref to diff the checkout at `top` against: `explicit`, `$QUEST_LAND_BASE`, `origin/$GITHUB_BASE_REF`, the open
 * PR's base with `lookupPr`, an upstream named `main`, `stable`, or `release`, then `origin/<merge>`. An empty value
 * counts as none.
 */
export function resolveBase(
	top: string,
	explicit: string | undefined,
	env: NodeJS.ProcessEnv,
	options: BaseOptions,
): string {
	if (explicit) return explicit;
	if (env.QUEST_LAND_BASE) return env.QUEST_LAND_BASE;
	if (env.GITHUB_BASE_REF) return `origin/${env.GITHUB_BASE_REF}`;
	const branch = git(top, ["branch", "--show-current"]);
	// A detached HEAD has neither a PR nor an upstream.
	if (branch !== "") {
		const format = "--format=%(upstream:short)%00%(upstream:remoteref)";
		const [upstream = "", remote = ""] = git(top, ["for-each-ref", format, `refs/heads/${branch}`]).split("\0");
		const tracked = remote.replace(/^refs\/heads\//, "");
		if (options.lookupPr) {
			// The branch's own PR first: its upstream may be the branch it is stacked on.
			const heads = new Set([branch, tracked].filter((head) => head !== "" && !TRUNKS.includes(head)));
			const base = pullBase(top, [...heads], env, options);
			if (base !== null) return upstream !== "" && base === tracked ? upstream : `origin/${base}`;
		}
		if (upstream !== "" && TRUNKS.includes(tracked)) return upstream;
	}
	return `origin/${options.merge()}`;
}

/** The base branch of the first of `heads` with an open PR, or null when none has one or `gh` is absent or fails. */
function pullBase(top: string, heads: string[], env: NodeJS.ProcessEnv, options: BaseOptions): string | null {
	const { timeout = LOOKUP_TIMEOUT, warn } = options;
	const gh = which("gh", env);
	if (gh === undefined) return null;
	for (const head of heads) {
		// `gh pr list` rather than `gh pr view`, which reads a branch named 123 as a PR number.
		const args = ["pr", "list", "--state", "open", "--head", head, "--json", "baseRefName,isCrossRepository"];
		const { file, ...command } = programCommand(gh, args, env);
		const { error, status, stdout, stderr } = spawnSync(file, command.args, {
			cwd: top,
			encoding: "utf8",
			env: { ...discoveryEnv(env), GH_PROMPT_DISABLED: "1" },
			killSignal: "SIGKILL",
			stdio: ["ignore", "pipe", "pipe"],
			timeout,
			windowsVerbatimArguments: command.windowsVerbatimArguments,
		});
		if (error || status !== 0) {
			const why = error?.message ?? (stderr.trim().split("\n")[0] || `gh exited with ${status}`);
			warn?.(`cannot look up an open PR's base, so resolving it offline: ${why}`);
			return null;
		}
		const pulls = JSON.parse(stdout) as { baseRefName: string; isCrossRepository: boolean }[];
		// A fork's branch of the same name is someone else's change.
		const own = pulls.find((pull) => !pull.isCrossRepository);
		if (own !== undefined) return own.baseRefName;
	}
	return null;
}

/** The merge base of `ref` and HEAD, failing when they share none or `ref` is missing. */
export function mergeBase(top: string, ref: string): string {
	try {
		return git(top, ["merge-base", ref, "HEAD"]);
	} catch (error) {
		throw new Error(
			`cannot find the merge base of ${ref} and HEAD; fetch its history or name another base: ${(error as Error).message}`,
		);
	}
}

/** The merge base of `ref` and HEAD, and every path changed since, tracked or untracked, both sides of a rename. */
export function changes(top: string, ref: string): { base: string; changed: string[] } {
	const base = mergeBase(top, ref);
	const paths = (args: string[]) => git(top, args).split("\0").filter(Boolean);
	const changed = new Set([
		...paths(["diff", "--name-only", "--no-renames", "--ignore-submodules=none", "-z", base]),
		...paths(["ls-files", "--others", "--exclude-standard", "-z"]),
	]);
	return { base, changed: [...changed].sort() };
}

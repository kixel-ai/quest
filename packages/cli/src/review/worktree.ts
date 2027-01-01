// A reviewer borrows Git objects from the caller, never its repository configuration or working files.

import { copyFileSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git } from "../sys/git";
import { nativeRealpath } from "../sys/path";
import { alive as running } from "../sys/program";
import { parseOwner, save } from "../sys/state-io";
import { alive, currentOwner } from "../sys/supervise";
import { remoteGit, worktreeEnvironment } from "./base";
import { ReviewRefusal } from "./errors";
import { emptyTree } from "./history";
import { reviewDirectory, workspace } from "./process";

/** The remotes a partial clone fetches its missing objects from. */
const promisors = (root: string) =>
	[
		...git(root, ["config", "--type=bool", "--get-regexp", "^remote\\..*\\.promisor$"]).matchAll(
			/^remote\.(.*)\.promisor true$/gm,
		),
	].map((match) => match[1]!);

export const partialClone = (root: string) => promisors(root).length > 0;

/** Fetch what the checkout, instructions, diff and its history need, since the snapshot has no remote to fetch it from later. */
async function requireObjects(root: string, head: string, base: string, signal?: AbortSignal) {
	const remotes = promisors(root);
	if (remotes.length === 0) return;
	const shared = git(root, ["merge-base", "--all", head, base], { allowFailure: true });
	// Each commit the head adds, and each one's parent, which `git log -p` diffs it against and which, in a branch that
	// merged the base again, is no merge base.
	const added = git(root, ["rev-list", "--boundary", head, `^${base}`]).replaceAll("-", "");
	const commits = [head, base, shared.stdout.trim(), added].filter(Boolean).join("\n");
	const missing = () =>
		git(root, ["rev-list", "--objects", "--no-object-names", "--no-walk", "--missing=print", "--stdin"], {
			input: `${commits}\n`,
			env: { GIT_NO_LAZY_FETCH: "1" },
		})
			.split("\n")
			.filter((line) => line.startsWith("?"))
			.map((line) => line.slice(1));
	// A fetched tree can name objects that are missing in turn, so continue while a fetch brings what it asked for.
	for (let wanted = missing(), asked = ""; wanted.length > 0; wanted = missing()) {
		const input = `${wanted.join("\n")}\n`;
		let failure = "";
		if (input !== asked)
			for (const remote of remotes)
				try {
					// The flags of Git's own lazy fetch.
					await remoteGit(
						root,
						[
							"-c",
							"fetch.negotiationAlgorithm=noop",
							"fetch",
							remote,
							"--quiet",
							"--no-tags",
							"--no-write-fetch-head",
							"--recurse-submodules=no",
							"--filter=blob:none",
							"--stdin",
						],
						signal,
						input,
					);
					failure = "";
					break;
				} catch (error) {
					if (signal?.aborted) throw error;
					failure = `\n${(error as Error).message}`;
				}
		if (input === asked || failure)
			throw new ReviewRefusal(
				`cannot fetch the objects this partial clone lacks for the head, base and the commits between them. Fetch them or review from a full clone.${failure}`,
			);
		asked = input;
	}
}

export interface Snapshot {
	root: string;
	/** The real checkout and Git common directory to hide, even outside HOME. */
	parent: [checkout: string, common: string];
}

/** Populate a private, remote-free repository without applying attributes from the reviewed tree. */
export async function isolatedSnapshot<T>(
	checkout: string,
	head: string,
	base: string,
	env: NodeJS.ProcessEnv,
	run: (snapshot: Snapshot, env: NodeJS.ProcessEnv) => Promise<T>,
	signal?: AbortSignal,
): Promise<T> {
	await requireObjects(checkout, head, base, signal);
	const common = nativeRealpath(git(checkout, ["rev-parse", "--path-format=absolute", "--git-common-dir"]));
	const objects = join(common, "objects");
	if (/[\r\n]/.test(objects)) throw new ReviewRefusal("Git object directory cannot contain a newline");
	const format = git(checkout, ["rev-parse", "--show-object-format"]);
	const isolated = worktreeEnvironment(env);
	const root = workspace({}, env);
	const local = (...args: string[]) => git(root, args, { base: isolated });
	try {
		save(`${root}.owner`, currentOwner());
		local("init", "--template=", `--object-format=${format}`);
		const store = join(root, ".git");
		writeFileSync(join(store, "objects/info/alternates"), `${objects}\n`);
		const shallow = join(common, "shallow");
		if (existsSync(shallow)) copyFileSync(shallow, join(store, "shallow"));
		local("update-ref", "--no-deref", "HEAD", head);
		local(`--attr-source=${emptyTree(root)}`, "reset", "--hard", head);
		return await run({ root, parent: [nativeRealpath(checkout), common] }, isolated);
	} finally {
		remove(root);
	}
}

function remove(root: string) {
	rmSync(root, { recursive: true, force: true });
	rmSync(`${root}.owner`, { force: true });
}

/** Reap dead owners' snapshots in the private review directory and private refs in this clone. */
export function reapAbandoned(root: string, env: NodeJS.ProcessEnv): void {
	const dir = reviewDirectory(env);
	for (const name of readdirSync(dir)) {
		if (!/^review-[a-zA-Z0-9]+\.owner$/.test(name)) continue;
		const file = join(dir, name);
		try {
			const owner = parseOwner(readFileSync(file, "utf8"));
			if (owner && !alive(owner)) remove(file.slice(0, -".owner".length));
		} catch (error) {
			// Another review may have finished or reaped it since the directory listing.
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
	}
	const refs = git(root, ["for-each-ref", "--format=%(refname)", "refs/quest/base", "refs/quest/fetch"]);
	for (const ref of refs.split("\n")) {
		const pid = Number(/^refs\/quest\/(?:base|fetch)\/(\d+)(?:-|$)/.exec(ref)?.[1]);
		if (pid && !running(pid)) git(root, ["update-ref", "-d", ref], { hooks: false });
	}
}

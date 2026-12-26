// What the commands that land or release a PR share. An action loads it, since it brings the landing code.

import { existsSync } from "node:fs";
import { join } from "node:path";
import type { PullRequest } from "@kixel-ai/quest-core/forge";
import { runsFromCheckout, runsFromHead } from "../ci/own-build";
import { forgetHold } from "../pr/hold-owners";
import type { GitHubWrites } from "../pr/writes";
import { queueMerge } from "../review/queue";
import { GitError, git } from "../sys/git";
import { version } from "../sys/version";
import type { Cli } from "./cli";

/** Drop this host's record of who holds `token`, once released. */
export function forget({ warn }: Cli, token: string): void {
	try {
		forgetHold(process.env, token);
	} catch (error) {
		warn(`cannot forget who held the PR: ${error instanceof Error ? error.message : String(error)}`);
	}
}

/** Queue the record that `pull` was picked in `mode`, once it lands or queues; a failure never undoes the landing. */
export function recordPick(
	{ flushRecords, warn }: Cli,
	pull: PullRequest,
	mode: "auto_merge" | "manual",
): (repositoryId: number, repository: string, head: string) => void {
	return (repositoryId, repository, head) => {
		try {
			const queued = queueMerge(process.env, repositoryId, {
				repository,
				number: pull.number,
				head,
				mode,
				at: new Date().toISOString(),
				rulesVersion: version,
			});
			if (queued) flushRecords();
		} catch (error) {
			warn(`cannot schedule merge pick upload: ${String(error)}`);
		}
	};
}

/** Where the quest tree at `root` sits in its repository, such as `app/`, or `""` at the top level or with no tree there. */
export function treePrefix(root: string): string {
	if (!existsSync(join(root, "quest"))) return "";
	try {
		return git(root, ["rev-parse", "--show-prefix"]);
	} catch (error) {
		if (error instanceof GitError) return "";
		throw error;
	}
}

/** Land the ready, unheld `pull` when no gate needs a pick, or say why it waits for one. */
export async function landUnpicked(cli: Cli, pull: PullRequest, writes: GitHubWrites) {
	try {
		return await writes.enqueue(pull, {
			prefix: treePrefix(cli.root()),
			own: (head) => runsFromCheckout(cli.root(), cli.out.entry) || runsFromHead(head, cli.out.entry),
			picked: recordPick(cli, pull, "auto_merge"),
		});
	} catch (error) {
		cli.warn("the PR is ready and unheld; rerun quest ready without the token to try landing it again");
		throw error;
	}
}

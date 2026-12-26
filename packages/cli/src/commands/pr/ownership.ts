import { existsSync } from "node:fs";
import { join } from "node:path";
import { Refusal } from "@kixel-ai/quest-core/errors";
import type { PullRequest } from "@kixel-ai/quest-core/forge";
import { runsFromCheckout, runsFromHead } from "../../ci/own-build";
import { forgetHold } from "../../pr/hold-owners";
import { ownToken, type SessionRecord, sessionRecord } from "../../pr/session-holds";
import type { GitHubWrites } from "../../pr/writes";
import { queueMerge } from "../../review/queue";
import { GitError, git } from "../../sys/git";
import { version } from "../../sys/version";
import type { Cli } from "../cli";

/** The hold on `pull` a command acts under: the one `token` names, else the calling session's own. */
export function holdOf(
	pull: PullRequest,
	token: string | undefined,
): { token: string | null; record: SessionRecord | null } {
	const record = sessionRecord(process.env, pull);
	return { token: token ?? ownToken(record), record };
}

/** Refuse a command that needs a hold this session does not have. */
export function required(token: string | null, value: string): string {
	if (token === null)
		throw new Refusal(`this session took no hold on ${value}; pass --token to act on one another session handed over`);
	return token;
}

/** The hold `token` names on `pull`, as Kixel Quest records its owner. */
export const owned = ({ owner, repo, number }: PullRequest, repositoryId: number, token: string) => ({
	repository: `${owner}/${repo}`,
	repositoryId,
	number,
	key: token,
});

/** Drop this host's records of who holds `token`, once released. */
export function forget({ warn }: Cli, record: SessionRecord | null, token: string): void {
	try {
		if (record?.read()?.token === token) record.drop();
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
		cli.warn("the PR is ready and unheld; rerun quest pr ready to try landing it again");
		throw error;
	}
}

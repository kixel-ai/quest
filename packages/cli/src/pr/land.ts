import type { LandingReceipt, Method } from "@kixel-ai/quest-core/forge";
import type { GitHub, GitHubReader, RepositoryReader } from "@kixel-ai/quest-github/client";
import { pin } from "@kixel-ai/quest-github/land";
import { git } from "../sys/git";

/**
 * Queue `head` for the gate: auto-merge with `method`, a method the base allows, whose commit body
 * pins it. The request only signals the queue, so its method never decides how the gate lands.
 */
export function enqueue(
	github: GitHub,
	id: string,
	head: string,
	method: Method,
	reader?: GitHubReader,
	manualPick = false,
	repositoryReader?: RepositoryReader,
): Promise<LandingReceipt> {
	return github.land({ action: "arm", id, head, method, body: pin(head, manualPick) }, reader, repositoryReader);
}

/** Whether head descends from ancestor. */
export function contains(root: string, ancestor: string, head: string): boolean {
	return git(root, ["merge-base", "--is-ancestor", ancestor, head], { trusted: true, allowFailure: true }).status === 0;
}

/** A remote read is injected separately from local Git work, so credentials cannot reach child clones. */
export type RemoteRead = (root: string, args: string[]) => Promise<string>;

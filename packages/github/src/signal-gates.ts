// Writer-only landing and takeover markers. Keep the authorization checks beside the policy they protect.

import type { PullRequest, Repository } from "@kixel-ai/quest-core/forge";
import { LAND_PICK } from "@kixel-ai/quest-core/land-pick";
import { type GitHubReader, object, repositoryPath } from "./client";
import { isBot, login, readActivity } from "./online-review";
import { permission } from "./permission";

export type UnreadableAccess = "throw" | "contributor" | "unverified";

interface Account {
	login: string;
	bot: boolean;
	association: unknown;
}

export async function canPush(
	client: GitHubReader,
	repository: Repository,
	account: Account,
	unreadable: UnreadableAccess = "throw",
): Promise<boolean> {
	if (account.bot || !account.login || account.login.toLowerCase() === "ghost") return false;
	if (account.association === "OWNER") return true;
	const result = await permission(client, repository, account.login);
	if ("unreadable" in result) {
		if (unreadable === "unverified") return false;
		if (unreadable === "contributor" && account.association !== "MEMBER" && account.association !== "COLLABORATOR")
			return false;
		throw new Error(`cannot read the permission of ${account.login}: ${result.unreadable}`);
	}
	return result.kind === "write";
}

/** A manual queue marker counts only when GitHub identifies its enabler as a human writer. */
export async function manualPicker(
	client: GitHubReader,
	repository: Repository,
	actor: unknown,
): Promise<string | undefined> {
	if (actor == null || object(actor).__typename !== "User") return;
	const name = login(actor);
	if (!name || name.endsWith("[bot]")) return;
	return (await canPush(client, repository, { login: name, bot: false, association: null }, "unverified"))
		? name
		: undefined;
}

const associationRank = (association: unknown): number =>
	association === "OWNER" ? 2 : association === "MEMBER" || association === "COLLABORATOR" ? 1 : 0;

export async function writersOf(
	client: GitHubReader,
	repository: Repository,
	actors: { actor: unknown; association: unknown }[],
	unreadable: UnreadableAccess = "throw",
): Promise<Set<string>> {
	const writers = new Set<string>();
	const byLogin = new Map<string, { names: Set<string>; association: unknown; rank: number }>();
	for (const { actor, association } of actors) {
		const name = login(actor);
		if (name === null || isBot(actor)) continue;
		const key = name.toLowerCase();
		const rank = associationRank(association);
		const prior = byLogin.get(key);
		if (!prior) byLogin.set(key, { names: new Set([name]), association, rank });
		else {
			prior.names.add(name);
			if (rank > prior.rank) {
				prior.association = association;
				prior.rank = rank;
			}
		}
	}
	await Promise.all(
		[...byLogin.values()].map(async ({ names, association }) => {
			const canonical = names.values().next().value!;
			if (await canPush(client, repository, { login: canonical, bot: false, association }, unreadable))
				for (const name of names) writers.add(name);
		}),
	);
	return writers;
}

/** A maintainer decision that takes over a contributor PR. */
export const TAKEOVER =
	/^ {0,3}(?![ \t])[^A-Za-z>`~\n]*Maintainer decision\b[*_ \t]*:?[*_ \t]*take ?over[*_ \t]*(?:\r?\n|$)/i;

/** Whether a comment picks the exact head, with an optional unreviewed marker. */
export function pickedHead(body: string, heads: ReadonlySet<string>, unreviewed: boolean): boolean {
	const [, marker, sha] = LAND_PICK.exec(body) ?? [];
	return sha !== undefined && (marker !== undefined) === unreviewed && heads.has(sha.toLowerCase());
}

export async function tookOver(client: GitHubReader, repository: Repository, number: number): Promise<boolean> {
	return writerSaid(client, repository, number, (body) => TAKEOVER.test(body));
}

export async function landPicked(
	client: GitHubReader,
	repository: Repository,
	number: number,
	heads: readonly string[],
): Promise<boolean> {
	const picked = new Set(heads.map((head) => head.toLowerCase()));
	return writerSaid(client, repository, number, (body) => pickedHead(body, picked, false));
}

export async function landUnreviewed(
	client: GitHubReader,
	pr: PullRequest,
	sha: string,
	carried: readonly string[] = [],
	fallback = false,
): Promise<boolean> {
	const wanted = new Set([sha, ...carried].map((head) => head.toLowerCase()));
	return writerSaid(client, pr, pr.number, (body) => pickedHead(body, wanted, true), fallback);
}

async function writerSaid(
	client: GitHubReader,
	repository: Repository,
	number: number,
	says: (body: string) => boolean,
	fallback = false,
): Promise<boolean> {
	const pull = (await readActivity(client, repository, [number])).get(number)!;
	let picks = pull.comments.filter((comment) => says(String(comment.body ?? "")));
	if (fallback && picks.length === 0) {
		picks = (await client.all(`${repositoryPath(repository)}/issues/${number}/comments?per_page=100`))
			.map((row) => {
				const author = row.user == null ? null : object(row.user);
				return {
					author: author === null ? null : { ...author, __typename: author.type === "Bot" ? "Bot" : "User" },
					authorAssociation: row.author_association,
					body: row.body,
				};
			})
			.filter((comment) => says(String(comment.body ?? "")));
	}
	const writers = await writersOf(
		client,
		repository,
		picks.map((comment) => ({ actor: comment.author, association: comment.authorAssociation })),
	);
	return picks.some((comment) => !isBot(comment.author) && writers.has(login(comment.author) ?? ""));
}

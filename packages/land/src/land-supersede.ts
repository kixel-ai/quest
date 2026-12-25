// Cleanup after a landing: close the pull requests its description's `Supersedes:` lines name.
import type { RemoteRead } from "@kixel-ai/quest-cli/pr/land";
import { type Repository, type Superseded, supersededPulls } from "@kixel-ai/quest-core";
import { type GitHub, type ObjectValue, object, string } from "@kixel-ai/quest-github/client";
import { canPush } from "@kixel-ai/quest-github/signals";
import { baseRemote } from "./land";
import { deleteRef, remoteHead } from "./land-head";
import { post } from "./land-publish";

/** The branches a parked draft's replacement lands from, the only ones that retire the draft's claim branch. */
const PARK = "quest-park/";
const CLAIM = "quest/";

/** What the cleanup needs to delete a branch by lease. */
interface Remote {
	root: string;
	read: RemoteRead;
	token: (workflows: boolean) => Promise<string>;
}

/**
 * Close each pull request that landed `number` supersedes, and delete the claim branch of a parked draft. `commit` is
 * what the own queue landed; without it GitHub's own merge is read, and null means GitHub still shows it open. Only a
 * writer's landing on the default branch counts. Every step is safe to repeat, and a failure is a returned log line,
 * never a throw, so no description can stall the queue.
 */
export async function closeSuperseded(
	github: GitHub,
	repository: Repository,
	remote: Remote,
	number: number,
	commit?: string,
): Promise<string[] | null> {
	const name = `${repository.owner}/${repository.repo}`;
	const lines: string[] = [];
	try {
		const landed = object(await (await github.request(`/repos/${name}/pulls/${number}`)).json());
		const base = object(landed.base);
		if (base.ref !== object(base.repo).default_branch) return [];
		if (commit === undefined && landed.state === "open") return null;
		if (commit === undefined && landed.merged !== true) return [];
		if (typeof landed.body !== "string") return [];
		const entries = supersededPulls(landed.body, name, number);
		if (entries.length === 0) return [];
		const author = object(landed.user);
		const writer = await canPush(github, repository, {
			login: string(author.login),
			bot: author.type === "Bot",
			association: landed.author_association,
		});
		if (!writer) return [`ignored Supersedes of ${number}: ${string(author.login)} cannot push`];
		const replacement: Replacement = {
			number,
			commit: commit ?? string(landed.merge_commit_sha),
			base: string(base.ref),
			parked: inBase(landed, name) && string(object(landed.head).ref).startsWith(PARK),
		};
		for (const entry of entries) {
			try {
				lines.push(...(await supersede(github, name, remote, replacement, entry)));
			} catch (error) {
				lines.push(`skipped superseded ${entry.number}: ${String(error)}`);
			}
		}
	} catch (error) {
		lines.push(`skipped Supersedes of ${number}: ${String(error)}`);
	}
	return lines;
}

interface Replacement {
	number: number;
	commit: string;
	base: string;
	/** Whether it landed from a `quest-park/*` branch of the base repository. */
	parked: boolean;
}

/** Whether `pull`'s head branch is in repository `name` itself, not a fork. */
const inBase = (pull: ObjectValue, name: string) => {
	const holder = object(pull.head).repo;
	return holder != null && string(object(holder).full_name).toLowerCase() === name.toLowerCase();
};

async function supersede(
	github: GitHub,
	name: string,
	remote: Remote,
	replacement: Replacement,
	{ number, head }: Superseded,
): Promise<string[]> {
	const path = `/repos/${name}/pulls/${number}`;
	const response = await github.request(path, { allow: [404] });
	if (response.status === 404) return [`skipped superseded ${number}: not a pull request`];
	const pull = object(await response.json());
	if (pull.merged === true) return [];
	const by = `https://github.com/${name}/pull/${replacement.number}`;
	const landing = `[${replacement.commit.slice(0, 7)}](https://github.com/${name}/commit/${replacement.commit})`;
	const say = (text: string, kind: string) =>
		post(github, { repository: name }, { number, enabledAt: replacement.commit }, text, kind, "quest land watch");
	const preserve = async (current: string) => {
		await say(
			`${by} landed on ${replacement.base} as ${landing} and supersedes this pull request at ${head}, but new commits arrived since: its head is now ${current}. This pull request and its branch were left as they are.`,
			"preserved",
		);
		return [`preserved ${number} ${current}`];
	};
	const current = string(object(pull.head).sha);
	if (head !== null && current !== head) return preserve(current);

	const lines: string[] = [];
	if (pull.state === "open") {
		await say(
			`Superseded by ${by}, which landed on ${replacement.base} as ${landing}. Thanks to @${string(object(pull.user).login)} for the original work.`,
			"superseded",
		);
		const closed = object(await (await github.request(path, { method: "PATCH", body: { state: "closed" } })).json());
		// GitHub's close takes no expected head, so a push that beat it is found after, and the PR opened again.
		const after = string(object(closed.head).sha);
		if (head !== null && after !== head) {
			await github.request(path, { method: "PATCH", body: { state: "open" } });
			return preserve(after);
		}
		lines.push(`superseded ${number} by ${replacement.number}`);
	}

	const branch = string(object(pull.head).ref);
	if (!replacement.parked || head === null || !inBase(pull, name) || !branch.startsWith(CLAIM)) return lines;
	const ref = `refs/heads/${branch}`;
	const tip = await remoteHead(remote.root, baseRemote({ repository: name }), ref, remote.read);
	if (tip === null) return lines;
	if (tip !== head) return [...lines, `kept ${branch} ${tip}`];
	await deleteRef(remote.root, baseRemote({ repository: name }), ref, head, remote.token);
	return [...lines, `deleted ${branch} ${head}`];
}

// Cleanup after a landing: close the pull requests its description's `Supersedes:` lines name.
import type { RemoteRead } from "@kixel-ai/quest-cli/pr/land";
import type { Repository } from "@kixel-ai/quest-core/forge";
import { type Superseded, supersededPulls } from "@kixel-ai/quest-core/supersedes";
import { type GitHub, type ObjectValue, object, string } from "@kixel-ai/quest-github/client";
import { canPush } from "@kixel-ai/quest-github/signals";
import { baseRemote } from "./land";
import { IDLE_DELAY, transient } from "./land-daemon";
import type { PushToken } from "./land-git";
import { deleteRef, remoteHead } from "./land-head";
import { COLLECTION_ATTEMPTS, post } from "./land-publish";

/** The branches a parked draft's replacement lands from, the only ones that retire the draft's claim branch. */
const PARK = "quest-park/";
export const CLAIM = "quest/";

/** What the cleanup needs to delete a branch by lease. */
interface Remote {
	root: string;
	read: RemoteRead;
	token: PushToken;
}

/** A landed pull request whose `Supersedes:` lines are still to act on, as the daemon keeps it across passes. */
export interface Superseding {
	number: number;
	/** What the own queue landed; without it GitHub's own merge is read. */
	commit?: string;
	/** The attempts GitHub refused, and when the last one, refused or cut off by an outage, was. */
	failed?: { attempts: number; at: number };
}

/**
 * Close each pull request that `landed` supersedes, and delete the claim branch of a parked draft. Only a writer's
 * landing on the default branch counts. Every step is safe to repeat, and a failure is a returned log line, never a
 * throw, so no description can stall the queue. `pending` asks the caller to keep `landed`, whose `failed` this
 * updates, for a later pass: GitHub still shows it open, or a step failed and {@link COLLECTION_ATTEMPTS} are not spent.
 */
export async function closeSuperseded(
	github: GitHub,
	repository: Repository,
	remote: Remote,
	superseding: Superseding,
	now: number,
): Promise<{ lines: string[]; pending: boolean }> {
	const { number, commit, failed } = superseding;
	const elapsed = failed && now - failed.at;
	if (elapsed !== undefined && elapsed >= 0 && elapsed < IDLE_DELAY) return { lines: [], pending: true };
	const done = (...lines: string[]) => ({ lines, pending: false });
	const failures: { what: string; error: unknown }[] = [];
	const name = `${repository.owner}/${repository.repo}`;
	const lines: string[] = [];
	try {
		const landed = object(await (await github.request(`/repos/${name}/pulls/${number}`)).json());
		const base = object(landed.base);
		if (base.ref !== object(base.repo).default_branch) return done();
		if (commit === undefined && landed.state === "open") return { lines: [], pending: true };
		if (commit === undefined && landed.merged !== true) return done();
		if (typeof landed.body !== "string") return done();
		const entries = supersededPulls(landed.body, name, number);
		if (entries.length === 0) return done();
		const author = object(landed.user);
		const writer = await canPush(github, repository, {
			login: string(author.login),
			bot: author.type === "Bot",
			association: landed.author_association,
		});
		if (!writer) return done(`ignored Supersedes of ${number}: ${string(author.login)} cannot push`);
		const replacement: Replacement = {
			number,
			commit: commit ?? string(landed.merge_commit_sha),
			base: string(base.ref),
			parked: inBase(landed, name) && string(object(landed.head).ref).startsWith(PARK),
		};
		for (const entry of entries) {
			github.deps.signal?.throwIfAborted();
			try {
				lines.push(...(await supersede(github, name, remote, replacement, entry)));
			} catch (error) {
				github.deps.signal?.throwIfAborted();
				failures.push({ what: `superseded ${entry.number}`, error });
			}
		}
	} catch (error) {
		github.deps.signal?.throwIfAborted();
		failures.push({ what: `Supersedes of ${number}`, error });
	}
	if (failures.length === 0) return done(...lines);
	const attempts = (failed?.attempts ?? 0) + (failures.every(({ error }) => transient(error)) ? 0 : 1);
	superseding.failed = { attempts, at: now };
	const pending = attempts < COLLECTION_ATTEMPTS;
	for (const { what, error } of failures) lines.push(`${pending ? "will retry" : "skipped"} ${what}: ${String(error)}`);
	return { lines, pending };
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
	await deleteRef(remote.root, baseRemote({ repository: name }), ref, head, remote.token, github.deps.signal);
	return [...lines, `deleted ${branch} ${head}`];
}

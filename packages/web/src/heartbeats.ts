import { parseHeartbeat } from "@kixel-ai/quest-core/core";
import { Access } from "./access";
import { chunks } from "./chunks";
import * as raw from "./raw";
import { bearer, POSTS, readable, replayPosts } from "./records";

// Each host posts to `/heartbeats` every 45 to 60 minutes. The service appends the sessions named to the `posts` stream.
// A quiet heartbeat shows that a host stopped sending, and an unmatched session shows a record the store never received.

/** The kind of entry a heartbeat is. */
export const KIND = "heartbeat";

/** What a heartbeat's entry keeps of what the Worker knew when it accepted it. */
interface Context {
	sender: number;
	/** The label of the token that sent it. */
	host: string;
	/** Each repository it names, as lowercase `owner/repo`, by id. */
	repositories: Record<string, number>;
}

/** What became of a heartbeat; `refused` names each session it left out, as an upload of records does. */
export type Outcome = { status: 200; ended: number; refused: string[] } | { status: 400 | 401; error: string };

/**
 * Stores a heartbeat sent with `authorization`. A malformed one is refused whole. A session in a repository the sender
 * cannot read here, or cannot push to, is left out, since its record would be too, and the beat is still kept.
 */
export async function store(env: Env, authorization: string | undefined, body: string, now: number): Promise<Outcome> {
	const held = await bearer(env, authorization, now);
	if (held === null) return { status: 401, error: "This token was never issued here, or it was revoked." };
	let ended: ReturnType<typeof parseHeartbeat>["ended"];
	try {
		ended = parseHeartbeat(JSON.parse(body)).ended;
	} catch (err) {
		return { status: 400, error: err instanceof Error ? err.message : String(err) };
	}
	// External contributors belong to no allowed account, so keep nothing in the raw log or heartbeats table.
	if (!held.member) {
		const refused = ended.map(
			(e) => `session ${e.harness} ${e.session}: ${e.repository} is not indexed here, or not readable by its sender`,
		);
		return { status: 200, ended: 0, refused };
	}
	const names = [...new Set(ended.map((e) => e.repository))];
	const found = names.length === 0 ? [] : await readable(env, held.githubId, names);
	const pushes = new Map(found.filter((row) => row.level >= Access.write).map((row) => [row.name, row.id]));
	const reads = new Set(found.map((row) => row.name));
	const kept = ended.filter((e) => pushes.has(e.repository));
	const refused = ended
		.filter((e) => !pushes.has(e.repository))
		.map((e) =>
			reads.has(e.repository)
				? `session ${e.harness} ${e.session}: only people who can push to ${e.repository} post its sessions, for now`
				: `session ${e.harness} ${e.session}: ${e.repository} is not indexed here, or not readable by its sender`,
		);
	const context: Context = { sender: held.githubId, host: held.label, repositories: Object.fromEntries(pushes) };
	const entry: raw.Entry = {
		kind: KIND,
		at: now,
		context,
		body: kept.length === ended.length ? body : JSON.stringify({ ended: kept }),
	};
	const refusal = await raw.refusal(env, POSTS, entry);
	if (refusal !== null) return { status: 400, error: `The database would refuse its rows: ${refusal}` };
	await raw.append(env, POSTS, entry);
	try {
		await replayPosts(env);
	} catch (err) {
		console.error("deriving the posts log failed, and is owed to the next upload or sweep", err);
	}
	return { status: 200, ended: kept.length, refused };
}

/**
 * The statements that write a heartbeat into tables named after `shadow`: its host's latest beat, and each session it
 * names that no earlier heartbeat did.
 */
export function derive(env: Env, entry: raw.Entry, shadow: string): D1PreparedStatement[] {
	const { sender, host, repositories } = entry.context as Context;
	const { ended } = parseHeartbeat(JSON.parse(entry.body as string));
	const rows = ended.map((e) => {
		const repository = repositories[e.repository];
		if (repository === undefined)
			throw new Error(`the heartbeat names ${e.repository}, which its entry never resolved`);
		return { harness: e.harness, session: e.session, repository };
	});
	return [
		env.DB.prepare(
			`INSERT INTO ${shadow}heartbeats (sender, host, first_at, last_at) SELECT ?1, ?2, ?3, ?3
			ON CONFLICT (sender, host) DO UPDATE SET first_at = min(first_at, excluded.first_at),
				last_at = max(last_at, excluded.last_at)`,
		).bind(sender, host, entry.at),
		...chunks(rows).map((part) =>
			env.DB.prepare(
				`INSERT INTO ${shadow}heartbeat_sessions (harness, session, repository_id, sender, host, at)
				SELECT value ->> 'harness', value ->> 'session', value ->> 'repository', ?2, ?3, ?4 FROM json_each(?1) WHERE true
				ON CONFLICT (repository_id, sender, harness, session) DO NOTHING`,
			).bind(part, sender, host, entry.at),
		),
	];
}

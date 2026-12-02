import { type FindingOutcome, parseReviews, type ReviewUpload } from "@kixel-ai/quest-core/core";
import { Access } from "./access";
import { ACCESS_AGE, ACCESS_RETRY, type ReviewCheck, reread, Unknown } from "./auth";
import type { Api } from "./github";
import { installationClient } from "./installation";
import * as raw from "./raw";
import { bearer, check, derived, POSTS, type Found as RepositoryAccess, readable } from "./records";
import { repository } from "./repos";
import { type Context, findingId, KIND, outcomeRound, POST, roundId } from "./rounds";
import { charged, Refused } from "./spend";
import type { Query } from "./store";
import type { ReviewMembership } from "./tokens";

// `POST /reviews`: what `quest review` posts of each run and each finding's outcome, appended to the `posts` stream
// once it is accepted; `rounds` derives its rows.

/** What became of a review post. */
export type Outcome =
	| { status: 200; runs: number; outcomes: number }
	| { status: 503; error: string; retryAfter: number }
	| { status: 400 | 401 | 404 | 409; error: string };

/**
 * Stores a review post sent with `authorization`, whole or not at all: a malformed run or outcome, a repository the
 * sender cannot read here, a round another person posted, or an outcome for a finding that is not the sender's
 * refuses all of it. Organization access admits the telemetry. Only the sender's GitHub push access to each repository,
 * granted within `ACCESS_AGE`, makes its runs governing, and that answer is kept with the post.
 */
export async function store(env: Env, authorization: string | undefined, body: string, now: number): Promise<Outcome> {
	const membership: ReviewCheck = {};
	const held = await bearer(env, authorization, now, membership);
	if (held === null) return { status: 401, error: "This token was never issued here, or it was revoked." };
	const sender = held.githubId;
	let payload: unknown;
	let upload: ReviewUpload;
	try {
		payload = JSON.parse(body);
		upload = parseReviews(payload);
	} catch (err) {
		return { status: 400, error: err instanceof Error ? err.message : String(err) };
	}
	const done: Outcome = { status: 200, runs: upload.runs.length, outcomes: upload.outcomes.length };
	if (upload.runs.length === 0 && upload.outcomes.length === 0) return done;
	const names = [...new Set([...upload.runs, ...upload.outcomes].map((p) => p.repository))];
	let found = await readable(env, sender, names);
	// Organization access read within ACCESS_AGE stands for runs that may change the merge gate, as for any bearer:
	// re-reading every organization on each upload spent the sender's hourly review budget. Push access, which is what
	// lets a run govern, is checked below.
	const ran = new Set(upload.runs.map((run) => run.repository));
	const governing = found.filter((row) => row.level >= Access.write && ran.has(row.name));
	if (governing.length > 0) {
		if (
			!(await reread(
				env,
				sender,
				now - ACCESS_AGE,
				now,
				governing.map((row) => row.id),
				membership,
			))
		)
			throw new Unknown();
		found = await readable(env, sender, names);
	}
	const ids = new Map(found.map((row) => [row.name, row.id]));
	const unread = names.filter((name) => !ids.has(name));
	if (unread.length > 0) {
		await retryForOwners(env, unread, membership.result?.refused ?? []);
		return { status: 404, error: `Not indexed here, or not readable by its sender: ${unread.join(", ")}.` };
	}
	let writers: number[];
	try {
		writers = await pushAccess(
			env,
			sender,
			found.filter((row) => row.level >= Access.write && ran.has(row.name)),
			now,
		);
	} catch (error) {
		// Settling an unknown answer as read-only would lose the intended governing review on a successful post.
		console.warn("Cannot confirm a review uploader's repository push access:", error);
		return {
			status: 503,
			error: "GitHub could not confirm the review uploader's push access. Try again shortly.",
			retryAfter: error instanceof Refused ? error.retryAfter : ACCESS_RETRY / 1000,
		};
	}
	const context: Context = {
		sender,
		repositories: Object.fromEntries(ids),
		writers,
		pushVerified: true,
	};
	const entry: raw.Entry = { kind: KIND, at: now, context, body };
	const named = [...new Set(ids.values())];
	const queries = asked(sender, upload, ids);
	let appended: string | null = null;
	while (appended === null) {
		const checked = await check(env, entry, named, queries);
		if (checked === null) continue;
		if (writers.length > 0 && checked.reviewVerification !== true)
			return {
				status: 503,
				error: "The review index is updating. Try again shortly.",
				retryAfter: ACCESS_RETRY / 1000,
			};
		if (checked.refusal !== null)
			return { status: 400, error: `The database would refuse its rows: ${checked.refusal}` };
		const [theirs, mine, replaced = []] = checked.results as unknown as [Found[], StoredFinding[], FindingKey[]?];
		const conflict = conflicts(upload, ids, theirs, mine);
		if (conflict !== "") return { status: 409, error: conflict };
		const outcomes = reconciled(upload, ids, mine, replaced);
		const stored =
			outcomes === upload.outcomes
				? entry
				: { ...entry, body: JSON.stringify({ ...(payload as ReviewUpload), outcomes }) };
		appended = await raw.append(env, POSTS, stored, checked.key);
	}
	await derived(env, named);
	// A writer's run may change a PR's review, which its repository reads again soon, as when a webhook names it. The mark
	// says a post made it, so a 404 on a number with no open row clears it without an issues read, where a webhook's mark
	// retries.
	const runs = new Map<number, number[]>();
	for (const run of upload.runs) {
		const id = ids.get(run.repository) as number;
		if (!context.writers.includes(id)) continue;
		runs.set(id, [...(runs.get(id) ?? []), run.number]);
	}
	for (const [id, pulls] of runs) await repository(env, id).changed({ pulls: [...new Set(pulls)], posted: true });
	return done;
}

/** An unreadable name under an owner whose lookup was refused is retryable, regardless of whether that repository exists. */
async function retryForOwners(env: Env, names: string[], refused: ReviewMembership["refused"]): Promise<void> {
	if (refused.length === 0) return;
	const owners = names.map((name) => name.split("/", 1)[0]);
	const retryAfter = await env.DB.prepare(
		`WITH owners AS (SELECT value FROM json_each(?1))
		SELECT max(json_extract(f.value, '$.retryAfter')) AS delay
		FROM json_each(?2) f JOIN accounts a ON a.github_id = json_extract(f.value, '$.accountId')
		WHERE lower(a.login) IN owners OR EXISTS (
			SELECT 1 FROM installations i WHERE i.account_id = a.github_id AND lower(i.account) IN owners
		)`,
	)
		.bind(JSON.stringify(owners), JSON.stringify(refused))
		.first<number | null>("delay");
	if (retryAfter !== null) throw new Unknown(retryAfter);
}

/**
 * The review's target repositories where the uploader can push. A grant read within {@link ACCESS_AGE} stands, as
 * organization membership does: reading it on every governing upload spent the sender's hourly review budget, which
 * all of one person's agents share. Anything short of a grant is read again each time.
 */
async function pushAccess(env: Env, sender: number, targets: RepositoryAccess[], now: number): Promise<number[]> {
	const kept = await Promise.all(targets.map((target) => keptGrant(sender, target.id, now)));
	const unread = targets.filter((_, i) => !kept[i]);
	if (unread.length === 0) return targets.map((target) => target.id);
	const login = await env.DB.prepare("SELECT login FROM people WHERE github_id = ?")
		.bind(sender)
		.first<string>("login");
	if (login === null) throw new Error("the review uploader has no GitHub login");
	const read = await charged(env, { asker: sender, review: true }, async () => {
		const writers: number[] = [];
		for (const target of unread) {
			const api = await installationClient(env, target.installationId, now);
			const first = await permission(api, target.id, login, sender);
			if (first === "granted") {
				writers.push(target.id);
				continue;
			}
			// A personal installation's membership refresh can confirm the owner's ID without learning their new login.
			const current = await api.get<{ login?: unknown; id?: unknown }>(`/user/${sender}`);
			if (current.id !== sender || typeof current.login !== "string" || current.login.length === 0)
				throw new Error("GitHub did not return the uploader's current login");
			const latest =
				current.login.toLowerCase() === login.toLowerCase()
					? first
					: await permission(api, target.id, current.login, sender);
			if (latest === "granted") writers.push(target.id);
			if (latest === "mismatch" || latest === "missing")
				throw new Error("GitHub did not return the uploader's repository permission");
		}
		return writers;
	});
	await Promise.all(read.map((id) => keepGrant(sender, id, now)));
	return targets.filter((target, i) => kept[i] || read.includes(target.id)).map((target) => target.id);
}

/** Where this data center keeps `sender`'s push grant on a repository; kixel.quest is the Worker's only zone. */
function grantAt(sender: number, repositoryId: number): string {
	return `https://kixel.quest/.kept/push/v1/${sender}/${repositoryId}`;
}

/** Whether this data center holds `sender`'s push grant on the repository, read within {@link ACCESS_AGE}. */
async function keptGrant(sender: number, repositoryId: number, now: number): Promise<boolean> {
	try {
		const found = await caches.default.match(grantAt(sender, repositoryId));
		if (!found) return false;
		const { at } = await found.json<{ at?: unknown }>();
		return typeof at === "number" && at > now - ACCESS_AGE && at <= now;
	} catch (error) {
		// A lookup that fails costs only a fresh read, rather than refusing the upload.
		console.warn("Cannot read a review uploader's kept push grant:", error);
		return false;
	}
}

/** Keeps a grant {@link permission} just confirmed. Failing to keep one costs only the next upload a read. */
async function keepGrant(sender: number, repositoryId: number, now: number): Promise<void> {
	const kept = new Response(JSON.stringify({ at: now }), {
		headers: { "Content-Type": "application/json", "Cache-Control": `max-age=${ACCESS_AGE / 1000}` },
	});
	await caches.default
		.put(grantAt(sender, repositoryId), kept)
		.catch((error) => console.warn("Cannot keep a review uploader's push grant:", error));
}

/** A positive grant must identify the token's holder, since another user may have taken the old login. */
async function permission(api: Api, repositoryId: number, login: string, sender: number) {
	const path = `/repositories/${repositoryId}/collaborators/${encodeURIComponent(login)}/permission`;
	const answer = await api.send("GET", path, undefined, [404]);
	if (answer.status === 404) {
		await answer.body?.cancel();
		return "missing";
	}
	const { permission, user } = await answer.json<{ permission?: unknown; user?: { id?: unknown } }>();
	if (user?.id !== undefined && user.id !== sender) return "mismatch";
	if (permission === "read" || permission === "none") return "denied";
	if (permission !== "write" && permission !== "admin" && permission !== "maintain")
		throw new Error("GitHub did not return a recognized repository permission");
	return user?.id === sender ? "granted" : "mismatch";
}

/** A posted round or finding a conflict check found. */
interface Found {
	repository_id: number;
	number: number;
	id: string;
}

type StoredFinding = Found & { outcome: string };
type FindingKey = Omit<FindingOutcome, "outcome" | "reason">;

const foundKey = (f: Found) => `${f.repository_id}\0${f.number}\0${f.id}`;
const outcomeKey = (o: FindingKey, ids: Map<string, number>) =>
	`${ids.get(o.repository)}\0${o.number}\0${findingId(roundId(o.harness, o.session, o.round), o.finding)}`;

/**
 * The queries each repository the upload names answers before it is appended: the rounds it sends that another
 * person posted, the findings its outcomes settle, and any open findings in the sender's session it replaces.
 */
function asked(sender: number, upload: ReviewUpload, ids: Map<string, number>): Query[] {
	const rounds = upload.runs.flatMap((run) =>
		run.rounds.map((r) => [ids.get(run.repository), run.number, roundId(r.harness, r.session, r.round)]),
	);
	const settled = upload.outcomes.map((o) => [ids.get(o.repository), o.number, findingId(outcomeRound(o), o.finding)]);
	const queries = [
		{
			sql: `SELECT o.repository_id, o.number, o.id FROM review_rounds o
				JOIN review_records d ON d.repository_id = o.repository_id AND d.number = o.number AND d.id = o.record
				JOIN json_each(?1) j ON o.repository_id = j.value ->> '$[0]' AND o.number = j.value ->> '$[1]'
					AND o.id = j.value ->> '$[2]'
				WHERE o.origin = '${POST}' AND d.sender <> ?2`,
			params: [JSON.stringify(rounds), sender],
		},
		{
			sql: `SELECT f.repository_id, f.number, f.id, f.outcome FROM review_findings f
				JOIN review_rounds o ON o.repository_id = f.repository_id AND o.number = f.number AND o.id = f.round_id
				JOIN review_records d ON d.repository_id = o.repository_id AND d.number = o.number AND d.id = o.record
				JOIN json_each(?1) j ON f.repository_id = j.value ->> '$[0]' AND f.number = j.value ->> '$[1]'
					AND f.id = j.value ->> '$[2]'
				WHERE f.origin = '${POST}' AND d.sender = ?2`,
			params: [JSON.stringify(settled), sender],
		},
	];
	// An ordinary review posts one run with one round per seat. A backfill can post multiple, and an acceptance runs
	// no reviewer. Neither starts a new session.
	const [run] = upload.runs;
	if (
		upload.runs.length === 1 &&
		run !== undefined &&
		run.outcome !== "findings accepted" &&
		run.rounds.length > 0 &&
		new Set(run.rounds.map((round) => round.seat)).size === run.rounds.length
	) {
		const repositoryId = ids.get(run.repository);
		if (repositoryId === undefined) throw new Error(`the review's repository ${run.repository} was not resolved`);
		queries.push({
			sql: `WITH replaced AS (
				SELECT o.id, o.harness, o.session, o.round,
					row_number() OVER (PARTITION BY o.seat ORDER BY o.at DESC, o.round DESC, o.id DESC) AS newest
				FROM review_rounds o
				JOIN review_records d ON d.repository_id = o.repository_id AND d.number = o.number AND d.id = o.record
				JOIN json_each(?1) j ON o.seat = j.value ->> '$[0]'
				WHERE o.repository_id = ?2 AND o.number = ?3 AND o.origin = '${POST}' AND d.sender = ?4
				AND NOT EXISTS (
					SELECT 1 FROM review_rounds seen
					JOIN review_records r ON r.repository_id = seen.repository_id AND r.number = seen.number AND r.id = seen.record
					WHERE seen.repository_id = ?2 AND seen.number = ?3 AND seen.origin = '${POST}' AND r.sender = ?4
					AND seen.seat = o.seat AND seen.harness = j.value ->> '$[1]' AND seen.session = j.value ->> '$[2]'
				)
			)
			SELECT ?5 AS repository, f.number, o.harness, o.session, o.round,
				CAST(substr(f.id, length(o.id) + 2) AS INTEGER) AS finding
			FROM replaced o JOIN review_findings f ON f.repository_id = ?2 AND f.number = ?3 AND f.round_id = o.id
			WHERE o.newest = 1 AND f.origin = '${POST}' AND f.outcome = 'uncertain' AND f.severity != 'low'`,
			params: [
				JSON.stringify(run.rounds.map((round) => [round.seat, round.harness, round.session])),
				repositoryId,
				run.number,
				sender,
				run.repository,
			],
		});
	}
	return queries;
}

/**
 * Why the upload conflicts with what the repositories' views hold, as `found` read them: a round it sends that another
 * person posted, or an outcome for a finding that is neither the sender's stored one nor one the upload raises; `""`
 * for none.
 */
function conflicts(upload: ReviewUpload, ids: Map<string, number>, theirs: Found[], mine: StoredFinding[]): string {
	if (theirs.length > 0)
		return `Posted by another person, so only they may replace it: ${theirs.map((r) => `#${r.number} ${r.id}`).join(", ")}.`;
	const known = new Set(mine.map(foundKey));
	// A finding this upload raises is the sender's too, since a round another person posted was refused above, so an
	// outcome may settle it in the same post, as arbitration refuting a passed run's finding does.
	for (const run of upload.runs)
		for (const r of run.rounds)
			for (const n of r.findings.keys())
				known.add(
					`${ids.get(run.repository)}\0${run.number}\0${findingId(roundId(r.harness, r.session, r.round), n + 1)}`,
				);
	const unknown = upload.outcomes.filter((o) => !known.has(outcomeKey(o, ids)));
	if (unknown.length > 0)
		return `Settles a finding the sender never posted: ${unknown.map((o) => `#${o.number} ${findingId(outcomeRound(o), o.finding)}`).join(", ")}.`;
	return "";
}

/** Keeps explicit outcomes and settles what a new session replaces, against the same log position as the append. */
function reconciled(
	upload: ReviewUpload,
	ids: Map<string, number>,
	mine: StoredFinding[],
	replaced: FindingKey[],
): FindingOutcome[] {
	const settled = new Set(mine.filter((f) => f.outcome !== "uncertain").map(foundKey));
	const explicit = new Set(upload.outcomes.map((o) => outcomeKey(o, ids)));
	const outcomes = upload.outcomes.filter((o) => o.outcome !== "superseded" || !settled.has(outcomeKey(o, ids)));
	for (const finding of replaced) {
		const key = outcomeKey(finding, ids);
		if (explicit.has(key)) continue;
		explicit.add(key);
		outcomes.push({ ...finding, outcome: "superseded", reason: "A new review session replaced this seat's round." });
	}
	return outcomes.length === upload.outcomes.length && outcomes.every((o, i) => o === upload.outcomes[i])
		? upload.outcomes
		: outcomes;
}

import {
	ALERT_SOURCE,
	type AlertEvent,
	type AlertSeverity,
	LINE_BREAKING,
	parseAlert,
} from "@kixel-ai/quest-core/core";
import { Access, holds } from "./access";
import { randomToken, sha256 } from "./crypto";
import * as fanout from "./fanout";
import * as raw from "./raw";
import { ALERT_VIEWS, asD1 } from "./store";

// Alert incidents: each hit an alert key or a built-in producer raises, and each change of an incident's status, is an
// entry of its repository's alerts log in the raw store, `log/alerts/<id>/`, appended before anything derives from it.
// The repository's object derives its incidents from that log, one per (namespace, source, fingerprint) while
// unresolved, and D1 derives only which repository holds each incident, for routing a link to it. Ingest runs in the
// Worker, deciding against the views as `raw.reading` holds them and appending only if no entry came between, so it
// needs no method of the object beyond its database.

/**
 * Who raised an incident: `ext` for a post with an alert key, which names its own source, or a built-in producer,
 * which no key writes as. Kept apart from the source, so neither can reach the other's incidents.
 */
export const NAMESPACES = ["ext", "ci", "nightly", "deploy", "worker", "settings"] as const;
export type Namespace = (typeof NAMESPACES)[number];

/** The statuses an incident takes: `linked` once tied to the work fixing it. */
export type Status = "open" | "linked" | "muted" | "resolved";

/** The log entry of a hit, whose body is the alert's JSON as sent. */
const HIT = "alert.hit";

/** The log entries of a change of an incident, each named by what it does. */
const CHANGES = ["alert.resolve", "alert.mute", "alert.reopen", "alert.link"] as const;
type ChangeKind = (typeof CHANGES)[number];

/** The most hits an incident keeps the details of, newest first. */
export const SAMPLES = 5;

/** The longest detail a kept hit holds, in UTF-16 code units; the log keeps it whole. */
export const SAMPLE_DETAIL = 4096;

/** The rate each key may post at: one a minute sustained, in bursts of up to 30. */
export const LIMIT = { interval: 60 * 1000, burst: 30 } as const;

/** What an alert key's secret begins with, so it is told apart from a `quest login` token at a glance. */
export const KEY_PREFIX = "kq_alert_";

/** What a hit's entry knows beyond the alert as sent. */
interface HitContext {
	/** The incident it counts toward. */
	alert: string;
	/** Whether it opens that incident, which no hit before it raised. */
	opened: boolean;
	namespace: Namespace;
	/** Its key's bound source, or its producer's. */
	source: string;
	/** The alert key that posted it; null for a built-in producer. */
	key: number | null;
}

/** What a change's entry knows: the incident, and the GitHub id of who changed it, null for a producer. */
interface ChangeContext {
	alert: string;
	by: number | null;
}

/** What a link ties an incident to: the PR fixing it, a PR adding a quest for it, the quest, or an inbox prompt. */
export interface Link {
	fixPr?: number;
	questPr?: number;
	quest?: string;
	prompt?: string;
}

/** A change of an incident's status. */
export type Change = { kind: "resolve" } | { kind: "mute" } | { kind: "reopen" } | { kind: "link"; link: Link };

/** An incident as its repository's object holds it. */
export interface Incident {
	id: string;
	namespace: Namespace;
	source: string;
	fingerprint: string;
	env: string;
	severity: AlertSeverity;
	title: string;
	url: string | null;
	status: Status;
	hitCount: number;
	firstSeenAt: number;
	lastSeenAt: number;
	statusAt: number;
	statusBy: number | null;
	link: Link;
}

const logName = (repositoryId: number) => `alerts/${repositoryId}`;

/** An SQL expression ranking severity `x`, least first. */
const rank = (x: string) => `(CASE ${x} WHEN 'critical' THEN 2 WHEN 'warning' THEN 1 ELSE 0 END)`;

/**
 * The statement that aborts its batch unless incident `alert` exists, of `namespace`, `source`, and `fingerprint` when
 * given, so an entry naming one that does not is refused rather than deriving nothing.
 */
function exists(
	env: Env,
	shadow: string,
	alert: string,
	of?: Pick<HitContext, "namespace" | "source">,
	fingerprint?: string,
) {
	// Inserting a NULL stream breaks its NOT NULL constraint, which aborts the batch.
	return env.DB.prepare(
		`INSERT INTO raw_cursors (stream, key) SELECT NULL, NULL WHERE NOT EXISTS (SELECT 1 FROM ${shadow}alerts
		WHERE id = ?1 AND (?2 IS NULL OR (namespace = ?2 AND source = ?3 AND fingerprint = ?4)))`,
	).bind(alert, of?.namespace ?? null, of?.source ?? null, fingerprint ?? null);
}

/** The first `limit` UTF-16 code units of `text`, never splitting a surrogate pair, and whether it was cut. */
export function cut(text: string, limit: number): { text: string; truncated: boolean } {
	if (text.length <= limit) return { text, truncated: false };
	const code = text.charCodeAt(limit - 1);
	const end = code >= 0xd800 && code <= 0xdbff ? limit - 1 : limit;
	return { text: text.slice(0, end), truncated: true };
}

/**
 * When the entry at `key` was appended, epoch ms, as its key's stamp says: the log's order, which the time a request
 * began need not follow. An entry not yet appended, as a refusal asks of, has only the time it was made.
 */
function stamped(entry: raw.Entry, key: string): number {
	const stamp = /\/(\d{16})\.json$/.exec(key)?.[1];
	return stamp === undefined ? entry.at : Number(stamp);
}

/** A hit's alert, as its entry's body holds it as sent. */
function hitEvent(entry: raw.Entry): AlertEvent {
	if (typeof entry.body !== "string") throw new Error("an alert hit's body is not the alert's text");
	return parseAlert(JSON.parse(entry.body));
}

/** A link as a change's body holds it, strictly. */
function linkOf(body: unknown): Link {
	if (typeof body !== "object" || body === null || Array.isArray(body)) throw new Error("a link is not an object");
	const link: Link = {};
	for (const [key, value] of Object.entries(body)) {
		if ((key === "fixPr" || key === "questPr") && Number.isSafeInteger(value) && (value as number) > 0)
			link[key] = value as number;
		else if ((key === "quest" || key === "prompt") && typeof value === "string" && value !== "" && value.length <= 500)
			link[key] = value;
		else throw new Error(`a link holds no ${key} of ${JSON.stringify(value)}`);
	}
	if (Object.keys(link).length === 0) throw new Error("a link names nothing");
	return link;
}

/** What a hit writes into the incidents of repository `repositoryId`: its incident, then its sample. */
function hitStatements(env: Env, shadow: string, repositoryId: number, entry: raw.Entry, key: string) {
	const context = entry.context as HitContext;
	const event = hitEvent(entry);
	const at = stamped(entry, key);
	const incident = context.opened
		? [
				env.DB.prepare(
					`INSERT INTO ${shadow}alerts (id, repository_id, namespace, source, fingerprint, env, severity, title, url,
						status, hit_count, first_seen_at, last_seen_at, status_at)
					VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 'open', 1, ?10, ?10, ?10)`,
				).bind(
					context.alert,
					repositoryId,
					context.namespace,
					context.source,
					event.fingerprint,
					event.env,
					event.severity,
					event.title,
					event.url ?? null,
					at,
				),
			]
		: [
				exists(env, shadow, context.alert, context, event.fingerprint),
				// A hit on a resolved incident reopens it at the hit's severity; otherwise severity only rises.
				env.DB.prepare(
					`UPDATE ${shadow}alerts SET hit_count = hit_count + 1, last_seen_at = ?2, env = ?3, title = ?4, url = ?5,
						severity = CASE WHEN status = 'resolved' OR ${rank("?6")} > ${rank("severity")} THEN ?6 ELSE severity END,
						status_at = CASE WHEN status = 'resolved' THEN ?2 ELSE status_at END,
						status_by = CASE WHEN status = 'resolved' THEN NULL ELSE status_by END,
						status = CASE WHEN status = 'resolved' THEN 'open' ELSE status END
					WHERE id = ?1`,
				).bind(context.alert, at, event.env, event.title, event.url ?? null, event.severity),
			];
	const detail = cut(event.detail, SAMPLE_DETAIL);
	return [
		...incident,
		env.DB.prepare(
			`INSERT INTO ${shadow}alert_samples (alert_id, key, at, occurred_at, env, severity, title, detail, truncated, url,
				metadata) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)`,
		).bind(
			context.alert,
			key,
			at,
			event.occurred_at ?? null,
			event.env,
			event.severity,
			event.title,
			detail.text,
			detail.truncated ? 1 : 0,
			event.url ?? null,
			event.metadata === undefined ? null : JSON.stringify(event.metadata),
		),
		env.DB.prepare(
			`DELETE FROM ${shadow}alert_samples WHERE alert_id = ?1 AND key NOT IN
			(SELECT key FROM ${shadow}alert_samples WHERE alert_id = ?1 ORDER BY key DESC LIMIT ${SAMPLES})`,
		).bind(context.alert),
	];
}

/** What a change writes into the incident it names, which must exist. */
function changeStatements(env: Env, shadow: string, entry: raw.Entry, key: string) {
	const { alert, by } = entry.context as ChangeContext;
	const at = stamped(entry, key);
	const status = (to: Status) =>
		env.DB.prepare(`UPDATE ${shadow}alerts SET status = ?2, status_at = ?3, status_by = ?4 WHERE id = ?1`).bind(
			alert,
			to,
			at,
			by,
		);
	const kind = entry.kind as ChangeKind;
	if (kind !== "alert.link" && entry.body !== null) throw new Error(`an ${kind} has a body`);
	switch (kind) {
		case "alert.resolve":
			return [exists(env, shadow, alert), status("resolved")];
		case "alert.mute":
			return [exists(env, shadow, alert), status("muted")];
		case "alert.reopen":
			return [exists(env, shadow, alert), status("open")];
		case "alert.link": {
			const link = linkOf(entry.body);
			// An open incident becomes linked; a muted or resolved one keeps its status.
			return [
				exists(env, shadow, alert),
				env.DB.prepare(
					`UPDATE ${shadow}alerts SET linked_fix_pr = coalesce(?2, linked_fix_pr),
						linked_quest_pr = coalesce(?3, linked_quest_pr), linked_quest = coalesce(?4, linked_quest),
						linked_prompt = coalesce(?5, linked_prompt),
						status_at = CASE WHEN status = 'open' THEN ?6 ELSE status_at END,
						status_by = CASE WHEN status = 'open' THEN ?7 ELSE status_by END,
						status = CASE WHEN status = 'open' THEN 'linked' ELSE status END
					WHERE id = ?1`,
				).bind(alert, link.fixPr ?? null, link.questPr ?? null, link.quest ?? null, link.prompt ?? null, at, by),
			];
		}
	}
}

/** The alerts log of repository `repositoryId`, as its object's incidents derive it. */
export function stream(env: Env, repositoryId: number): raw.Stream {
	return {
		name: logName(repositoryId),
		tables: ALERT_VIEWS.map((name) => ({ name, fresh: true as const })),
		others: [{ name: "alert_routes", fresh: true }],
		db: asD1(fanout.index(env, repositoryId)),
		async derive(env, entry, shadow, location) {
			// A refusal asks of an entry not yet appended, which the log's own prefix stands in for: it holds no stamp.
			const key = location?.key ?? `log/${logName(repositoryId)}/`;
			if (entry.kind === HIT) return { statements: hitStatements(env, shadow, repositoryId, entry, key) };
			if (CHANGES.includes(entry.kind as ChangeKind)) return { statements: changeStatements(env, shadow, entry, key) };
			throw new Error(`an alerts log holds no ${entry.kind}`);
		},
	};
}

/** The alerts log of repository `repositoryId`, as D1's `alert_routes` derives it: which repository holds each incident. */
export function routes(repositoryId: number): raw.Stream {
	return {
		name: logName(repositoryId),
		tables: [{ name: "alert_routes", where: { sql: "repository_id = ?", bind: [repositoryId] }, fresh: true }],
		others: ALERT_VIEWS.map((name) => ({ name, fresh: true as const })),
		async derive(env, entry, shadow) {
			if (entry.kind !== HIT) {
				if (!CHANGES.includes(entry.kind as ChangeKind)) throw new Error(`an alerts log holds no ${entry.kind}`);
				return { statements: [], unseen: true };
			}
			const { alert, opened } = entry.context as HitContext;
			if (!opened) return { statements: [], unseen: true };
			return {
				unseen: true,
				statements: [
					env.DB.prepare(`INSERT INTO ${shadow}alert_routes (alert_id, repository_id) VALUES (?, ?)`).bind(
						alert,
						repositoryId,
					),
				],
			};
		},
	};
}

/** The alphabet of an incident's id: lowercase, with no letter read as a digit. */
const ID_ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";

/** A new incident's id: 10 characters, 50 random bits, short enough for a link. */
function newId(): string {
	return [...crypto.getRandomValues(new Uint8Array(10))].map((byte) => ID_ALPHABET[byte & 31]).join("");
}

interface Row {
	id: string;
	namespace: Namespace;
	source: string;
	fingerprint: string;
	env: string;
	severity: AlertSeverity;
	title: string;
	url: string | null;
	status: Status;
	hit_count: number;
	first_seen_at: number;
	last_seen_at: number;
	status_at: number;
	status_by: number | null;
	linked_fix_pr: number | null;
	linked_quest_pr: number | null;
	linked_quest: string | null;
	linked_prompt: string | null;
}

function incidentOf(row: Row): Incident {
	const link: Link = {};
	if (row.linked_fix_pr !== null) link.fixPr = row.linked_fix_pr;
	if (row.linked_quest_pr !== null) link.questPr = row.linked_quest_pr;
	if (row.linked_quest !== null) link.quest = row.linked_quest;
	if (row.linked_prompt !== null) link.prompt = row.linked_prompt;
	return {
		id: row.id,
		namespace: row.namespace,
		source: row.source,
		fingerprint: row.fingerprint,
		env: row.env,
		severity: row.severity,
		title: row.title,
		url: row.url,
		status: row.status,
		hitCount: row.hit_count,
		firstSeenAt: row.first_seen_at,
		lastSeenAt: row.last_seen_at,
		statusAt: row.status_at,
		statusBy: row.status_by,
		link,
	};
}

/** An appended entry a replay skipped, which never counts. */
class Skipped extends Error {}

/**
 * Derives the entry at `key`, `entry`, into the incidents of repository `repositoryId`, and into D1's routes when it
 * opens one, which only an opening hit writes; it throws {@link Skipped} when either skipped it, so whoever appended it
 * never answers as though it counted.
 */
async function derived(env: Env, repositoryId: number, key: string, entry: raw.Entry): Promise<void> {
	const opened = entry.kind === HIT && (entry.context as HitContext).opened;
	for (const view of opened ? [stream(env, repositoryId), routes(repositoryId)] : [stream(env, repositoryId)]) {
		await raw.replay(env, view);
		const lost = await (view.db ?? env.DB)
			.prepare("SELECT error FROM raw_skipped WHERE stream = ? AND key = ?")
			.bind(view.name, key)
			.first<{ error: string }>();
		if (lost !== null) throw new Skipped(`${key} does not derive, as raw_skipped says: ${lost.error}`);
	}
}

/**
 * Appends the entry `decide` makes from the incident it reads, once the incidents hold the whole log and only if no
 * entry came between, and returns its key; when `decide` returns null, the row it read, appending nothing. It throws,
 * appending nothing, for an entry either view would refuse as they stand when it read them; one refused because another
 * request appended since, as when it opened the same incident first, is decided again.
 */
async function decided(
	env: Env,
	repositoryId: number,
	read: { sql: string; bind: unknown[] },
	decide: (row: Row | null) => raw.Entry | null,
): Promise<{ entry: raw.Entry; key: string } | { row: Row | null }> {
	const incidents = stream(env, repositoryId);
	const db = incidents.db as raw.Database;
	next: for (;;) {
		const { key: at } = await raw.replay(env, incidents);
		const found = await raw.reading<Row>(env, incidents, at, [db.prepare(read.sql).bind(...read.bind)]);
		if (found === null) continue;
		const row = found[0]?.[0] ?? null;
		const entry = decide(row);
		if (entry === null) return { row };
		for (const view of [incidents, routes(repositoryId)]) {
			const refused = await raw.refusal(env, view, entry);
			if (refused === null) continue;
			if ((await raw.reading(env, incidents, at, [])) === null) continue next;
			throw new Error(`an ${entry.kind} that does not derive: ${refused}`);
		}
		const key = await raw.append(env, incidents, entry, at);
		if (key === null) continue;
		return { entry, key };
	}
}

/** Incident `id` of repository `repositoryId`, as its views hold the whole log; null when it has none such. */
export async function incident(env: Env, repositoryId: number, id: string): Promise<Incident | null> {
	const incidents = stream(env, repositoryId);
	await raw.replay(env, incidents);
	const row = await (incidents.db as raw.Database).prepare("SELECT * FROM alerts WHERE id = ?").bind(id).first<Row>();
	return row === null ? null : incidentOf(row);
}

/** A hit to raise: who raised it, and the alert's JSON as sent, which {@link parseAlert} takes. */
export interface Raise {
	namespace: Namespace;
	/** The source it counts under: a key's bound source, or a producer's. */
	source: string;
	/** The alert key that posted it; null for a built-in producer. */
	key: number | null;
	text: string;
}

/** A hit raised: its incident's id, whether it opened it, and the incident with it, or null when not yet derived. */
export interface Raised {
	id: string;
	opened: boolean;
	incident: Incident | null;
}

/**
 * Raises a hit of an alert in repository `repositoryId`: it counts toward the incident of its namespace, source, and
 * fingerprint that is unresolved, or else reopens the last resolved one, or else opens a new one. The hit and its
 * incident's id are kept in the log before it returns. It throws for an alert {@link parseAlert} refuses, or whose
 * own source is not the one it counts under.
 */
export async function raise(env: Env, repositoryId: number, hit: Raise, now: number): Promise<Raised> {
	if (!NAMESPACES.includes(hit.namespace)) throw new Error(`no namespace ${hit.namespace}`);
	if (!ALERT_SOURCE.test(hit.source))
		throw new Error(`source ${JSON.stringify(hit.source)} does not match ${ALERT_SOURCE}`);
	const event = parseAlert(JSON.parse(hit.text));
	if (event.source !== undefined && event.source !== hit.source)
		throw new Error(`the alert names source ${event.source}, not ${hit.source}`);
	let id = "";
	let opened = false;
	const appended = await decided(
		env,
		repositoryId,
		{
			// The unresolved incident first, of which there is at most one, then the one last seen.
			sql: `SELECT * FROM alerts WHERE namespace = ? AND source = ? AND fingerprint = ?
				ORDER BY status = 'resolved', last_seen_at DESC LIMIT 1`,
			bind: [hit.namespace, hit.source, event.fingerprint],
		},
		(row) => {
			id = row?.id ?? newId();
			opened = row === null;
			const context: HitContext = { alert: id, opened, namespace: hit.namespace, source: hit.source, key: hit.key };
			return { kind: HIT, at: now, context, body: hit.text };
		},
	);
	if (!("key" in appended)) throw new Error("a hit decided to append nothing");
	// Kept in the log, the hit counts whatever happens next: a failure to derive it now, which the next replay or the
	// sweep retries, answers without its count rather than failing, so the sender never posts it again.
	try {
		await derived(env, repositoryId, appended.key, appended.entry);
		const row = await (stream(env, repositoryId).db as raw.Database)
			.prepare("SELECT * FROM alerts WHERE id = ?")
			.bind(id)
			.first<Row>();
		if (row === null) throw new Error(`incident ${id} is not in its views after its hit derived`);
		return { id, opened, incident: incidentOf(row) };
	} catch (err) {
		if (err instanceof Skipped) throw err;
		console.error(`${appended.key}, a hit of incident ${id}, is kept but did not derive yet:`, err);
		return { id, opened, incident: null };
	}
}

/** Whether `change` leaves an incident in `status` as it is, so changing it appends nothing. */
function unchanged(change: Change, status: Status): boolean {
	if (change.kind === "resolve") return status === "resolved";
	if (change.kind === "mute") return status === "muted";
	if (change.kind === "reopen") return status === "open" || status === "linked";
	return false;
}

/**
 * Changes incident `id` of repository `repositoryId`, for `by`, a person's GitHub id or null for a producer, and keeps
 * the change in the log first; null when the repository holds no such incident. A change to the status it already has
 * appends nothing.
 */
export async function change(
	env: Env,
	repositoryId: number,
	id: string,
	to: Change,
	by: number | null,
	now: number,
): Promise<Incident | null> {
	if (to.kind === "link") linkOf(to.link);
	const outcome = await decided(env, repositoryId, { sql: "SELECT * FROM alerts WHERE id = ?", bind: [id] }, (row) => {
		if (row === null || unchanged(to, row.status)) return null;
		const context: ChangeContext = { alert: id, by };
		return { kind: `alert.${to.kind}`, at: now, context, body: to.kind === "link" ? to.link : null };
	});
	if ("row" in outcome) return outcome.row === null ? null : incidentOf(outcome.row);
	await derived(env, repositoryId, outcome.key, outcome.entry);
	return incident(env, repositoryId, id);
}

/** Every repository with an alerts log. */
export async function logged(env: Env): Promise<number[]> {
	return (await raw.streams(env, "alerts/")).map((name) => {
		const id = Number(name.slice("alerts/".length));
		if (!Number.isSafeInteger(id) || id <= 0 || name !== logName(id))
			throw new Error(`invalid alerts log stream: ${name}`);
		return id;
	});
}

/** Derives every entry of each alerts log into both its views, for one whose deriving failed after it was kept. */
export async function sweep(env: Env): Promise<void> {
	for (const id of await logged(env)) {
		await raw.replay(env, stream(env, id));
		await raw.replay(env, routes(id));
	}
}

/** Derives both views of repository `repositoryId`'s alerts log again from the whole log, as `raw.rebuild` does. */
export async function rebuild(env: Env, repositoryId: number): Promise<{ entries: number; skipped: number }> {
	const incidents = await raw.rebuild(env, stream(env, repositoryId));
	const routed = await raw.rebuild(env, routes(repositoryId));
	return { entries: incidents.entries, skipped: incidents.skipped + routed.skipped };
}

/** An alert key, bound to one repository and source, as its repository's maintainers see it. */
export interface Key {
	id: number;
	repositoryId: number;
	repository: string;
	source: string;
	label: string;
	createdBy: string | null;
	createdAt: number;
	revokedAt: number | null;
	lastUsedAt: number | null;
	/** Its repository is now installed under another account than the one it was minted under, so it posts nothing. */
	moved: boolean;
}

/** The longest label a key takes. */
const LABEL_LIMIT = 100;

/** The alert keys of every repository `person` maintains, live ones first, newest first. */
export async function keys(env: Env, person: number): Promise<Key[]> {
	const { results } = await env.DB.prepare(
		`SELECT k.id, k.repository_id, r.owner || '/' || r.name AS repository, k.source, k.label, p.login AS created_by,
			k.created_at, k.revoked_at, k.last_used_at,
			NOT EXISTS (SELECT 1 FROM installations i WHERE i.id = r.installation_id AND i.account_id = k.account_id) AS moved
		FROM alert_keys k JOIN repositories r ON r.id = k.repository_id LEFT JOIN people p ON p.github_id = k.created_by
		WHERE ${holds(Access.maintain)}
		ORDER BY k.revoked_at IS NOT NULL, k.id DESC`,
	)
		.bind(person)
		.all<{
			id: number;
			repository_id: number;
			repository: string;
			source: string;
			label: string;
			created_by: string | null;
			created_at: number;
			revoked_at: number | null;
			last_used_at: number | null;
			moved: number;
		}>();
	return results.map((row) => ({
		id: row.id,
		repositoryId: row.repository_id,
		repository: row.repository,
		source: row.source,
		label: row.label,
		createdBy: row.created_by,
		createdAt: row.created_at,
		revokedAt: row.revoked_at,
		lastUsedAt: row.last_used_at,
		moved: row.moved === 1,
	}));
}

/**
 * Mints a key that posts alerts to repository `repositoryId` as `source`, for `person`, who must maintain it, and
 * returns its secret, which is shown only now: only its hash is kept. An error says why it minted none.
 */
export async function mint(
	env: Env,
	person: number,
	asked: { repositoryId: number; source: string; label: string },
	now: number,
): Promise<{ id: number; secret: string } | { error: string }> {
	if (!ALERT_SOURCE.test(asked.source))
		return {
			error: "A source is lowercase letters, digits, and . _ : / -, at most 64, starting with a letter or digit.",
		};
	const label = asked.label.trim();
	if (label === "" || label.length > LABEL_LIMIT || LINE_BREAKING.test(label))
		return { error: `A label is one line of at most ${LABEL_LIMIT} characters.` };
	const secret = `${KEY_PREFIX}${randomToken()}`;
	const minted = await env.DB.prepare(
		`INSERT INTO alert_keys (token_hash, repository_id, account_id, source, label, created_by, created_at)
		SELECT ?3, r.id, i.account_id, ?4, ?5, ?1, ?6 FROM repositories r JOIN installations i ON i.id = r.installation_id
		WHERE r.id = ?2 AND ${holds(Access.maintain)}
		RETURNING id`,
	)
		.bind(person, asked.repositoryId, await sha256(secret), asked.source, label, now)
		.first<{ id: number }>();
	if (minted === null) return { error: "You don't maintain that repository." };
	return { id: minted.id, secret };
}

/** Revokes key `id` for `person`, who must maintain its repository; whether it was live and now is not. */
export async function revoke(env: Env, person: number, id: number, now: number): Promise<boolean> {
	const revoked = await env.DB.prepare(
		`UPDATE alert_keys SET revoked_at = ?3 WHERE id = ?2 AND revoked_at IS NULL
		AND EXISTS (SELECT 1 FROM repositories r WHERE r.id = alert_keys.repository_id AND ${holds(Access.maintain)})`,
	)
		.bind(person, id, now)
		.run();
	return revoked.meta.changes === 1;
}

/** A live key, as a post with it is authorized for. */
interface Bound {
	id: number;
	repositoryId: number;
	source: string;
}

/** Whether a post with a key may go on, and why not. */
type Authorized =
	| { status: 200; key: Bound }
	| { status: 401; error: string }
	| { status: 404; error: string }
	| { status: 429; error: string; retryAfter: number };

/**
 * The live key `authorization` bears, charged one post against its rate, a generic cell rate: each post moves the key's
 * theoretical arrival time on by {@link LIMIT}'s interval from now or where it stood, and one that would move it more
 * than a burst ahead of now is refused, moving nothing.
 */
async function authorize(env: Env, authorization: string | undefined, now: number): Promise<Authorized> {
	const secret = /^Bearer (kq_alert_[A-Za-z0-9_-]+)$/.exec(authorization ?? "")?.[1];
	if (secret === undefined) return { status: 401, error: "Not an alert key." };
	const hash = await sha256(secret);
	const { interval, burst } = LIMIT;
	const next = `max(coalesce(limit_at, 0), ?1) + ${interval}`;
	// A repository moved to another account, whose maintainers never minted the key, takes none of its posts.
	const indexed = `EXISTS (SELECT 1 FROM repositories r JOIN installations i ON i.id = r.installation_id
		WHERE r.id = alert_keys.repository_id AND i.account_id = alert_keys.account_id)`;
	const [charged, held] = await env.DB.batch<{
		id: number;
		repository_id: number;
		source: string;
		limit_at: number | null;
		indexed: number;
	}>([
		env.DB.prepare(
			`UPDATE alert_keys SET limit_at = ${next}, last_used_at = ?1
			WHERE token_hash = ?2 AND revoked_at IS NULL AND ${indexed} AND ${next} - ?1 <= ${burst * interval}
			RETURNING id, repository_id, source`,
		).bind(now, hash),
		env.DB.prepare(
			`SELECT limit_at, ${indexed} AS indexed FROM alert_keys WHERE token_hash = ? AND revoked_at IS NULL`,
		).bind(hash),
	]);
	const key = charged?.results[0];
	if (key !== undefined)
		return { status: 200, key: { id: key.id, repositoryId: key.repository_id, source: key.source } };
	const live = held?.results[0];
	if (live === undefined) return { status: 401, error: "Not a live alert key." };
	if (live.indexed !== 1)
		return { status: 404, error: "The key's repository is not indexed here under the account that minted it." };
	const wait = Math.max(live.limit_at ?? 0, now) + interval - now - burst * interval;
	return {
		status: 429,
		error: `Over ${burst} alerts in a burst or one a minute: wait, then post again.`,
		retryAfter: Math.max(1, Math.ceil(wait / 1000)),
	};
}

/** What became of a post to `POST /alerts`. */
export type Outcome =
	| ({ status: 200 } & Raised)
	| { status: 400 | 401 | 404; error: string }
	| { status: 429; error: string; retryAfter: number };

/**
 * Takes a post of one alert, `body` as sent, with the key `authorization` bears: a hit of its repository's incident of
 * the key's source and the alert's fingerprint, as {@link raise} counts it.
 */
export async function post(
	env: Env,
	authorization: string | undefined,
	body: ArrayBuffer,
	now: number,
): Promise<Outcome> {
	const authorized = await authorize(env, authorization, now);
	if (authorized.status !== 200) return authorized;
	const { key } = authorized;
	let text: string;
	let event: AlertEvent;
	try {
		text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(body);
	} catch {
		return { status: 400, error: "Not UTF-8." };
	}
	try {
		event = parseAlert(JSON.parse(text));
	} catch (err) {
		return { status: 400, error: err instanceof SyntaxError ? "Not JSON." : (err as Error).message };
	}
	if (event.source !== undefined && event.source !== key.source)
		return { status: 400, error: `The key is bound to source ${key.source}, not ${event.source}.` };
	const raised = await raise(env, key.repositoryId, { namespace: "ext", source: key.source, key: key.id, text }, now);
	return { status: 200, ...raised };
}

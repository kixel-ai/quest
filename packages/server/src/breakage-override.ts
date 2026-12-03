import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { FINDERS, SEVERITIES } from "@kixel-ai/quest-core/core";
import { type Connection, insert, rows } from "./clickhouse";
import { DATABASE } from "./migrate";

type Key = {
	repository_id: number;
	incident: string;
	culprit: number;
	fix_repository_id: number;
	fix: number;
	original_repository: string;
};

function key(repository: number, incident: string, culprit = 0, fixRepository = 0, fix = 0, original = ""): Key {
	return {
		repository_id: repository,
		incident,
		culprit,
		fix_repository_id: fixRepository,
		fix,
		original_repository: original,
	};
}

function fields(value: unknown, allowed: string[], name: string): Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value))
		throw new Error(`${name} must be an object`);
	for (const field of Object.keys(value))
		if (!allowed.includes(field)) throw new Error(`unknown ${name} field ${field}`);
	return value as Record<string, unknown>;
}

function positive(value: unknown, name: string, max = Number.MAX_SAFE_INTEGER): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > max)
		throw new Error(`${name} must be a positive integer up to ${max}`);
	return value;
}

function optionalText(value: unknown, name: string): string | null {
	if (value === null) return null;
	if (typeof value !== "string" || value === "" || /[\r\n]/.test(value)) throw new Error(`${name} must be one line`);
	return value;
}

function pull(value: unknown, name: string) {
	const { repository, number } = fields(value, ["repository", "number"], name);
	return { repository: positive(repository, `${name} repository ID`), number: positive(number, name, 0xffffffff) };
}

function target(value: unknown): Key {
	const { repository, incident, culprit, fix, line } = fields(
		value,
		["repository", "incident", "culprit", "fix", "line"],
		"target",
	);
	if (line !== undefined) {
		if (repository !== undefined || incident !== undefined || culprit !== undefined)
			throw new Error("a signed attribution target takes only its fix and original line");
		const original = fields(line, ["repository", "culprit", "incident"], "original line");
		const name = optionalText(original.repository, "original repository")?.toLowerCase();
		if (!name || !/^[\w.-]+\/[\w.-]+$/.test(name)) throw new Error("original repository must be owner/name");
		const owner = pull(fix, "signed fix");
		return key(
			0,
			original.incident === undefined ? "" : (optionalText(original.incident, "original incident") ?? ""),
			positive(original.culprit, "original culprit", 0xffffffff),
			owner.repository,
			owner.number,
			name,
		);
	}
	const id = positive(repository, "target repository ID");
	if (incident !== undefined) {
		const name = optionalText(incident, "target incident");
		if (name === null || culprit !== undefined || fix !== undefined)
			throw new Error("an incident target takes only its repository and incident");
		return key(id, name);
	}
	const owner = pull(fix, "target fix");
	return key(id, "", positive(culprit, "target culprit", 0xffffffff), owner.repository, owner.number);
}

interface Reported extends Record<string, unknown> {
	repository: string;
	repository_id: number;
	incident: string;
	culprit: number;
	fix_repository: string;
	fix_repository_id: number;
	fix: number;
	found: string | null;
	reviewer: string | null;
	severity: string | null;
}

async function recordedName(db: Connection, id: number, number: number) {
	const [name] = await rows<{ repository: string }>(
		db,
		`SELECT coalesce((
			SELECT CAST(p.repository AS Nullable(String)) FROM pulls AS p FINAL
			INNER JOIN v_breakage_name_intervals AS n ON n.repository = p.repository
			WHERE p.number = {number:UInt32} AND n.repository_id = {id:UInt64} AND n.starts_at <= p.updated_at
				AND (n.renamed_at IS NULL OR p.updated_at < n.renamed_at) AND (n.reused_at = 0 OR p.updated_at < n.reused_at)
			ORDER BY p.updated_at DESC, p.repository LIMIT 1
		), repository) AS repository
		FROM v_breakage_repository_names WHERE repository_id = {id:UInt64}`,
		{ param_id: String(id), param_number: String(number) },
	);
	return name?.repository;
}

async function replacement(db: Connection, value: unknown, reported: Reported) {
	const patch = fields(
		value,
		["repository", "incident", "culprit", "fix", "found", "reviewer", "severity"],
		"replacement",
	);
	const repository =
		patch.repository === undefined ? reported.repository_id : positive(patch.repository, "repository ID");
	const incident =
		patch.incident === undefined ? reported.incident : (optionalText(patch.incident, "incident") ?? "");
	const culprit =
		patch.culprit === undefined
			? reported.culprit
			: patch.culprit === null
				? 0
				: positive(patch.culprit, "culprit", 0xffffffff);
	const fix =
		patch.fix === undefined
			? { repository: reported.fix_repository_id, number: reported.fix }
			: patch.fix === null
				? { repository: 0, number: 0 }
				: pull(patch.fix, "fix");
	if (!incident && (!culprit || !fix.number))
		throw new Error("a replacement without an incident needs a culprit and fix");
	const sameCulprit = repository === reported.repository_id && culprit === reported.culprit;
	const sameFix = fix.repository === reported.fix_repository_id && fix.number === reported.fix;
	const [repositoryName, fixName] = await Promise.all([
		sameCulprit || repository === 0 ? reported.repository : recordedName(db, repository, culprit),
		sameFix || fix.repository === 0
			? fix.number
				? reported.fix_repository
				: ""
			: recordedName(db, fix.repository, fix.number),
	]);
	if (!repositoryName || (fix.number && !fixName))
		throw new Error("a replacement repository ID has no archive or signed delivery evidence");
	const sameRepository = repository && fix.repository ? repository === fix.repository : repositoryName === fixName;
	if (fix.number && fix.number === culprit && sameRepository)
		throw new Error("a replacement fix needs a different culprit PR");

	const found = patch.found === undefined ? reported.found : optionalText(patch.found, "found");
	if (found !== null && !FINDERS.some((finder) => finder === found)) throw new Error(`unknown finder ${found}`);
	const reviewer =
		patch.reviewer === undefined
			? found === "reviewer"
				? reported.reviewer
				: null
			: optionalText(patch.reviewer, "reviewer");
	if (reviewer !== null && found !== "reviewer") throw new Error("reviewer requires found to be reviewer");
	const severity = patch.severity === undefined ? reported.severity : optionalText(patch.severity, "severity");
	if (severity !== null && !SEVERITIES.some((level) => level === severity))
		throw new Error(`unknown severity ${severity}`);
	return {
		repository: repositoryName,
		repository_id: repository,
		incident,
		culprit,
		fix_repository: fixName ?? "",
		fix_repository_id: fix.repository,
		fix: fix.number,
		found,
		reviewer,
		severity,
		at: reported.at,
		culprit_merged: sameCulprit ? reported.culprit_merged : null,
		culprit_tier: sameCulprit ? reported.culprit_tier : null,
		culprit_size: sameCulprit ? reported.culprit_size : null,
		culprit_writers: sameCulprit ? reported.culprit_writers : [],
		culprit_reviewers: sameCulprit ? reported.culprit_reviewers : [],
		replaces_repository: sameFix ? reported.replaces_repository : null,
		replaces: sameFix ? reported.replaces : null,
	};
}

const unquoted = "SETTINGS output_format_json_quote_64bit_integers = 0";
const sourceKey =
	"({repository_id:UInt64}, {incident:String}, {culprit:UInt32}, {fix_repository_id:UInt64}, {fix:UInt32}, {original_repository:String})";

/** Append a server-local correction or removal. Re-running the same input file keeps its first decision. */
export async function override(db: Connection, input: string): Promise<void> {
	const request = createHash("sha256").update(input).digest("hex");
	const decision = fields(JSON.parse(input), ["target", "replacement", "reason"], "decision");
	if (decision.reason !== undefined) optionalText(decision.reason, "reason");
	const source = target(decision.target);
	const had = await rows(db, "SELECT 1 FROM breakage_overrides WHERE request = {request:String} LIMIT 1", {
		param_request: request,
	});
	if (had.length !== 0) return;

	const params = Object.fromEntries(
		Object.entries(source).map(([field, value]) => [`param_${field}`, String(value)]),
	);
	const [previous] = await rows<Reported & { covered_pair: Key; removed: boolean }>(
		db,
		`SELECT * FROM v_latest_breakage_overrides WHERE source = ${sourceKey} ${unquoted}`,
		params,
	);
	let reported: Reported;
	let coveredPair = previous?.covered_pair ?? key(0, "");
	if (previous && !previous.removed) {
		reported = previous;
	} else {
		if (
			!source.original_repository &&
			!(
				await rows(
					db,
					`SELECT 1 FROM v_identified_breakage_reports WHERE has(keys, (${sourceKey}, false)) LIMIT 1`,
					params,
				)
			).length
		)
			throw new Error("target has no report with that identity");
		const candidates = await rows<Reported>(
			db,
			source.original_repository
				? `SELECT * FROM v_identified_breakage_reports WHERE has(keys, (${sourceKey}, false))
					ORDER BY evidence_at DESC, ingested_at DESC LIMIT 1 ${unquoted}`
				: `SELECT * FROM v_reported_breakages WHERE repository_id = {repository_id:UInt64}
					AND if({incident:String} != '', incident = {incident:String},
						(culprit, fix_repository_id, fix) = ({culprit:UInt32}, {fix_repository_id:UInt64}, {fix:UInt32}))
					LIMIT 2 ${unquoted}`,
			params,
		);
		if (candidates.length !== 1)
			throw new Error(`target must resolve to one reported breakage, found ${candidates.length}`);
		reported = candidates[0]!;
		if (source.incident && source.repository_id && reported.culprit && reported.fix_repository_id && reported.fix) {
			const [first] = await rows<{ incident: string }>(
				db,
				`SELECT incident FROM v_reported_breakages WHERE repository = {name:String} AND repository_id = {id:UInt64}
					AND incident != '' AND (culprit, fix_repository, fix_repository_id, fix) =
						({culprit:UInt32}, {fixName:String}, {fixId:UInt64}, {fix:UInt32})
					ORDER BY incident LIMIT 1`,
				{
					param_name: reported.repository,
					param_id: String(source.repository_id),
					param_culprit: String(reported.culprit),
					param_fixName: reported.fix_repository,
					param_fixId: String(reported.fix_repository_id),
					param_fix: String(reported.fix),
				},
			);
			if (first?.incident === source.incident)
				coveredPair = key(source.repository_id, "", reported.culprit, reported.fix_repository_id, reported.fix);
		}
	}
	const removed = decision.replacement === null;
	const next = removed ? null : await replacement(db, decision.replacement, reported);
	const destination =
		next === null
			? source
			: next.repository_id === 0
				? key(0, next.incident, next.culprit, next.fix_repository_id, next.fix, next.repository)
				: next.incident
					? key(next.repository_id, next.incident)
					: key(next.repository_id, "", next.culprit, next.fix_repository_id, next.fix);
	await insert(db, "breakage_overrides", [
		{
			request,
			source,
			destination,
			covered_pair: coveredPair,
			removed,
			reason: decision.reason ?? null,
			...next,
		},
	]);
}

if (import.meta.main) {
	const args = process.argv.slice(2);
	const usage =
		"Usage: bun run breakage-override <decision.json>\nUse the visibility server's CLICKHOUSE_URL, CLICKHOUSE_USER and CLICKHOUSE_PASSWORD.";
	if (args.length === 1 && args[0] === "--help") console.log(usage);
	else {
		if (args.length !== 1) throw new Error(usage);
		const db = {
			url: process.env.CLICKHOUSE_URL || "http://127.0.0.1:8123",
			user: process.env.CLICKHOUSE_USER || "default",
			password: process.env.CLICKHOUSE_PASSWORD ?? "",
			database: DATABASE,
		};
		await override(db, readFileSync(args[0]!, "utf8"));
	}
}

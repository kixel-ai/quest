import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { FINDERS, SEVERITIES } from "@kixel-ai/quest-core/core";
import { type Connection, insert, rows } from "./clickhouse";
import { DATABASE } from "./migrate";

type Key = [repository: number, incident: string, culprit: number, fixRepository: number, fix: number];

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
	const { repository, incident, culprit, fix } = fields(
		value,
		["repository", "incident", "culprit", "fix"],
		"target",
	);
	const id = positive(repository, "target repository ID");
	if (incident !== undefined) {
		const name = optionalText(incident, "target incident");
		if (name === null || culprit !== undefined || fix !== undefined)
			throw new Error("an incident target takes only its repository and incident");
		return [id, name, 0, 0, 0];
	}
	const owner = pull(fix, "target fix");
	return [id, "", positive(culprit, "target culprit", 0xffffffff), owner.repository, owner.number];
}

interface Reported extends Record<string, unknown> {
	repository_id: number;
	incident: string;
	culprit: number;
	fix_repository_id: number;
	fix: number;
	found: string | null;
	reviewer: string | null;
	severity: string | null;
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
	if (fix.number && (!fix.repository || !culprit || (fix.repository === repository && fix.number === culprit)))
		throw new Error("a replacement fix needs a repository ID and a different culprit PR");
	const known = new Set(
		(
			await rows<{ repository_id: string }>(
				db,
				"SELECT repository_id FROM v_breakage_repository_names WHERE repository_id IN ({repository:UInt64}, {fix:UInt64})",
				{ param_repository: String(repository), param_fix: String(fix.repository) },
			)
		).map((row) => Number(row.repository_id)),
	);
	if (!known.has(repository) || (fix.number && !known.has(fix.repository)))
		throw new Error("a replacement repository ID has no archive or signed delivery evidence");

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
	const sameCulprit = repository === reported.repository_id && culprit === reported.culprit;
	const sameFix = fix.repository === reported.fix_repository_id && fix.number === reported.fix;
	return {
		repository_id: repository,
		incident,
		culprit,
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

	const [repository, incident, culprit, fixRepository, fix] = source;
	const candidates = await rows<Reported>(
		db,
		`SELECT * FROM v_reported_breakages
		WHERE repository_id = {repository:UInt64} AND incident = {incident:String}
		AND (incident != '' OR (culprit, fix_repository_id, fix) = ({culprit:UInt32}, {fixRepository:UInt64}, {fix:UInt32}))
		LIMIT 2 SETTINGS output_format_json_quote_64bit_integers = 0`,
		{
			param_repository: String(repository),
			param_incident: incident,
			param_culprit: String(culprit),
			param_fixRepository: String(fixRepository),
			param_fix: String(fix),
		},
	);
	if (candidates.length !== 1)
		throw new Error(`target must resolve to one reported breakage, found ${candidates.length}`);
	const removed = decision.replacement === null;
	const next = removed ? {} : await replacement(db, decision.replacement, candidates[0]!);
	await insert(db, "breakage_overrides", [
		{
			request,
			source: { repository_id: repository, incident, culprit, fix_repository_id: fixRepository, fix },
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

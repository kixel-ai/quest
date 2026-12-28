// Row builders for the schema's tables, each filling what a test leaves out.

import { type Connection, insert } from "../src/shared/clickhouse";
import { type QuestState, storeTree } from "../src/shared/tree";

const sha = (n: number | string): string => String(n).padStart(40, "0");

const iso = (ms: number): string => new Date(ms).toISOString();
/** An ISO instant as ClickHouse prints it. */
export const stored = (at: string): string => at.replace("T", " ").replace("Z", "");

export const DAY = 24 * 60 * 60 * 1000;

/** `row` with the repository ID its writer carries, {@link repositoryId} of its name unless the test names one. */
const identified = (row: Record<string, unknown>): Record<string, unknown> => ({
	repository_id: repositoryId(String(row.repository)),
	...row,
});

export function session(fields: Record<string, unknown>): Record<string, unknown> {
	// One clock read, so `end - start` is exactly the minute tests expect. When a
	// test supplies a start, keep the default end tied to that same session.
	const start = fields.start === undefined ? Date.now() - DAY : Date.parse(String(fields.start));
	return identified({
		harness: "claude",
		session: "s",
		parent: null,
		repository: "kixel-ai/quest",
		branch: null,
		quest: null,
		pulls: [],
		role: "implementing",
		size: "M",
		model: "claude-opus-5-5",
		effort: "high",
		arm: null,
		cohort: null,
		models: [],
		input_tokens: 0,
		cache_write_tokens: 0,
		cache_read_tokens: 0,
		output_tokens: 0,
		cost: 0,
		complete: true,
		start: iso(start),
		end: iso(start + 60_000),
		waits: [],
		host: "workstation",
		raw: "{}",
		...fields,
	});
}

export function snapshot(
	repository: string,
	commit: number,
	pushedAt: number,
	quests: Record<string, unknown>[],
): { tree: Record<string, unknown>; quests: Record<string, unknown>[] } {
	const repository_id = repositoryId(repository);
	return {
		tree: { repository, repository_id, commit: sha(commit), pushed_at: iso(pushedAt), quests: quests.length },
		quests: quests.map((quest) => ({
			repository,
			repository_id,
			commit: sha(commit),
			pushed_at: iso(pushedAt),
			milestone: "m0",
			title: "A quest",
			size: "M",
			kind: "quest",
			state: "ready",
			state_after_schedule: quest.state === "claimed" ? "ready" : (quest.state ?? "ready"),
			requires: [],
			waits: [],
			claimed: false,
			claim_url: null,
			...quest,
		})),
	};
}

/** Store each snapshot in turn, as the server does a main push. */
export async function storeSnapshots(db: Connection, ...snapshots: ReturnType<typeof snapshot>[]): Promise<void> {
	for (const { tree, quests } of snapshots)
		await storeTree(
			db,
			{ id: Number(tree.repository_id), name: String(tree.repository) },
			String(tree.commit),
			String(tree.pushed_at),
			quests.map((quest) => ({ scheduled_until: null, wait_items: [], ...quest }) as unknown as QuestState),
		);
}

export function pull(fields: Record<string, unknown>): Record<string, unknown> {
	return identified({
		repository: "kixel-ai/quest",
		number: 1,
		title: "A PR",
		state: "open",
		draft: false,
		head_ref: "quest/m0/a",
		head_sha: sha(1),
		base: "main",
		default_branch: "main",
		author: "kixelated",
		quest: null,
		size: null,
		waits: [],
		body: "",
		opened_at: iso(Date.now() - 2 * DAY),
		merged_at: null,
		closed_at: null,
		updated_at: iso(Date.now() - DAY),
		...fields,
	});
}

export function breakage(fields: Record<string, unknown>): Record<string, unknown> {
	return {
		repository: "kixel-ai/quest",
		culprit: 1,
		culprit_merged: null,
		culprit_tier: null,
		culprit_size: null,
		culprit_writers: [],
		culprit_reviewers: [],
		fix_repository: "kixel-ai/quest",
		fix: 2,
		incident: "",
		found: null,
		reviewer: null,
		severity: null,
		replaces_repository: null,
		replaces: null,
		at: iso(Date.now() - DAY),
		...fields,
	};
}

export function round(fields: Record<string, unknown>): Record<string, unknown> {
	return identified({
		repository: "kixel-ai/quest",
		number: 1,
		head: sha(1),
		run: "",
		harness: "codex",
		session: "r",
		round: 1,
		model: "gpt",
		effort: "high",
		seat: "pick",
		score: 8,
		rationale: "fine",
		findings: 0,
		notes: 0,
		...fields,
	});
}

export function finding(fields: Record<string, unknown>): Record<string, unknown> {
	return {
		repository: "kixel-ai/quest",
		number: 1,
		harness: "codex",
		session: "r",
		round: 1,
		note: false,
		finding: 1,
		path: "src/a.ts",
		line_start: 1,
		line_end: null,
		severity: "medium",
		title: "A finding",
		body: null,
		push_verified: true,
		...fields,
	};
}

export function reviewRun(fields: Record<string, unknown>): Record<string, unknown> {
	return identified({
		repository: "kixel-ai/quest",
		number: 1,
		head: sha(1),
		run: "",
		base_ref: "main",
		base_sha: sha(0),
		level: "M",
		tier: "medium",
		classified: "medium",
		risk_reason: "touches the CLI",
		risk_file: null,
		classifier_harness: null,
		classifier_model: null,
		classifier_effort: null,
		classifier_session: null,
		outcome: "passed",
		rules_version: null,
		host: "workstation",
		...fields,
	});
}

export { iso, sha };

/** A stable test repository ID for `name`. */
export function repositoryId(name: string): number {
	let hash = 7;
	for (const c of name) hash = (hash * 31 + c.charCodeAt(0)) % 2_147_483_647;
	return hash + 1;
}

/**
 * The rows that make `names` known since 2000 and admitted, as the App's seed of its internal installations records
 * them, each under {@link repositoryId}.
 */
export function admitted(...names: string[]) {
	return {
		repository_names: names.map((name) => ({
			repository_id: repositoryId(name),
			name,
			at: "2000-01-01T00:00:00Z",
			source: "seed",
		})),
		app_repositories: names.map((name) => ({
			repository_id: repositoryId(name),
			installation: 1,
			admitted: true,
			at: "2000-01-01T00:00:00Z",
		})),
	};
}

/** Record `names` as admitted repositories (see {@link admitted}). */
export async function admit(db: Connection, ...names: string[]): Promise<void> {
	const rows = admitted(...names);
	await insert(db, "repository_names", rows.repository_names as Record<string, unknown>[]);
	await insert(db, "app_repositories", rows.app_repositories as Record<string, unknown>[]);
}

/** All token-max 0.2.0 pricing gaps and one future code. */
export const pricingCodes = [
	"missing_catalog_rate",
	"unsupported_catalog_tiers",
	"unsupported_service_tier",
	"unsupported_speed",
	"unsupported_region",
	"unknown_write_billing_rules",
	"unsupported_server_tool",
	"unknown_iteration_kind",
	"unknown_model_provider",
	"missing_usage",
	"missing_input_for_tier",
	"unknown_cache_lifetime",
	"unverified_cumulative_delta",
	"missing_server_tool_coverage",
	"future_code",
];

import type { BreakageRecord } from "@kixel-ai/quest-core/breakage";
import { parseUpload, type RecordUpload, type SessionRecord, sessionTiming } from "@kixel-ai/quest-core/record";
import { INGEST } from "@kixel-ai/quest-protocol/ingest";
import type { Sender } from "../auth";
import type { Ingest } from "../endpoint";
import { instant, type Rows, u32, u64 } from "../rows";

export const { path } = INGEST.records;

export const parse = (body: unknown) => parseUpload(body);

export const ingest: Ingest = (body, { poster, now }) => {
	const upload = parse(body);
	return { rows: records(upload, poster.sender, now), admit: upload };
};

const seat = ({ harness, model, effort }: { harness: string; model: string; effort: string }) => ({
	harness,
	model,
	effort,
});

/**
 * A session's row, its repository named by the ID its sender resolved, else 0 to resolve the name as of `namedAt`, when
 * the sender read it.
 */
function session(r: SessionRecord, host: string, repositoryId: number, namedAt: string): Record<string, unknown> {
	const timing = sessionTiming(r);
	const total = (pick: (m: SessionRecord["models"][number]) => number, field: string) =>
		u64(
			r.models.reduce((sum, m) => sum + u64(pick(m), field), 0),
			field,
		);
	return {
		harness: r.harness,
		session: r.session,
		parent: r.parent,
		repository: r.repository,
		repository_id: u64(repositoryId, "the repository ID"),
		named_at: namedAt,
		branch: r.branch,
		quest: r.quest,
		pulls: r.pulls.map((n) => u32(n, "a PR number")),
		role: r.role,
		size: r.routing?.size ?? null,
		model: r.routing?.picked.model ?? null,
		effort: r.routing?.picked.effort ?? null,
		arm: r.routing?.arm ?? null,
		cohort: r.routing?.cohort ?? null,
		experiments: {
			...(r.routing?.cohort && r.routing.arm ? { [r.routing.cohort]: r.routing.arm } : {}),
			...r.routing?.experiments,
		},
		rules_version: r.rulesVersion,
		breaker_verdict: r.breakerVerdict ?? null,
		models: r.models.map((m) => ({
			model: m.model,
			effort: m.effort,
			input: m.input,
			cache_write: m.cacheWrite,
			cache_read: m.cacheRead,
			output: m.output,
			cost: m.cost,
			complete: m.complete,
		})),
		input_tokens: total((m) => m.input, "input tokens"),
		cache_write_tokens: total((m) => m.cacheWrite, "cache write tokens"),
		cache_read_tokens: total((m) => m.cacheRead, "cache read tokens"),
		output_tokens: total((m) => m.output, "output tokens"),
		empty_poll_turns: r.emptyPolls?.turns ?? null,
		empty_poll_tokens: r.emptyPolls?.tokens ?? null,
		cost: r.cost,
		complete: r.complete,
		unpriced_codes: [...new Set(r.models.flatMap((m) => m.unpricedCodes ?? []))],
		catalog_revision: r.catalogRevision ?? null,
		start: instant(r.start, "a session's start"),
		end: instant(r.end, "a session's end"),
		waits: (r.waits ?? []).map((w) => ({
			kind: w.kind,
			start: instant(w.start, "a wait's start"),
			end: instant(w.end, "a wait's end"),
			until: w.until,
		})),
		idle_ms: timing.idle,
		timing: {
			active_ms: timing.active,
			wait_ms: timing.waiting,
			unknown_ms: timing.unknown,
			cpu_ms: timing.cpu,
			waits_by_kind_ms: timing.byKind,
		},
		shell_groups: (r.shell ?? []).map((group) => ({
			group_id: group.groupId ?? null,
			cpu_ms: group.cpu,
			shared: group.shared,
			calls: group.calls.map((call) => ({
				command: call.command,
				start: instant(call.start, "a shell call's start"),
				end: instant(call.end, "a shell call's end"),
				exit: call.exit ?? null,
			})),
		})),
		host,
		raw: JSON.stringify(r),
	};
}

/**
 * A breakage as one sender's report: a host's GitHub user ID, or 0 for a merged fix's own `## Caused by` line. The
 * repository ID, when the sender's evidence carried it, covers its fix and replaced fix too, which are in the same
 * repository; 0 leaves v_breakage_references to resolve the name as of `namedAt`, by default when it was observed.
 */
function breakage(
	b: BreakageRecord,
	sender: number,
	{ repositoryId = 0, namedAt }: { repositoryId?: number; namedAt?: string } = {},
): Record<string, unknown> {
	const merged = b.culprit?.merged ?? null;
	return {
		repository: b.repository,
		repository_id: repositoryId,
		sender: u64(sender, "the sender"),
		culprit: b.culprit === null ? 0 : u32(b.culprit.number, "the culprit"),
		culprit_merged: merged === null ? null : instant(merged, "the culprit's merge"),
		culprit_tier: b.culprit?.tier ?? null,
		culprit_size: b.culprit?.size ?? null,
		culprit_writers: (b.culprit?.writers ?? []).map(seat),
		culprit_reviewers: (b.culprit?.reviewers ?? []).map(seat),
		// A posted breakage's fix is in its culprit's repository; only a merged fix's `## Caused by` names another.
		fix_repository: b.fix === null ? "" : b.repository,
		fix_repository_id: b.fix === null ? 0 : repositoryId,
		fix: b.fix === null ? 0 : u32(b.fix, "the fix"),
		incident: b.incident ?? "",
		found: b.found,
		reviewer: b.reviewer ?? null,
		severity: b.severity ?? null,
		replaces_repository: b.replaces == null ? null : b.repository,
		replaces_repository_id: b.replaces == null ? 0 : repositoryId,
		replaces: b.replaces == null ? null : u32(b.replaces, "the fix it replaces"),
		at: instant(b.at, "a breakage's time"),
		...(namedAt !== undefined && { named_at: namedAt }),
	};
}

/** A record upload's sessions and breakage reports, in the repository its ID names, received at `now`. */
function records(upload: RecordUpload, sender: Sender, now: number): Rows {
	const namedAt = new Date(now).toISOString();
	const repositoryId = u64(upload.repositoryId, "the repository ID");
	const reports = upload.breakages.map((b) => {
		// Sender 0 is a merged fix's own `## Caused by` line, which no post may stand in for.
		if (!sender.githubId) throw new Error("a posted breakage report needs its sender's GitHub user ID");
		// Only a signed merge attributes a fix, so a post may report an incident and its culprit but not what fixed it.
		if (b.fix !== null || b.replaces != null)
			throw new Error("a posted breakage report cannot name a fix; the merged fix's own ## Caused by line does");
		return breakage(b, sender.githubId, { repositoryId, namedAt });
	});
	return {
		sessions: upload.records.map((r) => session(r, sender.host, repositoryId, namedAt)),
		breakage_reports: reports,
	};
}

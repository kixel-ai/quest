import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { query, SCHEMA_SQL } from "@kixel-ai/quest-cli/telemetry/query";
import { QUERY_LIMIT } from "@kixel-ai/quest-protocol/query";
import { tokenDigests } from "@kixel-ai/quest-server/auth";
import { handleQuery } from "@kixel-ai/quest-server/query";
import { insert } from "@kixel-ai/quest-server/shared/clickhouse";
import {
	admit,
	breakage,
	DAY,
	iso,
	pull,
	repositoryId,
	reviewRun,
	round,
	session,
	sha,
	snapshot,
} from "@kixel-ai/quest-server/test/seed";

import { db, digest, origin, read, reader, serveStore, TOKEN } from "./store";

serveStore();

/** When a queue poll and a gate run from before arrival times were recorded took place. */
const LEGACY_AT = "2026-01-02T03:04:05.678Z";

test("upgrading leaves historical runs without proof out of checkpoint recovery", async () => {
	await insert(db, "review_runs", [reviewRun({ repository: "legacy/unverified", review_status: "SC_legacy" })]);
	expect(await read("SELECT push_verified FROM v_review_runs WHERE repository = 'legacy/unverified'")).toEqual([
		{ push_verified: null },
	]);
	expect(await read("SELECT number FROM verified_review_runs WHERE repository = 'legacy/unverified'")).toEqual([]);
});

test("rows from before arrival times were recorded arrive at their observation, and new rows on receipt", async () => {
	const queue = { repository_id: 1, repository: "legacy/queue", base: "main", entries: [] };
	const gates = { person: "dev", host: "legacy-gates", event_id: "g", context: "manual" };
	await insert(db, "queue_snapshots", [{ ...queue, at: LEGACY_AT, ingested_at: LEGACY_AT }]);
	await insert(db, "host_gate_runs", [{ ...gates, start: LEGACY_AT, end: LEGACY_AT, ingested_at: LEGACY_AT }]);
	const arrivals = () =>
		read<{ stream: string; legacy: number }>(`SELECT * FROM (SELECT 'queue' AS stream, ingested_at = at AS legacy
			FROM queue_snapshots FINAL WHERE repository = 'legacy/queue'
			UNION ALL SELECT 'gates', ingested_at = end FROM host_gate_runs FINAL WHERE host = 'legacy-gates') ORDER BY stream`);
	expect(await arrivals()).toEqual([
		{ stream: "gates", legacy: 1 },
		{ stream: "queue", legacy: 1 },
	]);
	await insert(db, "queue_snapshots", [{ ...queue, at: iso(Date.parse(LEGACY_AT) + 1) }]);
	await insert(db, "host_gate_runs", [{ ...gates, start: LEGACY_AT, end: LEGACY_AT }]);
	expect(await arrivals()).toEqual([
		{ stream: "gates", legacy: 0 },
		{ stream: "queue", legacy: 0 },
	]);
});

test("sessions read deduplicated, as views and as raw tables, the latest resend winning", async () => {
	const repository = "dedup/sessions";
	await insert(db, "sessions", [session({ repository, session: "a", cost: 1, pulls: [5] })]);
	await insert(db, "sessions", [session({ repository, session: "a", cost: 2, pulls: [5] })]);
	await insert(db, "sessions", [session({ repository, session: "b", cost: 3, pulls: [5, 6] })]);
	const where = `WHERE repository = '${repository}' ORDER BY session`;
	expect(await read(`SELECT session, cost FROM v_sessions ${where}`)).toEqual([
		{ session: "a", cost: 2 },
		{ session: "b", cost: 3 },
	]);
	expect(await read(`SELECT session, cost FROM sessions ${where}`)).toEqual([
		{ session: "a", cost: 2 },
		{ session: "b", cost: 3 },
	]);
	expect(
		await read(
			`SELECT session, number, cost FROM v_session_pulls WHERE repository = '${repository}' ORDER BY session, number`,
		),
	).toEqual([
		{ session: "a", number: 5, cost: 2 },
		{ session: "b", number: 5, cost: 1.5 },
		{ session: "b", number: 6, cost: 1.5 },
	]);
});

test("v_sessions totals each wait kind", async () => {
	const repository = "waits/sessions";
	const at = Date.now() - DAY;
	const wait = (kind: string, ms: number) => ({ kind, start: iso(at), end: iso(at + ms), until: null });
	await insert(db, "sessions", [
		session({
			repository,
			waits: [wait("gate-queue", 1000), wait("gate-queue", 500), wait("person", 7000), wait("pull", 3000)],
		}),
		// Only an older quest sent person waits, so one with none is unknown, not zero.
		session({ repository, session: "unasked", waits: [wait("pull", 3000)] }),
	]);
	expect(
		await read(
			`SELECT gate_queue_ms, gate_run_ms, pull_wait_ms, merge_queue_wait_ms, person_wait_ms, duration_ms FROM v_sessions WHERE repository = '${repository}' ORDER BY session`,
		),
	).toEqual([
		{
			gate_queue_ms: 1500,
			gate_run_ms: 0,
			pull_wait_ms: 3000,
			merge_queue_wait_ms: 0,
			person_wait_ms: 7000,
			duration_ms: 60000,
		},
		{
			gate_queue_ms: 0,
			gate_run_ms: 0,
			pull_wait_ms: 3000,
			merge_queue_wait_ms: 0,
			person_wait_ms: null,
			duration_ms: 60000,
		},
	]);
});

/** Insert snapshots, each as its tree row and its quests. */
async function snapshots(list: ReturnType<typeof snapshot>[]) {
	await insert(
		db,
		"quest_trees",
		list.map((s) => s.tree),
	);
	const quests = list.flatMap((s) => s.quests);
	if (quests.length > 0) await insert(db, "quest_snapshots", quests);
}

test("v_quests holds exactly each repository's latest snapshot, a retried batch and an emptied tree included", async () => {
	const now = Date.now();
	const latest = snapshot("state/a", 2, now - DAY, [
		{ path: "quest/m0/a.md", state: "claimed" },
		{ path: "quest/m0/b.md" },
	]);
	await snapshots([
		snapshot("state/a", 1, now - 2 * DAY, [{ path: "quest/m0/a.md" }, { path: "quest/m0/gone.md" }]),
		latest,
		snapshot("state/b", 3, now - 2 * DAY, [{ path: "quest/m0/c.md" }]),
		snapshot("state/b", 4, now - DAY, []),
	]);
	await insert(db, "pulls", [pull({ repository: "state/a", quest: "quest/m0/a.md" })]);
	// The ingest retried the latest batch.
	await snapshots([latest]);
	expect(
		await read(
			"SELECT repository, path, state, commit FROM v_quests WHERE startsWith(repository, 'state/') ORDER BY repository, path",
		),
	).toEqual([
		{ repository: "state/a", path: "quest/m0/a.md", state: "claimed", commit: sha(2) },
		{ repository: "state/a", path: "quest/m0/b.md", state: "ready", commit: sha(2) },
	]);
});

test("v_quests matches a reference model over shuffled, repeated snapshot inserts", async () => {
	// A small LCG, so a failure reproduces.
	let seed = 7;
	const random = (n: number) => {
		seed = (seed * 1103515245 + 12345) % 2 ** 31;
		return seed % n;
	};
	const now = Date.now();
	const all: ReturnType<typeof snapshot>[] = [];
	const expected = new Map<string, string[]>();
	for (let r = 0; r < 4; r++) {
		const repository = `model/${r}`;
		let newest: string[] = [];
		for (let c = 0; c < 6; c++) {
			const paths = Array.from({ length: random(5) }, (_, i) => `quest/m${random(2)}/${c}-${i}.md`);
			all.push(
				snapshot(
					repository,
					r * 100 + c,
					now - (10 - c) * DAY,
					[...new Set(paths)].map((path) => ({ path })),
				),
			);
			newest = [...new Set(paths)].sort();
		}
		expected.set(repository, newest);
	}
	// Shuffled, with some batches sent twice, as redelivered pushes would.
	const order = [...all, ...all.filter(() => random(3) === 0)];
	for (let i = order.length - 1; i > 0; i--) {
		const j = random(i + 1);
		[order[i], order[j]] = [order[j]!, order[i]!];
	}
	for (const batch of order) await snapshots([batch]);
	const got = await read<{ repository: string; path: string }>(
		"SELECT repository, path FROM v_quests WHERE startsWith(repository, 'model/') ORDER BY repository, path",
	);
	for (const [repository, paths] of expected)
		expect(got.filter((row) => row.repository === repository).map((row) => row.path)).toEqual(paths);
	expect(got.length).toBe([...expected.values()].flat().length);
});

test("v_milestones counts current quests by state and size and its 7-day burn; v_burndown counts each day", async () => {
	const now = Date.now();
	const repository = "burn/a";
	await snapshots([
		snapshot(repository, 1, now - 9 * DAY, [
			{ path: "quest/m0/1.md" },
			{ path: "quest/m0/2.md" },
			{ path: "quest/m0/3.md" },
			{ path: "quest/m0/4.md" },
			{ path: "quest/m0/epic/README.md", kind: "epic" },
			// Emptied within the 7 days: still listed, at 0 quests.
			{ path: "quest/m2/6.md", milestone: "m2" },
		]),
		snapshot(repository, 2, now - DAY, [
			{ path: "quest/m0/1.md", state: "claimed", size: "S" },
			{ path: "quest/m0/2.md", state: "waiting" },
			{ path: "quest/m1/5.md", milestone: "m1", size: "L" },
		]),
	]);
	await insert(db, "pulls", [pull({ repository, quest: "quest/m0/1.md" })]);
	expect(
		await read(
			`SELECT milestone, quests, ready, claimed, waiting, s, m, l, quests_7d_ago, burned_7d FROM v_milestones WHERE repository = '${repository}' ORDER BY milestone`,
		),
	).toEqual([
		{
			milestone: "m0",
			quests: 2,
			ready: 0,
			claimed: 1,
			waiting: 1,
			s: 1,
			m: 1,
			l: 0,
			quests_7d_ago: 4,
			burned_7d: 2,
		},
		{
			milestone: "m1",
			quests: 1,
			ready: 1,
			claimed: 0,
			waiting: 0,
			s: 0,
			m: 0,
			l: 1,
			quests_7d_ago: null,
			burned_7d: null,
		},
		{
			milestone: "m2",
			quests: 0,
			ready: 0,
			claimed: 0,
			waiting: 0,
			s: 0,
			m: 0,
			l: 0,
			quests_7d_ago: 1,
			burned_7d: 1,
		},
	]);
	expect(
		await read(
			`SELECT milestone, quests, delta FROM v_burndown WHERE repository = '${repository}' ORDER BY milestone, day`,
		),
	).toEqual([
		{ milestone: "m0", quests: 4, delta: 0 },
		{ milestone: "m0", quests: 2, delta: -2 },
		{ milestone: "m1", quests: 1, delta: 0 },
		{ milestone: "m2", quests: 1, delta: 0 },
		{ milestone: "m2", quests: 0, delta: -1 },
	]);
});

test("an archived repository leaves the quest, open PR and backlog views until unarchived, and keeps its landed PRs", async () => {
	const repository = "archived/a";
	const now = Date.now();
	await admit(db, repository);
	await snapshots([
		snapshot(repository, 1, now - 9 * DAY, [{ path: "quest/m0/1.md" }]),
		snapshot(repository, 2, now - DAY, [{ path: "quest/m0/2.md" }]),
	]);
	await insert(db, "pulls", [
		pull({ repository, number: 1 }),
		pull({ repository, number: 2, state: "merged", merged_at: iso(now - DAY) }),
	]);
	const present = async () => {
		const out: Record<string, boolean> = {};
		for (const view of ["v_quests", "v_milestones", "v_burndown", "v_open_prs", "v_landed"])
			out[view] = (await read(`SELECT 1 FROM ${view} WHERE repository = '${repository}' LIMIT 1`)).length > 0;
		return out;
	};
	const live = { v_quests: true, v_milestones: true, v_burndown: true, v_open_prs: true, v_landed: true };
	expect(await present()).toEqual(live);
	const archive = (archived: boolean, at: number) =>
		insert(db, "app_repositories", [
			{ repository_id: repositoryId(repository), installation: 1, admitted: true, archived, at: iso(at) },
		]);
	await archive(true, now - 2000);
	expect(await present()).toEqual({
		v_quests: false,
		v_milestones: false,
		v_burndown: false,
		v_open_prs: false,
		v_landed: true,
	});
	await archive(false, now - 1000);
	expect(await present()).toEqual(live);
});

test("v_open_prs keeps each open PR's newest state and the review on its current head, an imported one's included", async () => {
	const repository = "prs/a";
	const now = Date.now();
	await admit(db, repository);
	await insert(db, "pulls", [
		pull({
			repository,
			number: 1,
			title: "new",
			head_sha: sha(11),
			updated_at: iso(now - DAY),
			waits: ["Maintainer: x"],
		}),
	]);
	// A redelivered older event arrives later and must not win.
	await insert(db, "pulls", [
		pull({ repository, number: 1, title: "old", head_sha: sha(10), updated_at: iso(now - 2 * DAY) }),
	]);
	await insert(db, "pulls", [
		pull({ repository, number: 2, state: "merged", merged_at: iso(now - DAY) }),
		pull({ repository, number: 3, draft: true, head_sha: sha(30) }),
	]);
	await insert(db, "review_runs", [
		reviewRun({ repository, number: 1, head: sha(10), outcome: "findings open" }),
		reviewRun({ repository, number: 1, head: sha(11), outcome: "passed", tier: "low" }),
		// An import from before reviews named their repository's ID resolves by the name it was posted under.
		reviewRun({
			repository,
			repository_id: repositoryId(repository),
			number: 3,
			head: sha(30),
			outcome: "findings open",
			tier: "high",
		}),
	]);
	expect(
		await read(
			`SELECT number, title, draft, waiting, review_outcome, review_tier, url FROM v_open_prs WHERE repository = '${repository}' ORDER BY number`,
		),
	).toEqual([
		{
			number: 1,
			title: "new",
			draft: false,
			waiting: 1,
			review_outcome: "passed",
			review_tier: "low",
			url: "https://github.com/prs/a/pull/1",
		},
		{
			number: 3,
			title: "A PR",
			draft: true,
			waiting: 0,
			review_outcome: "findings open",
			review_tier: "high",
			url: "https://github.com/prs/a/pull/3",
		},
	]);
});

test("v_pr_cost splits spend by role and charges follow-up fixes to their culprits, across repositories", async () => {
	const a = "cost/a";
	const b = "cost/b";
	await admit(db, a, b);
	await insert(db, "sessions", [
		session({ repository: a, session: "w", role: "implementing", pulls: [1], cost: 2 }),
		session({ repository: a, session: "r", role: "reviewing", pulls: [1, 3], cost: 1 }),
		session({ repository: a, session: "i", role: "iterating", pulls: [1], cost: 0.25 }),
		// An ad-hoc session on the PR counts in its total spend but in no role column.
		session({ repository: a, session: "ad", role: "interactive", pulls: [1], cost: 0.5 }),
		session({ repository: a, session: "f", role: "implementing", pulls: [2], cost: 3 }),
		session({ repository: b, session: "x", role: "implementing", pulls: [7], cost: 4 }),
	]);
	await insert(db, "pulls", [pull({ repository: a, number: 1, title: "culprit", state: "merged" })]);
	await insert(db, "breakage_reports", [
		breakage({ repository: a, culprit: 1, fix_repository: a, fix: 2 }),
		// One fix in another repository naming two culprits: half its spend each.
		breakage({ repository: a, culprit: 1, fix_repository: b, fix: 7 }),
		breakage({ repository: a, culprit: 3, fix_repository: b, fix: 7 }),
		// The same fix closing a second incident of culprit 1 is still one fix of two culprits.
		breakage({ repository: a, culprit: 1, fix_repository: b, fix: 7, incident: "second" }),
	]);
	expect(
		await read(
			`SELECT number, title, sessions, cost, writing_cost, review_cost, iterate_cost, fixes, fix_cost, total_cost FROM v_pr_cost WHERE repository = '${a}' ORDER BY number`,
		),
	).toEqual([
		{
			number: 1,
			title: "culprit",
			sessions: 4,
			cost: 3.25,
			writing_cost: 2,
			review_cost: 0.5,
			iterate_cost: 0.25,
			fixes: 2,
			fix_cost: 5,
			total_cost: 8.25,
		},
		{
			number: 2,
			title: null,
			sessions: 1,
			cost: 3,
			writing_cost: 3,
			review_cost: 0,
			iterate_cost: 0,
			fixes: 0,
			fix_cost: 0,
			total_cost: 3,
		},
		{
			number: 3,
			title: null,
			sessions: 1,
			cost: 0.5,
			writing_cost: 0,
			review_cost: 0.5,
			iterate_cost: 0,
			fixes: 1,
			fix_cost: 2,
			total_cost: 2.5,
		},
	]);
});

test("v_escaped_bugs joins culprit writers, reviewers, finder, and a cross-repository fix; a fix closes its incident", async () => {
	const a = "bugs/a";
	const b = "bugs/b";
	await admit(db, a, b);
	const merged = Date.now() - 10 * DAY;
	await insert(db, "sessions", [
		session({
			repository: a,
			session: "w",
			role: "implementing",
			pulls: [1],
			model: "claude-opus-5-5",
			effort: "high",
		}),
		session({ repository: b, session: "f", role: "implementing", pulls: [9], cost: 1.5 }),
	]);
	await insert(db, "review_rounds", [
		round({ repository: a, number: 1, harness: "codex", session: "r1", model: "gpt", effort: "high" }),
		round({
			repository: a,
			number: 1,
			harness: "agy",
			session: "r2",
			model: "gemini",
			effort: "high",
			seat: "shadow",
		}),
	]);
	// An incident reported before its fix, then the fix naming it.
	await insert(db, "breakage_reports", [
		breakage({ repository: a, culprit: 0, fix_repository: a, fix: 0, incident: "deploy-1" }),
	]);
	await insert(db, "breakage_reports", [
		breakage({
			repository: a,
			culprit: 1,
			culprit_merged: iso(merged),
			culprit_writers: [{ harness: "claude", model: "claude-opus-5-5", effort: "high" }],
			fix_repository: b,
			fix: 9,
			incident: "deploy-1",
			found: "canary",
			at: iso(merged + 2 * DAY),
		}),
	]);
	expect(
		await read(
			`SELECT culprit, fix_repository, fix, incident, found, recorded_writers, session_writers, round_reviewers, days_to_find, fix_cost, cross_repository FROM v_escaped_bugs WHERE culprit_repository = '${a}'`,
		),
	).toEqual([
		{
			culprit: 1,
			fix_repository: b,
			fix: 9,
			incident: "deploy-1",
			found: "canary",
			recorded_writers: [{ harness: "claude", model: "claude-opus-5-5", effort: "high" }],
			session_writers: [{ harness: "claude", model: "claude-opus-5-5", effort: "high" }],
			round_reviewers: [{ harness: "codex", model: "gpt", effort: "high" }],
			days_to_find: 2,
			fix_cost: 1.5,
			cross_repository: true,
		},
	]);
	// An incident no fix has closed yet names no culprit, no fix, and no other repository.
	await insert(db, "breakage_reports", [
		breakage({ repository: b, culprit: 0, fix_repository: "", fix: 0, incident: "alert-2" }),
	]);
	expect(
		await read(`SELECT culprit, fix, incident, cross_repository FROM v_escaped_bugs WHERE culprit_repository = '${b}'`),
	).toEqual([{ culprit: null, fix: null, incident: "alert-2", cross_repository: false }]);
});

test("v_model_cells reports a cell's spend, review rounds, first-round findings, and 7-day escaped-bug rate", async () => {
	const repository = "cells/a";
	const now = Date.now();
	const model = "cells-model";
	await admit(db, repository, "kixel-ai/quest");
	await insert(db, "sessions", [
		session({ repository, session: "1", pulls: [1], cost: 1, model, size: "S", effort: "low" }),
		session({ repository, session: "2", pulls: [2], cost: 3, model, size: "S", effort: "low" }),
		session({ repository, session: "3", pulls: [3], cost: 2, model, size: "S", effort: "low" }),
		// Not reviewed yet: neither a round nor a zero in the per-PR means.
		session({ repository, session: "4", pulls: [4, 5], cost: 2, model, size: "S", effort: "low" }),
	]);
	await insert(db, "pulls", [
		pull({ repository, number: 1, state: "merged", merged_at: iso(now - 20 * DAY) }),
		pull({ repository, number: 2, state: "merged", merged_at: iso(now - 20 * DAY) }),
		// Merged too recently to count toward the rate.
		pull({ repository, number: 3, state: "merged", merged_at: iso(now - DAY) }),
		// Closed recently, but only the first head actually landed eight days ago.
		...[4, 5].map((number) => pull({ repository, number, state: "closed", closed_at: iso(now - DAY) })),
	]);
	await insert(
		db,
		"queue_landings",
		[4, 5].map((number) => ({
			repository,
			repository_id: repositoryId(repository),
			number,
			base: "main",
			candidate: sha(number === 4 ? 1 : 9),
			at: iso(now - 8 * DAY),
		})),
	);
	await insert(db, "review_rounds", [
		round({ repository, number: 1, session: "a", round: 1, findings: 2 }),
		round({ repository, number: 1, session: "a", round: 2, findings: 0 }),
		round({ repository, number: 1, session: "b", round: 1, findings: 5, seat: "shadow" }),
		round({ repository, number: 2, session: "c", round: 1, findings: 0 }),
	]);
	// Pull 3's low-risk run passed with no rounds, which counts as none.
	await insert(
		db,
		"review_runs",
		[1, 2, 3].map((number) => reviewRun({ repository, number, head: sha(number) })),
	);
	await insert(db, "breakage_reports", [
		breakage({ repository, culprit: 1, culprit_merged: iso(now - 20 * DAY), fix: 10, at: iso(now - 18 * DAY) }),
		// Another escape on the same PR counts once in both the numerator and denominator.
		breakage({ repository, culprit: 1, culprit_merged: iso(now - 20 * DAY), fix: 14, at: iso(now - 17 * DAY) }),
		// Found after its 7-day window: not an escape the rate counts.
		breakage({ repository, culprit: 2, culprit_merged: iso(now - 20 * DAY), fix: 11, at: iso(now - 5 * DAY) }),
		// Found before it merged, by a fix opened while it was still open: no escape either.
		breakage({ repository, culprit: 2, culprit_merged: iso(now - 20 * DAY), fix: 12, at: iso(now - 21 * DAY) }),
		breakage({ repository, culprit: 4, culprit_merged: null, fix: 13, at: iso(now - DAY) }),
	]);
	expect(
		await read(
			`SELECT size, role, effort, sessions, cost, cost_per_session, pulls, reviewed_pulls, rounds_per_pull, first_round_findings_per_pull, merged_7d, escaped_7d, escaped_rate_7d FROM v_model_cells WHERE model = '${model}'`,
		),
	).toEqual([
		{
			size: "S",
			role: "implementing",
			effort: "low",
			sessions: 4,
			cost: 8,
			cost_per_session: 2,
			pulls: 5,
			reviewed_pulls: 3,
			rounds_per_pull: 1,
			first_round_findings_per_pull: 2 / 3,
			merged_7d: 3,
			escaped_7d: 2,
			escaped_rate_7d: 2 / 3,
		},
	]);
});

test("v_host_health derives utilization, gate waits, cache savings, and the lowest quota headroom", async () => {
	const host = "health-host";
	const hour = "2026-11-30 10:00:00";
	await insert(db, "host_metrics", [
		{
			host,
			hour,
			cores: 4,
			memory_bytes: 1000,
			cpu_ms: 7_200_000,
			memory_avg_bytes: 250,
			memory_peak_bytes: 900,
			psi_cpu_ms: 360_000,
			psi_memory_ms: 0,
			psi_io_ms: 0,
			disk_read_bytes: 0,
			disk_write_bytes: 0,
			net_rx_bytes: 0,
			net_tx_bytes: 0,
			gate_runs: 4,
			gate_queue_ms: 2000,
			gate_run_ms: 10_000,
			admit_waits: 1,
			admit_wait_ms: 500,
		},
	]);
	await insert(db, "quota_samples", [
		{
			person: "a",
			host,
			resource: "core",
			at: "2026-11-30 10:05:00",
			limit: 5000,
			used: 1000,
			reset: "2026-11-30 11:00:00",
		},
		{
			person: "a",
			host,
			resource: "core",
			at: "2026-11-30 10:45:00",
			limit: 5000,
			used: 4000,
			reset: "2026-11-30 11:00:00",
		},
	]);
	await insert(db, "quota_requests", [{ person: "a", host, hour, requests: 120, partial: false }]);
	await insert(db, "cache_savings", [{ host, hour, cache: "tasks", hits: 9, misses: 1, saved_ms: 60_000, bytes: 0 }]);
	expect(
		await read(
			`SELECT cpu_utilization, memory_utilization, psi_cpu, gate_queue_ms_per_run, cache_hits, cache_saved_ms, core_headroom, graphql_headroom, github_requests FROM v_host_health WHERE host = '${host}'`,
		),
	).toEqual([
		{
			cpu_utilization: 0.5,
			memory_utilization: 0.25,
			psi_cpu: 0.1,
			gate_queue_ms_per_run: 500,
			cache_hits: 9,
			cache_saved_ms: 60000,
			core_headroom: 0.2,
			graphql_headroom: null,
			github_requests: 120,
		},
	]);
});

const post = (sql: string, { token = TOKEN, format }: { token?: string | null; format?: string } = {}) =>
	fetch(`${origin}/api/query${format === undefined ? "" : `?format=${format}`}`, {
		method: "POST",
		headers: token === null ? {} : { Authorization: `Bearer ${token}` },
		body: sql,
	});

const SQL = "SELECT session, cost FROM v_sessions WHERE repository = 'query/sessions' ORDER BY session";

test("answers a token holder's query in each format", async () => {
	const tsv = await post(SQL);
	expect(tsv.status).toBe(200);
	expect(await tsv.text()).toBe("session\tcost\nquery-a\t1.5\nquery-b\t2\n");
	const json = await post(SQL, { format: "json" });
	expect(await json.text()).toBe('{"session":"query-a","cost":1.5}\n{"session":"query-b","cost":2}\n');
	const markdown = await (await post(SQL, { format: "markdown" })).text();
	expect(markdown).toContain("| session | cost |");
	expect(markdown).toContain("| query-a | 1.5 |");
});

test("refuses a missing or wrong token, other methods, unknown formats, and empty or oversized SQL", async () => {
	expect((await post(SQL, { token: null })).status).toBe(401);
	expect((await post(SQL, { token: "wrong" })).status).toBe(401);
	expect((await post(SQL, { token: "ingest-token" })).status).toBe(401);
	expect((await fetch(`${origin}/api/query`, { headers: { Authorization: `Bearer ${TOKEN}` } })).status).toBe(405);
	expect((await post(SQL, { format: "csv" })).status).toBe(400);
	expect((await post("  ")).status).toBe(400);
	expect((await post(`SELECT '${"x".repeat(QUERY_LIMIT)}'`)).status).toBe(413);
	expect((await fetch(`${origin}/elsewhere`)).status).toBe(404);
});

test("answers a query ClickHouse refuses with 400 and its reason, and an unreachable ClickHouse with 502", async () => {
	const bad = await post("SELECT nope FROM v_sessions");
	expect(bad.status).toBe(400);
	expect(await bad.text()).toContain("UNKNOWN_IDENTIFIER");
	const write = await post("INSERT INTO sessions (harness, session) VALUES ('x', 'y')");
	expect(write.status).toBe(400);
	expect(await write.text()).toMatch(/READONLY|ACCESS_DENIED/);
	const response = await handleQuery(
		new Request("http://server/api/query", {
			method: "POST",
			headers: { Authorization: `Bearer ${TOKEN}` },
			body: "SELECT 1",
		}),
		{
			readonly: { ...reader, url: "http://127.0.0.1:1" },
			tokens: tokenDigests(digest(TOKEN)),
		},
	);
	expect(response.status).toBe(502);
});

test("quest query runs SQL and --schema through the server", async () => {
	const env = { QUEST_INGEST_URL: origin, QUEST_QUERY_TOKEN: TOKEN };
	expect(await query(SQL, "json", { env, fetch })).toBe(
		'{"session":"query-a","cost":1.5}\n{"session":"query-b","cost":2}\n',
	);
	const schema = (await query(SCHEMA_SQL, "json", { env, fetch }))
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line) as { table: string; column: string; table_comment: string; comment: string });
	// Views first, each table described on its first column, and the migration log left out.
	expect(schema[0]!.table.startsWith("v_")).toBe(true);
	expect(schema.some((row) => row.table === "schema_migrations")).toBe(false);
	const tables = new Set(schema.map((row) => row.table));
	for (const view of [
		"v_quests",
		"v_milestones",
		"v_burndown",
		"v_open_prs",
		"v_pr_cost",
		"v_model_cells",
		"v_review_scores",
		"v_escaped_bugs",
		"v_host_health",
	])
		expect(tables.has(view)).toBe(true);
	expect(schema.find((row) => row.table === "v_pr_cost")!.table_comment).toContain("## Caused by");
	expect(schema.find((row) => row.table === "v_breakages" && row.column === "repository")!.table_comment).toContain(
		"Escaped bugs",
	);
	expect(schema.find((row) => row.table === "sessions" && row.column === "pulls")!.comment).toContain("cost counts");
	await expect(query("SELECT nope", "tsv", { env, fetch })).rejects.toThrow(/answered HTTP 400: .*UNKNOWN_IDENTIFIER/);
	await expect(query(SQL, "tsv", { env: { ...env, QUEST_QUERY_TOKEN: "wrong" }, fetch })).rejects.toThrow(
		/answered HTTP 401/,
	);
});

test("the quest binary prints a query's result from stdin", async () => {
	const root = join(import.meta.dir, "../..");
	// One relative literal, so `workspace = "js"` follows the CLI's imports into this package's digest.
	const bin = join(import.meta.dir, "../../packages/cli/src/bin.ts");
	const child = Bun.spawn(
		[process.execPath, `--config=${join(root, "bunfig.toml")}`, "--no-env-file", bin, "query", "-", "--format", "json"],
		{
			cwd: tmpdir(),
			env: { ...process.env, QUEST_INGEST_URL: origin, QUEST_QUERY_TOKEN: TOKEN },
			stdin: new Blob([SQL]),
			stdout: "pipe",
			stderr: "pipe",
		},
	);
	const [stdout, stderr, status] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	expect({ stdout, stderr, status }).toEqual({
		stdout: '{"session":"query-a","cost":1.5}\n{"session":"query-b","cost":2}\n',
		stderr: "",
		status: 0,
	});
});

test("ui_pr_lifecycle splits each PR's wall clock into observed stages and overlapping waits up to its trusted landing, unobserved ones null", async () => {
	const repository = "lifecycle/a";
	await admit(db, repository);
	const now = Date.now();
	const HOUR = 60 * 60 * 1000;
	const at = (ms: number) => iso(now - ms);
	const wait = (kind: string, start: number, ms: number) => ({
		kind,
		start: at(start),
		end: at(start - ms),
		until: null,
	});
	const measured = (byKind: Record<string, number>) => ({
		active_ms: null,
		wait_ms: Object.values(byKind).reduce((sum, ms) => sum + ms, 0),
		unknown_ms: 0,
		cpu_ms: null,
		waits_by_kind_ms: byKind,
	});
	await insert(db, "sessions", [
		session({ repository, session: "life-impl", pulls: [1], start: at(11 * DAY), end: at(10 * DAY - HOUR) }),
		session({
			repository,
			harness: "codex",
			session: "life-rev1",
			role: "reviewing",
			pulls: [1],
			start: at(9 * DAY),
			end: at(9 * DAY - HOUR),
		}),
		session({
			repository,
			harness: "codex",
			session: "life-rev2",
			role: "reviewing",
			pulls: [1],
			start: at(8 * DAY),
			end: at(8 * DAY - 2 * HOUR),
		}),
		session({
			repository,
			session: "life-iter",
			role: "iterating",
			pulls: [1],
			start: at(8 * DAY - 3 * HOUR),
			end: at(8 * DAY - 4 * HOUR),
			waits: [wait("person", 8 * DAY - 3 * HOUR, 30 * 60_000), wait("merge-queue", 3 * DAY, 10 * 60_000)],
			timing: measured({ person: 30 * 60_000, "merge-queue": 10 * 60_000 }),
		}),
		// A sub-agent of the iterating session runs within its time.
		session({
			repository,
			session: "life-iter-sub",
			parent: "life-iter",
			role: "iterating",
			pulls: [1],
			start: at(8 * DAY - 3 * HOUR),
			end: at(8 * DAY - 3 * HOUR - 30 * 60_000),
		}),
		// A sender that reads no person waits leaves PR 4's unknown beside the queue wait it did send.
		session({
			repository,
			session: "life-queue",
			role: "interactive",
			pulls: [4],
			start: at(2 * DAY),
			end: at(2 * DAY - HOUR),
			timing: measured({ "merge-queue": 10 * 60_000 }),
		}),
	]);
	await insert(db, "review_rounds", [
		round({ repository, number: 1, harness: "codex", session: "life-rev1" }),
		round({ repository, number: 1, harness: "codex", session: "life-rev2", seat: "second" }),
	]);
	const decision = (ordinal: number, answer_ms: number, answered = 5 * DAY, dialog_id: string | null = null) => ({
		repository,
		number: 1,
		harness: "claude",
		session: "life-iter",
		surfaced: true,
		ordinal,
		at: at(answered),
		title: "Pick one",
		role: "iterating",
		model: "claude-opus-5-5",
		effort: "high",
		category: "scope",
		prompts: 1,
		waiting: 0,
		answer_ms,
		dialog_id,
		rules_version: "quest 1.0.0",
	});
	await insert(db, "decisions", [
		decision(1, 10 * 60_000),
		decision(2, 5 * 60_000),
		// Three questions batched into one prompt wait one minute together, not three.
		decision(4, 60_000, 5 * DAY, "batch"),
		decision(5, 60_000, 5 * DAY, "batch"),
		decision(6, 60_000, 5 * DAY, "batch"),
		// Answered after PR 1 merged: no part of its lifecycle.
		decision(3, 20 * 60_000, DAY),
	]);
	const queued = (state: string, ms: number, number = 1) => ({
		repository,
		repository_id: repositoryId(repository),
		base: "main",
		number,
		candidate: sha(1),
		state,
		at: at(ms),
		duration_ms: null,
		reason: null,
		host: "build",
	});
	await insert(db, "queue_events", [
		// A first attempt dropped and requeued in the same poll: queue time starts with the attempt that landed.
		queued("queued", 9 * DAY),
		queued("dropped", 3 * DAY),
		queued("queued", 3 * DAY),
		queued("testing", 3 * DAY - HOUR),
		queued("landed", 2 * DAY),
		// A raw landing event for a PR GitHub still has open: no trusted landing, so no merge.
		queued("queued", 2 * DAY, 4),
		queued("landed", DAY, 4),
	]);
	// A review event alone marks when review began, not how long it ran.
	await insert(db, "pull_events", [
		{
			delivery: "life-review",
			repository,
			number: 3,
			event: "pull_request_review",
			action: "submitted",
			actor: "copilot",
			head_sha: sha(3),
			review_state: "commented",
			at: at(5 * DAY),
		},
	]);
	await insert(db, "pulls", [
		pull({ repository, number: 1, state: "merged", opened_at: at(10 * DAY), merged_at: at(2 * DAY) }),
		// Open, its only review a run the R2 backfill imported a century back, with no reviewer session or event.
		pull({ repository, number: 2, opened_at: at(DAY) }),
		// Merged without the merge queue or a recorded writer, so its total starts when it opened.
		pull({ repository, number: 3, state: "merged", opened_at: at(6 * DAY), merged_at: at(4 * DAY) }),
		pull({ repository, number: 4, opened_at: at(3 * DAY) }),
	]);
	await insert(db, "review_runs", [
		{ ...reviewRun({ repository, number: 2, head: sha(2) }), ingested_at: "1926-12-01T00:00:00Z" },
	]);
	expect(
		await read(`SELECT number, claim_ms, implement_ms, review_ms, post_review_ms, queue_ms, total_ms, iterate_ms,
			decision_wait_ms, person_wait_ms, queue_wait_ms, toBool(review_started_at IS NULL) AS unreviewed,
			toBool(merged_at IS NULL) AS unmerged FROM ui_pr_lifecycle WHERE repository = '${repository}' ORDER BY number`),
	).toEqual([
		{
			number: 1,
			claim_ms: DAY,
			implement_ms: DAY,
			review_ms: DAY + 2 * HOUR,
			post_review_ms: 5 * DAY - 2 * HOUR,
			queue_ms: DAY,
			total_ms: 9 * DAY,
			iterate_ms: HOUR,
			decision_wait_ms: 16 * 60_000,
			person_wait_ms: 30 * 60_000,
			queue_wait_ms: 10 * 60_000,
			unreviewed: false,
			unmerged: false,
		},
		{
			number: 2,
			claim_ms: null,
			implement_ms: null,
			review_ms: null,
			post_review_ms: null,
			queue_ms: null,
			total_ms: null,
			iterate_ms: null,
			decision_wait_ms: null,
			person_wait_ms: null,
			queue_wait_ms: null,
			unreviewed: true,
			unmerged: true,
		},
		{
			number: 3,
			claim_ms: null,
			implement_ms: DAY,
			review_ms: null,
			post_review_ms: DAY,
			queue_ms: null,
			total_ms: 2 * DAY,
			iterate_ms: null,
			decision_wait_ms: null,
			person_wait_ms: null,
			queue_wait_ms: null,
			unreviewed: false,
			unmerged: false,
		},
		{
			number: 4,
			claim_ms: null,
			implement_ms: null,
			review_ms: null,
			post_review_ms: null,
			queue_ms: null,
			total_ms: null,
			iterate_ms: null,
			decision_wait_ms: null,
			person_wait_ms: null,
			queue_wait_ms: 10 * 60_000,
			unreviewed: true,
			unmerged: true,
		},
	]);
});

test("ui_rules_deltas counts each repository's merges, escapes, reviews, and spend by Quest build, blank and missing ones as unknown", async () => {
	const repository = "rules/a";
	await admit(db, repository);
	const now = Date.now();
	await insert(db, "sessions", [
		session({ repository, session: "rv-1", pulls: [1], cost: 2, rules_version: "quest 9.0.0" }),
		session({ repository, session: "rv-2", pulls: [2], cost: 4, rules_version: "quest 9.0.0" }),
		// A later iteration under the next build moves PR 2's landing to it.
		session({
			repository,
			session: "rv-3",
			role: "iterating",
			pulls: [2],
			cost: 1,
			complete: false,
			rules_version: "quest 9.1.0",
			start: iso(now - DAY / 2),
			end: iso(now - DAY / 2 + 1000),
		}),
		session({ repository, session: "rv-4", pulls: [3], cost: 3, rules_version: "unknown" }),
		// One incomplete session on two PRs is one incomplete session.
		session({
			repository,
			session: "rv-5",
			role: "reviewing",
			pulls: [1, 3],
			complete: false,
			rules_version: "quest 9.1.0",
		}),
	]);
	await insert(db, "pulls", [
		pull({ repository, number: 1, state: "merged", merged_at: iso(now - 20 * DAY) }),
		pull({ repository, number: 2, state: "merged", merged_at: iso(now - 20 * DAY) }),
		pull({ repository, number: 3, state: "merged", merged_at: iso(now - DAY) }),
	]);
	await insert(db, "breakage_reports", [
		breakage({ repository, fix_repository: repository, culprit: 1, fix: 9, at: iso(now - 18 * DAY) }),
	]);
	await insert(db, "review_runs", [
		reviewRun({ repository, number: 1, head: sha(1), rules_version: "quest 9.0.0" }),
		reviewRun({ repository, number: 2, head: sha(2), rules_version: null }),
		reviewRun({ repository, number: 3, head: sha(3), rules_version: "" }),
	]);
	await insert(db, "review_rounds", [
		round({ repository, number: 1, head: sha(1), session: "rv-r1", round: 1, findings: 2 }),
		round({ repository, number: 1, head: sha(1), session: "rv-r1", round: 2, findings: 0 }),
		round({ repository, number: 1, head: sha(1), session: "rv-s", round: 1, seat: "shadow", findings: 1 }),
		round({ repository, number: 2, head: sha(2), session: "rv-r2", round: 1, findings: 1 }),
	]);
	const finding = (number: number, session: string, n: number) => ({
		repository,
		number,
		harness: "codex",
		session,
		round: 1,
		note: false,
		finding: n,
		path: "src/a.ts",
		line_start: null,
		line_end: null,
		severity: "medium",
		title: "A bug",
		body: null,
	});
	await insert(db, "review_findings", [finding(1, "rv-r1", 1), finding(1, "rv-r1", 2), finding(2, "rv-r2", 1)]);
	const outcome = (number: number, session: string, n: number, value: string, posted = repository) => ({
		repository: posted,
		repository_id: repositoryId(repository),
		number,
		harness: "codex",
		session,
		round: 1,
		finding: n,
		outcome: value,
		reason: "",
	});
	await insert(db, "finding_outcomes", [
		outcome(1, "rv-r1", 1, "fixed"),
		outcome(1, "rv-r1", 2, "refuted"),
		// Posted under a name the repository no longer goes by, carrying its ID.
		outcome(2, "rv-r2", 1, "refuted", "rules/old"),
	]);
	expect(
		await read(`SELECT repository, rules_version, merged_prs, mature_prs, escaped_prs, reviewed_prs, rounds, settled, refuted,
			spent_prs, spend_usd, incomplete_sessions FROM ui_rules_deltas WHERE repository = '${repository}' ORDER BY rules_version`),
	).toEqual([
		{
			repository,
			rules_version: "quest 9.0.0",
			merged_prs: 1,
			mature_prs: 1,
			escaped_prs: 1,
			reviewed_prs: 1,
			rounds: 2,
			settled: 2,
			refuted: 1,
			spent_prs: 2,
			spend_usd: 6,
			incomplete_sessions: 0,
		},
		{
			repository,
			rules_version: "quest 9.1.0",
			merged_prs: 1,
			mature_prs: 1,
			escaped_prs: 0,
			reviewed_prs: 0,
			rounds: 0,
			settled: 0,
			refuted: 0,
			spent_prs: 3,
			spend_usd: 1,
			incomplete_sessions: 2,
		},
		{
			repository,
			rules_version: "unknown",
			merged_prs: 1,
			mature_prs: 0,
			escaped_prs: 0,
			reviewed_prs: 2,
			rounds: 1,
			settled: 1,
			refuted: 1,
			spent_prs: 1,
			spend_usd: 3,
			incomplete_sessions: 0,
		},
	]);
});

test("v_landed matches queue-closed PRs whose head moved to the landed commit or closed with the landing", async () => {
	const repository = "landed/closed-squash";
	const id = repositoryId(repository);
	const landedAt = Date.now() - 2 * DAY;
	await insert(db, "pulls", [
		// PR 1: queue pushed the landed squash commit (sha 101) onto the branch before closing it; commit is recorded.
		pull({
			repository,
			number: 1,
			state: "closed",
			head_ref: "quest/m0/landed-by-commit",
			head_sha: sha(101),
			head_repository: repository,
			head_repository_id: id,
			default_branch: "main",
			closed_at: iso(landedAt + 600_000),
		}),
		// PR 2: legacy row without commit, closed within two minutes of the trusted landing event.
		pull({
			repository,
			number: 2,
			state: "closed",
			head_ref: "quest/m0/landed-by-window",
			head_sha: sha(202),
			head_repository: repository,
			head_repository_id: id,
			default_branch: "main",
			closed_at: iso(landedAt - 8_000),
		}),
		// PR 3: legacy row without commit, closed long after the landing with a different head — excluded as unmerged.
		pull({ repository, number: 3, state: "closed", head_sha: sha(303), closed_at: iso(landedAt + DAY) }),
		// PR 4: commit recorded, but PR head moved past both candidate and commit — excluded as unmerged.
		pull({ repository, number: 4, state: "closed", head_sha: sha(404), closed_at: iso(landedAt + 5_000) }),
	]);
	await insert(db, "claim_branches", [
		{
			repository,
			repository_id: id,
			head_ref: "quest/m0/landed-by-commit",
			head_sha: sha(101),
			deleted: false,
			observed_at: iso(landedAt),
		},
		{
			repository,
			repository_id: id,
			head_ref: "quest/m0/landed-by-window",
			head_sha: sha(202),
			deleted: false,
			observed_at: iso(landedAt),
		},
	]);
	await insert(db, "queue_landings", [
		{
			repository,
			repository_id: id,
			number: 1,
			base: "main",
			candidate: sha(11),
			commit: sha(101),
			at: iso(landedAt),
		},
		// Prefer PR 1’s exact match over a later fallback, and PR 2’s latest fallback over an earlier one.
		{
			repository,
			repository_id: id,
			number: 1,
			base: "main",
			candidate: sha(99),
			commit: null,
			at: iso(landedAt + 600_000),
		},
		{
			repository,
			repository_id: id,
			number: 2,
			base: "main",
			candidate: sha(22),
			commit: null,
			at: iso(landedAt - 10_000),
		},
		{ repository, repository_id: id, number: 2, base: "main", candidate: sha(21), commit: null, at: iso(landedAt) },
		{ repository, repository_id: id, number: 3, base: "main", candidate: sha(31), commit: null, at: iso(landedAt) },
		{
			repository,
			repository_id: id,
			number: 4,
			base: "main",
			candidate: sha(41),
			commit: sha(42),
			at: iso(landedAt),
		},
	]);
	expect(
		await read(`SELECT number, head_sha, tested_head FROM v_landed WHERE repository = '${repository}' ORDER BY number`),
	).toEqual([
		{ number: 1, head_sha: sha(101), tested_head: sha(11) },
		{ number: 2, head_sha: sha(202), tested_head: sha(21) },
	]);
	expect(
		await read(`SELECT number, landed FROM v_wasted_spend WHERE repository = '${repository}' ORDER BY number`),
	).toEqual([
		{ number: 1, landed: 1 },
		{ number: 2, landed: 1 },
		{ number: 3, landed: 0 },
		{ number: 4, landed: 0 },
	]);
	// v_claims frees PR 1's claim branch via exact landed commit match, while keeping PR 2's branch claimed (no time-window fallback on claims).
	expect(await read(`SELECT quest FROM v_claims WHERE repository = '${repository}' ORDER BY quest`)).toEqual([
		{ quest: "quest/m0/landed-by-window.md" },
	]);
});

// Merged-PR audit range resolution, per-base watermark notes (`refs/notes/quest-audit/<base>`), and CLI contract.

import { describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { GitHubGraphQLError } from "@kixel-ai/quest-github/client";
import {
	AUDIT_NOTES_PREFIX,
	type AuditGitHub,
	auditMarkOutput,
	auditOutput,
	auditRange,
	extractAuditedThrough,
	extractCommitPr,
	formatAuditNote,
	markAudit,
	parseAuditNote,
	parseDuration,
} from "../src/audit";
import { git } from "../src/sys/git";
import { configure, described, GIT_SETTINGS, run, tempDir } from "./fixture";

/** Create a bare `origin` and a clone on `main`, returning both paths and a helper to commit and push. */
function fixture() {
	const bare = tempDir();
	git(bare, ["init", "-q", "--bare", "-b", "main"]);
	configure(bare, GIT_SETTINGS);

	const clone = tempDir();
	git(clone, ["clone", "-q", bare, "."]);
	configure(clone, GIT_SETTINGS);

	const commit = (file: string, content: string, message: string, date: string, branch = "main") => {
		writeFileSync(join(clone, file), content);
		git(clone, ["add", file]);
		git(clone, ["commit", "-q", "-m", message], {
			env: { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
		});
		const sha = git(clone, ["rev-parse", "HEAD"]).toLowerCase();
		git(clone, ["push", "-q", "origin", `HEAD:refs/heads/${branch}`]);
		return sha;
	};

	return { bare, clone, commit };
}

describe("audit parsers", () => {
	test("parseDuration parses m/h/d/w and rejects invalid values", () => {
		expect(parseDuration("30m")).toBe(30 * 60_000);
		expect(parseDuration("24h")).toBe(24 * 3_600_000);
		expect(parseDuration("7d")).toBe(7 * 86_400_000);
		expect(parseDuration("2w")).toBe(2 * 604_800_000);
		expect(parseDuration("0h")).toBeNull();
		expect(parseDuration("-5h")).toBeNull();
		expect(parseDuration("abc")).toBeNull();
	});

	test("extractCommitPr reads squash, queue-land, and GitHub merge subjects", () => {
		expect(extractCommitPr("feat(cli): add audit (#3158)")).toBe(3158);
		expect(extractCommitPr("Merge pull request #42 from kixel-ai/feat")).toBe(42);
		expect(extractCommitPr("chore: plain commit")).toBeNull();
		expect(extractCommitPr("fix: mention #12 mid-line")).toBeNull();
	});

	test("extractAuditedThrough and note round-trip stay deterministic", () => {
		const sha = "a".repeat(40);
		expect(extractAuditedThrough(`Summary\n\nAudited-Through: ${sha.toUpperCase()}\n`)).toBe(sha);
		expect(extractAuditedThrough("Audited-Through: not-a-sha")).toBeNull();

		const formatted = formatAuditNote({
			outcome: "planned",
			pr: "https://github.com/kixel-ai/quest/pull/100",
			at: "2027-01-02T04:00:00.000Z",
		});
		expect(parseAuditNote(formatted)).toEqual({
			outcome: "planned",
			pr: "https://github.com/kixel-ai/quest/pull/100",
			at: "2027-01-02T04:00:00.000Z",
		});
	});
});

describe("auditRange and markAudit", () => {
	test("defaults to 24h window when no note or prior audit PR exists, then advances via per-base notes and syncs --offline", async () => {
		const { clone, commit } = fixture();
		const now = Date.parse("2027-01-02T12:00:00Z");
		commit("old.txt", "old\n", "chore: older than 24h (#10)", "2027-01-01T08:00:00Z");
		const first = commit("a.txt", "one\ntwo\n", "feat: recent change (#11)", "2027-01-02T06:00:00Z");
		const second = commit("b.txt", "three\n", "fix: second change (#12)", "2027-01-02T10:00:00Z");

		const initial = described(auditOutput, await auditRange(clone, { now: () => now }));
		expect(initial.base).toBe("main");
		expect(initial.head).toBe(second);
		expect(initial.since).toMatchObject({ source: "default", commit: null, window: "24h" });
		expect(initial.commits.map((c) => [c.sha, c.pr, c.files, c.additions, c.deletions])).toEqual([
			[second, 12, 1, 1, 0],
			[first, 11, 1, 2, 0],
		]);

		// Mark clean at `second`; both online and `--offline` audits now see the local synced watermark.
		const cleanMark = described(auditMarkOutput, markAudit(clone, second, { clean: true, now: () => now }));
		expect(cleanMark).toMatchObject({
			base: "main",
			commit: second,
			ref: `${AUDIT_NOTES_PREFIX}/main`,
			outcome: "clean",
			pr: null,
		});

		const afterClean = described(auditOutput, await auditRange(clone, { now: () => now + 60_000 }));
		expect(afterClean.since).toMatchObject({ source: "note", commit: second, outcome: "clean", pr: null });
		expect(afterClean.commits).toEqual([]);

		const offlineAfterClean = described(
			auditOutput,
			await auditRange(clone, { offline: true, now: () => now + 60_000 }),
		);
		expect(offlineAfterClean.since).toMatchObject({ source: "note", commit: second, outcome: "clean", pr: null });
		expect(offlineAfterClean.commits).toEqual([]);

		// New commit lands after clean mark; audit returns only that commit.
		const third = commit("a.txt", "one\nchanged\n", "refactor: trim a (#13)", "2027-01-02T13:00:00Z");
		const next = described(auditOutput, await auditRange(clone, { now: () => now + 7_200_000 }));
		expect(next.head).toBe(third);
		expect(next.since).toMatchObject({ source: "note", commit: second, outcome: "clean" });
		expect(next.commits.map((c) => [c.sha, c.pr, c.files, c.additions, c.deletions])).toEqual([[third, 13, 1, 1, 1]]);

		// Mark planned with PR URL; subsequent audit surfaces the PR URL and stops cleanly.
		const prUrl = "https://github.com/kixel-ai/quest/pull/99";
		const plannedMark = described(auditMarkOutput, markAudit(clone, third, { pr: prUrl, now: () => now + 7_200_000 }));
		expect(plannedMark).toMatchObject({ commit: third, outcome: "planned", pr: prUrl });

		const afterPlanned = described(auditOutput, await auditRange(clone, { now: () => now + 8_000_000 }));
		expect(afterPlanned.since).toMatchObject({ source: "note", commit: third, outcome: "planned", pr: prUrl });
		expect(afterPlanned.commits).toEqual([]);
	});

	test("per-base notes isolate main and stable watermarks even when both mark the same commit", async () => {
		const { clone, commit } = fixture();
		const shared = commit("a.txt", "1\n", "feat: shared (#1)", "2027-01-02T01:00:00Z");
		git(clone, ["push", "-q", "origin", `${shared}:refs/heads/stable`]);
		const mainNext = commit("b.txt", "2\n", "feat: main next (#2)", "2027-01-02T02:00:00Z");

		markAudit(clone, shared, { base: "main", clean: true });
		markAudit(clone, shared, { base: "stable", pr: "https://github.com/kixel-ai/quest/pull/50" });

		const mainReport = await auditRange(clone, { base: "main" });
		expect(mainReport.since).toMatchObject({ source: "note", commit: shared, outcome: "clean", pr: null });
		expect(mainReport.commits.map((c) => c.sha)).toEqual([mainNext]);

		const stableReport = await auditRange(clone, { base: "stable" });
		expect(stableReport.since).toMatchObject({
			source: "note",
			commit: shared,
			outcome: "planned",
			pr: "https://github.com/kixel-ai/quest/pull/50",
		});
		expect(stableReport.commits).toEqual([]);
	});

	test("marking an older commit never regresses the watermark behind a newer marked ancestor", async () => {
		const { bare, clone, commit } = fixture();
		const c1 = commit("f1.txt", "1\n", "feat: one (#1)", "2027-01-02T01:00:00Z");
		const c2 = commit("f2.txt", "2\n", "feat: two (#2)", "2027-01-02T02:00:00Z");
		const c3 = commit("f3.txt", "3\n", "feat: three (#3)", "2027-01-02T03:00:00Z");

		const sibling = tempDir();
		git(sibling, ["clone", "-q", bare, "."]);
		configure(sibling, GIT_SETTINGS);

		// Sibling marks c2 first, then original clone marks older c1. Both notes persist; audit picks c2.
		markAudit(sibling, c2, { clean: true });
		markAudit(clone, c1, { clean: true });

		const report = await auditRange(clone);
		expect(report.since).toMatchObject({ source: "note", commit: c2 });
		expect(report.commits.map((c) => c.sha)).toEqual([c3]);
	});

	test("supports --since ref/ISO date, refuses non-first-parent marks, split remotes, shallow clones, and missing outcome flags", async () => {
		const { bare, clone, commit } = fixture();
		const c1 = commit("a.txt", "1\n", "feat: one (#1)", "2027-01-01T00:00:00Z");

		// Merge a feature branch with --no-ff so the branch commit is only on the second parent.
		git(clone, ["switch", "-q", "-c", "feature"]);
		writeFileSync(join(clone, "feat.txt"), "feat\n");
		git(clone, ["add", "feat.txt"]);
		git(clone, ["commit", "-q", "-m", "feat: branch work"], {
			env: { GIT_AUTHOR_DATE: "2027-01-02T00:00:00Z", GIT_COMMITTER_DATE: "2027-01-02T00:00:00Z" },
		});
		const secondParent = git(clone, ["rev-parse", "HEAD"]).toLowerCase();
		git(clone, ["switch", "-q", "main"]);
		git(clone, ["merge", "--no-ff", "-q", "-m", "Merge pull request #2 from test/feature", "feature"], {
			env: { GIT_AUTHOR_DATE: "2027-01-02T01:00:00Z", GIT_COMMITTER_DATE: "2027-01-02T01:00:00Z" },
		});
		const mergeCommit = git(clone, ["rev-parse", "HEAD"]).toLowerCase();
		git(clone, ["push", "-q", "origin", "HEAD:refs/heads/main"]);

		const byRef = await auditRange(clone, { since: c1 });
		expect(byRef.since).toMatchObject({ source: "ref", commit: c1 });
		expect(byRef.commits.map((c) => c.sha)).toEqual([mergeCommit]);

		const byIso = await auditRange(clone, { since: "2027-01-01T12:00:00Z" });
		expect(byIso.since).toMatchObject({ source: "window", commit: null });
		expect(byIso.commits.map((c) => c.sha)).toEqual([mergeCommit]);

		// Second-parent commit is an ancestor of main, but not on first-parent history.
		expect(() => markAudit(clone, secondParent, { clean: true })).toThrow("not on the first-parent history");
		expect(() => markAudit(clone, mergeCommit)).toThrow("specify either --clean or --pr");
		expect(() => markAudit(clone, mergeCommit, { pr: "not-a-url" })).toThrow("must be a GitHub PR URL");
		await expect(auditRange(clone, { since: "not-a-valid-spec" })).rejects.toThrow("neither a duration");

		// Shallow clone refuses automatic watermark resolution but still allows explicit --since.
		const shallow = tempDir();
		git(shallow, ["clone", "-q", "--depth", "1", `file://${bare}`, "."]);
		configure(shallow, GIT_SETTINGS);
		await expect(auditRange(shallow)).rejects.toThrow("shallow clone");
		const shallowWindow = await auditRange(shallow, { since: "24h", now: () => Date.parse("2027-01-02T12:00:00Z") });
		expect(shallowWindow.commits.map((c) => c.sha)).toEqual([mergeCommit]);

		// Split remote (fetch != push) is refused before writing a watermark.
		const fork = tempDir();
		git(fork, ["init", "-q", "--bare", "-b", "main"]);
		git(clone, ["remote", "set-url", "--push", "origin", fork]);
		expect(() => markAudit(clone, mergeCommit, { clean: true })).toThrow("pushes to");
	});

	test("bootstraps via search for quest-plan/audit-*, falls back to REST on nonexistent cited numbers, and resolves rebase-merged PRs", async () => {
		const { clone, commit } = fixture();
		const c1 = commit("a.txt", "1\n", "feat: before audit (#100)", "2027-01-01T01:00:00Z");
		const c2 = commit("b.txt", "2\n", "feat: during audit review (#101)", "2027-01-01T02:00:00Z");
		const c3 = commit("c.txt", "3\n", "fix: upstream ref (#99999)", "2027-01-01T03:00:00Z");
		const c4 = commit("d.txt", "4\n", "feat: rebased commit without number", "2027-01-01T04:00:00Z");

		const bare = git(clone, ["remote", "get-url", "origin"]);
		git(clone, ["remote", "set-url", "origin", "https://github.com/kixel-ai/quest.git"]);
		git(clone, ["config", `url.${bare}.insteadOf`, "https://github.com/kixel-ai/quest.git"]);

		const reader: AuditGitHub = {
			graphql: async (query) => {
				if (query.includes("PriorAuditPr")) {
					return {
						search: {
							nodes: [
								{
									// Unrelated quest-plan branch must be ignored even if returned.
									url: "https://github.com/kixel-ai/quest/pull/110",
									headRefName: "quest-plan/backlog-audit",
									mergedAt: "2027-01-01T05:00:00Z",
									body: "## Summary",
									mergeCommit: { oid: c4 },
								},
								{
									url: "https://github.com/kixel-ai/quest/pull/102",
									headRefName: "quest-plan/audit-2027-01-01",
									mergedAt: "2027-01-01T02:30:00Z",
									body: `## Summary\n\nAudited-Through: ${c1}\n`,
									mergeCommit: { oid: c2 },
								},
							],
						},
					};
				}
				if (query.includes("AuditPulls")) {
					// Simulate GitHub failing the whole batch because #99999 does not exist.
					throw new GitHubGraphQLError(
						["NOT_FOUND"],
						["Could not resolve to an issue or pull request with the number of 99999"],
					);
				}
				if (query.includes("AuditCommitPulls")) {
					return {
						repository: {
							// c0 is c4 (no subject number), c1 is c3 (whose cited #99999 returned 404).
							c0: {
								associatedPullRequests: {
									nodes: [
										{
											number: 104,
											url: "https://github.com/kixel-ai/quest/pull/104",
											title: "feat: rebased PR",
											state: "CLOSED",
											baseRefName: "main",
											headRefName: "quest/m0/rebased",
											mergedAt: null,
											additions: 1,
											deletions: 0,
											changedFiles: 1,
											author: { login: "carol" },
										},
									],
								},
							},
							c1: {
								associatedPullRequests: {
									nodes: [
										{
											number: 105,
											url: "https://github.com/kixel-ai/quest/pull/105",
											title: "fix: rebased PR citing upstream #99999",
											state: "MERGED",
											baseRefName: "main",
											headRefName: "quest/m0/upstream-ref",
											mergedAt: "2027-01-01T03:00:00Z",
											additions: 1,
											deletions: 0,
											changedFiles: 1,
											author: { login: "dave" },
										},
									],
								},
							},
						},
					};
				}
				throw new Error(`unexpected query: ${query}`);
			},
			request: async (path) => {
				if (path.endsWith("/pulls/101")) {
					return new Response(
						JSON.stringify({
							number: 101,
							html_url: "https://github.com/kixel-ai/quest/pull/101",
							title: "feat: during audit review",
							user: { login: "alice" },
							head: { ref: "quest/m0/during" },
							merged_at: "2027-01-01T02:00:00Z",
							additions: 1,
							deletions: 0,
							changed_files: 1,
						}),
						{ status: 200 },
					);
				}
				// #99999 does not exist in this repository: 404 is skipped cleanly.
				return new Response("Not Found", { status: 404 });
			},
		};

		const report = described(auditOutput, await auditRange(clone, { reader: async () => reader }));
		expect(report.since).toMatchObject({
			source: "pr",
			commit: c1,
			pr: "https://github.com/kixel-ai/quest/pull/102",
			outcome: "planned",
		});
		expect(report.commits.map((c) => c.sha)).toEqual([c4, c3, c2]);
		// Both the REST-recovered #101, the rebase-merged #105 (after #99999 returned 404), and queue-closed #104 appear.
		expect(report.pulls.map((p) => [p.number, p.commit, p.author, p.landedAt])).toEqual([
			[104, c4, "carol", "2027-01-01T04:00:00Z"],
			[105, c3, "dave", "2027-01-01T03:00:00Z"],
			[101, c2, "alice", "2027-01-01T02:00:00Z"],
		]);
	});

	test("CLI `quest audit` and `quest audit mark` round-trip cleanly and refuse flags before mark or missing outcome", async () => {
		const { clone, commit } = fixture();
		const c1 = commit("a.txt", "1\n", "feat: init (#1)", "2027-01-02T01:00:00Z");

		// Parent options before `mark` and omitted outcome flags exit 2.
		const misplaced = await run("--root", clone, "audit", "--base", "stable", "mark", c1, "--clean");
		expect(misplaced.code).toBe(2);
		expect(misplaced.stderr).toContain("takes no --base before it");

		const noOutcome = await run("--root", clone, "audit", "mark", c1);
		expect(noOutcome.code).toBe(2);
		expect(noOutcome.stderr).toContain("requires either --clean or --pr");

		const marked = await run("--root", clone, "audit", "mark", c1, "--clean", "--json");
		expect(marked.code).toBe(0);
		expect(described(auditMarkOutput, JSON.parse(marked.stdout))).toMatchObject({
			base: "main",
			commit: c1,
			ref: `${AUDIT_NOTES_PREFIX}/main`,
			outcome: "clean",
		});

		const c2 = commit("b.txt", "2\n", "feat: after mark (#2)", "2027-01-02T02:00:00Z");
		const listed = await run("--root", clone, "audit", "--json");
		expect(listed.code).toBe(0);
		const parsed = described(auditOutput, JSON.parse(listed.stdout)) as Awaited<ReturnType<typeof auditRange>>;
		expect(parsed.since).toMatchObject({ source: "note", commit: c1, outcome: "clean" });
		expect(parsed.commits.map((c) => c.sha)).toEqual([c2]);

		const textOut = await run("--root", clone, "audit");
		expect(textOut.code).toBe(0);
		expect(textOut.stdout).toContain(`base main @ ${c2.slice(0, 12)}, since note ${c1.slice(0, 12)}: 1 commit`);
		expect(textOut.stdout).toContain("feat: after mark (#2)");
	});
});

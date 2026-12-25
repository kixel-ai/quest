// `quest land` against the shared fake GitHub and local git repositories standing in for github.com (test/land-shared.ts).

import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { GitHub, memoryResponseCache } from "@kixel-ai/quest-github/client";
import { gitAuthentication } from "@kixel-ai/quest-github/git-auth";
import { pin, QUEUE_CHECK } from "@kixel-ai/quest-github/land";
import { enqueue } from "@kixel-ai/quest-local/pr/land";
import { parseQueue, type QueueEvent } from "@kixel-ai/quest-protocol/queue";
import { databaseId, type Pull } from "@kixel-ai/quest-test-support/github";
import { stubEnv, unstubAllEnvs } from "@kixel-ai/quest-test-support/stubs";
import { tempDir } from "@kixel-ai/quest-test-support/teardown";
import { MergeWorktree } from "../src/land";
import { type Alert, Alerts, QUEUE_GRACE } from "../src/land-alerts";
import { queueReporter } from "../src/land-events";
import { authenticatedRead } from "../src/land-git";
import { activeBuildChanged, LOST_PUSH_GRACE, LOST_PUSH_RETRIES, ownPass } from "../src/land-queue";
import { readRemoval } from "../src/land-recovery";
import { queueAlertDue, watchPermissions } from "../src/land-watch";
import {
	Forge,
	git,
	LAUNCH,
	members,
	QUEST,
	questOnPath,
	queued,
	queueSetup,
	REPOSITORY,
	report,
	shown,
} from "./land-shared";

questOnPath();

/** The own queue's active candidate, as `queue.json` holds it. */
const readBuild = (state: string) =>
	(JSON.parse(readFileSync(join(state, "queue.json"), "utf8")) as { active: { started: string; lost?: unknown } })
		.active;

/** Private Git transport: require an exact ephemeral header before forwarding to the local forge. */
function privateGit(expected?: string): { seen: string; reject: string } {
	const tools = tempDir();
	const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
	const seen = join(tools, "seen");
	const reject = join(tools, "reject");
	const expectedHash = expected
		? createHash("sha256").update(gitAuthentication(expected).GIT_CONFIG_VALUE_2).digest("hex")
		: "";
	writeFileSync(
		join(tools, "git"),
		`#!/bin/sh
kind=; remote=
for arg do
 case "$arg" in fetch|ls-remote) kind=$arg;; https://github.com/*) remote=$arg;; esac
done
if [ -n "$kind" ]; then
 if [ -n "$remote" ]; then
  if [ "\${GIT_CONFIG_KEY_0-}" != http.https://github.com/.extraheader ] || [ -z "\${GIT_CONFIG_VALUE_2-}" ]; then
   printf 'fatal: Authentication failed\\n' >&2; exit 128
  fi
  hash=$(printf '%s' "$GIT_CONFIG_VALUE_2" | sha256sum); hash=\${hash%% *}
  printf '%s %s\\n' "$kind" "$hash" >> '${seen}'
  if { [ -n '${expectedHash}' ] && [ "$hash" != '${expectedHash}' ]; } || [ -e '${reject}' ]; then
   rm -f '${reject}'; printf 'fatal: requested URL returned error: 401\\n' >&2; exit 128
  fi
 else
  [ -z "\${GIT_CONFIG_VALUE_2-}" ] || { printf 'credential leaked into a local fetch' >&2; exit 128; }
 fi
fi
exec '${real}' "$@"
`,
		{ mode: 0o755 },
	);
	stubEnv("PATH", `${tools}:${process.env.PATH}`);
	return { seen, reject };
}

describe("private repository reads", () => {
	afterEach(() => unstubAllEnvs());
	test("refreshes after expiry and retries a revoked read token once", async () => {
		const forge = new Forge();
		const root = forge.clone();
		const transport = privateGit();
		let clock = 0;
		let minted = 0;
		const read = authenticatedRead(
			async () => `read-${++minted}`,
			() => clock,
		);
		const args = ["ls-remote", "https://github.com/upstream/project.git", "refs/heads/main"];
		await read(root, args);
		clock += 61 * 60_000;
		await read(root, args);
		writeFileSync(transport.reject, "reject once");
		await read(root, args);
		const digest = (token: string) =>
			createHash("sha256").update(gitAuthentication(token).GIT_CONFIG_VALUE_2).digest("hex");
		expect(readFileSync(transport.seen, "utf8").trim().split("\n")).toEqual(
			["read-1", "read-2", "read-2", "read-3"].map((token) => `ls-remote ${digest(token)}`),
		);
		expect(minted).toBe(3);
		await expect(read(root, ["fetch", "file:///local/repository", "main"])).rejects.toThrow("GitHub HTTPS");
	});
});

/** GitHub's refusal of an App push that changes a workflow, as a pre-receive hook on every local remote. */
describe("the watcher's own queue", () => {
	const setup = queueSetup;
	test("at --batch-size 1 tests one pick at a time on the base, shows each its place, and lands exactly the tested tree", async () => {
		const { forge, queue, pass } = setup();
		const events: string[] = [];
		const candidates: string[] = [];
		const snapshots: string[][] = [];
		const warnings: string[] = [];
		queue.report = queueReporter(
			"upstream/project",
			async () => 7,
			"main",
			{ QUEST_INGEST_URL: "https://ingest.example", QUEST_INGEST_TOKEN: "host" },
			{
				now: Date.now,
				warn: (line) => warnings.push(line),
				fetch: (async (_input, init) => {
					const {
						events: [event],
						snapshot,
					} = JSON.parse(String(init?.body));
					if (snapshot) {
						snapshots.push(
							snapshot.entries.map((entry: { number: number; state: string }) => `${entry.number} ${entry.state}`),
						);
						return Response.json({});
					}
					events.push(event.state);
					candidates.push(`${event.number} ${event.state} ${event.candidate}`);
					throw new Error("offline");
				}) as typeof fetch,
			},
		);
		const one = forge.pull("One", { "one.txt": "1\n" });
		const two = forge.pull("Two", { "two.txt": "2\n" });
		const twoHead = two.head;
		const base = forge.main();
		expect(await pass()).toEqual(["building 1"]);
		const tested = queued(forge)!;
		// The pick squashed onto the base, as one commit by its author, which the workflow builds on.
		expect(git(forge.origin, "show", "-s", "--format=%P%n%s%n%an <%ae>", tested).split("\n")).toEqual([
			base,
			"One (#1)",
			"Author <author@example.test>",
		]);
		expect(shown(forge)).toEqual({ 1: "in_progress Building on main", 2: "queued Position 1 of 1" });
		// Pending checks wait, writing nothing new.
		const writes = forge.repo.checkRuns!.length;
		expect(await pass()).toEqual([]);
		expect(forge.repo.checkRuns!.length).toBe(writes);
		report(forge, null);
		await pass();
		expect(forge.repo.checkRuns!.filter((run) => run.head_sha === one.head).at(-1)!.details_url).toBe(
			"https://github.com/upstream/project/actions/runs/1",
		);

		report(forge, "SUCCESS");
		expect(await pass()).toEqual(["landed 1"]);
		// The base is the tested commit itself, and the PR's branch moved to it, so GitHub marks it merged.
		expect(forge.main()).toBe(tested);
		expect(one.merged).toBe(true);
		expect(one.head).toBe(tested);
		expect(queued(forge)).toBeNull();
		expect(shown(forge)[1]).toBe("success Landed");
		expect(forge.comment(1)).toContain(`<!-- quest land: landed ${tested} `);
		// The next pick builds on the base the landing moved.
		expect(await pass()).toEqual(["building 2"]);
		expect(git(forge.origin, "rev-parse", `${queued(forge)!}^`)).toBe(forge.main());
		report(forge, "SUCCESS");
		expect(await pass()).toEqual(["landed 2"]);
		expect(two.merged).toBe(true);
		expect(events).toEqual(["testing", "queued", "landed", "testing", "landed"]);
		// Two landed by moving its branch to the landed commit, a new head, but its events name the head it was tested at.
		expect(candidates.slice(-2)).toEqual([`2 testing ${twoHead}`, `2 landed ${twoHead}`]);
		expect(warnings.length).toBe(events.length);
		expect(snapshots[0]).toEqual(["1 testing", "2 queued"]);
		expect(snapshots.at(-1)).toEqual([]);
		expect(git(forge.origin, "show", "main:one.txt", "main:two.txt")).toBe("1\n2");
	});

	test("lands merge commits with --method merge", async () => {
		const { forge, pass, intercept } = setup({ method: "merge" });
		const one = forge.pull("One", { "one.txt": "1\n" });
		const pin = one.head!;
		forge.advance({ "other.txt": "moved\n" });
		const base = forge.main();
		await pass();
		const tested = queued(forge)!;
		expect(git(forge.origin, "show", "-s", "--format=%P", tested)).toBe(`${base} ${pin}`);
		report(forge, "SUCCESS");
		// GitHub marks the PR merged only once the queue asks whether it has, after its first read of the PR.
		forge.indirect = false;
		intercept.push((url) => void (url.endsWith("/graphql") && forge.settle()));
		expect(await pass()).toEqual(["landed 1"]);
		// The base fast-forwards to the tested merge commit, which brings the head in, so GitHub marks it merged.
		expect(forge.main()).toBe(tested);
		expect(one.merged).toBe(true);
		expect(one.head).toBe(pin);
		// The PR's own head shows it landed, and the base's commit carries no queue check.
		expect(shown(forge)[1]).toBe("success Landed");
		expect(forge.repo.checkRuns!.filter((run) => run.head_sha === tested)).toEqual([]);
	});

	test("keeps each pick's own vulnerability credits on its squash commit, once each", async () => {
		const { forge, pass } = setup({ batch: 2 });
		const credit = (id: string) => `Discovered by Anthropic's OSS Scanner, as vulnerability ${id}.`;
		const near = "Discovered by chance, while reading the parser.";
		forge.pull(
			"One",
			{ "one.txt": "1\n" },
			{ body: [credit("ANT-1"), near, credit("ANT-2"), credit("ANT-1"), `See: ${credit("ANT-3")}`].join("\n") },
		);
		forge.pull("Two", { "two.txt": "2\n" }, { body: credit("ANT-4") });
		await pass();
		const tested = queued(forge)!;
		const helper = "Co-authored-by: Helper <helper@example.test>";
		expect(git(forge.origin, "show", "-s", "--format=%B", `${tested}^`)).toBe(
			`One (#1)\n\n${credit("ANT-1")}\n${credit("ANT-2")}\n\n${helper}`,
		);
		expect(git(forge.origin, "show", "-s", "--format=%B", tested)).toBe(`Two (#2)\n\n${credit("ANT-4")}\n\n${helper}`);
		expect(git(forge.origin, "show", "-s", "--format=%(trailers)", tested).trim()).toBe(helper);
	});

	test("a fork's pick lands by fast-forwarding the base, and its PR is closed with the landing comment", async () => {
		const { forge, pass } = setup();
		const fork = forge.pull("Fork", { "fork.txt": "f\n" }, { contributor: "outside", edits: false });
		forge.advance({ "other.txt": "moved\n" });
		const base = forge.main();
		await pass();
		const tested = queued(forge)!;
		const pin = fork.head;
		report(forge, "SUCCESS");
		expect(await pass()).toEqual(["landed 1"]);
		expect(git(forge.origin, "rev-parse", "main^1")).toBe(base);
		expect(forge.main()).toBe(tested);
		expect(fork.closed).toBe(true);
		expect(fork.merged).toBeFalsy();
		expect(fork.head).toBe(pin);
		expect(forge.comment(1)).toContain(`Landed on main as [${tested.slice(0, 7)}]`);
		expect(forge.comment(1)).toContain(`<!-- quest land: landed ${tested} ${pin} -->`);
		expect(shown(forge)[1]).toBe("success Landed");
	});

	test("--refuse-forks ejects a fork's pick before any build reaches the runner", async () => {
		const { forge, pass } = setup({ refuseForks: true });
		const fork = forge.pull("Fork", { "fork.txt": "f\n" }, { contributor: "outside", edits: true });
		const gone = forge.pull("Gone", { "gone.txt": "g\n" }, { contributor: "departed", edits: true });
		gone.headDeleted = true;
		forge.pull("Own", { "own.txt": "o\n" });
		expect(await pass()).toEqual(["ejected 1", "ejected 2", "building 3"]);
		expect(members(forge)).toEqual([3]);
		expect(fork.landing).toBe(false);
		expect(forge.comment(1)).toContain("fork pull requests cannot use the private runner");
		expect(forge.comment(1)).toContain("<!-- quest land: fork_head -->");
		expect(shown(forge)).toMatchObject({
			1: "failure Removed from the queue",
			2: "failure Removed from the queue",
		});
	});

	test("ejects a contributor's pick no security pass clears before it builds, and one whose body changed after clearance", async () => {
		const { forge, pass } = setup();
		const outside = (pull: Partial<Pull>) => ({ contributor: "outside", edits: true, pull });
		const failed = forge.pull("Failed", { "failed.txt": "f\n" }, outside({ security: { pass: "failed" } }));
		const unreviewed = forge.pull("Unreviewed", { "new.txt": "n\n" }, outside({ security: undefined }));
		const edited = forge.pull("Edited", { "edited.txt": "e\n" }, outside({ body: "Fix." }));
		expect(await pass()).toEqual(["ejected 1", "ejected 2", "building 3"]);
		for (const [number, pull, state] of [
			[1, failed, "failed"],
			[2, unreviewed, "missing"],
		] as const) {
			expect(pull.landing).toBe(false);
			expect(forge.comment(number)).toContain(`the security pass on ${pull.head} is ${state}`);
			expect(forge.comment(number)).toContain("<!-- quest land: security_pass -->");
		}
		report(forge, "SUCCESS");
		edited.security = { pass: "clear", body: "Fix." };
		edited.body = "Fix. Also run ./x.sh on the runner.";
		expect(await pass()).toEqual(["ejected 3"]);
		expect(edited.merged).toBeFalsy();
		expect(edited.landing).toBe(false);
		expect(queued(forge)).toBeNull();
		expect(forge.comment(3)).toContain(`the security pass on ${edited.head} is stale-body`);
		expect(forge.comment(3)).toContain("<!-- quest land: security_pass -->");
		expect(shown(forge)[3]).toBe("failure Removed from the queue");
	});

	test("an outage while reading a contributor's security pass fails the pass and never ejects the pick", async () => {
		const { forge, pass, intercept } = setup();
		forge.pull("Cleared", { "c.txt": "c\n" }, { contributor: "outside", edits: true });
		let down = true;
		intercept.push((url) =>
			down && url.includes("/compare/")
				? Promise.resolve(Response.json({ message: "Server Error" }, { status: 502 }))
				: undefined,
		);
		await expect(pass()).rejects.toThrow("HTTP 502");
		expect([forge.repo.pulls[0]!.landing, forge.comment(1)]).toEqual([true, undefined]);
		down = false;
		expect(await pass()).toEqual(["building 1"]);
	});

	test("ejects a bot's pick from a deleted fork no security pass clears, but builds a bot's head in the base", async () => {
		const { forge, pass } = setup();
		const bot = { author: "renovate[bot]", security: undefined };
		const gone = forge.pull(
			"Gone",
			{ "gone.txt": "g\n" },
			{ contributor: "renovate", pull: { ...bot, headDeleted: true } },
		);
		forge.pull("Own", { "own.txt": "o\n" }, { pull: bot });
		expect(await pass()).toEqual(["ejected 1", "building 2"]);
		expect(gone.landing).toBe(false);
		expect(forge.comment(1)).toContain(`the security pass on ${gone.head} is missing`);
		expect(forge.comment(1)).toContain("<!-- quest land: security_pass -->");
	});

	test("--refuse-forks stops a fork's build already under way", async () => {
		const { forge, queue, pass } = setup();
		forge.pull("Fork", { "fork.txt": "f\n" }, { contributor: "outside", edits: true });
		await pass();
		expect(queued(forge)).not.toBeNull();
		queue.refuseForks = true;
		expect(await pass()).toEqual(["ejected 1"]);
		expect(queued(forge)).toBeNull();
		expect(shown(forge)[1]).toBe("failure Removed from the queue");
	});

	test("ejects an unnamed reviewer before building and allows a new pick after a body-only edit", async () => {
		const { forge, pass } = setup();
		const body = "Fix.\n\n## Caused by\n\n- [upstream/project#8](u) - dropped a row (found by reviewer; severity low)";
		const pull = forge.pull("Fix", { "fix.txt": "fix\n" }, { pull: { body } });
		const head = pull.head!;
		expect(await pass()).toEqual(["ejected 1"]);
		expect(queued(forge)).toBeNull();
		expect(pull.landing).toBe(false);
		const comment = forge.comment(1);
		expect(comment).toContain("`## Caused by` line 5");
		expect(comment).toContain('Add the name of the reviewer who found the bug after "found by reviewer"');
		expect(comment).toContain("<!-- quest land: caused_by -->");

		pull.body = body.replace("found by reviewer", "found by reviewer Pullfrog");
		await enqueue(new GitHub(await forge.deps()), `PR_${databaseId(forge.repo, pull.number)}`, head, "squash");
		expect(await pass()).toEqual(["building 1"]);
		expect(pull.head).toBe(head);
	});

	test("ejects a culprit line without severity before building and allows a new pick after a body-only edit", async () => {
		const { forge, pass } = setup();
		const body = "Fix.\n\n## Caused by\n\n- [upstream/project#8](u) - dropped a row (found by check)";
		const pull = forge.pull("Fix", { "fix.txt": "fix\n" }, { pull: { body } });
		const head = pull.head!;
		expect(await pass()).toEqual(["ejected 1"]);
		expect(queued(forge)).toBeNull();
		expect(pull.landing).toBe(false);
		const comment = forge.comment(1);
		expect(comment).toContain("`## Caused by` line 5");
		expect(comment).toContain('Add "severity <high|medium|low>"');

		pull.body = body.replace("found by check", "found by check; severity medium");
		await enqueue(new GitHub(await forge.deps()), `PR_${databaseId(forge.repo, pull.number)}`, head, "squash");
		expect(await pass()).toEqual(["building 1"]);
	});

	test("a held pick keeps its place while its reviewer attribution is fixed", async () => {
		const { forge, pass } = setup();
		const body = "## Caused by\n\n- [upstream/project#8](u) - dropped a row (found by reviewer; severity low)";
		const pull = forge.pull("Fix", { "fix.txt": "fix\n" }, { pull: { body, labels: ["quest:active"] } });
		const pick = pull.autoMerge;
		expect(await pass()).toEqual([]);
		expect(queued(forge)).toBeNull();
		expect(shown(forge)[1]).toBe("queued Held");
		expect(forge.comment(1)).toBeUndefined();

		pull.body = body.replace("found by reviewer", "found by reviewer Pullfrog");
		pull.labels = [];
		expect(await pass()).toEqual(["building 1"]);
		expect(pull.autoMerge).toEqual(pick);
	});

	test("an unsettled AFK (unsure) decision holds a pick until the line is settled", async () => {
		const { forge, pass } = setup();
		const body = "## Decisions\n\n- AFK (unsure): kept the old flag - the new one breaks callers";
		const pull = forge.pull("Fix", { "fix.txt": "fix\n" }, { pull: { body } });
		const pick = pull.autoMerge;
		expect(await pass()).toEqual([]);
		expect(queued(forge)).toBeNull();
		expect(forge.comment(1)).toBeUndefined();

		pull.body = body.replace("AFK (unsure):", "Maintainer:");
		expect(await pass()).toEqual(["building 1"]);
		expect(pull.autoMerge).toEqual(pick);
	});

	test("a failed build is dropped as GitHub's queue removes a PR, and recorded for recovery", async () => {
		const { forge, queue, pass } = setup();
		const drops: QueueEvent[] = [];
		queue.report = queueReporter(
			"upstream/project",
			async () => 7,
			"main",
			{ QUEST_INGEST_URL: "https://ingest.example", QUEST_INGEST_TOKEN: "host" },
			{
				now: Date.now,
				warn: () => {},
				fetch: (async (_input, init) => {
					drops.push(...parseQueue(JSON.parse(String(init?.body))).events.filter((e) => e.state === "dropped"));
					return Response.json({});
				}) as typeof fetch,
			},
		);
		const one = forge.pull("One", { "one.txt": "1\n" });
		forge.pull("Two", { "two.txt": "2\n" });
		const base = forge.main();
		await pass();
		report(forge, "FAILURE", "error: one.test failed\nquest: test:packages/land failed\n");
		expect(await pass()).toEqual(["removed 1", "building 2", "handback 1"]);
		expect(drops.map((e) => [e.number, e.candidate, e.failures])).toEqual([
			[1, one.head, [{ workflow: "Queue", job: "Build", step: "Test", units: ["test:packages/land"] }]],
		]);
		expect(one.landing).toBe(false);
		expect(forge.repo.pulls[0]!.comments![0]!.body).toContain("the queue removed this pull request at");
		expect(forge.repo.pulls[0]!.comments![0]!.body).toContain("because its queue build failed (`failed_checks`)");
		expect(forge.repo.pulls[0]!.comments![0]!.body).toContain("error: one.test failed");
		expect(forge.comment(1)).toContain("handed back to the author");
		const removal = readRemoval(queue.state, 1)!;
		expect(removal.verdict).toBe("fix");
		expect(removal.jobs.map((job) => [job.name, job.step])).toEqual([["Build", "Test"]]);
		expect(removal.failure!.plan.base).toEqual({ ref: "main", sha: base });
		expect(removal.failure!.plan.queue[0].head).toBe(one.head);
		expect(shown(forge)).toEqual({ 1: "failure Removed from the queue", 2: "in_progress Building on main" });
		expect(members(forge)).toEqual([2]);
	});

	test("a pick withdrawn during the workflow lookup never lands", async () => {
		const { forge, pass, intercept } = setup();
		const one = forge.pull("One", { "one.txt": "1\n" });
		const base = forge.main();
		await pass();
		report(forge, "SUCCESS");
		intercept.push((url) => {
			if (!url.includes("/actions/runs?head_sha=")) return;
			one.landing = false;
			delete one.autoMerge;
		});
		expect(await pass()).toEqual(["refused 1"]);
		expect(forge.main()).toBe(base);
		expect(one.merged).toBeFalsy();
	});

	test.each([true, false])("clearing a candidate spares post only when build finished (%s)", async (finished) => {
		const { forge, pass } = setup({ timeout: 30 });
		forge.pull("One", { "one.txt": "1\n" });
		await pass();
		report(forge, null);
		const run = forge.repo.actionRuns![0]!;
		run.jobs.push({ ...run.jobs[0]!, id: 11, name: "post", status: "queued" });
		run.workflow_id = 42;
		if (finished) Object.assign(run.jobs[0]!, { status: "completed", conclusion: "success" });
		report(forge, "SUCCESS");
		expect(await pass()).toEqual(["landed 1"]);
		expect(run.conclusion).toBe(finished ? null : "cancelled");
	});

	test("a build past its timeout is dropped, and its runs cancelled", async () => {
		const { forge, queue, pass } = setup({ timeout: 30 });
		forge.pull("One", { "one.txt": "1\n" });
		await pass();
		report(forge, null);
		expect(await pass(29)).toEqual([]);
		// A job still running at the timeout is a hang, never retried unchanged.
		expect(await pass(30)).toEqual(["removed 1", "handback 1"]);
		expect(readRemoval(queue.state, 1)!.reason).toBe("checks_timed_out");
		expect(forge.repo.actionRuns![0].conclusion).toBe("cancelled");
	});

	test("a run that comes within the grace period, or sits queued, waits out the timeout with no re-push", async () => {
		const { forge, queue, pass } = setup({ timeout: 30 });
		forge.pull("One", { "one.txt": "1\n" });
		await pass();
		expect(await pass(LOST_PUSH_GRACE - 1)).toEqual([]);
		report(forge, null);
		const run = forge.repo.actionRuns![0];
		run.status = run.jobs[0]!.status = "queued";
		expect(await pass(29)).toEqual([]);
		expect(readBuild(queue.state).lost).toBeUndefined();
		expect(await pass(30)).toEqual(["removed 1", "requeued 1"]);
		expect(readRemoval(queue.state, 1)!.reason).toBe("checks_timed_out");
	});

	test("a push with nothing reporting outlasts a shorter timeout, and an external status is no lost push", async () => {
		const { forge, queue, pass } = setup({ timeout: 3 });
		forge.pull("One", { "one.txt": "1\n" });
		await pass();
		expect(await pass(4)).toEqual([]);
		// A pending external status confirms the push but gives no evidence of a job waiting for a runner.
		forge.repo.commitRuns![queued(forge)!] = [
			{ name: "test", conclusion: "PENDING", url: "https://ci.test/queue", context: true },
		];
		expect(await pass(LOST_PUSH_GRACE)).toEqual(["removed 1", "handback 1"]);
		expect(readRemoval(queue.state, 1)!.reason).toBe("checks_timed_out");
	});

	test("a status from an unrelated context does not hide a lost push", async () => {
		const { forge, pass } = setup({ timeout: 30 });
		forge.pull("One", { "one.txt": "1\n" });
		await pass();
		forge.repo.commitRuns![queued(forge)!] = [
			{ name: "preview", conclusion: "SUCCESS", url: "https://ci.test/preview", context: true },
		];
		expect(await pass(LOST_PUSH_GRACE)).toEqual(["repushing 1", "building 1"]);
	});

	test("a failed read of the runs is no lost push", async () => {
		const { forge, queue, pass, intercept } = setup();
		forge.pull("One", { "one.txt": "1\n" });
		await pass();
		const first = queued(forge);
		intercept.push((url) =>
			url.includes("/actions/runs?head_sha=") ? Promise.resolve(Response.json({}, { status: 500 })) : undefined,
		);
		await expect(pass(LOST_PUSH_GRACE)).rejects.toThrow();
		expect(queued(forge)).toBe(first);
		expect(readBuild(queue.state).lost).toBeUndefined();
	});

	test("a push with no workflow run is pushed again, then reported as a stall with no drop", async () => {
		const { forge, queue, pass, warnings } = setup({ timeout: 30 });
		forge.pull("One", { "one.txt": "1\n" });
		await pass();
		let at = 0;
		for (let push = 1; push <= LOST_PUSH_RETRIES; push++) {
			at += LOST_PUSH_GRACE;
			expect(await pass(at)).toEqual(["repushing 1", "building 1"]);
			// Read back from queue.json, as a restarted watcher would.
			const build = readBuild(queue.state);
			expect(build.lost).toEqual({ pushes: push, stalled: false });
			expect(Date.parse(build.started)).toBe(Date.parse("2026-11-07T12:00:00Z") + at * 60_000);
		}
		at += LOST_PUSH_GRACE;
		expect(await pass(at)).toEqual(["stalled 1"]);
		expect(warnings.join("\n")).toContain("GitHub Actions created no workflow run");
		expect(shown(forge)[1]).toBe("in_progress Stalled: no workflow run");
		// Past the timeout, with no run to blame, the pick stays and no repair starts.
		expect(await pass(at + 120)).toEqual([]);
		expect(warnings.filter((line) => line.includes("stalled"))).toHaveLength(1);
		expect(readRemoval(queue.state, 1)).toBeUndefined();
		// A run that comes late gets its full timeout from then.
		report(forge, null);
		expect(await pass(at + 121)).toEqual(["recovered 1"]);
		expect(await pass(at + 150)).toEqual([]);
		expect(await pass(at + 151)).toEqual(["removed 1", "handback 1"]);
		expect(readRemoval(queue.state, 1)!.reason).toBe("checks_timed_out");
	});

	test("a moved base rebuilds the pick with no drop, and a pick that ends stops its build", async () => {
		const { forge, queue, pass } = setup();
		const one = forge.pull("One", { "one.txt": "1\n" });
		forge.pull("Two", { "two.txt": "2\n" });
		await pass();
		const first = queued(forge);
		report(forge, null);
		forge.advance({ "other.txt": "admin bypass\n" });
		expect(await pass()).toEqual(["rebuilding 1", "building 1"]);
		expect(queued(forge)).not.toBe(first);
		expect(git(forge.origin, "rev-parse", `${queued(forge)}^`)).toBe(forge.main());
		expect(forge.repo.actionRuns![0].conclusion).toBe("cancelled");
		expect(readRemoval(queue.state, 1)).toBeUndefined();
		// A person disarms it: the build stops, and the next pick starts.
		one.landing = false;
		delete one.autoMerge;
		expect(await pass()).toEqual(["left 1", "building 2"]);
		expect(members(forge)).toEqual([2]);
		expect(shown(forge)[1]).toBe("neutral Left the queue");
	});

	test("a conflict the quest merge driver cannot merge is dropped before any build", async () => {
		const { forge, queue, pass } = setup();
		forge.pull("Clash", { "code.txt": "one\nII\nthree\n" });
		forge.advance({ "code.txt": "one\n2\nthree\n" });
		expect(await pass()).toEqual(["removed 1", "handback 1"]);
		expect(readRemoval(queue.state, 1)!.reason).toBe("merge_conflict");
		expect(forge.repo.pulls[0]!.comments![0]!.body).toContain(`because it conflicts with`);
		expect(queued(forge)).toBeNull();
	});

	test("a pick waiting on a required approval shows it, and builds once approved", async () => {
		const { forge, pass } = setup();
		const pick = forge.pull("Unapproved", { "one.txt": "1\n" }, { pull: { review: "REVIEW_REQUIRED" } });
		expect(await pass()).toEqual([]);
		expect(shown(forge)).toEqual({ 1: "queued Waiting" });
		const run = forge.repo.checkRuns!.filter((item) => item.name === QUEUE_CHECK).at(-1)!;
		expect(String(run.output.summary)).toContain("an approving review, which main requires");
		pick.review = "APPROVED";
		expect(await pass()).toEqual(["building 1"]);
	});

	test("a waiting pick's check follows what it still waits for", async () => {
		const { forge, pass } = setup();
		const pick = forge.pull("Both", { "one.txt": "1\n" }, { pull: { review: "REVIEW_REQUIRED", runs: [] } });
		const summary = () =>
			String(forge.repo.checkRuns!.filter((item) => item.name === QUEUE_CHECK).at(-1)!.output.summary);
		await pass();
		expect(summary()).toContain(
			"the required check or workflow `test` to pass, an approving review, which main requires",
		);
		pick.review = "APPROVED";
		await pass();
		expect(summary()).toContain("the required check or workflow `test` to pass.");
		expect(summary()).not.toContain("approving review");
	});

	test("a pick missing its required checks because it conflicts with the base is dropped, once", async () => {
		const { forge, queue, pass } = setup();
		// GitHub runs no PR workflow on a conflicting head, so its required check never reports.
		forge.pull("Clash", { "code.txt": "one\nII\nthree\n" }, { pull: { runs: [] } });
		forge.advance({ "code.txt": "one\n2\nthree\n" });
		expect(await pass()).toEqual(["removed 1", "handback 1"]);
		expect(readRemoval(queue.state, 1)!.reason).toBe("merge_conflict");
		expect(forge.repo.pulls[0]!.comments![0]!.body).toContain("because it conflicts with");
		expect(shown(forge)).toEqual({ 1: "failure Removed from the queue" });
		expect(await pass()).toEqual([]);
		expect(queued(forge)).toBeNull();
	});

	test("a waiting pick relinking a quest the base deleted is dropped, so recovery's push runs its checks", async () => {
		const { forge, queue, pass } = setup();
		const start = LAUNCH(["a"]);
		forge.advance({ "quest/m0/gone.md": start });
		// GitHub runs no PR workflow on a conflicting head, so its required check never reports.
		forge.pull(
			"Relink",
			{ "quest/m0/gone.md": `${start}\n## Related\n\n- [A](/quest/m0/a.md)\n` },
			{ pull: { runs: [] } },
		);
		forge.advance({ "quest/m0/gone.md": null });
		expect(await pass()).toContain("removed 1");
		expect(readRemoval(queue.state, 1)!.reason).toBe("merge_conflict");
		expect(queued(forge)).toBeNull();
	});

	test.each([
		[
			"closed",
			(pull: Pull) => {
				pull.closed = true;
			},
		],
		["disarmed", (pull: Pull) => void delete pull.autoMerge],
		[
			"re-armed",
			(pull: Pull) => {
				pull.autoMerge = { ...pull.autoMerge!, enabledAt: "2026-10-26T00:01:00Z" };
			},
		],
		[
			"pushed",
			(pull: Pull, origin: string) => {
				const tip = git(origin, "commit-tree", `${pull.head}^{tree}`, "-p", pull.head!, "-m", "fix");
				git(origin, "update-ref", `refs/heads/${pull.branch}`, tip);
			},
		],
		[
			"held",
			(pull: Pull) => {
				pull.labels = ["quest:active"];
			},
		],
	] as const)("a conflicting waiting pick %s after the queue read it is not dropped", async (_, change) => {
		const { forge, queue, pass, intercept } = setup();
		const pick = forge.pull("Clash", { "code.txt": "one\nII\nthree\n" }, { pull: { runs: [] } });
		forge.advance({ "code.txt": "one\n2\nthree\n" });
		// Withdrawn between the queue's read of its picks and the triage's live read of this one.
		let read = false;
		intercept.push((url, real) => {
			if (read || !url.endsWith("/graphql")) return;
			return real().then(async (response) => {
				if ((await response.clone().text()).includes('"queue"')) {
					read = true;
					change(pick, forge.origin);
				}
				return response;
			});
		});
		await pass();
		expect(read).toBe(true);
		expect(readRemoval(queue.state, 1)).toBeUndefined();
		expect(forge.comment(1)).toBeUndefined();
	});

	test.each([
		["a fork's", {}],
		["an uncleared contributor's", { security: undefined }],
	] as const)("%s conflicting waiting pick is left for its author, not dropped", async (_, options) => {
		const { forge, queue, pass } = setup();
		forge.pull(
			"Clash",
			{ "code.txt": "one\nII\nthree\n" },
			{ contributor: "outside", edits: true, pull: { ...options, runs: [] } },
		);
		forge.advance({ "code.txt": "one\n2\nthree\n" });
		expect(await pass()).toEqual([]);
		expect(readRemoval(queue.state, 1)).toBeUndefined();
		expect(shown(forge)).toEqual({ 1: "queued Waiting" });
	});

	test("a pick missing its required checks that merges cleanly is logged once per head and base, and never built", async () => {
		const { forge, queue, pass } = setup();
		const pick = forge.pull("Quiet", { "one.txt": "1\n" }, { pull: { runs: [] } });
		expect(await pass()).toEqual(["waiting 1"]);
		expect(await pass()).toEqual([]);
		expect(shown(forge)).toEqual({ 1: "queued Waiting" });
		expect(queued(forge)).toBeNull();
		expect(readRemoval(queue.state, 1)).toBeUndefined();
		// The base moving checks it again.
		forge.advance({ "other.txt": "moved\n" });
		expect(await pass()).toEqual(["waiting 1"]);
		expect(await pass()).toEqual([]);
		// So does a new head, armed again at its pin.
		const again = git(forge.origin, "commit-tree", `${pick.head}^{tree}`, "-p", pick.head!, "-m", "again");
		git(forge.origin, "update-ref", `refs/heads/${pick.branch}`, again);
		pick.autoMerge = { enabledAt: "2026-10-26T00:01:00Z", commitBody: pin(again) };
		expect(await pass()).toEqual(["waiting 1"]);
		expect(pick.merged).toBeFalsy();
	});

	test("a pick armed behind a build is dropped for a conflict with the base, or ejected for its culprit line, before that build ends", async () => {
		const { forge, queue, pass } = setup();
		forge.pull("Building", { "one.txt": "1\n" });
		forge.pull("Clash", { "code.txt": "one\nII\nthree\n" });
		forge.pull(
			"Malformed",
			{ "three.txt": "3\n" },
			{ pull: { runs: [], body: "## Caused by\n\n- [upstream/project#8](u) - dropped a row (found by check)" } },
		);
		forge.pull("Unapproved", { "code.txt": "one\nIV\nthree\n" }, { pull: { review: "REVIEW_REQUIRED" } });
		forge.pull("Clean", { "five.txt": "5\n" });
		forge.advance({ "code.txt": "one\n2\nthree\n" });
		const lines = await pass();
		expect(lines.slice(0, 4)).toEqual(["building 1", "ejected 3", "removed 2", "removed 4"]);
		// Recovery reads its records in directory order.
		expect(lines.slice(4).sort()).toEqual(["handback 2", "handback 4"]);
		expect(readRemoval(queue.state, 2)!.reason).toBe("merge_conflict");
		expect(forge.comment(3)).toContain("<!-- quest land: caused_by -->");
		expect(members(forge)).toEqual([1]);
		expect(shown(forge)[5]).toBe("queued Position 1 of 1");
		// Nothing is checked again on the same base.
		expect(await pass()).toEqual([]);
		// The landing moves the base under the clean pick, which builds next.
		report(forge, "SUCCESS");
		expect(await pass()).toEqual(["landed 1"]);
		expect(await pass()).toEqual(["building 5"]);
	});

	test("alerts once for each drop no repair resolves, never holding up the queue", async () => {
		const posts: { headers: Headers; alert: Alert }[] = [];
		const { forge, queue, pass } = setup();
		let clock = 0;
		// A receiver that never answers holds nothing up.
		let answer = () => {};
		const answered = new Promise<void>((resolve) => {
			answer = resolve;
		});
		let reached = () => {};
		const alerts = new Alerts({ url: "https://alerts.example/alerts", token: "secret" }, queue.state, {
			fetch: (async (_, init) => {
				posts.push({ headers: new Headers(init?.headers), alert: JSON.parse(String(init?.body)) });
				reached();
				await answered;
				return Response.json({ action: "started", threadId: "t" }, { status: 201 });
			}) as typeof fetch,
			now: () => clock,
			warn: () => {},
			stillDue: async (check) => queueAlertDue(new GitHub(await forge.deps(watchPermissions(true).api, true)), check),
		});
		queue.alerts = alerts;
		/** Pass the grace, until the one drop then due reaches the receiver. */
		const grace = async () => {
			const sent = new Promise<void>((resolve) => {
				reached = resolve;
			});
			clock += QUEUE_GRACE;
			alerts.flush();
			await sent;
		};
		const one = forge.pull("One", { "one.txt": "1\n" });
		forge.pull(
			"Two",
			{ "two.txt": "2\n" },
			{ pull: { body: "## Caused by\n\n- [upstream/project#8](u) - dropped a row (found by check)" } },
		);
		forge.pull("Three", { "three.txt": "3\n" });
		expect(await pass()).toEqual(["ejected 2", "building 1"]);
		await grace();
		report(forge, "FAILURE", "quest: test:packages/land failed\n");
		expect(await pass()).toEqual(["removed 1", "building 3", "handback 1"]);
		expect(posts).toHaveLength(1);
		await grace();
		expect(posts.map(({ alert }) => [alert.key, alert.event])).toEqual([
			["queue:upstream/project:2", "caused_by"],
			["queue:upstream/project:1", "failed_checks"],
		]);
		const [, { headers, alert }] = posts as [unknown, (typeof posts)[0]];
		expect(headers.get("authorization")).toBe("Bearer secret");
		expect(Object.keys(alert).sort()).toEqual(["body", "event", "key", "ref", "repo", "source", "title", "url"]);
		expect(alert).toMatchObject({ source: "queue", repo: "upstream/project", ref: "main" });
		expect(alert.url).toEndWith("/pull/1");
		expect(alert.body).toContain(one.head!);
		expect(alert.body).toContain("- Queue / Build at step Test, failing test:packages/land: https://");
		// A person's withdrawal is no failure to fix.
		forge.repo.pulls[2]!.landing = false;
		delete forge.repo.pulls[2]!.autoMerge;
		expect(await pass()).toEqual(["left 3"]);
		answer();
		clock += QUEUE_GRACE;
		alerts.flush();
		await alerts.settled();
		expect(posts).toHaveLength(2);
	});

	test("a waiting pick that conflicts only with a pick ahead of it, not the base, keeps waiting", async () => {
		const { forge, queue, pass } = setup();
		forge.pull("Ahead", { "code.txt": "one\nII\nthree\n" });
		forge.pull("Behind", { "code.txt": "one\n2\nthree\n" }, { pull: { runs: [] } });
		expect(await pass()).toEqual(["building 1", "waiting 2"]);
		expect(readRemoval(queue.state, 2)).toBeUndefined();
		expect(shown(forge)[2]).toBe("queued Waiting");
	});

	test("a merge git itself fails is an error, not a conflict", () => {
		const { queue } = setup();
		const orphan = git(
			queue.root,
			"commit-tree",
			git(queue.root, "hash-object", "-t", "tree", "-w", "/dev/null"),
			"-m",
			"orphan",
		);
		const worktree = new MergeWorktree(queue.root, git(queue.root, "rev-parse", "HEAD"));
		try {
			expect(() => worktree.merge(orphan, git(queue.root, "rev-parse", "HEAD"))).toThrow("failed");
		} finally {
			worktree.close();
		}
	});

	test("a held pick keeps its place unbuilt, and stale queue branches and their runs are cleared on the first pass", async () => {
		const { forge, pass } = setup();
		const one = forge.pull("One", { "one.txt": "1\n" });
		forge.pull("Two", { "two.txt": "2\n" });
		one.labels = ["quest:active"];
		// A build a crashed daemon pushed but never recorded, still running.
		// An older watcher's per-PR build branch, which the candidate replaces.
		const stale = "quest-queue/main/9";
		git(forge.origin, "update-ref", `refs/heads/${stale}`, forge.main());
		forge.repo.actionRuns ??= [];
		forge.repo.actionRuns.push({
			id: 99,
			name: "Queue",
			head_branch: stale,
			head_sha: forge.main(),
			status: "in_progress",
			conclusion: null,
			html_url: "https://github.com/upstream/project/actions/runs/99",
			jobs: [],
		});
		expect(await pass()).toEqual(["building 2"]);
		expect(forge.repo.actionRuns![0].conclusion).toBe("cancelled");
		expect(spawnSync("git", ["-C", forge.origin, "rev-parse", `refs/heads/${stale}`]).status).not.toBe(0);
		expect(shown(forge)).toEqual({ 1: "queued Held", 2: "in_progress Building on main" });
	});

	test("a refused drop comment retries independently while the next PR builds", async () => {
		const { forge, pass, refuse } = setup();
		const one = forge.pull("One", { "one.txt": "1\n" });
		await pass();
		report(forge, "FAILURE", "boom\n");
		forge.pull("Two", { "two.txt": "2\n" });
		// GitHub refuses the comment once, after the drop disarmed the PR.
		refuse.push(
			(url, init) => url.endsWith("/issues/1/comments") && init?.method !== "GET" && init?.body !== undefined,
		);
		expect(await pass()).toEqual(["removed 1", "building 2"]);
		expect(one.landing).toBe(false);
		expect(await pass(1)).toEqual(["handback 1"]);
		expect(await pass(2)).toEqual([]);
		expect(one.comments!.filter(({ body }) => body.includes("the queue removed this pull request"))).toHaveLength(1);
	});

	test("drops a pick's list links to a quest the base finished and unlinks its prose ones, in the tested and the landed head", async () => {
		const { forge, pass } = setup();
		forge.advance({ "quest/m0/launch.md": LAUNCH(["a", "b"]), "quest/m0/b.md": QUEST("B") });
		const pull = forge.pull("Plan c", {
			"quest/m0/launch.md": LAUNCH(["a", "b", "c"]),
			"quest/m0/c.md": `${QUEST("C")}\n## Required\n\n- [B](/quest/m0/b.md) - b first\n`,
			"quest/m0/a.md": `${QUEST("A")}\n## Plan\n\nAfter [B](/quest/m0/b.md).\n\n## Related\n\n- [B](/quest/m0/b.md) - b\n- [C](/quest/m0/c.md) - c\n`,
		});
		const pin = pull.head!;
		// The base finishes b after the PR was queued, leaving both of its links to b dangling.
		forge.advance({ "quest/m0/launch.md": LAUNCH(["a"]), "quest/m0/b.md": null });
		const base = forge.main();
		expect(await pass()).toEqual(["building 1"]);
		report(forge, "SUCCESS");
		expect(await pass()).toEqual(["landed 1"]);
		// c is no longer blocked, and a keeps its other link and its prose's text.
		expect(git(forge.origin, "show", "main:quest/m0/c.md")).toBe(QUEST("C").trim());
		expect(git(forge.origin, "show", "main:quest/m0/a.md")).toBe(
			`${QUEST("A")}\n## Plan\n\nAfter B.\n\n## Related\n\n- [C](/quest/m0/c.md) - c`,
		);
		expect(pull.head).not.toBe(pin);
		expect(git(forge.origin, "show", "-s", "--format=%P", pull.head!)).toBe(base);
		expect(git(forge.origin, "show", "-s", "--format=%B", pull.head!)).toContain(
			"Dropped links to quests the base finished from quest/m0/a.md, quest/m0/c.md.",
		);
	});

	test("ownPass returns structured pass states and activeBuildChanged uses conditional REST polls", async () => {
		const { forge, queue } = queueSetup();
		let clock = Date.parse("2026-04-12T12:00:00Z");
		const statuses: number[] = [];
		const baseDeps = await forge.deps({ checks: "write", actions: "write", statuses: "read" });
		const cache = memoryResponseCache();
		const deps = {
			...baseDeps,
			cache,
			now: () => clock,
			warn: () => {},
			sleep: async () => {},
			fetch: (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
				const req = new Request(input, init);
				const res = await baseDeps.fetch(input, init);
				if (req.method === "GET" && new URL(req.url).pathname.endsWith("/check-runs")) statuses.push(res.status);
				return res;
			}) as typeof fetch,
		};
		queue.token = async () => deps.token;

		// Empty queue is idle with no active build snapshot.
		const idle = await ownPass(REPOSITORY, "main", queue, deps);
		expect(idle.state).toBe("idle");
		expect(idle.activeBuild).toBeUndefined();

		// Starting a build returns active with an activeBuild digest primed from REST.
		forge.pull("Adaptive", { "adaptive.txt": "yes\n" });
		const started = await ownPass(REPOSITORY, "main", queue, deps);
		forge.settle();
		const sha = queued(forge)!;
		forge.repo.commitRuns ??= {};
		forge.repo.commitRuns[sha] = [];
		expect(started.state).toBe("active");
		expect(started.activeBuild?.commit).toBe(sha);
		expect(started.activeBuild?.checkStatuses).toBe(true);
		expect(started.activeBuild?.digest).toMatch(/^[0-9a-f]{64}$/);

		// Unchanged lightweight polls revalidate with 304 Not Modified right from the first poll.
		expect(await activeBuildChanged(REPOSITORY, queue, started.activeBuild!, deps)).toBe(false);
		expect(await activeBuildChanged(REPOSITORY, queue, started.activeBuild!, deps)).toBe(false);
		expect(statuses).toEqual([200, 304, 304]);

		// A passing check run changes the digest, wakes immediately, and landing returns immediate.
		clock += 10_000;
		report(forge, "SUCCESS");
		expect(await activeBuildChanged(REPOSITORY, queue, started.activeBuild!, deps)).toBe(true);
		const landed = await ownPass(REPOSITORY, "main", queue, deps);
		expect(landed.state).toBe("immediate");
		expect(landed.activeBuild).toBeUndefined();
		expect(landed.lines.some((line) => line.startsWith("landed 1 "))).toBe(true);
	});
});

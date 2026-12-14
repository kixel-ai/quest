// `quest land` against the shared fake GitHub and local git repositories standing in for github.com (test/land-shared.ts).

import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, describe, expect, test } from "bun:test";

import { authenticatedRead } from "../packages/cli/src/land-git";
import { enqueue, MergeWorktree } from "../packages/cli/src/land";
import { GitHub } from "../packages/core/src/github/client";
import { gitAuthentication } from "../packages/core/src/github/git-auth";
import {
	carriedBy,
	REQUEUE_LIMIT,
	historyPath,
	saveRound,
	type Round,
	stopReason,
	stopRule,
} from "../packages/cli/src/land-fixer";
import { activeBuildChanged, LOST_PUSH_GRACE, LOST_PUSH_RETRIES, ownPass } from "../packages/cli/src/land-queue";
import { pin, QUEUE_CHECK } from "../packages/core/src/github/land";
import { memoryResponseCache } from "../packages/cli/src/land-daemon";
import { REPOSITORY } from "./land-shared";
import { readRemoval } from "../packages/cli/src/land-watch-fix";
import type {} from "../packages/cli/src/land-watch-fix";
import { createHash } from "node:crypto";
import { tempDir } from "./fixture";
import { stubEnv, unstubAllEnvs } from "./stubs";
import { databaseId, type Pull } from "./github";
import {
	git,
	QUEST,
	LAUNCH,
	Forge,
	fixerFixture,
	fixedScript,
	members,
	queued,
	report,
	shown,
	queueSetup,
	questOnPath,
} from "./land-shared";
import { queueReporter } from "../packages/cli/src/land-events";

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
		? createHash("sha256").update(gitAuthentication(expected).GIT_CONFIG_VALUE_0).digest("hex")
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
  if [ "\${GIT_CONFIG_KEY_0-}" != http.https://github.com/.extraheader ] || [ -z "\${GIT_CONFIG_VALUE_0-}" ]; then
   printf 'fatal: Authentication failed\\n' >&2; exit 128
  fi
  hash=$(printf '%s' "$GIT_CONFIG_VALUE_0" | sha256sum); hash=\${hash%% *}
  printf '%s %s\\n' "$kind" "$hash" >> '${seen}'
  if { [ -n '${expectedHash}' ] && [ "$hash" != '${expectedHash}' ]; } || [ -e '${reject}' ]; then
   rm -f '${reject}'; printf 'fatal: requested URL returned error: 401\\n' >&2; exit 128
  fi
 else
  [ -z "\${GIT_CONFIG_VALUE_0-}" ] || { printf 'credential leaked into a local fetch' >&2; exit 128; }
 fi
fi
exec '${real}' "$@"
`,
		{ mode: 0o755 },
	);
	stubEnv("PATH", `${tools}:${process.env.PATH}`);
	return { seen, reject };
}

describe.skipIf(process.platform === "win32")("private repository reads", () => {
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
			createHash("sha256").update(gitAuthentication(token).GIT_CONFIG_VALUE_0).digest("hex");
		expect(readFileSync(transport.seen, "utf8").trim().split("\n")).toEqual(
			["read-1", "read-2", "read-2", "read-3"].map((token) => `ls-remote ${digest(token)}`),
		);
		expect(minted).toBe(3);
		await expect(read(root, ["fetch", "file:///local/repository", "main"])).rejects.toThrow("GitHub HTTPS");
	});
});

/** GitHub's refusal of an App push that changes a workflow, as a pre-receive hook on every local remote. */
function refuseWorkflows(forge: Forge): void {
	const hook = join(forge.origin, "hooks", "pre-receive");
	writeFileSync(
		hook,
		`#!/bin/sh
while read -r old new ref; do
	if [ -n "$(git diff --name-only "$old" "$new" -- .github/workflows)" ]; then
		echo "refusing to allow a GitHub App to create or update workflow without workflows permission" >&2
		exit 1
	fi
done
`,
		{ mode: 0o755 },
	);
}

test.skipIf(process.platform === "win32")("hands back a fix whose workflow push GitHub refuses", async () => {
	const fixture = await fixerFixture(fixedScript(), { conflict: true, workflowBase: true });
	await fixture.finished;
	refuseWorkflows(fixture.forge);
	expect(await fixture.collect()).toEqual(["handback 1"]);
	expect(fixture.forge.comment(1)).toContain("without workflows permission");
	expect(fixture.pull.head).toBe(fixture.head);
});

describe("land fixer stop rules", () => {
	const round = (outcome: Round["outcome"], failure = "test a"): Round => ({
		job: `job-${outcome}-${failure}`,
		outcome,
		before: "h",
		failure,
	});
	test("keeps going while each round changes something", () => {
		expect(stopRule([], round("fixed"))).toBeUndefined();
		// A conflict on a moved base is a new failure; so is another test failing after a fix.
		expect(stopRule([round("merged", "conflict with b1")], round("fixed", "conflict with b2"))).toBeUndefined();
		expect(stopRule([round("fixed", "test a")], round("fixed", "test b"))).toBeUndefined();
		// Only right after a fix: a failure fixed two rounds back may recur.
		expect(
			stopRule([round("fixed", "test a"), round("fixed", "test b")], round("fixed", "test a")),
		).toBeUndefined();
		// A fixer's own handback needs no rule.
		expect(stopRule([round("fixed")], round("handback"))).toBeUndefined();
	});
	test("hands back a round with no new commit for a failure that isn't flaky", () => {
		expect(stopRule([], round("unchanged"))).toBe("unchanged");
	});
	test("hands back the failure a fix addressed recurring right after it, through flaky rounds", () => {
		expect(stopRule([round("fixed")], round("fixed"))).toBe("repeated");
		expect(stopRule([round("merged", "conflict with b1")], round("fixed", "conflict with b1"))).toBe("repeated");
		expect(stopRule([round("fixed"), round("flaky", "test b")], round("fixed"))).toBe("repeated");
		expect(stopRule([round("fixed")], round("flaky"))).toBe("repeated");
		// A signature recorded with quoting, as before results were normalized, still matches.
		expect(stopRule([round("fixed", "just  test: `a`")], round("fixed", "just test: a"))).toBe("repeated");
	});
	test("hands back the third flaky round in a row, which a fix in between resets", () => {
		const flaky = (count: number) => Array.from({ length: count }, (_, index) => round("flaky", `test ${index}`));
		expect(stopRule(flaky(REQUEUE_LIMIT - 2), round("flaky", "test x"))).toBeUndefined();
		expect(stopRule(flaky(REQUEUE_LIMIT - 1), round("flaky", "test x"))).toBe("requeued");
		expect(
			stopRule([...flaky(REQUEUE_LIMIT - 1), round("fixed", "test y")], round("flaky", "test x")),
		).toBeUndefined();
	});
	test("exempts parked rounds while counting flaky and unparked base re-enqueues", () => {
		const rounds = [round("base"), round("parked"), round("flaky")];
		expect(stopRule(rounds, round("parked"))).toBeUndefined();
		expect(stopRule(rounds, round("base"))).toBe("requeued");
		expect(stopRule(rounds, round("flaky"))).toBe("requeued");
		expect(stopRule([round("fixed"), round("parked")], round("fixed"))).toBe("repeated");
		expect(stopReason("requeued", round("base"))).toContain(
			"the failure still reproduces on a recently tested base commit",
		);
		expect(stopReason("requeued", round("flaky"))).toContain("last judged flaky");
	});
	test("exempts [land.generated] rounds, which ran no model, so the fixer still gets its round", () => {
		expect(stopRule([round("generated")], round("fixed"))).toBeUndefined();
		expect(stopRule([round("generated")], round("unchanged"))).toBe("unchanged");
		expect(stopRule([round("fixed")], round("generated"))).toBeUndefined();
		expect(stopRule([round("fixed"), round("generated")], round("fixed"))).toBe("repeated");
		expect(stopRule([round("flaky"), round("generated"), round("flaky")], round("flaky"))).toBe("requeued");
	});
	test("retries a runner's environment once per pick, spending none of the flaky budget", () => {
		expect(stopRule([], round("environment"))).toBeUndefined();
		expect(stopRule([round("flaky")], round("environment"))).toBeUndefined();
		// Runner rounds neither count toward nor break a flaky streak.
		expect(stopRule([round("flaky"), round("environment")], round("flaky", "test b"))).toBeUndefined();
		expect(stopRule([round("flaky"), round("environment"), round("flaky")], round("flaky"))).toBe("requeued");
		// A second runner failure in the pick, even after other rounds, backs it off.
		expect(stopRule([round("environment"), round("fixed", "test b")], round("environment"))).toBe("environment");
		// A runner verdict on the step a fix just addressed is still the runner's, with its one retry.
		expect(stopRule([round("fixed")], round("environment"))).toBeUndefined();
		expect(stopReason("environment", round("environment", "Check / test: No space left on device"))).toBe(
			"stop rule (runner environment): the runner's environment failed it again after one retry, last at Check / test: No space left on device",
		);
	});
});

test("a fixed head carries the heads its pick's rounds replaced", () => {
	const state = tempDir();
	const round = (job: string, before: string, after?: string, pin?: string): Round => ({
		job,
		outcome: after ? "fixed" : "handback",
		before,
		failure: "f",
		...(after ? { after } : {}),
		...(pin ? { pin } : {}),
	});
	const pick = "2026-11-10T17:00:00Z";
	expect(carriedBy(state, 5, "b")).toBeUndefined();
	let record = saveRound(state, 5, { pick, rounds: [] }, round("1", "m", "b", "a"));
	record = saveRound(state, 5, record, round("2", "b", "c"));
	expect(carriedBy(state, 5, "b")).toEqual({ heads: ["m", "a"], picked: pick });
	expect(carriedBy(state, 5, "c")).toEqual({ heads: ["m", "a", "b"], picked: pick });
	// A head no round put back, such as a writer's push, carries nothing.
	expect(carriedBy(state, 5, "d")).toBeUndefined();
	// A handback that drops `after`, even re-saving the round that set it, and the history's end leave it.
	record = saveRound(state, 5, record, round("2", "b"));
	rmSync(historyPath(state, 5));
	expect(carriedBy(state, 5, "c")).toEqual({ heads: ["m", "a", "b"], picked: pick });
	// A later pick of the carried head keeps the earlier pick's time and heads, and never rewrites the record.
	const later = "2026-11-11T17:00:00Z";
	record = saveRound(state, 5, { pick: later, rounds: [] }, round("3", "c", "e"));
	expect(carriedBy(state, 5, "e")).toEqual({ heads: ["m", "a", "b", "c"], picked: pick });
	saveRound(state, 5, { pick: later, rounds: [] }, round("4", "x", "c"));
	expect(carriedBy(state, 5, "c")).toEqual({ heads: ["m", "a", "b"], picked: pick });
	// A gate merge on a carried head, whether fixed again or requeued unchanged, keeps its pin's carry.
	saveRound(state, 5, { pick: later, rounds: [] }, round("7", "m2", "n", "e"));
	saveRound(state, 5, { pick: later, rounds: [] }, round("8", "m3", "m3", "e"));
	expect(carriedBy(state, 5, "n")).toEqual({ heads: ["m", "a", "b", "c", "m2", "e"], picked: pick });
	expect(carriedBy(state, 5, "m3")).toEqual({ heads: ["m", "a", "b", "c", "e"], picked: pick });
	// An unchanged requeue carries nothing new, and a pick that is not a time cannot bound decisions.
	saveRound(state, 5, { pick, rounds: [] }, round("5", "f", "f"));
	saveRound(state, 5, { pick: "f".repeat(40), rounds: [] }, round("6", "g", "h"));
	expect(carriedBy(state, 5, "f")).toBeUndefined();
	expect(carriedBy(state, 5, "h")).toBeUndefined();
});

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
							snapshot.entries.map(
								(entry: { number: number; state: string }) => `${entry.number} ${entry.state}`,
							),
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

	test("keeps each commit's co-authors on the squash commit", async () => {
		const { forge, pass } = setup();
		forge.pull("One", { "one.txt": "1\n" });
		await pass();
		const tested = queued(forge)!;
		expect(git(forge.origin, "show", "-s", "--format=%B", tested)).toBe(
			"One (#1)\n\nCo-authored-by: Helper <helper@example.test>",
		);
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
		const body =
			"Fix.\n\n## Caused by\n\n- [upstream/project#8](u) - dropped a row (found by reviewer; severity low)";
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

	test("a failed build is dropped as GitHub's queue removes a PR, and recorded for the land fixer", async () => {
		const { forge, queue, pass } = setup();
		const one = forge.pull("One", { "one.txt": "1\n" });
		forge.pull("Two", { "two.txt": "2\n" });
		const base = forge.main();
		await pass();
		report(forge, "FAILURE", "error: one.test failed\n");
		expect(await pass()).toEqual(["removed 1", "building 2"]);
		expect(one.landing).toBe(false);
		expect(forge.comment(1)).toContain("the queue removed this pull request at");
		expect(forge.comment(1)).toContain("because its queue build failed (`failed_checks`)");
		expect(forge.comment(1)).toContain("error: one.test failed");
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
		const run = forge.repo.actionRuns![0]!;
		run.status = "in_progress";
		run.conclusion = null;
		run.jobs.push({ ...run.jobs[0]!, id: 11, name: "post", status: "queued", conclusion: null });
		intercept.push((url) => {
			if (!url.includes("/actions/runs/1/jobs?")) return;
			one.landing = false;
			delete one.autoMerge;
		});
		expect(await pass()).toEqual(["refused 1"]);
		expect(forge.main()).toBe(base);
		expect(one.merged).toBeFalsy();
	});

	test.each([true, false])("clearing a candidate spares post only when build finished (%s)", async (finished) => {
		const { forge, queue, pass } = setup({ timeout: 30 });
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
		const { lastGreen } = JSON.parse(readFileSync(join(queue.state, "base-parking.json"), "utf8"));
		expect(lastGreen.workflows).toEqual(finished ? [42, 1] : [1]);
	});

	test("a build past its timeout is dropped, and its runs cancelled", async () => {
		const { forge, queue, pass } = setup({ timeout: 30 });
		forge.pull("One", { "one.txt": "1\n" });
		await pass();
		report(forge, null);
		expect(await pass(29)).toEqual([]);
		expect(await pass(30)).toEqual(["removed 1"]);
		expect(readRemoval(queue.state, 1)!.reason).toBe("checks_timed_out");
		expect(forge.repo.actionRuns![0].conclusion).toBe("cancelled");
	});

	test("a run that comes within the grace period, or sits queued, waits out the timeout with no re-push", async () => {
		const { forge, queue, pass } = setup({ timeout: 30 });
		forge.pull("One", { "one.txt": "1\n" });
		await pass();
		expect(await pass(LOST_PUSH_GRACE - 1)).toEqual([]);
		report(forge, null);
		forge.repo.actionRuns![0].status = "queued";
		expect(await pass(29)).toEqual([]);
		expect(readBuild(queue.state).lost).toBeUndefined();
		expect(await pass(30)).toEqual(["removed 1"]);
		expect(readRemoval(queue.state, 1)!.reason).toBe("checks_timed_out");
	});

	test("a push with nothing reporting outlasts a shorter timeout, and an external status is no lost push", async () => {
		const { forge, queue, pass } = setup({ timeout: 3 });
		forge.pull("One", { "one.txt": "1\n" });
		await pass();
		expect(await pass(4)).toEqual([]);
		// External CI reports a pending status with no Actions run: the build times out as usual.
		forge.repo.commitRuns![queued(forge)!] = [
			{ name: "test", conclusion: "PENDING", url: "https://ci.test/queue", context: true },
		];
		expect(await pass(LOST_PUSH_GRACE)).toEqual(["removed 1"]);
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
		// Past the timeout, with no run to blame, the pick stays and the fixer gets nothing.
		expect(await pass(at + 120)).toEqual([]);
		expect(warnings.filter((line) => line.includes("stalled"))).toHaveLength(1);
		expect(readRemoval(queue.state, 1)).toBeUndefined();
		// A run that comes late gets its full timeout from then.
		report(forge, null);
		expect(await pass(at + 121)).toEqual(["recovered 1"]);
		expect(await pass(at + 150)).toEqual([]);
		expect(await pass(at + 151)).toEqual(["removed 1"]);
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
		expect(await pass()).toEqual(["removed 1"]);
		expect(readRemoval(queue.state, 1)!.reason).toBe("merge_conflict");
		expect(forge.comment(1)).toContain(`because it conflicts with`);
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
		expect(await pass()).toEqual(["removed 1"]);
		expect(readRemoval(queue.state, 1)!.reason).toBe("merge_conflict");
		expect(forge.comment(1)).toContain("because it conflicts with");
		expect(shown(forge)).toEqual({ 1: "failure Removed from the queue" });
		expect(await pass()).toEqual([]);
		expect(queued(forge)).toBeNull();
	});

	test.each([
		["closed", (pull: Pull) => void (pull.closed = true)],
		["disarmed", (pull: Pull) => void delete pull.autoMerge],
		["re-armed", (pull: Pull) => void (pull.autoMerge = { ...pull.autoMerge!, enabledAt: "2026-10-26T00:01:00Z" })],
		[
			"pushed",
			(pull: Pull, origin: string) => {
				const tip = git(origin, "commit-tree", `${pull.head}^{tree}`, "-p", pull.head!, "-m", "fix");
				git(origin, "update-ref", `refs/heads/${pull.branch}`, tip);
			},
		],
		["held", (pull: Pull) => void (pull.labels = ["quest:active"])],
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
		(forge.repo.actionRuns ??= []).push({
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

	test("a drop interrupted before its comment is finished on the next pass, once", async () => {
		const { forge, pass, refuse } = setup();
		const one = forge.pull("One", { "one.txt": "1\n" });
		await pass();
		report(forge, "FAILURE", "boom\n");
		// GitHub refuses the comment once, after the drop disarmed the PR.
		refuse.push(
			(url, init) => url.endsWith("/issues/1/comments") && init?.method !== "GET" && init?.body !== undefined,
		);
		await expect(pass()).rejects.toThrow();
		expect(one.landing).toBe(false);
		expect(await pass()).toEqual(["removed 1"]);
		expect(await pass()).toEqual([]);
		expect(one.comments!.filter(({ body }) => body.includes("the queue removed this pull request"))).toHaveLength(
			1,
		);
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
				if (req.method === "GET" && new URL(req.url).pathname.endsWith("/check-runs"))
					statuses.push(res.status);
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
		(forge.repo.commitRuns ??= {})[sha] = [];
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

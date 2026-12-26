// Taking and releasing a PR's hold.

import { describe, expect, mock, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { HeldPull, HoldEnds } from "@kixel-ai/quest-core/hold";
import { commit, git } from "@kixel-ai/quest-core/test/git-history";
import type { ObjectValue } from "@kixel-ai/quest-github/client";
import { stubEnv, stubGlobal, unstubAllEnvs, unstubAllGlobals } from "@kixel-ai/quest-test-support/stubs";
import type { Output } from "../src/commands/cli";
import { main } from "../src/main";
import { checkpoint } from "../src/pr/checkpoint";
import { finish, release, take } from "../src/pr/hold";
import { readStarted, saveStarted } from "../src/review/routing";
import { clone, tip, UPSTREAM, upstream } from "./claim-fakes";
import { tempDir } from "./fixture";
import { clean, FakePull, PR, refused, URL_ } from "./hold-fixture";

describe("taking a PR", () => {
	test("a fork author who cannot label can iterate and mark a draft ready without a token", async () => {
		const pull = new FakePull();
		pull.fork = true;
		pull.viewerDidAuthor = true;
		pull.viewerCanLabel = false;
		pull.draft = true;
		pull.body = "## Waiting\n\n- Maintainer: pick one.";
		stubEnv("GH_TOKEN", "token");
		stubGlobal("fetch", pull.deps().fetch);
		try {
			let stdout = "";
			let stderr = "";
			const out: Output = {
				stdout: (text) => {
					stdout += text;
				},
				stderr: (text) => {
					stderr += text;
				},
			};
			expect(await main(["iterate", URL_], out)).toBe(0);
			expect(stdout).toBe("");
			expect(stderr).toContain("continuing without a hold");
			expect(pull.writes).toEqual([]);

			// A maintainer's hold still blocks both operations, including a hold taken after iterate.
			pull.label("quest:active");
			expect(await main(["iterate", URL_], out)).toBe(3);
			expect(await main(["ready", URL_], out)).toBe(3);
			expect(pull.writes).toEqual([]);
			pull.labels = [];

			// The session clears Waiting during its normal PR body edit once the decisions are settled.
			expect(await main(["pr", "edit", URL_, "--body", "Summary."], out)).toBe(0);
			expect(await main(["ready", URL_], out)).toBe(0);
			expect(stdout).toEndWith("not landed: you cannot push to the base repository\n");
			expect(pull.draft).toBe(false);
			expect(pull.body).toBe("Summary.");
			expect(pull.writes).toEqual(["edit body", "markPullRequestReadyForReview"]);
		} finally {
			unstubAllEnvs();
			unstubAllGlobals();
		}
	});

	test("ready releases the hold before it considers landing, and --no-land keeps it", async () => {
		const pull = new FakePull();
		pull.draft = true;
		const token = pull.label("quest:active")!;
		stubEnv("GH_TOKEN", "token");
		stubGlobal("fetch", pull.deps().fetch);
		let stdout = "";
		const out: Output = {
			stdout: (text) => {
				stdout += text;
			},
			stderr: () => {},
		};
		try {
			expect(await main(["ready", URL_, token, "--no-land"], out)).toBe(0);
			expect(stdout).toBe(`${token}\n`);
			expect(pull.draft).toBe(false);
			expect(pull.labels).toEqual(["quest:active"]);

			// The PR is already ready, so a second call only hands it back and tries to land it.
			stdout = "";
			expect(await main(["ready", URL_, token], out)).toBe(0);
			expect(stdout).toStartWith("not landed: ");
			expect(pull.labels).toEqual([]);
			expect(pull.writes).toEqual(["markPullRequestReadyForReview", "remove quest:active"]);

			// A landing that failed after the release is retried without the token.
			stdout = "";
			expect(await main(["ready", URL_], out)).toBe(0);
			expect(stdout).toStartWith("not landed: ");

			// An open question it drops leaves the PR for a pick, before anything else is asked.
			stdout = "";
			pull.body = "## Waiting\n\n- Maintainer: keep x?";
			expect(await main(["ready", URL_, pull.label("quest:active")!], out)).toBe(0);
			expect(stdout).toStartWith("not landed: it had a ## Waiting section");
			expect(pull.labels).toEqual(["quest:awaiting-pick"]);
		} finally {
			unstubAllEnvs();
			unstubAllGlobals();
		}
	});

	test("iterate names the PR's branch for a lone Codex session, which a detached checkout does not", async () => {
		const pull = new FakePull();
		const env = { XDG_STATE_HOME: tempDir() };
		const transcript = join(env.XDG_STATE_HOME, "rollout.jsonl");
		writeFileSync(transcript, "");
		for (const session of ["taker", "coordinator"])
			saveStarted(env, "codex", session, {
				origin: "example/project",
				repositories: ["example/project"],
				branch: null,
				transcript,
			});
		const reached = (session: string) => readStarted(env, "codex", session)?.branches?.map((b) => b.name);
		stubEnv("GH_TOKEN", "token");
		stubEnv("XDG_STATE_HOME", env.XDG_STATE_HOME);
		stubEnv("QUEST_INGEST_URL", undefined);
		for (const name of ["CLAUDE_CODE_SESSION_ID", "ANTIGRAVITY_CONVERSATION_ID"]) stubEnv(name, undefined);
		stubGlobal("fetch", pull.deps().fetch);
		const out: Output = { stdout: () => {}, stderr: () => {} };
		try {
			stubEnv("CODEX_THREAD_ID", "taker");
			expect(await main(["iterate", URL_], out)).toBe(0);
			expect(reached("taker")).toEqual([pull.branch]);
			// One handing the hold on works on nothing itself.
			stubEnv("CODEX_THREAD_ID", "coordinator");
			expect(await main(["iterate", URL_, "LabeledEvent_1"], out)).toBe(0);
			expect(reached("coordinator")).toEqual([pull.branch]);
			expect(await main(["iterate", URL_, "LabeledEvent_1", "--hand-off"], out)).toBe(0);
			expect(reached("coordinator")).toBeUndefined();
		} finally {
			unstubAllEnvs();
			unstubAllGlobals();
		}
	});

	test("a fork author's no-label path still checks the PR state, starter, and supplied token", async () => {
		const pull = new FakePull();
		pull.fork = true;
		pull.viewerDidAuthor = true;
		pull.viewerCanLabel = false;
		pull.state = "CLOSED";
		expect(await refused(take(PR, null, pull.deps()))).toContain("is closed");
		pull.state = "OPEN";
		pull.draft = true;
		expect(await refused(take(PR, null, pull.deps()))).toContain("its starter still holds");
		expect(await refused(take(PR, "other-token", pull.deps()))).toContain("is not an event");
		expect(pull.writes).toEqual([]);
	});

	test.each([
		{ fork: true, viewerDidAuthor: false },
		{ fork: false, viewerDidAuthor: true },
	])("a viewer without label access cannot skip the hold on other PRs (%j)", async (viewer) => {
		const pull = Object.assign(new FakePull(), viewer, { viewerCanLabel: false });
		await expect(take(PR, null, pull.deps())).rejects.toThrow("Must have triage access");
	});

	test("confirms dropped label replies without repeating either mutation", async () => {
		const pull = new FakePull();
		pull.dropLabelReply = true;
		const hold = await take(PR, null, pull.deps());
		await release(PR, hold!.token, pull.deps());
		expect(pull.writes).toEqual(["add quest:active", "remove quest:active"]);
	});

	/** A PR held once before, on which every read after a label is added hits the rate limit. */
	const limited = () => {
		const pull = new FakePull();
		pull.label("quest:active");
		pull.labels = [];
		pull.failRead = () =>
			pull.writes.length > 0 ? { type: "RATE_LIMITED", message: "API rate limit exceeded" } : undefined;
		return { pull, deps: { ...pull.deps(), quota: "fail" as const } };
	};
	test.each([false, true])(
		"takes the token from the label's own reply, reading nothing after it (reply lost: %p)",
		async (lost) => {
			const { pull, deps } = limited();
			pull.dropLabelReply = lost;
			const taken = mock();
			expect(await take(PR, null, deps, { taken })).toEqual({ label: "quest:active", token: "LabeledEvent_2" });
			expect(pull.reads).toBe(1);
			expect(taken.mock.calls[0]![0]).toMatchObject({ url: URL_, repositoryId: 123, branch: pull.branch });
		},
	);
	test("rereads the timeline when the label's reply lists only an earlier hold", async () => {
		const { pull, deps } = limited();
		pull.staleLabelReply = true;
		pull.failRead = undefined;
		expect((await take(PR, null, deps))?.token).toBe("LabeledEvent_2");
		expect(pull.reads).toBe(2);
	});
	test("says the label may be on the PR when that reread fails", async () => {
		const { pull, deps } = limited();
		pull.staleLabelReply = true;
		const error = await take(PR, null, deps).catch((caught: Error) => caught);
		expect(error).toBeInstanceOf(Error);
		const { message } = error as Error;
		expect(message).toContain("rate limit");
		expect(message).toContain(`quest:active may already be on ${URL_}`);
		expect(message).not.toContain("quest status");
		expect(message).not.toContain("quest release");
		expect(pull.labels).toEqual(["quest:active"]);
	});
	test("creates a missing repository label before taking the hold", async () => {
		const pull = new FakePull();
		pull.labelId = null;
		expect(await take(PR, null, pull.deps())).toEqual({ label: "quest:active", token: "LabeledEvent_1" });
		expect(pull.labelId).toBe("created");
	});
	test("labels it quest:active and prints the event that added the label as the token", async () => {
		const pull = new FakePull();
		const hold = await take(PR, null, pull.deps());
		expect(hold).toEqual({ label: "quest:active", token: "LabeledEvent_1" });
		expect(pull.labels).toEqual(["quest:active"]);
	});

	test("refuses a draft its starter still holds, and takes one handed back or with takeover", async () => {
		const pull = new FakePull();
		pull.draft = true;
		expect(await refused(take(PR, null, pull.deps()))).toContain("its starter still holds");
		expect(pull.writes).toEqual([]);

		const taken = await take(PR, null, pull.deps(), { takeover: true });
		expect(taken).toEqual({ label: "quest:active", token: "LabeledEvent_1" });
		// Even with --takeover, an active quest:active hold from another session is still refused.
		expect(await refused(take(PR, null, pull.deps(), { takeover: true }))).toContain(
			"held by quest:active, added just now, so stop and report it",
		);

		const handed = new FakePull();
		handed.draft = true;
		handed.body = "Summary.\r\n\r\n## Waiting\r\n\r\n1. Pick one.\r\n";
		expect((await take(PR, null, handed.deps()))?.label).toBe("quest:active");
	});

	const session = { harness: "claude", session: "s1", host: "laptop", at: "2026-10-21T11:00:00Z" };

	test("takes over an ended session's label hold, voiding its token and naming where its work may be", async () => {
		const pull = new FakePull();
		// A label over a starter's draft, as a worker that took one over leaves it.
		pull.draft = true;
		const first = await take(PR, null, pull.deps(), { takeover: true });
		const asked: HeldPull[] = [];
		const warnings: string[] = [];
		const taken: { repositoryId: number; branch: string }[] = [];
		const second = await take(PR, null, pull.deps(warnings), {
			ended: async (holds) => {
				asked.push(...holds);
				return holds.map(() => ({ ended: session }));
			},
			taken: ({ repositoryId, branch }) => void taken.push({ repositoryId, branch }),
		});
		expect(asked).toEqual([{ repositoryId: 123, number: 7, key: first!.token, login: "maintainer" }]);
		expect(second!.token).not.toBe(first!.token);
		expect(taken).toEqual([{ repositoryId: 123, branch: pull.branch }]);
		expect(warnings.join("")).toContain("claude session s1 on host laptop");
		expect(await refused(take(PR, first!.token, pull.deps()))).toContain("another session holds it");
		expect(await take(PR, second!.token, pull.deps())).toEqual(second);
	});

	test("takes over an ended starter's draft by its claim commit", async () => {
		const pull = new FakePull();
		pull.draft = true;
		const hold = await take(PR, null, pull.deps(), {
			ended: async ([held]) => [held!.key === pull.claim ? { ended: session } : { unknown: "wrong key" }],
		});
		expect(hold).toEqual({ label: "quest:active", token: "LabeledEvent_1" });
		expect(pull.writes).toEqual(["add quest:active"]);
	});

	test("refuses a takeover it cannot prove, one of no hold, and one another session just made", async () => {
		const pull = new FakePull();
		const ends: HoldEnds = async (holds) => holds.map(() => ({ ended: session }));
		expect(await refused(take(PR, null, pull.deps(), { ended: ends }))).toContain("no hold");
		pull.label("quest:active");
		expect(await refused(take(PR, null, pull.deps(), { ended: async () => [{ unknown: "nobody knows" }] }))).toContain(
			"not taken over: nobody knows",
		);
		// Another coordinator proves the same end first and takes it.
		const raced: HoldEnds = async (holds) => {
			pull.labels = [];
			pull.label("quest:active");
			return ends(holds);
		};
		expect(await refused(take(PR, null, pull.deps(), { ended: raced }))).toContain("changed hands");
		expect(pull.writes).toEqual([]);
	});

	const failed = { __typename: "CheckRun", name: "Lint", status: "COMPLETED", conclusion: "FAILURE" };
	const landing = (status: string) => ({ __typename: "CheckRun", name: "quest queue", status, conclusion: null });

	test("refuses a PR its merge queue is testing until a check on its head fails or the user cancels the build", async () => {
		for (const state of ["AWAITING_CHECKS", "MERGEABLE", "LOCKED"]) {
			const pull = new FakePull();
			pull.queueEntry = { state };
			const message = await refused(take(PR, null, pull.deps()));
			expect(message).toContain(`testing in the merge queue (${state})`);
			expect(message).toContain(`quest wait --land ${URL_}`);
			expect(message).toContain(`quest iterate ${URL_} --interrupt-queue`);
			expect(pull.writes).toEqual([]);
			pull.checks = [failed];
			expect(await take(PR, null, pull.deps())).not.toBeNull();
		}
		const pull = new FakePull();
		pull.queueEntry = { state: "AWAITING_CHECKS" };
		expect(await take(PR, null, pull.deps(), { interruptQueue: true })).not.toBeNull();
		for (const state of ["QUEUED", "UNMERGEABLE"]) {
			const waiting = new FakePull();
			waiting.queueEntry = { state };
			expect(await take(PR, null, waiting.deps())).not.toBeNull();
		}
	});

	test("refuses a PR quest land is testing, not one merely armed, waiting, or dropped", async () => {
		const armed = (checks: ObjectValue[]) =>
			Object.assign(new FakePull(), { autoMerge: { enabledAt: "2026-10-21T12:00:00Z" } as ObjectValue | null, checks });
		const testing = armed([landing("IN_PROGRESS")]);
		expect(await refused(take(PR, null, testing.deps()))).toContain("testing in quest land's queue");
		expect(testing.writes).toEqual([]);
		const dropped = { ...landing("COMPLETED"), conclusion: "FAILURE" };
		for (const checks of [[], [landing("QUEUED")], [dropped], [landing("IN_PROGRESS"), failed]])
			expect(await take(PR, null, armed(checks).deps())).not.toBeNull();
		// The guard comes first; whatever it lets through is disarmed before the hold.
		for (const token of [false, true]) {
			const pull = armed([]);
			const kept = token ? pull.label("quest:active")! : null;
			expect(await take(PR, kept, pull.deps())).not.toBeNull();
			expect(pull.autoMerge).toBeNull();
		}
		const held = armed([landing("IN_PROGRESS")]);
		const token = held.label("quest:active")!;
		expect(await refused(take(PR, token, held.deps()))).toContain(`${URL_} <token> --interrupt-queue`);
		expect(held.autoMerge).not.toBeNull();
		expect(await take(PR, token, held.deps(), { interruptQueue: true })).not.toBeNull();
		expect(held.autoMerge).toBeNull();
		// Its check outlives a pick someone disarmed until the watcher's next pass.
		testing.autoMerge = null;
		expect(await take(PR, null, testing.deps())).not.toBeNull();
	});

	test("CLI refuses a PR under test with exit 3, and takes it with --interrupt-queue", async () => {
		const pull = new FakePull();
		pull.queueEntry = { state: "AWAITING_CHECKS" };
		stubEnv("GH_TOKEN", "token");
		stubGlobal("fetch", pull.deps().fetch);
		const out: Output = { stdout: () => {}, stderr: () => {} };
		try {
			expect(await main(["iterate", URL_], out)).toBe(3);
			expect(pull.writes).toEqual([]);
			expect(await main(["iterate", URL_, "--interrupt-queue"], out)).toBe(0);
			expect(pull.writes).toEqual(["add quest:active"]);
		} finally {
			unstubAllEnvs();
			unstubAllGlobals();
		}
	});

	test("refusals name the command that recovers", async () => {
		const draft = Object.assign(new FakePull(), { draft: true });
		const starter = await refused(take(PR, null, draft.deps()));
		expect(starter).toContain(`quest iterate ${URL_} --takeover-ended`);
		expect(starter).toMatch(/--takeover$/);
		const unproven = { ended: async () => [{ unknown: "nobody knows" }] };
		expect(await refused(take(PR, null, draft.deps(), unproven))).toContain(`quest iterate ${URL_} --takeover`);
		const held = new FakePull();
		const token = held.label("quest:active")!;
		expect(await refused(take(PR, null, held.deps()))).toContain(`quest iterate ${URL_} --takeover-ended`);
		expect(await refused(take(PR, null, held.deps(), unproven))).toContain(`quest release ${URL_} <token>`);
		held.labels = [];
		expect(await refused(take(PR, token, held.deps()))).toContain(`run quest iterate ${URL_} to take it again`);
		const uncaused = new FakePull();
		uncaused.body = "## Caused by\n\n- [o/r#1](https://github.com/o/r/pull/1) - broke it";
		const message = await refused(finish(PR, null, uncaused.deps(), clean));
		const template = /"(- \[owner[^"]*)"/.exec(message)![1]!;
		uncaused.body = `## Caused by\n\n${template.replaceAll("#N", "#1")}`;
		expect(await finish(PR, null, uncaused.deps(), clean)).toEqual({ hold: null, cleared: false });
	});

	test("refuses a merged or closed PR", async () => {
		for (const state of ["MERGED", "CLOSED"]) {
			const pull = new FakePull();
			pull.state = state;
			expect(await refused(take(PR, null, pull.deps()))).toContain(
				`is ${state.toLowerCase()}; a push now would bring its branch back`,
			);
			expect(pull.writes).toEqual([]);
		}
	});

	test("refuses a second session without handing it the holder's token", async () => {
		const pull = new FakePull();
		const first = await take(PR, null, pull.deps());
		const message = await refused(take(PR, null, pull.deps()));
		expect(message).toContain("held by quest:active, added just now, so stop and report it");
		expect(message).not.toContain(first!.token);
		expect(pull.labels).toEqual(["quest:active"]);
	});

	test("keeps the hold its token names", async () => {
		const pull = new FakePull();
		const hold = await take(PR, null, pull.deps());
		expect(await take(PR, hold!.token, pull.deps())).toEqual(hold);
		expect(pull.writes).toEqual(["add quest:active"]);
	});

	test("refuses a token naming a label that holds nothing", async () => {
		const pull = new FakePull();
		const token = pull.label("quest:ready")!;
		expect(await refused(take(PR, token, pull.deps()))).toContain("quest:ready is off");
		expect(pull.writes).toEqual([]);
	});

	test("refuses a token once another session holds the label", async () => {
		const pull = new FakePull();
		const stale = await take(PR, null, pull.deps());
		pull.labels = [];
		const current = await take(PR, null, pull.deps());
		expect(await refused(take(PR, stale!.token, pull.deps()))).toContain(
			`quest:active was added to ${URL_} again after ${stale!.token}`,
		);
		expect(await refused(take(PR, "LabeledEvent_99", pull.deps()))).toContain("is not an event");
		expect(pull.labels).toEqual(["quest:active"]);
		expect(current?.token).toBe("LabeledEvent_2");
	});

	test.each([404, 500])(
		"CLI takes, hands off, and releases a hold whose owner the server answers %d for",
		async (status) => {
			const pull = new FakePull();
			const github = pull.deps().fetch;
			const posts: unknown[] = [];
			stubEnv("GH_TOKEN", "token");
			stubEnv("QUEST_INGEST_URL", "https://kixel.example");
			stubEnv("QUEST_INGEST_TOKEN", "secret");
			stubEnv("CLAUDE_CODE_SESSION_ID", "s1");
			stubEnv("XDG_CONFIG_HOME", tempDir());
			stubGlobal("fetch", (async (input: string | URL | Request, init?: RequestInit) => {
				const url = String(input);
				if (!url.startsWith("https://kixel.example")) return github(input, init);
				if (url.endsWith("/ingest/repositories")) return Response.json({ repositories: ["example/project"] });
				if (url.endsWith("/ingest/holds")) posts.push(JSON.parse(String(init!.body)));
				return new Response("no", { status });
			}) as typeof fetch);
			try {
				let stdout = "";
				let stderr = "";
				const out: Output = {
					stdout: (text) => {
						stdout += text;
					},
					stderr: (text) => {
						stderr += text;
					},
				};
				expect(await main(["iterate", URL_], out)).toBe(0);
				expect(await main(["iterate", URL_, "LabeledEvent_1", "--hand-off"], out)).toBe(0);
				expect(stdout).toBe("LabeledEvent_1\nLabeledEvent_1\n");
				const owner = { number: 7, key: "LabeledEvent_1", harness: "claude", session: "s1", goneAt: null };
				const post = { repositoryId: 123, holds: [expect.objectContaining(owner)] };
				expect(posts).toEqual([post, post]);
				// Without the server's answer nothing is proven, so the hold stays.
				expect(await main(["iterate", URL_, "--takeover-ended"], out)).toBe(3);
				expect(stderr).toContain(`/ingest/pr-state answered HTTP ${status}`);
				expect(await main(["release", URL_, "LabeledEvent_1"], out)).toBe(0);
				expect(pull.writes).toEqual(["add quest:active", "remove quest:active"]);
			} finally {
				unstubAllEnvs();
				unstubAllGlobals();
			}
		},
	);

	test("CLI rejects --takeover-ended with a token or --takeover, and --hand-off without a token", async () => {
		const out: Output = { stdout: () => {}, stderr: () => {} };
		expect(await main(["iterate", "--takeover-ended", URL_, "LabeledEvent_1"], out)).toBe(2);
		expect(await main(["iterate", "--takeover-ended", "--takeover", URL_], out)).toBe(2);
		expect(await main(["iterate", "--hand-off", URL_], out)).toBe(2);
	});

	test("CLI rejects --takeover combined with a hold token", async () => {
		const errors: string[] = [];
		const output: Output = { stdout: () => {}, stderr: (text) => errors.push(text) };
		expect(await main(["iterate", "--takeover", URL_, "LabeledEvent_1"], output)).toBe(2);
		expect(errors.join("")).toContain("--takeover cannot be combined with a hold token");
	});
});

describe("iterate --checkpoint", () => {
	/** A held PR whose branch is checked out with `hook` as its pre-push hook, and one new file staged. */
	function work(hook: string | null = null) {
		const bare = upstream();
		const dir = clone(UPSTREAM, { [UPSTREAM]: bare });
		const pull = new FakePull();
		git(dir, "switch", "-q", "-c", pull.branch);
		pull.head = commit(dir, { "a.txt": "a\n" });
		git(dir, "push", "-q", "origin", pull.branch);
		if (hook !== null) writeFileSync(join(dir, ".git", "hooks", "pre-push"), `#!/bin/sh\n${hook}\n`, { mode: 0o755 });
		mkdirSync(join(dir, ".tmp"));
		writeFileSync(join(dir, ".tmp", "notes"), "scratch\n");
		writeFileSync(join(dir, "b.txt"), "b\n");
		git(dir, "add", "b.txt");
		const run = (waiting: string, token: string | null = pull.label("quest:active") ?? null) =>
			checkpoint(dir, PR, token, waiting, pull.deps(), { remote: "origin", takeover: false });
		return { bare, dir, pull, run };
	}

	test("commits all but .tmp, drafts, pushes, records the wait, and gives up the hold", async () => {
		const { bare, dir, pull, run } = work();
		expect(await run("which retry policy?")).toEqual({ commit: "created", push: "pushed", output: "" });
		expect(tip(bare, pull.branch)).toBe(git(dir, "rev-parse", "HEAD"));
		expect(git(dir, "show", "--name-only", "--format=", "HEAD")).toBe("b.txt");
		expect(pull.draft).toBe(true);
		expect(pull.body).toBe("Summary.\n\n## Waiting\n\n- Maintainer: which retry policy?\n");
		expect(pull.labels).toEqual([]);
	});

	test("commits the whole checkout from a subdirectory, where .gitignore lists .tmp", async () => {
		const { dir, pull } = work();
		mkdirSync(join(dir, "sub"));
		writeFileSync(join(dir, ".gitignore"), "/.tmp/\n");
		git(dir, "add", ".gitignore");
		writeFileSync(join(dir, "a.txt"), "edited\n");
		const token = pull.label("quest:active")!;
		await checkpoint(join(dir, "sub"), PR, token, "stuck", pull.deps(), { remote: "origin", takeover: false });
		expect(git(dir, "show", "--name-only", "--format=", "HEAD").split("\n")).toEqual([".gitignore", "a.txt", "b.txt"]);
	});

	test("refuses an untracked file, naming it, until it is added or ignored", async () => {
		const { dir, pull, run } = work();
		writeFileSync(join(dir, ".env.local"), "TOKEN=x\n");
		expect(await refused(run("stuck"))).toEndWith("before a checkpoint: .env.local");
		expect(git(dir, "rev-parse", "HEAD")).toBe(pull.head);
		expect(pull.writes).toEqual([]);
	});

	test("without a hold, turns auto-merge off before pushing, and leaves a PR its queue is testing alone", async () => {
		const armed = work();
		armed.pull.autoMerge = { enabledAt: "2026-10-21T12:00:00Z" };
		await armed.run("stuck", null);
		expect(armed.pull.autoMerge).toBeNull();
		const testing = work();
		testing.pull.queueEntry = { state: "AWAITING_CHECKS" };
		expect(await refused(testing.run("stuck", null))).toContain("is testing in the merge queue");
		expect(testing.pull.writes).toEqual([]);
		expect(git(testing.dir, "status", "--porcelain")).toContain("b.txt");
	});

	test("passes over a failed check once, never a secret, and says so in the wait", async () => {
		const failed = work('[ -n "$QUEST_DRAFT_CHECKPOINT" ] || { echo "lint failed" >&2; exit 1; }');
		expect(await failed.run("moq-dev/moq: a release")).toMatchObject({ push: "skipped" });
		expect(failed.pull.body).toContain("- moq-dev/moq: a release (pushed with QUEST_DRAFT_CHECKPOINT=1");
		expect(tip(failed.bare, failed.pull.branch)).toBe(git(failed.dir, "rev-parse", "HEAD"));
		const secret = work('[ -n "$QUEST_DRAFT_CHECKPOINT" ] || { echo "check: secret found" >&2; exit 1; }');
		expect(await secret.run("stuck")).toMatchObject({
			push: "blocked",
			output: expect.stringContaining("secret found"),
		});
		expect(tip(secret.bare, secret.pull.branch)).toBe(secret.pull.head);
		expect(secret.pull.body).toContain("push blocked, so commit");
		expect(secret.pull.labels).toEqual([]);
	});

	test("a refused commit still drafts, records why, and gives up the hold", async () => {
		const { dir, pull, run } = work();
		writeFileSync(join(dir, ".git", "hooks", "pre-commit"), "#!/bin/sh\necho 'lint failed' >&2\nexit 1\n", {
			mode: 0o755,
		});
		expect(await run("stuck")).toEqual({ commit: "refused", push: "none", output: "lint failed" });
		expect(pull.draft).toBe(true);
		expect(pull.body).toContain("- Maintainer: stuck (commit refused, so its changes are only in the worktree)");
		expect(pull.labels).toEqual([]);
		expect(git(dir, "status", "--porcelain")).toContain("b.txt");
	});

	test("refuses another session's PR and a checkout of other work, writing nothing", async () => {
		const { dir, pull, run } = work();
		pull.label("quest:active");
		expect(await refused(run("stuck", null))).toContain("quest:active");
		git(dir, "switch", "-q", "--detach", "origin/main");
		pull.labels = [];
		expect(await refused(run("stuck"))).toContain(`is not ${pull.branch}`);
		pull.labels = [];
		// Any repository but the head's own, another fork included, would take the push and leave the PR without it.
		pull.fork = true;
		for (const url of [UPSTREAM, UPSTREAM.replace("example", "other")]) {
			git(dir, "remote", "set-url", "origin", url);
			expect(await refused(run("stuck", null))).toContain("head repository");
		}
		expect(pull.writes).toEqual([]);
		expect(git(dir, "status", "--porcelain")).toContain("b.txt");
	});

	test("refuses an unresolved merge, whose conflict markers it would commit", async () => {
		const { dir, pull, run } = work();
		git(dir, "switch", "-q", "-c", "side", "origin/main");
		commit(dir, { "a.txt": "other\n" });
		git(dir, "switch", "-q", pull.branch);
		expect(() => git(dir, "merge", "-q", "side")).toThrow();
		expect(await refused(run("which side wins?"))).toContain("resolve the merge conflicts in a.txt");
		expect(git(dir, "rev-parse", "HEAD")).toBe(pull.head);
		expect(pull.writes).toEqual([]);
	});
});

describe("release", () => {
	test("removes the label its token holds", async () => {
		const pull = new FakePull();
		const { token } = (await take(PR, null, pull.deps()))!;
		expect(await release(PR, token, pull.deps())).toEqual({ label: "quest:active", token });
		expect(pull.labels).toEqual([]);
	});

	test("refuses a stale token and treats a label already off as released", async () => {
		const pull = new FakePull();
		const stale = (await take(PR, null, pull.deps()))!;
		pull.labels = [];
		const warnings: string[] = [];
		expect((await release(PR, stale.token, pull.deps(warnings))).label).toBe("quest:active");
		expect(warnings).toEqual([`quest:active is already off ${URL_}`]);

		await take(PR, null, pull.deps());
		expect(await refused(release(PR, stale.token, pull.deps()))).toContain("another session holds it");
		expect(pull.labels).toEqual(["quest:active"]);
	});
});

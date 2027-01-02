// Taking and releasing a PR's hold.

import { describe, expect, test } from "bun:test";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Refusal } from "@kixel-ai/quest-core/forge";
import { type HeldPull, type HoldEnds, holdClaim, holdClaimNonce } from "@kixel-ai/quest-core/hold";
import { GitHubReader, type ObjectValue } from "@kixel-ai/quest-github/client";
import { stubEnv, stubGlobal, unstubAllEnvs, unstubAllGlobals } from "@kixel-ai/quest-test-support/stubs";
import type { Output } from "../src/commands/cli";
import { main } from "../src/main";
import { release, take } from "../src/pr/hold-lock";
import { land } from "../src/pr/land-flow";
import { finish } from "../src/pr/ready";
import { type SessionHold, type SessionRecord, sessionRecord } from "../src/pr/session-holds";
import { readStarted, saveStarted } from "../src/review/routing";
import { tempDir } from "./fixture";
import { clean, FakePull, HEAD, PR, refused, URL_ } from "./hold-fixture";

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
			expect(await main(["pr", "hold", URL_], out)).toBe(0);
			expect(stdout).toBe("");
			expect(stderr).toContain("continuing without a hold");
			expect(pull.writes).toEqual([]);

			// A maintainer's hold still blocks both operations, including a hold taken after iterate.
			pull.label("quest:active");
			expect(await main(["pr", "hold", URL_], out)).toBe(3);
			expect(await main(["pr", "ready", URL_], out)).toBe(3);
			expect(pull.writes).toEqual([]);
			pull.labels = [];

			// The session clears Waiting during its normal PR body edit once the decisions are settled.
			expect(await main(["pr", "edit", URL_, "--body", "Summary."], out)).toBe(0);
			expect(await main(["pr", "ready", URL_], out)).toBe(0);
			expect(stdout).toEndWith("not landed: you cannot push to the base repository\n");
			expect(pull.draft).toBe(false);
			expect(pull.body).toBe("Summary.");
			expect(pull.writes).toEqual(["edit body", "markPullRequestReadyForReview"]);
		} finally {
			unstubAllEnvs();
			unstubAllGlobals();
		}
	});

	test("ready releases the hold before it considers landing, and --keep-hold keeps it", async () => {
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
			expect(await main(["pr", "ready", URL_, "--token", token, "--keep-hold"], out)).toBe(0);
			expect(stdout).toBe(`${token}\n`);
			expect(pull.draft).toBe(false);
			expect(pull.labels).toEqual(["quest:active"]);

			// The PR is already ready, so a second call only hands it back and tries to land it.
			stdout = "";
			expect(await main(["pr", "ready", URL_, "--token", token], out)).toBe(0);
			expect(stdout).toStartWith("not landed: ");
			expect(pull.labels).toEqual([]);
			expect(pull.writes).toEqual(["markPullRequestReadyForReview", "remove quest:active"]);

			// A landing that failed after the release is retried without the token.
			stdout = "";
			expect(await main(["pr", "ready", URL_], out)).toBe(0);
			expect(stdout).toStartWith("not landed: ");

			// An open question it drops leaves the PR for a pick, before anything else is asked.
			stdout = "";
			pull.body = "## Waiting\n\n- [x] Maintainer: keep x?";
			expect(await main(["pr", "ready", URL_, "--token", pull.label("quest:active")!], out)).toBe(0);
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
			expect(await main(["pr", "hold", URL_], out)).toBe(0);
			expect(reached("taker")).toEqual([pull.branch]);
			// One handing the hold on works on nothing itself.
			stubEnv("CODEX_THREAD_ID", "coordinator");
			expect(await main(["pr", "hold", URL_, "--token", "LabeledEvent_1"], out)).toBe(0);
			expect(reached("coordinator")).toEqual([pull.branch]);
			expect(await main(["pr", "handoff", URL_, "--token", "LabeledEvent_1"], out)).toBe(0);
			expect(reached("coordinator")).toBeUndefined();
		} finally {
			unstubAllEnvs();
			unstubAllGlobals();
		}
	});

	test("a triage-only fork author continues without a hold even though they can label", async () => {
		const pull = Object.assign(new FakePull(), { fork: true, viewerDidAuthor: true });
		const base = pull.deps();
		const deps = { ...base, viewer: undefined, viewerAccess: undefined };
		deps.fetch = async (input, init) => {
			if (new URL(String(input)).pathname === "/repos/example/project")
				return Response.json({ permissions: { triage: true, push: false } });
			return base.fetch(input, init);
		};
		const taken: string[] = [];
		expect(await take(PR, null, deps, { taken: ({ url }) => taken.push(url) })).toBeNull();
		expect(taken).toEqual([URL_]);
		expect(pull.writes).toEqual([]);
		pull.label("quest:active");
		expect(await refused(take(PR, null, deps))).toContain("held by quest:active");
	});

	test("a triage-only fork author must still leave the pick label before clearing Waiting", async () => {
		const pull = Object.assign(new FakePull(), {
			fork: true,
			viewerDidAuthor: true,
			draft: true,
			body: "## Waiting\n\n- [x] Maintainer: approved?",
		});
		pull.permissions.set(pull.author.login, "triage");
		expect(await take(PR, null, pull.deps())).toBeNull();
		expect(await finish(PR, null, pull.deps(), clean)).toEqual({ hold: null, cleared: true });
		expect(pull.writes).toEqual(["markPullRequestReadyForReview", "add quest:awaiting-pick", "edit body"]);
		expect(pull.labels).toEqual(["quest:awaiting-pick"]);
		expect(pull.body).not.toContain("## Waiting");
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

	test("a client on the author's own token learns by itself that they cannot label", async () => {
		const pull = Object.assign(new FakePull(), { fork: true, viewerDidAuthor: true, viewerCanLabel: false });
		const base = pull.deps();
		const fetch: typeof globalThis.fetch = async (input, init) => {
			if (String(init?.body).includes("viewer { login }"))
				return Response.json({ data: { viewer: { login: pull.author.login.toUpperCase() } } });
			return base.fetch(input, init);
		};
		const warnings: string[] = [];
		const deps = {
			...base,
			fetch,
			viewer: undefined,
			viewerAccess: undefined,
			warn: (text: string) => warnings.push(text),
		};
		expect(await take(PR, null, deps)).toBeNull();
		expect(warnings.join()).toContain("continuing without a hold");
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
	test("an App reader keeps hold reads and label confirmations off personal GraphQL", async () => {
		const pull = new FakePull();
		const base = pull.deps();
		let dropAdd = true;
		let dropRemove = true;
		const graphqlTokens: string[] = [];
		const fetch: typeof globalThis.fetch = async (input, init) => {
			const url = new URL(String(input));
			const method = init?.method ?? "GET";
			const token = String(new Headers(init?.headers).get("Authorization"));
			if (url.pathname === "/graphql") graphqlTokens.push(token);
			if (url.pathname === "/user") return Response.json({ login: "maintainer" });
			if (url.pathname === "/repos/example/project/issues/7/labels" && method === "POST") {
				const body = JSON.parse(String(init?.body)) as ObjectValue;
				pull.label(String((body.labels as string[])[0]));
				pull.writes.push("add quest:active");
				if (dropAdd) {
					dropAdd = false;
					throw new TypeError("connection dropped after label add");
				}
				return Response.json({ labels: [{ name: "quest:active" }] });
			}
			if (url.pathname === "/repos/example/project/issues/7/labels/quest%3Aactive" && method === "DELETE") {
				pull.labels = [];
				pull.writes.push("remove quest:active");
				if (dropRemove) {
					dropRemove = false;
					throw new TypeError("connection dropped after label removal");
				}
				return new Response(null, { status: 204 });
			}
			return base.fetch(input, init);
		};
		const deps = { ...base, fetch };
		const app = new GitHubReader({
			fetch,
			now: base.now,
			sleep: base.sleep,
			readToken: "app",
			quota: "wait",
			warn: () => undefined,
			viewer: async () => "maintainer",
			viewerAccess: async () => "write",
		});
		const reader = async () => app;
		const hold = await take(PR, null, deps, {}, reader);
		expect(hold).toEqual({ label: "quest:active", token: "LabeledEvent_1" });
		await release(PR, hold!.token, deps, reader);
		expect(pull.writes).toEqual(["add quest:active", "remove quest:active"]);
		expect(graphqlTokens.every((token) => token === "Bearer app")).toBe(true);
	});
	test.each([true, false])("rate-limited release rechecks ownership (replaced: %s)", async (replaced) => {
		const pull = new FakePull();
		const token = pull.label("quest:active")!;
		const claim = pull.comment(holdClaim(`${token}.original`));
		const base = pull.deps();
		let limited = true;
		const fetch: typeof globalThis.fetch = async (input, init) => {
			const url = new URL(String(input));
			if (
				url.pathname === "/repos/example/project/issues/7/labels/quest%3Aactive" &&
				init?.method === "DELETE" &&
				limited
			) {
				limited = false;
				return new Response(JSON.stringify({ message: "secondary limit" }), {
					status: 429,
					headers: { "retry-after": "1" },
				});
			}
			return base.fetch(input, init);
		};
		const deps = {
			...base,
			fetch,
			quota: "wait" as const,
			sleep: async () => {
				pull.labels = [];
				if (replaced) pull.label("quest:active");
			},
		};
		const app = new GitHubReader({
			fetch,
			now: base.now,
			sleep: deps.sleep,
			readToken: "app",
			quota: "wait",
			warn: () => undefined,
			viewer: async () => "maintainer",
			viewerAccess: async () => "write",
		});
		const released = release(PR, token, deps, async () => app);
		if (replaced) {
			await expect(released).rejects.toThrow("was added to");
			expect(pull.comments).toEqual([claim]);
			expect(pull.labels).toEqual(["quest:active"]);
		} else {
			expect(await released).toEqual({ label: "quest:active", token });
			expect(pull.comments).toEqual([]);
		}
		expect(pull.writes).toEqual([]);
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
	test("rereads the timeline when the label's reply lists only an earlier hold", async () => {
		const { pull, deps } = limited();
		pull.staleLabelReply = 1;
		pull.failRead = undefined;
		expect((await take(PR, null, deps))?.token).toBe("LabeledEvent_2");
	});
	test("rereads when a stale mutation reply reveals a hold older than the first page", async () => {
		const pull = new FakePull();
		pull.label("quest:active");
		pull.labels = [];
		for (let i = 0; i < 100; i++) pull.label(`other-${i}`);
		// The mutation's timeline lags the first read by one event, exposing the old hold.
		pull.staleLabelReply = 2;
		expect((await take(PR, null, pull.deps()))?.token).toBe("LabeledEvent_102");
	});
	test("says the label may be on the PR when that reread fails", async () => {
		const { pull, deps } = limited();
		pull.staleLabelReply = 1;
		const error = await take(PR, null, deps).catch((caught: Error) => caught);
		expect(error).toBeInstanceOf(Error);
		const { message } = error as Error;
		expect(message).toContain("rate limit");
		expect(message).toContain(`quest:active may already be on ${URL_}`);
		expect(message).toContain("quest pr status");
		expect(message).not.toContain("quest pr release");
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
			expect(message).toContain(`quest wait land ${URL_}`);
			expect(message).toContain(`quest pr hold ${URL_} --interrupt-queue`);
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
		expect(await refused(take(PR, token, held.deps()))).toContain(`${URL_} --token <token> --interrupt-queue`);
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
			expect(await main(["pr", "hold", URL_], out)).toBe(3);
			expect(await main(["pr", "hold", URL_, "--token", "x", "--interrupt-queue"], out)).toBe(3);
			stubEnv("CLAUDE_CODE_SESSION_ID", "test");
			stubEnv("QUEST_USER_ASKED", undefined);
			expect(await main(["pr", "hold", URL_, "--interrupt-queue"], out)).toBe(2);
			stubEnv("QUEST_USER_ASKED", "1");
			expect(pull.writes).toEqual([]);
			expect(await main(["pr", "hold", URL_, "--interrupt-queue"], out)).toBe(0);
			expect(pull.writes).toEqual(["add quest:active"]);
		} finally {
			unstubAllEnvs();
			unstubAllGlobals();
		}
	});

	test("refusals name the command that recovers", async () => {
		const draft = Object.assign(new FakePull(), { draft: true });
		const starter = await refused(take(PR, null, draft.deps()));
		expect(starter).toContain(`quest pr hold ${URL_} --takeover=ended`);
		expect(starter).toMatch(/--takeover=starter$/);
		const unproven = { ended: async () => [{ unknown: "nobody knows" }] };
		expect(await refused(take(PR, null, draft.deps(), unproven))).toContain(`quest pr hold ${URL_} --takeover=starter`);
		const held = new FakePull();
		const token = held.label("quest:active")!;
		expect(await refused(take(PR, null, held.deps()))).toContain(`quest pr hold ${URL_} --takeover=ended`);
		expect(await refused(take(PR, null, held.deps(), unproven))).toContain(`quest pr release ${URL_} --token <token>`);
		held.labels = [];
		expect(await refused(take(PR, token, held.deps()))).toContain(`run quest pr hold ${URL_} to take it again`);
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
				expect(await main(["pr", "hold", URL_], out)).toBe(0);
				expect(await main(["pr", "handoff", URL_, "--token", "LabeledEvent_1"], out)).toBe(0);
				expect(stdout).toBe("LabeledEvent_1\nLabeledEvent_1\n");
				const owner = { number: 7, key: "LabeledEvent_1", harness: "claude", session: "s1", goneAt: null };
				const post = { repositoryId: 123, holds: [expect.objectContaining(owner)] };
				expect(posts).toEqual([post, post]);
				// Without the server's answer nothing is proven, so the hold stays.
				expect(await main(["pr", "hold", URL_, "--takeover=ended"], out)).toBe(3);
				expect(stderr).toContain(`/ingest/pr-state answered HTTP ${status}`);
				expect(await main(["pr", "release", URL_, "--token", "LabeledEvent_1"], out)).toBe(0);
				expect(pull.writes).toEqual(["add quest:active", "remove quest:active"]);
			} finally {
				unstubAllEnvs();
				unstubAllGlobals();
			}
		},
	);
});

describe("sharing one account", () => {
	/** A session's record kept in memory. */
	const memory = (): SessionRecord & { hold: SessionHold | null } => ({
		hold: null,
		read() {
			return this.hold;
		},
		save(hold) {
			this.hold = hold;
		},
		drop() {
			this.hold = null;
		},
	});
	const nonces = (pull: FakePull) => pull.comments.map(({ body }) => holdClaimNonce(body));
	const session = { harness: "claude", session: "s1", host: "laptop", at: "2026-10-21T11:00:00Z" };

	test("the earliest claim on the label's event wins, and the loser deletes its own and refuses", async () => {
		const pull = new FakePull();
		const record = memory();
		// Another session added the same label unseen and claims it a moment later.
		pull.afterClaim = () => {
			pull.afterClaim = undefined;
			pull.comment(holdClaim("LabeledEvent_1.later"));
		};
		const hold = await take(PR, null, pull.deps(), { record });
		expect(record.hold).toMatchObject({ token: hold!.token });
		await release(PR, hold!.token, pull.deps());
		// The loser's own is the loser's to delete, which may be about to look for it.
		expect(nonces(pull)).toEqual(["LabeledEvent_1.later"]);

		// This time the other's claim is there first, though not yet when this session looked.
		const raced = new FakePull();
		raced.before.addLabelsToLabelable = () => void raced.comment(holdClaim("LabeledEvent_1.first"));
		const lost = memory();
		expect(await refused(take(PR, null, raced.deps(), { record: lost }))).toContain("held by quest:active");
		expect(nonces(raced)).toEqual(["LabeledEvent_1.first"]);
		expect(raced.labels).toEqual(["quest:active"]);
		expect(lost.hold).toBeNull();
	});

	test("a claim counts only from an account that may take holds, and on this hold", async () => {
		const pull = new FakePull();
		pull.label("quest:active");
		pull.labels = [];
		pull.comment(holdClaim("LabeledEvent_1.stale"));
		pull.comment(holdClaim("LabeledEvent_2.forged"), "stranger", "NONE");
		const hold = await take(PR, null, pull.deps());
		expect(hold!.token).toBe("LabeledEvent_2");
		await release(PR, hold!.token, pull.deps());
		expect(nonces(pull)).toEqual(["LabeledEvent_1.stale", "LabeledEvent_2.forged"]);
	});

	test("read and triage collaborators cannot win or have their comments deleted, even as members", async () => {
		const pull = new FakePull();
		pull.permissions.set("reader", "read");
		pull.permissions.set("triager", "triage");
		pull.comment(holdClaim("LabeledEvent_1.one"), "reader", "MEMBER");
		pull.comment(holdClaim("LabeledEvent_1.two"), "triager", "COLLABORATOR");
		const hold = await take(PR, null, pull.deps());
		await release(PR, hold!.token, pull.deps());
		expect(nonces(pull)).toEqual(["LabeledEvent_1.one", "LabeledEvent_1.two"]);
	});

	test("a writer with no visible association wins, and an unreadable permission cannot concede the hold", async () => {
		const pull = new FakePull();
		pull.permissions.set("peer", "maintain");
		pull.comment(holdClaim("LabeledEvent_1.first"), "peer", "NONE");
		pull.forbidden.add("peer");
		const record = memory();
		await expect(take(PR, null, pull.deps(), { record })).rejects.toThrow("cannot read the permission of peer");
		expect(record.hold?.nonce).toBeTruthy();
		pull.forbidden.clear();
		expect(await refused(take(PR, null, pull.deps(), { record }))).toContain("held by quest:active");
		expect(nonces(pull)).toEqual(["LabeledEvent_1.first"]);
		expect(record.hold).toBeNull();
	});

	test("a triage token cannot leave an active label it cannot claim", async () => {
		const pull = new FakePull();
		pull.permissions.set("writer", "triage");
		expect(await refused(take(PR, null, pull.deps()))).toContain("needs write permission");
		expect(pull.writes).toEqual([]);
		expect(pull.comments).toEqual([]);
	});

	test("refusing a pending ordinary take never scans for a takeover of the previous token", async () => {
		const pull = new FakePull();
		const record = memory();
		record.save({ token: null, nonce: "pending", after: pull.label("quest:active")!, handedOff: false });
		const deps = pull.deps();
		const { fetch } = deps;
		const scans: string[] = [];
		deps.fetch = async (input, init) => {
			if (new URL(String(input)).pathname.endsWith("/comments")) scans.push(String(input));
			return fetch(input, init);
		};
		expect(await refused(take(PR, null, deps, { record }))).toContain("held by quest:active");
		expect(record.hold).toBeNull();
		expect(scans).toEqual([]);
	});

	test("a secondary read-only account never decides which claim authors can write", async () => {
		const pull = new FakePull();
		const base = pull.deps();
		const checked: string[] = [];
		const fetch: typeof globalThis.fetch = async (input, init) => {
			const path = new URL(String(input)).pathname;
			if (path.endsWith("/permission")) {
				const token = new Headers(init?.headers).get("authorization");
				if (token !== "Bearer token") return Response.json({ message: "Must have push access" }, { status: 403 });
				checked.push(path);
			}
			return base.fetch(input, init);
		};
		const reader = new GitHubReader({ ...base, fetch, readToken: "secondary" });
		const deps = { ...base, fetch };
		const hold = await take(PR, null, deps, {}, async () => reader);
		await release(PR, hold!.token, deps, async () => reader);
		expect(pull.comments).toEqual([]);
		expect(checked).toContain("/repos/example/project/collaborators/maintainer/permission");
	});

	test("an unreadable caller permission refuses before any hold write", async () => {
		const pull = new FakePull();
		pull.forbidden.add("writer");
		expect(await refused(take(PR, null, pull.deps()))).toContain("cannot read the permission of writer");
		expect(pull.writes).toEqual([]);
	});

	test("lists competing claims with personal REST when an App masks organization membership", async () => {
		const pull = new FakePull();
		pull.before.addLabelsToLabelable = () => void pull.comment(holdClaim("LabeledEvent_1.other"));
		const base = pull.deps();
		const fetch: typeof globalThis.fetch = async (input, init) => {
			const url = new URL(String(input));
			if (url.pathname.endsWith("/comments") && new Headers(init?.headers).get("authorization") === "Bearer app")
				return Response.json(pull.comments.map((row) => ({ ...row, author_association: "CONTRIBUTOR" })));
			return base.fetch(input, init);
		};
		const deps = { ...base, fetch };
		const app = new GitHubReader({ ...base, fetch, readToken: "app" });
		await expect(take(PR, null, deps, {}, async () => app)).rejects.toThrow("held by quest:active");
		expect(nonces(pull)).toEqual(["LabeledEvent_1.other"]);
		expect(pull.writes).toEqual(["add quest:active"]);
	});

	test("a take that failed after adding the label is finished by the same session, not another", async () => {
		const pull = new FakePull();
		const record = memory();
		const failing = pull.deps();
		const { fetch } = failing;
		failing.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
			if (init?.method !== "DELETE" && String(input).endsWith("/comments")) throw new TypeError("offline");
			return fetch(input, init);
		}) as typeof globalThis.fetch;
		await expect(take(PR, null, failing, { record })).rejects.toThrow();
		expect(pull.labels).toEqual(["quest:active"]);
		expect(record.hold).toMatchObject({ token: null, after: null });

		expect(await refused(take(PR, null, pull.deps(), { record: memory() }))).toContain("held by quest:active");
		const hold = await take(PR, null, pull.deps(), { record });
		expect(hold).toEqual({ label: "quest:active", token: "LabeledEvent_1" });
		expect(pull.writes).toEqual(["add quest:active"]);
		expect(record.hold).toMatchObject({ token: "LabeledEvent_1" });
	});

	test("a lost takeover removal reply never causes another session's label to be removed", async () => {
		const pull = new FakePull();
		pull.label("quest:active");
		const ended: HoldEnds = async () => [{ ended: session }];
		const deps = pull.deps();
		pull.dropLabelReply = true;
		deps.sleep = async () => {
			pull.label("quest:active");
			pull.dropLabelReply = false;
		};
		expect(await refused(take(PR, null, deps, { ended }))).toContain("another session holds it");
		expect(pull.writes).toEqual(["remove quest:active"]);
		expect(pull.labels).toEqual(["quest:active"]);
		expect(nonces(pull)).toEqual([]);
	});

	test("a takeover interrupted during removal recovers the old claims even after they leave the timeline page", async () => {
		const pull = new FakePull();
		pull.comment(holdClaim(`${pull.label("quest:active")}.gone`));
		const ended: HoldEnds = async () => [{ ended: session }];
		const record = memory();
		const deps = pull.deps();
		pull.dropLabelReply = true;
		deps.sleep = async () => {
			throw new Error("offline");
		};
		await expect(take(PR, null, deps, { record, ended })).rejects.toThrow("offline");
		expect(nonces(pull)).toHaveLength(2);
		pull.dropLabelReply = false;
		for (let i = 0; i < 100; i++) pull.label(`other-${i}`);
		const hold = await take(PR, null, pull.deps(), { record });
		await release(PR, hold!.token, pull.deps());
		expect(nonces(pull)).toEqual([]);
	});

	test("recovery of a takeover cleans up the old claims as well as the replacement", async () => {
		const pull = new FakePull();
		pull.comment(holdClaim(`${pull.label("quest:active")}.gone`));
		const ended: HoldEnds = async () => [{ ended: session }];
		const record = memory();
		pull.failRead = () => (pull.writes.includes("add quest:active") ? { message: "offline" } : undefined);
		await expect(take(PR, null, pull.deps(), { record, ended })).rejects.toThrow("offline");
		pull.failRead = undefined;
		const hold = await take(PR, null, pull.deps(), { record });
		expect(hold!.token).toBe("LabeledEvent_2");
		await release(PR, hold!.token, pull.deps());
		expect(nonces(pull)).toEqual([]);
	});

	test("landing refuses a hold taken while releasing its own", async () => {
		const pull = new FakePull();
		const token = pull.label("quest:active")!;
		const request = { sha: HEAD, check: clean, token, released: () => pull.label("quest:active") };
		expect(await refused(land(PR, request, pull.deps()))).toContain("held by quest:active");
		expect(pull.writes).toEqual(["remove quest:active"]);
		expect(pull.labels).toEqual(["quest:active"]);
	});

	test.each([true, false])("an interrupted takeover can resume or give up its claim (resume: %s)", async (resume) => {
		const pull = new FakePull();
		pull.label("quest:active");
		const ended: HoldEnds = async (holds) => holds.map(() => ({ ended: session }));
		const record = memory();
		pull.before.removeLabelsFromLabelable = () => {
			throw new Error("GitHub fell over");
		};
		await expect(take(PR, null, pull.deps(), { record, ended })).rejects.toThrow();
		expect(nonces(pull)).toHaveLength(1);
		pull.before = {};

		if (resume) {
			const hold = await take(PR, null, pull.deps(), { record, ended });
			expect(hold!.token).toBe("LabeledEvent_2");
			await release(PR, hold!.token, pull.deps());
			expect(nonces(pull)).toEqual([]);
			return;
		}
		expect(await refused(take(PR, null, pull.deps(), { record }))).toContain("held by quest:active");
		expect(nonces(pull)).toEqual([]);
		expect(record.hold).toBeNull();
		expect((await take(PR, null, pull.deps(), { record: memory(), ended }))!.token).toBe("LabeledEvent_2");
	});

	test("a stale record is dropped, and the PR taken afresh", async () => {
		const pull = new FakePull();
		const record = memory();
		await take(PR, null, pull.deps(), { record });
		expect((await take(PR, null, pull.deps(), { record }))!.token).toBe("LabeledEvent_1");
		pull.labels = [];
		expect((await take(PR, null, pull.deps(), { record }))!.token).toBe("LabeledEvent_2");
		pull.labels = [];
		pull.label("quest:active");
		expect(await refused(take(PR, null, pull.deps(), { record }))).toContain("held by quest:active");
		expect(record.hold).toBeNull();
	});

	test("in any order of requests, at most one session holds the PR, and no takeover removes its label", async () => {
		const outcomes = new Set<string>();
		for (let seed = 1; seed <= 600; seed++) {
			let state = seed;
			const random = (below: number) => {
				state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
				return (state >>> 8) % below;
			};
			const pull = new FakePull();
			const abandoned = seed % 2 === 0;
			if (abandoned) pull.comment(holdClaim(`${pull.label("quest:active")}.gone`));
			const waiting: { name: string; go: () => void }[] = [];
			const turn = (name: string) => new Promise<void>((go) => waiting.push({ name, go }));
			/** Requests reach GitHub one at a time, in an order the seed picks, but for when a session's parallel ones arrive. */
			const deps = (name: string) => {
				const own = pull.deps();
				const { fetch } = own;
				own.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
					await turn(name);
					return fetch(input, init);
				}) as typeof globalThis.fetch;
				return own;
			};
			// Only the abandoned hold's session is ever proven ended.
			const gone: HoldEnds = async (holds) =>
				holds.map(({ key }) => (key === "LabeledEvent_1" ? { ended: session } : { unknown: "it may be live" }));
			const holding = new Set<string>();
			let wins = 0;
			const work = async (name: string) => {
				const own = deps(name);
				for (let step = random(4) * 8; step > 0; step--) await turn(name);
				const hold = await take(PR, null, own, abandoned ? { ended: gone } : {}).catch((error: unknown) => {
					if (!(error instanceof Refusal)) throw error;
					return null;
				});
				if (hold === null) return;
				wins++;
				holding.add(name);
				expect([...holding]).toEqual([name]);
				for (let step = random(6); step > 0; step--) {
					await turn(name);
					expect(pull.labels).toEqual(["quest:active"]);
					expect(pull.events.at(-1)!.id).toBe(hold.token);
				}
				holding.delete(name);
				await release(PR, hold.token, own);
			};
			const running = new Set(["a", "b", "c"]);
			const sessions = Promise.all([...running].map((name) => work(name).finally(() => running.delete(name))));
			sessions.catch(() => {});
			// Half the seeds mix requests evenly; in the rest a session may run on alone, so another's lands long after its reads.
			const longest = seed % 4 < 2 ? 1 : 16;
			let ahead = "";
			let burst = 0;
			while (running.size > 0) {
				await new Promise((go) => setImmediate(go));
				// Picking before every session has a request in would let this host's speed decide who gets ahead.
				if (running.size === 0 || [...running].some((name) => !waiting.some((request) => request.name === name)))
					continue;
				waiting.sort((a, b) => a.name.localeCompare(b.name));
				if (burst-- <= 0 || !waiting.some(({ name }) => name === ahead)) {
					ahead = waiting[random(waiting.length)]!.name;
					burst = random(longest);
				}
				const own = waiting.filter(({ name }) => name === ahead);
				const next = own[random(own.length)]!;
				waiting.splice(waiting.indexOf(next), 1);
				next.go();
			}
			await sessions;
			expect(pull.comments).toEqual([]);
			outcomes.add(`${abandoned} ${wins} ${pull.labels.length}`);
		}
		expect([...outcomes].sort()).toEqual(["false 1 0", "false 2 0", "false 3 0", "true 1 0"]);
	});

	describe("through the CLI", () => {
		const run = async (pull: FakePull, id: string, ...args: string[]) => {
			let [stdout, stderr] = ["", ""];
			stubEnv("GH_TOKEN", "token");
			// Antigravity: no process ends with the session, and no ingest server is configured.
			stubEnv("ANTIGRAVITY_CONVERSATION_ID", id);
			stubGlobal("fetch", pull.deps().fetch);
			try {
				const code = await main(["pr", ...args], {
					stdout: (text) => {
						stdout += text;
					},
					stderr: (text) => {
						stderr += text;
					},
				});
				return { code, stdout, stderr };
			} finally {
				unstubAllEnvs();
				unstubAllGlobals();
			}
		};
		const stored = (id: string) =>
			sessionRecord(process.env, PR, { harness: "agy", session: id, pid: null })!.read()?.token ?? null;

		test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
			"a read-only state directory requires the printed token and warns",
			async () => {
				const pull = new FakePull();
				const dir = tempDir();
				chmodSync(dir, 0o500);
				try {
					const invoke = (...args: string[]) => {
						stubEnv("XDG_STATE_HOME", dir);
						return run(pull, "readonly", ...args);
					};
					const held = await invoke("hold", URL_);
					expect(held).toMatchObject({ code: 0, stdout: "LabeledEvent_1\n" });
					expect(held.stderr).toContain("pass --token");
					const token = held.stdout.trim();
					expect(await invoke("handoff", URL_, "--token", token)).toMatchObject({ code: 0, stdout: held.stdout });
					expect(await invoke("release", URL_, "--token", token)).toMatchObject({ code: 0 });
					expect(pull.labels).toEqual([]);
				} finally {
					chmodSync(dir, 0o700);
				}
			},
		);

		test("a session's hold is found without its token by ready, land, and release", async () => {
			const pull = new FakePull();
			pull.draft = true;
			pull.body = "Summary.\n\n## Waiting\n\n- [x] Maintainer: keep x?";
			expect(await run(pull, "one", "hold", URL_)).toMatchObject({ code: 0, stdout: "LabeledEvent_1\n" });
			expect(stored("one")).toBe("LabeledEvent_1");
			for (const args of [
				["ready", URL_],
				["land", URL_, HEAD],
				["release", URL_],
			])
				expect(await run(pull, "two", ...args)).toMatchObject({ code: 3 });
			expect(await run(pull, "one", "ready", URL_, "--keep-hold")).toMatchObject({ stdout: "LabeledEvent_1\n" });
			expect(pull.labels).toEqual(["quest:active", "quest:awaiting-pick"]);
			expect(pull.body).toBe("Summary.");
			expect(await run(pull, "one", "land", URL_, "9".repeat(40))).toMatchObject({ code: 3 });
			expect(stored("one")).toBe("LabeledEvent_1");

			expect(await run(pull, "one", "land", URL_, HEAD)).toMatchObject({
				code: 3,
				stderr: expect.stringContaining("quest:awaiting-pick"),
			});
			expect(stored("one")).toBe("LabeledEvent_1");
			expect(pull.labels).toEqual(["quest:active", "quest:awaiting-pick"]);
			stubEnv("QUEST_USER_ASKED", "1");
			const landed = await run(pull, "one", "land", URL_, HEAD, "--pick");
			expect(landed).toMatchObject({ code: 0, stdout: `armed ${HEAD}\n` });
			expect(landed.stderr).toContain("released this session's hold");
			expect(pull.labels).toEqual([]);
			expect(pull.comments).toEqual([]);
			expect(stored("one")).toBeNull();

			expect(await run(pull, "one", "hold", URL_)).toMatchObject({ code: 0 });
			expect(await run(pull, "one", "release", URL_)).toMatchObject({ code: 0, stdout: "released quest:active\n" });
			expect(await run(pull, "one", "release", URL_)).toMatchObject({ code: 3 });
		});

		test("a handed-off hold answers only to its token, even for the session itself", async () => {
			const pull = new FakePull();
			expect(await run(pull, "one", "handoff", URL_)).toMatchObject({ code: 3 });
			await run(pull, "one", "hold", URL_);
			for (let i = 0; i < 2; i++)
				expect(await run(pull, "one", "handoff", URL_)).toMatchObject({ code: 0, stdout: "LabeledEvent_1\n" });
			expect(await run(pull, "one", "land", URL_, HEAD)).toMatchObject({ code: 3 });
			// A sub-agent's commands carry its parent's session, whose own commands must still not act on the hold.
			expect(await run(pull, "one", "hold", URL_, "--token", "LabeledEvent_1")).toMatchObject({ code: 0 });
			expect(await run(pull, "one", "land", URL_, HEAD)).toMatchObject({ code: 3 });
			expect(await run(pull, "two", "hold", URL_, "--token", "LabeledEvent_1")).toMatchObject({ code: 0 });
			expect(await run(pull, "two", "release", URL_)).toMatchObject({ code: 0 });
			expect(pull.labels).toEqual([]);
		});

		test("landing a draft this session holds asks for ready first", async () => {
			const pull = new FakePull();
			pull.draft = true;
			await run(pull, "one", "hold", URL_, "--takeover=starter");
			const landed = await run(pull, "one", "land", URL_, HEAD);
			expect(landed).toMatchObject({ code: 3 });
			expect(landed.stderr).toContain(`run quest pr ready ${URL_}`);
			expect(pull.labels).toEqual(["quest:active"]);
		});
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

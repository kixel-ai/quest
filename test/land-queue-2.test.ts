// `quest land` against the shared fake GitHub and local git repositories standing in for github.com (test/land-shared.ts).

import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, test } from "bun:test";

import { track } from "./fixers";
import { pin } from "../packages/core/src/github/land";
import { QUEUE_CHECK } from "../packages/cli/src/land-queue";
import type { FixContext } from "../packages/cli/src/land-watch-fix";
import { readRemote, tempDir } from "./fixture";
import { git, eventFile, queued, report, shown, queueSetup, behind, questOnPath } from "./land-shared";

questOnPath();

// Spawns a fixer wrapper, a POSIX shell script, directly, as only the Linux host does.
const posix = test.skipIf(process.platform === "win32");

describe("the watcher's own queue", () => {
	const setup = queueSetup;
	test("a lost merge response is confirmed from the PR and never merged again", async () => {
		const { forge, pass, intercept } = setup();
		const one = forge.pull("One", { "one.txt": "1\n" });
		let lost = 0;
		intercept.push((url, real) =>
			url.endsWith("/pulls/1/merge") && lost++ === 0
				? real().then(() => Promise.reject(new Error("lost merge response")))
				: undefined,
		);
		await pass();
		report(forge, 1, "SUCCESS");
		expect(await pass()).toEqual(["landed 1"]);
		expect(one.merged).toBe(true);
		expect(forge.merges.map(({ number }) => number)).toEqual([1]);
		expect(await pass()).toEqual([]);
	});

	posix("the land fixer's requeue arms auto-merge pinned to the head, at the back of the queue", async () => {
		const { forge, queue, pass } = setup();
		const one = forge.pull("One", { "one.txt": "1\n" });
		const two = forge.pull("Two", { "two.txt": "2\n" });
		const tools = tempDir();
		const wrapper = join(tools, "wrapper");
		writeFileSync(
			wrapper,
			`#!/bin/sh\nset -eu\nprintf '[{"number":%s,"action":"requeue","reason":"healthy","failure":"just test: render","cause":"flaky"}]' "$2" > quest-land-result.json\n`,
			{ mode: 0o755 },
		);
		const fix: FixContext = {
			root: queue.root,
			fixer: track(wrapper),
			jobs: 1,
			effort: "medium",
			tags: [],
			branches: [],
			timeout: 60,
			token: queue.token,
			read: readRemote,
		};
		await pass(0, fix);
		report(forge, 1, "FAILURE", "flaked\n");
		const finished = eventFile(queue.state, (name) => name.endsWith(".exit"));
		expect(await pass(0, fix)).toEqual(["removed 1", "building 2", "fixing 1"]);
		await finished;
		expect(await pass(0, fix)).toEqual(["requeued 1"]);
		expect(one.landing).toBe(true);
		expect(one.autoMerge!.commitBody).toBe(pin(one.head!));
		expect(one.autoMerge!.enabledAt > two.autoMerge!.enabledAt).toBe(true);
		report(forge, 2, "SUCCESS");
		expect(await pass(0, fix)).toEqual(["landed 2"]);
		expect(await pass(0, fix)).toEqual(["building 1"]);
	});

	posix("the land fixer's requeue hands back a head a finding drew while it ran", async () => {
		const { forge, queue, pass } = setup();
		const one = forge.pull("One", { "one.txt": "1\n" });
		const tools = tempDir();
		const wrapper = join(tools, "wrapper");
		writeFileSync(
			wrapper,
			`#!/bin/sh\nset -eu\nprintf '[{"number":%s,"action":"requeue","reason":"healthy","failure":"just test: render","cause":"flaky"}]' "$2" > quest-land-result.json\n`,
			{ mode: 0o755 },
		);
		const fix: FixContext = {
			root: queue.root,
			fixer: track(wrapper),
			jobs: 1,
			effort: "medium",
			branches: [],
			tags: [],
			timeout: 60,
			token: queue.token,
			read: readRemote,
		};
		await pass(0, fix);
		report(forge, 1, "FAILURE", "flaked\n");
		const finished = eventFile(queue.state, (name) => name.endsWith(".exit"));
		expect(await pass(0, fix)).toEqual(["removed 1", "fixing 1"]);
		await finished;
		// The reviewer posts a check the base requires, so its finding holds.
		forge.repo.required!.push("Rabbit");
		one.runs = [
			...(one.runs ?? []),
			{ name: "Rabbit", conclusion: "SUCCESS", url: "r", context: true, poster: "rabbit[bot]" },
		];
		one.reviews = [{ state: "COMMENTED", author: "rabbit[bot]", body: "[P1] Drops a frame" }];
		expect(await pass(0, fix)).toEqual(["handback 1"]);
		expect(one.landing).toBeFalsy();
		expect(one.comments?.at(-1)?.body).toContain("finding by rabbit[bot]: drops a frame");
		expect(one.comments?.at(-1)?.body).toContain("<!-- quest land: unanswered_signal -->");
	});

	posix(
		"parks a cause: base PR out of own-queue selection, lets a base-fix PR land, and auto-requeues on advance",
		async () => {
			const { forge, queue, pass } = setup();
			// Land an initial PR so the own queue records a last green base commit for the culprit range.
			const initial = forge.pull("Initial", { "init.txt": "ok\n" });
			expect(await pass()).toEqual(["building 1"]);
			report(forge, 1, "SUCCESS");
			expect(await pass()).toEqual(["landed 1"]);
			const greenBase = forge.main();
			expect(initial.merged).toBe(true);

			// Advance main to a broken commit, then queue an unrelated PR.
			forge.advance({ "broken.txt": "bad\n" });
			const brokenBase = forge.main();
			const one = forge.pull("Feature", { "feature.txt": "1\n" });
			const tools = tempDir();
			const wrapper = join(tools, "wrapper");
			writeFileSync(
				wrapper,
				`#!/bin/sh\nset -eu\nprintf '[{"number":%s,"action":"requeue","reason":"reproduces on base","failure":"[tests.tsc]","cause":"base"}]' "$2" > quest-land-result.json\n`,
				{ mode: 0o755 },
			);
			const fix: FixContext = {
				root: queue.root,
				fixer: track(wrapper),
				jobs: 1,
				effort: "medium",
				tags: [],
				branches: [],
				timeout: 60,
				token: queue.token,
				read: readRemote,
			};
			expect(await pass(0, fix)).toEqual(["building 2"]);
			report(forge, 2, "FAILURE", "quest: tsc failed in 1.2s: exit 1\n");
			const finished = eventFile(queue.state, (name) => name.endsWith(".exit"));
			expect(await pass(0, fix)).toEqual(["removed 2", "fixing 2"]);
			await finished;
			expect(await pass(0, fix)).toEqual(["parked 2"]);
			expect(one.landing).toBeFalsy();
			expect(shown(forge)[2]).toBe("queued Waiting for main to move");
			const queueCheck = forge.repo
				.checkRuns!.filter((run) => run.name === QUEUE_CHECK && run.head_sha === one.head)
				.at(-1)!;
			expect(String(queueCheck.output.summary)).toContain(brokenBase.slice(0, 12));
			expect(String(queueCheck.output.summary)).toContain(
				`${greenBase.slice(0, 12)}..${brokenBase.slice(0, 12)}`,
			);
			expect(forge.comment(2)).toContain(`${greenBase.slice(0, 12)}..${brokenBase.slice(0, 12)}`);

			// A base-fix PR enters the queue, builds ahead of the parked PR, and lands to heal main.
			const baseFix = forge.pull("Fix base", { "broken.txt": "fixed\n" });
			expect(await pass(0, fix)).toEqual(["building 3"]);
			expect(shown(forge)[2]).toBe("queued Waiting for main to move");
			report(forge, 3, "SUCCESS");
			expect(await pass(0, fix)).toEqual(["landed 3"]);
			expect(baseFix.merged).toBe(true);

			// Once main advanced, the parked PR auto-requeues and then builds and lands on the healed base.
			expect(await pass(0, fix)).toEqual(["requeued 2"]);
			expect(one.landing).toBe(true);
			expect(one.autoMerge!.commitBody).toBe(pin(one.head!));
			expect(await pass(0, fix)).toEqual(["building 2"]);
			report(forge, 2, "SUCCESS");
			expect(await pass(0, fix)).toEqual(["landed 2"]);
			expect(one.merged).toBe(true);
		},
	);

	/** A pre-receive hook on `repository` that runs `refuse` for a push to `ref` only, so queue branches still push. */
	function refuseRef(repository: string, ref: string, refuse: string): string {
		const hook = join(repository, "hooks/pre-receive");
		writeFileSync(
			hook,
			`#!/bin/sh\nwhile read old new ref; do\n[ "$ref" = '${ref}' ] || continue\n${refuse}\ndone\nexit 0\n`,
			{ mode: 0o755 },
		);
		return hook;
	}

	test("restart after pushing a prepared head accepts only that recorded merge", async () => {
		const context = setup();
		const { forge, pass, intercept } = context;
		const pull = await behind(context);
		const pin = pull.head!;
		// The daemon stops after pushing its merge to the PR's branch, before GitHub merges it.
		intercept.push((url) => (url.endsWith("/pulls/1/merge") ? Promise.reject(new Error("stopped")) : undefined));
		await expect(pass()).rejects.toThrow("stopped");
		expect(pull.head).not.toBe(pin);
		expect(git(forge.origin, "show", "-s", "--format=%P", pull.head!)).toBe(`${pin} ${forge.main()}`);
		intercept.length = 0;
		expect(await pass()).toEqual(["landed 1"]);
		expect(pull.merged).toBe(true);
	});

	test("restart rejects a writer's commit after a recorded merge", async () => {
		const context = setup();
		const { forge, pass, intercept } = context;
		const pull = await behind(context);
		intercept.push((url) => (url.endsWith("/pulls/1/merge") ? Promise.reject(new Error("stopped")) : undefined));
		await expect(pass()).rejects.toThrow("stopped");
		intercept.length = 0;
		// A writer pushes a commit of its own over the recorded merge.
		const writer = git(forge.origin, "commit-tree", `${pull.head!}^{tree}`, "-p", pull.head!, "-m", "writer");
		git(forge.origin, "update-ref", "refs/heads/topic-1", writer);
		// The pass ejects the moved head and ends its build.
		expect(await pass()).toEqual(["ejected 1", "left 1"]);
		expect(forge.merges).toEqual([]);
		expect(pull.merged).toBeFalsy();
		expect(forge.comment(1)).toContain("<!-- quest land: head_moved -->");
	});

	test.each(["refused", "moved"])("a fork's fallback base push GitHub %s stops without closing", async (mode) => {
		const { forge, queue, pass, hooks } = setup();
		const pull = forge.pull("Fork", { "fork.txt": "yes" }, { contributor: "friend", edits: false });
		forge.advance({ "base.txt": "new" });
		await pass();
		report(forge, 1, "SUCCESS");
		if (mode === "refused") refuseRef(forge.origin, "refs/heads/main", "echo GH013 >&2; exit 1");
		// The base moves after the queue checked it, as its push token is minted.
		else hooks.token = () => void ((hooks.token = undefined), forge.advance({ "race.txt": "new" }));
		// A moved base ends the landing silently; the next pass rebuilds the pick on it.
		expect(await pass()).toEqual(mode === "refused" ? ["ejected 1"] : []);
		expect(pull.closed).not.toBe(true);
		expect(existsSync(join(queue.state, "fallback.json"))).toBe(false);
		if (mode === "refused") {
			expect(forge.comment(1)).toContain("GH013");
			expect(shown(forge)[1]).toBe("failure Removed from the queue");
		} else {
			expect(await pass()).toEqual(["building 1"]);
			expect(git(forge.origin, "rev-parse", `${queued(forge, 1)!}^2`)).toBe(forge.main());
		}
	});

	test("a fork's fallback base push retries GitHub's transient Repository not found", async () => {
		const { forge, pass, pauses } = setup();
		const pull = forge.pull("Fork", { "fork.txt": "yes" }, { contributor: "friend", edits: false });
		forge.advance({ "base.txt": "new" });
		await pass();
		report(forge, 1, "SUCCESS");
		const hook = refuseRef(forge.origin, "refs/heads/main", `rm "$0"; echo 'Repository not found.' >&2; exit 1`);
		expect(await pass()).toEqual(["landed 1"]);
		expect(existsSync(hook)).toBe(false);
		expect(pauses).toEqual([1000]);
		expect(pull.closed).toBe(true);
	});

	test.each(["edited", "held"])("a fork's interrupted fallback respects a PR %s before restart", async (mode) => {
		const { forge, queue, pass, hooks } = setup();
		const body = "## Caused by\n\n- [upstream/project#8](u) - dropped a row (found by reviewer Pullfrog)";
		const pull = forge.pull("Fork", { "fork.txt": "yes" }, { contributor: "friend", edits: false, pull: { body } });
		forge.advance({ "base.txt": "new" });
		const base = forge.main();
		expect(await pass()).toEqual(["building 1"]);
		report(forge, 1, "SUCCESS");
		hooks.token = () => {
			throw new Error("stopped before fallback push");
		};
		await expect(pass()).rejects.toThrow("stopped before fallback push");
		const fallback = join(queue.state, "fallback.json");
		expect(existsSync(fallback)).toBe(true);
		expect(forge.main()).toBe(base);

		hooks.token = undefined;
		const pick = pull.autoMerge;
		if (mode === "held") pull.labels = ["quest:active"];
		pull.body = body.replace(" Pullfrog", "");
		expect(await pass()).toEqual(mode === "held" ? ["left 1"] : ["ejected 1"]);
		expect(forge.main()).toBe(base);
		expect(pull.closed).not.toBe(true);
		expect(existsSync(fallback)).toBe(false);
		if (mode === "held") {
			expect(pull.autoMerge).toEqual(pick);
			expect(forge.comment(1)).toBeUndefined();
		} else {
			expect(pull.landing).toBe(false);
			expect(forge.comment(1)).toContain("<!-- quest land: caused_by -->");
		}
	});

	test.each(["withdrawn", "closed", "re-armed"])(
		"a fork's interrupted fallback drops a pick %s after the queue snapshot",
		async (mode) => {
			const { forge, queue, pass, hooks, intercept } = setup();
			const pull = forge.pull("Fork", { "fork.txt": "yes" }, { contributor: "friend", edits: false });
			forge.advance({ "base.txt": "new" });
			const base = forge.main();
			expect(await pass()).toEqual(["building 1"]);
			report(forge, 1, "SUCCESS");
			hooks.token = () => {
				throw new Error("stopped before fallback push");
			};
			await expect(pass()).rejects.toThrow("stopped before fallback push");
			const fallback = join(queue.state, "fallback.json");
			expect(existsSync(fallback)).toBe(true);
			hooks.token = undefined;

			let changed = false;
			intercept.push((url, real) => {
				if (changed || !url.endsWith("/graphql")) return;
				return real().then(async (response) => {
					// The first snapshot still lists the saved pick. The next read sees the change.
					const snapshot = (await response.clone().json()) as { data?: { repository?: { queue?: unknown } } };
					if (snapshot.data?.repository?.queue) {
						changed = true;
						if (mode === "withdrawn") {
							pull.landing = false;
							delete pull.autoMerge;
						} else if (mode === "closed") pull.closed = true;
						else pull.autoMerge = { ...pull.autoMerge!, enabledAt: "2026-10-26T00:00:59Z" };
					}
					return response;
				});
			});
			const result = await pass();
			expect(changed).toBe(true);
			expect(forge.main()).toBe(base);
			expect(result).toEqual(mode === "re-armed" ? ["left 1", "building 1"] : ["left 1"]);
			expect(pull.closed === true).toBe(mode === "closed");
			expect(forge.comment(1)).toBeUndefined();
			expect(existsSync(fallback)).toBe(false);
		},
	);

	test.each([1, 5])(
		"a prepared-head push GitHub answers Repository not found %i times retries with bounded backoff",
		async (failures) => {
			const context = setup();
			const { forge, pass, pauses } = context;
			const pull = await behind(context);
			const count = join(tempDir(), "failures");
			writeFileSync(count, "");
			refuseRef(
				forge.origin,
				"refs/heads/topic-1",
				`[ "$(wc -c < '${count}')" -ge ${failures} ] && exit 0\nprintf x >> '${count}'\necho 'Repository not found.' >&2; exit 1`,
			);
			if (failures === 1) {
				expect(await pass()).toEqual(["landed 1"]);
				expect(pauses).toEqual([1000]);
			} else {
				// Four retries, then the failure is the refusal it was before.
				expect(await pass()).toEqual(["refused 1"]);
				expect(pauses).toEqual([1000, 2000, 4000, 8000]);
				expect(forge.comment(1)).toContain("Repository not found");
				expect(forge.comment(1)).toContain("<!-- quest land: merge_refused -->");
				expect(pull.merged).toBeFalsy();
			}
		},
	);

	test("a prepared head's transient 409 is retried rather than ejected as head_moved", async () => {
		const context = setup();
		const { forge, pass, pauses } = context;
		const pull = await behind(context);
		pull.mergeRefusals = [{ status: 409, message: "Head branch was modified" }];
		expect(await pass()).toEqual(["landed 1"]);
		expect(pauses).toEqual([500]);
		expect(forge.comment(1)).toBeUndefined();
	});

	// A maintainer disarms the PR during a retry's backoff while the commit stays the head, so the pinned
	// merge would still succeed.
	test.each([
		["a stale head after the gate's push", 409, "Head branch was modified", true],
		["a stale conflict report on the pin", 405, "Pull Request has merge conflicts", true],
		["a 405 while GitHub recomputes", 405, "Pull Request is not mergeable", true],
		["a base that moved", 409, "Base branch was modified", false],
	] as const)(
		"a pick withdrawn during the backoff of %s merges nothing more",
		async (_, status, message, prepared) => {
			const context = setup();
			const { forge, pass, pauses, hooks } = context;
			const pull = prepared ? await behind(context) : forge.pull("Plain", { "plain.txt": "yes" });
			if (!prepared) {
				await pass();
				report(forge, 1, "SUCCESS");
			}
			const tested = pull.head;
			pull.mergeRefusals = [{ status, message }];
			hooks.pause = () => {
				pull.landing = false;
				delete pull.autoMerge;
			};
			expect(await pass()).toEqual(["refused 1"]);
			expect(pauses).toEqual([500]);
			expect(forge.merges).toHaveLength(1);
			expect(pull.merged).toBeFalsy();
			// The queue check stays on the head the pick was tested at, which a prepared push moved on from.
			const check = forge.repo
				.checkRuns!.filter((run) => run.name === QUEUE_CHECK && run.head_sha === tested)
				.at(-1)!;
			expect(`${check.conclusion} ${String(check.output.title)}`).toBe("neutral Left the queue");
			expect(forge.comment(1)).toBeUndefined();
		},
	);

	// The client itself resends the merge after a rate-limit wait or a 5xx, at the same pinned head.
	test.each([
		[
			"a rate-limit wait",
			() => Response.json({ message: "rate limit" }, { status: 429, headers: { "retry-after": "60" } }),
		],
		["a 5xx pause", () => Response.json({ message: "Server Error" }, { status: 502 })],
	] as const)("a pick withdrawn during the client's %s is not merged by its resend", async (_, failure) => {
		const { forge, pass, pauses, hooks, intercept } = setup();
		const pull = forge.pull("Plain", { "plain.txt": "yes" });
		await pass();
		report(forge, 1, "SUCCESS");
		const sent: number[] = [];
		intercept.push((url, real) => {
			if (!url.endsWith("/pulls/1/merge")) return;
			sent.push(1);
			return sent.length === 1 ? Promise.resolve(failure()) : real();
		});
		hooks.pause = () => {
			pull.landing = false;
			delete pull.autoMerge;
		};
		expect(await pass()).toEqual(["refused 1"]);
		expect(pauses).toHaveLength(1);
		expect(sent).toHaveLength(1);
		expect(pull.merged).toBeFalsy();
		expect(shown(forge)[1]).toBe("neutral Left the queue");
		expect(forge.comment(1)).toBeUndefined();
	});

	test("a pick still armed after the client's 5xx pause is merged by its resend", async () => {
		const { forge, pass, intercept } = setup();
		const pull = forge.pull("Plain", { "plain.txt": "yes" });
		await pass();
		report(forge, 1, "SUCCESS");
		let failed = false;
		intercept.push((url) => {
			if (!url.endsWith("/pulls/1/merge") || failed) return;
			failed = true;
			return Promise.resolve(Response.json({ message: "Server Error" }, { status: 502 }));
		});
		expect(await pass()).toEqual(["landed 1"]);
		expect(pull.merged).toBe(true);
	});

	test("a pick re-armed during the backoff is another pick, and merges nothing more", async () => {
		const context = setup();
		const { forge, pass, hooks } = context;
		const pull = await behind(context);
		pull.mergeRefusals = [{ status: 409, message: "Head branch was modified" }];
		hooks.pause = () => void (pull.autoMerge = { ...pull.autoMerge!, enabledAt: "2026-10-26T00:00:59Z" });
		expect(await pass()).toEqual(["refused 1"]);
		expect(forge.merges).toHaveLength(1);
		expect(pull.merged).toBeFalsy();
	});

	// moq-dev/moq#7407: GitHub still showed the pin after the queue's base-merge push and refused the
	// merge as conflicting, since that pin conflicts with the base.
	test("a prepared head's 405 conflict on the stale pin is retried rather than ejected as head_moved", async () => {
		const context = setup();
		const { forge, pass, pauses, hooks } = context;
		const pull = await behind(context);
		const pin = pull.head;
		pull.mergeRefusals = [{ status: 405, message: "Pull Request has merge conflicts" }];
		const seen: (string | undefined)[] = [];
		forge.beforeMerge = () => void seen.push(pull.head);
		// The first token is the base-merge push; GitHub misses it for the merge, the re-read, and the pick's re-check.
		hooks.token = () => void ((hooks.token = undefined), (forge.lag = 3));
		expect(await pass()).toEqual(["landed 1"]);
		expect(seen[1]).toBe(pin);
		expect(pauses).toEqual([500]);
		expect(forge.comment(1)).toBeUndefined();
	});
});

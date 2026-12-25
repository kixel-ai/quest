// How often the watcher polls GitHub while builds run.

import { describe, expect, test } from "bun:test";
import { tempDir } from "@kixel-ai/quest-cli/test/fixture";
import { type GitHubDependencies, memoryResponseCache } from "@kixel-ai/quest-github/client";
import {
	ACTIVE_MAX_DELAY,
	ACTIVE_MIN_DELAY,
	activePollDelay,
	daemonLoop,
	IDLE_DELAY,
	privateRepository,
	type RateLimit,
	recordRateLimit,
} from "../src/land-daemon";
import { createWatchIteration, SIGNAL_CACHE_TTL, watchPermissions } from "../src/land-watch";
import { REPOSITORY as FORGE_REPOSITORY, queued, queueSetup, report } from "./land-shared";
import { at, deps, HEAD, type Pull, REPOSITORY, world } from "./land-watch-shared";

describe("adaptive active-build polling", () => {
	test("GitHub merge-queue watcher keeps idle cadence, bypasses cache for front PRs, and caches deep queued PRs", async () => {
		const state = tempDir();
		const activeFront: Pull = {
			number: 1,
			head: HEAD,
			updatedAt: at(0),
			removals: [],
			enqueues: [],
			queued: at(0),
			queueState: "AWAITING_CHECKS",
			// Optional bot finding on pass 1: becomes required on pass 2 without bumping PR.updatedAt.
			activity: {
				reviews: {
					pageInfo: { hasNextPage: false, endCursor: null },
					nodes: [
						{
							id: "r1",
							url: "https://github.com/upstream/project/pull/1#pullrequestreview-1",
							state: "COMMENTED",
							author: { __typename: "Bot", login: "rabbit" },
							authorAssociation: "NONE",
							body: "[P1] Late required check finding",
							submittedAt: at(0),
							commit: { oid: HEAD },
						},
					],
				},
			},
			requiredBy: { [HEAD]: [] },
		};
		const nextInLine: Pull = {
			number: 2,
			head: HEAD,
			updatedAt: at(1),
			removals: [],
			enqueues: [],
			queued: at(1),
			queueState: "QUEUED",
		};
		const deepQueued: Pull = {
			number: 3,
			head: HEAD,
			updatedAt: at(2),
			removals: [],
			enqueues: [],
			queued: at(2),
			queueState: "QUEUED",
		};
		const github = world([activeFront, nextInLine, deepQueued]);
		let rules: Record<string, unknown>[] = [{ type: "merge_queue" }];
		const queries: string[] = [];
		const baseDeps = deps(github);
		const tracked: GitHubDependencies = {
			...baseDeps,
			fetch: (async (input, init) => {
				const url = new URL(String(input));
				if (url.pathname.includes("/rules/branches/")) return Response.json(rules);
				if (url.pathname === "/graphql") {
					queries.push(String(JSON.parse(String(init?.body)).query));
				}
				return baseDeps.fetch(input, init);
			}) as typeof fetch,
		};
		const iteration = createWatchIteration({
			repository: REPOSITORY,
			base: "main",
			state,
			probe: tracked,
			deps: tracked,
			ownDeps: tracked,
			queue: {
				root: privateRepository(state),
				state,
				method: "squash",
				batch: 1,
				timeout: 60,
				token: async () => "fake",
				read: async () => "",
			},
			warn: () => {},
		});

		const count = (fragment: string) => queries.filter((q) => q.includes(fragment)).length;

		// Pass 1: reads viewer once and reads activity for all 3 PRs; returns idle cadence.
		expect(await iteration()).toBe("idle");
		expect(count("viewer")).toBe(1);
		expect(count("pullRequest(number: 1)")).toBe(1);
		expect(count("pullRequest(number: 2)")).toBe(1);
		expect(count("pullRequest(number: 3)")).toBe(1);
		expect(github.mutations).toEqual([]);

		// Pass 2 (steady state, no comments posted): viewer is cached (1 query total), front PRs (#1, #2) are
		// always re-read, and deep #3 stays cached.
		github.now += IDLE_DELAY;
		expect(await iteration()).toBe("idle");
		expect(count("viewer")).toBe(1);
		expect(count("pullRequest(number: 1)")).toBe(2);
		expect(count("pullRequest(number: 2)")).toBe(2);
		expect(count("pullRequest(number: 3)")).toBe(1);

		// Pass 3: rabbit posts its required check on #1 without bumping #1's updatedAt.
		// Front PR #1 bypasses cache and catches it immediately; deep #3 stays cached.
		activeFront.requiredBy = { [HEAD]: ["rabbit[bot]"] };
		github.now += IDLE_DELAY;
		expect(await iteration()).toBe("idle");
		expect(count("pullRequest(number: 1)")).toBe(3);
		expect(count("pullRequest(number: 2)")).toBe(3);
		expect(count("pullRequest(number: 3)")).toBe(1);
		expect(github.mutations).toContain("dequeuePullRequest 1");

		// Pass 4 (rules change): invalidates deep #3's cached clean entry and re-reads it.
		rules = [{ type: "merge_queue" }, { type: "required_status_checks" }];
		github.now += IDLE_DELAY;
		expect(await iteration()).toBe("idle");
		expect(count("pullRequest(number: 3)")).toBe(2);

		// Pass 5 (past SIGNAL_CACHE_TTL): revalidates deep #3 even without updatedAt or rule changes.
		github.now += SIGNAL_CACHE_TTL + 1000;
		expect(await iteration()).toBe("idle");
		expect(count("pullRequest(number: 3)")).toBe(3);

		// Pass 6 (a check arrives on deep #3, which leaves updatedAt alone): immediately re-reads it.
		deepQueued.checkCount = 1;
		github.now += IDLE_DELAY;
		expect(await iteration()).toBe("idle");
		expect(count("pullRequest(number: 3)")).toBe(4);

		// Pass 7 (deep #3 updatedAt advances with a maintainer decision): immediately re-reads and dequeues #3.
		deepQueued.updatedAt = at(20);
		deepQueued.activity = {
			comments: {
				pageInfo: { hasNextPage: false, endCursor: null },
				nodes: [
					{
						author: { __typename: "User", login: "maintainer" },
						authorAssociation: "OWNER",
						body: "Maintainer decision: hold this PR.",
						createdAt: at(20),
						url: "https://github.com/upstream/project/pull/3#issuecomment-1",
					},
				],
			},
		};
		github.now += IDLE_DELAY;
		expect(await iteration()).toBe("idle");
		expect(count("pullRequest(number: 3)")).toBe(5);
		expect(github.mutations).toContain("dequeuePullRequest 3");
	});

	test("own-queue daemonLoop polls active builds every 5s with conditional 304s, wakes immediately on check completion, and respects rate-limit and error backoff", async () => {
		const { forge, queue } = queueSetup();
		forge.pull("Fast land", { "fast.txt": "ok\n" });
		let clock = Date.parse("2026-04-12T12:00:00Z");
		const delays: number[] = [];
		const warnings: string[] = [];
		const limits = new Map<string, RateLimit>();
		const requests: { method: string; path: string; status: number; ifNoneMatch: string | null }[] = [];
		const baseDeps = await forge.deps(watchPermissions(true).api);
		const cache = memoryResponseCache();
		let failNext = false;
		let simulatedQuota: { remaining: number; limit: number } = { remaining: 4800, limit: 5000 };
		const trackedDeps: GitHubDependencies = {
			...baseDeps,
			cache,
			now: () => clock,
			warn: (line) => warnings.push(line),
			sleep: async (ms) => {
				delays.push(ms);
				clock += ms;
			},
			fetch: (async (input, init) => {
				const req = new Request(input, init);
				const res = await baseDeps.fetch(input, init);
				const headers = new Headers(res.headers);
				headers.set("x-ratelimit-resource", "core");
				headers.set("x-ratelimit-limit", String(simulatedQuota.limit));
				headers.set("x-ratelimit-remaining", String(simulatedQuota.remaining));
				headers.set("x-ratelimit-reset", String(Math.floor((clock + 3600_000) / 1000)));
				recordRateLimit(limits, headers);
				const url = new URL(req.url);
				requests.push({
					method: req.method,
					path: url.pathname,
					status: res.status,
					ifNoneMatch: req.headers.get("if-none-match"),
				});
				return new Response(res.status === 304 ? null : await res.text(), {
					status: res.status,
					statusText: res.statusText,
					headers,
				});
			}) as typeof fetch,
		};
		queue.token = async () => trackedDeps.token;
		const iteration = createWatchIteration({
			repository: FORGE_REPOSITORY,
			base: "main",
			state: queue.state,
			probe: trackedDeps,
			deps: trackedDeps,
			ownDeps: trackedDeps,
			queue,
			warn: (line) => warnings.push(line),
		});

		let ticks = 0;
		let graphqlBeforePolls = 0;
		await daemonLoop(
			async () => {
				ticks++;
				if (failNext) {
					failNext = false;
					throw new Error("simulated pass failure");
				}
				const result = await iteration();
				forge.settle();
				if (ticks === 1) {
					// Tick 1: started build -> active, sleeps 5s.
					expect(result).toBe("active");
					const sha = queued(forge)!;
					forge.repo.commitRuns ??= {};
					forge.repo.commitRuns[sha] = [];
					graphqlBeforePolls = requests.filter((r) => r.path === "/graphql").length;
					// Drop remaining quota to 20% before tick 2's poll so tick 2 backs off to 10s.
					simulatedQuota = { remaining: 1000, limit: 5000 };
				} else if (ticks === 2) {
					// Tick 2: lightweight REST poll (200 with ETag), zero GraphQL calls; sleeps 10s due to 20% quota.
					expect(result).toBe("active");
					expect(requests.filter((r) => r.path === "/graphql").length).toBe(graphqlBeforePolls);
					simulatedQuota = { remaining: 4800, limit: 5000 };
				} else if (ticks === 3) {
					// Tick 3: conditional If-None-Match gets 304 Not Modified, zero GraphQL calls; sleeps 5s again.
					expect(result).toBe("active");
					expect(requests.filter((r) => r.path === "/graphql").length).toBe(graphqlBeforePolls);
					const lastCheckRuns = requests.filter((r) => r.path.endsWith("/check-runs")).at(-1);
					expect(lastCheckRuns?.status).toBe(304);
					expect(lastCheckRuns?.ifNoneMatch).toBeTruthy();
					// Now checks pass! Next tick wakes immediately to full pass and lands.
					report(forge, "SUCCESS");
				} else if (ticks === 4) {
					// Tick 4: lightweight poll sees check completion -> immediately runs full pass -> lands -> immediate (0ms sleep)!
					expect(result).toBe("immediate");
					expect(warnings.some((w) => w.startsWith("landed 1 "))).toBe(true);
				} else if (ticks === 5) {
					// Tick 5: immediate post-land refresh pass -> queue is now empty -> idle (60s sleep)!
					expect(result).toBe("idle");
					// Trigger consecutive pass failures on ticks 6-7 to verify exponential backoff (1s, 2s).
					failNext = true;
				}
				return result;
			},
			trackedDeps,
			() => ticks >= 6,
			() => activePollDelay(limits.values(), clock),
		);
		// GitHub marks the moved branch's PR merged as the base push lands it, so the landing needs no settling pause.
		expect(delays).toEqual([ACTIVE_MIN_DELAY, ACTIVE_MAX_DELAY, ACTIVE_MIN_DELAY, IDLE_DELAY, 1000]);
	});

	test("own-queue daemon runs a safety-net full pass after 60s even when check state has not changed, and never skips an immediate post-land pass", async () => {
		const { forge, queue } = queueSetup();
		forge.pull("First", { "first.txt": "1\n" });
		forge.pull("Second", { "second.txt": "2\n" });
		let clock = Date.parse("2026-04-12T12:00:00Z");
		const baseDeps = await forge.deps(watchPermissions(true).api);
		let graphqlCount = 0;
		const trackedDeps: GitHubDependencies = {
			...baseDeps,
			cache: memoryResponseCache(),
			now: () => clock,
			warn: () => {},
			sleep: async () => {},
			fetch: (async (input, init) => {
				const url = new URL(new Request(input, init).url);
				if (url.pathname === "/graphql") graphqlCount++;
				return baseDeps.fetch(input, init);
			}) as typeof fetch,
		};
		queue.token = async () => trackedDeps.token;
		const iteration = createWatchIteration({
			repository: FORGE_REPOSITORY,
			base: "main",
			state: queue.state,
			probe: trackedDeps,
			deps: trackedDeps,
			ownDeps: trackedDeps,
			queue,
			warn: () => {},
		});

		expect(await iteration()).toBe("active");
		forge.settle();
		const sha1 = queued(forge)!;
		forge.repo.commitRuns ??= {};
		forge.repo.commitRuns[sha1] = [];
		const afterFirstFull = graphqlCount;

		// At +5s: lightweight REST probe only, zero GraphQL calls.
		clock += 5_000;
		expect(await iteration()).toBe("active");
		expect(graphqlCount).toBe(afterFirstFull);

		// At +60s: safety-net full pass runs even though checks are unchanged.
		clock += 55_000;
		expect(await iteration()).toBe("active");
		expect(graphqlCount).toBeGreaterThan(afterFirstFull);

		clock += 5_000;
		report(forge, "SUCCESS");
		expect(await iteration()).toBe("immediate");
		forge.settle();

		// Immediate follow-up pass at +0ms must run a full pass (starting PR 2).
		expect(await iteration()).toBe("active");
		forge.settle();
		expect(queued(forge)).toBeTruthy();
	});
});

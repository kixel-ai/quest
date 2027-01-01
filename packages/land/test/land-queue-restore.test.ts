// What the own queue does when GitHub refuses to put a landed pick's head branch back.

import { describe, expect, test } from "bun:test";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PermissionRefused } from "../src/land-daemon";
import { RESTORE_ATTEMPTS } from "../src/land-queue";
import { git, questOnPath, queued, queueSetup, report, shown } from "./land-shared";
import { recordAlerts } from "./land-watch-shared";

questOnPath();

describe("a head branch GitHub refuses to restore", () => {
	/** A landing of two picks whose base moved after both heads did, after which `guard` keeps One's branch from moving. */
	async function stuck(guard: (origin: string) => void) {
		const context = queueSetup({ batch: 2 });
		const { forge, pass, hooks, queue } = context;
		const { alerts, posted: raised } = recordAlerts(queue.state);
		queue.alerts = alerts;
		const raise = alerts.raise.bind(alerts);
		// The receiver looks for the failed check on the head an alert names.
		alerts.raise = (...args) => {
			expect(shown(forge)[1]).toBe("failure Removed from the queue");
			raise(...args);
		};
		const one = forge.pull("One", { "one.txt": "1\n" });
		const two = forge.pull("Two", { "two.txt": "2\n" });
		const pins = [one.head!, two.head!];
		await pass();
		const moved = git(forge.origin, "rev-parse", `${queued(forge)!}^`);
		report(forge, "SUCCESS");
		let tokens = 0;
		hooks.token = () => {
			if (++tokens !== 3) return;
			forge.advance({ "race.txt": "new\n" });
			guard(forge.origin);
		};
		await expect(pass()).rejects.toThrow("restoring topic-1");
		hooks.token = undefined;
		const refusals = () => {
			// Concurrent moves can record either head first.
			const heads = JSON.parse(readFileSync(join(queue.state, "queue.json"), "utf8")).active.landing.heads;
			return heads.find(({ number }: { number: number }) => number === one.number).refused?.count ?? 0;
		};
		return { ...context, one, two, pins, moved, refusals, raised };
	}

	test("is counted once a minute, then ejects its PR alone, and the others land", async () => {
		const context = await stuck((origin) =>
			writeFileSync(
				join(origin, "hooks", "pre-receive"),
				"#!/bin/sh\ngrep -q ' refs/heads/topic-1$' || exit 0\necho 'error: GH013: Repository rule violations' >&2\nexit 1\n",
				{ mode: 0o755 },
			),
		);
		const { forge, pass, one, two, pins, moved, refusals, raised } = context;
		// The other branch goes back at once, and the daemon's quick retries count nothing.
		expect(forge.ref("upstream/project", "refs/heads/topic-2")).toBe(pins[1]!);
		for (let retry = 0; retry < 4; retry++) await expect(pass()).rejects.toThrow("restoring topic-1");
		expect(refusals()).toBe(1);
		for (let minute = 1; minute < RESTORE_ATTEMPTS - 1; minute++)
			await expect(pass(minute)).rejects.toThrow("restoring topic-1");
		expect(raised).toEqual([]);
		expect(await pass(RESTORE_ATTEMPTS - 1)).toEqual(["ejected 1", "building 2"]);
		expect([one.landing, one.closed, one.head]).toEqual([false, undefined, moved]);
		const said = one.comments!.at(-1)!.body;
		for (const part of ["`topic-1`", moved, pins[0]!, "<!-- quest land: restore_refused -->"])
			expect(said).toContain(part);
		// The alert names the head GitHub shows, whose own checks the receiver reads.
		expect(raised).toEqual([
			{
				source: "queue",
				key: "queue:upstream/project:1",
				title: "upstream/project#1: GitHub refused to restore topic-1",
				repo: "upstream/project",
				body: expect.any(String),
				url: expect.stringMatching(/\/pull\/1$/),
				ref: "main",
				event: "restore_refused",
				candidate_sha: one.head!,
			},
		]);
		for (const part of ["`topic-1`", moved, pins[0]!]) expect(raised[0]!.body).toContain(part);
		report(forge, "SUCCESS");
		expect(await pass(RESTORE_ATTEMPTS)).toEqual(["landed 2"]);
		expect([two.merged, one.merged, one.comments!.length]).toEqual([true, undefined, 1]);
		// Still on the candidate that never landed, until someone restores it.
		expect(forge.ref("upstream/project", "refs/heads/topic-1")).toBe(moved);
	});

	/** A ref GitHub cannot update for now, as another writer's lock leaves it. */
	const lock = (origin: string) => join(origin, "refs", "heads", "topic-1.lock");
	const denied = () => {
		throw new PermissionRefused("GitHub App request failed: HTTP 422");
	};

	test("counts a refused token as a refusal", async () => {
		const { forge, pass, hooks, raised } = await stuck((origin) => writeFileSync(lock(origin), ""));
		rmSync(lock(forge.origin));
		hooks.token = () => void (raised.length === 0 && denied());
		for (let minute = 1; minute < RESTORE_ATTEMPTS; minute++)
			await expect(pass(minute)).rejects.toThrow("restoring topic-1");
		expect(await pass(RESTORE_ATTEMPTS)).toEqual(["ejected 1", "building 2"]);
	});

	test("lands and closes a PR whose head the App may not even move", async () => {
		const { forge, pass, hooks } = queueSetup();
		const one = forge.pull("One", { "one.txt": "1\n" });
		const pin = one.head!;
		await pass();
		report(forge, "SUCCESS");
		let tokens = 0;
		hooks.token = () => void (++tokens === 1 && denied());
		expect(await pass()).toEqual(["landed 1"]);
		expect([one.closed, one.merged, one.head]).toEqual([true, undefined, pin]);
	});

	test("never counts a failure of GitHub's own, and restores the branch once it passes", async () => {
		const { forge, pass, pins, refusals, raised, one } = await stuck((origin) => writeFileSync(lock(origin), ""));
		for (let minute = 1; minute <= 2 * RESTORE_ATTEMPTS; minute++)
			await expect(pass(minute)).rejects.toThrow("restoring topic-1");
		expect(refusals()).toBe(0);
		rmSync(lock(forge.origin));
		// GitHub can lag after the restore push. The queue must retain the head until this read catches up.
		forge.lag = 2;
		expect(await pass(10)).toEqual(["rebuilding 1,2", "building 1,2"]);
		expect(forge.ref("upstream/project", "refs/heads/topic-1")).toBe(pins[0]!);
		expect([raised, one.comments]).toEqual([[], undefined]);
	});
});

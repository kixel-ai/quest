// Exercise the real hold protocol at the HTTP boundary, including the gap between a write and its reply.
import { expect, test } from "bun:test";
import { Refusal } from "@kixel-ai/quest-core/forge";
import { ACTIVE_LABEL, type HoldEnds, holdClaim, holdClaimNonce } from "@kixel-ai/quest-core/hold";
import type { GitHubDependencies } from "@kixel-ai/quest-github/client";
import * as fc from "fast-check";
import { release, take } from "../src/pr/hold-lock";
import type { SessionHold, SessionRecord } from "../src/pr/session-holds";
import { FakePull, PR } from "./hold-fixture";

type Fault = "add" | "claim" | "takeover" | "remove" | "release";
interface Event {
	kind: Fault | "won";
	token: string;
	who: string;
}

interface Lock {
	token: string;
	first?: string;
	holder?: string;
}

// Independent oracle. A label event has one election. Only the first claimant can ever own that event,
// even after a crash. An ended hold has a separate election authorizing exactly one removal.
function step(lock: Lock | null, event: Event): Lock | null {
	const { kind, token, who } = event;
	switch (kind) {
		case "add":
			expect(lock).toBeNull();
			return { token };
		case "claim":
		case "takeover":
			// A late claim can arrive after release. It cannot win on the replacement event.
			if (!lock || lock.token !== token || lock.first) return lock;
			return { ...lock, first: who };
		case "won":
			expect(lock).toEqual({ token, first: who });
			return { token, first: who, holder: who };
		case "remove":
			expect(lock).toEqual({ token, first: who });
			return null;
		case "release":
			expect(lock).toEqual({ token, first: who, holder: who });
			return null;
	}
}

async function race(scheduler: fc.Scheduler, fault: Fault, crash: boolean) {
	const pull = new FakePull();
	const abandoned = fault === "takeover" || fault === "remove" ? pull.label(ACTIVE_LABEL) : undefined;
	if (abandoned) pull.comment(holdClaim(`${abandoned}.ended`));
	const ended: HoldEnds = async (holds) =>
		holds.map(({ key }) =>
			key === abandoned
				? { ended: { harness: "codex", session: "old", host: "gone", at: "2026-10-21T11:00:00Z" } }
				: { unknown: "possibly live" },
		);
	const events: Event[] = [];
	const turn = (label: string) => scheduler.schedule(Promise.resolve(), label);
	const active = () => (pull.labels.includes(ACTIVE_LABEL) ? pull.events.at(-1)!.id : undefined);
	let dropped = false;
	let retried = false;
	const worker = async (who: string) => {
		let saved: SessionHold | null = null;
		const record: SessionRecord = {
			read: () => saved,
			save: (hold) => {
				saved = hold;
			},
			drop: () => {
				saved = null;
			},
		};
		const base = pull.deps();
		const stopped = new Error("process stopped after GitHub committed");
		let lost = false;
		const deps: GitHubDependencies = {
			...base,
			quota: "fail",
			sleep: async () => {
				if (!lost) throw new Error("unexpected backoff");
				lost = false;
				if (crash) throw stopped;
				await turn(`${who} retry`);
				retried = true;
			},
			fetch: async (input, init) => {
				const path = new URL(String(input)).pathname;
				await turn(`${who} ${init?.method ?? "GET"} ${path}`);
				const before = active();
				const response = await base.fetch(input, init);
				const after = active();
				let event: Event | undefined;
				if (after && !before) event = { kind: "add", token: after, who };
				if (before && !after) event = { kind: before === abandoned ? "remove" : "release", token: before, who };
				if (path.endsWith("/comments") && init?.method === "POST") {
					const [token, part] = holdClaimNonce(JSON.parse(String(init.body)).body)!.split(".");
					event = { kind: part === "takeover" ? "takeover" : "claim", token: token!, who };
				}
				if (event) {
					events.push(event);
					if (!dropped && event.kind === fault) {
						dropped = lost = true;
						throw new TypeError("reply lost");
					}
				}
				return response;
			},
		};
		const attempt = () => take(PR, null, deps, { record, ended: abandoned ? ended : undefined });
		const hold = await attempt()
			.catch(async (error: unknown) => {
				if (!(error instanceof Error && error.cause === stopped)) throw error;
				expect(record.read()?.nonce).toBeTruthy();
				await turn(`${who} restart`);
				retried = true;
				// After removing an ended label there is nothing left to prove ended.
				return take(PR, null, deps, { record, ended: fault === "takeover" ? ended : undefined });
			})
			.catch((error: unknown) => {
				if (!(error instanceof Refusal)) throw error;
				expect(record.read()).toBeNull();
				return null;
			});
		if (!hold) return;
		events.push({ kind: "won", token: hold.token, who });
		expect(record.read()?.token).toBe(hold.token);
		await turn(`${who} working`);
		expect(active()).toBe(hold.token);
		await release(PR, hold.token, deps)
			.catch(async (error: unknown) => {
				if (error !== stopped) throw error;
				await turn(`${who} restart release`);
				retried = true;
				await release(PR, record.read()!.token!, deps);
			})
			.catch((error: unknown) => {
				// The DELETE took effect and a successor acquired the label before confirmation.
				// Refusal is required here. Never delete the replacement to make the retry succeed.
				if (!(error instanceof Refusal) || fault !== "release" || !retried) throw error;
				expect(error.message).toContain(`again after ${hold.token}`);
				const index = pull.events.findIndex(({ id }) => id === hold.token);
				expect(pull.events[index + 1]).toBeDefined();
			});
	};
	await scheduler.waitFor(Promise.all([worker("a"), worker("b"), worker("c")]));
	expect(dropped && retried).toBe(true);
	expect(events.some(({ kind }) => kind === "won")).toBe(true);
	expect(events.reduce<Lock | null>(step, abandoned ? { token: abandoned } : null)).toBeNull();
	expect(pull.labels).toEqual([]);
	expect(pull.comments).toEqual([]);
}

test.each(["add", "claim", "takeover", "remove", "release"] as const)(
	"concurrent takes recover after a lost %s reply or process crash",
	async (fault) => {
		await fc.assert(
			fc.asyncProperty(fc.scheduler(), fc.boolean(), (scheduler, crash) => race(scheduler, fault, crash)),
			{ seed: 0x4c4f434b },
		);
	},
);

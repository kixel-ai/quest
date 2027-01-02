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

test("crash-restart with revoked write permission fails fast without posting a claim comment or polling", async () => {
	for (const revoked of ["triage", "read"] as const) {
		const pull = new FakePull();
		pull.permissions.set("writer", "write");
		const token = pull.label(ACTIVE_LABEL)!;
		let saved: SessionHold | null = { token: null, nonce: "pending-nonce", after: null, handedOff: false };
		const record: SessionRecord = {
			read: () => saved,
			save: (hold) => {
				saved = hold;
			},
			drop: () => {
				saved = null;
			},
		};
		pull.permissions.set("writer", revoked);
		let slept = 0;
		const base = pull.deps();
		const deps: GitHubDependencies = {
			...base,
			quota: "fail",
			sleep: async () => {
				slept++;
			},
		};
		const error = await take(PR, null, deps, { record }).then(
			() => undefined,
			(caught: unknown) => caught,
		);
		expect(error, revoked).toBeInstanceOf(Refusal);
		expect((error as Refusal).message, revoked).toContain("needs write permission");
		expect((error as Refusal).message, revoked).toContain(ACTIVE_LABEL);
		expect(slept, revoked).toBe(0);
		expect(pull.comments, revoked).toEqual([]);
		expect(record.read(), revoked).toBeNull();
		expect(pull.labels, revoked).toEqual([ACTIVE_LABEL]);
		expect(pull.events.at(-1)?.id).toBe(token);
	}
	// An unreadable (403) permission lookup after labeling keeps the pending record so a retry can finish claiming.
	const pull = new FakePull();
	pull.permissions.set("writer", "write");
	const token = pull.label(ACTIVE_LABEL)!;
	let saved: SessionHold | null = { token: null, nonce: "pending-nonce", after: null, handedOff: false };
	const record: SessionRecord = {
		read: () => saved,
		save: (hold) => {
			saved = hold;
		},
		drop: () => {
			saved = null;
		},
	};
	pull.forbidden.add("writer");
	let slept = 0;
	const base = pull.deps();
	const deps: GitHubDependencies = {
		...base,
		quota: "fail",
		sleep: async () => {
			slept++;
		},
	};
	const error = await take(PR, null, deps, { record }).then(
		() => undefined,
		(caught: unknown) => caught,
	);
	expect(error).toBeInstanceOf(Error);
	expect(error).not.toBeInstanceOf(Refusal);
	expect((error as Error).message).toContain("cannot read the permission of writer");
	expect(slept).toBe(0);
	expect(pull.comments).toEqual([]);
	expect(record.read()?.nonce).toBe("pending-nonce");
	// Once the transient 403 clears, retrying finishes the claim and owns the label.
	pull.forbidden.clear();
	const hold = await take(PR, null, deps, { record });
	expect(hold).toEqual({ label: ACTIVE_LABEL, token });
	expect(record.read()?.token).toBe(token);
});

test("concurrent non-writer/triage claim comments and revoked-permission restarts never break mutual exclusion", async () => {
	await fc.assert(
		fc.asyncProperty(fc.scheduler(), fc.constantFrom("triage" as const, "read" as const), async (scheduler, role) => {
			const pull = new FakePull();
			pull.permissions.set("reader", "read");
			pull.permissions.set("triager", "triage");
			pull.permissions.set("revoked", "write");
			const events: Event[] = [];
			const turn = (label: string) => scheduler.schedule(Promise.resolve(), label);
			const active = () => (pull.labels.includes(ACTIVE_LABEL) ? pull.events.at(-1)!.id : undefined);
			let revokedPostedAfterDrop = false;
			let revokedSlept = 0;

			const makeDeps = (login: string, onEvent?: (event: Event) => void, onSleep?: () => Promise<void>) => {
				const base = pull.deps();
				const deps: GitHubDependencies = {
					...base,
					quota: "fail",
					viewer: async () => login,
					sleep: async () => {
						if (onSleep) return onSleep();
						throw new Error(`unexpected sleep for ${login}`);
					},
					fetch: async (input, init) => {
						const url = new URL(String(input));
						const path = url.pathname;
						await turn(`${login} ${init?.method ?? "GET"} ${path}`);
						if (path.endsWith("/comments") && init?.method === "POST") {
							const body = JSON.parse(String(init.body)).body as string;
							const posted = pull.comment(body, login, login === "triager" ? "COLLABORATOR" : "MEMBER");
							const nonce = holdClaimNonce(body);
							if (nonce) {
								const [token, part] = nonce.split(".");
								if (login === "revoked" && pull.permissions.get("revoked") !== "write") {
									revokedPostedAfterDrop = true;
								}
								if (pull.permissions.get(login) === "write") {
									const event: Event = { kind: part === "takeover" ? "takeover" : "claim", token: token!, who: login };
									events.push(event);
									onEvent?.(event);
								}
							}
							return new Response(JSON.stringify(posted), { status: 201 });
						}
						const before = active();
						const response = await base.fetch(input, init);
						const after = active();
						if (after && !before) {
							const event: Event = { kind: "add", token: after, who: login };
							events.push(event);
							onEvent?.(event);
						}
						if (before && !after) {
							const event: Event = { kind: "release", token: before, who: login };
							events.push(event);
							onEvent?.(event);
						}
						return response;
					},
				};
				return deps;
			};

			const writerWorker = async (who: string) => {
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
				const deps = makeDeps(who);
				const hold = await take(PR, null, deps, { record }).catch((error: unknown) => {
					if (!(error instanceof Refusal)) throw error;
					expect(record.read()).toBeNull();
					return null;
				});
				if (!hold) return;
				events.push({ kind: "won", token: hold.token, who });
				await turn(`${who} working`);
				expect(active()).toBe(hold.token);
				await release(PR, hold.token, deps);
			};

			// Adversary: read/triage accounts post forged claim comments at arbitrary interleavings, and triage attempts take().
			const adversary = async () => {
				await turn("adversary forge");
				const token = active() ?? "LabeledEvent_1";
				pull.comment(holdClaim(`${token}.forged-read`), "reader", "MEMBER");
				pull.comment(holdClaim(`${token}.forged-triage`), "triager", "COLLABORATOR");
				const triageError = await take(PR, null, makeDeps("triager")).then(
					() => undefined,
					(caught: unknown) => caught,
				);
				expect(triageError).toBeInstanceOf(Refusal);
			};

			// Faulty writer: crashes right after adding the label, loses write permission, then restarts with its pending record.
			const revokedWorker = async () => {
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
				const stopped = new Error("crashed after adding label");
				let crashed = false;
				let lost = false;
				const deps = makeDeps(
					"revoked",
					(event) => {
						if (!crashed && event.kind === "add") {
							crashed = lost = true;
							throw new TypeError("reply lost");
						}
					},
					async () => {
						if (lost) {
							lost = false;
							throw stopped;
						}
						revokedSlept++;
					},
				);
				const first = await take(PR, null, deps, { record }).catch(async (error: unknown) => {
					if (error instanceof Refusal) return null;
					if (!(error instanceof Error && error.cause === stopped)) throw error;
					expect(record.read()?.nonce).toBeTruthy();
					// Revoke write permission before the crashed process restarts.
					pull.permissions.set("revoked", role);
					await turn("revoked restart");
					const retry = await take(PR, null, deps, { record }).then(
						() => undefined,
						(caught: unknown) => caught,
					);
					expect(retry).toBeInstanceOf(Refusal);
					expect((retry as Refusal).message).toContain("needs write permission");
					expect(record.read()).toBeNull();
					return null;
				});
				if (!first) return;
				events.push({ kind: "won", token: first.token, who: "revoked" });
				await turn("revoked working");
				await release(PR, first.token, deps);
			};

			await scheduler.waitFor(
				Promise.all([writerWorker("maintainer"), writerWorker("writer"), adversary(), revokedWorker()]),
			);
			expect(revokedPostedAfterDrop).toBe(false);
			expect(revokedSlept).toBe(0);
			// Every writer claim comment was cleaned up; only untouched non-writer forged comments may remain.
			for (const comment of pull.comments) {
				const author = (comment.user as { login: string }).login;
				expect(["reader", "triager"]).toContain(author);
			}
			// If a writer won the election, the oracle validates mutual exclusion; if revoked crashed after adding the
			// sole label before another writer ran, only that unowned label remains and no writer ever falsely claimed it.
			const finalLock = events.reduce<Lock | null>(step, null);
			if (pull.labels.length === 0) expect(finalLock).toBeNull();
			else expect(finalLock?.holder).toBeUndefined();
		}),
		{ seed: 0x4c4f434c, numRuns: 40 },
	);
});

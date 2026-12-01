import { Hono } from "hono";
import { afterEach, expect, test, vi } from "vitest";
import * as timing from "../../src/timing";

afterEach(() => vi.useRealTimers());

/** Resolves after `ms` of the faked clock. */
const after = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

test("each part reports its time, and a fan-out inside one its slowest repository", async () => {
	vi.useFakeTimers();
	const repo = async (name: string, ms: number) => {
		await after(ms);
		timing.repository(name, ms);
	};
	const app = new Hono().get("/", timing.timed, async (c) => {
		await Promise.all([
			timing.part("fan", () => Promise.all([repo("a/fast", 10), repo("a/slow", 30), repo("a/mid", 20)])),
			timing.part("plain", () => after(5)),
			// Two repositories gave their kept parts rather than wait.
			timing.part("kept", async () => {
				await repo("b/fast", 3);
				timing.kept();
				timing.kept();
			}),
		]);
		// Outside any part, a repository's time has nowhere to go.
		timing.repository("a/stray", 99);
		return c.text("ok");
	});
	const response = app.request("/");
	await vi.runAllTimersAsync();
	expect((await response).headers.get("Server-Timing")).toBe(
		'kept;dur=3;desc="longest b/fast 3ms, 2 kept", plain;dur=5, fan;dur=30;desc="longest a/slow 30ms", total;dur=30',
	);
});

test("a failed request names no repository", async () => {
	const app = new Hono().get("/", timing.timed, async () =>
		timing.part("fan", async () => {
			timing.repository("a/private", 1);
			throw new Error("access changed");
		}),
	);
	const response = await app.request("/");
	expect(response.status).toBe(500);
	expect(response.headers.get("Server-Timing")).toBeNull();
});

test("a failed part another part survives names no repository", async () => {
	const app = new Hono().get("/", timing.timed, async (c) => {
		await timing
			.part("fan", async () => {
				timing.repository("a/private", 1);
				throw new Error("access changed");
			})
			.catch(() => null);
		return c.text("ok");
	});
	expect((await app.request("/")).headers.get("Server-Timing")).toMatch(/^fan;dur=\d+, total;dur=\d+$/);
});

test("a read still in flight once its part failed names no repository", async () => {
	vi.useFakeTimers();
	const app = new Hono().get("/", timing.timed, async (c) => {
		let late: Promise<void> = Promise.resolve();
		await timing
			.part("fan", () => {
				late = after(10).then(() => timing.repository("a/late", 10));
				return Promise.all([late, Promise.reject(new Error("access changed"))]);
			})
			.catch(() => null);
		await late;
		return c.text("ok");
	});
	const response = app.request("/");
	await vi.runAllTimersAsync();
	expect((await response).headers.get("Server-Timing")).toBe("fan;dur=0, total;dur=10");
});

test("a part outside a timed request just runs", async () => {
	expect(await timing.part("alone", async () => 7)).toBe(7);
});

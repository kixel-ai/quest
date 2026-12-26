import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isCachedRunawaySession, runawaySessionSignal } from "../src/telemetry/health";

const sessions = [{ harness: "codex", session: "costly", costUsd: 90 }];
const signal = { count: 1, sessions: [{ harness: "codex", session: "costly" }] };

/** Read the signal from a server answering `answers` by path, and the paths it was asked for. */
async function read(answers: Record<string, () => Response>) {
	const state = mkdtempSync(join(tmpdir(), "quest-runaways-"));
	try {
		const env = {
			XDG_STATE_HOME: state,
			QUEST_INGEST_URL: "https://quest.test",
			QUEST_QUERY_TOKEN: "token",
		};
		const paths: string[] = [];
		const found = await runawaySessionSignal(env, (async (url, init) => {
			const { pathname } = new URL(String(url));
			expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer token");
			paths.push(pathname);
			return answers[pathname]!();
		}) as typeof fetch);
		return { found, paths, cached: isCachedRunawaySession(env, "codex", "costly") };
	} finally {
		rmSync(state, { recursive: true, force: true });
	}
}

const health = (status: number) => () =>
	Response.json({ ok: status === 200, checks: { runawaySessions: { ok: true, sessions } } }, { status });

test("the runaway signal comes from /api/runaways alone", async () => {
	expect(await read({ "/api/runaways": () => Response.json({ count: 1, sessions }) })).toEqual({
		found: signal,
		paths: ["/api/runaways"],
		cached: true,
	});
});

test("a server without /api/runaways, or a login proxy in front of it, is asked for its health instead", async () => {
	for (const missing of [
		() => new Response("not found", { status: 404 }),
		() => new Response(null, { status: 302, headers: { Location: "https://login.test" } }),
	])
		for (const status of [200, 503])
			expect(await read({ "/api/runaways": missing, "/api/health": health(status) })).toEqual({
				found: signal,
				paths: ["/api/runaways", "/api/health"],
				cached: true,
			});
});

test("any other failure or a malformed answer gives no signal and asks nothing more", async () => {
	for (const answer of [
		() => new Response("down", { status: 503 }),
		() => new Response("no", { status: 401 }),
		() => new Response("<html>"),
		() => Response.json(null),
		() => Response.json({ sessions: "none" }),
		() => {
			throw new Error("offline");
		},
	])
		expect(await read({ "/api/runaways": answer })).toEqual({
			found: null,
			paths: ["/api/runaways"],
			cached: false,
		});
});

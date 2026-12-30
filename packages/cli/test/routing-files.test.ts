// The files a host keeps for each session's route and role, and when it drops them.

import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Routing } from "@kixel-ai/quest-core/record";
import {
	readRole,
	readRouting,
	routingSweepDue,
	saveRole,
	saveRouting,
	sweepRoutingState,
} from "../src/review/routing";
import { tempDir } from "./fixture";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const routing: Routing = {
	size: "M",
	picked: { harness: "claude", model: "claude-opus-5-5", effort: "medium" },
	arm: null,
	cohort: null,
	passed: [],
};

test.each([
	[
		"routing",
		(env: NodeJS.ProcessEnv, id: string, now: number) => saveRouting(env, "claude", id, routing, now),
		readRouting,
	],
	["role", (env: NodeJS.ProcessEnv, id: string, now: number) => saveRole(env, "claude", id, "planning", now), readRole],
] as const)("a %s write drops files over 90 days old, sweeping at most once a day", (kind, save, read) => {
	const env = { XDG_STATE_HOME: tempDir() };
	const now = Date.parse("2026-11-06T12:00:00Z");
	const dir = join(env.XDG_STATE_HOME, "quest", kind);
	const kept = () => readdirSync(dir).filter((name) => name.endsWith(".json"));
	/** Save `id` at `at` and return its file. */
	const add = (id: string, at: number) => {
		const before = existsSync(dir) ? kept() : [];
		save(env, id, at);
		return kept().find((name) => !before.includes(name))!;
	};
	const age = (name: string, days: number) => utimesSync(join(dir, name), now / 1000, (now - days * DAY) / 1000);
	const old = add("old", now);
	const recent = add("recent", now);
	age(old, 91);
	age(recent, 80);
	const within = add("within", now + 23 * HOUR);
	expect(kept().sort()).toEqual([old, recent, within].sort());
	const after = add("after", now + 25 * HOUR);
	sweepRoutingState(env, now + 25 * HOUR);
	expect(kept().sort()).toEqual([recent, within, after].sort());
	for (const id of ["recent", "within", "after"]) expect(read(env, "claude", id)).not.toBeNull();
});

test("routing sweep due follows the daily marker", () => {
	const env = { XDG_STATE_HOME: tempDir() };
	const now = Date.parse("2026-11-06T12:00:00Z");
	const dir = join(env.XDG_STATE_HOME, "quest", "routing");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, ".swept"), "", { flag: "a" });
	utimesSync(join(dir, ".swept"), now / 1000, now / 1000);
	expect(routingSweepDue(env, now + 23 * HOUR)).toBe(false);
	expect(routingSweepDue(env, now + 25 * HOUR)).toBe(true);
});

test("a failed sweep keeps its request marker for the one-hour backoff", () => {
	const env = { XDG_STATE_HOME: tempDir(), XDG_CONFIG_HOME: tempDir() };
	const now = Date.parse("2026-11-06T12:00:00Z");
	const dir = join(env.XDG_STATE_HOME, "quest", "routing");
	const marker = join(env.XDG_STATE_HOME, "quest", ".sweep-request");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, ".swept"), "", { flag: "a" });
	utimesSync(join(dir, ".swept"), (now - 2 * DAY) / 1000, (now - 2 * DAY) / 1000);
	writeFileSync(marker, "");
	utimesSync(marker, (now - 2 * HOUR) / 1000, (now - 2 * HOUR) / 1000);
	// The child is detached. The marker's mtime is the observable backoff state.
	saveRouting(env, "claude", "backoff", routing, undefined, ["/bin/true", "/bin/true"]);
	expect(statSync(marker).mtimeMs).toBeGreaterThan(now - HOUR);
});

test("configured ingest leaves routing cleanup to the foreground flush", () => {
	const env = {
		XDG_STATE_HOME: tempDir(),
		XDG_CONFIG_HOME: tempDir(),
		QUEST_INGEST_URL: "https://kixel.quest",
		QUEST_INGEST_TOKEN: "token",
	};
	const now = Date.parse("2026-11-06T12:00:00Z");
	const dir = join(env.XDG_STATE_HOME, "quest", "routing");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, ".swept"), "");
	utimesSync(join(dir, ".swept"), (now - 2 * DAY) / 1000, (now - 2 * DAY) / 1000);
	saveRouting(env, "claude", "ingest", routing, undefined, ["/bin/true", "/bin/true"]);
	expect(existsSync(join(env.XDG_STATE_HOME, "quest", ".sweep-request"))).toBe(false);
});

test("malformed ingest configuration does not block local routing state", () => {
	const env = { XDG_STATE_HOME: tempDir(), QUEST_INGEST_TOKEN: "token" };
	saveRouting(env, "claude", "malformed-ingest", routing, undefined, ["/bin/true", "/bin/true"]);
	expect(readRouting(env, "claude", "malformed-ingest")).toEqual(routing);
});

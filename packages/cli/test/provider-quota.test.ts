import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
	PROVIDER_QUOTA_PATH_ENV,
	providerQuotaPath,
	readProviderQuota,
	SNAPSHOT_TTL_MS,
} from "../src/telemetry/provider-quota";
import { tempDir } from "./fixture";

const NOW = Date.parse("2026-12-17T12:00:00.000Z");
const FUTURE = "2026-12-18T00:00:00.000Z";
const PAST = "2026-12-17T11:59:59.000Z";

function writeSnapshot(path: string, value: unknown): void {
	writeFileSync(path, JSON.stringify(value, null, 2));
}

test("providerQuotaPath defaults under XDG_STATE_HOME or homedir and honors QUEST_PROVIDER_QUOTA_PATH", () => {
	expect(providerQuotaPath({ XDG_STATE_HOME: "/tmp/state" })).toBe(join("/tmp/state", "quest", "provider-quota.json"));
	expect(providerQuotaPath({})).toBe(join(homedir(), ".local", "state", "quest", "provider-quota.json"));
	expect(
		providerQuotaPath({
			XDG_STATE_HOME: "/tmp/state",
			[PROVIDER_QUOTA_PATH_ENV]: " /tmp/custom/quota.json ",
		}),
	).toBe("/tmp/custom/quota.json");
});

test("missing, unreadable, malformed, or stale snapshots are treated as unknown", () => {
	const dir = tempDir();
	const env = { XDG_STATE_HOME: dir };
	const file = providerQuotaPath(env);
	mkdirSync(join(dir, "quest"), { recursive: true });

	// Missing
	expect(readProviderQuota(env, NOW)).toEqual({});

	// Unreadable (path is a directory)
	const dirPath = join(dir, "not-a-file");
	mkdirSync(dirPath);
	expect(readProviderQuota({ ...env, [PROVIDER_QUOTA_PATH_ENV]: dirPath }, NOW)).toEqual({});

	// Malformed JSON
	writeFileSync(file, "{not-json");
	expect(readProviderQuota(env, NOW)).toEqual({});

	// Invalid updatedAt / non-object providers
	writeSnapshot(file, { updatedAt: "not-a-date", providers: { agy: { remainingPercent: 0 } } });
	expect(readProviderQuota(env, NOW)).toEqual({});
	writeSnapshot(file, { updatedAt: new Date(NOW).toISOString(), providers: [] });
	expect(readProviderQuota(env, NOW)).toEqual({});

	// Stale (1ms past TTL)
	writeSnapshot(file, {
		updatedAt: new Date(NOW - SNAPSHOT_TTL_MS - 1).toISOString(),
		providers: { agy: { remainingPercent: 0, resetsAt: FUTURE } },
	});
	expect(readProviderQuota(env, NOW)).toEqual({});

	// Boundary (exactly at TTL) is still fresh
	writeSnapshot(file, {
		updatedAt: new Date(NOW - SNAPSHOT_TTL_MS).toISOString(),
		providers: { agy: { remainingPercent: 42, resetsAt: FUTURE } },
	});
	expect(readProviderQuota(env, NOW)).toEqual({
		agy: {
			remainingPercent: 42,
			resetsAt: FUTURE,
			updatedAt: new Date(NOW - SNAPSHOT_TTL_MS).toISOString(),
		},
	});
});

test("snapshot parsing drops invalid entries, canonicalizes models, and omits expired resetsAt", () => {
	const dir = tempDir();
	const env = { XDG_STATE_HOME: dir };
	const file = providerQuotaPath(env);
	mkdirSync(join(dir, "quest"), { recursive: true });

	writeSnapshot(file, {
		updatedAt: new Date(NOW - 60_000).toISOString(),
		providers: {
			unknownHarness: { remainingPercent: 50 },
			claude: { remainingPercent: 150 },
			codex: {
				remainingPercent: 0,
				resetsAt: PAST,
				models: {
					"gpt-6.3-astra": { remainingPercent: 0 },
				},
			},
			agy: {
				remainingPercent: 75,
				resetsAt: FUTURE,
				models: {
					"Gemini 4 Neon": { remainingPercent: 80, resetsAt: FUTURE },
					"expired-model": { remainingPercent: 0, resetsAt: PAST },
					"bad-percent": { remainingPercent: -1 },
				},
			},
		},
	});

	expect(readProviderQuota(env, NOW)).toEqual({
		agy: {
			remainingPercent: 75,
			resetsAt: FUTURE,
			models: {
				"gemini-4-neon": { remainingPercent: 80, resetsAt: FUTURE },
			},
			updatedAt: new Date(NOW - 60_000).toISOString(),
		},
	});

	// A model with its own future resetsAt survives even when the provider-level resetsAt passed.
	writeSnapshot(file, {
		updatedAt: new Date(NOW - 60_000).toISOString(),
		providers: {
			agy: {
				remainingPercent: 0,
				resetsAt: PAST,
				models: {
					"gemini-4-neon": { remainingPercent: 0, resetsAt: FUTURE },
					"other-model": { remainingPercent: 0 },
				},
			},
		},
	});
	expect(readProviderQuota(env, NOW)).toEqual({
		agy: {
			remainingPercent: 0,
			resetsAt: FUTURE,
			models: {
				"gemini-4-neon": { remainingPercent: 0, resetsAt: FUTURE },
			},
			updatedAt: new Date(NOW - 60_000).toISOString(),
		},
	});
});

test("headroomPerDay and account round-trip, validate, and carry over expired providers", () => {
	const dir = tempDir();
	const env = { XDG_STATE_HOME: dir };
	const file = providerQuotaPath(env);
	mkdirSync(join(dir, "quest"), { recursive: true });
	const updatedAt = new Date(NOW - 60_000).toISOString();

	writeSnapshot(file, {
		updatedAt,
		providers: {
			// Invalid optional hints are omitted instead of dropping an exhausted 0% reading.
			claude: { remainingPercent: 0, headroomPerDay: -1 },
			codex: { remainingPercent: 0, account: "   " },
			agy: {
				remainingPercent: 76.7,
				headroomPerDay: 23.6,
				resetsAt: FUTURE,
				account: " acct-a ",
				models: {
					"Gemini 4 Neon": { remainingPercent: 76.7, headroomPerDay: 25.0, resetsAt: FUTURE },
					"gemini-4-neon": { remainingPercent: 76.7, headroomPerDay: 23.6, resetsAt: FUTURE },
					"bad-rate": { remainingPercent: 0, headroomPerDay: "nope", resetsAt: FUTURE },
				},
			},
		},
	});
	expect(readProviderQuota(env, NOW)).toEqual({
		claude: { remainingPercent: 0, updatedAt },
		codex: { remainingPercent: 0, updatedAt },
		agy: {
			remainingPercent: 76.7,
			headroomPerDay: 23.6,
			resetsAt: FUTURE,
			account: "acct-a",
			models: {
				"bad-rate": { remainingPercent: 0, resetsAt: FUTURE },
				"gemini-4-neon": { remainingPercent: 76.7, headroomPerDay: 23.6, resetsAt: FUTURE },
			},
			updatedAt,
		},
	});

	// Expired provider carries max headroomPerDay only when every surviving model supplies one.
	writeSnapshot(file, {
		updatedAt,
		providers: {
			agy: {
				remainingPercent: 10,
				headroomPerDay: 5,
				resetsAt: PAST,
				account: "acct-a",
				models: {
					"model-a": { remainingPercent: 40, headroomPerDay: 12.5, resetsAt: FUTURE },
					"model-b": { remainingPercent: 60, headroomPerDay: 30, resetsAt: FUTURE },
				},
			},
		},
	});
	expect(readProviderQuota(env, NOW)).toEqual({
		agy: {
			remainingPercent: 60,
			headroomPerDay: 30,
			account: "acct-a",
			models: {
				"model-a": { remainingPercent: 40, headroomPerDay: 12.5, resetsAt: FUTURE },
				"model-b": { remainingPercent: 60, headroomPerDay: 30, resetsAt: FUTURE },
			},
			updatedAt,
		},
	});

	writeSnapshot(file, {
		updatedAt,
		providers: {
			agy: {
				remainingPercent: 10,
				headroomPerDay: 5,
				resetsAt: PAST,
				account: "acct-a",
				models: {
					"model-a": { remainingPercent: 40, headroomPerDay: 12.5, resetsAt: FUTURE },
					"model-b": { remainingPercent: 60, resetsAt: FUTURE },
				},
			},
		},
	});
	expect(readProviderQuota(env, NOW)).toEqual({
		agy: {
			remainingPercent: 60,
			account: "acct-a",
			models: {
				"model-a": { remainingPercent: 40, headroomPerDay: 12.5, resetsAt: FUTURE },
				"model-b": { remainingPercent: 60, resetsAt: FUTURE },
			},
			updatedAt,
		},
	});
});

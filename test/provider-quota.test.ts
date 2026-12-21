import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { afterEach, expect, test } from "bun:test";

import { ADVICE } from "../packages/cli/src/models";
import {
	PROVIDER_QUOTA_PATH_ENV,
	SNAPSHOT_TTL_MS,
	localQuotaLimit,
	observedQuotaPath,
	providerQuotaPath,
	readProviderQuota,
	recordObservedLimit,
} from "../packages/cli/src/provider-quota";
import { ReviewLimitError, ReviewOutageError, review } from "../packages/cli/src/review";
import { tempDir } from "./fixture";
import { agyFakes, fakes, setup } from "./review-fakes";
import { stubEnv, unstubAllEnvs } from "./stubs";

afterEach(() => {
	unstubAllEnvs();
});

const NOW = Date.parse("2026-12-17T12:00:00.000Z");
const FUTURE = "2026-12-18T00:00:00.000Z";
const LATER = "2026-12-19T00:00:00.000Z";
const PAST = "2026-12-17T11:59:59.000Z";

function writeSnapshot(path: string, value: unknown): void {
	writeFileSync(path, JSON.stringify(value, null, 2));
}

test("providerQuotaPath defaults under XDG_STATE_HOME or homedir and honors QUEST_PROVIDER_QUOTA_PATH", () => {
	expect(providerQuotaPath({ XDG_STATE_HOME: "/tmp/state" })).toBe(
		join("/tmp/state", "quest", "provider-quota.json"),
	);
	expect(providerQuotaPath({})).toBe(join(homedir(), ".local", "state", "quest", "provider-quota.json"));
	expect(
		providerQuotaPath({
			XDG_STATE_HOME: "/tmp/state",
			[PROVIDER_QUOTA_PATH_ENV]: " /tmp/custom/quota.json ",
		}),
	).toBe("/tmp/custom/quota.json");
	expect(observedQuotaPath({ XDG_STATE_HOME: "/tmp/state" })).toBe(
		join("/tmp/state", "quest", "provider-quota-observed.json"),
	);
});

test("missing, unreadable, malformed, or stale snapshots are treated as unknown", () => {
	const dir = tempDir();
	const env = { XDG_STATE_HOME: dir };
	const file = providerQuotaPath(env);
	mkdirSync(join(dir, "quest"), { recursive: true });

	// Missing
	expect(readProviderQuota(env, NOW)).toEqual({});
	expect(localQuotaLimit("agy", "gemini-4-neon", env, NOW)).toBeNull();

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
	expect(localQuotaLimit("agy", "gemini-4-neon", env, NOW)).toBeNull();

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
	expect(localQuotaLimit("agy", "gemini-4-neon", env, NOW)).toEqual({ until: Date.parse(FUTURE) });
	expect(localQuotaLimit("agy", "other-model", env, NOW)).toBeNull();
});

test("observed-429 cache persists explicit future resets, ignores past/invalid ones, and merges with snapshots", () => {
	const dir = tempDir();
	const env = { XDG_STATE_HOME: dir };
	const snapFile = providerQuotaPath(env);

	// Past or equal resetsAt is ignored and writes nothing.
	expect(recordObservedLimit("agy", "gemini-4-neon", NOW, env, NOW)).toBe(false);
	expect(recordObservedLimit("agy", "gemini-4-neon", Date.parse(PAST), env, NOW)).toBe(false);
	expect(recordObservedLimit("agy", "gemini-4-neon", Number.NaN, env, NOW)).toBe(false);
	expect(existsSync(observedQuotaPath(env))).toBe(false);

	// Explicit future resetsAt is persisted (mode 0600 on Unix) and surfaces in readProviderQuota + localQuotaLimit.
	expect(recordObservedLimit("agy", "Gemini 4 Neon", Date.parse(FUTURE), env, NOW)).toBe(true);
	if (process.platform !== "win32") {
		expect(statSync(observedQuotaPath(env)).mode & 0o777).toBe(0o600);
	}
	expect(JSON.parse(readFileSync(observedQuotaPath(env), "utf8"))).toEqual({
		limits: [
			{
				harness: "agy",
				model: "gemini-4-neon",
				resetsAt: FUTURE,
				observedAt: new Date(NOW).toISOString(),
			},
		],
	});
	expect(readProviderQuota(env, NOW)).toEqual({
		agy: {
			remainingPercent: 0,
			resetsAt: FUTURE,
			models: {
				"gemini-4-neon": { remainingPercent: 0, resetsAt: FUTURE },
			},
			updatedAt: new Date(NOW).toISOString(),
		},
	});
	expect(localQuotaLimit("agy", "gemini-4-neon", env, NOW)).toEqual({ until: Date.parse(FUTURE) });
	// An observed 429 on one model does not block a different unlisted model.
	expect(localQuotaLimit("agy", "gemini-4-other", env, NOW)).toBeNull();

	// Once resetsAt arrives, the observed entry expires automatically.
	expect(readProviderQuota(env, Date.parse(FUTURE))).toEqual({});
	expect(localQuotaLimit("agy", "gemini-4-neon", env, Date.parse(FUTURE))).toBeNull();

	// A newer observed 429 overrides the model entry while preserving the snapshot's provider-level reading.
	writeSnapshot(snapFile, {
		updatedAt: new Date(NOW - 5 * 60_000).toISOString(),
		providers: {
			agy: {
				remainingPercent: 60,
				resetsAt: LATER,
				models: {
					"gemini-4-neon": { remainingPercent: 60, resetsAt: LATER },
				},
			},
		},
	});
	expect(readProviderQuota(env, NOW)).toEqual({
		agy: {
			remainingPercent: 60,
			resetsAt: LATER,
			models: {
				"gemini-4-neon": { remainingPercent: 0, resetsAt: FUTURE },
			},
			updatedAt: new Date(NOW).toISOString(),
		},
	});
	expect(localQuotaLimit("agy", "gemini-4-neon", env, NOW)).toEqual({ until: Date.parse(FUTURE) });

	// A newer snapshot polled AFTER the 429 reporting positive headroom for that model supersedes it.
	writeSnapshot(snapFile, {
		updatedAt: new Date(NOW + 60_000).toISOString(),
		providers: {
			agy: {
				remainingPercent: 85,
				resetsAt: LATER,
				models: {
					"gemini-4-neon": { remainingPercent: 85, resetsAt: LATER },
				},
			},
		},
	});
	expect(readProviderQuota(env, NOW + 2 * 60_000)).toEqual({
		agy: {
			remainingPercent: 85,
			resetsAt: LATER,
			models: {
				"gemini-4-neon": { remainingPercent: 85, resetsAt: LATER },
			},
			updatedAt: new Date(NOW + 60_000).toISOString(),
		},
	});
	expect(localQuotaLimit("agy", "gemini-4-neon", env, NOW + 2 * 60_000)).toBeNull();

	// A newer provider-only snapshot (no models map) reporting positive headroom also clears an older observed 429.
	writeSnapshot(snapFile, {
		updatedAt: new Date(NOW + 60_000).toISOString(),
		providers: {
			agy: { remainingPercent: 90, resetsAt: LATER },
		},
	});
	expect(readProviderQuota(env, NOW + 2 * 60_000)).toEqual({
		agy: {
			remainingPercent: 90,
			resetsAt: LATER,
			updatedAt: new Date(NOW + 60_000).toISOString(),
		},
	});
	expect(localQuotaLimit("agy", "gemini-4-neon", env, NOW + 2 * 60_000)).toBeNull();
});

test("localQuotaLimit handles fresh 0% snapshots without resetsAt and model overrides", () => {
	const dir = tempDir();
	const env = { XDG_STATE_HOME: dir };
	const file = providerQuotaPath(env);
	mkdirSync(join(dir, "quest"), { recursive: true });

	// Fresh snapshot at 0% without resetsAt still short-circuits within TTL.
	writeSnapshot(file, {
		updatedAt: new Date(NOW - 5 * 60_000).toISOString(),
		providers: {
			agy: { remainingPercent: 0 },
		},
	});
	expect(localQuotaLimit("agy", "gemini-4-neon", env, NOW)).toEqual({ until: null });

	// Positive model entry overrides provider-level 0%.
	writeSnapshot(file, {
		updatedAt: new Date(NOW - 5 * 60_000).toISOString(),
		providers: {
			agy: {
				remainingPercent: 0,
				resetsAt: FUTURE,
				models: {
					"gemini-4-neon": { remainingPercent: 25, resetsAt: FUTURE },
				},
			},
		},
	});
	expect(localQuotaLimit("agy", "gemini-4-neon", env, NOW)).toBeNull();
	expect(localQuotaLimit("agy", "unlisted-model", env, NOW)).toEqual({ until: Date.parse(FUTURE) });
});

fakes("quest review skips exhausted local agy backup reviewer and tiebreaker without spawning agy", async () => {
	const s = setup(null);
	const resets = "2030-03-17T17:46:40Z";
	const snapshot = join(s.bin, "..", "provider-quota.json");
	writeSnapshot(snapshot, {
		updatedAt: new Date().toISOString(),
		providers: {
			agy: {
				remainingPercent: 0,
				resetsAt: resets,
				models: {
					"gemini-4-neon": { remainingPercent: 0, resetsAt: resets },
				},
			},
		},
	});
	stubEnv(PROVIDER_QUOTA_PATH_ENV, snapshot);

	// Direct --harness agy short-circuits immediately with ReviewLimitError preserving resetsAt.
	const direct = await review({ root: s.repo, harness: "agy" }, { env: process.env, queue: () => {} }).catch(
		(error: unknown) => error,
	);
	expect(direct).toBeInstanceOf(ReviewLimitError);
	expect((direct as ReviewLimitError).until).toBe(Date.parse(resets));
	expect(s.calls()).toEqual([]);

	// When Claude is limited, backup Neon short-circuits immediately into ReviewOutageError without running agy.
	stubEnv("FAKE_FAILS", "claude-opus-5-6");
	stubEnv("FAKE_LIMITED", "unknown");
	const outage = await review({ root: s.repo }, { env: process.env, queue: () => {} }).catch(
		(error: unknown) => error,
	);
	expect(outage).toBeInstanceOf(ReviewOutageError);
	expect((outage as ReviewOutageError).skipped).toContainEqual(
		expect.objectContaining({
			harness: "agy",
			model: "gemini-4-neon",
			reason: `usage limit, resets ${resets}`,
		}),
	);
	expect(s.calls().some((call) => call.argv.includes("models") || call.argv.includes("--agent"))).toBe(false);

	// During a tiebreaker dispute, Neon short-circuits immediately and the next advisor on ADVICE rules without spawning agy.
	stubEnv("FAKE_FAILS", undefined);
	stubEnv("FAKE_LIMITED", undefined);
	stubEnv("FAKE_CROSS", JSON.stringify({ A1: "refute" }));
	const reviewed = await review({ root: s.repo, fresh: true }, { env: process.env, queue: () => {} });
	expect(reviewed.disputes).toHaveLength(1);
	expect(reviewed.disputes[0]?.ruling).toMatchObject({
		harness: ADVICE.M.models[1]!.harness,
		model: ADVICE.M.models[1]!.model,
	});
	expect(s.calls().some((call) => call.argv.includes("models") || call.argv.includes("--agent"))).toBe(false);
});

agyFakes("a live agy backup review 429 persists observed quota so the next run skips agy instantly", async () => {
	const s = setup(null);
	stubEnv("FAKE_FAILS", "claude-opus-5-6,gemini-4-neon");
	stubEnv("FAKE_LIMITED", "1");

	// First run hits live agy 429 (with explicit quotaResetTimeStamp: 2030-03-17T17:46:40Z) and caches it.
	const first = await review({ root: s.repo }, { env: process.env, queue: () => {} }).catch(
		(error: unknown) => error,
	);
	expect(first).toBeInstanceOf(ReviewOutageError);
	const agyCallsAfterFirst = s
		.calls()
		.filter((call) => call.argv[0] === "models" || call.argv.includes("--agent")).length;
	expect(agyCallsAfterFirst).toBeGreaterThan(0);

	expect(readProviderQuota(process.env)).toMatchObject({
		agy: {
			remainingPercent: 0,
			resetsAt: "2030-03-17T17:46:40.000Z",
			models: {
				"gemini-4-neon": { remainingPercent: 0, resetsAt: "2030-03-17T17:46:40.000Z" },
			},
		},
	});

	// Second run short-circuits immediately without spawning agy again.
	const second = await review({ root: s.repo, harness: "agy" }, { env: process.env, queue: () => {} }).catch(
		(error: unknown) => error,
	);
	expect(second).toBeInstanceOf(ReviewLimitError);
	expect((second as ReviewLimitError).until).toBe(Date.parse("2030-03-17T17:46:40Z"));
	const agyCallsAfterSecond = s
		.calls()
		.filter((call) => call.argv[0] === "models" || call.argv.includes("--agent")).length;
	expect(agyCallsAfterSecond).toBe(agyCallsAfterFirst);
});

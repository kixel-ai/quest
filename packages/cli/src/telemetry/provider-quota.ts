// The local per-host provider quota snapshot, as `quest admit --probe` reports it.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { type Infer, s } from "@kixel-ai/quest-protocol/schema";

import { HARNESSES, type HarnessName } from "../review/harness";
import { canonicalModel } from "./models-record";

/** Environment variable overriding the local provider quota snapshot file path. */
export const PROVIDER_QUOTA_PATH_ENV = "QUEST_PROVIDER_QUOTA_PATH";

/** Snapshots older than this count as unknown so an absent or stopped poller never blocks a host. */
export const SNAPSHOT_TTL_MS = 30 * 60_000;

/** One model's or provider's remaining quota reading. */
const quotaReading = {
	remainingPercent: s.number({ min: 0, max: 100 }),
	headroomPerDay: s.optional(s.number({ min: 0 })),
	resetsAt: s.optional(s.instant),
};

/** One provider's combined quota reading exposed by `quest admit --probe`. */
const providerQuota = s.object({
	...quotaReading,
	account: s.optional(s.string()),
	models: s.optional(s.record(s.string(), s.object(quotaReading))),
	updatedAt: s.instant,
});

/** Fresh per-provider quota headroom map keyed by harness name. */
export const providerQuotaMap = s.record(s.enum(HARNESSES), providerQuota);
export type ProviderQuotaMap = Infer<typeof providerQuotaMap>;

interface ParsedReading {
	remainingPercent: number;
	headroomPerDay: number | null;
	resetsAtMs: number | null;
}

interface ParsedProviderSnapshot {
	remainingPercent: number;
	headroomPerDay: number | null;
	resetsAtMs: number | null;
	account: string | null;
	providerExpired: boolean;
	models: Map<string, ParsedReading>;
}

interface ParsedSnapshot {
	updatedAtMs: number;
	providers: Partial<Record<HarnessName, ParsedProviderSnapshot>>;
}

const iso = (ms: number) => new Date(ms).toISOString();

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const isHarness = (value: unknown): value is HarnessName =>
	typeof value === "string" && (HARNESSES as readonly string[]).includes(value);

const parsePercent = (value: unknown): number | null =>
	typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100 ? value : null;

const parseOptionalHeadroom = (value: unknown): number | null =>
	typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;

function parseOptionalAccount(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const trimmed = value.trim();
	return trimmed === "" ? null : trimmed;
}

function parseOptionalTime(value: unknown): { ok: true; ms: number | null } | { ok: false } {
	if (value === undefined || value === null) return { ok: true, ms: null };
	if (typeof value !== "string" || value.trim() === "") return { ok: false };
	const ms = Date.parse(value);
	return Number.isFinite(ms) ? { ok: true, ms } : { ok: false };
}

function parseRequiredTime(value: unknown): number | null {
	if (typeof value !== "string" || value.trim() === "") return null;
	const ms = Date.parse(value);
	return Number.isFinite(ms) ? ms : null;
}

/** Directory where Quest keeps local per-host state files. */
function stateDirectory(env: NodeJS.ProcessEnv): string {
	return join(env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "quest");
}

/** Where external host tooling writes the local provider quota snapshot JSON. */
export function providerQuotaPath(env: NodeJS.ProcessEnv = process.env): string {
	const override = env[PROVIDER_QUOTA_PATH_ENV]?.trim();
	return override || join(stateDirectory(env), "provider-quota.json");
}

function readJson(path: string): unknown {
	try {
		return JSON.parse(readFileSync(path, "utf8"));
	} catch {
		return undefined;
	}
}

function readSnapshot(env: NodeJS.ProcessEnv, now: number): ParsedSnapshot | null {
	const raw = readJson(providerQuotaPath(env));
	if (!isPlainObject(raw)) return null;
	const updatedAtMs = parseRequiredTime(raw.updatedAt);
	if (updatedAtMs === null || now - updatedAtMs > SNAPSHOT_TTL_MS) return null;
	if (!isPlainObject(raw.providers)) return null;

	const providers: Partial<Record<HarnessName, ParsedProviderSnapshot>> = {};
	for (const [harness, rawProvider] of Object.entries(raw.providers)) {
		if (!isHarness(harness) || !isPlainObject(rawProvider)) continue;
		const remainingPercent = parsePercent(rawProvider.remainingPercent);
		if (remainingPercent === null) continue;
		// Invalid optional ranking hints fall back to absent so a bad hint never drops a 0% limit.
		const headroomPerDay = parseOptionalHeadroom(rawProvider.headroomPerDay);
		const resets = parseOptionalTime(rawProvider.resetsAt);
		if (!resets.ok) continue;
		const account = parseOptionalAccount(rawProvider.account);
		if (rawProvider.models !== undefined && !isPlainObject(rawProvider.models)) continue;

		const models = new Map<string, ParsedReading>();
		if (isPlainObject(rawProvider.models)) {
			for (const [rawModel, rawEntry] of Object.entries(rawProvider.models)) {
				const trimmed = rawModel.trim();
				if (trimmed === "" || !isPlainObject(rawEntry)) continue;
				const modelPercent = parsePercent(rawEntry.remainingPercent);
				if (modelPercent === null) continue;
				const modelHeadroom = parseOptionalHeadroom(rawEntry.headroomPerDay);
				const modelResets = parseOptionalTime(rawEntry.resetsAt);
				if (!modelResets.ok) continue;
				const effectiveReset = modelResets.ms ?? resets.ms;
				if (effectiveReset !== null && effectiveReset <= now) continue;
				const id = canonicalModel(trimmed);
				const prev = models.get(id);
				if (
					prev === undefined ||
					modelPercent < prev.remainingPercent ||
					(modelPercent === prev.remainingPercent &&
						((modelResets.ms ?? -Infinity) > (prev.resetsAtMs ?? -Infinity) ||
							(modelResets.ms === prev.resetsAtMs && (modelHeadroom ?? Infinity) < (prev.headroomPerDay ?? Infinity))))
				) {
					models.set(id, {
						remainingPercent: modelPercent,
						headroomPerDay: modelHeadroom,
						resetsAtMs: modelResets.ms,
					});
				}
			}
		}

		const providerExpired = resets.ms !== null && resets.ms <= now;
		if (providerExpired && models.size === 0) continue;
		providers[harness] = {
			remainingPercent,
			headroomPerDay,
			resetsAtMs: resets.ms,
			account,
			providerExpired,
			models,
		};
	}

	return { updatedAtMs, providers };
}

/** Combined fresh provider quota readings from the local snapshot. */
export function readProviderQuota(env: NodeJS.ProcessEnv = process.env, now = Date.now()): ProviderQuotaMap {
	const snapshot = readSnapshot(env, now);
	const out: ProviderQuotaMap = {};
	for (const harness of HARNESSES) {
		const provider = snapshot?.providers[harness];
		if (provider === undefined) continue;
		const readings = [...provider.models.values()];
		let { remainingPercent, headroomPerDay, resetsAtMs } = provider;
		// Past the provider's own reset, only its models' readings still hold.
		if (provider.providerExpired) {
			remainingPercent = Math.max(...readings.map((reading) => reading.remainingPercent));
			const headrooms = readings.flatMap(({ headroomPerDay }) => headroomPerDay ?? []);
			headroomPerDay = headrooms.length === readings.length ? Math.max(...headrooms) : null;
			const resets = readings.flatMap(({ resetsAtMs }) => resetsAtMs ?? []);
			resetsAtMs = remainingPercent === 0 && resets.length > 0 ? Math.min(...resets) : null;
		}
		out[harness] = {
			remainingPercent,
			...(headroomPerDay !== null && { headroomPerDay }),
			...(resetsAtMs !== null && { resetsAt: iso(resetsAtMs) }),
			...(provider.account !== null && { account: provider.account }),
			...(readings.length > 0 && {
				models: Object.fromEntries(
					[...provider.models]
						.sort(([a], [b]) => a.localeCompare(b))
						.map(([id, reading]) => [
							id,
							{
								remainingPercent: reading.remainingPercent,
								...(reading.headroomPerDay !== null && { headroomPerDay: reading.headroomPerDay }),
								...(reading.resetsAtMs !== null && { resetsAt: iso(reading.resetsAtMs) }),
							},
						]),
				),
			}),
			updatedAt: iso(snapshot!.updatedAtMs),
		};
	}
	return out;
}

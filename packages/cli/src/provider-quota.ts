// Local per-host provider quota snapshot and observed-429 cache, shared by `quest gate admit --probe`
// and local failover in `quest review` and `quest advise`.
import { mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { HARNESSES, type HarnessName } from "./harness";
import { canonicalModel } from "./models-record";
import { save } from "./state-io";

/** Environment variable overriding the local provider quota snapshot file path. */
export const PROVIDER_QUOTA_PATH_ENV = "QUEST_PROVIDER_QUOTA_PATH";

/** Snapshots older than this count as unknown so an absent or stopped poller never blocks a host. */
export const SNAPSHOT_TTL_MS = 30 * 60_000;

/** One model's or provider's remaining quota reading. */
export interface QuotaReading {
	remainingPercent: number;
	resetsAt?: string;
}

/** One provider's combined quota reading exposed by `quest gate admit --probe`. */
export interface ProviderQuota extends QuotaReading {
	models?: Record<string, QuotaReading>;
	updatedAt: string;
}

/** Fresh per-provider quota headroom map keyed by harness name. */
export type ProviderQuotaMap = Partial<Record<HarnessName, ProviderQuota>>;

interface ParsedReading {
	remainingPercent: number;
	resetsAtMs: number | null;
}

interface ParsedProviderSnapshot {
	remainingPercent: number;
	resetsAtMs: number | null;
	providerExpired: boolean;
	models: Map<string, ParsedReading>;
}

interface ParsedSnapshot {
	updatedAtMs: number;
	providers: Partial<Record<HarnessName, ParsedProviderSnapshot>>;
}

interface ParsedObserved {
	harness: HarnessName;
	model: string;
	resetsAtMs: number;
	observedAtMs: number;
}

interface ResolvedProvider {
	quota: ProviderQuota;
	models: Map<string, ParsedReading>;
	hasFreshProviderSnap: boolean;
	snapProviderRemainingPercent: number;
	snapProviderResetsAtMs: number | null;
}

const iso = (ms: number) => new Date(ms).toISOString();

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const isHarness = (value: unknown): value is HarnessName =>
	typeof value === "string" && (HARNESSES as readonly string[]).includes(value);

const parsePercent = (value: unknown): number | null =>
	typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100 ? value : null;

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

/** Where Quest persists live `ReviewLimitError` observations with explicit reset timestamps. */
export function observedQuotaPath(env: NodeJS.ProcessEnv = process.env): string {
	return join(stateDirectory(env), "provider-quota-observed.json");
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
		const resets = parseOptionalTime(rawProvider.resetsAt);
		if (!resets.ok) continue;
		if (rawProvider.models !== undefined && !isPlainObject(rawProvider.models)) continue;

		const models = new Map<string, ParsedReading>();
		if (isPlainObject(rawProvider.models)) {
			for (const [rawModel, rawEntry] of Object.entries(rawProvider.models)) {
				const trimmed = rawModel.trim();
				if (trimmed === "" || !isPlainObject(rawEntry)) continue;
				const modelPercent = parsePercent(rawEntry.remainingPercent);
				if (modelPercent === null) continue;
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
						(modelResets.ms ?? -Infinity) > (prev.resetsAtMs ?? -Infinity))
				) {
					models.set(id, { remainingPercent: modelPercent, resetsAtMs: modelResets.ms });
				}
			}
		}

		const providerExpired = resets.ms !== null && resets.ms <= now;
		if (providerExpired && models.size === 0) continue;
		providers[harness] = { remainingPercent, resetsAtMs: resets.ms, providerExpired, models };
	}

	return { updatedAtMs, providers };
}

function readObserved(env: NodeJS.ProcessEnv, now: number): ParsedObserved[] {
	const raw = readJson(observedQuotaPath(env));
	if (!isPlainObject(raw) || !Array.isArray(raw.limits)) return [];
	const active = new Map<string, ParsedObserved>();
	for (const entry of raw.limits) {
		if (!isPlainObject(entry) || !isHarness(entry.harness)) continue;
		if (typeof entry.model !== "string" || entry.model.trim() === "") continue;
		const resetsAtMs = parseRequiredTime(entry.resetsAt);
		const observedAtMs = parseRequiredTime(entry.observedAt);
		if (resetsAtMs === null || observedAtMs === null || resetsAtMs <= now) continue;
		const model = canonicalModel(entry.model.trim());
		const key = `${entry.harness}\0${model}`;
		const prev = active.get(key);
		if (
			prev === undefined ||
			observedAtMs > prev.observedAtMs ||
			(observedAtMs === prev.observedAtMs && resetsAtMs > prev.resetsAtMs)
		) {
			active.set(key, { harness: entry.harness, model, resetsAtMs, observedAtMs });
		}
	}
	return [...active.values()];
}

/**
 * Persist a live `ReviewLimitError` with an explicit future reset timestamp so subsequent calls and `--probe`
 * see it without blocking on unknown-reset throttles. Returns true when written.
 */
export function recordObservedLimit(
	harness: HarnessName,
	model: string,
	resetsAtMs: number,
	env: NodeJS.ProcessEnv = process.env,
	now = Date.now(),
): boolean {
	const trimmed = model.trim();
	if (trimmed === "" || !Number.isFinite(resetsAtMs) || resetsAtMs <= now) return false;
	const id = canonicalModel(trimmed);
	const remaining = readObserved(env, now).filter((entry) => !(entry.harness === harness && entry.model === id));
	remaining.push({ harness, model: id, resetsAtMs, observedAtMs: now });
	remaining.sort((a, b) => a.harness.localeCompare(b.harness) || a.model.localeCompare(b.model));
	const path = observedQuotaPath(env);
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	save(path, {
		limits: remaining.map((entry) => ({
			harness: entry.harness,
			model: entry.model,
			resetsAt: iso(entry.resetsAtMs),
			observedAt: iso(entry.observedAtMs),
		})),
	});
	return true;
}

function resolveAll(env: NodeJS.ProcessEnv, now: number): Partial<Record<HarnessName, ResolvedProvider>> {
	const snapshot = readSnapshot(env, now);
	const observed = readObserved(env, now);
	const harnesses = new Set<HarnessName>([
		...(snapshot ? (Object.keys(snapshot.providers) as HarnessName[]) : []),
		...observed.map((entry) => entry.harness),
	]);

	const resolved: Partial<Record<HarnessName, ResolvedProvider>> = {};
	for (const harness of harnesses) {
		const snap = snapshot?.providers[harness];
		const snapUpdatedAtMs = snapshot?.updatedAtMs;
		const models = new Map<string, ParsedReading>(snap?.models ?? []);
		const appliedObs: ParsedObserved[] = [];

		const hasFreshProviderSnap = snap !== undefined && !snap.providerExpired;
		for (const obs of observed) {
			if (obs.harness !== harness) continue;
			const snapModel = snap?.models.get(obs.model);
			const newerSnapshot = snapUpdatedAtMs !== undefined && snapUpdatedAtMs > obs.observedAtMs;
			// A snapshot polled after the 429 that reports headroom > 0 for this model (or provider-wide with no model breakdown) supersedes it.
			if (
				newerSnapshot &&
				((snapModel !== undefined && snapModel.remainingPercent > 0) ||
					(snapModel === undefined &&
						hasFreshProviderSnap &&
						snap.models.size === 0 &&
						snap.remainingPercent > 0))
			) {
				continue;
			}
			const resetsAtMs =
				snapModel !== undefined &&
				snapModel.remainingPercent === 0 &&
				newerSnapshot &&
				snapModel.resetsAtMs !== null
					? snapModel.resetsAtMs
					: obs.resetsAtMs;
			models.set(obs.model, { remainingPercent: 0, resetsAtMs });
			appliedObs.push(obs);
		}

		const allModels = [...models.values()];
		if (!hasFreshProviderSnap && allModels.length === 0) continue;

		const latestObsAt = appliedObs.reduce((max, entry) => Math.max(max, entry.observedAtMs), -Infinity);
		const updatedAtMs = Math.max(snapUpdatedAtMs ?? -Infinity, latestObsAt);

		let remainingPercent: number;
		let resetsAtMs: number | null;
		if (hasFreshProviderSnap) {
			remainingPercent = snap.remainingPercent;
			resetsAtMs = snap.resetsAtMs;
		} else {
			remainingPercent = Math.max(...allModels.map((m) => m.remainingPercent));
			const modelResets = allModels.map((m) => m.resetsAtMs).filter((ms): ms is number => ms !== null);
			resetsAtMs = remainingPercent === 0 && modelResets.length > 0 ? Math.min(...modelResets) : null;
		}

		const modelsOut: Record<string, QuotaReading> = {};
		for (const [id, reading] of [...models.entries()].sort(([a], [b]) => a.localeCompare(b))) {
			modelsOut[id] = {
				remainingPercent: reading.remainingPercent,
				...(reading.resetsAtMs !== null && { resetsAt: iso(reading.resetsAtMs) }),
			};
		}

		resolved[harness] = {
			quota: {
				remainingPercent,
				...(resetsAtMs !== null && { resetsAt: iso(resetsAtMs) }),
				...(models.size > 0 && { models: modelsOut }),
				updatedAt: iso(updatedAtMs),
			},
			models,
			hasFreshProviderSnap,
			snapProviderRemainingPercent: snap?.remainingPercent ?? 0,
			snapProviderResetsAtMs: snap?.resetsAtMs ?? null,
		};
	}

	return resolved;
}

/** Combined fresh provider quota readings from the local snapshot and active observed 429s. */
export function readProviderQuota(env: NodeJS.ProcessEnv = process.env, now = Date.now()): ProviderQuotaMap {
	const resolved = resolveAll(env, now);
	const out: ProviderQuotaMap = {};
	for (const harness of HARNESSES) {
		const entry = resolved[harness];
		if (entry !== undefined) out[harness] = entry.quota;
	}
	return out;
}

/**
 * When local fresh quota state says `harness`/`model` is exhausted (`0%`), returns its reset timestamp in epoch ms
 * (or null when a fresh snapshot omitted `resetsAt`); returns null when headroom is positive or unknown.
 */
export function localQuotaLimit(
	harness: HarnessName,
	model: string,
	env: NodeJS.ProcessEnv = process.env,
	now = Date.now(),
): { until: number | null } | null {
	const entry = resolveAll(env, now)[harness];
	if (entry === undefined) return null;
	const id = canonicalModel(model.trim());
	const specific = entry.models.get(id);
	if (specific !== undefined) {
		if (specific.remainingPercent > 0) return null;
		return { until: specific.resetsAtMs ?? (entry.hasFreshProviderSnap ? entry.snapProviderResetsAtMs : null) };
	}
	if (entry.hasFreshProviderSnap && entry.snapProviderRemainingPercent <= 0) {
		return { until: entry.snapProviderResetsAtMs };
	}
	return null;
}

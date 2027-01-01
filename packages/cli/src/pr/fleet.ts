// `quest next --hosts`: which hosts can take each dispatch, best first. The caller supplies every host, by a name `ssh`
// reaches, so placement rules stay with it.
import { execFile } from "node:child_process";
import { hostsNamed, SIZES, type Size, unmetHosts } from "@kixel-ai/quest-core/doc";
import { InputError } from "@kixel-ai/quest-core/forge";
import { ARMS, type Arm, type PassedReason, type Routing } from "@kixel-ai/quest-core/record";
import { type Infer, parse, s } from "@kixel-ai/quest-protocol/schema";
import { admission, processAdmission } from "../ci/admission";
import { COMMAND_CPUS, pressured } from "../ci/gate";
import { type HostProbe, hostProbe, hostProbeOutput } from "../ci/probe";
import { DEFAULT_SIZE, type Model, model, REVIEWS } from "../review/models";
import { programEnvironment, requireProgram } from "../sys/program";
import { canonicalModel } from "../telemetry/models-record";
import type { NextAction, RoutedModel } from "./next/action";
import { type RoutedAction, routeWork, withRoutes } from "./next/route";

/** What ranking reads of an action: any `quest next` action is one. */
type Placed = { pr?: string | null; needsEdits?: boolean } & (
	| {
			action: RoutedAction;
			hosts: Infer<typeof hostsNamed> | null;
			size: Size;
			arm: Arm | null;
			cohort: string | null;
			models: RoutedModel[];
	  }
	| { action: Exclude<NextAction["action"], RoutedAction>; hosts: Infer<typeof hostsNamed> | null }
);

/** The `--hosts` entry for the host running `quest next`. */
const LOCAL = "local";

/** How long one host has to answer, past its own bound on slow reviewer checks. */
const PROBE_TIMEOUT_MS = 30_000;

/** One host's probe, or why there is none. */
export type ProbedHost =
	| { host: string; probe: HostProbe; error: null; login?: boolean }
	| { host: string; probe: null; error: string };

const rankedHost = s.object({
	host: s.string(),
	/** Whether it has room now; null when its probe failed. */
	ready: s.nullable(s.boolean),
	/** Committed CPUs over its budget, counting actions ranked earlier; null when its probe failed. */
	load: s.nullable(s.number()),
	/** The index in `models` of the first entry that runs there. */
	entry: s.whole,
	/** That entry's routing command, with each entry above it passed over. */
	routeCommand: s.string(),
	/** Why its probe failed, which leaves everything about it unknown. */
	error: s.nullable(s.string()),
	/** This review may only run `quest review` there: no edit, build, or repository check. Absent when it is unrestricted. */
	readOnly: s.optional(s.literal(true)),
});

/** A host that can take an action. */
type RankedHost = Infer<typeof rankedHost>;

export const fleet = s.object({
	ranked: s.array(rankedHost),
	/** On a watermark hold, re-rank with fresh probes within this many milliseconds of the snapshot. */
	retryAfterMs: s.optional(s.whole),
	excluded: s.array(s.object({ host: s.string(), why: s.string() })),
});

/** Where one action may run. */
type Fleet = Infer<typeof fleet>;

/**
 * The hosts that may build, and those that may take a read-only review (`--review-hosts`), each in the caller's order.
 * Without pools, every probed host takes every dispatch that it meets the `## Hosts` of.
 */
export interface Pools {
	hosts: readonly string[];
	reviewHosts: readonly string[];
}

/** Whether `quest review` alone advances `item`. */
const readOnlyReview = ({ action, needsEdits = false }: Placed) => action === "dispatch_review" && !needsEdits;

/** How a command on a host ended; `code` is null when it was stopped or never started. */
interface Ran {
	code: number | null;
	stdout: string;
	stderr: string;
}

/** Run `command` on `host` over its own non-pty connection. */
const overSsh = (host: string, command: string, env: NodeJS.ProcessEnv, timeout: number): Promise<Ran> =>
	new Promise((resolve) => {
		const args = ["-n", "-T", "-S", "none", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "--", host, command];
		execFile(
			requireProgram("ssh", env),
			args,
			{ env: programEnvironment(env), timeout, windowsHide: true },
			(error, stdout, stderr) => {
				const code = error === null ? 0 : typeof error.code === "number" ? error.code : null;
				resolve({ code, stdout, stderr: error?.killed ? `no answer within ${timeout / 1000}s` : stderr });
			},
		);
	});

const PROBE = "quest admit --probe";
/**
 * The remote commands to try: a login shell first, since the CLIs a worker runs are often only on its PATH, then the
 * plain command, for a server whose shell is cmd.exe or PowerShell.
 */
const loginShell = (command: string) => `exec "$SHELL" -lc '${command}'`;
const COMMANDS = [loginShell(PROBE), PROBE];

/** What the fleet reads hosts with, replaceable in tests. */
interface FleetDependencies {
	local(env: NodeJS.ProcessEnv): Promise<HostProbe>;
	remote(host: string, command: string, env: NodeJS.ProcessEnv, timeout: number): Promise<Ran>;
}

/** Probe every host at once. One that fails says why and holds up no other. */
export function probeFleet(
	hosts: readonly string[],
	env: NodeJS.ProcessEnv,
	deps: FleetDependencies = { local: hostProbe, remote: overSsh },
): Promise<ProbedHost[]> {
	return Promise.all(
		hosts.map(async (host): Promise<ProbedHost> => {
			try {
				if (host === LOCAL) return { host, probe: await deps.local(env), error: null };
				let failed = "";
				for (const command of COMMANDS) {
					const ran = await deps.remote(host, command, env, PROBE_TIMEOUT_MS);
					const line = ran.stdout
						.split(/\r?\n/)
						.filter((each) => each.startsWith("{"))
						.at(-1);
					if (ran.code === 0 && line !== undefined)
						return { host, probe: readable(JSON.parse(line)), error: null, login: command !== PROBE };
					failed = ran.stderr.trim().split(/\r?\n/).at(-1) || `\`${PROBE}\` exited ${ran.code} without a snapshot`;
					// ssh itself failed, or the host never answered, so no other command would.
					if (ran.code === 255 || ran.code === null) break;
				}
				return { host, probe: null, error: failed };
			} catch (error) {
				return { host, probe: null, error: error instanceof Error ? error.message : String(error) };
			}
		}),
	);
}

/** Claim one slot, or return false when busy. Use exactly the shell that answered the probe, once:
 * a second invocation after losing stdout could claim another slot. Older hosts return no lease ID. */
export async function admitHost(
	at: ProbedHost,
	env: NodeJS.ProcessEnv,
	remote = overSsh,
): Promise<string | null | false> {
	if (at.probe === null) throw new Error(at.error);
	const printLease = at.probe.printLease === true;
	if (at.host === LOCAL) {
		const id = await admission.admit(
			processAdmission(env, () => {}),
			new AbortController().signal,
			{ tryOnly: true },
		);
		return id === false || printLease ? id : null;
	}
	const command = printLease ? "quest admit --try --print-lease" : "quest admit --try";
	const ran = await remote(at.host, at.login ? loginShell(command) : command, env, PROBE_TIMEOUT_MS);
	if (ran.code === 3) return false;
	if (ran.code !== 0) throw new Error(`${command} exited ${ran.code}: ${ran.stderr.trim()}`);
	if (!printLease) return null;
	const id = ran.stdout.trim().split(/\r?\n/).at(-1)!;
	if (!/^agent-[a-zA-Z0-9-]+$/.test(id)) throw new Error(`${command} returned no valid lease ID`);
	return id;
}

/** Give a coordinator one wakeup for the earliest outstanding hold, even with an older skill. */
export function warnSpill(items: readonly { fleet?: Fleet }[], warn: (line: string) => void): void {
	let delay = Infinity;
	for (const { fleet } of items) delay = Math.min(delay, fleet?.retryAfterMs ?? Infinity);
	if (delay === Infinity) return;
	warn(
		`spillover hold: if still pending, schedule one wakeup within ${delay}ms even with a background admit. ` +
			"Stop and check any outstanding admission for that target before retrying elsewhere. " +
			"Re-run next --hosts or refresh probes and pass waitedMs since first deferral to admit --rank.",
	);
}

/** What `quest admit --rank` reads: probes the caller took, and one dispatch as `quest next --json` prints it. */
const rankInput = s.object({
	waitedMs: s.optional(s.whole),
	hosts: s.array(
		s.object({ host: s.string(), probe: s.nullable(s.unknown), error: s.optional(s.nullable(s.string())) }),
	),
	work: s.object({
		action: s.enum(["dispatch_start", "dispatch_iterate", "dispatch_review"]),
		size: s.enum(SIZES),
		models: s.array(s.object({ ...model.shape, routeCommand: s.ignored() })),
		hosts: s.optional(s.nullable(hostsNamed)),
		arm: s.optional(s.nullable(s.enum(ARMS))),
		cohort: s.optional(s.nullable(s.string())),
		needsEdits: s.optional(s.boolean),
	}),
	/** Rank a review as `--review-hosts` does: whatever the quest's hosts, and read-only on every one. */
	readOnlyReview: s.optional(s.boolean),
});

/** Where the dispatch in `input`, a {@link rankInput} as JSON, may run, ranked as {@link rankFleet} does. */
export function rankWork(input: string): Fleet {
	let given: Infer<typeof rankInput>;
	let probes: ProbedHost[];
	try {
		given = parse(rankInput, JSON.parse(input), "rank input", { strict: false });
		probes = given.hosts.map(({ host, probe, error }) =>
			probe === null ? { host, probe, error: error ?? "not probed" } : { host, probe: readable(probe), error: null },
		);
	} catch (error) {
		throw new InputError(error instanceof Error ? error.message : String(error));
	}
	if (new Set(probes.map(({ host }) => host)).size !== probes.length) throw new InputError("give each host once");
	const { action, size, models, hosts = null, arm = null, cohort = null, needsEdits } = given.work;
	const work = {
		action,
		size,
		hosts,
		arm,
		cohort,
		needsEdits,
		models: withRoutes(action, size, { arm, cohort, models }),
	};
	if (given.readOnlyReview && !readOnlyReview(work))
		throw new InputError("readOnlyReview needs a dispatch_review that quest review alone can settle");
	const pools = given.readOnlyReview ? { hosts: [], reviewHosts: probes.map(({ host }) => host) } : null;
	return placements(probes, new Set(), pools).rank(work, given.waitedMs).fleet!;
}

/** `value` as a quest's snapshot. Another release may have printed it, so what ranking reads is checked. */
function readable(value: unknown): HostProbe {
	const probe = value as HostProbe;
	const numbers = [probe.pending, probe.cpu?.budget, probe.cpu?.runningCpu, probe.cpu?.queuedCpu];
	const sound =
		[...numbers, probe.memory?.need, probe.memory?.headroom].every((each) => Number.isFinite(each)) &&
		probe.cpu.budget > 0 &&
		[probe.ready, probe.nix].every((each) => typeof each === "boolean") &&
		[probe.os, probe.arch].every((each) => typeof each === "string");
	if (!sound) throw new Error("its quest printed an unreadable snapshot; upgrade quest there");
	if (probe.busyForMs !== undefined) parse(s.whole, probe.busyForMs, "busyForMs");
	if (probe.cpu.pressure !== undefined)
		parse(hostProbeOutput.shape.cpu.shape.pressure, probe.cpu.pressure, "cpu.pressure", { strict: false });
	return probe;
}

/** One host's parsed quota reading for a model, safe on caller-supplied `admit --rank` probes. */
interface QuotaReading {
	remainingPercent: number;
	headroomPerDay: number | null;
	account: string | null;
	updatedAtMs: number;
	modelSpecific: boolean;
}

const finiteNonNegative = (value: unknown): number | null =>
	typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;

/** The quota reading `probe` reports for `entry`'s model, falling back to its provider total, or null when unknown. */
function quotaReading(probe: HostProbe, entry: Model): QuotaReading | null {
	const quota = probe.quota?.[entry.harness];
	if (quota == null || typeof quota !== "object") return null;
	const models = quota.models != null && typeof quota.models === "object" ? quota.models : null;
	const specific = models?.[canonicalModel(entry.model)];
	const reading = specific !== undefined ? specific : quota;
	if (reading == null || typeof reading !== "object") return null;
	const remainingPercent = finiteNonNegative(reading.remainingPercent);
	if (remainingPercent === null) return null;
	const account = typeof quota.account === "string" && quota.account.trim() !== "" ? quota.account.trim() : null;
	const parsedAt = typeof quota.updatedAt === "string" ? Date.parse(quota.updatedAt) : Number.NaN;
	return {
		remainingPercent,
		headroomPerDay: finiteNonNegative(reading.headroomPerDay),
		account,
		updatedAtMs: Number.isFinite(parsedAt) ? parsedAt : -Infinity,
		modelSpecific: specific !== undefined,
	};
}

/** The remaining percentage `probe` reports for `entry`'s model, or null when unknown. */
function remaining(probe: HostProbe, entry: Model): number | null {
	return quotaReading(probe, entry)?.remainingPercent ?? null;
}

/** Whether `next` replaces `current` for a shared account: model-specific beats provider total, then fresher, then tighter. */
function fresherReading(next: QuotaReading, current: QuotaReading): boolean {
	if (next.modelSpecific !== current.modelSpecific) return next.modelSpecific;
	if (next.updatedAtMs !== current.updatedAtMs) return next.updatedAtMs > current.updatedAtMs;
	if (next.remainingPercent !== current.remainingPercent) return next.remainingPercent < current.remainingPercent;
	return (next.headroomPerDay ?? Infinity) < (current.headroomPerDay ?? Infinity);
}

/**
 * The freshest quota reading per `(harness, model, account)` across all probed hosts, so hosts sharing an account
 * receive one score and preserve `--hosts` order instead of flipping on refresh skew.
 */
function sharedAccountReadings(probes: readonly Candidate[], models: readonly Model[]): Map<string, QuotaReading> {
	const best = new Map<string, QuotaReading>();
	for (const entry of models) {
		const id = canonicalModel(entry.model);
		for (const { probe } of probes) {
			if (probe === null) continue;
			const reading = quotaReading(probe, entry);
			if (reading === null || reading.account === null) continue;
			const key = `${entry.harness}\0${id}\0${reading.account}`;
			const prev = best.get(key);
			if (prev === undefined || fresherReading(reading, prev)) best.set(key, reading);
		}
	}
	return best;
}

/** The quota reading used to rank `at` for `picked`, unifying hosts that share an `account`. */
function resolvedQuota(
	at: Candidate,
	picked: Model | null,
	shared: ReadonlyMap<string, QuotaReading>,
): QuotaReading | null {
	if (at.probe === null || picked === null) return null;
	const reading = quotaReading(at.probe, picked);
	if (reading === null) return null;
	if (reading.account === null) return reading;
	return shared.get(`${picked.harness}\0${canonicalModel(picked.model)}\0${reading.account}`) ?? reading;
}

/**
 * What stops `entry`'s CLI on `host`, or undefined when it runs or nobody can tell. SSH cannot unlock the macOS
 * keychain that holds a login, nor start Codex's Windows sandbox, either of which may work in the worker's session.
 */
function obstacle({ host, probe }: { host: string; probe: HostProbe }, { harness }: Model) {
	const found = probe.reviewers?.[harness];
	if (found === undefined || found.state === "ready") return undefined;
	const sessionBound =
		host !== LOCAL &&
		((probe.os === "macos" && found.state === "logged-out") ||
			(probe.os === "windows" && harness === "codex" && found.state === "unsupported"));
	return sessionBound ? undefined : found;
}

/** Why `host` cannot finish work that ends in `quest review` at `level`, or null. A `contributor`'s PR seats two there. */
function unreviewable(at: { host: string; probe: HostProbe }, level: Size, contributor: boolean): string | null {
	// The review runs there, on that host's own ladder; an older quest reports none and runs the built-in one.
	const { seats: own, models } = at.probe.reviews?.[level] ?? REVIEWS[level];
	const seats = contributor ? 2 : own;
	if (models.length < seats) return `its models.json lists too few reviewers at ${level} for a contributor's PR`;
	for (const entry of models.slice(0, seats)) {
		const found = obstacle(at, entry);
		if (found?.state === "unsupported") return `${entry.harness} cannot review there: ${found.error}`;
	}
	const out = models.flatMap((entry) => {
		const state = remaining(at.probe, entry) === 0 ? "limited" : obstacle(at, entry)?.state;
		return state === undefined ? [] : [`${entry.harness} ${state}`];
	});
	return models.length - out.length < seats ? `too few reviewers can run: ${out.join(", ")}` : null;
}

/** Why `entry` cannot write on `host`, as `quest records route --passed` names it, or null. */
function passedOver(at: { host: string; probe: HostProbe }, entry: Model): PassedReason | null {
	const state = obstacle(at, entry)?.state;
	// Any other state is the review's, which a writer does not share.
	if (state === "missing" || state === "logged-out") return state;
	return remaining(at.probe, entry) === 0 ? "limited" : null;
}

/** The CPUs running, queued, and pending work holds on a host. */
const committed = ({ cpu, pending }: HostProbe) => cpu.runningCpu + cpu.queuedCpu + pending * COMMAND_CPUS;

type Candidate = { host: string; probe: HostProbe | null; error: string | null };

/**
 * `item`'s ranked host and picked model on this candidate, or why it cannot go there. A review from `--review-hosts`
 * says in `review` whether the host may build too. It skips the quest's hosts, and is read-only unless they are met.
 */
function place(
	item: Extract<Placed, { action: RoutedAction }>,
	{ host, probe, error }: Candidate,
	contributor: boolean,
	review: { builds: boolean } | null,
): { ranked: RankedHost; picked: Model | null } | string {
	const { os = [], arch = [], nix = false } = item.hosts ?? {};
	if (!item.models.length) return "no model entries to run";
	const pinned = os.length > 0 || arch.length > 0 || nix;
	const unmet = probe === null ? null : unmetHosts({ os, arch, nix }, probe);
	const unfit = unmet !== null || (probe === null && pinned);
	const readOnly = review !== null && (contributor || !review.builds || unfit) ? { readOnly: true as const } : {};
	if (probe === null) {
		if (pinned && review === null) return `unknown whether it meets the quest's hosts: ${error}`;
		const routeCommand = item.models[0]!.routeCommand;
		return { ranked: { host, ready: null, load: null, entry: 0, routeCommand, error, ...readOnly }, picked: null };
	}
	if (unmet !== null && review === null) return unmet;
	// An iterate's size is the work left, while its review covers the whole PR.
	const level = item.action === "dispatch_iterate" ? DEFAULT_SIZE : item.size;
	const broken = unreviewable({ host, probe }, level, contributor);
	if (broken !== null) return broken;
	const passed: Routing["passed"] = [];
	for (const { harness, model, effort } of item.models) {
		const reason = passedOver({ host, probe }, { harness, model, effort });
		if (reason === null) break;
		passed.push({ harness, model, effort, reason });
	}
	const picked = item.models[passed.length];
	if (picked === undefined)
		return `no entry can run: ${passed.map((each) => `${each.harness} ${each.reason}`).join(", ")}`;
	return {
		ranked: {
			host,
			// committed(probe) charges pending * COMMAND_CPUS, while probe.ready uses decaying pending shares.
			// This caps the simulated pending + 1 placements inside rankFleet() at the CPU budget.
			ready: probe.ready && committed(probe) < probe.cpu.budget,
			load: Math.round((committed(probe) / probe.cpu.budget) * 1000) / 1000,
			entry: passed.length,
			routeCommand: routeWork(picked, item, passed),
			error: null,
			...readOnly,
		},
		picked,
	};
}

/**
 * `actions`, each `dispatch_*` one with its {@link Fleet}. Hosts rank by room now, then the best model entry they run,
 * then quota headroom for that picked model (higher `headroomPerDay` first, falling back to `remainingPercent` when any
 * quota-reporting host in that tier omits it, ahead of unknown quota), then `--hosts` order; one whose probe failed
 * comes last. Hosts reporting the same `account` share their freshest reading so within-account ties keep `--hosts`
 * order. Each action is counted on its first host before the next is ranked, so a batch fills one host's CPUs or memory
 * before moving on. `contributors` holds the URLs of the PRs whose author cannot push to the base, which two reviewers
 * read. `pools` sends reviews to hosts of their own.
 */
export function rankFleet<T extends Placed>(
	actions: readonly T[],
	probes: readonly ProbedHost[],
	contributors: ReadonlySet<string> = new Set(),
	pools: Pools | null = null,
): (T & { fleet?: Fleet })[] {
	const { rank, count } = placements(probes, contributors, pools);
	return actions.map((item) => {
		const ranked = rank(item);
		const first = ranked.fleet?.ranked[0];
		if (first && (ranked.fleet?.retryAfterMs === undefined || first.ready)) count(first.host);
		return ranked;
	});
}

/** Give the primary at most one long Linux PSI window (also the short macOS load window). */
export const SPILL_WAIT_MS = 60_000;

function transient(probe: HostProbe | null): boolean {
	return probe !== null && !probe.ready && (probe.reason === "load" || probe.reason === "queue");
}

/** A spill would take the last ordinary command slot, or pressure already reaches the gate's sustained level. */
function aboveWatermark(probe: HostProbe): boolean {
	const used = committed(probe);
	return (used > 0 && used + COMMAND_CPUS >= probe.cpu.budget) || pressured(probe.cpu.pressure);
}

type Placement = { at: Candidate; ranked: RankedHost; quota: QuotaReading | null };

/** Compare as if transient hosts recovered, using one quota unit across that hypothetical tier.
 * Only the preferred host sets the clock: a second, younger blip must never extend the wait. */
function spillHold(placed: Placement[], waitedMs: number) {
	if (waitedMs >= SPILL_WAIT_MS || !placed.some(({ at }) => transient(at.probe))) return;
	const candidates = placed.filter(({ at, ranked }) => ranked.ready || transient(at.probe));
	const { host, probe } = order(candidates, true)[0]!.at;
	if (!probe || !transient(probe) || probe.busyForMs === undefined || probe.busyForMs >= SPILL_WAIT_MS) return;
	const retryAfterMs = SPILL_WAIT_MS - Math.max(waitedMs, probe.busyForMs);
	return {
		retryAfterMs,
		why: `spillover watermark: waiting for ${host} (${probe.reason}), re-rank in ${retryAfterMs}ms`,
	};
}

function order(candidates: Placement[], recovering: boolean) {
	// Within each (ready, entry) tier, rank by headroomPerDay only when every quota-reporting host in that tier
	// supplies it; mixing %/day against raw % during a rolling upgrade would invert the order.
	const rateReady = new Map<string, boolean>();
	for (const { at, ranked, quota } of candidates) {
		if (at.probe === null || quota === null || quota.remainingPercent <= 0) continue;
		const key = `${recovering || ranked.ready}:${ranked.entry}`;
		rateReady.set(key, (rateReady.get(key) ?? true) && quota.headroomPerDay !== null);
	}
	const fits = candidates.map((entry) => {
		const { at, ranked, quota } = entry;
		// Tier 0: known positive quota (highest first); Tier 1: unknown quota; Tier 2: exhausted via fresher sibling.
		if (at.probe === null || quota === null) return { ...entry, tier: 1, primary: 0, secondary: 0 };
		if (quota.remainingPercent <= 0) return { ...entry, tier: 2, primary: 0, secondary: 0 };
		const useRate = rateReady.get(`${recovering || ranked.ready}:${ranked.entry}`) ?? false;
		return {
			...entry,
			tier: 0,
			primary: useRate ? quota.headroomPerDay! : quota.remainingPercent,
			secondary: quota.remainingPercent,
		};
	});
	// A stable sort, so ties keep the caller's order.
	fits.sort(
		(a, b) =>
			Number(a.at.probe === null) - Number(b.at.probe === null) ||
			(recovering ? 0 : Number(b.ranked.ready) - Number(a.ranked.ready)) ||
			a.ranked.entry - b.ranked.entry ||
			a.tier - b.tier ||
			b.primary - a.primary ||
			b.secondary - a.secondary,
	);
	return fits;
}

/**
 * Read-only plans count the first choice. An applied round counts only successful admissions, on the chosen host. A host
 * in both `pools` has one state, so a review there takes room from later builds.
 */
export function placements(
	probes: readonly ProbedHost[],
	contributors: ReadonlySet<string> = new Set(),
	pools: Pools | null = null,
) {
	const state = probes.map((each): Candidate => ({ ...each }));
	const among = (hosts: readonly string[]) =>
		hosts.map((host) => {
			const at = state.find((each) => each.host === host);
			if (at === undefined) throw new Error(`${host} was not probed`);
			return at;
		});
	function rank<T extends Placed>(item: T, waitedMs = 0): T & { fleet?: Fleet } {
		if (!("models" in item)) return item;
		const reviewing = pools !== null && readOnlyReview(item);
		// Only `--review-hosts` was given, which says nothing about where anything else may run.
		if (pools !== null && !reviewing && pools.hosts.length === 0) return item as T;
		const candidates = pools === null ? state : among(reviewing ? pools.reviewHosts : pools.hosts);
		const contributor = item.pr != null && contributors.has(item.pr);
		const excluded: Fleet["excluded"] = [];
		const shared = sharedAccountReadings(state, item.models);
		const placed = candidates.flatMap((at) => {
			const review = reviewing ? { builds: pools.hosts.includes(at.host) } : null;
			const found = place(item, at, contributor, review);
			if (typeof found !== "string") {
				return [{ at, ranked: found.ranked, quota: resolvedQuota(at, found.picked, shared) }];
			}
			excluded.push({ host: at.host, why: found });
			return [];
		});
		const hold = spillHold(placed, waitedMs);
		const eligible = hold
			? placed.filter(({ at }) => {
					// Live admission discounts aging agents. A ready probe can admit even when
					// conservative batch accounting marked this placement full.
					if (!at.probe?.ready || !aboveWatermark(at.probe)) return true;
					excluded.push({ host: at.host, why: hold.why });
					return false;
				})
			: placed;
		const ranked = order(eligible, false).map(({ ranked }) => ranked);
		const retry = hold && eligible.length < placed.length ? { retryAfterMs: hold.retryAfterMs } : {};
		return { ...item, fleet: { ranked, excluded, ...retry } };
	}
	function count(host: string) {
		const at = state.find((candidate) => candidate.host === host);
		if (!at?.probe) return;
		const { memory, pending, ready } = at.probe;
		const headroom = memory.headroom - memory.need;
		at.probe = {
			...at.probe,
			pending: pending + 1,
			memory: { ...memory, headroom },
			ready: ready && headroom >= memory.need,
			reason: headroom < memory.need ? "memory" : at.probe.reason,
		};
	}
	return { rank, count };
}

// `quest next --hosts`: which hosts can take each dispatch, best first. The caller supplies every host, by a name `ssh`
// reaches, so placement rules stay with it.
import { execFile } from "node:child_process";
import { hostsNamed, SIZES, type Size, unmetHosts } from "@kixel-ai/quest-core/doc";
import { InputError } from "@kixel-ai/quest-core/forge";
import { ARMS, type Arm, type PassedReason, type Routing } from "@kixel-ai/quest-core/record";
import { type Infer, parse, s } from "@kixel-ai/quest-protocol/schema";
import { COMMAND_CPUS } from "../ci/gate";
import { type HostProbe, hostProbe } from "../ci/probe";
import { DEFAULT_SIZE, type Model, model, REVIEWS } from "../review/models";
import { programEnvironment, requireProgram } from "../sys/program";
import { canonicalModel } from "../telemetry/models-record";
import type { NextAction, RoutedModel } from "./next/action";
import { type RoutedAction, routeWork, withRoutes } from "./next/route";

/** What ranking reads of an action: any `quest next` action is one. */
type Placed = { pr?: string | null } & (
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
export type ProbedHost = { host: string; probe: HostProbe; error: null } | { host: string; probe: null; error: string };

const rankedHost = s.object({
	host: s.string(),
	/** Whether it has room now; null when its probe failed. */
	ready: s.nullable(s.boolean),
	/** Committed CPUs over its budget, counting actions ranked earlier; null when its probe failed. */
	load: s.nullable(s.number()),
	/** The index in `models` of the first entry that runs there; null for a review. */
	entry: s.nullable(s.number()),
	/** That entry's routing command, with each entry above it passed over; null for a review. */
	routeCommand: s.nullable(s.string()),
	/** Why its probe failed, which leaves everything about it unknown. */
	error: s.nullable(s.string()),
});

/** A host that can take an action. */
type RankedHost = Infer<typeof rankedHost>;

export const fleet = s.object({
	ranked: s.array(rankedHost),
	excluded: s.array(s.object({ host: s.string(), why: s.string() })),
});

/** Where one action may run. */
type Fleet = Infer<typeof fleet>;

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
const COMMANDS = [`exec "$SHELL" -lc '${PROBE}'`, PROBE];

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
					if (ran.code === 0 && line !== undefined) return { host, probe: readable(JSON.parse(line)), error: null };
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

/** What `quest admit --rank` reads: probes the caller took, and one dispatch as `quest next --json` prints it. */
const rankInput = s.object({
	hosts: s.array(
		s.object({ host: s.string(), probe: s.nullable(s.unknown), error: s.optional(s.nullable(s.string())) }),
	),
	work: s.object({
		action: s.enum(["dispatch_start", "dispatch_iterate"]),
		size: s.enum(SIZES),
		models: s.array(s.object({ ...model.shape, routeCommand: s.ignored() })),
		hosts: s.optional(s.nullable(hostsNamed)),
		arm: s.optional(s.nullable(s.enum(ARMS))),
		cohort: s.optional(s.nullable(s.string())),
	}),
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
	const { action, size, models, hosts = null, arm = null, cohort = null } = given.work;
	const work = { action, size, hosts, arm, cohort, models: withRoutes(action, size, { arm, cohort, models }) };
	return rankFleet([work], probes)[0]!.fleet!;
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
	return probe;
}

/** The remaining percentage `probe` reports for `entry`'s model, or null when unknown. */
function remaining(probe: HostProbe, entry: Model): number | null {
	const quota = probe.quota?.[entry.harness];
	return (quota?.models?.[canonicalModel(entry.model)] ?? quota)?.remainingPercent ?? null;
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

/** `item`'s ranked host on this candidate, or why it cannot go there. */
function place(item: Placed, { host, probe, error }: Candidate, contributor: boolean): RankedHost | string {
	const { os = [], arch = [], nix = false } = item.hosts ?? {};
	const work = "models" in item ? item : null;
	if (probe === null) {
		if (os.length || arch.length || nix) return `unknown whether it meets the quest's hosts: ${error}`;
		const routeCommand = work?.models[0]?.routeCommand ?? null;
		return { host, ready: null, load: null, entry: work && 0, routeCommand, error };
	}
	const unmet = unmetHosts({ os, arch, nix }, probe);
	if (unmet !== null) return unmet;
	// An iterate's size is the work left, while its review covers the whole PR.
	const level = item.action === "dispatch_start" ? item.size : DEFAULT_SIZE;
	const broken = unreviewable({ host, probe }, level, contributor);
	if (broken !== null) return broken;
	const passed: Routing["passed"] = [];
	for (const { harness, model, effort } of work?.models ?? []) {
		const reason = passedOver({ host, probe }, { harness, model, effort });
		if (reason === null) break;
		passed.push({ harness, model, effort, reason });
	}
	const picked = work?.models[passed.length];
	if (work && picked === undefined)
		return `no entry can run: ${passed.map((each) => `${each.harness} ${each.reason}`).join(", ")}`;
	return {
		host,
		// committed(probe) charges pending * COMMAND_CPUS, while probe.ready uses decaying pending shares.
		// This caps the simulated pending + 1 placements inside rankFleet() at the CPU budget.
		ready: probe.ready && committed(probe) < probe.cpu.budget,
		load: Math.round((committed(probe) / probe.cpu.budget) * 1000) / 1000,
		entry: work && passed.length,
		routeCommand: work && picked ? routeWork(picked, work, passed) : null,
		error: null,
	};
}

/**
 * `actions`, each `dispatch_*` one with its {@link Fleet}. Hosts rank by room now, then the best model entry they run,
 * then `--hosts` order; one whose probe failed comes last. Each action is counted on its first host before the next is
 * ranked, so a batch fills one host's CPU slots or memory before moving on. `contributors` holds the URLs of the PRs
 * whose author cannot push to the base, which two reviewers read.
 */
export function rankFleet<T extends Placed>(
	actions: readonly T[],
	probes: readonly ProbedHost[],
	contributors: ReadonlySet<string> = new Set(),
): (T & { fleet?: Fleet })[] {
	const state = probes.map((each): Candidate => ({ ...each }));
	return actions.map((item) => {
		if (!item.action.startsWith("dispatch_")) return item;
		const contributor = item.pr != null && contributors.has(item.pr);
		const excluded: Fleet["excluded"] = [];
		const fits = state.flatMap((at) => {
			const found = place(item, at, contributor);
			if (typeof found !== "string") return [{ at, ranked: found }];
			excluded.push({ host: at.host, why: found });
			return [];
		});
		// A stable sort, so ties keep the caller's order.
		fits.sort(
			(a, b) =>
				Number(a.at.probe === null) - Number(b.at.probe === null) ||
				Number(b.ranked.ready) - Number(a.ranked.ready) ||
				(a.ranked.entry ?? 0) - (b.ranked.entry ?? 0),
		);
		const first = fits[0]?.at;
		if (first?.probe) {
			const { memory, pending, ready } = first.probe;
			const headroom = memory.headroom - memory.need;
			first.probe = {
				...first.probe,
				pending: pending + 1,
				memory: { ...memory, headroom },
				ready: ready && headroom >= memory.need,
			};
		}
		return { ...item, fleet: { ranked: fits.map(({ ranked }) => ranked), excluded } };
	});
}

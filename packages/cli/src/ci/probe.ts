// What a coordinator reads of a host before it dispatches there: its platform, capacity, quota, and reviewers.
import { HOST, type HostFacts } from "@kixel-ai/quest-core/doc";
import { type Infer, s } from "@kixel-ai/quest-protocol/schema";
import { cachedReadiness, reviewerReadiness } from "../review/host";
import { ladders } from "../review/models";
import { probedReviews, reviewLadders, startLadders, writerLadders } from "../review/models-config";
import { which } from "../sys/program";
import { providerQuotaMap } from "../telemetry/provider-quota";
import { probe, processAdmission } from "./admission";
import { samplePressure } from "./gate";
import { nativeOs } from "./manifest";

/** The subset of a snapshot that supplies entries for shell commands. Older hosts only sent reviews. */
export const probeLadders = s.object({
	writers: s.optional(writerLadders),
	writerStarts: s.optional(startLadders),
	advice: s.optional(writerLadders),
	drawsWriter: s.optional(s.boolean),
	reviews: s.optional(probedReviews),
});

/** What `quest admit --probe` and `quest gate status` print. */
export const hostProbeOutput = s.object({
	/** This quest accepts `admit --try --print-lease`. Absent on older hosts. */
	printLease: s.optional(s.boolean),
	os: s.enum(HOST),
	/** `x86_64`, `aarch64`, or Node's name for another. */
	arch: s.string(),
	nix: s.boolean,
	/** Bytes; queued reservations are capped at what remains after running ones, so only running reservations and pending agents can push `headroom` below zero. */
	memory: s.object({ total: s.count, available: s.count, need: s.count, headroom: s.number() }),
	pending: s.whole,
	cpu: s.object({
		budget: s.whole,
		running: s.whole,
		runningCpu: s.whole,
		queued: s.whole,
		queuedCpu: s.whole,
		backlog: s.boolean,
		/** Linux's stall percentages or macOS's load averages per CPU; null where neither exists. */
		pressure: s.nullable(
			s.having(
				"avg10",
				s.object({ avg10: s.count, avg60: s.count, idlePercent: s.optional(s.number({ min: 0, max: 100 })) }),
				s.object({ load1: s.count, load5: s.count }),
			),
		),
	}),
	ready: s.boolean,
	/** What holds an agent back; null when ready. */
	reason: s.nullable(s.enum(["load", "memory", "queue"])),
	/** Absent without a fresh local snapshot. */
	quota: s.optional(providerQuotaMap),
	reviewers: reviewerReadiness,
	...probeLadders.shape,
	/** The ladders `quest review` seats from there, its models.json included. */
	reviews: reviewLadders,
});

export type HostProbe = Infer<typeof hostProbeOutput>;

/** This host, as `## Hosts` constrains it. */
export const localHost = (env: NodeJS.ProcessEnv): HostFacts => ({
	os: nativeOs(),
	arch: process.arch === "x64" ? "x86_64" : process.arch === "arm64" ? "aarch64" : process.arch,
	nix: process.platform !== "win32" && which("nix", env) !== undefined,
});

/** Read this host, reserving nothing. */
export async function hostProbe(env: NodeJS.ProcessEnv): Promise<HostProbe> {
	const reviewers = await cachedReadiness(env);
	const deps = processAdmission(env, () => {});
	const { reviews, writers, starts, advice, draws } = ladders(env);
	return {
		printLease: true,
		...localHost(env),
		...probe(deps, await samplePressure(deps.host)),
		reviewers,
		reviews,
		writers,
		writerStarts: starts,
		advice,
		drawsWriter: draws.writer,
	};
}

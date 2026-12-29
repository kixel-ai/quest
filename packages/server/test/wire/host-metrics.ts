import type { parse } from "../../src/endpoints/host-metrics";
import { bodies, type Canonical, GATE_COMMANDS, iso, MINUTE, NOW, REPOSITORY, SESSION } from "./shared";

type Body = ReturnType<typeof parse>;

type Unsent = "spec" | "rollups" | "cacheScrapes" | "cacheSavings";
type Unemitted =
	| `cacheSavings.kind=${string}`
	| `cacheSavings.tier=${string}`
	| `cacheSavings.units.baselineProvenance=${string}`
	| `cacheSavings.units.outcome=${string}`
	| `cacheScrapes.kind=${string}`
	| `cacheScrapes.source=${string}`;

const command = {
	cpuMs: 1,
	peakMemBytes: 2,
	ioReadBytes: 3,
	ioWriteBytes: 4,
	cpuUserMs: 5,
	cpuSystemMs: 6,
	cpuThrottledMs: 7,
	peakSwapBytes: 8,
	oomKills: 0,
	memHighEvents: 0,
	ioReadOps: 9,
	ioWriteOps: 10,
	psiCpuMs: 11,
	psiMemMs: 12,
	psiIoMs: 13,
};

export const canonical = [
	{
		host: "laptop",
		at: iso(NOW - MINUTE),
		gateRuns: GATE_COMMANDS.map((name) => ({
			kind: "gate",
			context: "agent",
			repository: REPOSITORY,
			command: name,
			recipe: "test",
			task: "test",
			crate: "quest-cli",
			start: iso(NOW - 20 * MINUTE),
			admitted: iso(NOW - 19 * MINUTE),
			end: iso(NOW - 18 * MINUTE),
			waitReason: "load",
			waited: { load: 10000, memory: 20000, queue: 30000 },
			exit: 0,
			cancelled: false,
			...command,
			harness: "claude",
			session: SESSION,
		})),
		admitWaits: [
			{
				kind: "agent-admit",
				start: iso(NOW - 30 * MINUTE),
				end: iso(NOW - 29 * MINUTE),
				waitReason: "memory",
				harness: "codex",
				session: SESSION,
			},
		],
	},
	{
		host: "laptop",
		at: iso(NOW - MINUTE),
		gateRuns: [
			{
				kind: "gate",
				context: "manual",
				repository: null,
				command: "bun",
				recipe: null,
				task: null,
				crate: null,
				start: iso(NOW - 20 * MINUTE),
				admitted: null,
				end: iso(NOW - 18 * MINUTE),
				waitReason: null,
				exit: 1,
				cancelled: true,
				...command,
			},
		],
		admitWaits: [
			{
				kind: "agent-admit",
				start: iso(NOW - 30 * MINUTE),
				end: iso(NOW - 29 * MINUTE),
				waitReason: "queue",
			},
		],
	},
] satisfies Canonical<Body, Unsent>;

const WAIT_REASONS = { load: null, memory: null, queue: null } as const;
const HARNESSES = { agy: null, claude: null, codex: null } as const;

export const payloads = bodies<Body, Unsent, Unemitted>(canonical, {
	"gateRuns.kind": { gate: null },
	"gateRuns.context": { agent: null, ci: null, land: null, manual: null },
	"gateRuns.harness": HARNESSES,
	"gateRuns.waitReason": WAIT_REASONS,
	"admitWaits.kind": { "agent-admit": null },
	"admitWaits.harness": HARNESSES,
	"admitWaits.waitReason": WAIT_REASONS,
});

// Which of the reviewers `quest` ships this host can run.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";

import { SIZES } from "@kixel-ai/quest-core";
import { type Infer, s } from "@kixel-ai/quest-protocol/schema";
import { logDirectory } from "../pr/waits";
import { save } from "../sys/state-io";
import { ReviewerUnavailableError, ReviewLimitError } from "./errors";
import { REVIEW_HARNESSES, type ReviewHarness } from "./harness";
import { codexSandbox } from "./harnesses/codex";
import { model, REVIEWS, type ReviewModel } from "./models";
import { workspace } from "./process";
import { prepare } from "./runner";

/** Every reviewer any level seats, once each, in level order. */
export function reviewerEntries(): ReviewModel[] {
	const entries = new Map<string, ReviewModel>();
	for (const entry of SIZES.flatMap((level) => REVIEWS[level].models)) {
		const key = `${entry.harness} ${entry.model} ${entry.effort}`;
		if (!entries.has(key)) entries.set(key, entry);
	}
	return [...entries.values()];
}

const harness = s.enum(REVIEW_HARNESSES);
const limited = s.object({
	harness,
	state: s.literal("limited"),
	model: s.string(),
	resets: s.nullable(s.string()),
	error: s.string(),
});
const broken = s.object({
	harness,
	state: s.enum(["missing", "logged-out", "unsupported", "unavailable"]),
	error: s.string(),
});

/**
 * Why a harness cannot run: its CLI is `missing`, it is `logged-out` (or its login or gateway credential is refused),
 * this host or install cannot run it as quest runs it (`unsupported`: it cannot be confined, its routing config is one
 * quest cannot carry, or its command line is too long), its model is `limited` until `resets` (ISO 8601 UTC, or
 * null when the CLI named no reset), or it is otherwise `unavailable`, as when its provider cannot be reached.
 */
type Unavailable = Infer<typeof limited> | Infer<typeof broken>;

const readinessShown = s.union(s.object({ harness, state: s.literal("ready") }), limited, broken);

/** Whether a harness can run here, as `quest review --reviewers` reports it. */
export type Readiness = Infer<typeof readinessShown>;

/** What `quest review --reviewers --json` prints. */
export const reviewersOutput = s.object({ reviewers: s.array(model), harnesses: s.array(readinessShown) });

/** `error` as the state a reviewer host reads. */
function unavailable(error: ReviewerUnavailableError): Unavailable {
	const harness = error.harness as ReviewHarness;
	if (error instanceof ReviewLimitError) {
		const resets = error.until === null ? null : new Date(error.until).toISOString().replace(/\.\d{3}Z$/, "Z");
		return { harness, state: "limited", model: error.model, resets, error: error.message };
	}
	const state =
		error.reason === "not installed"
			? "missing"
			: error.reason === "logged out" ||
					error.reason === "login rejected" ||
					error.reason === "gateway without credential"
				? "logged-out"
				: error.reason === "not supported"
					? "unsupported"
					: "unavailable";
	return { harness, state, error: error.message };
}

/** Whether `harness` can run here, prepared as a round prepares it, and for Codex with its sandbox started. */
async function check(harness: ReviewHarness, env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<Readiness> {
	let dir: string | undefined;
	try {
		dir = workspace({}, env, harness);
		await prepare(harness, dir, env, signal);
		// `prepare` starts the sandbox on Windows alone.
		if (harness === "codex" && process.platform !== "win32") await codexSandbox(env, signal);
		return { harness, state: "ready" };
	} catch (error) {
		if (error instanceof ReviewerUnavailableError) return unavailable(error);
		throw error;
	} finally {
		if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
	}
}

/**
 * Whether each reviewing harness can run on this host, with no model call: its CLI is installed, logged in, and
 * confinable, which for Codex means its sandbox starts a command and denies it a write.
 */
export const readiness = (env: NodeJS.ProcessEnv): Promise<Readiness[]> =>
	Promise.all(REVIEW_HARNESSES.map((harness) => check(harness, env)));

/** How long a probe reuses a readiness check, as long as an admitted agent counts: a coordinator probes every round. */
export const READINESS_TTL_MS = 5 * 60_000;

/** How long a probe waits on a CLI's checks, well inside the time a fleet probe gives the host. */
const CHECK_TIMEOUT_MS = 15_000;

/** What decides whether a CLI is found, logged in, and confinable, so an SSH probe never answers for a desktop one. */
const READINESS_ENV = [
	"PATH",
	"HOME",
	"XDG_RUNTIME_DIR",
	"CLAUDE_CONFIG_DIR",
	"CODEX_HOME",
	"SSH_CONNECTION",
	"OPENAI_BASE_URL",
	"ANTHROPIC_BASE_URL",
];

/** Each harness's readiness as `quest gate admit --probe` prints it. */
export type ReviewerReadiness = Partial<Record<ReviewHarness, { state: Readiness["state"]; error?: string }>>;

/**
 * {@link readiness} for a probe, which it never fails or holds up: one check serves this environment for
 * {@link READINESS_TTL_MS}, and a check that fails or stalls reads as `unavailable` and is not kept.
 */
export async function cachedReadiness(
	env: NodeJS.ProcessEnv,
	now = Date.now(),
	checked: typeof check = check,
): Promise<ReviewerReadiness> {
	const directory = logDirectory("readiness", env);
	const key = createHash("sha256")
		// A home directory may be shared between machines. An SSH connection's ports change every time.
		.update(JSON.stringify([hostname(), ...READINESS_ENV.map((n) => (n === "SSH_CONNECTION" ? n in env : env[n]))]))
		.digest("hex")
		.slice(0, 16);
	const path = join(directory, `${key}.json`);
	try {
		const kept = JSON.parse(readFileSync(path, "utf8")) as { checkedAt: number; reviewers: ReviewerReadiness };
		const age = now - kept.checkedAt;
		if (age >= 0 && age < READINESS_TTL_MS) return kept.reviewers;
	} catch {
		// None yet, or cut short.
	}
	const found = await Promise.all(
		REVIEW_HARNESSES.map(async (harness) => {
			const signal = AbortSignal.timeout(CHECK_TIMEOUT_MS);
			try {
				const result = await checked(harness, env, signal);
				const error = result.state === "ready" ? {} : { error: result.error.replace(/\s+/g, " ").trim() };
				return [harness, { state: result.state, ...error }] as const;
			} catch (error) {
				const why = signal.aborted
					? `its checks did not finish within ${CHECK_TIMEOUT_MS / 1000}s`
					: error instanceof Error
						? error.message
						: String(error);
				return [harness, { state: "unavailable", error: why }] as const;
			}
		}),
	);
	const reviewers: ReviewerReadiness = Object.fromEntries(found);
	// A stall or an unreachable provider may be over by the next probe.
	if (found.some(([, { state }]) => state === "unavailable")) return reviewers;
	try {
		mkdirSync(directory, { recursive: true, mode: 0o700 });
		save(path, { checkedAt: now, reviewers });
	} catch {
		// A sandbox that cannot write the user's state checks again next time.
	}
	return reviewers;
}

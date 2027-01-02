// Which of the reviewers `quest` ships this host can run.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, type statSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";

import { type Infer, s } from "@kixel-ai/quest-protocol/schema";
import { logDirectory } from "../pr/waits";
import { directProgram, programEnvironment, which, whyMissing } from "../sys/program";
import { save } from "../sys/state-io";
import { ReviewerUnavailableError, ReviewLimitError } from "./errors";
import { REVIEW_HARNESSES, type ReviewHarness } from "./harness";
import type { Transport } from "./process";
import { prepare } from "./runner";
import { withScratch } from "./scratch";
import {
	clearWindowsSessionReadiness,
	isInteractiveWindowsSession,
	isSshSession,
	probeCodexFingerprint,
	readWindowsSessionReadiness,
	type WindowsSessionContext,
	writeWindowsSessionReadiness,
} from "./windows-readiness";

const harness = s.enum(REVIEW_HARNESSES);
const BROKEN = ["missing", "logged-out", "unsupported", "unavailable"] as const;

/**
 * Why a harness cannot run: its CLI is `missing`, it is `logged-out` (or its login or gateway credential is refused),
 * this host or install cannot run it as quest runs it (`unsupported`: it cannot be confined, its routing config is one
 * quest cannot carry, or its command line is too long), its model is `limited` until `resets` (ISO 8601 UTC, or
 * null when the CLI named no reset), or it is otherwise `unavailable`, as when its provider cannot be reached.
 */
type Unavailable = { harness: ReviewHarness; error: string } & (
	| { state: "limited"; model: string; resets: string | null }
	| { state: "missing" | "logged-out" | "unsupported" | "unavailable" }
);

/** Whether a harness can run here. */
type Readiness = { harness: ReviewHarness; state: "ready" } | Unavailable;

/** `error` as the state a reviewer host reads. */
function unavailable(error: ReviewerUnavailableError): Unavailable {
	const { harness } = error;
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

/**
 * Whether `harness` can run here, prepared as a round prepares it, with no model call: its CLI is installed, logged in,
 * and confinable, which for Codex means its sandbox starts a command and denies it a write.
 */
async function check(
	harness: ReviewHarness,
	env: NodeJS.ProcessEnv,
	options: { signal?: AbortSignal; transport?: Transport; skipCodexSandbox?: boolean } = {},
): Promise<Readiness> {
	try {
		await withScratch(env, (dir) => prepare(harness, dir, env, options), { harness });
		return { harness, state: "ready" };
	} catch (error) {
		if (error instanceof ReviewerUnavailableError) return unavailable(error);
		throw error;
	}
}

/** How long a probe reuses a readiness check, as long as an admitted agent counts: a coordinator probes every round. */
export const READINESS_TTL_MS = 5 * 60_000;

/** How long a probe waits on a CLI's checks, well inside the time a fleet probe gives the host. */
const CHECK_TIMEOUT_MS = 15_000;

/** What decides whether a CLI is found, logged in, and confinable, so an SSH probe never answers for a desktop one. */
const READINESS_ENV = [
	"PATH",
	"HOME",
	"XDG_RUNTIME_DIR",
	"QUEST_REVIEW_DIR",
	"CLAUDE_CONFIG_DIR",
	"CODEX_HOME",
	"SSH_CONNECTION",
	"OPENAI_BASE_URL",
	"ANTHROPIC_BASE_URL",
];

/** Each harness's readiness as `quest admit --probe` prints it. */
export const reviewerReadiness = s.record(
	harness,
	s.object({ state: s.enum(["ready", "limited", ...BROKEN]), error: s.optional(s.string()) }),
);
type ReviewerReadiness = Infer<typeof reviewerReadiness>;

/** What a test, `--publish`, or local fleet probe puts in place of defaults. */
interface ReadinessOptions {
	now?: number;
	checked?: typeof check;
	transport?: Transport;
	/** Bypass the 5-minute readiness cache and probe live. */
	refresh?: boolean;
	/** Publish an interactive Windows session-native readiness record for SSH probes. */
	publish?: boolean;
	/**
	 * Whether a Windows SSH probe may consume the host's published interactive session readiness record for Codex
	 * (default true for remote `quest admit --probe`, false for `fleet.ts` local placement inside this session).
	 */
	sessionReadiness?: boolean;
	/** Warning sink for non-fatal publish diagnostics. */
	warn?: (line: string) => void;
	platform?: NodeJS.Platform;
	host?: string;
	user?: string;
	arch?: string;
	ttlMs?: number;
	sessionId?: number | null;
	resolveExecutable?: (env: NodeJS.ProcessEnv) => string | undefined;
	resolveTarget?: (executable: string, env: NodeJS.ProcessEnv) => string | null;
	stat?: typeof statSync;
}

const NO_WINDOWS_SESSION_READINESS =
	"no fresh interactive Windows session readiness record for this Codex installation; " +
	"run `quest admit --probe --publish` in an interactive Windows desktop session";

/**
 * Evaluate Codex readiness inside a Windows OpenSSH probe using the host's published interactive session-native
 * readiness record, without ever launching `codexSandbox` (MXC) inside OpenSSH. Preserves genuine `missing` and
 * unsupported-shim errors, and runs live route and `codex login status` checks whenever a fresh matching record exists.
 */
async function checkWindowsSshCodex(
	env: NodeJS.ProcessEnv,
	{
		checked,
		transport,
		signal,
		windowsContext,
		resolveExecutable,
		resolveTarget,
		stat,
	}: {
		checked: typeof check;
		transport?: Transport;
		signal: AbortSignal;
		windowsContext: WindowsSessionContext;
		resolveExecutable?: (env: NodeJS.ProcessEnv) => string | undefined;
		resolveTarget?: (executable: string, env: NodeJS.ProcessEnv) => string | null;
		stat?: typeof statSync;
	},
): Promise<Readiness> {
	const platform = windowsContext.platform ?? process.platform;
	const executable = resolveExecutable ? resolveExecutable(env) : which("codex", env);
	if (executable === undefined) {
		return { harness: "codex", state: "missing", error: whyMissing("codex", env, { platform, stat }) };
	}
	if (resolveTarget === undefined && platform === "win32" && /\.(bat|cmd)$/i.test(executable)) {
		try {
			directProgram(executable, [], programEnvironment(env, platform));
		} catch (error) {
			return {
				harness: "codex",
				state: "unsupported",
				error: error instanceof Error ? error.message : String(error),
			};
		}
	}
	const fingerprint = await withScratch(
		env,
		(dir) =>
			probeCodexFingerprint(env, dir, {
				transport,
				signal,
				platform,
				resolveExecutable: () => executable,
				resolveTarget,
				stat,
			}),
		{ harness: "codex" },
	);
	if (fingerprint === null || readWindowsSessionReadiness(env, fingerprint, windowsContext) === null) {
		return { harness: "codex", state: "unsupported", error: NO_WINDOWS_SESSION_READINESS };
	}
	return checked("codex", env, { signal, transport, skipCodexSandbox: true });
}

/**
 * Each harness's {@link check} for a probe, which it never fails or holds up: one check serves this environment for
 * {@link READINESS_TTL_MS}, and a check that fails or stalls reads as `unavailable` and is not kept.
 *
 * On Windows, interactive desktop sessions publish a session-native Codex MXC sandbox readiness record so remote
 * OpenSSH probes verify live binary identity, version, and login status without starting MXC inside OpenSSH.
 */
export async function cachedReadiness(
	env: NodeJS.ProcessEnv,
	{
		now = Date.now(),
		checked = check,
		transport,
		refresh = false,
		publish = false,
		sessionReadiness = true,
		warn,
		platform = process.platform,
		host = hostname(),
		user,
		arch,
		ttlMs,
		sessionId,
		resolveExecutable,
		resolveTarget,
		stat,
	}: ReadinessOptions = {},
): Promise<ReviewerReadiness> {
	const ssh = isSshSession(env, platform);
	const useWindowsSessionReadiness = platform === "win32" && ssh && sessionReadiness;
	const interactiveWindows = isInteractiveWindowsSession(env, platform, sessionId);
	const windowsContext: WindowsSessionContext = { platform, host, user, arch, now, ttlMs, sessionId };
	if (publish) {
		if (platform !== "win32") throw new Error("--publish is only supported in an interactive Windows desktop session");
		if (!interactiveWindows)
			throw new Error(
				"cannot publish Windows session readiness from an SSH or non-interactive session; " +
					"run `quest admit --probe --publish` in an interactive Windows desktop session",
			);
	}
	const directory = logDirectory("readiness", env);
	const keyParts: unknown[] = [
		host,
		...READINESS_ENV.map((n) => (n === "SSH_CONNECTION" ? (platform === "win32" ? ssh : n in env) : env[n])),
	];
	if (platform === "win32" && ssh) keyParts.push(sessionReadiness);
	const key = createHash("sha256").update(JSON.stringify(keyParts)).digest("hex").slice(0, 16);
	const path = join(directory, `${key}.json`);
	const runHarness = async (
		harness: ReviewHarness,
	): Promise<readonly [ReviewHarness, NonNullable<ReviewerReadiness[ReviewHarness]>]> => {
		const signal = AbortSignal.timeout(CHECK_TIMEOUT_MS);
		try {
			const result =
				harness === "codex" && useWindowsSessionReadiness
					? await checkWindowsSshCodex(env, {
							checked,
							transport,
							signal,
							windowsContext,
							resolveExecutable,
							resolveTarget,
							stat,
						})
					: await checked(harness, env, { signal, transport });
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
	};
	if (!refresh && !publish) {
		try {
			const kept = JSON.parse(readFileSync(path, "utf8")) as { checkedAt: number; reviewers: ReviewerReadiness };
			const age = now - kept.checkedAt;
			if (age >= 0 && age < READINESS_TTL_MS) {
				if (!useWindowsSessionReadiness) return kept.reviewers;
				// Always revalidate Windows SSH Codex against live version, binary metadata, session record, and login status.
				const [, liveCodex] = await runHarness("codex");
				return { ...kept.reviewers, codex: liveCodex };
			}
		} catch {
			// None yet, or cut short.
		}
	}
	const found = await Promise.all(REVIEW_HARNESSES.map((harness) => runHarness(harness)));
	const reviewers: ReviewerReadiness = Object.fromEntries(found);
	if (interactiveWindows) {
		const codex = reviewers.codex;
		if (codex?.state === "ready") {
			const signal = AbortSignal.timeout(CHECK_TIMEOUT_MS);
			let fingerprint: Awaited<ReturnType<typeof probeCodexFingerprint>> = null;
			let fingerprintError: unknown;
			try {
				fingerprint = await withScratch(
					env,
					(dir) =>
						probeCodexFingerprint(env, dir, {
							transport,
							signal,
							platform,
							resolveExecutable,
							resolveTarget,
							stat,
						}),
					{ harness: "codex" },
				);
			} catch (error) {
				fingerprintError = error;
			}
			if (fingerprint !== null) {
				try {
					writeWindowsSessionReadiness(env, fingerprint, windowsContext);
				} catch (error) {
					if (publish) throw error;
				}
			} else if (publish) {
				// Live codex checks already passed, so a failed or timed-out fingerprint is transient: warn and keep any
				// existing valid record rather than clearing it.
				const detail =
					fingerprintError !== undefined
						? signal.aborted
							? ` (timed out after ${CHECK_TIMEOUT_MS / 1000}s)`
							: ` (${fingerprintError instanceof Error ? fingerprintError.message : String(fingerprintError)})`
						: "";
				warn?.(`did not publish Windows session readiness: could not fingerprint the installed codex binary${detail}`);
			}
		} else if (publish) {
			// Only an explicit --publish from a verified interactive desktop session clears an existing record, and
			// only when Codex is missing or its MXC sandbox failed (never on transient outages or alternate logged-out profiles).
			if (codex?.state === "unsupported" || codex?.state === "missing") {
				clearWindowsSessionReadiness(env, windowsContext);
			}
			warn?.(
				`did not publish Windows session readiness: codex is ${codex?.state ?? "unavailable"}${codex?.error ? ` (${codex.error})` : ""}`,
			);
		}
	}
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

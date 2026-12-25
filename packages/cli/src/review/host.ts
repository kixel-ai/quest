// Which of the reviewers `quest` ships this host can run.
import { rmSync } from "node:fs";

import { SIZES } from "@kixel-ai/quest-core";
import { ReviewerUnavailableError, ReviewLimitError } from "./errors";
import { REVIEW_HARNESSES, type ReviewHarness } from "./harness";
import { REVIEWS, type ReviewModel } from "./models";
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

/**
 * Why a harness cannot run: its CLI is `missing`, it is `logged-out` (or its login or gateway credential is refused),
 * this host or install cannot run it as quest runs it (`unsupported`: it cannot be confined, its routing config is one
 * quest cannot carry, or its command line is too long), its model is `limited` until `resets` (ISO 8601 UTC, or
 * null when the CLI named no reset), or it is otherwise `unavailable`, as when its provider cannot be reached.
 */
type Unavailable =
	| { harness: ReviewHarness; state: "limited"; model: string; resets: string | null; error: string }
	| { harness: ReviewHarness; state: "missing" | "logged-out" | "unsupported" | "unavailable"; error: string };

/** Whether a harness can run here, as `quest review --reviewers` reports it. */
type Readiness = { harness: ReviewHarness; state: "ready" } | Unavailable;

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

/**
 * Whether each reviewing harness can run on this host, as a round prepares it, with no model call: its CLI is
 * installed, logged in, and confinable, which for Codex on native Windows means its sandbox starts a command.
 */
export async function readiness(env: NodeJS.ProcessEnv): Promise<Readiness[]> {
	return Promise.all(
		REVIEW_HARNESSES.map(async (harness): Promise<Readiness> => {
			let dir: string | undefined;
			try {
				dir = workspace({}, env, harness);
				await prepare(harness, dir, env);
				return { harness, state: "ready" };
			} catch (error) {
				if (error instanceof ReviewerUnavailableError) return unavailable(error);
				throw error;
			} finally {
				if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
			}
		}),
	);
}

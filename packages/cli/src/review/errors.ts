// Why a reviewer, or a whole run, gave no verdict, and the models a run passed over.

import type { PassedReason, Size } from "@kixel-ai/quest-core";
import type { Answer } from "./ask";
import type { HarnessName } from "./harness";
import type { Model } from "./models";
import { flat } from "./types";

/** A mistake in the arguments, checkout, or environment, reported as a usage error. */
export class ReviewInputError extends Error {}

/** A short diagnostic safe to share even when the full error quotes private output. */
export class ReviewFailure extends Error {
	constructor(
		readonly summary: string,
		message = summary,
	) {
		super(message);
	}
}

/** A reviewer process ended without a usable result and may be retried once on the same seat. */
export class TransientReviewFailure extends ReviewFailure {}

/** A policy refusal ends the run, including a question that normally tries another provider. */
export class ProviderRefusal extends ReviewFailure {}

/** No model could answer a question, with the turns that replied unusably, which the caller may still count. */
export class UnansweredError extends ReviewInputError {
	constructor(
		message: string,
		readonly spent: Answer<unknown, Model>["spent"],
	) {
		super(message);
	}
}

/**
 * A model cannot run, as its CLI or provider reported before it saved any finding: the CLI is not installed or
 * logged out, which rules out every model of `harness`, or one model hit its usage limit or declined the review.
 * `reason` is the short form the review record names it by.
 */
export class ReviewerUnavailableError extends Error {
	constructor(
		readonly harness: HarnessName,
		readonly reason: string,
		message: string,
	) {
		super(message);
	}
}

/** Only the model that explicitly declined is out for this run. */
export class ReviewDeclinedError extends ReviewerUnavailableError {
	constructor(
		harness: HarnessName,
		message: string,
		readonly detail: string,
	) {
		super(harness, "reviewed=false", message);
	}
}

/** A reviewer's login status check ran past {@link STATUS_TIMEOUT_MS}, so its CLI counts as unavailable. */
export class StatusTimeoutError extends ReviewerUnavailableError {
	constructor(harness: HarnessName, status: string[], ms: number) {
		super(harness, "unavailable", `\`${status.join(" ")}\` did not finish within ${ms / 1000}s`);
	}
}

/** No model could run to answer a question, an outage, with the turns that failed partway, which the caller may still count. */
export class UnrunError extends ReviewerUnavailableError {
	constructor(
		first: ReviewerUnavailableError,
		message: string,
		readonly spent: Answer<unknown, Model>["spent"],
	) {
		super(first.harness, first.reason, message);
	}
}

/**
 * Why a model cannot run for now: the account's usage limit or key balance, a provider rate limit such as a shared
 * org's TPM, the provider out of capacity for the model, or a 429 a gateway's CLI gave up retrying, which may be
 * either the pool's usage limit or a throttle.
 */
export type LimitKind = "usage" | "rate" | "capacity" | "retried";

/**
 * The reviewer could not run `model` for a {@link LimitKind} reason until `until` (epoch milliseconds), if the CLI
 * named it. `retry` is when a transient rate limit, as a shared org's TPM the CLI did not already retry or Antigravity's
 * throttle, lets the same turn run again; null for any other limit.
 */
export class ReviewLimitError extends ReviewerUnavailableError {
	constructor(
		harness: HarnessName,
		readonly until: number | null,
		readonly model: string,
		readonly retry: number | null = null,
		readonly kind: LimitKind = "usage",
	) {
		const resets = until === null ? "unknown" : new Date(until).toISOString().replace(/\.\d{3}Z$/, "Z");
		const [reason, message] = {
			usage: [`usage limit, resets ${resets}`, `${harness} hit its usage limit; resets ${resets}`],
			rate: [`rate limit, resets ${resets}`, `${harness} hit a rate limit; resets ${resets}`],
			capacity: ["at capacity", `${harness} reported ${model} at capacity`],
			retried: [
				`retried 429, resets ${resets}`,
				`${harness} gave up retrying a 429, a usage limit or throttle; resets ${resets}`,
			],
		}[kind];
		super(harness, reason, message);
	}
}

/**
 * Why a record says a model was passed over: its CLI is missing, logged out, or at its usage limit; null for any other
 * reason, as a CLI this host cannot run sandboxed, which no record names.
 */
export function passedReason(error: ReviewerUnavailableError | undefined): PassedReason | null {
	if (error instanceof ReviewLimitError) return "limited";
	if (error === undefined) return null;
	if (error.reason === "not installed") return "missing";
	if (error.reason === "logged out" || error.reason === "login rejected") return "logged-out";
	return null;
}

/** A reviewer the size ranks that a run passed over, since it could not run, and why. */
export interface Skip extends Model {
	reason: string;
	/** The status timeout, a question failure summary or the declining reviewer’s rationale. */
	detail?: string;
}

/** A skipped model as `quest review` and `quest advise` print it, after `skipped `. */
export const skipLine = (skip: Skip) =>
	`${skip.harness} ${skip.model} ${skip.effort} ${skip.reason}${skip.detail === undefined ? "" : ` (${skip.detail})`}`;

/** A skip for `error`, keeping diagnostics local to the run. */
export const skipFor = (entry: Model, error: ReviewerUnavailableError): Skip => ({
	...entry,
	reason: error.reason,
	...(error instanceof StatusTimeoutError && { detail: error.message }),
	...(error instanceof ReviewDeclinedError && error.detail && { detail: error.detail }),
});

/** Too few of a level's eligible reviewers could run to fill its seats, each out for the reason `skipped` names. */
export class ReviewOutageError extends Error {
	constructor(
		level: Size,
		readonly skipped: Skip[],
		messages: string[],
	) {
		// Models out for the same reason, as every model of a logged-out CLI, share it.
		const why = [...new Set(messages)].map((message) => {
			const models = skipped.filter((_, i) => messages[i] === message).map((s) => `${s.model} ${s.effort}`);
			return `${models.join(" and ")} (${message})`;
		});
		super(`too few level ${level} reviewers could run: ${why.join(", ")}`);
	}
}

/** How long a reviewer's login status check may run before its CLI counts as unavailable. */
export const STATUS_TIMEOUT_MS = 60_000;

/** The most of a reviewer's own rationale an error quotes, since it is model output of any length. */
const UNREVIEWED_RATIONALE = 500;

/**
 * A reply saying its reviewer did not review the head, which no repair turn may turn into a verdict. It quotes the
 * reply's rationale, flattened and cut to {@link UNREVIEWED_RATIONALE} characters, since that usually names the cause.
 */
export class UnreviewedError extends Error {
	readonly rationale: string;

	constructor(
		readonly reason: "reviewed=false" | "missing reviewed" | "invalid reviewed" | "score=0 with no findings",
		rationale: unknown,
	) {
		const said = typeof rationale === "string" ? flat(rationale) : "";
		const quoted = said.length > UNREVIEWED_RATIONALE ? `${said.slice(0, UNREVIEWED_RATIONALE - 1).trimEnd()}…` : said;
		super(`no completed verdict (${reason})${quoted ? `: ${quoted}` : ""}`);
		this.rationale = quoted;
	}
}

/** No advisor could answer a run that needs one: an outage. */
export class TiebreakOutageError extends Error {}

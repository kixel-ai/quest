// Why a reviewer, or a whole run, gave no verdict, and the models a run passed over.

import type { Size } from "@kixel-ai/quest-core/doc";
import { Refusal } from "@kixel-ai/quest-core/forge";
import type { PassedReason } from "@kixel-ai/quest-core/record";
import { type Infer, s } from "@kixel-ai/quest-protocol/schema";
import type { ReviewHarness } from "./harness";
import { type Model, model } from "./models";
import { flat } from "./types";

/** A mistake another command line fixes, reported as a usage error. */
export class ReviewInputError extends Error {}

/** A checkout, PR, or host no command line makes reviewable as it stands, such as one with uncommitted changes. */
export class ReviewRefusal extends Refusal {}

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

/** A policy refusal ends the run rather than passing the seat to another provider. */
export class ProviderRefusal extends ReviewFailure {}

/**
 * A model cannot run, as its CLI or provider reported before it saved any finding: the CLI is not installed or
 * logged out, which rules out every model of `harness`, or one model hit its usage limit or declined the review.
 * `reason` is the short form the review record names it by.
 */
export class ReviewerUnavailableError extends Error {
	constructor(
		readonly harness: ReviewHarness,
		readonly reason: string,
		message: string,
	) {
		super(message);
	}
}

/** Only this model is out for the run, leaving its harness's others. */
export abstract class ModelUnavailableError extends ReviewerUnavailableError {}

/** The model explicitly declined the review. */
export class ReviewDeclinedError extends ModelUnavailableError {
	constructor(
		harness: ReviewHarness,
		message: string,
		readonly detail: string,
	) {
		super(harness, "reviewed=false", message);
	}
}

/**
 * An HTTP 403 that names no content policy, as from a proxy, a gateway, or an account without the model, so another model
 * may still run. `detail` is the sanitized response.
 */
export class ModelForbiddenError extends ModelUnavailableError {
	constructor(
		harness: ReviewHarness,
		model: string,
		readonly detail: string,
	) {
		super(harness, "forbidden (403)", `${harness} was refused ${model} with HTTP 403${detail ? `: ${detail}` : ""}`);
	}
}

/** A reviewer's login status check ran past {@link STATUS_TIMEOUT_MS}, so its CLI counts as unavailable. */
export class StatusTimeoutError extends ReviewerUnavailableError {
	constructor(harness: ReviewHarness, status: string[], ms: number) {
		super(harness, "unavailable", `\`${status.join(" ")}\` did not finish within ${ms / 1000}s`);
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
 * named it. `retry` is when a transient rate limit, as a shared org's TPM the CLI did not already retry,
 * lets the same turn run again; null for any other limit.
 */
export class ReviewLimitError extends ModelUnavailableError {
	constructor(
		harness: ReviewHarness,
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

export const skip = s.object({
	...model.shape,
	reason: s.string(),
	/** The status timeout, the declining reviewer’s rationale, or the sanitized 403. */
	detail: s.optional(s.string()),
});

/** A reviewer the size ranks that a run passed over, since it could not run, and why. */
export type Skip = Infer<typeof skip>;

/** A skipped model as `quest review` prints it, after `skipped `. */
export const skipLine = (skip: Skip) =>
	`${skip.harness} ${skip.model} ${skip.effort} ${skip.reason}${skip.detail === undefined ? "" : ` (${skip.detail})`}`;

/** A skip for `error`, keeping diagnostics local to the run. */
export const skipFor = (entry: Model, error: ReviewerUnavailableError): Skip => ({
	...entry,
	reason: error.reason,
	...(error instanceof StatusTimeoutError && { detail: error.message }),
	...((error instanceof ReviewDeclinedError || error instanceof ModelForbiddenError) &&
		error.detail && { detail: error.detail }),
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
		readonly reason: "reviewed=false" | "missing reviewed" | "invalid reviewed" | "score=0 with no findings above low",
		rationale: unknown,
	) {
		const said = typeof rationale === "string" ? flat(rationale) : "";
		const quoted = said.length > UNREVIEWED_RATIONALE ? `${said.slice(0, UNREVIEWED_RATIONALE - 1).trimEnd()}…` : said;
		super(`no completed verdict (${reason})${quoted ? `: ${quoted}` : ""}`);
		this.rationale = quoted;
	}
}

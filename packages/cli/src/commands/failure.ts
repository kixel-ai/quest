// What a failed command reports: its exit code, and with `--json` the one-line object on stderr that `quest schema
// error` describes.

import { InputError, Refusal } from "@kixel-ai/quest-core/forge";
import {
	ChangedWhileReading,
	type CredentialSource,
	GitHubGraphQLError,
	GitHubHttpError,
	GitHubOutage,
	GitHubRateLimitError,
} from "@kixel-ai/quest-github/client";
import { type Infer, s } from "@kixel-ai/quest-protocol/schema";
import { CommanderError } from "commander";
import { CredentialError } from "../pr/github";
import { WaitTimeout } from "../pr/wait";
import { ProviderRefusal, ReviewerUnavailableError, ReviewInputError, ReviewOutageError } from "../review/errors";
import { GitError, unreachable } from "../sys/git";

/** A failure the user caused rather than the command, reported as a usage error. */
export class UsageError extends Error {}

/** `quest check` rejects the tree a command reads. */
export class InvalidTree extends Error {
	constructor(
		/** Each finding, as `quest check` prints it. */
		readonly findings: readonly string[],
	) {
		super(`quest check rejects the quest tree:\n${findings.join("\n")}`);
	}
}

/** What a failed `--json` command prints on stderr, as its last line. */
export const errorOutput = s.object({
	error: s.object({
		/** A stable name for the failure, such as `rate_limited`. */
		code: s.string(),
		category: s.enum(["usage", "refusal", "domain_finding", "auth", "outage", "timeout", "failure"]),
		/** Whether the same command may succeed later with nothing changed. */
		retryable: s.boolean,
		message: s.string(),
		/** How long GitHub says to wait. */
		retryAfterSeconds: s.optional(s.number()),
		/** Where the credential GitHub refused came from. */
		credentialSource: s.optional(s.string()),
		/** What the command did or printed before it failed. */
		partialState: s.optional(s.string()),
		/** What to do about it. */
		recovery: s.optional(s.string()),
	}),
});

type Failure = Infer<typeof errorOutput>["error"];

const REPORTED = { retryable: false } as const;

/** What a GitHub or git error says went wrong, or null for any other. */
function upstreamFailure(error: unknown): Omit<Failure, "message"> | null {
	if (error instanceof CredentialError)
		return { ...REPORTED, code: "no_credential", category: "auth", recovery: "Set GH_TOKEN or run gh auth login." };
	if (error instanceof GitHubRateLimitError)
		return {
			code: "rate_limited",
			category: "outage",
			retryable: true,
			retryAfterSeconds: error.retryAfterSeconds,
			recovery: "Run the command again after retryAfterSeconds.",
		};
	if (error instanceof GitHubOutage || (error instanceof GitHubGraphQLError && error.outage))
		return { code: "github_unavailable", category: "outage", retryable: true, recovery: "Run the command again." };
	if (error instanceof ChangedWhileReading)
		return {
			code: "changed_while_reading",
			category: "failure",
			retryable: true,
			recovery: "Run the command again.",
		};
	if (error instanceof GitHubHttpError) return refused(error.status, error.source);
	if (error instanceof GitHubGraphQLError) {
		if (error.types.some((type) => type === "FORBIDDEN" || type === "INSUFFICIENT_SCOPES"))
			return refused(403, error.source);
		return refused(error.types.includes("NOT_FOUND") ? 404 : 400, error.source);
	}
	if (error instanceof GitError && unreachable(error))
		return { code: "git_unreachable", category: "outage", retryable: true, recovery: "Run the command again." };
	if (error instanceof GitError) return { ...REPORTED, code: "git_failed", category: "failure" };
	return null;
}

/** GitHub's refusal with a 4xx, naming the credential only where it may be at fault. */
function refused(status: number, source: CredentialSource | undefined): Omit<Failure, "message"> {
	const credential = source === undefined ? {} : { credentialSource: source };
	if (status === 401 || status === 403)
		return {
			...REPORTED,
			...credential,
			code: status === 401 ? "github_unauthorized" : "github_forbidden",
			category: "auth",
			recovery: "Use a credential with access to the repository.",
		};
	if (status === 404)
		return {
			...REPORTED,
			...credential,
			code: "github_not_found",
			category: "failure",
			recovery: "Check the repository and number, and that the credential can read them.",
		};
	return { ...REPORTED, code: "github_refused", category: "failure" };
}

/** The exit code `error` leaves, and how a `--json` command describes it. */
export function describeFailure(error: unknown): { exit: 1 | 2 | 3; failure: Failure } {
	const message = error instanceof Error ? error.message : String(error);
	if (
		error instanceof UsageError ||
		error instanceof InputError ||
		error instanceof ReviewInputError ||
		error instanceof CommanderError
	)
		return {
			exit: 2,
			failure: {
				...REPORTED,
				code: "invalid_arguments",
				category: "usage",
				message: message.replace(/^error: /, ""),
			},
		};
	if (error instanceof Refusal || error instanceof ProviderRefusal)
		return { exit: 3, failure: { ...REPORTED, code: "refused", category: "refusal", message } };
	if (error instanceof WaitTimeout)
		return { exit: 3, failure: { code: "timed_out", category: "timeout", retryable: true, message } };
	if (error instanceof ReviewerUnavailableError || error instanceof ReviewOutageError)
		return { exit: 3, failure: { code: "reviewers_unavailable", category: "outage", retryable: true, message } };
	if (error instanceof InvalidTree)
		return {
			exit: 1,
			failure: {
				...REPORTED,
				code: "invalid_quest_tree",
				category: "domain_finding",
				message,
				recovery: "Fix what quest check reports on the tree the command read.",
			},
		};
	// An error that adds context, such as which PR failed, keeps what went wrong as its cause.
	for (let cause = error; cause instanceof Error; cause = cause.cause) {
		const known = upstreamFailure(cause);
		if (known !== null) return { exit: 1, failure: { ...known, message } };
	}
	return { exit: 1, failure: { ...REPORTED, code: "failed", category: "failure", message } };
}

/** `error` as plain output words it, a line per finding. */
export function failureLines(error: unknown): string[] {
	if (error instanceof InvalidTree) return error.findings.map((finding) => `quest: ${finding}`);
	const message = error instanceof Error ? error.message : String(error);
	const prefix =
		error instanceof UsageError ||
		error instanceof ReviewInputError ||
		error instanceof ReviewerUnavailableError ||
		error instanceof ReviewOutageError
			? "error"
			: "quest";
	return [`${prefix}: ${message}`];
}

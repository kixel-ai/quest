// Why a finished Actions job ended short of passing, from its conclusion and its check run's annotation messages.

/**
 * Annotations GitHub leaves on a job whose runner was stopped or lost under it: SIGTERM (143) or SIGHUP (129). Each is
 * matched only as the runner's own whole message opens, so a test's message quoting one is no kill.
 */
const KILLED = [
	/^Process completed with exit code (143|129)\.$/,
	/^The runner has received a shutdown signal\./,
	/^The (self-hosted|hosted) runner: .+ lost communication with the server\./,
];

/** The annotation GitHub leaves on a job it cancelled for running past its `timeout-minutes`. */
const TIMED_OUT = /exceeded the maximum execution time/;

/** Whether a finished job's conclusion says it ended short of passing. */
export function unfinished(conclusion: string | null): boolean {
	return conclusion !== null && !["success", "skipped", "neutral"].includes(conclusion);
}

/**
 * Whether a finished job failed on its own: one that failed or timed out, not one whose runner was killed under it,
 * nor one cancelled for any reason but its timeout, as by `fail-fast` or a cancelled run.
 */
export function failedOnItsOwn(conclusion: string | null, messages: string[]): boolean {
	if (!unfinished(conclusion)) return false;
	if (messages.some((m) => KILLED.some((killed) => killed.test(m)))) return false;
	// GitHub concludes a job it stopped at its timeout as cancelled, telling it apart only by this annotation.
	if (conclusion === "cancelled") return messages.some((m) => TIMED_OUT.test(m));
	return true;
}

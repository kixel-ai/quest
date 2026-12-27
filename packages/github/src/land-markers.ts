// The markers `quest land` leaves on GitHub, which `quest pr status` reads back.

/** The check a gated base requires. Nothing reports it on a PR head, so GitHub's auto-merge only waits. */
export const LAND_CHECK = "quest land";

/** The auto-merge commit body trailer that pins the head `quest pr land` approved. */
const PIN = "Quest-Land-Head";

/** The auto-merge commit body that queues `sha`. */
export function pin(sha: string): string {
	return `${PIN}: ${sha}`;
}

/** The head an auto-merge commit body pins, if any. */
export function pinned(body: string): string | null {
	return new RegExp(`^${PIN}: ([0-9a-f]{40})$`, "m").exec(body)?.[1] ?? null;
}

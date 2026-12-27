// The markers `quest land` leaves on GitHub, which `quest pr status` reads back.

/** The check a gated base requires. Nothing reports it on a PR head, so GitHub's auto-merge only waits. */
export const LAND_CHECK = "quest land";

/** The auto-merge commit body trailer that pins the head `quest pr land` approved. */
const PIN = "Quest-Land-Head";

/** The marker a person's `quest pr land` adds beside the head pin. */
export const MANUAL_PICK = "<!-- quest land: manual-pick -->";

/** The auto-merge commit body that queues `sha`. */
export function pin(sha: string, manualPick = false): string {
	return `${PIN}: ${sha}${manualPick ? `\n${MANUAL_PICK}` : ""}`;
}

/** The head an auto-merge commit body pins, if any. */
export function pinned(body: string): string | null {
	return new RegExp(`^${PIN}: ([0-9a-f]{40})$`, "m").exec(body)?.[1] ?? null;
}

/** Whether a pinned auto-merge request carries the durable manual-pick marker. */
export function manualPicked(body: string): boolean {
	return body.split("\n").some((line) => line.trim() === MANUAL_PICK);
}

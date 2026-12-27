// A hold is a label plus the event that most recently added it. Callers load
// labels and ordered events from their tracker and apply the resulting rule.
export const HOLD_PREFIX = "quest:";
/** The label a local session adds while its agent works on a PR. */
export const ACTIVE_LABEL = `${HOLD_PREFIX}active`;
/** The label `quest pr ready` adds before it drops a `## Waiting` section, so only a person's pick lands the PR. No hold. */
export const AWAITING_PICK_LABEL = `${HOLD_PREFIX}awaiting-pick`;

/** The comment a session claims a hold with, so that of two adding its label at once, only the earlier claim owns it. */
export function holdClaim(nonce: string): string {
	return `<!-- quest:hold ${nonce} -->\nA quest session is working on this pull request. It deletes this comment when it stops.`;
}

/** The nonce of the hold claim `body` is, or null for any other comment. */
export function holdClaimNonce(body: unknown): string | null {
	return (typeof body === "string" && /^<!-- quest:hold (\S+) -->/.exec(body)?.[1]) || null;
}

interface HoldEvent {
	id: string;
	/** The label added, or null for another timeline event, such as a landing starting. */
	label: string | null;
}
interface HoldSnapshot {
	labels: readonly string[];
	/** Oldest first. */
	events: readonly HoldEvent[];
}

/** One hold on a PR, as {@link HoldEnds} looks up the session behind it. */
export interface HeldPull {
	repositoryId: number;
	number: number;
	/** The label's timeline event ID, or the claim commit's SHA for a starter hold. */
	key: string;
	/** The account the forge says took it: who added the label, or who opened the starter's draft. */
	login: string | null;
}

/** The session that last held a PR, once its own host found its process gone. */
export interface EndedHold {
	harness: string;
	session: string;
	host: string;
	/** When its host found it gone. */
	at: string;
}

/** Whether a hold's session is proven ended, or why that is unknown. Unknown never means alive. */
export type HoldEnd = { ended: EndedHold } | { unknown: string; session?: string };

/** Look up whether the session behind each hold has ended, in order. A failed lookup is an unknown, never an error. */
export type HoldEnds = (holds: HeldPull[]) => Promise<HoldEnd[]>;

export function isHoldLabel(label: string): boolean {
	return label === ACTIVE_LABEL;
}

/** Preserve a caller's extra event fields, such as its timestamp. */
export function latestHold<T extends HoldEvent>(events: readonly T[], label: string): T | undefined {
	for (let index = events.length - 1; index >= 0; index--) if (events[index].label === label) return events[index];
	return undefined;
}

/** A present label is owned only by its most recent addition. */
export function heldToken(snapshot: HoldSnapshot, label: string): string | undefined {
	return snapshot.labels.includes(label) ? latestHold(snapshot.events, label)?.id : undefined;
}

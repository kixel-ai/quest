/** A GitHub PR's number or a PR identity issued by Kixel Quest. */
export type PullIdentity = number | `k${number}`;

/** Whether a value is a PR identity in the wire format. */
export function isPullIdentity(value: unknown): value is PullIdentity {
	return typeof value === "number"
		? Number.isSafeInteger(value) && value > 0
		: typeof value === "string" && /^k[1-9]\d*$/.test(value);
}

/** Read a PR identity from a URL, command argument, or link label. */
export function pullIdentityFromText(text: string): PullIdentity | null {
	const identity = /^[1-9]\d*$/.test(text) ? Number(text) : text;
	return isPullIdentity(identity) ? identity : null;
}

/** Order GitHub PR numbers before hosted PR identities, in counter order within each forge. */
export function comparePullIdentities(a: PullIdentity, b: PullIdentity): number {
	if (typeof a === "number") return typeof b === "number" ? a - b : -1;
	if (typeof b === "number") return 1;
	return a.length - b.length || (a < b ? -1 : a > b ? 1 : 0);
}

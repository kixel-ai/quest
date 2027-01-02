// The refs that keep each PR head this clone reviewed from Git's garbage collection, since an amended head may be
// unreachable by the time another round needs its incremental diff.

import { GitError, git } from "../sys/git";
import { expire, expiryPlan } from "./expiry";
import { type PostedOn, type PullState, pullKey, type ReviewDependencies } from "./types";

const PINS = "refs/quest/reviewed/";

/** The PR's name as one ref component, which holds no `..` and neither starts with `.` nor ends with `.lock`. */
const component = ({ repository, number }: PostedOn) =>
	`${repository.replace("/", "+").replaceAll(".", "%2E")}+${number}`;

/** The ref that pins `head` of `pull`. */
export const pinOf = (pull: PostedOn, head: string) => `${PINS}${component(pull)}/${head}`;

/** A SHA-only pin needs an unambiguous owner in an expiring legacy log. */
function pinned(ref: string, owners: Map<string, PostedOn | null>) {
	const sha = /^refs\/quest\/reviewed\/([0-9a-f]{40}(?:[0-9a-f]{24})?)$/.exec(ref)?.[1];
	if (sha) {
		const pull = owners.get(sha);
		return pull ? { ref, pull, head: sha, legacy: true } : null;
	}
	const [, owner, repo, number, head] =
		/^refs\/quest\/reviewed\/([^+/]+)\+([^+/]+)\+(\d+)\/([0-9a-f]+)$/.exec(ref) ?? [];
	if (head === undefined) return null;
	const pull = { repository: `${owner}/${repo!.replaceAll("%2E", ".")}`, number: Number(number) };
	return { ref, pull, head, legacy: false };
}

/** Delete only the expected value. Another cleanup can already have removed it, or a review advanced it. */
function drop(root: string, ref: string, head: string) {
	try {
		git(root, ["update-ref", "-d", ref, head], { hooks: false });
	} catch (error) {
		if (!(error instanceof GitError) || git(root, ["for-each-ref", "--format=%(objectname)", ref]) === head)
			throw error;
	}
}

/** Ask once per PR about both its log and any pins that could become unneeded in this pass. */
export async function prunePins(
	root: string,
	common: string,
	pullStates: NonNullable<ReviewDependencies["pullStates"]>,
): Promise<void> {
	// A concurrent review saves its log before writing its final pin. Never prune a pin newer than the scan.
	const refs = git(root, ["for-each-ref", "--format=%(refname)", PINS]).split("\n");
	const pins = (owners: Map<string, PostedOn | null>) => refs.flatMap((ref) => pinned(ref, owners) ?? []);
	const { remove, heads, owners } = expiryPlan(root, common);
	const pulls = new Map<string, PostedOn>();
	for (const { pull } of remove.values()) if (pull) pulls.set(pullKey(pull), pull);
	for (const { pull, head } of pins(owners)) if (!heads.has(head)) pulls.set(pullKey(pull), pull);
	if (!remove.size && !pulls.size) return;
	const states = pulls.size ? await pullStates([...pulls.values()]) : new Map<string, PullState>();
	// On a partial read keep every file. Other repositories can still shed their independently unused pins.
	const kept = [...pulls.keys()].every((key) => states.has(key))
		? expire(root, common, remove, states)
		: expiryPlan(root, common, () => false);
	for (const { ref, pull, head, legacy } of pins(kept.owners)) {
		const state = states.get(pullKey(pull));
		if (kept.heads.has(head) || (state !== "MERGED" && (legacy || state !== "CLOSED"))) continue;
		drop(root, ref, head);
		// The number alone names the other ref, which may be another repository's PR or a head pinned since.
		const latest = `refs/quest/pr/${pull.number}`;
		if (git(root, ["for-each-ref", "--format=%(objectname)", latest]) === head) drop(root, latest, head);
	}
}

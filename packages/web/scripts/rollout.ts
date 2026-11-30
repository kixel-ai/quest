// The decisions of scripts/deploy.ts, apart from its calls to git, Cloudflare, and wrangler so a test can run them.
//
// A deploy moves the Worker to its new version at once, but each Durable Object only as it restarts, so for a while
// objects run versions older than the one answering. scripts/skew.ts says whether two commits can run side by side; this
// decides which versions may still hold objects, and how to reach a commit that skews with one of them.

/** A Worker version: `tag` is the commit `wrangler deploy --tag` named, and `trigger` what made it, as Cloudflare says. */
export type Version = { id: string; number: number; tag: string | undefined; trigger: string };

/** What Cloudflare served from `at` (ms since the epoch) until the next deployment. */
export type Deployment = { at: number; versions: string[] };

/** Deployments one request lists, newest first; a Worker with more has older ones the list does not show. */
export const LISTED = 100;

/**
 * The versions that may still hold Durable Objects at `now`: the ones serving, each one that stopped serving less than
 * `hold` ms ago, since an object idle on it shows no invocations yet may wake later, and each one with an invocation
 * in `active`. A version leaves only once it is both quiet and `hold` past its successor. `deployments` is newest first.
 */
export function live(deployments: Deployment[], active: Set<string>, now: number, hold: number): Set<string> {
	const [current] = deployments;
	if (!current) throw new Error("the Worker has no deployment");
	const oldest = deployments[deployments.length - 1] as Deployment;
	if (deployments.length >= LISTED && now - oldest.at < hold) {
		throw new Error(
			`${LISTED} deployments within the last ${hold / 60_000} minutes: older ones may still hold objects`,
		);
	}
	const set = new Set([...current.versions, ...active]);
	for (let i = 1; i < deployments.length; i++) {
		// Deployment i stopped serving when the one before it began.
		if (now - (deployments[i - 1] as Deployment).at < hold) {
			for (const id of (deployments[i] as Deployment).versions) set.add(id);
		}
	}
	return set;
}

/**
 * The commit tag of `id`: its own, else that of the nearest earlier version when it only changed a secret, which copies
 * the version before it. null when its commit is unknown: an upload from before tagging, or one without a tag since.
 */
export function commit(versions: Version[], id: string): string | null {
	let found: string | null = null;
	for (const version of [...versions].sort((a, b) => a.number - b.number)) {
		if (version.tag) found = version.tag;
		else if (version.trigger !== "secret") found = null;
		if (version.id === id) return found;
	}
	throw new Error(`version ${id} is not in the Worker's version list`);
}

/**
 * Whether `versions`, the newest of the Worker's, settle what {@link commit} gives each of `ids` and whether tagging
 * ever began, as the whole list would: each id is among them, as is the version whose tag it takes or whose upload
 * without one makes its commit unknown, and some version has a tag. Cloudflare lists versions newest first.
 */
export function settled(versions: Version[], ids: Iterable<string>): boolean {
	const newest = [...versions].sort((a, b) => b.number - a.number);
	if (!newest.some((version) => version.tag)) return false;
	for (const id of ids) {
		const at = newest.findIndex((version) => version.id === id);
		if (at < 0 || !newest.slice(at).some((version) => version.tag || version.trigger !== "secret")) return false;
	}
	return true;
}

/** The largest index below the last of `chain`, which skews, that does not skew; `chain[0]` is taken not to. */
export async function lastGood(chain: string[], skews: (commit: string) => Promise<boolean>): Promise<number> {
	let good = 0;
	let bad = chain.length - 1;
	while (bad - good > 1) {
		const mid = Math.floor((good + bad) / 2);
		if (await skews(chain[mid] as string)) bad = mid;
		else good = mid;
	}
	return good;
}

/** What to do next: deploy `deploy` if given, then wait until none of `wait` are live. */
export type Step = { deploy: string | undefined; wait: string[] };

/**
 * The next step toward deploying `target` while versions of the `live` commits may hold objects. `after` is the commits
 * from the one production serves, `current`, up to `target`, oldest first, or null when a live commit is not behind
 * `current`, as after a rollback.
 * When `target` skews with a live commit, it deploys the last commit before the first that does, and waits for the
 * commits that first one skews with to leave.
 */
export async function next(
	trees: { live: string[]; current: string; target: string; after: string[] | null },
	skews: (old: string, now: string) => Promise<boolean>,
): Promise<Step> {
	const { live: commits, current, target, after } = trees;
	const blocking = async (c: string) => {
		const found: string[] = [];
		for (const l of commits) if (l !== c && (await skews(l, c))) found.push(l);
		return found;
	};
	const bad = await blocking(target);
	// Nothing lies between production and target to deploy first.
	if (bad.length === 0 || after?.length === 0) return { deploy: target, wait: [] };
	if (!after)
		throw new Error(
			`${target} skews with ${bad.join(", ")}, and production was rolled back to ${current}, behind a live version`,
		);
	const chain = [current, ...after];
	const at = await lastGood(chain, async (c) => (await blocking(c)).length > 0);
	const blockers = await blocking(chain[at + 1] as string);
	if (at > 0) return { deploy: chain[at], wait: blockers };
	// Not even the commit after current may deploy over what is live: an older version leaves, but current itself will not.
	if (blockers.includes(current)) {
		throw new Error(`${chain[1]} skews with ${current}, which production serves: a change that skews on its own`);
	}
	return { deploy: undefined, wait: blockers };
}

// `quest review --carry`: a writer carries a passing review to a head whose edits since are too trivial to review again,
// running no reviewer. The checks here read the checkout; recordCarry checks the forge and records it.
import { protectedHits } from "@kixel-ai/quest-core/core";
import type { ClaimDependencies } from "./claims";
import type { ForgeDependencies } from "./forge";
import { git } from "./git";
import { ReviewInputError, fetchBase, parseBase, sessionBranch } from "./review";
import { type CarryRecord, recordCarry } from "./review-record";

/** What `quest review --carry` takes. */
export interface CarryOptions {
	root: string;
	/** The base as `<remote>/<branch>`, else origin's default branch. */
	base?: string;
	branch?: string;
	/** The reviewed commit whose pass carries, an ancestor of `HEAD`. */
	from: string;
	/** Why the edits since are too trivial to review again. */
	reason: string;
}

/** A carry as the checkout named it and the PR recorded it. */
export interface Carried extends CarryRecord {
	from: string;
	head: string;
}

/**
 * Carry the review of `options.from` to the checkout's committed `HEAD`, refusing a dirty checkout, a commit `HEAD` does
 * not descend from, a head the land gate does not hold since it changes no protected path, edits since `options.from`
 * to a protected path, and any refusal {@link recordCarry} names.
 */
export async function carryReview(
	options: CarryOptions,
	deps: ClaimDependencies & Omit<ForgeDependencies, "warn"> & Pick<Parameters<typeof recordCarry>[2], "trust">,
): Promise<Carried> {
	const root = git(options.root, ["rev-parse", "--show-toplevel"]);
	if (git(root, ["status", "--porcelain"]) !== "")
		throw new ReviewInputError(
			"the checkout has uncommitted changes; commit them, since only the committed head carries",
		);
	const { ref: baseRef, sha: baseSha } = await fetchBase(root, options.base);
	const branch = sessionBranch(root, options.branch, parseBase(root, baseRef).branch);
	const head = git(root, ["rev-parse", "HEAD"]);
	let from: string;
	try {
		from = git(root, ["rev-parse", "--verify", "--quiet", `${options.from}^{commit}`]);
	} catch {
		throw new ReviewInputError(`${options.from} names no commit in this clone; fetch it first`);
	}
	if (from === head) throw new ReviewInputError(`${options.from} is HEAD itself, so there is nothing to carry`);
	try {
		git(root, ["merge-base", "--is-ancestor", from, head]);
	} catch {
		throw new ReviewInputError(`HEAD does not descend from ${from}, so its review carries nothing to HEAD`);
	}
	const mergeBase = git(root, ["merge-base", baseSha, head]);
	const touched = protectedHits(
		git(root, ["diff", "--name-only", "--no-renames", "-z", mergeBase, head]).split("\0").filter(Boolean),
	);
	if (touched.length === 0)
		throw new ReviewInputError(
			"HEAD changes no protected path, so the land gate holds none of its heads; skip the round for trivial edits per /quest-review step 3, or run a normal round",
		);
	// A protected path's change is never a trivial edit, so each must read as it did when reviewed.
	const blob = (sha: string, path: string): string | null => {
		try {
			return git(root, ["rev-parse", "--verify", "--quiet", `${sha}:${path}`]);
		} catch {
			return null;
		}
	};
	const edited = touched.find(({ path }) => blob(from, path) !== blob(head, path));
	if (edited !== undefined)
		throw new ReviewInputError(
			`${edited.path} changed since ${from}, and ${edited.rule.reason}, so HEAD needs a review round of its own`,
		);
	const commits = git(root, ["rev-list", `${from}..${head}`]).split("\n");
	const carry = { baseRef, branch, head, from, commits, mergeBase, reason: options.reason };
	return { ...(await recordCarry(root, carry, deps)), from, head };
}

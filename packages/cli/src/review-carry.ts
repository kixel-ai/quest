// `quest review --carry`: a writer carries a passing review to a head whose edits since are too trivial to review again,
// running no reviewer. The checks here read the checkout; recordCarry checks the forge and records it.
import { PLANS, RISK_FILE, type Tier, highReason } from "@kixel-ai/quest-core/core";

import type { ClaimDependencies } from "./claims";
import type { ForgeDependencies } from "./forge";
import { git } from "./git";
import { ReviewInputError, addedPlans, emptyTree, fetchBase, parseBase, sessionBranch } from "./review";
import { type Carry, type CarryRecord, recordCarry } from "./review-record";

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
 * not descend from, and any refusal {@link recordCarry} names.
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
	const carry: Carry = {
		baseRef,
		branch,
		head,
		from,
		mergeBase,
		reason: options.reason,
		floor: floor(root, baseSha, from, head),
	};
	return { ...(await recordCarry(root, carry, deps)), from, head };
}

/**
 * The least tier the edits from `from` to `head` hold the head at by their paths alone, as the classifier's floors set
 * it: high for a path the base's risk file holds high, medium for a line added under the quest tree; null for neither.
 */
function floor(root: string, baseSha: string, from: string, head: string): { tier: Tier; reason: string } | null {
	// Both sides of a rename, and every submodule update, as `quest review` reads a change's paths.
	const changed = git(root, [
		"diff",
		"--name-only",
		"--no-renames",
		"--ignore-submodules=none",
		"-z",
		`${from}..${head}`,
	])
		.split("\0")
		.filter(Boolean);
	const blob = git(root, ["ls-tree", baseSha, "--", RISK_FILE]).split(/\s/)[2];
	const high = highReason(blob === undefined ? null : git(root, ["cat-file", "blob", blob]), changed);
	if (high !== null) return { tier: "high", reason: high };
	const planned = addedPlans(root, emptyTree(root), `${from}..${head}`);
	if (planned.length > 0) return { tier: "medium", reason: `it adds to ${planned[0]} under ${PLANS}` };
	return null;
}

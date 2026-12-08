// `quest review --carry`: a writer carries a passing review to a head whose edits since are too trivial to review again,
// running no reviewer. The checks here read the checkout; recordCarry checks the forge and records it.
import { PLANS, RISK_FILE, type Tier, highReason, riskFileId } from "@kixel-ai/quest-core/core";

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
	const blob = git(root, ["ls-tree", baseSha, "--", RISK_FILE]).split(/\s/)[2];
	const risk = blob === undefined ? null : git(root, ["cat-file", "blob", blob]);
	const carry: Carry = {
		baseRef,
		branch,
		head,
		from,
		mergeBase,
		reason: options.reason,
		riskFile: riskFileId(blob ?? null),
		floor: floor(root, risk, { from, fromBase: git(root, ["merge-base", baseSha, from]), head, mergeBase }),
	};
	return { ...(await recordCarry(root, carry, deps)), from, head };
}

/**
 * The least tier the PR's own edits from `from` to `head` hold the head at by their paths alone, as the classifier's
 * floors set it on a base whose risk file reads `risk`: high for a path it holds high, medium for a line added under the
 * quest tree; null for neither. What a merge of the base brought in is the base's, not the PR's, so a path counts only
 * when the PR's diff of it from its merge base changed between the two heads.
 */
function floor(
	root: string,
	risk: string | null,
	heads: { from: string; fromBase: string; head: string; mergeBase: string },
): { tier: Tier; reason: string } | null {
	// Both sides of a rename, and every submodule update, as `quest review` reads a change's paths.
	const paths = (range: string) =>
		git(root, ["diff", "--name-only", "--no-renames", "--ignore-submodules=none", "-z", range])
			.split("\0")
			.filter(Boolean);
	const touched = [
		...new Set([...paths(`${heads.fromBase}..${heads.from}`), ...paths(`${heads.mergeBase}..${heads.head}`)]),
	];
	// Each path's mode, type, and object, so a mode change alone counts. The whole tree is listed rather than the touched
	// paths, which on a large PR could exceed the platform's command-line limit.
	const at = (commit: string) =>
		new Map(
			git(root, ["ls-tree", "-r", "-z", "--full-tree", commit])
				.split("\0")
				.filter(Boolean)
				.map((line) => [line.slice(line.indexOf("\t") + 1), line.slice(0, line.indexOf("\t"))] as const),
		);
	const [from, fromBase, head, mergeBase] = [heads.from, heads.fromBase, heads.head, heads.mergeBase].map(at);
	const changed = touched.filter(
		(path) => from!.get(path) !== head!.get(path) || fromBase!.get(path) !== mergeBase!.get(path),
	);
	const high = highReason(risk, changed);
	if (high !== null) return { tier: "high", reason: high };
	const own = new Set(changed);
	const planned = addedPlans(root, emptyTree(root), `${heads.mergeBase}..${heads.head}`).filter((path) =>
		own.has(path),
	);
	if (planned.length > 0) return { tier: "medium", reason: `it adds to ${planned[0]} under ${PLANS}` };
	return null;
}

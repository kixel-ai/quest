// `quest next --apply --exclude`: the PRs another coordinator loop owns. A selector that could only ever match nothing
// is an error, since ignoring it would let the round act on the PR it was meant to protect.

import { InputError } from "@kixel-ai/quest-core/errors";
import type { PullRequest, Repository } from "@kixel-ai/quest-core/forge";
import { same } from "../claims";
import { parsePull } from "../github";

/** A selector the round cannot honor, found before it changes anything. */
export class InvalidExclude extends InputError {
	constructor(selector: string, why: string) {
		super(`--exclude ${JSON.stringify(selector)}: ${why}`);
	}
}

export interface Exclude {
	/** Refuse a PR URL outside `upstream`, whose number would name an unrelated PR there. */
	within(upstream: Repository): void;
	/** Whether a selector names the upstream PR at `url`, by its number or its head `branch`. */
	matches(url: string, branch: string | undefined): boolean;
}

/** Near misses of a PR that are legal branch names: a bad number, a URL without its scheme, and `owner/repo#1`. */
const MEANT_PULL = /^#|^\d+$|^(?:www\.)?github\.com\/|^[\w.-]+\/[\w.-]+#\d+$/i;

/** What `git check-ref-format` allows in no branch, so neither in a pattern for one. `*` and `?` are the wildcards. */
const NOT_A_BRANCH = /[\s\p{Cc}~^:\\]|\.\.|@\{|\/\/|^\/|\/$|(?:^|\/)\.|\.$|\.lock(?:\/|$)/u;

/** Syntax other globs give a meaning, which would otherwise match only itself. */
const OTHER_GLOB = /[[\]{}]|^!/;

/** `glob` as an expression in which `*` matches any characters, `/` included, and `?` exactly one. */
function branchGlob(glob: string): RegExp {
	if (NOT_A_BRANCH.test(glob)) throw new InvalidExclude(glob, "no branch name matches it");
	if (OTHER_GLOB.test(glob)) throw new InvalidExclude(glob, "a branch glob has only the wildcards * and ?");
	const source = glob
		.replace(/[.+^$()|]/g, "\\$&")
		.replace(/\*+/g, ".*")
		.replaceAll("?", ".");
	return new RegExp(`^${source}$`, "su");
}

/** Parse every `--exclude` value, each a comma-separated list of PR numbers, PR URLs, and branch globs. */
export function parseExclude(values: readonly string[]): Exclude {
	const numbers = new Set<number>();
	const urls: { selector: string; pull: PullRequest }[] = [];
	const globs: RegExp[] = [];
	for (const selector of values.flatMap((value) => value.split(","))) {
		if (selector === "") throw new InvalidExclude(selector, "give no empty selector");
		const pull = parsePull(selector);
		const number = pull?.number ?? (/^#?[1-9]\d*$/.test(selector) ? Number(selector.replace("#", "")) : null);
		if (number !== null) {
			if (!Number.isSafeInteger(number)) throw new InvalidExclude(selector, "no PR has that number");
			numbers.add(number);
			if (pull) urls.push({ selector, pull });
		} else if (MEANT_PULL.test(selector) || selector.includes("://"))
			throw new InvalidExclude(selector, "name a PR by number or full GitHub URL");
		else globs.push(branchGlob(selector));
	}
	return {
		within(upstream) {
			for (const { selector, pull } of urls)
				if (!same(pull, upstream))
					throw new InvalidExclude(selector, `it is not a PR of ${upstream.owner}/${upstream.repo}`);
		},
		matches: (url, branch) =>
			numbers.has(parsePull(url)!.number) || (branch !== undefined && globs.some((glob) => glob.test(branch))),
	};
}

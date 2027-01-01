// The refs that keep each PR head this clone reviewed from Git's garbage collection, since an amended head may be
// unreachable by the time another round needs its incremental diff.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { git } from "../sys/git";
import { parseState } from "./state";
import { type PostedOn, samePull } from "./types";

const PINS = "refs/quest/reviewed/";

/** The PR's name as one ref component, which holds no `..` and neither starts with `.` nor ends with `.lock`. */
const component = ({ repository, number }: PostedOn) =>
	`${repository.replace("/", "+").replaceAll(".", "%2E")}+${number}`;

/** The ref that pins `head` of `pull`. */
export const pinOf = (pull: PostedOn, head: string) => `${PINS}${component(pull)}/${head}`;

/** The PR and head a ref pins, or null for one an earlier release wrote, which names no PR. */
function pinned(ref: string): { ref: string; pull: PostedOn; head: string } | null {
	const [, owner, repo, number, head] =
		/^refs\/quest\/reviewed\/([^+/]+)\+([^+/]+)\+(\d+)\/([0-9a-f]+)$/.exec(ref) ?? [];
	if (head === undefined) return null;
	const pull = { repository: `${owner}/${repo!.replaceAll("%2E", ".")}`, number: Number(number) };
	return { ref, pull, head };
}

/**
 * The heads `text`, a file of saved reviews, still needs: those its next round would diff against, which are the last
 * that each session and the whole state reviewed. A file that holds no state this release reads, such as an unfinished
 * run's checkpoints or what another release saved, needs every commit it names.
 */
function needed(text: string): string[] {
	try {
		const { sessions, floor } = parseState(JSON.parse(text));
		return [floor.head, ...sessions.map(({ last }) => last.head)];
	} catch {
		return text.match(/\b[0-9a-f]{40}(?:[0-9a-f]{24})?\b/g) ?? [];
	}
}

/** The heads any saved review of the clone at `common` needs, whichever release or branch saved it. */
function neededHeads(common: string): Set<string> {
	const dir = join(common, "quest", "review");
	const found = new Set<string>();
	if (!existsSync(dir)) return found;
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (!entry.isFile()) continue;
		try {
			for (const head of needed(readFileSync(join(dir, entry.name), "utf8"))) found.add(head);
		} catch (error) {
			// Another review replaced or removed it since the directory listing.
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
	}
	return found;
}

/**
 * Delete the pins of each PR that closed or merged, but for the heads its next round would diff against if it reopened.
 * `closed` says which of the PRs it is given did, leaving out any it cannot tell.
 */
export async function prunePins(
	root: string,
	common: string,
	closed: (pulls: PostedOn[]) => Promise<PostedOn[]>,
): Promise<void> {
	const unneeded = () => {
		const refs = git(root, ["for-each-ref", "--format=%(refname)", PINS]).split("\n");
		const pins = refs.flatMap((ref) => pinned(ref) ?? []);
		if (pins.length === 0) return [];
		const heads = neededHeads(common);
		return pins.filter(({ head }) => !heads.has(head));
	};
	const pulls = new Map(unneeded().map(({ pull }) => [component(pull), pull]));
	if (pulls.size === 0) return;
	const gone = await closed([...pulls.values()]);
	if (gone.length === 0) return;
	// Read again, since another review may have saved one meanwhile.
	for (const { ref, pull, head } of unneeded()) {
		if (!gone.some((each) => samePull(each, pull))) continue;
		git(root, ["update-ref", "-d", ref, head], { hooks: false });
		// The number alone names the other ref, which may be another repository's PR or a head pinned since.
		const latest = `refs/quest/pr/${pull.number}`;
		if (git(root, ["for-each-ref", "--format=%(objectname)", latest]) === head)
			git(root, ["update-ref", "-d", latest, head], { hooks: false });
	}
}

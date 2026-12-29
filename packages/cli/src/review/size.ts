// The size a PR is reviewed at: recorded, given, or floored by the quests its branch plans.
import {
	branchQuest,
	type Doc,
	isQuest,
	parse,
	permanent,
	size as questSize,
	SIZES,
	type Size,
} from "@kixel-ai/quest-core/doc";
import { matches } from "@kixel-ai/quest-core/paths";
import type { PullProgress } from "@kixel-ai/quest-protocol/pr-state";
import { ReviewRefusal } from "./errors";
import { exists, modelDiff, show } from "./history";
import { DEFAULT_SIZE } from "./models";
import type { Change, ModelsRecord } from "./types";

/** Resolve the branch and PR record independently. Neither can lower the other. */
export function reviewSize(root: string, baseSha: string, branch: string, record: ModelsRecord): Sized {
	const recorded = recordedSize(record);
	if (branch.startsWith("quest/")) {
		const path = branchQuest(branch);
		const sized = exists(root, baseSha, path) ? questSize(parse(path, show(root, baseSha, path))) : null;
		if (sized !== null && (recorded === null || SIZES.indexOf(sized) >= SIZES.indexOf(recorded)))
			return { size: sized, from: path };
	}
	if (recorded !== null) return { size: recorded, from: "## Models" };
	return { size: DEFAULT_SIZE, from: "default" };
}

/** The sections that hold a quest's plan; a change to any other, such as `quest check --fix`'s, plans nothing new. */
const PLAN_SECTIONS = ["Goal", "Plan"];

/**
 * A quest's planned text: its title and the lines of its `## Goal` and `## Plan` sections, with every link's target
 * dropped, since `quest mv` rewrites links without changing any plan.
 */
function plannedText(doc: Doc, text: string): string {
	// A link reads as its text, so unlinking one, as `quest rm` does for a deleted quest, changes no plan.
	const lines = text.replace(/\[([^\]\n]*)\]\([^)\s]*\)/g, "$1").split("\n");
	const sections = doc.headings.flatMap((heading, i) =>
		PLAN_SECTIONS.includes(heading.text)
			? [
					lines
						.slice(heading.line, (doc.headings[i + 1]?.line ?? lines.length + 1) - 1)
						.join("\n")
						.trim(),
				]
			: [],
	);
	return JSON.stringify([doc.title?.text ?? null, ...sections]);
}

/** The largest of `sizes`, or null when none is set. */
function largest(sizes: readonly (Size | null)[]): Size | null {
	return sizes.reduce<Size | null>(
		(max, each) => (each !== null && (max === null || SIZES.indexOf(each) > SIZES.indexOf(max)) ? each : max),
		null,
	);
}

/** The quest tree, the same in every quest repository. */
const PLANS = "quest/";

/**
 * The largest size among the quests `mergeBase..head` adds or whose title, goal, or plan it edits, each at the
 * larger of its two sides so the change cannot lower its own review, or null when it plans none. Permanent READMEs
 * and deleted quests count for nothing. The paths are read as a model reads the diff, from the merge base, so a
 * base that moved past it shows nothing the change did not do.
 */
export function plannedSize(root: string, change: Pick<Change, "mergeBase" | "head" | "empty">): Sized | null {
	const { mergeBase, head, empty } = change;
	// Renames found, so a moved quest compares with its old path, as `quest mv` moves it, rather than reading as new.
	const fields = modelDiff(root, empty, ["--name-status", "--find-renames", "-z", `${mergeBase}..${head}`, "--", PLANS])
		.split("\0")
		.filter(Boolean);
	const counted: { path: string; size: Size }[] = [];
	for (let i = 0; i + 1 < fields.length; ) {
		const status = fields[i]!;
		const renamed = status.startsWith("R");
		const from = fields[i + 1]!;
		const path = renamed ? fields[i + 2]! : from;
		i += renamed ? 3 : 2;
		if (status === "D" || !matches(PLANS, path) || !isQuest(path) || permanent(path)) continue;
		const text = show(root, head, path);
		const doc = parse(path, text);
		const before = status === "A" || !isQuest(from) ? null : show(root, mergeBase, from);
		const was = before === null ? null : parse(from, before);
		if (was !== null && plannedText(was, before!) === plannedText(doc, text)) continue;
		const size = largest([questSize(doc), was === null ? null : questSize(was)]);
		if (size !== null) counted.push({ path, size });
	}
	const size = largest(counted.map((each) => each.size));
	if (size === null) return null;
	return {
		size,
		from: counted.length === 1 ? `planned (${counted[0]!.path})` : `planned (${counted.length} quests)`,
	};
}

/** A resolved size and where it came from. */
export type Sized = { size: Size; from: string };

/** Planned work can raise the size. An explicit request must also meet every earlier review's level. */
export function floorPlanned(
	root: string,
	sized: Sized,
	change: Pick<Change, "mergeBase" | "head" | "empty">,
	given?: Size,
	priorLevel: Size = SIZES[0],
): Sized {
	// A PR without a recorded or base size can be smaller than the default.
	let floor = given !== undefined && sized.from === "default" ? { size: given, from: "--size" } : sized;
	const planned = plannedSize(root, change);
	if (planned && SIZES.indexOf(planned.size) > SIZES.indexOf(floor.size)) floor = planned;
	if (given === undefined) return floor;
	if (SIZES.indexOf(priorLevel) > SIZES.indexOf(floor.size)) floor = { size: priorLevel, from: "prior review level" };
	if (SIZES.indexOf(given) < SIZES.indexOf(floor.size))
		throw new ReviewRefusal(
			`--size ${given} is below the review floor ${floor.size} from ${floor.from}. Raise --size or omit it.`,
		);
	return { size: given, from: "--size" };
}

/** Validate the PR's record even when the caller supplies a size. */
function recordedSize(record: ModelsRecord): Size | null {
	if (record == null) return null;
	const [size, ...more] = record.sizes;
	if (more.length > 0) throw new ReviewRefusal(`the PR's ## Models record names ${record.sizes.length} sizes`);
	if (size === undefined) return null;
	if (size === "") throw new ReviewRefusal("the PR's ## Models record has a Size: line that names no size");
	if (!SIZES.includes(size as Size)) {
		throw new ReviewRefusal(`the PR's ## Models record names size ${size}, not one of ${SIZES.join(", ")}`);
	}
	return size as Size;
}

/**
 * The highest level any host reviewed the PR at, from the runs its Kixel Quest `progress` verified, so no other host
 * downgrades it; null when none did, or when this host could not read them.
 */
export const postedLevel = (progress: PullProgress | null): Size | null =>
	largest((progress?.attempts ?? []).map(({ level }) => level));

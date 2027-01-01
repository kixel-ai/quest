// Quest edits that both the queue and the local base-merge verifier can reproduce from Git objects.
import { type Doc, isQuest, permanent } from "@kixel-ai/quest-core/doc";
import { emptiedEpics, type Move, move, remove, type Source } from "@kixel-ai/quest-core/edit";
import { commitReader, loadQuestManifest } from "@kixel-ai/quest-core/manifest-parse";
import { MANIFEST_FILE } from "@kixel-ai/quest-core/manifest-types";
import type { committedSources } from "./tree";

type Read = (args: string[]) => string;

/** Only the starting base chooses. A missing manifest uses the default, an invalid one may hide an opt-out. */
export function prunesEmptyEpics(read: Read, base: string): boolean {
	const file = commitReader(read, base);
	const root = file(MANIFEST_FILE);
	if (root === null) return true;
	const parsed = loadQuestManifest((path) => (path === MANIFEST_FILE ? root : file(path)));
	return parsed.ok && parsed.manifest.land.pruneEmptyEpics;
}

const DIFF = ["--no-ext-diff", "--no-textconv", "--find-renames", "--name-status", "-z"];

/** A range rename is a move only when the commit that removed its source paired it with this destination. */
function deletionMove(read: Read, other: string, tip: string, from: string): string | null | undefined {
	let current = from;
	// Compare a merge with the same first parent we follow. A side branch may have deleted
	// an unrelated file at the destination long before this rename.
	let since = other;
	for (;;) {
		const deletion = read([
			"log",
			"-1",
			"--full-history",
			"--first-parent",
			"--no-renames",
			"--diff-filter=D",
			"--format=%H",
			`${since}..${tip}`,
			"--",
			`:(literal)${current}`,
		]);
		if (!deletion) return current === from ? undefined : current;
		const fields = read([
			"diff-tree",
			"-r",
			"-M",
			"-z",
			"--name-status",
			"--relative",
			"--no-commit-id",
			`${deletion}^1`,
			deletion,
		]).split("\0");
		let destination: string | undefined;
		for (let i = 0; fields[i]; ) {
			const status = fields[i++]!;
			const source = fields[i++]!;
			const target = status.startsWith("R") ? fields[i++]! : undefined;
			if (status.startsWith("R") && source === current) {
				destination = target;
				break;
			}
		}
		if (destination === undefined) return null;
		since = deletion;
		current = destination;
	}
}

function side(read: Read, other: string, tip: string) {
	const fields = read(["diff", ...DIFF, `${other}...${tip}`, "--", "quest"]).split("\0");
	const edited = new Set<string>();
	const deleted = new Set<string>();
	const moves: Move[] = [];
	for (let i = 0; fields[i]; ) {
		const status = fields[i++]!;
		const from = fields[i++]!;
		const path = status.startsWith("R") ? fields[i++]! : from;
		if (!isQuest(path)) {
			if (status.startsWith("R") && isQuest(from)) deleted.add(from);
			continue;
		}
		if (status === "D") deleted.add(path);
		else {
			edited.add(path);
			if (from === path || !isQuest(from)) continue;
			const to = deletionMove(read, other, tip, from);
			if (to === path) moves.push({ from, to });
			else if (to === null || to === undefined) deleted.add(from);
		}
	}
	return { edited, deleted, moves };
}

/** Avoid reading every quest in a batch pick when neither side removed or moved one. */
export function mergeChanges(read: Read, head: string, base: string) {
	const pr = side(read, base, head);
	const onto = side(read, head, base);
	// Git carries the other side's edits to a renamed source document at its new path.
	for (const { from, to } of onto.moves) if (pr.edited.has(from)) pr.edited.add(to);
	for (const { from, to } of pr.moves) if (onto.edited.has(from)) onto.edited.add(to);
	return pr.deleted.size || pr.moves.length || onto.deleted.size || onto.moves.length ? { pr, onto } : null;
}

/**
 * Operate on the merged sources after conflict resolution. Each side repairs the opposite side's edits only.
 * Recovery may additionally apply the full check --fix before judging READMEs against their original staged text.
 */
export function pruneQuests(
	tree: ReturnType<typeof committedSources>,
	changes: ReturnType<typeof mergeChanges>,
	settled: ReadonlySet<string>,
	epics: boolean,
	fix?: (sources: Source[]) => Map<string, string>,
) {
	// A symlink counts as a child but its empty placeholder cannot establish that a milestone is finished.
	const sources = tree.sources.filter(({ mode, path }) => mode !== "120000" || !permanent(path));
	const texts = new Map<string, string>();
	const emptied = new Set<string>();
	const current = () =>
		sources.filter(({ path }) => !emptied.has(path)).map(({ path, text }) => ({ path, text: texts.get(path) ?? text }));
	const apply = (edits: Map<string, string>) => {
		for (const [path, text] of edits) texts.set(path, text);
	};
	const removed = new Set(settled);
	if (changes) {
		const { pr, onto } = changes;
		const regular = new Set(sources.filter((s) => s.mode.startsWith("100")).map((s) => s.path));
		for (const [side, opposite] of [
			[pr, onto],
			[onto, pr],
		] as const) {
			// Moving a child may empty its old group even though links should follow it.
			for (const path of side.deleted) if (!tree.exists(path)) removed.add(path);
			const moves = side.moves.filter(({ from, to }) => !tree.exists(from) && regular.has(to));
			for (const { from } of moves) removed.add(from);
			if (moves.length)
				apply(
					move(
						current().filter(({ path }) => opposite.edited.has(path)),
						moves,
					).texts,
				);
		}
		// A move alone may put a Required quest inside the epic that already waits on it.
		if (removed.size) {
			apply(
				remove(
					current(),
					(path, from) =>
						removed.has(path) &&
						(settled.has(path) ||
							(onto.deleted.has(path) && pr.edited.has(from)) ||
							(pr.deleted.has(path) && onto.edited.has(from))),
				),
			);
		}
	}
	if (fix) apply(fix(current()));
	if (epics && removed.size) {
		const cache = new Map<string, { text: string; doc: Doc }>();
		// Removing an epic can clear another's last Required entry. Each round removes at least one README.
		for (;;) {
			const staged = tree.sources.filter(({ path }) => !emptied.has(path));
			const next = emptiedEpics(staged, texts, [...removed, ...emptied], tree.exists, cache);
			if (!next.size) break;
			for (const path of next) {
				emptied.add(path);
				texts.delete(path);
			}
			apply(remove(current(), (path) => next.has(path)));
		}
	}
	return { texts, emptied: [...emptied].sort() };
}

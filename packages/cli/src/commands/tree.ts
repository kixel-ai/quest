// What the commands that read or edit the quest tree share. An action loads it, since it brings the tree's parser.

import { type Doc, treeIndex } from "@kixel-ai/quest-core/doc";
import { InputError } from "@kixel-ai/quest-core/errors";
import { type Blocker, blockers, label, lookup, renderBlocker } from "@kixel-ai/quest-core/ready";
import { check, formatFinding } from "@kixel-ai/quest-core/rules";
import { onMaintainer, standingWaits, waitLine, waits } from "@kixel-ai/quest-core/waiting";
import type { Report } from "../quest/move";
import { type Snapshot, under } from "../quest/tree";
import { withinRoot } from "./arguments";
import type { Cli } from "./cli";

/** `quest check` rejects the tree a command reads. */
export class InvalidTree extends Error {
	constructor(
		/** Each finding, as `quest check` prints it. */
		readonly findings: readonly string[],
	) {
		super(`quest check rejects the quest tree:\n${findings.join("\n")}`);
	}
}

/** The local calendar date as `## Scheduled` writes it, `YYYY-MM-DD`. */
export const today = () => {
	const now = new Date();
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
};

/** `doc`'s own `## Waiting` items, then each epic above it holding some, nearest first, with its items under it. */
const waitBlockers = (docs: Doc[], doc: Doc): Blocker[] => {
	const items = (d: Doc): Blocker[] =>
		waits(d).map((wait) => ({ path: null, text: `Waiting: ${waitLine(wait)}`, blockers: [] }));
	const epics = treeIndex(docs)
		.ancestors(doc.path)
		.map((epic) => ({ path: epic.path, text: epic.path, blockers: items(epic) }))
		.filter((epic) => epic.blockers.length > 0);
	return [...items(doc), ...epics];
};

/** Changes on stdout; mentions and check findings on stderr, which fail the command. */
export const report =
	({ print, warn }: Cli) =>
	(result: Report): number => {
		for (const line of result.changes) print(line);
		for (const line of result.warnings) warn(line);
		for (const line of result.findings) warn(line);
		return result.findings.length > 0 ? 1 : 0;
	};

/** What the quest commands read of the tree. */
export function treeHelpers(cli: Cli) {
	const { print, root, warn } = cli;
	/** The quest document `path` names, as the tree writes it, as the shell completes it, or as a filesystem path. */
	const locate = (docs: Doc[], path: string): Doc | null => {
		const inside = withinRoot(root(), path);
		return lookup(docs, path) ?? (inside === null ? null : lookup(docs, inside));
	};

	/** Like `locate`, failing when `path` names no quest. */
	const find = (docs: Doc[], path: string): Doc => {
		const doc = locate(docs, path);
		if (doc === null) throw new InputError(`${path} is not a quest document under ${under(root(), "quest")}`);
		return doc;
	};

	/** Fail with what `quest check` finds in the tree, if anything. */
	const validate = ({ docs, exists }: Snapshot): void => {
		const findings = check(docs, exists);
		if (findings.length > 0) throw new InvalidTree(findings.map(formatFinding));
	};

	/** Print what blocks `doc`, its `## Waiting` items and its epics' included, with advice on stderr. */
	const explain = (docs: Doc[], doc: Doc, path: string) => {
		const found = [...blockers(docs, doc, today()), ...waitBlockers(docs, doc)];
		for (const blocker of found) {
			for (const line of renderBlocker(blocker)) print(line);
			warn(`blocked by ${label(blocker)}`);
		}
		if (found.length > 0 && blockers(docs, doc, today()).length === 0) {
			// Only waits remain: settling them, not splitting the plan, is what lets it start.
			const outside = standingWaits(docs, doc).every((wait) => !onMaintainer(wait));
			warn(
				outside
					? `${path} is waiting on outside parties; once you verify each wait has cleared, claim it with \`quest start --cleared\`, or delete the cleared items on the default branch`
					: `${path} is waiting on the maintainer; settle each Maintainer item and delete it from '## Waiting' on the default branch before starting it`,
			);
		} else if (found.length > 0) {
			// Blocked is not a verdict on the whole plan: the piece of it that
			// does not need the blocker is split into its own quest.
			warn(
				`${path} is blocked; split any independently landable piece into its own quest (\`quest guide\`, Creation) rather than starting this one as it stands`,
			);
		}
	};

	return { locate, find, validate, explain };
}

import { visibleText } from "./issues";

const PULL_URL = /^https?:\/\/github\.com\/([a-z0-9-]+\/[a-z0-9_.-]+)\/pull\/([1-9][0-9]*)\/?$/i;
const LINE = /^\s*Supersedes:\s*(?:#([1-9][0-9]*)|(https?:\/\/\S+))(?:\s+\(head ([0-9a-f]{40})\))?\s*$/i;

/** A pull request a landing one replaces, and the head it was replaced at when the line pins one. */
export interface Superseded {
	number: number;
	head: string | null;
}

/**
 * The pull requests of `repository` (`owner/repo`) that pull request `self`'s `body` replaces, one for each
 * `Supersedes: #N` or `Supersedes: <PR URL>` line, optionally ending in `(head <40-character SHA>)`. Lines in code,
 * naming another repository, or naming `self` are ignored, and so is a number pinned to two different heads.
 */
export function supersededPulls(body: string, repository: string, self: number): Superseded[] {
	const found = new Map<number, Set<string>>();
	for (const line of visibleText(body, PULL_URL).split("\n")) {
		const match = LINE.exec(line);
		if (match === null) continue;
		const url = match[2] === undefined ? null : PULL_URL.exec(match[2]);
		if (match[2] !== undefined && url?.[1].toLowerCase() !== repository.toLowerCase()) continue;
		const number = Number(url?.[2] ?? match[1]);
		if (number === self) continue;
		const heads = found.get(number) ?? new Set();
		found.set(number, heads);
		if (match[3] !== undefined) heads.add(match[3].toLowerCase());
	}
	return [...found]
		.filter(([, heads]) => heads.size <= 1)
		.map(([number, heads]) => ({ number, head: [...heads][0] ?? null }));
}

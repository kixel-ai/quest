import { visibleText } from "./issues";

const PULL_URL = /^https?:\/\/github\.com\/([a-z0-9-]+\/[a-z0-9_.-]+)\/pull\/([1-9][0-9]*)\/?$/i;
const LINE = /^\s*Supersedes:\s*(?:#([1-9][0-9]*)|(https?:\/\/\S+))(?:\s+\(head ([0-9a-f]{40})\))?\s*$/i;

/** A pull request a landing one replaces, and the head it was replaced at when the line pins one. */
export interface Superseded {
	number: number;
	head: string | null;
}

/** A parsed `Supersedes:` reference, before repository and self filtering. */
export interface SupersededReference {
	repository: string | null;
	number: number;
	head: string | null;
}

/** Every visible, well-formed `Supersedes:` reference, including references to another repository. */
export function supersededReferences(body: string): SupersededReference[] {
	const found: SupersededReference[] = [];
	for (const line of visibleText(body, PULL_URL).split("\n")) {
		const match = LINE.exec(line);
		if (match === null) continue;
		const url = match[2] === undefined ? null : PULL_URL.exec(match[2]);
		if (match[2] !== undefined && url === null) continue;
		found.push({
			repository: url?.[1]?.toLowerCase() ?? null,
			number: Number(url?.[2] ?? match[1]),
			head: match[3]?.toLowerCase() ?? null,
		});
	}
	return found;
}

/**
 * The pull requests of `repository` (`owner/repo`) that pull request `self`'s `body` replaces, one for each
 * `Supersedes: #N` or `Supersedes: <PR URL>` line, optionally ending in `(head <40-character SHA>)`. Lines in code,
 * naming another repository, or naming `self` are ignored, and so is a number pinned to two different heads.
 */
export function supersededPulls(body: string, repository: string, self: number): Superseded[] {
	const found = new Map<number, Set<string>>();
	for (const reference of supersededReferences(body)) {
		if (reference.repository !== null && reference.repository !== repository.toLowerCase()) continue;
		const number = reference.number;
		if (number === self) continue;
		const heads = found.get(number) ?? new Set();
		found.set(number, heads);
		if (reference.head !== null) heads.add(reference.head);
	}
	return [...found]
		.filter(([, heads]) => heads.size <= 1)
		.map(([number, heads]) => ({ number, head: [...heads][0] ?? null }));
}

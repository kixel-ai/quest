// The sessions token-max may list no transcript for, such as an agy reviewer's, as the sender counts them.

import type { Captured, Session } from "./sessions";

/** What a session token-max may not list reported spending. */
export interface Untracked {
	model: string;
	effort: string;
	/** Every input token, cached ones included. */
	input: number;
	cached: number;
	output: number;
	/** The turn's end, epoch ms. */
	end: number;
	/** The priced session captured from an isolated Antigravity home before cleanup. */
	captured?: Captured;
}

/**
 * A session token-max lists no transcript for, as the sender counts it: token-max's price captured before its isolated
 * home was removed, else the tokens its turn reported, unpriced and incomplete.
 */
export function untrackedSession(input: {
	harness: string;
	session: string;
	cwd: string;
	start: number;
	untracked: Untracked;
}): Session {
	const { model, effort, cached, output, end, captured } = input.untracked;
	const spent: Captured = captured ?? {
		start: input.start,
		end,
		models: [
			{
				model,
				effort,
				// A CLI that counts cached tokens apart from its input would make this negative, which no record holds.
				input: Math.max(0, input.untracked.input - cached),
				cacheWrite: 0,
				cacheRead: cached,
				output,
				cost: 0,
				complete: false,
			},
		],
		cost: 0,
		complete: false,
	};
	return {
		host: null,
		harness: input.harness,
		id: input.session,
		parent: null,
		review: false,
		cwd: input.cwd,
		repositories: null,
		branches: [],
		...spent,
		files: [],
		skippedLines: 0,
		deferredBytes: 0,
	};
}

/**
 * The `untracked` sessions `listed` lacks: token-max's record of a session, priced from its whole transcript, outranks
 * the tokens its turns reported, so the sender never counts it twice.
 */
export function unlisted(untracked: Session[], listed: Session[]): Session[] {
	const ids = new Set(listed.flatMap((s) => (s.id === null ? [] : [`${s.harness}\0${s.id}`])));
	return untracked.filter((s) => !ids.has(`${s.harness}\0${s.id}`));
}

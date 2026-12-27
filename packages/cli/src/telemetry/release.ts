// Whether the running quest is older than the latest release. `quest next` and the background flush look it up, and keep
// the answer on this host for hooks, which make no network calls.

import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { save } from "../sys/state-io";
import { installation, latest, managedUpgrade, precedes, RELEASES } from "../sys/upgrade";
import { version } from "../sys/version";
import { stateDirectory } from "./queue";

const TIMEOUT = 5_000;
const COMPARE = "https://api.github.com/repos/kixel-ai/quest/compare";

/** What was last found of `build` against release `tag`. */
interface Found {
	build: string;
	tag: string;
	stale: boolean;
}

const foundPath = (env: NodeJS.ProcessEnv) => join(stateDirectory(env), "release.json");

function readFound(env: NodeJS.ProcessEnv, build: string): Found | null {
	try {
		const found = JSON.parse(readFileSync(foundPath(env), "utf8")) as Found | null;
		return found?.build === build ? found : null;
	} catch {
		return null;
	}
}

function notice(found: Found | null): string | null {
	if (!found?.stale) return null;
	const message = `quest ${found.build} is older than the latest release, ${found.tag}.`;
	try {
		return `${message} ${managedUpgrade(installation().path) ?? "Run `quest upgrade`."}`;
	} catch {
		// If the executable disappeared during an update, don't guess which installer owns it.
		return message;
	}
}

/** The notice that quest `build` is stale, from the last lookup on this host, or null. */
export const cachedStale = (env: NodeJS.ProcessEnv, build = version): string | null => notice(readFound(env, build));

/**
 * Look up whether quest `build`, a release's version or a flake build's commit, is stale, keep the answer, and return the
 * notice, or null when it is current, a checkout's, or cannot be told, since no command depends on it.
 */
export async function staleRelease(
	env: NodeJS.ProcessEnv,
	fetcher: typeof fetch,
	build = version,
): Promise<string | null> {
	const released = /^\d+\.\d+\.\d+$/.test(build);
	if (!released && !/^[0-9a-f]{7,40}$/.test(build)) return null;
	try {
		const tag = await latest(RELEASES, fetcher, AbortSignal.timeout(TIMEOUT));
		const kept = readFound(env, build);
		if (kept?.tag === tag) return notice(kept);
		const stale = released ? precedes(build, tag.slice(1)) : await lacks(build, tag, fetcher);
		const found: Found = { build, tag, stale };
		mkdirSync(dirname(foundPath(env)), { recursive: true, mode: 0o700 });
		save(foundPath(env), found);
		return notice(found);
	} catch {
		return null;
	}
}

/** Whether release `tag` has commits that `commit` lacks. */
async function lacks(commit: string, tag: string, fetcher: typeof fetch): Promise<boolean> {
	const response = await fetcher(`${COMPARE}/${commit}...${tag}?per_page=1`, {
		headers: { Accept: "application/vnd.github+json", "User-Agent": "quest" },
		signal: AbortSignal.timeout(TIMEOUT),
	});
	if (!response.ok) throw new Error(`HTTP ${response.status}`);
	const { ahead_by: ahead } = (await response.json()) as { ahead_by?: unknown };
	if (typeof ahead !== "number") throw new Error("the comparison names no ahead_by");
	return ahead > 0;
}

import * as raw from "./raw";
import { POSTS, rebuildPostIndex } from "./records";
import { repository } from "./repos";

// The tables that are views of the raw store, rebuilt whole: the heartbeats `quest` sends, in D1, and in each
// repository's object its closed PRs, Actions runs, open quests a day, and what their metrics artifacts held, and the
// sessions, breakages, and review posts that name it.

/**
 * Rebuilds every view from the raw store, a stream at a time, yielding each as it finishes with how many entries it
 * derived and skipped. A rebuild gives the rows the log derives, which are the views' own once they have caught up with
 * it, so a page shows only what the next sweep would have, and each stream's rows are replaced at once, so a page
 * never shows one in part. One that fails leaves the rows of the stream it was on, and of those after it, as they were.
 */
export async function* rebuild(env: Env): AsyncGenerator<{ stream: string; entries: number; skipped: number }> {
	// A repository with rows from before the raw store has no log until its first read: its rebuild seeds one.
	// Two queries, since D1 takes at most five terms in a compound SELECT.
	const found = await env.DB.batch<{ id: number }>([
		env.DB.prepare(
			`SELECT id FROM repositories UNION SELECT repository_id FROM closed_pulls UNION SELECT repository_id FROM runs
			UNION SELECT repository_id FROM run_pulls UNION SELECT repository_id FROM quest_days`,
		),
		env.DB.prepare("SELECT DISTINCT repository_id AS id FROM metric_runs"),
	]);
	const logged = (await raw.streams(env, "repository/")).map((name) => {
		const id = Number(name.slice("repository/".length));
		if (!Number.isSafeInteger(id) || name !== `repository/${id}` || id === 0)
			throw new Error(`invalid repository log stream: ${name}`);
		return id;
	});
	// The retired forge used negative IDs for repository rows and log cursors, including in R2.
	const ids = [...new Set([...found.flatMap(({ results }) => results.map((row) => row.id)), ...logged])]
		.filter((id) => id > 0)
		.sort((a, b) => a - b);
	// The entries of the posts log an admin named skipped, handed to every repository's object before D1's rebuild
	// replaces them with its own: D1 derives no upload, so it skips none, while those objects must, a retry included.
	const { results: skipped } = await env.DB.prepare("SELECT key, error FROM raw_skipped WHERE stream = ?")
		.bind(POSTS.name)
		.all<{ key: string; error: string }>();
	if (skipped.length > 0) await Promise.all(ids.map((id) => repository(env, id).skipPosts(skipped)));
	yield { stream: POSTS.name, ...(await raw.rebuild(env, POSTS)) };
	await rebuildPostIndex(env, skipped);
	for (const id of ids) yield { stream: `repository/${id}`, ...(await repository(env, id).rebuild(id)) };
}

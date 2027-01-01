import type { Manifest } from "@kixel-ai/quest-core/manifest-types";
import { type TaskResult, type TaskUnit, taskNamesFit } from "@kixel-ai/quest-protocol/task-cache";
import type { taskCache } from "./task-cache";
import { remoteTaskCache } from "./task-cache-remote";
import type { TestIO } from "./test-exec";
import { cacheKey, taskKey } from "./test-keys";
import type { CachePolicy, Unit } from "./test-plan";
import { validLocalJunit, validRemoteHit } from "./test-reports";

export async function lookupPasses(
	top: string,
	manifest: Manifest,
	policy: CachePolicy,
	cache: ReturnType<typeof taskCache> | null,
	cached: Unit[][],
	io: TestIO,
): Promise<{
	hits: Map<Unit, { result: TaskResult; remote: boolean }>;
	remoteCache: Awaited<ReturnType<typeof remoteTaskCache>>;
}> {
	const { local, shares } = policy;
	const hits = new Map<Unit, { result: TaskResult; remote: boolean }>();
	// Cache groups the disk cache missed, with each unit's remote key.
	const remoteMisses: { group: Unit[]; keys: TaskUnit[] }[] = [];
	// Every disk lookup at once, each group's units included.
	const found =
		cache === null
			? null
			: await Promise.all(cached.map((group) => Promise.all(group.map((unit) => cache.get(cacheKey(unit))))));
	for (const [index, group] of cached.entries()) {
		const results = found?.[index];
		if (results?.every((hit) => hit !== undefined && validLocalJunit(hit))) {
			for (const [at, unit] of group.entries()) hits.set(unit, { result: results[at]!, remote: false });
			continue;
		}
		if (!shares(group[0]!.task)) continue;
		const keys = group.map((unit) => taskKey(unit, cacheKey(unit)));
		const unfit = group.find((_, index) => !taskNamesFit(keys[index]!));
		if (unfit === undefined) remoteMisses.push({ group, keys });
		else
			io.stderr(
				`quest: ${unfit.name} is not cached remotely, since its task or crate name does not fit the remote key\n`,
			);
	}
	const remoteCache =
		remoteMisses.length === 0 ? null : await remoteTaskCache(top, manifest.repo.taskCache!, io, !local);
	if (remoteCache !== null) {
		const found = await remoteCache.lookup(remoteMisses.flatMap(({ keys }) => keys));
		let next = 0;
		// Like the disk cache, a group replays only when every unit in it hits.
		for (const { group } of remoteMisses) {
			const results = group.map(() => found[next++] ?? null);
			if (group.every((unit, index) => results[index] && validRemoteHit(unit.task, results[index])))
				for (const [index, unit] of group.entries()) hits.set(unit, { result: results[index]!, remote: true });
		}
	}
	return { hits, remoteCache };
}

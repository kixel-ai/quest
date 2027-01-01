import { type ObjectValue, object, string } from "@kixel-ai/quest-github/client";
import { PermanentError } from "./background";
import { type Connection, exec, insert, rows } from "./clickhouse";
import type { Identity } from "./repositories";

/** Store only direct GitHub inputs. Array edges follow another input and have no lock of their own. */
export function pins(body: string) {
	const lock = object(JSON.parse(body));
	const nodes = object(lock.nodes);
	const root = object(nodes[string(lock.root)]);
	return Object.entries(object(root.inputs ?? {})).flatMap(([input_name, edge]) => {
		if (Array.isArray(edge)) return [];
		const node = object(nodes[string(edge)]);
		const locked = object(node.locked);
		if (locked.type !== "github" || (locked.host != null && locked.host !== "github.com")) return [];
		const ref = locked.ref ?? object(node.original ?? {}).ref;
		return [
			{
				input_name,
				upstream_repository: `${string(locked.owner)}/${string(locked.repo)}`.toLowerCase(),
				locked_rev: string(locked.rev),
				locked_ref: ref == null ? "" : string(ref),
			},
		];
	});
}

/** The {@link pins} of a pushed lockfile. A commit never changes, so neither does a malformed one. */
function lockedPins(repository: string, commit: string, lock: string) {
	try {
		return pins(lock);
	} catch (cause) {
		throw new PermanentError(`${repository}@${commit}: malformed flake.lock`, { cause });
	}
}

/** Publish a complete pin snapshot even when the root lockfile has disappeared. */
export async function writePins(
	db: Connection,
	{ name: repository, id: repository_id }: Identity,
	commit: string,
	pushed_at: string,
	lock: string | undefined,
) {
	const snapshot = { repository, repository_id, commit_sha: commit, pushed_at };
	const inputs = lock === undefined ? [] : lockedPins(repository, commit, lock);
	if (inputs.length)
		await insert(
			db,
			"repo_pins",
			inputs.map((input) => ({ ...snapshot, ...input })),
		);
	await insert(db, "repo_pin_snapshots", [{ ...snapshot, pins: inputs.length }]);
}

/** Edits to a branch-targeted release retain the commit resolved at publication. */
export async function releaseEvent(
	db: Connection,
	repo: Identity,
	action: string,
	release: ObjectValue,
	resolve: (tag: string) => Promise<string>,
) {
	if (!["published", "edited", "deleted"].includes(action)) return;
	const tag = string(release.tag_name);
	const params = { param_id: String(repo.id), param_tag: tag };
	const key = "repository_id={id:UInt64} AND tag={tag:String}";
	if (action === "deleted") {
		await exec(db, `DELETE FROM releases WHERE ${key}`, params);
		return;
	}
	if (release.draft || release.published_at == null) return;
	const target_commitish = string(release.target_commitish);
	let commit_sha = target_commitish;
	if (!/^[a-f0-9]{40}$/.test(target_commitish)) {
		if (action === "published") commit_sha = await resolve(tag);
		else {
			const [prior] = await rows<{ commit_sha: string }>(
				db,
				`SELECT commit_sha FROM releases FINAL WHERE ${key}`,
				params,
			);
			// Bootstrap only seeds the latest stable tag. Retrying an older edit cannot recover its publication.
			if (!prior) return;
			commit_sha = prior.commit_sha;
		}
	}
	await insert(db, "releases", [
		{
			repository: repo.name,
			repository_id: repo.id,
			tag,
			target_commitish,
			commit_sha,
			prerelease: release.prerelease,
			published_at: string(release.published_at),
		},
	]);
}

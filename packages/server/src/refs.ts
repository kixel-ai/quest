// GitHub supplies no timestamp or previous tip on delete events. Serialize each ref's observations before assigning
// its next version, and consult GitHub whenever the stored and incoming transitions cannot be linked.
import { array, type ObjectValue, object, string } from "@kixel-ai/quest-github/client";
import { type Connection, exec, insert } from "./shared/clickhouse";
import { type Identity, id, identity } from "./shared/repositories";

const ZERO = "0".repeat(40);
type ReadTip = (repository: number, branch: string, installation: number) => Promise<string | null>;
type EnqueueTree = (repository: Identity, sha: string, at: string, installation: number) => Promise<void>;

/** Handle pushes and deletes using the current upstream tip only to resolve ambiguous transitions. */
export function refEvents(db: Connection, readTip: ReadTip, enqueueTree: EnqueueTree) {
	const pending = new Map<string, Promise<void>>();
	return async (event: string, payload: ObjectValue, delivery: string) => {
		const repo = object(payload.repository);
		const self = identity(repo);
		const repository = self.name;
		const ref = string(payload.ref);
		const installation = id(object(payload.installation).id);
		const deletion = event === "delete";
		if (deletion ? payload.ref_type !== "branch" : !ref.startsWith("refs/heads/")) return;
		const branch = deletion ? ref : ref.slice("refs/heads/".length);
		if (branch.startsWith("quest/")) {
			// By ID, so a ref observed across a rename is one ref with one version sequence.
			const key = JSON.stringify([self.id, branch]);
			const apply = async () => {
				const result = await exec(
					db,
					"SELECT head_sha, deleted, toString(version) AS sequence FROM claim_branches FINAL WHERE repository_id={id:UInt64} AND head_ref={branch:String} FORMAT JSONEachRow",
					{ param_id: String(self.id), param_branch: branch },
				);
				const prior = result.trim()
					? (JSON.parse(result) as { head_sha: string; deleted: boolean; sequence: string })
					: null;
				const linked =
					!deletion && (prior ? !prior.deleted && prior.head_sha === payload.before : payload.before === ZERO);
				const next = linked ? string(payload.after) : await readTip(self.id, branch, installation);
				const deleted = next === null || next === ZERO;
				await insert(db, "claim_branches", [
					{
						repository,
						repository_id: self.id,
						head_ref: branch,
						head_sha: deleted ? (prior?.head_sha ?? ZERO) : next,
						deleted,
						version: String(BigInt(prior?.sequence ?? 0) + 1n),
						delivery,
					},
				]);
			};
			const done = (pending.get(key) ?? Promise.resolve()).catch(() => {}).then(apply);
			pending.set(key, done);
			try {
				await done;
			} finally {
				if (pending.get(key) === done) pending.delete(key);
			}
		}
		if (deletion || branch !== repo.default_branch || payload.deleted) return;
		const commits = array(payload.commits);
		const touched = commits.some((c) =>
			[c.added, c.modified, c.removed].some(
				(paths) =>
					Array.isArray(paths) &&
					paths.some((path) => typeof path === "string" && (path === "flake.lock" || path.startsWith("quest/"))),
			),
		);
		if (!touched && commits.length < 20 && !(Number(payload.size) > commits.length) && !payload.forced) {
			const seeded = await exec(db, "SELECT 1 FROM quest_trees WHERE repository_id={id:UInt64} LIMIT 1", {
				param_id: String(self.id),
			});
			if (seeded.trim()) return;
		}
		const pushed = repo.pushed_at;
		if (typeof pushed !== "number" || !Number.isFinite(pushed))
			throw new Error("push payload lacks repository.pushed_at");
		await enqueueTree(self, string(payload.after), new Date(pushed * 1000).toISOString(), installation);
		return "queued" as const;
	};
}

// Smoke-checks a deploy on production against the version `wrangler deploy` just uploaded. Cloudflare's edge keeps
// serving the previous version for a few seconds after the upload returns, so each check waits until its route answers
// from the uploaded one, then must pass on that answer.
// Takes the path of the file wrangler's WRANGLER_OUTPUT_FILE_PATH wrote and the origin to check.
import { readFile } from "node:fs/promises";

const [file, origin] = process.argv.slice(2);
if (!file || !origin) throw new Error("usage: bun scripts/smoke.ts <wrangler output file> <origin>");

// One JSON entry per line; the deploy entry names the version the upload created.
const deploys = (await readFile(file, "utf8"))
	.split("\n")
	.filter((line) => line.trim() !== "")
	.map((line) => JSON.parse(line) as { type?: string; version_id?: string })
	.filter((entry) => entry.type === "deploy");
if (deploys.length !== 1 || !deploys[0].version_id) {
	throw new Error(`expected one deploy entry with a version_id in ${file}, found ${JSON.stringify(deploys)}`);
}
const expected = deploys[0].version_id;

// Rollout takes seconds; a route still answering from another version after this is a failed deploy, not a slow one.
const deadline = Date.now() + 120_000;

// Asks until the uploaded version answers, then requires `status` (200 unless given) with `body` if given. Only an answer
// from another version, which carries a different X-Worker-Version or none, is asked again.
async function check(
	path: string,
	{ body, status = 200, cache = false }: { body?: string; status?: number; cache?: boolean } = {},
): Promise<void> {
	for (;;) {
		let last: string;
		const res = await fetch(new URL(path, origin), {
			// No redirects, so the route itself must answer rather than whatever page it sends to.
			redirect: "manual",
			signal: AbortSignal.timeout(30_000),
		}).catch((err: unknown) => (err instanceof Error ? err.message : String(err)));
		if (typeof res === "string") {
			last = res;
		} else {
			const text = await res.text();
			// Once the cache route takes precedence, verify its response independently of the site's rollout.
			const cacheVersion = cache ? res.headers.get("X-Cache-Worker-Version") : null;
			const version = cacheVersion ?? res.headers.get("X-Worker-Version");
			last = `HTTP ${res.status} from version ${version}: ${text.slice(0, 200)}`;
			if (version === expected || cacheVersion) {
				if (res.status !== status || (body !== undefined && text !== body)) throw new Error(`${path} answered ${last}`);
				console.log(`${path} ok from version ${version}`);
				return;
			}
		}
		if (Date.now() >= deadline) throw new Error(`${path} still answers ${last} instead of version ${expected}`);
		await Bun.sleep(1000);
	}
}

// A Worker that deployed but throws on its first query fails the run. There is no rollback: D1 migrations don't undo.
// The rest ask at once once it serves the new version, each waiting out its own route's rollout.
// Signed out, the site redirects to sign-in, which reads the App from D1: a Worker that throws on its first query fails
// here, and one that answers 200 would be serving the site to anyone.
await check("/", { body: "", status: 302 });
await Promise.all([
	// The Nix cache answers on its own host. A narinfo no bucket holds is a 404 only once both public buckets answered
	// with their read keys; a key B2 rejects is a 500.
	check("https://nix.kixel.quest/nix-cache-info", {
		body: "StoreDir: /nix/store\nWantMassQuery: 1\nPriority: 41\n",
		cache: true,
	}),
	check(`https://nix.kixel.quest/${"0".repeat(32)}.narinfo`, { body: "Not Found", status: 404, cache: true }),
]);

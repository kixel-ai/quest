// The shared Nix binary cache at nix.kixel.quest, served from private Cloudflare R2 buckets:
//
//   nix-public-release   public release closures, kept forever
//   nix-public-ci        public CI closures, which a lifecycle rule expires 30 days after their last upload
//   nix-private-<owner>  an account's private repositories' closures, kept forever
//
//   /nix-cache-info               the public cache: both public buckets, for anyone
//   /<hash>.narinfo               signed path metadata, pointing into nar/
//   /nar/<filehash>.nar.<ext>     a compressed archive, named by its own hash
//   /private/...                  the reader's authorized private buckets, then the public buckets
//
// Each data center keeps the public narinfos and NARs it served in its Cache API, for as long as their Cache-Control
// says; it never keeps a private answer, nor a 206 answering a single byte Range, which is sliced from the whole copy.
//
// CI writes with its GitHub Actions OIDC token instead of a stored key (src/oidc.ts): `POST /push/upload` presigns a
// R2 `PUT` for each NAR, bound to the hash its key names, which the job uploads directly, since a Worker request body caps at 100 MB, then
// `POST /push/narinfo` has the Worker sign each path's metadata with the cache's key and store it, so no job ever
// holds an R2 write key or a signing key. `POST /push/missing` first names the paths a push must upload, so an unchanged
// closure uploads nothing. `POST /push/refresh` keeps the paths a public build reused in nix-public-ci by
// copying a path's NAR and narinfo onto themselves once either was uploaded over a week ago, which R2 stores as new
// uploads. Public tags write the release bucket, public branches write the CI bucket,
// and private or internal repositories write their owner's bucket.

import { type BucketKeys, bucket, type PublicBuckets } from "./nix/bucket";
import { missing, narinfo, type PushAccess, push, refresh, upload } from "./nix/push";
import { type ReadAccess, read } from "./nix/read";
import { json } from "./response";

type Env = BucketKeys<"NIX_R2_PUBLIC_RELEASE" | "NIX_R2_PUBLIC_CI"> & { NIX_SIGNING_KEY_PUBLIC: string };

/** Answers a request to the cache's host, with the admission and reporting `access` supplies. */
export async function serve(
	request: Request,
	env: Env,
	ctx: ExecutionContext,
	access: ReadAccess & PushAccess,
): Promise<Response> {
	const now = Date.now();
	const path = new URL(request.url).pathname;
	// Releases take priority because they never expire.
	const publicBuckets: PublicBuckets = [
		bucket(env, "NIX_R2_PUBLIC_RELEASE", "public-release", "nix-public-release", env.NIX_SIGNING_KEY_PUBLIC),
		bucket(env, "NIX_R2_PUBLIC_CI", "public-ci", "nix-public-ci", env.NIX_SIGNING_KEY_PUBLIC),
	];
	if (request.method === "POST") {
		if (path === "/push/upload") return push(request, publicBuckets, access, now, upload);
		if (path === "/push/narinfo") return push(request, publicBuckets, access, now, narinfo);
		if (path === "/push/refresh") return push(request, publicBuckets, access, now, refresh);
		if (path === "/push/missing") return push(request, publicBuckets, access, now, missing);
		return json({ error: "Not a push endpoint." }, 404);
	}
	if (request.method !== "GET" && request.method !== "HEAD") {
		return new Response("Method Not Allowed", { status: 405, headers: { Allow: "GET, HEAD, POST" } });
	}
	return read(request, path, publicBuckets, ctx, access, now);
}

import { boundedBytes } from "@kixel-ai/quest-protocol/http";
import { TASK_LOOKUP_BODY_LIMIT, TASK_UPLOAD_LIMIT } from "@kixel-ai/quest-protocol/task-cache";
import { nixCredential, orgsFor } from "./auth";
import { rulesets } from "./github";
import { mint } from "./mbx";
import { serve as serveNix } from "./nix";
import { type Bucket, bucket } from "./nix/bucket";
import { HOST } from "./nix/read";
import { admitOwner, nixTagExempt } from "./policy";
import { json, logError } from "./response";
import { tagGuarded } from "./tags";
import * as tasks from "./tasks";

const SITE = "kixel.quest";

/** Each `POST` route on `SITE`, with its body limit in bytes. */
const ROUTES = new Map([
	["/mbx/credentials", { limit: 1024, handle: mint }],
	["/tasks/lookup", { limit: TASK_LOOKUP_BODY_LIMIT, handle: tasks.lookup }],
	["/tasks/upload", { limit: TASK_UPLOAD_LIMIT, handle: tasks.upload }],
]);

async function serveSite(request: Request, env: Env, ctx: ExecutionContext, pathname: string): Promise<Response> {
	const route = request.method === "POST" ? ROUTES.get(pathname) : undefined;
	if (route === undefined) return json({ error: "Not Found" }, 404);
	try {
		const bytes = await boundedBytes(request, route.limit);
		if (bytes === null) return json({ error: `Over ${route.limit} bytes.` }, 413);
		let body: string;
		try {
			body = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
		} catch {
			return json({ error: "Not UTF-8." }, 400);
		}
		const ip = request.headers.get("cf-connecting-ip") ?? "";
		const authorization = request.headers.get("Authorization") ?? undefined;
		if (pathname === "/tasks/lookup")
			return await tasks.lookup(
				env,
				authorization,
				body,
				Date.now(),
				ctx,
				ip,
				request.headers.get("X-Quest-Cache-Caller") ?? undefined,
			);
		return await route.handle(env, authorization, body, Date.now(), ctx, ip);
	} catch (error) {
		logError(
			`Cache request failed: ${request.method} ${pathname} (ray ${request.headers.get("cf-ray") ?? "none"})`,
			error,
		);
		return json({ error: "Cache request failed." }, 500);
	}
}

// The lookup order is independent of the order in which token hashes are configured.
const PRIVATE_BUCKETS = [
	["kixel-ai", "NIX_R2_PRIVATE_KIXEL_AI", "NIX_SIGNING_KEY_PRIVATE_KIXEL_AI"],
	["kixelated", "NIX_R2_PRIVATE_KIXELATED", "NIX_SIGNING_KEY_PRIVATE_KIXELATED"],
	["moq-dev", "NIX_R2_PRIVATE_MOQ_DEV", "NIX_SIGNING_KEY_PRIVATE_MOQ_DEV"],
] as const;

function privateBucket(env: Env, [owner, prefix, key]: (typeof PRIVATE_BUCKETS)[number]): Bucket {
	return bucket(env, prefix, "private", `nix-private-${owner}`, env[key]);
}

async function readNix(env: Env, authorization: string | undefined): Promise<Bucket[] | Response> {
	const token = nixCredential(authorization);
	if (token !== null) {
		const owners = await orgsFor(env, token);
		if (owners.size > 0) {
			return PRIVATE_BUCKETS.filter(([owner]) => owners.has(owner)).map((spec) => privateBucket(env, spec));
		}
	}
	return new Response("Use an organization cache read token in Nix's netrc-file or as a bearer token.\n", {
		status: 401,
		headers: { "Cache-Control": "no-store", "WWW-Authenticate": `Basic realm="${HOST}"` },
	});
}

export default {
	async fetch(request, env, ctx) {
		const { hostname, pathname } = new URL(request.url);
		if (hostname === SITE) return serveSite(request, env, ctx, pathname);
		if (hostname !== HOST) return json({ error: "Not Found" }, 404);
		const report = (error: unknown) =>
			logError(
				`Nix cache request failed: ${request.method} ${pathname} (ray ${request.headers.get("cf-ray") ?? "none"})`,
				error,
			);
		let response: Response;
		try {
			response = await serveNix(request, env, ctx, {
				read: (authorization) => readNix(env, authorization),
				async push(claims) {
					const owner = admitOwner(env, claims);
					if (owner instanceof Response) return owner;
					const spec = claims.visibility === "public" ? undefined : PRIVATE_BUCKETS.find(([name]) => name === owner);
					return {
						privateBucket: spec === undefined ? undefined : privateBucket(env, spec),
						async tagGuarded() {
							if (nixTagExempt(owner, claims.ref)) return true;
							const api = await rulesets(env, { kind: "job", claims, owner });
							return tagGuarded(api, `/repos/${claims.repository}`, claims.ref);
						},
					};
				},
				lost: report,
			});
		} catch (error) {
			report(error);
			response = json({ error: "Nix cache request failed." }, 500);
		}
		response.headers.set("X-Cache-Worker-Version", env.VERSION.id);
		return response;
	},
} satisfies ExportedHandler<Env>;

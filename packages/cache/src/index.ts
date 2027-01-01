import { boundedBytes } from "@kixel-ai/quest-protocol/http";
import { TASK_LOOKUP_BODY_LIMIT, TASK_UPLOAD_LIMIT } from "@kixel-ai/quest-protocol/task-cache";
import { allowedOwner, nixCredential, orgsFor } from "./auth";
import { rulesets } from "./github";
import { mint } from "./mbx";
import * as nix from "./nix";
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

function privateBucket(env: Env, [owner, prefix, key]: (typeof PRIVATE_BUCKETS)[number]): nix.Bucket {
	return nix.bucket(env, prefix, "private", `nix-private-${owner}`, env[key]);
}

async function readNix(env: Env, authorization: string | undefined): Promise<nix.Bucket[] | Response> {
	const token = nixCredential(authorization);
	if (token !== null) {
		const owners = await orgsFor(env, token);
		if (owners.size > 0) {
			return PRIVATE_BUCKETS.filter(([owner]) => owners.has(owner)).map((spec) => privateBucket(env, spec));
		}
	}
	return new Response("Use an organization cache read token in Nix's netrc-file or as a bearer token.\n", {
		status: 401,
		headers: { "Cache-Control": "no-store", "WWW-Authenticate": `Basic realm="${nix.HOST}"` },
	});
}

export default {
	async fetch(request, env, ctx) {
		const { hostname, pathname } = new URL(request.url);
		if (hostname === SITE) return serveSite(request, env, ctx, pathname);
		if (hostname !== nix.HOST) return json({ error: "Not Found" }, 404);
		const report = (error: unknown) =>
			logError(
				`Nix cache request failed: ${request.method} ${pathname} (ray ${request.headers.get("cf-ray") ?? "none"})`,
				error,
			);
		let response: Response;
		try {
			response = await nix.serve(request, env, ctx, {
				read: (authorization) => readNix(env, authorization),
				async push(claims) {
					const owner = allowedOwner(env, claims.repository, claims.ownerId);
					if (owner === undefined) return json({ error: "This GitHub owner is not allowed to use the cache." }, 403);
					const spec = claims.visibility === "public" ? undefined : PRIVATE_BUCKETS.find(([name]) => name === owner);
					return {
						privateBucket: spec === undefined ? undefined : privateBucket(env, spec),
						async tagGuarded() {
							// These organizations restrict creation and updates through a shared ruleset
							// whose bypass list the installation can't read. Personal accounts have no such rule.
							if ((owner === "kixel-ai" || owner === "moq-dev") && /^refs\/tags\/v[^/]*$/.test(claims.ref)) return true;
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

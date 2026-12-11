import { TASK_LOOKUP_BODY_LIMIT, TASK_UPLOAD_LIMIT } from "@kixel-ai/quest-protocol/task-cache";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { allowedOwner, job, nixCredential, orgsFor } from "./auth";
import { rulesets } from "./github";
import { mint } from "./mbx";
import * as nix from "./nix";
import { json, logError } from "./response";
import { tagGuarded } from "./tags";
import * as tasks from "./tasks";

const SITE = "kixel.quest";
const app = new Hono<{ Bindings: Env }>();

app.onError((error, c) => {
	logError(`Cache request failed: ${c.req.method} ${c.req.path} (ray ${c.req.header("cf-ray") ?? "none"})`, error);
	return json({ error: "Cache request failed." }, 500);
});
app.notFound(() => json({ error: "Not Found" }, 404));

app.post("/mbx/credentials", async (c) => {
	const now = Date.now();
	const who = await job(c.env, c.req.header("Authorization"));
	if (who instanceof Response) return who;
	if (who.claims.visibility !== "public")
		return json({ error: "Only public repositories read the shared mbx cache." }, 403);
	return json(await mint(c.env, who.claims, now));
});

for (const [path, limit, handle] of [
	["/tasks/lookup", TASK_LOOKUP_BODY_LIMIT, tasks.lookup],
	["/tasks/upload", TASK_UPLOAD_LIMIT, tasks.upload],
] as const) {
	app.post(
		path,
		bodyLimit({ maxSize: limit, onError: () => json({ error: `Over ${limit} bytes.` }, 413) }),
		async (c) => {
			let body: string;
			try {
				body = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(await c.req.arrayBuffer());
			} catch {
				return json({ error: "Not UTF-8." }, 400);
			}
			return handle(c.env, c.req.header("Authorization"), body, Date.now(), c.executionCtx);
		},
	);
}

// The lookup order is independent of the order in which token hashes are configured.
const PRIVATE_BUCKETS = [
	["kixel-ai", "NIX_B2_PRIVATE_KIXEL_AI", "NIX_SIGNING_KEY_PRIVATE_KIXEL_AI"],
	["kixelated", "NIX_B2_PRIVATE_KIXELATED", "NIX_SIGNING_KEY_PRIVATE_KIXELATED"],
	["moq-dev", "NIX_B2_PRIVATE_MOQ_DEV", "NIX_SIGNING_KEY_PRIVATE_MOQ_DEV"],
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
		if (hostname === SITE) return app.fetch(request, env, ctx);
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
					if (owner === undefined)
						return json({ error: "This GitHub owner is not allowed to use the cache." }, 403);
					const spec =
						claims.visibility === "public" ? undefined : PRIVATE_BUCKETS.find(([name]) => name === owner);
					return {
						privateBucket: spec === undefined ? undefined : privateBucket(env, spec),
						async tagGuarded() {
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

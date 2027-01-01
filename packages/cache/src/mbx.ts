// Hosted jobs use R2 directly because some compilation artifacts exceed the Worker's body limit.
import { job, type Owners } from "./auth";
import { endpoint } from "./r2";
import { json, parseJson } from "./response";
import { discard } from "./s3";

/** The bucket every public repository's mbx shares, with its namespace split per runner platform, not per repository. */
const BUCKET = "mbx-public";

/** A minted key's life: the longest a GitHub-hosted job runs, so a leaked one expires on its own. */
const LIFETIME = 6 * 60 * 60;

/**
 * Events whose run on `main` executes only `main`'s code. `pull_request_target` runs there too, but on a PR's behalf, and
 * `workflow_dispatch` takes inputs, such as a revision to build, that no review covered.
 */
const WRITERS = new Set(["push", "schedule"]);

/** What a job gets: everything mbx's S3 remote needs. */
interface Credentials {
	bucket: string;
	endpoint: string;
	region: string;
	mode: "read-write" | "read-only";
	accessKeyId: string;
	secretAccessKey: string;
	sessionToken: string;
	/** When the session expires, ISO 8601. */
	expires: string;
}

type Env = Record<"NIX_R2_ENDPOINT" | "MBX_R2_PARENT_KEY_ID" | "MBX_R2_API_TOKEN", string>;

/** Mints a short-lived key for an admitted public repository's job. */
export async function mint(
	env: Env & Owners,
	authorization: string | undefined,
	text: string,
	now: number,
): Promise<Response> {
	const who = await job(env, authorization);
	if (who instanceof Response) return who;
	const { claims } = who;
	if (claims.visibility !== "public")
		return json({ error: "Only public repositories read the shared mbx cache." }, 403);

	// A bodyless POST leaves the decision to policy. Never treat a malformed restriction as permission to write.
	const mode = parseJson(text || "{}", (value) => {
		if (value !== null && typeof value === "object" && !Array.isArray(value)) {
			const keys = Object.keys(value);
			if (keys.length === 0) return "policy";
			if (keys.length === 1 && "mode" in value && value.mode === "read-only") return "read-only";
		}
		throw new Error('Expected {} or {"mode":"read-only"}.');
	});
	if (mode instanceof Response) return mode;
	// A protection rule on main means only reviewed code, or an admin, put the run there. Tags are left out, since mbx
	// turns its remote off for tag builds.
	const write = mode === "policy" && claims.ref === "refs/heads/main" && claims.protected && WRITERS.has(claims.event);
	const origin = endpoint(env.NIX_R2_ENDPOINT);
	const account = new URL(origin).hostname.split(".")[0];
	const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/r2/temp-access-credentials`, {
		method: "POST",
		// Give credential minting the same deadline as GitHub installation tokens.
		signal: AbortSignal.timeout(30_000),
		headers: {
			Authorization: `Bearer ${env.MBX_R2_API_TOKEN}`,
			"Content-Type": "application/json",
		},
		body: JSON.stringify({
			bucket: BUCKET,
			parentAccessKeyId: env.MBX_R2_PARENT_KEY_ID,
			permission: write ? "object-read-write" : "object-read-only",
			ttlSeconds: LIFETIME,
		}),
	});
	if (!res.ok) {
		await discard(res);
		throw new Error(`R2 temporary credentials request failed with HTTP ${res.status}`);
	}
	const { success, result } = await res.json<{
		success: boolean;
		result?: Pick<Credentials, "accessKeyId" | "secretAccessKey" | "sessionToken">;
	}>();
	if (
		success !== true ||
		!result ||
		![result.accessKeyId, result.secretAccessKey, result.sessionToken].every(
			(value) => typeof value === "string" && value.length > 0 && !/[\r\n]/.test(value),
		)
	)
		throw new Error("Invalid R2 temporary credentials");
	return json({
		bucket: BUCKET,
		endpoint: origin,
		region: "auto",
		mode: write ? "read-write" : "read-only",
		accessKeyId: result.accessKeyId,
		secretAccessKey: result.secretAccessKey,
		sessionToken: result.sessionToken,
		expires: new Date(now + LIFETIME * 1000).toISOString(),
	} satisfies Credentials);
}

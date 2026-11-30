// The shared public mbx Rust compilation cache: one B2 bucket, `mbx-public`, that mbx in public repositories' GitHub
// Actions jobs reads and writes over B2's S3 API directly, not through this Worker, since a cold build makes thousands
// of requests and some uploads pass the Worker's body cap. A job trades its Actions OIDC token (src/oidc.ts) here for a
// B2 application key minted for it alone, scoped to the bucket and expiring on its own, so no repository holds a key.

import * as oidc from "./oidc";

/** The bucket every public repository's mbx shares, with its namespace split per runner platform, not per repository. */
const BUCKET = "mbx-public";

/** `mbx-public`'s id, which `b2_create_key` scopes a key by; the minting key may not list buckets to look it up. */
const BUCKET_ID = "b3c56c69a44d1deda12c0a18";

/** B2's S3 endpoint and region for the bucket's `us-east-005` account. */
const ENDPOINT = "https://s3.us-east-005.backblazeb2.com";
const REGION = "us-east-005";

const AUTHORIZE = "https://api.backblazeb2.com/b2api/v4/b2_authorize_account";

/** A minted key's life: the longest a GitHub-hosted job runs, so a leaked one expires on its own. */
const LIFETIME = 6 * 60 * 60;

/** How long an account authorization is reused; B2's last 24 hours. */
const SESSION_AGE = 12 * 60 * 60 * 1000;

/** `HeadBucket`, which mbx's remote check makes, needs `listBuckets`; it lists only the bucket a scoped key names. */
const READ = ["listBuckets", "listFiles", "readFiles"];
/** No `deleteFiles`: the lifecycle expires what mbx writes, and an overwrite is a new version B2 drops a day later. */
const WRITE = [...READ, "writeFiles"];

/**
 * Events whose run on `main` executes only `main`'s code. `pull_request_target` runs there too, but on a PR's behalf, and
 * `workflow_dispatch` takes inputs, such as a revision to build, that no review covered.
 */
const WRITERS = new Set(["push", "schedule"]);

/** What a job gets: everything mbx's S3 remote needs. */
export interface Credentials {
	bucket: string;
	endpoint: string;
	region: string;
	mode: "read-write" | "read-only";
	accessKeyId: string;
	secretAccessKey: string;
	/** When B2 stops accepting the key, ISO 8601. */
	expires: string;
}

/** The answer to a request, for the route to send as JSON. */
export type Outcome = { status: 200; body: Credentials } | { status: 401 | 403 | 409; error: string };

let session: { apiUrl: string; accountId: string; token: string; at: number } | null = null;

/** An account authorization with the minting key (`MBX_B2_KEY*`), reused for {@link SESSION_AGE}. */
async function authorize(env: Env, now: number): Promise<NonNullable<typeof session>> {
	if (session !== null && now - session.at < SESSION_AGE) return session;
	const res = await fetch(AUTHORIZE, {
		headers: { Authorization: `Basic ${btoa(`${env.MBX_B2_KEY_ID}:${env.MBX_B2_KEY}`)}` },
	});
	if (!res.ok) throw new Error(`b2_authorize_account answered ${res.status}: ${(await res.text()).slice(0, 200)}`);
	const body = (await res.json()) as {
		accountId: string;
		authorizationToken: string;
		apiInfo: { storageApi: { apiUrl: string } };
	};
	session = {
		apiUrl: body.apiInfo.storageApi.apiUrl,
		accountId: body.accountId,
		token: body.authorizationToken,
		at: now,
	};
	return session;
}

/**
 * Mints a key for the job an Actions OIDC token names: read+write on a public repository's protected `main` started by
 * a trusted event, read-only on any other ref, and nothing for a private repository or one without the App.
 */
export async function credentials(env: Env, authorization: string | undefined, now: number): Promise<Outcome> {
	let claims: oidc.Claims;
	try {
		claims = await oidc.verify(authorization, now);
	} catch (err) {
		if (err instanceof oidc.Refused) return { status: 401, error: err.message };
		throw err;
	}
	if (claims.visibility !== "public") {
		return { status: 403, error: `Only public repositories read the shared mbx cache; ${claims.repository} is not.` };
	}
	// Under the account the App's installation is allowed for, since a transferred repository keeps its id.
	const row = await env.DB.prepare(
		`SELECT r.private FROM repositories r JOIN installations i ON i.id = r.installation_id
		JOIN accounts a ON a.github_id = i.account_id WHERE r.id = ?1 AND a.github_id = ?2`,
	)
		.bind(claims.repositoryId, claims.ownerId)
		.first<{ private: number }>();
	if (row === null) return { status: 403, error: `The Kixel Quest App is not installed on ${claims.repository}.` };
	if (row.private !== 0) {
		return { status: 409, error: `${claims.repository} changed visibility; ask again once Kixel Quest sees it.` };
	}

	// A protection rule on main means only reviewed code, or an admin, put the run there. Tags are left out, since mbx
	// turns its remote off for tag builds.
	const write = claims.ref === "refs/heads/main" && claims.protected && WRITERS.has(claims.event);
	const b2 = await authorize(env, now);
	const res = await fetch(`${b2.apiUrl}/b2api/v4/b2_create_key`, {
		method: "POST",
		headers: { Authorization: b2.token, "Content-Type": "application/json" },
		body: JSON.stringify({
			accountId: b2.accountId,
			// Names the repository, so `b2_list_keys` shows who holds each live key.
			keyName: `mbx-${claims.repositoryId}-${write ? "rw" : "ro"}`,
			capabilities: write ? WRITE : READ,
			bucketIds: [BUCKET_ID],
			validDurationInSeconds: LIFETIME,
		}),
	});
	if (!res.ok) {
		// B2 refused the session, such as after the minting key was rotated, so the next request starts anew. Any other
		// failure, such as a 503 while B2 sheds load, keeps it rather than adding an authorization to every retry.
		if (res.status === 401) session = null;
		throw new Error(`b2_create_key answered ${res.status}: ${(await res.text()).slice(0, 200)}`);
	}
	const key = (await res.json()) as { applicationKeyId: string; applicationKey: string; expirationTimestamp: number };
	return {
		status: 200,
		body: {
			bucket: BUCKET,
			endpoint: ENDPOINT,
			region: REGION,
			mode: write ? "read-write" : "read-only",
			accessKeyId: key.applicationKeyId,
			secretAccessKey: key.applicationKey,
			expires: new Date(key.expirationTimestamp).toISOString(),
		},
	};
}

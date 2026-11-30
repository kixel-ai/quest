import { env } from "cloudflare:test";
import { randomToken, sha256 } from "../src/crypto";

/** Issues the person a record token, as approving a `quest login` code does. */
export async function issue(githubId: number, label: string, now: number): Promise<string> {
	const token = randomToken();
	const issued = await env.DB.prepare(
		"INSERT INTO record_tokens (hash, github_id, label, created_at) SELECT ?1, github_id, ?3, ?4 FROM people WHERE github_id = ?2",
	)
		.bind(await sha256(token), githubId, label, now)
		.run();
	if (issued.meta.changes !== 1) throw new Error(`nobody ${githubId} signed in`);
	return token;
}

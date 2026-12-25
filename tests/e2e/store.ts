// The server the schema suites query: `/api/query` and ingest over a leased database holding two sessions.

import { afterAll, beforeAll } from "bun:test";
import { createHash } from "node:crypto";
import { ingestTokens, tokenDigests } from "@kixel-ai/quest-server/auth";
import { routes } from "@kixel-ai/quest-server/main";
import { type Connection, insert, rows } from "@kixel-ai/quest-server/shared/clickhouse";
import { sharedClickHouse } from "@kixel-ai/quest-server/test/clickhouse";
import { session } from "@kixel-ai/quest-server/test/seed";

export const TOKEN = "query-token";
export const digest = (token: string) => createHash("sha256").update(token).digest("hex");

export let db: Connection;
export let reader: Connection;
export let origin: string;

/** Rows of `sql` as the read-only user, as `/api/query` would run it. */
export const read = <T = Record<string, unknown>>(sql: string) => rows<T>(reader, sql);

/** Start the server over clean tables before the calling file's tests, and stop it after them. */
export function serveStore(): void {
	let http: ReturnType<typeof Bun.serve>;
	beforeAll(async () => {
		({ db, reader } = await sharedClickHouse());
		await insert(db, "sessions", [
			session({ repository: "query/sessions", session: "query-a", cost: 1.5 }),
			session({ repository: "query/sessions", session: "query-b", cost: 2 }),
		]);
		http = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			...routes({
				query: { readonly: reader, tokens: tokenDigests(`${digest("other")},${digest(TOKEN)}`) },
				// An ingest token is not a query token.
				ingest: {
					db,
					tokens: ingestTokens(`kixelated:1@workstation=${digest("ingest-token")}`),
					oidc: null,
					now: Date.now,
				},
			}),
		});
		origin = http.url.origin;
	});
	afterAll(async () => {
		await http?.stop(true);
	});
}

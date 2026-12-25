// What the ingest endpoints share once a post is authorized: their configuration, the repositories the App admits, and
// whether GitHub says a poster can push to one.

import { json } from "@kixel-ai/quest-protocol/http";
import type { IngestToken } from "./auth";
import type { Poster } from "./endpoint";
import type { Claims } from "./oidc";
import { type Connection, rows as query } from "./shared/clickhouse";
import type { PushCheck } from "./shared/github";

/** What the handler needs. */
export interface IngestConfig {
	/** ClickHouse as a user that may insert. */
	db: Connection;
	tokens: IngestToken[];
	/** Absent until the GitHub App is provisioned. Reviews with runs must retry then. */
	canPush?: (check: PushCheck) => Promise<boolean>;
	/** Absent until the GitHub App is provisioned. Mints a read-only token scoped to one repository. */
	readToken?: (
		installation: number,
		repository: number,
		now?: number,
		/** The hex SHA-256 of a token GitHub answered 401, never handed out again. */
		rejected?: string,
	) => Promise<{ token: string; expiresAt: string }>;
	/** Digests authorized for task cache events only. */
	taskCacheTokens?: Buffer[];
	/** The `person@host` identities trusted for queue snapshots and landing evidence. */
	queueSenders?: ReadonlySet<string>;
	/** Record, after the post is answered, the breakages of the fixes its trusted queue landings show landed. */
	landed?: () => void;
	/** GitHub Actions OIDC, or null to accept static tokens alone. */
	oidc: {
		verify(token: string): Promise<Claims>;
		/** The lowercase owners whose repositories' jobs may post. */
		owners: string[];
	} | null;
	now(): number;
}

/** An error answer. */
export const refuse = (status: number, error: string, headers: Record<string, string> = {}) =>
	json(status, { error }, headers);

/** The App's current names and IDs, excluding a name another repository has taken over. */
export async function repositories(db: Connection) {
	const eligible = await query<{ name: string; repository_id: number; installation: number }>(
		db,
		`SELECT name, repository_id, installation FROM v_repositories
		INNER JOIN (
			SELECT repository_id, argMax(installation, at) AS installation FROM app_repositories FINAL
			WHERE admitted GROUP BY repository_id
		) AS current USING (repository_id)
		WHERE name = shown ORDER BY name`,
		{ output_format_json_quote_64bit_integers: "0" },
	);
	return new Map(eligible.map((row) => [row.name, row]));
}

/** Refuse `poster` unless GitHub says now that they can push to `admitted`, a repository of {@link repositories}. */
export async function writerAccess(
	poster: Poster,
	admitted: { repository_id: number; installation: number } | undefined,
	config: IngestConfig,
): Promise<Response | null> {
	if (!admitted || poster.kind !== "token" || !poster.sender.githubId) return refuse(403, "writer access required");
	if (!config.canPush) return refuse(503, "GitHub App unavailable");
	try {
		const verified = await config.canPush({
			installation: admitted.installation,
			repository: admitted.repository_id,
			sender: poster.sender.githubId,
			now: config.now(),
			fresh: true,
		});
		return verified ? null : refuse(403, "writer access required");
	} catch (error) {
		console.error("Cannot confirm writer access", {
			repository_id: admitted.repository_id,
			installation: admitted.installation,
			sender: poster.sender.githubId,
			error,
		});
		return refuse(503, "GitHub could not confirm push access");
	}
}

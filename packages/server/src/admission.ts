// What the ingest endpoints share once a post is authorized: their configuration, the repositories the App admits, and
// whether GitHub says a poster can push to one.

import { json } from "@kixel-ai/quest-protocol/http";
import type { BrokerToken, IngestToken } from "./auth";
import type { Poster } from "./endpoint";
import type { Claims } from "./oidc";
import { type Connection, rows as query } from "./shared/clickhouse";
import type { PushCheck } from "./shared/github";
import { AllAppsExhaustedError, type ReadTokenOptions } from "./shared/read-token-pool";

/** What the handler needs. */
export interface IngestConfig {
	/** ClickHouse as a user that may insert. */
	db: Connection;
	tokens: IngestToken[];
	/** The only tokens {@link readToken} answers. Absent for none. */
	brokerTokens?: BrokerToken[];
	/** Absent until the GitHub App is provisioned. Every post naming a repository must retry then. */
	canPush?: (check: PushCheck) => Promise<boolean>;
	/** Absent until the GitHub App is provisioned. Mints a read-only token scoped to one repository. */
	readToken?: (
		installation: number,
		repository: number,
		now?: number,
		/** The hex SHA-256 of a token GitHub answered 401, to replace unless it was itself just minted for that reason. */
		rejected?: string,
		/** Optional repository name and rate-limit exhaustion feedback for multi-App rotation. */
		options?: ReadTokenOptions,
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
		/** The account ID of each lowercase owner whose repositories' jobs may post. */
		owners: ReadonlyMap<string, number>;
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

/** The repositories of {@link repositories}' rows a check names. */
export interface Admitted {
	repository_id: number;
	installation: number;
}

/**
 * The IDs of the repositories in `asked` that `poster` can push to, by answers GitHub may have given minutes ago, and
 * the failures of the checks it could not answer.
 */
export async function pushAccess(poster: Poster, asked: Admitted[], config: IngestConfig) {
	const { canPush } = config;
	const now = config.now();
	const checked = await Promise.allSettled(
		[...new Map(asked.map((each) => [each.repository_id, each])).values()].map(async (each) => {
			if (!canPush || poster.kind !== "token") throw new Unconfirmed("no GitHub App or uploader ID");
			const { repository_id: repository, installation } = each;
			const sender = poster.sender.githubId;
			const allowed = await canPush({ installation, repository, sender, now }).catch((cause: unknown) => {
				throw new Unconfirmed(`repository ${repository}, installation ${installation}, sender ${sender}`, { cause });
			});
			return allowed ? [repository] : [];
		}),
	);
	return {
		allowed: new Set(checked.flatMap((check) => (check.status === "fulfilled" ? check.value : []))),
		failures: checked.flatMap((check) => (check.status === "rejected" ? [check.reason as Unconfirmed] : [])),
	};
}

/** {@link pushAccess}'s repositories, failing when GitHub cannot say for one, as {@link unconfirmed} answers. */
export async function writable(poster: Poster, asked: Admitted[], config: IngestConfig): Promise<Set<number>> {
	const { allowed, failures } = await pushAccess(poster, asked, config);
	if (failures[0]) throw failures[0];
	return allowed;
}

/** GitHub could not say whether a poster can push to a repository. */
export class Unconfirmed extends Error {}

/** Answer an {@link Unconfirmed} check, which the sender retries. */
export function unconfirmed(error: Unconfirmed): Response {
	console.error("Cannot confirm the uploader's push access", error);
	return refuse(503, "GitHub could not confirm push access; retry later", { "Retry-After": "60" });
}

/** Refuse `poster` unless GitHub confirms that they can push to `admitted`, a repository of {@link repositories}. */
export async function writerAccess(
	poster: Poster,
	admitted: Admitted | undefined,
	config: IngestConfig,
	brokerRepository?: string,
	fresh = true,
): Promise<Response | null> {
	if (!admitted || poster.kind !== "token") return refuse(403, "writer access required");
	if (!config.canPush) return refuse(503, "GitHub App unavailable");
	try {
		const verified = await config.canPush({
			installation: admitted.installation,
			repository: admitted.repository_id,
			...(brokerRepository === undefined ? {} : { repositoryName: brokerRepository }),
			sender: poster.sender.githubId,
			now: config.now(),
			fresh,
		});
		return verified ? null : refuse(403, "writer access required");
	} catch (error) {
		// Only the token broker reports a reset. Keep batch refusals as values so a permanent denial wins.
		if (brokerRepository !== undefined && error instanceof AllAppsExhaustedError) throw error;
		console.error("Cannot confirm writer access", {
			repository_id: admitted.repository_id,
			installation: admitted.installation,
			sender: poster.sender.githubId,
			error,
		});
		return refuse(503, "GitHub could not confirm push access");
	}
}

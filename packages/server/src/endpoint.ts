// The shape of an endpoint module, src/endpoints/<kind>.ts. Each holds one endpoint's whole server side, and imports only
// what endpoints share, never another endpoint or the registry (src/registry.ts), so the `server-skew` check can load one
// from another commit's tree by its `path` and `parse` alone.

import type { DecisionUpload } from "@kixel-ai/quest-core/decisions";
import type { RecordUpload } from "@kixel-ai/quest-core/record";
import type { ReviewUpload } from "@kixel-ai/quest-core/reviews";
import type { CiUpload } from "@kixel-ai/quest-protocol/ci";
import type { HoldUpload } from "@kixel-ai/quest-protocol/ingest/holds";
import type { MergeUpload } from "@kixel-ai/quest-protocol/ingest/merges";
import type { QueueUpload } from "@kixel-ai/quest-protocol/queue";
import type { Sender } from "./auth";
import type { Claims } from "./oidc";
import type { Rows } from "./rows";

/** What every endpoint module exports: its side of the wire contract. */
export interface EndpointSpec {
	/** The path its senders post to. */
	path: string;
	/** Check a post's body with the core parser its sender checks against; `now` is the receipt time, epoch ms. */
	parse(body: unknown, now: number): unknown;
}

/** An endpoint storing rows, which src/ingest.ts serves. */
export interface IngestSpec<P extends Poster = TokenPoster> extends EndpointSpec {
	ingest: Ingest<P>;
}

/** A holder of a static ingest token. */
export type TokenPoster = { kind: "token"; sender: Sender };

/** Who authorized a post. */
export type Poster = TokenPoster | { kind: "oidc"; claims: Claims };

/** A post's rows and the upload naming the repositories its sender must be able to push to before any is stored. */
export interface Post {
	rows: Rows;
	admit: RecordUpload | MergeUpload | ReviewUpload | HoldUpload | QueueUpload | CiUpload | DecisionUpload | null;
}

/** How a post arrived. */
export interface Receipt<P extends Poster> {
	poster: P;
	/** The receipt time, epoch ms. */
	now: number;
	/** The `person@host` identities trusted for queue snapshots and landing evidence. */
	queueSenders?: ReadonlySet<string>;
}

/** An endpoint's post from its body, or the reason it refused the poster. */
export type Ingest<P extends Poster = TokenPoster> = (body: unknown, receipt: Receipt<P>) => Post | string;

/** How far a sender's clock may run ahead. The latest time wins replacement, so a further one would pin its row. */
export const CLOCK_SKEW = 5 * 60_000;

/** Rows any token's holder may store, or a trusted one. */
export const open = (rows: Rows): Post => ({ rows, admit: null });

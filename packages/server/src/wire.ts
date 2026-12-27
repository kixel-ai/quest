// The wire contract: the path and core parser each `/ingest/*` endpoint checks a post's body with before mapping it to
// rows, from its module in src/endpoints/. Senders (the CLI, CI, the `quest land` daemon, and the cache Worker) and this
// server deploy separately, so the `server-skew` check (scripts/check-skew.ts) runs a merge base's endpoints against this
// tree's payloads and back.

import type { INGEST, IngestKind } from "@kixel-ai/quest-protocol/ingest";
import type { PR_STATE } from "@kixel-ai/quest-protocol/pr-state";
import type { TASK_CACHE_EVENTS_PATH } from "@kixel-ai/quest-protocol/task-cache";
import type { EndpointSpec, IngestSpec } from "./endpoint";
import * as registry from "./registry";

/** Each endpoint's module, by the kind of post it takes. */
export const ENDPOINTS = registry satisfies {
	[K in IngestKind]: IngestSpec & { path: (typeof INGEST)[K]["path"] };
} & {
	"task-cache": EndpointSpec & { path: typeof TASK_CACHE_EVENTS_PATH; admission: "cache-token"; rateLimit: "none" };
	"pr-state": EndpointSpec & { path: typeof PR_STATE.path; admission: "push-access"; rateLimit: "github" };
};

/** An endpoint the wire contract covers. */
export type Endpoint = keyof typeof ENDPOINTS;

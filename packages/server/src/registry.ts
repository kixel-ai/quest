// Every ingest endpoint, one sorted line each; src/wire.ts fails tsc when one is missing.

export * as alerts from "./endpoints/alerts";
export * as ci from "./endpoints/ci";
export * as decisions from "./endpoints/decisions";
export * as heartbeats from "./endpoints/heartbeats";
export * as holds from "./endpoints/holds";
export * as "host-metrics" from "./endpoints/host-metrics";
export * as merges from "./endpoints/merges";
export * as "pr-state" from "./endpoints/pr-state";
export * as queue from "./endpoints/queue";
export * as quota from "./endpoints/quota";
export * as records from "./endpoints/records";
export * as reviews from "./endpoints/reviews";
export * as "subscription-quota" from "./endpoints/subscription-quota";
export * as "task-cache" from "./endpoints/task-cache";

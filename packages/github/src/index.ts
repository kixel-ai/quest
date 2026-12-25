// Quest's GitHub readers for a host with no checkout or git: a PR's status as `quest status` reads
// it, the `quest review` status that counts for a head as the land gate reads it, the claims on quest branches as
// `quest start` decides them, and `ago`, the "3 hours ago" formatter. The caller supplies `fetch` and the token
// through `GitHubDependencies`; the read types are `quest/core`'s.

export { held } from "./claims";
export { GitHub, type GitHubDependencies } from "./client";
export type { Needs } from "./status";

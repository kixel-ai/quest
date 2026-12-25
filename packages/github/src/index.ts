// Quest's GitHub readers for a host with no checkout, git, or Node APIs, such as a Worker: a PR's status as `quest status` reads
// it, the `quest review` status that counts for a head as the land gate reads it, the claims on quest branches as
// `quest start` decides them, and `ago`, the "3 hours ago" formatter. The caller supplies `fetch` and the token
// through `GitHubDependencies`; the read types are `quest/core`'s.

export { claimBranches, held, landedComment, openPullRequests } from "./claims";
export {
	GitHub,
	GitHubDeadline,
	type GitHubDependencies,
	GitHubGraphQLError,
	type GitHubReadDependencies,
	reading,
} from "./client";
export { ago, type HoldReport } from "./hold";
export { type Counted, countedReview, type ReviewStatus, reviewStatuses } from "./review-trust";
export { type BaseNeeds, type Known, type Needs, pullRequestStatus, pullRequestStatuses, requiredOf } from "./status";

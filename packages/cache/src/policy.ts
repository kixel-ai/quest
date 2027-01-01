// What each authenticated caller may do with the Nix, task, and mbx caches. Every function here is pure: src/auth.ts
// and src/oidc.ts establish who is calling, and src/tags.ts reads GitHub's rulesets.

import { type TaskScope, type TaskVisibility, taskCacheTrusted } from "@kixel-ai/quest-protocol/task-cache";
import type { Claims } from "./oidc";
import { json } from "./response";

export interface Owners {
	GITHUB_OWNER_IDS: Record<string, number>;
}

/** A verified GitHub Actions job of an allowed owner. */
export interface Job {
	kind: "job";
	claims: Claims;
	owner: string;
}

export type Caller = Job | { kind: "anonymous" } | { kind: "reader"; orgs: Set<string> } | { kind: "runner" };

/** The owning organization of an admitted name or signed GitHub job. */
export function allowedOwner(env: Owners, repository: string, ownerId?: number): string | undefined {
	const owner = repository.slice(0, repository.indexOf("/")).toLowerCase();
	if (!Object.hasOwn(env.GITHUB_OWNER_IDS, owner)) return undefined;
	return ownerId === undefined || env.GITHUB_OWNER_IDS[owner] === ownerId ? owner : undefined;
}

/** The owner of a verified job, whose name and signed account ID must both be on the allowlist, else the refusal. */
export function admitOwner(env: Owners, claims: Claims): string | Response {
	return (
		allowedOwner(env, claims.repository, claims.ownerId) ??
		json({ error: "This GitHub owner is not allowed to use the cache." }, 403)
	);
}

/** Internal repositories use the private bucket too. */
const visibilityOf = (claims: Claims): TaskVisibility => (claims.visibility === "public" ? "public" : "private");

/** The Nix caches, each of which one kind of push writes. */
export type NixCache = "public-release" | "public-ci" | "private";

const NIX_PUBLISHER = ".github/workflows/nix-cache.yml";

/**
 * Quest's shared publisher, which a repository's own NIX_PUBLISHER may call, at a commit, a `v*` release tag, or `main`.
 * Another branch is any writer's to push. Only the owner and repository names are case-insensitive.
 */
const SHARED_REPOSITORY = "kixel-ai/quest";
const SHARED_PUBLISHER =
	/^\/\.github\/workflows\/nix-cache-publish\.yml@(?:[0-9a-f]{40}|refs\/tags\/v[^/]+|refs\/heads\/main)$/;

/** Events that may write. `pull_request_target` and `workflow_run` can act on a PR. */
const NIX_EVENTS = new Set(["push", "schedule", "workflow_dispatch", "release"]);

/** What follows `repository`, named in any case, in a workflow ref, or undefined when it names another repository. */
function within(workflow: string | undefined, repository: string): string | undefined {
	if (workflow?.slice(0, repository.length).toLowerCase() !== repository.toLowerCase()) return undefined;
	return workflow.slice(repository.length);
}

/** The Nix cache a job may push to, and whether {@link admitNixTag} must also pass its tag, else the refusal. */
export function admitNixPush(claims: Claims): { cache: NixCache; tag: boolean } | Response {
	// The run must start in the repository's own publisher, and its job be defined there or in Quest's shared one.
	const own = (workflow: string | undefined) =>
		within(workflow, claims.repository) === `/${NIX_PUBLISHER}@${claims.ref}`;
	const shared = SHARED_PUBLISHER.test(within(claims.jobWorkflowRef, SHARED_REPOSITORY) ?? "");
	if (!own(claims.workflowRef) || !(own(claims.jobWorkflowRef) || shared)) {
		return json(
			{
				error:
					`Only ${claims.repository}/${NIX_PUBLISHER} at ${claims.ref} may push to the Nix cache, directly or by calling ` +
					`${SHARED_REPOSITORY}'s nix-cache-publish.yml at a full commit SHA, a v* tag, or main.`,
			},
			403,
		);
	}
	const tag = claims.ref.startsWith("refs/tags/");
	// Until private repositories rename the `release` branch they deploy from to `stable`: their hosts accept only paths
	// this cache signed. A public one publishes releases from its tags.
	const deployed = claims.ref === "refs/heads/release" && claims.visibility !== "public";
	const ref = claims.ref === "refs/heads/main" || claims.ref === "refs/heads/stable" || deployed || tag;
	if (!ref || !claims.protected || !NIX_EVENTS.has(claims.event)) {
		return json(
			{
				error: `Only a protected main, stable, private release, or tag run started by ${[...NIX_EVENTS].join(", ")} pushes to the Nix cache.`,
			},
			403,
		);
	}
	return { cache: claims.visibility !== "public" ? "private" : tag ? "public-release" : "public-ci", tag };
}

/** Whether `owner`'s tag `ref` is known to be guarded by a ruleset the App cannot fully read. */
export function nixTagExempt(owner: string, ref: string): boolean {
	// These organizations restrict creation and updates through a shared ruleset
	// whose bypass list the installation can't read. Personal accounts have no such rule.
	return (owner === "kixel-ai" || owner === "moq-dev") && /^refs\/tags\/v[^/]*$/.test(ref);
}

/** The refusal of a push from a tag that no ruleset guards, or null. */
export function admitNixTag(claims: Claims, guarded: boolean): Response | null {
	// `ref_protected` is also true for a tag a rule guards only against deletion, which any writer could create.
	if (guarded) return null;
	return json(
		{
			error:
				`${claims.ref} pushes to the Nix cache only once an active ruleset of ${claims.repository} restricts ` +
				"both creating and updating it, and lets only owners, the Admin and Maintain roles, and Apps other " +
				"than GitHub Actions bypass it (a ruleset whose bypass list the App cannot read, as an organization's, counts for none).",
		},
		403,
	);
}

/** The refusal of a caller that may never record a task pass, or null for one {@link admitTask} decides. */
export function admitTaskWriter(who: Caller): Response | null {
	if (who.kind === "reader") return json({ error: "Organization tokens may read passes only." }, 403);
	if (who.kind === "anonymous") return json({ error: "Recording a pass requires an Actions or runner token." }, 401);
	return null;
}

/** The visibility whose bucket a caller may use for this request, else the refusal. */
export function admitTask(
	env: Owners,
	who: Caller,
	scope: TaskScope & { visibility?: TaskVisibility },
	write: boolean,
): { visibility: TaskVisibility } | Response {
	const { repository, visibility } = scope;
	const owner = allowedOwner(env, repository);
	const unknown = () => json({ error: `No task results for ${repository} that this caller may read.` }, 404);
	if (owner === undefined) return unknown();
	if (who.kind === "runner") {
		if (visibility === undefined) return json({ error: "Runner requests require visibility." }, 400);
		return { visibility };
	}
	if (who.kind === "job") {
		const { claims } = who;
		if (claims.repository.toLowerCase() !== repository) {
			return json({ error: `An Actions token of ${claims.repository} reaches only its own passes.` }, 403);
		}
		const signed = visibilityOf(claims);
		if (visibility !== undefined && visibility !== signed) {
			return json({ error: `Request visibility does not match the Actions token for ${repository}.` }, 409);
		}
		if ((write || signed === "private") && !taskCacheTrusted(claims)) {
			return json(
				{
					error:
						"Only a protected push or schedule on main, nightly, or stable, or a protected push to quest-queue/<main|nightly|stable>/candidate, may write or read private passes with OIDC.",
				},
				403,
			);
		}
		return { visibility: signed };
	}
	if (visibility === "private") {
		return who.kind === "reader" && who.orgs.has(owner) ? { visibility } : unknown();
	}
	return { visibility: "public" };
}

/**
 * Events whose run on `main` executes only `main`'s code. `pull_request_target` runs there too, but on a PR's behalf, and
 * `workflow_dispatch` takes inputs, such as a revision to build, that no review covered.
 */
const MBX_WRITERS = new Set(["push", "schedule"]);

/** Whether a job may write the shared mbx cache or only read it, else the refusal. */
export function admitMbx(claims: Claims): "read-write" | "read-only" | Response {
	if (claims.visibility !== "public")
		return json({ error: "Only public repositories read the shared mbx cache." }, 403);
	// A protection rule on main means only reviewed code, or an admin, put the run there. Tags are left out, since mbx
	// turns its remote off for tag builds.
	const write = claims.ref === "refs/heads/main" && claims.protected && MBX_WRITERS.has(claims.event);
	return write ? "read-write" : "read-only";
}

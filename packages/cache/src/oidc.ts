// The cache audience's Actions token claims: the repository, ref, and event a cache request acts for.

import * as oidc from "@kixel-ai/quest-protocol/oidc";
import { json, logError } from "./response";

/** What a verified token says of its job. */
export interface Claims {
	/** `owner/name`. */
	repository: string;
	repositoryId: number;
	/** The owning account's id, which a transfer changes though the repository's id stays. */
	ownerId: number;
	/** `public`, `private`, or `internal`. */
	visibility: string;
	/** The full ref the job ran on, such as `refs/heads/main` or `refs/tags/v1`. */
	ref: string;
	/** Whether a branch or tag protection rule covers `ref`, so only reviewed code or an admin could put a run there. */
	protected: boolean;
	/** The event that started the workflow, such as `push`. */
	event: string;
	/** The calling workflow and the workflow defining the job, required only for Nix pushes. */
	workflowRef?: string;
	jobWorkflowRef?: string;
}

function claims(payload: Record<string, unknown>): Claims {
	const { repository, repository_id, repository_owner_id, repository_visibility, ref, ref_protected, event_name } =
		payload;
	const id = (value: unknown) =>
		typeof value === "string" && /^[1-9][0-9]*$/.test(value) && Number.isSafeInteger(Number(value));
	if (
		typeof repository !== "string" ||
		!/^[a-z0-9-]+\/[a-z0-9._-]+$/i.test(repository) ||
		/[\/]\.\.?$/.test(repository) ||
		!id(repository_id) ||
		!id(repository_owner_id) ||
		(repository_visibility !== "public" &&
			repository_visibility !== "private" &&
			repository_visibility !== "internal") ||
		typeof ref !== "string" ||
		(ref_protected !== "true" && ref_protected !== "false") ||
		typeof event_name !== "string"
	) {
		throw new oidc.Refused("the token lacks a repository, ref, or event");
	}
	return {
		repository,
		repositoryId: Number(repository_id),
		ownerId: Number(repository_owner_id),
		visibility: repository_visibility,
		ref,
		protected: ref_protected === "true",
		event: event_name,
		workflowRef: typeof payload.workflow_ref === "string" ? payload.workflow_ref : undefined,
		jobWorkflowRef: typeof payload.job_workflow_ref === "string" ? payload.job_workflow_ref : undefined,
	};
}

// One isolate's verifier, so GitHub's keys are cached across the requests it serves.
const token = oidc.verifier({ audience: oidc.OIDC_AUDIENCE, claims });

/**
 * The job a bearer `authorization` holding an Actions token names, once GitHub's signature and its claims check out,
 * else the answer to send: 401 for a refused token, 503 to retry while GitHub's keys cannot settle it.
 */
export async function verify(authorization: string | undefined): Promise<Claims | Response> {
	const bearer = /^Bearer (\S+)$/.exec(authorization ?? "")?.[1];
	if (bearer === undefined)
		return json({ error: "expected `Authorization: Bearer <GitHub Actions OIDC token>`" }, 401);
	try {
		return await token(bearer);
	} catch (err) {
		if (err instanceof oidc.Refused) return json({ error: err.message }, 401);
		if (!(err instanceof oidc.Unavailable)) throw err;
		logError("verifying an OIDC token failed", err);
		return json({ error: "GitHub's OIDC keys cannot check this token now; retry shortly." }, 503, {
			"Retry-After": "60",
		});
	}
}

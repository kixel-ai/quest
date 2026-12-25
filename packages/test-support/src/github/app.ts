// The App: its tokens, installation, and repositories.

import { type Grant, json, notFound, type Route, unauthorized } from "./route";
import { defaultOf, methodsOf, type Repo, roleOf, type World } from "./world";

const restRepo = (world: World, repo: Repo) => ({
	id: repo.id,
	name: repo.name,
	owner: { login: repo.owner, id: world.owner },
	private: !!repo.private,
	visibility: repo.private ? "private" : "public",
	default_branch: defaultOf(repo),
	archived: !!repo.archived,
	disabled: false,
	license: repo.license === null ? null : { spdx_id: repo.license ?? "MIT" },
	allow_squash_merge: methodsOf(repo).includes("squash"),
	allow_merge_commit: methodsOf(repo).includes("merge"),
	allow_rebase_merge: methodsOf(repo).includes("rebase"),
	allow_auto_merge: true,
});

/** The repositories an installation token may name, by `owner/name`. */
function grant(world: World, installation: number, input: { repository_ids?: number[]; repositories?: string[] }) {
	if (installation !== world.installation) return null;
	const names = (input.repositories ?? []).map((name) => {
		const repo = world.repos.find((r) => r.name === name);
		return repo && `${repo.owner}/${repo.name}`;
	});
	const ids = (input.repository_ids ?? []).map((id) => {
		const repo = world.repos.find((r) => r.id === id);
		return repo && `${repo.owner}/${repo.name}`;
	});
	const all = [...names, ...ids];
	return all.length && all.every(Boolean) ? new Set(all as string[]) : null;
}

/** Mint an installation token, and record what it grants. */
export function mintToken(
	world: World,
	grants: Map<string, Grant>,
	path: string,
	method: string,
	app: boolean,
	body: Route["body"],
): Response | null {
	const mint = path.match(/^\/app\/installations\/(\d+)\/access_tokens$/);
	if (mint && method === "POST") {
		if (!app) return unauthorized();
		const repositories = grant(world, Number(mint[1]), body);
		if (!repositories) return json({ message: "Repository not in this installation" }, 422);
		const minted_token = `fake-installation-token-${grants.size + 1}`;
		grants.set(minted_token, { repositories, permissions: body.permissions ?? {} });
		return json({ token: minted_token, permissions: body.permissions }, 201);
	}
	return null;
}

/** A repository by its ID, which a rename keeps. */
export function repositoryById(world: World, path: string, scope: Grant | undefined): Response | null {
	const byId = path.match(/^\/repositories\/(\d+)$/);
	if (byId) {
		const found = world.repos.find((r) => r.id === Number(byId[1]));
		if (!found || !scope?.repositories.has(`${found.owner}/${found.name}`)) return notFound();
		return json({ full_name: `${found.owner}/${found.name}` });
	}
	return null;
}

/** The App's installation on one repository, which only the App itself reads. */
export function installation(world: World, repo: Repo | null | undefined, app: boolean): Response {
	if (!app) return unauthorized();
	if (!repo) return notFound();
	const permissions = {
		...Object.fromEntries(
			["metadata", "contents", "issues", "pull_requests", "checks", "statuses"].map((p) => [p, "write"]),
		),
		...Object.fromEntries(["administration", "secrets", "actions", "environments"].map((p) => [p, "read"])),
	};
	return json({ id: world.installation, app_id: world.app.id, suspended_at: null, permissions });
}

/** The repository itself and its collaborators. */
export function appRoutes({ world, repo, tail }: Route): Response | null {
	if (tail === "") return json(restRepo(world, repo));
	const permission = tail.match(/^\/collaborators\/([^/]+)\/permission$/);
	if (permission) {
		const found = world.users.find((u) => u.login === permission[1]);
		const role = found && roleOf(repo, found.login);
		if (!found || !role) return notFound();
		// The legacy permission is the base role's; a custom role's is read here.
		const legacy = role === "admin" ? "admin" : ["maintain", "write"].includes(role) ? "write" : "read";
		return json({ user: { id: found.id }, permission: legacy, role_name: role });
	}
	return null;
}

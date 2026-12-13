/** One exact match, a missing collaborator, or a permission lookup GitHub refused. */
export function collaborator(login: string, permission?: string | number) {
	if (permission === 403) return Response.json({ errors: [{ type: "FORBIDDEN", message: "Must have push access" }] });
	if (typeof permission === "number" && permission !== 404) return Response.json({}, { status: permission });
	const edges =
		typeof permission === "string"
			? [{ node: { login: login.toUpperCase() }, permission: permission.toUpperCase() }]
			: [];
	edges.unshift({ node: { login: login + "-other" }, permission: "ADMIN" });
	return Response.json({ data: { repository: { collaborators: { edges, pageInfo: { hasNextPage: false } } } } });
}

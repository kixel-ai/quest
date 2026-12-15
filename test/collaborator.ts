/** One exact match, a missing collaborator, or a permission lookup GitHub refused. */
export function collaborator(login: string, permission?: string | number) {
	if (permission === 403) return Response.json({ errors: [{ type: "FORBIDDEN", message: "Must have push access" }] });
	if (typeof permission === "number" && permission !== 404) return Response.json({}, { status: permission });
	const edges =
		typeof permission === "string"
			? [{ node: { login: login.toUpperCase() }, permission: permission.toUpperCase() }]
			: [];
	edges.unshift({ node: { login: login + "-other" }, permission: "ADMIN" });
	return Response.json({ data: { repository: { collaborators: { edges } } } });
}

/** The REST fallback for `/collaborators/{login}/permission` when GraphQL misses. */
export function collaboratorPermission(permission?: string | number) {
	if (permission === 403) return Response.json({ message: "Must have push access" }, { status: 403 });
	if (permission === undefined || permission === 404) return Response.json({ message: "Not Found" }, { status: 404 });
	if (typeof permission === "number") return Response.json({}, { status: permission });
	return Response.json({ permission });
}

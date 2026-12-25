/** A REST `/collaborators/{login}/permission` answer, missing collaborator, or refusal. */
export function collaboratorPermission(permission?: string | number) {
	if (permission === 403) return Response.json({ message: "Must have push access" }, { status: 403 });
	if (permission === undefined || permission === 404) return Response.json({ message: "Not Found" }, { status: 404 });
	if (typeof permission === "number") return Response.json({}, { status: permission });
	return Response.json({ permission });
}

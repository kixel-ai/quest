// Issues, comments, and labels.

import { forbidden, json, missing, notFound, type Route } from "./route";
import type { Comment } from "./world";

/** Issues, and the comments and labels issues and pull requests share. */
export function issueRoutes({
	world,
	repo,
	tail,
	method,
	url,
	request,
	body,
	writes,
	nextEvent,
}: Route): Response | null {
	const item = tail.match(/^\/issues\/(\d+)$/);
	if (item) {
		const found = repo.issues.find((i) => String(i.number) === item[1]);
		if (!found) return notFound();
		if (method === "PATCH") {
			if (!writes("issues")) return forbidden();
			if (body.state === "closed") {
				found.closed = true;
				found.reason = typeof body.state_reason === "string" ? body.state_reason : "completed";
			}
		}
		return json({ number: found.number, title: found.title, state: found.closed ? "closed" : "open" });
	}
	const comment = tail.match(/^\/issues\/(\d+)\/comments$/);
	if (comment && method === "GET") {
		const item = [...repo.pulls, ...repo.issues].find((i) => String(i.number) === comment[1]);
		if (!item) return notFound();
		const bot = `${world.app.slug}[bot]`;
		const page = Number(url.searchParams.get("page") ?? 1);
		const size = Number(url.searchParams.get("per_page") ?? 30);
		return json(
			(item.comments ?? [])
				.map((c, i) => ({
					id: item.number * 1000 + i,
					body: c.body,
					user: { login: c.author },
					performed_via_github_app: c.author === bot ? { id: world.app.id } : null,
				}))
				.slice((page - 1) * size, page * size),
		);
	}
	if (comment && method === "POST") {
		if (!writes("issues") && !writes("pull_requests")) return forbidden();
		const item = [...repo.pulls, ...repo.issues].find((i) => String(i.number) === comment[1]);
		if (!item) return notFound();
		const added: Comment = {
			author: `${world.app.slug}[bot]`,
			body: String(body.body),
			at: new Date().toISOString(),
		};
		item.comments = [...(item.comments ?? []), added];
		return json({ body: added.body, user: { login: added.author } }, 201);
	}
	const labels = tail.match(/^\/issues\/(\d+)\/labels(?:\/([^/]+))?$/);
	if (labels && (method === "POST" || method === "DELETE")) {
		if (!writes("issues")) return forbidden();
		const pull = repo.pulls.find((p) => String(p.number) === labels[1]);
		if (!pull) return notFound();
		const current = pull.labels ?? [];
		if (method === "POST" && !labels[2]) {
			for (const name of body.labels as string[]) {
				if (!current.includes(name)) current.push(name);
				pull.timeline = [...(pull.timeline ?? []), { id: `LE_${nextEvent()}`, label: name }];
			}
			pull.labels = current;
			return json(current.map((name) => ({ name })));
		}
		const name = labels[2] && decodeURIComponent(labels[2]);
		if (method !== "DELETE" || !name) return missing(method, request.url);
		if (!current.includes(name)) return json({ message: "Label does not exist" }, 404);
		pull.labels = current.filter((label) => label !== name);
		return json(pull.labels.map((label) => ({ name: label })));
	}
	return null;
}

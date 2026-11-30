import { DurableObject } from "cloudflare:workers";

/** How many pages one person keeps live at once, so no one person's sockets crowd out everyone else's. */
export const PAGES = 32;

/** The close code of a page past {@link PAGES}, which then asks again only every minute rather than at once. */
export const FULL = 4008;

/** The one object every open page's socket is held by. */
function live(env: Env) {
	return env.LIVE.get(env.LIVE.idFromName("live"));
}

/** Opens a page's socket for the signed-in person, forwarding the upgrade request. */
export function connect(env: Env, githubId: number, req: Request): Promise<Response> {
	const url = new URL(req.url);
	url.searchParams.set("person", String(githubId));
	return live(env).fetch(new Request(url, req));
}

/**
 * Tells each person's open pages that something they can see changed, so they read it again; `null` tells every
 * open page, for when who can see it is unknown. It never fails the write that changed it: a page that misses a
 * message catches up when its socket reconnects.
 */
export async function notify(env: Env, people: number[] | null): Promise<void> {
	if (people?.length === 0) return;
	try {
		await live(env).notify(people);
	} catch (err) {
		console.error("telling open pages failed:", err);
	}
}

/**
 * Who can read a repository, its maintainers among them, to tell their open pages; `null`, telling every open page,
 * when that read fails, since it never fails the write that changed it, and a message carries nothing a page could not
 * read.
 */
export async function viewers(env: Env, repositoryId: number): Promise<number[] | null> {
	try {
		return await readersOf(env, repositoryId);
	} catch (err) {
		console.error("finding a repository's readers failed:", err);
		return null;
	}
}

/**
 * Everyone who can read a repository: the members of the account its installation is on, and the outside collaborators
 * invited to it, whose grants page lists it.
 */
export async function readersOf(env: Env, repositoryId: number): Promise<number[]> {
	const { results } = await env.DB.prepare(
		`SELECT m.github_id FROM repositories r JOIN installations i ON i.id = r.installation_id
			JOIN org_memberships m ON m.account_id = i.account_id WHERE r.id = ?1
		UNION SELECT github_id FROM repo_grants WHERE repository_id = ?1`,
	)
		.bind(repositoryId)
		.all<{ github_id: number }>();
	return results.map((row) => row.github_id);
}

/**
 * Every open page's socket, tagged with its person. A message carries no data, only that something changed: the
 * page reads itself again through its signed-in route, so a socket never shows what its person cannot read.
 * Sockets hibernate, so an idle page costs nothing.
 */
export class Live extends DurableObject<Env> {
	override async fetch(req: Request): Promise<Response> {
		const person = new URL(req.url).searchParams.get("person");
		if (!person) return new Response("No person.", { status: 400 });
		const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
		if (this.ctx.getWebSockets(person).length >= PAGES) {
			// Opened only to say why and close, never held: a refused upgrade reads to the page as an outage to retry.
			server.accept();
			server.close(
				FULL,
				`More than ${PAGES} pages are open; this one asks again each minute, updating once another closes.`,
			);
		} else this.ctx.acceptWebSocket(server, [person]);
		return new Response(null, { status: 101, webSocket: client });
	}

	notify(people: number[] | null): void {
		const sockets =
			people === null
				? this.ctx.getWebSockets()
				: [...new Set(people)].flatMap((p) => this.ctx.getWebSockets(String(p)));
		for (const socket of sockets) {
			try {
				socket.send("changed");
			} catch {
				// A socket closing as this runs is dropped; its page reads everything again when it reconnects.
			}
		}
	}

	override webSocketMessage(socket: WebSocket): void {
		// Pages only listen.
		socket.close(1003, "pages only listen");
	}

	override webSocketClose(socket: WebSocket): void {
		try {
			socket.close(1000, "closed");
		} catch {
			// The runtime already answered the close.
		}
	}
}

// Every route the server does not answer itself reaches local Grafana, and only for a human Cloudflare Access has
// signed in: the proxy verifies the Access application token on each request and WebSocket upgrade, then names the
// verified email to Grafana's auth proxy in a header no client can supply.

import type { Server, ServerWebSocket, WebSocketHandler } from "bun";

import type { Verify } from "./access";

/** The header Grafana's `auth.proxy` reads the signed-in user from. */
export const USER_HEADER = "X-WEBAUTH-USER";

/** What the proxy needs: how to verify a human, and Grafana's local origin. */
export interface ProxyConfig {
	verify: Verify;
	upstream: URL;
}

/** One proxied WebSocket: Grafana's side, and what it sent before the browser's side opened. */
export interface Tunnel {
	upstream: WebSocket;
	pending: (string | ArrayBuffer)[];
	client?: ServerWebSocket<Tunnel>;
	/** Set once Grafana closed its side before the browser's opened. */
	closed?: { code: number; reason: string };
}

/** Parse GRAFANA_URL, which must be a bare HTTP origin, since requests keep their own path and query. */
export function upstream(value: string): URL {
	const url = new URL(value);
	if (
		(url.protocol !== "http:" && url.protocol !== "https:") ||
		url.username ||
		url.password ||
		url.pathname !== "/" ||
		url.search ||
		url.hash
	)
		throw new Error(`GRAFANA_URL must be a bare http(s) origin, not ${value}`);
	return url;
}

// Hop-by-hop headers, which apply to one connection only.
const HOP = new Set([
	"connection",
	"keep-alive",
	"proxy-authenticate",
	"proxy-authorization",
	"proxy-connection",
	"te",
	"trailer",
	"transfer-encoding",
	"upgrade",
]);

/** The hop-by-hop headers `headers` carries, including those its Connection header names. */
function hops(headers: Headers): Set<string> {
	const listed = (headers.get("connection") ?? "").split(",").map((name) => name.trim().toLowerCase());
	return new Set([...HOP, ...listed]);
}

/**
 * The request headers Grafana receives: the client's own, without its credentials or any header naming the client or
 * its identity, which only the proxy sets, and the verified user. The public Host stays, which Grafana's CSRF check
 * compares the browser's Origin with.
 */
export function forwarded(incoming: Headers, user: string): Headers {
	const skip = hops(incoming);
	const headers = new Headers();
	for (const [name, value] of incoming) {
		const key = name.toLowerCase();
		if (
			skip.has(key) ||
			DROPPED.has(key) ||
			key.startsWith("x-webauth-") ||
			key.startsWith("x-forwarded-") ||
			key.startsWith("sec-websocket-")
		)
			continue;
		headers.append(name, value);
	}
	// Access's own cookie carries the same token, which Grafana has no use for.
	const cookies = (incoming.get("cookie") ?? "")
		.split(";")
		.map((cookie) => cookie.trim())
		.filter((cookie) => cookie !== "" && !/^CF_Authorization=/i.test(cookie));
	if (cookies.length > 0) headers.set("Cookie", cookies.join("; "));
	// Bun's fetch would decompress a compressed answer but keep its Content-Encoding, so the hop stays uncompressed.
	headers.set("Accept-Encoding", "identity");
	headers.set(USER_HEADER, user);
	return headers;
}

/**
 * Request headers Grafana never receives as sent: Authorization would sign in by password or token ahead of the auth
 * proxy, and the cookies are filtered.
 */
const DROPPED = new Set([
	"content-length",
	"accept-encoding",
	"authorization",
	"cookie",
	"forwarded",
	"x-real-ip",
	"cf-access-jwt-assertion",
]);

/** Statuses whose responses carry no body, which a Response refuses one for. */
const BODILESS = new Set([101, 204, 205, 304]);

/** Grafana's answer as the client receives it, without its hop-by-hop headers. */
function answer(upstream: Response, method: string): Response {
	const skip = hops(upstream.headers);
	const headers = new Headers();
	for (const [name, value] of upstream.headers) {
		const key = name.toLowerCase();
		if (key !== "set-cookie" && !skip.has(key)) headers.append(name, value);
	}
	for (const cookie of upstream.headers.getSetCookie()) headers.append("Set-Cookie", cookie);
	const body = method === "HEAD" || BODILESS.has(upstream.status) ? null : upstream.body;
	return new Response(body, { status: upstream.status, statusText: upstream.statusText, headers });
}

/** A close code a WebSocket may send: the reserved ones that only report a missing status or a lost connection map to normal and error closes. */
function sendable(code: number): number {
	if (
		code === 1000 ||
		(code >= 1001 && code <= 1003) ||
		(code >= 1007 && code <= 1014) ||
		(code >= 3000 && code <= 4999)
	)
		return code;
	return code === 1005 ? 1000 : 1011;
}

/** The WebSocket handler relaying each proxied socket's frames both ways. */
export const tunnel: WebSocketHandler<Tunnel> = {
	open(ws) {
		ws.data.client = ws;
		for (const message of ws.data.pending) ws.send(message);
		ws.data.pending = [];
		if (ws.data.closed) ws.close(ws.data.closed.code, ws.data.closed.reason);
	},
	message(ws, message) {
		ws.data.upstream.send(message);
	},
	close(ws, code, reason) {
		ws.data.upstream.close(sendable(code), reason);
	},
};

/** Methods that change state, which a browser sends with an `Origin` header. */
const UNSAFE = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/**
 * Whether a state-changing request comes from a page on the server's own public host. Access's cookie rides along on a
 * cross-site request, so the Access check alone would let another site's form or fetch act as the signed-in human;
 * browsers always send `Origin` on these methods, so a missing one is refused too. Only the host is compared, since
 * the public scheme is Cloudflare's, not this hop's.
 */
function sameOrigin(request: Request): boolean {
	if (!UNSAFE.has(request.method)) return true;
	const origin = request.headers.get("origin");
	if (origin === null || origin === "null") return false;
	try {
		return new URL(origin).host === request.headers.get("host");
	} catch {
		return false;
	}
}

const text = (body: string, status: number) =>
	new Response(body + "\n", { status, headers: { "Content-Type": "text/plain; charset=utf-8" } });

/**
 * Proxy one request to Grafana once Access verifies it, or answer 401 (no human), 403 (a cross-site state change), or
 * 503 (verification outage).
 */
export function proxy(config: ProxyConfig) {
	return async (request: Request, server: Server<Tunnel>): Promise<Response | undefined> => {
		let user: string | null;
		try {
			user = await config.verify(request);
		} catch (error) {
			console.error("Access verification unavailable", error);
			return text("Access verification unavailable.", 503);
		}
		if (user === null) return text("A valid Cloudflare Access application token is required.", 401);
		if (!sameOrigin(request)) return text("A state-changing request must come from this site.", 403);
		const url = new URL(request.url);
		// Set piecewise, since resolving a path such as `//host` against the origin would leave it.
		const target = new URL(config.upstream);
		target.pathname = url.pathname;
		target.search = url.search;
		const headers = forwarded(request.headers, user);
		if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
			target.protocol = target.protocol === "https:" ? "wss:" : "ws:";
			const protocols = (request.headers.get("sec-websocket-protocol") ?? "")
				.split(",")
				.map((name) => name.trim())
				.filter((name) => name !== "");
			const socket = new WebSocket(target, { headers, protocols });
			socket.binaryType = "arraybuffer";
			const opened = await new Promise<boolean>((resolve) => {
				socket.addEventListener("open", () => resolve(true), { once: true });
				socket.addEventListener("error", () => resolve(false), { once: true });
				socket.addEventListener("close", () => resolve(false), { once: true });
			});
			if (!opened) return text("Grafana refused the WebSocket.", 502);
			const data: Tunnel = { upstream: socket, pending: [] };
			socket.addEventListener("message", (event) => {
				const message = event.data as string | ArrayBuffer;
				if (data.client) data.client.send(message);
				else data.pending.push(message);
			});
			socket.addEventListener("close", (event) => {
				const code = sendable(event.code);
				if (data.client) data.client.close(code, event.reason);
				else data.closed = { code, reason: event.reason };
			});
			const upgraded = server.upgrade(request, {
				data,
				headers: socket.protocol ? { "Sec-WebSocket-Protocol": socket.protocol } : undefined,
			});
			if (upgraded) return undefined;
			socket.close();
			return text("Expected a WebSocket upgrade.", 400);
		}
		try {
			return answer(
				await fetch(target, {
					method: request.method,
					headers,
					body: request.method === "GET" || request.method === "HEAD" ? undefined : request.body,
					redirect: "manual",
					// A cancelled panel query stops in Grafana and ClickHouse too.
					signal: request.signal,
				}),
				request.method,
			);
		} catch (error) {
			// The browser cancelled the request, so nobody reads the answer and Grafana is not at fault.
			if (request.signal.aborted) return text("Client closed the request.", 499);
			console.error("Grafana unavailable", error);
			return text("Grafana is unavailable.", 502);
		}
	};
}

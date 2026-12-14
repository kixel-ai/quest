import { Connection, Origin } from "@moq/net";
import { Session, selectSubprotocol, type WebSocketStreamData } from "@moq/qmux";
import { onTestEnd } from "./teardown";

interface Socket {
	data: {
		protocol: string;
		incoming: ReadableStreamDefaultController<WebSocketStreamData>;
		end: (info: { closeCode: number; reason: string }) => void;
	};
	send(data: WebSocketStreamData): number;
	close(): void;
}
declare const Bun: {
	serve(options: {
		hostname: string;
		port: number;
		fetch(
			request: Request,
			server: {
				upgrade(
					request: Request,
					options: { headers: Record<string, string>; data: { protocol: string } },
				): boolean;
			},
		): Response | undefined;
		websocket: {
			open(socket: Socket): void;
			message(socket: Socket, message: Uint8Array): void;
			close(socket: Socket, code: number, reason: string): void;
		};
	}): { url: URL; stop(force: boolean): Promise<void> };
};

/** Accept a real MoQ publisher over Bun WebSockets, with a new routing table per dial. */
export function endpoint(metrics: () => Response, publish?: Origin.Consumer) {
	const accepted = new TransformStream<{ session: Connection.Session; origin: Origin.Producer }>();
	const writer = accepted.writable.getWriter();
	const reader = accepted.readable.getReader();
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request, server) {
			if (new URL(request.url).pathname === "/metrics") return metrics();
			const protocol = selectSubprotocol(request.headers.get("sec-websocket-protocol"), {
				protocols: ["moq-lite-07"],
				versions: { "moq-lite-07": null },
			});
			if (
				!protocol ||
				!server.upgrade(request, { headers: { "Sec-WebSocket-Protocol": protocol }, data: { protocol } })
			)
				return new Response(null, { status: 400 });
		},
		websocket: {
			open(socket) {
				const readable = new ReadableStream<WebSocketStreamData>({
					start(controller) {
						socket.data.incoming = controller;
					},
				});
				const writable = new WritableStream<WebSocketStreamData>({
					write(data) {
						socket.send(data);
					},
				});
				const transport = Session.accept({
					url: server.url.href,
					opened: Promise.resolve({ protocol: socket.data.protocol, extensions: "", readable, writable }),
					closed: new Promise((resolve) => {
						socket.data.end = resolve;
					}),
					close: () => socket.close(),
				});
				const origin = new Origin.Producer();
				void Connection.accept({
					url: server.url,
					transport: transport as unknown as Connection.AcceptProps["transport"],
					consume: origin,
					publish,
				})
					.then(async (session) => {
						void session.closed.then(() => origin.close());
						await writer.write({ session, origin });
					})
					.catch((error) => writer.abort(error));
			},
			message(socket, message) {
				socket.data.incoming.enqueue(new Uint8Array(message));
			},
			close(socket, closeCode, reason) {
				socket.data.end({ closeCode, reason });
			},
		},
	});
	onTestEnd(async () => {
		await server.stop(true);
		await reader.cancel();
	});
	return {
		relay: new URL("/project", server.url).href,
		metrics: new URL("/metrics", server.url).href,
		async accept() {
			const { value } = await reader.read();
			if (!value) throw new Error("relay closed");
			return value;
		},
	};
}

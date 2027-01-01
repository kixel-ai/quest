import { spawn } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

/** Serve `answer` as GitHub's API to a child process, which a synchronous spawn would deadlock. */
export async function served(answer: (path: string) => unknown, use: (url: string) => Promise<void>) {
	const server = createServer(async (request, response) => {
		try {
			response.end(JSON.stringify(await answer(request.url!.split("/").slice(4).join("/"))));
		} catch (error) {
			response.statusCode = 500;
			response.end(String(error));
		}
	});
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	try {
		await use(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
	} finally {
		server.closeAllConnections();
		server.close();
	}
}
export async function script(file: string, env: Record<string, string | undefined>, args: string[] = [], cwd?: string) {
	const child = spawn(process.execPath, [file, ...args], { env, cwd, stdio: ["ignore", "ignore", "pipe"] });
	let stderr = "";
	child.stderr.on("data", (chunk) => {
		stderr += chunk;
	});
	const status = await new Promise((done) => child.on("close", done));
	return { status, stderr };
}

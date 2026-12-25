import { afterEach, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { repeat, singleFlight } from "../src/shared/background";
import { scratch } from "../src/shared/scratch";
import { shutdown } from "../src/shutdown";

const servers: ReturnType<typeof Bun.serve>[] = [];
afterEach(async () => {
	for (const server of servers.splice(0)) await server.stop(true);
});

/** A server whose requests wait for `answer`, and one request already in it. */
async function busy(answer: Promise<Response>) {
	const entered = Promise.withResolvers<void>();
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch: () => {
			entered.resolve();
			return answer;
		},
	});
	servers.push(server);
	const response = fetch(server.url);
	await entered.promise;
	return { server, response };
}

test("a shutdown finishes the running request and loops, starts nothing more, and leaves a sibling's clones", async () => {
	const sibling = mkdtempSync(join(tmpdir(), "quest-tree-"));
	const answer = Promise.withResolvers<Response>();
	const { server, response } = await busy(answer.promise);
	const item = Promise.withResolvers<void>();
	const cloned = Promise.withResolvers<string>();
	const done: string[] = [];
	const flight = singleFlight(async (stopping) => {
		for (const name of ["first", "second"]) {
			if (stopping.aborted) return;
			await item.promise;
			done.push(name);
		}
	}, "failed");
	let sweeps = 0;
	const loop = repeat(async () => {
		sweeps++;
		await item.promise;
		return 0;
	});
	loop.start();
	void flight.schedule();
	// A clone nothing finishes, as when the grace runs out.
	void scratch(async (dir) => {
		writeFileSync(join(dir, "HEAD"), "");
		cloned.resolve(dir);
		await new Promise(() => {});
	});
	const clone = await cloned.promise;
	try {
		let stopped = false;
		const stopping = shutdown(server, [loop, flight]).then(() => {
			stopped = true;
		});
		void flight.schedule();
		item.resolve();
		await Promise.all([loop.stop(), flight.stop()]);
		expect(stopped).toBe(false);
		answer.resolve(new Response("written"));
		expect(await (await response).text()).toBe("written");
		await stopping;
		expect(done).toEqual(["first"]);
		expect(sweeps).toBe(1);
		expect(existsSync(clone)).toBe(false);
		expect(existsSync(sibling)).toBe(true);
	} finally {
		rmSync(sibling, { recursive: true, force: true });
	}
});

test("a shutdown cuts off what outlasts its grace", async () => {
	const { server, response } = await busy(new Promise(() => {}));
	response.catch(() => {});
	const errors = spyOn(console, "error").mockImplementation(() => {});
	try {
		await shutdown(server, [{ stop: () => new Promise(() => {}) }], 1);
		expect(errors).toHaveBeenCalledTimes(1);
	} finally {
		errors.mockRestore();
	}
	await expect(response).rejects.toThrow();
});

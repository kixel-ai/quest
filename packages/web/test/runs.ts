import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { expect, vi } from "vitest";
import type { Repository } from "../src/repository";
import { type Read, Reads } from "../src/runs";

/** Repository `id`'s object. */
export const repository = (id: number) => env.REPOSITORY.get(env.REPOSITORY.idFromName(String(id)));

/**
 * Runs a repository's alarm as once every task it keeps came due: the clock stands still in tests, so a read due after
 * its burst, or a queue pass due after GitHub settles, would otherwise never be. Whether its alarm was set.
 */
export async function elapse(object: DurableObjectStub<Repository>, prefix = "due:"): Promise<boolean> {
	await runInDurableObject(object, async (_, state) => {
		const now = Date.now();
		for (const [key, at] of await state.storage.list<number>({ prefix }))
			if (at > now) await state.storage.put(key, now);
	});
	return runDurableObjectAlarm(object);
}

/** Runs repository `id`'s queue passes, each at once whenever it is next due, until none is; throws past `max`. */
export async function drainQueues(id: number, max = 50): Promise<void> {
	const object = env.REPOSITORY.get(env.REPOSITORY.idFromName(String(id)));
	for (let i = 0; i < max; i++) {
		const waiting = await runInDurableObject(
			object,
			async (_, state) => (await state.storage.list({ prefix: "due:queue:" })).size > 0,
		);
		if (!waiting) return;
		await elapse(object, "due:queue:");
	}
	throw new Error(`repository ${id}'s queues never settled`);
}

/** Asks repository `id`'s queue of `base` to read GitHub again soon. */
export function pokeQueue(id: number, base: string): Promise<void> {
	return env.REPOSITORY.get(env.REPOSITORY.idFromName(String(id))).poke({ base });
}

/** Runs repository `id`'s queue passes due, each at once, `times` times, as a test whose clock stands still waits. */
export async function passQueues(id: number, times = 1): Promise<void> {
	const object = env.REPOSITORY.get(env.REPOSITORY.idFromName(String(id)));
	for (let i = 0; i < times; i++) await elapse(object, "due:queue:");
}

/** Makes `branch` repository `id`'s default branch, in D1 and in its object, as indexing it anew records. */
export async function setDefaultBranch(id: number, branch: string): Promise<void> {
	await env.DB.prepare("UPDATE repositories SET default_branch = ? WHERE id = ?").bind(branch, id).run();
	await runInDurableObject(repository(id), async (_, state) => {
		const info = await state.storage.get<Record<string, unknown>>("info");
		if (info) await state.storage.put("info", { ...info, defaultBranch: branch });
	});
}

/** Whether `object`'s alarm is set and due by the clock. */
export async function due(object: DurableObjectStub): Promise<boolean> {
	const at = await runInDurableObject(object, (_, state) => state.storage.getAlarm());
	return at !== null && at <= Date.now();
}

/**
 * Runs repository `id`'s alarm while it is due by the clock, as the batches of its run reads and what follows them.
 * Whether any ran.
 */
export async function drain(id: number): Promise<boolean> {
	const object = repository(id);
	let i = 0;
	for (; await due(object); i++) {
		if (i === 100) throw new Error(`repository ${id}'s alarm never settled`);
		await runDurableObjectAlarm(object);
	}
	return i > 0;
}

/** Runs repository `id`'s alarm as once every task came due, then every task it left due; whether it ran. */
export async function alarm(id: number): Promise<boolean> {
	const ran = await elapse(repository(id));
	await drain(id);
	return ran;
}

/** Asks repository `id`'s object for a sweep and runs it, as its alarm does. */
export async function swept(id: number): Promise<void> {
	await repository(id).sweep(Date.now());
	await drain(id);
}

/** Runs `sweep`, expecting it to log that repository `name`'s sweep failed, as its alarm does rather than throw. */
export async function sweepFails(sweep: () => Promise<void>, name = "moq-dev/example"): Promise<void> {
	const logged = vi.spyOn(console, "error").mockImplementation(() => {});
	try {
		await sweep();
		expect(logged).toHaveBeenCalledWith(`${name} sweep:`, expect.anything());
	} finally {
		logged.mockRestore();
	}
}

/** Keeps `reads` in repository `id`'s run-read queue, due now, as its marks and sweep do. */
export async function enqueue(id: number, reads: Read[]): Promise<void> {
	await runInDurableObject(repository(id), async (_, state) => {
		await new Reads(state.storage).enqueue(id, reads);
		await state.storage.put("due:runs", Date.now());
		const set = await state.storage.getAlarm();
		if (set === null || set > Date.now()) await state.storage.setAlarm(Date.now());
	});
}

/** Whether any read waits in repository `id`'s run-read queue, one waiting out a failure included. */
export function pending(id: number): Promise<boolean> {
	return runInDurableObject(
		repository(id),
		(_, state) => state.storage.sql.exec("SELECT 1 FROM run_reads LIMIT 1").toArray().length > 0,
	);
}

/**
 * Reads run `run`'s `attempt` again and drains what that reads, as a batch of run reads does for an attempt a pass finds
 * unfinished, even one GitHub no longer lists.
 */
export async function reread(id: number, run: number, attempt: number): Promise<void> {
	await enqueue(id, [{ kind: "run", id: run, attempt }]);
	await drain(id);
}

/** Drains the alarms of every repository indexed, as after the sweep enqueues their daily reconcile. */
export async function drainAll(): Promise<void> {
	const { results } = await env.DB.prepare("SELECT id FROM repositories").all<{ id: number }>();
	for (const { id } of results) await drain(id);
}

/** The D1 queries `op` sends, each statement run alone or batch one query, as D1 counts them for an invocation. */
export async function queries(op: () => Promise<unknown>): Promise<number> {
	const statement = Object.getPrototypeOf(env.DB.prepare("SELECT 1"));
	const spies = [
		vi.spyOn(Object.getPrototypeOf(env.DB), "batch"),
		...(["first", "run", "all", "raw"] as const).map((method) => vi.spyOn(statement, method)),
	];
	try {
		await op();
		return spies.reduce((sum, spy) => sum + spy.mock.calls.length, 0);
	} finally {
		for (const spy of spies) spy.mockRestore();
	}
}

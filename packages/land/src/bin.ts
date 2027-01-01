import { resolve } from "node:path";
import { remoteRepository, requireRemote } from "@kixel-ai/quest-cli/pr/github";
import { closeSqliteCaches } from "@kixel-ai/quest-cli/sys/sqlite-caches";
import { interrupted, Shutdown } from "./land-daemon";
import { watch } from "./land-watch";
import { HELP, parseOptions } from "./options";

const reason = (error: unknown) => (error instanceof Error ? error.message : String(error));

let parsed: ReturnType<typeof parseOptions>;
try {
	parsed = parseOptions(process.argv.slice(2));
} catch (error) {
	console.error(`error: ${reason(error)}`);
	process.exit(2);
}
if (parsed === null) {
	process.stdout.write(HELP);
} else {
	// Only the first signal is handled, so a second one ends the process at once.
	const shutdown = new Shutdown();
	// Last resort for a stalled transport or inherited descriptor. Let deadline handlers
	// report outstanding work and flush synchronous checkpoints before leaving.
	let finished = false;
	shutdown.deadline.addEventListener("abort", () =>
		setImmediate(() => {
			if (!finished) console.error("quest land: incomplete drain at shutdown deadline during startup or active pass");
			process.exit(0);
		}),
	);
	const signals = ["SIGTERM", "SIGINT"] as const;
	const halt = (signal: NodeJS.Signals) => {
		for (const name of signals) process.off(name, halt);
		console.error(`quest land: stopping on ${signal}`);
		shutdown.halt();
	};
	for (const name of signals) process.on(name, halt);
	try {
		const root = resolve(parsed.root);
		const { repository } = remoteRepository(requireRemote(root, "origin"));
		if (!repository) throw new Error("origin must name a github.com repository");
		await watch(root, repository, parsed.options, (line) => console.error(line), shutdown);
	} catch (error) {
		// A stop during startup ends its first request.
		if (!shutdown.stop.aborted || !interrupted(error)) {
			console.error(reason(error));
			process.exitCode = 1;
		}
	} finally {
		// As the CLI does, since the watch runs its modules.
		finished = true;
		shutdown.close();
		closeSqliteCaches();
		for (const name of signals) process.off(name, halt);
	}
}

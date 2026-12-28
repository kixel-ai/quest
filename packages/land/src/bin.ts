import { resolve } from "node:path";
import { remoteRepository, requireRemote } from "@kixel-ai/quest-cli/pr/github";
import { closeSqliteCaches } from "@kixel-ai/quest-cli/sys/sqlite-caches";
import { interrupted } from "./land-daemon";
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
	const stop = new AbortController();
	const signals = ["SIGTERM", "SIGINT"] as const;
	const halt = (signal: NodeJS.Signals) => {
		for (const name of signals) process.off(name, halt);
		console.error(`quest land: stopping on ${signal}`);
		stop.abort();
	};
	for (const name of signals) process.on(name, halt);
	try {
		const root = resolve(parsed.root);
		const { repository } = remoteRepository(requireRemote(root, "origin"));
		if (!repository) throw new Error("origin must name a github.com repository");
		await watch(root, repository, parsed.options, (line) => console.error(line), stop.signal);
	} catch (error) {
		// A stop during startup ends its first request.
		if (!stop.signal.aborted || !interrupted(error)) {
			console.error(reason(error));
			process.exitCode = 1;
		}
	} finally {
		// As the CLI does, since the watch runs its modules.
		closeSqliteCaches();
		for (const name of signals) process.off(name, halt);
	}
}

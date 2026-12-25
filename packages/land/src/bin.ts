import { resolve } from "node:path";
import { remoteRepository, requireRemote } from "@kixel-ai/quest-cli/pr/github";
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
	try {
		const root = resolve(parsed.root);
		const { repository } = remoteRepository(requireRemote(root, "origin"));
		if (!repository) throw new Error("origin must name a github.com repository");
		await watch(root, repository, parsed.options, (line) => console.error(line));
	} catch (error) {
		console.error(reason(error));
		process.exitCode = 1;
	}
}

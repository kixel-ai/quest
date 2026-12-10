// Replays one historical review round with a chosen Codex-routed model; posts and records nothing.
import { review } from "../../../packages/cli/src/review.ts";
const [root, model, effort, size, branch, out] = process.argv.slice(2);
const started = Date.now();
try {
	const reviewed = await review(
		{ root, base: "origin/main", fetched: true, harness: "codex", model, effort, size: size as any, fresh: true, branch, own: true },
		{ env: process.env, queue: () => {} },
	);
	await Bun.write(out, JSON.stringify({ ok: true, ms: Date.now() - started, rounds: reviewed.rounds, tallies: reviewed.tallies }, null, 1));
} catch (error) {
	await Bun.write(out, JSON.stringify({ ok: false, ms: Date.now() - started, error: String(error instanceof Error ? error.stack : error) }, null, 1));
	process.exit(1);
}

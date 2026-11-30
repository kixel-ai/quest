// Serves test/preview.ts with `wrangler dev` on fresh local state, and starts it over on fresh state whenever src/,
// test/, or migrations/ changes. wrangler would only reload the Worker, which empties the fake GitHub it holds in memory
// but keeps the local state indexed from it, so the reloaded Worker could not seed again.
//
//   bun scripts/preview.ts [port]
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, readdirSync, readFileSync, rmSync, watch, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { wrangler } from "./wrangler";

const root = join(import.meta.dirname, "..");
const bin = wrangler(root);
const port = process.argv[2] ?? "8799";
const state = join(root, ".wrangler/preview");
// Fresh local state with the migrations applied, which each start copies rather than applying them again: wrangler
// takes seconds to apply them, and they change far less often than the code.
const migrated = join(root, ".wrangler/preview-migrated");
const applied = join(migrated, "migrations.sha256");
// Fixed, as the tests' are: the preview's tokens seal only its own throwaway state.
const vars = [
	"--var",
	`TOKEN_KEY:${btoa("test-key-test-key-test-key-test!")}`,
	"--var",
	"ALERT_WEBHOOK:https://discord.test/api/webhooks/1/alert",
];

let server: ChildProcess | null = null;

/** What the migrated state depends on: each migration's name and contents, the D1 binding, and wrangler's version. */
function migrations(): string {
	const hash = createHash("sha256");
	hash.update(readFileSync(join(root, "wrangler.jsonc"))).update("\0");
	hash.update(readFileSync(createRequire(import.meta.url).resolve("wrangler/package.json"))).update("\0");
	for (const file of readdirSync(join(root, "migrations")).sort())
		hash
			.update(`${file}\0`)
			.update(readFileSync(join(root, "migrations", file)))
			.update("\0");
	return hash.digest("hex");
}

/** Whether `migrated` holds the current migrations applied to empty state, applying them first when it does not. */
function migrate(): boolean {
	const current = migrations();
	if (existsSync(applied) && readFileSync(applied, "utf8") === current) return true;
	rmSync(migrated, { recursive: true, force: true });
	const migrate = [bin, "d1", "migrations", "apply", "kixel-quest", "--local", "--persist-to", migrated];
	const done = spawnSync("node", migrate, { cwd: root, stdio: ["ignore", "ignore", "inherit"] });
	if (done.status !== 0) {
		console.error(`\nmigrations failed with ${done.status}: waiting for the next change\n`);
		return false;
	}
	writeFileSync(applied, current);
	return true;
}

/** Starts wrangler on emptied local state, with the migrations applied. */
function start(): void {
	rmSync(state, { recursive: true, force: true });
	if (!migrate()) return;
	cpSync(migrated, state, { recursive: true });
	// Its own process group, so stopping it stops the workerd it runs too.
	server = spawn("node", [bin, "dev", "test/preview.ts", "--port", port, "--persist-to", state, ...vars], {
		cwd: root,
		stdio: "inherit",
		detached: true,
	});
	const own = server;
	// wrangler quitting, as its `q` shortcut does, ends the preview; failing, as when a broken save fails its build,
	// waits for the save that fixes it.
	own.once("exit", (code) => {
		if (server !== own) return;
		if (code === 0) process.exit(0);
		server = null;
		console.error(`\nwrangler exited with ${code}: waiting for the next change\n`);
	});
}

/** Stops wrangler and its workerd, resolving once it exited and freed the port. */
function stop(): Promise<void> {
	const running = server;
	server = null;
	if (!running?.pid || running.exitCode !== null) return Promise.resolve();
	return new Promise((done) => {
		running.once("exit", () => done());
		process.kill(-running.pid, "SIGTERM");
	});
}

let timer: ReturnType<typeof setTimeout> | null = null;
for (const dir of ["src", "test", "migrations"])
	watch(join(root, dir), { recursive: true }, (_, file) => {
		// The asset build writes these each time wrangler starts.
		if (file?.endsWith(".gen.ts")) return;
		// An editor's save is several events.
		if (timer !== null) clearTimeout(timer);
		timer = setTimeout(async () => {
			timer = null;
			console.log(`\n${file} changed: starting the preview over on fresh state\n`);
			await stop();
			start();
		}, 300);
	});

// wrangler runs in its own process group, so a closed terminal would leave it serving.
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
	process.on(signal, async () => {
		await stop();
		process.exit(0);
	});

start();

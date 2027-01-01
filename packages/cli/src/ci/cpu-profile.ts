// Kept apart from memory profiles so older gates on this host can continue using their v1 database.
import { createHash } from "node:crypto";
import { hostname } from "node:os";
import { join } from "node:path";
import { GateDatabase } from "./gate-database";
import { gateDirectory } from "./gate-directory";

const VERSION = 1;
// Keep one missed weekly run from carrying an old burst forward indefinitely.
const HISTORY_MS = 2 * 7 * 24 * 60 * 60_000;
const SCHEMA = `CREATE TABLE cpu_samples (
	id INTEGER PRIMARY KEY, repo_key TEXT NOT NULL, command_key TEXT NOT NULL,
	peak INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX by_command ON cpu_samples (repo_key, command_key, id)`;

const digest = (value: string) => createHash("sha256").update(value).digest("hex");

/** One repository's standalone commands, tasks and workspace units on this host. */
export class CpuProfiles extends GateDatabase {
	private readonly repo: string;

	constructor(env: NodeJS.ProcessEnv, repo: string, now?: () => number) {
		super(
			join(gateDirectory([], env), `cpu-profiles-v${VERSION}-${hostname()}.sqlite`),
			VERSION,
			"CPU profiles",
			SCHEMA,
			now,
		);
		this.repo = digest(repo);
	}

	/** Nearest-rank p90. Expire each sample even if a few newer runs kept the task active. */
	prediction(command: string): number {
		const samples = this.run((db) =>
			db
				.query<{ peak: number }, [string, string, number]>(
					"SELECT peak FROM cpu_samples WHERE repo_key = ? AND command_key = ? AND updated_at > ? ORDER BY peak",
				)
				.all(this.repo, digest(command), this.now() - HISTORY_MS),
		);
		if (!samples.length) return 0;
		const peak = samples[Math.ceil(samples.length * 0.9) - 1]!.peak;
		if (!Number.isSafeInteger(peak) || peak <= 0) throw new Error("invalid CPU profile peak");
		return peak;
	}

	record(
		command: string,
		peak: number | null,
		successOrDeadline: boolean,
		baseline: number,
		grantedWorkers?: number,
	): void {
		// Even an otherwise compliant pool can exceed its grant a little. Don't learn spare workers as a floor.
		if (grantedWorkers !== undefined && grantedWorkers > baseline) return;
		if (peak === null || !Number.isSafeInteger(peak) || peak <= 0 || (!successOrDeadline && peak <= baseline)) return;
		const key = digest(command);
		this.run((db) =>
			db
				.transaction(() => {
					db.query("INSERT INTO cpu_samples (repo_key, command_key, peak, updated_at) VALUES (?, ?, ?, ?)").run(
						this.repo,
						key,
						peak,
						this.now(),
					);
					db.query(`DELETE FROM cpu_samples WHERE id IN (
					SELECT id FROM cpu_samples WHERE repo_key = ? AND command_key = ? ORDER BY id DESC LIMIT -1 OFFSET 20
				)`).run(this.repo, key);
				})
				.immediate(),
		);
	}
}

// Local memory estimates share neither the lease ledger's write lock nor its PID namespace.
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { hostname } from "node:os";
import { join, resolve } from "node:path";
import { unwrap } from "@kixel-ai/quest-core/wrappers";
import { git } from "../sys/git";
import { repository } from "../telemetry/host-runs";
import { GateDatabase } from "./gate-database";
import { gateDirectory } from "./gate-directory";

const VERSION = 1;
const SCHEMA = `CREATE TABLE IF NOT EXISTS memory_profiles (
	repo_key TEXT NOT NULL, command_key TEXT NOT NULL,
	samples_json TEXT NOT NULL, p90_bytes INTEGER NOT NULL,
	sample_count INTEGER NOT NULL, updated_at INTEGER NOT NULL,
	PRIMARY KEY (repo_key, command_key)
)`;

/** Use the common directory even in a linked worktree without an origin. */
function localKey(cwd: string): string {
	const result = git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"], { allowFailure: true });
	return result.status === 0 ? realpathSync(result.stdout.trimEnd()) : resolve(cwd);
}

/** One task, workspace unit or standalone command, across this repository's worktrees on this host. */
export class MemoryProfile extends GateDatabase {
	readonly key: readonly [string, string];

	constructor(env: NodeJS.ProcessEnv, cwd: string, command: string[], profileKey?: string, origin = repository(cwd)) {
		super(
			join(gateDirectory([], env), `profiles-v${VERSION}-${hostname()}.sqlite`),
			VERSION,
			"memory profiles",
			SCHEMA,
		);
		// Arguments may hold secrets. Never persist them, even without telemetry consent.
		this.key = [
			origin ?? localKey(cwd),
			profileKey ??
				createHash("sha256")
					.update(JSON.stringify(unwrap(command).argv))
					.digest("hex"),
		];
	}

	/** Nearest-rank p90 of the last 20 measurements, with the agreed 10% margin, capped at the host's slice. */
	prediction(total: number): number {
		const row = this.run((db) =>
			db
				.query<{ p90_bytes: number }, [string, string]>(
					"SELECT p90_bytes FROM memory_profiles WHERE repo_key = ? AND command_key = ? AND sample_count >= 1",
				)
				.get(...this.key),
		);
		if (!row) return 0;
		if (!Number.isSafeInteger(row.p90_bytes) || row.p90_bytes <= 0) throw new Error("invalid memory profile peak");
		return Math.min(total, Math.ceil(row.p90_bytes * 1.1));
	}

	/** The highest of the last 20 measurements, which a p90 forgets once enough lighter runs follow a cold build. */
	recorded(): { maxPeakBytes: number; sampleCount: number } {
		const row = this.run((db) =>
			db
				.query<{ samples_json: string; sample_count: number }, [string, string]>(
					"SELECT samples_json, sample_count FROM memory_profiles WHERE repo_key = ? AND command_key = ?",
				)
				.get(...this.key),
		);
		if (!row) return { maxPeakBytes: 0, sampleCount: 0 };
		const samples: number[] = JSON.parse(row.samples_json);
		return { maxPeakBytes: Math.max(...samples), sampleCount: row.sample_count };
	}

	/** Keep OOMs (including a compiler killed under Cargo) but skip cheap usage and compile failures. */
	record(peak: number | null, exit: number, baseline: number): void {
		if (peak === null || !Number.isSafeInteger(peak) || peak <= 0 || (exit !== 0 && exit !== 137 && peak <= baseline))
			return;
		this.run((db) =>
			db
				.transaction(() => {
					const row = db
						.query<{ samples_json: string }, [string, string]>(
							"SELECT samples_json FROM memory_profiles WHERE repo_key = ? AND command_key = ?",
						)
						.get(...this.key);
					const samples: number[] = row ? JSON.parse(row.samples_json) : [];
					samples.push(peak);
					if (samples.length > 20) samples.shift();
					const p90 = [...samples].sort((a, b) => a - b)[Math.ceil(samples.length * 0.9) - 1]!;
					db.query(`INSERT OR REPLACE INTO memory_profiles
						(repo_key, command_key, samples_json, p90_bytes, sample_count, updated_at)
						VALUES (?, ?, ?, ?, ?, ?)`).run(...this.key, JSON.stringify(samples), p90, samples.length, this.now());
				})
				.immediate(),
		);
	}
}

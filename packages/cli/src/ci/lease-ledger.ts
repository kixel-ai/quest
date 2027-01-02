// The host's lease ledger: a SQLite database, shared by one user's processes, with a row for each command that waits
// or runs and each agent just admitted. It stores leases and clears dead ones; `gate.ts` and `admission.ts` decide who
// starts, inside its transactions.
import { Database } from "bun:sqlite";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, readlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { alive, currentOwner, type Owner, stopScope } from "../sys/supervise";
import { GateDatabase } from "./gate-database";
import { gateDirectory } from "./gate-directory";

/** The table's layout, in the file's name too, so versions of Quest that differ in it never touch each other's leases. */
const SCHEMA_VERSION = 1;

/** A lease whose owner has no start time to tell it from a reused PID is refreshed this often, and dead after three. */
export const REFRESH_MS = 20_000;

/** How long a process may take to stop a dead command before another tries, over the ten seconds `stopScope` allows. */
export const REAP_MS = 15_000;

/**
 * How long an admitted agent counts against the host's memory and CPUs, less as it ages: it adds no gated work
 * until its first build, whose own memory and CPUs the gate then waits for. Of 263 sub-agents on one host over three
 * weeks, the 126 that gated anything reached their first gated command in a median of 133 seconds, when 56% of the
 * reservation is left, and three quarters within 265, when 12% is; the rest never gated, so no later event ends the
 * count.
 */
export const PENDING_MS = 5 * 60_000;

/** A place in the ledger, and what it reserves. */
export interface Lease {
	id: string;
	/** Its place: one past the last lease's when taken. */
	seq: number;
	kind: "command" | "agent";
	/** A command is `queued`, `running`, then `reaping` while what its dead owner left is stopped; an agent is `pending`. */
	state: "queued" | "pending" | "running" | "reaping";
	host: string;
	/** The Linux boot its owner runs in, which no process outlives. */
	bootId: string | null;
	pid: number;
	/** Null where nothing cheap tells a reused PID, as off Linux. */
	pidStart: string | null;
	/** The cgroup directory of the systemd scope that holds its command. */
	unit: string | null;
	/** Whether it passes the others, waiting only for memory. */
	priority: boolean;
	/** Whether it started ahead of a command that was waiting before it. */
	backfilled: boolean;
	/** Whether it may. */
	light: boolean;
	/** The lease of the command that started it. */
	parentId: string | null;
	/** Whether it runs on that lease's reservation rather than its own. */
	inheritsParent: boolean;
	cpus: number;
	/** The most memory it is expected to use, in bytes. */
	predictedBytes: number;
	/** The memory its scope and those nested in it last held, or 0 where nothing measures it. */
	currentRssBytes: number;
	/** Epoch milliseconds, like the times below. */
	createdAt: number;
	admittedAt: number | null;
	refreshedAt: number;
	reapStartedAt: number | null;
}

/** The leases as a decision reads them, at one moment. */
export type Decide<W> = (
	leases: Lease[],
	own: Lease,
	now: number,
) => { wait: W } | { wait?: undefined; backfilled: boolean; inheritsParent: boolean };

/** What a command asks for. */
export type LeaseRequest = Pick<Lease, "unit" | "priority" | "light" | "cpus" | "predictedBytes" | "parentId"> & {
	/** An admitted agent's lease to turn into this command's, if it is still pending. */
	agent?: string;
};

/** Each field's column and SQL type, in the table's order. */
const COLUMNS: Record<keyof Lease, [column: string, type: string]> = {
	id: ["id", "TEXT PRIMARY KEY"],
	seq: ["seq", "INTEGER NOT NULL"],
	kind: ["kind", "TEXT NOT NULL CHECK (kind IN ('command', 'agent'))"],
	state: ["state", "TEXT NOT NULL CHECK (state IN ('queued', 'pending', 'running', 'reaping'))"],
	host: ["host", "TEXT NOT NULL"],
	bootId: ["boot_id", "TEXT"],
	pid: ["pid", "INTEGER NOT NULL"],
	pidStart: ["pid_start", "TEXT"],
	unit: ["unit", "TEXT"],
	priority: ["priority", "INTEGER NOT NULL"],
	backfilled: ["backfilled", "INTEGER NOT NULL"],
	light: ["light", "INTEGER NOT NULL"],
	parentId: ["parent_id", "TEXT"],
	inheritsParent: ["inherits_parent", "INTEGER NOT NULL"],
	cpus: ["cpus", "INTEGER NOT NULL CHECK (cpus >= 1)"],
	predictedBytes: ["predicted_bytes", "INTEGER NOT NULL CHECK (predicted_bytes >= 0)"],
	currentRssBytes: ["current_rss_bytes", "INTEGER NOT NULL CHECK (current_rss_bytes >= 0)"],
	createdAt: ["created_at", "INTEGER NOT NULL"],
	admittedAt: ["admitted_at", "INTEGER"],
	refreshedAt: ["refreshed_at", "INTEGER NOT NULL"],
	reapStartedAt: ["reap_started_at", "INTEGER"],
};
const FIELDS = Object.keys(COLUMNS) as (keyof Lease)[];
const NAMES = FIELDS.map((field) => COLUMNS[field][0]);
const SELECT = `SELECT ${FIELDS.map((field) => `${COLUMNS[field][0]} AS ${field}`).join(", ")} FROM leases`;
const WRITE = `INTO leases (${NAMES.join(", ")}) VALUES (${NAMES.map(() => "?").join(", ")})`;

type Row = Omit<Lease, "priority" | "backfilled" | "light" | "inheritsParent"> &
	Record<"priority" | "backfilled" | "light" | "inheritsParent", number>;

const parse = (row: Row): Lease => ({
	...row,
	priority: row.priority === 1,
	backfilled: row.backfilled === 1,
	light: row.light === 1,
	inheritsParent: row.inheritsParent === 1,
});

/**
 * The Linux PID namespace this process runs in, such as a sandbox's own, or undefined elsewhere.
 * A gate only sees the process IDs of its namespace, so it cannot tell whether a gate in another
 * one still runs, and would drop that gate's lease at once.
 */
function pidNamespace(): string | undefined {
	if (process.platform !== "linux") return undefined;
	try {
		return /^pid:\[(\d+)\]$/.exec(readlinkSync("/proc/self/ns/pid"))?.[1];
	} catch {
		return undefined;
	}
}

/** This boot of a Linux host, or null elsewhere. */
function currentBoot(): string | null {
	if (process.platform !== "linux") return null;
	try {
		return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() || null;
	} catch {
		return null;
	}
}

/** Hostnames can change during a build. Keep the machine identifier private to this application. */
let identity: string | undefined;
function ledgerHost(): string {
	if (identity) return identity;
	let id: string | undefined;
	if (process.platform === "linux") {
		// Minimal containers may only expose the boot UUID. No lease can survive a reboot.
		id = machineId() || currentBoot() || undefined;
	} else if (process.platform === "darwin") {
		const platform = execFileSync("/usr/sbin/ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"], { encoding: "utf8" });
		id = /"IOPlatformUUID" = "([^"]+)"/.exec(platform)?.[1];
	} else if (process.platform === "win32") {
		const guid = execFileSync(
			join(process.env.SystemRoot!, "System32", "reg.exe"),
			["query", "HKLM\\SOFTWARE\\Microsoft\\Cryptography", "/v", "MachineGuid"],
			{ encoding: "utf8" },
		);
		id = /REG_SZ\s+([\da-f-]+)/i.exec(guid)?.[1];
	}
	if (!id) throw new Error("cannot identify the host for the gate ledger");
	identity = createHash("sha256").update("quest-gate:").update(id).digest("hex");
	return identity;
}

function machineId(): string | undefined {
	try {
		return readFileSync("/etc/machine-id", "utf8").trim();
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		return undefined;
	}
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const ownerKey = ({ host, pid, pidStart }: Pick<Lease, "host" | "pid" | "pidStart">) =>
	`${host}:${pid}:${pidStart ?? ""}`;
/** Whether a command's lease holds CPUs and memory now. */
export const occupies = ({ state }: Lease) => state === "running" || state === "reaping";

/**
 * Finds the lease a given one runs on: its own, or up its chain of parents, the one whose reservation it inherited.
 * One whose parent is gone runs on its own.
 */
export function reservations(leases: Lease[]): (id: string) => Lease | undefined {
	const byId = new Map(leases.map((lease) => [lease.id, lease]));
	const find = (id: string): Lease | undefined => {
		const own = byId.get(id);
		return own?.inheritsParent ? (find(own.parentId!) ?? own) : own;
	};
	return find;
}

/** A command's lease as the host's capacity sees it. */
export interface Command extends Lease {
	/** When the last command to start on its reservation did, from when its memory may still climb to what it reserves. */
	growsFrom: number | null;
}

/**
 * The commands' leases as the host's capacity sees them. One that inherited its parent's reservation is folded into it,
 * raising it to the larger of the two. A scope's memory counts the scopes nested in it, so that of a nested command
 * with a reservation of its own comes off its parent's.
 */
export function commands(leases: Lease[]): Command[] {
	const all = leases.filter(({ kind }) => kind === "command");
	const holderOf = reservations(all);
	const folded = new Map(
		all
			.filter((lease) => holderOf(lease.id) === lease)
			.map((lease): [string, Command] => [lease.id, { ...lease, growsFrom: lease.admittedAt }]),
	);
	for (const lease of all) {
		if (!occupies(lease) || lease.parentId === null) continue;
		const holder = folded.get(holderOf(lease.parentId)?.id ?? "");
		if (holder === undefined) continue;
		if (lease.inheritsParent) {
			holder.cpus = Math.max(holder.cpus, lease.cpus);
			holder.predictedBytes = Math.max(holder.predictedBytes, lease.predictedBytes);
			holder.growsFrom = Math.max(holder.growsFrom!, lease.admittedAt!);
		} else holder.currentRssBytes = Math.max(0, holder.currentRssBytes - lease.currentRssBytes);
	}
	return [...folded.values()];
}

/** A read-only pre-lock snapshot of leases and owner liveness, reused by `enqueue`, `poll`, and `claimAgent`. */
export interface LedgerSample {
	raw: Lease[];
	live: Lease[];
	deadOwners: ReadonlySet<string>;
	needsCleanup: boolean;
}

/** What a ledger reads and does outside its database, replaceable in tests. */
interface LedgerOptions {
	env?: NodeJS.ProcessEnv;
	now?(): number;
	owner?: Owner;
	bootId?: string | null;
	/** Stops a dead command's scope, or throws when it cannot confirm that. */
	stop?(unit: string): void | Promise<void>;
}

/**
 * The ledger's connection for one process. Its file is named for the host, since a home directory may be shared
 * between machines, and for the PID namespace (see `pidNamespace`). It opens on first use, and again after `close`.
 */
export class LeaseLedger extends GateDatabase {
	readonly #owner: Owner;
	readonly #bootId: string | null;
	readonly #stop: NonNullable<LedgerOptions["stop"]>;
	/** The command leases this process holds, to put back should the ledger lose them. */
	readonly #held = new Map<string, { lease: Lease; refresh?: ReturnType<typeof setInterval> }>();

	constructor({
		env = process.env,
		now = Date.now,
		owner = currentOwner(),
		bootId = currentBoot(),
		stop = stopScope,
	}: LedgerOptions = {}) {
		const namespace = pidNamespace();
		const host = namespace === undefined ? ledgerHost() : `${ledgerHost()}-pid${namespace}`;
		super(
			join(gateDirectory([], env), `gate-v${SCHEMA_VERSION}-${host}.sqlite`),
			SCHEMA_VERSION,
			"lease ledger",
			`CREATE TABLE leases (${FIELDS.map((field) => COLUMNS[field].join(" ")).join(", ")});
			CREATE TABLE positions (last INTEGER NOT NULL);
			INSERT INTO positions VALUES (0)`,
			now,
		);
		this.#owner = { ...owner, host: ledgerHost() };
		this.#bootId = bootId;
		this.#stop = stop;
	}

	/** Every live lease in order, including reservations for dead owners whose scopes are still stopping. */
	leases(): Lease[] {
		const read = () => this.run((database) => this.#read(database));
		const leases = read();
		const now = this.now();
		const deadOwners = this.#probeDead(leases, now);
		if (!leases.some((lease) => this.#isDead(lease, now, deadOwners) || this.#stale(lease, now))) return leases;
		this.#exclusive(() => {}, deadOwners);
		return read();
	}

	/** Read live leases without reaping dead owners. Admission has already performed the destructive cleanup. */
	snapshot(): Lease[] {
		const leases = this.run((database) => this.#read(database));
		const now = this.now();
		const deadOwners = this.#probeDead(leases, now);
		return leases.filter((lease) => !this.#isDead(lease, now, deadOwners));
	}

	/**
	 * Read raw and live leases once and probe owner liveness outside the write lock, so pre-lock host sampling and
	 * the ensuing `enqueue`, `poll`, or `claimAgent` share one table read and one liveness pass.
	 */
	preSample(): LedgerSample {
		const raw = this.run((database) => this.#read(database));
		const now = this.now();
		const deadOwners = this.#probeDead(raw, now);
		const live: Lease[] = [];
		let needsCleanup = false;
		for (const lease of raw) {
			const dead = this.#isDead(lease, now, deadOwners);
			if (dead || this.#stale(lease, now)) needsCleanup = true;
			if (!dead) live.push(lease);
		}
		return { raw, live, deadOwners, needsCleanup };
	}

	/**
	 * Queue a command, starting it in the same transaction when `decide` finds room, so nothing sees it wait in between.
	 * Returns its lease, and what it waits for.
	 */
	enqueue<W>(
		{ agent, ...request }: LeaseRequest,
		decide: Decide<W>,
		sample?: LedgerSample,
	): { id: string; wait: W | undefined } {
		const result = this.#exclusive((database, now) => {
			const upgraded =
				agent === undefined ? undefined : this.#read(database).find(({ id, kind }) => id === agent && kind === "agent");
			const lease: Lease = {
				...this.#lease(database, "command", now),
				...request,
				// In its agent's place, though it only starts to wait now.
				...(upgraded && { id: upgraded.id, seq: upgraded.seq }),
			};
			this.#write(database, lease);
			return { lease, wait: this.#settle(database, lease, decide, now) };
		}, sample?.deadOwners);
		const { id } = result.lease;
		this.#held.set(id, {
			lease: result.lease,
			// Until its release, waiting or running, since a wait may outlast the leases nothing refreshes.
			refresh:
				this.#owner.start === undefined ? setInterval(() => this.#beat(id, () => {}), REFRESH_MS).unref() : undefined,
		});
		return { id, wait: result.wait };
	}

	/** Start a queued command when `decide` finds room, or return what it waits for. */
	poll<W>(id: string, decide: Decide<W>, sample?: LedgerSample): W | undefined {
		// Most polls find no room, so they read alone; one that finds some decides again under the write lock.
		const leases = sample && !sample.needsCleanup ? sample.live : this.leases();
		const own = leases.find((lease) => lease.id === id);
		if (own !== undefined) {
			const { wait } = decide(leases, own, this.now());
			if (wait !== undefined) return wait;
		}
		return this.#exclusive((database, now) => {
			const { lease } = this.#held.get(id)!;
			lease.refreshedAt = now; // Or one whose host slept would be put back expired.
			this.#restore(database, lease);
			return this.#settle(database, lease, decide, now);
		}, new Set());
	}

	/** The running command `id`, or undefined once it ended or where this ledger never held it. */
	running(id: string): Lease | undefined {
		return this.leases().find((lease) => lease.id === id && lease.kind === "command" && lease.state === "running");
	}

	/** Claim room for one agent for PENDING_MS, or return why `refuse` finds none. */
	claimAgent<W>(
		request: Pick<Lease, "cpus" | "predictedBytes">,
		refuse: (leases: Lease[], now: number) => W | null,
		sample?: LedgerSample,
	): { id: string } | { reason: W } {
		const leases = sample && !sample.needsCleanup ? sample.live : this.leases();
		const reason = refuse(leases, this.now());
		if (reason !== null) return { reason };
		return this.#exclusive((database, now) => {
			const reason = refuse(this.#read(database), now);
			if (reason !== null) return { reason };
			const lease = { ...this.#lease(database, "agent", now), ...request };
			this.#write(database, lease);
			return { id: lease.id };
		}, new Set());
	}

	/**
	 * Record the memory a running command and those nested in it hold now.
	 * When PID identity is recorded, skip writes under a 5% change after a cheap read confirms the row still exists
	 * (preserving recovery if the ledger was quarantined or replaced).
	 */
	measure(id: string, bytes: number): void {
		const held = this.#held.get(id);
		if (held === undefined) return;
		const previous = held.lease.currentRssBytes;
		const minor = previous === bytes || (previous > 0 && Math.abs(bytes - previous) / previous < 0.05);
		if (this.#owner.start !== undefined && minor) {
			try {
				const exists = this.run((database) => database.query("SELECT 1 FROM leases WHERE id = ?").get(id) !== null);
				if (exists) return;
			} catch (error) {
				process.stderr.write(`quest gate: cannot refresh ${id}: ${message(error)}\n`);
				return;
			}
		}
		this.#beat(id, (lease) => {
			lease.currentRssBytes = bytes;
		});
	}

	/** Give up a command's lease. One that cannot be removed ends with this process, so that fails nothing. */
	release(id: string): void {
		clearInterval(this.#held.get(id)?.refresh);
		this.#held.delete(id);
		try {
			this.run((database) => database.query("DELETE FROM leases WHERE id = ?").run(id));
		} catch (error) {
			process.stderr.write(`quest gate: cannot release ${id}: ${message(error)}\n`);
		}
	}

	/** Close the connection and stop refreshing what this process still holds. */
	protected override beforeClose(): void {
		for (const { refresh } of this.#held.values()) clearInterval(refresh);
	}

	/** Refresh a held lease as `change` leaves it. A failure only leaves the last reading, which the next replaces. */
	#beat(id: string, change: (lease: Lease) => void): void {
		const held = this.#held.get(id);
		if (held === undefined) return;
		const { lease } = held;
		const previousRss = lease.currentRssBytes;
		const previousRefreshed = lease.refreshedAt;
		lease.refreshedAt = this.now();
		change(lease);
		try {
			this.run((database) =>
				database
					.transaction(() => {
						this.#restore(database, lease);
						database
							.query("UPDATE leases SET refreshed_at = ?, current_rss_bytes = ? WHERE id = ?")
							.run(lease.refreshedAt, lease.currentRssBytes, id);
					})
					.immediate(),
			);
		} catch (error) {
			lease.currentRssBytes = previousRss;
			lease.refreshedAt = previousRefreshed;
			process.stderr.write(`quest gate: cannot refresh ${id}: ${message(error)}\n`);
		}
	}

	/** Mark `lease` running when `decide` lets it start, or return what it waits for. */
	#settle<W>(database: Database, lease: Lease, decide: Decide<W>, now: number): W | undefined {
		const leases = this.#read(database);
		const { wait, ...start } = decide(leases, leases.find(({ id }) => id === lease.id)!, now);
		if (wait !== undefined) return wait;
		Object.assign(lease, start, { state: "running", admittedAt: now, refreshedAt: now });
		this.#write(database, lease);
		return undefined;
	}

	/** A new lease of this process's, last in line, reserving nothing yet. */
	#lease(database: Database, kind: Lease["kind"], now: number): Lease {
		return {
			id: `${kind === "agent" ? "agent" : "cmd"}-${randomUUID()}`,
			seq: this.#next(database),
			kind,
			state: kind === "agent" ? "pending" : "queued",
			host: this.#owner.host,
			bootId: this.#bootId,
			pid: this.#owner.pid,
			pidStart: this.#owner.start ?? null,
			unit: null,
			priority: false,
			backfilled: false,
			light: false,
			parentId: null,
			inheritsParent: false,
			cpus: 1,
			predictedBytes: 0,
			currentRssBytes: 0,
			createdAt: now,
			admittedAt: null,
			refreshedAt: now,
			reapStartedAt: null,
		};
	}

	#read = (database: Database): Lease[] => database.query<Row, []>(`${SELECT} ORDER BY seq`).all().map(parse);

	/** The writer lock serializes allocations, including restores into a replacement ledger. */
	#next(database: Database, restore?: number): number {
		if (restore !== undefined && !database.query("SELECT 1 FROM leases WHERE seq = ?").get(restore)) {
			database.query("UPDATE positions SET last = MAX(last, ?)").run(restore);
			return restore;
		}
		return database.query<{ last: number }, []>("UPDATE positions SET last = last + 1 RETURNING last").get()!.last;
	}

	#write(database: Database, lease: Lease): void {
		const update = NAMES.slice(1)
			.map((name) => `${name} = excluded.${name}`)
			.join(", ");
		database
			.query(`INSERT ${WRITE} ON CONFLICT(id) DO UPDATE SET ${update}`)
			.run(...FIELDS.map((field) => lease[field]));
	}

	/** Put back a held lease that is missing: a suspended process's expired, or the ledger was replaced. */
	#restore(database: Database, lease: Lease): void {
		const row = database.query<{ seq: number }, [string]>("SELECT seq FROM leases WHERE id = ?").get(lease.id);
		if (row) {
			lease.seq = row.seq;
			return;
		}
		lease.seq = this.#next(database, lease.seq);
		this.#write(database, lease);
	}

	/** Pure expiration checks that need no OS process probes. */
	#expired(lease: Lease, now: number): boolean {
		// Either way from its start, so one dated ahead by a clock that stepped back expires too.
		if (lease.kind === "agent") return Math.abs(now - lease.createdAt) >= PENDING_MS;
		if (this.#rebooted(lease)) return true;
		if (lease.state === "reaping") return false;
		return lease.pidStart === null && Math.abs(now - lease.refreshedAt) >= 3 * REFRESH_MS;
	}

	/** Probe each unique command owner outside the SQLite write lock so `/proc` or `kill(0)` never holds it. */
	#probeDead(leases: Lease[], now: number): Set<string> {
		const checked = new Set<string>();
		const dead = new Set<string>();
		const localHost = ledgerHost();
		for (const lease of leases) {
			if (lease.kind !== "command" || lease.state === "reaping" || this.#expired(lease, now)) continue;
			const key = ownerKey(lease);
			if (checked.has(key)) continue;
			checked.add(key);
			if (!alive({ host: lease.host, pid: lease.pid, start: lease.pidStart ?? undefined }, localHost)) dead.add(key);
		}
		return dead;
	}

	/** Whether nothing holds this lease any more, using pre-probed owner liveness. */
	#isDead(lease: Lease, now: number, deadOwners: ReadonlySet<string>): boolean {
		if (this.#expired(lease, now)) return true;
		if (lease.kind !== "command" || lease.state === "reaping") return false;
		return deadOwners.has(ownerKey(lease));
	}

	#rebooted = ({ bootId }: Lease) => bootId !== null && this.#bootId !== null && bootId !== this.#bootId;

	/** Whether the process that was stopping a dead command must have died itself, or failed. */
	#stale = ({ state, reapStartedAt }: Lease, now: number) =>
		state === "reaping" && Math.abs(now - reapStartedAt!) > REAP_MS;

	/**
	 * Remove dead leases, and return those whose scope may still run, for the caller to stop once its transaction ends.
	 * Each keeps its reservation, as `reaping`, until then.
	 */
	#claimDead(database: Database, now: number, deadOwners: ReadonlySet<string>): Lease[] {
		return this.#read(database).filter((lease) => {
			const dead = this.#isDead(lease, now, deadOwners);
			if (!dead && !this.#stale(lease, now)) return false;
			if (lease.unit !== null && occupies(lease) && !this.#rebooted(lease)) {
				database.query("UPDATE leases SET state = 'reaping', reap_started_at = ? WHERE id = ?").run(now, lease.id);
				return true;
			}
			database.query("DELETE FROM leases WHERE id = ?").run(lease.id);
			return false;
		});
	}

	async #reap({ id, unit }: Lease): Promise<void> {
		try {
			const stopping = this.#stop(unit!);
			if (stopping) await stopping;
		} catch (error) {
			// systemd removes the slice with its last scope, so without either, nothing is left to stop.
			if (existsSync(unit!) || existsSync(dirname(unit!))) {
				process.stderr.write(`quest gate: ${message(error)}\n`);
				return;
			}
		}
		// The caller (often a one-shot probe) may already have closed its connection. Never recreate
		// a removed ledger or wait behind another writer. A later reader can claim a stale reap.
		const database = new Database(this.path, { readwrite: true, create: false });
		try {
			database.run("PRAGMA busy_timeout = 0");
			database.query("DELETE FROM leases WHERE id = ? AND state = 'reaping' AND unit = ?").run(id, unit);
		} finally {
			database.close();
		}
	}

	/** Run `action` alone under the write lock, on live leases only. Liveness is probed before taking the lock. */
	#exclusive<T>(action: (database: Database, now: number) => T, deadOwners?: ReadonlySet<string>): T {
		const probed =
			deadOwners ??
			this.#probeDead(
				this.run((database) => this.#read(database)),
				this.now(),
			);
		const { claimed, result } = this.run((database) =>
			database
				.transaction(() => {
					const now = this.now();
					return { claimed: this.#claimDead(database, now, probed), result: action(database, now) };
				})
				.immediate(),
		);
		// The transaction committed. A cleanup failure must never hide a newly acquired lease from its owner.
		for (const lease of claimed)
			void this.#reap(lease).catch((error) =>
				process.stderr.write(`quest gate: cannot reap ${lease.id}: ${message(error)}\n`),
			);
		return result;
	}
}

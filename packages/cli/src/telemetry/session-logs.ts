// Reading the JSONL logs agents keep of their sessions on this host.
import { closeSync, existsSync, openSync, readdirSync, readSync } from "node:fs";
import { basename, join } from "node:path";
import type { Session } from "./sessions";

/**
 * Visit each line of the file at `path`, reading it in bounded chunks since logs reach gigabytes. The last line is
 * marked incomplete when no newline ends it, as while its session is still writing it. Reading stops once `visit`
 * returns false.
 */
export function eachLine(path: string, visit: (line: string, complete: boolean) => boolean | undefined): void {
	const fd = openSync(path, "r");
	try {
		// Prefix readers usually stop here (the first message ended within 57 KB in 95% of 3,718 Claude logs).
		let chunk = Buffer.alloc(64 * 1024);
		const bulk = 1 << 22;
		let rest = Buffer.alloc(0);
		for (let read = readSync(fd, chunk); read > 0; read = readSync(fd, chunk)) {
			const data = rest.length ? Buffer.concat([rest, chunk.subarray(0, read)]) : chunk.subarray(0, read);
			let start = 0;
			for (let end = data.indexOf(10); end >= 0; end = data.indexOf(10, start)) {
				if (end > start && visit(data.toString("utf8", start, end), true) === false) return;
				start = end + 1;
			}
			rest = Buffer.from(data.subarray(start));
			if (read === chunk.length && chunk.length < bulk) chunk = Buffer.alloc(bulk);
		}
		if (rest.length) visit(rest.toString("utf8"), false);
	} finally {
		closeSync(fd);
	}
}

/**
 * One JSON record of a log line, or null for an incomplete last line. With `skip`, a complete line that is not JSON,
 * such as a partial record a crashed write left mid-file, is counted through it and read as null instead of failing.
 */
export function parseLine(
	path: string,
	line: string,
	complete: boolean,
	skip?: () => void,
): Record<string, unknown> | null {
	try {
		return JSON.parse(line) as Record<string, unknown>;
	} catch (error) {
		if (!complete) return null;
		if (skip) {
			skip();
			return null;
		}
		throw new Error(`${path} has a line that is not JSON: ${(error as Error).message}`);
	}
}

/**
 * Claude copies the first message UUID across resumes, even when it rewrites sessionId. A fork can copy it too,
 * but token-max starts the fork at its own first request. Attachments before the message have UUIDs of their own.
 */
export function claudeResumeLineage({ harness, parent, host, id, files }: Session): string | undefined {
	if (harness !== "claude" || parent !== null || host !== null) return;
	// token-max can list a fork's copy alongside the original.
	const path = files.length === 1 ? files[0] : files.find((file) => basename(file) === `${id}.jsonl`);
	if (!path) return;
	let lineage: string | undefined;
	try {
		eachLine(path, (line, complete) => {
			if (!complete) return false;
			const record = parseLine(path, line, complete, () => {});
			// Damage could hide the first message. Never substitute a later turn's UUID.
			if (typeof record?.type !== "string") return false;
			if (record.type !== "user" && record.type !== "assistant") return true;
			const { uuid } = record;
			if (typeof uuid === "string" && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(uuid)) lineage = uuid;
			return false;
		});
	} catch (error) {
		// Claude may remove the original between token-max's scan and this read.
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	return lineage;
}

/** Claude Code's session logs by session ID, from each config directory Claude Code uses, once each. */
export function claudeLogs(deps: { env: NodeJS.ProcessEnv; home: string }): Map<string, string> {
	const configured = deps.env.CLAUDE_CONFIG_DIR?.split(",")
		.map((dir) => dir.trim())
		.filter(Boolean);
	const dirs = configured?.length ? configured : [join(deps.home, ".config", "claude"), join(deps.home, ".claude")];
	const logs = new Map<string, string>();
	for (const dir of dirs) {
		const projects = join(dir, "projects");
		if (!existsSync(projects)) continue;
		for (const project of readdirSync(projects, { withFileTypes: true })) {
			if (!project.isDirectory()) continue;
			for (const file of readdirSync(join(projects, project.name)))
				if (file.endsWith(".jsonl") && !logs.has(file.slice(0, -6)))
					logs.set(file.slice(0, -6), join(projects, project.name, file));
		}
	}
	return logs;
}

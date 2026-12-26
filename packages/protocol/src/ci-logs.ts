import { CI_STATUSES } from "./ci";
import { redactCiText } from "./redact";
import { type Infer, parse, s } from "./schema";

/** Scheduler upload budget. One Worker isolate has 128 MiB, so stream the inflated log a record at a time. */
export const CI_LOG_UPLOAD_LIMIT = 25 * 1024 * 1024;
/** Decoded budget, so a highly compressible upload cannot cost a Worker unbounded work. */
export const CI_LOG_INFLATED_LIMIT = 128 * 1024 * 1024;
export const CI_LOG_PATH = "/ci/logs/";
export const CI_LOG_ID = /^(pub|prv)_[a-zA-Z0-9_-]+$/;
export const CI_LOG_MAX_AGE = 30 * 86400;

const header = s.object({
	repository: s.repository,
	visibility: s.enum(["public", "private"]),
	createdAt: s.instant,
});
const label = s.line(1024); // Same name limit as CI job and stage uploads.
const task = s.refine(
	s.object({
		name: label,
		unit: s.optional(label),
		platform: label,
		status: s.enum(CI_STATUSES),
		startedAt: s.instant,
		endedAt: s.instant,
		exitCode: s.nullable(s.integer()),
	}),
	({ startedAt, endedAt }, at) => s.ordered({ start: startedAt, end: endedAt }, at),
);

export type CiLogHeader = Infer<typeof header>;
export type CiLogTask = Infer<typeof task>;
export type CiLog = CiLogHeader & { tasks: (CiLogTask & { output: string })[] };

export function ciLogUrl(id: string, visibility: CiLogHeader["visibility"]): string {
	// An R2 key is at most 1024 UTF-8 bytes. Only ASCII is allowed here.
	if (id.length > 1024 || !CI_LOG_ID.test(id) || id.startsWith("pub_") !== (visibility === "public"))
		throw new Error("Invalid CI log ID for visibility");
	return `https://kixel.quest${CI_LOG_PATH}${id}`;
}

export function cleanTask(value: unknown): CiLogTask {
	const fields = parse(task, value, "CI log task");
	const clean = (name: string) => redactCiText(name, false);
	return {
		...fields,
		name: clean(fields.name),
		platform: clean(fields.platform),
		...(fields.unit === undefined ? {} : { unit: clean(fields.unit) }),
	};
}

// JSON Lines: one header, then a task record followed by its output strings. Redact before
// splitting, so an escape sequence or a credential crossing a chunk boundary can't hide it.
const CHUNK = 64 * 1024; // One DEFLATE stored block (rounded up).
export function* ciLogRecords({ tasks, ...meta }: CiLog) {
	yield parse(header, meta, "CI log header");
	if (!tasks.length) throw new Error("CI log has no tasks");
	for (const { output, ...fields } of tasks) {
		yield cleanTask(fields);
		const text = redactCiText(output, true);
		for (let i = 0; i < text.length; ) {
			let end = Math.min(i + CHUNK, text.length);
			if (end < text.length) {
				if (/[\uD800-\uDBFF]/.test(text[end - 1]!)) end--;
				// Only complete SGR escapes survive redaction. Keep each intact for the Worker's second pass.
				const part = text.slice(i, end);
				const escapeAt = part.lastIndexOf("\x1b");
				if (escapeAt >= 0 && !part.includes("m", escapeAt)) {
					// Drop only the style instruction if it cannot fit even in an empty record.
					if (escapeAt === 0) {
						i = text.indexOf("m", end) + 1;
						continue;
					}
					end = i + escapeAt;
				}
			}
			yield text.slice(i, end);
			i = end;
		}
	}
}

export const parseCiHeader = (value: unknown) => parse(header, value, "CI log header");
// A JSON-escaped code unit uses up to six characters plus the surrounding quotes.
export const CI_LOG_RECORD_LIMIT = CHUNK * 6 + 2;

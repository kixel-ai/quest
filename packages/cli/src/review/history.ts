// Reads of the reviewed commits, never of the checkout.

import { spawnSync } from "node:child_process";
import { closeSync, mkdirSync, openSync, readSync, renameSync, rmSync, writeSync } from "node:fs";
import { extname, join } from "node:path";
import { git } from "../sys/git";
import { ReviewRefusal } from "./errors";
import type { Context } from "./harnesses/types";

/** The empty tree in `root`'s object format, whose attributes are none. */
export const emptyTree = (root: string) => git(root, ["hash-object", "-t", "tree", "--stdin"], { input: "" });

/**
 * Refuse a Git older than 2.41, whose missing `--attr-source` would let a head's `.gitattributes` hide its hunks from
 * reviewers.
 */
export function requireAttrSource(): void {
	const printed = spawnSync("git", ["version"], { encoding: "utf8" }).stdout?.trim() ?? "";
	const [major, minor] = (/(\d+)\.(\d+)/.exec(printed) ?? []).slice(1).map(Number);
	// A Git that prints no version fails on the first command that needs it.
	if (major === undefined || minor === undefined || major > 2 || (major === 2 && minor >= 41)) return;
	throw new ReviewRefusal(
		`quest needs Git 2.41 or later, but ${printed} is installed; upgrade Git, whose --attr-source keeps the head's .gitattributes from hiding its hunks from reviewers`,
	);
}

/** The text of `path` at commit `base`. */
export const show = (root: string, base: string, path: string) => git(root, ["show", `${base}:${path}`]);

/** Whether the checkout holds commit `sha`, which a head force-pushed away before this clone fetched it is not. */
export function present(root: string, sha: string): boolean {
	try {
		git(root, ["cat-file", "-e", `${sha}^{commit}`]);
		return true;
	} catch {
		return false;
	}
}

/** Whether `later` descends from `earlier`, or is it; false when either commit is missing. */
export function descends(root: string, earlier: string, later: string): boolean {
	return present(root, earlier) && covers(root, earlier, later);
}

/** Quote paths to compare even non-UTF-8 names losslessly, checking both modes and full object IDs. */
export function rawDiff(root: string, base: string, tip: string): string {
	return git(root, [
		"-c",
		"core.quotePath=true",
		"diff",
		"--raw",
		"--no-abbrev",
		"--no-renames",
		"--ignore-submodules=none",
		base,
		tip,
	]);
}

/** Whether a change from `earlier`'s merge base spans one from `later`'s: `later` descends from it, as when the base moved on. */
export function covers(root: string, earlier: string, later: string): boolean {
	try {
		git(root, ["merge-base", "--is-ancestor", earlier, later]);
		return true;
	} catch {
		return false;
	}
}

/** Whether commit `base` holds `path`. */
export function exists(root: string, base: string, path: string): boolean {
	return git(root, ["ls-tree", "--name-only", base, "--", path]) !== "";
}

/**
 * The flags of every diff a model reads, in place of the checkout's own: each file as text, since a head can plant a NUL
 * byte to trip Git's binary detection, which ignores attributes, with no helper or driver, and every submodule update.
 * Callers add `--attr-source=<empty tree>`, which keeps the head's attributes out.
 */
export const DIFF_FLAGS = ["--text", "--no-ext-diff", "--no-textconv", "--no-color", "--ignore-submodules=none"];

/** `git diff` with `args` in the form a model reads, with no attributes but those of `empty`, the empty tree. */
export const modelDiff = (root: string, empty: string, args: string[]) =>
	git(root, [`--attr-source=${empty}`, "diff", ...DIFF_FLAGS, ...args]);

/** How companion escaped diff files represent non-printable and non-ASCII bytes. */
export const ESCAPES = "with each byte outside printable ASCII, and each backslash, written as \\xHH";

/**
 * `bytes` with each byte outside printable ASCII, and each backslash, written as `\xHH`, so an escape reads apart from
 * the same text in the source; tabs and newlines stay unless `controls`.
 */
export function escaped(bytes: Buffer, controls = false): Buffer {
	const out = Buffer.allocUnsafe(bytes.length * 4);
	let at = 0;
	for (const byte of bytes) {
		if ((!controls && (byte === 9 || byte === 10)) || (byte >= 32 && byte < 127 && byte !== 92)) out[at++] = byte;
		else at += out.write(`\\x${byte.toString(16).padStart(2, "0")}`, at, "latin1");
	}
	return out.subarray(0, at);
}

const SECTION_MARKER = Buffer.from("diff --git ");
const DEFAULT_CHUNK_SIZE = 1 << 20;
const EXTENDED_HEADERS = [
	"old mode ",
	"new mode ",
	"deleted file mode ",
	"new file mode ",
	"copy from ",
	"copy to ",
	"rename from ",
	"rename to ",
	"similarity index ",
	"dissimilarity index ",
	"index ",
].map((prefix) => Buffer.from(prefix));

interface Section {
	start: number;
	end: number;
	needsEscape: boolean;
}

function writeAll(fd: number, data: Buffer): void {
	let offset = 0;
	while (offset < data.length) offset += writeSync(fd, data, offset, data.length - offset);
}

function isExtendedHeader(line: Buffer): boolean {
	return EXTENDED_HEADERS.some(
		(prefix) => line.length >= prefix.length && line.subarray(0, prefix.length).equals(prefix),
	);
}

function safeHeaderLine(line: Buffer): Buffer {
	let control = false;
	for (const byte of line) {
		if (byte < 0x20 || byte === 0x7f) {
			control = true;
			break;
		}
	}
	if (!control) {
		try {
			new TextDecoder("utf-8", { fatal: true }).decode(line);
			return line;
		} catch {
			// Fall through to escape invalid UTF-8 bytes in the header.
		}
	}
	return escaped(line, true);
}

/**
 * Scan a unified `--patch` file once in `chunkSize` chunks, splitting on `diff --git ` at offset 0 or right after
 * `0x0a` and checking each section for NUL bytes or invalid UTF-8.
 */
function scanSections(fd: number, chunkSize: number): Section[] {
	const sections: Section[] = [];
	let current: Section | null = null;
	let decoder = new TextDecoder("utf-8", { fatal: true });
	let atLineStart = true;
	let matched = 0;

	const feedCurrent = (bytes: Buffer, startAt: number) => {
		if (current === null) {
			current = { start: startAt, end: 0, needsEscape: false };
			decoder = new TextDecoder("utf-8", { fatal: true });
		}
		if (current.needsEscape || bytes.length === 0) return;
		if (bytes.includes(0)) {
			current.needsEscape = true;
			return;
		}
		try {
			decoder.decode(bytes, { stream: true });
		} catch {
			current.needsEscape = true;
		}
	};

	const closeCurrent = (end: number) => {
		if (current === null) return;
		if (!current.needsEscape) {
			try {
				decoder.decode();
			} catch {
				current.needsEscape = true;
			}
		}
		current.end = end;
		sections.push(current);
		current = null;
	};

	const buf = Buffer.allocUnsafe(chunkSize);
	let fileOffset = 0;
	for (;;) {
		const read = readSync(fd, buf, 0, chunkSize, fileOffset);
		if (read <= 0) break;
		const slice = buf.subarray(0, read);
		let i = 0;
		while (i < slice.length) {
			if (atLineStart) {
				while (i < slice.length && matched < SECTION_MARKER.length) {
					if (slice[i] === SECTION_MARKER[matched]) {
						matched++;
						i++;
						if (matched === SECTION_MARKER.length) {
							const sectionStart = fileOffset + i - SECTION_MARKER.length;
							closeCurrent(sectionStart);
							current = { start: sectionStart, end: 0, needsEscape: false };
							decoder = new TextDecoder("utf-8", { fatal: true });
							atLineStart = false;
							matched = 0;
							break;
						}
					} else {
						const startAt = fileOffset + i - matched;
						if (matched > 0) feedCurrent(SECTION_MARKER.subarray(0, matched), startAt);
						else if (current === null) {
							current = { start: startAt, end: 0, needsEscape: false };
							decoder = new TextDecoder("utf-8", { fatal: true });
						}
						atLineStart = false;
						matched = 0;
						break;
					}
				}
			} else {
				const nl = slice.indexOf(0x0a, i);
				if (nl === -1) {
					feedCurrent(slice.subarray(i), fileOffset + i);
					i = slice.length;
				} else {
					feedCurrent(slice.subarray(i, nl + 1), fileOffset + i);
					i = nl + 1;
					atLineStart = true;
					matched = 0;
				}
			}
		}
		fileOffset += read;
	}
	if (matched > 0) feedCurrent(SECTION_MARKER.subarray(0, matched), fileOffset - matched);
	closeCurrent(fileOffset);
	return sections;
}

/** Read a section's `diff --git` line and extended headers, stopping at the first body line. */
function readHeaderLines(fd: number, start: number, end: number, chunkSize: number): Buffer[] {
	const lines: Buffer[] = [];
	const buf = Buffer.allocUnsafe(Math.min(chunkSize, Math.max(1, end - start)));
	let pos = start;
	let pending: Buffer[] = [];
	while (pos < end) {
		const read = readSync(fd, buf, 0, Math.min(buf.length, end - pos), pos);
		if (read <= 0) break;
		pos += read;
		let offset = 0;
		while (offset < read) {
			const nl = buf.indexOf(0x0a, offset);
			if (nl === -1 || nl >= read) {
				pending.push(Buffer.from(buf.subarray(offset, read)));
				offset = read;
			} else {
				pending.push(Buffer.from(buf.subarray(offset, nl)));
				const line = pending.length === 1 ? pending[0]! : Buffer.concat(pending);
				pending = [];
				if (lines.length === 0 || isExtendedHeader(line)) {
					lines.push(line);
					offset = nl + 1;
				} else {
					return lines;
				}
			}
		}
	}
	if (pending.length > 0) {
		const line = pending.length === 1 ? pending[0]! : Buffer.concat(pending);
		if (lines.length === 0 || isExtendedHeader(line)) lines.push(line);
	}
	return lines;
}

function copyRange(input: number, output: number, start: number, end: number, buf: Buffer, encoded: boolean): void {
	let pos = start;
	while (pos < end) {
		const read = readSync(input, buf, 0, Math.min(buf.length, end - pos), pos);
		if (read <= 0) break;
		const slice = buf.subarray(0, read);
		writeAll(output, encoded ? escaped(slice) : slice);
		pos += read;
	}
}

/**
 * Keep clean UTF-8 diff sections in `file` byte-for-byte untouched, and move any section containing a NUL byte or
 * invalid UTF-8 into its own `\xHH`-escaped companion patch under `companionDir`, leaving a compact UTF-8 stub in its
 * place. Returns all written diff paths (the main patch first, followed by any companion patches).
 */
export function sanitizeDiff(file: string, companionDir: string, chunkSize = DEFAULT_CHUNK_SIZE): string[] {
	const scanFd = openSync(file, "r");
	let sections: Section[];
	try {
		sections = scanSections(scanFd, chunkSize);
	} finally {
		closeSync(scanFd);
	}
	if (!sections.some((section) => section.needsEscape)) return [file];

	mkdirSync(companionDir, { recursive: true, mode: 0o700 });
	const next = `${file}.next`;
	const written = [file];
	let renamed = false;
	try {
		const input = openSync(file, "r");
		try {
			const output = openSync(next, "wx", 0o600);
			try {
				const buf = Buffer.allocUnsafe(chunkSize);
				let companionIndex = 0;
				for (const section of sections) {
					if (!section.needsEscape) {
						copyRange(input, output, section.start, section.end, buf, false);
						continue;
					}
					companionIndex++;
					const companion = join(companionDir, `${companionIndex}.patch`);
					const companionFd = openSync(companion, "wx", 0o600);
					try {
						copyRange(input, companionFd, section.start, section.end, buf, true);
					} finally {
						closeSync(companionFd);
					}
					written.push(companion);
					for (const header of readHeaderLines(input, section.start, section.end, chunkSize)) {
						writeAll(output, safeHeaderLine(header));
						writeAll(output, Buffer.from("\n"));
					}
					writeAll(
						output,
						Buffer.from(`Binary or non-UTF-8 diff omitted; ${companion} holds its diff, ${ESCAPES}\n`, "utf8"),
					);
				}
			} finally {
				closeSync(output);
			}
		} finally {
			closeSync(input);
		}
		renameSync(next, file);
		renamed = true;
	} finally {
		if (!renamed) rmSync(next, { force: true });
	}
	return written;
}

/**
 * Write `range`'s diff as `name` in the round's readable directory, isolating any binary or non-UTF-8 sections into
 * escaped companion patches, and return every diff path written (the main patch first).
 */
export function roundDiff(context: Context, empty: string, name: string, range: string): string[] {
	const file = join(context.readable!, name);
	git(context.root, [
		"-c",
		"core.quotePath=false",
		`--attr-source=${empty}`,
		"diff",
		...DIFF_FLAGS,
		"--patch",
		`--output=${file}`,
		...range.split(" "),
	]);
	const ext = extname(file);
	const companionDir = ext ? file.slice(0, -ext.length) : `${file}.parts`;
	return sanitizeDiff(file, companionDir);
}

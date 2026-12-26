// Loosely typed values from a CLI's output and environment.

import { createHash } from "node:crypto";

/** The JSON object a line holds, if it holds one. */
export function json(line: string): Record<string, unknown> | undefined {
	try {
		const value: unknown = JSON.parse(line);
		return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;
	} catch {
		return undefined;
	}
}

/** `value` as an object with named fields, if it is one. */
export const record = (value: unknown) =>
	typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;
/** `value` as a count, else zero. */
export const count = (value: unknown) => (typeof value === "number" ? value : 0);
/** `value` as a string, if it is one. */
export const text = (value: unknown) => (typeof value === "string" ? value : undefined);

/** Whether a credential is set: Codex trims one and reads a blank one as unset, falling back to its stored login. */
export const set = (value: string | undefined) => Boolean(value?.trim());

/** Claude Code turns a switch on only for `1`, `true`, `yes`, or `on`, so `0` or `false` sets nothing. */
export const enabled = (value: string | undefined) => /^\s*(1|true|yes|on)\s*$/i.test(value ?? "");

/** `list` as prose. */
export const names = (list: string[]) => list.join(" and ");

/** A short content hash, for file names and equality. */
export const digest = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 16);

/** A complete SHA-256 digest for values sent across the review wire. */
export const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

// Shared GitHub response and URL primitives.
import type { Repository } from "@kixel-ai/quest-core/forge";

export const API = "https://api.github.com";

/** A JSON object from a GitHub response. */
export type ObjectValue = Record<string, unknown>;

/** The REST path of a repository. */
export function repositoryPath(repository: Repository): string {
	return `/repos/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.repo)}`;
}

/** A login, a committer name without spaces, or `-` for a deleted account. */
export function actor(value: unknown): string {
	if (value === null || value === undefined) return "-";
	const record = object(value);
	return typeof record.login === "string"
		? record.login
		: typeof record.name === "string"
			? record.name.replace(/\s/g, "_")
			: "-";
}

/** The error for a GitHub value of the wrong shape, naming it by `context` when the caller says what it read. */
function invalid(expected: string, value: unknown, context: string | undefined): Error {
	const found =
		value === null ? "null" : value === "" ? "an empty string" : Array.isArray(value) ? "array" : typeof value;
	return new Error(
		`invalid GitHub response${context === undefined ? "" : ` for ${context}`}: expected ${expected}, got ${found}`,
	);
}

/** `value` as a JSON object, or a thrown invalid-response error naming `context`, the operation or field read. */
export function object(value: unknown, context?: string): ObjectValue {
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw invalid("an object", value, context);
	return value as ObjectValue;
}

/** `value` as an array of JSON objects, or a thrown invalid-response error naming `context`. */
export function array(value: unknown, context?: string): ObjectValue[] {
	if (!Array.isArray(value)) throw invalid("an array", value, context);
	return value.map((row, index) => object(row, `${context ?? "array"}[${index}]`));
}

/** `value` as a nonempty string, or a thrown invalid-response error naming `context`. */
export function string(value: unknown, context?: string): string {
	if (typeof value !== "string" || !value) throw invalid("a nonempty string", value, context);
	return value;
}

/** The URL a response's `Link` header gives for `relation`, such as the next page. */
export function link(response: Response, relation: string): string | undefined {
	return response.headers
		.get("link")
		?.split(",")
		.map((entry) => /<([^>]+)>;\s*rel="([^"]+)"/.exec(entry.trim()))
		.find((match) => match?.[2] === relation)?.[1];
}

/** GitHub's reason in an error body, such as why it refused to create a pull request. */
export function explanation(body: string): string | undefined {
	try {
		const parsed = object(JSON.parse(body));
		const errors = Array.isArray(parsed.errors) ? (parsed.errors as unknown[]) : [];
		const parts = [parsed.message, ...errors.map((error) => (error as ObjectValue | null)?.message)];
		return parts.filter((part): part is string => typeof part === "string" && part !== "").join(": ") || undefined;
	} catch {
		return undefined;
	}
}

export function message(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

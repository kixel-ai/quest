// TOML text, such as a `quest.toml`, a `Cargo.lock`, or a CLI's config, as plain objects.

/** Text {@link parseToml} cannot parse; its message says why, and can quote the text. */
export class TomlError extends Error {}

/** A TOML document's root table: tables are plain objects, and dates are Temporal ones. */
export function parseToml(text: string): Record<string, unknown> {
	try {
		return Bun.TOML.parse(text) as Record<string, unknown>;
	} catch (error) {
		// Bad syntax is a SyntaxError, and tables nested too deep to parse are a RangeError.
		if (error instanceof SyntaxError) throw new TomlError(error.message.replace(/^TOML Parse error: /, ""));
		if (error instanceof RangeError) throw new TomlError("Tables or arrays are nested too deep");
		throw error;
	}
}

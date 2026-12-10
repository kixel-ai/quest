// Grafana's interpolation of the dashboards' SQL, as far as they use it, so tests run each panel's query as Grafana
// would send it: the ClickHouse data source's `$__conditionalAll` first, on the raw text, then Grafana's `sqlstring`
// formatting of each `${name:sqlstring}`. Anything else left with a `$` is an error.

/** A variable's selected value, or All. */
export type Value = string | typeof ALL;

/** What Grafana stores as a variable's value when All is selected. */
export const ALL = "$__all";

/**
 * The arguments of the macro call whose `(` is at `open`, split at top-level commas. Like the data source, it counts
 * parentheses without regard to quotes.
 */
export function macroArgs(sql: string, open: number): string[] {
	const args: string[] = [];
	let depth = 0;
	let start = open + 1;
	for (let i = open; i < sql.length; i++) {
		const c = sql[i];
		if (c === "(") depth++;
		else if (c === ")") depth--;
		if (c === "," && depth === 1) {
			args.push(sql.slice(start, i));
			start = i + 1;
		}
		if (depth === 0) {
			args.push(sql.slice(start, i));
			return args;
		}
	}
	throw new Error(`unclosed macro call at ${open}`);
}

const CONDITIONAL_ALL = "$__conditionalAll(";

/** Interpolate `sql` with `variables`, failing on a reference to a variable it lacks or any other macro. */
export function interpolate(sql: string, variables: Record<string, Value>): string {
	const value = (name: string) => {
		if (!Object.hasOwn(variables, name)) throw new Error(`no variable ${name}`);
		return variables[name]!;
	};
	let index = sql.lastIndexOf(CONDITIONAL_ALL);
	while (index !== -1) {
		const args = macroArgs(sql, index + CONDITIONAL_ALL.length - 1);
		if (args.length !== 2) throw new Error(`$__conditionalAll takes 2 arguments, not ${args.length}`);
		const name = /^\s*\$\{?(\w+)\}?\s*$/.exec(args[1]!)?.[1];
		if (!name) throw new Error(`$__conditionalAll's second argument names no variable: ${args[1]}`);
		const selected = value(name);
		const phrase = selected === ALL || selected === "" ? "1=1" : args[0]!;
		sql = sql.replace(`${CONDITIONAL_ALL}${args[0]},${args[1]})`, phrase);
		index = sql.lastIndexOf(CONDITIONAL_ALL);
	}
	sql = sql.replace(/\$\{(\w+):sqlstring\}/g, (_, name: string) => {
		const selected = value(name);
		if (selected === ALL) throw new Error(`${name} is All outside $__conditionalAll`);
		return `'${selected.replaceAll("'", "''")}'`;
	});
	if (sql.includes("$")) throw new Error(`uninterpolated reference in: ${sql}`);
	return sql;
}

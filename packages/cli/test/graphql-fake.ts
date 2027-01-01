// A strict GraphQL executor over plain objects, for a fake GitHub that answers any query Quest writes instead of matching
// each by name. A field the world leaves out is an error, so a query that outgrows the fake fails its test by name rather
// than reading `undefined`. It executes only what Quest's queries use: no introspection, variable defaults, or directives
// but `@include`.

/** A node, whose fields are values, or functions of the field's arguments. */
export interface Node {
	[field: string]: unknown;
}

type Variables = Record<string, unknown>;
/** An argument, resolved against the request's variables. */
type Argument = (variables: Variables) => unknown;

interface Field {
	kind: "field";
	alias: string;
	name: string;
	args: Record<string, Argument>;
	selection: Selection[] | null;
}
/** Fields selected only on `type`, or on any type when null. */
interface Fragment {
	kind: "fragment";
	type: string | null;
	selection: Selection[];
}
interface Spread {
	kind: "spread";
	name: string;
}
type Selection = { when: Argument } & (Field | Fragment | Spread);

const TOKENS = /"(?:\\.|[^"\\\n])*"|\.\.\.|-?\d+(?:\.\d+)?|[_A-Za-z]\w*|[{}()[\]:$!=@]|[\s,]+|\S/g;

class Parser {
	private readonly tokens: string[];
	private at = 0;
	readonly operations: { kind: string; selection: Selection[] }[] = [];
	readonly fragments = new Map<string, Fragment>();

	constructor(source: string) {
		this.tokens = (source.match(TOKENS) ?? []).filter((token) => !/^[\s,]+$/.test(token));
		while (this.at < this.tokens.length) this.definition();
	}

	private take(expected?: string): string {
		const token = this.tokens[this.at++];
		if (token === undefined || (expected !== undefined && token !== expected))
			throw new Error(`GraphQL: expected ${expected ?? "more"}, got ${token ?? "the end"}`);
		return token;
	}

	private accept(token: string): boolean {
		if (this.tokens[this.at] !== token) return false;
		this.at++;
		return true;
	}

	private definition(): void {
		if (this.accept("fragment")) {
			const name = this.take();
			this.take("on");
			this.fragments.set(name, { kind: "fragment", type: this.take(), selection: this.selection() });
			return;
		}
		const kind = this.tokens[this.at] === "{" ? "query" : this.take();
		if (kind !== "query" && kind !== "mutation") throw new Error(`GraphQL: cannot run a ${kind}`);
		if (this.tokens[this.at] !== "{" && this.tokens[this.at] !== "(") this.take();
		// The declared types, which the fake trusts.
		if (this.accept("(")) while (!this.accept(")")) if (this.take() === "=") throw new Error("GraphQL: no defaults");
		this.operations.push({ kind, selection: this.selection() });
	}

	private selection(): Selection[] {
		this.take("{");
		const selections: Selection[] = [];
		while (!this.accept("}")) selections.push(this.selected());
		return selections;
	}

	private selected(): Selection {
		if (this.accept("...")) {
			if (!this.accept("on") && this.tokens[this.at] !== "{")
				return { kind: "spread", name: this.take(), when: this.condition() };
			const type = this.tokens[this.at] === "{" ? null : this.take();
			const when = this.condition();
			return { kind: "fragment", type, when, selection: this.selection() };
		}
		const alias = this.take();
		const name = this.accept(":") ? this.take() : alias;
		const args = this.accept("(") ? this.fields(")") : {};
		const when = this.condition();
		return {
			kind: "field",
			alias,
			name,
			args,
			when,
			selection: this.tokens[this.at] === "{" ? this.selection() : null,
		};
	}

	private condition(): Argument {
		if (!this.accept("@")) return () => true;
		const name = this.take();
		const args = this.accept("(") ? this.fields(")") : {};
		if (name !== "include" || args.if === undefined) throw new Error(`GraphQL: cannot run @${name}`);
		return args.if;
	}

	private fields(end: string): Record<string, Argument> {
		const fields: Record<string, Argument> = {};
		while (!this.accept(end)) {
			const name = this.take();
			this.take(":");
			fields[name] = this.value();
		}
		return fields;
	}

	private value(): Argument {
		const token = this.take();
		if (token === "$") {
			const name = this.take();
			return (variables) => variables[name] ?? null;
		}
		if (token === "[") {
			const items: Argument[] = [];
			while (!this.accept("]")) items.push(this.value());
			return (variables) => items.map((item) => item(variables));
		}
		if (token === "{") {
			const fields = Object.entries(this.fields("}"));
			return (variables) => Object.fromEntries(fields.map(([name, value]) => [name, value(variables)]));
		}
		// An enum's name stands for itself.
		const literal = /^["\d-]|^(?:true|false|null)$/.test(token) ? (JSON.parse(token) as unknown) : token;
		return () => literal;
	}
}

/** Run the one operation in `source` against `roots`, its query and mutation types. */
export async function execute(source: string, variables: Variables, roots: { query: Node; mutation: Node }) {
	const { operations, fragments } = new Parser(source);
	const [operation] = operations;
	if (operation === undefined || operations.length > 1) throw new Error("GraphQL: give one operation");

	const complete = async (value: unknown, selection: Selection[] | null, where: string): Promise<unknown> => {
		if (value === undefined) throw new Error(`the fake GitHub models no ${where}`);
		if (value === null) return null;
		if (Array.isArray(value)) return Promise.all(value.map((item) => complete(item, selection, where)));
		if ((typeof value === "object") !== (selection !== null))
			throw new Error(`GraphQL: ${where} ${selection === null ? "needs" : "takes no"} subfields`);
		return selection === null ? value : select(value as Node, selection, where);
	};
	const select = async (node: Node, selection: Selection[], where: string): Promise<Node> => {
		const result: Node = {};
		for (const item of selection) {
			if (item.when(variables) !== true) continue;
			if (item.kind === "field") {
				const field = node[item.name];
				const args = Object.fromEntries(Object.entries(item.args).map(([name, value]) => [name, value(variables)]));
				const value = await (typeof field === "function" ? field(args) : field);
				const found = await complete(value, item.selection, `${where}.${item.name}`);
				const earlier = result[item.alias];
				// A field selected twice merges what each selection reads.
				result[item.alias] = merge(earlier, found);
				continue;
			}
			const fragment = item.kind === "spread" ? fragments.get(item.name) : item;
			if (fragment === undefined) throw new Error(`GraphQL: no fragment ${(item as Spread).name}`);
			if (fragment.type !== null && node.__typename === undefined)
				throw new Error(`the fake GitHub gives ${where} no __typename`);
			if (fragment.type === null || fragment.type === node.__typename)
				Object.assign(result, merge(result, await select(node, fragment.selection, where)));
		}
		return result;
	};
	return select(operation.kind === "query" ? roots.query : roots.mutation, operation.selection, operation.kind);
}

/** The union of two reads of one field. */
function merge(earlier: unknown, later: unknown): unknown {
	if (Array.isArray(earlier) && Array.isArray(later)) return later.map((item, index) => merge(earlier[index], item));
	if (typeof earlier !== "object" || typeof later !== "object" || earlier === null || later === null) return later;
	const merged: Node = { ...(earlier as Node) };
	for (const [name, value] of Object.entries(later)) merged[name] = merge(merged[name], value);
	return merged;
}

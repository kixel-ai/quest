/**
 * The points GitHub charges a GraphQL query, by its published formula: every connection is assumed to fill the `first`
 * or `last` it asks for, from a literal or the request's variables, else GitHub's most, 100; each costs one request for
 * every page of the connections it is nested in; and the total is divided by 100, rounded, and at least one. A
 * connection a directive may skip is counted anyway, so the price is never below GitHub's.
 */
export function points(body: string): number {
	const { query, variables = {} } = JSON.parse(body) as { query: string; variables?: Record<string, unknown> };
	// A string argument may hold braces or parentheses, and names no connection.
	let text = query.replace(/"""[\s\S]*?"""|"(?:[^"\\]|\\.)*"/g, '""');
	// Each named fragment is spread in place, so its connections count under every spread of it.
	const fragments = new Map<string, string>();
	for (let at = text.search(/\bfragment\s/); at >= 0; at = text.search(/\bfragment\s/)) {
		const head = /^fragment\s+(\w+)\s+on\s+\w+\s*\{/.exec(text.slice(at));
		if (!head) throw new Error("a GraphQL fragment without a body");
		const end = closing(text, at + head[0].length - 1);
		fragments.set(head[1] as string, text.slice(at + head[0].length - 1, end + 1));
		text = text.slice(0, at) + text.slice(end + 1);
	}
	for (let spreads = 0; /\.\.\.\s*(?!on\b)\w/.test(text); spreads++) {
		// GraphQL forbids a fragment spreading itself, so a query still spreading after every one was inlined is invalid.
		if (spreads > fragments.size) throw new Error("a GraphQL fragment spreads itself");
		text = text.replace(/\.\.\.\s*(?!on\b)(\w+)/g, (_, name: string) => {
			const fragment = fragments.get(name);
			if (fragment === undefined) throw new Error(`a GraphQL query spreads an unknown fragment: ${name}`);
			return fragment;
		});
	}
	let requests = 0;
	/** The pages the enclosing connections may read, at each depth of the selection. */
	const pages = [1];
	let next = 1;
	for (const [token, field, args] of text.matchAll(/@\w+\s*(?:\([^)]*\))?|(\w+)\s*(\([^)]*\))?|[{}]/g)) {
		const outer = pages.at(-1) as number;
		if (token === "{") pages.push(next);
		else if (token === "}") {
			pages.pop();
			if (pages.length === 0) throw new Error("a GraphQL query closes more selections than it opens");
		} else if (field !== undefined) {
			const size = /(?<![$\w])(?:first|last)\s*:\s*(?:(\d+)|\$(\w+))/.exec(args ?? "");
			if (size === null) next = outer;
			else {
				const value = size[1] !== undefined ? Number(size[1]) : variables[size[2] as string];
				requests += outer;
				next = outer * (typeof value === "number" ? value : 100);
			}
		}
	}
	return Math.max(1, Math.round(requests / 100));
}

/** The index of the brace that closes the one at `open`. */
function closing(text: string, open: number): number {
	let depth = 0;
	for (let i = open; i < text.length; i++) {
		if (text[i] === "{") depth++;
		else if (text[i] === "}" && --depth === 0) return i;
	}
	throw new Error("a GraphQL query opens a selection it never closes");
}

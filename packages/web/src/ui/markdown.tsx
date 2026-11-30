import type { Child } from "hono/jsx";
import type {
	Definition,
	Image,
	ImageReference,
	LinkReference,
	Nodes,
	Parent,
	PhrasingContent,
	Root,
	RootContent,
} from "mdast";
import { markdown } from "../review";
import { Table } from "./kit";

// Markdown from anyone who can open a pull request or edit a quest, rendered so it can only ever be text, links, and
// formatting: every node maps to fixed markup that JSX escapes, raw HTML shows as its source, and a link or image
// keeps only an http(s) URL. Images become links, so a page never loads what a stranger hosts.

// Nesting past this renders as plain text, so deeply nested quotes can't exhaust the stack.
const DEPTH = 24;

/**
 * The most characters a block renders; the rest is cut at a line, since its source is a link away. Parsing nested
 * quotes or emphasis grows faster than their length, so this bounds what one stranger's text costs a page: at this
 * size the worst input measured, all `>`, renders in 30 to 90 ms, where a 65,536-character PR body of them took seconds.
 */
export const LIMIT = 4_000;

/** A document's GitHub blob URL, used as the base for its relative links. */
export function source(repository: string, ref = "HEAD", path = ""): string {
	const [owner = "", name = ""] = repository.split("/").map(encodeURIComponent);
	return `https://github.com/${owner}/${name}/blob/${encodeURIComponent(ref)}/${path.split("/").map(encodeURIComponent).join("/")}`;
}

// A file's repository root at its ref, which holds one path segment since `source` encodes it.
const ROOT = /^https?:\/\/[^/]+\/[^/]+\/[^/]+\/blob\/[^/]+\//;

interface Scope {
	base: string | undefined;
	definitions: Map<string, Definition>;
	/** Inside a link, where a bare URL stays text rather than nest a second link. */
	inLink: boolean;
}

/**
 * Untrusted Markdown as safe HTML. `base`, the document's {@link source}, resolves relative and root-absolute links, which
 * name files in its repository, so without it they render as text. `inline` drops the paragraph around a single line, for a list.
 */
export function Markdown(props: { text: string; base?: string; inline?: boolean; class?: string }) {
	const cut = props.text.length > LIMIT ? props.text.lastIndexOf("\n", LIMIT - 1) + 1 || LIMIT : null;
	const root = markdown(cut === null ? props.text : props.text.slice(0, cut));
	const scope: Scope = { base: props.base, definitions: definitions(root), inLink: false };
	const [only] = root.children;
	if (props.inline && cut === null && root.children.length === 1 && only?.type === "paragraph")
		return <span class={classes("md", props.class)}>{phrasing(only.children, scope, 1)}</span>;
	return (
		<div class={classes("md", props.class)}>
			{blocks(root.children, scope, 1)}
			{cut !== null && <p class="text-muted">… {(props.text.length - cut).toLocaleString("en-US")} more characters</p>}
		</div>
	);
}

const classes = (...names: (string | undefined)[]) => names.filter(Boolean).join(" ");

/** A link's target when it is http(s), resolved against `base`; null for anything else, such as `javascript:`. */
export function safeUrl(url: string, from: string | undefined): string | null {
	let resolved: URL;
	try {
		if (from === undefined) resolved = new URL(url);
		// A quest's `/quest/x.md` names a path from its repository's root, not GitHub's.
		else if (url.startsWith("/") && !url.startsWith("//"))
			resolved = new URL(url.slice(1), ROOT.exec(from)?.[0] ?? from);
		else resolved = new URL(url, from);
	} catch {
		return null;
	}
	return resolved.protocol === "https:" || resolved.protocol === "http:" ? resolved.href : null;
}

function definitions(root: Root): Map<string, Definition> {
	const found = new Map<string, Definition>();
	for (const node of walk(root))
		if (node.type === "definition" && !found.has(node.identifier)) found.set(node.identifier, node);
	return found;
}

/** Every node under `root`, without recursion. */
function* walk(root: Nodes): Generator<Nodes> {
	const stack: Nodes[] = [root];
	for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
		yield node;
		if ("children" in node) for (let i = node.children.length - 1; i >= 0; i--) stack.push(node.children[i] as Nodes);
	}
}

/** Markdown's text alone, without markup or links, as a one-line excerpt inside a link shows it. */
export function plainText(text: string): string {
	let out = "";
	// Raw HTML shows as written, as it does rendered, unless it is only comments.
	for (const n of walk(markdown(text.slice(0, LIMIT))))
		if ("value" in n && (n.type !== "html" || !comments(n.value))) out += n.value;
	return out;
}

/** A node's text alone, as markup past {@link DEPTH} shows it. */
function plain(node: Nodes): string {
	let text = "";
	for (const n of walk(node)) if ("value" in n && n.type !== "html") text += n.value;
	return text;
}

function blocks(nodes: RootContent[], scope: Scope, depth: number): Child[] {
	return nodes.map((node) => block(node, scope, depth));
}

function block(node: RootContent, scope: Scope, depth: number): Child {
	if (depth > DEPTH) return <p>{plain(node)}</p>;
	const next = depth + 1;
	switch (node.type) {
		case "paragraph":
			return <p>{phrasing(node.children, scope, next)}</p>;
		case "heading": {
			const inner = phrasing(node.children, scope, next);
			// A document's headings sit under the page's own, so its largest is the page's smallest.
			if (node.depth <= 2) return <h4>{inner}</h4>;
			return node.depth === 3 ? <h5>{inner}</h5> : <h6>{inner}</h6>;
		}
		case "blockquote":
			return <blockquote>{blocks(node.children, scope, next)}</blockquote>;
		case "list": {
			const tight = !node.spread && node.children.every((item) => !item.spread);
			const items = node.children.map((item) => (
				<li>
					{tight
						? item.children.map((child) =>
								child.type === "paragraph" ? phrasing(child.children, scope, next + 1) : block(child, scope, next + 1),
							)
						: blocks(item.children, scope, next + 1)}
				</li>
			));
			if (!node.ordered) return <ul>{items}</ul>;
			return (
				<ol start={node.start !== null && node.start !== undefined && node.start !== 1 ? node.start : undefined}>
					{items}
				</ol>
			);
		}
		case "code":
			return (
				<pre>
					<code>{node.value}</code>
				</pre>
			);
		case "thematicBreak":
			return <hr />;
		case "table": {
			const [head, ...body] = node.children;
			const align = (i: number) => {
				const a = node.align?.[i];
				return a === "center" ? "text-center" : a === "right" ? "text-end" : undefined;
			};
			const cells = (row: typeof head, Cell: "th" | "td") =>
				row?.children.map((cell, i) =>
					Cell === "th" ? (
						<th class={align(i)}>{phrasing(cell.children, scope, next + 2)}</th>
					) : (
						<td class={align(i)}>{phrasing(cell.children, scope, next + 2)}</td>
					),
				);
			return (
				<Table>
					<thead>
						<tr>{cells(head, "th")}</tr>
					</thead>
					<tbody>
						{body.map((row) => (
							<tr>{cells(row, "td")}</tr>
						))}
					</tbody>
				</Table>
			);
		}
		case "html":
			// A comment is a note to the next editor, such as a PR template's; any other tag shows as written.
			return comments(node.value) ? null : <p>{node.value}</p>;
		case "definition":
			return null;
		default:
			return "children" in node ? phrasing((node as Parent).children as PhrasingContent[], scope, next) : plain(node);
	}
}

function phrasing(nodes: PhrasingContent[], scope: Scope, depth: number): Child[] {
	return nodes.map((node) => inline(node, scope, depth));
}

function inline(node: PhrasingContent, scope: Scope, depth: number): Child {
	if (depth > DEPTH) return plain(node);
	const next = depth + 1;
	switch (node.type) {
		case "text":
			return scope.inLink ? node.value : linked(node.value, scope);
		case "emphasis":
			return <em>{phrasing(node.children, scope, next)}</em>;
		case "strong":
			return <strong>{phrasing(node.children, scope, next)}</strong>;
		case "delete":
			return <del>{phrasing(node.children, scope, next)}</del>;
		case "inlineCode":
			return <code>{node.value}</code>;
		case "break":
			return <br />;
		case "html":
			return node.value;
		case "link":
			return anchor(node.url, phrasing(node.children, { ...scope, inLink: true }, next), scope);
		case "linkReference":
			return reference(node, phrasing(node.children, { ...scope, inLink: true }, next), scope);
		// Inside a link, such as a badge linking to its build, an image is only its label, since links can't nest.
		case "image":
			return scope.inLink ? label(node) : anchor(node.url, label(node), scope);
		case "imageReference":
			return scope.inLink ? label(node) : reference(node, label(node), scope);
		default:
			return plain(node);
	}
}

/** Whether raw HTML is only comments and whitespace, scanned once rather than by a regex that can backtrack. */
function comments(html: string): boolean {
	let at = 0;
	for (;;) {
		while (at < html.length && /\s/.test(html[at] ?? "")) at++;
		if (at === html.length) return true;
		if (!html.startsWith("<!--", at)) return false;
		const end = html.indexOf("-->", at + 4);
		if (end === -1) return false;
		at = end + 3;
	}
}

// A bare http(s) URL, linked as GitHub does: up to whitespace or `<`, less what ends the sentence around it.
const BARE = /\bhttps?:\/\/[^\s<]+/g;
const TRAILING = /[.,:;!?"'*_~\]]$/;

/** A bare URL without the punctuation after it, keeping a `)` the URL opened, as in a Wikipedia link. */
function trimmed(url: string): string {
	let open = 0;
	for (const c of url) open += c === "(" ? 1 : c === ")" ? -1 : 0;
	let end = url.length;
	for (;;) {
		const last = url[end - 1];
		if (last === ")" && open < 0) open++;
		else if (last === undefined || !TRAILING.test(last)) break;
		end--;
	}
	return url.slice(0, end);
}

/** Text with each bare URL in it as a link. */
function linked(text: string, scope: Scope): Child {
	const parts: Child[] = [];
	let at = 0;
	for (const match of text.matchAll(BARE)) {
		const url = trimmed(match[0]);
		if (!/^https?:\/\/./.test(url)) continue;
		parts.push(text.slice(at, match.index), anchor(url, url, scope));
		at = match.index + url.length;
	}
	if (at === 0) return text;
	parts.push(text.slice(at));
	return parts;
}

function anchor(url: string, children: Child, scope: Scope): Child {
	const href = safeUrl(url, scope.base);
	if (href === null) return <span>{children}</span>;
	return (
		<a href={href} rel="noopener noreferrer">
			{children}
		</a>
	);
}

const label = (image: Image | ImageReference) => `[image: ${image.alt || "untitled"}]`;

/** A `[text][label]` link: its definition's URL, or its source text when nothing defines the label. */
function reference(node: LinkReference | ImageReference, children: Child, scope: Scope): Child {
	const found = scope.definitions.get(node.identifier);
	if (found) return anchor(found.url, children, scope);
	return node.type === "imageReference" ? children : <>[{children}]</>;
}

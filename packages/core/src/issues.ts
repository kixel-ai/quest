import type { Nodes, Root } from "mdast";
import { collectDefinitions, type Doc, markdown, TooComplex } from "./doc";

const REPO = "[a-z0-9-]+/[a-z0-9_.-]+";
const NUMBER = "0*([1-9][0-9]*)";
const URL = String.raw`https?://github\.com/(${REPO})/issues/${NUMBER}`;
const ISSUE_URL = new RegExp(`^${URL}/?(?:[?#].*)?$`, "i");
const REF = String.raw`(?:${URL}/?|(${REPO})?#${NUMBER})(?![\w/-])`;
const KEYWORD = String.raw`\b(?:close[sd]?|fix(?:es|ed)?|resolve[sd]?)(?:\s*:\s*|\s+)`;

/** Normalize a linked GitHub issue URL, or return null for another target. */
export function issueUrl(target: string): string | null {
	const match = ISSUE_URL.exec(target);
	return match === null ? null : `${match[1].toLowerCase()}#${match[2]}`;
}

/** The issue links a quest owns, keyed independently of their display text. */
export function issueOwners(doc: Doc): { issue: string; line: number }[] {
	return doc.links.flatMap(({ target, section, line }) => {
		if (section !== "Closes") return [];
		const issue = issueUrl(target);
		return issue === null ? [] : [{ issue, line }];
	});
}

/**
 * The rendered prose of Markdown `text`, with code, HTML, and other opaque nodes as NUL and blocks on lines of their
 * own. A link shows its URL when `shown` matches it, else NUL. Text too complex to read shows nothing: a PR
 * whose body it is waits on the maintainer, as the body's own readers say.
 */
export function visibleText(text: string, shown: RegExp): string {
	let tree: Root;
	try {
		tree = markdown(text);
	} catch (error) {
		if (error instanceof TooComplex) return "\0";
		throw error;
	}
	const definitions = collectDefinitions(tree, text);
	const visible = (node: Nodes): string => {
		switch (node.type) {
			case "text":
				return node.value;
			case "break":
				return "\n";
			case "link":
				return shown.test(node.url) ? node.url : "\0";
			case "linkReference": {
				const url = definitions.get(node.identifier)?.url;
				return url !== undefined && shown.test(url) ? url : "\0";
			}
			case "strong":
			case "emphasis":
			case "delete":
			case "paragraph":
			case "heading":
			case "tableCell":
				return node.children.map(visible).join("");
			default:
				return "children" in node ? node.children.map(visible).join("\n\0\n") : "\0";
		}
	};
	return visible(tree);
}

/** Issue references in Markdown, optionally limited to GitHub closing keywords. */
export function issueReferences(text: string, repository: string, closing = false): Set<string> {
	const found = new Set<string>();
	const references = new RegExp(`${closing ? KEYWORD : "(?<![\\w/#])"}${REF}`, "gi");
	for (const [, urlRepo, urlNumber, shortRepo, shortNumber] of visibleText(text, ISSUE_URL).matchAll(references)) {
		found.add(`${(urlRepo ?? shortRepo ?? repository).toLowerCase()}#${urlNumber ?? shortNumber}`);
	}
	return found;
}

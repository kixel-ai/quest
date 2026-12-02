import type { Nodes } from "mdast";
import { type Doc, collectDefinitions, markdown } from "./doc";

const REPO = String.raw`[a-z0-9-]+/[a-z0-9_.-]+`;
const NUMBER = String.raw`0*([1-9][0-9]*)`;
const URL = String.raw`https?://github\.com/(${REPO})/issues/${NUMBER}`;
const ISSUE_URL = new RegExp(`^${URL}/?(?:[?#].*)?$`, "i");
const REF = String.raw`(?:${URL}/?|(${REPO})?#${NUMBER})(?![\w/-])`;
const KEYWORD = String.raw`\b(?:close[sd]?|fix(?:es|ed)?|resolve[sd]?)(?:\s*:\s*|\s+)`;

/** The issue links a quest owns, keyed independently of their display text. */
export function issueOwners(doc: Doc): { issue: string; line: number }[] {
	return doc.links.flatMap(({ target, section, line }) => {
		if (section !== "Closes") return [];
		const match = ISSUE_URL.exec(target);
		return match === null ? [] : [{ issue: `${match[1].toLowerCase()}#${match[2]}`, line }];
	});
}

/** Issue references in Markdown, optionally limited to GitHub closing keywords. */
export function issueReferences(text: string, repository: string, closing = false): Set<string> {
	const found = new Set<string>();
	if (closing && !new RegExp(KEYWORD, "i").test(text)) return found;
	const tree = markdown(text);
	const definitions = collectDefinitions(tree, text);
	const visible = (node: Nodes): string => {
		switch (node.type) {
			case "text":
				return node.value;
			case "break":
				return "\n";
			case "link":
				return ISSUE_URL.test(node.url) ? node.url : "\0";
			case "linkReference": {
				const url = definitions.get(node.identifier)?.url;
				return url !== undefined && ISSUE_URL.test(url) ? url : "\0";
			}
			case "strong":
			case "emphasis":
			case "delete":
			case "paragraph":
			case "heading":
			case "tableCell":
				return node.children.map(visible).join("");
			default:
				return "children" in node ? node.children.map(visible).join("\0") : "\0";
		}
	};
	const references = new RegExp(`${closing ? KEYWORD : "(?<![\\w/#])"}${REF}`, "gi");
	for (const [, urlRepo, urlNumber, shortRepo, shortNumber] of visible(tree).matchAll(references)) {
		found.add(`${(urlRepo ?? shortRepo ?? repository).toLowerCase()}#${urlNumber ?? shortNumber}`);
	}
	return found;
}

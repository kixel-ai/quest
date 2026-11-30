import { expect, test } from "vitest";
import { LIMIT, Markdown, plainText, safeUrl, source } from "../../src/ui/markdown";

const render = async (text: string, base?: string, inline?: boolean) =>
	String(await Markdown({ text, base, inline }).toString());

test("an excerpt is the text alone: links become their words, a tag shows as written, and a comment goes", () => {
	expect(plainText("Ship **it** to [prod](https://x.test) <!-- note --> now?")).toBe("Ship it to prod  now?");
	expect(plainText("Deploy to <region> now?")).toBe("Deploy to <region> now?");
	expect(plainText("see https://x.test")).toBe("see https://x.test");
});

// Everything the renderer may emit: these tags, these attributes, and only http(s) links. Text is escaped, so a `<`
// in the output always opens one of these tags.
const TAGS = new Set(
	"div span p h4 h5 h6 em strong del code pre br hr a ul ol li blockquote table thead tbody tr th td".split(" "),
);
const ATTRIBUTES = new Set(["class", "href", "rel", "start"]);

/** Fails unless `html` holds only the tags and attributes above, each link http(s). */
function allowed(html: string): void {
	for (const [, name, attrs] of html.matchAll(/<\/?([a-zA-Z0-9-]+)([^>]*)>/g)) {
		expect(TAGS, html).toContain(name);
		const rest = (attrs ?? "").replace(/\s+([a-z-]+)="([^"]*)"/g, (_, attr: string, value: string) => {
			expect(ATTRIBUTES, html).toContain(attr);
			if (attr === "href") expect(value, html).toMatch(/^https?:\/\//);
			return "";
		});
		expect(rest.replace("/", "").trim(), html).toBe("");
	}
}

test("GitHub-flavored Markdown renders as HTML", async () => {
	const html = await render(
		[
			"# Title",
			"",
			"Some **bold**, *italic*, ~~gone~~, `code`, and [a link](https://example.com/a?b=1&c=2).",
			"",
			"- one",
			"- two",
			"",
			"3. three",
			"4. four",
			"",
			"> quoted",
			"",
			"```ts",
			"const x = 1 < 2;",
			"```",
			"",
			"| a | b |",
			"|:-:|--:|",
			"| 1 | 2 |",
			"",
			"[ref]: https://example.com/ref",
			"",
			"A [reference][ref].",
		].join("\n"),
	);
	expect(html).toContain("<h4>Title</h4>");
	expect(html).toContain("<strong>bold</strong>");
	expect(html).toContain("<em>italic</em>");
	expect(html).toContain("<del>gone</del>");
	expect(html).toContain("<code>code</code>");
	expect(html).toContain('<a href="https://example.com/a?b=1&amp;c=2" rel="noopener noreferrer">a link</a>');
	expect(html).toContain("<ul><li>one</li><li>two</li></ul>");
	expect(html).toContain('<ol start="3"><li>three</li><li>four</li></ol>');
	expect(html).toContain("<blockquote><p>quoted</p></blockquote>");
	expect(html).toContain("<pre><code>const x = 1 &lt; 2;</code></pre>");
	expect(html).toContain('<th class="text-center">a</th><th class="text-end">b</th>');
	expect(html).toContain('<a href="https://example.com/ref" rel="noopener noreferrer">reference</a>');
	allowed(html);
});

test("a bare http(s) URL is a link, less the punctuation after it, and never inside another link", async () => {
	const html = await render(
		"Open https://kixel.quest/inbox, or (see http://example.com/a_b). [https://x.y/](https://z.w/) javascript:alert(1)",
	);
	expect(html).toContain(
		'<a href="https://kixel.quest/inbox" rel="noopener noreferrer">https://kixel.quest/inbox</a>, or (see',
	);
	expect(html).toContain('<a href="http://example.com/a_b" rel="noopener noreferrer">http://example.com/a_b</a>).');
	expect(html).toContain('<a href="https://z.w/" rel="noopener noreferrer">https://x.y/</a>');
	expect(html).toContain(" javascript:alert(1)</p>");
	allowed(html);
	// A `)` the URL opened is its own; one it didn't, or a trailing `.`, is the sentence's.
	const wiki = await render("See https://en.wikipedia.org/wiki/Go_(programming_language). (https://a.b/c_(d))");
	expect(wiki).toContain(
		'<a href="https://en.wikipedia.org/wiki/Go_(programming_language)" rel="noopener noreferrer">https://en.wikipedia.org/wiki/Go_(programming_language)</a>. (',
	);
	expect(wiki).toContain('<a href="https://a.b/c_(d)" rel="noopener noreferrer">https://a.b/c_(d)</a>)</p>');
	// Punctuation alone after the scheme is no URL.
	expect(await render("http://.")).toBe('<div class="md"><p>http://.</p></div>');
});

test("a line renders without its paragraph when inline, and as a paragraph otherwise", async () => {
	expect(await render("ship `it`?", undefined, true)).toBe('<span class="md">ship <code>it</code>?</span>');
	expect(await render("ship it?")).toBe('<div class="md"><p>ship it?</p></div>');
	// Two paragraphs can't sit in a line, so they stay blocks.
	expect(await render("a\n\nb", undefined, true)).toBe('<div class="md"><p>a</p><p>b</p></div>');
});

test("scripts, raw HTML, and event handlers render as text", async () => {
	const html = await render(
		[
			"<script>alert(1)</script>",
			"",
			'Inline <img src=x onerror="alert(1)"> and <a href="javascript:alert(1)">tag</a>.',
			"",
			'<div onclick="alert(1)">block</div>',
		].join("\n"),
	);
	expect(html).not.toMatch(/<(script|img|div onclick)/);
	expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
	expect(html).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
	allowed(html);
});

test("only http(s) links keep their target", async () => {
	for (const url of [
		"javascript:alert(1)",
		"JaVaScRiPt:alert(1)",
		"java%0Ascript:alert(1)",
		"data:text/html,<script>alert(1)</script>",
		"vbscript:msgbox(1)",
		"mailto:a@example.com",
		"file:///etc/passwd",
	]) {
		const html = await render(`[click](${url}) and <${url}>`);
		expect(html, url).not.toContain("href");
		allowed(html);
	}
	// A title or a quote can't break out of the attribute.
	const html = await render(
		'[x](https://example.com/"onmouseover="alert(1) "title") ![pic](https://example.com/p.png)',
	);
	expect(html).toContain('href="https://example.com/%22onmouseover=%22alert(1)"');
	expect(html).not.toContain("<img");
	expect(html).toContain('<a href="https://example.com/p.png" rel="noopener noreferrer">[image: pic]</a>');
	allowed(html);
	// A linked image, such as a build badge, is the link's label rather than a link nested in it.
	const badge = await render(
		"[![build](https://x.y/b.svg)](https://x.y/build) [![ci][svg]](https://x.y/ci)\n\n[svg]: https://x.y/c.svg",
	);
	expect(badge).toBe(
		'<div class="md"><p><a href="https://x.y/build" rel="noopener noreferrer">[image: build]</a> <a href="https://x.y/ci" rel="noopener noreferrer">[image: ci]</a></p></div>',
	);
});

test("a document's links resolve from its file and its repository's root, and stay text without one", async () => {
	const root = source("moq-dev/quest", "abc123");
	expect(root).toBe("https://github.com/moq-dev/quest/blob/abc123/");
	expect(safeUrl("/quest/m0/x.md", root)).toBe("https://github.com/moq-dev/quest/blob/abc123/quest/m0/x.md");
	expect(safeUrl("README.md", root)).toBe("https://github.com/moq-dev/quest/blob/abc123/README.md");
	// A quest's own links name files beside it, and a `/` path still starts from the root, whatever the branch.
	const from = source("moq-dev/quest", "feat/x", "quest/m0/ui/cards.md");
	expect(from).toBe("https://github.com/moq-dev/quest/blob/feat%2Fx/quest/m0/ui/cards.md");
	expect(safeUrl("README.md", from)).toBe("https://github.com/moq-dev/quest/blob/feat%2Fx/quest/m0/ui/README.md");
	expect(safeUrl("../x.md", from)).toBe("https://github.com/moq-dev/quest/blob/feat%2Fx/quest/m0/x.md");
	expect(safeUrl("/quest/m1/y.md", from)).toBe("https://github.com/moq-dev/quest/blob/feat%2Fx/quest/m1/y.md");
	expect(safeUrl("https://example.com/", from)).toBe("https://example.com/");
	expect(safeUrl("javascript:alert(1)", from)).toBeNull();
	expect(safeUrl("/quest/m0/x.md", undefined)).toBeNull();
	expect(await render("[x](/quest/m0/x.md)")).toBe('<div class="md"><p><span>x</span></p></div>');
});

test("a template's comments vanish, in linear time", async () => {
	expect(await render("<!-- Describe the change. -->\n\nThe change.")).toBe('<div class="md"><p>The change.</p></div>');
	expect(await render("<!-- a -->  <!-- b -->\n\nc")).toBe('<div class="md"><p>c</p></div>');
	// Anything else in the block shows, and so would an unclosed comment.
	expect(await render("<!-- a --> b")).toContain("&lt;!-- a --&gt; b");
	// Comments then stray text once backtracked exponentially, so 40 of them outlasted the test's timeout.
	expect(await render(`${"<!--x-->".repeat(LIMIT / 10)}!`)).toContain("!</p>");
});

test("nesting past its depth renders as text instead of exhausting the stack", async () => {
	const deep = await render(`${">".repeat(LIMIT - 10)} deep`);
	expect(deep).toContain("deep");
	expect((deep.match(/<blockquote>/g) ?? []).length).toBeLessThan(30);
	const emphasis = await render(`${"*a ".repeat(600)}b${" a*".repeat(600)}`);
	expect(emphasis).toContain("b");
	allowed(emphasis);
});

test("text past the limit is cut at a line, saying how much is left", async () => {
	const line = `${"x".repeat(99)}\n`;
	const html = await render(line.repeat(LIMIT / 50));
	expect(html.match(/x{99}/g)).toHaveLength(LIMIT / 100);
	expect(html).toContain(`<p class="text-muted">… ${(LIMIT).toLocaleString("en-US")} more characters</p>`);
	// One unbroken line is cut where the limit falls.
	expect(await render("y".repeat(LIMIT + 1))).toContain("… 1 more characters");
});

test("whatever the input, the output holds only allowed markup", async () => {
	// Seeded, so a failure reproduces.
	let seed = 42;
	const next = () => {
		seed = (seed * 1103515245 + 12345) % 2 ** 31;
		return seed;
	};
	const pieces = [
		"<",
		">",
		"/",
		'"',
		"'",
		"=",
		"[",
		"]",
		"(",
		")",
		"!",
		"*",
		"_",
		"`",
		"~",
		"|",
		"-",
		"#",
		"\n",
		"\n\n",
		" ",
		"&",
		";",
		":",
		"script",
		"onerror",
		"javascript:",
		"https://x.y/",
		"<a href=",
		"<img src=x ",
		"<!--",
		"-->",
		"```",
		"> ",
		"1. ",
		"- ",
		"[r]: ",
		"\\",
		"&#x3C;",
		"&lt;",
	];
	for (let i = 0; i < 500; i++) {
		const text = Array.from({ length: next() % 40 }, () => pieces[next() % pieces.length]).join("");
		allowed(await render(text, next() % 2 ? source("moq-dev/quest") : undefined, next() % 2 === 0));
	}
});

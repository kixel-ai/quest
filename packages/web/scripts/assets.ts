// Builds the static assets Cloudflare serves ahead of the Worker into dist/: the Tailwind stylesheet and the browser
// script, each named by its content's hash so it caches forever, the favicon drawn from the header's mark, and
// src/ui/assets.gen.ts naming them for the pages, src/reread.gen.ts folding src/reread/'s markers into the index's
// revision, and src/rederive.gen.ts folding src/rederive/'s into the posts log's derivation.
// `wrangler dev` and `wrangler deploy` run it as their custom build, and `just check` before typechecking.
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { Mark } from "../src/ui/mark";

// `wrangler types` runs the custom build too, telling it so in WRANGLER_COMMAND, and goes on with whatever dist/ holds
// when it fails. Every caller of `wrangler types` builds first on its own, where a failure stops it, so this one would
// only build the same assets again.
if (process.env.WRANGLER_COMMAND === "types") process.exit(0);

// A path rather than the URL's pathname, which would keep a space in the checkout's path as `%20`.
const root = fileURLToPath(new URL("..", import.meta.url));
const dist = `${root}dist`;

async function css(): Promise<string> {
	const tailwind = Bun.spawn(["bun", "tailwindcss", "-i", "src/ui/app.css", "--minify"], {
		cwd: root,
		stdout: "pipe",
		stderr: "pipe",
	});
	const [out, err, code] = await Promise.all([
		new Response(tailwind.stdout).text(),
		new Response(tailwind.stderr).text(),
		tailwind.exited,
	]);
	if (code !== 0) throw new Error(`tailwindcss failed:\n${err}`);
	return out;
}

async function js(): Promise<string> {
	const built = await Bun.build({ entrypoints: [`${root}src/client/app.ts`], minify: true, target: "browser" });
	if (!built.success) throw new AggregateError(built.logs, "bundling src/client/app.ts failed");
	const [output] = built.outputs;
	if (!output) throw new Error("bundling src/client/app.ts wrote nothing");
	return output.text();
}

function hashed(name: string, ext: string, body: string): string {
	return `/assets/${name}.${new Bun.CryptoHasher("sha256").update(body).digest("hex").slice(0, 16)}.${ext}`;
}

const [style, script] = await Promise.all([css(), js()]);
const files = { css: hashed("app", "css", style), js: hashed("app", "js", script) };

const served: Record<string, string> = {
	[files.css]: style,
	[files.js]: script,
	"/favicon.svg": String(Mark({})),
	// A hashed name never changes content, so browsers and Cloudflare's edge keep it for a year without asking again.
	"/_headers": "/assets/*\n  Cache-Control: public, max-age=31536000, immutable\n",
};
// A Worker may serve dist/ as this runs: each
// file is staged outside dist/, where nothing lists it, lands whole by a rename, and only then do the ones no longer
// built go.
const staging = `${root}.tmp/assets-${process.pid}`;
await mkdir(`${dist}/assets`, { recursive: true });
await mkdir(`${staging}/assets`, { recursive: true });
await Promise.all(
	Object.entries(served).map(async ([path, body]) => {
		const staged = `${staging}${path}`;
		await writeFile(staged, body);
		await rename(staged, `${dist}${path}`);
	}),
);
for (const dir of ["", "/assets"])
	for (const entry of await readdir(`${dist}${dir}`, { withFileTypes: true }))
		if (entry.isFile() && !(`${dir}/${entry.name}` in served)) await rm(`${dist}${dir}/${entry.name}`, { force: true });
await rm(staging, { recursive: true, force: true });

// The last revision `SCHEMA` held as a hand-bumped integer, which repositories already read under: kept as the prefix
// so moving to markers read nothing again. Never edit it: a re-read is a new marker.
const BASE = "17";

// Each marker in `dir` names a change, in a file of its own so parallel PRs share no line, after `base`, if any.
async function revision(dir: string, base?: string): Promise<string> {
	const markers: string[] = [];
	for (const file of (await readdir(`${root}src/${dir}`)).sort()) {
		// Hidden files are an editor's or Finder's, such as `.DS_Store`.
		if (file === "README.md" || file.startsWith(".")) continue;
		const name = /^([a-z0-9]+(?:-[a-z0-9]+)*)\.md$/.exec(file)?.[1];
		if (!name) throw new Error(`src/${dir}/${file} is not a kebab-case .md marker`);
		markers.push(name);
	}
	return [...(base === undefined ? [] : [base]), ...markers].join(" ");
}

// Rewritten only on change: `wrangler dev` watches src/ and runs this again on every write there.
async function generate(path: string, module: string): Promise<void> {
	if ((await readFile(path, "utf8").catch(() => "")) !== module) await writeFile(path, module);
}

await Promise.all([
	generate(
		`${root}src/ui/assets.gen.ts`,
		`// Written by scripts/assets.ts.\n\n/** The hashed paths of the stylesheet and script every page loads. */\nexport const ASSETS = ${JSON.stringify(files)};\n`,
	),
	generate(
		`${root}src/reread.gen.ts`,
		`// Written by scripts/assets.ts from src/reread/.\n\n/** The index's revision: a repository that read under another reads everything again. */\nexport const SCHEMA = ${JSON.stringify(await revision("reread", BASE))};\n`,
	),
	generate(
		`${root}src/rederive.gen.ts`,
		`// Written by scripts/assets.ts from src/rederive/.\n\n/** What the posts log derives: a repository's object that derived under another rebuilds its views of it. */\nexport const DERIVATION = ${JSON.stringify(await revision("rederive"))};\n`,
	),
]);

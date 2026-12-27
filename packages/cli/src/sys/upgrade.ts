import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, statSync, unlinkSync } from "node:fs";
import { open } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { questExecutable, system32 } from "./program";
import { version } from "./version";

/** A script runs under Bun, which must never be the replacement target. */
export function installation(entry: string[] = [process.argv[1] ?? "", process.execPath]) {
	const compiled = questExecutable(entry).length === 1;
	return { path: realpathSync(compiled ? process.execPath : entry[0]), compiled, current: version };
}

/** The update instructions for a managed installation, shared by upgrade and stale-release notices. */
export function managedUpgrade(path: string): string | undefined {
	if (path.startsWith("/nix/store/"))
		return "Nix manages Quest. Run nix profile upgrade quest or update your flake input.";
	if (/[\\/]mise[\\/]installs[\\/]/i.test(path)) return "mise manages Quest. Run mise upgrade github:kixel-ai/quest";
}

export const RELEASES = "https://github.com/kixel-ai/quest/releases";

/** Whether release `a` precedes `b`, both as `1.2.3`. */
export const precedes = (a: string, b: string): boolean => a.localeCompare(b, "en", { numeric: true }) < 0;

/** The tag of the latest release at `releases`. */
export async function latest(releases: string, fetcher: typeof fetch = fetch, signal?: AbortSignal): Promise<string> {
	const response = await fetcher(`${releases}/latest`, { redirect: "manual", signal });
	await response.body?.cancel();
	const location = response.headers.get("location");
	if (response.status >= 300 && response.status < 400 && location) {
		const url = new URL(location, `${releases}/`);
		if (url.href.startsWith(`${releases}/tag/`)) return url.href.slice(releases.length + 5);
	}
	throw new Error(`Expected a release tag redirect from ${releases}/latest (HTTP ${response.status})`);
}

async function download(url: string) {
	const response = await fetch(url);
	if (response.status !== 200 || !response.body) {
		await response.body?.cancel();
		throw new Error(`Failed to download ${url} (HTTP ${response.status})`);
	}
	return response;
}

// Windows can keep a renamed image locked until its process exits. Retry on the next invocation.
function removeImage(path: string) {
	try {
		unlinkSync(path);
	} catch (error) {
		if (!["ENOENT", "EPERM", "EACCES", "EBUSY"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
	}
}

/** Check or replace the running standalone release with a verified platform archive. */
export async function upgrade(
	options: { version?: string; check?: boolean },
	{
		path,
		compiled,
		current,
		windows = process.platform === "win32",
		releases = RELEASES,
	}: ReturnType<typeof installation> & { releases?: string; windows?: boolean },
): Promise<string> {
	const managed = managedUpgrade(path);
	if (managed) throw new Error(managed);
	if (!compiled || current === "dev") throw new Error("This is a checkout build. Update and rebuild it from source.");
	const prefix = `${basename(path)}.quest-upgrade-`;
	if (windows) {
		for (const file of readdirSync(dirname(path))) {
			if (
				file.startsWith(prefix) &&
				/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\.old$/.test(file.slice(prefix.length))
			)
				removeImage(join(dirname(path), file));
		}
	}
	const tag = options.version ?? (await latest(releases));
	if (!/^v\d+\.\d+\.\d+$/.test(tag)) throw new Error(`Expected a release tag like v1.2.3, got ${tag}`);
	if (tag === `v${current}`) return `Quest ${tag} is already up to date`;

	const arch = process.arch === "arm64" ? "aarch64" : process.arch === "x64" ? "x86_64" : null;
	const target = windows
		? "pc-windows-msvc.zip"
		: process.platform === "linux"
			? "unknown-linux-gnu.tar.gz"
			: process.platform === "darwin" && arch === "aarch64"
				? "apple-darwin.tar.gz"
				: null;
	if (!arch || !target) throw new Error(`No release for ${process.platform} ${process.arch}`);
	const asset = `quest-${arch}-${target}`;
	const base = `${releases}/download/${tag}/`;
	const sums = await (await download(`${base}SHA256SUMS`)).text();
	const matches = sums.split(/\r?\n/).filter((line) => line.slice(64) === `  ${asset}`);
	const expected = matches[0]?.slice(0, 64);
	if (matches.length !== 1 || !/^[a-f0-9]{64}$/.test(expected))
		throw new Error(`Missing or ambiguous SHA-256 for ${asset}`);
	if (options.check) {
		const status = precedes(tag.slice(1), current) ? "(downgrade)" : "available";
		return `Quest v${current} → ${tag} ${status}`;
	}

	const stage = mkdtempSync(join(dirname(path), ".quest-"));
	const name = windows ? "quest.exe" : "quest";
	const binary = join(stage, name);
	try {
		const hash = createHash("sha256");
		const file = await open(join(stage, asset), "wx");
		try {
			const response = await download(base + asset);
			for await (const chunk of response.body!) {
				hash.update(chunk);
				await file.writeFile(chunk);
			}
		} finally {
			await file.close();
		}
		if (hash.digest("hex") !== expected) throw new Error(`SHA-256 mismatch for ${asset}`);
		execFileSync(windows ? system32(process.env, "tar.exe") : "tar", ["-xf", asset, name], { cwd: stage });
		if (!statSync(binary).size) throw new Error(`Empty ${name} in ${asset}`);
		const result = `Installed Quest ${tag} at ${path}`;
		if (!windows) {
			chmodSync(binary, 0o755);
			renameSync(binary, path);
			return result;
		}
		// A running Windows image can be renamed but may stay locked until exit.
		const aside = join(dirname(path), `${prefix + randomUUID()}.old`);
		renameSync(path, aside);
		try {
			renameSync(binary, path);
		} catch (error) {
			renameSync(aside, path);
			throw error;
		}
		removeImage(aside);
		return result;
	} finally {
		rmSync(stage, { recursive: true, force: true });
	}
}

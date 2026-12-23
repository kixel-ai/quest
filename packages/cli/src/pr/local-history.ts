import { spawnSync } from "node:child_process";
import { devNull } from "node:os";
import type { History, TreeEntry } from "@kixel-ai/quest-core";
import { discoveryEnv } from "../sys/git";

const SHA = /^[a-f0-9]{40}$/i;

/** Read immutable objects from the checkout, leaving missing objects and uncertain ancestry to GitHub. */
export function localHistory(root: string) {
	return (remote: History, base: string, baseSha?: string): History => {
		// Neither replacement objects nor local grafts describe the history GitHub sees. Partial clones must not fetch.
		let discovered: NodeJS.ProcessEnv;
		try {
			discovered = discoveryEnv();
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return remote;
			throw error;
		}
		const env = {
			...discovered,
			GIT_NO_REPLACE_OBJECTS: "1",
			GIT_GRAFT_FILE: devNull,
			GIT_NO_LAZY_FETCH: "1",
			GIT_TERMINAL_PROMPT: "0",
		};
		const run = (...args: string[]) =>
			spawnSync("git", ["-C", root, ...args], {
				env,
				stdio: ["ignore", "pipe", "pipe"],
			});
		const read = (...args: string[]) => {
			const result = run(...args);
			return result.status === 0 && !result.error ? result.stdout : undefined;
		};
		// A shallow boundary can hide a common ancestor even when both tips exist.
		let complete: boolean | undefined;
		const full = () => (complete ??= read("rev-parse", "--is-shallow-repository")?.toString().trim() === "false");
		return {
			async commit(sha) {
				const body = SHA.test(sha) ? read("cat-file", "commit", sha) : undefined;
				if (!body) return remote.commit(sha);
				const headers = body.toString().split("\n\n", 1)[0]!.split("\n");
				const tree = headers[0]!.slice(5);
				const parents = headers.filter((line) => line.startsWith("parent ")).map((line) => line.slice(7));
				if (!SHA.test(tree) || parents.some((parent) => !SHA.test(parent))) return remote.commit(sha);
				return { tree, parents };
			},
			async tree(oid) {
				const body = SHA.test(oid) ? read("cat-file", "tree", oid) : undefined;
				if (!body) return remote.tree(oid);
				const entries = new Map<string, TreeEntry>();
				// A raw SHA-1 tree stores <mode> SP <name> NUL <20 bytes>, with no quoting or path prefix.
				for (let at = 0; at < body.length; ) {
					const space = body.indexOf(32, at);
					const nul = body.indexOf(0, space + 1);
					if (space < 0 || nul < 0 || nul + 21 > body.length) return remote.tree(oid);
					const mode = body.toString("latin1", at, space).padStart(6, "0");
					const name = body.toString("utf8", space + 1, nul);
					if (name.includes("\uFFFD") || entries.has(name)) return remote.tree(oid);
					const type = mode === "040000" ? "tree" : mode === "160000" ? "commit" : "blob";
					at = nul + 21;
					entries.set(name, { mode, type, oid: body.toString("hex", nul + 1, at) });
				}
				return entries;
			},
			async blob(oid) {
				const bytes = SHA.test(oid) ? read("cat-file", "blob", oid) : undefined;
				return bytes ? new Uint8Array(bytes) : remote.blob(oid);
			},
			async mergeBase(a, b) {
				if (!SHA.test(a) || !SHA.test(b) || !full()) return remote.mergeBase(a, b);
				const result = run("merge-base", "--all", a, b);
				if (result.status === 1) return null;
				if (result.status !== 0 || result.error) return remote.mergeBase(a, b);
				const bases = result.stdout.toString().trim().split("\n");
				return bases.length === 1 ? bases[0]! : null;
			},
			async onBase(sha) {
				if (!baseSha || !SHA.test(baseSha) || !SHA.test(sha) || !full()) return remote.onBase(sha);
				const matches = ["refs/remotes/origin/", "refs/heads/"].some(
					(prefix) =>
						read("show-ref", "--verify", "--hash", prefix + base)
							?.toString()
							.trim() === baseSha,
				);
				if (!matches) return remote.onBase(sha);
				// Pin the checked tip even if another process moves the ref.
				const result = run("merge-base", "--is-ancestor", sha, baseSha);
				return result.status === 0 || result.status === 1 ? result.status === 0 : remote.onBase(sha);
			},
		};
	};
}

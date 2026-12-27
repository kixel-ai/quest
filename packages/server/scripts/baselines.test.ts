import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { baselines } from "./baselines";
import { skew, type Wire } from "./skew";

test("an expansion on main must deploy before the next sender can use it, even with QUEST_BASE", () => {
	const root = mkdtempSync(join(tmpdir(), "skew-tags-"));
	const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
	function commit(message: string) {
		git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", message);
		return git("rev-parse", "HEAD");
	}
	try {
		git("init", "-q");
		const release = commit("released");
		git("tag", "v1.0.9");
		git("tag", "v1.0.10");
		const deployed = commit("deployed");
		git("tag", "v1.0.11-rc1");
		const main = commit("expand");
		git("update-ref", "refs/remotes/origin/main", main);
		const extra = commit("candidate base");
		const path = "/ingest/sample";
		const old: Wire = {
			now: 0,
			payloads: { [path]: [{}] },
			routes: {
				[path]: (body) => {
					if (Object.hasOwn(body as object, "extra")) throw new Error("unknown field extra");
				},
			},
		};
		const expanded = { ...old, routes: { [path]: () => true } };
		const sending = { ...expanded, payloads: { [path]: [{ extra: true }] } };
		const failures = () =>
			baselines(root, extra).flatMap((base) => {
				const server = [release, deployed].includes(base.sha) ? old : expanded;
				return skew(server, sending, base);
			});
		expect(baselines(root, extra).map(({ sha }) => sha)).toEqual([release, extra, main]);
		expect(failures()).toHaveLength(1);
		git("tag", "server-deployed", deployed);
		expect(baselines(root, main)).toEqual([
			{ name: "server-deployed", sha: deployed, newSender: true, newServer: false },
			{ name: "v1.0.10", sha: release, newSender: false, newServer: true },
			{ name: main, sha: main, newSender: true, newServer: true },
		]);
		expect(failures()).toEqual([expect.stringContaining("unknown field extra")]);
		git("tag", "-f", "server-deployed", main);
		expect(failures()).toEqual([]);
		expect(baselines(root).find(({ name }) => name === "server-deployed")).toMatchObject({
			sha: main,
			newSender: true,
			newServer: true,
		});
		git("tag", "-f", "server-deployed", release);
		expect(baselines(root).find(({ name }) => name === "server-deployed")).toMatchObject({
			sha: release,
			newSender: true,
			newServer: true,
		});
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("uses the branch fork for moving floors but keeps the deployed tag exact", () => {
	const root = mkdtempSync(join(tmpdir(), "skew-fork-"));
	const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
	function commit(message: string) {
		git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", message);
		return git("rev-parse", "HEAD");
	}
	try {
		git("init", "-q");
		commit("released");
		git("tag", "v1.0.0");
		const fork = commit("fork");
		git("branch", "candidate");
		const deployed = commit("deployed expansion");
		git("tag", "server-deployed", deployed);
		const main = commit("main expands");
		git("tag", "v1.0.1");
		git("update-ref", "refs/remotes/origin/main", main);
		git("checkout", "-q", "candidate");
		const head = commit("candidate change");

		expect(baselines(root, head)).toEqual([
			{ name: "server-deployed", sha: deployed, newSender: true, newServer: false },
			{ name: "v1.0.1", sha: main, newSender: false, newServer: true },
			{ name: "v1.0.1", sha: fork, newSender: true, newServer: true },
			{ name: head, sha: head, newSender: true, newServer: true },
		]);
		expect(baselines(root, head).find(({ name }) => name === "server-deployed")).toMatchObject({
			sha: deployed,
			newSender: true,
			newServer: false,
		});
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

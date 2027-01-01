// Offline regressions for .github/actions/setup-mbx/configure.sh in both auth modes, run by a real bash with curl
// mocked.

import { beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { scratchDir } from "../packages/test-support/src/state";
import { mock, run } from "./shell";

const CONFIGURE = fileURLToPath(new URL("../.github/actions/setup-mbx/configure.sh", import.meta.url));
// Importing all of Bun's types would change the Node suite's global fetch signature.
const { YAML } = (globalThis as unknown as { Bun: { YAML: { parse(text: string): unknown } } }).Bun;
const action = YAML.parse(
	readFileSync(new URL("../.github/actions/setup-mbx/action.yml", import.meta.url), "utf8"),
) as {
	inputs: Record<string, { default: string }>;
	runs: { steps: { name: string; env?: Record<string, string>; run?: string }[] };
};

// Answers GitHub's token endpoint and kixel.quest's credentials endpoint from SETUP_MBX_TEST_CREDS.
const CURL = `#!/usr/bin/env bash
printf '%s\\n' "$*" >>"$SETUP_MBX_TEST_LOG"
out=/dev/stdout
args=("$@")
for ((i = 0; i < $#; i++)); do [[ \${args[i]} != -o ]] || out=\${args[i + 1]}; done
for arg in "$@"; do
  case "$arg" in
    https://token.example/*audience=kixel.quest) echo '{"value":"a.b.c"}'; exit 0 ;;
    https://kixel.quest/mbx/credentials)
      [[ " $* " == *" Authorization: Bearer a.b.c "* ]] || exit 22
      printf '%s\\n' "$SETUP_MBX_TEST_CREDS" >"$out"
      [[ -z \${SETUP_MBX_TEST_STATUS:-} ]] || exit 22
      exit 0 ;;
  esac
done
exit 7
`;

const STATIC = {
	AUTH: "static",
	REMOTE: "s3://mbx-moq-dev",
	ENDPOINT: "https://s3.us-east-005.backblazeb2.com",
	REGION: "us-east-005",
	KEY_ID: "id",
	SECRET: "secret",
};

const OIDC = {
	AUTH: "oidc",
	ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.example/?x=1",
	ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request",
};

const creds = (mode: string) =>
	JSON.stringify({
		bucket: "mbx-public",
		endpoint: "https://s3.us-west-004.backblazeb2.com",
		region: "us-west-004",
		mode,
		accessKeyId: "minted-id",
		secretAccessKey: "minted-secret",
		expires: "2026-12-07T06:00:00Z",
	});

describe.skipIf(process.platform === "win32")("setup-mbx configure.sh", () => {
	let work = "";
	let path = "";
	const log = () => join(work, "curl.log");
	const lines = (name: string) => readFileSync(join(work, name), "utf8").split("\n").filter(Boolean);

	/** Run configure.sh in a clean environment of defaults that `overrides` replace, leaving its files in `work`. */
	const configure = (overrides: Record<string, string>) => {
		writeFileSync(join(work, "env"), "");
		writeFileSync(join(work, "output"), "");
		return run("bash", [CONFIGURE], {
			PATH: path,
			SETUP_MBX_TEST_LOG: log(),
			GITHUB_ENV: join(work, "env"),
			GITHUB_OUTPUT: join(work, "output"),
			AUTH: "",
			REMOTE: "",
			ENDPOINT: "",
			REGION: "",
			KEY_ID: "",
			SECRET: "",
			WRITE: action.inputs["mbx-write"].default,
			CHECKOUT_PATH: work,
			RUNNER_ENVIRONMENT: "github-hosted",
			...overrides,
		});
	};
	const passes = (overrides: Record<string, string>) => {
		const ran = configure(overrides);
		expect(ran.stderr).toBe("");
		expect(ran.status).toBe(0);
		return { env: lines("env"), output: lines("output"), stdout: ran.stdout.split("\n") };
	};
	const fails = (want: string, overrides: Record<string, string>) => {
		const ran = configure(overrides);
		expect(ran.status).not.toBe(0);
		expect(ran.stderr).toContain(want);
		// A refused job writes nothing for later steps.
		expect(readFileSync(join(work, "env"), "utf8")).toBe("");
		expect(lines("output")).toEqual([]);
	};

	beforeEach(() => {
		work = scratchDir("setup-mbx-");
		execFileSync("git", ["init", "-q", work]);
		mkdirSync(join(work, "bin"));
		mock(join(work, "bin"), "curl", CURL);
		path = `${join(work, "bin")}:${process.env.PATH}`;
	});

	test("static keys read by default", () => {
		const { env, output } = passes(STATIC);
		expect(env).toEqual([
			"AWS_ACCESS_KEY_ID=id",
			"AWS_SECRET_ACCESS_KEY=secret",
			"MBX_REMOTE_S3_ENDPOINT=https://s3.us-east-005.backblazeb2.com",
			"MBX_REMOTE_S3_REGION=us-east-005",
			"MBX_REMOTE_S3_CONDITIONAL_WRITES=off",
			"MBX_GC_MAX_SIZE=20GiB",
			"MBX_SHARED_INCREMENTAL=false",
			"MBX_REMOTE_MODE=read-only",
		]);
		expect(output).toEqual(["remote=s3://mbx-moq-dev"]);
		expect(existsSync(log())).toBe(false);
	});

	test("a static writer trusts its own writes, and a non-B2 endpoint keeps conditional writes", () => {
		const { env } = passes({ ...STATIC, WRITE: "true", ENDPOINT: "https://s3.example.com" });
		expect(env).toContain("MBX_REMOTE_MODE=read-write");
		expect(env).toContain("MBX_REMOTE_TRUST_WRITES=true");
		expect(env.filter((line) => line.includes("CONDITIONAL_WRITES"))).toEqual([]);
	});

	test("refuses incomplete static inputs and self-hosted runners", () => {
		fails("needs mbx-remote", { ...STATIC, REMOTE: "" });
		fails("needs both mbx-access-key-id and mbx-secret-access-key", { ...STATIC, SECRET: "" });
		fails("mbx-write must be true or false", { ...STATIC, WRITE: "yes" });
		fails("for GitHub-hosted runners", { ...STATIC, RUNNER_ENVIRONMENT: "self-hosted" });
		fails("auth must be oidc or static", { ...STATIC, AUTH: "" });
	});

	test("OIDC masks and exports R2 session credentials with conditional writes enabled", () => {
		const r2 = {
			...JSON.parse(creds("read-write")),
			endpoint: "https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com",
			region: "auto",
			sessionToken: "temporary-token",
		};
		const { env, stdout } = passes({ ...OIDC, SETUP_MBX_TEST_CREDS: JSON.stringify(r2) });
		expect(stdout.filter(Boolean)).toEqual([
			"::add-mask::a.b.c",
			"::add-mask::temporary-token",
			"::add-mask::minted-secret",
		]);
		expect(env).toContain("AWS_SESSION_TOKEN=temporary-token");
		expect(env).toContain("MBX_REMOTE_S3_REGION=auto");
		expect(env.filter((line) => line.includes("CONDITIONAL_WRITES"))).toEqual([]);
	});

	test("OIDC trades the job's token for a minted key, masking both before writing anything", () => {
		const { env, output, stdout } = passes({ ...OIDC, SETUP_MBX_TEST_CREDS: creds("read-only") });
		expect(stdout).toContain("::add-mask::a.b.c");
		expect(stdout).toContain("::add-mask::minted-secret");
		expect(env).toEqual([
			"AWS_ACCESS_KEY_ID=minted-id",
			"AWS_SECRET_ACCESS_KEY=minted-secret",
			"MBX_REMOTE_S3_ENDPOINT=https://s3.us-west-004.backblazeb2.com",
			"MBX_REMOTE_S3_REGION=us-west-004",
			"MBX_REMOTE_S3_CONDITIONAL_WRITES=off",
			"MBX_GC_MAX_SIZE=20GiB",
			"MBX_SHARED_INCREMENTAL=false",
			"MBX_REMOTE_MODE=read-only",
		]);
		expect(output).toEqual(["remote=s3://mbx-public"]);
		expect(readFileSync(log(), "utf8")).toContain("-X POST");
	});

	// Kixel Quest, not the job, decides it writes.
	test("OIDC writes where Kixel Quest's credentials say so", () => {
		const { env } = passes({ ...OIDC, SETUP_MBX_TEST_CREDS: creds("read-write") });
		expect(readFileSync(log(), "utf8")).not.toContain("read-only");
		expect(env).toContain("MBX_REMOTE_MODE=read-write");
		expect(env).toContain("MBX_REMOTE_TRUST_WRITES=true");
	});

	test("explicit false asks for a read-only key and refuses an older server's write grant", () => {
		const reader = { ...OIDC, WRITE: "false" };
		const { env } = passes({ ...reader, SETUP_MBX_TEST_CREDS: creds("read-only") });
		expect(readFileSync(log(), "utf8")).toContain('{"mode":"read-only"}');
		expect(env).toContain("MBX_REMOTE_MODE=read-only");
		expect(env).not.toContain("MBX_REMOTE_TRUST_WRITES=true");
		fails("read-only", { ...reader, SETUP_MBX_TEST_CREDS: creds("read-write") });
	});

	test("only writers need full history at the selected path", () => {
		expect(action.inputs.path.default).toBe(".");
		expect(action.runs.steps.find((step) => step.run?.includes("configure.sh"))?.env).toMatchObject({
			// biome-ignore lint/suspicious/noTemplateCurlyInString: a GitHub Actions expression
			CHECKOUT_PATH: "${{ inputs.path }}",
			// biome-ignore lint/suspicious/noTemplateCurlyInString: a GitHub Actions expression
			WRITE: "${{ inputs.mbx-write }}",
		});
		const CHECKOUT_PATH = join(work, "shallow repo");
		execFileSync("git", [
			"-C",
			work,
			"-c",
			"user.name=Test",
			"-c",
			"user.email=test@example.org",
			"commit",
			"-qm",
			"seed",
			"--allow-empty",
		]);
		execFileSync("git", ["clone", "-q", "--depth=1", "--no-local", work, CHECKOUT_PATH]);
		fails("fetch-depth: 0", { ...STATIC, WRITE: "true", CHECKOUT_PATH });
		fails("fetch-depth: 0", { ...OIDC, SETUP_MBX_TEST_CREDS: creds("read-write"), CHECKOUT_PATH });
		fails("fetch-depth: 0", { ...STATIC, WRITE: "true", CHECKOUT_PATH: join(work, "missing") });
		passes({ ...STATIC, CHECKOUT_PATH });
		passes({ ...OIDC, SETUP_MBX_TEST_CREDS: creds("read-only"), CHECKOUT_PATH });
	});

	test("only the doctor probe receives the configured HTTP retries", () => {
		expect(action.inputs["probe-retries"].default).toBe("6");
		const probes = action.runs.steps.filter((step) => step.env?.MBX_HTTP_RETRIES !== undefined);
		expect(probes).toHaveLength(1);
		// biome-ignore lint/suspicious/noTemplateCurlyInString: a GitHub Actions expression
		expect(probes[0].env?.MBX_HTTP_RETRIES).toBe("${{ inputs.probe-retries }}");
		mock(
			join(work, "bin"),
			"mbx",
			`#!/usr/bin/env bash
[[ "$*" == "doctor --json" ]] || exit 1
echo "$MBX_HTTP_RETRIES" >> "$GITHUB_OUTPUT"
echo '{"checks":[{"name":"remote","severity":"pass","detail":"ok"}]}'
`,
		);
		const probe = (retries: string) =>
			run("bash", ["-eo", "pipefail", "-c", probes[0].run!], {
				PATH: path,
				MBX_REMOTE_MODE: "read-only",
				MBX_HTTP_RETRIES: retries,
				GITHUB_ENV: join(work, "env"),
				GITHUB_OUTPUT: join(work, "output"),
			});
		expect(probe("0").status).toBe(0);
		expect(probe("6").status).toBe(0);
		expect(probe("7").status).not.toBe(0);
		expect(probe("-1").status).not.toBe(0);
		expect(lines("output")).toEqual(["0", "6"]);
		expect(existsSync(join(work, "env"))).toBe(false);
	});

	// Windows' jq.exe ends each line in CRLF, which must not reach the token, the mode, or GITHUB_ENV.
	test("strips a CRLF jq's carriage returns", () => {
		const jq = execFileSync("sh", ["-c", "command -v jq"], { encoding: "utf8" }).trim();
		mkdirSync(join(work, "crlf"));
		mock(join(work, "crlf"), "jq", `#!/usr/bin/env bash\nset -o pipefail\n"${jq}" "$@" | sed "s/\\$/\\r/"\n`);
		path = `${join(work, "crlf")}:${path}`;
		const { env } = passes({ ...OIDC, SETUP_MBX_TEST_CREDS: creds("read-write") });
		expect(env).toContain("AWS_SECRET_ACCESS_KEY=minted-secret");
		expect(env).toContain("MBX_REMOTE_MODE=read-write");
		expect(readFileSync(join(work, "env"), "utf8") + readFileSync(join(work, "output"), "utf8")).not.toContain("\r");
	});

	test("refuses a line break in any value, never printing it", () => {
		for (const name of ["REMOTE", "ENDPOINT", "REGION", "KEY_ID", "SECRET"])
			for (const end of ["\n", "\r"]) fails(`${name} must not contain`, { ...STATIC, [name]: `x${end}EVIL=1` });
		for (const name of ["bucket", "endpoint", "region", "accessKeyId", "secretAccessKey", "sessionToken"])
			for (const end of ["\n", "\r"]) {
				const minted = { ...JSON.parse(creds("read-only")), [name]: `x${end}EVIL=1` };
				const ran = configure({ ...OIDC, SETUP_MBX_TEST_CREDS: JSON.stringify(minted) });
				expect(ran.status).not.toBe(0);
				expect(ran.stderr).toContain("must not contain a line break");
				expect(ran.stdout + ran.stderr).not.toContain("EVIL");
				expect(readFileSync(join(work, "env"), "utf8")).toBe("");
			}
	});

	test("both requests retry over HTTPS only", () => {
		passes({ ...OIDC, SETUP_MBX_TEST_CREDS: creds("read-only") });
		const calls = lines("curl.log");
		expect(calls).toHaveLength(2);
		for (const call of calls) expect(call).toContain("--retry 2 --proto =https");
	});

	test("the shim's directory reaches later steps without mbx.exe's carriage return", () => {
		const step = action.runs.steps.find((step) => step.run?.includes("mbx setup --yes"))!;
		const shim = join(work, "shim", "cargo");
		mkdirSync(join(work, "shim"));
		writeFileSync(shim, "");
		mock(
			join(work, "bin"),
			"mbx",
			`#!/usr/bin/env bash\n[[ "$*" != "setup --status" ]] || printf 'mbx setup is installed: %s\\r\\nmore\\r\\n' "${shim}"\n`,
		);
		const ran = run("bash", ["-eo", "pipefail", "-c", step.run!], {
			PATH: path,
			GITHUB_ENV: join(work, "env"),
			GITHUB_PATH: join(work, "path"),
		});
		expect(ran.status, ran.stderr).toBe(0);
		expect(readFileSync(join(work, "path"), "utf8")).toBe(`${join(work, "shim")}\n`);
		expect(readFileSync(join(work, "env"), "utf8")).toBe(`MBX_CARGO_SHIM_DIR=${join(work, "shim")}\n`);
	});

	test("refuses OIDC inputs it picks itself, and answers it cannot use", () => {
		fails("needs the job to grant id-token: write", { AUTH: "oidc" });
		fails("takes no mbx-remote", { ...OIDC, REMOTE: "s3://mbx-moq-dev" });
		fails("refuses mbx-write: true", { ...OIDC, WRITE: "true" });
		fails('refused the job: {"error":"Only public', {
			...OIDC,
			SETUP_MBX_TEST_STATUS: "403",
			SETUP_MBX_TEST_CREDS: '{"error":"Only public repositories read the shared mbx cache."}',
		});
		fails("unknown mode 'admin'", { ...OIDC, SETUP_MBX_TEST_CREDS: creds("admin") });
		fails("answered no secretAccessKey", { ...OIDC, SETUP_MBX_TEST_CREDS: "{}" });
		fails("GitHub minted no OIDC token", { ...OIDC, ACTIONS_ID_TOKEN_REQUEST_URL: "https://other.example/" });
	});
});

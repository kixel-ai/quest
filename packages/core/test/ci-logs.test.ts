import { expect, test } from "bun:test";
import { gunzipSync } from "node:zlib";
import type { CiLog } from "@kixel-ai/quest-protocol/ci-logs";
import { redactCiText } from "@kixel-ai/quest-protocol/redact";
import { ciLogUpload, formatCheckRunOutput } from "../src/ci-logs";

const now = "2026-12-25T00:00:00Z";
const task = {
	name: "build",
	unit: "web",
	platform: "linux",
	status: "failure" as const,
	startedAt: now,
	endedAt: now,
	exitCode: 1,
	output: "",
};
const run: CiLog = { repository: "kixel-ai/quest", visibility: "public", createdAt: now, tasks: [task] };

test.each([
	"Authorization: Bearer PRIVATE",
	"Basic PRIVATE",
	"secret = PRIVATE",
	"CF_API_TOKEN = PRIVATE",
	"password: 'space PRIVATE'",
	"PASSWORD='first\nPRIVATE\nlast'",
	'token="first\nPRIVATE\nlast"',
	"token: b'first\nPRIVATE'",
	"Authorization: custom PRIVATE",
	'Rejected bearer "PRIVATE"',
	'{"msg":"rejected bearer \\"PRIVATE\\""}',
	"Set-Cookie: theme=dark, session=PRIVATE",
	'Cookie: prefs={"dark":true}; session=PRIVATE',
	'Authorization: Digest username="u", response="PRIVATE"',
	'{"access_token": "PRIVATE"}',
	"Cookie: a=one; b=PRIVATE",
	"GITHUB_TOKEN=PRIVATE",
	"AWS_SECRET_ACCESS_KEY='PRIVATE SECRET'",
	'{"accessKeyId":"ASIAABCDEFGHIJKLMNOP","secretAccessKey":"PRIVATE","sessionToken":"PRIVATE"}',
	'{"SecretAccessKey":"PRIVATE","apiKey":"PRIVATE","privateKey":"PRIVATE"}',
	'{"accessKey":"PRIVATE","secretKey":"PRIVATE"}',
	"{'token': b'space PRIVATE'}",
	'api_key: ApiKey("space PRIVATE")',
	'INFO moq_token_cli: token="PRIVATE"',
	"INFO moq_token_cli: token: PRIVATE",
	'INFO moq_token_cli: token = "space PRIVATE"',
	'moq_token_cli: api_key: ApiKey("PRIVATE")',
	"moq_token_cli: --token PRIVATE",
	"INFO moq_token_cli: auth.token: PRIVATE",
	'INFO moq_token_cli: auth.token = "PRIVATE"',
	"moq_token_cli: {token: PRIVATE}",
	"moq_token_cli: [scope]auth.token: PRIVATE",
	"moq_token_cli: [scope]auth.token=b'space PRIVATE'",
	'moq_token_cli: "token": "PRIVATE"',
	"tokens: { github: 'PRIVATE' }",
	'"tokens": [\n  "one",\n  "PRIVATE"\n]',
	'"tokens":\n  ["PRIVATE"]',
	'token:\n"PRIVATE"',
	'tokens =\n["PRIVATE"]',
	"api_keys:\n- PRIVATE",
	'[\n  "--token",\n  "PRIVATE"\n]',
	"tokens=('one', 'PRIVATE')",
	'API_KEYS=("one" "PRIVATE")',
	'tokens: vec!["one", "PRIVATE"]',
	'moq_token_cli: auth.tokens=[\n  {"nested": ["escaped \\" ]", "PRIVATE"]}\n]',
	"token=[prefix]PRIVATE",
	"token=PRIVATE_SECRET==",
	'api_key: ApiKey(0, "PRIVATE")',
	"Generated:\\neyJabc.abc.PRIVATE",
	"Bearer%20eyJabc.abc.PRIVATE",
	"SECRET_KEY_BASE=PRIVATE",
	"API_KEY_PROD=PRIVATE",
	"API_KEY_STAGING=PRIVATE",
	"CUSTOM_KEY=PRIVATE",
	"passwd=PRIVATE pwd=PRIVATE passphrase=PRIVATE",
	'api_key: Some("space PRIVATE")',
	'TOKEN := "PRIVATE"',
	'token => "PRIVATE"',
	'token == "PRIVATE"',
	'{"tokens": ["one", "PRIVATE"]}',
	'"curl" "--token" "PRIVATE"',
	'["--api-key","PRIVATE"]',
	"https://store.example/object?X-Amz-Expires=300&X-Amz-Signature=PRIVATE",
	"https://store.example/object?X-Amz-Credential=PRIVATE%2Fauto%2Fs3&X-Amz-Signature=PRIVATE",
	"eyJabc.abc.PRIVATE",
	"BWS_ACCESS_TOKEN=PRIVATE",
	"CLOUDFLARE_API_TOKEN=PRIVATE",
	"ghp_PRIVATE",
	"ghs_123_eyJabc.abc.PRIVATE",
	"github_pat_PRIVATE",
	"g\x1b[31mhs_PRIVATE",
	"bws_PRIVATE",
	"cfat_PRIVATE",
	"cfut_PRIVATE",
	"0.12345678-1234-1234-1234-123456789012.PRIVATE:PRIVATE=",
	"https://user:PRIVATE@host/path",
	"/home/PRIVATE/file",
	"C:\\Users\\PRIVATE\\file",
	"SIGNING_KEY=-----BEGIN RSA PRIVATE KEY-----\nPRIVATE\nPRIVATE\n-----END RSA PRIVATE KEY-----",
	'SIGNING_KEY="-----BEGIN RSA PRIVATE KEY-----\nPRIVATE\n-----END RSA PRIVATE KEY-----"',
	"SIGNING_KEY=-----BEGIN PRIVATE KEY-----\\nPRIVATE\\n-----END PRIVATE KEY-----",
	'"body":"{\\"password\\":\\"space PRIVATE\\"}"',
	"machine nix.kixel.quest login quest password PRIVATE",
	"machine host\n  login quest\n  password PRIVATE",
	"file:///C:/Users/PRIVATE/file",
	"cmd --token PRIVATE",
	"cmd --api-key 'PRIVATE SECRET'",
	"C:\\Users\\PRIVATE",
	"-----BEGIN PRIVATE KEY-----\nPRIVATE\n-----END PRIVATE KEY-----",
	"-----BEGIN PGP PRIVATE KEY BLOCK-----\nPRIVATE\n-----END PGP PRIVATE KEY BLOCK-----",
])("redacts %s before upload and Check Run formatting", (value) => {
	const log = { ...run, tasks: [{ ...task, name: "<test> ghp_PRIVATE", output: `${value}\n</pre> @someone` }] };
	const { url, body } = ciLogUpload(log, "pub_123");
	const unpacked = gunzipSync(body).toString();
	expect(unpacked).not.toContain("PRIVATE");
	const check = formatCheckRunOutput(log, url);
	expect(check.details_url).toBe("https://kixel.quest/ci/logs/pub_123");
	expect(check.output.text).toContain("&lt;/pre&gt;");
	expect(JSON.stringify(check)).not.toContain("PRIVATE");
	expect(check.output.text).not.toContain("@someone");
});
test("masks the signing key even when its name includes the bucket and owner", () => {
	expect(redactCiText("NIX_SIGNING_KEY_PRIVATE_KIXEL_AI=name:example", false)).toBe(
		"NIX_SIGNING_KEY_PRIVATE_KIXEL_AI=[redacted]",
	);
});
test("leaves repeated token prefixes in plain output and masks an incomplete key through the end of the task", () => {
	const prefixes = "eyJ".repeat(65536);
	expect(redactCiText(prefixes, false)).toBe(prefixes);
	expect(redactCiText("tokens: [\n  'PRIVATE'", false)).toBe("tokens: [redacted]");
	expect(redactCiText("tokens: [\nPRIVATE\nerror: connection refused", false)).toBe("tokens: [redacted]");
	expect(redactCiText("moq_token_cli: tokens: [\nINFO PRIVATE", false)).toBe("moq_token_cli: [redacted]");
	expect(redactCiText('ERROR tokens: [\nERROR   "PRIVATE"\nERROR ]', false)).toBe("ERROR tokens: [redacted]");
	expect(redactCiText("-----BEGIN PGP PRIVATE KEY BLOCK-----\n\nmaterial", false)).toBe("[private key]");
});
test.each([
	['{"token":"PRIVATE","error":"connection refused"}', '{"token":[redacted],"error":"connection refused"}'],
	['{"max_tokens":4096, "error":"connection refused"}', '{"max_tokens":[redacted], "error":"connection refused"}'],
	['moq_token_cli: "token": "PRIVATE"', "moq_token_cli: [redacted]"],
	["SyntaxError: Unexpected token '}'", "SyntaxError: Unexpected token '}'"],
	["no rules expected the token `foo`", "no rules expected the token `foo`"],
	["secret scanning", "secret scanning"],
	["test token_bucket::tests::refills ... FAILED", "test token_bucket::tests::refills ... FAILED"],
	[
		"C:\\work\\src\\a.cpp(12): error C1083: Cannot open include file",
		"…\\a.cpp(12): error C1083: Cannot open include file",
	],
	["C:/work/a.ts:3:7 - error", "…\\a.ts:3:7 - error"],
	[
		'NPM_TOKEN=\n{"level":"error","msg":"connection refused"}',
		'NPM_TOKEN=\n{"level":"error","msg":"connection refused"}',
	],
	["error: invalid token: couldn't parse header\nstack: here", "error: invalid token: [redacted]\nstack: here"],
	['tokens: ["Bearer PRIVATE"]\nerror: connection refused', "tokens: [redacted]\nerror: connection refused"],
	['tokens: [\n  "PRIVATE"\nerror: connection refused', "tokens: [redacted]"],
	["password: |\n  PRIVATE\nerror: connection refused", "password: [redacted]\nerror: connection refused"],
	["password:\n  PRIVATE\nerror: connection refused", "password:[redacted]\nerror: connection refused"],
])("keeps the explanation in %s", (raw, shown) => {
	expect(redactCiText(raw, false)).toBe(shown);
	expect(redactCiText(shown, false)).toBe(shown);
});
test("redacts an AWS key and a token spanning the chunk boundary", () => {
	expect(redactCiText("AKIAABCDEFGHIJKLMNOP", false)).toBe("[redacted]");
	const log = { ...run, tasks: [{ ...task, output: `${"x".repeat(65533)}ghp_PRIVATE` }] };
	expect(gunzipSync(ciLogUpload(log, "pub_123").body).toString()).not.toContain("PRIVATE");
	expect(() => ciLogUpload(log, "prv_123")).toThrow();
	expect(() => formatCheckRunOutput(log, "https://example.org/pub_123")).toThrow();
});
test("keeps color on lines redaction leaves alone", () => {
	const styled = redactCiText("\x1b[31mred /home/PRIVATE/file\nstill red\x1b[0m\n\x1b[32mok\x1b[0m", true);
	expect(styled).toBe("red …/file\x1b[31m\nstill red\x1b[0m\n\x1b[32mok\x1b[0m");
	expect(redactCiText(styled, true)).toBe(styled);
	expect(redactCiText("\x1b[31m-----BEGIN PRIVATE KEY-----\nPRIVATE\n-----END PRIVATE KEY-----\x1b[0m", true)).toBe(
		"[private key]",
	);
});
test("shares the UTF-8 budget among failing tasks, quoting even a giant last line", () => {
	const tasks = Array.from({ length: 20 }, (_, i) => ({
		...task,
		name: `task ${i}`,
		output: `\x1b[31m${"🎯<&".repeat(15000)}tail ${i}\x1b[0m`,
	}));
	const log = { ...run, tasks: [{ ...task, status: "skipped" as const, exitCode: null, output: "unused" }, ...tasks] };
	const { output } = formatCheckRunOutput(log, "https://kixel.quest/ci/logs/pub_123");
	expect(output.summary).toContain("20 failed");
	expect(output.text).not.toContain("unused");
	expect(output.text).not.toContain("\x1b");
	expect(output.text).not.toMatch(/[\uD800-\uDFFF]/u);
	expect(Buffer.byteLength(output.title + output.summary + output.text)).toBeLessThanOrEqual(60 * 1024);
	for (const [i] of tasks.entries()) {
		expect(output.text).toContain(`task ${i} · web · linux</strong> · failure · exit 1`);
		expect(output.text).toContain(`tail ${i}</pre>`);
	}
});

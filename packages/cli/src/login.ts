// `quest login`: this host gets a token to post with once a person signed in at Kixel Quest approves the code it shows,
// as OAuth's device authorization grant (RFC 8628) does, which Kixel Quest's `/login/device` and `/login/token` serve.
import {
	type Login,
	holdingLogins,
	kixelUrl,
	loginFor,
	tokenFor,
	updateLogin,
} from "./tokens";

const REQUEST_TIMEOUT = 30_000;
// Leave room for the client and database clocks to disagree before the client can time out.
const COLLECTION_WINDOW = REQUEST_TIMEOUT - 10_000;

/** What signing in needs from its host. */
export interface LoginDependencies {
	env: NodeJS.ProcessEnv;
	fetch: typeof fetch;
	now(): number;
	sleep(ms: number): Promise<unknown>;
	/** The name the token carries on Kixel Quest's Tokens page. */
	hostname: string;
	/** Asks the person `question`, answering their line, or null once their input ends. */
	ask(question: string): Promise<string | null>;
	say(line: string): void;
}

/** What `quest login` tells the person before they choose whether to upload transcripts. */
export const TRANSCRIPTS_QUESTION = (url: string) =>
	`Upload this host's agent transcripts, and the decision records read from them, with its session records to ${url}? A transcript holds everything a session saw, which ` +
	"can include pasted secrets and file contents, and the maintainers of the repository it worked on can read it. [y/N] ";

/** Whether the person answered yes to a default-no prompt. */
export function answeredYes(answer: string): boolean {
	return ["y", "yes"].includes(answer.trim().toLowerCase());
}

/** The URL signed in to and the name its token carries, once Kixel Quest issued a token and it is stored. */
export interface SignedIn {
	url: string;
	label: string;
	transcripts: boolean;
}

/**
 * Resolve transcript consent, show a code to approve at Kixel Quest, and store the token it issues once approved.
 */
export async function login(
	deps: LoginDependencies,
	transcriptsOverride?: boolean,
): Promise<SignedIn> {
	const url = kixelUrl(deps.env);
	// Take the sign-ins lock first: one held from another host must fail before a new token revokes the working one.
	await updateLogin(url, deps.env, (current) => current);
	const previous = loginFor(url, deps.env);
	// Whether a decline was saved since this login read its choice, which then wins over an opt-in.
	const declinedSince = (current: Login | null) =>
		current?.transcripts === false &&
		(previous?.transcripts !== false ||
			previous.token !== current.token ||
			previous.decline !== current.decline);
	const transcripts =
		transcriptsOverride ?? (await chooseTranscripts(deps, url, previous));
	const label = deps.hostname;
	const code = parseCode(
		await post(deps, url, "/login/device", { label, transcripts }),
		url,
	);
	deps.say(
		`Open ${code.verification_uri}, sign in with GitHub, and enter the code ${code.user_code}.`,
	);
	deps.say(
		`Waiting for its approval; the code expires in ${Math.round(code.expires_in / 60)} minutes.`,
	);
	const deadline = deps.now() + code.expires_in * 1000;
	for (;;) {
		await deps.sleep(code.interval * 1000);
		const consent = await holdingLogins(deps.env, async (change) => {
			const now = deps.now();
			if (now >= deadline) throw new Error(expired);
			// Collecting the token would turn on transcript storage at Kixel Quest despite the newer decline.
			if (transcripts && declinedSince(loginFor(url, deps.env)))
				throw new Error(
					`transcript uploads for ${url} were declined while this code was pending; run \`quest login --no-transcripts\` to sign in without them`,
				);
			const token = issued(
				await post(deps, url, "/login/token", {
					device_code: code.device_code,
					deadline: Math.min(deadline, now + COLLECTION_WINDOW),
				}),
				url,
			);
			if (token === null) return null;
			let consent = transcripts;
			change(url, (current) => {
				consent = transcripts && !declinedSince(current);
				return { token, transcripts: consent, decline: current?.decline };
			});
			return consent;
		});
		if (consent !== null) return { url, label, transcripts: consent };
	}
}

/**
 * Revoke this host's token at the Kixel Quest `env` names and forget it, returning its URL and whether there was one.
 * A refused revoke fails the command and keeps the token, so running it again retries; Kixel Quest answers a token it already revoked the same as one it just did.
 */
export async function logout(
	deps: Pick<LoginDependencies, "env" | "fetch">,
): Promise<{ url: string; removed: boolean; revoked: boolean }> {
	const { env } = deps;
	const url = kixelUrl(env);
	const token = tokenFor(url, env);
	if (token !== null) {
		const answer = await post(deps, url, "/login/revoke", { token });
		if (answer.status !== 200)
			throw new Error(
				`${url}${answer.path} answered HTTP ${answer.status}: ${String(answer.body.error ?? "no error named")}`,
			);
	}
	// A `quest login` that saved its token while the revoke was in flight holds one this did not revoke; keep it.
	let removed = false;
	await updateLogin(url, env, (current) => {
		if ((current?.token ?? null) !== token)
			throw new Error(
				`this host signed in to ${url} again while logging out; run \`quest logout\` again`,
			);
		removed = current !== null;
		return null;
	});
	return { url, removed, revoked: token !== null };
}

const expired =
	"the code expired before sign-in completed; run `quest login` again for a new one";

/** Reuse a pre-login choice or ask for consent anew when replacing a token. */
async function chooseTranscripts(
	deps: LoginDependencies,
	url: string,
	saved: Login | null,
): Promise<boolean> {
	if (saved?.token === null) {
		deps.say(
			`Using the transcript choice saved by \`quest setup\` for ${url} (${saved.transcripts ? "yes" : "no"}).`,
		);
		return saved.transcripts;
	}
	const answer = await deps.ask(TRANSCRIPTS_QUESTION(url));
	if (answer === null)
		throw new Error(
			"no answer to whether to upload transcripts, so this host is not signed in",
		);
	return answeredYes(answer);
}

/** What Kixel Quest answered a request: its status and parsed JSON body. */
interface Answer {
	path: string;
	status: number;
	body: Record<string, unknown>;
}

async function post(
	deps: Pick<LoginDependencies, "fetch">,
	url: string,
	path: string,
	body: unknown,
): Promise<Answer> {
	let response: Response;
	let text: string;
	try {
		response = await deps.fetch(`${url}${path}`, {
			method: "POST",
			// The request or answer carries a token, which is Kixel Quest's alone, so it follows no redirect elsewhere.
			redirect: "error",
			signal: AbortSignal.timeout(REQUEST_TIMEOUT),
			headers: {
				Accept: "application/json",
				"Content-Type": "application/json",
				"User-Agent": "quest",
			},
			body: JSON.stringify(body),
		});
		text = await response.text();
	} catch (error) {
		throw new Error(
			`${url}${path} failed: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		parsed = null;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
		throw new Error(
			`${url}${path} answered HTTP ${response.status}, not a JSON object: ${text.slice(0, 200)}`,
		);
	return {
		path,
		status: response.status,
		body: parsed as Record<string, unknown>,
	};
}

/** RFC 8628's device authorization response, as `/login/device` answers it. */
interface Code {
	device_code: string;
	user_code: string;
	verification_uri: string;
	expires_in: number;
	interval: number;
}

function parseCode(answer: Answer, url: string): Code {
	const { body } = answer;
	const malformed = (why: string) =>
		new Error(`${url}${answer.path} answered HTTP ${answer.status}: ${why}`);
	if (answer.status !== 200)
		throw malformed(String(body.error ?? "no error named"));
	for (const field of ["device_code", "user_code", "verification_uri"] as const)
		if (typeof body[field] !== "string" || body[field] === "")
			throw malformed(`${field} is not a string`);
	for (const field of ["expires_in", "interval"] as const) {
		const value = body[field];
		if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1)
			throw malformed(`${field} is not a positive whole number`);
	}
	return body as unknown as Code;
}

/** The token an approved code earns, or null while its approval is pending. */
function issued(answer: Answer, url: string): string | null {
	const { status, body } = answer;
	if (status === 200) {
		if (
			typeof body.access_token !== "string" ||
			body.access_token === "" ||
			body.token_type !== "Bearer"
		)
			throw new Error(`${url}${answer.path} answered no bearer access_token`);
		return body.access_token;
	}
	if (status === 400 && body.error === "authorization_pending") return null;
	if (status === 400 && body.error === "expired_token")
		throw new Error(expired);
	throw new Error(
		`${url}${answer.path} answered HTTP ${status}: ${String(body.error ?? "no error named")}`,
	);
}

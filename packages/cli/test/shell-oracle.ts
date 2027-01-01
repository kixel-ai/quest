// What a real shell runs, for the tests that hold Quest's shell reader to it. Every program a command line can name is
// a stub that only records its call, in a directory under `.tmp/` that is the whole PATH, so nothing real can run.

import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { type AddressInfo, createServer, type Socket } from "node:net";
import { dirname, join, resolve } from "node:path";
import type { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import type { ShellSyntax } from "@kixel-ai/quest-core/command";
import { REFERENCE_LINE } from "@kixel-ai/quest-core/init";
import { programName } from "@kixel-ai/quest-core/wrappers";
import { which } from "../src/sys/program";
import { initRepository, onTestEnd } from "./fixture";

/** One program a shell started: what it was handed once the shell had read the line. */
export interface Invocation {
	program: string;
	args: string[];
	cwd: string;
	/** Whether its environment attests that the user asked. */
	asked: boolean;
}

/** A sandbox whose PATH holds only stubs, and a repository using Quest beside one that does not. */
export interface Oracle {
	/** A checkout that uses Quest, on `feature`. */
	quest: string;
	/** A checkout that does not. */
	outside: string;
	/** Every stubbed program `line` starts, run by the real shell from `cwd`, in order. */
	run(line: string, cwd: string): Promise<Invocation[]>;
}

const STUBS =
	`git gh quest bun cargo mbx mise xvfb-run time pkill killall stress stress-ng npm apt apt-get dnf brew nix pip sudo direnv sleep Start-Sleep`.split(
		" ",
	);
/**
 * The names the grammar's lines look up that no sandbox should have: a function whose definition `||` skipped, a line's
 * stray refspec, and the keywords PowerShell takes for programs after `&&` or inside parentheses.
 */
const UNDEFINED = new Set(["f", "HEAD", "if", "try", "foreach", "function"]);
/** The harmless system programs that commands here run stubs through. */
const SYSTEM = ["cat", "env", "nice", "nohup", "timeout", "true", "xargs"];

/** Records a call as NUL-separated fields; the wrappers then run the command they wrap, itself found on PATH. */
const POSIX_STUB = (bash: string, trace: string) => `#!${bash}
printf '%s\\0' "\${0##*/}" "$PWD" "\${QUEST_USER_ASKED-}" "$#" "$@" >>'${trace}'
case \${0##*/} in
time) [ "$1" = -p ] && shift ;;
mise) [ "$1" = exec ] || exit 0; shift ;;
mbx)
 if [ "$1" = exec ]; then shift; else exec cargo "$@"; fi ;;
xvfb-run)
 [ "$1" = -a ] && shift
 [ "$1" = -s ] && shift 2 ;;
sudo) [ "$1" = -u ] && shift 2 ;;
direnv) [ "$1" = exec ] || exit 0; shift 2 ;;
quest)
	[ "$1" = --root ] && shift 2
	if [ "$1" = gate ]; then
		shift
		[ "$1" = --tail ] && shift 2
	else
		exit 0
	fi ;;
bun)
	while [ "$1" = --silent ] || [ "$1" = --no-install ] || [ "$1" = --bun ] ; do shift; done
	[ "$1" = run ] || exit 0
	shift ;;
*) exit 0 ;;
esac
[ "$1" = -- ] && shift
exec "$@"
`;

/** The same record from a native Windows program, since a batch file would read its arguments again; `true` keeps none. */
const WINDOWS_STUB = `using System; using System.IO; using System.Text;
class Stub { static void Main(string[] args) {
	string self = System.Reflection.Assembly.GetExecutingAssembly().Location;
	if (Path.GetFileNameWithoutExtension(self) == "true") return;
	var text = new StringBuilder();
	foreach (var field in new[] { Path.GetFileNameWithoutExtension(self), Environment.CurrentDirectory,
		Environment.GetEnvironmentVariable("QUEST_USER_ASKED") ?? "", args.Length.ToString() })
		text.Append(field).Append('\\0');
	foreach (var arg in args) text.Append(arg).Append('\\0');
	File.AppendAllText(Path.Combine(Path.GetDirectoryName(self), "..", "trace"), text.ToString());
} }`;

/**
 * Runs each base64 line from a loopback socket, its input being a nested shell's to read, as a script, as `pwsh -Command`
 * would, without paying for a start each time. No `try` may hold the line, since inside one a statement that fails
 * ends the line instead of going on to the next. Replies with the programs PowerShell could not find.
 */
const POWERSHELL_SERVER = `$stream = [Net.Sockets.TcpClient]::new('127.0.0.1', [int]$args[0]).GetStream()
$requests = [IO.StreamReader]::new($stream)
while ($null -ne ($line = $requests.ReadLine())) {
	$cwd, $text = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($line)) -split "\\0", 2
	while ((Get-Location -Stack).Count) { Pop-Location }
	Set-Location -LiteralPath $cwd
	$env:QUEST_USER_ASKED = $null
	$Error.Clear()
	$script = $null
	try { $script = [scriptblock]::Create($text) } catch {}
	if ($script) { & $script *> $null }
	$missing = @($Error | Where-Object FullyQualifiedErrorId -eq CommandNotFoundException | ForEach-Object TargetObject)
	$stream.Write([Text.Encoding]::UTF8.GetBytes(($missing -join "\`0") + "\`n"))
}`;

/** The shell that reads `syntax` here, or null when this host has none. Windows' own \`bash.exe\` can start WSL. */
export function oracleShell(syntax: ShellSyntax): string | null {
	if (syntax === "posix") return process.platform === "win32" ? null : (which("bash", process.env) ?? null);
	const shell = which("pwsh", process.env);
	if (!shell && process.platform === "win32") throw new Error("pwsh is required on Windows");
	return shell ?? null;
}

function parseTrace(text: string): Invocation[] {
	const fields = text.split("\0");
	const calls: Invocation[] = [];
	for (let i = 0; i + 4 < fields.length; ) {
		const [program, cwd, asked, count] = fields.slice(i, i + 4) as [string, string, string, string];
		i += 4 + Number(count);
		calls.push({ program: programName(program), cwd, asked: asked === "1", args: fields.slice(i - Number(count), i) });
	}
	return calls;
}

/** Set up the sandbox for `shell`, removed when the test ends. */
export async function startOracle(syntax: ShellSyntax, shell: string): Promise<Oracle> {
	const parent = resolve(dirname(fileURLToPath(import.meta.url)), "../../../.tmp");
	mkdirSync(parent, { recursive: true });
	const root = realpathSync.native(mkdtempSync(join(parent, "shell-oracle-")));
	const bin = join(root, "bin");
	const trace = join(root, "trace");
	mkdirSync(bin);
	const windows = process.platform === "win32";
	if (windows) {
		const source = join(root, "stub.cs");
		writeFileSync(source, WINDOWS_STUB);
		const compiler = join(process.env.SystemRoot!, "Microsoft.NET/Framework64/v4.0.30319/csc.exe");
		execFileSync(compiler, ["/nologo", `/out:${join(root, "stub.exe")}`, source]);
		for (const name of [...STUBS, "true"]) copyFileSync(join(root, "stub.exe"), join(bin, `${name}.exe`));
		// The real `cmd`, which lines hand scripts to; System32 holds too much else to put on PATH.
		copyFileSync(join(process.env.SystemRoot!, "System32/cmd.exe"), join(bin, "cmd.exe"));
	} else {
		const bash = which("bash", process.env)!;
		for (const name of STUBS) {
			writeFileSync(join(bin, name), POSIX_STUB(bash, trace));
			chmodSync(join(bin, name), 0o755);
		}
		for (const name of ["bash", "sh"]) symlinkSync(bash, join(bin, name));
		for (const name of SYSTEM) symlinkSync(which(name, process.env)!, join(bin, name));
	}
	if (syntax === "powershell" && !windows) symlinkSync(shell, join(bin, "pwsh"));

	const [quest, outside] = ["quest", "outside"].map((name) => {
		mkdirSync(join(root, name));
		const dir = initRepository(join(root, name));
		execFileSync("git", ["-C", dir, "symbolic-ref", "HEAD", "refs/heads/feature"]);
		execFileSync("git", ["-C", dir, "remote", "add", "origin", "https://example.com/a.git"]);
		mkdirSync(join(dir, "sub"));
		return dir;
	}) as [string, string];
	writeFileSync(join(quest, "AGENTS.md"), `${REFERENCE_LINE}\n`);

	const env = {
		PATH: bin,
		HOME: root,
		USERPROFILE: root,
		LC_ALL: "C.UTF-8",
		SystemRoot: process.env.SystemRoot,
		PATHEXT: process.env.PATHEXT,
		POWERSHELL_TELEMETRY_OPTOUT: "1",
		POWERSHELL_UPDATECHECK: "Off",
	};
	const start = (args: string[], cwd: string): Promise<void> => {
		// Every process the shell starts inherits the last pipe, so its end waits for background jobs too.
		const child = spawn(shell, args, { cwd, env, stdio: ["ignore", "ignore", "ignore", "pipe"] });
		const jobs = once((child.stdio[3] as Readable).resume(), "close");
		return Promise.all([once(child, "exit"), jobs]).then(() => {});
	};
	let run: (line: string, cwd: string) => Promise<void>;
	let stop = async () => {};
	if (syntax === "posix")
		// Quest reads a CRLF script as its LF twin, while Bash off Windows keeps the carriage return as text.
		run = (line, cwd) => start(["--noprofile", "--norc", "-c", line.replaceAll("\r\n", "\n")], cwd);
	else {
		const script = join(root, "server.ps1");
		writeFileSync(script, POWERSHELL_SERVER);
		const server = createServer().listen(0, "127.0.0.1");
		await once(server, "listening");
		const connected = once(server, "connection") as Promise<[Socket]>;
		const { port } = server.address() as AddressInfo;
		const closed = start(["-NoProfile", "-NonInteractive", "-File", script, String(port)], root);
		const ended = closed.then(() => {
			throw new Error("PowerShell stopped");
		});
		ended.catch(() => {});
		const [socket] = await Promise.race([connected, ended]);
		run = async (line, cwd) => {
			const reply = once(socket, "data") as Promise<[Buffer]>;
			socket.write(`${Buffer.from(`${cwd}\0${line}`).toString("base64")}\n`);
			const [names] = await Promise.race([reply, ended]);
			// A program the sandbox lacks runs nothing, which would pass for a line that calls nothing.
			const missing = names
				.toString()
				.trim()
				.split("\0")
				.filter((name) => name && !UNDEFINED.has(name));
			if (missing.length) throw new Error(`the sandbox has no ${missing.join(", ")}, run by ${JSON.stringify(line)}`);
		};
		stop = async () => {
			socket.end();
			server.close();
			await closed;
		};
	}
	onTestEnd(async () => {
		await stop();
		rmSync(root, { recursive: true, force: true, maxRetries: 8 });
	});
	return {
		quest,
		outside,
		run: async (line, cwd) => {
			rmSync(trace, { force: true });
			await run(line, cwd);
			return existsSync(trace) ? parseTrace(readFileSync(trace, "utf8")) : [];
		},
	};
}

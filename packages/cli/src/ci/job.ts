// Windows process ownership for the gate. Node offers no Job Object API and libuv's own job lets
// grandchildren break away silently, so a small Bun program joins a job of its own before it starts
// the command: everything the command starts is created inside that job and cannot break away.

/**
 * Runs as `<Bun> --no-env-file -e STUB`, with `BUN_BE_BUN=1` so a compiled Quest runs it as Bun
 * would, but without loading the working directory's `.env` files into the command. The command
 * and the caller's `BUN_BE_BUN` arrive as JSON in `QUEST_GATE_JOB`, since Bun's `process.argv` for
 * `-e` differs between platforms; the stub restores the caller's environment before the command
 * starts.
 *
 * On Windows it creates a job that kills every process left in it once its last handle closes, and
 * joins it. Only the stub holds that handle, so the job ends with the stub: when the command exits,
 * when the gate terminates the stub, or when the gate dies and libuv's own kill-on-close job ends
 * the stub. Once in a job that forbids breakaway, a process stays in it, and so does everything it
 * starts, including detached processes and those that break away from libuv's nested job.
 *
 * A measuring stub reports what the job used over IPC as it exits. A message from the gate asks it to
 * stop: it reports and exits at once, ending the job, since a terminated stub could report nothing.
 *
 * The stub waits out console signals, which reach the command directly, so the command's own
 * handling runs. It exits with the command's status, or 127 when the command cannot start, as a
 * shell would, and 128 plus the signal's number for a command a signal stopped. If job setup fails
 * it exits before starting the command.
 *
 * Joined onto one line of single-quoted strings, so it stays one plain command-line argument.
 */
export const STUB = [
	"const { spawn } = require('node:child_process');",
	"const { keep: original, measure, command: [file, ...args] } = JSON.parse(process.env.QUEST_GATE_JOB);",
	"delete process.env.QUEST_GATE_JOB;",
	"if (original === null) delete process.env.BUN_BE_BUN; else process.env.BUN_BE_BUN = original;",
	"let sample;",
	"if (process.platform === 'win32') {",
	"  const os = require('node:os');",
	"  os.setPriority(os.constants.priority.PRIORITY_BELOW_NORMAL);",
	"  try {",
	"    const { dlopen, FFIType, ptr } = require('bun:ffi');",
	"    const handle = FFIType.u64;",
	"    const { symbols: kernel } = dlopen('kernel32.dll', {",
	"      CreateJobObjectW: { args: [FFIType.ptr, FFIType.ptr], returns: handle },",
	"      SetInformationJobObject: { args: [handle, FFIType.i32, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },",
	"      ...(measure && { QueryInformationJobObject: { args: [handle, FFIType.i32, FFIType.ptr, FFIType.u32, FFIType.ptr], returns: FFIType.i32 } }),",
	"      AssignProcessToJobObject: { args: [handle, handle], returns: FFIType.i32 },",
	"      GetCurrentProcess: { args: [], returns: handle },",
	"      GetLastError: { args: [], returns: FFIType.u32 },",
	"    });",
	// JOBOBJECT_EXTENDED_LIMIT_INFORMATION is 144 bytes on 64-bit Windows; its LimitFlags sit at
	// offset 16. Class 9 is JobObjectExtendedLimitInformation, and 0x2000 is
	// JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE. No breakaway flag is set, so none is allowed.
	"    const limits = new BigUint64Array(18);",
	"    new DataView(limits.buffer).setUint32(16, 0x2000, true);",
	"    const job = kernel.CreateJobObjectW(null, null);",
	"    if (!job || !kernel.SetInformationJobObject(job, 9, ptr(limits), 144) || !kernel.AssignProcessToJobObject(job, kernel.GetCurrentProcess()))",
	"      throw new Error('Windows error ' + kernel.GetLastError());",
	// Class 1 reports CPU in 100 ns ticks. Class 9's last field is the peak of the whole job, including this stub.
	"    if (measure) sample = () => {",
	"      const metrics = {};",
	"      const accounting = new BigUint64Array(6);",
	"      if (kernel.QueryInformationJobObject(job, 1, ptr(accounting), 48, null)) {",
	"        metrics.cpuUserMs = Number(accounting[0]) / 10000;",
	"        metrics.cpuSystemMs = Number(accounting[1]) / 10000;",
	"        metrics.cpuMs = metrics.cpuUserMs + metrics.cpuSystemMs;",
	"      }",
	"      if (kernel.QueryInformationJobObject(job, 9, ptr(limits), 144, null))",
	"        metrics.peakMemBytes = Number(limits[17]);",
	"      return metrics;",
	"    };",
	"  } catch (error) {",
	"    process.stderr.write('quest gate: cannot own descendants of the command: ' + error.message + String.fromCharCode(10));",
	"    process.exit(1);",
	"  }",
	"}",
	"for (const name of ['SIGINT', 'SIGBREAK', 'SIGHUP']) process.on(name, () => {});",
	"if (sample && process.send) process.on('message', () => process.send(sample(), () => process.exit(143)));",
	"const child = spawn(file, args, { stdio: 'inherit' });",
	"child.once('error', (error) => {",
	"  process.stderr.write('quest gate: ' + error.message + String.fromCharCode(10));",
	"  process.exit(127);",
	"});",
	"child.once('exit', (code, signal) => {",
	"  const status = code ?? 128 + require('node:os').constants.signals[signal];",
	"  if (sample && process.send) process.send(sample(), () => process.exit(status));",
	"  else process.exit(status);",
	"});",
]
	.map((line) => line.trim())
	.join(" ");

// An opted-in nested Linux gate uses the same stub protocol to recover peak RSS without a memory controller.
// `Bun.spawn` without `env` passes the environment Bun started with, not `process.env`, so the restore passes it.
const PEAK_STUB = [
	"const { keep, command } = JSON.parse(process.env.QUEST_GATE_JOB);",
	"delete process.env.QUEST_GATE_JOB;",
	"if (keep === null) delete process.env.BUN_BE_BUN; else process.env.BUN_BE_BUN = keep;",
	"for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(name, () => {});",
	"let child;",
	"try { child = Bun.spawn(command, { env: process.env, stdio: ['inherit', 'inherit', 'inherit'] }); }",
	"catch (error) {",
	"process.stderr.write('quest gate: ' + error.message + String.fromCharCode(10));",
	"process.exit(127);",
	"}",
	"child.exited.then((status) => {",
	"const peak = child.resourceUsage()?.maxRSS;",
	"if (peak !== undefined) require('node:fs').writeSync(3, peak + String.fromCharCode(10));",
	"process.exit(status);",
	"});",
].join(" ");

/** The stub's command line and environment for running `command` with `env` in a job of its own. */
export function stubbed(
	command: string[],
	env: NodeJS.ProcessEnv,
	measure = false,
	stub = STUB,
): [string[], NodeJS.ProcessEnv] {
	return [
		[process.execPath, "--no-env-file", "-e", stub],
		{ ...env, BUN_BE_BUN: "1", QUEST_GATE_JOB: JSON.stringify({ keep: env.BUN_BE_BUN ?? null, command, measure }) },
	];
}

/** Run a command and report Bun's peak RSS on descriptor 3. */
export const withPeak = (command: string[], env: NodeJS.ProcessEnv) => stubbed(command, env, false, PEAK_STUB);

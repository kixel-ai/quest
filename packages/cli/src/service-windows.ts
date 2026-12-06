// Task Scheduler owns the PowerShell action. A Windows job lets the action own the sender and its children.
import { spawnSync } from "node:child_process";
import { encodedPowerShell } from "./program";

const OWN_PROCESS_TREE = String.raw`
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;

public static class QuestSenderJob {
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern IntPtr CreateJobObjectW(IntPtr attributes, IntPtr name);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetInformationJobObject(IntPtr job, int kind, IntPtr info, uint length);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll")]
    static extern IntPtr GetCurrentProcess();

    public static void Own() {
        IntPtr job = CreateJobObjectW(IntPtr.Zero, IntPtr.Zero);
        if (job == IntPtr.Zero) throw new Win32Exception();
        // 64-bit JOBOBJECT_EXTENDED_LIMIT_INFORMATION: kill on last handle close, with no breakaway.
        IntPtr info = Marshal.AllocHGlobal(144);
        try {
            Marshal.Copy(new byte[144], 0, info, 144);
            Marshal.WriteInt32(info, 16, 0x2000);
            if (!SetInformationJobObject(job, 9, info, 144) ||
                !AssignProcessToJobObject(job, GetCurrentProcess())) throw new Win32Exception();
        } finally {
            Marshal.FreeHGlobal(info);
        }
        // Only this process holds the handle. Windows closes it even when Task Scheduler ends the action.
    }
}
'@
[QuestSenderJob]::Own()
`;

/** The logon task template. The scheduler sets its account and URI when it registers the task. */
export function windowsTask(
	env: NodeJS.ProcessEnv,
	config: { quest: string; log: string; vars: Record<string, string> },
): string {
	// One quoted string transports JSON; the encoded arguments leave no %variables% for the scheduler to expand.
	const json = JSON.stringify(config).replace(
		/['\u2018\u2019\u201a\u201b]/g,
		(quote) => quote + quote,
	);
	// Task Scheduler can leave an action stopped after a nonzero exit. Repetition starts it again while IgnoreNew
	// leaves a healthy sender alone. Registration starts that cadence even before the next logon.
	const repetition = "<Repetition><Interval>PT1M</Interval></Repetition>";
	const [shell, ...args] = encodedPowerShell(
		env,
		`$ErrorActionPreference = 'Stop'
$config = ConvertFrom-Json '${json}'
function logLine($line) {
    # A pipeline-wide Out-File lock can survive the scheduler's stop into the replacement action.
    [IO.File]::AppendAllText($config.log, [string]$line + [Environment]::NewLine)
}
try {
${OWN_PROCESS_TREE}
    foreach ($var in $config.vars.PSObject.Properties) {
        [Environment]::SetEnvironmentVariable($var.Name, $var.Value)
    }
    # A native command's stderr is output, even when it prints a warning.
    $ErrorActionPreference = 'Continue'
    & $config.quest records sender 2>&1 | ForEach-Object { logLine $_ }
    if ($LASTEXITCODE) { exit $LASTEXITCODE }
} catch {
    logLine $_
}
# Even a clean sender exit is unexpected.
exit 1
`,
	);
	return `<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
<RegistrationInfo><URI>unused</URI><Description>Send agent session records (quest records sender)</Description></RegistrationInfo>
<Triggers>
<RegistrationTrigger>${repetition}</RegistrationTrigger>
<LogonTrigger>${repetition}<UserId>unused</UserId></LogonTrigger>
</Triggers>
<Principals><Principal id="Sender"><UserId>unused</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
<Settings>
<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
<DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries><StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
</Settings>
<Actions Context="Sender"><Exec><Command>${xml(shell)}</Command><Arguments>-WindowStyle Hidden ${args.join(" ")}</Arguments></Exec></Actions>
</Task>`;
}

/** Escape an XML text value in a Windows task or launchd plist. */
export const xml = (text: string) =>
	text
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;");

/** Compare and update one Task Scheduler registration. */
export const RECONCILE_TASK = String.raw`
function comparable($definition, $identity) {
    # Task Scheduler rewrites SIDs as account names (and vice versa) on registration.
    $doc = [xml]$definition.XmlText
    $sid = $identity.User.Value
    $trigger = $doc.Task.Triggers.LogonTrigger
    if ($trigger -is [Xml.XmlElement] -and $trigger.UserId -in @($sid, $identity.Name)) { $trigger.UserId = $sid }
    $principal = $doc.Task.Principals.Principal
    if ($principal -is [Xml.XmlElement] -and $principal.UserId -in @($sid, $identity.Name)) { $principal.UserId = $sid }
    return $doc.DocumentElement.OuterXml
}

function reconcile($folder, $name, $task, $definition, $identity) {
    if ($null -eq $definition) {
        if ($null -eq $task) { return 'absent' }
        $task.Enabled = $false
        $task.Stop(0)
        $folder.DeleteTask($name, 0)
        return 'removed'
    }
    if ($null -ne $task -and (comparable $task.Definition $identity) -ceq (comparable $definition $identity)) {
        if ($task.State -in 2, 4) { return 'current' } # Queued or running.
    } else {
        if ($null -ne $task) {
            $task.Enabled = $false
            $task.Stop(0)
        }
        # TASK_CREATE_OR_UPDATE (6), TASK_LOGON_INTERACTIVE_TOKEN (3).
        $task = $folder.RegisterTaskDefinition($name, $definition, 6, $identity.User.Value, $null, 3, $null)
    }
    $task.Run($null) | Out-Null
    return 'started'
}
`;

// A per-user mutex covers install and uninstall, including from different logon sessions.
const MANAGE_TASK =
	RECONCILE_TASK +
	String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
trap { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
$config = ConvertFrom-Json ([Console]::In.ReadToEnd())
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$sid = $identity.User.Value
$name = "Quest Records $sid"
$lock = [Threading.Mutex]::new($false, "Global\Quest Records $sid")
$held = $false
try {
    try {
        $held = $lock.WaitOne(0)
    } catch [Threading.AbandonedMutexException] {
        # The previous installer exited; the mutex is now ours and we can reconcile its changes.
        $held = $true
    }
    if (!$held) { throw 'Another quest records install or uninstall is in progress' }
    $scheduler = New-Object -ComObject Schedule.Service
    $scheduler.Connect()
    $folder = $scheduler.GetFolder('\')
    $task = $null
    try { $task = $folder.GetTask($name) }
    catch { if ($_.Exception.GetBaseException().HResult -ne 0x80070002) { throw } }
    $definition = $null
    if ($null -ne $config.definition) {
        $doc = [xml]$config.definition
        $doc.Task.RegistrationInfo.URI = "\$name"
        $doc.Task.Triggers.LogonTrigger.UserId = $identity.Name
        $doc.Task.Principals.Principal.UserId = $sid
        $definition = $scheduler.NewTask(0)
        $definition.XmlText = $doc.OuterXml
    }
    [Console]::WriteLine((reconcile $folder $name $task $definition $identity))
    [Console]::WriteLine("\$name")
} finally {
    if ($held) { $lock.ReleaseMutex() }
    $lock.Dispose()
}
`;

/** Install or remove the current account's record sender task. */
export function manageTask(
	env: NodeJS.ProcessEnv,
	definition: string | null,
): { path: string; state: "absent" | "removed" | "current" | "started" } {
	const [shell, ...args] = encodedPowerShell(env, MANAGE_TASK);
	const { status, signal, error, stdout, stderr } = spawnSync(shell, args, {
		encoding: "utf8",
		input: JSON.stringify({ definition }),
		windowsHide: true,
	});
	if (error) throw error;
	if (status !== 0)
		throw new Error(
			`Task Scheduler: ${stderr.trim() || signal || `exit ${status}`}`,
		);
	const [state, path] = stdout.trim().split(/\r?\n/);
	if (
		!path ||
		(state !== "absent" &&
			state !== "removed" &&
			state !== "current" &&
			state !== "started")
	)
		throw new Error(`unexpected Task Scheduler response: ${stdout.trim()}`);
	return { path, state };
}

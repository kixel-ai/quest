import { expect, test } from "bun:test";
import { isCommandName, type ShellSyntax, simpleCommands } from "@kixel-ai/quest-core/command";
import { shellScript, unwrap } from "@kixel-ai/quest-core/wrappers";

// Each program the hooks see a script run; what they misread as one could deny or miss a call.
test.each([
	["cd src && cargo test -p foo 2>&1 | tail -20", ["cd", "cargo", "tail"]],
	['git commit -m "fix; rm stuff && more"', ["git"]],
	["echo x > /tmp/x; cat < /tmp/x", ["echo", "cat"]],
	["cat > x <<'EOF'\nbody; rm -rf /\nEOF\njust check", ["cat", "just"]],
	["cat <<'EOF'\n  EOF\nbody\nEOF\nls", ["cat", "ls"]],
	["cat <<-EOF\n\tbody\n\tEOF\nls", ["cat", "ls"]],
	["printf %s `date` x; ls", ["date", "printf", "ls"]],
	['echo "a $(git log --format="%H (x)") b"', ["git", "echo"]],
	["printf '%s' $(cat <<'EOF'\n)\nbody\nEOF\n)", ["cat", "printf"]],
	['echo "$(cat <<< hi\n)" "hello; git push"', ["cat", "echo"]],
	["# just a comment", []],
])("%j runs %j", (script, programs) => {
	expect(simpleCommands(script).map(({ argv }) => argv[0]!)).toEqual(programs);
});

test.each([
	["2>&- git push --force origin a:a", [["git", "push", "--force", "origin", "a:a"]]],
	[">&- gh pr merge 1", [["gh", "pr", "merge", "1"]]],
	["<&- pkill bun", [["pkill", "bun"]]],
	["cat <-file", [["cat"]]],
])("close-fd redirection keeps the following command: %s", (script, commands) => {
	expect(simpleCommands(script).map(({ argv }) => argv)).toEqual(commands);
});

test("shell wrappers keep their script after shell options", () => {
	expect(shellScript(["bash", "+e", "-c", "git push"])).toBe("git push");
	expect(shellScript(["bash", "-c", "-e", "git push"])).toBe("git push");
	expect(shellScript(["sh", "-c", "--", "git push"])).toBe("git push");
	expect(shellScript(["pwsh", "-com", "git push"])).toBe("git push");
	expect(shellScript(["pwsh", "-c:git push"])).toBe("git push");
	expect(shellScript(["bash", "-c", "-", "git push"])).toBe("git push");
	expect(shellScript(["cmd", '/c"git push"'])).toBe("git push");
	expect(shellScript(["cmd", "/d/s/k", "git push", "--force"])).toBe("git push --force");
	expect(shellScript(["cmd", "/c", '"C:\\a b\\git.exe" push "a b"'])).toBe('"C:\\a b\\git.exe" push "a b"');
	expect(shellScript(["cmd", "/c", "C:\\a b\\git", "push"])).toBe('"C:\\a b\\git" push');
	expect(shellScript(["cmd", "/c", "git", "commit", "-m", "a & b", ""])).toBe('git commit -m "a & b" ""');
	expect(unwrap(["env", "-S", "QUEST_USER_ASKED=1 bash -c 'git push'"]).argv).toEqual(["bash", "-c", "git push"]);
	expect(unwrap(["env", "-vS", "git push"]).argv).toEqual(["git", "push"]);
	expect(unwrap(["env", "-iSgit push"]).argv).toEqual(["git", "push"]);
	expect(unwrap(["bun", "--silent", "run", "quest", "pr", "land"]).argv).toEqual(["quest", "pr", "land"]);
	expect(unwrap(["env", "-C", "/tmp", "git", "clone", "url", "."])).toEqual({
		argv: ["git", "clone", "url", "."],
		dirs: ["/tmp"],
	});
	expect(unwrap(["env", "--chdir=/tmp", "-S", "git clone url ."])).toEqual({
		argv: ["git", "clone", "url", "."],
		dirs: ["/tmp"],
	});
	expect(unwrap(["env", "-C", "/tmp", "-S", "-C /var git clone url ."])).toEqual({
		argv: ["git", "clone", "url", "."],
		dirs: ["/var"],
	});
	expect(unwrap(["sudo", "-D", "/tmp", "git", "clone", "url", "."])).toEqual({
		argv: ["git", "clone", "url", "."],
		dirs: ["/tmp"],
	});
	expect(unwrap(["sudo", "-C", "3", "git", "status"])).toEqual({
		argv: ["git", "status"],
		dirs: [],
	});
	expect(unwrap(["bun", "-C", "/repo", "run", "--silent", "quest", "check"])).toEqual({
		argv: ["quest", "check"],
		dirs: ["/repo"],
	});
	expect(unwrap(["bun", "run", "--cwd=/repo", "quest", "check"])).toEqual({
		argv: ["quest", "check"],
		dirs: ["/repo"],
	});
	expect(unwrap(["bun", "--cwd", "/repo", "quest", "check"])).toEqual({
		argv: ["quest", "check"],
		dirs: ["/repo"],
	});
	expect(unwrap(["bun", "-C", "/repo", "quest", "pr", "land", "1", "--pick"])).toEqual({
		argv: ["quest", "pr", "land", "1", "--pick"],
		dirs: ["/repo"],
	});
	expect(unwrap(["bun", "--cwd", "/repo", "test"])).toEqual({
		argv: ["bun", "--cwd", "/repo", "test"],
		dirs: [],
	});
});

// Each form ran its script on Windows 11, in PowerShell 7 or Windows PowerShell 5.1.
test.each<[argv: string[], script: string | undefined]>([
	[["pwsh", "-co", "git push"], "git push"],
	[["pwsh", "-CWA", "git push"], "git push"],
	[["pwsh", "-CommandWithArgs", "git push"], "git push"],
	[["pwsh", "/c", "git", "push"], "git push"],
	[["pwsh", "-i", "-c", "git push"], "git push"],
	[["powershell", "-exec", "bypass", "-c", "git push"], "git push"],
	[["powershell.exe", "-NoP", "-ep", "bypass", "-w", "hidden", "-Command", "git push"], "git push"],
	[["powershell", "-i", "text", "-of", "text", "-c", "git push"], "git push"],
	[["powershell", "git", "push"], "git push"],
	[["pwsh", "git", "push"], undefined],
	[["pwsh", "-ex", "bypass", "-f", "a.ps1", "-c", "x"], undefined],
])("PowerShell's abbreviated options keep their script: %j", (argv, script) => {
	expect(shellScript(argv)).toBe(script);
});

// What GNU env 9.12 ran for each string.
test.each<[string: string, argv: string[]]>([
	[`x 'a b' "c d" 'don\\'t \\\\ $(x) "q"' "e \\"f\\" \\$(x)"`, ["x", "a b", "c d", `don't \\ $(x) "q"`, 'e "f" $(x)']],
	["x a;b && c # d", ["x", "a;b", "&&", "c"]],
	["x a#b \\#c '' '\\a'", ["x", "a#b", "#c", "", "\\a"]],
	["-i A=1 x", ["x"]],
	// It refuses these, so they run nothing.
	["x $'a'", []],
	["x \\a", []],
	["x 'a", []],
])("env -S splits %j", (string, argv) => {
	const { argv: read } = unwrap(["env", "-S", string]);
	expect(read[0] === "env" ? [] : read).toEqual(argv);
});

// What `cmd /c` ran for each script on Windows 11, by stub programs that record their arguments.
test.each<[script: string, commands: string[][]]>([
	[
		"git commit -m don't & git push",
		[
			["git", "commit", "-m", "don't"],
			["git", "push"],
		],
	],
	[
		"git log # a&&git push||@git x|(git y)",
		[
			["git", "log", "#", "a"],
			["git", "push"],
			["git", "x"],
			["git", "y"],
		],
	],
	['git log; git push "`$(git x)`"', [["git", "log;", "git", "push", "`$(git x)`"]]],
	['g^it "pu"sh ^"a b^" "a & b"', [["git", "push", "a b", "a & b"]]],
	["git log ^& git push", [["git", "log", "&", "git", "push"]]],
	[
		'git log "a\\" & git push"',
		[
			["git", "log", 'a" '],
			["git", "push"],
		],
	],
	['git push "" a""b "a""b c" a\\b "a\\\\" c', [["git", "push", "", "ab", 'a"b c', "a\\b", "a\\", "c"]]],
	["git log>out x 2>&1 x3>out y 3^>z", [["git", "log", "x", "x3", "y", "3>z"]]],
	[",;=>out git push\ngit x", [["git", "push"]]],
])("cmd runs %j", (script, commands) => {
	expect(simpleCommands(script, "cmd").map(({ argv }) => argv)).toEqual(commands);
});

/** Each command `script` runs, its words beside the script up to where they end. */
const read = (script: string, syntax?: ShellSyntax) =>
	simpleCommands(script, syntax).map(({ argv, end }) => [argv, script.slice(0, end)]);

// Each found by shell-differential.test.ts, against what Bash and PowerShell hand a program.
test.each<[script: string, commands: string[][], syntax: ShellSyntax]>([
	['$"git" push', [["git", "push"]], "posix"],
	["$'\\x67it' $'\\162ebase' $'\\u006dain' $'a\\tb\\0c'", [["git", "rebase", "main", "a\tb"]], "posix"],
	["git a\\", [["git", "a\\"]], "posix"],
	[
		"echo `echo \\`git push\\``",
		[
			["git", "push"],
			["echo", "\0"],
			["echo", "\0"],
		],
		"posix",
	],
	[
		'echo "`git commit -m \\"a b\\"`"',
		[
			["git", "commit", "-m", "a b"],
			["echo", "\0"],
		],
		"posix",
	],
	['echo "$(echo `$(git push)`)"', [["git", "push"], ["\0"], ["echo", "\0"], ["echo", "\0"]], "posix"],
	// A PowerShell string takes a level of quoting off a substitution inside it, and ends it at any parenthesis.
	[
		'echo "$(git log `"a `"; git push `"b`")"',
		[
			["git", "log", "a "],
			["git", "push", "b"],
			["echo", "\0"],
		],
		"powershell",
	],
	[
		'echo "$(git log ""a; b"") (c)"',
		[
			["git", "log", "a; b"],
			["echo", "\0 (c)"],
		],
		"powershell",
	],
	[
		'echo @"\n$(git log "a `"; b")\n"@',
		[
			["git", "log", 'a "; b'],
			["echo", "\0"],
		],
		"powershell",
	],
	["cat <<EOF\n$(git push) `ls` \\$(no) $((1 + 1))\nEOF\nls", [["cat"], ["git", "push"], ["ls"], ["ls"]], "posix"],
	["cat <<'EOF'\n$(git push)\nEOF", [["cat"]], "posix"],
	["cat <<EOF\n\\$(git push) \\`git push\\`\nEOF", [["cat"]], "posix"],
	["echo $((\n1 << 2\n))\nls", [["echo", "\0"], ["ls"]], "posix"],
	["cat $(echo $((1 << 2))\n) && ls", [["echo", "\0"], ["cat", "\0"], ["ls"]], "posix"],
	[
		"echo $(case a in a) case b in b) ls;; esac;; esac) x",
		[["case", "a", "in"], ["case", "b", "in"], ["ls"], ["esac"], ["esac"], ["echo", "\0", "x"]],
		"posix",
	],
	["cat <<\\EOF\n$(git push)\nEOF", [["cat"]], "posix"],
	['cat <<< "$(git push)"', [["git", "push"], ["cat"]], "posix"],
	['ls > "$(git push)"', [["git", "push"], ["ls"]], "posix"],
	[
		"echo $((1 + $(git push)))",
		[
			["git", "push"],
			["echo", "\0"],
		],
		"posix",
	],
	[
		'echo "$(echo "$((\n1 << 2\n))")"; git rebase main',
		[
			["echo", "\0"],
			["echo", "\0"],
			["git", "rebase", "main"],
		],
		"posix",
	],
	[
		'echo $((1 + $(cat <<EOF\n))\n"\nEOF\n))); git rebase main',
		[["cat"], ["echo", "\0"], ["git", "rebase", "main"]],
		"posix",
	],
	["echo $((git push); ls)", [["git", "push"], ["ls"], ["echo", "\0"]], "posix"],
	[
		"echo $(case x in x) git push;; esac) a",
		[["case", "x", "in"], ["git", "push"], ["esac"], ["echo", "\0", "a"]],
		"posix",
	],
	["& ‘git’ “push” 'it’’s'", [["git", "push", "it’s"]], "powershell"],
	['& "`u{67}it" push', [["git", "push"]], "powershell"],
	["git 'push'--force \"a\"'b'", [["git", "push", "--force", "a", "b"]], "powershell"],
	["$x += git push", [["$x", "+=", "git", "push"]], "powershell"],
	["[string]$x = git push", [["[string]$x", "=", "git", "push"]], "powershell"],
])("%j runs %j as the shell does", (script, commands, syntax) => {
	expect(simpleCommands(script, syntax).map(({ argv }) => argv)).toEqual(commands);
});

test("a command inside backticks ends where the text as given has it", () => {
	const script = 'echo "`git commit -m \\"a b\\"`" x';
	expect(read(script)[0]).toEqual([["git", "commit", "-m", "a b"], 'echo "`git commit -m \\"a b\\"']);
});

test("backticks close at the first unescaped delimiter even around comments and parentheses", () => {
	for (const script of [
		"echo `echo inner # now`; git push --force origin a:a",
		"echo `(date)`; git push --force origin a:a",
		'echo "$(echo `date # it\'s now`)"; git push --force origin a:a',
	]) {
		const commands = simpleCommands(script).map(({ argv }) => argv);
		expect(commands.at(-1), script).toEqual(["git", "push", "--force", "origin", "a:a"]);
		expect(
			commands.some(([name]) => name === (script.includes("inner") ? "echo" : "date")),
			script,
		).toBe(true);
	}
});

test("deep nesting is read in time that does not double with each level", () => {
	expect(simpleCommands(`echo ${"$((".repeat(60)}`)).toHaveLength(60);
	const sums = `echo ${"$((1 + ".repeat(60)}1${"))".repeat(60)}`;
	expect(simpleCommands(sums)).toMatchObject([{ argv: ["echo", "\0"], end: sums.length, depth: 0 }]);
});

test("unclosed substitutions nested in arithmetic return without recursion", () => {
	for (const script of ["echo $((1 + $(cat <<EOF\n1\nEOF)))\necho after", "git push --force\necho $((1 + $(echo 2)"]) {
		expect(() => simpleCommands(script)).not.toThrow();
	}
});

test("a CRLF script reads as its LF twin, with offsets into the text as given", () => {
	for (const script of [
		"git push --no-verify\ngit rebase main\n",
		"git push \\\n  origin a:a\nls",
		'bash -c "git push \\\n origin"\nls',
		"cat <<'EOF'\ngit rebase\nEOF\nls",
		"cat <<-EOF\n\tbody\n\tEOF\nls",
		"echo $(cat <<'EOF'\n)\nEOF\n) && ls",
		"echo $(ls \\\n -l) # note\nls",
		"cat > out.txt\nls",
	]) {
		const crlf = script.replaceAll("\n", "\r\n");
		expect(read(crlf)).toEqual(read(script).map(([argv, text]) => [argv, (text as string).replaceAll("\n", "\r\n")]));
	}
	// A lone carriage return is text.
	expect(read("echo a\rb")).toEqual([[["echo", "a\rb"], "echo a\rb"]]);
});

// Each `^` ends a command. PowerShell 7's own parser reads the same words and offsets, but keeps a script block whole.
test.each<[marked: string, commands: string[][]]>([
	["cd C:\\Users\\dev\\repo^", [["cd", "C:\\Users\\dev\\repo"]]],
	["git -C 'D:\\my work\\' push^", [["git", "-C", "D:\\my work\\", "push"]]],
	['git -C "D:\\my work\\" push -f^', [["git", "-C", "D:\\my work\\", "push", "-f"]]],
	["git commit -m 'don''t' -q^", [["git", "commit", "-m", "don't", "-q"]]],
	['git commit -m "say ""hi"" `"x`"" -q^', [["git", "commit", "-m", 'say "hi" "x"', "-q"]]],
	["git push `\r\n  origin `\n  a^", [["git", "push", "origin", "a"]]],
	[
		"git status^\r\ngit pull^\r\n",
		[
			["git", "status"],
			["git", "pull"],
		],
	],
	["$out = git push^", [["$out", "=", "git", "push"]]],
	["$out=git push^", [["$out", "=", "git", "push"]]],
	[
		"$env:A='1'^; git push^",
		[
			["$env:A", "=", "1"],
			["git", "push"],
		],
	],
	["{git push^}", [["git", "push"]]],
	["& 'C:\\a b\\git.exe' push^", [["C:\\a b\\git.exe", "push"]]],
	["git commit -m @'\r\ndon't; ls\r\n'@ -q^; ls^", [["git", "commit", "-m", "don't; ls", "-q"], ["ls"]]],
	['git commit -m @"\nsay "hi" ls\n"@^\nls^', [["git", "commit", "-m", 'say "hi" ls'], ["ls"]]],
	["git push^ *> out.txt; ls^", [["git", "push"], ["ls"]]],
	['git push^ > "C:\\x y\\" ; ls^', [["git", "push"], ["ls"]]],
	["<# ls #> git push^ # ls\nls^ #x", [["git", "push"], ["ls"]]],
	[`echo \${env:TEMP}\\a^`, [["echo", `\${env:TEMP}\\a`]]],
	[
		'echo "$(git push^)" x^',
		[
			["git", "push"],
			["echo", "\0", "x"],
		],
	],
	[
		"echo $((git push^))^",
		[
			["git", "push"],
			["echo", "\0"],
		],
	],
	[
		"echo $(ls ')' @'\n)\n'@^) x^",
		[
			["ls", ")", ")"],
			["echo", "\0", "x"],
		],
	],
])("PowerShell reads %j", (marked, commands) => {
	const parts = marked.split("^");
	const ends = parts.slice(1).map((_, index) => parts.slice(0, index + 1).join("").length);
	const found = simpleCommands(parts.join(""), "powershell");
	expect(found.map(({ argv, end }) => ({ argv, end }))).toEqual(
		commands.map((argv, index) => ({ argv, end: ends[index]! })),
	);
});

test.each([
	"",
	"cargo build --release",
	"gh pr view 1",
	"-f x",
	"a\nb",
	"cargo Build",
	"x;y",
	"git password",
	"ls test",
])("%j is no command name", (name) => expect(isCommandName(name)).toBe(false));

test.each([
	"lake env",
	"lake build",
	"go env",
	"uv env",
	"nix develop ?",
	"nix shell ?",
	"nix-shell ?",
	"cd; nix develop ?; lake build",
])("%j is a command name", (name) => expect(isCommandName(name)).toBe(true));

test.each([
	"lake password",
	"lake build x",
	"ls env",
	"cd env",
	"nix develop ? x",
	"nix build ?",
	"nix develop x",
	"nix-shell x",
	"cargo ?",
	"lake ?",
])("%j is no command name", (name) => expect(isCommandName(name)).toBe(false));

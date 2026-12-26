import { expect, test } from "bun:test";
import { isCommandName, type ShellSyntax, simpleCommands } from "@kixel-ai/quest-core/command";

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

/** Each command `script` runs, its words beside the script up to where they end. */
const read = (script: string, syntax?: ShellSyntax) =>
	simpleCommands(script, syntax).map(({ argv, end }) => [argv, script.slice(0, end)]);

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

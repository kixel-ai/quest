import { expect, test } from "bun:test";
import { isCommandName, simpleCommands } from "@kixel-ai/quest-core/command";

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

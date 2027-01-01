// Command lines for the differential tests of Quest's shell reader: guarded and inert commands, written every way the
// grammar below knows, and nested in each other. A command's meaning is fixed before it is written, but no test relies
// on that: only the real shell says what a line runs.

import type { ShellSyntax } from "@kixel-ai/quest-core/command";
import * as fc from "fast-check";

type Text = fc.Arbitrary<string>;

/** Calls a rule covers, all recognized by their words alone. */
const GUARDED: string[][] = [
	["git", "rebase", "main"],
	["sleep", "5"],
	["sleep", "1"],
	["git", "-c", "a.b=c", "rebase", "main"],
	["git", "-C", "sub", "rebase", "main"],
	["git", "pull", "--rebase"],
	["git", "push", "--force", "origin", "a:a"],
	["git", "push", "--push-option", "-h", "origin", "main"],
	["git", "push", "origin", "+a:a"],
	["git", "push", "origin", "main"],
	["git", "push", "origin", "HEAD:main"],
	["git", "push", "--no-verify", "origin", "a:a"],
	["git", "push", "origin", "other"],
	["git", "clone", "https://example.com/a b.git", "/tmp/x"],
	["git", "-C", "/tmp", "clone", "https://example.com/a.git"],
	["gh", "pr", "merge", "1"],
	["gh", "pr", "edit", "1", "--body", "a b"],
	["pkill", "node"],
	["killall", "node"],
	["stress-ng", "--cpu", "4"],
	["npm", "install", "-g", "x"],
	["brew", "install", "x"],
	["quest", "pr", "land", "1", "--pick"],
	["bun", "--silent", "run", "quest", "pr", "land", "1", "--pick"],
];

/** Calls no rule covers, though most name a guarded one. */
const INERT: string[][] = [
	["git", "status"],
	["git", "commit", "-m", "git rebase main; pkill node && git push --force"],
	["git", "commit", "-m", 'don\'t $(run) `this` | "git rebase" # x'],
	["git", "log", "--grep", "git push origin main"],
	["git", "rebase", "--help"],
	["git", "push", "origin", "refs/heads/a:refs/heads/a"],
	["pkill", "--help"],
	["npm", "install", "x"],
	["gh", "pr", "view", "1"],
	["echo", "$(git rebase main)"],
	["echo", "git push && pkill node\nkillall node"],
];

const chain = (words: string[], word: (word: string, at: number) => Text, gap: Text): Text =>
	fc
		.tuple(...words.map((text, at) => fc.tuple(at === 0 ? fc.constant("") : gap, word(text, at))))
		.map((parts) => parts.flat().join(""));

/** `text` cut in two, neither half empty, so each can be quoted its own way. */
const halves = (text: string): fc.Arbitrary<[string, string]> =>
	text.length < 2
		? fc.constant([text, ""])
		: fc.integer({ min: 1, max: text.length - 1 }).map((at) => [text.slice(0, at), text.slice(at)]);

const hex = (c: string, width: number) => c.charCodeAt(0).toString(16).padStart(width, "0");

// Bash.

const single = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;
const double = (text: string) => `"${text.replace(/[\\"$`]/g, "\\$&")}"`;
const escaped = (text: string) => text.replace(/[^\w./:@+=-]/g, (c) => (c === "\n" ? "'\n'" : `\\${c}`));
const ansi = (text: string) => `$'${text.replace(/[\\']/g, "\\$&").replaceAll("\n", "\\n")}'`;
const encoded = (form: "x" | "u" | "octal") => (text: string) =>
	`$'${[...text].map((c) => (form === "x" ? `\\x${hex(c, 2)}` : form === "u" ? `\\u${hex(c, 4)}` : `\\${c.charCodeAt(0).toString(8).padStart(3, "0")}`)).join("")}'`;

const POSIX_STYLES = [
	single,
	double,
	escaped,
	ansi,
	encoded("x"),
	encoded("u"),
	encoded("octal"),
	(text: string) => `$${double(text)}`,
	(text: string) => `""${single(text)}''`,
	(text: string) => [...text].map((c) => (/\w/.test(c) ? `\\${c}` : single(c))).join(""),
	(text: string) => double(text).replace(/^"(\w)(?=\w)/, '"$1\\\n'),
];

/** One Bash word that means `text`, bare as often as not where that reads the same. */
export const posixWord = (text: string): Text => {
	const styled = fc
		.tuple(halves(text), fc.constantFrom(...POSIX_STYLES), fc.constantFrom(...POSIX_STYLES), fc.boolean())
		.map(([[a, b], one, two, whole]) => (whole || b === "" ? one(text) : one(a) + two(b)));
	return /^[\w./:@+=-]+$/.test(text) ? fc.oneof({ weight: 3, arbitrary: fc.constant(text) }, styled) : styled;
};

/** One word `env -S`, which has quoting of its own, splits out as `text`. */
const envWord = (text: string): Text => {
	const styled = fc.constantFrom(
		`'${text.replace(/['\\]/g, "\\$&")}'`,
		`"${text.replace(/["\\$]/g, "\\$&")}"`,
		`"${text
			.replace(/["\\$]/g, "\\$&")
			.replaceAll(" ", "\\_")
			.replaceAll("\n", "\\n")}"`,
	);
	return /^[\w./:@+=-]+$/.test(text) ? fc.oneof({ weight: 3, arbitrary: fc.constant(text) }, styled) : styled;
};

/** A Bash line handing `env -S` one of `calls`, perhaps after options and assignments in the string itself. */
const envLine = (calls: string[][]): Text =>
	fc
		.tuple(
			fc.constantFrom("", "", "FOO=1 ", "-u FOO ", "QUEST_USER_ASKED=1 "),
			fc.constantFrom(...calls).chain((words) => chain(words, envWord, fc.constantFrom(" ", " ", "  ", "\t", "\\_"))),
			fc.constantFrom("", "", " # git rebase main", "\\c git rebase main"),
		)
		.chain((parts) => posixWord(parts.join("")))
		.chain((script) => fc.constantFrom(`env -S ${script}`, `env -S${script}`, `env --split-string=${script}`));

const posixGap = fc.oneof(
	{ weight: 6, arbitrary: fc.constant(" ") },
	fc.constantFrom(
		"  ",
		"\t",
		" \\\n",
		" \\\n\t",
		" 2>&1 ",
		" 2>&- ",
		" >&- ",
		" <&- ",
		" >out ",
		" </dev/null ",
		" 2>/dev/null ",
	),
);

const posixCall = (words: string[]): Text =>
	fc
		.tuple(
			fc.oneof(
				{ weight: 5, arbitrary: fc.constant("") },
				fc.constantFrom(
					"FOO=1 ",
					"FOO='a b' ",
					"QUEST_USER_ASKED=1 ",
					"QUEST_USER_ASKED=0 ",
					"FOO=1 QUEST_USER_ASKED=1 ",
					">out ",
					"2>&1 ",
				),
			),
			chain(words, posixWord, posixGap),
			fc.oneof(
				{ weight: 5, arbitrary: fc.constant("") },
				fc.constantFrom(
					" >/dev/null 2>&1",
					" &>out",
					' >"$(echo out)"',
					" <<< 'git rebase'",
					" <<'EOF'\ngit rebase main\nEOF\n",
				),
			),
		)
		.map((parts) => parts.join(""));

/** `\`…\`` around `inner`, whose own backslashes, dollars, and backticks one more read must restore. */
const ticks = (inner: string) => `\`${inner.replace(/[\\`$]/g, "\\$&")}\``;

/** `text` for a quoted script: Bash off Windows keeps the carriage return of a CRLF that a quote carries inward. */
const unixBreaks = (text: string) => text.replaceAll("\r\n", "\n");

/** A clone that only its directory puts in a system temp directory. */
const CLONE_HERE = ["git", "clone", "https://example.com/a.git"];

/** A here-document ends its line, so a closing token goes on the next. */
const line = (inner: string) => (inner.includes("<<") ? `${inner}\n` : inner);

const POSIX_WRAPPERS = [
	"env ",
	"env FOO=1 ",
	"env -u FOO QUEST_USER_ASKED=1 ",
	"sudo ",
	"sudo -u root ",
	"direnv exec . ",
	"xargs ",
	"xargs -n 1 ",
	"quest gate ",
	"quest --root . gate --tail 5 -- ",
	"nohup ",
	"nice -n 5 ",
	"timeout 5 ",
	"command ",
	"time ",
	"! ",
];

const POSIX_NESTS: ((inner: string) => string)[] = [
	// Spaced, since `((` opens arithmetic, where quotes keep no substitution from running.
	(s) => ` ( ${line(s)})`,
	(s) => ` ( ${line(s)} ) # git rebase main\n`,
	(s) => `{ ${s}\n}`,
	(s) => `if true; then ${s}\nfi`,
	(s) => `if ${s}\nthen true; else true; fi`,
	(s) => `for x in 1; do ${s}\ndone`,
	(s) => `while ${s}\ndo break; done`,
	(s) => `case x in x) ${s}\n;; esac`,
	(s) => `case a in a) case x in x) ${s}\n;; esac;; z) true;; esac`,
	(s) => `time case x in x) ${s}\n;; esac`,
	(s) => `case x in x) :;; esac|${line(s)}`,
	(s) => `(case x in x) :;; esac); ${s}`,
	(s) => `echo "$(case x in (x) :;; esac)"; ${s}`,
	(s) => `echo "$(case x\nin x) ${s}\n;; esac)"`,
	(s) => `echo "$((echo \\)); ${line(s)})"`,
	(s) => `echo $((\n1 << 2\n))\n${s}`,
	(s) => `echo $((16#ff + $(${line(s)})0 << 1))`,
	(s) => `cat <<EOF\n\\$(git rebase main) \\\`git rebase main\\\`\nEOF\n${s}`,
	(s) => `f() { ${s}\n}; f`,
	(s) => `echo $(${line(s)})`,
	(s) => `echo "a $(${line(s)}) b"`,
	(s) => `echo $(echo "${ticks(line(s))}")`,
	(s) => `echo "$(echo "$(${line(s)})")"`,
	(s) => `x=$(${line(s)})`,
	(s) => `echo \${x:-$(${line(s)})}`,
	(s) => `echo $((1 + $(${line(s)})0))`,
	(s) => `echo ${ticks(line(s))}`,
	(s) => `echo ${ticks(`echo ${ticks(line(s))}`)}`,
	(s) => `echo "${ticks(line(s)).replaceAll('"', '\\"')}"`,
	(s) => `cat <(${line(s)})`,
	(s) => `cat <<EOF\n$(${line(s)})\nEOF\n`,
	(s) => `cat <<EOF\n${ticks(line(s))}\nEOF\n`,
	(s) => `cat <<< "$(${line(s)})"`,
	(s) => `true > "$(${line(s)})out"`,
	(s) => `git status # ${s.split("\n")[0]}\n${s}`,
];

/** Bash lines that nest and join `calls`, the commands at the leaves. */
export function posixLine(calls: string[][]): Text {
	const leaf = fc.constantFrom(...calls).chain(posixCall);
	const wrapped = fc
		.tuple(
			fc.constantFrom(...POSIX_WRAPPERS),
			fc.constantFrom(...calls).chain((words) => chain(words, posixWord, posixGap)),
		)
		.map((parts) => parts.join(""));
	const { statement } = fc.letrec<{ statement: string }>((tie) => ({
		statement: fc.oneof(
			{ maxDepth: 2, withCrossShrink: true },
			{ weight: 3, arbitrary: leaf },
			{ weight: 2, arbitrary: wrapped },
			envLine(calls),
			...(calls === INERT ? [] : [posixCall(CLONE_HERE).map((clone) => `(cd /tmp && ${clone}\n)`)]),
			{ weight: 3, arbitrary: fc.tuple(fc.constantFrom(...POSIX_NESTS), tie("statement")).map(([nest, s]) => nest(s)) },
			{
				weight: 2,
				arbitrary: fc
					.tuple(
						fc.constantFrom(
							"bash -c ",
							"sh -c ",
							"bash -ec ",
							"bash +e -c ",
							"bash -c -- ",
							"env bash -c ",
							"QUEST_USER_ASKED=1 bash -c ",
						),
						tie("statement").chain((s) => posixWord(unixBreaks(s))),
					)
					.map((parts) => parts.join("")),
			},
			{
				weight: 2,
				arbitrary: fc
					.tuple(
						tie("statement"),
						fc.constantFrom("; ", ";", " && ", " || ", " | ", "\n", "\r\n", " & ", " # it's a \"note\n", " |& "),
						tie("statement"),
					)
					.map(([a, join, b]) => (a.includes("<<") ? `${a}\n${b}` : a + join + b)),
			},
		),
	}));
	return fc.tuple(statement, fc.constantFrom("", "\n", " # done", "\r\n")).map(([s, end]) => line(s) + end);
}

// PowerShell.

const psSingle = (text: string) => `'${text.replace(/['‘’‚‛]/g, "$&$&")}'`;
const psDouble = (text: string) => `"${text.replace(/["“”„`$]/g, "`$&")}"`;
const psDoubled = (text: string) => `"${text.replace(/[`$]/g, "`$&").replace(/["“”„]/g, "$&$&")}"`;
const psTicked = (text: string) => text.replace(/[^\w./:@+=-]|[g-mo-qsw-z]/g, (c) => (c === "\n" ? '"`n"' : `\`${c}`));

const POWERSHELL_STYLES = [
	psSingle,
	psDouble,
	psDoubled,
	(text: string) => `‘${text.replace(/['‘’‚‛]/g, "$&$&")}’`,
	(text: string) => `“${text.replace(/["“”„`$]/g, "`$&")}”`,
	(text: string) => `"${[...text].map((c) => `\`u{${hex(c, 1)}}`).join("")}"`,
];

/** One PowerShell word that means `text`: quotes open a word or sit inside a bare one, never join two. */
export const powershellWord = (text: string): Text => {
	const styled = fc.constantFrom(...POWERSHELL_STYLES).map((style) => style(text));
	if (!/^[a-z][\w./:=-]*$/i.test(text)) return styled;
	return fc.oneof(
		{ weight: 4, arbitrary: fc.constant(text) },
		styled,
		fc.constant(psTicked(text)),
		fc
			.tuple(halves(text), fc.constantFrom(...POWERSHELL_STYLES))
			.map(([[a, b], style]) => (b === "" ? a : a + style(b))),
	);
};

const powershellGap = fc.oneof(
	{ weight: 6, arbitrary: fc.constant(" ") },
	fc.constantFrom("  ", "\t", " `\n", " `\r\n ", " 2>&1 ", " > out ", " <# git rebase #> "),
);

const powershellCall = (words: string[]): Text =>
	fc
		.tuple(
			fc.oneof(
				{ weight: 5, arbitrary: fc.constant("") },
				fc.constantFrom("$x = ", "$x=", "$null = ", "[void]", "$x += ", "[string]$x = "),
			),
			fc
				.tuple(
					powershellWord(words[0]!),
					chain(["", ...words.slice(1)], (w, at) => (at === 0 ? fc.constant("") : powershellWord(w)), powershellGap),
				)
				.map(([name, rest]) => (/^['"‘“]/.test(name) ? `& ${name}${rest}` : name + rest)),
			fc.oneof(
				{ weight: 5, arbitrary: fc.constant("") },
				fc.constantFrom(" *> $null", ' > "$(echo out)"', " | Out-Null", " 2>&1 | Out-Null"),
			),
		)
		// A cast takes an expression, not a command.
		.map(([before, call, after]) => (before === "[void]" ? `[void](${call}${after})` : before + call + after));

/**
 * `inner` in a substitution inside the string `write` makes, which takes one level of quoting off it before reading it.
 * PowerShell 7 cuts words at the wrong offsets when a string in there holds a substitution too, so that one stays bare.
 */
const inString = (write: (inner: string) => string) => (inner: string) =>
	/["“”„].*\$\(/s.test(inner) ? `echo $(${inner})` : write(inner.replace(/["“”„]/g, "`$&"));

const POWERSHELL_NESTS: ((inner: string) => string)[] = [
	(s) => `(${s})`,
	(s) => `& { ${s} }`,
	(s) => `. {${s}}`,
	(s) => `if ($true) {${s}}`,
	(s) => `foreach ($x in 1) { ${s} }`,
	(s) => `try { ${s} } catch {}`,
	(s) => `1 | ForEach-Object { ${s} }`,
	(s) => `function f { ${s} }; f`,
	(s) => `echo $(${s})`,
	(s) => `echo @(${s})`,
	inString((s) => `echo "a $(${s}) b"`),
	inString((s) => `echo “a $(${s}) b”`),
	(s) => `echo @"\n$(${s})\n"@`,
	inString((s) => `$x = "$(${s})"`),
	inString((s) => `echo x > "$(${s})out"`),
	(s) => `$env:FOO = '1'; ${s}`,
	(s) => `git commit -m @'\ngit rebase main; it's "x"\n'@; ${s}`,
	(s) => `<# git rebase main #> ${s} # pkill node\n`,
	(s) => `pwsh -com ${psSingle(s)}`,
];

// Windows' cmd.

const cmdEscaped = (text: string) => text.replace(/[&|<>()^"]/g, "^$&");
/** `text` in quotes, where each quote it holds, escaped for the program alone, turns cmd's own quoting off or back on. */
const cmdQuoted = (text: string) =>
	`"${text
		.split('"')
		.map((part, at) => (at % 2 ? cmdEscaped(part) : part))
		.join('\\"')}"`;

const CMD_STYLES = [cmdQuoted, (text: string) => `^"${cmdEscaped(text.replaceAll('"', '\\"'))}^"`];

/** One word a program that `cmd` starts reads as `text`. */
const cmdWord = (text: string): Text => {
	const styled = fc.constantFrom(...CMD_STYLES).map((style) => style(text));
	if (!/^[\w./:@+=-]+$/.test(text)) return styled;
	return fc.oneof(
		{ weight: 4, arbitrary: fc.constant(text) },
		styled,
		halves(text).map(([a, b]) => a + cmdQuoted(b)),
		fc.constant(text.replace(/\w/g, "^$&")),
	);
};

const cmdGap = fc.oneof(
	{ weight: 6, arbitrary: fc.constant(" ") },
	fc.constantFrom("  ", "\t", " 2>&1 ", ">out ", " 2> nul "),
);

/** PowerShell lines that hand `cmd` a script of `calls`, or one call's words, which PowerShell quotes for it. */
const cmdLine = (calls: string[][]): Text => {
	const call = fc
		.tuple(
			fc.constantFrom("", "", "", "@", ">out "),
			fc.constantFrom(...calls).chain((words) => chain(words, cmdWord, cmdGap)),
		)
		.map((parts) => parts.join(""));
	const group = fc.oneof(
		{ weight: 4, arbitrary: call },
		call.map((s) => `(${s})`),
	);
	const script = fc.oneof(
		group,
		fc.tuple(group, fc.constantFrom(" & ", "&", " && ", " || ", " | "), group).map((parts) => parts.join("")),
	);
	// PowerShell quotes the whole word `/c` starts, whose closing quote `cmd` leaves on the script's last argument.
	const shell = fc.constantFrom(
		["cmd /c", " & echo "],
		["cmd /k", " & echo "],
		["cmd /c ", ""],
		["cmd.exe /d /s /C ", ""],
	);
	return fc.oneof(
		{
			weight: 3,
			arbitrary: fc
				.tuple(shell, fc.constantFrom(psDouble, psDoubled, psSingle), script)
				.map(([[prefix, tail], quote, s]) => prefix + quote(s + tail)),
		},
		fc.constantFrom(...calls).chain((words) => chain(["cmd", "/c", ...words], powershellWord, fc.constant(" "))),
	);
};

/** PowerShell lines that nest and join `calls`; `shells` also hands some to a nested shell, which is slow to start. */
export function powershellLine(calls: string[][], shells: string[]): Text {
	const leaf = fc.constantFrom(...calls).chain(powershellCall);
	const { statement } = fc.letrec<{ statement: string }>((tie) => ({
		statement: fc.oneof(
			{ maxDepth: 2, withCrossShrink: true },
			{ weight: 6, arbitrary: leaf },
			...(process.platform === "win32" ? [cmdLine(calls)] : []),
			...(calls === INERT ? [] : [powershellCall(CLONE_HERE).map((clone) => `cd /tmp; ${clone}; cd $HOME`)]),
			{
				weight: 6,
				arbitrary: fc.tuple(fc.constantFrom(...POWERSHELL_NESTS), tie("statement")).map(([nest, s]) => nest(s)),
			},
			// Without that level, only the shell can say what runs.
			...(calls === INERT ? [] : [leaf.map((s) => `echo "$(${s})"`)]),
			{
				weight: 4,
				arbitrary: fc
					.tuple(
						tie("statement"),
						fc.constantFrom("; ", ";", " && ", " || ", "\n", "\r\n", " # it's\n"),
						tie("statement"),
					)
					.map((parts) => parts.join("")),
			},
		),
	}));
	if (!shells.length) return statement;
	const nested = fc
		.constantFrom(...shells)
		.chain((shell) =>
			(shell.startsWith("pwsh") ? statement : posixLine(calls).map(unixBreaks)).chain((s) =>
				fc.constantFrom(psSingle, psDouble).map((quote) => shell + quote(s)),
			),
		);
	return fc.oneof({ weight: 60, arbitrary: statement }, nested);
}

/** Lines of `syntax` whose commands mix guarded calls with inert ones, or hold inert ones alone. */
export function lines(syntax: ShellSyntax, kind: "mixed" | "inert"): Text {
	const calls = kind === "inert" ? INERT : [...GUARDED, ...INERT];
	const nested = process.platform === "win32" ? [] : ["pwsh -NoProfile -Command ", "bash -c "];
	return syntax === "posix" ? posixLine(calls) : powershellLine(calls, nested);
}

/** Words of characters each shell treats as its own, for holding the reader to the arguments a program gets. */
export const hostileWord = (syntax: ShellSyntax): Text =>
	fc
		.string({ unit: fc.constantFrom(..."ab0-$`\\'\"#;&|()<>{} \n*~=@%!"), minLength: 1, maxLength: 8 })
		.chain(syntax === "posix" ? posixWord : powershellWord);

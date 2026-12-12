// Windows executes the Bun shim or .exe; POSIX installs execute this shebang file.
import { chmodSync } from "node:fs";

const [file] = process.argv.slice(2);
if (!file) throw new Error("usage: executable.ts <file>");
if (process.platform !== "win32") chmodSync(file, 0o755);

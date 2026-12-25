import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/** A temporary project directory with the given files, relative to its root. */
export function makeProject(files: Record<string, string> = {}): { dir: string; cleanup: () => void } {
	const dir = mkdtempSync(join(tmpdir(), "fileguard-test-"));
	for (const [path, content] of Object.entries(files)) {
		mkdirSync(dirname(join(dir, path)), { recursive: true });
		writeFileSync(join(dir, path), content);
	}
	return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/** Reads a file inside a test project, or undefined when it does not exist. */
export function readProject(dir: string, path: string): string | undefined {
	try {
		return readFileSync(join(dir, path), "utf8");
	} catch {
		return undefined;
	}
}

/** Replaces Windows separators so that expected values can be written with `/`. */
export function unix(path: string): string {
	return path.split("\\").join("/");
}

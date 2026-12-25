import assert from "node:assert/strict";
import { mkdirSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative } from "node:path";
import { test, type TestContext } from "node:test";
import { mergeConfig, type RawConfig } from "../src/config.ts";
import { ALLOW_ONCE, ALLOW_SESSION, BLOCK, buildTitle, FileGuard, type GuardHost, type ToolInput } from "../src/guard.ts";
import { canonicalPath } from "../src/paths.ts";
import { makeProject } from "./helpers.ts";

type Answer = typeof ALLOW_ONCE | typeof ALLOW_SESSION | typeof BLOCK | undefined;

const CODE = 'import pandas as pd\n\ndf = pd.read_csv("sales.csv")\ndf.to_csv("clean.csv")\nprint("done")\n';

const PROJECT = {
	"sales.csv": "a,b\n1,2\n",
	"notes.txt": "x",
	"notes.md": "see sales.csv\n",
	"analyze.py": CODE,
	"loader.py": 'import pandas as pd\n\n\ndef load():\n    return pd.read_excel("data/q1.xlsx")\n',
	"main.py": "from loader import load\n\nimport pandas as pd\n\ndf = pd.read_csv('sales.csv')\n",
	"data/q1.xlsx": "x",
	"data/q2.xlsx": "x",
	"test/a.csv": "x",
	"private/secret.csv": "x",
};

/** A guard over a temporary project, with a host that records what the user would see. */
function setup(t: TestContext, settings: RawConfig = {}, files: Record<string, string> = PROJECT) {
	const { dir, cleanup } = makeProject(files);
	t.after(cleanup);
	const guard = new FileGuard(mergeConfig(settings).config, dir);
	const inspect = async (tool: string, input: ToolInput, answer: Answer = BLOCK, hasUI = true) => {
		const log = { prompts: [] as string[], notes: [] as string[], reports: [] as string[], alerts: [] as string[] };
		const host: GuardHost = {
			cwd: dir,
			mode: hasUI ? "tui" : "print",
			hasUI,
			select: async (title) => {
				log.prompts.push(title);
				return answer;
			},
			notify: (message) => log.notes.push(message),
			alert: (title) => log.alerts.push(title),
			report: (message) => log.reports.push(message),
		};
		return { decision: await guard.inspect(tool, input, host), ...log };
	};
	return { dir, guard, inspect };
}

test("writing code that reads a protected file asks first, and Block stops the write", async (t) => {
	const { inspect } = setup(t);
	const { decision, prompts, alerts } = await inspect("write", { path: "analyze.py", content: CODE });
	assert.equal(decision.action, "block");
	assert.equal(alerts.length, 1);
	assert.deepEqual(prompts, ["Pi wants to write analyze.py. The code reads:\n  * sales.csv  (csv)  - line 3"]);
	assert.match(decision.reason ?? "", /the user did not allow this call/);
	assert.match(decision.reason ?? "", /protected file\(s\): sales\.csv/);
	assert.match(decision.reason ?? "", /Do not try to reach these files another way/);
});

test("Allow once lets one call through; Allow for this session remembers the file", async (t) => {
	const { guard, inspect } = setup(t);
	const write = { path: "other.py", content: CODE };

	const once = await inspect("write", write, ALLOW_ONCE);
	assert.equal(once.decision.action, "allow");
	assert.equal(once.prompts.length, 1);

	// The approval was for that call only, so the next one is asked about again.
	const session = await inspect("write", write, ALLOW_SESSION);
	assert.equal(session.decision.action, "allow");
	assert.equal(session.prompts.length, 1);
	assert.deepEqual(guard.approvals().length, 1);

	// Now the file is approved, also for running a script that reads it.
	const later = await inspect("write", write, BLOCK);
	assert.equal(later.decision.action, "allow");
	assert.equal(later.prompts.length, 0);
	const run = await inspect("bash", { command: "python analyze.py" });
	assert.equal(run.decision.action, "allow");
	assert.equal(run.prompts.length, 0);

	// Another file still needs approval.
	const other = await inspect("write", { path: "third.py", content: 'open("test/a.csv")' });
	assert.equal(other.decision.action, "block");
	assert.equal(other.prompts.length, 1);
});

test("dismissing the prompt counts as blocking", async (t) => {
	const { inspect } = setup(t);
	const { decision } = await inspect("write", { path: "x.py", content: CODE }, undefined);
	assert.equal(decision.action, "block");
});

test("files that are not code, and code without protected names, pass without a prompt", async (t) => {
	const { inspect } = setup(t);
	for (const [tool, input] of [
		["write", { path: "notes.md", content: "see sales.csv" }],
		["write", { path: "data.csv", content: "a,b\n" }],
		["write", { path: "out.py", content: 'df.to_csv("clean.csv")\nprint("saved clean.csv")\n' }],
		["edit", { path: "analyze.py", edits: [{ oldText: 'print("done")', newText: 'print("all set")' }] }],
	] as Array<[string, ToolInput]>) {
		const { decision, prompts } = await inspect(tool, input);
		assert.equal(decision.action, "allow", `${tool} ${String(input.path)}`);
		assert.equal(prompts.length, 0, `${tool} ${String(input.path)}`);
	}
});

test("editing code asks about the new lines", async (t) => {
	const { inspect } = setup(t);
	const edits = [{ oldText: 'print("done")', newText: 'print(open("data/q2.xlsx").read())' }];
	const current = await inspect("edit", { path: "analyze.py", edits });
	assert.equal(current.decision.action, "block");
	assert.deepEqual(current.prompts, ["Pi wants to edit analyze.py. The new code reads:\n  * data/q2.xlsx  (xlsx)  - line 5"]);

	// The older input shape with a single replacement works the same.
	const legacy = await inspect("edit", { path: "analyze.py", oldText: 'print("done")', newText: 'print(open("data/q2.xlsx").read())' });
	assert.equal(legacy.decision.action, "block");
	// A file that cannot be read still reports the edit that introduces the name.
	const missing = await inspect("edit", { path: "new.py", edits: [{ oldText: "a", newText: 'b = open("sales.csv")' }] });
	assert.match(missing.prompts[0] ?? "", /sales\.csv  \(csv\)  - edit 1/);
});

test("writing over a protected file that is there asks first, with write and with edit", async (t) => {
	const { inspect } = setup(t);
	const write = await inspect("write", { path: "sales.csv", content: "a,b\n1,2\n" });
	assert.equal(write.decision.action, "block");
	assert.deepEqual(write.prompts, ["Pi wants to overwrite this protected file:\n  * sales.csv  (csv)  - write"]);
	assert.match(write.decision.reason ?? "", /the user did not allow this call\. It would change protected file\(s\): sales\.csv\. /);
	assert.match(write.decision.reason ?? "", /Do not try to reach or change these files another way/);

	const edit = await inspect("edit", { path: "sales.csv", oldText: "1,2", newText: "1,3" });
	assert.equal(edit.decision.action, "block");
	assert.deepEqual(edit.prompts, ["Pi wants to edit this protected file:\n  * sales.csv  (csv)  - edit"]);

	// A protected code file that is rewritten is asked about first, then what its code reads.
	const code = setup(t, { ask: ["py", "csv"] });
	const both = await code.inspect("write", { path: "loader.py", content: CODE });
	assert.deepEqual(both.prompts, ["Pi wants to overwrite this protected file. The code reads:\n  * loader.py  (py)  - write\n  * sales.csv  (csv)  - line 3"]);
});

test("a file that is protected by a rule is not overwritten either", async (t) => {
	const { inspect } = setup(t, { ask: ["./notes.txt"] });
	const write = await inspect("write", { path: "notes.txt", content: "changed" });
	assert.equal(write.decision.action, "block");
	assert.deepEqual(write.prompts, ["Pi wants to overwrite this protected file:\n  * notes.txt  (./notes.txt)  - write"]);
	// The other file of the same type, which no rule covers, is left alone.
	assert.equal((await inspect("write", { path: "other.txt", content: "x" })).prompts.length, 0);
});

test("a file that is not there yet is new, so writing it is not asked about", async (t) => {
	const { dir, inspect } = setup(t);
	mkdirSync(join(dir, "report.csv"));
	const fresh = await inspect("write", { path: "clean.csv", content: "a\n1\n" });
	assert.equal(fresh.decision.action, "allow");
	assert.equal(fresh.prompts.length, 0);
	// A folder with the name of a protected file is not a file that can be overwritten.
	for (const [tool, input] of [
		["write", { path: "report.csv", content: "x" }],
		["bash", { command: "echo x > report.csv" }],
	] as Array<[string, ToolInput]>) {
		const { decision, prompts } = await inspect(tool, input);
		assert.equal(decision.action, "allow", tool);
		assert.equal(prompts.length, 0, tool);
	}
	// Naming the new file in a command still counts, as a file that is not there.
	assert.match((await inspect("bash", { command: "cat clean.csv" })).prompts[0] ?? "", /clean\.csv  \(csv, not found\)/);
});

test("a file set to always block is not overwritten, without asking", async (t) => {
	const { inspect } = setup(t, { deny: ["env"] }, { ...PROJECT, ".env": "TOKEN=1\n" });
	for (const [tool, input, shown] of [
		["write", { path: ".env", content: "TOKEN=2\n" }, "write"],
		["bash", { command: "echo TOKEN=2 > .env" }, "bash"],
	] as Array<[string, ToolInput, string]>) {
		const run = await inspect(tool, input, ALLOW_ONCE);
		assert.equal(run.decision.action, "block", tool);
		assert.equal(run.prompts.length, 0, tool);
		assert.deepEqual(run.notes, [`FileGuard blocked this ${shown} call: it would change .env.`]);
		assert.match(run.decision.reason ?? "", /\.env must never be read or changed\. Do not try to reach or change these files another way/);
	}
	// Files that are read and files that are overwritten in one call are told apart.
	const split = setup(t, { deny: ["env", "csv"] }, { ...PROJECT, ".env": "TOKEN=1\n" });
	const mixed = await split.inspect("bash", { command: "cat .env > sales.csv" });
	assert.deepEqual(mixed.notes, ["FileGuard blocked this bash call: it would read .env and change sales.csv."]);
});

test("a file to only notify about is reported when it is overwritten", async (t) => {
	const { inspect } = setup(t, { ask: [], notify: ["csv"] });
	const write = await inspect("write", { path: "sales.csv", content: "x" });
	assert.equal(write.decision.action, "allow");
	assert.deepEqual(write.notes, ["FileGuard: Pi wants to overwrite this protected file: sales.csv"]);
});

test("a command that overwrites a protected file asks", async (t) => {
	const { inspect } = setup(t);
	const redirect = await inspect("bash", { command: "cat sales.csv > data/q1.xlsx" });
	assert.equal(redirect.decision.action, "block");
	assert.deepEqual(redirect.prompts, [
		"Pi wants to run a command that uses protected file(s):\n  Command: cat sales.csv > data/q1.xlsx\n" +
			"  * sales.csv  (csv)  - command\n  * data/q1.xlsx  (xlsx)  - command, overwritten",
	]);
	assert.match(redirect.decision.reason ?? "", /It would read and change protected file\(s\): sales\.csv, data\/q1\.xlsx\./);

	for (const [tool, command] of [
		["bash", "echo done >> sales.csv"],
		["bash", "python analyze.py 2> sales.csv"],
		["bash", "python analyze.py --output sales.csv"],
		["bash", "tee sales.csv"],
		["bash", "cat <<'EOF' > sales.csv\ndone\nEOF"],
		["powershell", "Set-Content sales.csv ok"],
		["powershell", "Import-Csv test/a.csv | Export-Csv sales.csv"],
	] as Array<[string, string]>) {
		const run = await inspect(tool, { command });
		assert.equal(run.decision.action, "block", command);
		assert.match(run.prompts[0] ?? "", /\* sales\.csv  \(csv\)  - [^\n]*overwritten/, command);
	}
	// Naming the file in what a command prints is still no read and no write.
	for (const command of ['echo "saved sales.csv"', "Write-Host saved sales.csv"]) {
		const { decision, prompts } = await inspect("bash", { command });
		assert.equal(decision.action, "allow", command);
		assert.equal(prompts.length, 0, command);
	}
});

test("code that saves to a protected file asks, where the code is", async (t) => {
	const { inspect } = setup(t);
	const saves = 'print(open("sales.csv").read())\nopen("sales.csv", "w").write("x")\n';
	const written = await inspect("write", { path: "clean.py", content: saves });
	assert.deepEqual(written.prompts, ["Pi wants to write clean.py. The code uses:\n  * sales.csv  (csv)  - line 1, line 2, overwritten"]);

	const edited = await inspect("edit", { path: "analyze.py", edits: [{ oldText: 'print("done")', newText: 'open("sales.csv", "w").write("x")' }] });
	assert.deepEqual(edited.prompts, ["Pi wants to edit analyze.py. The new code uses:\n  * sales.csv  (csv)  - line 5, overwritten"]);

	// Inline code, and a script the command runs.
	const inline = await inspect("bash", { command: "python -c 'open(\"sales.csv\", \"w\").write(\"x\")'" });
	assert.match(inline.prompts[0] ?? "", /sales\.csv  \(csv\)  - [^\n]*inline code \(python\), overwritten/);
	const script = setup(t, {}, { ...PROJECT, "saver.py": 'df.to_csv("sales.csv")\n' });
	assert.match((await script.inspect("bash", { command: "python saver.py" })).prompts[0] ?? "", /sales\.csv  \(csv\)  - saver\.py:1, overwritten/);
	const shellScript = setup(t, {}, { ...PROJECT, "save.sh": "echo x > sales.csv\n" });
	assert.match((await shellScript.inspect("bash", { command: "bash save.sh" })).prompts[0] ?? "", /sales\.csv  \(csv\)  - save\.sh:1, overwritten/);
});

test("saving to a file that is not there is not asked about; reading it still is", async (t) => {
	const { inspect } = setup(t);
	for (const [tool, input] of [
		["write", { path: "clean.py", content: 'df.to_csv("clean.csv")\nprint("saved")\n' }],
		["bash", { command: "echo done > clean.csv" }],
		["powershell", { command: "Out-File clean.csv" }],
	] as Array<[string, ToolInput]>) {
		const { decision, prompts } = await inspect(tool, input);
		assert.equal(decision.action, "allow", tool);
		assert.equal(prompts.length, 0, tool);
	}
});

test("allowing a file to be read, for the session or by a never-ask path, does not allow overwriting it", async (t) => {
	const { guard, inspect } = setup(t);
	const read = await inspect("read", { path: "sales.csv" }, ALLOW_SESSION);
	assert.equal(read.decision.action, "allow");
	const write = await inspect("write", { path: "sales.csv", content: "x" }, BLOCK);
	assert.equal(write.decision.action, "block");
	assert.equal(write.prompts.length, 1);

	// An answer about overwriting is remembered for the other ways of overwriting it, not for reading it.
	const allowed = await inspect("bash", { command: "echo x > sales.csv" }, ALLOW_SESSION);
	assert.equal(allowed.decision.action, "allow");
	assert.equal((await inspect("edit", { path: "sales.csv", oldText: "a", newText: "b" })).prompts.length, 0);
	assert.equal(guard.approvals().length, 2);
	// Reading sales.csv was allowed earlier; another file is still asked about.
	assert.equal((await inspect("read", { path: "sales.csv" })).prompts.length, 0);
	assert.equal((await inspect("edit", { path: "test/a.csv", oldText: "a", newText: "b" })).prompts.length, 1);

	// The other way round: an answer about overwriting is not an answer about reading.
	const changed = setup(t);
	await changed.inspect("bash", { command: "echo x > test/a.csv" }, ALLOW_SESSION);
	assert.equal((await changed.inspect("read", { path: "test/a.csv" })).prompts.length, 1);

	const never = setup(t, { allow: ["data/**"] });
	assert.equal((await never.inspect("read", { path: "data/q1.xlsx" })).prompts.length, 0);
	assert.equal((await never.inspect("write", { path: "data/q1.xlsx", content: "x" })).prompts.length, 1);
});

test("asking before an overwrite can be switched off; always block still stops it", async (t) => {
	const { inspect } = setup(t, { overwrites: false, deny: ["env"] }, { ...PROJECT, ".env": "TOKEN=1\n" });
	for (const [tool, input] of [
		["write", { path: "sales.csv", content: "x" }],
		["bash", { command: "echo x > sales.csv" }],
		["write", { path: "clean.py", content: 'df.to_csv("sales.csv")\n' }],
	] as Array<[string, ToolInput]>) {
		const { decision, prompts } = await inspect(tool, input);
		assert.equal(decision.action, "allow", tool);
		assert.equal(prompts.length, 0, tool);
	}
	// Reading is still asked about.
	assert.equal((await inspect("bash", { command: "cat sales.csv" })).prompts.length, 1);
	const secret = await inspect("write", { path: ".env", content: "x" }, ALLOW_ONCE);
	assert.equal(secret.decision.action, "block");
	assert.equal(secret.prompts.length, 0);
	assert.equal((await inspect("bash", { command: "echo x > .env" }, ALLOW_ONCE)).decision.action, "block");
});

test("with only the code in commands checked, a plain overwrite is not asked about; code that saves still is", async (t) => {
	const { inspect } = setup(t, { shell: "code" });
	assert.equal((await inspect("bash", { command: "echo x > sales.csv" })).prompts.length, 0);
	const code = await inspect("bash", { command: "python -c 'open(\"sales.csv\", \"w\").write(\"x\")'" });
	assert.equal(code.decision.action, "block");
	assert.match(code.prompts[0] ?? "", /sales\.csv  \(csv\)  - [^\n]*inline code \(python\), overwritten/);
	// The tools that write a file are not shell commands; they still ask.
	assert.equal((await inspect("write", { path: "sales.csv", content: "x" })).prompts.length, 1);
	// A file that is never to be read is not replaced, whatever the level.
	const denied = setup(t, { shell: "code", deny: ["env"] }, { ...PROJECT, ".env": "A=1\n" });
	const run = await denied.inspect("bash", { command: "echo x > .env" }, ALLOW_ONCE);
	assert.equal(run.decision.action, "block");
	assert.equal(run.prompts.length, 0);
	assert.deepEqual(run.notes, ["FileGuard blocked this bash call: it would change .env."]);
});

test("without a window, a call that would overwrite a protected file is blocked and says so", async (t) => {
	const { inspect } = setup(t);
	const write = await inspect("write", { path: "sales.csv", content: "x" }, ALLOW_ONCE, false);
	assert.equal(write.decision.action, "block");
	assert.match(write.decision.reason ?? "", /It would change protected file\(s\): sales\.csv\./);
	const both = await inspect("bash", { command: "cat sales.csv > data/q1.xlsx" }, ALLOW_ONCE, false);
	assert.match(both.decision.reason ?? "", /It would read and change protected file\(s\): sales\.csv, data\/q1\.xlsx\./);
});

test("reading a protected file directly asks; other files do not", async (t) => {
	const { inspect } = setup(t);
	const direct = await inspect("read", { path: "sales.csv" });
	assert.equal(direct.decision.action, "block");
	assert.deepEqual(direct.prompts, ["Pi wants to read this protected file:\n  * sales.csv  (csv)  - read"]);
	const other = await inspect("read", { path: "notes.txt" });
	assert.equal(other.decision.action, "allow");
	assert.equal(other.prompts.length, 0);
});

test("direct reads can be left to Pi", async (t) => {
	const { inspect } = setup(t, { directReads: false });
	const direct = await inspect("read", { path: "sales.csv" });
	assert.equal(direct.decision.action, "allow");
	const search = await inspect("grep", { pattern: "x", path: "sales.csv" });
	assert.equal(search.decision.action, "allow");
	const code = await inspect("write", { path: "x.py", content: 'open("sales.csv")' });
	assert.equal(code.decision.action, "block");
});

test("grep asks when it searches a protected file or selects protected files", async (t) => {
	const { inspect } = setup(t);
	const file = await inspect("grep", { pattern: "x", path: "sales.csv" });
	assert.equal(file.decision.action, "block");
	assert.deepEqual(file.prompts, ["Pi wants to search protected file(s) with grep:\n  * sales.csv  (csv)  - grep"]);
	const glob = await inspect("grep", { pattern: "x", glob: "*.{csv,txt}" });
	assert.equal(glob.decision.action, "block");
	assert.match(glob.prompts[0] ?? "", /\* sales\.csv  \(csv\)/);
	// A search of one unprotected file, or of other file types only, touches nothing protected.
	for (const input of [{ pattern: "x", glob: "*.txt" }, { pattern: "x", path: "notes.txt" }]) {
		const { decision, prompts } = await inspect("grep", input);
		assert.equal(decision.action, "allow", JSON.stringify(input));
		assert.equal(prompts.length, 0, JSON.stringify(input));
	}
});

test("a search of a folder asks about the protected text files it would read", async (t) => {
	const { inspect } = setup(t);
	/** The files a prompt lists, sorted: the order depends on the file system. */
	const listed = (prompt: string) =>
		prompt
			.split("\n")
			.slice(2)
			.map((line) => line.replace(/^\s*\* /, "").replace(/  - grep$/, ""))
			.sort();
	const whole = await inspect("grep", { pattern: "id" });
	assert.equal(whole.decision.action, "block");
	assert.deepEqual(whole.prompts[0]?.split("\n").slice(0, 2), [
		"Pi wants to search a folder that contains protected file(s):",
		"  Folder: (the project folder)",
	]);
	assert.deepEqual(listed(whole.prompts[0] ?? ""), [
		"data/q1.xlsx  (xlsx)",
		"data/q2.xlsx  (xlsx)",
		"private/secret.csv  (csv)",
		"sales.csv  (csv)",
		"test/a.csv  (csv)",
	]);
	// The model is told how to search without them.
	assert.match(whole.decision.reason ?? "", /A search limited to other files, for example with the glob `\*\.py`, does not touch them\./);

	// A sub-folder, and a glob that leaves the protected files out.
	const sub = await inspect("grep", { pattern: "id", path: "data" });
	assert.deepEqual(sub.prompts[0]?.split("\n").slice(0, 2), ["Pi wants to search a folder that contains protected file(s):", "  Folder: data"]);
	assert.deepEqual(listed(sub.prompts[0] ?? ""), ["data/q1.xlsx  (xlsx)", "data/q2.xlsx  (xlsx)"]);
	for (const input of [{ pattern: "id", path: "data", glob: "*.py" }, { pattern: "id", path: "notes.txt" }]) {
		const { decision, prompts } = await inspect("grep", input);
		assert.equal(decision.action, "allow", JSON.stringify(input));
		assert.equal(prompts.length, 0, JSON.stringify(input));
	}

	// A glob that excludes one type is judged by what it leaves, and one that names a file finds it at any depth.
	const excluded = await inspect("grep", { pattern: "id", glob: "!*.csv" });
	assert.deepEqual(listed(excluded.prompts[0] ?? ""), ["data/q1.xlsx  (xlsx)", "data/q2.xlsx  (xlsx)"]);
	const named = await inspect("grep", { pattern: "id", glob: "a.csv" });
	assert.deepEqual(named.prompts, [
		"Pi wants to search a folder that contains protected file(s):\n  Folder: (the project folder)\n  * test/a.csv  (csv)  - grep",
	]);

	// Allowed for the session, a file is not asked about again; the never-ask list works the same.
	const granted = setup(t);
	await granted.inspect("grep", { pattern: "id" }, ALLOW_SESSION);
	const again = await granted.inspect("grep", { pattern: "other" });
	assert.equal(again.decision.action, "allow");
	assert.equal(again.prompts.length, 0);
	const allowed = setup(t, { allow: ["**/*.csv", "**/*.xlsx"] });
	assert.equal((await allowed.inspect("grep", { pattern: "id" })).prompts.length, 0);
});

test("a folder search asks only about files a search can read", async (t) => {
	// Binary files are skipped by ripgrep, node_modules is not searched, and direct reads
	// can be switched off.
	const binary = setup(t, {}, { "books.xlsx": "PK\u0000\u0003\u0004book", "notes.txt": "x", "node_modules/pkg/data.csv": "a,b\n" });
	assert.equal((await binary.inspect("grep", { pattern: "a" })).prompts.length, 0);
	const off = setup(t, { directReads: false });
	assert.equal((await off.inspect("grep", { pattern: "id" })).prompts.length, 0);
});

type FolderSearch = (path: string | undefined, glob: string | undefined, denyOnly: boolean, search: () => { files: string[]; complete: boolean }) => {
	action: string;
};

test("a folder too large to check asks about the folder itself", async (t) => {
	const { guard } = setup(t);
	const fakeSearch = () => ({ files: [], complete: false });
	const internal = guard as unknown as { collectFolderSearch: FolderSearch };
	assert.equal(
		internal.collectFolderSearch(undefined, undefined, false, fakeSearch).action,
		"Pi wants to search a folder that is too large to check for protected files:",
	);
	// A folder that was checked to the end and holds nothing asks for nothing.
	assert.equal(internal.collectFolderSearch(undefined, undefined, false, () => ({ files: [], complete: true })).action, "");
	// Where asking is switched off, the folder is still asked about when some files are set never to
	// be read: one of them may lie beyond the cutoff. Without such files, nothing is asked.
	const unchecked = setup(t, { deny: ["parquet"], directReads: false });
	assert.match((unchecked.guard as unknown as { collectFolderSearch: FolderSearch }).collectFolderSearch(undefined, undefined, true, fakeSearch).action, /too large to check/);
	const none = setup(t, { directReads: false });
	assert.equal((none.guard as unknown as { collectFolderSearch: FolderSearch }).collectFolderSearch(undefined, undefined, true, fakeSearch).action, "");
});

test("shell commands: every reference in the command asks", async (t) => {
	const { inspect } = setup(t);
	const plain = await inspect("bash", { command: "cat sales.csv | head -3" });
	assert.equal(plain.decision.action, "block");
	assert.deepEqual(plain.prompts, [
		"Pi wants to run a command that uses protected file(s):\n  Command: cat sales.csv | head -3\n  * sales.csv  (csv)  - command",
	]);
	// A `cd` before the command decides where relative names live.
	const moved = await inspect("bash", { command: "cd data && cat q1.xlsx" });
	assert.match(moved.prompts[0] ?? "", /\* data\/q1\.xlsx  \(xlsx\)  - command/);
	// A name that matches nothing on disk is still reported, as written.
	const missing = await inspect("bash", { command: "cat missing.csv" });
	assert.match(missing.prompts[0] ?? "", /\* missing\.csv  \(csv, not found\)  - command/);
	// Output is not a read, and a script's own reads are what counts, not its output name.
	const quiet = await inspect("bash", { command: "echo done > log.csv && cat notes.txt" });
	assert.equal(quiet.prompts.length, 0);
	const output = await inspect("bash", { command: "python analyze.py --output out.csv" });
	assert.deepEqual(output.prompts, [
		"Pi wants to run a command that uses protected file(s):\n  Command: python analyze.py --output out.csv\n  * sales.csv  (csv)  - analyze.py:3",
	]);
});

test("shell level `code` only inspects inline code, heredocs and scripts", async (t) => {
	const { inspect } = setup(t, { shell: "code" });
	const plain = await inspect("bash", { command: "cat sales.csv" });
	assert.equal(plain.decision.action, "allow");
	assert.equal(plain.prompts.length, 0);

	const inline = await inspect("bash", { command: "python -c \"print(open('sales.csv').read())\"" });
	assert.match(inline.prompts[0] ?? "", /\* sales\.csv  \(csv\)  - inline code \(python\)/);

	// The line is the one inside the heredoc body.
	const heredoc = await inspect("bash", { command: "python - <<'EOF'\nprint(open('sales.csv').read())\nEOF" });
	assert.match(heredoc.prompts[0] ?? "", /- heredoc \(python\):1/);

	const script = await inspect("bash", { command: "python analyze.py" });
	assert.match(script.prompts[0] ?? "", /- analyze\.py:3/);

	// Code written through a heredoc is checked before it can run.
	const written = await inspect("bash", { command: "cat > new.py <<'PY'\nopen('sales.csv')\nPY" });
	assert.match(written.prompts[0] ?? "", /- heredoc > new\.py:1/);
});

test("shell level `off` inspects nothing", async (t) => {
	const { inspect } = setup(t, { shell: "off" });
	for (const command of ["cat sales.csv", "python analyze.py", "python -c \"open('sales.csv')\""]) {
		const { decision, prompts } = await inspect("bash", { command });
		assert.equal(decision.action, "allow", command);
		assert.equal(prompts.length, 0, command);
	}
});

test("running a script also checks the modules it imports", async (t) => {
	const { inspect } = setup(t);
	const run = await inspect("bash", { command: "python main.py" });
	assert.equal(run.decision.action, "block");
	assert.deepEqual(run.prompts, [
		"Pi wants to run a command that uses protected file(s):\n" +
			"  Command: python main.py\n" +
			"  * sales.csv  (csv)  - main.py:5\n" +
			"  * data/q1.xlsx  (xlsx)  - loader.py:5",
	]);
	const shallow = setup(t, { followImports: 0 });
	const direct = await shallow.inspect("bash", { command: "python main.py" });
	assert.deepEqual(direct.prompts, [
		"Pi wants to run a command that uses protected file(s):\n  Command: python main.py\n  * sales.csv  (csv)  - main.py:5",
	]);
});

test("a glob is expanded to the files it matches; one that matches nothing is shown as a pattern", async (t) => {
	const { inspect } = setup(t);
	const code = await inspect("write", { path: "g.py", content: 'import glob\nfor f in glob.glob("data/*.xlsx"):\n    print(f)\n' });
	assert.deepEqual(code.prompts, ["Pi wants to write g.py. The code reads:\n  * data/q1.xlsx  (xlsx)  - line 2\n  * data/q2.xlsx  (xlsx)  - line 2"]);
	const none = await inspect("write", { path: "g.py", content: 'glob.glob("archive/*.csv")' });
	assert.deepEqual(none.prompts, ["Pi wants to write g.py. The code reads:\n  * archive/*.csv  (csv, pattern with no match yet)  - line 1"]);
	const shell = await inspect("bash", { command: "ls data/*.xlsx" });
	assert.match(shell.prompts[0] ?? "", /data\/q1\.xlsx[\s\S]*data\/q2\.xlsx/);
});

test("the allow list skips the prompt for matching paths only", async (t) => {
	const { inspect } = setup(t, { allow: ["test/**", "**/*.xlsx"] });
	for (const [tool, input] of [
		["write", { path: "x.py", content: 'open("test/a.csv")' }],
		["read", { path: "data/q2.xlsx" }],
		["bash", { command: "cat data/q1.xlsx" }],
	] as Array<[string, ToolInput]>) {
		const { decision, prompts } = await inspect(tool, input);
		assert.equal(decision.action, "allow", `${tool} ${JSON.stringify(input)}`);
		assert.equal(prompts.length, 0, `${tool} ${JSON.stringify(input)}`);
	}
	// Anything else still asks.
	const outside = await inspect("write", { path: "x.py", content: 'open("sales.csv")' });
	assert.equal(outside.prompts.length, 1);
	// A pattern with one `*` stays in its own directory.
	const nested = setup(t, { allow: ["*.xlsx"] });
	const deep = await nested.inspect("read", { path: "data/q2.xlsx" });
	assert.equal(deep.decision.action, "block");
});

test("an allow pattern may start with `~` for the home folder", async (t) => {
	// The pattern is written from the home folder to wherever this test's project lies.
	const { dir, cleanup } = makeProject(PROJECT);
	t.after(cleanup);
	const pattern = `~/${relative(homedir(), dir).replaceAll("\\", "/")}/**`;
	const guard = new FileGuard(mergeConfig({ allow: [pattern] }).config, dir);
	const prompts: string[] = [];
	const decision = await guard.inspect("write", { path: "x.py", content: 'open("sales.csv")' }, {
		cwd: dir,
		mode: "tui",
		hasUI: true,
		select: async (title) => {
			prompts.push(title);
			return BLOCK;
		},
		notify: () => undefined,
		alert: () => undefined,
		report: () => undefined,
	});
	assert.equal(decision.action, "allow");
	assert.deepEqual(prompts, []);
});

test("a link into an allowed directory does not make a file allowed", async (t) => {
	const { dir, guard, inspect } = setup(t, { allow: ["test/**"] });
	try {
		symlinkSync(join(dir, "private"), join(dir, "test", "link"), process.platform === "win32" ? "junction" : "dir");
	} catch {
		return t.skip("this system does not allow creating links");
	}
	const through = await inspect("write", { path: "x.py", content: 'open("test/link/secret.csv")' });
	assert.equal(through.decision.action, "block");
	assert.equal(through.prompts.length, 1);
	// The real location is what counts.
	guard.restoreApprovals([canonicalPath(join(dir, "private", "secret.csv"))]);
	const approved = await inspect("write", { path: "x.py", content: 'open("test/link/secret.csv")' });
	assert.equal(approved.decision.action, "allow");
});

test("notify-level file types only produce a notification", async (t) => {
	const { inspect } = setup(t, { notify: ["pdf"] });
	const only = await inspect("write", { path: "n.py", content: 'open("doc.pdf")' });
	assert.equal(only.decision.action, "allow");
	assert.equal(only.prompts.length, 0);
	assert.equal(only.notes.length, 1);
	assert.match(only.notes[0] ?? "", /FileGuard: Pi wants to write n\.py\. The code reads: doc\.pdf/);
	// A mix asks about the protected ones and mentions the rest.
	const mixed = await inspect("write", { path: "m.py", content: 'open("sales.csv")\nopen("doc.pdf")' });
	assert.equal(mixed.decision.action, "block");
	assert.match(mixed.prompts[0] ?? "", /sales\.csv/);
	assert.doesNotMatch(mixed.prompts[0] ?? "", /doc\.pdf/);
	assert.match(mixed.notes[0] ?? "", /doc\.pdf/);
	// Listed for both, a file type is asked about.
	const both = setup(t, { notify: ["pdf"], ask: ["+pdf"] });
	const asked = await both.inspect("write", { path: "n.py", content: 'open("doc.pdf")' });
	assert.equal(asked.decision.action, "block");
});

test("without a window to ask in, the call is blocked unless told otherwise", async (t) => {
	const { inspect } = setup(t);
	const blocked = await inspect("bash", { command: "cat sales.csv" }, ALLOW_ONCE, false);
	assert.equal(blocked.decision.action, "block");
	assert.match(blocked.decision.reason ?? "", /no window to ask in/);
	assert.match(blocked.decision.reason ?? "", /protected file\(s\): sales\.csv/);
	// The model is told the ways out, so it can pass them on.
	assert.match(blocked.decision.reason ?? "", /"allow" in fileguard\.json/);
	assert.match(blocked.decision.reason ?? "", /"noUi" to "allow"/);
	assert.match(blocked.decision.reason ?? "", /PI_FILEGUARD=off/);
	assert.equal(blocked.prompts.length, 0);
	assert.equal(blocked.alerts.length, 0);

	const lenient = setup(t, { noUi: "allow" });
	const allowed = await lenient.inspect("bash", { command: "cat sales.csv" }, ALLOW_ONCE, false);
	assert.equal(allowed.decision.action, "allow");

	// An allowed path needs no window.
	const listed = setup(t, { allow: ["sales.csv"] });
	const preApproved = await listed.inspect("bash", { command: "cat sales.csv" }, ALLOW_ONCE, false);
	assert.equal(preApproved.decision.action, "allow");

	// Nothing to ask about means nothing to block.
	const harmless = await inspect("bash", { command: "ls" }, ALLOW_ONCE, false);
	assert.equal(harmless.decision.action, "allow");
});

test("a disabled guard lets everything through", async (t) => {
	const { inspect } = setup(t, { enabled: false });
	for (const [tool, input] of [
		["write", { path: "x.py", content: CODE }],
		["read", { path: "sales.csv" }],
		["bash", { command: "cat sales.csv" }],
	] as Array<[string, ToolInput]>) {
		const { decision, prompts } = await inspect(tool, input);
		assert.equal(decision.action, "allow", tool);
		assert.equal(prompts.length, 0, tool);
	}
});

test("tools that cannot read files are not inspected", async (t) => {
	const { inspect } = setup(t);
	for (const [tool, input] of [
		["ls", { path: "sales.csv" }],
		["find", { pattern: "*.csv" }],
		["mcp__db__query", { sql: "select * from sales.csv" }],
		["write", { path: 7, content: null }],
		["bash", { command: { nested: "sales.csv" } }],
	] as Array<[string, ToolInput]>) {
		const { decision, prompts } = await inspect(tool, input);
		assert.equal(decision.action, "allow", tool);
		assert.equal(prompts.length, 0, tool);
	}
});

test("a failure inside the guard blocks the call and says why", async (t) => {
	const { inspect } = setup(t);
	const input: ToolInput = {};
	Object.defineProperty(input, "path", {
		get() {
			throw new Error("boom");
		},
	});
	const { decision, prompts, reports } = await inspect("write", input);
	assert.equal(decision.action, "block");
	assert.match(decision.reason ?? "", /could not inspect this call \(boom\)/);
	assert.equal(prompts.length, 0);
	assert.equal(reports.length, 1);
});

test("approvals can be restored and forgotten", async (t) => {
	const { dir, guard, inspect } = setup(t);
	const key = canonicalPath(join(dir, "sales.csv"));
	guard.restoreApprovals([key]);
	const approved = await inspect("read", { path: "sales.csv" });
	assert.equal(approved.decision.action, "allow");
	assert.deepEqual(guard.approvals(), [key]);
	assert.equal(guard.forgetApprovals(), 1);
	const again = await inspect("read", { path: "sales.csv" });
	assert.equal(again.decision.action, "block");
	assert.equal(guard.forgetApprovals(), 0);
});

test("PowerShell commands are read with PowerShell rules", async (t) => {
	const { inspect } = setup(t);
	const imported = await inspect("powershell", { command: "Import-Csv .\\sales.csv" });
	assert.equal(imported.decision.action, "block");
	assert.match(imported.prompts[0] ?? "", /\* sales\.csv  \(csv\)  - command/);
	const quiet = await inspect("powershell", { command: "<# sales.csv #> Write-Host done" });
	assert.equal(quiet.prompts.length, 0);
});

test("the prompt stays readable: a few lines, and a count of the rest", () => {
	const findings = Array.from({ length: 10 }, (_, i) => ({
		key: `k${i}`,
		canonical: `c${i}`,
		display: `file-${i}-with-a-long-name.csv`,
		rule: "csv",
		level: "ask" as const,
		sources: [`script.py:${i}`],
		pattern: false,
		missing: false,
	}));
	const title = buildTitle({ action: "Pi wants to write x.", detail: "x".repeat(300), refs: [] }, findings);
	const lines = title.split("\n");
	assert.equal(lines.length, 2 + 8 + 1);
	assert.equal(lines.at(-1), "  * and 2 more");
	assert.equal(lines[1].length, 110);
	assert.match(buildTitle({ action: "Pi wants to write x.", refs: [] }, []).split("\n")[0] ?? "", /^Pi wants to write x\.$/);
});

test("a new configuration takes effect for the same guard", async (t) => {
	const { guard, inspect } = setup(t);
	guard.setConfig(mergeConfig({ ask: ["pdf"] }).config);
	const csv = await inspect("read", { path: "sales.csv" });
	assert.equal(csv.prompts.length, 0);
	const pdf = await inspect("read", { path: "doc.pdf" });
	assert.equal(pdf.decision.action, "block");
});

/** A project with a private folder, a file worth protecting by name, and a file of a blocked type. */
const WITH_PRIVATE: Record<string, string> = {
	...PROJECT,
	"private/notes.txt": "private notes\n",
	"private/credentials": "token=abc\n",
	"private/data/credentials.bin": "token=abc\n",
	"private/helper.py": 'def load():\n    return open("data/credentials.bin").read()\n',
	"config/credentials.json": '{"key": "secret"}\n',
	"big.parquet": "PAR1",
};

test("a folder can be protected: files of any type in it ask first", async (t) => {
	const { inspect } = setup(t, { ask: ["csv", "private/"] }, WITH_PRIVATE);
	const code = await inspect("write", { path: "x.py", content: 'print(open("private/notes.txt").read())\nopen("private/credentials")\n' });
	assert.deepEqual(code.prompts, [
		"Pi wants to write x.py. The code reads:\n  * private/notes.txt  (private/)  - line 1\n  * private/credentials  (private/)  - line 2",
	]);
	const read = await inspect("read", { path: "private/notes.txt" });
	assert.deepEqual(read.prompts, ["Pi wants to read this protected file:\n  * private/notes.txt  (private/)  - read"]);
	const command = await inspect("bash", { command: "cat private/notes.txt" });
	assert.deepEqual(command.prompts, [
		"Pi wants to run a command that uses protected file(s):\n  Command: cat private/notes.txt\n  * private/notes.txt  (private/)  - command",
	]);
	// A folder is not a file: changing into it, listing it or adding to it reads nothing.
	for (const input of [{ command: "cd private && ls" }, { command: "mkdir -p private/new" }]) {
		const quiet = await inspect("bash", input);
		assert.equal(quiet.prompts.length, 0, JSON.stringify(input));
	}
	// Outside the folder, only protected types count.
	const outside = await inspect("write", { path: "x.py", content: 'open("notes.txt")\nopen("config/credentials.json")\n' });
	assert.equal(outside.prompts.length, 0);
	// One file can be protected by its name, also written with a leading `./`, or by its path alone.
	const named = setup(t, { ask: ["config/credentials.json"] }, WITH_PRIVATE);
	assert.deepEqual((await named.inspect("write", { path: "x.py", content: 'json.load(open("config/credentials.json"))' })).prompts, [
		"Pi wants to write x.py. The code reads:\n  * config/credentials.json  (config/credentials.json)  - line 1",
	]);
	const dotted = setup(t, { ask: ["./config/credentials.json", "private/credentials"] }, WITH_PRIVATE);
	assert.match((await dotted.inspect("read", { path: "config/credentials.json" })).prompts[0] ?? "", /\* config\/credentials\.json  \(\.\/config\/credentials\.json\)  - read/);
	assert.match((await dotted.inspect("read", { path: "private/credentials" })).prompts[0] ?? "", /\* private\/credentials  \(private\/credentials\)  - read/);
	// Its neighbours in the same folder are not covered by the one file's rule.
	assert.equal((await dotted.inspect("read", { path: "private/notes.txt" })).prompts.length, 0);
});

test("what the user set never to be read is blocked without asking", async (t) => {
	const { dir, guard, inspect } = setup(t, { deny: ["parquet", "private/"] }, WITH_PRIVATE);
	const cases: Array<[string, ToolInput, string]> = [
		["write", { path: "x.py", content: 'df = pd.read_parquet("big.parquet")' }, "big.parquet"],
		["edit", { path: "analyze.py", edits: [{ oldText: "import pandas as pd", newText: 'import pandas as pd\nopen("private/credentials")' }] }, "private/credentials"],
		["read", { path: "private/notes.txt" }, "private/notes.txt"],
		["bash", { command: "cat private/credentials" }, "private/credentials"],
		// A command is stopped for the names in it, whatever it does to the files.
		["bash", { command: "cp private/notes.txt private/copy.txt" }, "private/notes.txt, private/copy.txt"],
		// The script lies in the folder, and it reads a file from the folder it runs in.
		["bash", { command: "cd private && python helper.py" }, "private/helper.py, private/data/credentials.bin"],
		// Run from the project folder, the same line in the script names a file outside the folder.
		["bash", { command: "python private/helper.py" }, "private/helper.py"],
	];
	for (const [tool, input, names] of cases) {
		const run = await inspect(tool, input, ALLOW_SESSION);
		assert.equal(run.decision.action, "block", `${tool} ${JSON.stringify(input)}`);
		assert.equal(run.prompts.length, 0, `${tool}: nobody is asked`);
		assert.equal(run.alerts.length, 0, `${tool}: no bell`);
		// The user is told, and so is the model.
		assert.deepEqual(run.notes, [`FileGuard blocked this ${tool} call: it would read ${names}.`]);
		assert.match(run.decision.reason ?? "", /must never be read/);
		assert.match(run.decision.reason ?? "", /Do not try to reach these files another way/);
		assert.match(run.decision.reason ?? "", /change the rule with \/fileguard/);
	}
	// A search of the folder is blocked as well.
	const search = await inspect("grep", { pattern: "x", path: "private" });
	assert.equal(search.prompts.length, 0);
	assert.match(search.decision.reason ?? "", /private\/notes\.txt/);
	// Not even a session approval or the never-ask list gets past it.
	guard.restoreApprovals([canonicalPath(join(dir, "private", "notes.txt"))]);
	assert.equal((await inspect("read", { path: "private/notes.txt" })).decision.action, "block");
	const allowed = setup(t, { deny: ["private/"], allow: ["private/**"] }, WITH_PRIVATE);
	assert.equal((await allowed.inspect("read", { path: "private/notes.txt" })).decision.action, "block");
	// Nor a run without a window that was told to let calls through.
	const headless = setup(t, { deny: ["parquet"], noUi: "allow" }, WITH_PRIVATE);
	assert.equal((await headless.inspect("read", { path: "big.parquet" }, ALLOW_ONCE, false)).decision.action, "block");
	// Files that only ask still ask.
	assert.equal((await inspect("read", { path: "sales.csv" })).prompts.length, 1);
});

test("the strictest rule covers a file", async (t) => {
	const { inspect } = setup(t, { ask: ["csv", "private/"], notify: ["txt"], deny: ["private/credentials"] }, WITH_PRIVATE);
	// A type that only notifies is asked about inside the protected folder.
	const notes = await inspect("read", { path: "private/notes.txt" });
	assert.equal(notes.prompts.length, 1);
	assert.equal(notes.notes.length, 0);
	// A file that is blocked wins over the folder's asking.
	assert.match((await inspect("read", { path: "private/credentials" })).decision.reason ?? "", /must never be read/);
	// Outside the folder, the type only notifies.
	const plain = await inspect("read", { path: "notes.txt" });
	assert.equal(plain.decision.action, "allow");
	assert.deepEqual(plain.notes, ["FileGuard: Pi wants to read this protected file: notes.txt"]);
});

test("switching the asking off does not switch off what is never to be read", async (t) => {
	const code = setup(t, { deny: ["parquet"], shell: "code" }, WITH_PRIVATE);
	assert.match((await code.inspect("bash", { command: "cat big.parquet" })).decision.reason ?? "", /must never be read/);
	assert.equal((await code.inspect("bash", { command: "cat sales.csv" })).prompts.length, 0);
	const off = setup(t, { deny: ["parquet"], shell: "off" }, WITH_PRIVATE);
	assert.equal((await off.inspect("bash", { command: "cat big.parquet" })).decision.action, "block");
	assert.equal((await off.inspect("bash", { command: "python analyze.py" })).prompts.length, 0);
	const direct = setup(t, { deny: ["parquet"], directReads: false }, WITH_PRIVATE);
	assert.equal((await direct.inspect("read", { path: "sales.csv" })).prompts.length, 0);
	assert.equal((await direct.inspect("read", { path: "big.parquet" })).decision.action, "block");
	assert.equal((await direct.inspect("grep", { pattern: "x" })).decision.action, "block");
});

test("a script that imports from a protected folder reads it", async (t) => {
	const files = { "app.py": "from private.helper import load\n", "private/__init__.py": "", "private/helper.py": "" };
	const blocked = setup(t, { deny: ["private/"] }, files);
	assert.match((await blocked.inspect("bash", { command: "python app.py" })).decision.reason ?? "", /private\/__init__\.py, private\/helper\.py must never be read/);
	const asking = setup(t, { ask: ["private/"] }, files);
	assert.deepEqual((await asking.inspect("bash", { command: "python app.py" })).prompts, [
		"Pi wants to run a command that uses protected file(s):\n  Command: python app.py\n" +
			"  * private/__init__.py  (private/)  - app.py: import\n  * private/helper.py  (private/)  - app.py: import",
	]);
});

test("a name rule matches at any depth", async (t) => {
	const { inspect } = setup(t, { deny: ["**/*secret*"] }, { "config/my-secrets.txt": "x", "private/notes.txt": "x", "secret.txt": "x" });
	assert.match((await inspect("read", { path: "config/my-secrets.txt" })).decision.reason ?? "", /must never be read/);
	assert.match((await inspect("read", { path: "secret.txt" })).decision.reason ?? "", /must never be read/);
	assert.equal((await inspect("read", { path: "private/notes.txt" })).decision.action, "allow");
	// Like a protected file type, the rule also catches a name in code for a file that does not exist.
	const written = await inspect("write", { path: "x.py", content: 'open("client_secrets.json")\nopen("secret")\n' });
	assert.match(written.decision.reason ?? "", /client_secrets\.json must never be read/);
	assert.doesNotMatch(written.decision.reason ?? "", /\bsecret must never/);
});

test("a name built from variables is followed to the files it names", async (t) => {
	const { inspect } = setup(t, { ask: ["csv", "private/"] }, WITH_PRIVATE);
	// The whole name is known, so it counts like one that is written out.
	const whole = await inspect("write", { path: "x.py", content: 'folder = "private"\nname = "notes.txt"\nopen(folder + "/" + name)\n' });
	assert.deepEqual(whole.prompts, ["Pi wants to write x.py. The code reads:\n  * private/notes.txt  (private/)  - line 3"]);
	assert.deepEqual(whole.notes, []);
	// The folder is known and the file name is not: the folder counts, and nothing more is reported.
	const part = await inspect("write", { path: "y.py", content: 'folder = "private"\nopen(folder + "/" + name)\n' }, ALLOW_ONCE);
	assert.deepEqual(part.prompts, ["Pi wants to write y.py. The code reads:\n  * private/  (private/)  - line 2"]);
	assert.deepEqual(part.notes, []);
});

test("a read whose name is built at run time is reported, as the setting says", async (t) => {
	const code = { path: "x.py", content: 'open(folder + "/" + name)\n' };
	// By default the user is told, and the call goes ahead.
	const told = setup(t);
	const note = await told.inspect("write", code, BLOCK);
	assert.equal(note.decision.action, "allow");
	assert.deepEqual(note.notes, ['FileGuard cannot tell which file(s) x.py reads: their names are built at run time. line 1: open(folder + "/" + name)']);
	// The user can choose to be asked instead.
	const asked = setup(t, { runtimeNames: "ask" });
	const prompt = await asked.inspect("write", code, BLOCK);
	assert.equal(prompt.decision.action, "block");
	assert.deepEqual(prompt.prompts, [
		'Pi wants to write x.py. The code reads files whose names are built at run time:\n' + '  * open(folder + "/" + name)  (name built at run time)  - line 1',
	]);
	assert.match(prompt.decision.reason ?? "", /cannot tell which files: line 1 \(open\(folder \+ "\/" \+ name\)\)/);
	// To have such code blocked, whatever else would allow it. Or not to be told at all.
	const blocked = setup(t, { runtimeNames: "block" });
	const stopped = await blocked.inspect("write", code, ALLOW_SESSION);
	assert.equal(stopped.decision.action, "block");
	assert.equal(stopped.prompts.length, 0);
	assert.deepEqual(stopped.notes, ['FileGuard blocked this write call: its code reads files whose names are built at run time (line 1 (open(folder + "/" + name))).']);
	const quiet = setup(t, { runtimeNames: "off" });
	const unmentioned = await quiet.inspect("write", code);
	assert.equal(unmentioned.decision.action, "allow");
	assert.deepEqual(unmentioned.notes, []);
});

test("where a name built at run time comes from is said", async (t) => {
	const { inspect } = setup(t, { runtimeNames: "ask" });
	const env = await inspect("write", { path: "x.py", content: 'df = pd.read_csv(os.environ["INPUT"])\n' });
	assert.deepEqual(env.prompts, [
		'Pi wants to write x.py. The code reads files whose names are built at run time:\n' +
			'  * pd.read_csv(os.environ["INPUT"])  (name from an environment variable)  - line 1',
	]);
});

test("code that lists a protected folder counts as reading it", async (t) => {
	const { inspect } = setup(t, { ask: ["csv", "private/"] }, WITH_PRIVATE);
	const code = { path: "x.py", content: 'for f in os.listdir("private"):\n    print(open(f).read())\n' };
	const write = await inspect("write", code);
	assert.deepEqual(write.prompts, ["Pi wants to write x.py. The code reads:\n  * private/  (private/)  - line 1"]);
	// A folder approved for the session covers the files in it.
	const granted = await inspect("write", code, ALLOW_SESSION);
	assert.equal(granted.decision.action, "allow");
	assert.equal((await inspect("read", { path: "private/notes.txt" })).prompts.length, 0);
	// A folder the code does not name can only be reported.
	const unknown = setup(t);
	const run = await unknown.inspect("write", { path: "y.py", content: "for f in os.listdir(folder):\n    open(f)\n" });
	assert.equal(run.decision.action, "allow");
	assert.deepEqual(run.notes, [
		"FileGuard cannot tell which file(s) y.py reads: their names are built at run time. line 1: os.listdir(folder) (lists a folder the code does not name)",
	]);
});

test("a command and a script that read files through variables", async (t) => {
	// A variable in the command itself, in a name without a written-out type.
	const { inspect } = setup(t);
	const command = await inspect("bash", { command: 'cat "$dir/$name"' });
	assert.equal(command.decision.action, "allow");
	assert.deepEqual(command.notes, ["FileGuard cannot tell which file(s) this command reads: their names are built at run time. command: $dir/$name"]);
	// A word that ends in a protected type was already reported as that word, so it is not repeated.
	const typed = await inspect("bash", { command: 'cat "$dir/$name.csv"' }, BLOCK);
	assert.deepEqual(typed.prompts, [
		'Pi wants to run a command that uses protected file(s):\n  Command: cat "$dir/$name.csv"\n  * $dir/$name.csv  (csv, not found)  - command',
	]);
	assert.deepEqual(typed.notes, []);
	// With the asking off for plain commands, a variable is not mentioned either.
	const code = setup(t, { shell: "code" });
	assert.deepEqual((await code.inspect("bash", { command: 'cat "$dir/$name"' })).notes, []);
	// A script Pi did not write is read when a command runs it.
	const scripts = setup(t, {}, { ...PROJECT, "tool.py": 'open(folder + "/" + name)\n' });
	const run = await scripts.inspect("bash", { command: "python tool.py" });
	assert.equal(run.decision.action, "allow");
	assert.deepEqual(run.notes, [
		'FileGuard cannot tell which file(s) this command reads: their names are built at run time. tool.py:1: open(folder + "/" + name)',
	]);
	// A name that a function receives is written out where the function is called.
	assert.deepEqual((await scripts.inspect("write", { path: "ok.py", content: "def load(path):\n    return open(path).read()\n" })).notes, []);
});

test("a file whose name starts with the dot, as .env, is protected by its type, in commands and in code", async (t) => {
	const files = { ...PROJECT, ".env": "SECRET=1\n", "config/.env": "KEY=1\n", "prod.env": "X\n" };
	const { inspect } = setup(t, { ask: ["+env"] }, files);
	// The dot starts the name: nothing comes before it, which used to hide the file.
	assert.deepEqual((await inspect("bash", { command: "cat .env" })).prompts, ["Pi wants to run a command that uses protected file(s):\n  Command: cat .env\n  * .env  (env)  - command"]);
	for (const [tool, input] of [
		["bash", { command: "source .env" }],
		["bash", { command: "docker run --env-file .env app" }],
		["bash", { command: "cd config && cat .env" }],
		["powershell", { command: "Get-Content .env" }],
	] as Array<[string, ToolInput]>) {
		const found = await inspect(tool, input);
		assert.equal(found.decision.action, "block", JSON.stringify(input));
		assert.match(found.prompts[0] ?? "", /\* (config\/)?\.env  \(env\)  - command/);
	}
	assert.deepEqual((await inspect("write", { path: "x.py", content: "print(open('.env').read())\n" })).prompts, ["Pi wants to write x.py. The code reads:\n  * .env  (env)  - line 1"]);
	assert.deepEqual((await inspect("write", { path: "x.py", content: 'subprocess.run("cat .env", shell=True)\n' })).prompts, [
		"Pi wants to write x.py. The code reads:\n  * .env  (env)  - line 1",
	]);
	// A name that the code gives to a variable is still the file.
	assert.deepEqual((await inspect("write", { path: "x.py", content: 'name = ".env"\nprint(open(name).read())\n' })).prompts, [
		"Pi wants to write x.py. The code reads:\n  * .env  (env)  - line 1, line 2",
	]);
	// The type still covers every file that ends in it, and is left as it was.
	assert.deepEqual((await inspect("bash", { command: "cat prod.env" })).prompts[0], "Pi wants to run a command that uses protected file(s):\n  Command: cat prod.env\n  * prod.env  (env)  - command");
	// Dots that are not a name read nothing.
	for (const command of ["ls -a", "cd ..", "cp ../x .", "rm -rf ./build", "python -c 'print(.5)'", "git add ."]) {
		assert.equal((await inspect("bash", { command })).prompts.length, 0, command);
	}
});

test("a file type mentioned as `.csv` is not a read: such a file counts when it is there", async (t) => {
	// In a sentence, a type is written exactly like a file that is only a dot and a type.
	const prose = setup(t);
	assert.equal((await prose.inspect("bash", { command: 'git commit -m "handles .csv and .xlsx files"' })).prompts.length, 0);
	assert.equal((await prose.inspect("write", { path: "x.py", content: 'message = "supports .csv export"\n' })).prompts.length, 0);
	// With the file there, the name is the file, as for any other name.
	const there = setup(t, {}, { ".csv": "a,b\n" });
	assert.match((await there.inspect("bash", { command: 'git commit -m "add .csv"' })).prompts[0] ?? "", /\* \.csv  \(csv\)  - command/);
	// A dotfile that is not there protects nothing yet.
	const missing = setup(t, { ask: ["+env"] });
	assert.equal((await missing.inspect("bash", { command: "cat .env" })).prompts.length, 0);
	// With a folder in front, a name is a name, found or not, as before.
	assert.match((await missing.inspect("bash", { command: "cat ./.env" })).prompts[0] ?? "", /\* \.\/\.env  \(env, not found\)  - command/);
});

test("one file or folder that starts with the dot is protected by a rule", async (t) => {
	const files = { ...PROJECT, ".env": "SECRET=1\n", ".gitignore": "node_modules\n", ".git/config": "[core]\n", "config/.env": "KEY=1\n" };
	// The rule the menu writes for a file of the project folder.
	const one = setup(t, { ask: ["+./.env"] }, files);
	assert.deepEqual((await one.inspect("bash", { command: "cat .env" })).prompts, ["Pi wants to run a command that uses protected file(s):\n  Command: cat .env\n  * .env  (./.env)  - command"]);
	assert.deepEqual((await one.inspect("write", { path: "x.py", content: "open('.env')\n" })).prompts, ["Pi wants to write x.py. The code reads:\n  * .env  (./.env)  - line 1"]);
	// Another file of that name, in a folder, is not that file.
	assert.equal((await one.inspect("bash", { command: "cat config/.env" })).prompts.length, 0);
	// A file with no type of its own, and a folder that starts with the dot.
	const ignored = setup(t, { ask: ["+./.gitignore"] }, files);
	assert.deepEqual((await ignored.inspect("bash", { command: "cat .gitignore" })).prompts[0], "Pi wants to run a command that uses protected file(s):\n  Command: cat .gitignore\n  * .gitignore  (./.gitignore)  - command");
	const git = setup(t, { deny: ["+.git/"] }, files);
	assert.deepEqual((await git.inspect("bash", { command: "cat .git/config" })).notes, ["FileGuard blocked this bash call: it would read .git/config."]);
});

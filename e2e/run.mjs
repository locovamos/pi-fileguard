// End-to-end check of FileGuard inside a real Pi process.
//
//   node e2e/run.mjs            (npm run test:e2e)
//
// Pi is driven through its RPC protocol with a scripted model (scripted-model.ts), in temporary
// project and agent directories, so the user's own ~/.pi is never touched. Pi is found through
// PI_CLI=<path to Pi's cli.js>, or an installed @earendil-works/pi-coding-agent package.
import assert from "node:assert/strict";
import { execSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const VERBOSE = process.env.VERBOSE === "1";
const HERE = dirname(fileURLToPath(import.meta.url));
const GUARD = resolve(HERE, "..", "index.ts");
const SCRIPTED = join(HERE, "scripted-model.ts");

/** Where Pi's command-line entry lives: the file to run with the current Node.js. */
function findPiCli() {
	if (process.env.PI_CLI) return process.env.PI_CLI;
	const manifest = "@earendil-works/pi-coding-agent/package.json";
	const candidates = [];
	try {
		candidates.push(createRequire(import.meta.url).resolve(manifest));
	} catch {
		// Not installed next to this package.
	}
	try {
		candidates.push(join(execSync("npm root -g", { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(), manifest));
	} catch {
		// No npm on PATH.
	}
	for (const candidate of candidates) {
		if (existsSync(candidate)) {
			const bin = JSON.parse(readFileSync(candidate, "utf8")).bin?.pi ?? "dist/bundle/cli.js";
			return join(dirname(candidate), bin);
		}
	}
	console.error("Pi was not found. Set PI_CLI to Pi's cli.js, for example:");
	console.error("  PI_CLI=\"$(npm root -g)/@earendil-works/pi-coding-agent/dist/bundle/cli.js\" npm run test:e2e");
	process.exit(2);
}

const PI_CLI = findPiCli();

const PY = "import pandas as pd\ndf = pd.read_csv('sales.csv')\n";
const EDIT = {
	path: "analyze.py",
	edits: [
		{
			oldText: "import pandas as pd",
			newText: "import pandas as pd\nfrom openpyxl import load_workbook\nwb = load_workbook('data/Customers.xlsx')",
		},
	],
};
const steps = {
	write: (path, content) => [{ tool: "write", args: { path, content } }, { text: "done" }],
	bash: (command) => [{ tool: "bash", args: { command } }, { text: "done" }],
	edit: () => [{ tool: "edit", args: EDIT }, { text: "done" }],
	editFile: (path, oldText, newText) => [{ tool: "edit", args: { path, edits: [{ oldText, newText }] } }, { text: "done" }],
	read: (path) => [{ tool: "read", args: { path } }, { text: "done" }],
	grep: (pattern, path) => [{ tool: "grep", args: { pattern, path } }, { text: "done" }],
	grepWhole: (pattern, glob) => [{ tool: "grep", args: glob === undefined ? { pattern } : { pattern, glob } }, { text: "done" }],
	ps: (command) => [{ tool: "powershell", args: { command } }, { text: "done" }],
};
const SCRIPT = {
	blockwrite: steps.write("analyze.py", PY),
	allowwrite: steps.write("analyze.py", PY),
	harmless: steps.write("hello.py", 'print("hi")\nwith open("notes.txt") as f:\n    pass\n'),
	bashclean: steps.bash("python hello.py"),
	bashok: steps.bash("python analyze.py"),
	editblock: steps.edit(),
	editallow: steps.edit(),
	bashprompt: steps.bash("python analyze.py"),
	readblock: steps.read("report.docx"),
	readallow: steps.read("report.docx"),
	grepblock: steps.grep("north", "sales2.csv"),
	grepwhole: steps.grepWhole("region"),
	grepcode: steps.grepWhole("region", "*.py"),
	notifywrite: steps.write("doc.py", 'from docx import Document\ndoc = Document("report.docx")\n'),
	offwrite: steps.write("more.py", 'import pandas as pd\ndf = pd.read_csv("brand-new-file.csv")\n'),
	readorder: steps.read("data/orders.csv"),
	readsales: steps.read("sales.csv"),
	readsales2: steps.read("sales2.csv"),
	resume: steps.write("again.py", PY),
	resumeother: steps.write("other.py", 'import csv\nrows = list(csv.DictReader(open("sales2.csv")))\n'),
	psblock: steps.ps("Get-Content sales.csv"),
	psclean: steps.ps("Get-Content notes.txt"),
	folderwrite: steps.write("x.py", 'print(open("private/notes.txt").read())\n'),
	folderread: steps.read("private/notes.txt"),
	folderls: steps.bash("cd private && ls"),
	denywrite: steps.write("y.py", 'df = pd.read_parquet("big.parquet")\n'),
	denyread: steps.read("big.parquet"),
	denybash: steps.bash("cat big.parquet"),
	denyscript: steps.bash("cd private && python helper.py"),
	denygrep: steps.grep("token", "private"),
	secretread: steps.read("config/app-secrets.txt"),
	// Code whose file names are built at run time.
	builtwrite: steps.write("built.py", 'open(folder + "/" + name)\n'),
	builtask: steps.write("built2.py", 'open(folder + "/" + name)\n'),
	builtblock: steps.write("built3.py", 'open(folder + "/" + name)\n'),
	builtoff: steps.write("built4.py", 'open(folder + "/" + name)\n'),
	builtenv: steps.write("envread.py", 'import os\nimport pandas as pd\ndf = pd.read_csv(os.environ["INPUT"])\n'),
	builtparam: steps.write("helper.py", "def load(path):\n    with open(path) as f:\n        return f.read()\n"),
	builtknown: steps.write("known.py", 'folder = "private"\nopen(folder + "/" + name)\n'),
	builtfolder: steps.write("list.py", 'import os\nfor f in os.listdir("private"):\n    print(open(f).read())\n'),
	builtbash: steps.bash('cat "$dir/$name"'),
	// A file whose name starts with the dot.
	dotcat: steps.bash("cat .env"),
	dotsource: steps.bash("source .env"),
	dotcode: steps.write("envread2.py", 'print(open(".env").read())\n'),
	dotprose: steps.bash('git commit -m "handles .csv and .xlsx files"'),
	dotdots: steps.bash("ls -a && echo ..."),
	// Writing over a protected file that is there.
	overwritedata: steps.write("sales.csv", "region,amount\nnorth,99\n"),
	overwritenew: steps.write("clean.csv", "region,amount\n"),
	overeditdata: steps.editFile("sales.csv", "north,10", "north,99"),
	overeditnotes: steps.editFile("notes.txt", "plain", "fancy"),
	overredirect: steps.bash("echo extra >> sales.csv"),
	overredirect2: steps.bash("echo extra >> sales2.csv"),
	overmention: steps.bash('echo "saved sales.csv"'),
	overread: steps.read("sales.csv"),
	overreadsales2: steps.read("sales2.csv"),
	overcode: steps.write("clean.py", 'import pandas as pd\ndf = pd.read_csv("sales2.csv")\ndf.to_csv("sales2.csv")\n'),
	overcodenew: steps.write("fresh.py", 'import pandas as pd\npd.DataFrame({"a": [1]}).to_csv("fresh.csv")\n'),
	overheredoc: steps.bash("cat <<'EOF' > sales2.csv\nextra\nEOF"),
	overdeny: steps.write("big.parquet", "replaced\n"),
};
const DEFAULT_ASK = "csv, tsv, xlsx, xlsm, xls, docx, doc";
/** An answer that dismisses the dialog, as Escape does. */
const CANCEL = "<cancel>";

const results = [];
async function scenario(name, fn) {
	try {
		await fn();
		results.push({ name, ok: true });
		console.log(`PASS  ${name}`);
	} catch (error) {
		results.push({ name, ok: false });
		console.log(`FAIL  ${name}\n      ${String(error?.stack ?? error).split("\n").join("\n      ")}`);
	}
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const textOf = (result) =>
	typeof result === "string" ? result : (result?.content ?? []).map((block) => block?.text ?? "").join("");
const settings = (file) => (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : undefined);
const stderrTail = (pi) => pi?.stderr.split("\n").slice(-12).join("\n") ?? "";

/** One Pi process in RPC mode. */
class PiRpc {
	constructor({ project, agentDir, scriptPath, args = [], env = {} }) {
		this.records = [];
		this.answers = [];
		this.unexpected = 0;
		this.waiters = [];
		this.stderr = "";
		this.exit = undefined;
		/** Close Pi's input as soon as the run settles, as a client that is done would. */
		this.stopWhenSettled = false;
		this.project = project;
		this.env = { ...process.env, PI_CODING_AGENT_DIR: agentDir, FG_E2E_SCRIPT: scriptPath, ...env };
		this.spawnArgs = [PI_CLI, "--mode", "rpc", ...args, "-e", GUARD, "-e", SCRIPTED];
	}

	start() {
		this.child = spawn(process.execPath, this.spawnArgs, { cwd: this.project, env: this.env, stdio: ["pipe", "pipe", "pipe"] });
		this.child.stderr.on("data", (chunk) => {
			this.stderr += chunk;
		});
		this.exited = new Promise((resolve) => {
			this.child.on("exit", (code, signal) => {
				this.exit = { code, signal };
				for (const waiter of this.waiters.splice(0)) waiter.reject(new Error(`Pi exited (code=${code}, signal=${signal})`));
				resolve(this.exit);
			});
		});
		let buffer = "";
		this.child.stdout.on("data", (chunk) => {
			buffer += chunk;
			let index;
			while ((index = buffer.indexOf("\n")) >= 0) {
				const line = buffer.slice(0, index);
				buffer = buffer.slice(index + 1);
				this.onRecord(JSON.parse(line));
			}
		});
		return this;
	}

	onRecord(record) {
		this.records.push(record);
		if (record.type === "agent_settled" && this.stopWhenSettled) this.child.stdin.end();
		if (record.type === "extension_ui_request" && (record.method === "select" || record.method === "input")) {
			// Every dialog is answered from the script of the current scenario; a dialog nobody
			// prepared for is dismissed and counted.
			const answer = this.answers.shift();
			record.answered = answer ?? null;
			if (answer === undefined || answer === CANCEL) {
				if (answer === undefined) this.unexpected += 1;
				this.send({ type: "extension_ui_response", id: record.id, cancelled: true });
			} else {
				this.send({ type: "extension_ui_response", id: record.id, value: answer });
			}
		}
		for (const waiter of [...this.waiters]) waiter.check();
	}

	send(record) {
		this.child.stdin.write(JSON.stringify(record) + "\n");
	}

	mark() {
		return this.records.length;
	}

	since(mark) {
		return this.records.slice(mark);
	}

	/** Resolves with the first record since `mark` that passes `predicate`. */
	waitFor(predicate, description, { mark = 0, timeoutMs = 30000 } = {}) {
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.waiters = this.waiters.filter((waiter) => waiter !== entry);
				reject(new Error(`Timed out waiting for ${description}`));
			}, timeoutMs);
			const entry = {
				check: () => {
					const found = this.records.slice(mark).find(predicate);
					if (found) {
						clearTimeout(timer);
						this.waiters = this.waiters.filter((waiter) => waiter !== entry);
						resolve(found);
					}
				},
				reject,
			};
			this.waiters.push(entry);
			entry.check();
		});
	}

	/** Starts and waits until Pi answers its first command. */
	async ready() {
		this.start();
		this.send({ id: "state", type: "get_state" });
		await this.waitFor((record) => record.type === "response" && record.id === "state", "Pi's first response", {
			mark: this.mark(),
			timeoutMs: 40000,
		});
		return this;
	}

	async stop() {
		if (this.exit) return this.exit;
		if (!this.child.stdin.writableEnded) this.child.stdin.end();
		const timer = setTimeout(() => this.child.kill(), 5000);
		const exit = await this.exited;
		clearTimeout(timer);
		return exit;
	}
}

const ui = (records, method) => records.filter((record) => record.type === "extension_ui_request" && record.method === method);

let counter = 0;
/** Sends a prompt (or slash command) and returns what Pi reported until it settled. */
async function prompt(pi, message, answers = []) {
	const mark = pi.mark();
	pi.answers.push(...answers);
	const id = `prompt-${++counter}`;
	pi.send({ id, type: "prompt", message });
	const response = await pi.waitFor((record) => record.type === "response" && record.id === id, `the response to ${id}`, {
		mark,
		timeoutMs: 20000,
	});
	assert.equal(response.success, true, `prompt was rejected: ${response.error}`);
	if (response.data?.disposition !== "handled") {
		await pi.waitFor((record) => record.type === "agent_settled", "agent_settled", { mark });
	}
	await sleep(150);
	const records = pi.since(mark);
	return {
		response,
		selects: ui(records, "select"),
		notifies: ui(records, "notify"),
		widgets: ui(records, "setWidget"),
		tools: records.filter((record) => record.type === "tool_execution_end"),
	};
}

const created = [];
function tempDir(prefix, make) {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	created.push(dir);
	make(dir);
	return dir;
}

/** A project with a few protected and unprotected files, a private folder and a file of a type nobody protects by default. */
const makeProject = () =>
	tempDir("fg-e2e-project-", (dir) => {
		mkdirSync(join(dir, "data"));
		mkdirSync(join(dir, "private", "data"), { recursive: true });
		writeFileSync(join(dir, "sales.csv"), "region,amount\nnorth,10\n");
		writeFileSync(join(dir, "sales2.csv"), "region,amount\nsouth,20\n");
		writeFileSync(join(dir, "notes.txt"), "plain notes\n");
		writeFileSync(join(dir, "report.docx"), "dummy docx content\n");
		writeFileSync(join(dir, "data", "Customers.xlsx"), "dummy xlsx content\n");
		writeFileSync(join(dir, "data", "orders.csv"), "id,item\n1,widget\n");
		mkdirSync(join(dir, "config"), { recursive: true });
		writeFileSync(join(dir, "config", "app-secrets.txt"), "key=abc\n");
		writeFileSync(join(dir, "big.parquet"), "dummy parquet content\n");
		writeFileSync(join(dir, "private", "notes.txt"), "private notes\n");
		writeFileSync(join(dir, "private", "data", "credentials.bin"), "token=abc\n");
		writeFileSync(join(dir, "private", "helper.py"), 'print(open("data/credentials.bin").read())\n');
	});

/** An isolated agent directory that uses the scripted model. */
const makeAgent = (extra = {}) =>
	tempDir("fg-e2e-agent-", (dir) => {
		writeFileSync(join(dir, "settings.json"), JSON.stringify({ defaultProvider: "scripted", defaultModel: "scripted-1" }));
		if (Object.keys(extra).length > 0) writeFileSync(join(dir, "fileguard.json"), JSON.stringify(extra));
	});

/** A one-shot Pi run without a window (print mode). */
async function runPrint(project, agentDir, scriptPath, env, label) {
	const child = spawn(process.execPath, [PI_CLI, "--print", "-e", GUARD, "-e", SCRIPTED, label], {
		cwd: project,
		env: { ...process.env, PI_CODING_AGENT_DIR: agentDir, FG_E2E_SCRIPT: scriptPath, ...env },
		stdio: ["ignore", "pipe", "pipe"],
	});
	let stdout = "";
	let stderr = "";
	child.stdout.on("data", (chunk) => (stdout += chunk));
	child.stderr.on("data", (chunk) => (stderr += chunk));
	const timer = setTimeout(() => child.kill(), 60000);
	const code = await new Promise((resolve) => child.on("exit", resolve));
	clearTimeout(timer);
	return { code, stdout, stderr };
}

const base = tempDir("fg-e2e-base-", () => undefined);
const scriptPath = join(base, "script.json");
writeFileSync(scriptPath, JSON.stringify(SCRIPT));

// ---------------------------------------------------------------------------
// Interactive scenarios, one Pi process
// ---------------------------------------------------------------------------
const project = makeProject();
const agentDir = makeAgent();
let pi;
try {
	// grep is not among every installation's default tools, so it is switched on for the run.
	pi = await new PiRpc({ project, agentDir, scriptPath, args: ["--tools", "read,bash,edit,write,grep"] }).ready();

	await scenario("a blocked write leaves no file and explains why to the model", async () => {
		const run = await prompt(pi, "blockwrite", ["Block"]);
		assert.equal(run.selects.length, 1);
		assert.match(run.selects[0].title, /^Pi wants to write analyze\.py\. The code reads:/);
		assert.match(run.selects[0].title, /sales\.csv\s+\(csv\)/);
		assert.deepEqual(run.selects[0].options, ["Allow once", "Allow for this session", "Block"]);
		assert.equal(existsSync(join(project, "analyze.py")), false, "analyze.py must not exist");
		assert.equal(run.tools.length, 1);
		assert.equal(run.tools[0].isError, true);
		assert.match(textOf(run.tools[0].result), /FileGuard: the user did not allow this call\. It would read protected file\(s\): sales\.csv/);
	});

	await scenario("'Allow for this session' writes the file and remembers the approval", async () => {
		const run = await prompt(pi, "allowwrite", ["Allow for this session"]);
		assert.equal(run.selects.length, 1);
		assert.equal(run.tools[0].isError, false);
		assert.equal(readFileSync(join(project, "analyze.py"), "utf8"), PY);
	});

	await scenario("code that touches no protected file is written without a prompt", async () => {
		const run = await prompt(pi, "harmless");
		assert.equal(run.selects.length, 0, JSON.stringify(run.selects));
		assert.equal(existsSync(join(project, "hello.py")), true);
	});

	await scenario("a command without protected files runs without a prompt", async () => {
		const run = await prompt(pi, "bashclean");
		assert.equal(run.selects.length, 0, JSON.stringify(run.selects));
		assert.equal(run.tools.length, 1);
		assert.doesNotMatch(textOf(run.tools[0].result), /FileGuard/);
	});

	await scenario("a command reading a file approved for the session runs without a prompt", async () => {
		const run = await prompt(pi, "bashok");
		assert.equal(run.selects.length, 0, JSON.stringify(run.selects));
		assert.equal(run.tools.length, 1);
		assert.doesNotMatch(textOf(run.tools[0].result), /FileGuard/);
	});

	await scenario("a blocked edit leaves the file unchanged", async () => {
		const run = await prompt(pi, "editblock", ["Block"]);
		assert.equal(run.selects.length, 1);
		assert.match(run.selects[0].title, /^Pi wants to edit analyze\.py\. The new code reads:/);
		assert.match(run.selects[0].title, /Customers\.xlsx/);
		assert.equal(readFileSync(join(project, "analyze.py"), "utf8"), PY);
	});

	await scenario("'Allow once' applies the edit", async () => {
		const run = await prompt(pi, "editallow", ["Allow once"]);
		assert.equal(run.selects.length, 1);
		assert.match(readFileSync(join(project, "analyze.py"), "utf8"), /openpyxl/);
	});

	await scenario("running the edited script asks about the file that was allowed only once", async () => {
		const run = await prompt(pi, "bashprompt", ["Block"]);
		assert.equal(run.selects.length, 1);
		assert.match(run.selects[0].title, /^Pi wants to run a command that uses protected file\(s\):/);
		assert.match(run.selects[0].title, /Customers\.xlsx/);
		assert.doesNotMatch(run.selects[0].title, /sales\.csv/, "sales.csv is approved for the session");
		assert.match(run.selects[0].title, /Command: python analyze\.py/);
		assert.equal(run.tools[0].isError, true);
	});

	await scenario("a blocked read returns an error instead of the content", async () => {
		const run = await prompt(pi, "readblock", ["Block"]);
		assert.equal(run.selects.length, 1);
		assert.equal(run.selects[0].title, "Pi wants to read this protected file:\n  * report.docx  (docx)  - read");
		assert.equal(run.tools[0].isError, true);
		assert.doesNotMatch(textOf(run.tools[0].result), /dummy docx content/);
	});

	await scenario("an allowed read returns the content", async () => {
		const run = await prompt(pi, "readallow", ["Allow once"]);
		assert.equal(run.selects.length, 1);
		assert.equal(run.tools[0].isError, false);
		assert.match(textOf(run.tools[0].result), /dummy docx content/);
	});

	await scenario("grep on a protected file asks first", async () => {
		const run = await prompt(pi, "grepblock", ["Block"]);
		assert.equal(run.selects.length, 1);
		assert.equal(run.selects[0].title, "Pi wants to search protected file(s) with grep:\n  * sales2.csv  (csv)  - grep");
		assert.equal(run.tools[0].isError, true);
	});

	await scenario("a search of the whole project asks about the protected files it would read", async () => {
		const run = await prompt(pi, "grepwhole", ["Block"]);
		assert.equal(run.selects.length, 1);
		const [heading, folder, ...listed] = run.selects[0].title.split("\n");
		assert.equal(heading, "Pi wants to search a folder that contains protected file(s):");
		assert.equal(folder, "  Folder: (the project folder)");
		// sales.csv is approved for this session, so it is not asked about again.
		assert.deepEqual(
			listed.map((line) => line.replace(/^\s*\* /, "").replace(/  - grep$/, "")).sort(),
			["data/Customers.xlsx  (xlsx)", "data/orders.csv  (csv)", "report.docx  (docx)", "sales2.csv  (csv)"],
		);
		assert.equal(run.tools[0].isError, true);
		assert.match(textOf(run.tools[0].result), /A search limited to other files, for example with the glob `\*\.py`, does not touch them\./);
		// The same search limited to code files runs without a prompt.
		const narrowed = await prompt(pi, "grepcode");
		assert.equal(narrowed.selects.length, 0);
		assert.equal(narrowed.tools[0].isError, false, textOf(narrowed.tools[0].result));
	});

	await scenario("/fileguard status shows the settings and the session's approvals", async () => {
		const run = await prompt(pi, "/fileguard status");
		assert.equal(run.response.data?.disposition, "handled", JSON.stringify(run.response));
		assert.deepEqual(run.widgets.at(-1)?.widgetLines ?? [], [
			"FileGuard is ON",
			`Ask before reading: ${DEFAULT_ASK}`,
			"Always block: (none)",
			"Notify only: (none)",
			"Never ask for: (none)",
			"Direct reads: on   Overwrites: on   Shell commands: all   Import levels: 1",
			"Bell: on   Desktop: off   Without a window: block",
			"Names built at run time: notify",
			"Approved this session: 1 path(s)",
		]);
	});

	await scenario("/fileguard add protects another file type and saves it", async () => {
		const run = await prompt(pi, "/fileguard add pdf");
		assert.equal(run.notifies.at(-1)?.message, "FileGuard asks before reading: pdf");
		assert.match(settings(join(agentDir, "fileguard.json")).ask.join(","), /pdf$/);
	});

	await scenario("/fileguard notify makes a file type notify-only", async () => {
		const run = await prompt(pi, "/fileguard notify docx");
		assert.equal(run.notifies.at(-1)?.message, "FileGuard only notifies about: docx");
		const written = await prompt(pi, "notifywrite");
		assert.equal(written.selects.length, 0, "notify-only types never prompt");
		const notes = written.notifies.filter((note) => /report\.docx/.test(note.message));
		assert.equal(notes.length, 1);
		assert.equal(notes[0].notifyType, "warning");
		assert.equal(existsSync(join(project, "doc.py")), true);
	});

	await scenario("/fileguard off stops the prompts; /fileguard on resumes them", async () => {
		await prompt(pi, "/fileguard off");
		const off = await prompt(pi, "offwrite");
		assert.equal(off.selects.length, 0);
		assert.equal(existsSync(join(project, "more.py")), true);
		await prompt(pi, "/fileguard on");
		const on = await prompt(pi, "readorder", ["Block"]);
		assert.equal(on.selects.length, 1);
	});

	await scenario("dismissing the dialog (Escape) blocks the call", async () => {
		const run = await prompt(pi, "readorder", [CANCEL]);
		assert.equal(run.selects.length, 1);
		assert.equal(run.tools[0].isError, true);
		assert.doesNotMatch(textOf(run.tools[0].result), /id,item/);
	});

	await scenario("/fileguard allow never asks for a path again", async () => {
		const allowed = await prompt(pi, "/fileguard allow sales2.csv");
		assert.equal(allowed.notifies.at(-1)?.message, "FileGuard never asks for paths matching: sales2.csv");
		assert.deepEqual(settings(join(agentDir, "fileguard.json")).allow, ["sales2.csv"]);
		const run = await prompt(pi, "readsales2");
		assert.equal(run.selects.length, 0);
		assert.match(textOf(run.tools[0].result), /south,20/);
	});

	await scenario("/fileguard forget drops the session's approvals", async () => {
		const forgotten = await prompt(pi, "/fileguard forget");
		assert.equal(forgotten.notifies.at(-1)?.message, "FileGuard forgot 1 approval(s).");
		const run = await prompt(pi, "bashok", ["Block"]);
		assert.equal(run.selects.length, 1);
		assert.match(run.selects[0].title, /sales\.csv/);
	});

	await scenario("no dialog was ever shown without an answer prepared", async () => {
		assert.equal(pi.unexpected, 0);
		assert.equal(pi.exit, undefined, "Pi exited early");
	});
} catch (error) {
	await scenario("the interactive scenarios ran to the end", async () => {
		throw error;
	});
} finally {
	if (pi) await pi.stop();
	if (results.some((result) => !result.ok) || VERBOSE) console.log("------ Pi stderr (tail) ------\n" + stderrTail(pi));
}

// ---------------------------------------------------------------------------
// The interactive menu behind `/fileguard` with no arguments
// ---------------------------------------------------------------------------
const menuProject = makeProject();
const menuAgent = makeAgent();
let menu;
try {
	await scenario("/fileguard opens a menu that changes the settings step by step", async () => {
		menu = await new PiRpc({ project: menuProject, agentDir: menuAgent, scriptPath }).ready();
		const mark = menu.mark();
		menu.answers.push(
			"Protect files…",
			"pdf parquet, json",
			"Ask me first",
			// A file that is protected already shows how it is treated now, marked.
			"Protect files…",
			"parquet",
			"Always block, without asking",
			// A folder that is new has no mark to show.
			"Protect files…",
			"private/",
			"Always block, without asking",
			"Change how FileGuard behaves…",
			"Shell commands: every protected file named is checked",
			"Only commands that run code, such as python script.py",
			"Files imported by a script: checked 1 level deep",
			"3 levels deep",
			"Back",
			"Stop protecting files…",
			"csv  (asks first)",
			// A file or folder picked from a list of the project, instead of typed.
			"Pick a file or folder in this project…",
			"▸ config",
			"▸ this folder",
			"Always block, without asking",
			"Close",
		);
		menu.send({ id: "menu", type: "prompt", message: "/fileguard" });
		const response = await menu.waitFor((record) => record.type === "response" && record.id === "menu", "the menu to close", {
			mark,
			timeoutMs: 20000,
		});
		assert.equal(response.data?.disposition, "handled", JSON.stringify(response));
		const requests = menu.since(mark).filter((record) => record.type === "extension_ui_request");
		const selects = requests.filter((record) => record.method === "select");
		const inputs = requests.filter((record) => record.method === "input");
		const notes = requests.filter((record) => record.method === "notify").map((record) => record.message);

		// The first page: a heading of three lines and entries that say what they do in plain words.
		assert.equal(selects[0].title, "FileGuard is ON\nAsk before reading: csv, tsv, xlsx, xlsm, xls, docx, doc\nAlways block: (none) · Notify only: (none)");
		assert.deepEqual(selects[0].options, [
			"Protect files…",
			"Pick a file or folder in this project…",
			"Stop protecting files…",
			"Never ask about a file or folder…",
			"Change how FileGuard behaves…",
			"Turn FileGuard off",
			"Close",
		]);
		// Protecting asks which files, then how they are treated.
		assert.equal(inputs[0].title, "Which files should FileGuard protect?");
		assert.equal(inputs[0].placeholder, "pdf parquet private/");
		assert.equal(selects[1].title, "When Pi wants to read pdf, parquet, json:");
		assert.deepEqual(selects[1].options, ["Ask me first", "Only notify me, and let Pi go ahead", "Always block, without asking", "Back"]);
		assert.match(selects[2].title, /Ask before reading: csv, tsv, xlsx, xlsm, xls, docx, doc, pdf, parquet, json/);
		// A file that is protected already shows how it is treated now, marked; a new one has nothing to mark.
		assert.equal(selects[3].title, "When Pi wants to read parquet:");
		assert.equal(selects[3].options[0], "Ask me first  (now)");
		assert.match(selects[4].title, /Always block: parquet · Notify only: \(none\)/);
		assert.equal(selects[5].title, "When Pi wants to read private/:");
		assert.deepEqual(selects[5].options, ["Ask me first", "Only notify me, and let Pi go ahead", "Always block, without asking", "Back"]);
		assert.match(
			selects[6].title,
			/Ask before reading: csv, tsv, xlsx, xlsm, xls, docx, doc, pdf, json\nAlways block: parquet, private\/ · Notify only: \(none\)/,
		);
		// The behaviour page: each line shows its value in words, and choosing it opens its possible values.
		assert.equal(selects[7].title, "How should FileGuard behave? Choose a line to change it.");
		assert.ok(selects[7].options.includes("Shell commands: every protected file named is checked"));
		assert.equal(selects[8].title, "Which shell commands should be checked for protected files?");
		assert.deepEqual(selects[8].options, [
			"Every command that names a protected file, even to copy it  (now)",
			"Only commands that run code, such as python script.py",
			"None",
			"Back",
		]);
		assert.ok(selects[9].options.includes("Shell commands: only the code they run is checked"));
		assert.equal(selects[10].title, "How far should FileGuard follow the files a script imports?");
		assert.ok(selects[11].options.includes("Files imported by a script: checked 3 levels deep"));
		// Back returns to the first page, where a rule can be dropped by picking it.
		assert.match(selects[12].title, /^FileGuard is ON/);
		assert.equal(selects[13].title, "Stop protecting which files?");
		for (const rule of ["csv  (asks first)", "pdf  (asks first)", "json  (asks first)", "parquet  (always blocks)", "private/  (always blocks)", "Back"]) {
			assert.ok(selects[13].options.includes(rule), rule);
		}
		assert.match(selects[14].title, /Ask before reading: tsv, xlsx, xlsm, xls, docx, doc, pdf, json/);
		// The picker lists the project: folders first, then files, each saying how it is treated now.
		// csv was dropped from the asked list above, so the two .csv files show no treatment.
		const root = basename(menuProject);
		assert.equal(selects[15].title, `In ${root}/:`);
		assert.deepEqual(selects[15].options, [
			"▸ config",
			"▸ data",
			"▸ private  (always blocks)",
			"▯ big.parquet  (always blocks)",
			"▯ notes.txt",
			"▯ report.docx  (asks first)",
			"▯ sales.csv",
			"▯ sales2.csv",
			"Back",
		]);
		assert.equal(selects[16].title, `In ${root}/config/:`);
		assert.deepEqual(selects[16].options, ["▸ this folder", "↰ ..", "▯ app-secrets.txt", "Back"]);
		assert.equal(selects[17].title, "When Pi wants to read config/:");
		assert.deepEqual(selects[17].options, ["Ask me first", "Only notify me, and let Pi go ahead", "Always block, without asking", "Back"]);
		assert.match(selects[18].title, /Always block: parquet, private\/, config\/ · Notify only: \(none\)/);
		assert.equal(selects.length, 19, JSON.stringify(selects.map((record) => record.title.split("\n")[0])));
		assert.equal(inputs.length, 3);
		assert.deepEqual(notes, [
			"FileGuard asks before reading: pdf, parquet, json",
			"FileGuard now always blocks: parquet",
			"FileGuard now always blocks: private/",
			"FileGuard now inspects the code in shell commands.",
			"FileGuard now follows 3 level(s) of local imports.",
			"FileGuard no longer protects: csv",
			"FileGuard now always blocks: config/",
		]);
		// Only what changed is written.
		assert.deepEqual(settings(join(menuAgent, "fileguard.json")), {
			ask: ["tsv", "xlsx", "xlsm", "xls", "docx", "doc", "pdf", "json"],
			deny: ["parquet", "private/", "config/"],
			shell: "code",
			followImports: 3,
		});
		// The changes took effect.
		const status = await prompt(menu, "/fileguard status");
		const lines = status.widgets.filter((record) => record.widgetLines).at(-1).widgetLines;
		assert.equal(lines[2], "Always block: parquet, private/, config/");
		assert.match(lines[5], /Shell commands: code   Import levels: 3/);
	});
	if (results.some((result) => !result.ok) || VERBOSE) console.log("------ Pi stderr (tail) ------\n" + stderrTail(menu));
} catch (error) {
	await scenario("the menu scenario ran to the end", async () => {
		throw error;
	});
} finally {
	await menu?.stop();
}

// ---------------------------------------------------------------------------
// A folder protected by its path, and file types or folders that are always blocked
// ---------------------------------------------------------------------------
const ruleProject = makeProject();
const ruleAgent = makeAgent();
let rules;
try {
	await scenario("/fileguard add protects a whole folder, whatever the type of its files", async () => {
		rules = await new PiRpc({ project: ruleProject, agentDir: ruleAgent, scriptPath, args: ["--tools", "read,bash,edit,write,grep"] }).ready();
		const added = await prompt(rules, "/fileguard add private/");
		assert.equal(added.notifies.at(-1)?.message, "FileGuard asks before reading: private/");
		const code = await prompt(rules, "folderwrite", ["Block"]);
		assert.equal(code.selects.length, 1);
		assert.equal(code.selects[0].title, "Pi wants to write x.py. The code reads:\n  * private/notes.txt  (private/)  - line 1");
		assert.equal(existsSync(join(ruleProject, "x.py")), false);
		const read = await prompt(rules, "folderread", ["Allow once"]);
		assert.equal(read.selects[0].title, "Pi wants to read this protected file:\n  * private/notes.txt  (private/)  - read");
		assert.match(textOf(read.tools[0].result), /private notes/);
		// Listing the folder is not reading a file in it.
		const listed = await prompt(rules, "folderls");
		assert.equal(listed.selects.length, 0, JSON.stringify(listed.selects));
		assert.equal(listed.tools[0].isError, false, textOf(listed.tools[0].result));
	});

	await scenario("/fileguard deny blocks without a prompt and tells the user and the model why", async () => {
		const denied = await prompt(rules, "/fileguard deny parquet private/");
		assert.equal(denied.notifies.at(-1)?.message, "FileGuard now always blocks: parquet, private/");
		const cases = [
			["denywrite", "this write call: it would read big.parquet"],
			["denyread", "this read call: it would read big.parquet"],
			["denybash", "this bash call: it would read big.parquet"],
			// The script lies in the folder; the file it reads lies in the folder it runs in.
			["denyscript", "this bash call: it would read private/helper.py, private/data/credentials.bin"],
		];
		for (const [label, expected] of cases) {
			// No answer is prepared: a dialog here would be counted as unexpected.
			const run = await prompt(rules, label);
			assert.equal(run.selects.length, 0, `${label}: nobody is asked`);
			assert.equal(run.tools.length, 1, label);
			assert.equal(run.tools[0].isError, true, `${label}: the call must fail`);
			assert.doesNotMatch(textOf(run.tools[0].result), /dummy parquet content|token=abc/, `${label}: no content`);
			assert.match(textOf(run.tools[0].result), /FileGuard: .*must never be read/, label);
			assert.equal(
				run.notifies.find((note) => /^FileGuard blocked this/.test(note.message))?.message,
				`FileGuard blocked ${expected}.`,
				label,
			);
		}
		assert.equal(existsSync(join(ruleProject, "y.py")), false, "y.py must not exist");
		// A search of the folder is blocked like a read.
		const search = await prompt(rules, "denygrep");
		assert.equal(search.selects.length, 0, JSON.stringify(search.selects));
		assert.equal(search.tools[0].isError, true);
		assert.match(search.notifies.find((note) => /^FileGuard blocked this grep call/.test(note.message))?.message ?? "", /private\/notes\.txt/);
		// Files that only ask still ask.
		const asked = await prompt(rules, "readsales", ["Block"]);
		assert.equal(asked.selects.length, 1);
		// The settings show all three levels. "Allow once" above is not an approval of the session.
		const status = await prompt(rules, "/fileguard status");
		assert.deepEqual(status.widgets.at(-1)?.widgetLines ?? [], [
			"FileGuard is ON",
			`Ask before reading: ${DEFAULT_ASK}`,
			"Always block: parquet, private/",
			"Notify only: (none)",
			"Never ask for: (none)",
			"Direct reads: on   Overwrites: on   Shell commands: all   Import levels: 1",
			"Bell: on   Desktop: off   Without a window: block",
			"Names built at run time: notify",
			"Approved this session: 0 path(s)",
		]);
		// The folder moved from the list it asks about to the list it blocks.
		assert.deepEqual(settings(join(ruleAgent, "fileguard.json")), { ask: DEFAULT_ASK.split(", "), deny: ["parquet", "private/"] });
	});

	await scenario("/fileguard remove lifts a folder rule and a blocked type", async () => {
		const removed = await prompt(rules, "/fileguard remove private/ parquet");
		assert.equal(removed.notifies.at(-1)?.message, "FileGuard no longer protects: private/, parquet");
		const read = await prompt(rules, "folderread");
		assert.equal(read.selects.length, 0, JSON.stringify(read.selects));
		assert.match(textOf(read.tools[0].result), /private notes/);
		const written = await prompt(rules, "denywrite");
		assert.equal(written.selects.length, 0);
		assert.equal(existsSync(join(ruleProject, "y.py")), true);
		assert.deepEqual(settings(join(ruleAgent, "fileguard.json")), { ask: DEFAULT_ASK.split(", "), deny: [] });
	});

	await scenario("/fileguard deny takes a pattern: every file whose name fits it is blocked, in any folder", async () => {
		const added = await prompt(rules, "/fileguard deny **/*secret*");
		assert.equal(added.notifies.at(-1)?.message, "FileGuard now always blocks: **/*secret*");
		const blocked = await prompt(rules, "secretread");
		assert.equal(blocked.selects.length, 0, JSON.stringify(blocked.selects));
		assert.equal(blocked.tools[0].isError, true);
		assert.doesNotMatch(textOf(blocked.tools[0].result), /key=abc/);
		assert.equal(
			blocked.notifies.find((note) => /^FileGuard blocked this/.test(note.message))?.message,
			"FileGuard blocked this read call: it would read config/app-secrets.txt.",
		);
		// A file whose name does not fit the pattern is not touched by it.
		const other = await prompt(rules, "folderread");
		assert.equal(other.selects.length, 0, JSON.stringify(other.selects));
		assert.match(textOf(other.tools[0].result), /private notes/);
	});

	await scenario("code that reads files whose names it builds at run time is reported, and goes ahead", async () => {
		const plain = await prompt(rules, "builtwrite");
		assert.equal(plain.selects.length, 0, JSON.stringify(plain.selects));
		assert.equal(existsSync(join(ruleProject, "built.py")), true);
		const warning = plain.notifies.find((note) => /^FileGuard cannot tell which file/.test(note.message));
		assert.equal(warning?.message, 'FileGuard cannot tell which file(s) built.py reads: their names are built at run time. line 1: open(folder + "/" + name)');
		assert.equal(warning?.notifyType, "warning");
		// Where the name comes from is said.
		const env = await prompt(rules, "builtenv");
		assert.match(
			env.notifies.find((note) => /cannot tell which file/.test(note.message))?.message ?? "",
			/line 3: pd\.read_csv\(os\.environ\["INPUT"\]\) \(name from an environment variable\)/,
		);
		// A name that a function receives is written out where the function is called: nothing to report.
		const helper = await prompt(rules, "builtparam");
		assert.equal(existsSync(join(ruleProject, "helper.py")), true);
		assert.equal(helper.notifies.filter((note) => /FileGuard/.test(note.message)).length, 0, JSON.stringify(helper.notifies));
	});

	await scenario("/fileguard runtime asks about, blocks, or leaves alone names built at run time", async () => {
		const asked = await prompt(rules, "/fileguard runtime ask");
		assert.equal(asked.notifies.at(-1)?.message, "FileGuard now asks about code that reads files whose names are built at run time.");
		const dialog = await prompt(rules, "builtask", ["Block"]);
		assert.equal(dialog.selects.length, 1);
		assert.equal(
			dialog.selects[0].title,
			'Pi wants to write built2.py. The code reads files whose names are built at run time:\n  * open(folder + "/" + name)  (name built at run time)  - line 1',
		);
		assert.equal(existsSync(join(ruleProject, "built2.py")), false);

		await prompt(rules, "/fileguard runtime block");
		const stopped = await prompt(rules, "builtblock");
		assert.equal(stopped.selects.length, 0, JSON.stringify(stopped.selects));
		assert.equal(existsSync(join(ruleProject, "built3.py")), false);
		assert.equal(
			stopped.notifies.find((note) => /^FileGuard blocked this write call/.test(note.message))?.message,
			'FileGuard blocked this write call: its code reads files whose names are built at run time (line 1 (open(folder + "/" + name))).',
		);
		assert.match(textOf(stopped.tools[0].result), /names are not written in the code is not allowed/);

		const off = await prompt(rules, "/fileguard runtime off");
		assert.match(off.notifies.at(-1)?.message ?? "", /now says nothing about/);
		const ignored = await prompt(rules, "builtoff");
		assert.equal(ignored.notifies.filter((note) => /FileGuard/.test(note.message)).length, 0, JSON.stringify(ignored.notifies));
		assert.equal(existsSync(join(ruleProject, "built4.py")), true);
		// The setting is shown with the others.
		await prompt(rules, "/fileguard runtime notify");
		const status = await prompt(rules, "/fileguard status");
		assert.equal(status.widgets.at(-1)?.widgetLines[7], "Names built at run time: notify");
	});

	await scenario("a folder variable is followed, and listing a protected folder counts as reading it", async () => {
		const added = await prompt(rules, "/fileguard add private/");
		assert.equal(added.notifies.at(-1)?.message, "FileGuard asks before reading: private/");
		const known = await prompt(rules, "builtknown", ["Block"]);
		assert.equal(known.selects.length, 1);
		assert.equal(known.selects[0].title, "Pi wants to write known.py. The code reads:\n  * private/  (private/)  - line 2");
		// The folder is asked about, so the file name is not reported on its own.
		assert.equal(known.notifies.filter((note) => /cannot tell which file/.test(note.message)).length, 0);
		const listing = await prompt(rules, "builtfolder", ["Allow once"]);
		assert.equal(listing.selects.length, 1);
		assert.equal(listing.selects[0].title, "Pi wants to write list.py. The code reads:\n  * private/  (private/)  - line 2");
		// A variable in a command is reported like one in code.
		const command = await prompt(rules, "builtbash");
		assert.equal(command.selects.length, 0, JSON.stringify(command.selects));
		assert.equal(
			command.notifies.find((note) => /cannot tell which file/.test(note.message))?.message,
			'FileGuard cannot tell which file(s) this command reads: their names are built at run time. command: $dir/$name',
		);
	});

	await scenario("no dialog was ever shown without an answer prepared (folder rules)", async () => {
		assert.equal(rules.unexpected, 0);
		assert.equal(rules.exit, undefined, "Pi exited early");
	});
} catch (error) {
	await scenario("the folder-rule scenarios ran to the end", async () => {
		throw error;
	});
} finally {
	await rules?.stop();
	if (results.some((result) => !result.ok) || VERBOSE) console.log("------ Pi stderr (tail) ------\n" + stderrTail(rules));
}

// ---------------------------------------------------------------------------
// Approvals survive a resumed session
// ---------------------------------------------------------------------------
const sessionDir = join(base, "sessions");
mkdirSync(sessionDir);
const resumeProject = makeProject();
const resumeAgent = makeAgent();
const sessionArgs = ["--session-dir", sessionDir];
let first;
let second;
try {
	await scenario("a session approval is restored when the session resumes", async () => {
		first = await new PiRpc({ project: resumeProject, agentDir: resumeAgent, scriptPath, args: sessionArgs }).ready();
		// Pi's input is closed the moment the run settles. Node on Windows now and then aborts while
		// closing its own handles when it is closed a little later (a libuv assertion, 0xC0000409),
		// with or without FileGuard loaded. That happens after the session is saved, so it is only
		// reported; the resumed session below decides whether the test passes.
		first.stopWhenSettled = true;
		const granted = await prompt(first, "resume", ["Allow for this session"]);
		assert.equal(granted.selects.length, 1);
		const exit = await first.stop();
		if (exit.code !== 0) console.log(`      note: Pi exited with code ${exit.code} after the first run`);

		second = await new PiRpc({ project: resumeProject, agentDir: resumeAgent, scriptPath, args: [...sessionArgs, "--continue"] }).ready();
		const again = await prompt(second, "resume");
		assert.equal(again.selects.length, 0, "sales.csv was approved for the session");
		assert.equal(existsSync(join(resumeProject, "again.py")), true);
		const other = await prompt(second, "resumeother", ["Block"]);
		assert.equal(other.selects.length, 1, "other files still ask");
	});
} catch (error) {
	await scenario("the resumed-session scenarios ran to the end", async () => {
		throw error;
	});
} finally {
	await first?.stop();
	await second?.stop();
	if (results.some((result) => !result.ok) || VERBOSE) console.log("------ Pi stderr (tail) ------\n" + stderrTail(second ?? first));
}

// ---------------------------------------------------------------------------
// Approvals survive /reload
// ---------------------------------------------------------------------------
const reloadProject = makeProject();
const reloadAgent = makeAgent();
let reloaded;
try {
	await scenario("a session approval survives /reload", async () => {
		reloaded = await new PiRpc({ project: reloadProject, agentDir: reloadAgent, scriptPath }).ready();
		const granted = await prompt(reloaded, "allowwrite", ["Allow for this session"]);
		assert.equal(granted.selects.length, 1);
		const reload = await prompt(reloaded, "/reload");
		assert.equal(reload.response.success, true, JSON.stringify(reload.response));
		const again = await prompt(reloaded, "bashok");
		assert.equal(again.selects.length, 0, JSON.stringify(again.selects));
		assert.doesNotMatch(textOf(again.tools[0].result), /FileGuard/);
	});
} catch (error) {
	await scenario("the /reload scenario ran to the end", async () => {
		throw error;
	});
} finally {
	await reloaded?.stop();
	if (results.some((result) => !result.ok) || VERBOSE) console.log("------ Pi stderr (tail) ------\n" + stderrTail(reloaded));
}

// ---------------------------------------------------------------------------
// Project settings (.pi/fileguard.json) apply only to a trusted project
// ---------------------------------------------------------------------------
const trustProject = tempDir("fg-e2e-project-", (dir) => {
	// A project extension is what makes Pi ask for trust.
	mkdirSync(join(dir, ".pi", "extensions"), { recursive: true });
	mkdirSync(join(dir, "private"), { recursive: true });
	writeFileSync(join(dir, "sales.csv"), "region,amount\nnorth,10\n");
	writeFileSync(join(dir, "private", "notes.txt"), "private notes\n");
	writeFileSync(join(dir, ".pi", "fileguard.json"), JSON.stringify({ ask: ["pdf"], deny: ["private/"], shell: "code" }));
});
const trustAgent = makeAgent();
let trusted;
let untrusted;
try {
	await scenario("a trusted project's .pi/fileguard.json is applied and editable with --local", async () => {
		trusted = await new PiRpc({ project: trustProject, agentDir: trustAgent, scriptPath, args: ["--approve"] }).ready();
		const status = await prompt(trusted, "/fileguard status");
		const lines = status.widgets.at(-1)?.widgetLines ?? [];
		assert.equal(lines[1], `Ask before reading: ${DEFAULT_ASK}, pdf`);
		assert.equal(lines[2], "Always block: private/");
		assert.match(lines[5], /Shell commands: all/, "the stricter of the two settings wins");
		// What the project blocks is blocked without a prompt.
		const blocked = await prompt(trusted, "folderread");
		assert.equal(blocked.selects.length, 0, JSON.stringify(blocked.selects));
		assert.equal(blocked.tools[0].isError, true);
		assert.doesNotMatch(textOf(blocked.tools[0].result), /private notes/);
		const local = await prompt(trusted, "/fileguard add --local parquet");
		assert.equal(local.notifies.at(-1)?.message, "FileGuard asks before reading: parquet");
		assert.deepEqual(settings(join(trustProject, ".pi", "fileguard.json")).ask, ["pdf", "parquet"]);
		assert.equal(settings(join(trustAgent, "fileguard.json")), undefined, "the user's own settings stay untouched");
		// A project cannot turn prompts off, not even through the command.
		const refused = await prompt(trusted, "/fileguard allow --local sales.csv");
		assert.match(refused.notifies.at(-1)?.message, /cannot turn prompts off/);
		const stillAsked = await prompt(trusted, "readsales", ["Block"]);
		assert.equal(stillAsked.selects.length, 1);
	});

	await scenario("an untrusted project's .pi/fileguard.json is not applied", async () => {
		untrusted = await new PiRpc({ project: trustProject, agentDir: trustAgent, scriptPath, args: ["--no-approve"] }).ready();
		const status = await prompt(untrusted, "/fileguard status");
		const lines = status.widgets.at(-1)?.widgetLines ?? [];
		assert.equal(lines[1], `Ask before reading: ${DEFAULT_ASK}`);
		assert.equal(lines[2], "Always block: (none)");
		// Nothing in the project's file counts, so its folder is not protected.
		const read = await prompt(untrusted, "folderread");
		assert.equal(read.selects.length, 0, JSON.stringify(read.selects));
		assert.match(textOf(read.tools[0].result), /private notes/);
		const local = await prompt(untrusted, "/fileguard add --local parquet");
		assert.match(local.notifies.at(-1)?.message, /FileGuard: --local needs a trusted project/);
	});
} catch (error) {
	await scenario("the project-settings scenarios ran to the end", async () => {
		throw error;
	});
} finally {
	await trusted?.stop();
	await untrusted?.stop();
	if (results.some((result) => !result.ok) || VERBOSE) console.log("------ Pi stderr (tail) ------\n" + stderrTail(untrusted ?? trusted));
}

// ---------------------------------------------------------------------------
// The powershell tool (Windows; switched on explicitly)
// ---------------------------------------------------------------------------
if (process.platform === "win32") {
	const psProject = makeProject();
	const psAgent = makeAgent();
	let ps;
	try {
		await scenario("the powershell tool asks before Get-Content reads a protected file", async () => {
			ps = await new PiRpc({ project: psProject, agentDir: psAgent, scriptPath, args: ["--tools", "read,powershell"] }).ready();
			const clean = await prompt(ps, "psclean");
			assert.equal(clean.selects.length, 0, JSON.stringify(clean.selects));
			const blocked = await prompt(ps, "psblock", ["Block"]);
			assert.equal(blocked.selects.length, 1);
			assert.match(blocked.selects[0].title, /^Pi wants to run a command that uses protected file\(s\):\n  Command: Get-Content sales\.csv\n  \* sales\.csv\s+\(csv\)/);
			assert.equal(blocked.tools[0].isError, true);
		});
	} catch (error) {
		await scenario("the powershell scenarios ran to the end", async () => {
			throw error;
		});
	} finally {
		await ps?.stop();
		if (results.some((result) => !result.ok) || VERBOSE) console.log("------ Pi stderr (tail) ------\n" + stderrTail(ps));
	}
}

// ---------------------------------------------------------------------------
// A file whose name starts with the dot, as `.env`
// ---------------------------------------------------------------------------
for (const [label, extra, rule] of [
	["its file type", { ask: ["+env"] }, "env"],
	["the rule the menu writes for that one file", { ask: ["+./.env"] }, "./.env"],
]) {
	const dotProject = makeProject();
	const dotAgent = makeAgent(extra);
	let dot;
	try {
		await scenario(`a file whose name starts with the dot, as .env, asks before a command or code reads it: ${label}`, async () => {
			dot = await new PiRpc({ project: dotProject, agentDir: dotAgent, scriptPath }).ready();
			// Nothing is there yet. A name that is only a dot and a type is also how a sentence mentions a file type.
			assert.equal((await prompt(dot, "dotcat")).selects.length, 0);
			assert.equal((await prompt(dot, "dotprose")).selects.length, 0);
			writeFileSync(join(dotProject, ".env"), "SECRET=abc\n");
			for (const [message, command] of [
				["dotcat", "cat .env"],
				["dotsource", "source .env"],
			]) {
				const blocked = await prompt(dot, message, ["Block"]);
				assert.equal(blocked.selects.length, 1, JSON.stringify(blocked.selects));
				assert.match(blocked.selects[0].title, new RegExp(`^Pi wants to run a command that uses protected file\\(s\\):\\n  Command: ${command}\\n  \\* \\.env\\s+\\(${rule.replace(/[./]/g, "\\$&")}\\)`));
				assert.equal(blocked.tools[0].isError, true);
				assert.doesNotMatch(textOf(blocked.tools[0].result), /SECRET/);
			}
			const code = await prompt(dot, "dotcode", ["Block"]);
			assert.match(code.selects[0]?.title ?? "", /^Pi wants to write envread2\.py\. The code reads:\n  \* \.env\s+\(.*\)\s+- line 1/);
			assert.equal(existsSync(join(dotProject, "envread2.py")), false, "envread2.py must not exist");
			// Dots that are not names read nothing.
			assert.equal((await prompt(dot, "dotdots")).selects.length, 0);
		});
	} catch (error) {
		await scenario(`the dotfile scenarios (${label}) ran to the end`, async () => {
			throw error;
		});
	} finally {
		await dot?.stop();
		if (results.some((result) => !result.ok) || VERBOSE) console.log("------ Pi stderr (tail) ------\n" + stderrTail(dot));
	}
}

// ---------------------------------------------------------------------------
// Writing over a protected file that is there
// ---------------------------------------------------------------------------
const overProject = makeProject();
const overAgent = makeAgent();
let over;
try {
	over = await new PiRpc({ project: overProject, agentDir: overAgent, scriptPath, args: ["--tools", "read,bash,edit,write"] }).ready();
	const SALES = readFileSync(join(overProject, "sales.csv"), "utf8");

	await scenario("write and edit ask before they replace a protected file that is there; Block leaves it as it was", async () => {
		const written = await prompt(over, "overwritedata", ["Block"]);
		assert.equal(written.selects.length, 1, JSON.stringify(written.selects));
		assert.equal(written.selects[0].title, "Pi wants to overwrite this protected file:\n  * sales.csv  (csv)  - write");
		assert.deepEqual(written.selects[0].options, ["Allow once", "Allow for this session", "Block"]);
		assert.equal(written.tools[0].isError, true);
		assert.match(textOf(written.tools[0].result), /the user did not allow this call\. It would change protected file\(s\): sales\.csv\./);
		assert.equal(readFileSync(join(overProject, "sales.csv"), "utf8"), SALES);

		const edited = await prompt(over, "overeditdata", ["Block"]);
		assert.equal(edited.selects[0]?.title, "Pi wants to edit this protected file:\n  * sales.csv  (csv)  - edit");
		assert.equal(edited.tools[0].isError, true);
		assert.equal(readFileSync(join(overProject, "sales.csv"), "utf8"), SALES);
	});

	await scenario("a file that is not there yet is written without a prompt, whatever its type", async () => {
		const fresh = await prompt(over, "overwritenew");
		assert.equal(fresh.selects.length, 0, JSON.stringify(fresh.selects));
		assert.equal(existsSync(join(overProject, "clean.csv")), true);
		const notes = await prompt(over, "overeditnotes");
		assert.equal(notes.selects.length, 0);
		assert.match(readFileSync(join(overProject, "notes.txt"), "utf8"), /fancy/);
	});

	await scenario("Allow once lets that one call through", async () => {
		const once = await prompt(over, "overwritedata", ["Allow once"]);
		assert.equal(once.selects.length, 1);
		assert.equal(once.tools[0].isError, false, textOf(once.tools[0].result));
		assert.match(readFileSync(join(overProject, "sales.csv"), "utf8"), /north,99/);
		// The next call is asked about again.
		assert.equal((await prompt(over, "overeditdata", ["Block"])).selects.length, 1);
	});

	await scenario("a command or a piece of code that overwrites a protected file asks; naming it is not enough", async () => {
		const redirected = await prompt(over, "overredirect", ["Block"]);
		assert.equal(redirected.selects[0]?.title, "Pi wants to run a command that uses protected file(s):\n  Command: echo extra >> sales.csv\n  * sales.csv  (csv)  - command, overwritten");
		assert.equal(redirected.tools[0].isError, true);
		assert.equal(readFileSync(join(overProject, "sales.csv"), "utf8"), "region,amount\nnorth,99\n");
		assert.equal((await prompt(over, "overmention")).selects.length, 0);

		const code = await prompt(over, "overcode", ["Block"]);
		assert.equal(code.selects[0]?.title, "Pi wants to write clean.py. The code uses:\n  * sales2.csv  (csv)  - line 2, line 3, overwritten");
		assert.equal(existsSync(join(overProject, "clean.py")), false, "clean.py must not exist");

		const heredoc = await prompt(over, "overheredoc", ["Block"]);
		assert.match(heredoc.selects[0]?.title ?? "", /\* sales2\.csv\s+\(csv\)\s+- [^\n]*overwritten/);
		assert.equal(readFileSync(join(overProject, "sales2.csv"), "utf8"), "region,amount\nsouth,20\n");

		// A new file is not asked about, even in code that saves to it.
		const fresh = await prompt(over, "overcodenew");
		assert.equal(fresh.selects.length, 0, JSON.stringify(fresh.selects));
		assert.equal(existsSync(join(overProject, "fresh.py")), true);
	});

	await scenario("Allow for this session given for a read does not allow the file to be overwritten", async () => {
		assert.equal((await prompt(over, "overread", ["Allow for this session"])).selects.length, 1);
		// Reading it is allowed now; replacing it is not.
		assert.equal((await prompt(over, "overread")).selects.length, 0);
		const asked = await prompt(over, "overredirect", ["Allow for this session"]);
		assert.equal(asked.selects.length, 1, JSON.stringify(asked.selects));
		// The answer about overwriting covers the other ways of replacing the file.
		assert.equal((await prompt(over, "overeditdata")).selects.length, 0);
		// The other way round: an answer about overwriting is not an answer about reading.
		assert.equal((await prompt(over, "overredirect2", ["Allow for this session"])).selects.length, 1);
		assert.equal((await prompt(over, "overreadsales2", ["Block"])).selects.length, 1);
	});

	await scenario("/fileguard overwrite off ends the asking; always block still stops the call", async () => {
		const off = await prompt(over, "/fileguard overwrite off");
		assert.equal(off.notifies.at(-1)?.message, "FileGuard no longer asks before a protected file that is there is overwritten.");
		assert.equal(settings(join(overAgent, "fileguard.json")).overwrites, false);
		assert.equal((await prompt(over, "overwritedata")).selects.length, 0);
		assert.equal((await prompt(over, "overredirect")).selects.length, 0);
		// Reading in code is still asked about.
		assert.equal((await prompt(over, "overcode", ["Block"])).selects[0]?.title, "Pi wants to write clean.py. The code reads:\n  * sales2.csv  (csv)  - line 2");

		const on = await prompt(over, "/fileguard overwrite on");
		assert.equal(on.notifies.at(-1)?.message, "FileGuard now asks before a protected file that is there is overwritten.");
		// What was allowed earlier in the session stays allowed, until the approvals are forgotten.
		assert.equal((await prompt(over, "overwritedata")).selects.length, 0);
		await prompt(over, "/fileguard forget");
		assert.equal((await prompt(over, "overwritedata", ["Block"])).selects.length, 1);
	});

	await scenario("a file set to always block is not replaced, without a prompt", async () => {
		await prompt(over, "/fileguard deny parquet");
		const denied = await prompt(over, "overdeny");
		assert.equal(denied.selects.length, 0);
		assert.equal(denied.tools[0].isError, true);
		assert.equal(denied.notifies.at(-1)?.message, "FileGuard blocked this write call: it would change big.parquet.");
		assert.match(textOf(denied.tools[0].result), /big\.parquet must never be read or changed/);
		assert.equal(readFileSync(join(overProject, "big.parquet"), "utf8"), "dummy parquet content\n");
	});
} catch (error) {
	await scenario("the overwrite scenarios ran to the end", async () => {
		throw error;
	});
} finally {
	await over?.stop();
	if (results.some((result) => !result.ok) || VERBOSE) console.log("------ Pi stderr (tail) ------\n" + stderrTail(over));
}

// ---------------------------------------------------------------------------
// No window: print mode
// ---------------------------------------------------------------------------
const printProject = makeProject();
await scenario("print mode blocks by default", async () => {
	const dir = makeAgent();
	const run = await runPrint(printProject, dir, scriptPath, {}, "blockwrite");
	assert.equal(run.code, 0, run.stderr.slice(-800));
	assert.equal(existsSync(join(printProject, "analyze.py")), false, "analyze.py must not exist");
	assert.match(run.stderr, /scripted/, "the scripted model must have been asked for its first answer");
});

await scenario("print mode with noUi=allow writes the file", async () => {
	const dir = makeAgent({ noUi: "allow" });
	const run = await runPrint(printProject, dir, scriptPath, {}, "blockwrite");
	assert.equal(existsSync(join(printProject, "analyze.py")), true, run.stderr.slice(-800));
});

await scenario("print mode blocks what is set to always block, even with noUi=allow", async () => {
	const dir = makeAgent({ noUi: "allow", deny: ["parquet"] });
	const run = await runPrint(printProject, dir, scriptPath, {}, "denywrite");
	assert.equal(existsSync(join(printProject, "y.py")), false, "y.py must not exist: " + run.stdout.slice(-800) + run.stderr.slice(-800));
	// What is only asked about still goes through in a run that cannot ask.
	const asked = await runPrint(printProject, dir, scriptPath, {}, "blockwrite");
	assert.equal(existsSync(join(printProject, "analyze.py")), true, asked.stderr.slice(-800));
});

await scenario("PI_FILEGUARD=off disables the guard for one run", async () => {
	const dir = makeAgent();
	const run = await runPrint(printProject, dir, scriptPath, { PI_FILEGUARD: "off" }, "blockwrite");
	assert.equal(existsSync(join(printProject, "analyze.py")), true, run.stderr.slice(-800));
	assert.equal(existsSync(join(dir, "fileguard.json")), false, "the switch is not saved");
});

// ---------------------------------------------------------------------------
const failed = results.filter((result) => !result.ok);
console.log(`\n${results.length - failed.length}/${results.length} scenarios passed`);
for (const dir of created) rmSync(dir, { recursive: true, force: true });
process.exit(failed.length > 0 ? 1 : 0);

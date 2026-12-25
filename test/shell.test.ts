import assert from "node:assert/strict";
import { test } from "node:test";
import { analyzeShell } from "../src/shell.ts";
import { makeProject } from "./helpers.ts";

const CODE = new Set(["py", "js", "ts", "sh", "ps1"]);
const CWD = process.platform === "win32" ? "C:\\work" : "/work";

/** The interesting parts of an analysis, as short strings. */
function analyze(command: string, flavor: "posix" | "powershell" = "posix", cwd = CWD) {
	const result = analyzeShell(command, { flavor, cwd, codeExtensions: CODE });
	const relative = (dir: string) => (dir === cwd ? "." : dir.split(/[\\/]/).pop());
	return {
		scripts: result.scripts.map((run) => `${run.interpreter} ${run.path}`),
		scriptDirs: result.scripts.map((run) => relative(run.cwd)),
		inline: result.inline.map((code) => `${code.interpreter}: ${code.code}`),
		encoded: result.encoded.map((code) => code.code),
		heredocs: result.heredocs.map((code) => `${code.interpreter}${code.target ? ` > ${code.target}` : ""}: ${code.code}`),
		commands: result.segments.map((segment) => ({ words: segment.words.map((word) => word.text), dir: relative(segment.cwd) })),
		masked: result.masked,
	};
}

test("finds the script an interpreter runs, also behind wrappers and versioned names", (t) => {
	// A shell script without an extension can only be recognised when the file exists.
	const { dir, cleanup } = makeProject({ "scripts/run": "echo hi" });
	t.after(cleanup);
	assert.deepEqual(analyze("python analyze.py").scripts, ["python analyze.py"]);
	assert.deepEqual(analyze("sudo -u www-data /usr/bin/python3 ./run.py").scripts, ["python3 ./run.py"]);
	assert.deepEqual(analyze("FOO=1 timeout 10 python x.py").scripts, ["python x.py"]);
	assert.deepEqual(analyze("uv run python x.py").scripts, ["python x.py"]);
	assert.deepEqual(analyze("npx tsx watch src/main.ts").scripts, ["tsx src/main.ts"]);
	assert.deepEqual(analyze("python -W ignore script.py").scripts, ["python script.py"]);
	assert.deepEqual(analyze("node --require ./register.js server.js").scripts, ["node ./register.js", "node server.js"]);
	// Unquoted backslashes are escapes in POSIX shells; quoted ones are kept.
	assert.deepEqual(analyze('python3.12.exe "scripts\\x.py"').scripts, ["python3.12 scripts\\x.py"]);
	assert.deepEqual(analyze("python3.12.exe scripts\\x.py").scripts, ["python3.12 scriptsx.py"]);
	assert.deepEqual(analyze("./scripts/run.sh").scripts, ["direct ./scripts/run.sh"]);
	assert.deepEqual(analyze("bash ./scripts/run", "posix", dir).scripts, ["bash ./scripts/run"]);
	assert.deepEqual(analyze("bash ./scripts/missing", "posix", dir).scripts, []);
});

test("a script that is only mentioned is not run", () => {
	assert.deepEqual(analyze('echo "python x.py is done"').scripts, []);
	assert.deepEqual(analyze('git commit -m "add x.py"').scripts, []);
	assert.deepEqual(analyze("python -m http.server 8000").scripts, []);
	assert.deepEqual(analyze("cat analyze.py").scripts, []);
});

test("finds code passed inline", () => {
	assert.deepEqual(analyze("python -c \"print(open('sales.csv').read())\"").inline, ["python: print(open('sales.csv').read())"]);
	assert.deepEqual(analyze("bash -lc 'cat a.csv'").inline, ["bash: cat a.csv"]);
	assert.deepEqual(analyze("eval \"python x.py\"").inline, ["sh: python x.py"]);
	assert.deepEqual(analyze('node -e "fs.readFileSync(\'a.csv\')"').inline, ["node: fs.readFileSync('a.csv')"]);
	assert.deepEqual(analyze('deno eval "Deno.readTextFile(\'x.csv\')"').inline, ["deno: Deno.readTextFile('x.csv')"]);
	assert.deepEqual(analyze('pwsh -Command "Import-Csv x.csv"').inline, ["pwsh: Import-Csv x.csv"]);
	// In node, `-r` loads a module and is not code.
	assert.deepEqual(analyze("node -r ./register.js server.js").inline, []);
	assert.deepEqual(analyze("python --version").inline, []);
});

test("decodes PowerShell's encoded commands", () => {
	const payload = Buffer.from("Get-Content sales.csv", "utf16le").toString("base64");
	assert.deepEqual(analyze(`powershell.exe -NoProfile -EncodedCommand ${payload}`).encoded, ["Get-Content sales.csv"]);
	assert.deepEqual(analyze(`pwsh -e ${payload}`).encoded, ["Get-Content sales.csv"]);
	// Text that is not base64 is kept as it is, so that it is still scanned.
	assert.deepEqual(analyze("pwsh -e not-base64!").encoded, ["not-base64!"]);
});

test("heredocs: code is told apart from data, and the opening command gives the language", () => {
	assert.deepEqual(analyze("python - <<'EOF'\nimport pandas as pd\ndf = pd.read_csv(\"sales.csv\")\nEOF").heredocs, [
		'python: import pandas as pd\ndf = pd.read_csv("sales.csv")\n',
	]);
	assert.deepEqual(analyze("cat > analyze.py <<'PY'\nopen(\"x.csv\")\nPY\npython analyze.py").heredocs, ['direct > analyze.py: open("x.csv")\n']);
	assert.deepEqual(analyze("bash <<'SH'\ncat sales.csv\nSH").heredocs, ["bash: cat sales.csv\n"]);
	assert.deepEqual(analyze("mysql -u root <<SQL\nLOAD DATA INFILE 'sales.csv' INTO TABLE t;\nSQL").heredocs, [
		"sql: LOAD DATA INFILE 'sales.csv' INTO TABLE t;\n",
	]);
	assert.deepEqual(analyze("cat > notes.txt <<EOF\nsee sales.csv\nEOF").heredocs, []);
	assert.deepEqual(analyze("cat <<EOF > out.txt\nhello.csv\nEOF").heredocs, []);
	// `<<-` allows the closing delimiter to be indented.
	assert.deepEqual(analyze("python - <<-EOF\nopen('a.csv')\n\tEOF").heredocs, ["python: open('a.csv')\n"]);
	// A quoted delimiter is not the name of an interpreter.
	assert.deepEqual(analyze("cat <<'R'\nx.csv\nR").heredocs, []);
});

test("heredoc bodies are blanked out of the command text, keeping its length", () => {
	const command = "python - <<'EOF'\ncat sales.csv\nEOF\ncat other.csv";
	const { masked } = analyze(command);
	assert.equal(masked.length, command.length);
	assert.equal(masked, "python - <<'EOF'\n" + " ".repeat("cat sales.csv".length) + "\nEOF\ncat other.csv");
});

test("a heredoc operator in a comment or a string does not swallow the command", () => {
	assert.deepEqual(analyze("# cat <<EOF docs\npython x.py").scripts, ["python x.py"]);
	assert.deepEqual(analyze('echo "type <<EOF to end" && python x.py').scripts, ["python x.py"]);
	assert.deepEqual(analyze("echo done && cat sales.csv").commands.map((c) => c.words[0]), ["echo", "cat"]);
});

test("PowerShell here-strings are code", () => {
	assert.deepEqual(analyze("$rows = @'\na.csv\nb.csv\n'@\nImport-Csv $rows", "powershell").heredocs, ["powershell: a.csv\nb.csv\n"]);
	assert.deepEqual(analyze("$q = \"@'\na.csv\n'@\"\nWrite-Host ok", "powershell").heredocs, []);
});

test("commands after a `cd` run in the new directory", () => {
	const result = analyze("cd data && python ../analyze.py; cd ..; cat sales.csv");
	assert.deepEqual(result.scriptDirs, ["data"]);
	// A `cd` runs in the previous directory and changes it for the commands after it.
	assert.deepEqual(result.commands.map((command) => command.dir), [".", "data", "data", "."]);
});

test("words lose their quotes, and segments split on pipes, separators and newlines", () => {
	const result = analyze('cat "My Data.csv" | head -5\necho "it\'s" "a b" 2>&1 | tee log.txt\nFOO=1 python x.py --name="-not a flag.csv"');
	assert.deepEqual(
		result.commands.map((command) => command.words),
		[
			["cat", "My Data.csv"],
			["head", "-5"],
			["echo", "it's", "a b", "2"],
			["1"],
			["tee", "log.txt"],
			["FOO=1", "python", "x.py", "--name=-not a flag.csv"],
		],
	);
	assert.deepEqual(result.scripts, ["python x.py"]);
});

test("line continuations, keywords and comments do not hide a script", () => {
	assert.deepEqual(analyze("python \\\n  x.py").scripts, ["python x.py"]);
	assert.deepEqual(analyze("if [ -f x.py ]; then\n  python x.py\nfi").scripts, ["python x.py"]);
	assert.deepEqual(analyze("do python x.py; done").scripts, ["python x.py"]);
	assert.deepEqual(analyze("# python old.py\npython new.py").scripts, ["python new.py"]);
});

test("PowerShell commands find scripts and skip block comments", () => {
	const result = analyze("<# python old.py #> cd data; python ..\\analyze.py", "powershell");
	assert.deepEqual(result.scripts, ["python ..\\analyze.py"]);
	assert.deepEqual(result.scriptDirs, ["data"]);
});

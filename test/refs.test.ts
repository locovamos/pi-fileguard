import assert from "node:assert/strict";
import { test } from "node:test";
import { codeExtOf, findReferences, hasGlobChars, isUrl, lineNumberAt, profileForFile, profileForInterpreter, PROFILES } from "../src/refs.ts";

const EXTS = ["csv", "xlsx", "docx", "csv.gz"];

/** The references found in a few lines of code, in order. */
function refs(lines: string[], profile = PROFILES.generic, exts: readonly string[] = EXTS): string[] {
	return findReferences(lines.join("\n"), exts, profile).map((hit) => hit.ref);
}

test("Python: quoted names are found; comments, docstrings and attribute access are not", () => {
	assert.deepEqual(
		refs(
			[
				'"""Load sales.csv into a frame."""',
				"import pandas as pd",
				"# see also notes.csv",
				"class Loader:",
				'    """Reads a.csv."""',
				"    fallback.csv = None",
				"    self.csv",
				"    def load(self):",
				'        """b.csv is not read here."""',
				'        return pd.read_csv("data/sales.csv")',
				"QUERY = \"\"\"",
				"COPY t FROM 'd.csv'",
				'"""',
			],
			PROFILES.python,
		),
		["data/sales.csv", "d.csv"],
	);
});

test("template strings and Windows paths keep their placeholders and backslashes", () => {
	assert.deepEqual(
		refs(['open(f"{base}/file_{i}.csv", newline="")', 'df = pd.read_excel(r"C:\\data\\Sales.XLSX")', "x = 1"], PROFILES.python),
		["{base}/file_{i}.csv", "C:\\data\\Sales.XLSX"],
	);
});

test("a string with several names lists each; trailing punctuation is dropped", () => {
	assert.deepEqual(refs(["s = 'a.csv and b.xlsx'", "t = 'see c.docx.'"], PROFILES.generic), ["a.csv", "b.xlsx", "c.docx"]);
});

test("the longer extension wins: a.CSV.gz is a csv.gz file", () => {
	assert.deepEqual(findReferences("open('a.CSV.gz')", EXTS, PROFILES.generic).map((hit) => hit.ext), ["csv.gz"]);
});

test("JavaScript: template literals count, comments and regular strings with mentions do their job", () => {
	assert.deepEqual(
		refs(
			["// reads x.csv", "/* y.csv */", "const p = `./reports/${year}.xlsx`;", 'const url = "https://example.test/d.csv?q=1";', "this.csv;"],
			PROFILES.js,
		),
		["./reports/${year}.xlsx", "https://example.test/d.csv"],
	);
});

test("shell: bare words, globs and quoted names count; comments do not", () => {
	assert.deepEqual(
		refs(["cat data/sales.csv  # sales.csv again", 'head -5 ./My Data.csv', "ls *.CSV", "cat x.csv.gz"], PROFILES.shell),
		["data/sales.csv", "Data.csv", "*.CSV", "x.csv.gz"],
	);
});

test("PowerShell: backslashes are literal, backticks escape, block comments are skipped", () => {
	assert.deepEqual(
		refs(["Import-Csv .\\data\\x.csv", "Get-Content \"a`\"b.csv\"", "<# c.csv #> Import-Excel z.xlsx # d.csv"], PROFILES.powershell),
		[".\\data\\x.csv", 'a"b.csv', "z.xlsx"],
	);
});

test("config languages: unquoted values count", () => {
	assert.deepEqual(refs(["input: data/sales.csv", "# x.csv", 'path: "a.xlsx"', "template: log.docx"], PROFILES.config), [
		"data/sales.csv",
		"a.xlsx",
		"log.docx",
	]);
});

test("SQL: doubled quotes and both comment styles", () => {
	assert.deepEqual(refs(["-- a.csv", "/* b.csv */", "COPY t FROM 'd.csv';", "SELECT 'it''s x.csv';"], PROFILES.sql), ["d.csv", "x.csv"]);
});

test("writing a file is not reading it", () => {
	assert.deepEqual(
		refs(
			[
				'df.to_csv("clean.csv")',
				'df.to_excel("clean.xlsx", index=False)',
				'with open("out.csv", "w", newline="") as f:',
				'    f.write("x")',
				'fs.writeFileSync("out2.csv", data)',
				'File.WriteAllText("out3.csv", text)',
				'csv.writer(f)',
				'df = pd.read_csv("sales.csv")',
			],
			PROFILES.python,
		),
		["sales.csv"],
	);
});

test("printing, logging, raising and existence checks are not reads", () => {
	assert.deepEqual(
		refs(
			[
				'print(f"Wrote {len(df)} rows to clean.csv")',
				'logging.info("Loaded sales.csv")',
				'logger.warning("slow x.csv")',
				'raise FileNotFoundError("sales.csv is missing")',
				"assert os.path.exists(\"sales.csv\")",
				'if not os.path.isfile("y.xlsx"):',
				"console.log(`Saved out.csv`)",
				"throw new Error(`Cannot find sales.csv`);",
			],
			PROFILES.python,
		),
		[],
	);
});

test("a read nested inside a print is still found", () => {
	assert.deepEqual(refs(["print(len(pd.read_csv(\"sales.csv\")))", "save(load(\"x.csv\"), \"y.csv\")"], PROFILES.python), ["sales.csv", "x.csv"]);
});

test("output keys and flags do not count; input keys and flags do", () => {
	assert.deepEqual(
		refs(
			[
				'config = {"output": "r.csv", "input": "sales.csv"}',
				"const cfg = { outFile: 'o.csv', source: 's.xlsx' };",
				'run(["tool", "--output", "r2.csv"])',
				'run(tool, output="r3.csv")',
				'run(tool, input="sales2.csv")',
				"output = 'r4.csv'",
				"logfile = 'r5.csv'",
			],
			PROFILES.python,
		),
		["sales.csv", "s.xlsx", "sales2.csv"],
	);
});

test("shell redirects, output flags and output commands do not count", () => {
	assert.deepEqual(
		refs(
			[
				'echo "done: sales.csv"',
				"cat sales.csv > clean.csv",
				"cat x.csv 2> err.csv",
				"python analyze.py --output clean.csv",
				"python analyze.py --input sales.csv",
				"Import-Csv sales.csv | Export-Csv clean.csv",
				"Write-Host saved clean.csv",
			],
			PROFILES.shell,
		),
		["sales.csv", "x.csv", "sales.csv", "sales.csv"],
	);
});

test("asked for writes, the scanner marks the names that are written; mentions still do not count", () => {
	const types = ["csv", "xlsx", "env"];
	// `!` marks a name that the code or the command writes.
	const marked = (lines: string[], profile = PROFILES.generic) =>
		findReferences(lines.join("\n"), types, profile, false, true).map((hit) => `${hit.ref}${hit.write ? "!" : ""}`);
	assert.deepEqual(
		marked(
			[
				'df.to_csv("clean.csv")',
				'open("sales.csv", "w")',
				'open("sales.csv", "a")',
				'open("sales.csv")',
				'pd.read_csv("sales.csv")',
				'run(tool, output="r.csv")',
				'output = "o.csv"',
				'run(["tool", "--output", "x.xlsx"])',
			],
			PROFILES.python,
		),
		["clean.csv!", "sales.csv!", "sales.csv!", "sales.csv", "sales.csv", "r.csv!", "o.csv!", "x.xlsx!"],
	);
	// What is only said is neither read nor written.
	assert.deepEqual(marked(['print(f"Wrote {n} rows to clean.csv")', 'assert os.path.exists("sales.csv")'], PROFILES.python), []);
	assert.deepEqual(
		marked(["echo done > sales.csv", "cat x.csv >> .env", "python analyze.py 2> err.csv", "cat sales.csv > clean.csv", "tee sales.csv", "cat sales.csv", 'echo "saved sales.csv"'], PROFILES.shell),
		["sales.csv!", "x.csv", ".env!", "err.csv!", "sales.csv", "clean.csv!", "sales.csv!", "sales.csv"],
	);
	assert.deepEqual(
		marked(["Out-File sales.csv", "Set-Content .env x", "Import-Csv sales.csv | Export-Csv clean.csv", "Write-Host saved clean.csv"], PROFILES.powershell),
		["sales.csv!", ".env!", "sales.csv", "clean.csv!"],
	);
	// Not asked for writes, the scanner reports reads only, as it always did.
	assert.deepEqual(refs(['df.to_csv("clean.csv")', 'open("sales.csv", "w")'], PROFILES.python, types), []);
});

test("URLs and globs are reported as written", () => {
	const hits = findReferences('for f in glob.glob("data/*.xlsx"):\n    url = "https://h.test/a.csv"', EXTS, PROFILES.python);
	assert.deepEqual(hits.map((hit) => hit.ref), ["data/*.xlsx", "https://h.test/a.csv"]);
	assert.equal(isUrl(hits[1].ref), true);
	assert.equal(hasGlobChars(hits[0].ref), true);
});

test("hits carry the line number of their offset", () => {
	const text = 'a = 1\nb = open("x.csv")\nc = open("y.csv")';
	const hits = findReferences(text, EXTS, PROFILES.generic);
	assert.deepEqual(hits.map((hit) => lineNumberAt(text, hit.index)), [2, 3]);
});

test("nothing is found without the extension, and empty input is fine", () => {
	assert.deepEqual(findReferences("open('x.txt')", EXTS, PROFILES.python), []);
	assert.deepEqual(findReferences("", EXTS, PROFILES.python), []);
	assert.deepEqual(findReferences("open('x.csv')", [], PROFILES.python), []);
	assert.deepEqual(refs(["df.csv", "self.csv"], PROFILES.python), []);
	assert.deepEqual(refs(["use -.csv"], PROFILES.shell), []);
});

test("a file type mentioned as `.csv` is marked, since a file can be called that too", () => {
	assert.deepEqual(findReferences("upload .csv files", EXTS, PROFILES.shell), [{ ref: ".csv", ext: "csv", index: 7, lone: true }]);
	// With a folder in front, or a stem, a name is always a name.
	assert.equal(findReferences("upload x.csv files", EXTS, PROFILES.shell)[0]?.lone, undefined);
	assert.equal(findReferences("upload ./data.csv", EXTS, PROFILES.shell)[0]?.lone, undefined);
});

test("a file whose name starts with the dot is found bare, in a folder and in code", () => {
	const env = ["env"];
	// A name that is only a dot and a type was not a name before: nothing came before the dot.
	assert.deepEqual(refs(["cat .env", "source .env", "cat ./.env", "cd config && cat .env", "docker run --env-file .env app"], PROFILES.shell, env), [".env", ".env", "./.env", ".env", ".env"]);
	// A type is still a type: every file that ends in `.env` counts, cut like any name that has more after it.
	assert.deepEqual(refs(["cat prod.env", "cp .env .env.bak", "cat config/prod.env", "cat foo.environ"], PROFILES.shell, env), ["prod.env", ".env", ".env", "config/prod.env"]);
	assert.deepEqual(refs(["open('.env')", 'Path(".env").read_text()', "load_dotenv('./.env')", "open(f'{folder}/.env')", 'subprocess.run("cat .env", shell=True)'], PROFILES.python, env), [
		".env",
		".env",
		"./.env",
		"{folder}/.env",
		".env",
	]);
	// PowerShell, with its own separator.
	assert.deepEqual(refs(["Get-Content .env", "Get-Content .\\.env", "Import-PowerShellDataFile .\\secrets.env.psd1"], PROFILES.powershell, ["env", "psd1"]), [".env", ".\\.env", ".\\secrets.env"]);
});

test("dots that are not file names are left alone", () => {
	const env = ["env"];
	for (const command of ["ls -a", "cd ..", "cp ../x .", "./run.sh", "echo ...", "rm -rf ./build", "x=.5", "awk '{print $1.5}' x.env", "${name%.env}", "echo \"matches *.env files\"", "cat x.env"]) {
		assert.deepEqual(refs([command], PROFILES.shell, env), /x\.env$/.test(command) ? ["x.env"] : [], command);
	}
	assert.deepEqual(refs(["x = .5", "y = obj.env", "self.env.load()"], PROFILES.python, env), []);
});

test("with a path rule, a file that is only a dot and more counts whole, and a folder is not cut short", () => {
	// `.gitignore` has no type of its own: its whole name is the name.
	assert.deepEqual(anyRefs(["cat .gitignore", "cat config/.gitignore", "cat ~/.gitignore", "cat .DS_Store", "cat .env.local", "ls .ssh"], PROFILES.shell), [
		[".gitignore", "gitignore"],
		["config/.gitignore", "gitignore"],
		["~/.gitignore", "gitignore"],
		[".DS_Store", "ds_store"],
		[".env.local", "local"],
		[".ssh", "ssh"],
	]);
	// The long name is only for a file whose name starts with the dot.
	assert.deepEqual(anyRefs(["cat report.gitignore", "cat v1.2"], PROFILES.shell), [["v1.2", "2"]]);
	// A folder that starts with the dot is still taken with what is in it. Names that end in a type come first.
	assert.deepEqual(anyRefs(["cat ~/.ssh/id_rsa", "cat .git/config", "cat .config/app/settings.ini"], PROFILES.shell), [
		[".config/app/settings.ini", "ini"],
		["~/.ssh/id_rsa", ""],
		[".git/config", ""],
	]);
});

test("profiles are chosen by file extension", () => {
	const code = new Set(["py", "yaml", "ts"]);
	assert.equal(profileForFile("a.PY", code), PROFILES.python);
	assert.equal(profileForFile("cfg.yaml", code), PROFILES.config);
	assert.equal(profileForFile("x.ts", code), PROFILES.js);
	assert.equal(profileForFile("notes.md", code), undefined);
	assert.equal(profileForFile(".env", code), undefined);
	assert.equal(codeExtOf("C:\\dir\\Report.CSV.gz"), "gz");
	assert.equal(codeExtOf("Makefile"), "");
	assert.equal(profileForInterpreter("script", "bash", code), PROFILES.shell);
	assert.equal(profileForInterpreter("x.py", "direct", code), PROFILES.python);
	assert.equal(profileForInterpreter("query", "sql", code), PROFILES.sql);
});

/** The references of any file type, as found when a path rule protects a folder: the name and its type. */
function anyRefs(lines: string[], profile = PROFILES.generic, exts: readonly string[] = []): Array<[string, string]> {
	return findReferences(lines.join("\n"), exts, profile, true).map((hit) => [hit.ref, hit.ext]);
}

test("with a path rule, names of every file type are found in code, and only those that are read", () => {
	assert.deepEqual(
		anyRefs(
			[
				'print(open("private/notes.txt").read())',
				'token = open("private/credentials").read()',
				'print("private/notes.txt")',
				'open("out/log.txt", "w")',
				"assert os.path.exists('data/raw/input.bin')",
				"# see private/old.txt",
				"x = 1.5",
			],
			PROFILES.python,
		),
		[
			["private/notes.txt", "txt"],
			["private/credentials", ""],
		],
	);
	// A name is taken whole, as in `a.csv.gz`, and keeps its Windows backslashes.
	assert.deepEqual(anyRefs(['open("v1.2/data/a.csv.gz")', 'open("C:\\data\\Sales.XLSX")', "See docs at example.com."], PROFILES.python), [
		["v1.2/data/a.csv.gz", "gz"],
		["C:\\data\\Sales.XLSX", "xlsx"],
	]);
	// A sentence's end is not a file name.
	assert.deepEqual(anyRefs(['raise ValueError("not found.")'], PROFILES.python), []);
});

test("with a path rule, shell words of every type count, except after commands that do not read", () => {
	assert.deepEqual(
		anyRefs(
			["cat private/notes.txt", "cd private/sub && ls", "echo private/notes.txt > out.txt", "mkdir -p data/raw", "cat ./data/raw/x.bin; rm data/raw/y.bin"],
			PROFILES.shell,
		).map(([ref]) => ref),
		["private/notes.txt", "./data/raw/x.bin", "data/raw/y.bin"],
	);
	// With file types protected as well, a protected name is reported with its own type.
	assert.deepEqual(anyRefs(["cat private/sales.csv"], PROFILES.shell, ["csv"]), [
		["private/sales.csv", "csv"],
	]);
});

test("without a path rule, names of unprotected types are not reported", () => {
	assert.deepEqual(refs(['open("private/notes.txt")', 'open("sales.csv")'], PROFILES.python), ["sales.csv"]);
});

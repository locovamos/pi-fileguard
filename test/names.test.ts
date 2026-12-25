import assert from "node:assert/strict";
import { test } from "node:test";
import { findRuntimeNames, shellRuntimeNames, type RuntimeNames } from "../src/names.ts";
import { PROFILES } from "../src/refs.ts";
import { analyzeShell, type ShellFlavor } from "../src/shell.ts";

const EXT = ["csv", "xlsx", "docx"];
/** A name in the way the tests list it: a folder with its slash. */
const listed = (found: RuntimeNames | undefined): string[] =>
	(found?.refs ?? []).map((hit) => (hit.folder && !hit.ref.endsWith("/") ? `${hit.ref}/` : hit.ref));
const unknown = (found: RuntimeNames | undefined): string[] => (found?.unknown ?? []).map((hit) => `${hit.text} [${hit.origin}]`);
const python = (text: string, paths = true): RuntimeNames | undefined => findRuntimeNames(text, EXT, PROFILES.python, paths);
const javascript = (text: string): RuntimeNames | undefined => findRuntimeNames(text, EXT, PROFILES.js, true);
const shell = (command: string, flavor: ShellFlavor = "posix"): RuntimeNames =>
	shellRuntimeNames(analyzeShell(command, { flavor, cwd: "C:/proj", codeExtensions: new Set(["py"]) }).segments, flavor, EXT, true);

test("Python: a name written in the code is found through the call", () => {
	assert.deepEqual(listed(python('open("sales.csv")')), ["sales.csv"]);
	assert.deepEqual(unknown(python('open("sales.csv")')), []);
	assert.deepEqual(listed(python('df = pd.read_excel("data/Customers.XLSX")')), ["data/Customers.XLSX"]);
});

test("Python: a variable that holds a name is followed", () => {
	assert.deepEqual(listed(python('folder = "private"\nname = "notes.txt"\nopen(folder + "/" + name)')), ["private/notes.txt"]);
	assert.deepEqual(unknown(python('folder = "private"\nname = "notes.txt"\nopen(folder + "/" + name)')), []);
	// Also through the other ways of joining pieces, and through a string with placeholders.
	assert.deepEqual(listed(python('base = "private"\nsub = "data"\nopen(os.path.join(base, sub, "a.bin"))')), ["private/data/a.bin"]);
	assert.deepEqual(listed(python('base = "private"\nopen(f"{base}/data/a.bin")')), ["private/data/a.bin"]);
	// The name is known only in the scope where it is set.
	assert.deepEqual(listed(python('def a():\n    p = "private/x.csv"\n    return open(p)\n')), ["private/x.csv"]);
});

test("Python: a folder that is written out, with file names that are not", () => {
	const found = python('folder = "private"\nopen(folder + "/" + name)');
	assert.deepEqual(listed(found), ["private/"]);
	assert.deepEqual(unknown(found), ['open(folder + "/" + name) [unknown]']);
	assert.deepEqual(listed(python('base = "private"\nfor name in names:\n    open(os.path.join(base, name))')), ["private/"]);
});

test("Python: a name built from unknown pieces is reported", () => {
	assert.deepEqual(unknown(python('open(folder + "/" + name)')), ['open(folder + "/" + name) [unknown]']);
	assert.deepEqual(unknown(python('open(f"{folder}/{name}.csv")')), ['open(f"{folder}/{name}.csv") [unknown]']);
	assert.deepEqual(unknown(python("df = pd.read_csv(os.path.join(folder, name))")), ["pd.read_csv(os.path.join(folder, name)) [unknown]"]);
	// The type of the file is written out, so that is a name the scanner can judge.
	const typed = python('for name in names:\n    df = pd.read_csv(name + ".csv")');
	assert.deepEqual(listed(typed), ["{name}.csv"]);
	assert.deepEqual(unknown(typed), ['pd.read_csv(name + ".csv") [unknown]']);
	// A name on its own that nothing is known about is left alone: it is most likely a name that is
	// written out where the function is called.
	assert.deepEqual(unknown(python("open(path)")), []);
	assert.deepEqual(unknown(python("df = pd.read_csv(args.input)")), []);
});

test("Python: a name that a function receives as a parameter is left alone", () => {
	assert.deepEqual(unknown(python("def load(path):\n    return open(path).read()")), []);
	assert.deepEqual(unknown(python('def load(folder, name):\n    return open(folder + "/" + name).read()')), []);
	// Also in a function that lies inside another one, through an attribute, and through a loop over
	// a listed folder.
	assert.deepEqual(unknown(python('def outer(folder, name):\n    def inner():\n        return open(folder + "/" + name)\n    return inner()')), []);
	assert.deepEqual(unknown(python('class Loader:\n    def load(self, name):\n        return open(self.folder + "/" + name).read()')), []);
	assert.deepEqual(unknown(python("def go(base):\n    for f in os.listdir(base):\n        open(os.path.join(base, f))")), []);
	// But not the same name in a function that does not receive it.
	assert.deepEqual(unknown(python("def a(folder):\n    return open(folder + '/' + name)\n\ndef b(other):\n    return open(folder + '/' + name)")), [
		"open(folder + '/' + name) [unknown]",
		"open(folder + '/' + name) [unknown]",
	]);
});

test("Python: a name from outside the code is reported with where it comes from", () => {
	assert.deepEqual(unknown(python('df = pd.read_csv(os.environ["INPUT"])')), ['pd.read_csv(os.environ["INPUT"]) [environment]']);
	assert.deepEqual(unknown(python('df = pd.read_csv(os.getenv("INPUT"))')), ['pd.read_csv(os.getenv("INPUT")) [environment]']);
	assert.deepEqual(unknown(python('file = os.environ["FILE"]\ndf = pd.read_csv(file)')), ["pd.read_csv(file) [environment]"]);
	assert.deepEqual(unknown(python('base = os.environ["BASE"]\nopen(base + "/" + name)')), ['open(base + "/" + name) [environment]']);
	assert.deepEqual(unknown(python('name = input("File: ")\nopen(name)')), ["open(name) [input]"]);
});

test("Python: a program's own arguments are written out where it is started", () => {
	assert.deepEqual(unknown(python("import sys\nfile = sys.argv[1]\nopen(file)")), []);
	assert.deepEqual(unknown(python("args = parser.parse_args()\ndf = pd.read_csv(args.input)")), []);
});

test("Python: a file handle is checked where it was opened", () => {
	assert.deepEqual(unknown(python('import json\nwith open("config.json") as f:\n    data = json.load(f)')), []);
	assert.deepEqual(unknown(python('import json\ndata = json.load(open("config.json"))')), []);
	assert.deepEqual(unknown(python('config = json.load(open("config.json"))\nopen(config["input"])')), []);
});

test("Python: a call that lists a folder counts as reading the files in it", () => {
	assert.deepEqual(listed(python('for f in os.listdir("private"):\n    open(f).read()')), ["private/"]);
	assert.deepEqual(listed(python('from pathlib import Path\nfor f in Path("private").iterdir():\n    print(f.read_text())')), ["private/"]);
	assert.deepEqual(listed(python('import os\nfor root, _, files in os.walk(os.path.join("private", "sub")):\n    pass')), ["private/sub/"]);
	assert.deepEqual(listed(python('from pathlib import Path\nfor f in Path("data").glob("*.csv"):\n    print(f.read_text())')), ["data/*.csv"]);
	// A folder the code does not name, a folder a function receives, and a folder that is not protected.
	assert.deepEqual(unknown(python("for f in os.listdir(folder):\n    open(f).read()")), ["os.listdir(folder) [listing]"]);
	assert.deepEqual(unknown(python("def go(folder):\n    for f in os.listdir(folder):\n        open(f)")), []);
	assert.deepEqual(unknown(python('for f in os.listdir("data"):\n    open(f).read()')), []);
});

test("Python: code that writes a file, or only mentions it, does not count", () => {
	assert.deepEqual(unknown(python('open(folder + "/" + name, "w")')), []);
	assert.deepEqual(unknown(python('df.to_csv(folder + "/" + name)')), []);
	assert.deepEqual(unknown(python("os.path.exists(folder + \"/\" + name)")), []);
	assert.deepEqual(unknown(python('logging.info("Could not read %s", folder + "/" + name)')), []);
	// A read nested in a print still does, once.
	assert.deepEqual(unknown(python('print(open(folder + "/" + name).read())')), ['open(folder + "/" + name) [unknown]']);
});

test("Python: the folder a script lies in is known", () => {
	assert.deepEqual(listed(python('import os\nopen(os.path.join(os.path.dirname(__file__), "data", "sales.csv"))')), ["./data/sales.csv"]);
	assert.deepEqual(listed(python('from pathlib import Path\nopen(Path(__file__).parent / "data" / "sales.csv")')), ["./data/sales.csv"]);
});

test("JavaScript: names built at run time are followed", () => {
	assert.deepEqual(listed(javascript('fs.readFileSync("data/sales.csv", "utf8")')), ["data/sales.csv"]);
	assert.deepEqual(unknown(javascript("fs.readFileSync(`${dir}/${name}.csv`)")), ["fs.readFileSync(`${dir}/${name}.csv`) [unknown]"]);
	assert.deepEqual(listed(javascript("fs.readFileSync(`${dir}/${name}.csv`)")), ["{dir}/{name}.csv"]);
	assert.deepEqual(unknown(javascript('fs.readFileSync(path.join(dir, name), "utf8")')), ["fs.readFileSync(path.join(dir, name)) [unknown]"]);
	assert.deepEqual(listed(javascript('const dir = "private";\nfs.readFileSync(path.join(dir, name), "utf8");')), ["private/"]);
	assert.deepEqual(listed(javascript('fs.readFileSync(path.join(__dirname, "data", "sales.csv"), "utf8");')), ["./data/sales.csv"]);
	assert.deepEqual(unknown(javascript("fs.readFileSync(process.env.INPUT)")), ["fs.readFileSync(process.env.INPUT) [environment]"]);
	assert.deepEqual(unknown(javascript("const file = process.argv[2];\nfs.readFileSync(file);")), []);
	assert.deepEqual(listed(javascript('for (const f of fs.readdirSync("private")) fs.readFileSync(f);')), ["private/"]);
});

test("JavaScript: a name that a function receives is left alone", () => {
	assert.deepEqual(unknown(javascript("const load = (path) => fs.readFileSync(path, 'utf8');")), []);
	assert.deepEqual(unknown(javascript("const load = (dir, name) => fs.readFileSync(path.join(dir, name), 'utf8');")), []);
	assert.deepEqual(unknown(javascript("class Loader {\n  load(path) {\n    return fs.readFileSync(path);\n  }\n}")), []);
	// A block that is not a function does not make its variables parameters.
	assert.deepEqual(unknown(javascript("for (let i = 0; i < 3; i++) {\n  fs.readFileSync(dir + '/' + name);\n}")), ["fs.readFileSync(dir + '/' + name) [unknown]"]);
});

test("R: a function's parameters are left alone, a name built at the top level is reported", () => {
	const code = [
		"read_all <- function(dir) {",
		"  for (f in list.files(dir)) {",
		'    read.csv(file.path(dir, f))',
		"  }",
		"}",
		'read.csv(file.path(base, "x.csv"))',
	].join("\n");
	const found = findRuntimeNames(code, EXT, PROFILES.hash, true);
	assert.deepEqual(listed(found), ["{base}/x.csv"]);
	assert.deepEqual(unknown(found), ['read.csv(file.path(base, "x.csv")) [unknown]']);
});

test("shell: a variable that stands in a file name is reported", () => {
	assert.deepEqual(unknown(shell('cat "$file"')), ["$file [unknown]"]);
	assert.deepEqual(unknown(shell('cat "$dir/$name.csv"')), ["$dir/$name.csv [unknown]"]);
	assert.deepEqual(unknown(shell("cat $INPUT")), ["$INPUT [unknown]"]);
	assert.deepEqual(unknown(shell('python analyze.py "$input"')), ["$input [unknown]"]);
	// The destination of a copy is written, not read.
	assert.deepEqual(unknown(shell('cp "$src" "$dst"')), ["$src [unknown]"]);
});

test("shell: a variable that is set in the command is followed", () => {
	assert.deepEqual(listed(shell('DIR=private\ncat "$DIR/notes.txt"')), ["private/notes.txt"]);
	assert.deepEqual(unknown(shell('DIR=private\ncat "$DIR/notes.txt"')), []);
	assert.deepEqual(listed(shell('export DIR=private\npython x.py "$DIR/sales.csv"')), ["private/sales.csv"]);
	// `for f in *.csv` makes `f` stand for names that are written out; a loop over what another
	// command prints does not.
	assert.deepEqual(unknown(shell('for f in *.csv; do cat "$f"; done')), []);
	assert.deepEqual(unknown(shell('for f in $(ls private); do cat "$f"; done')), ["$f [unknown]"]);
});

test("shell: what a command prints, writes or lists does not read", () => {
	assert.deepEqual(unknown(shell('echo "done: $file"')), []);
	assert.deepEqual(unknown(shell('python x.py --output "$out"')), []);
	assert.deepEqual(unknown(shell('python x.py > "$log"')), []);
	assert.deepEqual(unknown(shell('mkdir -p "$out_dir"')), []);
	assert.deepEqual(unknown(shell("ls private")), []);
	assert.deepEqual(unknown(shell('for f in private/*.txt; do ls "$f"; done')), []);
	// A script's own arguments are written out where it is started.
	assert.deepEqual(unknown(shell('python x.py "$1"')), []);
	assert.deepEqual(unknown(shell("sleep $secs")), []);
});

test("PowerShell: variables in a command", () => {
	assert.deepEqual(unknown(shell("Get-Content $env:INPUT", "powershell")), ["$env:INPUT [environment]"]);
	assert.deepEqual(listed(shell('$dir = "private"\nGet-Content "$dir/notes.txt"', "powershell")), ["private/notes.txt"]);
	assert.deepEqual(unknown(shell('Get-Content $args[0]', "powershell")), []);
	assert.deepEqual(unknown(shell('$full = Join-Path $dir "notes.txt"\nGet-Content $full', "powershell")), ["$full [unknown]"]);
	assert.deepEqual(unknown(shell('python x.py --output "$out"', "powershell")), []);
	assert.deepEqual(unknown(shell('type "$dir/$name"', "powershell")), ["$dir/$name [unknown]"]);
	assert.deepEqual(unknown(shell('type "$dir/$name"', "posix")), []);
});

test("names are not followed where the language has no variables, or in a file too large to read", () => {
	assert.equal(findRuntimeNames("input: data/sales.csv", EXT, PROFILES.config, true), undefined);
	assert.equal(findRuntimeNames("COPY t FROM 'a.csv'", EXT, PROFILES.sql, true), undefined);
	assert.equal(findRuntimeNames("open('a.csv')", EXT, PROFILES.shell, true), undefined);
	assert.equal(findRuntimeNames("x", EXT, PROFILES.generic, true), undefined);
	assert.equal(findRuntimeNames(`${"x = 1\n".repeat(100_000)}open(folder + "/" + name)`, EXT, PROFILES.python, true), undefined);
});

test("the string literals a folded name is made of are listed, so the scanner does not report them twice", () => {
	const code = 'open(os.path.join(__dirname, "data", "sales.csv"))';
	const found = python(code);
	assert.deepEqual(listed(found), ["./data/sales.csv"]);
	assert.equal(found?.covered.length, 2);
	// A literal with a variable left in it is not fully represented.
	assert.equal(python('open(os.path.join(dir, "sales.csv"))')?.covered.length, 1);
});

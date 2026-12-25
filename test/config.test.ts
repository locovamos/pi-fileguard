import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
	CONFIG_FILENAME,
	ConfigStore,
	DEFAULT_ASK_EXTENSIONS,
	DEFAULT_CODE_EXTENSIONS,
	isPathRule,
	mergeConfig,
	normalizeEntry,
	normalizeExt,
	parseConfig,
	protectedExtOf,
	readConfigFile,
	writeConfigFile,
} from "../src/config.ts";
import { makeProject } from "./helpers.ts";

test("extensions are normalised: case, leading dot, leading *.", () => {
	assert.equal(normalizeExt("csv"), "csv");
	assert.equal(normalizeExt(".CSV"), "csv");
	assert.equal(normalizeExt(" *.csv "), "csv");
	assert.equal(normalizeExt("csv.gz"), "csv.gz");
	assert.equal(normalizeExt(""), undefined);
	assert.equal(normalizeExt("a/b"), undefined);
	assert.equal(normalizeExt("c s v"), undefined);
});

test("an entry of a protected-files list is a file type or a path rule", () => {
	// File types, however they are written.
	assert.equal(normalizeEntry("csv"), "csv");
	assert.equal(normalizeEntry(".CSV"), "csv");
	assert.equal(normalizeEntry("*.csv"), "csv");
	assert.equal(normalizeEntry("csv.gz"), "csv.gz");
	// Path rules, with slashes whichever way they were typed.
	assert.equal(normalizeEntry("private/"), "private/");
	assert.equal(normalizeEntry("PRIVATE\\"), "PRIVATE/");
	assert.equal(normalizeEntry("data\\raw\\*.csv"), "data/raw/*.csv");
	assert.equal(normalizeEntry("./config/credentials.json"), "config/credentials.json");
	assert.equal(normalizeEntry("**/*secret*"), "**/*secret*");
	assert.equal(normalizeEntry("~/Private/"), "~/Private/");
	// A file without a file type is named by its path: the `./` is what keeps it from reading as a type.
	assert.equal(normalizeEntry("./credentials"), "./credentials");
	assert.equal(isPathRule("./credentials"), true);
	assert.equal(isPathRule("credentials"), false);
	// Anything else is not an entry.
	for (const invalid of ["", "a|b", "a b", "a;b", "<pdf>", "a,b"]) assert.equal(normalizeEntry(invalid), undefined, invalid);
	// Which is which: a type has no slash, no wildcard and no home folder.
	assert.equal(isPathRule("csv"), false);
	assert.equal(isPathRule("csv.gz"), false);
	assert.equal(isPathRule("private/"), true);
	assert.equal(isPathRule("~"), true);
	assert.equal(isPathRule("**/*secret*"), true);
});

test("the three lists take types and path rules, and a project adds to each", (t) => {
	const { dir, cleanup } = makeProject({
		[CONFIG_FILENAME]: '{"ask": ["csv", "private/"], "notify": ["docx", "**/*log*"], "deny": ["+parquet"], "codeExtensions": ["+mylang"]}',
		".pi/fileguard.json": '{"ask": ["-csv", "+xlsx", "secret/**"], "deny": ["private/"], "codeExtensions": ["a|b"]}',
	});
	t.after(cleanup);
	const store = new ConfigStore(join(dir, CONFIG_FILENAME), join(dir, ".pi", CONFIG_FILENAME));
	store.load();
	assert.deepEqual(store.config.ask, ["csv", "private/", "xlsx", "secret/**"]);
	assert.deepEqual(store.config.notify, ["docx", "**/*log*"]);
	assert.deepEqual(store.config.deny, ["parquet", "private/"]);
	assert.deepEqual(store.config.codeExtensions, [...DEFAULT_CODE_EXTENSIONS, "mylang"]);
	// The project cannot take a type off a list, and code files are named by type only.
	assert.deepEqual(store.problems, [
		`${join(dir, ".pi", CONFIG_FILENAME)}: ignoring "codeExtensions" entry "a|b"`,
		`${join(dir, ".pi", CONFIG_FILENAME)}: "-csv" in "ask" is ignored, because a project file can only add to it`,
	]);
});

test("entries that are neither a type nor a path are reported and left out", (t) => {
	const { dir, cleanup } = makeProject({ [CONFIG_FILENAME]: '{"ask": ["csv", "<pdf>"], "deny": ["parquet", "a|b"]}' });
	t.after(cleanup);
	const store = new ConfigStore(join(dir, CONFIG_FILENAME));
	store.load();
	assert.deepEqual(store.config.ask, ["csv"]);
	assert.deepEqual(store.config.deny, ["parquet"]);
	assert.deepEqual(store.problems, [
		`${join(dir, CONFIG_FILENAME)}: ignoring "ask" entry "<pdf>"`,
		`${join(dir, CONFIG_FILENAME)}: ignoring "deny" entry "a|b"`,
	]);
});

test("the protected extension of a path, preferring the longest one", () => {
	assert.equal(protectedExtOf("data/a.csv", ["csv", "xlsx"]), "csv");
	assert.equal(protectedExtOf("A.XLSX", ["csv", "xlsx"]), "xlsx");
	assert.equal(protectedExtOf("a.csv.gz", ["csv", "csv.gz"]), "csv.gz");
	assert.equal(protectedExtOf("a.csvx", ["csv"]), undefined);
	assert.equal(protectedExtOf("a.txt", ["csv"]), undefined);
});

test("a config file is validated: wrong values are reported and left out", () => {
	const { raw, problems } = parseConfig({
		enabled: "yes",
		ask: ["pdf", "bad extension", 42],
		notify: "json",
		allow: ["test/**"],
		shell: "sometimes",
		noUi: "allow",
		runtimeNames: "warn",
		menu: "big",
		followImports: 99,
		unknownKey: true,
	});
	// A list with a value that is not a string is rejected as a whole.
	assert.deepEqual(raw, { allow: ["test/**"], noUi: "allow" });
	assert.deepEqual(problems, [
		`${CONFIG_FILENAME}: "enabled" must be true or false`,
		`${CONFIG_FILENAME}: "shell" must be one of off, code, all`,
		`${CONFIG_FILENAME}: "runtimeNames" must be one of off, notify, ask, block`,
		`${CONFIG_FILENAME}: "menu" must be one of screen, dialogs`,
		`${CONFIG_FILENAME}: "ask" must be an array of strings`,
		`${CONFIG_FILENAME}: "notify" must be an array of strings`,
		`${CONFIG_FILENAME}: "followImports" must be an integer from 0 to 5`,
	]);
	assert.deepEqual(parseConfig([]).problems, [`${CONFIG_FILENAME}: expected a JSON object`]);
	assert.deepEqual(parseConfig({ ask: [".PDF", "+json", "-csv"] }).raw, { ask: ["pdf", "+json", "-csv"] });
	assert.deepEqual(parseConfig({ ask: ["no spaces allowed"] }).problems, [`${CONFIG_FILENAME}: ignoring "ask" entry "no spaces allowed"`]);
});

test("without config files the defaults apply", () => {
	assert.deepEqual(mergeConfig().config, {
		enabled: true,
		ask: DEFAULT_ASK_EXTENSIONS,
		notify: [],
		deny: [],
		allow: [],
		directReads: true,
		overwrites: true,
		runtimeNames: "notify",
		shell: "all",
		followImports: 1,
		codeExtensions: DEFAULT_CODE_EXTENSIONS,
		noUi: "block",
		bell: true,
		desktop: false,
		menu: "screen",
	});
	assert.deepEqual(mergeConfig().problems, []);
});

test("asking before an overwrite is on by default; only the user switches it off", () => {
	assert.equal(mergeConfig({ overwrites: false }).config.overwrites, false);
	assert.equal(mergeConfig({ overwrites: false }, { overwrites: true }).config.overwrites, true);
	assert.equal(mergeConfig({}, { overwrites: false }).config.overwrites, true);
	assert.deepEqual(parseConfig({ overwrites: "no" }).raw, {});
	assert.deepEqual(parseConfig({ overwrites: "no" }).problems, [`${CONFIG_FILENAME}: "overwrites" must be true or false`]);
	assert.equal(parseConfig({ overwrites: false }).raw.overwrites, false);
});

test("how the menu looks is the user's own choice", () => {
	assert.equal(mergeConfig({ menu: "dialogs" }).config.menu, "dialogs");
	// A project does not decide how a user's menu looks.
	assert.equal(mergeConfig({ menu: "dialogs" }, { menu: "screen" }).config.menu, "dialogs");
	assert.equal(mergeConfig({}, { menu: "dialogs" }).config.menu, "screen");
});

test("a user list replaces the default, and + / - entries change it", () => {
	assert.deepEqual(mergeConfig({ ask: ["pdf"] }).config.ask, ["pdf"]);
	assert.deepEqual(mergeConfig({ ask: [] }).config.ask, []);
	assert.deepEqual(mergeConfig({ ask: ["+pdf"] }).config.ask, [...DEFAULT_ASK_EXTENSIONS, "pdf"]);
	assert.deepEqual(mergeConfig({ ask: ["-csv", "+pdf", "parquet"] }).config.ask, ["parquet", "pdf"]);
	assert.deepEqual(mergeConfig({ ask: ["csv", "csv"] }).config.ask, ["csv"]);
	assert.deepEqual(mergeConfig({ codeExtensions: ["-json"] }).config.codeExtensions, DEFAULT_CODE_EXTENSIONS);
	assert.deepEqual(mergeConfig({ codeExtensions: ["+ipynb", "+mylang"] }).config.codeExtensions, [...DEFAULT_CODE_EXTENSIONS, "mylang"]);
});

test("a project can only add protection", () => {
	const user = { enabled: true, ask: ["csv"], notify: ["json"], shell: "code" as const, directReads: false, noUi: "allow" as const };

	// Lists are combined, and `-` entries are reported instead of applied.
	const added = mergeConfig(user, { ask: ["+xlsx", "-csv"], allow: ["test/**"], notify: ["-json"] });
	assert.deepEqual(added.config.ask, ["csv", "xlsx"]);
	assert.deepEqual(added.config.notify, ["json"]);
	// A project cannot turn prompts off either: its never-ask paths are ignored.
	assert.deepEqual(added.config.allow, []);
	assert.equal(added.problems.length, 3);
	assert.match(added.problems[0] as string, /"test\/\*\*" in "allow" is ignored, because a project file cannot turn prompts off/);
	assert.match(added.problems[1] as string, /"-csv" in "ask" is ignored, because a project file can only add to it/);

	// Switches take the stricter value.
	const stricter = mergeConfig(user, { enabled: false, shell: "all", directReads: true, noUi: "block", followImports: 3, bell: false, runtimeNames: "ask" });
	assert.equal(stricter.config.enabled, false);
	assert.equal(stricter.config.shell, "all");
	assert.equal(stricter.config.directReads, true);
	assert.equal(stricter.config.noUi, "block");
	assert.equal(stricter.config.followImports, 3);
	assert.equal(stricter.config.bell, true);
	assert.equal(stricter.config.runtimeNames, "ask");

	// The project cannot loosen what the user set.
	const looser = mergeConfig({ enabled: false, shell: "off", runtimeNames: "block" }, { enabled: true, shell: "all", runtimeNames: "off" });
	assert.equal(looser.config.enabled, false);
	assert.equal(looser.config.shell, "all");
	assert.equal(looser.config.runtimeNames, "block");
	// The user can choose any of the four; the weakest is not to be told.
	assert.equal(mergeConfig({ runtimeNames: "off" }).config.runtimeNames, "off");
	assert.equal(mergeConfig({ runtimeNames: "block" }).config.runtimeNames, "block");
});

test("a config file that is missing is fine; one that is broken is reported", (t) => {
	const { dir, cleanup } = makeProject({ "broken.json": "{ not json", "array.json": "[]", "good.json": '{"ask": ["pdf"], "extra": 1}' });
	t.after(cleanup);
	assert.deepEqual(readConfigFile(join(dir, "missing.json")), { raw: {}, source: {}, problems: [] });
	assert.equal(readConfigFile(join(dir, "broken.json")).problems.length, 1);
	assert.match(readConfigFile(join(dir, "broken.json")).problems[0] as string, /not valid JSON/);
	assert.equal(readConfigFile(join(dir, "array.json")).problems[0], join(dir, "array.json") + ": expected a JSON object");
	const good = readConfigFile(join(dir, "good.json"));
	assert.deepEqual(good.raw, { ask: ["pdf"] });
	assert.deepEqual(good.source, { ask: ["pdf"], extra: 1 });
});

test("writing a config file keeps keys the extension does not know about", (t) => {
	const { dir, cleanup } = makeProject();
	t.after(cleanup);
	const file = join(dir, "nested", CONFIG_FILENAME);
	writeConfigFile(file, { ask: ["pdf"] }, { somEDay: "kept", ask: ["csv"] });
	assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { somEDay: "kept", ask: ["pdf"] });
});

test("the store loads both files, edits one scope, and saves it back", (t) => {
	const { dir, cleanup } = makeProject({
		[CONFIG_FILENAME]: '{"ask": ["csv"], "desktop": true}',
		".pi/fileguard.json": '{"ask": ["+pdf"], "enabled": false}',
	});
	t.after(cleanup);
	const store = new ConfigStore(join(dir, CONFIG_FILENAME), join(dir, ".pi", CONFIG_FILENAME));
	store.load();
	assert.deepEqual(store.problems, []);
	assert.deepEqual(store.config.ask, ["csv", "pdf"]);
	assert.equal(store.config.enabled, false);
	assert.equal(store.config.desktop, true);

	// The project's list holds only what the project added; the user's holds its own.
	assert.deepEqual(store.listFor("project", "ask"), ["pdf"]);
	assert.deepEqual(store.listFor("user", "ask"), ["csv"]);

	store.setList("project", "ask", ["pdf", "parquet"]);
	store.setValue("project", "enabled", true);
	store.save("project");
	assert.deepEqual(store.config.ask, ["csv", "pdf", "parquet"]);
	assert.equal(store.config.enabled, true);
	assert.deepEqual(JSON.parse(readFileSync(join(dir, ".pi", CONFIG_FILENAME), "utf8")), { ask: ["pdf", "parquet"], enabled: true });
	// The user's file was not touched.
	assert.deepEqual(JSON.parse(readFileSync(join(dir, CONFIG_FILENAME), "utf8")), { ask: ["csv"], desktop: true });

	store.setList("user", "ask", []);
	store.save("user");
	assert.deepEqual(store.config.ask, ["pdf", "parquet"]);
	assert.deepEqual(JSON.parse(readFileSync(join(dir, CONFIG_FILENAME), "utf8")), { ask: [], desktop: true });
});

test("the project file is ignored unless the store is given one", (t) => {
	const { dir, cleanup } = makeProject({ ".pi/fileguard.json": '{"ask": ["+pdf"]}' });
	t.after(cleanup);
	const store = new ConfigStore(join(dir, "missing.json"));
	store.load();
	assert.deepEqual(store.config.ask, DEFAULT_ASK_EXTENSIONS);
	assert.throws(() => store.save("project"), /no project config file/);
});

test("PI_FILEGUARD=off pauses the guard for the run", (t) => {
	const { dir, cleanup } = makeProject({ [CONFIG_FILENAME]: '{"ask": ["pdf"]}' });
	t.after(cleanup);
	const previous = process.env.PI_FILEGUARD;
	t.after(() => {
		if (previous === undefined) delete process.env.PI_FILEGUARD;
		else process.env.PI_FILEGUARD = previous;
	});
	const store = new ConfigStore(join(dir, CONFIG_FILENAME));
	store.load();
	assert.equal(store.config.enabled, true);
	assert.deepEqual(store.config.ask, ["pdf"]);
	process.env.PI_FILEGUARD = "off";
	store.load();
	assert.equal(store.config.enabled, false);
	assert.deepEqual(store.config.ask, ["pdf"]);
});

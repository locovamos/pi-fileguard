/**
 * FileGuard - asks for permission before Pi reads protected files, and blocks the ones the user
 * set never to be read.
 *
 * A file is protected by its type (csv, xlsx, docx, ... by default), by the folder it lies in, or
 * by a rule for its name. Pi is stopped before it reads one: with the `read` tool, with a shell
 * command, or through code it is about to write or run. The user chooses once, for the whole
 * session, or blocks the call; what is set to always block is cancelled without asking.
 *
 * Settings live in `<agent-dir>/fileguard.json` and, for trusted projects, in
 * `.pi/fileguard.json`. `/fileguard` changes them without editing the files.
 */

import { CONFIG_DIR_NAME, type ExtensionAPI, type ExtensionContext, getAgentDir } from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import { argumentCompletions, COMMAND_NAME, runFileGuardCommand, type CommandHost } from "./src/command.ts";
import { CONFIG_FILENAME, ConfigStore } from "./src/config.ts";
import { FileGuard, type GuardHost } from "./src/guard.ts";
import { alertUser } from "./src/notify.ts";
import { menuOverlay, screenFactory } from "./src/screen.ts";

/** Session entry that remembers the paths approved for a session. */
const APPROVALS_ENTRY = "fileguard-approvals";
const STATUS_WIDGET = "fileguard";

/** What `/fileguard` needs from Pi. The status stays on screen until Pi starts working. */
function commandHost(ctx: ExtensionContext, hasProjectConfig: boolean): CommandHost {
	return {
		cwd: ctx.cwd,
		hasUI: ctx.hasUI,
		hasProjectConfig: () => hasProjectConfig,
		select: (title, options) => ctx.ui.select(title, options),
		input: (title, placeholder) => ctx.ui.input(title, placeholder),
		notify: (message, type) => ctx.ui.notify(message, type),
		show: (lines) => {
			if (ctx.hasUI) ctx.ui.setWidget(STATUS_WIDGET, lines);
		},
		// The big panel can be drawn only in a terminal; everywhere else the menu is Pi's own dialogs.
		screen:
			ctx.mode !== "tui"
				? undefined
				: async (page, index) => {
						// The size of the terminal is known once Pi takes the page; the panel follows it from then on.
						let terminal = { columns: 80, rows: 24 };
						const factory = screenFactory(page, index, (size) => {
							terminal = size;
						});
						return await ctx.ui.custom(factory, menuOverlay(() => terminal));
					},
	};
}

export default function (pi: ExtensionAPI) {
	let store: ConfigStore | undefined;
	let guard: FileGuard | undefined;
	let hasProjectConfig = false;

	const guardHost = (ctx: ExtensionContext): GuardHost => ({
		cwd: ctx.cwd,
		mode: ctx.mode,
		hasUI: ctx.hasUI,
		select: (title, options) => ctx.ui.select(title, options),
		notify: (message, type) => ctx.ui.notify(message, type),
		alert: (title) => {
			if (store) alertUser(store.config, title, ctx.mode);
		},
		report: (message) => {
			if (ctx.hasUI) ctx.ui.notify(message, "error");
		},
	});

	/** Approvals are stored in the session, so they survive `/reload` and resume. */
	const restoreApprovals = (ctx: ExtensionContext) => {
		if (!guard) return;
		let paths: string[] = [];
		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.type === "custom" && entry.customType === APPROVALS_ENTRY) {
				paths = (entry.data as { paths?: string[] } | undefined)?.paths ?? [];
			}
		}
		guard.restoreApprovals(paths);
	};

	/** Writes the approvals to the session when a call or a command changed them. */
	const syncApprovals = (before: number) => {
		if (guard && guard.approvals().length !== before) pi.appendEntry(APPROVALS_ENTRY, { paths: guard.approvals() });
	};

	pi.on("session_start", async (_event, ctx) => {
		// The project's settings are only read once the project is trusted, like Pi's own.
		hasProjectConfig = ctx.isProjectTrusted();
		store = new ConfigStore(join(getAgentDir(), CONFIG_FILENAME), hasProjectConfig ? join(ctx.cwd, CONFIG_DIR_NAME, CONFIG_FILENAME) : undefined);
		store.load();
		guard = new FileGuard(store.config, ctx.cwd);
		restoreApprovals(ctx);
		if (ctx.hasUI) {
			for (const problem of store.problems) ctx.ui.notify(`FileGuard: ${problem}`, "warning");
		}
	});

	pi.on("session_tree", async (_event, ctx) => restoreApprovals(ctx));

	pi.on("session_shutdown", async () => {
		store = undefined;
		guard = undefined;
	});

	pi.on("agent_start", async (_event, ctx) => {
		if (ctx.hasUI) ctx.ui.setWidget(STATUS_WIDGET, undefined);
	});

	pi.on("tool_call", async (event, ctx) => {
		if (!guard) return undefined;
		const before = guard.approvals().length;
		const decision = await guard.inspect(event.toolName, event.input as Record<string, unknown>, guardHost(ctx));
		syncApprovals(before);
		if (decision.action === "allow") return undefined;
		return { block: true, reason: decision.reason };
	});

	pi.registerCommand(COMMAND_NAME, {
		description: "Choose the files Pi must ask about, or never read: by type, folder or name",
		getArgumentCompletions: (prefix) => argumentCompletions(prefix),
		handler: async (args, ctx) => {
			if (!store || !guard) {
				ctx.ui.notify("FileGuard is not loaded yet.", "error");
				return;
			}
			const before = guard.approvals().length;
			await runFileGuardCommand(args, store, guard, commandHost(ctx, hasProjectConfig));
			syncApprovals(before);
		},
	});
}

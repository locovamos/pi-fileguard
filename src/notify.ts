/**
 * Draws the user's attention to a prompt that is waiting for an answer: a bell in the terminal
 * and, when enabled, a desktop notification.
 */

import { spawn } from "node:child_process";
import type { FileGuardConfig } from "./config.ts";

/** For a terminal escape sequence: no control characters and no semicolons, which separate fields. */
function terminalSafe(value: string): string {
	return value.replace(/[\x00-\x1f\x7f;]/g, " ").trim();
}

/** A PowerShell single-quoted string. */
function psString(value: string): string {
	return "'" + value.replace(/[\x00-\x1f\x7f]/g, " ").replace(/'/g, "''") + "'";
}

/** Starts a command without waiting for it, and ignores it when the program is missing. */
function fireAndForget(command: string, args: string[]): void {
	try {
		const child = spawn(command, args, { detached: true, stdio: "ignore", windowsHide: true });
		child.on("error", () => undefined);
		child.unref();
	} catch {
		// A notification is best effort.
	}
}

/** A Windows toast, shown by Windows PowerShell so that it also works from a Bun build of Pi. */
function windowsToast(title: string, body: string): void {
	const notifications = "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]";
	// Toasts are addressed to an app; Windows PowerShell's identity needs no registration.
	const appId = "{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe";
	const script = [
		"$ErrorActionPreference = 'SilentlyContinue'",
		`$manager = ${notifications}`,
		"$xml = $manager::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)",
		`$text = $xml.GetElementsByTagName('text')`,
		`$text.Item(0).AppendChild($xml.CreateTextNode(${psString(title)})) > $null`,
		`$text.Item(1).AppendChild($xml.CreateTextNode(${psString(body)})) > $null`,
		`$manager::CreateToastNotifier(${psString(appId)}).Show([Windows.UI.Notifications.ToastNotification]::new($xml))`,
	].join("; ");
	fireAndForget("powershell.exe", ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", script]);
}

/** A notification from the desktop environment. */
function desktopNotification(title: string, body: string): void {
	if (process.platform === "win32") {
		windowsToast(title, body);
	} else if (process.platform === "darwin") {
		const quote = (value: string) => value.replace(/[\\"]/g, "\\$&");
		fireAndForget("osascript", ["-e", `display notification "${quote(body)}" with title "${quote(title)}"`]);
	} else {
		fireAndForget("notify-send", ["-a", "Pi", title, body]);
	}
}

/**
 * Alerts the user that `title` is waiting for them. The title's first line becomes the headline
 * and the other lines the body of a desktop notification.
 */
export function alertUser(config: FileGuardConfig, title: string, mode: string): void {
	if (!config.bell && !config.desktop) return;
	const lines = title.split("\n");
	const headline = terminalSafe(lines[0] ?? "Pi");
	const body = terminalSafe(lines.slice(1).join(" ").replace(/\s+/g, " ")).slice(0, 200);
	if (mode !== "tui") {
		// stdout carries the protocol in RPC and JSON modes, so nothing may be written there.
		if (config.desktop) desktopNotification(headline, body);
		return;
	}
	if (config.bell) process.stdout.write("\x07");
	if (config.desktop) {
		// OSC 777, understood by Ghostty, iTerm2, WezTerm, foot and others.
		process.stdout.write(`\x1b]777;notify;${headline};${body}\x07`);
		desktopNotification(headline, body);
	}
}

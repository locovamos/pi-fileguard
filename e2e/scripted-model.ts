// Test-only Pi extension: a model provider that replays scripted tool calls, so the end-to-end
// run needs no model account. The script (path in FG_E2E_SCRIPT) maps the first word of the
// user's prompt to a list of steps; step N answers the model call that has N assistant
// messages after that prompt.
import { readFileSync } from "node:fs";
import { type AssistantMessage, createAssistantMessageEventStream, type TextContent, type ToolCall, type Usage } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

interface Step {
	tool?: string;
	args?: ToolCall["arguments"];
	text?: string;
}

type Script = Record<string, Step[]>;

const ZERO_USAGE: Usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function textOf(message: { content: unknown }): string {
	if (typeof message.content === "string") return message.content;
	if (Array.isArray(message.content)) {
		return message.content
			.map((block) => (block && typeof block === "object" && block.type === "text" ? block.text : ""))
			.join("");
	}
	return "";
}

function locate(messages: Array<{ role: string; content: unknown }>): { label: string; turn: number } {
	let label = "";
	let turn = 0;
	for (const message of messages) {
		if (message.role === "user") {
			label = textOf(message).trim().split(/\s+/)[0] ?? "";
			turn = 0;
		} else if (message.role === "assistant") {
			turn += 1;
		}
	}
	return { label, turn };
}

export default function (pi: ExtensionAPI) {
	pi.registerProvider("scripted", {
		baseUrl: "http://127.0.0.1:9",
		apiKey: "scripted-key",
		api: "scripted-api",
		models: [
			{
				id: "scripted-1",
				name: "Scripted (test)",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 200000,
				maxTokens: 8192,
			},
		],
		streamSimple: (model, context) => {
			const stream = createAssistantMessageEventStream();
			const script = JSON.parse(readFileSync(process.env.FG_E2E_SCRIPT ?? "", "utf8")) as Script;
			const { label, turn } = locate(context.messages);
			const step = script[label]?.[turn];
			console.error(`[scripted] label=${label} turn=${turn} step=${JSON.stringify(step)}`);

			const content: Array<ToolCall | TextContent> = step?.tool
				? [{ type: "toolCall", id: `call_${label}_${turn}`, name: step.tool, arguments: step.args ?? {} }]
				: [{ type: "text", text: step?.text ?? `NO SCRIPT for label=${label} turn=${turn}` }];
			const stopReason = step?.tool ? "toolUse" : "stop";
			const message: AssistantMessage = {
				role: "assistant",
				content,
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: ZERO_USAGE,
				stopReason,
				timestamp: Date.now(),
			};
			const partial: AssistantMessage = { ...message, content: [], stopReason: "pending" };
			stream.push({ type: "start", partial: { ...partial } });
			content.forEach((block, index) => {
				if (block.type === "toolCall") {
					partial.content = [...partial.content, { type: "toolCall", id: block.id, name: block.name, arguments: {} }];
					stream.push({ type: "toolcall_start", contentIndex: index, partial: { ...partial } });
					(partial.content[index] as ToolCall).arguments = block.arguments;
					stream.push({ type: "toolcall_end", contentIndex: index, toolCall: block, partial: { ...partial } });
				} else {
					partial.content = [...partial.content, { type: "text", text: "" }];
					stream.push({ type: "text_start", contentIndex: index, partial: { ...partial } });
					(partial.content[index] as TextContent).text = block.text;
					stream.push({ type: "text_end", contentIndex: index, content: block.text, partial: { ...partial } });
				}
			});
			stream.push({ type: "done", reason: stopReason, message });
			stream.end(message);
			return stream;
		},
	});
}

import type {
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { AgentDefaults } from "./definitions.ts";
import {
	getAgentConfigDir,
	getEffectiveAgentDefinitions,
	getGlobalAgentDefinitions,
	loadAgentDefaults,
} from "./definitions.ts";
import {
	ROOT_AGENT_FLAG,
	buildRootSystemPrompt,
	getRootAgentCommandSelection,
	getRootAgentDeferredFields,
	getRootAgentDiagnostic,
	readRootAgentConfig,
	resolveRootAgentSelection,
	setRootAgentCommandSelection,
	resolveRootModel,
	resolveRootToolNames,
	type RootAgentSelection,
} from "./root-agent.ts";
import { buildSkillLaunchPlan, formatInjectedSkills } from "../launch/skills.ts";
import { resolveSubagentCwd } from "../launch/runtime-paths.ts";

export type RootAgentRuntime = {
	name: string;
	definition: AgentDefaults;
	injectedSkills?: string;
	selection?: RootAgentSelection;
	/** Summoned agents always append their identity to the current Pi prompt. */
	promptMode?: "append";
};

function getRootAgentCliValue(pi: ExtensionAPI): string | boolean | undefined {
	try {
		return typeof pi.getFlag === "function" ? pi.getFlag(ROOT_AGENT_FLAG) : undefined;
	} catch {
		return undefined;
	}
}

export function getRequestedRootAgentSelection(
	pi: ExtensionAPI,
	baseCwd = process.cwd(),
): RootAgentSelection & { diagnostics: string[] } {
	// Child Pi processes inherit the user/project filesystem. Do not let a
	// parent's persistent mainAgent default silently reconfigure child sessions;
	// child launch behavior remains governed by the existing child plan.
	const isSubagentProcess = Boolean(
		process.env.PI_SUBAGENT_NAME?.trim() ||
		process.env.PI_SUBAGENT_SESSION?.trim() ||
		process.env.PI_SUBAGENT_PARENT_SESSION?.trim(),
	);
	if (isSubagentProcess) return { diagnostics: [] };
	const config = readRootAgentConfig(baseCwd);
	return {
		...resolveRootAgentSelection(
			getRootAgentCliValue(pi),
			process.env.PI_MAIN_AGENT,
			{
				commandValue: getRootAgentCommandSelection(),
				projectValue: config.projectName,
				userValue: config.userName,
			},
		),
		diagnostics: config.diagnostics,
	};
}

export function getRequestedRootAgentName(
	pi: ExtensionAPI,
	baseCwd = process.cwd(),
): string | undefined {
	return getRequestedRootAgentSelection(pi, baseCwd).name;
}

function notifyRootAgent(
	ctx: ExtensionContext,
	message: string,
	type: "info" | "warning" | "error" = "warning",
): void {
	if (typeof ctx.ui?.notify === "function") ctx.ui.notify(message, type);
}

function getCurrentModelRef(ctx: ExtensionContext): string | undefined {
	const model = ctx.model;
	return model ? `${model.provider}/${model.id}` : undefined;
}

export async function prepareRootAgent(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	name: string,
	selection?: RootAgentSelection,
	promptMode?: "append",
): Promise<RootAgentRuntime | null> {
	const definition = selection?.source === "command"
		? getGlobalAgentDefinitions().find((agent) => agent.name === name) ?? null
		: loadAgentDefaults(
			name,
			undefined,
			ctx.cwd,
			resolveSubagentCwd,
			pi.events,
		);
	if (!definition) {
		const configHint = selection?.source === "project-config"
			? `${ctx.cwd}/.pi/subagents.json`
			: selection?.source === "user-config"
			? `${getAgentConfigDir()}/subagents.json`
			: `${getAgentConfigDir()}/agents`;
		notifyRootAgent(
			ctx,
			getRootAgentDiagnostic(name, configHint),
			"warning",
		);
		return null;
	}

	const deferredFields = getRootAgentDeferredFields(definition);
	if (deferredFields.length > 0) {
		notifyRootAgent(
			ctx,
			`Root agent ${JSON.stringify(name)} selected. Child-only fields are deferred for the main session and were not applied: ${deferredFields.join(", ")}.`,
			"warning",
		);
	}

	let injectedSkills: string | undefined;
	if (definition.injectSkills?.trim()) {
		try {
			const skillPlan = await buildSkillLaunchPlan(
				definition.skills,
				definition.injectSkills,
				ctx.cwd,
				definition.cwdBase,
			);
			injectedSkills = formatInjectedSkills(
				skillPlan.injectSkills,
				ctx.cwd,
				skillPlan.betterSkillsActive,
			);
		} catch (error) {
			notifyRootAgent(
				ctx,
				`Root agent ${JSON.stringify(name)} skills were not injected: ${error instanceof Error ? error.message : String(error)}`,
				"warning",
			);
		}
	}
	return { name, definition, injectedSkills, selection, ...(promptMode ? { promptMode } : {}) };
}

export async function applyRootAgentPolicy(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	runtime: RootAgentRuntime | null,
	orchestratorMode: boolean,
): Promise<void> {
	if (!runtime || orchestratorMode) return;
	const { definition } = runtime;
	// A model ref may carry its own `:effort`/thinking suffix. Keep the
	// effective level from model resolution so Pi's editor/footer reflects the
	// profile's actual setting, not only a separate `thinking:` field.
	let thinking = definition.thinking;

	if (definition.model) {
		const resolved = resolveRootModel(
			definition,
			ctx.modelRegistry,
			getCurrentModelRef(ctx),
		);
		if (resolved) thinking = resolved.thinking ?? thinking;
		if (resolved && typeof pi.setModel === "function") {
			try {
				if (!(await pi.setModel(resolved.model))) {
					notifyRootAgent(
						ctx,
						`Root agent ${JSON.stringify(runtime.name)} could not activate model ${JSON.stringify(resolved.modelRef)}; keeping Pi's current model.`,
						"warning",
					);
				}
			} catch (error) {
				notifyRootAgent(
					ctx,
					`Root agent ${JSON.stringify(runtime.name)} model selection failed: ${error instanceof Error ? error.message : String(error)}`,
					"warning",
				);
			}
		} else {
			notifyRootAgent(
				ctx,
				`Root agent ${JSON.stringify(runtime.name)} requested unavailable model ${JSON.stringify(definition.model)}; keeping Pi's current model.`,
				"warning",
			);
		}
	}
	if (thinking && typeof pi.setThinkingLevel === "function") {
		try {
			pi.setThinkingLevel(thinking as Parameters<ExtensionAPI["setThinkingLevel"]>[0]);
		} catch (error) {
			notifyRootAgent(
				ctx,
				`Root agent ${JSON.stringify(runtime.name)} thinking selection failed: ${error instanceof Error ? error.message : String(error)}`,
				"warning",
			);
		}
	}
	if (typeof pi.getAllTools === "function" && typeof pi.getActiveTools === "function" && typeof pi.setActiveTools === "function") {
		const toolNames = resolveRootToolNames(
			pi.getAllTools().map((tool) => tool.name),
			pi.getActiveTools(),
			definition,
		);
		pi.setActiveTools(toolNames);
	}
}

function sessionHasUserMessage(entries: readonly unknown[]): boolean {
	return entries.some((entry) => {
		if (!entry || typeof entry !== "object") return false;
		const value = entry as { role?: unknown; message?: { role?: unknown } };
		return value.role === "user" || value.message?.role === "user";
	});
}

/** Initial prompts apply once to an empty fresh root session, never on reload/resume. */
export function shouldSubmitRootInitialPrompt(
	runtime: RootAgentRuntime | null,
	reason: "startup" | "reload" | "new" | "resume" | "fork",
	entries: readonly unknown[],
): boolean {
	return Boolean(
		runtime?.definition.initialPrompt?.trim() &&
		reason !== "reload" &&
		reason !== "resume" &&
		!sessionHasUserMessage(entries),
	);
}

export function registerRootAgentCommand(
	pi: ExtensionAPI,
	onSummon?: (name: string, ctx: ExtensionContext) => Promise<RootAgentRuntime | null>,
): void {
	if (
		process.env.PI_SUBAGENT_NAME?.trim() ||
		process.env.PI_SUBAGENT_SESSION?.trim() ||
		process.env.PI_SUBAGENT_PARENT_SESSION?.trim()
	) return;
	if (typeof pi.registerCommand !== "function") return;
	try {
		pi.registerCommand("summon", {
			description: "Load a named user agent without resetting the current session",
			handler: async (args, ctx) => {
				const requested = args.trim();
				const definitions = getGlobalAgentDefinitions();
				if (!requested) {
					notifyRootAgent(
						ctx,
						`Usage: /summon <name>. Available: ${definitions.length > 0 ? definitions.map((definition) => definition.name).join(", ") : "none"}.`,
						"info",
					);
					return;
				}
				const normalized = requested.toLocaleLowerCase();
				const matches = definitions.filter(
					(definition) => definition.name.toLocaleLowerCase() === normalized,
				);
				if (matches.length === 0) {
					notifyRootAgent(
						ctx,
						`Agent ${JSON.stringify(requested)} was not found in ${getAgentConfigDir()}/agents. Available: ${definitions.length > 0 ? definitions.map((definition) => definition.name).join(", ") : "none"}.`,
						"error",
					);
					return;
				}
				if (matches.length > 1) {
					notifyRootAgent(
						ctx,
						`Agent name ${JSON.stringify(requested)} is ambiguous; matching definitions: ${matches.map((definition) => definition.name).join(", ")}.`,
						"error",
					);
					return;
				}
				const match = matches[0];
				if (onSummon) {
					const runtime = await onSummon(match.name, ctx);
					if (!runtime) return;
					notifyRootAgent(ctx, `${match.name} here, you asked for me?`, "info");
					return;
				}
				setRootAgentCommandSelection(match.name);
				notifyRootAgent(
					ctx,
					`Selected root agent ${JSON.stringify(match.name)} for the next root session.`,
					"info",
				);
			},
		});
	} catch {
		// A host may already own /summon. Do not make extension startup fail.
	}
}

export function buildRootPrompt(
	event: { systemPrompt: string; systemPromptOptions?: { appendSystemPrompt?: string } },
	runtime: RootAgentRuntime,
): string {
	const definition = runtime.promptMode === "append"
		? { ...runtime.definition, systemPromptMode: "append" as const }
		: runtime.definition;
	return buildRootSystemPrompt(
		event.systemPrompt,
		event.systemPromptOptions?.appendSystemPrompt,
		definition,
		runtime.injectedSkills,
	);
}

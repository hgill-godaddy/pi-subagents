// Report named pi-subagents to Herdr without depending on the managed Herdr extension.

import { execFileSync } from "node:child_process";
import { getMuxBackend } from "./core.ts";
import { getHerdrCurrentPane } from "./herdr.ts";

const HERDR_DISPLAY_AGENT_SOURCE = "herdr:pi";

function normalize(value: string | undefined): string | undefined {
	const trimmed = value?.trim();
	return trimmed || undefined;
}

export function getNamedHerdrDisplayAgent(
	explicitName?: string,
): string | undefined {
	return (
		normalize(explicitName) ??
		normalize(process.env.PI_SUBAGENT_AGENT) ??
		normalize(process.env.PI_SUBAGENT_NAME)
	);
}

/**
 * Best-effort display identity propagation for the current Pi pane.
 *
 * Herdr's managed integration remains the owner of lifecycle state. This
 * package only adds the named display metadata, and silently skips it when
 * there is no named session, no Herdr backend, or a stale/unavailable Herdr.
 */
export function reportNamedHerdrAgent(explicitName?: string): void {
	const displayAgent = getNamedHerdrDisplayAgent(explicitName);
	if (!displayAgent || process.env.HERDR_ENV !== "1") return;
	// Background children inherit the parent's Herdr environment, but only
	// interactive launches receive a child surface identity.
	if (
		normalize(process.env.PI_SUBAGENT_NAME) &&
		!normalize(process.env.PI_SUBAGENT_SURFACE)
	)
		return;

	try {
		if (getMuxBackend() !== "herdr") return;
		const paneId =
			normalize(process.env.HERDR_PANE_ID) ?? getHerdrCurrentPane().paneId;
		execFileSync(
			"herdr",
			[
				"pane",
				"report-metadata",
				paneId,
				"--source",
				HERDR_DISPLAY_AGENT_SOURCE,
				"--display-agent",
				displayAgent,
			],
			{ encoding: "utf8", stdio: "ignore" },
		);
	} catch {
		// Display metadata must never make a Pi session or child launch fail.
	}
}

import {
	assert,
	createTestDir,
	describe,
	it,
	join,
	readFileSync,
	subagentsExtension,
	writeExecutable,
	writeFileSync,
} from "../support/index.ts";
import { reportNamedHerdrAgent } from "../../src/mux/herdr-agent.ts";

function clearHerdrAgentEnv(): void {
	delete process.env.CMUX_SOCKET_PATH;
	delete process.env.HERDR_ENV;
	delete process.env.HERDR_PANE_ID;
	delete process.env.PI_SUBAGENT_AGENT;
	delete process.env.PI_SUBAGENT_MUX;
	delete process.env.PI_SUBAGENT_NAME;
	delete process.env.PI_SUBAGENT_SURFACE;
	delete process.env.TMUX;
}

function writeFakeHerdr(dir: string, mode = "available"): string {
	const logFile = join(dir, "herdr.log");
	writeFileSync(logFile, "");
	writeExecutable(
		dir,
		"herdr",
		`#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_HERDR_LOG"
if [ "$*" = "status server --json" ]; then
  if [ "$FAKE_HERDR_MODE" = "stopped" ]; then
    printf '%s\\n' '{"status":"stopped","running":false,"compatible":true}'
  else
    printf '%s\\n' '{"status":"running","running":true,"compatible":true}'
  fi
  exit 0
fi
if [ "$*" = "pane current --current" ]; then
  printf '%s\\n' '{"result":{"pane":{"pane_id":"w1:p1","tab_id":"w1:t1","workspace_id":"w1"}}}'
  exit 0
fi
if [ "$1" = "pane" ] && [ "$2" = "report-metadata" ]; then
  exit 0
fi
printf '%s\\n' '{"error":{"code":"unknown_command","message":"unsupported fake Herdr command"}}'
exit 1
`,
	);
	process.env.FAKE_HERDR_LOG = logFile;
	process.env.FAKE_HERDR_MODE = mode;
	process.env.HERDR_ENV = "1";
	process.env.PATH = dir;
	return logFile;
}

describe("named Herdr display agent", () => {
	it("reports the agent identity and falls back to the child handle", () => {
		clearHerdrAgentEnv();
		const logFile = writeFakeHerdr(createTestDir());
		process.env.PI_SUBAGENT_MUX = "herdr";
		process.env.HERDR_PANE_ID = "w1:p-child";
		process.env.PI_SUBAGENT_NAME = "review-task";
		process.env.PI_SUBAGENT_SURFACE = "w1:p-child";
		process.env.PI_SUBAGENT_AGENT = "mafee";

		reportNamedHerdrAgent();
		delete process.env.PI_SUBAGENT_AGENT;
		reportNamedHerdrAgent();

		const log = readFileSync(logFile, "utf8");
		assert.match(
			log,
			/pane report-metadata w1:p-child --source herdr:pi --display-agent mafee/,
		);
		assert.match(
			log,
			/pane report-metadata w1:p-child --source herdr:pi --display-agent review-task/,
		);
	});

	it("does nothing without a name", () => {
		clearHerdrAgentEnv();
		const logFile = writeFakeHerdr(createTestDir());
		process.env.PI_SUBAGENT_MUX = "herdr";
		process.env.HERDR_PANE_ID = "w1:p-child";

		reportNamedHerdrAgent();
		assert.doesNotMatch(readFileSync(logFile, "utf8"), /report-metadata/);
	});

	it("does nothing when Herdr is unavailable", () => {
		clearHerdrAgentEnv();
		const logFile = writeFakeHerdr(createTestDir(), "stopped");
		process.env.PI_SUBAGENT_MUX = "herdr";
		process.env.HERDR_PANE_ID = "w1:p-child";
		process.env.PI_SUBAGENT_NAME = "review-task";
		process.env.PI_SUBAGENT_SURFACE = "w1:p-child";

		reportNamedHerdrAgent();
		assert.doesNotMatch(readFileSync(logFile, "utf8"), /report-metadata/);
	});

	it("does nothing outside a Herdr session", () => {
		clearHerdrAgentEnv();
		const logFile = writeFakeHerdr(createTestDir());
		delete process.env.HERDR_ENV;
		process.env.PI_SUBAGENT_MUX = "herdr";
		process.env.HERDR_PANE_ID = "w1:p-child";
		process.env.PI_SUBAGENT_NAME = "review-task";
		process.env.PI_SUBAGENT_SURFACE = "w1:p-child";

		reportNamedHerdrAgent();
		assert.doesNotMatch(readFileSync(logFile, "utf8"), /report-metadata/);
	});

	it("does not report an inherited parent pane for background children", () => {
		clearHerdrAgentEnv();
		const logFile = writeFakeHerdr(createTestDir());
		process.env.PI_SUBAGENT_MUX = "herdr";
		process.env.HERDR_PANE_ID = "w1:p-parent";
		process.env.PI_SUBAGENT_NAME = "background-task";

		reportNamedHerdrAgent();
		assert.doesNotMatch(readFileSync(logFile, "utf8"), /report-metadata/);
	});

	it("does nothing when another multiplexer is active", () => {
		clearHerdrAgentEnv();
		const dir = createTestDir();
		const logFile = writeFakeHerdr(dir);
		writeExecutable(dir, "tmux", "#!/bin/sh\nexit 0\n");
		process.env.PI_SUBAGENT_MUX = "tmux";
		process.env.TMUX = "fake-tmux";
		process.env.HERDR_PANE_ID = "w1:p-child";
		process.env.PI_SUBAGENT_NAME = "review-task";
		process.env.PI_SUBAGENT_SURFACE = "w1:p-child";

		reportNamedHerdrAgent();
		assert.doesNotMatch(readFileSync(logFile, "utf8"), /report-metadata/);
	});

	it("propagates a named interactive child through the extension lifecycle", async () => {
		clearHerdrAgentEnv();
		const logFile = writeFakeHerdr(createTestDir());
		process.env.PI_SUBAGENT_MUX = "herdr";
		process.env.HERDR_PANE_ID = "w1:p-child";
		process.env.PI_SUBAGENT_NAME = "review-task";
		process.env.PI_SUBAGENT_AGENT = "mafee";
		process.env.PI_SUBAGENT_SURFACE = "w1:p-child";

		const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
		subagentsExtension({
			registerFlag() {},
			on(event: string, handler: (event: unknown, ctx: unknown) => unknown) {
				handlers.set(event, handler);
			},
			registerCommand() {},
			registerMessageRenderer() {},
			registerTool() {},
			sendMessage() {},
			getAllTools: () => [],
			getActiveTools: () => [],
			setActiveTools() {},
		} as any);
		await handlers.get("session_start")?.(
			{ type: "session_start", reason: "startup" },
			{
				cwd: createTestDir(),
				hasUI: true,
				ui: { setWidget() {} },
				sessionManager: { getHeader: () => undefined },
			},
		);

		assert.match(
			readFileSync(logFile, "utf8"),
			/pane report-metadata w1:p-child --source herdr:pi --display-agent mafee/,
		);
	});

	it("reports an explicit named root agent", () => {
		clearHerdrAgentEnv();
		const logFile = writeFakeHerdr(createTestDir());
		process.env.PI_SUBAGENT_MUX = "herdr";
		process.env.HERDR_PANE_ID = "w1:p-root";

		reportNamedHerdrAgent("scout");

		assert.match(
			readFileSync(logFile, "utf8"),
			/pane report-metadata w1:p-root --source herdr:pi --display-agent scout/,
		);
	});
});

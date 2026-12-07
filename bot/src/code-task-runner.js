import { spawn as nodeSpawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { MODEL, runClaude } from "./claude-runner.js";

const PLAN_TOOLS = "Read,Glob,Grep";
const IMPLEMENT_TOOLS = "Read,Glob,Grep,Edit,Write,Bash";
const SANDBOX_REQUIRED = "Sandbox is required";

// Implementation must never start without a sandbox. Refuse at construction
// when the settings file does not switch it on and make it mandatory.
function assertSandboxSettings(settingsFile, readFile) {
  let settings;
  try {
    settings = JSON.parse(readFile(settingsFile, "utf8"));
  } catch (error) {
    throw new Error(`code task settings unreadable: ${settingsFile}: ${error.message}`);
  }
  const sandbox = settings?.sandbox;
  if (sandbox?.enabled !== true || sandbox?.failIfUnavailable !== true) {
    throw new Error(
      "code task settings must set sandbox.enabled and sandbox.failIfUnavailable to true",
    );
  }
}

// Runs claude in the sandboxed clone: a read-only plan step with structured
// output, then an implementation step that resumes the same session. The env
// is passed to the child unchanged; the caller builds the allowlisted one.
export function createCodeTaskRunner({
  claudeBin,
  cloneDir,
  settingsFile,
  planSystemPrompt,
  env,
  planTimeoutMs,
  implementTimeoutMs,
  spawn = nodeSpawn,
  readFile = readFileSync,
}) {
  assertSandboxSettings(settingsFile, readFile);

  const serialize = (schema) => (typeof schema === "string" ? schema : JSON.stringify(schema));

  // --strict-mcp-config without --mcp-config: a .mcp.json in the clone must not
  // start any MCP server.
  const common = () => [
    "--model",
    MODEL,
    "--setting-sources",
    "project",
    "--settings",
    settingsFile,
    "--strict-mcp-config",
  ];

  function buildPlanArgs({ sessionId, prompt, schema }) {
    return [
      "-p",
      "--session-id",
      sessionId,
      ...common(),
      "--tools",
      PLAN_TOOLS,
      "--permission-mode",
      "dontAsk",
      "--json-schema",
      serialize(schema),
      "--append-system-prompt",
      planSystemPrompt,
      "--output-format",
      "json",
      "--",
      prompt,
    ];
  }

  // --append-system-prompt is ignored on resume, so it is left out here.
  function buildReviseArgs({ sessionId, prompt, schema }) {
    return [
      "-p",
      "--resume",
      sessionId,
      ...common(),
      "--tools",
      PLAN_TOOLS,
      "--permission-mode",
      "dontAsk",
      "--json-schema",
      serialize(schema),
      "--output-format",
      "json",
      "--",
      prompt,
    ];
  }

  function buildImplementArgs({ sessionId, prompt }) {
    return [
      "-p",
      "--resume",
      sessionId,
      ...common(),
      "--tools",
      IMPLEMENT_TOOLS,
      "--permission-mode",
      "dontAsk",
      "--output-format",
      "json",
      "--",
      prompt,
    ];
  }

  const run = (args, timeoutMs, signal, structured) =>
    runClaude({
      claudeBin,
      args,
      cwd: cloneDir,
      env,
      timeoutMs,
      spawn,
      detached: true,
      structured,
      signal,
    });

  const plan = ({ sessionId, prompt, schema, signal }) =>
    run(buildPlanArgs({ sessionId, prompt, schema }), planTimeoutMs, signal, true);

  const revise = ({ sessionId, prompt, schema, signal }) =>
    run(buildReviseArgs({ sessionId, prompt, schema }), planTimeoutMs, signal, true);

  async function implement({ sessionId, prompt, signal }) {
    const result = await run(
      buildImplementArgs({ sessionId, prompt }),
      implementTimeoutMs,
      signal,
      false,
    );
    if (result.ok && result.text.includes(SANDBOX_REQUIRED)) {
      return { ok: false, reason: "sandbox", detail: result.text.slice(0, 500) };
    }
    return result;
  }

  return { buildPlanArgs, buildReviseArgs, buildImplementArgs, plan, revise, implement };
}

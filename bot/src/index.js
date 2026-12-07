import { execFile, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { loadConfig } from "./config.js";
import { createFigmaReportRunner } from "./figma-report.js";
import { createFigmaHandler } from "./handle-figma.js";
import { createSessionStore } from "./session-store.js";
import { createRateLimiter } from "./rate-limiter.js";
import { createClaudeRunner } from "./claude-runner.js";
import { createQuestionHandler } from "./handle-question.js";
import { createClient, startGateway, createThreadAdapter } from "./gateway.js";
import { buildChildEnv } from "./code-task-env.js";
import {
  DEFAULT_ALLOWED_DOMAINS,
  buildClaudeSettings,
  buildSrtSettings,
  writeSettingsFile,
} from "./code-task-sandbox.js";
import { createCodeTaskLock, codeTaskStateDir } from "./code-task-lock.js";
import { createWorkspace, execFileWithInput } from "./code-task-workspace.js";
import { createCodeTaskRunner } from "./code-task-runner.js";
import { createVerifier } from "./code-task-verify.js";
import { createGithubClient } from "./code-task-github.js";
import { createCodeTaskService, createStrayProcessCheck } from "./code-task-service.js";
import { planSystemPrompt } from "./code-task-text.js";
import { createSajuRunner, buildSajuMcpConfig } from "./saju-runner.js";
import { loadSajuPrompt } from "./saju-prompt.js";
import { redactDetail } from "./redact-log.js";
import { SAJU_DISABLED } from "./replies.js";
import { repoWarnings, submoduleMissingWarning } from "./repo-check.js";

const log = (...args) => console.log(new Date().toISOString(), ...args);

function warnIfRepoDirty(repoRoot) {
  try {
    const output = execFileSync("git", ["status", "--porcelain"], {
      cwd: repoRoot,
      encoding: "utf8",
    });
    for (const warning of repoWarnings(output)) {
      log(warning, output.slice(0, 500));
    }
  } catch (error) {
    log("could not check repo state", error?.message ?? error);
  }
}

// Python runs from bot/ so FIGMA_REPORT_DIR's default ./data/reports lands in
// bot/data/reports, not the repo root. Saju paths resolve against it too.
const botRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const config = loadConfig(process.env, { baseDir: botRoot });
warnIfRepoDirty(config.repoRoot);
// Startup only. An uninitialized submodule stays that way until the host acts,
// so repeating this after every question would just be noise.
const submoduleMissing = submoduleMissingWarning(config.repoRoot);
if (submoduleMissing) log(submoduleMissing);

const store = createSessionStore({ filePath: config.sessionFile }); // one store per file
const limiter = createRateLimiter({
  maxConcurrent: config.maxConcurrent,
  perUserPerMin: config.ratePerUserPerMin,
  dailyQuota: config.dailyQuota,
});
const runner = createClaudeRunner({
  claudeBin: config.claudeBin,
  repoRoot: config.repoRoot,
  timeoutMs: config.timeoutMs,
});

const figmaRunner = createFigmaReportRunner({
  pythonBin: config.pythonBin,
  scriptPath: join(botRoot, "scripts", "figma_comment_scheduler.py"),
  cwd: botRoot,
  timeoutMs: config.figmaTimeoutMs,
  token: config.figmaToken,
  files: config.figmaFiles,
  reportDir: resolve(botRoot, config.figmaReportDir),
});

const answer = createQuestionHandler({ store, limiter, runner, randomUUID, log });
const figmaReport = createFigmaHandler({
  limiter,
  reportRunner: figmaRunner,
  runner,
  randomUUID,
  log,
});
const handle = async (args) => {
  const outcome = await answer(args);
  warnIfRepoDirty(config.repoRoot);
  return outcome;
};

const handleFigma = async (args) => {
  const outcome = await figmaReport(args);
  warnIfRepoDirty(config.repoRoot);
  return outcome;
};

function buildSajuHandler() {
  const disabled = ({ replyDirect }) => replyDirect(SAJU_DISABLED);
  if (!config.sajuSkillDir) {
    log("saju disabled: SAJU_SKILL_DIR is not set");
    return disabled;
  }
  let systemPrompt;
  try {
    systemPrompt = loadSajuPrompt(config.sajuSkillDir);
  } catch (error) {
    log("saju disabled: could not load the skill prompt", error?.message ?? error);
    return disabled;
  }
  try {
    mkdirSync(config.sajuSandboxDir, { recursive: true });
    const sajuStore = createSessionStore({ filePath: config.sajuSessionFile });
    const sajuRunner = createSajuRunner({
      claudeBin: config.claudeBin,
      sandboxDir: config.sajuSandboxDir,
      systemPrompt,
      mcpConfig: buildSajuMcpConfig({
        nodeBin: process.execPath,
        serverPath: join(botRoot, "src", "saju-mcp-server.js"),
        skillDir: config.sajuSkillDir,
        pythonBin: config.pythonBin,
        engineTimeoutMs: config.sajuEngineTimeoutMs,
      }),
      timeoutMs: config.sajuTimeoutMs,
    });
    // The limiter is shared with the other handlers. No warnIfRepoDirty here:
    // saju never touches the repo. The log wrapper redacts failure details,
    // which can echo birth data.
    return createQuestionHandler({
      store: sajuStore,
      limiter,
      runner: sajuRunner,
      randomUUID,
      log: redactDetail(log),
    });
  } catch (error) {
    log("saju disabled: setup failed", error?.message ?? error);
    return disabled;
  }
}
const handleSaju = buildSajuHandler();

const PLAN_TIMEOUT_MS = 10 * 60 * 1000;
const IMPLEMENT_TIMEOUT_MS = 40 * 60 * 1000;
const VERIFY_TIMEOUT_MS = 20 * 60 * 1000;
const SHUTDOWN_GRACE_MS = 10 * 1000;

function buildCodeTask() {
  const settings = config.codeTask;
  if (!settings) {
    log("code task disabled: not configured");
    return null;
  }
  try {
    // Lock and per-push token files live here, outside CODE_TASK_HOME (spec
    // 5.1). Listed as protected so the sandbox can neither read nor write it.
    const stateDir = codeTaskStateDir(botRoot);
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    // Same input as scripts/setup-code-task.sh step 5 (plus the state dir,
    // which sits under the repo root). The runner validates the claude
    // settings file at construction, so these are written first.
    const protectedPaths = [
      ...new Set([
        config.repoRoot,
        stateDir,
        dirname(settings.claudeSettingsFile),
        dirname(settings.srtSettingsFile),
      ]),
    ];
    const input = {
      codeTaskHome: settings.home,
      readRoots: [...new Set([settings.javaHome, settings.androidSdk, settings.toolchainJdk])],
      allowedDomains: DEFAULT_ALLOWED_DOMAINS,
      protectedPaths,
    };
    writeSettingsFile(settings.srtSettingsFile, buildSrtSettings(input));
    writeSettingsFile(settings.claudeSettingsFile, buildClaudeSettings(input));

    const env = buildChildEnv(process.env, {
      gradleHome: settings.gradleHome,
      androidHome: settings.androidHome,
      codeTaskHome: settings.home,
    });
    const github = createGithubClient({ repo: settings.repo, token: settings.token });
    const service = createCodeTaskService({
      config,
      lock: createCodeTaskLock({ filePath: join(stateDir, "lock.json") }),
      workspace: createWorkspace({
        cloneDir: settings.cloneDir,
        gradleHome: settings.gradleHome,
        androidSdk: settings.androidSdk,
        toolchainJdk: settings.toolchainJdk,
        repo: settings.repo,
        env,
        // Feeds stdin (pack-objects) and always closes it.
        execFile: execFileWithInput(execFile),
        secretDir: stateDir,
      }),
      runner: createCodeTaskRunner({
        claudeBin: config.claudeBin,
        cloneDir: settings.cloneDir,
        settingsFile: settings.claudeSettingsFile,
        planSystemPrompt: planSystemPrompt(),
        env,
        planTimeoutMs: PLAN_TIMEOUT_MS,
        implementTimeoutMs: IMPLEMENT_TIMEOUT_MS,
      }),
      verifier: createVerifier({
        srtBin: settings.srtBin,
        srtSettingsFile: settings.srtSettingsFile,
        cloneDir: settings.cloneDir,
        env,
        timeoutMs: VERIFY_TIMEOUT_MS,
      }),
      github,
      // The whole CODE_TASK_HOME, not only the clone: a stray process can sit
      // in the gradle home and still write the clone's .git (N-2).
      checkStrayProcesses: createStrayProcessCheck({ dirs: [settings.home, settings.cloneDir] }),
      randomUUID,
      log,
    });
    return { service, github };
  } catch (error) {
    log("code task disabled: setup failed", error?.message ?? error);
    return null;
  }
}
const codeTaskParts = buildCodeTask();
const codeTask = codeTaskParts?.service;
const client = createClient();

async function onReady() {
  if (!codeTaskParts) return;
  // Recovery first: the gateway keeps code task entry closed until this returns.
  await codeTask.recover({
    fetchThread: async (id) => {
      const thread = await client.channels.fetch(id).catch(() => null);
      return thread ? createThreadAdapter(thread) : null;
    },
  });
  // Never log the token: only the gate verdict and which files fail it.
  // Not awaited: it is a network call and must not delay readiness.
  codeTaskParts.github
    .checkCiGate()
    .then((gate) => log("code task CI gate", { ok: gate.ok, missing: gate.missing }))
    .catch((error) => log("code task CI gate check failed", error?.message ?? error));
}

if (codeTask) {
  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log(`${signal} received, shutting down`);
    let timer;
    try {
      await Promise.race([
        codeTask.shutdown(),
        new Promise((resolve) => {
          timer = setTimeout(resolve, SHUTDOWN_GRACE_MS);
        }),
      ]);
    } catch (error) {
      log("code task shutdown failed", error?.message ?? error);
    }
    clearTimeout(timer);
    try {
      await client.destroy();
    } catch (error) {
      log("client destroy failed", error?.message ?? error);
    }
    process.exit(0);
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

await startGateway({ config, handle, handleFigma, handleSaju, codeTask, onReady, client, log });

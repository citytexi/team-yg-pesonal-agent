import { homedir, tmpdir } from "node:os";
import { join, relative, resolve, isAbsolute, sep } from "node:path";

const REQUIRED = ["DISCORD_TOKEN", "GUILD_ID", "ALLOWED_CHANNEL_IDS", "REPO_ROOT", "CLAUDE_BIN"];

function readNumber(env, key, fallback) {
  const raw = env[key];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new Error(`${key} must be a number, got: ${raw}`);
  return value;
}

// `키:라벨` 쌍을 쉼표로 잇는다. 라벨에 콜론이 들어갈 수 있어 첫 콜론에서만 가른다.
// 라벨을 생략하면 키가 그대로 라벨이 된다.
function readFigmaFiles(raw) {
  if (!raw) return [];
  return raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .map((entry) => {
      const at = entry.indexOf(":");
      const key = (at === -1 ? entry : entry.slice(0, at)).trim();
      const label = (at === -1 ? "" : entry.slice(at + 1).trim()) || key;
      if (key.length === 0) {
        throw new Error(`FIGMA_FILES entry has no file key: ${entry}`);
      }
      return { key, label };
    });
}

function isInside(parent, child) {
  const rel = relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel));
}

function readIdList(raw) {
  return (raw || "")
    .split(",")
    .map((id) => id.trim())
    .filter((id) => id.length > 0);
}

// The code task is optional. Missing user ids, token, or home turns it off.
function readCodeTask(env, baseDir) {
  const userIds = readIdList(env.CODE_TASK_USER_IDS);
  const token = env.CODE_TASK_GITHUB_TOKEN || "";
  const home = env.CODE_TASK_HOME || "";
  if (userIds.length === 0 || !token || !home) return null;

  if (!isAbsolute(home)) throw new Error("CODE_TASK_HOME must be an absolute path");
  // Inside the repo tree, the sandboxed task could read the bot's own files.
  if (isInside(resolve(env.REPO_ROOT), resolve(home))) {
    throw new Error("CODE_TASK_HOME must be outside REPO_ROOT");
  }
  for (const key of ["JAVA_HOME", "TOOLCHAIN_JDK", "ANDROID_HOME"]) {
    if (!env[key]) throw new Error(`${key} is required when the code task is enabled`);
  }

  const adminIds = readIdList(env.CODE_TASK_ADMIN_IDS);
  const settingsDir = join(env.HOME || homedir(), ".teamyg-bot");
  return {
    userIds: [...new Set([...userIds, ...adminIds])],
    adminIds,
    home,
    cloneDir: join(home, "clone", "TEAMYG-Android"),
    gradleHome: join(home, "gradle-home"),
    androidHome: join(home, "android-home"),
    repo: env.CODE_TASK_REPO || "mash-up-kr/TEAMYG-Android",
    token,
    dailyQuota: readNumber(env, "CODE_TASK_DAILY_QUOTA", 10),
    claudeSettingsFile:
      env.CODE_TASK_CLAUDE_SETTINGS_FILE || join(settingsDir, "claude-settings.json"),
    srtSettingsFile: env.CODE_TASK_SRT_SETTINGS_FILE || join(settingsDir, "srt-settings.json"),
    srtBin: env.SRT_BIN || resolve(baseDir, "node_modules", ".bin", "srt"),
    javaHome: env.JAVA_HOME,
    toolchainJdk: env.TOOLCHAIN_JDK,
    androidSdk: env.ANDROID_HOME,
  };
}

export function loadConfig(env, { baseDir = process.cwd() } = {}) {
  for (const key of REQUIRED) {
    if (!env[key]) throw new Error(`Missing required setting: ${key}`);
  }

  const allowedChannelIds = env.ALLOWED_CHANNEL_IDS.split(",")
    .map((id) => id.trim())
    .filter((id) => id.length > 0);
  if (allowedChannelIds.length === 0) {
    throw new Error("ALLOWED_CHANNEL_IDS must list at least one channel id");
  }

  const sessionFile = env.SESSION_FILE || "./data/sessions.json";
  const timeoutMs = readNumber(env, "TIMEOUT_MS", 300000);

  // Relative paths resolve against baseDir (bot/), not the process cwd. A
  // sandbox that moved with the launch directory would break --resume.
  const sajuSessionFile = resolve(baseDir, env.SAJU_SESSION_FILE || "./data/saju-sessions.json");
  const sajuSandboxDir = resolve(
    baseDir,
    env.SAJU_SANDBOX_DIR || join(tmpdir(), "teamyg-bot-saju-sandbox"),
  );
  if (sajuSessionFile === resolve(baseDir, sessionFile)) {
    throw new Error("SAJU_SESSION_FILE must differ from SESSION_FILE");
  }
  // Inside the repo tree, git status and auto memory could leak into saju sessions.
  if (isInside(resolve(env.REPO_ROOT), sajuSandboxDir)) {
    throw new Error("SAJU_SANDBOX_DIR must be outside REPO_ROOT");
  }

  return {
    discordToken: env.DISCORD_TOKEN,
    guildId: env.GUILD_ID,
    allowedChannelIds,
    repoRoot: env.REPO_ROOT,
    claudeBin: env.CLAUDE_BIN,
    sessionFile,
    maxConcurrent: readNumber(env, "MAX_CONCURRENT", 2),
    ratePerUserPerMin: readNumber(env, "RATE_PER_USER_PER_MIN", 2),
    dailyQuota: readNumber(env, "DAILY_QUOTA", 60),
    timeoutMs,
    // Figma 리포트는 선택 기능이다. 설정이 없으면 목록이 비고, 명령은 거절된다.
    figmaToken: env.FIGMA_TOKEN || "",
    figmaFiles: readFigmaFiles(env.FIGMA_FILES),
    pythonBin: env.PYTHON_BIN || "python3",
    figmaReportDir: env.FIGMA_REPORT_DIR || "./data/reports",
    figmaTimeoutMs: readNumber(env, "FIGMA_TIMEOUT_MS", 120000),
    // Saju is optional. An empty skill dir disables the command.
    sajuSkillDir: env.SAJU_SKILL_DIR || "",
    sajuSandboxDir,
    sajuSessionFile,
    sajuTimeoutMs: readNumber(env, "SAJU_TIMEOUT_MS", timeoutMs),
    sajuEngineTimeoutMs: readNumber(env, "SAJU_ENGINE_TIMEOUT_MS", 30000),
    codeTask: readCodeTask(env, baseDir),
  };
}

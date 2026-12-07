import { join } from "node:path";

// Must match BYTE_BUDDY_VERSION in scripts/setup-code-task.sh.
export const BYTE_BUDDY_VERSION = "1.18.2";

export function byteBuddyAgentPath(codeTaskHome) {
  return join(codeTaskHome, "agents", `byte-buddy-agent-${BYTE_BUDDY_VERSION}.jar`);
}

// Copied from the bot's own env when present. Everything else, including every
// bot secret, is dropped: the child runs code from an untrusted task.
const COPIED_KEYS = [
  "PATH",
  "HOME",
  "LANG",
  "JAVA_HOME",
  "ANDROID_HOME",
  "TOOLCHAIN_JDK",
  "CLAUDE_CONFIG_DIR",
];

// Env for every child process of a code task (git, claude, srt, gradle).
export function buildChildEnv(source, { gradleHome, androidHome, codeTaskHome }) {
  const env = {};
  for (const key of COPIED_KEYS) {
    if (source[key] !== undefined) env[key] = source[key];
  }
  env.GRADLE_USER_HOME = gradleHome;
  env.ANDROID_USER_HOME = androidHome;
  env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = "1";
  // Same value as scripts/setup-code-task.sh; never inherited from the source.
  env.JAVA_TOOL_OPTIONS =
    `-Djava.io.tmpdir=${join(codeTaskHome, "tmp")} -javaagent:${byteBuddyAgentPath(codeTaskHome)}`;
  return env;
}

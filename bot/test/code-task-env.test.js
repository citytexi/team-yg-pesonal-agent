import { test } from "node:test";
import assert from "node:assert/strict";
import { buildChildEnv, byteBuddyAgentPath } from "../src/code-task-env.js";

const dirs = { gradleHome: "/ct/gradle-home", androidHome: "/ct/android-home", codeTaskHome: "/ct" };
const source = {
  DISCORD_TOKEN: "d",
  FIGMA_TOKEN: "f",
  CODE_TASK_GITHUB_TOKEN: "g",
  REPO_ROOT: "/repo",
  FOO: "bar",
  PATH: "/usr/bin",
  HOME: "/home/me",
  LANG: "en_US.UTF-8",
  JAVA_HOME: "/jdk17",
  ANDROID_HOME: "/sdk",
  TOOLCHAIN_JDK: "/jdk21",
  CLAUDE_CONFIG_DIR: "/home/me/.claude-bot",
  GRADLE_USER_HOME: "/elsewhere",
  JAVA_TOOL_OPTIONS: "-Dattacker=1",
};

test("secrets and arbitrary keys never reach the child", () => {
  const env = buildChildEnv(source, dirs);
  for (const key of ["DISCORD_TOKEN", "FIGMA_TOKEN", "CODE_TASK_GITHUB_TOKEN", "REPO_ROOT", "FOO"]) {
    assert.equal(key in env, false, key);
  }
});

test("allow-listed keys are copied", () => {
  const env = buildChildEnv(source, dirs);
  assert.equal(env.PATH, "/usr/bin");
  assert.equal(env.HOME, "/home/me");
  assert.equal(env.LANG, "en_US.UTF-8");
  assert.equal(env.JAVA_HOME, "/jdk17");
  assert.equal(env.ANDROID_HOME, "/sdk");
  assert.equal(env.TOOLCHAIN_JDK, "/jdk21");
  assert.equal(env.CLAUDE_CONFIG_DIR, "/home/me/.claude-bot");
});

test("absent allow-listed keys are not invented", () => {
  const env = buildChildEnv({ PATH: "/p" }, dirs);
  assert.equal("LANG" in env, false);
  assert.equal("CLAUDE_CONFIG_DIR" in env, false);
  assert.equal("TOOLCHAIN_JDK" in env, false);
});

test("bot-owned values override the source", () => {
  const env = buildChildEnv(source, dirs);
  assert.equal(env.GRADLE_USER_HOME, "/ct/gradle-home");
  assert.equal(env.ANDROID_USER_HOME, "/ct/android-home");
  assert.equal(env.CLAUDE_CODE_DISABLE_AUTO_MEMORY, "1");
});

test("JAVA_TOOL_OPTIONS is built by the bot and the source value is ignored", () => {
  const env = buildChildEnv(source, dirs);
  assert.equal(
    env.JAVA_TOOL_OPTIONS,
    "-Djava.io.tmpdir=/ct/tmp -javaagent:/ct/agents/byte-buddy-agent-1.18.2.jar",
  );
  assert.equal(byteBuddyAgentPath("/ct"), "/ct/agents/byte-buddy-agent-1.18.2.jar");
  const without = buildChildEnv({ PATH: "/p" }, dirs);
  assert.match(without.JAVA_TOOL_OPTIONS, /^-Djava\.io\.tmpdir=/);
});

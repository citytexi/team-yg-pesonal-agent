// Text for `!작업` (code task): claude prompts, the plan JSON schema, PR/commit/branch text.
// Discord-facing Korean strings live in replies.js. Nothing here carries PERSONA_DIRECTIVE or
// MEME_DIRECTIVE: the requester must be able to read the plan precisely.

import { censorProfanity } from "./profanity-filter.js";

const TYPES = ["Feature", "Bug", "Refactor"];
const ZERO_WIDTH_SPACE = "​";
const PR_TITLE_LIMIT = 100;
const GRADLE_COMMAND =
  "./gradlew --no-daemon -Pkotlin.compiler.execution.strategy=in-process ktlintCheck test";

// Spec section 5.3. The bot code enforces this; the model is told so it refuses early.
const FORBIDDEN_PATHS = [
  ".github/** (CI workflows)",
  "build-logic/**",
  "gradle/** (libs.versions.toml and the wrapper included)",
  "*.gradle.kts, *.gradle, gradle.properties, gradlew, gradlew.bat",
  "local.properties, **/google-services.json",
  ".claude/**, CLAUDE.md, **/CLAUDE.md",
  "adding symlinks, changing submodules, changing executable bits",
];

export const PLAN_SCHEMA = JSON.stringify({
  type: "object",
  additionalProperties: false,
  required: ["decision", "reason", "type", "title", "planText", "uiDiffExpected"],
  properties: {
    decision: { type: "string", enum: ["plan", "refuse"] },
    reason: { type: "string" },
    type: { type: "string", enum: TYPES },
    title: { type: "string", maxLength: 60 },
    planText: { type: "string", maxLength: 6000 },
    uiDiffExpected: { type: "boolean" },
  },
});

/** Replaces every `@` with `@` + U+200B so GitHub/Discord never turn it into a mention. */
export function neutralizeMentions(text) {
  return text.replaceAll("@", `@${ZERO_WIDTH_SPACE}`);
}

/** Wraps text in a fence longer than any backtick run inside it. */
export function fenced(text) {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}\n${text}\n${fence}`;
}

function oneLine(text) {
  return text.replace(/\s+/g, " ").trim();
}

export function planSystemPrompt() {
  return [
    "너는 안드로이드 앱 저장소(TEAMYG-Android)의 코드 변경 요청을 계획으로 바꾸는 도우미다. 요청자는 개발자가 아니라 기획자일 수 있다.",
    "파일을 고치지 말고 읽기만 하라. 이 단계에서는 어떤 파일도 만들거나 수정하거나 지우지 않는다.",
    "",
    "다음 셋 중 하나라도 해당하면 계획을 세우지 말고 decision을 \"refuse\"로 하고 reason에 이유를 한국어로 적어라.",
    "1. 정책이나 디자인이 정해지지 않아 요청만으로 무엇을 만들지 정할 수 없다.",
    "2. 서버 계약(API 요청·응답) 변경이 있어야 동작한다.",
    "3. 범위가 너무 커서 한 번의 PR로 다루기 어렵다.",
    "",
    "다음 경로는 어떤 경우에도 고칠 수 없다. 이 경로를 고쳐야 하는 요청도 \"refuse\"로 한다.",
    ...FORBIDDEN_PATHS.map((path) => `- ${path}`),
    "",
    "계획은 기획자가 읽는 글이다. planText에는 아래 네 가지만 한국어로 담는다.",
    "- 무엇이 어떻게 달라지는가 (화면·동작 기준)",
    "- 바꿀 파일 수와 대표 경로",
    "- 확인이 필요한 가정이 있으면 그 목록",
    "- UI diff로 확인할 수 있는 변경인지 여부",
    "",
    "type은 Feature, Bug, Refactor 중 하나, title은 60자 이내의 한국어 한 줄 요약이다. 화면이 달라지는 변경이면 uiDiffExpected를 true로 한다.",
    "decision이 \"plan\"이면 reason은 빈 문자열로 둔다. 말투는 담백한 존댓말로 쓰고 농담·밈·이모지는 쓰지 않는다.",
  ].join("\n");
}

export function planPrompt(request) {
  return `다음 요청을 읽고 계획을 세워라.\n\n요청:\n${request}`;
}

export function revisePrompt(feedback) {
  return `요청자가 계획에 대해 다음 의견을 남겼다. 반영해서 계획을 다시 세워라. 여전히 파일은 고치지 말고 읽기만 하라.\n\n의견:\n${feedback}`;
}

export function implementPrompt() {
  return [
    "확인된 계획대로 코드를 고쳐라. 계획에 없는 변경은 하지 마라.",
    "TEAMYG-Android 저장소의 CLAUDE.md 규칙을 따른다.",
    `끝나면 스스로 확인하라: \`${GRADLE_COMMAND}\``,
    "다음 경로는 건드리지 마라. 건드리면 결과가 버려진다.",
    ...FORBIDDEN_PATHS.map((path) => `- ${path}`),
    "커밋하지 마라. git commit과 push는 봇이 한다.",
  ].join("\n");
}

function requireType(type) {
  if (!TYPES.includes(type)) throw new Error(`invalid code task type: ${String(type)}`);
}

// Requester identity must not reach the public PR or commit (spec 6.6), so
// Discord user and role mentions are dropped from every model or user text.
// Bare snowflake ids (17-20 digits) go too: the model sees the raw request and
// could copy an id without the <@...> wrapper.
function stripDiscordMentions(text) {
  return String(text ?? "")
    .replace(/<@&\s*\d+\s*>/g, "<@role>")
    .replace(/<@!?\s*\d+\s*>/g, "<@user>")
    .replace(/(?<!\d)\d{17,20}(?!\d)/g, "<id>");
}

export function prTitle({ type, title }) {
  requireType(type);
  const prefix = `[${type}/bot] `;
  const room = PR_TITLE_LIMIT - prefix.length;
  const flat = oneLine(censorProfanity(stripDiscordMentions(title)));
  if (flat.length === 0) throw new Error("code task title is empty");
  // Code points, so a surrogate pair never breaks in half.
  return prefix + Array.from(flat).slice(0, room).join("").trimEnd();
}

export function prBody({ request, planText, diffStat, threadUrl, template }) {
  const botSection = [
    "## 디스코드 봇 작업",
    "",
    "디스코드 봇이 연 PR입니다.",
    "",
    "### 원래 요청",
    fenced(neutralizeMentions(stripDiscordMentions(request))),
    "",
    "### 확인된 계획",
    fenced(neutralizeMentions(censorProfanity(stripDiscordMentions(planText)))),
    "",
    "### 변경 요약",
    fenced(neutralizeMentions(stripDiscordMentions(diffStat))),
    "",
    "### 로컬 검증",
    `봇 호스트에서 \`${GRADLE_COMMAND}\`를 통과했습니다.`,
    "",
    "### 디스코드 스레드",
    threadUrl,
    "",
  ].join("\n");
  return template ? `${template.trimEnd()}\n\n${botSection}` : botSection;
}

export function commitMessage({ type, title }) {
  requireType(type);
  return `${type.toLowerCase()}: ${oneLine(censorProfanity(stripDiscordMentions(title)))}\n\nOpened from a Discord code task.`;
}

export function branchName(now, id) {
  const slug = String(id).toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 8);
  if (slug.length < 8) throw new Error("code task id is too short for a branch name");
  const kst = new Date(now.getTime() + 9 * 60 * 60 * 1000);
  const date = kst.toISOString().slice(0, 10).replaceAll("-", "");
  return `bot/${date}-${slug}`;
}

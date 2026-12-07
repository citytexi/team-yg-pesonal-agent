import { splitMessage } from "./message-split.js";
import { censorProfanity } from "./profanity-filter.js";
import { fenced, neutralizeMentions } from "./code-task-text.js";

const THREAD_NAME_LIMIT = 80;
// Discord measures the name in UTF-16 code units, so an emoji costs two.
const DISCORD_THREAD_NAME_LIMIT = 100;
const RESUME_NOTICE = "이전 맥락이 끊겨 새로 시작합니다.";
export const THINKING = "찾는 중입니다. 30초에서 2분 걸립니다.";

const REJECTIONS = {
  daily: "오늘 질문 한도를 다 썼습니다. 내일 다시 물어봐 주세요.",
  user: "질문이 너무 빠릅니다. 잠시 뒤에 다시 물어봐 주세요.",
  concurrent: "지금 처리 중인 질문이 많습니다. 잠시 뒤에 다시 물어봐 주세요.",
};

const FAILURES = {
  timeout: "시간이 초과됐습니다. 질문을 좁혀서 다시 물어봐 주세요.",
  exit: "답변을 만들지 못했습니다. 잠시 뒤에 다시 물어봐 주세요.",
  parse: "답변을 읽지 못했습니다. 잠시 뒤에 다시 물어봐 주세요.",
  error: "답변 도중 문제가 생겼습니다. 잠시 뒤에 다시 물어봐 주세요.",
  empty: "답변이 비어 있었습니다. 질문을 바꿔서 다시 물어봐 주세요.",
};

const FALLBACK_FAILURE = "답변에 실패했습니다. 잠시 뒤에 다시 물어봐 주세요.";
const FALLBACK_REJECTION = "지금은 질문을 받을 수 없습니다. 잠시 뒤에 다시 물어봐 주세요.";

export const FIGMA_RUNNING = "Figma 코멘트를 모으는 중입니다. 1분에서 2분 걸립니다.";
const SUMMARY_HEADING = "**개발 필요 항목 (봇이 리포트를 읽고 추린 것입니다)**";
export const SUMMARY_FAILED = "리포트는 위에 그대로 있습니다. 개발 필요 항목 요약만 실패했습니다.";

const FIGMA_FAILURES = {
  "missing-token": "FIGMA_TOKEN 이 설정돼 있지 않아 리포트를 만들지 못했습니다.",
  "no-files": "FIGMA_FILES 에 조회할 파일이 없어 리포트를 만들지 못했습니다.",
  exit: "Figma 조회가 실패했습니다. 토큰이 만료됐거나 파일 접근 권한이 없을 수 있습니다.",
  timeout: "Figma 조회가 시간 안에 끝나지 않았습니다. 잠시 뒤에 다시 시도해 주세요.",
  empty: "리포트가 비어 있었습니다. 조건에 맞는 코멘트가 없었을 수 있습니다.",
};

const FALLBACK_FIGMA_FAILURE = "리포트를 만들지 못했습니다. 잠시 뒤에 다시 시도해 주세요.";

export function threadName(question) {
  const flat = question.replace(/\s+/g, " ").trim();
  if (flat.length === 0) return "위키 질문";

  // Array.from splits on code points, so a surrogate pair never breaks in half.
  let points = Array.from(flat).slice(0, THREAD_NAME_LIMIT);
  while (points.join("").length > DISCORD_THREAD_NAME_LIMIT) points.pop();
  const name = points.join("");
  // A bot-owned name must never look like a saju thread, or doc follow-ups
  // in it would route to saju.
  // The same goes for code task threads.
  if (name.startsWith(SAJU_THREAD_PREFIX)) return name.replace(/^🔮\s*/u, "") || "위키 질문";
  if (name.startsWith(CODE_TASK_THREAD_PREFIX)) {
    return name.slice(CODE_TASK_THREAD_PREFIX.length).replace(/^[\s·]+/u, "") || "위키 질문";
  }
  return name;
}

export function rejectionText(reason) {
  return REJECTIONS[reason] ?? FALLBACK_REJECTION;
}

export function failureText(reason) {
  return FAILURES[reason] ?? FALLBACK_FAILURE;
}

export function answerMessages(text, { resumeFailed = false } = {}) {
  const answer = censorProfanity(text);
  const body = resumeFailed ? `${RESUME_NOTICE}\n\n${answer}` : answer;
  const messages = splitMessage(body, 2000);
  // An empty array would leave the thread silent forever.
  return messages.length > 0 ? messages : [FAILURES.empty];
}

// 날짜는 기계의 시간대가 아니라 KST 로 찍는다. 리포트 자체가 KST 기준이라
// 둘이 어긋나면 어제 리포트가 오늘 이름을 달고 올라온다.
export function figmaThreadName(at = new Date()) {
  const kst = new Date(at.getTime() + 9 * 60 * 60 * 1000);
  return `Figma 코멘트 리포트 ${kst.toISOString().slice(0, 10)}`;
}

export function figmaFailureText(reason) {
  return FIGMA_FAILURES[reason] ?? FALLBACK_FIGMA_FAILURE;
}

// 원문은 손대지 않는다. 머리말도 꼬리말도 붙이지 않는 것이 이 함수의 일이다.
export function reportMessages(text) {
  const messages = splitMessage(text, 2000);
  return messages.length > 0 ? messages : [FIGMA_FAILURES.empty];
}

export function summaryMessages(text) {
  return splitMessage(`${SUMMARY_HEADING}\n\n${censorProfanity(text)}`, 2000);
}

export const SAJU_THREAD_PREFIX = "🔮 사주";
export const SAJU_THINKING = "사주를 계산하는 중입니다. 30초에서 1분 걸립니다.";
export const SAJU_DISABLED = "사주 기능이 설정돼 있지 않습니다.";
export const SAJU_EMPTY_INPUT = "사주를 보려고 해. 입력 폼을 보여 줘.";

// The name carries only the date. Birth data typed by the user must never end up
// in a thread title, which every channel member can read.
export function sajuThreadName(at = new Date()) {
  const kst = new Date(at.getTime() + 9 * 60 * 60 * 1000);
  return `${SAJU_THREAD_PREFIX} ${kst.toISOString().slice(0, 10)}`;
}

export function sajuMovedText(threadId) {
  return `사주는 새 스레드에서 봅니다: <#${threadId}>`;
}

// ---- Code task (`!작업`) ----------------------------------------------------------------------
// Work-mode replies carry no persona or memes. Anything that embeds model or tool output goes
// through censorProfanity, neutralizes `@`, and stays within Discord's 2000 characters.

export const CODE_TASK_THREAD_PREFIX = "🛠 작업";
export const CODE_TASK_DISABLED = "코드 작업 기능이 설정돼 있지 않습니다.";
export const CODE_TASK_CI_NOT_READY =
  "코드 작업은 아직 켜지 않았습니다. CI가 `bot/*` 브랜치 PR에서 시크릿 없이 도는지 확인돼야 합니다.";
export const CODE_TASK_NOT_ALLOWED = "코드 작업을 요청할 수 있는 사용자가 아닙니다.";
export const CODE_TASK_EMPTY = "요청 내용을 같이 적어 주세요. 예: `!작업 홈 화면 버튼 색을 바꿔줘`";
export const CODE_TASK_PREPARING = "코드를 준비하고 계획을 세우는 중입니다. 몇 분 걸립니다.";
export const CODE_TASK_IMPLEMENTING = "계획대로 구현하고 검증하는 중입니다. 10분 넘게 걸릴 수 있습니다.";
export const CODE_TASK_NO_CHANGES = "고친 파일이 없어 PR을 열지 않았습니다.";
export const CODE_TASK_UI_DIFF_NONE = "화면 비교 결과 없음(대상 경로 아님 또는 차이 없음).";
export const CODE_TASK_CANCELED = "작업을 취소했습니다.";
export const CODE_TASK_TIMED_OUT = "30분 동안 확인이 없어 작업을 취소했습니다.";
export const CODE_TASK_NOT_REQUESTER = "이 작업을 요청한 사람과 관리자만 할 수 있습니다.";
export const CODE_TASK_FINISHED = "이 작업은 이미 끝났습니다.";
export const CODE_TASK_RESTARTED = "봇이 재시작돼 이 작업은 이어 하지 않습니다. 필요하면 다시 요청해 주세요.";
export const CODE_TASK_JDWP_OPEN =
  "디버거가 열린 JVM이 있어 코드 작업을 시작하지 않습니다. 디버그 세션을 끄고 다시 요청해 주세요.";
export const CODE_TASK_STRAY_PROCESSES =
  "작업이 끝난 뒤에도 남은 프로세스를 정리하지 못해 결과를 쓰지 않았습니다. PR을 열지 않았습니다.";
export const CODE_TASK_QUARANTINED =
  "남은 프로세스가 있어 작업 클론을 정리하지 않고 코드 작업을 잠가 두었습니다. 다음 요청 때 다시 확인해 깨끗하면 풀립니다. 계속 막히면 봇 관리자에게 알려 주세요.";
export const CODE_TASK_QUARANTINE_HELD =
  "이전 코드 작업이 남긴 프로세스를 아직 정리하지 못해 새 작업을 시작하지 않습니다. 봇 관리자에게 알려 주세요.";
export const CODE_TASK_RUNNING = "작업이 진행 중입니다. 끝나면 이 스레드에 결과를 올립니다.";
export const CODE_TASK_NOTHING_TO_CANCEL = "여기에는 취소할 코드 작업이 없습니다. 작업 스레드에서 말해 주세요.";
export const CODE_TASK_NOT_READY = "봇이 막 켜져 준비 중입니다. 잠시 뒤 다시 요청해 주세요.";
export const CODE_TASK_SEE_THREAD = "결과는 스레드를 확인해 주세요.";
export const CODE_TASK_DAILY_LIMIT = "오늘 코드 작업 한도를 다 썼습니다. 내일 다시 요청해 주세요.";

const CODE_TASK_PLAN_NOTICE =
  "계획대로 진행하려면 확인해 주세요. 의견이 있으면 이 스레드에 적어 주세요.\n이 요청 문구가 public PR에 그대로 실립니다. 이름, 연락처, 멘션 같은 개인정보가 있으면 지금 취소하고 다시 요청해 주세요.";

const CODE_TASK_FAILURES = {
  prepare: "코드를 준비하지 못했습니다. 잠시 뒤에 다시 요청해 주세요.",
  plan: "계획을 만들지 못했습니다. 요청을 바꿔서 다시 요청해 주세요.",
  implement: "구현 도중 문제가 생겼습니다. 잠시 뒤에 다시 요청해 주세요.",
  verify: "검증을 마치지 못했습니다. 잠시 뒤에 다시 요청해 주세요.",
  push: "브랜치를 올리지 못했습니다. 잠시 뒤에 다시 요청해 주세요.",
  pr: "PR을 열지 못했습니다. 잠시 뒤에 다시 요청해 주세요.",
  timeout: "시간이 초과됐습니다. 요청을 좁혀서 다시 요청해 주세요.",
};
const CODE_TASK_FALLBACK_FAILURE = "작업에 실패했습니다. 잠시 뒤에 다시 요청해 주세요.";

const DISCORD_LIMIT = 2000;

// Drops a leading lone low surrogate left behind by slicing in the middle of a pair.
function keepEnd(text, count) {
  const cut = text.slice(Math.max(0, text.length - count));
  return /^[\udc00-\udfff]/.test(cut) ? cut.slice(1) : cut;
}

function keepStart(text, count) {
  const cut = text.slice(0, count);
  return /[\ud800-\udbff]$/.test(cut) ? cut.slice(0, -1) : cut;
}

function safeText(text) {
  return neutralizeMentions(censorProfanity(String(text ?? "")));
}

// `head` + a fenced block holding the end of `text`, within the 2000-character limit.
function headedBlock(head, text) {
  const body = safeText(text);
  // Slicing can only shorten backtick runs, so the fence of the full text is an upper bound.
  const fenceLength = fenced(body).indexOf("\n");
  const room = DISCORD_LIMIT - head.length - 2 * fenceLength - 2;
  return head + fenced(keepEnd(body, Math.max(0, room)));
}

export function codeTaskThreadName(title) {
  const flat = censorProfanity(String(title ?? "")).replace(/\s+/g, " ").trim();
  if (flat.length === 0) return CODE_TASK_THREAD_PREFIX;
  const points = Array.from(`${CODE_TASK_THREAD_PREFIX} · ${flat}`).slice(0, THREAD_NAME_LIMIT);
  while (points.join("").length > DISCORD_THREAD_NAME_LIMIT) points.pop();
  return points.join("");
}

export function codeTaskMovedText(threadId) {
  return `코드 작업은 새 스레드에서 진행합니다: <#${threadId}>`;
}

export function codeTaskBusy(threadId) {
  if (threadId == null || threadId === "") {
    return "다른 코드 작업이 진행 중입니다. 끝난 뒤에 다시 요청해 주세요.";
  }
  return `다른 코드 작업이 진행 중입니다: <#${threadId}>. 끝난 뒤에 다시 요청해 주세요.`;
}

export function codeTaskPlanMessages(planText) {
  const plan = splitMessage(safeText(planText), DISCORD_LIMIT);
  return [...plan, CODE_TASK_PLAN_NOTICE];
}

export function codeTaskRefused(reason) {
  const text = String(reason ?? "").trim() || "이유가 적히지 않았습니다.";
  return headedBlock("이 요청은 계획 없이 멈춥니다. 이유:\n", text);
}

export function codeTaskVerifyFailed(tail) {
  return headedBlock("빌드·테스트 검증에 실패해 PR을 열지 않았습니다. 마지막 출력입니다.\n", tail);
}

export function codeTaskViolations(list) {
  return headedBlock(
    "금지된 경로를 건드려 결과를 버렸습니다. PR을 열지 않았습니다.\n",
    list.map(String).join("\n"),
  );
}

export function codeTaskPrOpened(url) {
  return `draft PR을 열었습니다: ${url}\nready 전환과 머지는 개발자가 합니다.`;
}

const CHECK_CONCLUSIONS = {
  success: "통과",
  failure: "실패",
  cancelled: "취소됨",
  timed_out: "시간 초과",
  skipped: "건너뜀",
  neutral: "중립",
};

export function codeTaskChecks(runs) {
  const lines = runs.map((run) => {
    const state =
      run.status === "completed" ? (CHECK_CONCLUSIONS[run.conclusion] ?? String(run.conclusion)) : "진행 중";
    return `${run.name}: ${state}`;
  });
  return keepStart(safeText(lines.join("\n")), DISCORD_LIMIT);
}

export function codeTaskUiDiff({ url, imageUrls = [] }) {
  const lines = [`UI diff 결과: ${url}`, ...imageUrls];
  return keepStart(safeText(lines.join("\n")), DISCORD_LIMIT);
}

export function codeTaskFailed(stage) {
  return CODE_TASK_FAILURES[stage] ?? CODE_TASK_FALLBACK_FAILURE;
}

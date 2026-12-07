import { test } from "node:test";
import assert from "node:assert/strict";
import * as R from "../src/replies.js";
import { threadName, rejectionText, failureText, answerMessages, sajuThreadName, sajuMovedText, SAJU_THREAD_PREFIX } from "../src/replies.js";

test("쓰레드 이름은 80자를 넘지 않는다", () => {
  assert.ok(threadName("가".repeat(200)).length <= 80);
});

test("쓰레드 이름의 개행을 공백으로 바꾼다", () => {
  assert.equal(threadName("첫 줄\n둘째 줄"), "첫 줄 둘째 줄");
});

test("사주 접두어로 시작하는 질문도 스레드 이름은 사주 접두어를 갖지 않는다", () => {
  const name = threadName("🔮 사주 정책 뭐야");
  assert.ok(!name.startsWith(SAJU_THREAD_PREFIX));
  assert.ok(name.length > 0 && name.length <= 100);
});

test("빈 질문에도 이름이 있다", () => {
  assert.equal(threadName("   "), "위키 질문");
});

test("거절 사유마다 다른 문구를 쓴다", () => {
  const texts = ["daily", "user", "concurrent"].map(rejectionText);
  assert.equal(new Set(texts).size, 3);
  for (const text of texts) assert.ok(text.length > 0);
});

test("모르는 거절 사유에는 거절 문구가 나간다", () => {
  const text = rejectionText("unknown-reason");
  assert.ok(text.length > 0);
  assert.notEqual(text, failureText("unknown-reason"), "거절인데 실패 문구가 나가면 안 된다");
});

test("실패 사유마다 문구가 있다", () => {
  for (const reason of ["timeout", "exit", "parse", "error", "empty"]) {
    assert.ok(failureText(reason).length > 0);
  }
});

test("모르는 사유에도 문구를 준다", () => {
  assert.ok(failureText("unknown-reason").length > 0);
});

test("실패 문구에 경로나 스택을 넣지 않는다", () => {
  for (const reason of ["timeout", "exit", "parse", "error", "empty"]) {
    const text = failureText(reason);
    assert.ok(!text.includes("/"), `경로처럼 보이는 문구: ${text}`);
    assert.ok(!text.includes("Error:"), `스택처럼 보이는 문구: ${text}`);
  }
});

test("이모지 경계에서 글자를 쪼개지 않는다", () => {
  const name = threadName("가" + "😀".repeat(85));
  for (let i = 0; i < name.length; i += 1) {
    const code = name.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = name.charCodeAt(i + 1);
      assert.ok(next >= 0xdc00 && next <= 0xdfff, `외짝 하이 서로게이트 ${i}`);
      i += 1;
    } else {
      assert.ok(!(code >= 0xdc00 && code <= 0xdfff), `외짝 로우 서로게이트 ${i}`);
    }
  }
});

test("이모지만 있어도 디스코드 상한 100 코드 유닛을 넘지 않는다", () => {
  assert.ok(threadName("😀".repeat(200)).length <= 100);
});

test("본문이 비어도 빈 배열을 주지 않는다", () => {
  const messages = answerMessages("", { resumeFailed: false });
  assert.equal(messages.length, 1);
  assert.ok(messages[0].length > 0);
});

test("맥락이 끊기면 첫 조각에 안내를 붙인다", () => {
  const messages = answerMessages("답변", { resumeFailed: true });
  assert.ok(messages[0].includes("새로 시작"));
  assert.ok(messages[0].includes("답변"));
});

test("정상 답변에는 안내를 붙이지 않는다", () => {
  assert.deepEqual(answerMessages("답변", { resumeFailed: false }), ["답변"]);
});

test("긴 답변을 나눈다", () => {
  const messages = answerMessages(("가".repeat(99) + "\n").repeat(40), { resumeFailed: false });
  assert.ok(messages.length > 1);
  for (const message of messages) assert.ok(message.length <= 2000);
});

test("사주 스레드 이름은 KST 날짜만 담는다", () => {
  assert.equal(sajuThreadName(new Date("2026-10-22T16:00:00Z")), "🔮 사주 2026-10-23");
  assert.ok(sajuThreadName().startsWith(SAJU_THREAD_PREFIX));
});

test("사주 이동 안내는 스레드 멘션을 담는다", () => {
  assert.equal(sajuMovedText("42"), "사주는 새 스레드에서 봅니다: <#42>");
});

test("threadName 은 작업 접두어도 뗀다", () => {
  assert.ok(!threadName("🛠 작업 · 무언가").startsWith("🛠"));
  assert.ok(!threadName("🛠 작업").startsWith("🛠"));
  assert.ok(threadName("🛠 작업").length > 0);
});

test("codeTaskThreadName", () => {
  const n = R.codeTaskThreadName("버튼\n색 변경");
  assert.ok(n.startsWith(R.CODE_TASK_THREAD_PREFIX));
  assert.ok(!n.includes("\n"));
  assert.ok(n.length <= 100);
  assert.ok(R.codeTaskThreadName("가".repeat(300)).length <= 100);
  assert.equal(R.codeTaskThreadName("  "), R.CODE_TASK_THREAD_PREFIX);
});

test("codeTaskBusy 는 채널 멘션으로 링크한다", () => {
  assert.ok(R.codeTaskBusy("123").includes("<#123>"));
});

test("codeTaskPlanMessages: 분할, 2000자 이하, 마지막에 public PR 안내", () => {
  const m = R.codeTaskPlanMessages("가".repeat(4500));
  assert.ok(m.length >= 3);
  assert.ok(m.every((x) => x.length <= 2000));
  assert.ok(m.at(-1).includes("public PR"));
});

test("codeTaskPlanMessages: 욕설 필터를 거친다", () => {
  const m = R.codeTaskPlanMessages("씨발 고쳐").join("\n");
  assert.ok(!m.includes("씨발"));
});

test("codeTaskVerifyFailed: 코드블록, 2000자 이하, 끝부분 유지, @ 무력화", () => {
  const tail = "A".repeat(5000) + "\nFINAL @everyone ```boom```";
  const m = R.codeTaskVerifyFailed(tail);
  assert.ok(m.length <= 2000);
  assert.ok(m.includes("FINAL"));
  assert.ok(!/@(?!\u200b)/.test(m));
  assert.ok(m.includes("````\n"));
  assert.ok(m.trimEnd().endsWith("````"));
});

test("codeTaskRefused 와 codeTaskViolations 는 2000자 이하이고 @ 를 무력화한다", () => {
  const r = R.codeTaskRefused("@here " + "가".repeat(3000));
  assert.ok(r.length <= 2000);
  assert.ok(!/@(?!\u200b)/.test(r));
  const v = R.codeTaskViolations(["@x/.github/a", ".claude/b"]);
  assert.ok(v.includes(".claude/b"));
  assert.ok(!/@(?!\u200b)/.test(v));
  assert.ok(R.codeTaskViolations(Array.from({ length: 500 }, (_, i) => `path/${i}/file.kt`)).length <= 2000);
});

test("나머지 문구는 문자열이고 codeTaskPrOpened 는 url 을 담는다", () => {
  for (const k of ["CODE_TASK_DISABLED", "CODE_TASK_CI_NOT_READY", "CODE_TASK_NOT_ALLOWED", "CODE_TASK_EMPTY",
    "CODE_TASK_PREPARING", "CODE_TASK_IMPLEMENTING", "CODE_TASK_NO_CHANGES", "CODE_TASK_UI_DIFF_NONE",
    "CODE_TASK_CANCELED", "CODE_TASK_TIMED_OUT", "CODE_TASK_NOT_REQUESTER", "CODE_TASK_FINISHED",
    "CODE_TASK_RESTARTED", "CODE_TASK_DAILY_LIMIT"]) {
    assert.equal(typeof R[k], "string", k);
    assert.ok(R[k].length > 0 && R[k].length <= 2000, k);
  }
  assert.ok(R.codeTaskPrOpened("https://github.com/o/r/pull/1").includes("https://github.com/o/r/pull/1"));
  assert.ok(R.codeTaskFailed("verify").length > 0);
  assert.ok(R.codeTaskFailed("unknown-stage").length > 0);
});

test("codeTaskChecks: 한 줄씩", () => {
  const m = R.codeTaskChecks([
    { name: "lint", status: "completed", conclusion: "success" },
    { name: "unit-test", status: "in_progress", conclusion: null },
  ]);
  assert.equal(m.split("\n").length, 2);
  assert.ok(m.includes("lint") && m.includes("unit-test"));
  assert.ok(m.length <= 2000);
});

test("codeTaskUiDiff 는 링크와 이미지 URL 을 줄마다 담는다", () => {
  const m = R.codeTaskUiDiff({ url: "https://x/y", updatedAt: "t", imageUrls: ["https://i/1.png", "https://i/2.png"] });
  assert.deepEqual(m.split("\n").slice(1), ["https://i/1.png", "https://i/2.png"]);
  assert.ok(m.includes("https://x/y") && m.length <= 2000);
});

test("codeTaskRefused 는 펜스 블록이다", () => {
  const r = R.codeTaskRefused("씨발 ``` @here");
  assert.ok(r.includes("````\n") && !r.includes("씨발") && !/@(?!\u200b)/.test(r));
});

test("codeTaskThreadName 은 욕설을 거른다", () => {
  assert.ok(!R.codeTaskThreadName("씨발 버튼").includes("씨발"));
});

test("플랜 안내에 멘션 경고가 있다", () => {
  assert.ok(R.codeTaskPlanMessages("x").at(-1).includes("멘션"));
});

test("codeTaskBusy(null) 은 링크 없이 진행 중이라고 답한다", () => {
  const m = R.codeTaskBusy(null);
  assert.ok(!m.includes("<#"));
  assert.ok(!m.includes("null"));
  assert.ok(m.includes("진행 중"));
});

test("CODE_TASK_JDWP_OPEN 은 디버거 안내 문구다", () => {
  assert.equal(typeof R.CODE_TASK_JDWP_OPEN, "string");
  assert.ok(R.CODE_TASK_JDWP_OPEN.includes("디버거"));
});

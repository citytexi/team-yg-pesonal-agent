import { test } from "node:test";
import assert from "node:assert/strict";
import {
  PLAN_SCHEMA,
  planSystemPrompt,
  planPrompt,
  revisePrompt,
  implementPrompt,
  prTitle,
  prBody,
  commitMessage,
  branchName,
} from "../src/code-task-text.js";
import { PERSONA_DIRECTIVE } from "../src/claude-runner.js";
import { MEME_DIRECTIVE } from "../src/memes.js";

const BODY = { request: "r", planText: "p", diffStat: "d", threadUrl: "https://discord.com/channels/1/2" };
const ZW = "@​";

test("PLAN_SCHEMA 는 decision enum 과 엄격한 객체 규칙을 가진다", () => {
  const s = JSON.parse(PLAN_SCHEMA);
  assert.deepEqual(s.properties.decision.enum, ["plan", "refuse"]);
  assert.equal(s.type, "object");
  assert.equal(s.additionalProperties, false);
  assert.deepEqual([...s.required].sort(), ["decision", "planText", "reason", "title", "type", "uiDiffExpected"]);
  assert.equal(s.properties.title.maxLength, 60);
  assert.equal(s.properties.planText.maxLength, 6000);
  assert.deepEqual(s.properties.type.enum, ["Feature", "Bug", "Refactor"]);
  assert.equal(s.properties.uiDiffExpected.type, "boolean");
});

test("planSystemPrompt: 페르소나 없음, 금지 경로와 읽기 전용 지시 있음", () => {
  const p = planSystemPrompt();
  assert.ok(!p.includes(PERSONA_DIRECTIVE.split("\n")[0].slice(0, 30)));
  assert.ok(!p.includes(MEME_DIRECTIVE.split("\n")[0].slice(0, 30)));
  assert.ok(p.includes(".github/"));
  assert.ok(p.includes("CLAUDE.md"));
  assert.ok(p.includes("읽기만"));
  assert.ok(p.includes("서버 계약"));
});

test("planPrompt 와 revisePrompt 는 입력을 담는다", () => {
  assert.ok(planPrompt("버튼 색 바꿔줘").includes("버튼 색 바꿔줘"));
  assert.ok(revisePrompt("범위를 줄여줘").includes("범위를 줄여줘"));
});

test("implementPrompt: gradle 명령, 금지, 커밋 금지", () => {
  const p = implementPrompt();
  assert.ok(p.includes("./gradlew --no-daemon -Pkotlin.compiler.execution.strategy=in-process ktlintCheck test"));
  assert.ok(p.includes("커밋하지"));
  assert.ok(p.includes("CLAUDE.md"));
  assert.ok(p.includes(".github/"));
});

test("prTitle: 줄바꿈 제거, 정규식 일치", () => {
  const t = prTitle({ type: "Bug", title: "a\nb" });
  assert.equal(t, "[Bug/bot] a b");
  assert.equal(/^\[([A-Za-z]+)(?:\/[^\]]+)?\]/.exec(t)[1], "Bug");
});

test("prTitle: 공백 연속 접기, 100자 제한, 잘못된 type 은 throw", () => {
  assert.equal(prTitle({ type: "Feature", title: "  a \r\n\t  b  " }), "[Feature/bot] a b");
  assert.ok(prTitle({ type: "Refactor", title: "가".repeat(300) }).length <= 100);
  assert.throws(() => prTitle({ type: "Chore", title: "x" }));
  assert.throws(() => prTitle({ type: undefined, title: "x" }));
});

test("prBody: @ 는 제로폭 문자가 붙는다", () => {
  const b = prBody({ ...BODY, request: "@everyone <@123> @octocat 고쳐줘", planText: "@a", diffStat: "@b" });
  assert.ok(!b.includes("@octocat"));
  assert.ok(b.includes(`${ZW}octocat`));
  assert.ok(b.includes(`${ZW}everyone`));
  assert.ok(!/@(?!​)/.test(b));
});

test("prBody: 템플릿이 맨 위, 봇 섹션이 아래. 템플릿은 건드리지 않는다", () => {
  const t = prBody({ ...BODY, template: "## 변경 사항\n@team 확인\n" });
  assert.ok(t.startsWith("## 변경 사항"));
  assert.ok(t.includes("@team 확인"));
  assert.ok(t.indexOf("## 디스코드 봇 작업") > t.indexOf("## 변경 사항"));
  const n = prBody({ ...BODY, template: null });
  assert.ok(n.startsWith("## 디스코드 봇 작업"));
  assert.ok(n.includes(BODY.threadUrl));
  assert.ok(n.includes("디스코드 봇이 연 PR"));
});

test("prBody: 요청과 계획은 계산한 펜스 안에 들어가 구조를 닫지 못한다", () => {
  const evil = "x\n`````\n## 가짜 제목\n<!-- c -->";
  const b = prBody({ ...BODY, request: evil, planText: "``` y ```" });
  const m = /(`{3,})\n(?:[\s\S]*?)\1\n/.exec(b);
  assert.ok(m);
  // fence around the request is longer than the 5-backtick run inside
  assert.ok(b.includes("``````\nx\n`````\n## 가짜 제목"));
  // the plan fence is longer than 3
  assert.ok(b.includes("````\n``` y ```\n````"));
});

test("commitMessage", () => {
  const m = commitMessage({ type: "Feature", title: "t" });
  assert.equal(m, "feature: t\n\nOpened from a Discord code task.");
  assert.ok(m.includes("Discord code task"));
  assert.equal(commitMessage({ type: "Bug", title: "a\nb" }).split("\n")[0], "bug: a b");
});

test("branchName: KST 날짜와 id 앞 8자", () => {
  assert.equal(branchName(new Date("2026-12-07T16:00:00Z"), "ABCD-1234-ef"), "bot/20261208-abcd1234");
  assert.equal(branchName(new Date("2026-12-07T14:59:59Z"), "ABCD-1234-ef"), "bot/20261207-abcd1234");
  assert.throws(() => branchName(new Date(), "ab-12"));
});

test("prBody: 계획 욕설 검열, 디스코드 멘션 제거", () => {
  const b = prBody({ ...BODY, request: "<@123> <@!45> <@&6> 해줘", planText: "씨발 계획" });
  assert.ok(!b.includes("씨발"));
  assert.ok(b.includes("<@\u200buser> <@\u200buser> <@\u200brole>"));
  assert.ok(!/<@!?&?\d/.test(b));
});

test("prTitle, commitMessage 는 욕설을 거르고 빈 제목은 throw", () => {
  assert.ok(!prTitle({ type: "Bug", title: "씨발 수정" }).includes("씨발"));
  assert.ok(!commitMessage({ type: "Bug", title: "씨발 수정" }).includes("씨발"));
  assert.throws(() => prTitle({ type: "Bug", title: " \n " }));
});

test("모델이 만든 제목·계획과 diffStat 에서도 디스코드 멘션 ID 를 지운다", () => {
  const ID = "123456789012345678";
  const plan = { type: "Feature", title: `<@${ID}> 버튼 <@!${ID}> <@&${ID}>` };
  const title = prTitle(plan);
  const message = commitMessage(plan);
  const body = prBody({
    ...BODY,
    planText: `요청자 <@${ID}> 와 ${ID} 확인, 숫자 1234 는 그대로`,
    diffStat: ` app/<@${ID}>.kt | 1 +`,
  });
  for (const text of [title, message, body]) {
    assert.ok(!text.includes(ID), text);
  }
  assert.ok(body.includes("요청자 <@\u200buser> 와 <id> 확인, 숫자 1234 는 그대로"));
  assert.equal(title, "[Feature/bot] <@user> 버튼 <@user> <@role>");
  assert.ok(message.startsWith("feature: <@user> 버튼 <@user> <@role>\n"));
});

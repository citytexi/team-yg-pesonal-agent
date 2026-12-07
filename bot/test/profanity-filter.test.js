import test from "node:test";
import assert from "node:assert/strict";
import { censorProfanity, REPLACEMENT } from "../src/profanity-filter.js";
import { answerMessages, reportMessages, summaryMessages } from "../src/replies.js";

test("욕은 쌰갈로 바뀐다", () => {
  for (const word of ["씨발", "시발", "씨바", "씨팔", "시팔", "ㅅㅂ", "ㅆㅂ", "존나", "졸라", "ㅈㄴ", "개새끼", "병신", "ㅂㅅ", "좆", "지랄", "미친놈", "엿먹어"]) {
    const out = censorProfanity(`이거 ${word} 뭐냐`);
    assert.ok(out.includes(REPLACEMENT), word);
    assert.ok(!out.includes(word), word);
  }
});

test("가림표와 숫자를 끼워도 걸린다", () => {
  assert.equal(censorProfanity("시1발"), REPLACEMENT);
  assert.equal(censorProfanity("씨*발"), REPLACEMENT);
  assert.equal(censorProfanity("개.새.끼"), REPLACEMENT);
});

test("욕이 아닌 낱말은 건드리지 않는다", () => {
  for (const text of ["시발점", "시발역", "김씨 바로 와", "시바견", "병원 신관", "개발 새 기능", "존재", "미친 듯이 빠르다"]) {
    assert.equal(censorProfanity(text), text);
  }
});

test("모델이 쓴 답변과 요약은 거르고 Figma 리포트 원문은 그대로 둔다", () => {
  assert.ok(!answerMessages("씨발 이것도 몰라?").join("").includes("씨발"));
  assert.ok(!summaryMessages("존나 많네").join("").includes("존나"));
  assert.ok(reportMessages("코멘트: 씨발").join("").includes("씨발"));
});

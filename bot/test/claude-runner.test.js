import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { spawn as nodeSpawnForTest } from "node:child_process";
import { createClaudeRunner, PERSONA_DIRECTIVE, withoutSecrets } from "../src/claude-runner.js";
import { MEMES, MEME_DIRECTIVE } from "../src/memes.js";

const here = dirname(fileURLToPath(import.meta.url));
const FAKE = join(here, "fixtures", "fake-claude.mjs");

function runner(mode, timeoutMs = 5000) {
  return createClaudeRunner({
    claudeBin: process.execPath,
    claudeArgsPrefix: [FAKE],
    repoRoot: here,
    timeoutMs,
    env: { ...process.env, FAKE_MODE: mode },
  });
}

test("첫 질문 인자에 --session-id 가 들어간다", () => {
  const args = runner("success").buildArgs({ question: "질문", sessionId: "uuid-1" });
  assert.ok(args.includes("--session-id"));
  assert.equal(args[args.indexOf("--session-id") + 1], "uuid-1");
  assert.ok(!args.includes("--resume"));
});

test("되물음 인자에 --resume 이 들어간다", () => {
  const args = runner("success").buildArgs({ question: "질문", sessionId: "uuid-1", resume: true });
  assert.ok(args.includes("--resume"));
  assert.equal(args[args.indexOf("--resume") + 1], "uuid-1");
  assert.ok(!args.includes("--session-id"));
});

test("쓰기·실행·외부 도구를 항상 차단한다", () => {
  const args = runner("success").buildArgs({ question: "질문", sessionId: "uuid-1" });
  const at = args.indexOf("--disallowed-tools");
  assert.ok(at > -1);
  const blocked = args.slice(at + 1, args.indexOf("--output-format"));
  for (const tool of ["Bash", "Edit", "Write", "NotebookEdit", "WebFetch", "WebSearch", "Agent"]) {
    assert.ok(blocked.includes(tool), `${tool} 이 차단 목록에 없다`);
  }
});

test("봇 자신의 디렉토리를 읽지 못하게 막는다", () => {
  const args = runner("success").buildArgs({ question: "질문", sessionId: "uuid-1" });
  assert.ok(args.includes("Read(./bot/**)"), "bot/ 읽기 차단이 없으면 .env 가 새어 나간다");
  // 지금은 Read 차단이 Grep 까지 막지만(2026-09-17 실측), 그 판정에 기대지 않는다.
  assert.ok(args.includes("Grep(./bot/**)"), "bot/ 검색 차단이 빠졌다");
});

test("서브모듈의 문서·규칙 경로를 읽지 못하게 막는다", () => {
  const args = runner("success").buildArgs({ question: "질문", sessionId: "uuid-1" });
  const blocked = args.slice(args.indexOf("--disallowed-tools") + 1, args.indexOf("--output-format"));
  const paths = ["wiki/**", "docs/**", ".claude/**", ".github/**", "CLAUDE.md"];
  for (const path of paths) {
    for (const tool of ["Read", "Grep"]) {
      const rule = `${tool}(./TEAMYG-Android/${path})`;
      assert.ok(blocked.includes(rule), `${rule} 이 차단 목록에 없다`);
    }
  }
});

test("ask 스킬 지시를 시스템 프롬프트로 붙인다", () => {
  const args = runner("success").buildArgs({ question: "질문", sessionId: "uuid-1" });
  const at = args.indexOf("--append-system-prompt");
  assert.ok(at > -1, "지시가 없으면 봇이 위키만 보던 예전 동작으로 돌아간다");
  assert.match(args[at + 1], /ask/);
});

test("질문 답변에는 페르소나 지시가 함께 붙는다", () => {
  const args = runner("success").buildArgs({ question: "질문", sessionId: "uuid-1" });
  const prompt = args[args.indexOf("--append-system-prompt") + 1];
  assert.ok(PERSONA_DIRECTIVE.length > 0);
  assert.ok(prompt.includes(PERSONA_DIRECTIVE), "페르소나가 빠지면 봇이 존댓말로 돌아간다");
  assert.match(prompt, /ask/, "페르소나가 스킬 지시를 밀어내면 안 된다");
});

test("되물음에도 페르소나가 붙는다", () => {
  const args = runner("success").buildArgs({ question: "질문", sessionId: "uuid-1", resume: true });
  const prompt = args[args.indexOf("--append-system-prompt") + 1];
  assert.ok(prompt.includes(PERSONA_DIRECTIVE));
});

test("시스템 프롬프트를 따로 주면 페르소나가 섞이지 않는다", () => {
  // Figma 요약은 자기 지시를 넘긴다. 리포트 요약까지 사나워질 이유가 없다.
  const args = runner("success").buildArgs({ question: "질문", sessionId: "uuid-1", systemPrompt: "요약만 하라" });
  assert.equal(args[args.indexOf("--append-system-prompt") + 1], "요약만 하라");
});

test("페르소나는 말투만 바꾸고 근거 규약과 선을 남긴다", () => {
  assert.match(PERSONA_DIRECTIVE, /반말/);
  assert.match(PERSONA_DIRECTIVE, /구어체/, "문어체 평서문(~다)으로 쓰면 보고서처럼 읽힌다");
  assert.match(PERSONA_DIRECTIVE, /지어내지 않는다/);
  assert.match(PERSONA_DIRECTIVE, /욕설과 비속어는 쓰지 않는다/, "봇이 채널에서 욕을 했다");
  assert.doesNotMatch(PERSONA_DIRECTIVE, /욕설과 비속어를 쓴다/);
  assert.match(PERSONA_DIRECTIVE, /외모, 가족, 신상은 건드리지 않는다/);
  assert.match(PERSONA_DIRECTIVE, /개인정보/, "놀림의 재료로 실제 개인정보를 쓰면 유출이다");
  assert.match(PERSONA_DIRECTIVE, /혐오·차별 표현은 쓰지 않는다/);
});

test("질문 답변과 되물음에 밈 지시가 붙는다", () => {
  for (const resume of [false, true]) {
    const args = runner("success").buildArgs({ question: "질문", sessionId: "uuid-1", resume });
    const prompt = args[args.indexOf("--append-system-prompt") + 1];
    assert.ok(prompt.includes(MEME_DIRECTIVE));
    assert.ok(prompt.includes(PERSONA_DIRECTIVE), "밈 지시가 페르소나를 밀어내면 안 된다");
  }
});

test("밈 지시는 목록의 모든 밈을 싣는다", () => {
  assert.equal(MEMES.length, 64);
  for (const { phrase, when } of MEMES) {
    assert.ok(phrase && when, "문구와 쓸 상황이 둘 다 있어야 한다");
    assert.ok(MEME_DIRECTIVE.includes(`- ${phrase}: ${when}`), `${phrase} 가 지시에 없다`);
  }
  assert.equal(new Set(MEMES.map((m) => m.phrase)).size, MEMES.length, "같은 밈이 두 번 들어갔다");
});

test("밈 지시는 남용과 목록 밖 밈을 막는다", () => {
  assert.match(MEME_DIRECTIVE, /답변 하나에 밈은 하나까지만/);
  assert.match(MEME_DIRECTIVE, /목록에 없는 밈과 유행어는 쓰지 않는다/);
  assert.match(MEME_DIRECTIVE, /팩트를 빼거나 바꾸지 않는다/);
  assert.match(MEME_DIRECTIVE, /근거 블록과 기준 시점 블록 안에서는 쓰지 않는다/);
  assert.match(MEME_DIRECTIVE, /반말로 바꾸지 않는다/, "예?·아뇨아뇨아뇨를 반말로 고치면 밈이 깨진다");
});

test("밈 지시는 2026년 밈을 먼저 싣고 우선 고르게 한다", () => {
  assert.match(MEME_DIRECTIVE, /2026년 밈과 팀 내부 밈을 먼저 고른다/);
  const at = (line) => MEME_DIRECTIVE.indexOf(line);
  assert.ok(at("[2026년]") < at("[팀 내부]") && at("[팀 내부]") < at("[2025년]"), "2026년 묶음이 맨 앞이어야 한다");
  assert.ok(at("- 딸깍:") > at("[2026년]") && at("- 딸깍:") < at("[팀 내부]"), "10월 이후 밈은 2026년 묶음에 든다");
  assert.ok(at("- 밤티:") > at("[2025년]"), "2025년 밈은 2025년 묶음에 든다");
});

test("빼기로 한 밈과 묶음 이름은 지시에 없다", () => {
  // "한남 말투"는 구성 표현 넷만 따로 넣었다. 묶음 이름은 성별 비하 표현이다.
  for (const banned of ["한남", "도티", "호신술", "참교육", "탱장연", "변기"]) {
    assert.ok(!MEME_DIRECTIVE.includes(banned), `${banned} 이 지시에 들어갔다`);
  }
});

test("쉬었음 청년의 변형에는 사람 집단을 넣지 못하게 한다", () => {
  const meme = MEMES.find((m) => m.phrase === "쉬었음 청년");
  assert.match(meme.when, /사람 집단은 넣지 않는다/, "파생형에 성별·세대 혐오 표현이 있다");
});

test("실존 인물에서 나온 밈과 위험한 혼잣말은 쓰임을 좁혀 둔다", () => {
  const nyangi = MEMES.find((m) => m.phrase === "○○냥이");
  assert.match(nyangi.when, /실존 인물·시험·집단 이름은 넣지 않는다/, "원래 실존 인물을 겨냥한 멸칭이다");
  const monologue = MEMES.find((m) => m.phrase === "어쩔까? 걍 죽을까?");
  assert.match(monologue.when, /질문자를 향해 쓰지 않는다/, "질문자에게 향하면 자해 권유로 읽힌다");
  const marriage = MEMES.find((m) => m.phrase === "미혼 앤 비혼");
  assert.match(marriage.when, /혼인·연애 상태는 빈칸에 넣지 않는다/);
  const emoji = MEMES.find((m) => m.phrase.includes("이거 제 이모지야"));
  assert.match(emoji.when, /발음을 틀리게 적지 않는다/, "원본 인물은 미성년 외국인이라 서툰 한국어를 흉내 내면 조롱이 된다");
});

test("되물음에도 같은 지시가 붙는다", () => {
  const args = runner("success").buildArgs({ question: "질문", sessionId: "uuid-1", resume: true });
  assert.ok(args.includes("--append-system-prompt"));
});

test("지시가 질문 인자를 밀어내지 않는다", () => {
  const args = runner("success").buildArgs({ question: "질문", sessionId: "uuid-1" });
  assert.equal(args.at(-2), "--");
  assert.equal(args.at(-1), "질문");
});

test("자식 프로세스 환경에 디스코드 토큰을 넘기지 않는다", async () => {
  let captured = null;
  const spy = (bin, args, options) => {
    captured = options;
    return nodeSpawnForTest(bin, args, options);
  };
  const r = createClaudeRunner({
    claudeBin: process.execPath,
    claudeArgsPrefix: [FAKE],
    repoRoot: here,
    timeoutMs: 5000,
    env: { ...process.env, FAKE_MODE: "success", DISCORD_TOKEN: "super-secret" },
    spawn: spy,
  });
  await r.ask({ question: "질문", sessionId: "uuid-1" });
  assert.equal(captured.env.DISCORD_TOKEN, undefined);
  assert.equal(captured.env.FAKE_MODE, "success");
});

test("모델을 claude-sonnet-5-5 로 고정한다", () => {
  const args = runner("success").buildArgs({ question: "질문", sessionId: "uuid-1" });
  const at = args.indexOf("--model");
  assert.ok(at > -1);
  assert.equal(args[at + 1], "claude-sonnet-5-5");
});

test("되물음에서도 모델을 고정한다", () => {
  const args = runner("success").buildArgs({ question: "질문", sessionId: "uuid-1", resume: true });
  assert.equal(args[args.indexOf("--model") + 1], "claude-sonnet-5-5");
});

test("--restricted 를 절대 넣지 않는다", () => {
  const args = runner("success").buildArgs({ question: "질문", sessionId: "uuid-1" });
  assert.ok(!args.includes("--restricted"));
});

test("질문을 -- 뒤 마지막 인자로 넘긴다", () => {
  const args = runner("success").buildArgs({ question: "질문", sessionId: "uuid-1" });
  assert.equal(args.at(-2), "--");
  assert.equal(args.at(-1), "질문");
});

test("하이픈으로 시작하는 질문도 옵션으로 새지 않는다", async () => {
  const question = "--restricted 옵션은 뭐야?";
  const args = runner("echo-args").buildArgs({ question, sessionId: "uuid-1" });
  assert.equal(args.at(-1), question);
  assert.equal(args.indexOf(question), args.length - 1, "질문이 인자 목록에 한 번만, 맨 끝에 있어야 한다");

  const result = await runner("echo-args").ask({ question, sessionId: "uuid-1" });
  assert.equal(result.ok, true);
  assert.equal(JSON.parse(result.text).at(-1), question);
});

test("성공하면 본문과 세션 ID를 돌려준다", async () => {
  const result = await runner("success").ask({ question: "질문", sessionId: "uuid-1" });
  assert.deepEqual(result, { ok: true, text: "답변 본문", sessionId: "s-ok" });
});

test("비정상 종료는 reason 이 exit 다", async () => {
  const result = await runner("exit").ask({ question: "질문", sessionId: "uuid-1" });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "exit");
});

test("JSON 이 아니면 reason 이 parse 다", async () => {
  const result = await runner("garbage").ask({ question: "질문", sessionId: "uuid-1" });
  assert.equal(result.reason, "parse");
});

test("is_error 가 true 면 reason 이 error 다", async () => {
  const result = await runner("error-flag").ask({ question: "질문", sessionId: "uuid-1" });
  assert.equal(result.reason, "error");
});

test("공백뿐인 답변은 reason 이 empty 다", async () => {
  const result = await runner("empty").ask({ question: "질문", sessionId: "uuid-1" });
  assert.equal(result.reason, "empty");
});

test("stdout 이 상한을 넘으면 프로세스를 죽이고 exit 으로 끝낸다", async () => {
  const result = await runner("flood", 10000).ask({ question: "질문", sessionId: "uuid-1" });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "exit");
  assert.match(result.detail, /stdout/);
});

test("자식 프로세스의 stdin 을 열어두지 않는다", async () => {
  let captured = null;
  const spy = (bin, args, options) => {
    captured = options;
    return nodeSpawnForTest(bin, args, options);
  };
  const r = createClaudeRunner({
    claudeBin: process.execPath,
    claudeArgsPrefix: [FAKE],
    repoRoot: here,
    timeoutMs: 5000,
    env: { ...process.env, FAKE_MODE: "success" },
    spawn: spy,
  });
  await r.ask({ question: "질문", sessionId: "uuid-1" });
  assert.deepEqual(captured.stdio, ["ignore", "pipe", "pipe"]);
});

test("시간이 초과되면 reason 이 timeout 이다", async () => {
  const result = await runner("hang", 300).ask({ question: "질문", sessionId: "uuid-1" });
  assert.equal(result.reason, "timeout");
});

test("자식 프로세스 환경에 Figma 토큰을 넘기지 않는다", async () => {
  let captured = null;
  const spy = (bin, args, options) => {
    captured = options;
    return nodeSpawnForTest(bin, args, options);
  };
  const r = createClaudeRunner({
    claudeBin: process.execPath,
    claudeArgsPrefix: [FAKE],
    repoRoot: here,
    timeoutMs: 5000,
    env: { ...process.env, FAKE_MODE: "success", FIGMA_TOKEN: "figd_secret" },
    spawn: spy,
  });
  await r.ask({ question: "질문", sessionId: "uuid-1" });
  assert.equal(captured.env.FIGMA_TOKEN, undefined, "토큰이 남으면 답변에 실려 나갈 수 있다");
});

test("시스템 프롬프트를 바꿔 넘길 수 있다", () => {
  const args = runner("success").buildArgs({
    question: "질문",
    sessionId: "uuid-1",
    systemPrompt: "개발 필요 항목만 요약하라",
  });
  const at = args.indexOf("--append-system-prompt");
  assert.equal(args[at + 1], "개발 필요 항목만 요약하라");
});

test("시스템 프롬프트를 주지 않으면 ask 스킬 지시가 남는다", () => {
  const args = runner("success").buildArgs({ question: "질문", sessionId: "uuid-1" });
  assert.match(args[args.indexOf("--append-system-prompt") + 1], /ask/);
});

test("withoutSecrets drops the code task GitHub token", () => {
  const out = withoutSecrets({ CODE_TASK_GITHUB_TOKEN: "t", KEEP: "1" });
  assert.equal("CODE_TASK_GITHUB_TOKEN" in out, false);
  assert.equal(out.KEEP, "1");
});

// --- runClaude: detached process group, structured output, abort ---
import { EventEmitter } from "node:events";
import { runClaude } from "../src/claude-runner.js";

function fakeChild({ pid = 4242, stdout = null, code = 0, autoClose = true } = {}) {
  const child = new EventEmitter();
  child.pid = pid;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = () => {};
  if (autoClose) {
    setImmediate(() => {
      if (stdout !== null) child.stdout.emit("data", stdout);
      child.emit("close", code);
    });
  }
  return child;
}

test("runClaude: detached 요청 시 spawn 옵션에 detached true", async () => {
  let options;
  const spawn = (_bin, _args, o) => {
    options = o;
    return fakeChild({ stdout: JSON.stringify({ result: "ok", session_id: "s" }) });
  };
  await runClaude({ claudeBin: "c", args: [], cwd: "/x", env: {}, timeoutMs: 1000, spawn, detached: true });
  assert.equal(options.detached, true);
});

test("runClaude: detached 아니면 spawn 옵션에 detached 가 없다", async () => {
  let options;
  const spawn = (_bin, _args, o) => {
    options = o;
    return fakeChild({ stdout: JSON.stringify({ result: "ok" }) });
  };
  await runClaude({ claudeBin: "c", args: [], cwd: "/x", env: {}, timeoutMs: 1000, spawn });
  assert.ok(!options.detached);
});

test("runClaude: 시간 초과 시 killGroup 이 자식 pid 로 호출된다", async () => {
  const killed = [];
  const spawn = () => fakeChild({ pid: 777, autoClose: false });
  const result = await runClaude({
    claudeBin: "c", args: [], cwd: "/x", env: {}, timeoutMs: 10, spawn,
    detached: true, killGroup: (pid) => killed.push(pid),
  });
  assert.equal(result.reason, "timeout");
  assert.deepEqual(killed, [777]);
});

test("runClaude: killGroup 이 던져도 삼킨다", async () => {
  const spawn = () => fakeChild({ autoClose: false });
  const result = await runClaude({
    claudeBin: "c", args: [], cwd: "/x", env: {}, timeoutMs: 10, spawn,
    detached: true, killGroup: () => { throw new Error("ESRCH"); },
  });
  assert.equal(result.reason, "timeout");
});

test("runClaude: signal abort 시 aborted 와 killGroup 호출", async () => {
  const killed = [];
  const controller = new AbortController();
  const spawn = () => fakeChild({ pid: 555, autoClose: false });
  const promise = runClaude({
    claudeBin: "c", args: [], cwd: "/x", env: {}, timeoutMs: 5000, spawn,
    detached: true, signal: controller.signal, killGroup: (pid) => killed.push(pid),
  });
  controller.abort();
  const result = await promise;
  assert.equal(result.ok, false);
  assert.equal(result.reason, "aborted");
  assert.deepEqual(killed, [555]);
});

test("runClaude: 이미 abort 된 signal 이면 spawn 하지 않는다", async () => {
  let spawned = false;
  const controller = new AbortController();
  controller.abort();
  const result = await runClaude({
    claudeBin: "c", args: [], cwd: "/x", env: {}, timeoutMs: 1000,
    spawn: () => { spawned = true; return fakeChild(); },
    detached: true, signal: controller.signal,
  });
  assert.equal(result.reason, "aborted");
  assert.equal(spawned, false);
});

test("runClaude: 정상 종료 시 killGroup 을 부르지 않고 abort 리스너를 뗀다", async () => {
  const killed = [];
  const controller = new AbortController();
  const spawn = () => fakeChild({ stdout: JSON.stringify({ result: "ok", session_id: "s" }) });
  const result = await runClaude({
    claudeBin: "c", args: [], cwd: "/x", env: {}, timeoutMs: 1000, spawn,
    detached: true, signal: controller.signal, killGroup: (pid) => killed.push(pid),
  });
  assert.equal(result.ok, true);
  controller.abort();
  assert.deepEqual(killed, []);
});

test("runClaude: structured 면 structured_output 을 data 로 돌려준다", async () => {
  const spawn = () =>
    fakeChild({ stdout: JSON.stringify({ result: "", structured_output: { a: 1 }, session_id: "s" }) });
  const result = await runClaude({
    claudeBin: "c", args: [], cwd: "/x", env: {}, timeoutMs: 1000, spawn, structured: true,
  });
  assert.deepEqual(result, { ok: true, data: { a: 1 }, sessionId: "s" });
});

test("runClaude: structured 인데 structured_output 이 없으면 empty", async () => {
  const spawn = () => fakeChild({ stdout: JSON.stringify({ result: "text", session_id: "s" }) });
  const result = await runClaude({
    claudeBin: "c", args: [], cwd: "/x", env: {}, timeoutMs: 1000, spawn, structured: true,
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "empty");
});

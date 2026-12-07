import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createCodeTaskRunner } from "../src/code-task-runner.js";

const SETTINGS = JSON.stringify({ sandbox: { enabled: true, failIfUnavailable: true } });

function make({ stdout, overrides = {} } = {}) {
  const calls = [];
  const spawn = (bin, args, options) => {
    calls.push({ bin, args, options });
    const child = new EventEmitter();
    child.pid = 99;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    setImmediate(() => {
      child.stdout.emit(
        "data",
        stdout ?? JSON.stringify({ result: "done", structured_output: { decision: "plan" }, session_id: "s" }),
      );
      child.emit("close", 0);
    });
    return child;
  };
  const runner = createCodeTaskRunner({
    claudeBin: "claude",
    cloneDir: "/work/clone",
    settingsFile: "/work/settings.json",
    planSystemPrompt: "PLAN-SYSTEM",
    env: { PATH: "/bin", HOME: "/h" },
    planTimeoutMs: 600000,
    implementTimeoutMs: 2400000,
    spawn,
    readFile: () => SETTINGS,
    ...overrides,
  });
  return { runner, calls };
}

const value = (args, flag) => args[args.indexOf(flag) + 1];

test("계획 인자: 읽기 전용 도구와 설정 파일", () => {
  const args = make().runner.buildPlanArgs({ sessionId: "u1", prompt: "P", schema: { type: "object" } });
  assert.equal(value(args, "--tools"), "Read,Glob,Grep");
  assert.ok(!args.includes("--disallowed-tools"));
  assert.ok(!args.includes("--allowed-tools"));
  assert.equal(value(args, "--settings"), "/work/settings.json");
  assert.equal(value(args, "--setting-sources"), "project");
  assert.equal(value(args, "--session-id"), "u1");
  assert.equal(value(args, "--json-schema"), '{"type":"object"}');
  assert.equal(value(args, "--append-system-prompt"), "PLAN-SYSTEM");
  assert.ok(args.includes("--strict-mcp-config"));
  assert.ok(!args.includes("--mcp-config"));
  assert.deepEqual(args.slice(-2), ["--", "P"]);
});

test("계획 인자: 문자열 schema 는 그대로", () => {
  const args = make().runner.buildPlanArgs({ sessionId: "u1", prompt: "P", schema: '{"a":1}' });
  assert.equal(value(args, "--json-schema"), '{"a":1}');
});

test("계획 인자 어디에도 REPO_ROOT 값이 없다", () => {
  const { runner } = make({ overrides: { env: { PATH: "/bin", REPO_ROOT: "/the/repo" } } });
  const args = runner.buildPlanArgs({ sessionId: "u1", prompt: "P", schema: {} });
  assert.ok(!args.some((a) => a.includes("/the/repo")));
});

test("구현 인자: resume, 시스템 프롬프트 없음, 위험 도구 없음", () => {
  const args = make().runner.buildImplementArgs({ sessionId: "u1", prompt: "P" });
  assert.ok(!args.includes("--append-system-prompt"));
  assert.ok(!args.includes("--session-id"));
  assert.equal(value(args, "--resume"), "u1");
  const tools = value(args, "--tools");
  assert.equal(tools, "Read,Glob,Grep,Edit,Write,Bash");
  for (const bad of ["WebFetch", "WebSearch", "Agent"]) assert.ok(!tools.includes(bad));
  assert.equal(value(args, "--settings"), "/work/settings.json");
  assert.equal(value(args, "--setting-sources"), "project");
  assert.ok(args.includes("--strict-mcp-config"));
  assert.ok(!args.includes("--mcp-config"));
  assert.ok(!args.includes("--json-schema"));
});

test("revise 인자: resume, json-schema 유지, 시스템 프롬프트 없음", () => {
  const args = make().runner.buildReviseArgs({ sessionId: "u1", prompt: "P", schema: { a: 1 } });
  assert.equal(value(args, "--resume"), "u1");
  assert.ok(!args.includes("--session-id"));
  assert.ok(!args.includes("--append-system-prompt"));
  assert.equal(value(args, "--tools"), "Read,Glob,Grep");
  assert.equal(value(args, "--json-schema"), '{"a":1}');
  assert.ok(args.includes("--strict-mcp-config"));
});

test("spawn 은 cloneDir cwd, 비밀 없는 env, detached 로 호출된다", async () => {
  const { runner, calls } = make({
    overrides: { env: { PATH: "/bin", HOME: "/h" } },
  });
  await runner.plan({ sessionId: "u1", prompt: "P", schema: {} });
  assert.equal(calls[0].options.cwd, "/work/clone");
  assert.equal(calls[0].options.detached, true);
  assert.ok(!("DISCORD_TOKEN" in calls[0].options.env));
  assert.ok(!("CODE_TASK_GITHUB_TOKEN" in calls[0].options.env));
  assert.deepEqual(calls[0].options.env, { PATH: "/bin", HOME: "/h" });
});

test("plan: structured_output 이 data 로 온다", async () => {
  const { runner } = make();
  const result = await runner.plan({ sessionId: "u1", prompt: "P", schema: {} });
  assert.equal(result.ok, true);
  assert.equal(result.data.decision, "plan");
  assert.equal(result.sessionId, "s");
});

test("plan: structured_output 없으면 empty", async () => {
  const { runner } = make({ stdout: JSON.stringify({ result: "text", session_id: "s" }) });
  const result = await runner.plan({ sessionId: "u1", prompt: "P", schema: {} });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "empty");
});

test("revise 도 structured 로 부른다", async () => {
  const { runner, calls } = make();
  const result = await runner.revise({ sessionId: "u1", prompt: "P", schema: {} });
  assert.equal(result.data.decision, "plan");
  assert.ok(calls[0].args.includes("--resume"));
});

test("implement: Sandbox is required 면 reason sandbox", async () => {
  const { runner } = make({
    stdout: JSON.stringify({ result: "Error: Sandbox is required but unavailable", session_id: "s" }),
  });
  const result = await runner.implement({ sessionId: "u1", prompt: "P" });
  assert.deepEqual({ ok: result.ok, reason: result.reason }, { ok: false, reason: "sandbox" });
});

test("implement: 일반 결과는 그대로", async () => {
  const { runner } = make({ stdout: JSON.stringify({ result: "all done", session_id: "s" }) });
  const result = await runner.implement({ sessionId: "u1", prompt: "P" });
  assert.deepEqual(result, { ok: true, text: "all done", sessionId: "s" });
});

test("implement 는 구현 시간 제한을 쓴다", async () => {
  let timeouts = [];
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms, ...rest) => {
    timeouts.push(ms);
    return realSetTimeout(fn, ms, ...rest);
  };
  try {
    const { runner } = make({ stdout: JSON.stringify({ result: "x" }) });
    await runner.implement({ sessionId: "u1", prompt: "P" });
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
  assert.ok(timeouts.includes(2400000));
});

test("설정 파일에 failIfUnavailable 이 없으면 생성 시 예외", () => {
  assert.throws(
    () => make({ overrides: { readFile: () => JSON.stringify({ sandbox: { enabled: true } }) } }),
    /sandbox/i,
  );
});

test("설정 파일에 enabled 가 false 면 예외", () => {
  assert.throws(
    () =>
      make({
        overrides: {
          readFile: () => JSON.stringify({ sandbox: { enabled: false, failIfUnavailable: true } }),
        },
      }),
    /sandbox/i,
  );
});

test("설정 파일이 없거나 깨졌으면 예외", () => {
  assert.throws(() =>
    make({ overrides: { readFile: () => { throw new Error("ENOENT"); } } }),
  );
  assert.throws(() => make({ overrides: { readFile: () => "{not json" } }));
});

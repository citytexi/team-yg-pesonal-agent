import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createVerifier } from "../src/code-task-verify.js";

const GRADLE_ARGS = [
  "--settings",
  "/work/srt-settings.json",
  "--",
  "./gradlew",
  "--no-daemon",
  "-Pkotlin.compiler.execution.strategy=in-process",
  "ktlintCheck",
  "test",
  "assembleAllDebugAndroidTest",
  "--continue",
];
const ENV = { PATH: "/bin", GRADLE_USER_HOME: "/bot/code-task/gradle-home" };

function fakeChild(pid) {
  const child = new EventEmitter();
  child.pid = pid;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = () => {};
  return child;
}

// Builds a verifier wired to a fake spawn. The test drives the child by hand:
// emit output on child.stdout / child.stderr, then child.emit("exit", code, signal).
function harness(opts = {}) {
  const { timeoutMs = 5000, killGroup, spawnThrows, graceMs } = opts;
  // An explicit pid: undefined must stay undefined, so do not use a default here.
  const pid = "pid" in opts ? opts.pid : 4242;
  const calls = [];
  const killCalls = [];
  const child = fakeChild(pid);
  const spawn = (bin, args, options) => {
    calls.push({ bin, args, options });
    if (spawnThrows) throw spawnThrows;
    return child;
  };
  const verifier = createVerifier({
    srtBin: "srt",
    srtSettingsFile: "/work/srt-settings.json",
    cloneDir: "/work/clone",
    env: ENV,
    timeoutMs,
    graceMs,
    spawn,
    killGroup:
      killGroup ??
      ((p) => {
        killCalls.push(p);
      }),
  });
  return { verifier, calls, child, killCalls };
}

// A real child emits 'exit' and then 'close' once its stdio pipes are drained.
function end(child, code, signal = null) {
  child.emit("exit", code, signal);
  child.emit("close", code, signal);
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

test("srt 로 gradle 검증 명령을 정확한 인자로 실행한다", async () => {
  const { verifier, calls, child } = harness();
  const pending = verifier.verify({});
  await tick();
  end(child, 0, null);
  await pending;
  assert.equal(calls.length, 1);
  assert.equal(calls[0].bin, "srt");
  assert.deepEqual(calls[0].args, GRADLE_ARGS);
});

test("spawn 옵션은 detached, cwd 클론, 전달받은 env 그대로, stdio 파이프다", async () => {
  const { verifier, calls, child } = harness();
  const pending = verifier.verify({});
  await tick();
  end(child, 0, null);
  await pending;
  const options = calls[0].options;
  assert.equal(options.detached, true);
  assert.equal(options.cwd, "/work/clone");
  assert.equal(options.env, ENV);
  assert.equal(options.env.GRADLE_USER_HOME, "/bot/code-task/gradle-home");
  assert.deepEqual(options.stdio, ["ignore", "pipe", "pipe"]);
});

test("종료 코드 0이면 ok true 만 돌려준다", async () => {
  const { verifier, child, killCalls } = harness();
  const pending = verifier.verify({});
  await tick();
  child.stdout.emit("data", Buffer.from("BUILD SUCCESSFUL"));
  end(child, 0, null);
  assert.deepEqual(await pending, { ok: true });
  assert.deepEqual(killCalls, [4242], "종료 뒤 그룹을 한 번 정리한다");
});

test("종료 코드 1이면 failed 이고 tail 은 출력 끝 3000자다", async () => {
  const { verifier, child } = harness();
  const pending = verifier.verify({});
  await tick();
  const head = "H".repeat(5000);
  const tailText = "E".repeat(2000) + "FAILED: ktlintCheck";
  child.stdout.emit("data", Buffer.from(head));
  child.stdout.emit("data", Buffer.from(tailText));
  end(child, 1, null);
  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(result.reason, "failed");
  assert.ok(result.tail.length <= 3000);
  const expected = (head + tailText).slice(-3000);
  assert.equal(result.tail, expected);
});

test("stdout 과 stderr 는 도착 순서대로 한 버퍼에 합쳐진다", async () => {
  const { verifier, child } = harness();
  const pending = verifier.verify({});
  await tick();
  child.stdout.emit("data", Buffer.from("out-1\n"));
  child.stderr.emit("data", Buffer.from("err-1\n"));
  child.stdout.emit("data", Buffer.from("out-2\n"));
  end(child, 1, null);
  const result = await pending;
  assert.equal(result.tail, "out-1\nerr-1\nout-2\n");
});

test("긴 출력이 와도 메모리에는 3000자만 남는다", async () => {
  const { verifier, child } = harness();
  const pending = verifier.verify({});
  await tick();
  for (let i = 0; i < 500; i += 1) {
    child.stdout.emit("data", Buffer.from(`line ${i} ${"x".repeat(100)}\n`));
  }
  end(child, 1, null);
  const result = await pending;
  assert.ok(result.tail.length <= 3000);
  assert.ok(result.tail.endsWith("line 499 " + "x".repeat(100) + "\n"));
});

test("시그널로 죽은 자식(시간·취소가 아닌)은 failed 다", async () => {
  const { verifier, child } = harness();
  const pending = verifier.verify({});
  await tick();
  end(child, null, "SIGKILL");
  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(result.reason, "failed");
});

test("시간 초과하면 자식 pid 로 killGroup 을 부르고 reason timeout 을 낸다", async () => {
  const { verifier, child, killCalls } = harness({ timeoutMs: 20 });
  const pending = verifier.verify({});
  await tick();
  child.stdout.emit("data", Buffer.from("still building"));
  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(result.reason, "timeout");
  assert.equal(result.tail, "still building");
  assert.ok(killCalls.length >= 1);
  assert.ok(killCalls.every((pid) => pid === 4242));
});

test("취소 신호가 오면 killGroup 을 부르고 reason aborted 를 낸다", async () => {
  const { verifier, killCalls } = harness();
  const controller = new AbortController();
  const pending = verifier.verify({ signal: controller.signal });
  await tick();
  controller.abort();
  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(result.reason, "aborted");
  assert.ok(killCalls.includes(4242));
});

test("이미 취소된 신호면 spawn 하지 않고 aborted 를 낸다", async () => {
  const { verifier, calls } = harness();
  const controller = new AbortController();
  controller.abort();
  const result = await verifier.verify({ signal: controller.signal });
  assert.deepEqual(result, { ok: false, reason: "aborted", tail: "" });
  assert.equal(calls.length, 0);
});

test("spawn 이 error 를 내면 failed 이고 tail 은 오류 메시지며 killGroup 은 부르지 않는다", async () => {
  const { verifier, child, killCalls } = harness({ pid: undefined });
  const pending = verifier.verify({});
  await tick();
  child.emit("error", new Error("srt not found"));
  const result = await pending;
  assert.deepEqual(result, { ok: false, reason: "failed", tail: "srt not found" });
  assert.equal(killCalls.length, 0);
});

test("pid 가 없으면 종료 뒤에도 killGroup 을 부르지 않는다", async () => {
  const { verifier, child, killCalls } = harness({ pid: undefined });
  const pending = verifier.verify({});
  await tick();
  end(child, 0, null);
  assert.deepEqual(await pending, { ok: true });
  assert.equal(killCalls.length, 0);
});

test("killGroup 이 ESRCH 로 던져도 결과는 그대로 나온다", async () => {
  const { verifier, child } = harness({
    killGroup: () => {
      throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
    },
  });
  const pending = verifier.verify({});
  await tick();
  end(child, 0, null);
  assert.deepEqual(await pending, { ok: true });
});

test("끝난 뒤에는 취소 신호 리스너를 떼어 killGroup 이 다시 불리지 않는다", async () => {
  const { verifier, child, killCalls } = harness();
  const controller = new AbortController();
  const pending = verifier.verify({ signal: controller.signal });
  await tick();
  end(child, 0, null);
  await pending;
  const before = killCalls.length;
  controller.abort();
  await tick();
  assert.equal(killCalls.length, before);
});

test("결과는 한 번만 확정된다(시간 초과 뒤 종료가 와도)", async () => {
  const { verifier, child } = harness({ timeoutMs: 20 });
  const result = await verifier.verify({});
  end(child, 0, null);
  assert.equal(result.reason, "timeout");
  assert.equal(result.ok, false);
});

test("spawn 이 동기로 던지면 failed 로 돌려준다", async () => {
  const { verifier } = harness({ spawnThrows: new Error("EACCES") });
  const result = await verifier.verify({});
  assert.deepEqual(result, { ok: false, reason: "failed", tail: "EACCES" });
});

test("exit 뒤 close 전에 도착한 출력도 tail 에 들어간다", async () => {
  const { verifier, child } = harness();
  const pending = verifier.verify({});
  await tick();
  child.stdout.emit("data", Buffer.from("BUILD FAILED in 3m"));
  child.emit("exit", 1, null);
  child.stderr.emit("data", Buffer.from("\nWhat went wrong: ktlintCheck"));
  child.emit("close", 1, null);
  const result = await pending;
  assert.equal(result.reason, "failed");
  assert.equal(result.tail, "BUILD FAILED in 3m\nWhat went wrong: ktlintCheck");
});

test("exit 뒤 close 가 오지 않아도 유예 시간이 지나면 결과를 낸다", async () => {
  const { verifier, child } = harness({ graceMs: 20 });
  const pending = verifier.verify({});
  await tick();
  child.stdout.emit("data", Buffer.from("tail-before-timeout"));
  child.emit("exit", 1, null);
  const result = await pending;
  assert.deepEqual(result, { ok: false, reason: "failed", tail: "tail-before-timeout" });
});

test("exit 0 이고 close 가 오지 않으면 유예 뒤 ok true 를 낸다", async () => {
  const { verifier, child } = harness({ graceMs: 20 });
  const pending = verifier.verify({});
  await tick();
  child.emit("exit", 0, null);
  assert.deepEqual(await pending, { ok: true });
});

test("exit 뒤 유예 중에 시간 초과가 나면 timeout 으로 끝난다", async () => {
  const { verifier, child } = harness({ timeoutMs: 30, graceMs: 5000 });
  const pending = verifier.verify({});
  await tick();
  child.emit("exit", 0, null);
  const result = await pending;
  assert.equal(result.reason, "timeout");
  assert.equal(result.ok, false);
});

test("여러 바이트 글자가 두 청크에 걸쳐 와도 깨지지 않는다", async () => {
  const { verifier, child } = harness();
  const pending = verifier.verify({});
  await tick();
  const bytes = Buffer.from("가나");
  child.stdout.emit("data", bytes.subarray(0, 4));
  child.stdout.emit("data", bytes.subarray(4));
  end(child, 1);
  const result = await pending;
  assert.equal(result.tail, "가나");
});

test("error 가 나도 pid 가 있으면 그룹을 정리한다", async () => {
  const { verifier, child, killCalls } = harness();
  const pending = verifier.verify({});
  await tick();
  child.emit("error", new Error("EPERM"));
  const result = await pending;
  assert.equal(result.reason, "failed");
  assert.deepEqual(killCalls, [4242]);
});

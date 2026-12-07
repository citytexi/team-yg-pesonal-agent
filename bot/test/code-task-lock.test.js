import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCodeTaskLock } from "../src/code-task-lock.js";

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "code-task-lock-"));
  const filePath = join(dir, "lock.json");
  const state = { clock: Date.parse("2026-12-07T09:00:00Z") };
  const lock = createCodeTaskLock({ filePath, now: () => state.clock });
  const cleanup = () => rmSync(dir, { recursive: true, force: true });
  return { dir, filePath, state, lock, cleanup };
}

test("두 번째 acquire 는 실패하고 첫 번째 holder 를 돌려준다", () => {
  const { lock, cleanup } = setup();
  try {
    const first = lock.acquire({ jobId: "job-1", userId: "user-1", threadId: "thread-1" });
    assert.equal(first.ok, true);
    const second = lock.acquire({ jobId: "job-2", userId: "user-2", threadId: "thread-2" });
    assert.equal(second.ok, false);
    assert.equal(second.holder.threadId, "thread-1");
    assert.equal(second.holder.jobId, "job-1");
    assert.equal(second.holder.stage, "plan");
    assert.equal(second.holder.startedAt, Date.parse("2026-12-07T09:00:00Z"));
  } finally {
    cleanup();
  }
});

test("release 뒤에는 다시 acquire 할 수 있고, release 두 번 호출해도 예외가 없다", () => {
  const { lock, cleanup } = setup();
  try {
    const first = lock.acquire({ jobId: "job-1", userId: "user-1", threadId: "thread-1" });
    first.release();
    assert.doesNotThrow(() => first.release());
    const again = lock.acquire({ jobId: "job-2", userId: "user-2", threadId: "thread-2" });
    assert.equal(again.ok, true);
  } finally {
    cleanup();
  }
});

test("release 는 다른 jobId 가 잡은 lock 을 지우지 않는다", () => {
  const { lock, cleanup } = setup();
  try {
    const first = lock.acquire({ jobId: "job-1", userId: "user-1", threadId: "thread-1" });
    first.release();
    const second = lock.acquire({ jobId: "job-2", userId: "user-2", threadId: "thread-2" });
    assert.equal(second.ok, true);
    // A stale handle from the first job must not free the second job's lock.
    first.release();
    assert.equal(lock.current().jobId, "job-2");
    second.release();
  } finally {
    cleanup();
  }
});

test("update 뒤 current().stage 가 바뀌고 나머지 필드는 유지된다", () => {
  const { lock, cleanup } = setup();
  try {
    const handle = lock.acquire({ jobId: "job-1", userId: "user-1", threadId: "thread-1" });
    handle.update("implement");
    const holder = lock.current();
    assert.equal(holder.stage, "implement");
    assert.equal(holder.jobId, "job-1");
    assert.equal(holder.userId, "user-1");
    assert.equal(holder.threadId, "thread-1");
    assert.equal(holder.startedAt, Date.parse("2026-12-07T09:00:00Z"));
    handle.release();
  } finally {
    cleanup();
  }
});

test("current 는 lock 이 없으면 null, 깨진 JSON 이면 throw 없이 null 을 돌려준다", () => {
  const { filePath, lock, cleanup } = setup();
  try {
    assert.equal(lock.current(), null);
    writeFileSync(filePath, "{not json");
    assert.doesNotThrow(() => lock.current());
    assert.equal(lock.current(), null);
  } finally {
    cleanup();
  }
});

test("recoverStale 은 남은 holder 를 돌려주고 파일을 지운다", () => {
  const { filePath, lock, cleanup } = setup();
  try {
    lock.acquire({ jobId: "job-1", userId: "user-1", threadId: "thread-1" });
    const recovered = lock.recoverStale();
    assert.equal(recovered.jobId, "job-1");
    assert.equal(recovered.threadId, "thread-1");
    assert.equal(existsSync(filePath), false);
    assert.equal(lock.current(), null);
  } finally {
    cleanup();
  }
});

test("recoverStale 은 lock 이 없으면 null 을 돌려준다", () => {
  const { lock, cleanup } = setup();
  try {
    assert.equal(lock.recoverStale(), null);
  } finally {
    cleanup();
  }
});

test("recoverStale 은 깨진 JSON 이면 { corrupt: true } 를 돌려주고 파일을 지운다", () => {
  const { filePath, lock, cleanup } = setup();
  try {
    writeFileSync(filePath, "{not json");
    assert.deepEqual(lock.recoverStale(), { corrupt: true });
    assert.equal(existsSync(filePath), false);
  } finally {
    cleanup();
  }
});

test("같은 파일을 쓰는 다른 lock 인스턴스로도 두 번째 획득은 실패한다", () => {
  const { filePath, state, lock, cleanup } = setup();
  try {
    const other = createCodeTaskLock({ filePath, now: () => state.clock });
    const first = lock.acquire({ jobId: "job-1", userId: "user-1", threadId: "thread-1" });
    assert.equal(first.ok, true);
    const second = other.acquire({ jobId: "job-2", userId: "user-2", threadId: "thread-2" });
    assert.equal(second.ok, false);
    assert.equal(second.holder.jobId, "job-1");
    first.release();
    assert.equal(existsSync(filePath), false);
  } finally {
    cleanup();
  }
});

test("update(stage, { threadId }) 는 스레드 ID 를 적고 다른 필드는 무시한다", () => {
  const { lock, cleanup } = setup();
  try {
    const handle = lock.acquire({ jobId: "job-1", userId: "user-1", threadId: null });
    handle.update("prepare", { threadId: "thread-1", jobId: "evil", userId: "evil" });
    const holder = lock.current();
    assert.equal(holder.stage, "prepare");
    assert.equal(holder.threadId, "thread-1");
    assert.equal(holder.jobId, "job-1");
    assert.equal(holder.userId, "user-1");
    handle.update("plan");
    assert.equal(lock.current().threadId, "thread-1");
    handle.release();
    assert.equal(lock.current(), null);
  } finally {
    cleanup();
  }
});

test("update 는 심어 둔 tmp 심볼릭 링크를 따라 쓰지 않는다", async () => {
  const { lock, filePath, dir, cleanup } = setup();
  const { symlinkSync, readFileSync, readdirSync, lstatSync } = await import("node:fs");
  try {
    const victim = join(dir, "victim.txt");
    writeFileSync(victim, "original");
    // The old predictable name: <lock>.<pid>.tmp.
    symlinkSync(victim, `${filePath}.${process.pid}.tmp`);
    const handle = lock.acquire({ jobId: "job-1", userId: "user-1", threadId: null });
    handle.update("verify");
    handle.update("push");
    assert.equal(readFileSync(victim, "utf8"), "original");
    assert.equal(lstatSync(filePath).isSymbolicLink(), false);
    assert.equal(lock.current().stage, "push");
    const tmps = readdirSync(dir).filter((name) => name.endsWith(".tmp"));
    assert.deepEqual(tmps, [`lock.json.${process.pid}.tmp`]);
    assert.equal(lstatSync(filePath).mode & 0o777, 0o600);
  } finally {
    cleanup();
  }
});

test("codeTaskStateDir 는 bot/data/code-task 이고 git 추적에서 빠진다", async () => {
  const { codeTaskStateDir } = await import("../src/code-task-lock.js");
  const { execFileSync } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const botRoot = join(fileURLToPath(new URL(".", import.meta.url)), "..");
  const dir = codeTaskStateDir(botRoot);
  assert.equal(dir, join(botRoot, "data", "code-task"));
  // Exit 0 means ignored; a non-ignored path throws.
  execFileSync("git", ["check-ignore", "-q", join(dir, "lock.json")], { cwd: botRoot });
  execFileSync("git", ["check-ignore", "-q", join(dir, "push-abc", "token")], { cwd: botRoot });
});

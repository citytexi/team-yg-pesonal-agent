import { test } from "node:test";
import assert from "node:assert/strict";
import * as R from "../src/replies.js";
import { createCodeTaskService, createJdwpCheck, createStrayProcessCheck } from "../src/code-task-service.js";

const REQUESTER = "111111111111111111";
const ADMIN = "222222222222222222";
const STRANGER = "333333333333333333";
const BASE_SHA = "a".repeat(40);
const HEAD_SHA = "b".repeat(40);
const JOB_ID = "abcdef12-3456-7890-abcd-ef1234567890";
const MINUTE = 60 * 1000;

const flush = async () => {
  for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

const PLAN = {
  decision: "plan",
  reason: "",
  type: "Feature",
  title: "홈 버튼 색 변경",
  planText: "홈 화면 버튼 색을 바꿉니다.",
  uiDiffExpected: true,
};

function harness(over = {}) {
  const events = [];
  const posts = [];
  const logs = [];
  const clock = { now: Date.parse("2026-12-07T03:00:00Z") };

  const timers = new Map();
  let timerSeq = 0;
  const setTimer = (fn, ms) => {
    timerSeq += 1;
    timers.set(timerSeq, { fn, ms });
    return timerSeq;
  };
  const clearTimer = (id) => {
    timers.delete(id);
  };
  // Runs every pending timer with this delay, once.
  const fire = async (ms) => {
    const due = [...timers].filter(([, t]) => t.ms === ms);
    for (const [id, t] of due) {
      timers.delete(id);
      await t.fn();
    }
    await flush();
  };

  const lock = {
    holder: null,
    acquires: 0,
    releases: 0,
    updates: [],
    acquire(holder) {
      events.push("acquire");
      if (this.holder) return { ok: false, holder: this.holder };
      this.holder = { ...holder };
      this.acquires += 1;
      let released = false;
      return {
        ok: true,
        update: (stage, fields = {}) => {
          if (released) throw new Error("update after release");
          this.updates.push(stage);
          Object.assign(this.holder, fields, { stage });
        },
        release: () => {
          this.releases += 1;
          released = true;
          this.holder = null;
        },
      };
    },
    current() {
      return this.holder;
    },
    recoverStale() {
      events.push("recoverStale");
      const stale = this.holder;
      this.holder = null;
      return stale;
    },
  };

  const workspace = {
    discards: 0,
    pushes: [],
    async prepare() {
      events.push("prepare");
      return { baseSha: BASE_SHA };
    },
    async readPrTemplate() {
      return "## PR 템플릿";
    },
    async changedEntries(baseSha) {
      events.push(`changedEntries:${baseSha}`);
      return [{ status: "M", oldMode: "100644", newMode: "100644", path: "feature/home/src/Home.kt", oldPath: null }];
    },
    async diffStat() {
      return " feature/home/src/Home.kt | 2 +-";
    },
    async discard() {
      events.push("discard");
      this.discards += 1;
    },
    async commitAndPush(args) {
      // The real workspace sweeps before the commit and before the push.
      await args.ensureNoStrays("commit");
      await args.ensureNoStrays("push");
      events.push("push");
      this.pushes.push(args);
      return { headSha: HEAD_SHA };
    },
    stalePushDirs: [],
    removeStalePushDirs() {
      events.push("removeStalePushDirs");
      return this.stalePushDirs;
    },
  };

  const runner = {
    planCalls: [],
    reviseCalls: [],
    implementCalls: [],
    planResult: { ok: true, data: PLAN, sessionId: JOB_ID },
    async plan(args) {
      this.planCalls.push(args);
      return this.planResult;
    },
    async revise(args) {
      this.reviseCalls.push(args);
      return { ok: true, data: { ...PLAN, planText: "고친 계획입니다." }, sessionId: JOB_ID };
    },
    async implement(args) {
      events.push("implement");
      this.implementCalls.push(args);
      return { ok: true, text: "done", sessionId: JOB_ID };
    },
  };

  const verifier = {
    calls: 0,
    async verify() {
      events.push("verify");
      this.calls += 1;
      return { ok: true };
    },
  };

  const github = {
    prs: [],
    runsQueue: [],
    uiQueue: [],
    async checkCiGate() {
      events.push("ciGate");
      return { ok: true, missing: [] };
    },
    async createDraftPr(args) {
      events.push("createDraftPr");
      this.prs.push(args);
      return { number: 42, url: "https://github.com/mash-up-kr/TEAMYG-Android/pull/42" };
    },
    async checkRuns() {
      return this.runsQueue.length > 1 ? this.runsQueue.shift() : (this.runsQueue[0] ?? []);
    },
    async uiDiffComment() {
      return this.uiQueue.length > 1 ? this.uiQueue.shift() : (this.uiQueue[0] ?? null);
    },
  };

  const thread = {
    id: "thread-1",
    url: "https://discord.com/channels/1/thread-1",
    async post(texts, options) {
      posts.push({ texts, options });
    },
  };
  const openedNames = [];
  const openThread = async (name) => {
    openedNames.push(name);
    events.push("openThread");
    return thread;
  };

  const jdwp = { open: false, calls: 0 };
  const checkJdwp = async () => {
    jdwp.calls += 1;
    return typeof jdwp.open === "function" ? jdwp.open(jdwp.calls) : jdwp.open;
  };

  // Each call shifts one result; the last one repeats.
  const strays = { results: [{ ok: true, killed: [], remaining: [] }], calls: 0 };
  const checkStrayProcesses = async () => {
    strays.calls += 1;
    events.push("strays");
    const next = strays.results.length > 1 ? strays.results.shift() : strays.results[0];
    if (next instanceof Error) throw next;
    return next;
  };

  const config = {
    codeTask: { userIds: [REQUESTER, ADMIN], adminIds: [ADMIN], token: "ghp_secret", dailyQuota: 3 },
  };

  const deps = {
    config,
    lock,
    workspace,
    runner,
    verifier,
    github,
    checkJdwp,
    checkStrayProcesses,
    randomUUID: () => JOB_ID,
    now: () => new Date(clock.now),
    setTimer,
    clearTimer,
    log: (...args) => logs.push(args),
    ...over,
  };
  const service = createCodeTaskService(deps);
  const allText = () => posts.flatMap((p) => p.texts).join("\n");
  return {
    service, events, posts, logs, clock, timers, fire, lock, workspace, runner, verifier, github,
    thread, openThread, openedNames, jdwp, config, allText, strays,
  };
}

const start = (h, userId = REQUESTER, request = "홈 화면 버튼 색을 파란색으로 바꿔줘") =>
  h.service.start({ userId, request, openThread: h.openThread });

test("정상 경로: 계획 → 확인 → draft PR, 잠금 해제, 후속 보고", async () => {
  const h = harness();
  const started = await start(h);
  assert.equal(started.status, "awaiting");
  assert.equal(h.service.threadState("thread-1"), "awaiting");

  const planPost = h.posts.find((p) => p.options?.buttons);
  assert.ok(planPost, "plan posted with buttons");
  assert.deepEqual(planPost.options.buttons, { jobId: JOB_ID });
  assert.ok(planPost.texts.join("\n").includes(PLAN.planText));
  assert.equal(h.runner.planCalls[0].sessionId, JOB_ID);

  const confirmed = await h.service.confirm({ userId: REQUESTER, jobId: JOB_ID });
  assert.equal(confirmed.status, "opened");
  assert.equal(h.service.threadState("thread-1"), "finished");

  const pr = h.github.prs[0];
  assert.ok(pr.title.startsWith("[Feature/bot] "));
  assert.match(pr.head, /^bot\/20261207-abcdef12$/);
  assert.ok(!pr.body.includes(REQUESTER));
  assert.ok(pr.body.includes(h.thread.url));
  assert.ok(pr.body.includes("## PR 템플릿"));

  const push = h.workspace.pushes[0];
  assert.equal(push.branch, pr.head);
  assert.equal(push.baseSha, BASE_SHA);
  assert.equal(push.token, "ghp_secret");
  assert.ok(!push.message.includes(REQUESTER));

  assert.equal(h.lock.acquires, 1);
  assert.equal(h.lock.releases, 1);
  assert.equal(h.lock.holder, null);
  assert.ok(h.allText().includes(R.codeTaskPrOpened("https://github.com/mash-up-kr/TEAMYG-Android/pull/42")));
  assert.ok(h.lock.updates.includes("implement"));
  assert.ok(h.lock.updates.includes("verify"));

  // Follow-up: first tick pending, second completed, UI diff on the second.
  h.github.runsQueue = [
    [{ name: "lint", status: "in_progress", conclusion: null }, { name: "unit-test", status: "queued", conclusion: null }],
    [{ name: "lint", status: "completed", conclusion: "success" }, { name: "unit-test", status: "completed", conclusion: "success" }],
  ];
  const ui = { url: "https://github.com/x/pull/42#c", updatedAt: "t", imageUrls: ["https://i/1.png"] };
  h.github.uiQueue = [null, ui];
  await h.fire(MINUTE);
  assert.ok(!h.allText().includes("lint: "));
  await h.fire(MINUTE);
  const text = h.allText();
  assert.ok(text.includes(R.codeTaskChecks(h.github.runsQueue[0])));
  assert.ok(text.includes(R.codeTaskUiDiff(ui)));
  assert.equal(h.timers.size, 0, "loop stops after both reports");
});

test("후속 보고: 40번 내내 UI diff 가 없으면 없음 문구, 체크는 마지막에 한 번", async () => {
  const h = harness();
  await start(h);
  await h.service.confirm({ userId: REQUESTER, jobId: JOB_ID });
  h.github.runsQueue = [[{ name: "lint", status: "in_progress", conclusion: null }]];
  for (let i = 0; i < 40; i += 1) await h.fire(MINUTE);
  const text = h.allText();
  assert.equal(text.split("lint: 진행 중").length - 1, 1);
  assert.ok(text.includes(R.CODE_TASK_UI_DIFF_NONE));
  assert.equal(h.timers.size, 0);
});

test("후속 보고: 오류가 나면 기록하고 조용히 끝난다", async () => {
  const h = harness();
  await start(h);
  await h.service.confirm({ userId: REQUESTER, jobId: JOB_ID });
  h.github.checkRuns = async () => {
    throw new Error("boom");
  };
  const before = h.posts.length;
  await h.fire(MINUTE);
  assert.equal(h.posts.length, before);
  assert.equal(h.timers.size, 0);
  assert.ok(h.logs.length > 0);
});

test("설정이 없으면 disabled", async () => {
  const h = harness({ config: { codeTask: null } });
  const r = await start(h);
  assert.equal(r.status, "disabled");
  assert.equal(r.reply, R.CODE_TASK_DISABLED);
});

test("허용 목록 밖 → not-allowed, 잠금 시도 없음", async () => {
  const h = harness();
  const r = await start(h, STRANGER);
  assert.equal(r.status, "not-allowed");
  assert.equal(r.reply, R.CODE_TASK_NOT_ALLOWED);
  assert.ok(!h.events.includes("acquire"));
  assert.ok(!h.events.includes("ciGate"));
});

test("CI 게이트 실패 → ci-not-ready, 잠금 시도 없음", async () => {
  const h = harness();
  h.github.checkCiGate = async () => ({ ok: false, missing: ["x"] });
  const r = await start(h);
  assert.equal(r.status, "ci-not-ready");
  assert.equal(r.reply, R.CODE_TASK_CI_NOT_READY);
  assert.ok(!h.events.includes("acquire"));
});

test("JDWP 가 열려 있으면 시작 전에 jdwp-open, 잠금 시도 없음", async () => {
  const h = harness();
  h.jdwp.open = true;
  const r = await start(h);
  assert.equal(r.status, "jdwp-open");
  assert.equal(r.reply, R.CODE_TASK_JDWP_OPEN);
  assert.ok(!h.events.includes("acquire"));
  assert.ok(h.events.includes("ciGate"));
});

test("JDWP 검사가 실패하면 열린 것으로 본다", async () => {
  const h = harness({
    checkJdwp: async () => {
      throw new Error("ps missing");
    },
  });
  const r = await start(h);
  assert.equal(r.status, "jdwp-open");
});

test("구현 직전 JDWP 가 열리면 jdwp-open, 구현하지 않고 정리", async () => {
  const h = harness();
  h.jdwp.open = (n) => n >= 2;
  await start(h);
  const r = await h.service.confirm({ userId: REQUESTER, jobId: JOB_ID });
  assert.equal(r.status, "jdwp-open");
  assert.ok(!h.events.includes("implement"));
  assert.ok(h.events.includes("discard"));
  assert.equal(h.lock.releases, 1);
  assert.ok(h.allText().includes(R.CODE_TASK_JDWP_OPEN));
});

test("검증 직전 JDWP 가 열리면 jdwp-open, 검증하지 않고 정리", async () => {
  const h = harness();
  h.jdwp.open = (n) => n >= 3;
  await start(h);
  const r = await h.service.confirm({ userId: REQUESTER, jobId: JOB_ID });
  assert.equal(r.status, "jdwp-open");
  assert.ok(h.events.includes("implement"));
  assert.ok(!h.events.includes("verify"));
  assert.equal(h.lock.releases, 1);
});

test("잠금 보유 중 두 번째 start → busy, 첫 작업 스레드 ID", async () => {
  const h = harness();
  await start(h);
  const r = await start(h, ADMIN);
  assert.equal(r.status, "busy");
  assert.equal(r.reply, R.codeTaskBusy("thread-1"));
  assert.equal(h.openedNames.length, 1);
});

test("다른 프로세스가 잡은 잠금은 holder.threadId 로 안내한다", async () => {
  const h = harness();
  h.lock.holder = { jobId: "other", userId: ADMIN, threadId: "thread-9" };
  const r = await start(h);
  assert.equal(r.status, "busy");
  assert.equal(r.reply, R.codeTaskBusy("thread-9"));
});

test("깨진 잠금은 링크 없는 busy", async () => {
  const h = harness();
  h.lock.holder = { corrupt: true };
  const r = await start(h);
  assert.equal(r.status, "busy");
  assert.equal(r.reply, R.codeTaskBusy(null));
  assert.ok(!r.reply.includes("<#"));
});

test("스레드 이름은 요청 60자 한 줄, 잠금에 스레드 ID 를 적는다", async () => {
  const h = harness();
  const request = "가".repeat(30) + "\n" + "나".repeat(50);
  await start(h, REQUESTER, request);
  assert.equal(h.openedNames[0], R.codeTaskThreadName(("가".repeat(30) + " " + "나".repeat(50)).slice(0, 60)));
  assert.equal(h.lock.holder.threadId, "thread-1");
});

test("모델이 refuse → refused, 잠금 해제", async () => {
  const h = harness();
  h.runner.planResult = { ok: true, data: { ...PLAN, decision: "refuse", reason: "정책 미정" }, sessionId: JOB_ID };
  const r = await start(h);
  assert.equal(r.status, "refused");
  assert.ok(h.allText().includes(R.codeTaskRefused("정책 미정")));
  assert.equal(h.lock.releases, 1);
  assert.equal(h.service.threadState("thread-1"), "finished");
});

test("계획 실패 → failed, 잠금 해제", async () => {
  const h = harness();
  h.runner.planResult = { ok: false, reason: "timeout" };
  const r = await start(h);
  assert.equal(r.status, "failed");
  assert.ok(h.allText().includes(R.codeTaskFailed("timeout")));
  assert.equal(h.lock.releases, 1);
});

test("요청자 아닌 사람의 confirm → not-requester, awaiting 유지 (관리자 포함)", async () => {
  const h = harness();
  await start(h);
  for (const userId of [STRANGER, ADMIN]) {
    const r = await h.service.confirm({ userId, jobId: JOB_ID });
    assert.equal(r.status, "not-requester");
    assert.equal(r.reply, R.CODE_TASK_NOT_REQUESTER);
  }
  assert.equal(h.service.threadState("thread-1"), "awaiting");
  assert.ok(!h.events.includes("implement"));
});

test("모르는 jobId confirm → finished", async () => {
  const h = harness();
  const r = await h.service.confirm({ userId: REQUESTER, jobId: "nope" });
  assert.equal(r.status, "finished");
});

test("30분 경과 → timed-out, discard, 잠금 해제", async () => {
  const h = harness();
  await start(h);
  await h.fire(30 * MINUTE);
  assert.ok(h.allText().includes(R.CODE_TASK_TIMED_OUT));
  assert.ok(h.events.includes("discard"));
  assert.equal(h.lock.releases, 1);
  assert.equal(h.service.threadState("thread-1"), "finished");
  const r = await h.service.confirm({ userId: REQUESTER, jobId: JOB_ID });
  assert.equal(r.status, "finished");
});

test("검증 실패 → failed, tail 게시, push 없음, 잠금 해제", async () => {
  const h = harness();
  h.verifier.verify = async () => ({ ok: false, reason: "failed", tail: "BUILD FAILED xyz" });
  await start(h);
  const r = await h.service.confirm({ userId: REQUESTER, jobId: JOB_ID });
  assert.equal(r.status, "failed");
  assert.ok(h.allText().includes(R.codeTaskVerifyFailed("BUILD FAILED xyz")));
  assert.equal(h.workspace.pushes.length, 0);
  assert.equal(h.lock.releases, 1);
  assert.ok(h.events.includes("discard"));
});

test("검증 시간 초과 → failed, 시간 초과 문구", async () => {
  const h = harness();
  h.verifier.verify = async () => ({ ok: false, reason: "timeout", tail: "" });
  await start(h);
  const r = await h.service.confirm({ userId: REQUESTER, jobId: JOB_ID });
  assert.equal(r.status, "failed");
  assert.ok(h.allText().includes(R.codeTaskFailed("timeout")));
});

test("diff 비어 있음 → no-changes, push 없음", async () => {
  const h = harness();
  h.workspace.changedEntries = async () => [];
  await start(h);
  const r = await h.service.confirm({ userId: REQUESTER, jobId: JOB_ID });
  assert.equal(r.status, "no-changes");
  assert.ok(h.allText().includes(R.CODE_TASK_NO_CHANGES));
  assert.equal(h.workspace.pushes.length, 0);
  assert.equal(h.lock.releases, 1);
});

test("commitAndPush 가 no changes 로 던지면 no-changes", async () => {
  const h = harness();
  h.workspace.commitAndPush = async () => {
    throw new Error("no changes");
  };
  await start(h);
  const r = await h.service.confirm({ userId: REQUESTER, jobId: JOB_ID });
  assert.equal(r.status, "no-changes");
  assert.equal(h.github.prs.length, 0);
  assert.equal(h.lock.releases, 1);
});

test("금지 경로 위반 → violations, push 없음", async () => {
  const h = harness();
  h.workspace.changedEntries = async () => [
    { status: "M", oldMode: "100644", newMode: "100644", path: ".github/workflows/ci.yml", oldPath: null },
  ];
  await start(h);
  const r = await h.service.confirm({ userId: REQUESTER, jobId: JOB_ID });
  assert.equal(r.status, "violations");
  assert.ok(h.allText().includes(R.codeTaskViolations(["forbidden path: .github/workflows/ci.yml"])));
  assert.equal(h.workspace.pushes.length, 0);
  assert.equal(h.lock.releases, 1);
  assert.ok(h.events.includes("discard"));
});

test("commitAndPush 가 forbidden changes 로 던지면 violations, PR 없음", async () => {
  const h = harness();
  h.workspace.commitAndPush = async () => {
    throw new Error("forbidden changes: forbidden path: gradlew");
  };
  await start(h);
  const r = await h.service.confirm({ userId: REQUESTER, jobId: JOB_ID });
  assert.equal(r.status, "violations");
  assert.equal(h.github.prs.length, 0);
  assert.equal(h.lock.releases, 1);
});

function blockingImplement(h) {
  h.runner.implement = (args) => {
    h.runner.implementCalls.push(args);
    h.events.push("implement");
    return new Promise((resolve) => {
      args.signal.addEventListener("abort", () => resolve({ ok: false, reason: "aborted" }));
    });
  };
}

test("구현 중 관리자 cancel → signal abort, canceled, 잠금 해제", async () => {
  const h = harness();
  blockingImplement(h);
  await start(h);
  const confirming = h.service.confirm({ userId: REQUESTER, jobId: JOB_ID });
  await flush();
  assert.equal(h.service.threadState("thread-1"), "running");
  const r = await h.service.cancel({ userId: ADMIN, threadId: "thread-1" });
  assert.equal(r.status, "canceled");
  assert.equal(r.reply, R.CODE_TASK_CANCELED);
  assert.equal(h.runner.implementCalls[0].signal.aborted, true);
  assert.equal((await confirming).status, "canceled");
  assert.equal(h.lock.releases, 1);
  assert.ok(h.events.includes("discard"));
  assert.ok(!h.events.includes("verify"));
  assert.equal(h.workspace.pushes.length, 0);
});

test("확인 대기 중 요청자 cancel → canceled, discard, 잠금 해제, 타이머 정리", async () => {
  const h = harness();
  await start(h);
  const r = await h.service.cancel({ userId: REQUESTER, jobId: JOB_ID });
  assert.equal(r.status, "canceled");
  assert.ok(h.events.includes("discard"));
  assert.equal(h.lock.releases, 1);
  assert.equal(h.timers.size, 0);
  assert.equal(h.service.threadState("thread-1"), "finished");
});

test("확인 대기 중 관리자 cancel 도 된다", async () => {
  const h = harness();
  await start(h);
  const r = await h.service.cancel({ userId: ADMIN, threadId: "thread-1" });
  assert.equal(r.status, "canceled");
  assert.equal(h.lock.releases, 1);
});

test("비요청자·비관리자 cancel → 거절", async () => {
  const h = harness();
  await start(h);
  const r = await h.service.cancel({ userId: STRANGER, threadId: "thread-1" });
  assert.equal(r.status, "not-requester");
  assert.equal(r.reply, R.CODE_TASK_NOT_REQUESTER);
  assert.equal(h.service.threadState("thread-1"), "awaiting");
  assert.equal(h.lock.releases, 0);
});

test("PR 을 연 뒤 cancel → finished", async () => {
  const h = harness();
  await start(h);
  await h.service.confirm({ userId: REQUESTER, jobId: JOB_ID });
  const r = await h.service.cancel({ userId: REQUESTER, threadId: "thread-1" });
  assert.equal(r.status, "finished");
  assert.equal(r.reply, R.CODE_TASK_FINISHED);
  assert.equal(h.lock.releases, 1);
});

test("revise: 요청자 피드백 → runner.revise, 새 계획 게시, 타이머 재시작", async () => {
  const h = harness();
  await start(h);
  const firstTimer = [...h.timers.keys()];
  const r = await h.service.revise({ userId: REQUESTER, threadId: "thread-1", feedback: "빨간색으로" });
  assert.equal(r.status, "awaiting");
  assert.equal(h.runner.reviseCalls.length, 1);
  assert.equal(h.runner.reviseCalls[0].sessionId, JOB_ID);
  assert.ok(h.runner.reviseCalls[0].prompt.includes("빨간색으로"));
  const planPosts = h.posts.filter((p) => p.options?.buttons);
  assert.equal(planPosts.length, 2);
  assert.ok(planPosts[1].texts.join("\n").includes("고친 계획입니다."));
  assert.equal(h.timers.size, 1);
  assert.notDeepEqual([...h.timers.keys()], firstTimer);

  const confirmed = await h.service.confirm({ userId: REQUESTER, jobId: JOB_ID });
  assert.equal(confirmed.status, "opened");
  assert.ok(h.github.prs[0].body.includes("고친 계획입니다."));
});

test("revise: 비요청자는 not-requester, 진행 중이면 running", async () => {
  const h = harness();
  blockingImplement(h);
  await start(h);
  const r1 = await h.service.revise({ userId: STRANGER, threadId: "thread-1", feedback: "x" });
  assert.equal(r1.status, "not-requester");
  const confirming = h.service.confirm({ userId: REQUESTER, jobId: JOB_ID });
  await flush();
  const r2 = await h.service.revise({ userId: REQUESTER, threadId: "thread-1", feedback: "x" });
  assert.equal(r2.status, "running");
  await h.service.cancel({ userId: REQUESTER, threadId: "thread-1" });
  await confirming;
  const r3 = await h.service.revise({ userId: REQUESTER, threadId: "thread-1", feedback: "x" });
  assert.equal(r3.status, "finished");
});

test("revise 결과가 refuse 면 refused, 잠금 해제", async () => {
  const h = harness();
  await start(h);
  h.runner.revise = async () => ({ ok: true, data: { ...PLAN, decision: "refuse", reason: "범위 큼" }, sessionId: JOB_ID });
  const r = await h.service.revise({ userId: REQUESTER, threadId: "thread-1", feedback: "x" });
  assert.equal(r.status, "refused");
  assert.equal(h.lock.releases, 1);
  assert.equal(h.timers.size, 0);
});

test("계획 4500자 → 메시지 여러 개, 버튼 옵션은 그 게시 하나에만", async () => {
  const h = harness();
  h.runner.planResult = { ok: true, data: { ...PLAN, planText: "가".repeat(4500) }, sessionId: JOB_ID };
  await start(h);
  const withButtons = h.posts.filter((p) => p.options?.buttons);
  assert.equal(withButtons.length, 1);
  assert.deepEqual(withButtons[0].texts, R.codeTaskPlanMessages("가".repeat(4500)));
  assert.ok(withButtons[0].texts.length > 1);
});

test("prepare 가 project settings present 로 실패 → failed, 잠금 해제, 원문 비노출", async () => {
  const h = harness();
  h.workspace.prepare = async () => {
    throw new Error("project settings present: token=ghp_leak");
  };
  const r = await start(h);
  assert.equal(r.status, "failed");
  assert.ok(h.allText().includes(R.codeTaskFailed("prepare")));
  assert.ok(!h.allText().includes("ghp_leak"));
  assert.equal(h.lock.releases, 1);
});

test("러너 reason sandbox → failed, push 없음", async () => {
  const h = harness();
  h.runner.implement = async () => ({ ok: false, reason: "sandbox", detail: "x" });
  await start(h);
  const r = await h.service.confirm({ userId: REQUESTER, jobId: JOB_ID });
  assert.equal(r.status, "failed");
  assert.equal(h.workspace.pushes.length, 0);
  assert.ok(!h.events.includes("verify"));
  assert.equal(h.lock.releases, 1);
});

test("createDraftPr 가 던지면 failed, pr 문구, 로그에는 stage 와 message 만", async () => {
  const h = harness();
  h.github.createDraftPr = async () => {
    throw new Error("GitHub 500");
  };
  await start(h);
  const r = await h.service.confirm({ userId: REQUESTER, jobId: JOB_ID });
  assert.equal(r.status, "failed");
  assert.ok(h.allText().includes(R.codeTaskFailed("pr")));
  assert.ok(!h.allText().includes("GitHub 500"));
  assert.equal(h.lock.releases, 1);
  const logged = JSON.stringify(h.logs);
  assert.ok(logged.includes("pr"));
  assert.ok(logged.includes("GitHub 500"));
});

test("discard 가 던져도 잠금은 한 번 풀린다", async () => {
  const h = harness();
  h.workspace.discard = async () => {
    throw new Error("git broken");
  };
  h.verifier.verify = async () => ({ ok: false, reason: "failed", tail: "x" });
  await start(h);
  const r = await h.service.confirm({ userId: REQUESTER, jobId: JOB_ID });
  assert.equal(r.status, "failed");
  assert.equal(h.lock.releases, 1);
});

test("스레드 게시가 실패해도 잠금은 한 번 풀린다", async () => {
  const h = harness();
  h.verifier.verify = async () => ({ ok: false, reason: "failed", tail: "x" });
  await start(h);
  h.thread.post = async () => {
    throw new Error("discord down");
  };
  const r = await h.service.confirm({ userId: REQUESTER, jobId: JOB_ID });
  assert.equal(r.status, "failed");
  assert.equal(h.lock.releases, 1);
});

test("같은 날 dailyQuota 번 뒤 daily-limit, KST 자정을 넘기면 다시 가능", async () => {
  let n = 0;
  const h = harness({ randomUUID: () => `abcdef1${n++}-0000-0000-0000-000000000000` });
  // 2026-12-07 14:00 UTC = 23:00 KST.
  h.clock.now = Date.parse("2026-12-07T14:00:00Z");
  for (let i = 0; i < 3; i += 1) {
    const r = await start(h);
    assert.equal(r.status, "awaiting");
    const jobId = `abcdef1${i}-0000-0000-0000-000000000000`;
    await h.service.cancel({ userId: REQUESTER, jobId });
  }
  const limited = await start(h);
  assert.equal(limited.status, "daily-limit");
  assert.equal(limited.reply, R.CODE_TASK_DAILY_LIMIT);
  assert.equal(h.lock.acquires, 3);
  h.clock.now = Date.parse("2026-12-07T15:00:00Z"); // 00:00 KST next day
  const again = await start(h);
  assert.equal(again.status, "awaiting");
});

test("busy 는 일일 한도에 세지 않는다", async () => {
  const h = harness();
  h.lock.holder = { jobId: "other", userId: ADMIN, threadId: "t" };
  for (let i = 0; i < 5; i += 1) assert.equal((await start(h)).status, "busy");
  h.lock.holder = null;
  assert.equal((await start(h)).status, "awaiting");
});

test("shutdown: 진행 중 작업 abort, discard, 잠금 해제", async () => {
  const h = harness();
  blockingImplement(h);
  await start(h);
  const confirming = h.service.confirm({ userId: REQUESTER, jobId: JOB_ID });
  await flush();
  await h.service.shutdown();
  assert.equal(h.runner.implementCalls[0].signal.aborted, true);
  assert.ok(h.events.includes("discard"));
  assert.equal(h.lock.releases, 1);
  await confirming;
  assert.equal(h.lock.releases, 1);
  assert.ok(!h.events.includes("verify"));
});

test("shutdown: 확인 대기 타이머와 후속 타이머를 정리한다", async () => {
  const h = harness();
  await start(h);
  await h.service.shutdown();
  assert.equal(h.timers.size, 0);
  assert.equal(h.lock.releases, 1);

  const h2 = harness();
  await start(h2);
  await h2.service.confirm({ userId: REQUESTER, jobId: JOB_ID });
  assert.equal(h2.timers.size, 1);
  await h2.service.shutdown();
  assert.equal(h2.timers.size, 0);
  assert.equal(h2.lock.releases, 1);
});

test("threadState: 모르는 스레드는 null", () => {
  const h = harness();
  assert.equal(h.service.threadState("x"), null);
});

test("recover: 남은 잠금의 스레드에 재시작 안내", async () => {
  const h = harness();
  h.lock.recoverStale = () => ({ jobId: "j", userId: REQUESTER, threadId: "thread-7" });
  const posted = [];
  await h.service.recover({
    fetchThread: async (id) => ({ id, post: async (texts) => posted.push([id, texts]) }),
  });
  assert.deepEqual(posted, [["thread-7", [R.CODE_TASK_RESTARTED]]]);
});

test("recover: 남은 잠금이 없거나 깨졌거나 스레드가 없으면 조용히 끝난다", async () => {
  for (const stale of [null, { corrupt: true }, { jobId: "j", threadId: null }]) {
    const h = harness();
    h.lock.recoverStale = () => stale;
    let fetched = 0;
    await h.service.recover({ fetchThread: async () => { fetched += 1; } });
    assert.equal(fetched, 0);
  }
  const h = harness();
  h.lock.recoverStale = () => ({ jobId: "j", threadId: "t" });
  await h.service.recover({
    fetchThread: async () => {
      throw new Error("gone");
    },
  });
  assert.ok(h.logs.length > 0);
});

test("createJdwpCheck: -agentlib:jdwp 나 -Xrunjdwp 가 있으면 true", async () => {
  const calls = [];
  const make = (stdout) =>
    createJdwpCheck({
      execFile: async (cmd, args) => {
        calls.push([cmd, args]);
        return { stdout };
      },
    });
  assert.equal(await make("COMMAND\n/usr/bin/java -jar a.jar\nps -Ao command\n")(), false);
  assert.equal(
    await make("COMMAND\n/usr/bin/java -agentlib:jdwp=transport=dt_socket,server=y Main\n")(),
    true,
  );
  assert.equal(await make("COMMAND\njava -Xrunjdwp:transport=dt_socket Main\n")(), true);
  assert.equal(await make("COMMAND\nps -Ao command -agentlib:jdwp\n")(), false);
  assert.deepEqual(calls[0], ["ps", ["-Ao", "command"]]);
});

test("계획 중 cancel → plan signal abort, canceled, 잠금 한 번 해제", async () => {
  const h = harness();
  h.runner.plan = (args) =>
    new Promise((resolve) => {
      h.runner.planCalls.push(args);
      args.signal.addEventListener("abort", () => resolve({ ok: false, reason: "aborted" }));
    });
  const starting = start(h);
  await flush();
  assert.equal(h.service.threadState("thread-1"), "running");
  const r = await h.service.cancel({ userId: REQUESTER, threadId: "thread-1" });
  assert.equal(r.status, "canceled");
  assert.equal((await starting).status, "canceled");
  assert.equal(h.lock.releases, 1);
  assert.equal(h.timers.size, 0);
});

test("잠금 파일이 사라져도 메모리의 진행 중 작업이 있으면 busy", async () => {
  const h = harness();
  await start(h);
  // Sandboxed code deleted the lock file (C-2): the in-memory job still wins.
  h.lock.holder = null;
  const r = await start(h, ADMIN);
  assert.equal(r.status, "busy");
  assert.equal(r.reply, R.codeTaskBusy("thread-1"));
  assert.equal(h.lock.acquires, 1);
  assert.equal(h.events.filter((e) => e === "prepare").length, 1);
});

test("구현·검증 뒤 남은 프로세스를 정리하고 계속한다", async () => {
  const h = harness();
  h.strays.results = [
    { ok: true, killed: [], remaining: [] },
    { ok: true, killed: [4242], remaining: [] },
    { ok: true, killed: [], remaining: [] },
  ];
  await start(h);
  const r = await h.service.confirm({ userId: REQUESTER, jobId: JOB_ID });
  assert.equal(r.status, "opened");
  const order = h.events.filter((e) => ["prepare", "implement", "verify", "strays", "push"].includes(e));
  // start, after implement, after verify, before commit, before push.
  assert.deepEqual(order, ["strays", "prepare", "implement", "strays", "verify", "strays", "strays", "strays", "push"]);
  assert.ok(h.logs.some(([msg, data]) => msg === "code task: killed stray processes" && data.pids[0] === 4242));
});

const CLEAN = { ok: true, killed: [], remaining: [] };
const DIRTY = { ok: false, killed: [7], remaining: [7] };

test("죽지 않는 프로세스가 남으면 커밋·push·discard 없이 잠금을 쥔 채 끝낸다", async () => {
  // Dirty after implement, after verify, before the commit, before the push.
  for (const [results, checked] of [
    [[CLEAN, DIRTY], false],
    [[CLEAN, CLEAN, DIRTY], false],
    [[CLEAN, CLEAN, CLEAN, DIRTY], true],
    [[CLEAN, CLEAN, CLEAN, CLEAN, DIRTY], true],
  ]) {
    const h = harness();
    h.strays.results = results;
    await start(h);
    const r = await h.service.confirm({ userId: REQUESTER, jobId: JOB_ID });
    assert.equal(r.status, "stray-processes");
    assert.deepEqual(h.workspace.pushes, []);
    assert.equal(h.events.some((e) => e.startsWith("changedEntries")), checked);
    assert.ok(h.allText().includes(R.CODE_TASK_STRAY_PROCESSES));
    assert.ok(h.allText().includes(R.CODE_TASK_QUARANTINED));
    // N-1: no unsandboxed discard while processes live; the lock stays held.
    assert.equal(h.workspace.discards, 0);
    assert.equal(h.lock.releases, 0);
    assert.notEqual(h.lock.holder, null);
    assert.equal(h.service.threadState("thread-1"), "finished");
  }
});

test("구현이 실패해도 discard 전에 프로세스를 정리한다", async () => {
  const h = harness();
  h.runner.implement = async () => {
    h.events.push("implement");
    return { ok: false, reason: "error" };
  };
  await start(h);
  const r = await h.service.confirm({ userId: REQUESTER, jobId: JOB_ID });
  assert.equal(r.status, "failed");
  const i = h.events.indexOf("strays", h.events.indexOf("implement"));
  assert.ok(i >= 0 && i < h.events.indexOf("discard"));
});

test("프로세스 점검 자체가 실패하면(lsof 오류·시간 초과) push·discard 없이 잠금을 쥔다", async () => {
  const h = harness();
  h.strays.results = [CLEAN, new Error("lsof timed out")];
  await start(h);
  const r = await h.service.confirm({ userId: REQUESTER, jobId: JOB_ID });
  assert.equal(r.status, "stray-processes");
  assert.deepEqual(h.workspace.pushes, []);
  assert.equal(h.workspace.discards, 0);
  assert.equal(h.lock.releases, 0);
  assert.ok(h.logs.some(([msg]) => msg === "code task: stray process check failed"));
});

test("격리 중에는 새 작업을 거절하고, 다음 점검이 깨끗하면 잠금을 풀고 시작한다", async () => {
  const h = harness();
  h.strays.results = [CLEAN, DIRTY];
  await start(h);
  await h.service.confirm({ userId: REQUESTER, jobId: JOB_ID });
  assert.notEqual(h.lock.holder, null);

  // Still dirty: refused, nothing prepared, the lock stays.
  h.strays.results = [DIRTY];
  const refused = await start(h, ADMIN);
  assert.equal(refused.status, "quarantined");
  assert.equal(refused.reply, R.CODE_TASK_QUARANTINE_HELD);
  assert.equal(h.events.filter((e) => e === "prepare").length, 1);
  assert.equal(h.lock.releases, 0);

  // lsof error: still refused (fail closed).
  h.strays.results = [new Error("lsof exited 1 with output")];
  assert.equal((await start(h, ADMIN)).status, "quarantined");

  // Clean: the quarantined lock is released and the new task proceeds.
  h.strays.results = [CLEAN];
  const ok = await start(h, ADMIN);
  assert.equal(ok.status, "awaiting");
  assert.equal(h.lock.releases, 1);
  assert.equal(h.lock.acquires, 2);
  assert.ok(h.logs.some(([msg]) => msg === "code task: quarantine cleared"));
});

test("실패·취소·런너 예외·종료 경로도 discard 전에 점검하고, 더러우면 discard 하지 않는다", async () => {
  const paths = {
    "runner throw": async (h) => {
      h.runner.implement = async () => {
        throw new Error("boom");
      };
      await start(h);
      return h.service.confirm({ userId: REQUESTER, jobId: JOB_ID });
    },
    "verify throw": async (h) => {
      h.verifier.verify = async () => {
        throw new Error("boom");
      };
      await start(h);
      return h.service.confirm({ userId: REQUESTER, jobId: JOB_ID });
    },
    "cancel while awaiting": async (h) => {
      await start(h);
      return h.service.cancel({ userId: REQUESTER, threadId: "thread-1" });
    },
    shutdown: async (h) => {
      await start(h);
      return h.service.shutdown();
    },
  };
  for (const [name, run] of Object.entries(paths)) {
    for (const dirty of [false, true]) {
      const h = harness();
      // The sweep at finish is the second call (after the start sweep),
      // the third when implement returned and was swept first.
      h.strays.results = name === "verify throw" ? [CLEAN, CLEAN, dirty ? DIRTY : CLEAN] : [CLEAN, dirty ? DIRTY : CLEAN];
      await run(h);
      const sweep = h.events.lastIndexOf("strays");
      assert.ok(sweep >= 0, name);
      if (dirty) {
        assert.equal(h.workspace.discards, 0, `${name} dirty`);
        assert.equal(h.lock.releases, 0, `${name} dirty`);
      } else {
        assert.equal(h.workspace.discards, 1, `${name} clean`);
        assert.ok(sweep < h.events.indexOf("discard"), `${name} clean`);
        assert.equal(h.lock.releases, 1, `${name} clean`);
      }
    }
  }
});

test("시작 점검이 더러우면 격리가 없어도 준비하지 않고 거절한다", async () => {
  const h = harness();
  h.strays.results = [DIRTY];
  const r = await start(h);
  assert.equal(r.status, "quarantined");
  assert.ok(!h.events.includes("prepare"));
  assert.ok(!h.events.includes("acquire"));
});

test("동시에 들어온 두 번째 start 는 점검(=kill)하지 않고 busy", async () => {
  // The first start's sweep and prepare must not race a second sweep, which
  // would SIGKILL the first job's own git children.
  const h = harness();
  const [r1, r2] = await Promise.all([start(h), start(h, ADMIN)]);
  assert.equal(r1.status, "awaiting");
  assert.equal(r2.status, "busy");
  assert.equal(h.strays.calls, 1);
});

test("finish 가 discard 하는 동안의 start 는 점검(=kill)하지 않고 busy, 끝난 뒤에는 시작된다", async () => {
  // NEW-2: the start sweep would SIGKILL the bot's own discard git.
  const h = harness();
  await start(h);
  let releaseDiscard;
  const discarding = new Promise((resolve) => {
    releaseDiscard = resolve;
  });
  const discard = h.workspace.discard.bind(h.workspace);
  h.workspace.discard = async () => {
    await discarding;
    return discard();
  };
  const timedOut = h.fire(30 * MINUTE);
  await flush();
  const sweepsBefore = h.strays.calls;
  const during = await start(h, ADMIN);
  assert.equal(during.status, "busy");
  assert.equal(h.strays.calls, sweepsBefore, "no sweep while the discard runs");
  releaseDiscard();
  await timedOut;
  assert.equal(h.lock.releases, 1);
  h.workspace.discard = discard;
  const after = await start(h, ADMIN);
  assert.equal(after.status, "awaiting");
});

test("재시작 복구: 남은 push 디렉토리를 지우고, 점검이 더러우면 잠금을 남겨 격리한다", async () => {
  {
    const h = harness();
    h.workspace.stalePushDirs = ["push-abc"];
    h.lock.holder = { jobId: "old", threadId: "t-old" };
    const notified = [];
    await h.service.recover({ fetchThread: async (id) => ({ post: async (t) => notified.push([id, t]) }) });
    assert.ok(h.events.indexOf("removeStalePushDirs") < h.events.indexOf("strays"));
    assert.ok(h.events.includes("recoverStale"));
    assert.equal(h.lock.holder, null);
    assert.deepEqual(notified, [["t-old", [R.CODE_TASK_RESTARTED]]]);
    assert.ok(h.logs.some(([msg, data]) => msg === "code task: removed stale push dirs" && data.count === 1));
  }
  {
    const h = harness();
    h.lock.holder = { jobId: "old", threadId: "t-old" };
    h.strays.results = [DIRTY];
    const notified = [];
    await h.service.recover({ fetchThread: async (id) => ({ post: async (t) => notified.push([id, t]) }) });
    assert.ok(!h.events.includes("recoverStale"));
    assert.deepEqual(h.lock.holder, { jobId: "old", threadId: "t-old" });
    assert.deepEqual(notified, [["t-old", [R.CODE_TASK_RESTARTED]]]);
    assert.equal((await start(h)).status, "quarantined");
    h.strays.results = [CLEAN];
    assert.equal((await start(h)).status, "awaiting");
    assert.ok(h.events.includes("recoverStale"));
  }
});

test("checkStrayProcesses 없이는 서비스를 만들 수 없다", () => {
  assert.throws(() => createCodeTaskService({ config: {}, randomUUID: () => JOB_ID }), /checkStrayProcesses is required/);
});

// lsof -F pRn output: p<pid>, optional R<ppid>, then one n<name> per file.
const lsofOut = (procs) =>
  procs
    .map(([pid, names, ppid]) => [`p${pid}`, ...(ppid ? [`R${ppid}`] : []), ...names.flatMap((n) => ["fcwd", `n${n}`])].join("\n"))
    .join("\n") + "\n";

test("createStrayProcessCheck: 이 uid 의 열린 파일 목록에서 홈·클론 아래를 찾고 죽인 뒤 다시 본다", async () => {
  const calls = [];
  const killed = [];
  const outputs = [
    {
      stdout: lsofOut([
        [101, ["/ct/clone/app/A.kt"]],
        [202, ["/private/ct/gradle-home/caches/x.jar"]],
        [303, ["/ct-other/file", "/ct"]],
        [404, ["/ctx/clone"]],
        [999, ["/ct/clone"]],
      ]),
      stderr: "",
    },
    { stdout: lsofOut([[500, ["/usr/lib/x"]]]), stderr: "" },
  ];
  const check = createStrayProcessCheck({
    dirs: ["/ct", "/ct/clone/"],
    selfPid: 999,
    uid: 501,
    realpath: (p) => (p === "/ct" ? "/private/ct" : p),
    execFile: async (bin, args, opts) => {
      calls.push({ bin, args, opts });
      const next = outputs.shift();
      if (next instanceof Error) throw next;
      return next;
    },
    kill: (pid, signal) => {
      killed.push([pid, signal]);
      if (pid === 202) throw Object.assign(new Error("gone"), { code: "ESRCH" });
    },
    wait: async () => {},
  });
  const result = await check();
  // 303 holds a cwd of exactly /ct; 404 only a look-alike prefix.
  assert.deepEqual(result, { ok: true, killed: [101, 202, 303], remaining: [] });
  assert.deepEqual(killed, [[101, "SIGKILL"], [202, "SIGKILL"], [303, "SIGKILL"]]);
  assert.equal(calls.length, 2);
  for (const c of calls) {
    assert.equal(c.bin, "lsof");
    assert.deepEqual(c.args, ["-n", "-P", "-u", "501", "-F", "pRn"]);
    assert.ok(c.opts.timeout > 0);
  }
});

test("createStrayProcessCheck: 봇 자신과 그 조상은 범위 안에 있어도 죽이지 않는다", async () => {
  // 999 is the bot, 50 its parent shell (cwd inside the clone), 40 that
  // shell's parent; 101 a sandbox leftover reparented to launchd; 102 a child
  // of the bot. Only processes holding something under the dirs are killed.
  const killed = [];
  const check = createStrayProcessCheck({
    dirs: ["/ct"],
    selfPid: 999,
    selfPpid: 50,
    uid: 501,
    realpath: (p) => p,
    execFile: async () => ({
      stdout: lsofOut([
        [40, ["/ct/clone"], 1],
        [50, ["/ct/clone/app"], 40],
        [999, ["/ct/clone"], 50],
        [101, ["/ct/clone/app/A.kt"], 1],
        [102, ["/ct/clone/.git/index"], 999],
        [103, ["/elsewhere"], 1],
      ]),
      stderr: "",
    }),
    kill: (pid) => killed.push(pid),
    wait: async () => {},
  });
  const result = await check();
  assert.deepEqual(killed, [101, 102]);
  assert.deepEqual(result.killed, [101, 102]);
});

test("createStrayProcessCheck: lsof 종료 코드 1 은 출력이 전혀 없을 때만 '없음'이다", async () => {
  const make = (error) =>
    createStrayProcessCheck({
      dirs: ["/d"],
      uid: 1,
      realpath: (p) => p,
      execFile: async () => {
        throw Object.assign(new Error("exit 1"), { code: 1, ...error });
      },
      kill: () => assert.fail("nothing to kill"),
      wait: async () => {},
    });
  assert.deepEqual(await make({ stdout: "", stderr: "" })(), { ok: true, killed: [], remaining: [] });
  await assert.rejects(() => make({ stdout: "", stderr: "lsof: WARNING: can't stat()" })(), /exit 1/);
  await assert.rejects(() => make({ stdout: "p1\nn/d/x\n", stderr: "" })(), /exit 1/);
  await assert.rejects(() => make({ stdout: "p1\n", stderr: "some error" })(), /exit 1/);
});

test("createStrayProcessCheck: 아무것도 없으면 죽이지 않고, 남으면 ok false, lsof 오류는 던진다", async () => {
  const none = createStrayProcessCheck({
    dirs: ["/d"],
    uid: 1,
    realpath: (p) => p,
    execFile: async () => {
      throw Object.assign(new Error("exit 1"), { code: 1, stdout: "", stderr: "" });
    },
    kill: () => assert.fail("nothing to kill"),
    wait: async () => {},
  });
  assert.deepEqual(await none(), { ok: true, killed: [], remaining: [] });

  const stuck = createStrayProcessCheck({
    dirs: ["/d"],
    uid: 1,
    realpath: (p) => p,
    execFile: async () => ({ stdout: "p55\nfcwd\nn/d/sub\n", stderr: "" }),
    kill: () => {},
    wait: async () => {},
  });
  assert.deepEqual(await stuck(), { ok: false, killed: [55], remaining: [55] });

  const broken = createStrayProcessCheck({
    dirs: ["/d"],
    uid: 1,
    realpath: (p) => p,
    execFile: async () => {
      throw Object.assign(new Error("spawn lsof ENOENT"), { code: "ENOENT" });
    },
    wait: async () => {},
  });
  await assert.rejects(() => broken(), /ENOENT/);
  for (const dirs of [undefined, [], ["relative"], "/d"]) {
    assert.throws(() => createStrayProcessCheck({ dirs }), /needs absolute dirs/);
  }
});

// Orchestrates one `!작업` code task: plan → requester confirm → implement →
// verify → path check → push → draft PR → follow-up reports (spec 6.1).
// Every collaborator is injected; Discord wiring lives in the caller.
//
// Job states: starting → awaiting ⇄ revising → running → finished.
// The lock is held from acquire until the job finishes (awaiting included) and
// is released exactly once by finish(). Follow-up reports run without the lock.

import { execFile as nodeExecFile } from "node:child_process";
import { promisify } from "node:util";
import nodeFs from "node:fs";
import { findViolations } from "./code-task-paths.js";
import {
  PLAN_SCHEMA,
  planPrompt,
  revisePrompt,
  implementPrompt,
  prTitle,
  prBody,
  commitMessage,
  branchName,
} from "./code-task-text.js";
import {
  CODE_TASK_DISABLED,
  CODE_TASK_CI_NOT_READY,
  CODE_TASK_NOT_ALLOWED,
  CODE_TASK_PREPARING,
  CODE_TASK_IMPLEMENTING,
  CODE_TASK_NO_CHANGES,
  CODE_TASK_UI_DIFF_NONE,
  CODE_TASK_CANCELED,
  CODE_TASK_TIMED_OUT,
  CODE_TASK_NOT_REQUESTER,
  CODE_TASK_FINISHED,
  CODE_TASK_RESTARTED,
  CODE_TASK_DAILY_LIMIT,
  CODE_TASK_JDWP_OPEN,
  CODE_TASK_STRAY_PROCESSES,
  CODE_TASK_QUARANTINED,
  CODE_TASK_QUARANTINE_HELD,
  codeTaskThreadName,
  codeTaskBusy,
  codeTaskPlanMessages,
  codeTaskRefused,
  codeTaskVerifyFailed,
  codeTaskViolations,
  codeTaskPrOpened,
  codeTaskChecks,
  codeTaskUiDiff,
  codeTaskFailed,
} from "./replies.js";

const MINUTE_MS = 60 * 1000;
const CONFIRM_TIMEOUT_MS = 30 * MINUTE_MS;
const FOLLOW_UP_INTERVAL_MS = MINUTE_MS;
const FOLLOW_UP_TRIES = 40;
const REQUIRED_CHECKS = ["lint", "unit-test"];
const KEPT_JOBS = 20;
const THREAD_SUMMARY_LIMIT = 60;
const KST_OFFSET_MS = 9 * 60 * MINUTE_MS;
const FORBIDDEN_PREFIX = "forbidden changes: ";
const PS_LINE = /^(\S*\/)?ps\s/;

/**
 * Returns true when a JVM with a JDWP debug agent is running on this host.
 * The sandbox may connect to any localhost port, so an open JDWP port would
 * let sandboxed code run arbitrary code in that JVM.
 */
export function createJdwpCheck({ execFile = promisify(nodeExecFile) } = {}) {
  return async () => {
    const { stdout } = await execFile("ps", ["-Ao", "command"]);
    return String(stdout ?? "")
      .split("\n")
      .map((line) => line.trim())
      .some(
        (line) =>
          !PS_LINE.test(line) && (line.includes("-agentlib:jdwp") || line.includes("-Xrunjdwp")),
      );
  };
}

const STRAY_TIMEOUT_MS = 2 * MINUTE_MS;
const STRAY_SETTLE_MS = 1000;
const STRAY_ERROR = "stray processes";

/**
 * Finds processes of this uid that hold a file, a cwd or a mapped binary
 * under any of `dirs`, kills them and checks again. Best effort: a sandboxed
 * child that left claude's process group (setsid, nohup) outlives the run and
 * could rewrite the clone while the bot runs git unsandboxed.
 *
 * One `lsof -u <uid> -F pRn` listing, filtered here, instead of `lsof +D`:
 * +D walks the whole tree, so a task could make the sweep time out by
 * creating files, and CODE_TASK_HOME (gradle caches) is far larger than
 * the clone. Resolves { ok, killed, remaining }; throws when lsof itself
 * fails, so the caller fails closed.
 */
export function createStrayProcessCheck({
  dirs,
  execFile = promisify(nodeExecFile),
  kill = (pid, signal) => process.kill(pid, signal),
  selfPid = process.pid,
  selfPpid = process.ppid,
  uid = process.getuid(),
  realpath = (path) => nodeFs.realpathSync(path),
  wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}) {
  if (!Array.isArray(dirs) || dirs.length === 0 || dirs.some((d) => typeof d !== "string" || !d.startsWith("/"))) {
    throw new Error("stray process check needs absolute dirs");
  }

  // lsof prints resolved paths (/private/var on macOS): match both spellings.
  function roots() {
    const out = new Set();
    for (const dir of dirs) {
      const trimmed = dir.replace(/\/+$/, "");
      out.add(trimmed);
      try {
        out.add(realpath(trimmed).replace(/\/+$/, ""));
      } catch (error) {
        if (error?.code !== "ENOENT") throw error;
      }
    }
    return [...out];
  }

  // -F pRn: "p<pid>" starts a process, "R<ppid>" is its parent, "n<name>"
  // is one of its files. Only processes holding a cwd, file or binary under
  // the dirs are candidates (the scope stays the clone and CODE_TASK_HOME).
  // The bot itself and its ancestors are never candidates, whatever they
  // hold (an owner shell that started the bot from inside the clone).
  function parse(stdout, under) {
    const pids = new Set();
    const parents = new Map();
    let pid = null;
    for (const line of String(stdout ?? "").split("\n")) {
      if (line.startsWith("p")) {
        pid = /^p[0-9]+$/.test(line) ? Number(line.slice(1)) : null;
      } else if (line.startsWith("R") && pid !== null && /^R[0-9]+$/.test(line)) {
        parents.set(pid, Number(line.slice(1)));
      } else if (line.startsWith("n") && pid !== null && pid > 0) {
        const name = line.slice(1);
        if (under.some((root) => name === root || name.startsWith(`${root}/`))) pids.add(pid);
      }
    }
    const protectedPids = new Set([selfPid]);
    for (let cur = selfPpid; Number.isInteger(cur) && cur > 1 && !protectedPids.has(cur); cur = parents.get(cur)) {
      protectedPids.add(cur);
    }
    return [...pids].filter((p) => !protectedPids.has(p));
  }

  async function list() {
    const under = roots();
    let stdout;
    try {
      ({ stdout } = await execFile("lsof", ["-n", "-P", "-u", String(uid), "-F", "pRn"], {
        timeout: STRAY_TIMEOUT_MS,
        maxBuffer: 64 * 1024 * 1024,
      }));
    } catch (error) {
      // Exit 1 with no output at all means no process matched. Any output
      // or message with exit 1 can be a partial listing: fail closed.
      if (error?.code === 1 && String(error.stdout ?? "") === "" && String(error.stderr ?? "") === "") return [];
      throw error;
    }
    return parse(stdout, under);
  }

  return async () => {
    const found = await list();
    if (found.length === 0) return { ok: true, killed: [], remaining: [] };
    for (const pid of found) {
      try {
        kill(pid, "SIGKILL");
      } catch (error) {
        if (error?.code !== "ESRCH") throw error;
      }
    }
    await wait(STRAY_SETTLE_MS);
    const remaining = await list();
    return { ok: remaining.length === 0, killed: found, remaining };
  };
}

function kstDay(date) {
  return new Date(date.getTime() + KST_OFFSET_MS).toISOString().slice(0, 10);
}

function threadSummary(request) {
  const flat = String(request ?? "").replace(/\s+/g, " ").trim();
  return Array.from(flat).slice(0, THREAD_SUMMARY_LIMIT).join("");
}

function failureStage(reason, stage) {
  return reason === "timeout" ? "timeout" : stage;
}

export function createCodeTaskService({
  config,
  lock,
  workspace,
  runner,
  verifier,
  github,
  checkJdwp = createJdwpCheck(),
  checkStrayProcesses,
  randomUUID,
  now = () => new Date(),
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  log = () => {},
}) {
  // Required: a missing check must not silently skip the sweep.
  if (typeof checkStrayProcesses !== "function") throw new Error("checkStrayProcesses is required");
  const settings = config?.codeTask ?? null;
  const jobs = new Map();
  const followUps = new Set();
  const quota = { day: null, count: 0 };
  let active = null;
  let stopped = false;
  // Set when a sweep did not come back clean: the clone was not discarded and
  // the lock stays held. Cleared only by a later clean sweep (start/recover).
  let quarantine = null;
  let starting = false;
  // finish() calls in flight. A start waits them out: its sweep would
  // otherwise SIGKILL the bot's own discard git (NEW-2).
  let finishing = 0;

  const currentDate = () => {
    const value = now();
    return value instanceof Date ? value : new Date(value);
  };

  function remember(job) {
    jobs.set(job.id, job);
    for (const [id, old] of jobs) {
      if (jobs.size <= KEPT_JOBS) break;
      if (old.state === "finished") jobs.delete(id);
    }
  }

  function findJob({ jobId, threadId }) {
    if (jobId != null) return jobs.get(jobId) ?? null;
    let found = null;
    for (const job of jobs.values()) if (job.thread?.id === threadId) found = job;
    return found;
  }

  async function jdwpOpen() {
    try {
      return Boolean(await checkJdwp());
    } catch (error) {
      // Fail closed: if we cannot tell, assume a debugger is open.
      log("code task: jdwp check failed", { detail: error?.message });
      return true;
    }
  }

  // True only when no stray process is left. An lsof error or timeout is
  // not clean: fail closed.
  async function sweepClean(jobId, step) {
    let result;
    try {
      result = await checkStrayProcesses();
    } catch (error) {
      log("code task: stray process check failed", { jobId, step, detail: error?.message });
      return false;
    }
    if (result.killed.length > 0) {
      log("code task: killed stray processes", { jobId, step, pids: result.killed });
    }
    if (result.ok) return true;
    log("code task: stray processes survived", { jobId, step, pids: result.remaining });
    return false;
  }

  // Non-null status when the job must stop because a process outlived its step.
  async function strayProcesses(job, step) {
    if (await sweepClean(job.id, step)) return null;
    return finish(job, "stray-processes", [CODE_TASK_STRAY_PROCESSES], { dirty: true });
  }

  // Keeps the lock and skips discard: discard and the next prepare run
  // unsandboxed git and remove files, which a live sandboxed process could
  // redirect through a symlink swap (N-1).
  function enterQuarantine(release, jobId) {
    quarantine = { release, jobId };
    log("code task: quarantined until a clean sweep", { jobId });
  }

  // Clean sweep: release the held lock and let tasks start again.
  async function clearQuarantine(step) {
    if (!(await sweepClean(quarantine?.jobId ?? null, step))) return false;
    const held = quarantine;
    quarantine = null;
    if (held) {
      try {
        held.release();
      } catch (error) {
        log("code task: could not release quarantined lock", { detail: error?.message });
      }
      log("code task: quarantine cleared", { jobId: held.jobId });
    }
    return true;
  }

  async function post(job, texts, options) {
    if (!job.thread || texts.length === 0) return;
    try {
      await job.thread.post(texts, options);
    } catch (error) {
      log("code task: could not post", { jobId: job.id, detail: error?.message });
    }
  }

  function clearConfirmTimer(job) {
    if (job.timer != null) {
      clearTimer(job.timer);
      job.timer = null;
    }
  }

  function armConfirmTimer(job) {
    clearConfirmTimer(job);
    job.timer = setTimer(() => {
      job.timer = null;
      if (job.state !== "awaiting") return undefined;
      return finish(job, "timed-out", [CODE_TASK_TIMED_OUT]);
    }, CONFIRM_TIMEOUT_MS);
  }

  function stageUpdate(job, stage, fields) {
    job.stage = stage;
    if (!job.released) job.handle.update(stage, fields);
  }

  function releaseLock(job) {
    if (job.released) return;
    job.released = true;
    try {
      job.handle.release();
    } catch (error) {
      log("code task: could not release lock", { jobId: job.id, detail: error?.message });
    }
  }

  // Idempotent: the first caller decides the status; later callers get it back.
  // A discarding finish sweeps first, whatever the path (failure, throw,
  // cancel, shutdown). dirty: the caller already saw a sweep fail.
  async function finish(job, status, texts = [], { discard = true, dirty = false } = {}) {
    if (job.finished) return job.status;
    job.finished = true;
    job.state = "finished";
    job.status = status;
    clearConfirmTimer(job);
    finishing += 1;
    try {
      const clean = discard && !dirty ? await sweepClean(job.id, "finish") : !dirty;
      await post(job, clean ? texts : [...texts, CODE_TASK_QUARANTINED]);
      if (clean) {
        if (discard) {
          try {
            await workspace.discard();
          } catch (error) {
            log("code task: discard failed", { jobId: job.id, detail: error?.message });
          }
        }
        releaseLock(job);
      } else {
        enterQuarantine(() => releaseLock(job), job.id);
      }
    } finally {
      finishing -= 1;
      if (active === job) active = null;
    }
    return status;
  }

  // Non-null when the pipeline must stop: shut down, or canceled by a user.
  async function halted(job) {
    if (job.finished) return job.status;
    if (job.canceled) return finish(job, "canceled", [CODE_TASK_CANCELED]);
    return null;
  }

  async function fail(job, stage, error) {
    const stop = await halted(job);
    if (stop) return stop;
    // Only the message: collaborators scrub tokens from their messages.
    log("code task failed", { jobId: job.id, stage, detail: error?.message });
    return finish(job, "failed", [codeTaskFailed(stage)]);
  }

  async function afterPlan(job, result) {
    const stop = await halted(job);
    if (stop) return stop;
    if (!result.ok) return finish(job, "failed", [codeTaskFailed(failureStage(result.reason, "plan"))]);
    const plan = result.data;
    if (plan.decision === "refuse") return finish(job, "refused", [codeTaskRefused(plan.reason)]);
    job.plan = plan;
    job.sessionId = result.sessionId ?? job.sessionId;
    job.state = "awaiting";
    await post(job, codeTaskPlanMessages(plan.planText), { buttons: { jobId: job.id } });
    if (job.state === "awaiting") armConfirmTimer(job);
    return job.finished ? job.status : "awaiting";
  }

  async function runStart(job, openThread) {
    let stage = "thread";
    try {
      job.thread = await openThread(codeTaskThreadName(threadSummary(job.request)));
      stage = "prepare";
      stageUpdate(job, "prepare", { threadId: job.thread.id });
      await post(job, [CODE_TASK_PREPARING]);
      const prepared = await workspace.prepare();
      job.baseSha = prepared.baseSha;
      job.template = await workspace.readPrTemplate();
      const stop = await halted(job);
      if (stop) return stop;
      stage = "plan";
      stageUpdate(job, "plan");
      const result = await runner.plan({
        sessionId: job.sessionId,
        prompt: planPrompt(job.request),
        schema: PLAN_SCHEMA,
        signal: job.controller.signal,
      });
      return await afterPlan(job, result);
    } catch (error) {
      return fail(job, stage, error);
    }
  }

  async function runRevise(job, feedback) {
    try {
      const result = await runner.revise({
        sessionId: job.sessionId,
        prompt: revisePrompt(feedback),
        schema: PLAN_SCHEMA,
        signal: job.controller.signal,
      });
      return await afterPlan(job, result);
    } catch (error) {
      return fail(job, "plan", error);
    }
  }

  async function pushOrClassify(job, args) {
    const ensureNoStrays = async (step) => {
      if (!(await sweepClean(job.id, step))) throw new Error(STRAY_ERROR);
    };
    try {
      return { pushed: await workspace.commitAndPush({ ...args, ensureNoStrays }) };
    } catch (error) {
      const message = String(error?.message ?? "");
      if (message === STRAY_ERROR) {
        return { status: await finish(job, "stray-processes", [CODE_TASK_STRAY_PROCESSES], { dirty: true }) };
      }
      if (message.startsWith(FORBIDDEN_PREFIX)) {
        const list = message.slice(FORBIDDEN_PREFIX.length).split("; ");
        return { status: await finish(job, "violations", [codeTaskViolations(list)]) };
      }
      if (message === "no changes") {
        return { status: await finish(job, "no-changes", [CODE_TASK_NO_CHANGES]) };
      }
      throw error;
    }
  }

  async function runImplementation(job) {
    const { signal } = job.controller;
    let stage = "implement";
    try {
      await post(job, [CODE_TASK_IMPLEMENTING]);
      let stop = await halted(job);
      if (stop) return stop;
      if (await jdwpOpen()) return finish(job, "jdwp-open", [CODE_TASK_JDWP_OPEN]);
      stageUpdate(job, "implement");
      const implemented = await runner.implement({
        sessionId: job.sessionId,
        prompt: implementPrompt(),
        signal,
      });
      // Swept on every outcome: nothing may still be writing the clone while
      // the bot runs git unsandboxed (discard included), commits and pushes.
      const strayAfterImplement = await strayProcesses(job, "implement");
      if (strayAfterImplement) return strayAfterImplement;
      stop = await halted(job);
      if (stop) return stop;
      if (!implemented.ok) {
        log("code task: implement failed", { jobId: job.id, reason: implemented.reason });
        return finish(job, "failed", [codeTaskFailed(failureStage(implemented.reason, "implement"))]);
      }

      stage = "verify";
      if (await jdwpOpen()) return finish(job, "jdwp-open", [CODE_TASK_JDWP_OPEN]);
      stageUpdate(job, "verify");
      const verified = await verifier.verify({ signal });
      const strayAfterVerify = await strayProcesses(job, "verify");
      if (strayAfterVerify) return strayAfterVerify;
      stop = await halted(job);
      if (stop) return stop;
      if (!verified.ok) {
        const text =
          verified.reason === "failed"
            ? codeTaskVerifyFailed(verified.tail ?? "")
            : codeTaskFailed(failureStage(verified.reason, "verify"));
        return finish(job, "failed", [text]);
      }

      stage = "check";
      stageUpdate(job, "check");
      const entries = await workspace.changedEntries(job.baseSha);
      if (entries.length === 0) return finish(job, "no-changes", [CODE_TASK_NO_CHANGES]);
      const violations = findViolations(entries);
      if (violations.length > 0) return finish(job, "violations", [codeTaskViolations(violations)]);
      const diffStat = await workspace.diffStat(job.baseSha);
      stop = await halted(job);
      if (stop) return stop;

      // From here a cancel is not honored: once the branch is pushed, the
      // PR is opened so no orphan branch is left behind.
      stage = "push";
      stageUpdate(job, "push");
      const branch = branchName(currentDate(), job.id);
      const outcome = await pushOrClassify(job, {
        branch,
        message: commitMessage(job.plan),
        token: settings.token,
        baseSha: job.baseSha,
      });
      if (outcome.status) return outcome.status;
      if (job.finished) return job.status;

      stage = "pr";
      stageUpdate(job, "pr");
      const pr = await github.createDraftPr({
        head: branch,
        title: prTitle(job.plan),
        body: prBody({
          request: job.request,
          planText: job.plan.planText,
          diffStat,
          threadUrl: job.thread.url,
          template: job.template,
        }),
      });
      const status = await finish(job, "opened", [codeTaskPrOpened(pr.url)], { discard: false });
      if (status === "opened" && !stopped) startFollowUp(job, pr.number, outcome.pushed.headSha);
      return status;
    } catch (error) {
      return fail(job, stage, error);
    }
  }

  // Spec 6.7: every minute for up to 40 minutes, without the lock.
  function startFollowUp(job, prNumber, headSha) {
    let tries = 0;
    let checksPosted = false;
    let uiPosted = false;
    const entry = { handle: null };

    const schedule = () => {
      entry.handle = setTimer(tick, FOLLOW_UP_INTERVAL_MS);
      followUps.add(entry);
    };

    async function tick() {
      followUps.delete(entry);
      if (stopped) return;
      tries += 1;
      const last = tries >= FOLLOW_UP_TRIES;
      try {
        if (!checksPosted) {
          const runs = await github.checkRuns(headSha);
          const done = REQUIRED_CHECKS.every((name) =>
            runs.some((run) => run.name === name && run.status === "completed"),
          );
          if (done || last) {
            if (runs.length > 0) await job.thread.post([codeTaskChecks(runs)]);
            checksPosted = true;
          }
        }
        if (!uiPosted) {
          const comment = await github.uiDiffComment(prNumber);
          if (comment) {
            await job.thread.post([codeTaskUiDiff(comment)]);
            uiPosted = true;
          } else if (last) {
            await job.thread.post([CODE_TASK_UI_DIFF_NONE]);
            uiPosted = true;
          }
        }
      } catch (error) {
        log("code task: follow-up stopped", { jobId: job.id, prNumber, detail: error?.message });
        return;
      }
      if (!(checksPosted && uiPosted) && !last && !stopped) schedule();
    }

    schedule();
  }

  async function start({ userId, request, openThread }) {
    if (!settings) return { status: "disabled", reply: CODE_TASK_DISABLED };
    if (!settings.userIds.includes(userId)) return { status: "not-allowed", reply: CODE_TASK_NOT_ALLOWED };

    let gate;
    try {
      gate = await github.checkCiGate();
    } catch (error) {
      log("code task: CI gate check failed", { detail: error?.message });
      return { status: "failed", reply: codeTaskFailed("ci") };
    }
    if (!gate.ok) return { status: "ci-not-ready", reply: CODE_TASK_CI_NOT_READY };
    if (await jdwpOpen()) return { status: "jdwp-open", reply: CODE_TASK_JDWP_OPEN };
    // The in-memory job is authoritative: the lock file alone must not decide.
    // `starting` keeps a second start from sweeping (and killing) while the
    // first one prepares; `finishing` does the same while a finish discards.
    if ((active && !active.finished) || starting || finishing > 0) {
      return { status: "busy", reply: codeTaskBusy(active?.thread?.id ?? null) };
    }
    starting = true;
    let acquired;
    let jobId;
    try {
      // Nothing may be left from an earlier task when prepare() runs its
      // unsandboxed git and removals. Also the only way out of quarantine.
      const clean = quarantine ? await clearQuarantine("start") : await sweepClean(null, "start");
      if (!clean) return { status: "quarantined", reply: CODE_TASK_QUARANTINE_HELD };

      const today = kstDay(currentDate());
      if (quota.day !== today) {
        quota.day = today;
        quota.count = 0;
      }
      if (quota.count >= settings.dailyQuota) return { status: "daily-limit", reply: CODE_TASK_DAILY_LIMIT };

      jobId = randomUUID();
      try {
        acquired = lock.acquire({ jobId, userId, threadId: null });
      } catch (error) {
        log("code task: lock acquire failed", { detail: error?.message });
        return { status: "failed", reply: codeTaskFailed("lock") };
      }
      if (!acquired.ok) {
        const holder = acquired.holder ?? {};
        const threadId = active?.thread?.id ?? (holder.corrupt ? null : holder.threadId) ?? null;
        return { status: "busy", reply: codeTaskBusy(threadId) };
      }
    } finally {
      starting = false;
    }
    quota.count += 1;

    const job = {
      id: jobId,
      requester: userId,
      request,
      handle: acquired,
      sessionId: jobId,
      controller: new AbortController(),
      state: "starting",
      stage: "plan",
      thread: null,
      baseSha: null,
      template: null,
      plan: null,
      timer: null,
      canceled: false,
      finished: false,
      released: false,
      status: null,
      pending: null,
    };
    active = job;
    remember(job);
    job.pending = runStart(job, openThread);
    const status = await job.pending;
    return { status, threadId: job.thread?.id ?? null };
  }

  async function confirm({ userId, jobId }) {
    const job = findJob({ jobId });
    if (!job || job.state === "finished") return { status: "finished", reply: CODE_TASK_FINISHED };
    if (userId !== job.requester) return { status: "not-requester", reply: CODE_TASK_NOT_REQUESTER };
    if (job.state !== "awaiting") return { status: "running" };
    job.state = "running";
    clearConfirmTimer(job);
    job.pending = runImplementation(job);
    return { status: await job.pending };
  }

  async function revise({ userId, threadId, feedback }) {
    const job = findJob({ threadId });
    if (!job || job.state === "finished") return { status: "finished", reply: CODE_TASK_FINISHED };
    if (userId !== job.requester) return { status: "not-requester", reply: CODE_TASK_NOT_REQUESTER };
    if (job.state !== "awaiting") return { status: "running" };
    job.state = "revising";
    clearConfirmTimer(job);
    job.pending = runRevise(job, feedback);
    return { status: await job.pending };
  }

  async function cancel({ userId, threadId, jobId }) {
    const job = findJob({ jobId, threadId });
    if (!job || job.state === "finished") return { status: "finished", reply: CODE_TASK_FINISHED };
    const admins = settings?.adminIds ?? [];
    if (userId !== job.requester && !admins.includes(userId)) {
      return { status: "not-requester", reply: CODE_TASK_NOT_REQUESTER };
    }
    if (job.state === "awaiting") {
      await finish(job, "canceled", [CODE_TASK_CANCELED]);
      return { status: "canceled", reply: CODE_TASK_CANCELED };
    }
    job.canceled = true;
    job.controller.abort();
    const status = await job.pending;
    if (status === "canceled") return { status, reply: CODE_TASK_CANCELED };
    return { status: "finished", reply: CODE_TASK_FINISHED };
  }

  async function recover({ fetchThread }) {
    // A crash or forced exit mid-push skips the push's own cleanup.
    try {
      const removed = workspace.removeStalePushDirs();
      if (removed.length > 0) log("code task: removed stale push dirs", { count: removed.length });
    } catch (error) {
      log("code task: could not remove stale push dirs", { detail: error?.message });
    }
    let stale;
    try {
      if (await sweepClean(null, "recover")) {
        stale = lock.recoverStale();
      } else {
        // Keep the lock file: the stray processes may come from that job.
        stale = lock.current();
        enterQuarantine(() => lock.recoverStale(), stale?.jobId ?? null);
      }
    } catch (error) {
      log("code task: could not recover lock", { detail: error?.message });
      return;
    }
    if (!stale?.threadId) return;
    try {
      const thread = await fetchThread(stale.threadId);
      await thread.post([CODE_TASK_RESTARTED]);
    } catch (error) {
      log("code task: could not notify stale thread", { threadId: stale.threadId, detail: error?.message });
    }
  }

  function threadState(threadId) {
    const job = findJob({ threadId });
    if (!job) return null;
    if (job.state === "awaiting" || job.state === "finished") return job.state;
    return "running";
  }

  async function shutdown() {
    stopped = true;
    for (const entry of followUps) clearTimer(entry.handle);
    followUps.clear();
    const job = active;
    if (!job || job.finished) return;
    job.canceled = true;
    job.controller.abort();
    await finish(job, "canceled", [CODE_TASK_RESTARTED]);
  }

  return { start, confirm, revise, cancel, recover, threadState, shutdown };
}

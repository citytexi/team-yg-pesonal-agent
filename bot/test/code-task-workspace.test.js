import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createWorkspace,
  botGradleProperties,
} from "../src/code-task-workspace.js";

const TOKEN = "ghp_secrettoken123";
const BRANCH = "bot/20261207-abcd1234";
const childEnv = { PATH: "/usr/bin", HOME: "/home/bot" };

function setup({ files = {}, rawDiff = "" } = {}) {
  const calls = [];
  const written = [];
  const removed = [];
  const made = [];
  const present = new Set(Object.keys(files));
  const execFile = async (bin, args, opts) => {
    calls.push({ bin, args, opts });
    if (args.includes("rev-parse")) return { stdout: "abc123\n", stderr: "" };
    if (args.includes("--raw")) return { stdout: rawDiff, stderr: "" };
    if (args.includes("--stat")) return { stdout: " a | 1 +\n", stderr: "" };
    return { stdout: "", stderr: "" };
  };
  const fs = {
    existsSync: (p) => present.has(p),
    readFileSync: (p) => {
      if (!(p in files)) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return files[p];
    },
    writeFileSync: (p, c) => {
      written.push({ path: p, content: c });
      present.add(p);
    },
    rmSync: (p) => removed.push(p),
    mkdirSync: (p) => made.push(p),
  };
  const ws = createWorkspace({
    cloneDir: "/clone",
    gradleHome: "/ct/gradle-home",
    androidSdk: "/sdk",
    toolchainJdk: "/jdk21",
    repo: "mash-up-kr/TEAMYG-Android",
    env: childEnv,
    execFile,
    fs,
  });
  return { ws, calls, written, removed, made };
}

const gitArgs = (calls) => calls.map((c) => c.args.join(" "));

test("prepare runs git steps in order", async () => {
  const { ws, calls } = setup();
  const res = await ws.prepare();
  assert.equal(res.baseSha, "abc123");
  const lines = gitArgs(calls);
  assert.deepEqual(lines.slice(0, 4), [
    "fetch origin develop",
    "checkout -B bot-work origin/develop",
    "reset --hard origin/develop",
    "clean -fdx -e local.properties -e app/google-services.json",
  ]);
  assert.ok(calls.every((c) => c.bin === "git" && c.opts.cwd === "/clone"));
  assert.equal(lines[4], "rev-parse origin/develop");
});

test("prepare rejects when project settings exist", async () => {
  for (const f of ["/clone/.claude/settings.json", "/clone/.claude/settings.local.json"]) {
    const { ws } = setup({ files: { [f]: "{}" } });
    await assert.rejects(() => ws.prepare(), /project settings present/);
  }
});

test("prepare rewrites init.d, gradle.properties and dummy secrets every time", async () => {
  const { ws, removed, written } = setup();
  await ws.prepare();
  await ws.prepare();
  assert.deepEqual(removed, ["/ct/gradle-home/init.d", "/ct/gradle-home/init.d"]);
  const byPath = (p) => written.filter((w) => w.path === p);
  assert.equal(byPath("/ct/gradle-home/gradle.properties").length, 2);
  assert.equal(byPath("/clone/local.properties").length, 2);
  assert.equal(byPath("/clone/app/google-services.json").length, 2);
  assert.equal(
    byPath("/ct/gradle-home/gradle.properties")[0].content,
    "org.gradle.daemon=false\norg.gradle.java.installations.paths=/jdk21\norg.gradle.java.installations.auto-download=false\n",
  );
  assert.equal(botGradleProperties("/jdk21"), byPath("/ct/gradle-home/gradle.properties")[0].content);
  assert.equal(byPath("/clone/local.properties")[0].content, "KAKAO_NATIVE_APP_KEY=dummy\nsdk.dir=/sdk\n");
  const gs = JSON.parse(byPath("/clone/app/google-services.json")[0].content);
  assert.equal(gs.client[0].client_info.android_client_info.package_name, "com.teamyg.parfait");
});

test("every execFile call gets the child env plus git config isolation only", async () => {
  const { ws, calls } = setup();
  await ws.prepare();
  await ws.changedEntries("base");
  await ws.diffStat("base");
  await ws.discard();
  await ws.commitAndPush({ branch: BRANCH, message: "m", token: TOKEN });
  for (const c of calls) {
    assert.deepEqual(c.opts.env, {
      ...childEnv,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    });
    assert.equal(c.opts.env.CODE_TASK_GITHUB_TOKEN, undefined);
    assert.equal(c.opts.env.DISCORD_TOKEN, undefined);
  }
});

test("readPrTemplate reads from the clone or returns null", () => {
  const a = setup({ files: { "/clone/.github/PULL_REQUEST_TEMPLATE.md": "tpl" } });
  assert.equal(a.ws.readPrTemplate(), "tpl");
  assert.equal(setup().ws.readPrTemplate(), null);
});

test("changedEntries intent-to-adds then reads raw diff", async () => {
  const raw = ":100644 100644 " + "a".repeat(40) + " " + "b".repeat(40) + " M\0app/A.kt\0";
  const { ws, calls } = setup({ rawDiff: raw });
  const entries = await ws.changedEntries("base1");
  assert.deepEqual(gitArgs(calls), ["add -A -N", "diff --raw -z -M --no-abbrev base1"]);
  assert.ok(Array.isArray(entries) && entries.length === 1);
});

test("diffStat diffs against base", async () => {
  const { ws, calls } = setup();
  const out = await ws.diffStat("base1");
  assert.match(out, /a \| 1/);
  assert.ok(gitArgs(calls).some((l) => l.includes("diff") && l.includes("--stat") && l.includes("base1")));
});

test("discard resets and cleans while keeping fake secrets", async () => {
  const { ws, calls } = setup();
  await ws.discard();
  assert.deepEqual(gitArgs(calls), [
    "reset --hard",
    "clean -fdx -e local.properties -e app/google-services.json",
  ]);
});

test("invalid branches or tokens reject before any git call", async () => {
  for (const branch of ["develop", "bot/../develop", "refs/heads/bot/x", "bot/20261207-ABCD1234", "bot/20261207-abcd1234/x", "bot/20261207-abcd1234\n"]) {
    const { ws, calls } = setup();
    await assert.rejects(() => ws.commitAndPush({ branch, message: "m", token: TOKEN }));
    assert.equal(calls.length, 0, branch);
  }
  for (const token of ["", undefined, 5]) {
    const { ws, calls } = setup();
    await assert.rejects(() => ws.commitAndPush({ branch: BRANCH, message: "m", token }));
    assert.equal(calls.length, 0);
  }
});

test("commitAndPush commits with explicit identity, pushes exact refspec, returns head", async () => {
  const { ws, calls } = setup();
  const res = await ws.commitAndPush({ branch: BRANCH, message: "msg", token: TOKEN });
  assert.deepEqual(res, { headSha: "abc123" });
  const lines = gitArgs(calls);
  assert.equal(lines[0], "add -A");
  assert.deepEqual(calls[1].args, [
    "-c", "user.name=teamyg-bot",
    "-c", "user.email=bot@teamyg.invalid",
    "-c", "commit.gpgsign=false",
    "-c", "core.hooksPath=/dev/null",
    "commit", "-m", "msg",
  ]);
  const push = calls.find((c) => c.args.includes("push"));
  const b64 = Buffer.from(`x-access-token:${TOKEN}`).toString("base64");
  assert.deepEqual(push.args, [
    "-c", "credential.helper=",
    "-c", "core.hooksPath=/dev/null",
    "-c", `http.https://github.com/.extraheader=AUTHORIZATION: basic ${b64}`,
    "push",
    "https://github.com/mash-up-kr/TEAMYG-Android.git",
    `HEAD:refs/heads/${BRANCH}`,
  ]);
  assert.equal(calls.at(-1).args.join(" "), "rev-parse HEAD");
  // identity never from env
  for (const c of calls) {
    assert.equal(c.opts.env.GIT_AUTHOR_NAME, undefined);
    assert.equal(c.opts.env.GIT_COMMITTER_EMAIL, undefined);
  }
});

test("no config writes and token appears in exactly one place", async () => {
  const { ws, calls, written } = setup();
  await ws.prepare();
  await ws.commitAndPush({ branch: BRANCH, message: "msg", token: TOKEN });
  const b64 = Buffer.from(`x-access-token:${TOKEN}`).toString("base64");
  const hits = [];
  calls.forEach((c, i) => {
    const s = JSON.stringify(c);
    if (s.includes(TOKEN) || s.includes(b64)) hits.push(i);
    const line = c.args.join(" ");
    assert.ok(!line.includes("credential.helper store"));
    assert.ok(!line.includes("remote set-url"));
  });
  assert.equal(hits.length, 1);
  assert.ok(calls[hits[0]].args.includes("push"));
  assert.ok(written.every((w) => !w.content.includes(TOKEN) && !w.content.includes(b64)));
});

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createWorkspace,
  botGradleProperties,
} from "../src/code-task-workspace.js";

const TOKEN = "ghp_secrettoken123";
const BRANCH = "bot/20261207-abcd1234";
const BASE = "a".repeat(40);
const OK_DIFF = ":100644 100644 " + "a".repeat(40) + " " + "b".repeat(40) + " M\0app/A.kt\0";
const childEnv = { PATH: "/usr/bin", HOME: "/home/bot" };

function setup({ files = {}, rawDiff = OK_DIFF, symlinks = [], pushError = null } = {}) {
  const calls = [];
  const events = [];
  const written = [];
  const removed = [];
  const made = [];
  const present = new Set(Object.keys(files));
  const links = new Set(symlinks);
  const execFile = async (bin, args, opts) => {
    calls.push({ bin, args, opts });
    events.push("git");
    if (pushError && args.includes("push")) throw pushError;
    if (args.includes("rev-parse")) return { stdout: "abc123\n", stderr: "" };
    if (args.includes("--raw")) return { stdout: rawDiff, stderr: "" };
    if (args.includes("--stat")) return { stdout: " a | 1 +\n", stderr: "" };
    return { stdout: "", stderr: "" };
  };
  const fs = {
    existsSync: (p) => present.has(p),
    lstatSync: (p) => {
      const isDir = p === "/clone/app" || p === "/clone/.git";
      if (!present.has(p) && !links.has(p) && !isDir) {
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      }
      return { isSymbolicLink: () => links.has(p), isDirectory: () => isDir };
    },
    readFileSync: (p) => {
      if (!(p in files)) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return files[p];
    },
    writeFileSync: (p, c) => {
      events.push(`write:${p}`);
      written.push({ path: p, content: c });
      present.add(p);
    },
    rmSync: (p) => {
      events.push(`rm:${p}`);
      removed.push(p);
    },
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
  return { ws, calls, written, removed, made, events };
}

// Strips the leading hooks-off prefix every call must carry.
const gitArgs = (calls) =>
  calls.map((c) => {
    assert.deepEqual(c.args.slice(0, 2), ["-c", "core.hooksPath=/dev/null"]);
    return c.args.slice(2).join(" ");
  });

test("prepare runs git steps in order", async () => {
  const { ws, calls } = setup();
  const res = await ws.prepare();
  assert.equal(res.baseSha, "abc123");
  const lines = gitArgs(calls);
  assert.deepEqual(lines.slice(0, 4), [
    "fetch origin +refs/heads/develop:refs/remotes/origin/develop",
    "checkout -B bot-work refs/remotes/origin/develop",
    "reset --hard refs/remotes/origin/develop",
    "clean -ffdx -e local.properties -e app/google-services.json",
  ]);
  assert.ok(calls.every((c) => c.bin === "git" && c.opts.cwd === "/clone"));
  assert.equal(lines[4], "rev-parse refs/remotes/origin/develop");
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
  for (const f of ["init.d", "init.gradle", "init.gradle.kts"]) {
    assert.equal(removed.filter((r) => r === `/ct/gradle-home/${f}`).length, 2, f);
  }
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
  await ws.commitAndPush({ branch: BRANCH, message: "m", token: TOKEN, baseSha: BASE });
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
    "clean -ffdx -e local.properties -e app/google-services.json",
  ]);
});

test("invalid branches or tokens reject before any git call", async () => {
  for (const branch of ["develop", "bot/../develop", "refs/heads/bot/x", "bot/20261207-ABCD1234", "bot/20261207-abcd1234/x", "bot/20261207-abcd1234\n"]) {
    const { ws, calls } = setup();
    await assert.rejects(() => ws.commitAndPush({ branch, message: "m", token: TOKEN, baseSha: BASE }));
    assert.equal(calls.length, 0, branch);
  }
  for (const token of ["", undefined, 5]) {
    const { ws, calls } = setup();
    await assert.rejects(() => ws.commitAndPush({ branch: BRANCH, message: "m", token, baseSha: BASE }));
    assert.equal(calls.length, 0);
  }
});

test("commitAndPush commits with explicit identity, pushes exact refspec, returns head", async () => {
  const { ws, calls } = setup();
  const res = await ws.commitAndPush({ branch: BRANCH, message: "msg", token: TOKEN, baseSha: BASE });
  assert.deepEqual(res, { headSha: "abc123" });
  const lines = gitArgs(calls);
  assert.deepEqual(lines.slice(0, 3), [
    `reset --soft ${BASE}`,
    "add -A",
    `diff --cached --raw -z -M --no-abbrev ${BASE}`,
  ]);
  assert.deepEqual(calls[3].args, [
    "-c", "core.hooksPath=/dev/null",
    "-c", "user.name=teamyg-bot",
    "-c", "user.email=bot@teamyg.invalid",
    "-c", "commit.gpgsign=false",
    "commit", "-m", "msg",
  ]);
  assert.equal(lines[4], "rev-parse HEAD");
  const push = calls.find((c) => c.args.includes("push"));
  const b64 = Buffer.from(`x-access-token:${TOKEN}`).toString("base64");
  assert.deepEqual(push.args, [
    "-c", "core.hooksPath=/dev/null",
    "-c", "credential.helper=",
    "-c", `http.https://github.com/.extraheader=AUTHORIZATION: basic ${b64}`,
    "push",
    "https://github.com/mash-up-kr/TEAMYG-Android.git",
    `HEAD:refs/heads/${BRANCH}`,
  ]);
  // identity never from env
  for (const c of calls) {
    assert.equal(c.opts.env.GIT_AUTHOR_NAME, undefined);
    assert.equal(c.opts.env.GIT_COMMITTER_EMAIL, undefined);
  }
});

test("no config writes and token appears in exactly one place", async () => {
  const { ws, calls, written } = setup();
  await ws.prepare();
  await ws.commitAndPush({ branch: BRANCH, message: "msg", token: TOKEN, baseSha: BASE });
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

test("invalid baseSha rejects before any call", async () => {
  for (const baseSha of [undefined, "", "abc", "A".repeat(40), "a".repeat(41), "HEAD"]) {
    const { ws, calls } = setup();
    await assert.rejects(() => ws.commitAndPush({ branch: BRANCH, message: "m", token: TOKEN, baseSha }));
    assert.equal(calls.length, 0);
  }
});

test("forbidden staged changes reject before commit and push", async () => {
  const raw = ":100644 100644 " + "a".repeat(40) + " " + "b".repeat(40) + " M\0.github/workflows/ci.yml\0";
  const { ws, calls } = setup({ rawDiff: raw });
  await assert.rejects(() => ws.commitAndPush({ branch: BRANCH, message: "m", token: TOKEN, baseSha: BASE }), /forbidden changes/);
  assert.ok(!gitArgs(calls).some((l) => l.includes("commit") || l.includes("push")));
});

test("empty staged diff rejects before commit and push", async () => {
  const { ws, calls } = setup({ rawDiff: "" });
  await assert.rejects(() => ws.commitAndPush({ branch: BRANCH, message: "m", token: TOKEN, baseSha: BASE }), /no changes/);
  assert.ok(!gitArgs(calls).some((l) => l.includes("commit") || l.includes("push")));
});

test("push failure error never contains the token", async () => {
  const b64 = Buffer.from(`x-access-token:${TOKEN}`).toString("base64");
  const header = `AUTHORIZATION: basic ${b64}`;
  const err = Object.assign(new Error(`Command failed: git -c http.x.extraheader=${header} push`), {
    code: 128,
    cmd: `git -c http.x.extraheader=${header} push`,
    stderr: `fatal: bad ${header} and ${TOKEN} and ${b64}`,
  });
  const { ws } = setup({ pushError: err });
  let thrown;
  try {
    await ws.commitAndPush({ branch: BRANCH, message: "m", token: TOKEN, baseSha: BASE });
  } catch (e) {
    thrown = e;
  }
  assert.ok(thrown, "should throw");
  assert.equal(thrown.cause, undefined);
  const dump = [thrown.message, thrown.stack, JSON.stringify(Object.getOwnPropertyNames(thrown).map((k) => String(thrown[k])))].join("\n");
  assert.ok(!dump.includes(TOKEN));
  assert.ok(!dump.includes(b64));
  assert.match(thrown.message, /128/);
});

test("prepare rejects a symlinked app dir before writing", async () => {
  const { ws, written } = setup({ symlinks: ["/clone/app"] });
  await assert.rejects(() => ws.prepare(), /unexpected app path/);
  assert.deepEqual(written.filter((w) => !w.path.startsWith("/clone/.git/")), []);
});

test("prepare removes planted fake files before writing and treats dangling settings symlinks as present", async () => {
  const a = setup();
  await a.ws.prepare();
  assert.ok(a.removed.includes("/clone/local.properties"));
  assert.ok(a.removed.includes("/clone/app/google-services.json"));
  const b = setup({ symlinks: ["/clone/.claude/settings.json"] });
  await assert.rejects(() => b.ws.prepare(), /project settings present/);
});

test("readPrTemplate returns null for a symlink", () => {
  const { ws } = setup({
    files: { "/clone/.github/PULL_REQUEST_TEMPLATE.md": "tpl" },
    symlinks: ["/clone/.github/PULL_REQUEST_TEMPLATE.md"],
  });
  assert.equal(ws.readPrTemplate(), null);
});

const GIT_CONFIG =
  "[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = false\n" +
  "\tlogallrefupdates = true\n\tignorecase = true\n\tprecomposeunicode = true\n" +
  '[remote "origin"]\n\turl = https://github.com/mash-up-kr/TEAMYG-Android.git\n' +
  "\tfetch = +refs/heads/*:refs/remotes/origin/*\n";

test("every public method sanitizes .git before its first git call", async () => {
  const methods = {
    prepare: (ws) => ws.prepare(),
    changedEntries: (ws) => ws.changedEntries("base"),
    diffStat: (ws) => ws.diffStat("base"),
    discard: (ws) => ws.discard(),
    commitAndPush: (ws) => ws.commitAndPush({ branch: BRANCH, message: "m", token: TOKEN, baseSha: BASE }),
  };
  for (const [name, run] of Object.entries(methods)) {
    const { ws, events, written, removed } = setup();
    await run(ws);
    const firstGit = events.indexOf("git");
    const before = events.slice(0, firstGit);
    assert.ok(before.includes("write:/clone/.git/config"), name);
    for (const rel of ["hooks", "info/attributes", "objects/info/alternates", "objects/info/http-alternates", "config.worktree", "commondir"]) {
      assert.ok(before.includes(`rm:/clone/.git/${rel}`), `${name} ${rel}`);
    }
    assert.ok(before.indexOf("rm:/clone/.git/config") < before.indexOf("write:/clone/.git/config"), name);
    assert.equal(written.find((w) => w.path === "/clone/.git/config").content, GIT_CONFIG);
    void removed;
  }
});

test("symlinked .git throws with no git calls", async () => {
  for (const run of [
    (ws) => ws.prepare(),
    (ws) => ws.changedEntries("b"),
    (ws) => ws.diffStat("b"),
    (ws) => ws.discard(),
    (ws) => ws.commitAndPush({ branch: BRANCH, message: "m", token: TOKEN, baseSha: BASE }),
  ]) {
    const { ws, calls } = setup({ symlinks: ["/clone/.git"] });
    await assert.rejects(() => run(ws), /unexpected git dir/);
    assert.equal(calls.length, 0);
  }
});

test("invalid arguments still reject before sanitizing", async () => {
  const { ws, events } = setup();
  await assert.rejects(() => ws.commitAndPush({ branch: "develop", message: "m", token: TOKEN, baseSha: BASE }));
  assert.deepEqual(events, []);
});

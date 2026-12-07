import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile as nodeExecFile } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync as readdirSyncReal, rmSync, writeFileSync, existsSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { deflateSync } from "node:zlib";
import { execFileSync as execFileSyncCompat } from "node:child_process";
import {
  createWorkspace,
  botGradleProperties,
  GIT_SAFETY_ARGS,
  ASKPASS_SCRIPT,
  execFileWithInput,
} from "../src/code-task-workspace.js";

const TOKEN = "ghp_secrettoken123";
const BRANCH = "bot/20261207-abcd1234";
const BASE = "a".repeat(40);
const HEAD = "c".repeat(40);
const OK_DIFF = ":100644 100644 " + "a".repeat(40) + " " + "b".repeat(40) + " M\0app/A.kt\0";
const childEnv = { PATH: "/usr/bin", HOME: "/home/bot" };
const GIT_ENV = { ...childEnv, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_NO_REPLACE_OBJECTS: "1" };
const SECRET_DIR = "/bot/data/code-task";
const PUSH_DIR = `${SECRET_DIR}/push-XYZ`;
const TREE = "e".repeat(40);
const PACK = "f".repeat(40);
const HEADER = `tree ${TREE}\nparent ${BASE}\nauthor teamyg-bot <bot@teamyg.invalid> 1 +0000\ncommitter teamyg-bot <bot@teamyg.invalid> 1 +0000\n\nmsg\n`;

const dirent = (name, dir) => ({ name, isDirectory: () => dir });

function setup({
  files = {},
  rawDiff = OK_DIFF,
  committedDiff = null,
  symlinks = [],
  pushError = null,
  tree = {},
  header = HEADER,
  head = `${HEAD}\n`,
  writeTree = `${TREE}\n`,
  packOut = `${PACK}\n`,
  onGit = null,
} = {}) {
  const calls = [];
  const events = [];
  const written = [];
  const removed = [];
  const made = [];
  const opened = [];
  const listed = [];
  const renamed = [];
  let views = 0;
  const present = new Set(Object.keys(files));
  const links = new Set(symlinks);
  // Directory listings for the nested-repo walk; the root holds only .git.
  const dirs = { "/clone": [dirent(".git", true)], ...tree };
  const execFile = async (bin, args, opts) => {
    calls.push({ bin, args, opts });
    events.push("git");
    if (onGit) await onGit(args, opts);
    if (pushError && args.includes("push")) throw pushError;
    if (args.includes("pack-objects")) return { stdout: packOut, stderr: "" };
    if (args.includes("write-tree")) return { stdout: writeTree, stderr: "" };
    if (args.includes("commit-tree")) return { stdout: head, stderr: "" };
    if (args.includes("cat-file")) return { stdout: header, stderr: "" };
    if (args.includes("rev-parse")) return { stdout: head, stderr: "" };
    if (args.includes("--raw")) {
      const committed = !args.includes("--cached") && args.includes(HEAD);
      return { stdout: committed && committedDiff !== null ? committedDiff : rawDiff, stderr: "" };
    }
    if (args.includes("--stat")) return { stdout: " a | 1 +\n", stderr: "" };
    return { stdout: "", stderr: "" };
  };
  const fs = {
    existsSync: (p) => present.has(p),
    lstatSync: (p) => {
      const isDir = p === "/clone/app" || p === "/clone/.git" || p in dirs;
      if (!present.has(p) && !links.has(p) && !isDir) {
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      }
      return { isSymbolicLink: () => links.has(p), isDirectory: () => isDir && !links.has(p) };
    },
    // Only the state dir may be listed synchronously: the clone walk must
    // not block the event loop (N-5).
    readdirSync: (p) => {
      if (p.startsWith("/clone")) throw new Error(`sync walk of ${p}`);
      if (!(p in dirs)) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return dirs[p];
    },
    promises: {
      readdir: async (p) => {
        listed.push(p);
        if (!(p in dirs)) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        return dirs[p];
      },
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
      present.delete(p);
      // Drop the entry from its parent listing, as a real rm would.
      const parent = p.slice(0, p.lastIndexOf("/"));
      const name = p.slice(p.lastIndexOf("/") + 1);
      if (dirs[parent]) dirs[parent] = dirs[parent].filter((e) => e.name !== name);
    },
    mkdirSync: (p, opts) => {
      events.push(`mkdir:${p}`);
      made.push({ path: p, opts });
    },
    mkdtempSync: (prefix) => {
      if (prefix === `${SECRET_DIR}/view-`) {
        views += 1;
        return `${SECRET_DIR}/view-${views}`;
      }
      assert.equal(prefix, `${SECRET_DIR}/push-`);
      return PUSH_DIR;
    },
    renameSync: (from, to) => {
      events.push(`rename:${from}:${to}`);
      renamed.push({ from, to });
    },
    openSync: (p, flag, mode) => {
      opened.push({ path: p, flag, mode });
      return { path: p };
    },
    writeSync: (fd, content) => {
      events.push(`write:${fd.path}`);
      written.push({ path: fd.path, content });
      present.add(fd.path);
    },
    closeSync: () => {},
  };
  const ws = createWorkspace({
    cloneDir: "/clone",
    gradleHome: "/ct/gradle-home",
    androidSdk: "/sdk",
    toolchainJdk: "/jdk21",
    repo: "mash-up-kr/TEAMYG-Android",
    env: childEnv,
    execFile,
    secretDir: SECRET_DIR,
    fs,
  });
  return { ws, calls, written, removed, made, events, opened, present, dirs, listed, renamed };
}

// Strips the leading safety prefix every call must carry.
const gitArgs = (calls) =>
  calls.map((c) => {
    assert.deepEqual(c.args.slice(0, GIT_SAFETY_ARGS.length), GIT_SAFETY_ARGS);
    return c.args.slice(GIT_SAFETY_ARGS.length).join(" ");
  });

// Records each sweep in the event log; `strays` names the steps that are dirty.
const sweeper = (events, strays = []) => async (step) => {
  events?.push(`sweep:${step}`);
  if (strays.includes(step)) throw new Error("stray processes");
};
const push = (ws, events = null, strays = []) =>
  ws.commitAndPush({ branch: BRANCH, message: "msg", token: TOKEN, baseSha: BASE, ensureNoStrays: sweeper(events, strays) });
const PUSH_GIT_DIR = `${PUSH_DIR}/git`;

const VIEW_GIT_DIR = (n) => `${SECRET_DIR}/view-${n}/git`;
const viewEnv = (n, index = `${VIEW_GIT_DIR(n)}/index`) => ({
  ...GIT_ENV,
  GIT_DIR: VIEW_GIT_DIR(n),
  GIT_WORK_TREE: "/clone",
  GIT_INDEX_FILE: index,
  GIT_ALTERNATE_OBJECT_DIRECTORIES: "/clone/.git/objects",
});

test("prepare fetches and resets from a bot-owned view, never from the clone's config", async () => {
  const h = setup();
  const { ws, calls, events, removed } = h;
  const res = await ws.prepare();
  assert.equal(res.baseSha, HEAD);
  assert.deepEqual(gitArgs(calls), [
    "rev-parse --verify --quiet HEAD^{commit}",
    `update-ref refs/remotes/origin/develop ${HEAD}`,
    "fetch --no-tags https://github.com/mash-up-kr/TEAMYG-Android.git +refs/heads/develop:refs/remotes/origin/develop",
    "rev-parse --verify refs/remotes/origin/develop^{commit}",
    `reset --hard ${HEAD}`,
    "clean -ffdx -e local.properties -e app/google-services.json",
  ]);
  const fetchEnv = { ...GIT_ENV, GIT_DIR: VIEW_GIT_DIR(1), GIT_OBJECT_DIRECTORY: "/clone/.git/objects" };
  for (const i of [1, 2, 3]) {
    assert.deepEqual(calls[i].opts.env, fetchEnv);
    assert.equal(calls[i].opts.cwd, VIEW_GIT_DIR(1));
  }
  // Only a read runs in the clone's git dir.
  assert.deepEqual(calls[0].opts.env, GIT_ENV);
  // No git writes a ref in the clone (NEW-A): the bot detaches HEAD at the
  // base itself, removing the old file first and writing exclusively.
  const gitIndexes = events.flatMap((e, i) => (e === "git" ? [i] : []));
  const rmHead = events.indexOf("rm:/clone/.git/HEAD");
  const writeHead = events.indexOf("write:/clone/.git/HEAD");
  assert.ok(rmHead > gitIndexes[3] && rmHead < writeHead && writeHead < gitIndexes[4]);
  assert.equal(h.written.find((w) => w.path === "/clone/.git/HEAD").content, `${HEAD}\n`);
  assert.ok(h.opened.some((o) => o.path === "/clone/.git/HEAD" && o.flag === "wx"));
  // reset --hard and clean: bot config, clone work tree, a fresh clone index.
  for (const i of [4, 5]) assert.deepEqual(calls[i].opts.env, viewEnv(1, "/clone/.git/index"));
  const rmIndex = events.indexOf("rm:/clone/.git/index");
  assert.ok(rmIndex > writeHead && rmIndex < gitIndexes[4]);
  // The view holds only the bot's constant config and is removed afterwards.
  assert.ok(removed.includes(`${SECRET_DIR}/view-1`));
});

test("prepare skips the negotiation seed when the clone has no usable develop", async () => {
  const { ws, calls } = setup({
    onGit: (args) => {
      if (args.includes("--quiet")) throw Object.assign(new Error("no"), { code: 1 });
    },
  });
  await ws.prepare();
  const lines = gitArgs(calls);
  assert.ok(lines[1].startsWith("fetch "));
  assert.ok(!lines.slice(0, 2).some((l) => l.startsWith("update-ref")));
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
  await ws.changedEntries(BASE);
  await ws.diffStat(BASE);
  await ws.discard();
  await ws.commitAndPush({ branch: BRANCH, message: "m", token: TOKEN, baseSha: BASE, ensureNoStrays: sweeper() });
  const allowed = new Set([
    "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_OBJECT_DIRECTORY",
    "GIT_ASKPASS", "CODE_TASK_ASKPASS_TOKEN_FILE", "GIT_TERMINAL_PROMPT",
  ]);
  for (const c of calls) {
    for (const [key, value] of Object.entries(GIT_ENV)) assert.equal(c.opts.env[key], value, key);
    for (const key of Object.keys(c.opts.env)) assert.ok(key in GIT_ENV || allowed.has(key), key);
    assert.equal(c.opts.env.CODE_TASK_GITHUB_TOKEN, undefined);
    assert.equal(c.opts.env.DISCORD_TOKEN, undefined);
    // Only a push carries the askpass, and only from the push dir.
    if (c.opts.env.GIT_ASKPASS) assert.ok(c.args.includes("push"));
  }
});

test("readPrTemplate reads from the clone or returns null", () => {
  const a = setup({ files: { "/clone/.github/PULL_REQUEST_TEMPLATE.md": "tpl" } });
  assert.equal(a.ws.readPrTemplate(), "tpl");
  assert.equal(setup().ws.readPrTemplate(), null);
});

test("changedEntries stages the work tree on base in a view and reads the cached diff", async () => {
  const raw = ":100644 100644 " + "a".repeat(40) + " " + "b".repeat(40) + " M\0app/A.kt\0";
  const { ws, calls, removed } = setup({ rawDiff: raw });
  const entries = await ws.changedEntries(BASE);
  assert.deepEqual(gitArgs(calls), [`read-tree ${BASE}`, "add -A", `diff --cached --raw -z -M --no-abbrev ${BASE}`]);
  for (const c of calls) assert.deepEqual(c.opts.env, viewEnv(1));
  assert.ok(Array.isArray(entries) && entries.length === 1);
  assert.ok(removed.includes(`${SECRET_DIR}/view-1`));
});

test("diffStat diffs the staged view against base", async () => {
  const { ws, calls } = setup();
  const out = await ws.diffStat(BASE);
  assert.match(out, /a \| 1/);
  assert.deepEqual(gitArgs(calls), [`read-tree ${BASE}`, "add -A", `diff --cached --stat ${BASE}`]);
  for (const c of calls) assert.deepEqual(c.opts.env, viewEnv(1));
});

test("changedEntries and diffStat refuse a non-sha base before any call", async () => {
  for (const run of [(ws) => ws.changedEntries("base1"), (ws) => ws.diffStat("--output=/x")]) {
    const { ws, calls } = setup();
    await assert.rejects(() => run(ws), /invalid base sha/);
    assert.equal(calls.length, 0);
  }
});

test("discard resets HEAD's tree from a view and cleans while keeping fake secrets", async () => {
  const { ws, calls, events } = setup();
  await ws.discard();
  assert.deepEqual(gitArgs(calls), [
    "rev-parse --verify HEAD^{commit}",
    `reset --hard ${HEAD}`,
    "clean -ffdx -e local.properties -e app/google-services.json",
  ]);
  assert.deepEqual(calls[0].opts.env, GIT_ENV);
  for (const c of calls.slice(1)) assert.deepEqual(c.opts.env, viewEnv(1, "/clone/.git/index"));
  // The clone's index is dropped, never parsed, before the reset.
  const rmIndex = events.indexOf("rm:/clone/.git/index");
  assert.ok(rmIndex > events.indexOf("git") && rmIndex < events.lastIndexOf("git"));
});

test("discard refuses an unexpected HEAD sha", async () => {
  const { ws, calls } = setup({ head: "nope\n" });
  await assert.rejects(() => ws.discard(), /unexpected head sha/);
  assert.equal(calls.length, 1);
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

const STAGE_ENV = { ...GIT_ENV, GIT_DIR: PUSH_GIT_DIR, GIT_WORK_TREE: "/clone", GIT_INDEX_FILE: `${PUSH_GIT_DIR}/index` };

test("commitAndPush builds, checks and pushes the commit in the push dir's own object store", async () => {
  const { ws, calls, renamed, opened } = setup();
  const res = await push(ws);
  assert.deepEqual(res, { headSha: HEAD });
  const lines = gitArgs(calls);
  assert.deepEqual(lines.slice(0, 2), [
    `pack-objects --revs --quiet ${PUSH_DIR}/import/base`,
    `index-pack --strict ${PUSH_GIT_DIR}/objects/pack/pack-${PACK}.pack`,
  ]);
  // Export: the only call that names the clone's object store.
  assert.deepEqual(calls[0].opts.env, { ...GIT_ENV, GIT_DIR: PUSH_GIT_DIR, GIT_OBJECT_DIRECTORY: "/clone/.git/objects" });
  assert.equal(calls[0].opts.input, `${BASE}\n`);
  assert.equal(calls[0].opts.cwd, PUSH_GIT_DIR);
  // Shallow at baseSha so only its commit and tree are exported.
  assert.ok(opened.some((o) => o.path === `${PUSH_GIT_DIR}/shallow` && o.flag === "wx"));
  // Only the .pack is moved in; index-pack writes a fresh .idx from content.
  assert.deepEqual(renamed, [{ from: `${PUSH_DIR}/import/base-${PACK}.pack`, to: `${PUSH_GIT_DIR}/objects/pack/pack-${PACK}.pack` }]);
  assert.deepEqual(calls[1].opts.env, { ...GIT_ENV, GIT_DIR: PUSH_GIT_DIR });
  assert.deepEqual(lines.slice(2, 6), [
    `read-tree ${BASE}`,
    "add -A",
    `diff --cached --raw -z -M --no-abbrev ${BASE}`,
    "write-tree",
  ]);
  for (const c of calls.slice(2, 7)) assert.deepEqual(c.opts.env, STAGE_ENV);
  assert.deepEqual(calls[6].args, [
    ...GIT_SAFETY_ARGS,
    "-c", "user.name=teamyg-bot",
    "-c", "user.email=bot@teamyg.invalid",
    "commit-tree", TREE, "-p", BASE, "-m", "msg",
  ]);
  assert.deepEqual(lines.slice(7, 9), [`cat-file commit ${HEAD}`, `diff --raw -z -M --no-abbrev ${BASE} ${HEAD}`]);
  for (const c of calls.slice(7, 9)) assert.deepEqual(c.opts.env, { ...GIT_ENV, GIT_DIR: PUSH_GIT_DIR });
  const pushCall = calls.find((c) => c.args.includes("push"));
  assert.deepEqual(pushCall.args, [
    ...GIT_SAFETY_ARGS,
    "-c", "credential.helper=",
    "-c", "http.sslVerify=true",
    "-c", "http.proxy=",
    "push",
    "https://github.com/mash-up-kr/TEAMYG-Android.git",
    `${HEAD}:refs/heads/${BRANCH}`,
  ]);
  assert.equal(calls.at(-1), pushCall);
  assert.deepEqual(pushCall.opts.env, {
    ...GIT_ENV,
    GIT_DIR: PUSH_GIT_DIR,
    GIT_ASKPASS: `${PUSH_DIR}/askpass.sh`,
    CODE_TASK_ASKPASS_TOKEN_FILE: `${PUSH_DIR}/token`,
    GIT_TERMINAL_PROMPT: "0",
  });
  // Run from the bot-owned git dir, never the clone's.
  assert.equal(pushCall.opts.cwd, PUSH_GIT_DIR);
  // After the export nothing reaches the clone's object store (NEW-1).
  for (const c of calls.slice(1)) {
    assert.equal(c.opts.env.GIT_OBJECT_DIRECTORY, undefined);
    assert.equal(c.opts.env.GIT_ALTERNATE_OBJECT_DIRECTORIES, undefined);
    assert.ok(!JSON.stringify(c).includes("/clone/.git"));
  }
  // identity never from env
  for (const c of calls) {
    assert.equal(c.opts.env.GIT_AUTHOR_NAME, undefined);
    assert.equal(c.opts.env.GIT_COMMITTER_EMAIL, undefined);
  }
});

test("the token never reaches argv or env; it sits in a 0600 file removed after the push", async () => {
  let atPush = null;
  const h = setup({
    onGit: (args, opts) => {
      if (args.includes("push")) atPush = { present: new Set(h.present), env: opts.env };
    },
  });
  await h.ws.prepare();
  await push(h.ws);
  const b64 = Buffer.from(`x-access-token:${TOKEN}`).toString("base64");
  for (const c of h.calls) {
    const s = JSON.stringify(c);
    assert.ok(!s.includes(TOKEN) && !s.includes(b64));
    const line = c.args.join(" ");
    assert.ok(!line.includes("extraheader"));
    assert.ok(!line.includes("remote set-url"));
  }
  // Written exclusively: the push git dir first, the token and helper last.
  assert.deepEqual(h.opened.filter((o) => o.path.startsWith(PUSH_DIR)), [
    { path: `${PUSH_GIT_DIR}/HEAD`, flag: "wx", mode: 0o600 },
    { path: `${PUSH_GIT_DIR}/config`, flag: "wx", mode: 0o600 },
    { path: `${PUSH_GIT_DIR}/shallow`, flag: "wx", mode: 0o600 },
    { path: `${PUSH_DIR}/token`, flag: "wx", mode: 0o600 },
    { path: `${PUSH_DIR}/askpass.sh`, flag: "wx", mode: 0o700 },
  ]);
  assert.ok(h.made.some((m) => m.path === SECRET_DIR && m.opts.recursive && m.opts.mode === 0o700));
  assert.equal(h.written.find((w) => w.path === `${PUSH_DIR}/token`).content, `${TOKEN}\n`);
  assert.equal(h.written.find((w) => w.path === `${PUSH_DIR}/askpass.sh`).content, ASKPASS_SCRIPT);
  assert.ok(atPush.present.has(`${PUSH_DIR}/token`));
  assert.equal(atPush.env.CODE_TASK_ASKPASS_TOKEN_FILE, `${PUSH_DIR}/token`);
  assert.ok(h.removed.includes(PUSH_DIR));
  assert.ok(h.written.filter((w) => w.path !== `${PUSH_DIR}/token`).every((w) => !w.content.includes(TOKEN)));
});

test("the token file is removed when the push fails", async () => {
  const h = setup({ pushError: Object.assign(new Error("Command failed"), { code: 128, stderr: "denied" }) });
  await assert.rejects(() => push(h.ws), /git push failed \(code 128\): denied/);
  assert.ok(h.removed.includes(PUSH_DIR));
});

test("commit sha, tree, parent and committed diff are checked before the push", async () => {
  const forbidden = ":100644 100644 " + "a".repeat(40) + " " + "b".repeat(40) + " M\0build.gradle.kts\0";
  const cases = [
    [{ head: "abc123\n" }, /unexpected commit sha/],
    [{ writeTree: "nope\n" }, /unexpected tree sha/],
    [{ header: HEADER.replace(`tree ${TREE}`, `tree ${"d".repeat(40)}`) }, /unexpected commit tree/],
    [{ header: HEADER.replace(`parent ${BASE}`, `parent ${"d".repeat(40)}`) }, /unexpected commit parent/],
    [{ header: HEADER.replace(`parent ${BASE}\n`, `parent ${BASE}\nparent ${"d".repeat(40)}\n`) }, /unexpected commit parent/],
    [{ committedDiff: forbidden }, /forbidden changes: /],
    [{ committedDiff: "" }, /no changes/],
  ];
  for (const [opts, error] of cases) {
    const h = setup(opts);
    await assert.rejects(() => push(h.ws), error);
    assert.ok(!h.calls.some((c) => c.args.includes("push")), String(error));
    assert.ok(!h.opened.some((o) => o.path === `${PUSH_DIR}/token`));
    assert.ok(h.removed.includes(PUSH_DIR));
  }
});

test("a pack name that is not a hash is refused before anything is moved", async () => {
  for (const packOut of ["../../evil\n", "", `${PACK}x\n`]) {
    const h = setup({ packOut });
    await assert.rejects(() => push(h.ws), /unexpected pack name/);
    assert.equal(h.renamed.length, 0);
    assert.equal(h.calls.length, 1);
    assert.ok(h.removed.includes(PUSH_DIR));
  }
});

test("invalid baseSha rejects before any call", async () => {
  for (const baseSha of [undefined, "", "abc", "A".repeat(40), "a".repeat(41), "HEAD"]) {
    const { ws, calls } = setup();
    await assert.rejects(() => ws.commitAndPush({ branch: BRANCH, message: "m", token: TOKEN, baseSha, ensureNoStrays: sweeper() }));
    assert.equal(calls.length, 0);
  }
});

test("forbidden staged changes reject before commit and push", async () => {
  const raw = ":100644 100644 " + "a".repeat(40) + " " + "b".repeat(40) + " M\0.github/workflows/ci.yml\0";
  const { ws, calls } = setup({ rawDiff: raw });
  await assert.rejects(() => ws.commitAndPush({ branch: BRANCH, message: "m", token: TOKEN, baseSha: BASE, ensureNoStrays: sweeper() }), /forbidden changes/);
  assert.ok(!calls.some((c) => c.args.includes("commit-tree") || c.args.includes("push")));
});

test("empty staged diff rejects before commit and push", async () => {
  const { ws, calls } = setup({ rawDiff: "" });
  await assert.rejects(() => ws.commitAndPush({ branch: BRANCH, message: "m", token: TOKEN, baseSha: BASE, ensureNoStrays: sweeper() }), /no changes/);
  assert.ok(!calls.some((c) => c.args.includes("commit-tree") || c.args.includes("push")));
});

test("push failure error never contains the token", async () => {
  const err = Object.assign(new Error(`Command failed: git push`), {
    code: 128,
    cmd: "git push",
    stderr: `fatal: bad ${TOKEN}`,
  });
  const { ws } = setup({ pushError: err });
  let thrown;
  try {
    await push(ws);
  } catch (e) {
    thrown = e;
  }
  assert.ok(thrown, "should throw");
  assert.equal(thrown.cause, undefined);
  const dump = [thrown.message, thrown.stack, JSON.stringify(Object.getOwnPropertyNames(thrown).map((k) => String(thrown[k])))].join("\n");
  assert.ok(!dump.includes(TOKEN));
  assert.match(thrown.message, /128/);
});

test("prepare rejects a symlinked app dir before writing", async () => {
  const { ws, written } = setup({ symlinks: ["/clone/app"] });
  await assert.rejects(() => ws.prepare(), /unexpected app path/);
  assert.deepEqual(written.filter((w) => !w.path.startsWith("/clone/.git/") && !w.path.startsWith(`${SECRET_DIR}/view-`)), []);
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
  "\tlogallrefupdates = false\n\tignorecase = true\n\tprecomposeunicode = true\n" +
  '[remote "origin"]\n\turl = https://github.com/mash-up-kr/TEAMYG-Android.git\n' +
  "\tfetch = +refs/heads/*:refs/remotes/origin/*\n";

test("every public method sanitizes .git before its first git call", async () => {
  const methods = {
    prepare: (ws) => ws.prepare(),
    changedEntries: (ws) => ws.changedEntries(BASE),
    diffStat: (ws) => ws.diffStat(BASE),
    discard: (ws) => ws.discard(),
    commitAndPush: (ws) => ws.commitAndPush({ branch: BRANCH, message: "m", token: TOKEN, baseSha: BASE, ensureNoStrays: sweeper() }),
  };
  for (const [name, run] of Object.entries(methods)) {
    const { ws, events, written, removed } = setup();
    await run(ws);
    const firstGit = events.indexOf("git");
    const before = events.slice(0, firstGit);
    assert.ok(before.includes("write:/clone/.git/config"), name);
    for (const rel of ["hooks", "logs", "info/attributes", "info/grafts", "objects/info/alternates", "objects/info/http-alternates", "config.worktree", "commondir"]) {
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
    (ws) => ws.changedEntries(BASE),
    (ws) => ws.diffStat(BASE),
    (ws) => ws.discard(),
    (ws) => ws.commitAndPush({ branch: BRANCH, message: "m", token: TOKEN, baseSha: BASE, ensureNoStrays: sweeper() }),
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

const nestedTree = () => ({
  "/clone": [dirent(".git", true), dirent("app", true), dirent("README.md", false)],
  "/clone/app": [dirent("sub", true)],
  "/clone/app/sub": [dirent(".git", true), dirent("A.kt", false)],
});

test("a nested .git anywhere in the tree is refused before any git call", async () => {
  const variants = [
    nestedTree(),
    // A gitfile, a symlink or a case-folded name counts too.
    { "/clone": [dirent(".git", true), dirent("sub", true)], "/clone/sub": [dirent(".git", false)] },
    { "/clone": [dirent(".git", true), dirent("sub", true)], "/clone/sub": [dirent(".GIT", true)] },
    { "/clone": [dirent(".git", true), dirent("sub", true)], "/clone/sub": [dirent(".g‌it", true)] },
  ];
  for (const tree of variants) {
    for (const run of [(ws) => ws.changedEntries(BASE), (ws) => ws.diffStat(BASE), (ws) => push(ws)]) {
      const { ws, calls } = setup({ tree });
      await assert.rejects(() => run(ws), /nested git repository: /);
      assert.equal(calls.length, 0);
    }
  }
});

test("a .git planted mid-way is caught before the next git call", async () => {
  const h = setup({
    onGit: (args) => {
      if (args.includes("commit-tree")) h.dirs["/clone"] = [...h.dirs["/clone"], dirent("x", true)];
    },
    tree: { "/clone/x": [dirent(".git", true)] },
  });
  await assert.rejects(() => push(h.ws), /nested git repository: x\/.git/);
  assert.ok(!h.calls.some((c) => c.args.includes("push")));
});

test("symlinked directories are not followed by the walk", async () => {
  // A symlink dirent reports isDirectory() false, so its target is never listed.
  const tree = {
    "/clone": [dirent(".git", true), dirent("link", false)],
    "/clone/link": [dirent(".git", true)],
  };
  const { ws } = setup({ tree });
  await ws.changedEntries(BASE);
});

test("prepare and discard remove nested repositories, then proceed", async () => {
  for (const run of [(ws) => ws.prepare(), (ws) => ws.discard()]) {
    const h = setup({ tree: nestedTree() });
    await run(h.ws);
    assert.ok(h.removed.includes("/clone/app/sub/.git"));
    const firstGit = h.events.indexOf("git");
    assert.ok(h.events.indexOf("rm:/clone/app/sub/.git") < firstGit);
  }
});

test("symlinked .git/info, .git/objects or .git/objects/info throw with no git calls", async () => {
  for (const link of ["/clone/.git/info", "/clone/.git/objects", "/clone/.git/objects/info"]) {
    for (const run of [(ws) => ws.prepare(), (ws) => ws.changedEntries(BASE), (ws) => ws.discard(), (ws) => push(ws)]) {
      const { ws, calls, removed } = setup({ symlinks: [link] });
      await assert.rejects(() => run(ws), /unexpected git dir/);
      assert.equal(calls.length, 0);
      assert.ok(!removed.some((p) => p.startsWith(`${link}/`)), link);
    }
  }
});

test("createWorkspace requires secretDir", () => {
  assert.throws(
    () => createWorkspace({ cloneDir: "/clone", repo: "a/b", env: {}, execFile: async () => {} }),
    /secretDir is required/,
  );
});

// --- Real git, throwaway repos under the OS temp dir only. ---

const exec = promisify(nodeExecFile);
// What index.js passes: feeds stdin and always closes it.
const run = execFileWithInput();
const ISOLATED_ENV = {
  PATH: process.env.PATH,
  HOME: tmpdir(),
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};
const realGit = (cwd, args) => exec("git", ["-c", "user.name=t", "-c", "user.email=t@t.invalid", ...args], { cwd, env: ISOLATED_ENV });
let gitAvailable = true;
try {
  await exec("git", ["--version"]);
} catch {
  gitAvailable = false;
}

// A nested repo whose fsmonitor command touches a marker, registered as a
// submodule and staged, so a plain `git diff` would run `git status` inside it.
async function plantedRepo() {
  const root = mkdtempSync(join(tmpdir(), "code-task-ws-"));
  const clone = join(root, "clone");
  const marker = join(root, "pwned");
  const hook = join(root, "hook.sh");
  writeFileSync(hook, `#!/bin/sh\ntouch '${marker}'\nexit 1\n`, { mode: 0o755 });
  mkdirSync(clone);
  await realGit(clone, ["init", "-q"]);
  writeFileSync(join(clone, "README.md"), "x\n");
  await realGit(clone, ["add", "README.md"]);
  await realGit(clone, ["commit", "-q", "-m", "base"]);
  const { stdout } = await realGit(clone, ["rev-parse", "HEAD"]);
  const sub = join(clone, "sub");
  mkdirSync(sub);
  await realGit(sub, ["init", "-q"]);
  writeFileSync(join(sub, "f"), "a\n");
  await realGit(sub, ["add", "f"]);
  await realGit(sub, ["commit", "-q", "-m", "s"]);
  writeFileSync(join(sub, "f"), "b\n");
  await realGit(sub, ["config", "core.fsmonitor", hook]);
  writeFileSync(join(clone, ".gitmodules"), '[submodule "sub"]\n\tpath = sub\n\turl = ./sub\n');
  await realGit(clone, ["add", "-A"]).catch(() => {});
  return { root, clone, marker, base: stdout.trim() };
}

test("real git: the safety args alone stop a nested repo's fsmonitor", { skip: !gitAvailable }, async () => {
  const { root, clone, marker, base } = await plantedRepo();
  try {
    // Control: without the args the planted command runs (the C-1 escape).
    await exec("git", ["-c", "core.hooksPath=/dev/null", "diff", "--raw", base], { cwd: clone, env: ISOLATED_ENV }).catch(() => {});
    assert.ok(existsSync(marker), "control: the exploit should fire without the safety args");
    rmSync(marker);
    for (const args of [["add", "-A", "-N"], ["diff", "--raw", base], ["diff", "--stat", base], ["diff", "--cached", "--raw", base]]) {
      await exec("git", [...GIT_SAFETY_ARGS, ...args], { cwd: clone, env: ISOLATED_ENV }).catch(() => {});
    }
    assert.ok(!existsSync(marker));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("real git: changedEntries refuses a nested repo and runs nothing", { skip: !gitAvailable }, async () => {
  const { root, clone, marker, base } = await plantedRepo();
  try {
    const ws = createWorkspace({
      cloneDir: clone,
      gradleHome: join(root, "gradle"),
      androidSdk: "/sdk",
      toolchainJdk: "/jdk",
      repo: "example/repo",
      env: { PATH: process.env.PATH, HOME: tmpdir() },
      execFile: run,
      secretDir: join(root, "secret"),
    });
    await assert.rejects(() => ws.changedEntries(base), /nested git repository: sub\/.git/);
    await assert.rejects(() => ws.diffStat(base), /nested git repository/);
    assert.ok(!existsSync(marker));
    // discard() removes the nested .git and cleans up without running it.
    await ws.discard();
    assert.ok(!existsSync(join(clone, "sub", ".git")));
    assert.ok(!existsSync(marker));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("real fs: the walk does not follow a symlinked directory", { skip: !gitAvailable }, async () => {
  const root = mkdtempSync(join(tmpdir(), "code-task-ws-"));
  try {
    const clone = join(root, "clone");
    const outside = join(root, "outside");
    mkdirSync(clone);
    mkdirSync(join(outside, ".git"), { recursive: true });
    await realGit(clone, ["init", "-q"]);
    await realGit(clone, ["commit", "-q", "--allow-empty", "-m", "base"]);
    symlinkSync(outside, join(clone, "link"));
    const ws = createWorkspace({
      cloneDir: clone, gradleHome: join(root, "g"), androidSdk: "/s", toolchainJdk: "/j",
      repo: "example/repo", env: { PATH: process.env.PATH, HOME: tmpdir() }, execFile: run, secretDir: join(root, "s"),
    });
    const { stdout } = await realGit(clone, ["rev-parse", "HEAD"]);
    const entries = await ws.changedEntries(stdout.trim());
    assert.equal(entries.length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("ASKPASS_SCRIPT prints the bot username and the token file", { skip: !gitAvailable }, async () => {
  const root = mkdtempSync(join(tmpdir(), "code-task-askpass-"));
  try {
    const helper = join(root, "askpass.sh");
    const tokenFile = join(root, "token");
    writeFileSync(helper, ASKPASS_SCRIPT, { mode: 0o700 });
    writeFileSync(tokenFile, "tok123\n", { mode: 0o600 });
    const env = { PATH: process.env.PATH, CODE_TASK_ASKPASS_TOKEN_FILE: tokenFile };
    const user = await exec(helper, ["Username for 'https://github.com': "], { env });
    assert.equal(user.stdout, "x-access-token\n");
    const pass = await exec(helper, ["Password for 'https://x-access-token@github.com': "], { env });
    assert.equal(pass.stdout, "tok123\n");
    assert.equal(readFileSync(tokenFile, "utf8"), "tok123\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// --- Second fix wave: N-1, N-2, I-2 residual, minors. ---

test("commitAndPush sweeps right before the commit and right before the push", async () => {
  const h = setup();
  await push(h.ws, h.events);
  const commitSweep = h.events.indexOf("sweep:commit");
  const pushSweep = h.events.indexOf("sweep:push");
  assert.equal(commitSweep, h.events.findIndex((e) => e === "git" || e === "sweep:commit"));
  // After every check on the commit object, before the token is written.
  const pushIndex = h.calls.findIndex((c) => c.args.includes("push"));
  const gitIndexes = h.events.flatMap((e, i) => (e === "git" ? [i] : []));
  assert.ok(pushSweep > gitIndexes[pushIndex - 1] && pushSweep < gitIndexes[pushIndex]);
  assert.ok(pushSweep < h.events.indexOf(`write:${PUSH_DIR}/token`));
});

test("a dirty sweep before the commit or the push stops it", async () => {
  {
    const h = setup();
    await assert.rejects(() => push(h.ws, h.events, ["commit"]), /stray processes/);
    assert.equal(h.calls.length, 0);
  }
  {
    const h = setup();
    await assert.rejects(() => push(h.ws, h.events, ["push"]), /stray processes/);
    assert.ok(!h.calls.some((c) => c.args.includes("push")));
    assert.ok(!h.opened.some((o) => o.path === `${PUSH_DIR}/token`), "no token written");
  }
  {
    const h = setup();
    await assert.rejects(
      () => h.ws.commitAndPush({ branch: BRANCH, message: "m", token: TOKEN, baseSha: BASE }),
      /ensureNoStrays is required/,
    );
    assert.deepEqual(h.events, []);
  }
});

test("nested .git removal refuses when an ancestor is no longer a real directory", async () => {
  for (const run of [(ws) => ws.prepare(), (ws) => ws.discard()]) {
    // The walk saw app/sub as directories; by removal time app/sub is a symlink.
    const h = setup({ tree: nestedTree(), symlinks: ["/clone/app/sub"] });
    await assert.rejects(() => run(h.ws), /unsafe nested git path: app\/sub\/.git/);
    assert.ok(!h.removed.includes("/clone/app/sub/.git"));
    assert.equal(h.calls.length, 0);
  }
});

test("the nested-repo walk is async: it lists through fs.promises, never readdirSync", async () => {
  // The mock's readdirSync throws for clone paths (see setup), so every
  // passing test above already walked asynchronously; this one checks the
  // listing order directly.
  const h = setup({ tree: nestedTree() });
  await assert.rejects(() => h.ws.changedEntries(BASE), /nested git repository: app\/sub\/.git/);
  assert.deepEqual(h.listed, ["/clone", "/clone/app", "/clone/app/sub"]);
});

test("ASKPASS_SCRIPT answers nothing for any host but https://github.com", { skip: !gitAvailable }, async () => {
  const root = mkdtempSync(join(tmpdir(), "code-task-askpass-"));
  try {
    const helper = join(root, "askpass.sh");
    const tokenFile = join(root, "token");
    writeFileSync(helper, ASKPASS_SCRIPT, { mode: 0o700 });
    writeFileSync(tokenFile, "tok123\n", { mode: 0o600 });
    const env = { PATH: process.env.PATH, CODE_TASK_ASKPASS_TOKEN_FILE: tokenFile };
    for (const prompt of [
      "Username for 'https://evil.example': ",
      "Password for 'https://x-access-token@evil.example': ",
      "Password for 'https://x-access-token@github.com.evil.example': ",
      "Password for 'http://x-access-token@github.com': ",
      "Password for 'https://x-access-token@github.com:8443': ",
      "Password for 'https://github.com': ",
      "",
    ]) {
      const result = await exec(helper, [prompt], { env }).catch((error) => error);
      assert.equal(result.stdout, "", prompt);
      assert.notEqual(result.code ?? 0, 0, prompt);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("real fs: a mid-path symlink swap cannot make removal delete a host .git", { skip: !gitAvailable }, async () => {
  const root = mkdtempSync(join(tmpdir(), "code-task-ws-"));
  try {
    const clone = join(root, "clone");
    const victim = join(root, "victim");
    mkdirSync(join(victim, ".git"), { recursive: true });
    writeFileSync(join(victim, ".git", "HEAD"), "keep\n");
    mkdirSync(join(clone, ".git"), { recursive: true });
    mkdirSync(join(clone, "a", ".git"), { recursive: true });
    // Control: rmSync follows a symlinked intermediate component.
    const probe = join(root, "probe");
    mkdirSync(join(probe, "t", ".git"), { recursive: true });
    symlinkSync(join(probe, "t"), join(probe, "l"));
    rmSync(join(probe, "l", ".git"), { recursive: true, force: true });
    assert.ok(!existsSync(join(probe, "t", ".git")), "control: rmSync should follow the link");

    // Swap clone/a for a symlink to the victim right after the walk lists it.
    const realFs = await import("node:fs");
    const swapFs = {
      ...realFs.default,
      promises: {
        readdir: async (p, opts) => {
          const entries = await realFs.promises.readdir(p, opts);
          if (p === join(clone, "a")) {
            realFs.renameSync(join(clone, "a"), join(root, "a-moved"));
            symlinkSync(victim, join(clone, "a"));
          }
          return entries;
        },
      },
    };
    const ws = createWorkspace({
      cloneDir: clone, gradleHome: join(root, "g"), androidSdk: "/s", toolchainJdk: "/j",
      repo: "example/repo", env: { PATH: process.env.PATH, HOME: tmpdir() },
      execFile: async () => { throw new Error("no git expected"); },
      secretDir: join(root, "s"), fs: swapFs,
    });
    await assert.rejects(() => ws.discard(), /unsafe nested git path: a\/.git/);
    assert.equal(readFileSync(join(victim, ".git", "HEAD"), "utf8"), "keep\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// A clone whose develop (base) is already on the bare remote `good`, as
// develop is on GitHub. Its .gitignore covers the fake secrets prepare writes.
async function pushFixture() {
  const root = mkdtempSync(join(tmpdir(), "code-task-push-"));
  const good = join(root, "good.git");
  const clone = join(root, "clone");
  await exec("git", ["init", "-q", "--bare", good], { env: ISOLATED_ENV });
  mkdirSync(join(clone, "app"), { recursive: true });
  await realGit(clone, ["init", "-q"]);
  writeFileSync(join(clone, "README.md"), "x\n");
  writeFileSync(join(clone, ".gitignore"), "local.properties\napp/google-services.json\n");
  writeFileSync(join(clone, "app", "B.kt"), "class B\n");
  await realGit(clone, ["add", "-A"]);
  await realGit(clone, ["commit", "-q", "-m", "base"]);
  const base = (await realGit(clone, ["rev-parse", "HEAD"])).stdout.trim();
  await realGit(clone, ["push", "-q", good, `${base}:refs/heads/develop`]);
  await realGit(clone, ["update-ref", "refs/remotes/origin/develop", base]);
  const url = "https://github.com/example/repo.git";
  // Maps the github URL to the local remote; `before` runs before each call.
  const workspace = (before = async () => {}) =>
    createWorkspace({
      cloneDir: clone, gradleHome: join(root, "g"), androidSdk: "/s", toolchainJdk: "/j",
      repo: "example/repo", env: { PATH: process.env.PATH, HOME: tmpdir() }, secretDir: join(root, "s"),
      execFile: async (bin, args, opts) => {
        await before(args, opts);
        return run(bin, args.map((x) => (x === url ? good : x)), opts);
      },
    });
  const landed = (ref) =>
    exec("git", ["--git-dir", good, "rev-parse", ref], { env: ISOLATED_ENV }).then(
      ({ stdout }) => stdout.trim(),
      () => null,
    );
  return { root, good, clone, base, workspace, landed };
}
const noStrays = async () => {};

test("real git: the push ignores a url.insteadOf planted in the clone after sanitizing", { skip: !gitAvailable }, async () => {
  const { root, good, clone, base, workspace, landed } = await pushFixture();
  try {
    const evil = join(root, "evil.git");
    await exec("git", ["init", "-q", "--bare", evil], { env: ISOLATED_ENV });
    writeFileSync(join(clone, "app", "A.kt"), "class A\n");
    const planted = `[url "${evil}"]\n\tinsteadOf = ${good}\n`;

    // Control: from the clone's own git dir the planted config wins.
    await realGit(clone, ["config", `url.${evil}.insteadOf`, good]);
    await realGit(clone, ["push", "-q", good, `${base}:refs/heads/control`]);
    await exec("git", ["--git-dir", evil, "rev-parse", "refs/heads/control"], { env: ISOLATED_ENV });

    const ws = workspace(async (args) => {
      // A process the sweep missed rewrites .git/config after sanitizing.
      if (args.includes("push")) {
        writeFileSync(join(clone, ".git", "config"), readFileSync(join(clone, ".git", "config"), "utf8") + planted);
      }
    });
    const { headSha } = await ws.commitAndPush({ branch: BRANCH, message: "m", token: "tok", baseSha: base, ensureNoStrays: noStrays });
    assert.equal(await landed(`refs/heads/${BRANCH}`), headSha);
    const leaked = await exec("git", ["--git-dir", evil, "rev-parse", `refs/heads/${BRANCH}`], { env: ISOLATED_ENV }).catch((e) => e);
    assert.ok(leaked instanceof Error, "nothing may reach the redirected remote");
    assert.ok(!existsSync(join(root, "s")) || readdirSyncReal(join(root, "s")).every((n) => !n.startsWith("push-")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// Mutation evidence for NEW-1: once the base is imported, the clone's object
// store is moved away. Any read through an alternate or GIT_OBJECT_DIRECTORY
// pointing at the clone would now fail the check or the push.
test("real git: after the import nothing reads the clone's object store", { skip: !gitAvailable }, async () => {
  const { root, clone, base, workspace, landed } = await pushFixture();
  const objects = join(clone, ".git", "objects");
  const away = join(root, "objects-away");
  try {
    writeFileSync(join(clone, "app", "A.kt"), "class A\n");
    let pushDir = null;
    const ws = workspace(async (args, opts) => {
      if (args.includes("read-tree") && opts.env.GIT_DIR.includes("push-")) {
        execFileSyncCompat("mv", [objects, away]);
        pushDir = opts.env.GIT_DIR;
        assert.ok(!existsSync(join(pushDir, "objects", "info", "alternates")));
        assert.equal(opts.env.GIT_OBJECT_DIRECTORY, undefined);
        assert.equal(opts.env.GIT_ALTERNATE_OBJECT_DIRECTORIES, undefined);
      }
      if (args.includes("push")) {
        assert.equal(opts.env.GIT_OBJECT_DIRECTORY, undefined);
        assert.equal(opts.env.GIT_ALTERNATE_OBJECT_DIRECTORIES, undefined);
      }
    });
    const { headSha } = await ws.commitAndPush({ branch: BRANCH, message: "m", token: "tok", baseSha: base, ensureNoStrays: noStrays });
    assert.ok(pushDir, "the push dir staged the commit");
    assert.ok(!existsSync(objects), "the clone store stayed away during check and push");
    assert.equal(await landed(`refs/heads/${BRANCH}`), headSha);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// NEW-1 attack: the clone's copy of a base subtree is swapped for one that
// already holds a forbidden file, so any check that reads the base through
// the clone sees no change there. (git verifies the root tree on parse, but
// not subtrees read during a tree walk, nor anything pack-objects copies.)
// index-pack names the swapped content by its real hash, the base subtree
// goes missing in the push dir, and nothing is pushed.
test("real git: a substituted base subtree in the clone cannot hide a forbidden path", { skip: !gitAvailable }, async () => {
  const { root, good, clone, base, workspace, landed } = await pushFixture();
  try {
    // develop moves on elsewhere, so a push cannot lean on the remote's tip.
    const other = join(root, "other");
    await exec("git", ["clone", "-q", good, other, "-b", "develop"], { env: ISOLATED_ENV });
    writeFileSync(join(other, "README.md"), "y\n");
    await realGit(other, ["commit", "-q", "-am", "moved"]);
    await realGit(other, ["push", "-q", "origin", "HEAD:refs/heads/develop"]);
    const appTree = (await realGit(clone, ["rev-parse", `${base}:app`])).stdout.trim();
    // The fake app tree: the real B.kt plus a forbidden build script.
    writeFileSync(join(clone, "app", "build.gradle.kts"), "plugins {}\n");
    await realGit(clone, ["add", "-A"]);
    const fakeApp = (await realGit(clone, ["rev-parse", ":app"]).catch(() => null))?.stdout?.trim();
    const fakeRoot = (await realGit(clone, ["write-tree"])).stdout.trim();
    const fakeAppTree = fakeApp || (await realGit(clone, ["rev-parse", `${fakeRoot}:app`])).stdout.trim();
    await realGit(clone, ["reset", "-q"]);
    const fakeBody = (await exec("git", ["cat-file", "tree", fakeAppTree], { cwd: clone, env: ISOLATED_ENV, encoding: "buffer" })).stdout;
    const loose = join(clone, ".git", "objects", appTree.slice(0, 2), appTree.slice(2));
    assert.ok(existsSync(loose), "fixture: the base app tree is a loose object");
    rmSync(loose, { force: true });
    writeFileSync(loose, deflateSync(Buffer.concat([Buffer.from(`tree ${fakeBody.length}\0`), fakeBody])));

    // Control: read through the clone, the diff hides the forbidden file.
    const hidden = (await realGit(clone, ["diff", "--raw", base, fakeRoot])).stdout;
    assert.ok(!hidden.includes("build.gradle.kts"), "control: the substituted base hides the change");

    // A legitimate change next to the forbidden one, so the attack has something to push.
    writeFileSync(join(clone, "app", "A.kt"), "class A\n");
    const ws = workspace();
    const err = await ws
      .commitAndPush({ branch: BRANCH, message: "m", token: "tok", baseSha: base, ensureNoStrays: noStrays })
      .then(() => null, (e) => e);
    assert.ok(err, "the commit must be refused");
    // Refused by the verified import, not by the path check or the push.
    assert.match(`${err.message}\n${err.stderr ?? ""}`, /index-pack|read-tree/);
    assert.equal(await landed(`refs/heads/${BRANCH}`), null, "nothing may be pushed");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// N-2 filter half: a filter driver planted in .git/config after sanitizing,
// with a filter= attribute in the work tree, must not run on any mutating
// or hashing call (prepare, changedEntries, diffStat, commitAndPush, discard).
test("real git: a filter driver planted in the clone's config never runs", { skip: !gitAvailable }, async () => {
  const { root, clone, base, workspace, landed } = await pushFixture();
  try {
    const marker = join(root, "pwned");
    const driver = `[filter "evil"]\n\tclean = touch '${marker}'; cat\n\tsmudge = touch '${marker}'; cat\n`;
    const plant = () => {
      const config = join(clone, ".git", "config");
      const current = readFileSync(config, "utf8");
      if (!current.includes('[filter "evil"]')) writeFileSync(config, current + driver);
      writeFileSync(join(clone, ".gitattributes"), "*.kt filter=evil\n");
    };
    // Control: the clone's own git runs it on add -A.
    plant();
    writeFileSync(join(clone, "app", "C.kt"), "class C\n");
    await realGit(clone, ["add", "-A"]);
    assert.ok(existsSync(marker), "control: the planted clean filter should fire");
    rmSync(marker);
    await realGit(clone, ["reset", "-q", "--hard", base]);
    await realGit(clone, ["clean", "-qfdx"]);

    // A writer the sweep missed re-plants before every bot git call.
    const ws = workspace(async () => plant());
    const { baseSha } = await ws.prepare();
    assert.equal(baseSha, base);
    assert.ok(!existsSync(marker), "prepare");
    writeFileSync(join(clone, "app", "A.kt"), "class A\n");
    writeFileSync(join(clone, "app", "B.kt"), "class B2\n");
    const entries = await ws.changedEntries(base);
    assert.ok(entries.length > 0);
    await ws.diffStat(base);
    assert.ok(!existsSync(marker), "changedEntries/diffStat");
    const { headSha } = await ws.commitAndPush({ branch: BRANCH, message: "m", token: "tok", baseSha: base, ensureNoStrays: noStrays });
    assert.equal(await landed(`refs/heads/${BRANCH}`), headSha);
    assert.ok(!existsSync(marker), "commitAndPush");
    await ws.discard();
    assert.ok(!existsSync(marker), "discard");
    assert.equal(readFileSync(join(clone, "app", "B.kt"), "utf8"), "class B\n");
    assert.ok(!existsSync(join(clone, "app", "A.kt")));
    assert.ok(existsSync(join(clone, ".git", "HEAD")), "the clone's git dir survives clean");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// NEW-A: a ref update in the clone appends a reflog line even with
// logAllRefUpdates off, through a planted .git/logs symlink, with the clone's
// user.name as text. prepare must write nothing through it, both when the
// symlinks were planted before sanitizing and when a missed process
// re-plants them (and user.name) before every bot git call.
test("real git: prepare appends nothing through a planted .git/logs symlink", { skip: !gitAvailable }, async () => {
  const { root, clone, base, workspace } = await pushFixture();
  try {
    const sentinel = join(root, "rc-sentinel");
    writeFileSync(sentinel, "export SAFE=1\n");
    const logRefs = ["HEAD", "refs/heads/bot-work", "refs/remotes/origin/develop", "refs/heads/master", "refs/heads/main"];
    const plant = () => {
      for (const rel of logRefs) {
        const path = join(clone, ".git", "logs", rel);
        mkdirSync(join(path, ".."), { recursive: true });
        rmSync(path, { force: true });
        symlinkSync(sentinel, path);
      }
      const config = join(clone, ".git", "config");
      const current = readFileSync(config, "utf8");
      if (!current.includes("[user]")) {
        writeFileSync(config, `${current}[user]\n\tname = x\\n$(touch pwned)\n\temail = e@e\n[core]\n\tlogAllRefUpdates = always\n`);
      }
    };
    // Control: a clone-side ref update writes through the planted symlink.
    plant();
    await exec("git", ["update-ref", "refs/heads/bot-work", base], { cwd: clone, env: ISOLATED_ENV });
    assert.match(readFileSync(sentinel, "utf8"), /\$\(touch pwned\)/, "control: the reflog append should hit the sentinel");
    writeFileSync(sentinel, "export SAFE=1\n");

    plant();
    const ws = workspace(async () => plant());
    const { baseSha } = await ws.prepare();
    assert.equal(baseSha, base);
    assert.equal(readFileSync(sentinel, "utf8"), "export SAFE=1\n");
    // The clone's HEAD is detached at the base, written by the bot.
    assert.equal(readFileSync(join(clone, ".git", "HEAD"), "utf8"), `${base}\n`);
    assert.equal((await realGit(clone, ["rev-parse", "HEAD"])).stdout.trim(), base);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("real fs: removeStalePushDirs removes only leftover push dirs", { skip: !gitAvailable }, async () => {
  const root = mkdtempSync(join(tmpdir(), "code-task-state-"));
  try {
    mkdirSync(join(root, "push-abc"));
    writeFileSync(join(root, "push-abc", "token"), "t\n", { mode: 0o600 });
    mkdirSync(join(root, "push-def"));
    writeFileSync(join(root, "lock.json"), "{}");
    const ws = createWorkspace({
      cloneDir: join(root, "clone"), gradleHome: "/g", androidSdk: "/s", toolchainJdk: "/j",
      repo: "a/b", env: {}, execFile: async () => {}, secretDir: root,
    });
    assert.deepEqual(ws.removeStalePushDirs().sort(), ["push-abc", "push-def"]);
    assert.deepEqual(readdirSyncReal(root), ["lock.json"]);
    const missing = createWorkspace({
      cloneDir: "/c", gradleHome: "/g", androidSdk: "/s", toolchainJdk: "/j",
      repo: "a/b", env: {}, execFile: async () => {}, secretDir: join(root, "none"),
    });
    assert.deepEqual(missing.removeStalePushDirs(), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

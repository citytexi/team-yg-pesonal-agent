import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createGithubClient,
  PERSIST_CREDENTIALS_MARKER,
  BOT_BRANCH_MARKER,
  REVIEW_TRIGGER_MARKER,
} from "../src/code-task-github.js";

const REPO = "mash-up-kr/TEAMYG-Android";
const TOKEN = "github_pat_SECRET123";
const SHA = "a".repeat(40);

const json = (status, data) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => data,
  text: async () => JSON.stringify(data),
});
const file = (text) =>
  json(200, { encoding: "base64", content: Buffer.from(text).toString("base64") });

const GOOD = `${PERSIST_CREDENTIALS_MARKER}\nif: ${BOT_BRANCH_MARKER}\n`;

function setup(handler) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    return handler(String(url), init);
  };
  return { calls, client: createGithubClient({ repo: REPO, token: TOKEN, fetch }) };
}

const contentsHandler = (files) => (url) => {
  const m = url.match(/\/contents\/(.+?)\?ref=develop$/);
  assert.ok(m, `unexpected url ${url}`);
  const name = m[1].replace(".github/workflows/", "");
  return name in files ? file(files[name]) : json(404, {});
};

test("constructor validates repo and token", () => {
  const fetch = async () => {};
  assert.throws(() => createGithubClient({ repo: "bad", token: TOKEN, fetch }));
  assert.throws(() => createGithubClient({ repo: "a/b/c", token: TOKEN, fetch }));
  assert.throws(() => createGithubClient({ repo: REPO, token: "", fetch }));
});

test("checkCiGate ok when all conditions are met", async () => {
  const { client, calls } = setup(
    contentsHandler({
      "test.yml": GOOD,
      "ktlint.yml": GOOD,
      "claude-code-review.yml": `types: [ready_for_review]`,
    }),
  );
  assert.deepEqual(await client.checkCiGate(), { ok: true, missing: [] });
  assert.equal(
    calls[0].url,
    `https://api.github.com/repos/${REPO}/contents/.github/workflows/test.yml?ref=develop`,
  );
});

test("checkCiGate reports missing persist-credentials and bot-branch", async () => {
  const { client } = setup(
    contentsHandler({
      "test.yml": `if: ${BOT_BRANCH_MARKER}`,
      "ktlint.yml": PERSIST_CREDENTIALS_MARKER,
      "claude-code-review.yml": REVIEW_TRIGGER_MARKER,
    }),
  );
  const r = await client.checkCiGate();
  assert.equal(r.ok, false);
  assert.deepEqual(r.missing, ["test.yml: persist-credentials", "ktlint.yml: bot-branch"]);
});

test("checkCiGate: missing review trigger does not affect ok", async () => {
  const { client } = setup(
    contentsHandler({ "test.yml": GOOD, "ktlint.yml": GOOD, "claude-code-review.yml": "x" }),
  );
  assert.deepEqual(await client.checkCiGate(), {
    ok: true,
    missing: ["claude-code-review.yml: ready_for_review"],
  });
});

test("checkCiGate: 404 on review file keeps ok, 404 on required file fails", async () => {
  let s = setup(contentsHandler({ "test.yml": GOOD, "ktlint.yml": GOOD }));
  assert.deepEqual(await s.client.checkCiGate(), {
    ok: true,
    missing: ["claude-code-review.yml: missing"],
  });
  s = setup(contentsHandler({ "ktlint.yml": GOOD, "claude-code-review.yml": REVIEW_TRIGGER_MARKER }));
  const r = await s.client.checkCiGate();
  assert.equal(r.ok, false);
  assert.deepEqual(r.missing, ["test.yml: missing"]);
});

test("checkCiGate throws on other non-2xx without leaking token", async () => {
  const { client } = setup(() => json(500, { message: TOKEN }));
  await assert.rejects(client.checkCiGate(), (e) => {
    assert.match(e.message, /^GitHub GET \/repos\/.+ failed: 500$/);
    assert.ok(!e.message.includes(TOKEN));
    return true;
  });
});

test("every request has exact headers and no token in URL", async () => {
  const { client, calls } = setup((url, init) =>
    init.method === "POST"
      ? json(201, { number: 1, html_url: "u" })
      : url.includes("check-runs")
        ? json(200, { check_runs: [] })
        : url.includes("comments")
          ? json(200, [])
          : file(GOOD),
  );
  await client.checkCiGate();
  await client.checkRuns(SHA);
  await client.uiDiffComment(3);
  await client.createDraftPr({ head: "bot/20261207-abcd1234", title: "t", body: "b" });
  assert.ok(calls.length >= 6);
  for (const c of calls) {
    assert.ok(!c.url.includes(TOKEN));
    assert.equal(c.init.headers.Authorization, `Bearer ${TOKEN}`);
    assert.equal(c.init.headers.Accept, "application/vnd.github+json");
    assert.equal(c.init.headers["X-GitHub-Api-Version"], "2022-11-28");
    assert.equal(c.init.headers["User-Agent"], "teamyg-discord-bot");
  }
});

test("createDraftPr posts draft body and returns number and url", async () => {
  const { client, calls } = setup(() => json(201, { number: 7, html_url: "https://github.com/x/pull/7" }));
  const r = await client.createDraftPr({ head: "bot/20261207-abcd1234", title: "T", body: "B" });
  assert.deepEqual(r, { number: 7, url: "https://github.com/x/pull/7" });
  assert.equal(calls[0].url, `https://api.github.com/repos/${REPO}/pulls`);
  assert.equal(calls[0].init.method, "POST");
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    title: "T",
    head: "bot/20261207-abcd1234",
    base: "develop",
    body: "B",
    draft: true,
  });
});

test("createDraftPr rejects bad head and non-2xx", async () => {
  const { client, calls } = setup(() => json(422, { message: "nope" }));
  for (const head of ["main", "bot/x", "bot/20261207-ABCD1234", "bot/20261207-abcd1234/x"]) {
    await assert.rejects(client.createDraftPr({ head, title: "t", body: "b" }));
  }
  assert.equal(calls.length, 0);
  await assert.rejects(
    client.createDraftPr({ head: "bot/20261207-abcd1234", title: "t", body: "b" }),
    { message: `GitHub POST /repos/${REPO}/pulls failed: 422` },
  );
});

test("checkRuns filters lint and unit-test and maps fields", async () => {
  const { client, calls } = setup(() =>
    json(200, {
      check_runs: [
        { name: "lint", status: "completed", conclusion: "success", id: 1 },
        { name: "unit-test", status: "in_progress", conclusion: null },
        { name: "lint-extra", status: "completed", conclusion: "failure" },
        { name: "build", status: "completed", conclusion: "success" },
      ],
    }),
  );
  assert.deepEqual(await client.checkRuns(SHA), [
    { name: "lint", status: "completed", conclusion: "success" },
    { name: "unit-test", status: "in_progress", conclusion: null },
  ]);
  assert.equal(calls[0].url, `https://api.github.com/repos/${REPO}/commits/${SHA}/check-runs?per_page=100`);
});

test("checkRuns rejects invalid sha", async () => {
  const { client, calls } = setup(() => json(200, { check_runs: [] }));
  for (const sha of ["abc", "A".repeat(40), `${SHA}/../x`, 5])
    await assert.rejects(client.checkRuns(sha));
  assert.equal(calls.length, 0);
});

const MARK = "<!-- parfait-ui-diff-report -->";
const BOT = { login: "github-actions[bot]" };

test("uiDiffComment ignores unmarked and other-author comments, caps images at 4", async () => {
  const imgs = [1, 2, 3, 4, 5, 6].map((i) => `https://img.example/${i}.png`);
  const body = `${MARK}\n` + imgs.map((u, i) => `![a${i}](${u})`).join("\n");
  const { client, calls } = setup(() =>
    json(200, [
      { user: BOT, body: "no marker", html_url: "n1", updated_at: "2026-01-03T00:00:00Z" },
      { user: { login: "human" }, body, html_url: "n2", updated_at: "2026-01-04T00:00:00Z" },
      { user: BOT, body, html_url: "ok", updated_at: "2026-01-02T00:00:00Z" },
    ]),
  );
  const r = await client.uiDiffComment(12);
  assert.equal(r.url, "ok");
  assert.equal(r.updatedAt, "2026-01-02T00:00:00Z");
  assert.deepEqual(r.imageUrls, imgs.slice(0, 4));
  assert.equal(calls[0].url, `https://api.github.com/repos/${REPO}/issues/12/comments?per_page=100`);
});

test("uiDiffComment picks latest updated, parses img tags, https only, dedup", async () => {
  const { client } = setup(() =>
    json(200, [
      { user: BOT, body: `${MARK} ![x](https://old/1.png)`, html_url: "old", updated_at: "2026-01-01T00:00:00Z" },
      {
        user: BOT,
        body: `${MARK}\n![a](https://i/a.png) <img src="https://i/b.png" width="1"> ![d](http://insecure/c.png) ![dup](https://i/a.png) <img alt="z" src='https://i/e.png'>`,
        html_url: "new",
        updated_at: "2026-02-01T00:00:00Z",
      },
    ]),
  );
  const r = await client.uiDiffComment(1);
  assert.equal(r.url, "new");
  assert.deepEqual(r.imageUrls, ["https://i/a.png", "https://i/b.png", "https://i/e.png"]);
});

test("uiDiffComment returns null when none; validates prNumber", async () => {
  const { client, calls } = setup(() => json(200, []));
  assert.equal(await client.uiDiffComment(1), null);
  const n = calls.length;
  for (const p of [0, -1, 1.5, "1", NaN]) await assert.rejects(client.uiDiffComment(p));
  assert.equal(calls.length, n);
});

test("checkCiGate ignores markers inside full-line YAML comments", async () => {
  const { client } = setup(
    contentsHandler({
      "test.yml": `# ${PERSIST_CREDENTIALS_MARKER}\nif: ${BOT_BRANCH_MARKER}`,
      "ktlint.yml": `${PERSIST_CREDENTIALS_MARKER}\n  # if: ${BOT_BRANCH_MARKER}`,
      "claude-code-review.yml": `# ${REVIEW_TRIGGER_MARKER}`,
    }),
  );
  const r = await client.checkCiGate();
  assert.equal(r.ok, false);
  assert.deepEqual(r.missing, [
    "test.yml: persist-credentials",
    "ktlint.yml: bot-branch",
    "claude-code-review.yml: ready_for_review",
  ]);
});

test("checkCiGate needs one persist-credentials marker per checkout", async () => {
  const two = `- uses: actions/checkout@v4\n  with:\n    ${PERSIST_CREDENTIALS_MARKER}\n- uses: actions/checkout@v4\nif: ${BOT_BRANCH_MARKER}`;
  const both = two.replace("\n- uses: actions/checkout@v4\nif", `\n    ${PERSIST_CREDENTIALS_MARKER}\n- uses: actions/checkout@v4\n    ${PERSIST_CREDENTIALS_MARKER}\nif`);
  const { client } = setup(
    contentsHandler({ "test.yml": two, "ktlint.yml": GOOD, "claude-code-review.yml": REVIEW_TRIGGER_MARKER }),
  );
  assert.deepEqual((await client.checkCiGate()).missing, ["test.yml: persist-credentials"]);
  const ok = setup(
    contentsHandler({ "test.yml": both, "ktlint.yml": GOOD, "claude-code-review.yml": REVIEW_TRIGGER_MARKER }),
  );
  assert.equal((await ok.client.checkCiGate()).ok, true);
});

test("uiDiffComment image parsing is not quadratic on hostile bodies", async () => {
  const hostile = `${MARK}${"![".repeat(16000)}${"<img ".repeat(6000)}`;
  const { client } = setup(() =>
    json(200, [{ user: BOT, body: hostile, html_url: "h", updated_at: "2026-01-01T00:00:00Z" }]),
  );
  const t = performance.now();
  const r = await client.uiDiffComment(1);
  assert.ok(performance.now() - t < 200);
  assert.deepEqual(r.imageUrls, []);
});

test("fetch rejection becomes a sanitized network error", async () => {
  const client = createGithubClient({
    repo: REPO,
    token: TOKEN,
    fetch: async () => {
      throw new Error(`boom ${TOKEN}`);
    },
  });
  await assert.rejects(client.checkRuns(SHA), (e) => {
    assert.equal(e.message, `GitHub GET /repos/${REPO}/commits/${SHA}/check-runs?per_page=100 failed: network`);
    assert.ok(!e.message.includes(TOKEN));
    assert.equal(e.cause, undefined);
    return true;
  });
});

test("every request carries an abort signal; timeout is injectable", async () => {
  const { client, calls } = setup(() => json(200, []));
  await client.uiDiffComment(1);
  assert.ok(calls[0].init.signal instanceof AbortSignal);
  let slow = createGithubClient({
    repo: REPO,
    token: TOKEN,
    timeoutMs: 20,
    fetch: (url, init) =>
      new Promise((_, rej) => init.signal.addEventListener("abort", () => rej(new Error("aborted")))),
  });
  await assert.rejects(slow.uiDiffComment(1), /failed: network$/);
});

test("image parsing with unclosed link openers is not quadratic", async () => {
  const { client } = setup(() =>
    json(200, [{ user: BOT, body: `${MARK}${"![a](".repeat(12000)}`, html_url: "h", updated_at: "2026-01-01T00:00:00Z" }]),
  );
  const t = performance.now();
  const r = await client.uiDiffComment(1);
  assert.ok(performance.now() - t < 200);
  assert.deepEqual(r.imageUrls, []);
});

test("body read failure is sanitized without cause", async () => {
  const client = createGithubClient({
    repo: REPO,
    token: TOKEN,
    fetch: async () => ({
      ok: true,
      status: 200,
      json: async () => {
        throw new Error(`body ${TOKEN}`);
      },
    }),
  });
  await assert.rejects(client.uiDiffComment(1), (e) => {
    assert.equal(e.message, `GitHub GET /repos/${REPO}/issues/1/comments?per_page=100 failed: network`);
    assert.equal(e.cause, undefined);
    return true;
  });
});

test("timeout is reported as timeout, also when the body read times out", async () => {
  const c1 = createGithubClient({
    repo: REPO,
    token: TOKEN,
    timeoutMs: 20,
    fetch: (url, init) =>
      new Promise((_, rej) => init.signal.addEventListener("abort", () => rej(init.signal.reason))),
  });
  await assert.rejects(c1.uiDiffComment(1), /failed: timeout$/);
  const c2 = createGithubClient({
    repo: REPO,
    token: TOKEN,
    fetch: async () => ({
      ok: true,
      status: 200,
      json: async () => {
        throw new DOMException("t", "TimeoutError");
      },
    }),
  });
  await assert.rejects(c2.uiDiffComment(1), /failed: timeout$/);
});

test("gate ignores trailing YAML comments and accepts quoted checkout", async () => {
  const trailing = `x: 1 # ${PERSIST_CREDENTIALS_MARKER}\nif: ${BOT_BRANCH_MARKER}`;
  const a = setup(contentsHandler({ "test.yml": trailing, "ktlint.yml": GOOD, "claude-code-review.yml": REVIEW_TRIGGER_MARKER }));
  assert.deepEqual((await a.client.checkCiGate()).missing, ["test.yml: persist-credentials"]);
  const quoted = `- uses: "actions/checkout@v4"\n- uses: 'actions/checkout@v4'\n  ${PERSIST_CREDENTIALS_MARKER}\nif: ${BOT_BRANCH_MARKER}`;
  const b = setup(contentsHandler({ "test.yml": quoted, "ktlint.yml": GOOD, "claude-code-review.yml": REVIEW_TRIGGER_MARKER }));
  assert.deepEqual((await b.client.checkCiGate()).missing, ["test.yml: persist-credentials"]);
});

// Minimal GitHub REST client for code task PRs. Uses built-in fetch only.

const API_BASE = "https://api.github.com";

// Match strings for the CI prerequisite gate. Edit here once the team CI PR
// has merged and the real workflow text is known.
export const PERSIST_CREDENTIALS_MARKER = "persist-credentials: false";
export const BOT_BRANCH_MARKER = "startsWith(github.head_ref, 'bot/')";
export const REVIEW_TRIGGER_MARKER = "ready_for_review";

const UI_DIFF_MARKER = "<!-- parfait-ui-diff-report -->";
const CI_BOT_LOGIN = "github-actions[bot]";
const MAX_IMAGES = 4;
const REQUEST_TIMEOUT_MS = 30000;
const REQUIRED_WORKFLOWS = ["test.yml", "ktlint.yml"];
const REVIEW_WORKFLOW = "claude-code-review.yml";

const REPO_RE = /^[\w.-]+\/[\w.-]+$/;
const BRANCH_RE = /^bot\/[0-9]{8}-[a-z0-9]{8}$/;
const SHA_RE = /^[0-9a-f]{40}$/;

export function createGithubClient({
  repo,
  token, fetch: fetchImpl = globalThis.fetch,
  timeoutMs = REQUEST_TIMEOUT_MS,
}) {
  if (typeof repo !== "string" || !REPO_RE.test(repo)) {
    throw new Error("invalid GitHub repo");
  }
  if (typeof token !== "string" || token === "") {
    throw new Error("GitHub token is required");
  }

  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "teamyg-discord-bot",
  };

  // Returns { status, ok, data }; data is parsed JSON for 2xx only. Every
  // failure after the request starts (send, timeout, body read) is sanitized.
  async function send(method, path, body) {
    const init = { method, headers: { ...headers } };
    if (body !== undefined) {
      init.headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    init.signal = AbortSignal.timeout(timeoutMs);
    try {
      const res = await fetchImpl(`${API_BASE}${path}`, init);
      const data = res.ok ? await res.json() : undefined;
      return { status: res.status, ok: res.ok, data };
    } catch (e) {
      // Drop the cause: it could carry request details.
      const timedOut = e?.name === "TimeoutError" || e?.name === "AbortError";
      throw new Error(`GitHub ${method} ${path} failed: ${timedOut ? "timeout" : "network"}`);
    }
  }

  const fail = (method, path, res) =>
    new Error(`GitHub ${method} ${path} failed: ${res.status}`);

  async function request(method, path, body) {
    const res = await send(method, path, body);
    if (!res.ok) throw fail(method, path, res);
    return res.data;
  }

  async function readWorkflow(file) {
    const path = `/repos/${repo}/contents/.github/workflows/${file}?ref=develop`;
    const res = await send("GET", path);
    if (res.status === 404) return null;
    if (!res.ok) throw fail("GET", path, res);
    const text = Buffer.from(res.data.content ?? "", "base64").toString("utf8");
    // Comments must not satisfy a marker: drop full-line and trailing ones.
    return text.replace(/^\s*#.*$/gm, "").replace(/[ \t]+#.*$/gm, "");
  }

  async function checkCiGate() {
    const missing = [];
    let ok = true;
    for (const file of REQUIRED_WORKFLOWS) {
      const text = await readWorkflow(file);
      if (text === null) {
        ok = false;
        missing.push(`${file}: missing`);
        continue;
      }
      const checkouts = (text.match(/uses:\s*["']?actions\/checkout@/g) ?? []).length;
      const persist = text.split(PERSIST_CREDENTIALS_MARKER).length - 1;
      if (persist < Math.max(1, checkouts)) {
        ok = false;
        missing.push(`${file}: persist-credentials`);
      }
      if (!text.includes(BOT_BRANCH_MARKER)) {
        ok = false;
        missing.push(`${file}: bot-branch`);
      }
    }
    // The review trigger is not a safety condition, so it never affects ok.
    const review = await readWorkflow(REVIEW_WORKFLOW);
    if (review === null) missing.push(`${REVIEW_WORKFLOW}: missing`);
    else if (!review.includes(REVIEW_TRIGGER_MARKER)) {
      missing.push(`${REVIEW_WORKFLOW}: ready_for_review`);
    }
    return { ok, missing };
  }

  async function createDraftPr({ head, title, body }) {
    if (typeof head !== "string" || !BRANCH_RE.test(head)) {
      throw new Error("invalid bot branch name");
    }
    const data = await request("POST", `/repos/${repo}/pulls`, {
      title,
      head,
      base: "develop",
      body,
      draft: true,
    });
    return { number: data.number, url: data.html_url };
  }

  async function checkRuns(sha) {
    if (typeof sha !== "string" || !SHA_RE.test(sha)) {
      throw new Error("invalid commit sha");
    }
    const data = await request(
      "GET",
      `/repos/${repo}/commits/${sha}/check-runs?per_page=100`,
    );
    return (data.check_runs ?? [])
      .filter((r) => r.name === "lint" || r.name === "unit-test")
      .map((r) => ({ name: r.name, status: r.status, conclusion: r.conclusion }));
  }

  async function uiDiffComment(prNumber) {
    if (!Number.isInteger(prNumber) || prNumber <= 0) {
      throw new Error("invalid PR number");
    }
    const comments = await request(
      "GET",
      `/repos/${repo}/issues/${prNumber}/comments?per_page=100`,
    );
    const matches = comments.filter(
      (c) =>
        c.user?.login === CI_BOT_LOGIN &&
        typeof c.body === "string" &&
        c.body.includes(UI_DIFF_MARKER),
    );
    if (matches.length === 0) return null;
    const latest = matches.reduce((a, b) =>
      Date.parse(b.updated_at) > Date.parse(a.updated_at) ? b : a,
    );
    return {
      url: latest.html_url,
      updatedAt: latest.updated_at,
      imageUrls: extractImageUrls(latest.body),
    };
  }

  return { checkCiGate, createDraftPr, checkRuns, uiDiffComment };
}

function extractImageUrls(body) {
  const found = [];
  const re = /!\[[^\]]{0,300}\]\(\s*([^)\s]{1,2000})(?:\s[^)]{0,300})?\)|<img\b[^>]{0,500}?\bsrc=["']([^"']+)["']/gi;
  for (const m of body.matchAll(re)) found.push(m[1] ?? m[2]);
  const urls = found.filter((u) => u.startsWith("https://"));
  return [...new Set(urls)].slice(0, MAX_IMAGES);
}

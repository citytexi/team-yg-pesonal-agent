import nodeFs from "node:fs";
import { join } from "node:path";
import { parseRawDiff, findViolations } from "./code-task-paths.js";

const BRANCH_RE = /^bot\/[0-9]{8}-[a-z0-9]{8}$/;
const SHA_RE = /^[0-9a-f]{40}$/;
const KEEP_FAKES = ["-e", "local.properties", "-e", "app/google-services.json"];
// Fully qualified: a planted tag or branch named "origin/develop" must not shadow it.
const DEVELOP_REF = "refs/remotes/origin/develop";
const DUMMY_PACKAGE = "com.teamyg.parfait";
// Prepended to every git call. -c values also reach child gits (submodule
// status and the like) through GIT_CONFIG_PARAMETERS.
//  - hooksPath: .git/hooks is writable by the task's file tools.
//  - fsmonitor/untrackedCache: a planted fsmonitor command would run on the host.
//  - ignoreSubmodules/submoduleSummary: git never spawns a git inside a nested
//    repo, whose own config would otherwise apply (spec 6.1, C-1).
//  - useReplaceRefs: refs/replace must not make the checked tree differ from the pushed one.
export const GIT_SAFETY_ARGS = [
  "-c", "core.hooksPath=/dev/null",
  "-c", "core.fsmonitor=false",
  "-c", "core.untrackedCache=false",
  "-c", "diff.ignoreSubmodules=all",
  "-c", "status.submoduleSummary=false",
  "-c", "core.useReplaceRefs=false",
];
// Names an OS may treat as ".git": case folding, and code points HFS+ ignores.
const IGNORABLE_CODE_POINTS = /[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/g;

function isDotGit(name) {
  return name.normalize("NFC").replace(IGNORABLE_CODE_POINTS, "").toLowerCase() === ".git";
}

// Run by git as GIT_ASKPASS. The token never enters argv or the environment:
// git reads it from this helper's stdout, and the helper reads it from a 0600
// file outside the sandbox's read scope. It answers only the two exact
// prompts git asks for https://github.com, so a push redirected to any other
// host (insteadOf, pushurl, proxy) gets nothing.
export const ASKPASS_SCRIPT =
  "#!/bin/sh\n" +
  'case "$1" in\n' +
  "  \"Username for 'https://github.com': \") printf '%s\\n' x-access-token ;;\n" +
  "  \"Password for 'https://x-access-token@github.com': \") cat \"$CODE_TASK_ASKPASS_TOKEN_FILE\" ;;\n" +
  "  *) exit 1 ;;\n" +
  "esac\n";

// Config of the bot-owned git dir the push runs from. The clone's own config
// is never read by the push: a process the sweep missed could rewrite it
// after sanitizeGitDir (url.*.insteadOf, pushurl, proxy, sslVerify...).
const PUSH_GIT_CONFIG = "[core]\n\trepositoryformatversion = 0\n\tbare = true\n";
// Belt and braces on top of the isolated git dir; git has no -c that can
// cancel another file's url.*.insteadOf, which is why the git dir is isolated.
const PUSH_SAFETY_ARGS = [
  "-c", "credential.helper=",
  "-c", "http.sslVerify=true",
  "-c", "http.proxy=",
];

// Same content scripts/setup-code-task.sh writes at host setup. Rewritten per
// task so a previous task cannot leave settings behind in the bot's gradle home.
export function botGradleProperties(toolchainJdk) {
  return (
    "org.gradle.daemon=false\n" +
    `org.gradle.java.installations.paths=${toolchainJdk}\n` +
    "org.gradle.java.installations.auto-download=false\n"
  );
}

function dummyGoogleServices() {
  return (
    JSON.stringify(
      {
        project_info: {
          project_number: "000000000000",
          project_id: "dummy",
          storage_bucket: "dummy.appspot.com",
        },
        client: [
          {
            client_info: {
              mobilesdk_app_id: "1:000000000000:android:0000000000000000",
              android_client_info: { package_name: DUMMY_PACKAGE },
            },
            oauth_client: [],
            api_key: [{ current_key: "dummy" }],
            services: { appinvite_service: { other_platform_oauth_client: [] } },
          },
        ],
        configuration_version: "1",
      },
      null,
      2,
    ) + "\n"
  );
}

function gitConfig(repo) {
  return (
    "[core]\n" +
    "\trepositoryformatversion = 0\n" +
    "\tfilemode = true\n" +
    "\tbare = false\n" +
    "\tlogallrefupdates = true\n" +
    "\tignorecase = true\n" +
    "\tprecomposeunicode = true\n" +
    '[remote "origin"]\n' +
    `\turl = https://github.com/${repo}.git\n` +
    "\tfetch = +refs/heads/*:refs/remotes/origin/*\n"
  );
}

export function createWorkspace({
  cloneDir,
  gradleHome,
  androidSdk,
  toolchainJdk,
  repo,
  env,
  execFile,
  secretDir,
  fs = nodeFs,
}) {
  if (typeof secretDir !== "string" || secretDir === "") throw new Error("secretDir is required");
  // Isolate the owner's git config: no global hooks, credential helpers,
  // signing or identity can apply to bot commits and pushes.
  const gitEnv = {
    ...env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_NO_REPLACE_OBJECTS: "1",
  };
  // A nested repository is refused before every call: git would honor its
  // own config (fsmonitor, filters) when it looks inside, unsandboxed.
  const git = async (args, { extraEnv = null, cwd = cloneDir } = {}) => {
    await assertNoNestedGit();
    return execFile("git", [...GIT_SAFETY_ARGS, ...args], {
      cwd,
      env: extraEnv ? { ...gitEnv, ...extraEnv } : gitEnv,
    });
  };

  // Every ".git" entry in the work tree other than the root one, relative
  // paths. lstat semantics: symlinked directories are not followed. Async so
  // a large build tree does not block the event loop (Discord heartbeat).
  async function nestedGitEntries() {
    const found = [];
    const stack = [""];
    while (stack.length > 0) {
      const rel = stack.pop();
      let entries;
      try {
        entries = await fs.promises.readdir(rel === "" ? cloneDir : join(cloneDir, rel), { withFileTypes: true });
      } catch (err) {
        // Removed while walking; the root itself must exist.
        if (err?.code === "ENOENT" && rel !== "") continue;
        throw err;
      }
      for (const entry of entries) {
        const child = rel === "" ? entry.name : `${rel}/${entry.name}`;
        if (isDotGit(entry.name)) {
          if (child !== ".git") found.push(child);
          continue;
        }
        if (entry.isDirectory()) stack.push(child);
      }
    }
    return found;
  }

  async function assertNoNestedGit() {
    const found = await nestedGitEntries();
    if (found.length > 0) throw new Error(`nested git repository: ${found.join(", ")}`);
  }

  // prepare() and discard() must recover from a planted nested repository,
  // or every later task would be refused. The caller (code-task-service)
  // only calls them after a clean stray-process sweep, so no sandboxed
  // process is left to swap a path component during the removal (N-1).
  // As a second line, every ancestor is lstat'ed just before the removal:
  // rmSync follows a symlink in an intermediate component, so a symlinked
  // or non-directory ancestor refuses instead of deleting a host ".git".
  async function removeNestedGit() {
    for (const rel of await nestedGitEntries()) {
      const parts = rel.split("/");
      for (let i = 1; i < parts.length; i += 1) {
        const ancestor = join(cloneDir, ...parts.slice(0, i));
        const st = lstatOrNull(ancestor);
        if (!st || st.isSymbolicLink() || !st.isDirectory()) {
          throw new Error(`unsafe nested git path: ${rel}`);
        }
      }
      fs.rmSync(join(cloneDir, rel), { recursive: true, force: true });
    }
  }

  async function clean() {
    // Double -f also removes planted nested repositories.
    await git(["clean", "-ffdx", ...KEEP_FAKES]);
  }

  // The task's file tools can write inside .git/, and these git calls run
  // unsandboxed: planted config (fsmonitor, filters, sshCommand, insteadOf...)
  // would run host code or redirect the push. Reset everything that matters.
  function sanitizeGitDir() {
    const gitDir = join(cloneDir, ".git");
    const st = lstatOrNull(gitDir);
    if (!st || st.isSymbolicLink() || !st.isDirectory()) throw new Error("unexpected git dir");
    // The removals below must not be redirected through a planted symlink.
    for (const rel of ["info", "objects", "objects/info"]) {
      const sub = lstatOrNull(join(gitDir, rel));
      if (sub && (sub.isSymbolicLink() || !sub.isDirectory())) throw new Error("unexpected git dir");
    }
    const config = join(gitDir, "config");
    fs.rmSync(config, { force: true });
    fs.writeFileSync(config, gitConfig(repo));
    for (const rel of [
      "hooks",
      "info/attributes",
      "info/grafts",
      "objects/info/alternates",
      "objects/info/http-alternates",
      "config.worktree",
      "commondir",
    ]) {
      fs.rmSync(join(gitDir, rel), { recursive: true, force: true });
    }
  }

  function checkEntries(entries) {
    const violations = findViolations(entries);
    if (violations.length > 0) throw new Error(`forbidden changes: ${violations.join("; ")}`);
    if (entries.length === 0) throw new Error("no changes");
  }

  // secretDir sits under the bot repo, which the sandbox can neither read nor
  // write. A fresh 0700 dir per push; the caller removes it after the push.
  // It also holds the bot-owned git dir the push runs from: only the clone's
  // object store is shared (GIT_OBJECT_DIRECTORY), never its config.
  function writePushDir(token) {
    fs.mkdirSync(secretDir, { recursive: true, mode: 0o700 });
    const dir = fs.mkdtempSync(join(secretDir, "push-"));
    try {
      const tokenFile = join(dir, "token");
      const helper = join(dir, "askpass.sh");
      writeExclusive(tokenFile, `${token}\n`, 0o600);
      writeExclusive(helper, ASKPASS_SCRIPT, 0o700);
      const gitDir = join(dir, "git");
      for (const sub of ["", "refs", "refs/heads", "refs/tags", "objects"]) {
        fs.mkdirSync(sub === "" ? gitDir : join(gitDir, sub), { mode: 0o700 });
      }
      writeExclusive(join(gitDir, "HEAD"), "ref: refs/heads/main\n", 0o600);
      writeExclusive(join(gitDir, "config"), PUSH_GIT_CONFIG, 0o600);
      return {
        dir,
        gitDir,
        env: {
          GIT_DIR: gitDir,
          GIT_OBJECT_DIRECTORY: join(cloneDir, ".git", "objects"),
          GIT_ASKPASS: helper,
          CODE_TASK_ASKPASS_TOKEN_FILE: tokenFile,
          GIT_TERMINAL_PROMPT: "0",
        },
      };
    } catch (err) {
      fs.rmSync(dir, { recursive: true, force: true });
      throw err;
    }
  }

  // "wx": never write through a planted file or symlink.
  function writeExclusive(path, content, mode) {
    const fd = fs.openSync(path, "wx", mode);
    try {
      fs.writeSync(fd, content);
    } finally {
      fs.closeSync(fd);
    }
  }

  function lstatOrNull(path) {
    try {
      return fs.lstatSync(path);
    } catch (err) {
      if (err?.code === "ENOENT") return null;
      throw err;
    }
  }

  return {
    // Removes push dirs a crash or forced exit left behind (the push's
    // finally never ran). Called once at startup, before any task.
    removeStalePushDirs() {
      let names;
      try {
        names = fs.readdirSync(secretDir);
      } catch (err) {
        if (err?.code === "ENOENT") return [];
        throw err;
      }
      const removed = [];
      for (const name of names) {
        const entry = typeof name === "string" ? name : name.name;
        if (!entry.startsWith("push-")) continue;
        fs.rmSync(join(secretDir, entry), { recursive: true, force: true });
        removed.push(entry);
      }
      return removed;
    },

    async prepare() {
      sanitizeGitDir();
      await removeNestedGit();
      await git(["fetch", "origin", `+refs/heads/develop:${DEVELOP_REF}`]);
      await git(["checkout", "-B", "bot-work", DEVELOP_REF]);
      await git(["reset", "--hard", DEVELOP_REF]);
      await clean();
      for (const name of ["settings.json", "settings.local.json"]) {
        // lstat so a dangling symlink still counts as present.
        if (lstatOrNull(join(cloneDir, ".claude", name))) {
          throw new Error("project settings present");
        }
      }
      const { stdout } = await git(["rev-parse", DEVELOP_REF]);

      // A planted symlink would make the writes below overwrite a host file.
      const appDir = lstatOrNull(join(cloneDir, "app"));
      if (!appDir || appDir.isSymbolicLink() || !appDir.isDirectory()) {
        throw new Error("unexpected app path");
      }
      const localProps = join(cloneDir, "local.properties");
      const googleServices = join(cloneDir, "app", "google-services.json");
      fs.rmSync(localProps, { force: true });
      fs.writeFileSync(localProps, `KAKAO_NATIVE_APP_KEY=dummy\nsdk.dir=${androidSdk}\n`);
      fs.rmSync(googleServices, { force: true });
      fs.writeFileSync(googleServices, dummyGoogleServices());

      // Gradle runs init.gradle, init.gradle.kts and init.d/* from its user home.
      fs.rmSync(join(gradleHome, "init.d"), { recursive: true, force: true });
      fs.rmSync(join(gradleHome, "init.gradle"), { force: true });
      fs.rmSync(join(gradleHome, "init.gradle.kts"), { force: true });
      fs.mkdirSync(gradleHome, { recursive: true });
      const gradleProps = join(gradleHome, "gradle.properties");
      fs.rmSync(gradleProps, { force: true });
      fs.writeFileSync(gradleProps, botGradleProperties(toolchainJdk));
      return { baseSha: stdout.trim() };
    },

    readPrTemplate() {
      const path = join(cloneDir, ".github", "PULL_REQUEST_TEMPLATE.md");
      const st = lstatOrNull(path);
      if (!st || st.isSymbolicLink()) return null;
      try {
        return fs.readFileSync(path, "utf8");
      } catch (err) {
        if (err?.code === "ENOENT") return null;
        throw err;
      }
    },

    async changedEntries(baseSha) {
      sanitizeGitDir();
      await git(["add", "-A", "-N"]);
      const { stdout } = await git(["diff", "--raw", "-z", "-M", "--no-abbrev", baseSha]);
      return parseRawDiff(stdout);
    },

    async diffStat(baseSha) {
      sanitizeGitDir();
      const { stdout } = await git(["diff", "--stat", baseSha]);
      return stdout;
    },

    async discard() {
      sanitizeGitDir();
      await removeNestedGit();
      await git(["reset", "--hard"]);
      await clean();
    },

    // ensureNoStrays(step) must resolve only when no sandboxed process is
    // left: it runs right before the commit and right before the push, so
    // nothing races the unsandboxed git calls (I-2).
    async commitAndPush({ branch, message, token, baseSha, ensureNoStrays }) {
      if (typeof branch !== "string" || !BRANCH_RE.test(branch)) {
        throw new Error("refusing to push a non-bot branch");
      }
      if (typeof token !== "string" || token === "") {
        throw new Error("missing push token");
      }
      if (typeof baseSha !== "string" || !SHA_RE.test(baseSha)) {
        throw new Error("invalid base sha");
      }
      if (typeof ensureNoStrays !== "function") throw new Error("ensureNoStrays is required");
      await ensureNoStrays("commit");
      sanitizeGitDir();
      // Re-root on baseSha and check the staged tree, so the pushed commit
      // always has parent baseSha whatever history the task created.
      await git(["reset", "--soft", baseSha]);
      await git(["add", "-A"]);
      const { stdout: staged } = await git(["diff", "--cached", "--raw", "-z", "-M", "--no-abbrev", baseSha]);
      checkEntries(parseRawDiff(staged));
      await git([
        "-c", "user.name=teamyg-bot",
        "-c", "user.email=bot@teamyg.invalid",
        "-c", "commit.gpgsign=false",
        "commit", "-m", message,
      ]);
      // From here on only the commit object counts: the index, HEAD and refs
      // are mutable files, the commit is not. Check exactly what is pushed.
      const { stdout: head } = await git(["rev-parse", "HEAD"]);
      const sha = head.trim();
      if (!SHA_RE.test(sha)) throw new Error("unexpected commit sha");
      const { stdout: parents } = await git(["rev-list", "--parents", "-n", "1", sha]);
      if (parents.trim() !== `${sha} ${baseSha}`) throw new Error("unexpected commit parent");
      const { stdout: committed } = await git(["diff", "--raw", "-z", "-M", "--no-abbrev", baseSha, sha]);
      checkEntries(parseRawDiff(committed));

      await ensureNoStrays("push");
      // Again right before the push: objects/info/alternates is still read
      // from the clone's object store.
      sanitizeGitDir();
      const pushDir = writePushDir(token);
      try {
        // Explicit URL built here, never a remote name; run from the
        // bot-owned git dir so no clone config applies.
        await git(
          [...PUSH_SAFETY_ARGS, "push", `https://github.com/${repo}.git`, `${sha}:refs/heads/${branch}`],
          { extraEnv: pushDir.env, cwd: pushDir.gitDir },
        );
      } catch (err) {
        // The token is not in argv, but scrub in case git ever echoes it.
        const scrub = (text) => String(text ?? "").split(token).join("***");
        throw new Error(`git push failed (code ${err?.code ?? "unknown"}): ${scrub(err?.stderr).trim()}`);
      } finally {
        fs.rmSync(pushDir.dir, { recursive: true, force: true });
      }
      return { headSha: sha };
    },
  };
}

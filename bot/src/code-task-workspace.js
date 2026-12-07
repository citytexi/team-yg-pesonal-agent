import nodeFs from "node:fs";
import { execFile as nodeExecFile } from "node:child_process";
import { join } from "node:path";
import { parseRawDiff, findViolations } from "./code-task-paths.js";

const BRANCH_RE = /^bot\/[0-9]{8}-[a-z0-9]{8}$/;
const SHA_RE = /^[0-9a-f]{40}$/;
const PACK_NAME_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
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

// Config of every bot-owned git dir. Mutating git calls (fetch, reset --hard,
// clean, add -A) and the push never read the clone's .git/config: a process
// the sweep missed could rewrite it after sanitizeGitDir (filter.*.clean or
// smudge, url.*.insteadOf, protocol.ext.allow, pushurl, proxy...). This
// config defines no filter driver, so a filter= attribute in the work tree
// names nothing and runs nothing. ignorecase/precomposeunicode match the
// clone's own config (gitConfig below).
const BOT_GIT_CONFIG =
  "[core]\n" +
  "\trepositoryformatversion = 0\n" +
  "\tbare = false\n" +
  "\tfilemode = true\n" +
  "\tignorecase = true\n" +
  "\tprecomposeunicode = true\n" +
  "\tlogallrefupdates = false\n" +
  "[gc]\n" +
  "\tauto = 0\n" +
  "[maintenance]\n" +
  "\tauto = false\n";
// Prefixes of the bot-owned dirs under secretDir; leftovers are removed at startup.
const BOT_DIR_PREFIXES = ["push-", "view-"];
// Belt and braces on top of the isolated git dir; git has no -c that can
// cancel another file's url.*.insteadOf, which is why the git dir is isolated.
const PUSH_SAFETY_ARGS = [
  "-c", "credential.helper=",
  "-c", "http.sslVerify=true",
  "-c", "http.proxy=",
];

// child_process.execFile as a promise that also feeds `input` to stdin and
// always closes stdin, so a git that reads stdin (pack-objects) never hangs.
// Rejections carry code, stdout and stderr like the promisified execFile.
export function execFileWithInput(execFileImpl = nodeExecFile) {
  return (bin, args, { input, ...options } = {}) =>
    new Promise((resolve, reject) => {
      const child = execFileImpl(bin, args, options, (error, stdout, stderr) => {
        if (error) {
          reject(Object.assign(error, { stdout, stderr }));
        } else {
          resolve({ stdout, stderr });
        }
      });
      child.stdin?.on("error", () => {});
      child.stdin?.end(input ?? undefined);
    });
}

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
    "\tlogallrefupdates = false\n" +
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
  const git = async (args, { extraEnv = null, cwd = cloneDir, input = undefined } = {}) => {
    await assertNoNestedGit();
    const options = { cwd, env: extraEnv ? { ...gitEnv, ...extraEnv } : gitEnv };
    if (input !== undefined) options.input = input;
    return execFile("git", [...GIT_SAFETY_ARGS, ...args], options);
  };
  const cloneGitDir = join(cloneDir, ".git");
  const cloneObjects = join(cloneGitDir, "objects");
  const cloneIndex = join(cloneGitDir, "index");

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
      // Reflogs: a planted logs/HEAD symlink would make a clone-side ref
      // update append a line to any host file (NEW-A). rmSync removes
      // symlinks inside without following them.
      "logs",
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

  // A fresh 0700 bot-owned git dir under secretDir, which sits under the bot
  // repo: the sandbox can neither read nor write it. It holds only HEAD, the
  // constant BOT_GIT_CONFIG, empty refs/ and its own objects/. The caller
  // removes `dir` when done.
  function makeBotGitDir(prefix) {
    fs.mkdirSync(secretDir, { recursive: true, mode: 0o700 });
    const dir = fs.mkdtempSync(join(secretDir, prefix));
    try {
      const gitDir = join(dir, "git");
      for (const sub of ["", "refs", "refs/heads", "refs/tags", "objects", "objects/pack"]) {
        fs.mkdirSync(sub === "" ? gitDir : join(gitDir, sub), { mode: 0o700 });
      }
      writeExclusive(join(gitDir, "HEAD"), "ref: refs/heads/main\n", 0o600);
      writeExclusive(join(gitDir, "config"), BOT_GIT_CONFIG, 0o600);
      return { dir, gitDir };
    } catch (err) {
      fs.rmSync(dir, { recursive: true, force: true });
      throw err;
    }
  }

  // Runs fn with a throwaway bot-owned git dir that views the clone's work
  // tree. Config, attributes (info/), refs and HEAD all come from the bot
  // dir; objects the clone already has are read through an alternate, and
  // new ones are written to the bot dir. Used for every call that hashes or
  // writes work-tree files, where a filter driver would run (N-2 filter half).
  async function withView(fn) {
    const view = makeBotGitDir("view-");
    try {
      return await fn(view);
    } finally {
      fs.rmSync(view.dir, { recursive: true, force: true });
    }
  }

  function viewEnv(view, indexFile = join(view.gitDir, "index")) {
    return {
      GIT_DIR: view.gitDir,
      GIT_WORK_TREE: cloneDir,
      GIT_INDEX_FILE: indexFile,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: cloneObjects,
    };
  }

  // Resets the clone's work tree to `sha` and removes everything untracked,
  // from a view. The clone's index is replaced, never parsed: it is a file
  // the task could have crafted.
  async function resetWorkTree(view, sha) {
    fs.rmSync(cloneIndex, { force: true });
    const env = viewEnv(view, cloneIndex);
    await git(["reset", "--hard", sha], { extraEnv: env });
    await git(["clean", "-ffdx", ...KEEP_FAKES], { extraEnv: env });
  }

  // Stages the whole work tree on top of baseSha in a bot-owned index.
  async function stageOnBase(view, baseSha, objectsEnv) {
    const env = { ...objectsEnv, GIT_DIR: view.gitDir, GIT_WORK_TREE: cloneDir, GIT_INDEX_FILE: join(view.gitDir, "index") };
    await git(["read-tree", baseSha], { extraEnv: env });
    await git(["add", "-A"], { extraEnv: env });
    return env;
  }

  // Copies baseSha's commit and tree, and nothing else, from the clone into
  // the bot-owned push dir. pack-objects reads the clone's store (which a
  // missed process could have filled with substituted objects: git does not
  // hash-check a normal read); index-pack --strict then recomputes the name
  // of every object from its content and checks every link. An object whose
  // content does not match its name lands under a different name, so the
  // checked commit or tree is missing and the push fails closed (NEW-1).
  // The pack's own .idx/.rev, written from the unverified read, are never
  // moved into the push dir.
  async function importBase(push, baseSha) {
    const gitDir = push.gitDir;
    // Shallow at baseSha: only its commit and tree are packed, not history.
    writeExclusive(join(gitDir, "shallow"), `${baseSha}\n`, 0o600);
    const importDir = join(push.dir, "import");
    fs.mkdirSync(importDir, { mode: 0o700 });
    const { stdout } = await git(["pack-objects", "--revs", "--quiet", join(importDir, "base")], {
      extraEnv: { GIT_DIR: gitDir, GIT_OBJECT_DIRECTORY: cloneObjects },
      cwd: gitDir,
      input: `${baseSha}\n`,
    });
    const name = String(stdout ?? "").trim();
    if (!PACK_NAME_RE.test(name)) throw new Error("unexpected pack name");
    const pack = join(gitDir, "objects", "pack", `pack-${name}.pack`);
    fs.renameSync(join(importDir, `base-${name}.pack`), pack);
    fs.rmSync(importDir, { recursive: true, force: true });
    await git(["index-pack", "--strict", pack], { extraEnv: { GIT_DIR: gitDir }, cwd: gitDir });
  }

  function writeAskpass(push, token) {
    const tokenFile = join(push.dir, "token");
    const helper = join(push.dir, "askpass.sh");
    writeExclusive(tokenFile, `${token}\n`, 0o600);
    writeExclusive(helper, ASKPASS_SCRIPT, 0o700);
    return {
      GIT_DIR: push.gitDir,
      GIT_ASKPASS: helper,
      CODE_TASK_ASKPASS_TOKEN_FILE: tokenFile,
      GIT_TERMINAL_PROMPT: "0",
    };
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
    // Removes bot-owned dirs (push token dirs, views) a crash or forced exit
    // left behind (their finally never ran). Called once at startup, before
    // any task.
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
        if (!BOT_DIR_PREFIXES.some((prefix) => entry.startsWith(prefix))) continue;
        fs.rmSync(join(secretDir, entry), { recursive: true, force: true });
        removed.push(entry);
      }
      return removed;
    },

    async prepare() {
      sanitizeGitDir();
      await removeNestedGit();
      const baseSha = await withView(async (view) => {
        // The fetch runs from the view: the URL is built here and no clone
        // config applies (insteadOf, protocol.*.allow). Fetched objects go to
        // the clone's store, which the task's own git needs.
        const fetchEnv = { GIT_DIR: view.gitDir, GIT_OBJECT_DIRECTORY: cloneObjects };
        // Seed the view with the clone's HEAD (the last base) so the fetch
        // only downloads what is new. Only a negotiation hint: the result
        // below comes from the remote.
        const known = await git(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]).then(
          ({ stdout }) => stdout.trim(),
          () => "",
        );
        if (SHA_RE.test(known)) {
          await git(["update-ref", DEVELOP_REF, known], { extraEnv: fetchEnv, cwd: view.gitDir });
        }
        await git(
          ["fetch", "--no-tags", `https://github.com/${repo}.git`, `+refs/heads/develop:${DEVELOP_REF}`],
          { extraEnv: fetchEnv, cwd: view.gitDir },
        );
        const { stdout } = await git(["rev-parse", "--verify", `${DEVELOP_REF}^{commit}`], {
          extraEnv: fetchEnv,
          cwd: view.gitDir,
        });
        const sha = stdout.trim();
        if (!SHA_RE.test(sha)) throw new Error("unexpected develop sha");
        // No git writes a ref in the clone (NEW-A): a ref update there
        // appends to an existing reflog even with logAllRefUpdates off, and
        // a missed process can re-plant .git/logs/HEAD as a symlink to a
        // host file after sanitizing, with a re-planted user.name as the
        // appended text. The clone's HEAD is detached at the base instead,
        // written by the bot: the old file or symlink is removed and "wx"
        // refuses to write through anything planted in between.
        const head = join(cloneGitDir, "HEAD");
        fs.rmSync(head, { force: true });
        writeExclusive(head, `${sha}\n`, 0o644);
        await resetWorkTree(view, sha);
        return sha;
      });
      for (const name of ["settings.json", "settings.local.json"]) {
        // lstat so a dangling symlink still counts as present.
        if (lstatOrNull(join(cloneDir, ".claude", name))) {
          throw new Error("project settings present");
        }
      }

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
      return { baseSha };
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

    // Advisory views for the confirm step; the push re-checks on its own.
    async changedEntries(baseSha) {
      if (typeof baseSha !== "string" || !SHA_RE.test(baseSha)) throw new Error("invalid base sha");
      sanitizeGitDir();
      return withView(async (view) => {
        const env = await stageOnBase(view, baseSha, { GIT_ALTERNATE_OBJECT_DIRECTORIES: cloneObjects });
        const { stdout } = await git(["diff", "--cached", "--raw", "-z", "-M", "--no-abbrev", baseSha], { extraEnv: env });
        return parseRawDiff(stdout);
      });
    },

    async diffStat(baseSha) {
      if (typeof baseSha !== "string" || !SHA_RE.test(baseSha)) throw new Error("invalid base sha");
      sanitizeGitDir();
      return withView(async (view) => {
        const env = await stageOnBase(view, baseSha, { GIT_ALTERNATE_OBJECT_DIRECTORIES: cloneObjects });
        const { stdout } = await git(["diff", "--cached", "--stat", baseSha], { extraEnv: env });
        return stdout;
      });
    },

    async discard() {
      sanitizeGitDir();
      await removeNestedGit();
      // Reading HEAD runs nothing; the reset and clean run from a view.
      const { stdout } = await git(["rev-parse", "--verify", "HEAD^{commit}"]);
      const sha = stdout.trim();
      if (!SHA_RE.test(sha)) throw new Error("unexpected head sha");
      await withView((view) => resetWorkTree(view, sha));
    },

    // ensureNoStrays(step) must resolve only when no sandboxed process is
    // left: it runs right before the commit and right before the push, so
    // nothing races the unsandboxed git calls (I-2).
    //
    // The commit is built and pushed in a bot-owned git dir with its own
    // object store and no alternates (NEW-1): baseSha's commit and tree are
    // copied in and hash-verified, the work tree is staged there with the
    // bot's config (no filters), and the forbidden-path check runs there on
    // the pinned commit. The clone's index, HEAD, refs, config and object
    // store play no part in what is checked or pushed.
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
      const push = makeBotGitDir("push-");
      try {
        await importBase(push, baseSha);
        // From here no call names the clone's object store.
        const env = await stageOnBase(push, baseSha, {});
        const { stdout: staged } = await git(["diff", "--cached", "--raw", "-z", "-M", "--no-abbrev", baseSha], { extraEnv: env });
        checkEntries(parseRawDiff(staged));
        const { stdout: treeOut } = await git(["write-tree"], { extraEnv: env });
        const tree = treeOut.trim();
        if (!SHA_RE.test(tree)) throw new Error("unexpected tree sha");
        const { stdout: commitOut } = await git(
          [
            "-c", "user.name=teamyg-bot",
            "-c", "user.email=bot@teamyg.invalid",
            "commit-tree", tree, "-p", baseSha, "-m", message,
          ],
          { extraEnv: env },
        );
        const sha = commitOut.trim();
        if (!SHA_RE.test(sha)) throw new Error("unexpected commit sha");

        // Check exactly what is pushed: the pinned commit, read back from
        // the push dir. Its tree must be the tree checked above, its only
        // parent baseSha, and its diff against baseSha must pass again.
        const pinned = { GIT_DIR: push.gitDir };
        const { stdout: header } = await git(["cat-file", "commit", sha], { extraEnv: pinned, cwd: push.gitDir });
        const lines = header.split("\n");
        if (lines[0] !== `tree ${tree}`) throw new Error("unexpected commit tree");
        if (lines[1] !== `parent ${baseSha}` || !lines[2]?.startsWith("author ")) {
          throw new Error("unexpected commit parent");
        }
        const { stdout: committed } = await git(["diff", "--raw", "-z", "-M", "--no-abbrev", baseSha, sha], {
          extraEnv: pinned,
          cwd: push.gitDir,
        });
        checkEntries(parseRawDiff(committed));

        await ensureNoStrays("push");
        const pushEnv = writeAskpass(push, token);
        try {
          // Explicit URL built here, never a remote name; run from the
          // bot-owned git dir so no clone config or object applies.
          await git(
            [...PUSH_SAFETY_ARGS, "push", `https://github.com/${repo}.git`, `${sha}:refs/heads/${branch}`],
            { extraEnv: pushEnv, cwd: push.gitDir },
          );
        } catch (err) {
          // The token is not in argv, but scrub in case git ever echoes it.
          const scrub = (text) => String(text ?? "").split(token).join("***");
          throw new Error(`git push failed (code ${err?.code ?? "unknown"}): ${scrub(err?.stderr).trim()}`);
        }
        return { headSha: sha };
      } finally {
        fs.rmSync(push.dir, { recursive: true, force: true });
      }
    },
  };
}

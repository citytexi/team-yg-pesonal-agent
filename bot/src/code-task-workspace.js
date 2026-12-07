import nodeFs from "node:fs";
import { join } from "node:path";
import { parseRawDiff, findViolations } from "./code-task-paths.js";

const BRANCH_RE = /^bot\/[0-9]{8}-[a-z0-9]{8}$/;
const SHA_RE = /^[0-9a-f]{40}$/;
const KEEP_FAKES = ["-e", "local.properties", "-e", "app/google-services.json"];
// Fully qualified: a planted tag or branch named "origin/develop" must not shadow it.
const DEVELOP_REF = "refs/remotes/origin/develop";
const DUMMY_PACKAGE = "com.teamyg.parfait";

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
  fs = nodeFs,
}) {
  // Isolate the owner's git config: no global hooks, credential helpers,
  // signing or identity can apply to bot commits and pushes.
  const gitEnv = { ...env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  // .git/hooks is writable by the task's file tools, so hooks are off on every call.
  const git = (args) =>
    execFile("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd: cloneDir, env: gitEnv });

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
    const config = join(gitDir, "config");
    fs.rmSync(config, { force: true });
    fs.writeFileSync(config, gitConfig(repo));
    for (const rel of [
      "hooks",
      "info/attributes",
      "objects/info/alternates",
      "objects/info/http-alternates",
      "config.worktree",
      "commondir",
    ]) {
      fs.rmSync(join(gitDir, rel), { recursive: true, force: true });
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
    async prepare() {
      sanitizeGitDir();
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
      await git(["reset", "--hard"]);
      await clean();
    },

    async commitAndPush({ branch, message, token, baseSha }) {
      if (typeof branch !== "string" || !BRANCH_RE.test(branch)) {
        throw new Error("refusing to push a non-bot branch");
      }
      if (typeof token !== "string" || token === "") {
        throw new Error("missing push token");
      }
      if (typeof baseSha !== "string" || !SHA_RE.test(baseSha)) {
        throw new Error("invalid base sha");
      }
      sanitizeGitDir();
      // Re-root on baseSha and re-check the staged tree, so the pushed commit
      // always has parent baseSha whatever history the task created.
      await git(["reset", "--soft", baseSha]);
      await git(["add", "-A"]);
      const { stdout: raw } = await git(["diff", "--cached", "--raw", "-z", "-M", "--no-abbrev", baseSha]);
      const entries = parseRawDiff(raw);
      const violations = findViolations(entries);
      if (violations.length > 0) throw new Error(`forbidden changes: ${violations.join("; ")}`);
      if (entries.length === 0) throw new Error("no changes");
      await git([
        "-c", "user.name=teamyg-bot",
        "-c", "user.email=bot@teamyg.invalid",
        "-c", "commit.gpgsign=false",
        "commit", "-m", message,
      ]);
      const { stdout } = await git(["rev-parse", "HEAD"]);
      const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
      const header = `AUTHORIZATION: basic ${basic}`;
      try {
        // The token lives only in this one process's argv; never in config or files.
        await git([
          "-c", "credential.helper=",
          "-c", `http.https://github.com/.extraheader=${header}`,
          "push",
          `https://github.com/${repo}.git`,
          `HEAD:refs/heads/${branch}`,
        ]);
      } catch (err) {
        // execFile errors embed the full argv, which includes the token.
        const scrub = (text) =>
          String(text ?? "")
            .split(header).join("***")
            .split(basic).join("***")
            .split(token).join("***");
        throw new Error(`git push failed (code ${err?.code ?? "unknown"}): ${scrub(err?.stderr).trim()}`);
      }
      return { headSha: stdout.trim() };
    },
  };
}

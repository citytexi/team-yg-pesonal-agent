import nodeFs from "node:fs";
import { join } from "node:path";
import { parseRawDiff } from "./code-task-paths.js";

const BRANCH_RE = /^bot\/[0-9]{8}-[a-z0-9]{8}$/;
const KEEP_FAKES = ["-e", "local.properties", "-e", "app/google-services.json"];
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
  const git = (args) => execFile("git", args, { cwd: cloneDir, env: gitEnv });

  async function clean() {
    await git(["clean", "-fdx", ...KEEP_FAKES]);
  }

  return {
    async prepare() {
      await git(["fetch", "origin", "develop"]);
      await git(["checkout", "-B", "bot-work", "origin/develop"]);
      await git(["reset", "--hard", "origin/develop"]);
      await clean();
      for (const name of ["settings.json", "settings.local.json"]) {
        if (fs.existsSync(join(cloneDir, ".claude", name))) {
          throw new Error("project settings present");
        }
      }
      const { stdout } = await git(["rev-parse", "origin/develop"]);

      fs.writeFileSync(
        join(cloneDir, "local.properties"),
        `KAKAO_NATIVE_APP_KEY=dummy\nsdk.dir=${androidSdk}\n`,
      );
      fs.mkdirSync(join(cloneDir, "app"), { recursive: true });
      fs.writeFileSync(join(cloneDir, "app", "google-services.json"), dummyGoogleServices());

      fs.rmSync(join(gradleHome, "init.d"), { recursive: true, force: true });
      fs.mkdirSync(gradleHome, { recursive: true });
      fs.writeFileSync(join(gradleHome, "gradle.properties"), botGradleProperties(toolchainJdk));
      return { baseSha: stdout.trim() };
    },

    readPrTemplate() {
      try {
        return fs.readFileSync(join(cloneDir, ".github", "PULL_REQUEST_TEMPLATE.md"), "utf8");
      } catch (err) {
        if (err?.code === "ENOENT") return null;
        throw err;
      }
    },

    async changedEntries(baseSha) {
      await git(["add", "-A", "-N"]);
      const { stdout } = await git(["diff", "--raw", "-z", "-M", "--no-abbrev", baseSha]);
      return parseRawDiff(stdout);
    },

    async diffStat(baseSha) {
      const { stdout } = await git(["diff", "--stat", baseSha]);
      return stdout;
    },

    async discard() {
      await git(["reset", "--hard"]);
      await clean();
    },

    async commitAndPush({ branch, message, token }) {
      if (typeof branch !== "string" || !BRANCH_RE.test(branch)) {
        throw new Error("refusing to push a non-bot branch");
      }
      if (typeof token !== "string" || token === "") {
        throw new Error("missing push token");
      }
      await git(["add", "-A"]);
      await git([
        "-c", "user.name=teamyg-bot",
        "-c", "user.email=bot@teamyg.invalid",
        "-c", "commit.gpgsign=false",
        "-c", "core.hooksPath=/dev/null",
        "commit", "-m", message,
      ]);
      const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
      // The token lives only in this one process's argv; never in config or files.
      await git([
        "-c", "credential.helper=",
        "-c", "core.hooksPath=/dev/null",
        "-c", `http.https://github.com/.extraheader=AUTHORIZATION: basic ${basic}`,
        "push",
        `https://github.com/${repo}.git`,
        `HEAD:refs/heads/${branch}`,
      ]);
      const { stdout } = await git(["rev-parse", "HEAD"]);
      return { headSha: stdout.trim() };
    },
  };
}

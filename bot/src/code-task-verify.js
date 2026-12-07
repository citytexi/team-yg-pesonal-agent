import { spawn as nodeSpawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";

// Only the end of a 20-minute gradle run is useful to a reader. Keeping the
// whole log would grow without bound, so older output is dropped as it comes.
const TAIL_CHARS = 3000;

const GRADLE_ARGS = [
  "--no-daemon",
  "-Pkotlin.compiler.execution.strategy=in-process",
  "ktlintCheck",
  "test",
  "assembleAllDebugAndroidTest",
  "--continue",
];

function defaultKillGroup(pid) {
  process.kill(-pid, "SIGKILL");
}

// Runs the gradle checks for a code task inside srt. The child is detached so
// that one kill reaches the whole process group, gradle daemons included.
export function createVerifier({
  srtBin,
  srtSettingsFile,
  cloneDir,
  env,
  timeoutMs,
  spawn = nodeSpawn,
  killGroup = defaultKillGroup,
}) {
  function verify({ signal } = {}) {
    return new Promise((resolve) => {
      if (signal?.aborted) {
        resolve({ ok: false, reason: "aborted", tail: "" });
        return;
      }

      let child;
      try {
        child = spawn(
          srtBin,
          ["--settings", srtSettingsFile, "--", "./gradlew", ...GRADLE_ARGS],
          {
            cwd: cloneDir,
            env,
            detached: true,
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
      } catch (error) {
        resolve({ ok: false, reason: "failed", tail: String(error?.message ?? error) });
        return;
      }

      let buffer = "";
      let settled = false;
      const outDecoder = new StringDecoder("utf8");
      const errDecoder = new StringDecoder("utf8");

      const append = (text) => {
        buffer += text;
        if (buffer.length > TAIL_CHARS) {
          buffer = buffer.slice(-TAIL_CHARS);
          // Do not start the kept text with half of a surrogate pair.
          if (/^[\uDC00-\uDFFF]/.test(buffer)) buffer = buffer.slice(1);
        }
      };

      const reapGroup = () => {
        if (child.pid === undefined) return;
        try {
          killGroup(child.pid);
        } catch {
          // The group may already be gone (ESRCH). Nothing left to reap.
        }
      };

      const finish = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolve(result);
      };

      // Timeout and abort kill the group now. The exit handler reaps once more
      // in case anything survived.
      const cancel = (reason) => {
        reapGroup();
        finish({ ok: false, reason, tail: buffer });
      };

      const timer = setTimeout(() => cancel("timeout"), timeoutMs);
      const onAbort = () => cancel("aborted");
      signal?.addEventListener("abort", onAbort, { once: true });

      child.stdout.on("data", (chunk) => append(typeof chunk === "string" ? chunk : outDecoder.write(chunk)));
      child.stderr.on("data", (chunk) => append(typeof chunk === "string" ? chunk : errDecoder.write(chunk)));

      child.on("error", (error) => {
        finish({ ok: false, reason: "failed", tail: String(error?.message ?? error) });
      });

      // 'exit' rather than 'close': a leftover grandchild can keep the pipes
      // open, and 'close' would then wait for the timeout. The reap below
      // closes those pipes.
      child.on("exit", (code) => {
        reapGroup();
        append(outDecoder.end());
        append(errDecoder.end());
        if (code === 0) {
          finish({ ok: true });
          return;
        }
        finish({ ok: false, reason: "failed", tail: buffer });
      });
    });
  }

  return { verify };
}

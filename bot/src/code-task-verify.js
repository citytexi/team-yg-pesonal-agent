import { spawn as nodeSpawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";

// Only the end of a 20-minute gradle run is useful to a reader. Keeping the
// whole log would grow without bound, so older output is dropped as it comes.
const TAIL_CHARS = 3000;

// After 'exit', output can still be in flight on the pipes. This is how long
// to wait for 'close' before giving up on the rest of the output.
const CLOSE_GRACE_MS = 2000;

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
  graceMs = CLOSE_GRACE_MS,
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
      let exited = null;
      let graceTimer = null;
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
        clearTimeout(graceTimer);
        signal?.removeEventListener("abort", onAbort);
        resolve(result);
      };

      // Timeout and abort kill the group now. The bound covers the whole wait,
      // including the grace period after 'exit'.
      const cancel = (reason) => {
        reapGroup();
        finish({ ok: false, reason, tail: buffer });
      };

      // Runs once the pipes are closed, or once the grace period has run out.
      const conclude = () => {
        append(outDecoder.end());
        append(errDecoder.end());
        if (exited?.code === 0) {
          finish({ ok: true });
          return;
        }
        finish({ ok: false, reason: "failed", tail: buffer });
      };

      const timer = setTimeout(() => cancel("timeout"), timeoutMs);
      const onAbort = () => cancel("aborted");
      signal?.addEventListener("abort", onAbort, { once: true });

      child.stdout.on("data", (chunk) => append(typeof chunk === "string" ? chunk : outDecoder.write(chunk)));
      child.stderr.on("data", (chunk) => append(typeof chunk === "string" ? chunk : errDecoder.write(chunk)));

      child.on("error", (error) => {
        reapGroup();
        finish({ ok: false, reason: "failed", tail: String(error?.message ?? error) });
      });

      // Output can still arrive between 'exit' and 'close'. Reaping the group
      // here closes the pipes a grandchild may hold open, so 'close' follows.
      // The grace timer covers a 'close' that never comes.
      child.on("exit", (code, exitSignal) => {
        exited = { code, signal: exitSignal };
        reapGroup();
        graceTimer = setTimeout(conclude, graceMs);
      });

      child.on("close", (code, closeSignal) => {
        exited ??= { code, signal: closeSignal };
        conclude();
      });
    });
  }

  return { verify };
}

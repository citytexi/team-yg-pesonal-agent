import { openSync, writeSync, closeSync, readFileSync, renameSync, unlinkSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";

// Machine-wide lock for code tasks: at most one code task runs at a time
// across all Discord threads. The lock is a file created with O_EXCL ("wx"),
// so the create is atomic even across processes.
//
// The file must live outside CODE_TASK_HOME (spec 5.1: bot/data/code-task/):
// sandboxed code could otherwise delete it, read the requester id, or plant
// symlinks for the bot's unsandboxed writes to follow.

/**
 * Bot-owned state for code tasks (lock, push credentials), under bot/data/.
 * Inside the bot repo, which is a protected path: the sandbox can neither
 * read nor write it, and .gitignore keeps it out of commits.
 */
export function codeTaskStateDir(botRoot) {
  return join(botRoot, "data", "code-task");
}

function readHolder(filePath) {
  let text;
  try {
    text = readFileSync(filePath, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return { missing: true };
    throw error;
  }
  try {
    return { holder: JSON.parse(text) };
  } catch {
    return { corrupt: true };
  }
}

function removeIfExists(filePath) {
  try {
    unlinkSync(filePath);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

export function createCodeTaskLock({ filePath, now = () => Date.now() }) {
  // "wx" makes the create atomic, but the JSON is written after the create, so
  // a reader in that short window can see an empty file. current() maps that
  // to null, and acquire() reports it as a corrupt holder.
  const writeNew = (holder) => {
    const fd = openSync(filePath, "wx", 0o600);
    try {
      writeSync(fd, JSON.stringify(holder));
    } finally {
      closeSync(fd);
    }
  };

  const current = () => {
    const result = readHolder(filePath);
    return result.holder ?? null;
  };

  return {
    acquire({ jobId, userId, threadId }) {
      const holder = { jobId, userId, threadId, stage: "plan", startedAt: now() };
      for (;;) {
        try {
          writeNew(holder);
        } catch (error) {
          if (error.code !== "EEXIST") throw error;
          const existing = readHolder(filePath);
          // The holder was released between our open and read: try again.
          if (existing.missing) continue;
          return { ok: false, holder: existing.holder ?? { corrupt: true } };
        }

        // The thread is opened after the lock is taken, so its id arrives
        // through update(); only threadId may be changed this way.
        const update = (stage, { threadId } = {}) => {
          const next = { ...holder, stage };
          if (threadId !== undefined) next.threadId = threadId;
          // Random name and "wx": never write through a planted file or symlink.
          const tmpPath = `${filePath}.${randomBytes(8).toString("hex")}.tmp`;
          const fd = openSync(tmpPath, "wx", 0o600);
          try {
            writeSync(fd, JSON.stringify(next));
          } finally {
            closeSync(fd);
          }
          renameSync(tmpPath, filePath);
          holder.stage = next.stage;
          holder.threadId = next.threadId;
        };

        const release = () => {
          const existing = readHolder(filePath);
          if (existing.holder?.jobId === jobId) removeIfExists(filePath);
        };

        return { ok: true, update, release };
      }
    },

    current,

    recoverStale() {
      const result = readHolder(filePath);
      if (result.missing) return null;
      removeIfExists(filePath);
      if (result.corrupt) return { corrupt: true };
      return result.holder;
    },
  };
}

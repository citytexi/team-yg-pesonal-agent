import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

// Gradle dependency hosts. Measured on the host; adjust from `srt --debug`
// logs when a build fails on a blocked domain.
export const DEFAULT_ALLOWED_DOMAINS = [
  "repo.maven.apache.org",
  "repo1.maven.org",
  "dl.google.com",
  "maven.google.com",
  "plugins.gradle.org",
  "services.gradle.org",
  "downloads.gradle.org",
  // plugins.gradle.org serves plugin artifacts from this host.
  "plugins-artifacts.gradle.org",
  // Kakao SDK repository declared in settings.gradle.kts.
  "devrepo.kakao.com",
  // services.gradle.org redirects wrapper distributions to GitHub releases.
  "github.com",
  "release-assets.githubusercontent.com",
];

// Home directories that hold credentials or run code with the owner's full
// rights (gradle init scripts, Claude settings). A read root may not equal,
// contain, or sit inside any of them.
const FORBIDDEN_HOME_DIRS = [".gradle", ".ssh", ".claude", ".config"];

function expandHome(path) {
  if (path === "~") return homedir();
  if (path.startsWith("~/")) return join(homedir(), path.slice(2));
  return path;
}

function isUnder(path, root) {
  return path === root || path.startsWith(root === "/" ? "/" : `${root}/`);
}

function overlaps(a, b) {
  return isUnder(a, b) || isUnder(b, a);
}

// protectedPaths are the bot's own paths (repo root, settings dir). Opening one
// to the sandbox would expose bot/.env and let sandboxed code edit bot code or
// sandbox settings that later run outside the sandbox.
function checkedRoot(path, protectedPaths) {
  const absolute = resolve(expandHome(path));
  for (const name of FORBIDDEN_HOME_DIRS) {
    if (overlaps(absolute, join(homedir(), name))) {
      throw new Error(`forbidden read root: ${path}`);
    }
  }
  for (const guarded of protectedPaths) {
    if (overlaps(absolute, resolve(expandHome(guarded)))) {
      throw new Error(`protected path: ${path} overlaps ${guarded}`);
    }
  }
  return absolute;
}

// Deny the whole home and reopen only what the build needs: an allow list
// does not miss a new secret file the way a deny list would.
// protectedPaths is required: an empty default would fail open.
function sandboxBody({ codeTaskHome, readRoots, allowedDomains, protectedPaths }) {
  if (!Array.isArray(protectedPaths) || protectedPaths.length === 0) {
    throw new Error("protectedPaths is required");
  }
  const check = (path) => checkedRoot(path, protectedPaths);
  const home = check(codeTaskHome);
  const guarded = protectedPaths.map((path) => resolve(expandHome(path)));
  return {
    filesystem: {
      // Protected paths are denied by name too, so bot state (lock, push
      // token) stays unreadable even when the bot repo is outside home.
      denyRead: ["~/", ...guarded],
      allowRead: [home, ...readRoots.map(check)],
      allowWrite: [home],
      // srt rejects a settings file without this list.
      denyWrite: [],
    },
    // Gradle talks to its test worker JVMs over loopback TCP.
    network: { allowedDomains: [...allowedDomains], deniedDomains: [], allowLocalBinding: true },
  };
}

export function buildSrtSettings(input) {
  return sandboxBody(input);
}

export function buildClaudeSettings(input) {
  return {
    sandbox: {
      enabled: true,
      failIfUnavailable: true,
      allowUnsandboxedCommands: false,
      // Defaults to false since CLI 2.1.324; without it dontAsk rejects even
      // sandboxed `./gradlew` calls.
      autoAllowBashIfSandboxed: true,
      ...sandboxBody(input),
    },
    permissions: {
      allow: ["Edit(*)", "Write(*)"],
      deny: ["Bash(git commit:*)", "Bash(git push:*)"],
      blockWritesOutsideWorkingDirectories: true,
      // blockReadsOutsideWorkingDirectories stays unset: it would stop
      // sandboxed Bash from reading the bot gradle home and the Android SDK.
    },
  };
}

export function writeSettingsFile(path, object) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(object, null, 2)}\n`, { mode: 0o600 });
  // The mode option only applies when the file is created.
  chmodSync(path, 0o600);
}

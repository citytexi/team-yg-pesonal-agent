import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_ALLOWED_DOMAINS,
  buildClaudeSettings,
  buildSrtSettings,
  writeSettingsFile,
} from "../src/code-task-sandbox.js";

const HOME = homedir();
const REPO_ROOT = join(HOME, "Documents/work_station/mashup/team-yg-pesonal-agent");
const SETTINGS_DIR = join(HOME, ".teamyg-bot");
const INPUT = {
  codeTaskHome: join(HOME, "teamyg-bot-work"),
  readRoots: ["/Library/Java/JavaVirtualMachines/zulu-17.jdk/Contents/Home", join(HOME, "Library/Android/sdk")],
  allowedDomains: DEFAULT_ALLOWED_DOMAINS,
  protectedPaths: [REPO_ROOT, SETTINGS_DIR],
};
const FORBIDDEN = [".gradle", ".ssh", ".claude"].map((name) => join(HOME, name));

function isUnder(path, root) {
  return path === root || path.startsWith(root.endsWith("/") ? root : `${root}/`);
}

test("srt 설정은 홈 전체와 보호 경로를 막고 작업 홈만 다시 연다", () => {
  const { filesystem } = buildSrtSettings(INPUT);
  assert.deepEqual(filesystem.denyRead, ["~/", REPO_ROOT, SETTINGS_DIR]);
  assert.ok(filesystem.allowRead.includes(INPUT.codeTaskHome));
  for (const root of INPUT.readRoots) assert.ok(filesystem.allowRead.includes(root));
  assert.ok(filesystem.allowWrite.length > 0);
  for (const path of filesystem.allowWrite) assert.ok(isUnder(path, INPUT.codeTaskHome), path);
});

test("srt 설정은 루프백 바인딩을 켜고 허용 도메인을 그대로 쓴다", () => {
  const { network } = buildSrtSettings(INPUT);
  assert.equal(network.allowLocalBinding, true);
  assert.deepEqual(network.allowedDomains, DEFAULT_ALLOWED_DOMAINS);
});

// srt rejects a settings file that omits these lists.
test("srt 설정은 srt가 요구하는 빈 거부 목록을 둔다", () => {
  const { filesystem, network } = buildSrtSettings(INPUT);
  assert.deepEqual(filesystem.denyWrite, []);
  assert.deepEqual(network.deniedDomains, []);
});

test("claude 설정은 샌드박스를 강제하고 우회를 두지 않는다", () => {
  const { sandbox } = buildClaudeSettings(INPUT);
  assert.equal(sandbox.enabled, true);
  assert.equal(sandbox.failIfUnavailable, true);
  assert.equal(sandbox.allowUnsandboxedCommands, false);
  assert.equal(sandbox.autoAllowBashIfSandboxed, true);
  assert.equal(sandbox.excludedCommands, undefined);
  assert.deepEqual(sandbox.filesystem, buildSrtSettings(INPUT).filesystem);
  assert.deepEqual(sandbox.network, buildSrtSettings(INPUT).network);
});

test("claude 설정은 편집만 자동 승인하고 커밋·push를 거부한다", () => {
  const { permissions } = buildClaudeSettings(INPUT);
  assert.deepEqual(permissions.allow, ["Edit(*)", "Write(*)"]);
  assert.ok(permissions.deny.includes("Bash(git push:*)"));
  assert.ok(permissions.deny.includes("Bash(git commit:*)"));
  assert.equal(permissions.blockWritesOutsideWorkingDirectories, true);
  assert.equal(permissions.blockReadsOutsideWorkingDirectories, undefined);
});

test("두 설정 모두 비밀값 디렉토리를 읽기·쓰기에 열지 않는다", () => {
  for (const build of [buildSrtSettings, (input) => buildClaudeSettings(input).sandbox]) {
    const { filesystem } = build(INPUT);
    for (const path of [...filesystem.allowRead, ...filesystem.allowWrite]) {
      for (const forbidden of FORBIDDEN) {
        assert.ok(!isUnder(path, forbidden) && !isUnder(forbidden, path), `${path} exposes ${forbidden}`);
      }
    }
  }
});

test("readRoots에 금지 경로나 그 상위·하위가 있으면 예외를 던진다", () => {
  const bad = [
    join(HOME, ".gradle"),
    "~/.ssh",
    join(HOME, ".claude/projects"),
    join(HOME, ".config"),
    HOME,
    "~",
    "/Users",
    "/",
  ];
  for (const root of bad) {
    for (const build of [buildSrtSettings, buildClaudeSettings]) {
      assert.throws(() => build({ ...INPUT, readRoots: [root] }), /forbidden read root: /, root);
    }
  }
});

test("작업 홈이 금지 경로를 덮으면 예외를 던진다", () => {
  assert.throws(() => buildSrtSettings({ ...INPUT, codeTaskHome: HOME }), /forbidden read root: /);
});

const PROTECTED = INPUT;

test("보호 경로가 없거나 비면 예외를 던진다", () => {
  for (const protectedPaths of [undefined, [], "x"]) {
    for (const build of [buildSrtSettings, buildClaudeSettings]) {
      assert.throws(() => build({ ...INPUT, protectedPaths }), /protectedPaths is required/);
    }
  }
});

test("봇 상태 디렉토리(잠금·push 토큰)는 읽기 거부되고 쓰기에 열리지 않는다", () => {
  const stateDir = join(REPO_ROOT, "bot", "data", "code-task");
  for (const build of [buildSrtSettings, (input) => buildClaudeSettings(input).sandbox]) {
    const { filesystem } = build(INPUT);
    assert.ok(filesystem.denyRead.some((path) => path !== "~/" && isUnder(stateDir, path)));
    for (const path of [...filesystem.allowRead, ...filesystem.allowWrite]) {
      assert.ok(!isUnder(stateDir, path) && !isUnder(path, stateDir), path);
    }
  }
  // Outside home too: the explicit entry still covers it.
  const outside = buildSrtSettings({ ...INPUT, protectedPaths: ["/srv/bot-repo"] });
  assert.ok(outside.filesystem.denyRead.includes("/srv/bot-repo"));
});

test("작업 홈이 보호 경로와 같거나 안에 있거나 덮으면 예외를 던진다", () => {
  const bad = [
    REPO_ROOT,
    join(REPO_ROOT, "bot"),
    join(HOME, "Documents/work_station"),
    SETTINGS_DIR,
    join(SETTINGS_DIR, "work"),
  ];
  for (const codeTaskHome of bad) {
    for (const build of [buildSrtSettings, buildClaudeSettings]) {
      assert.throws(() => build({ ...PROTECTED, codeTaskHome }), /protected path: /, codeTaskHome);
    }
  }
});

test("readRoots가 보호 경로와 겹치면 예외를 던진다", () => {
  for (const root of [join(REPO_ROOT, "bot"), join(HOME, "Documents"), "~/.teamyg-bot"]) {
    for (const build of [buildSrtSettings, buildClaudeSettings]) {
      assert.throws(() => build({ ...PROTECTED, readRoots: [root] }), /protected path: /, root);
    }
  }
});

test("보호 경로의 형제 디렉토리는 허용한다", () => {
  const sibling = `${REPO_ROOT}-work`;
  assert.doesNotThrow(() => buildSrtSettings({ ...PROTECTED, codeTaskHome: sibling }));
});

test("writeSettingsFile은 상위 디렉토리를 만들고 0600으로 쓴다", () => {
  const dir = mkdtempSync(join(tmpdir(), "code-task-sandbox-"));
  try {
    const path = join(dir, "nested", "settings.json");
    writeSettingsFile(path, { a: 1 });
    assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { a: 1 });
    assert.equal(statSync(path).mode & 0o777, 0o600);
    writeSettingsFile(path, { a: 2 });
    assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { a: 2 });
    assert.equal(statSync(path).mode & 0o777, 0o600);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

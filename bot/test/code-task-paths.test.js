import { test } from "node:test";
import assert from "node:assert/strict";
import { parseRawDiff, findViolations } from "../src/code-task-paths.js";

const SHA = "a".repeat(40);
const Z = "0".repeat(40);

/** Builds one `git diff --raw -z` record. */
function rec(oldMode, newMode, status, ...paths) {
  return `:${oldMode} ${newMode} ${SHA} ${Z} ${status}\0${paths.join("\0")}\0`;
}
const modify = (p) => rec("100644", "100644", "M", p);
const violations = (text) => findViolations(parseRawDiff(text));

test("parseRawDiff: empty string gives an empty array", () => {
  assert.deepEqual(parseRawDiff(""), []);
});

test("parseRawDiff: parses modify and rename records and normalizes status to a letter", () => {
  const out = parseRawDiff(modify("a/b.kt") + rec("100644", "100644", "R087", "old.kt", "new.kt"));
  assert.deepEqual(out, [
    { status: "M", oldMode: "100644", newMode: "100644", path: "a/b.kt", oldPath: null },
    { status: "R", oldMode: "100644", newMode: "100644", path: "new.kt", oldPath: "old.kt" },
  ]);
});

test("parseRawDiff: copy (C) carries two paths", () => {
  const [e] = parseRawDiff(rec("100644", "100644", "C100", "src.kt", "dst.kt"));
  assert.equal(e.status, "C");
  assert.equal(e.oldPath, "src.kt");
  assert.equal(e.path, "dst.kt");
});

test("parseRawDiff: spaces and Korean in file names", () => {
  const [e] = parseRawDiff(modify("feature/내 폴더/파일 이름.kt"));
  assert.equal(e.path, "feature/내 폴더/파일 이름.kt");
});

test("parseRawDiff: malformed input throws", () => {
  assert.throws(() => parseRawDiff("garbage\0path\0"));
  assert.throws(() => parseRawDiff(`:100644 100644 ${SHA} ${Z} M\0`));
  assert.throws(() => parseRawDiff(`:100644 100644 ${SHA} ${Z} R100\0only-old\0`));
  assert.throws(() => parseRawDiff(`:100644 100644 ${SHA} M\0p\0`));
  assert.throws(() => parseRawDiff(modify("a.kt") + "trailing-junk\0"));
});

for (const p of [
  ".github/workflows/test.yml",
  "build-logic/x.kt",
  "gradle/libs.versions.toml",
  "feature/a/build.gradle.kts",
  "build.gradle.kts",
  "settings.gradle",
  "gradle.properties",
  "gradlew",
  "gradlew.bat",
  "local.properties",
  "app/google-services.json",
  ".claude/settings.json",
  "feature/.claude/x.md",
  "CLAUDE.md",
  "feature/a/CLAUDE.md",
]) {
  test(`forbidden path: ${p}`, () => {
    assert.deepEqual(violations(modify(p)), [`forbidden path: ${p}`]);
  });
}

test("case-insensitive (macOS)", () => {
  assert.equal(violations(modify("claude.md")).length, 1);
  assert.equal(violations(modify(".GitHub/workflows/a.yml")).length, 1);
  assert.equal(violations(modify("App/Build.Gradle.KTS")).length, 1);
});

test("ordinary source edit is not a violation", () => {
  assert.deepEqual(violations(modify("feature/a/src/main/kotlin/Foo.kt")), []);
});

test("directory rules match the first segment; look-alike names pass", () => {
  assert.deepEqual(violations(modify("feature/gradle/Foo.kt")), []);
  assert.deepEqual(violations(modify("feature/.github/Foo.kt")), []);
  assert.deepEqual(violations(modify("gradle-notes/a.md")), []);
  assert.deepEqual(violations(modify("app/mygradlew")), []);
});

test("delete is a violation", () => {
  assert.deepEqual(violations(rec("100755", "000000", "D", "gradlew")), ["forbidden path: gradlew"]);
});

test("add is a violation", () => {
  assert.deepEqual(violations(rec("000000", "100644", "A", ".github/a.yml")), [
    "forbidden path: .github/a.yml",
  ]);
});

test("renaming into and out of a forbidden path are both violations", () => {
  const into = violations(rec("100644", "100644", "R100", "docs/ci.yml", ".github/ci.yml"));
  assert.deepEqual(into, ["forbidden path: .github/ci.yml"]);
  const out = violations(rec("100644", "100644", "R100", ".github/ci.yml", "docs/ci.yml"));
  assert.deepEqual(out, ["forbidden path: .github/ci.yml"]);
});

test("symlink", () => {
  assert.deepEqual(violations(rec("000000", "120000", "A", "app/x")), ["symlink: app/x"]);
  assert.deepEqual(violations(rec("120000", "100644", "T", "app/y")), ["symlink: app/y"]);
});

test("submodule", () => {
  assert.deepEqual(violations(rec("000000", "160000", "A", "foo")), ["submodule: foo"]);
});

test("executable bit change", () => {
  assert.deepEqual(violations(rec("100644", "100755", "M", "scripts/run.sh")), [
    "mode change: scripts/run.sh",
  ]);
  assert.deepEqual(violations(rec("100755", "100644", "M", "scripts/run.sh")), [
    "mode change: scripts/run.sh",
  ]);
});

test("newly added 100755 file is a mode change", () => {
  assert.deepEqual(violations(rec("000000", "100755", "A", "tools/x.sh")), ["mode change: tools/x.sh"]);
});

test("forbidden path plus mode change keeps both lines", () => {
  assert.deepEqual(violations(rec("100644", "100755", "M", "gradlew")), [
    "forbidden path: gradlew",
    "mode change: gradlew",
  ]);
});

test("modifying a 100755 file without a mode change is not a violation", () => {
  assert.deepEqual(violations(rec("100755", "100755", "M", "tools/x.sh")), []);
});

test("copy of an executable file is a mode change", () => {
  assert.deepEqual(violations(rec("100755", "100755", "C100", "tools/a.sh", "tools/b.sh")), [
    "mode change: tools/b.sh",
  ]);
});

test("unicode case folding: long s cannot spoof a forbidden name", () => {
  assert.deepEqual(violations(modify("local.propertie\u017F")), ["forbidden path: local.propertie\u017F"]);
  assert.deepEqual(violations(modify("app/google-\u017Fervices.json")), [
    "forbidden path: app/google-\u017Fervices.json",
  ]);
});

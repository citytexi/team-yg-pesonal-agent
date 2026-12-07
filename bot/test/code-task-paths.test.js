import { test } from "node:test";
import assert from "node:assert/strict";
import { parseRawDiff, findViolations } from "../src/code-task-paths.js";

const SHA = "a".repeat(40);
const Z = "0".repeat(40);

/** `git diff --raw -z` 한 레코드를 만든다. */
function rec(oldMode, newMode, status, ...paths) {
  return `:${oldMode} ${newMode} ${SHA} ${Z} ${status}\0${paths.join("\0")}\0`;
}
const modify = (p) => rec("100644", "100644", "M", p);
const violations = (text) => findViolations(parseRawDiff(text));

test("parseRawDiff: 빈 문자열은 빈 배열", () => {
  assert.deepEqual(parseRawDiff(""), []);
});

test("parseRawDiff: 수정·이름 변경 레코드를 파싱하고 상태는 글자로 정규화한다", () => {
  const out = parseRawDiff(modify("a/b.kt") + rec("100644", "100644", "R087", "old.kt", "new.kt"));
  assert.deepEqual(out, [
    { status: "M", oldMode: "100644", newMode: "100644", path: "a/b.kt", oldPath: null },
    { status: "R", oldMode: "100644", newMode: "100644", path: "new.kt", oldPath: "old.kt" },
  ]);
});

test("parseRawDiff: 복사(C)도 경로 두 개", () => {
  const [e] = parseRawDiff(rec("100644", "100644", "C100", "src.kt", "dst.kt"));
  assert.equal(e.status, "C");
  assert.equal(e.oldPath, "src.kt");
  assert.equal(e.path, "dst.kt");
});

test("parseRawDiff: 공백·한글 파일명", () => {
  const [e] = parseRawDiff(modify("feature/내 폴더/파일 이름.kt"));
  assert.equal(e.path, "feature/내 폴더/파일 이름.kt");
});

test("parseRawDiff: 깨진 입력은 던진다", () => {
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
  test(`금지 경로: ${p}`, () => {
    assert.deepEqual(violations(modify(p)), [`forbidden path: ${p}`]);
  });
}

test("대소문자 무시 (macOS)", () => {
  assert.equal(violations(modify("claude.md")).length, 1);
  assert.equal(violations(modify(".GitHub/workflows/a.yml")).length, 1);
  assert.equal(violations(modify("App/Build.Gradle.KTS")).length, 1);
});

test("일반 소스 수정은 위반 아님", () => {
  assert.deepEqual(violations(modify("feature/a/src/main/kotlin/Foo.kt")), []);
});

test("디렉터리 규칙은 첫 세그먼트 기준, 비슷한 이름은 통과", () => {
  assert.deepEqual(violations(modify("feature/gradle/Foo.kt")), []);
  assert.deepEqual(violations(modify("feature/.github/Foo.kt")), []);
  assert.deepEqual(violations(modify("gradle-notes/a.md")), []);
  assert.deepEqual(violations(modify("app/mygradlew")), []);
});

test("삭제도 위반", () => {
  assert.deepEqual(violations(rec("100755", "000000", "D", "gradlew")), ["forbidden path: gradlew"]);
});

test("추가도 위반", () => {
  assert.deepEqual(violations(rec("000000", "100644", "A", ".github/a.yml")), [
    "forbidden path: .github/a.yml",
  ]);
});

test("이름 변경으로 금지 경로에 들어가는 것과 나오는 것 모두 위반", () => {
  const into = violations(rec("100644", "100644", "R100", "docs/ci.yml", ".github/ci.yml"));
  assert.deepEqual(into, ["forbidden path: .github/ci.yml"]);
  const out = violations(rec("100644", "100644", "R100", ".github/ci.yml", "docs/ci.yml"));
  assert.deepEqual(out, ["forbidden path: .github/ci.yml"]);
});

test("심볼릭 링크", () => {
  assert.deepEqual(violations(rec("000000", "120000", "A", "app/x")), ["symlink: app/x"]);
  assert.deepEqual(violations(rec("120000", "100644", "T", "app/y")), ["symlink: app/y"]);
});

test("서브모듈", () => {
  assert.deepEqual(violations(rec("000000", "160000", "A", "foo")), ["submodule: foo"]);
});

test("실행 비트 변경", () => {
  assert.deepEqual(violations(rec("100644", "100755", "M", "scripts/run.sh")), [
    "mode change: scripts/run.sh",
  ]);
  assert.deepEqual(violations(rec("100755", "100644", "M", "scripts/run.sh")), [
    "mode change: scripts/run.sh",
  ]);
});

test("새로 추가된 100755 파일도 mode change", () => {
  assert.deepEqual(violations(rec("000000", "100755", "A", "tools/x.sh")), ["mode change: tools/x.sh"]);
});

test("금지 경로 + 모드 변경은 두 줄 모두 남긴다", () => {
  assert.deepEqual(violations(rec("100644", "100755", "M", "gradlew")), [
    "forbidden path: gradlew",
    "mode change: gradlew",
  ]);
});

test("모드가 같은 100755 수정은 위반 아님", () => {
  assert.deepEqual(violations(rec("100755", "100755", "M", "tools/x.sh")), []);
});

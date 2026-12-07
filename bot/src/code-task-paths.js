// 코드 작업 diff 의 금지 경로 검사. 모델이 CI·빌드 스크립트·에이전트 설정을 건드리면
// 권한을 가진 채 실행될 수 있으므로, 위반이 하나라도 있으면 호출자가 PR 없이 중단한다.
// glob 라이브러리 없이 경로 세그먼트 비교만 쓴다. 호스트가 macOS(대소문자 무시)라 소문자로 비교한다.

const REGULAR_MODES = new Set(["100644", "100755"]);
const SYMLINK_MODE = "120000";
const SUBMODULE_MODE = "160000";

// 첫 세그먼트가 이 이름이면 금지.
const FORBIDDEN_FIRST_SEGMENTS = new Set([".github", "build-logic", "gradle"]);
// 어느 깊이의 세그먼트든 이 이름이면 금지.
const FORBIDDEN_ANY_SEGMENTS = new Set([".claude"]);
// 파일 이름(마지막 세그먼트)이 이 값이면 금지.
const FORBIDDEN_BASENAMES = new Set([
  "gradle.properties",
  "gradlew",
  "gradlew.bat",
  "local.properties",
  "google-services.json",
  "claude.md",
]);
// 파일 이름이 이 접미사로 끝나면 금지.
const FORBIDDEN_BASENAME_SUFFIXES = [".gradle.kts", ".gradle"];

/**
 * `git diff --raw -z -M --no-abbrev` 출력을 파싱한다.
 * 형식이 어긋나면 던진다. 조용히 건너뛰면 금지 경로가 통과할 수 있다.
 * @param {string} text
 * @returns {Array<{status: string, oldMode: string, newMode: string, path: string, oldPath: string | null}>}
 */
export function parseRawDiff(text) {
  if (text === "") return [];
  const tokens = text.split("\0");
  if (tokens.pop() !== "") throw new Error("raw diff: NUL 로 끝나지 않는다");
  const entries = [];
  let i = 0;
  while (i < tokens.length) {
    const header = tokens[i++];
    const m = /^:(\d{6}) (\d{6}) [0-9a-f]+ [0-9a-f]+ ([A-Z])\d*$/.exec(header);
    if (!m) throw new Error(`raw diff: 헤더 형식이 아니다: ${JSON.stringify(header)}`);
    const [, oldMode, newMode, status] = m;
    const pathCount = status === "R" || status === "C" ? 2 : 1;
    const paths = tokens.slice(i, i + pathCount);
    if (paths.length < pathCount || paths.some((p) => p === "")) {
      throw new Error(`raw diff: 경로가 부족하다: ${JSON.stringify(header)}`);
    }
    i += pathCount;
    entries.push(
      pathCount === 2
        ? { status, oldMode, newMode, path: paths[1], oldPath: paths[0] }
        : { status, oldMode, newMode, path: paths[0], oldPath: null },
    );
  }
  return entries;
}

function isForbiddenPath(path) {
  const segments = path.toLowerCase().split("/");
  const base = segments[segments.length - 1];
  if (segments.length > 1 && FORBIDDEN_FIRST_SEGMENTS.has(segments[0])) return true;
  if (segments.some((s) => FORBIDDEN_ANY_SEGMENTS.has(s))) return true;
  if (FORBIDDEN_BASENAMES.has(base)) return true;
  return FORBIDDEN_BASENAME_SUFFIXES.some((suffix) => base.endsWith(suffix));
}

/**
 * 위반마다 사람이 읽을 한 줄을 돌려준다. 빈 배열이면 통과.
 * @param {Array<{status: string, oldMode: string, newMode: string, path: string, oldPath: string | null}>} entries
 * @returns {string[]}
 */
export function findViolations(entries) {
  const out = [];
  for (const e of entries) {
    const paths = e.oldPath && e.oldPath !== e.path ? [e.oldPath, e.path] : [e.path];
    for (const p of paths) {
      if (isForbiddenPath(p)) out.push(`forbidden path: ${p}`);
    }
    if (e.oldMode === SYMLINK_MODE || e.newMode === SYMLINK_MODE) out.push(`symlink: ${e.path}`);
    if (e.oldMode === SUBMODULE_MODE || e.newMode === SUBMODULE_MODE) out.push(`submodule: ${e.path}`);
    const execChanged =
      REGULAR_MODES.has(e.oldMode) && REGULAR_MODES.has(e.newMode) && e.oldMode !== e.newMode;
    const newExecutable = e.status === "A" && e.newMode === "100755";
    if (execChanged || newExecutable) out.push(`mode change: ${e.path}`);
  }
  return out;
}

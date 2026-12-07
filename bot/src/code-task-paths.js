// Forbidden-path check for code task diffs. If the model touches CI, build scripts or agent
// config, that code could later run with privileges, so any violation makes the caller abort
// without opening a PR. No glob library: path segments are compared directly. The host is macOS
// (case-insensitive FS), so paths are NFKC-normalized and lower-cased before comparing.

const REGULAR_MODES = new Set(["100644", "100755"]);
const SYMLINK_MODE = "120000";
const SUBMODULE_MODE = "160000";

// Forbidden when the first segment has this name.
const FORBIDDEN_FIRST_SEGMENTS = new Set([".github", "build-logic", "gradle"]);
// Forbidden when any segment, at any depth, has this name.
const FORBIDDEN_ANY_SEGMENTS = new Set([".claude"]);
// Forbidden when the file name (last segment) equals one of these.
const FORBIDDEN_BASENAMES = new Set([
  "gradle.properties",
  "gradlew",
  "gradlew.bat",
  "local.properties",
  "google-services.json",
  "claude.md",
]);
// Forbidden when the file name ends with one of these suffixes.
const FORBIDDEN_BASENAME_SUFFIXES = [".gradle.kts", ".gradle"];

/**
 * Parses `git diff --raw -z -M --no-abbrev` output.
 * Throws on malformed input: silently skipping a record could let a forbidden path through.
 * @param {string} text
 * @returns {Array<{status: string, oldMode: string, newMode: string, path: string, oldPath: string | null}>}
 */
export function parseRawDiff(text) {
  if (text === "") return [];
  const tokens = text.split("\0");
  if (tokens.pop() !== "") throw new Error("raw diff: does not end with NUL");
  const entries = [];
  let i = 0;
  while (i < tokens.length) {
    const header = tokens[i++];
    const m = /^:(\d{6}) (\d{6}) [0-9a-f]+ [0-9a-f]+ ([A-Z])\d*$/.exec(header);
    if (!m) throw new Error(`raw diff: not a valid header: ${JSON.stringify(header)}`);
    const [, oldMode, newMode, status] = m;
    const pathCount = status === "R" || status === "C" ? 2 : 1;
    const paths = tokens.slice(i, i + pathCount);
    if (paths.length < pathCount || paths.some((p) => p === "")) {
      throw new Error(`raw diff: missing path fields: ${JSON.stringify(header)}`);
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
  // NFKC first: it folds e.g. U+017F (long s) to "s", which a case-insensitive FS also treats as equal.
  const segments = path.normalize("NFKC").toLowerCase().split("/");
  const base = segments[segments.length - 1];
  if (segments.length > 1 && FORBIDDEN_FIRST_SEGMENTS.has(segments[0])) return true;
  if (segments.some((s) => FORBIDDEN_ANY_SEGMENTS.has(s))) return true;
  if (FORBIDDEN_BASENAMES.has(base)) return true;
  return FORBIDDEN_BASENAME_SUFFIXES.some((suffix) => base.endsWith(suffix));
}

/**
 * Returns one human-readable line per violation. An empty array means the diff passes.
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
    const newExecutable = (e.status === "A" || e.status === "C") && e.newMode === "100755";
    if (execChanged || newExecutable) out.push(`mode change: ${e.path}`);
  }
  return out;
}

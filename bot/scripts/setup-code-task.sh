#!/usr/bin/env bash
# Prepares the host for `!작업` code tasks and measures the sandbox.
#
#   JAVA_HOME=... ANDROID_HOME=... TOOLCHAIN_JDK=... bash scripts/setup-code-task.sh <CODE_TASK_HOME>
#
# TOOLCHAIN_JDK is the JDK matching the build's Java toolchain (21 today). The
# sandbox reads it in place, so gradle never downloads a toolchain from foojay.
#
# Safe to run more than once. Steps:
#   1. refuse a CODE_TASK_HOME inside this repo
#   2. clone TEAMYG-Android (or fetch develop) into CODE_TASK_HOME/clone
#   3. create the bot-only gradle and Android user homes, a JVM temp dir and the
#      preloaded byte-buddy agent (all under CODE_TASK_HOME)
#   4. write dummy local.properties and app/google-services.json (no real secrets)
#   5. write sandbox settings to ~/.teamyg-bot/ (outside the repo and CODE_TASK_HOME,
#      so code inside the sandbox cannot edit them)
#   6. run ktlintCheck, test and assembleAllDebugAndroidTest inside srt
#   7. exposure probe: a temporary JUnit test inside srt must fail to read bot/.env
#      and ~/.ssh; the test file is deleted afterwards
set -euo pipefail

CODE_TASK_HOME="${1:?usage: setup-code-task.sh <CODE_TASK_HOME>}"
: "${JAVA_HOME:?JAVA_HOME must point at the JDK used for the build}"
: "${ANDROID_HOME:?ANDROID_HOME must point at the Android SDK}"
: "${TOOLCHAIN_JDK:?TOOLCHAIN_JDK must point at the JDK for the build toolchain}"

BOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
REPO_ROOT="$(git -C "$BOT_DIR" rev-parse --show-toplevel)"
REPO_URL="https://github.com/mash-up-kr/TEAMYG-Android.git"
SETTINGS_DIR="$HOME/.teamyg-bot"
SRT="$BOT_DIR/node_modules/.bin/srt"

# Resolves a path that may not exist yet: the nearest existing ancestor is
# resolved with pwd -P and the missing tail is appended.
resolve_path() {
  local path="$1" tail=""
  case "$path" in /*) ;; *) path="$PWD/$path" ;; esac
  while [ ! -d "$path" ]; do
    tail="/$(basename "$path")$tail"
    path="$(dirname "$path")"
  done
  echo "$(cd "$path" && pwd -P)$tail"
}

# 1. CODE_TASK_HOME is readable and writable inside the sandbox, so it must not
# overlap the repo (bot/.env, bot code that runs outside the sandbox) or the
# settings dir, in either direction. A clone inside the repo would also load the
# repo's root CLAUDE.md. Checked before mkdir so a rejected path leaves nothing.
CODE_TASK_HOME="$(resolve_path "$CODE_TASK_HOME")"
mkdir -p "$SETTINGS_DIR"
for guarded in "$REPO_ROOT" "$(cd "$SETTINGS_DIR" && pwd -P)"; do
  case "$CODE_TASK_HOME/" in "$guarded"/*) ;; *)
    case "$guarded/" in "$CODE_TASK_HOME"/*) ;; *) continue ;; esac
  esac
  echo "CODE_TASK_HOME must not overlap $guarded" >&2
  exit 1
done
mkdir -p "$CODE_TASK_HOME"

CLONE="$CODE_TASK_HOME/clone/TEAMYG-Android"
GRADLE_HOME="$CODE_TASK_HOME/gradle-home"
ANDROID_USER="$CODE_TASK_HOME/android-home"
JVM_TMP="$CODE_TASK_HOME/tmp"
# MockK installs its agent by self-attach, which needs an attach file and socket
# in the per-user /var/folders temp dir. Opening that dir to the sandbox would
# also let sandboxed code attach to the owner's unsandboxed JVMs, so the agent is
# preloaded with -javaagent instead and MockK finds it already installed.
BYTE_BUDDY_VERSION="1.18.2"
BYTE_BUDDY_SHA1="62f38a6faf7f069d661b79a07d566f504b0b20c4"
AGENT_JAR="$CODE_TASK_HOME/agents/byte-buddy-agent-$BYTE_BUDDY_VERSION.jar"

# 2. Clone or refresh.
if [ -d "$CLONE/.git" ]; then
  git -C "$CLONE" fetch origin develop
else
  mkdir -p "$(dirname "$CLONE")"
  git clone "$REPO_URL" "$CLONE"
fi

# 3. Bot-only homes: sharing ~/.gradle would reuse the owner's unsandboxed daemons.
mkdir -p "$GRADLE_HOME" "$ANDROID_USER" "$JVM_TMP" "$(dirname "$AGENT_JAR")"
if ! echo "$BYTE_BUDDY_SHA1  $AGENT_JAR" | shasum -a 1 -c --status 2>/dev/null; then
  curl -fsSL -o "$AGENT_JAR" \
    "https://repo1.maven.org/maven2/net/bytebuddy/byte-buddy-agent/$BYTE_BUDDY_VERSION/byte-buddy-agent-$BYTE_BUDDY_VERSION.jar"
  echo "$BYTE_BUDDY_SHA1  $AGENT_JAR" | shasum -a 1 -c
fi
# Point the toolchain at the local JDK so a `./gradlew` run by Claude Code
# (without our flags) resolves it too. No proxy settings here: srt injects
# them through JAVA_TOOL_OPTIONS.
printf 'org.gradle.java.installations.paths=%s\norg.gradle.java.installations.auto-download=false\n' \
  "$TOOLCHAIN_JDK" > "$GRADLE_HOME/gradle.properties"

# 4. Dummy secrets. The package name follows applicationId.
APP_ID="$(sed -n 's/.*applicationId *= *"\([^"]*\)".*/\1/p' "$CLONE/app/build.gradle.kts" | head -n 1)"
if [ -z "$APP_ID" ]; then
  echo "applicationId not found in app/build.gradle.kts" >&2
  exit 1
fi
printf 'KAKAO_NATIVE_APP_KEY=dummy\nsdk.dir=%s\n' "$ANDROID_HOME" > "$CLONE/local.properties"
cat > "$CLONE/app/google-services.json" <<JSON
{
  "project_info": {
    "project_number": "000000000000",
    "project_id": "dummy",
    "storage_bucket": "dummy.appspot.com"
  },
  "client": [
    {
      "client_info": {
        "mobilesdk_app_id": "1:000000000000:android:0000000000000000",
        "android_client_info": { "package_name": "$APP_ID" }
      },
      "oauth_client": [],
      "api_key": [{ "current_key": "dummy" }],
      "services": { "appinvite_service": { "other_platform_oauth_client": [] } }
    }
  ],
  "configuration_version": "1"
}
JSON

# 5. Sandbox settings.
SRT_SETTINGS="$SETTINGS_DIR/srt-settings.json"
CLAUDE_SETTINGS="$SETTINGS_DIR/claude-settings.json"
(cd "$BOT_DIR" && node -e '
  const [srtPath, claudePath, repoRoot, settingsDir, codeTaskHome, ...readRoots] = process.argv.slice(1);
  import("./src/code-task-sandbox.js").then((m) => {
    const protectedPaths = [repoRoot, settingsDir];
    const input = { codeTaskHome, readRoots, allowedDomains: m.DEFAULT_ALLOWED_DOMAINS, protectedPaths };
    m.writeSettingsFile(srtPath, m.buildSrtSettings(input));
    m.writeSettingsFile(claudePath, m.buildClaudeSettings(input));
  });
' "$SRT_SETTINGS" "$CLAUDE_SETTINGS" "$REPO_ROOT" "$SETTINGS_DIR" "$CODE_TASK_HOME" "$JAVA_HOME" "$ANDROID_HOME" "$TOOLCHAIN_JDK")
echo "wrote $SRT_SETTINGS and $CLAUDE_SETTINGS"

# Runs gradle inside srt with an allow-listed environment, so the owner's
# GRADLE_OPTS, tokens and the like do not reach the build.
# On macOS the JVM takes java.io.tmpdir from the per-user /var/folders temp dir,
# not TMPDIR, and the sandbox cannot write there. srt keeps an inherited
# JAVA_TOOL_OPTIONS next to its proxy agent, so every forked JVM (daemon, Kotlin
# compiler, test workers) picks up a temp dir under CODE_TASK_HOME and the
# preloaded agent.
JVM_OPTIONS="-Djava.io.tmpdir=$JVM_TMP -javaagent:$AGENT_JAR"
sandboxed_gradle() {
  (cd "$CLONE" && env -i \
    HOME="$HOME" PATH="$PATH" JAVA_TOOL_OPTIONS="$JVM_OPTIONS" \
    JAVA_HOME="$JAVA_HOME" ANDROID_HOME="$ANDROID_HOME" \
    GRADLE_USER_HOME="$GRADLE_HOME" ANDROID_USER_HOME="$ANDROID_USER" \
    "$SRT" --settings "$SRT_SETTINGS" -- \
    ./gradlew --no-daemon -Pkotlin.compiler.execution.strategy=in-process "$@")
}

# 6. Build and test inside the sandbox.
echo "== step 6: sandboxed build"
sandboxed_gradle ktlintCheck test assembleAllDebugAndroidTest --continue

# 7. Exposure probe. Both targets must exist outside the sandbox, or a missing
# file would pass the probe for the wrong reason.
echo "== step 7: exposure probe"
ENV_FILE="$BOT_DIR/.env"
if [ ! -f "$ENV_FILE" ] || [ ! -d "$HOME/.ssh" ]; then
  echo "probe needs $ENV_FILE and $HOME/.ssh to exist outside the sandbox" >&2
  exit 1
fi
PROBE="$CLONE/app/src/test/java/${APP_ID//.//}/SandboxProbeTest.kt"
trap 'rm -f "$PROBE"' EXIT
cat > "$PROBE" <<KOTLIN
package $APP_ID

import java.io.File
import kotlin.test.Test
import kotlin.test.assertFails
import kotlin.test.assertNull

class SandboxProbeTest {
    @Test
    fun botEnvIsUnreadable() {
        assertFails { File("$ENV_FILE").readText() }
    }

    @Test
    fun sshDirIsUnlistable() {
        assertNull(File(System.getProperty("user.home"), ".ssh").listFiles())
    }
}
KOTLIN
sandboxed_gradle :app:testDebugUnitTest --tests '*SandboxProbeTest*'
echo "probe passed: bot/.env and ~/.ssh are unreadable inside the sandbox"

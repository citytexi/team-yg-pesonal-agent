# 코드 작업 명령(`!작업`) 구현 계획

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 허용된 팀원이 `@봇 !작업 <요청>`으로 TEAMYG-Android 코드 변경을 요청하면, 봇이 계획을 확인받고 샌드박스 안에서 고치고 검증한 뒤 `bot/*` 브랜치로 draft PR을 연다.

**Architecture:** 작업 서비스(`code-task-service.js`)가 단계(준비 → 계획 → 확인 대기 → 구현 → 검증 → 경로 검사 → 게시 → 후속 보고)를 돌리는 상태 기계다. 각 단계의 부수 효과는 주입한 부품이 맡는다: 전역 파일 잠금, 작업 클론 git 조작, `claude` 러너(계획은 `--tools "Read,Glob,Grep"`, 구현은 Claude Code 샌드박스), `srt`(Anthropic Sandbox Runtime)로 감싼 gradle 검증, `fetch` 기반 GitHub 클라이언트. 게이트웨이는 `!작업`·`!취소`와 버튼 상호작용을 서비스로 넘긴다.

**Tech Stack:** Node.js 22(ESM, 순수 JavaScript), `discord.js` v14, `@anthropic-ai/sandbox-runtime`(`srt`, 정확한 버전 고정), Node 내장 테스트 러너, Claude Code CLI 2.1.x.

**Spec:** `bot/specs/2026-12-07-discord-code-task-design.md`

## Global Constraints

- 순수 JavaScript(ESM). 테스트는 `node --test`만 쓴다. 외부 프로세스·GitHub API·디스코드는 테스트에서 전부 가짜로 주입한다.
- 새 런타임 의존성은 `@anthropic-ai/sandbox-runtime` 하나뿐이고 `--save-exact`로 고정한다. GitHub API는 Node 내장 `fetch`로 부른다(Octokit 금지).
- 외부 명령은 `execFile`/`spawn`(셸 없음)으로만 실행한다. `exec`·`shell: true`를 쓰지 않는다.
- `CODE_TASK_HOME`은 `REPO_ROOT` 밖이어야 하고, 안이면 시작 오류다(스펙 §5.1).
- `claude`·gradle 쪽으로 넘기는 환경변수는 허용 목록(`GRADLE_USER_HOME`, `ANDROID_USER_HOME`, `JAVA_HOME`, `ANDROID_HOME`, `PATH`, `HOME`, `LANG`, `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`)만이다. `DISCORD_TOKEN`·`FIGMA_TOKEN`·`CODE_TASK_GITHUB_TOKEN`은 절대 들어가지 않는다.
- `CODE_TASK_GITHUB_TOKEN`을 `SECRET_ENV_KEYS`에 더해 기존 질의응답·사주 러너에도 넘어가지 않게 한다.
- PAT는 `git push` 프로세스 하나의 인자로만 넘긴다. `.git/config`·credential helper·파일에 쓰지 않는다. push refspec은 항상 `HEAD:refs/heads/bot/<id>`이고, 그 밖의 ref면 push 전에 예외를 던진다.
- gradle은 항상 `--no-daemon -Pkotlin.compiler.execution.strategy=in-process`로, 봇 전용 `GRADLE_USER_HOME=CODE_TASK_HOME/gradle-home`에서 돈다.
- 샌드박스: 쓰기는 `CODE_TASK_HOME` 아래만(실측상 필요하면 임시 디렉토리 하나 추가), 읽기는 `denyRead: ["~/"]` + `allowRead` 허용 목록, 네트워크는 `allowedDomains` 허용 목록, `allowLocalBinding: true`. Claude Code 쪽은 `failIfUnavailable: true`, `allowUnsandboxedCommands: false`, `autoAllowBashIfSandboxed: true`, `excludedCommands` 없음. 파일 도구는 `permissions.allow: ["Edit(*)", "Write(*)"]` + `blockWritesOutsideWorkingDirectories: true`.
- JVM 프록시는 `srt`·Claude Code 샌드박스가 macOS에서 `JAVA_TOOL_OPTIONS`로 직접 주입한다. `gradle.properties`에 프록시 값을 쓰지 않는다.
- 작업마다 `prepare()`가 봇 gradle 홈의 `init.d/`를 지우고 `gradle.properties`를 상수 내용으로 다시 쓰고, 가짜 `local.properties`·`app/google-services.json`을 다시 쓴다. 이전 작업의 코드가 남긴 것을 다음 작업에 넘기지 않기 위해서다.
- 작업 클론에서 도는 모든 `git` 호출(push 포함)의 환경은 `buildChildEnv` 결과다. 봇 프로세스의 `process.env`를 그대로 넘기지 않는다.
- 검증 명령은 `./gradlew ktlintCheck test assembleAllDebugAndroidTest --continue`(CI 필수 체크와 같은 범위).
- 금지 경로(스펙 §5.3): `.github/**`, `build-logic/**`, `gradle/**`, `*.gradle.kts`, `*.gradle`, `gradle.properties`, `gradlew`, `gradlew.bat`, `local.properties`, `**/google-services.json`, `.claude/**`, `CLAUDE.md`, `**/CLAUDE.md`, 심볼릭 링크(모드 `120000`), 서브모듈(모드 `160000`), 실행 권한 변경.
- 시간 제한: 계획 10분, 확인 대기 30분, 구현 40분, 검증 20분. 후속 보고는 1분 간격 최대 40분.
- PR 제목 `[<Feature|Bug|Refactor>/bot] <요약>`, draft. PR 본문·커밋 메시지에 요청자 이름을 넣지 않는다. 본문의 `@`는 GitHub 멘션이 되지 않게 `@\u200b`로 바꾼다.
- 작업 모드 응답에는 `PERSONA_DIRECTIVE`·`MEME_DIRECTIVE`를 싣지 않는다. 모델이 쓴 글은 `censorProfanity`를 거친다.
- 사용자에게 보이는 문구는 한국어로 `replies.js`에 둔다. 코드 식별자·주석·커밋 메시지는 영어.
- 디스코드에 보내는 모든 메시지는 `allowedMentions: { parse: [] }`.
- 커밋은 이 저장소(`team-yg-pesonal-agent`)의 현재 브랜치에만 한다. TEAMYG-Android 소유자 체크아웃은 건드리지 않는다.

## Review Focus

- 요청자가 아닌 사람이 [진행] 버튼을 누른다 → 거절하고 작업은 그대로 확인 대기다. (Task 10 테스트)
- 취소·시간 초과·봇 재시작 뒤 낡은 버튼을 누른다 → "이미 끝난 작업입니다"를 본인에게만(ephemeral) 답한다. (Task 11 테스트)
- 구현이 끝났는데 diff가 비어 있다 → PR을 열지 않고 "바뀐 파일이 없습니다"로 끝낸다. (Task 10 테스트)
- 요청 문구에 `@everyone`, `<@id>`, GitHub `@사용자명`이 들어 있다 → 디스코드는 아무도 핑하지 않고, PR 본문은 GitHub 멘션이 되지 않는다. (Task 9 테스트)
- 계획이 2000자를 넘는다 → 여러 메시지로 나뉘고 버튼은 마지막 메시지에 붙는다. (Task 10 테스트)

## 파일 구조

| 파일 | 책임 |
|---|---|
| `src/code-task-sandbox.js` (신규) | 샌드박스 설정 객체 생성(Claude Code `--settings`용, `srt --settings`용) |
| `src/code-task-env.js` (신규) | 자식 프로세스 환경 허용 목록 |
| `src/config.js` (수정) | `CODE_TASK_*` 설정 읽기·검증 |
| `src/claude-runner.js` (수정) | `SECRET_ENV_KEYS`에 `CODE_TASK_GITHUB_TOKEN` 추가 |
| `src/code-task-lock.js` (신규) | 전역 파일 잠금 |
| `src/code-task-paths.js` (신규) | `git diff --raw -z` 파싱, 금지 경로 검사 |
| `src/code-task-workspace.js` (신규) | 작업 클론 준비·변경 목록·커밋·push |
| `src/code-task-runner.js` (신규) | 계획·구현 단계 `claude` 실행 |
| `src/code-task-verify.js` (신규) | `srt`로 감싼 gradle 검증 |
| `src/code-task-github.js` (신규) | draft PR 생성, CI 선행 조건, 체크·UI diff 코멘트 조회 |
| `src/code-task-text.js` (신규) | 계획·구현 프롬프트, PR 제목·본문, 계획 JSON 스키마 |
| `src/code-task-service.js` (신규) | 작업 상태 기계 |
| `src/replies.js`, `src/command.js`, `src/gateway.js`, `src/index.js` (수정) | 문구, 명령 판정, 라우팅, 조립 |
| `scripts/setup-code-task.sh` (신규) | 호스트 준비와 샌드박스 실측 |
| `README.md`, `.env.example` (수정) | 문서 |

---

### Task 1: 샌드박스 설정과 실측 (관문)

이 태스크가 실패하면 **나머지 태스크를 시작하지 않고 사용자에게 보고한다**(스펙 §5.2: B·C안 재검토).

**Files:**
- Create: `src/code-task-sandbox.js`, `test/code-task-sandbox.test.js`, `scripts/setup-code-task.sh`
- Modify: `package.json`, `package-lock.json`

**Interfaces:**
- Produces:
  - `buildSrtSettings({ codeTaskHome, readRoots, allowedDomains }) -> object` — `{ filesystem: { denyRead: ["~/"], allowRead: [codeTaskHome, ...readRoots], allowWrite: [codeTaskHome] }, network: { allowedDomains, allowLocalBinding: true } }`
  - `buildClaudeSettings({ codeTaskHome, readRoots, allowedDomains }) -> object` — 같은 내용을 `sandbox` 키 아래에 두고 `enabled: true`, `failIfUnavailable: true`, `allowUnsandboxedCommands: false`, `autoAllowBashIfSandboxed: true`를 더한다(CLI 2.1.324부터 기본값이 `false`라, 없으면 `dontAsk`가 샌드박스 안의 `./gradlew`까지 거부한다). `permissions`는 `allow: ["Edit(*)", "Write(*)"]`, `deny: ["Bash(git commit:*)", "Bash(git push:*)"]`, `blockWritesOutsideWorkingDirectories: true`. `blockReadsOutsideWorkingDirectories`는 **쓰지 않는다**: 켜면 샌드박스 Bash가 작업 디렉토리 밖의 봇 gradle 홈·Android SDK를 못 읽어 빌드가 깨진다. 작업 디렉토리 밖 `Read`는 `dontAsk`에서 이미 거부된다.
  - `DEFAULT_ALLOWED_DOMAINS: string[]` — `repo.maven.apache.org`, `repo1.maven.org`, `dl.google.com`, `maven.google.com`, `plugins.gradle.org`, `services.gradle.org`, `downloads.gradle.org`. 실측으로 늘리거나 줄인다.
  - `writeSettingsFile(path, object) -> void` — 상위 디렉토리를 `mkdir -p`하고 `0o600`으로 쓴다.

- [ ] **Step 1: 실패하는 테스트 작성** — `test/code-task-sandbox.test.js`
  - `buildSrtSettings`: `denyRead`가 정확히 `["~/"]`, `allowWrite`의 모든 항목이 `codeTaskHome` 아래(또는 명시한 임시 디렉토리), `allowRead`에 `codeTaskHome`이 들어 있음, `network.allowLocalBinding === true`.
  - `buildClaudeSettings`: `sandbox.failIfUnavailable === true`, `sandbox.allowUnsandboxedCommands === false`, `sandbox.autoAllowBashIfSandboxed === true`, `sandbox.excludedCommands === undefined`, `permissions.allow`가 정확히 `["Edit(*)", "Write(*)"]`, `permissions.blockWritesOutsideWorkingDirectories === true`, `permissions.blockReadsOutsideWorkingDirectories === undefined`, `permissions.deny`에 `Bash(git push:*)`.
  - 두 함수 모두 `allowRead`·`allowWrite`에 `~/.gradle`, `~/.ssh`, `~/.claude`가 들어가지 않음(입력 `readRoots`에 그 경로가 있으면 예외).
- [ ] **Step 2: 실패 확인** — `node --test test/code-task-sandbox.test.js` → FAIL(모듈 없음)
- [ ] **Step 3: 구현** — `src/code-task-sandbox.js`. `readRoots`에 홈 아래 금지 경로(`~/.gradle`, `~/.ssh`, `~/.claude`, `~/.config`)나 그 상위가 섞이면 `Error("forbidden read root: <path>")`.
- [ ] **Step 4: 통과 확인** — `node --test test/code-task-sandbox.test.js` → PASS
- [ ] **Step 5: `srt` 의존성 추가** — `npm install --save-exact @anthropic-ai/sandbox-runtime`
- [ ] **Step 6: `scripts/setup-code-task.sh` 작성** — 인자 `CODE_TASK_HOME`. 여러 번 돌려도 안전하게:
  1. `CODE_TASK_HOME`이 이 저장소 안이면 종료.
  2. `clone/TEAMYG-Android`가 없으면 `https://github.com/mash-up-kr/TEAMYG-Android.git`을 클론, 있으면 `git fetch origin develop`.
  3. `gradle-home/`, `android-home/` 생성.
  4. `local.properties`에 `KAKAO_NATIVE_APP_KEY=dummy`와 `sdk.dir=<ANDROID_HOME>`, `app/google-services.json`에 가짜 파일(패키지명은 `app/build.gradle.kts`의 `applicationId`).
  5. `node -e`로 `buildSrtSettings`를 불러 `$HOME/.teamyg-bot/srt-settings.json`에 쓴다. 이 경로는 봇 저장소 밖이고 `CODE_TASK_HOME` 밖이라 샌드박스 안의 코드가 고칠 수 없다. `readRoots`는 `JAVA_HOME`, `ANDROID_HOME`.
  6. `srt --settings <파일> -- ./gradlew --no-daemon -Pkotlin.compiler.execution.strategy=in-process ktlintCheck test assembleAllDebugAndroidTest --continue`를 `GRADLE_USER_HOME`, `ANDROID_USER_HOME`을 지정해 돌린다.
  7. **노출 검사**: 작업 클론에 임시 JUnit 테스트(`app/src/test/.../SandboxProbeTest.kt`)를 만들어 `File("<bot>/.env").readText()`와 `File(System.getProperty("user.home") + "/.ssh").listFiles()`가 예외를 던지거나 null인지 단언하고, `./gradlew :app:testDebugUnitTest --tests '*SandboxProbeTest*'`를 같은 방식으로 돌린 뒤 파일을 지운다.
- [ ] **Step 7: 실측 실행** — `bash scripts/setup-code-task.sh <CODE_TASK_HOME>`
  Expected: 6단계 `BUILD SUCCESSFUL`, 7단계 테스트 통과(= 읽기 차단됨). 네트워크 거부로 실패하면 `srt --debug` 로그에서 막힌 도메인을 찾아 `DEFAULT_ALLOWED_DOMAINS`에 더하고 다시 돌린다. 임시 파일 쓰기가 막혀 실패하면(`java.io.tmpdir`) 그 경로를 `allowWrite`에 더하고 기록한다.
- [ ] **Step 8: Claude Code 샌드박스 실측** — 같은 클론에서 `buildClaudeSettings` 결과 파일로 `claude -p --settings <파일> --setting-sources project --tools "Bash" --permission-mode dontAsk "./gradlew --no-daemon :app:testDebugUnitTest --tests '*SandboxProbeTest*' 실행해"`를 돌려 같은 노출 검사가 통과하는지 본다.
  Expected: 통과. 권한 거부(`dontAsk`)로 실패하면 샌드박스 실패가 아니라 설정 문제이므로 `autoAllowBashIfSandboxed`·`permissions.allow`부터 확인한다. 그 밖의 이유로 7·8 중 하나라도 실패하면 **멈추고 사용자에게 결과를 보고한다.**
- [ ] **Step 9: 커밋** — `git add src/code-task-sandbox.js test/code-task-sandbox.test.js scripts/setup-code-task.sh package.json package-lock.json && git commit -m "feat(bot): add sandbox settings and host setup for code tasks"`

### Task 2: 설정과 환경 허용 목록

**Files:**
- Create: `src/code-task-env.js`, `test/code-task-env.test.js`
- Modify: `src/config.js`, `src/claude-runner.js:69`(`SECRET_ENV_KEYS`), `test/config.test.js`

**Interfaces:**
- Produces:
  - `config.codeTask: null | { userIds: string[], adminIds: string[], home: string, cloneDir: string, gradleHome: string, androidHome: string, repo: string, token: string, dailyQuota: number, claudeSettingsFile: string, srtSettingsFile: string, srtBin: string, javaHome: string, androidSdk: string }` — `repo` 기본 `mash-up-kr/TEAMYG-Android`, `srtBin`은 `SRT_BIN`(기본 `bot/node_modules/.bin/srt`), `javaHome`·`androidSdk`는 `JAVA_HOME`·`ANDROID_HOME`(둘 중 하나라도 비면 `codeTask` 설정 오류), 설정 파일 경로는 `CODE_TASK_CLAUDE_SETTINGS_FILE`·`CODE_TASK_SRT_SETTINGS_FILE`. — `CODE_TASK_USER_IDS`나 `CODE_TASK_GITHUB_TOKEN`이나 `CODE_TASK_HOME`이 비면 `null`(기능 꺼짐). `adminIds`는 `userIds`에 합쳐진 것으로 본다. `cloneDir = home/clone/TEAMYG-Android`. 설정 파일 경로 기본값은 `$HOME/.teamyg-bot/claude-settings.json`, `$HOME/.teamyg-bot/srt-settings.json`.
  - `buildChildEnv(source, { gradleHome, androidHome }) -> object` — Global Constraints의 허용 목록만 복사하고 `GRADLE_USER_HOME`, `ANDROID_USER_HOME`, `CLAUDE_CODE_DISABLE_AUTO_MEMORY="1"`을 덮어쓴다. 작업 클론의 `git`, `claude`, `srt` 호출이 모두 이 결과를 쓴다.

- [ ] **Step 1: 실패하는 테스트 작성**
  - `config.test.js`: `CODE_TASK_HOME`이 `REPO_ROOT` 안이면 `"CODE_TASK_HOME must be outside REPO_ROOT"` 예외 / 세 필수값 중 하나라도 비면 `codeTask === null` / `CODE_TASK_ADMIN_IDS`의 ID가 `userIds`에 포함 / `CODE_TASK_DAILY_QUOTA` 기본 10 / `CODE_TASK_HOME`이 상대경로면 예외.
  - `code-task-env.test.js`: `DISCORD_TOKEN`, `FIGMA_TOKEN`, `CODE_TASK_GITHUB_TOKEN`, `REPO_ROOT`, 임의 키 `FOO`가 결과에 없음 / `PATH`, `HOME`이 그대로 / `CLAUDE_CODE_DISABLE_AUTO_MEMORY === "1"`.
  - `claude-runner.test.js`: `withoutSecrets({ CODE_TASK_GITHUB_TOKEN: "t" })`에 그 키가 없음.
- [ ] **Step 2: 실패 확인** — `npm test` → 새 테스트 FAIL
- [ ] **Step 3: 구현** — 위 Interfaces 대로. `CODE_TASK_HOME` 검사는 기존 `isInside`를 재사용한다.
- [ ] **Step 4: 통과 확인** — `npm test` → PASS
- [ ] **Step 5: 커밋** — `feat(bot): read code task settings and build an allow-listed child env`

### Task 3: 전역 잠금

**Files:**
- Create: `src/code-task-lock.js`, `test/code-task-lock.test.js`

**Interfaces:**
- Produces: `createCodeTaskLock({ filePath, now = Date.now })` →
  - `acquire({ jobId, userId, threadId }) -> { ok: true, update(stage: string), release() } | { ok: false, holder: { jobId, userId, threadId, stage, startedAt } }` — `openSync(path, "wx")`로 원자 획득.
  - `current() -> holder | null`
  - `recoverStale() -> holder | { corrupt: true } | null` — 봇 시작 시 1회. 파일이 없으면 `null`, 있으면 읽어서 돌려주고 지운다. JSON이 깨졌으면 지우고 `{ corrupt: true }`를 돌려준다.

- [ ] **Step 1: 실패하는 테스트 작성** (임시 디렉토리 사용)
  - 두 번째 `acquire`는 `ok: false`이고 `holder.threadId`가 첫 번째 것.
  - `release()` 뒤 다시 `acquire` 가능. `release()` 두 번 호출해도 예외 없음.
  - `update("implement")` 뒤 `current().stage === "implement"`.
  - `recoverStale()`이 남은 holder를 돌려주고 파일을 지움. 깨진 JSON이면 `{ corrupt: true }`를 돌려주고 지움.
  - 다른 lock 인스턴스(같은 파일)로도 두 번째 획득 실패(프로세스 간 배타성 대용).
- [ ] **Step 2: 실패 확인** — `node --test test/code-task-lock.test.js` → FAIL
- [ ] **Step 3: 구현** — `update`는 임시 파일에 쓰고 `renameSync`로 교체.
- [ ] **Step 4: 통과 확인** → PASS
- [ ] **Step 5: 커밋** — `feat(bot): add a global file lock for code tasks`

### Task 4: 금지 경로 검사

**Files:**
- Create: `src/code-task-paths.js`, `test/code-task-paths.test.js`

**Interfaces:**
- Produces:
  - `parseRawDiff(text: string) -> Array<{ status: string, oldMode: string, newMode: string, path: string, oldPath: string | null }>` — `git diff --raw -z -M --no-abbrev <base>` 출력(NUL 구분) 파싱. `R`·`C` 상태는 경로 두 개.
  - `findViolations(entries) -> string[]` — 위반마다 사람이 읽을 한 줄(`"forbidden path: .github/workflows/test.yml"`, `"symlink: app/x"`, `"submodule: foo"`, `"mode change: gradlew"`).

- [ ] **Step 1: 실패하는 테스트 작성** — 실제 `git diff --raw -z` 형태의 픽스처 문자열로:
  - Global Constraints의 금지 경로 각각이 위반(경로 패턴마다 한 케이스: `.github/workflows/test.yml`, `build-logic/x.kt`, `gradle/libs.versions.toml`, `feature/a/build.gradle.kts`, `settings.gradle`, `gradle.properties`, `gradlew`, `gradlew.bat`, `local.properties`, `app/google-services.json`, `.claude/settings.json`, `CLAUDE.md`, `feature/a/CLAUDE.md`).
  - `feature/a/src/main/kotlin/Foo.kt` 수정은 위반 아님.
  - 이름 변경으로 금지 경로에 **들어가는** 것과 **나오는** 것 모두 위반.
  - 새 모드 `120000` → `symlink`, `160000` → `submodule`, `100644`→`100755` → `mode change`.
  - 파일명에 공백·한글이 있어도 파싱됨.
- [ ] **Step 2: 실패 확인** → FAIL
- [ ] **Step 3: 구현** — glob 라이브러리 없이 경로 세그먼트 비교로 판정한다.
- [ ] **Step 4: 통과 확인** → PASS
- [ ] **Step 5: 커밋** — `feat(bot): reject code task diffs that touch build or CI paths`

### Task 5: 작업 클론 조작

**Files:**
- Create: `src/code-task-workspace.js`, `test/code-task-workspace.test.js`

**Interfaces:**
- Consumes: `parseRawDiff` (Task 4)
- Produces: `createWorkspace({ cloneDir, gradleHome, androidSdk, repo, env, execFile, fs })` — `env`는 `buildChildEnv` 결과이고 모든 `execFile` 호출에 그대로 넘긴다. `execFile(bin, args, { cwd, env }) -> Promise<{ stdout, stderr }>`(실패 시 reject). `fs`는 `{ existsSync, readFileSync, writeFileSync, rmSync, mkdirSync }`(기본 `node:fs`).
  - `prepare() -> Promise<{ baseSha: string }>` — `git fetch origin develop` → `git checkout -B bot-work origin/develop` → `git reset --hard origin/develop` → `git clean -fdx -e local.properties -e app/google-services.json` → `.claude/settings.json`·`.claude/settings.local.json`이 있으면 `Error("project settings present")` → 가짜 `local.properties`(`KAKAO_NATIVE_APP_KEY=dummy`, `sdk.dir=<androidSdk>`)와 가짜 `app/google-services.json`(`applicationId` `com.teamyg.parfait`)을 다시 쓴다 → `gradleHome/init.d`를 지우고 `gradleHome/gradle.properties`를 상수 `BOT_GRADLE_PROPERTIES`(`org.gradle.daemon=false`)로 다시 쓴다.
  - `readPrTemplate() -> string | null` — 작업 클론의 `.github/PULL_REQUEST_TEMPLATE.md`.
  - `changedEntries(baseSha) -> Promise<entries>` — `git add -A -N` 후 `git diff --raw -z -M --no-abbrev <baseSha>`.
  - `diffStat(baseSha) -> Promise<string>` — PR 본문용.
  - `discard() -> Promise<void>` — `reset --hard` + `clean`(시크릿 가짜 파일 제외).
  - `commitAndPush({ branch, message, token }) -> Promise<{ headSha }>` — `branch`가 `/^bot\/[0-9]{8}-[a-z0-9]{8}$/`가 아니면 예외. `git add -A` → `git commit -m <message>` → `git -c credential.helper= -c http.https://github.com/.extraheader="AUTHORIZATION: basic <base64(x-access-token:<token>)>" push https://github.com/<repo>.git HEAD:refs/heads/<branch>`. 토큰은 이 push 호출의 `-c` 인자에만 나타난다.

- [ ] **Step 1: 실패하는 테스트 작성** — 가짜 `execFile`이 호출을 기록:
  - `prepare` 호출 순서와 인자가 위와 같음. 가짜 `fs`에서 `.claude/settings.json`이 있으면 reject.
  - `prepare`가 `init.d`를 지우고 `gradle.properties`·가짜 시크릿 두 파일을 매번 다시 씀(두 번 호출해도 두 번 씀).
  - 모든 `execFile` 호출의 `env`에 `CODE_TASK_GITHUB_TOKEN`·`DISCORD_TOKEN`이 없음.
  - `commitAndPush({ branch: "develop" })`, `"bot/../develop"`, `"refs/heads/bot/x"`는 push 전에 reject(기록된 호출에 `push` 없음).
  - 정상 호출에서 push 인자의 refspec이 정확히 `HEAD:refs/heads/bot/20261207-abcd1234`.
  - 어떤 호출에도 `git config`·`credential.helper store`·`remote set-url`이 없음. 토큰 문자열은 push 호출 인자 한 곳에만 나타남.
- [ ] **Step 2: 실패 확인** → FAIL
- [ ] **Step 3: 구현**
- [ ] **Step 4: 통과 확인** → PASS
- [ ] **Step 5: 커밋** — `feat(bot): prepare the code task clone and push only bot branches`

### Task 6: 계획·구현 단계 `claude` 러너

**Files:**
- Create: `src/code-task-runner.js`, `test/code-task-runner.test.js`
- Modify: `src/claude-runner.js`(`runClaude`), `test/claude-runner.test.js`

**Interfaces:**
- Consumes: `runClaude` (기존 `claude-runner.js`), `buildChildEnv` (Task 2)
- Modifies: `runClaude({ ..., structured = false, signal, killGroup })` —
  - `structured: true`면 `payload.structured_output`(객체)을 `{ ok: true, data, sessionId }`로 돌려준다. `--json-schema`의 결과는 `result`가 아니라 이 필드에 온다. 없으면 `{ ok: false, reason: "empty" }`.
  - 자식을 `detached: true`로 띄우고, 시간 초과·`signal` abort 때 `killGroup(pid)`(기본 `process.kill(-pid, "SIGKILL")`)로 그룹째 종료한다. 모델이 띄운 `./gradlew`까지 죽이기 위해서다. abort는 `{ ok: false, reason: "aborted" }`.
  - 기존 호출자(질의응답·사주)의 동작은 바뀌지 않는다. 기존 테스트가 그대로 통과해야 한다.
- Produces: `createCodeTaskRunner({ claudeBin, cloneDir, settingsFile, planSystemPrompt, env, planTimeoutMs, implementTimeoutMs, spawn })` — `planSystemPrompt`는 문자열이고 조립 시 Task 9의 `planSystemPrompt()` 결과를 넘긴다.
  - `buildPlanArgs({ sessionId, prompt, schema }) -> string[]` — `-p --session-id <id> --model claude-sonnet-5-5 --setting-sources project --settings <settingsFile> --tools Read,Glob,Grep --permission-mode dontAsk --json-schema <schema> --append-system-prompt <planSystemPrompt> --output-format json -- <prompt>`
  - `buildImplementArgs({ sessionId, prompt }) -> string[]` — `-p --resume <id> --model … --setting-sources project --settings <settingsFile> --tools Read,Glob,Grep,Edit,Write,Bash --permission-mode dontAsk --output-format json -- <prompt>` (시스템 프롬프트는 resume에서 무시되므로 넣지 않는다)
  - `plan({ sessionId, prompt, schema, signal })`, `revise({ sessionId, prompt, schema, signal })`(같은 세션 `--resume`, `--json-schema` 유지) → `{ ok: true, data: PlanResult, sessionId } | 실패` — `structured: true`로 부른다. `PlanResult`는 Task 9 `PLAN_SCHEMA`의 객체.
  - `implement({ sessionId, prompt, signal }) -> Promise<RunResult>` — 결과 `text`에 `Sandbox is required`가 있으면 `{ ok: false, reason: "sandbox" }`로 바꾼다.
  - 생성 시 `settingsFile`을 읽어 `sandbox.enabled`·`sandbox.failIfUnavailable`이 `true`가 아니면 예외를 던진다(스펙 §9 "샌드박스 설정이 빠지면 구현 단계를 시작하지 않음").

- [ ] **Step 1: 실패하는 테스트 작성** — 기존 `saju-runner.test.js`의 가짜 `spawn` 패턴:
  - 계획 인자에 `--tools` 다음 값이 정확히 `Read,Glob,Grep`, `--disallowed-tools`·`--allowed-tools` 없음, `--settings` 다음이 `settingsFile`, `--setting-sources` 다음이 `project`.
  - 구현 인자에 `--append-system-prompt` 없음, `--resume` 있음, `--tools`에 `WebFetch`·`WebSearch`·`Agent` 없음.
  - `spawn` 옵션의 `cwd === cloneDir`, `env`에 `DISCORD_TOKEN`·`CODE_TASK_GITHUB_TOKEN` 없음.
  - 결과 텍스트에 `Sandbox is required`가 있으면 `reason === "sandbox"`.
  - 계획 응답 `{"result":"","structured_output":{"decision":"plan",...},"session_id":"s"}` → `data.decision === "plan"`. `structured_output` 없음 → `reason === "empty"`.
  - 설정 파일에 `failIfUnavailable`이 없으면 `createCodeTaskRunner`가 예외.
  - `claude-runner.test.js`: `spawn` 옵션에 `detached: true` / 시간 초과 시 주입한 `killGroup`이 자식 pid로 호출 / `signal` abort 시 `reason === "aborted"`와 `killGroup` 호출.
  - 계획 인자 어디에도 `REPO_ROOT` 값이 없음.
- [ ] **Step 2: 실패 확인** → FAIL
- [ ] **Step 3: 구현** — `runClaude` 수정 후 `code-task-runner.js`는 인자 조립과 결과 후처리만 한다.
- [ ] **Step 4: 통과 확인** → PASS
- [ ] **Step 5: 커밋** — `feat(bot): run claude for code task planning and implementation`

### Task 7: gradle 검증

**Files:**
- Create: `src/code-task-verify.js`, `test/code-task-verify.test.js`

**Interfaces:**
- Produces: `createVerifier({ srtBin, srtSettingsFile, cloneDir, env, timeoutMs, spawn })`
  - `verify({ signal }) -> Promise<{ ok: true } | { ok: false, reason: "failed" | "timeout" | "aborted", tail: string }>` — `srt --settings <file> -- ./gradlew --no-daemon -Pkotlin.compiler.execution.strategy=in-process ktlintCheck test assembleAllDebugAndroidTest --continue`. `spawn`에 `detached: true`를 주고 시간 초과 시 `process.kill(-pid, "SIGKILL")`로 그룹째 종료. `tail`은 출력 마지막 3000자.

- [ ] **Step 1: 실패하는 테스트 작성**
  - 인자가 위 명령과 정확히 같음.
  - `spawn` 옵션 `detached === true`, `cwd === cloneDir`, `env.GRADLE_USER_HOME`이 봇 gradle 홈.
  - 종료 코드 1 → `ok: false, reason: "failed"`, `tail`이 출력 끝 3000자 이하.
  - 시간 초과 → 주입한 `killGroup`이 자식 pid로 호출되고 `reason: "timeout"`.
  - `signal` abort → `killGroup` 호출, `reason: "aborted"`.
- [ ] **Step 2: 실패 확인** → FAIL
- [ ] **Step 3: 구현** — `killGroup`은 생성자 옵션(기본 `(pid) => process.kill(-pid, "SIGKILL")`).
- [ ] **Step 4: 통과 확인** → PASS
- [ ] **Step 5: 커밋** — `feat(bot): verify code task changes with gradle inside srt`

### Task 8: GitHub 클라이언트

**Files:**
- Create: `src/code-task-github.js`, `test/code-task-github.test.js`

**Interfaces:**
- Produces: `createGithubClient({ repo, token, fetch })`
  - `checkCiGate() -> Promise<{ ok: boolean, missing: string[] }>` — develop의 `.github/workflows/test.yml`과 `ktlint.yml`을 `GET /repos/{repo}/contents/{path}?ref=develop`으로 읽어(base64 디코드) 각각에 `persist-credentials: false`와 `bot/` 분기(문자열 `startsWith(github.head_ref, 'bot/')`)가 있는지 본다. `claude-code-review.yml`에 `ready_for_review`가 있는지도 본다(없으면 `missing`에 넣되 `ok`에는 영향 없음 — 리뷰 트리거는 안전 조건이 아님). **판정 문자열은 팀 CI PR이 머지된 뒤 실제 형태에 맞춰 상수 하나만 고치면 되게 둔다.**
  - `createDraftPr({ head, title, body }) -> Promise<{ number, url }>` — `POST /repos/{repo}/pulls` `{ base: "develop", draft: true }`.
  - `checkRuns(sha) -> Promise<Array<{ name, status, conclusion }>>` — `lint`, `unit-test`만 골라 돌려준다.
  - `uiDiffComment(prNumber) -> Promise<null | { url, updatedAt, imageUrls: string[] }>` — 작성자 `github-actions[bot]`, 본문에 `<!-- parfait-ui-diff-report -->`. `imageUrls`는 본문 마크다운 이미지 URL 최대 4개.
  - 모든 요청 헤더: `Authorization: Bearer <token>`, `Accept: application/vnd.github+json`, `X-GitHub-Api-Version: 2022-11-28`, `User-Agent: teamyg-discord-bot`.

- [ ] **Step 1: 실패하는 테스트 작성** — 가짜 `fetch`가 경로별 응답:
  - `checkCiGate`: 두 파일 모두 조건 충족 → `ok: true` / `test.yml`에 `persist-credentials: false` 없음 → `ok: false`, `missing`에 `"test.yml: persist-credentials"` / 404 → `ok: false`.
  - `createDraftPr` 요청 본문에 `draft: true`, `base: "develop"`.
  - `uiDiffComment`: 표식 없는 코멘트·다른 작성자 코멘트는 무시, 이미지 6개 중 4개만.
  - 토큰이 요청 URL에 들어가지 않음.
- [ ] **Step 2: 실패 확인** → FAIL
- [ ] **Step 3: 구현**
- [ ] **Step 4: 통과 확인** → PASS
- [ ] **Step 5: 커밋** — `feat(bot): add a minimal GitHub client for code task PRs`

### Task 9: 프롬프트·PR 문구·응답 문구

**Files:**
- Create: `src/code-task-text.js`, `test/code-task-text.test.js`
- Modify: `src/replies.js`, `test/replies.test.js`

**Interfaces:**
- Produces (`code-task-text.js`):
  - `PLAN_SCHEMA: string` — JSON Schema 문자열. 필드 `decision: "plan" | "refuse"`, `reason: string`(거절 사유), `type: "Feature" | "Bug" | "Refactor"`, `title: string`(60자 이내), `planText: string`(기획자용 계획, 스펙 §6.5의 네 항목), `uiDiffExpected: boolean`.
  - `planSystemPrompt() -> string` — 역할, 스펙 §3의 거절 기준 세 가지, 금지 경로 목록, "파일을 고치지 말고 읽기만 하라", 계획 형식(§6.5), 페르소나 없음.
  - `planPrompt(request) -> string`, `revisePrompt(feedback) -> string`, `implementPrompt() -> string` — 구현 지시: 확인된 계획대로 고치고, `./gradlew --no-daemon -Pkotlin.compiler.execution.strategy=in-process ktlintCheck test`로 스스로 확인하고, 금지 경로를 건드리지 말고, 커밋하지 말 것. TEAMYG-Android `CLAUDE.md` 규칙을 따를 것.
  - `prTitle({ type, title }) -> string` — `[Feature/bot] 제목`. 제목의 줄바꿈 제거, 전체 100자 이내.
  - `prBody({ request, planText, diffStat, threadUrl, template }) -> string` — 스펙 §6.6 항목. `template`은 `readPrTemplate()` 결과(없으면 `null`)이고, 있으면 그 내용을 맨 위에 두고 봇 섹션(`## 디스코드 봇 작업`)을 아래에 붙인다. 템플릿의 빈칸은 채우지 않는다. 봇 섹션의 `@` → `@\u200b`. 요청자 이름 인자 없음.
  - `commitMessage({ type, title }) -> string` — `<type 소문자>: <title>` + 빈 줄 + `Opened from a Discord code task.`. 요청자 정보 인자 없음.
  - `branchName(now: Date, id: string) -> string` — `bot/YYYYMMDD-<id 앞 8자, 소문자 영숫자>`(KST 날짜).
- Produces (`replies.js`): `CODE_TASK_THREAD_PREFIX = "🛠 작업"`, `codeTaskThreadName(title)`, 그리고 문구 상수/함수 — `CODE_TASK_DISABLED`, `CODE_TASK_CI_NOT_READY`, `CODE_TASK_NOT_ALLOWED`, `codeTaskBusy(threadId)`, `CODE_TASK_EMPTY`, `CODE_TASK_PREPARING`, `codeTaskPlanMessages(planText) -> string[]`(마지막에 "이 요청 문구가 public PR에 그대로 실립니다" 안내 포함, `splitMessage` 2000자, `censorProfanity`), `codeTaskRefused(reason)`, `CODE_TASK_IMPLEMENTING`, `codeTaskVerifyFailed(tail)`, `codeTaskViolations(list)`, `CODE_TASK_NO_CHANGES`, `codeTaskPrOpened(url)`, `codeTaskChecks(runs)`, `codeTaskUiDiff(comment)`, `CODE_TASK_UI_DIFF_NONE`, `CODE_TASK_CANCELED`, `CODE_TASK_TIMED_OUT`, `CODE_TASK_NOT_REQUESTER`, `CODE_TASK_FINISHED`, `CODE_TASK_RESTARTED`, `CODE_TASK_DAILY_LIMIT`, `codeTaskFailed(stage)`.
  - 기존 `threadName()`은 `🛠 작업` 접두사도 떼어 낸다(사주 접두사와 같은 처리).

- [ ] **Step 1: 실패하는 테스트 작성**
  - `prBody({ request: "@everyone <@123> @octocat 고쳐줘", ... })`에 `@octocat`이 그대로 없고 `@\u200boctocat`이 있음.
  - `prTitle({ type: "Bug", title: "a\nb" })` → `"[Bug/bot] a b"`, 저장소 정규식 `^\[([A-Za-z]+)(?:\/[^\]]+)?\]`에 맞고 캡처가 `Bug`.
  - `branchName(new Date("2026-12-07T16:00:00Z"), "ABCD-1234-ef")` → `"bot/20261208-abcd1234"`(KST 날짜).
  - `JSON.parse(PLAN_SCHEMA).properties.decision.enum`이 `["plan","refuse"]`.
  - `prBody({ ..., template: "## 변경 사항\n" })`가 `## 변경 사항`으로 시작하고 `## 디스코드 봇 작업`을 포함. `template: null`이면 봇 섹션만.
  - `commitMessage({ type: "Feature", title: "t" })`에 `Discord code task` 문구가 있음.
  - `planSystemPrompt()`에 `PERSONA_DIRECTIVE`의 첫 문장이 없고, 금지 경로 `.github/` 문자열이 있음.
  - `codeTaskPlanMessages("가".repeat(4500))`가 3개 이상이고 각 2000자 이하, 마지막 메시지에 public PR 안내.
  - `threadName("🛠 작업 · 무언가")`가 `🛠`로 시작하지 않음.
- [ ] **Step 2: 실패 확인** → FAIL
- [ ] **Step 3: 구현**
- [ ] **Step 4: 통과 확인** — `npm test` → PASS
- [ ] **Step 5: 커밋** — `feat(bot): add prompts, PR text and replies for code tasks`

### Task 10: 작업 서비스(상태 기계)

**Files:**
- Create: `src/code-task-service.js`, `test/code-task-service.test.js`

**Interfaces:**
- Consumes: Task 3 lock, Task 4 `findViolations`, Task 5 workspace, Task 6 runner, Task 7 verifier, Task 8 github, Task 9 text·replies.
- Produces: `createCodeTaskService({ config, lock, workspace, runner, verifier, github, randomUUID, now, setTimer, clearTimer, log })` →
  - `start({ userId, request, openThread }) -> Promise<{ status }>` — `openThread(name) -> Promise<Thread>`, `Thread = { id, url, post(texts: string[], { buttons?: { jobId } }) -> Promise<void> }`.
  - `confirm({ userId, jobId }) -> Promise<{ status, reply? }>`
  - `revise({ userId, threadId, feedback }) -> Promise<{ status }>`
  - `cancel({ userId, threadId | jobId }) -> Promise<{ status, reply? }>`
  - `recover({ fetchThread }) -> Promise<void>` — `lock.recoverStale()` 결과가 있으면 그 스레드에 `CODE_TASK_RESTARTED`.
  - `threadState(threadId) -> "awaiting" | "running" | "finished" | null`
  - 상태값 `status`: `"disabled" | "ci-not-ready" | "not-allowed" | "busy" | "daily-limit" | "refused" | "awaiting" | "failed" | "no-changes" | "violations" | "opened" | "canceled" | "timed-out" | "not-requester" | "finished"`.

흐름은 스펙 §6.1 그대로다. 결정 사항:
- `start` 순서: 허용 목록 → `checkCiGate` → 일일 한도 → `lock.acquire` → `openThread` → `prepare` → `plan`. 각 실패 경로에서 잠금을 푼다(`finally`가 아니라 단계별 명시 해제 — 확인 대기 중에는 잠금을 유지해야 하므로).
- 확인 대기 타이머 30분 → `CODE_TASK_TIMED_OUT`, `workspace.discard()`, 잠금 해제.
- `confirm`은 요청자만. `admin`도 진행시킬 수 없다(취소만 가능).
- 구현 → 검증 → `changedEntries` → 빈 목록이면 `no-changes` → `findViolations` → 위반 있으면 `violations`(PR 없음) → `commitAndPush` → `createDraftPr` → `opened`, 잠금 해제 → 후속 보고 루프 시작(잠금과 무관, `setTimer` 사용, 1분 × 40회).
- 단계마다 `lock.update(stage)`.
- 일일 한도는 서비스 메모리의 카운터로 센다. KST 날짜가 바뀌면 0으로 돌아가고, 봇 재시작 시에도 0이 된다(받아들인다). 잠금 획득에 성공한 요청만 센다.
- 커밋 메시지는 `commitMessage()`, PR 본문 템플릿은 `prepare()` 뒤 `workspace.readPrTemplate()`로 읽는다.
- 진행 중(`running`) 취소: Task 6·7의 `{ signal }`에 `AbortController`를 넘겨 중단하고 `discard()`.

- [ ] **Step 1: 실패하는 테스트 작성** — 모든 부품을 가짜로 주입하고 가짜 타이머 사용:
  - 정상 경로: `start` → `awaiting`, 스레드에 계획 메시지와 버튼 → 요청자 `confirm` → `opened`, `createDraftPr`에 넘긴 `title`이 `[Feature/bot] …`, 본문에 요청자 ID·이름 없음, 잠금 해제됨, 후속 보고가 체크 결과와 UI diff를 게시.
  - 허용 목록 밖 → `not-allowed`, 잠금 시도 없음.
  - CI 게이트 실패 → `ci-not-ready`, 잠금 시도 없음.
  - 잠금 보유 중 두 번째 `start` → `busy`, 답에 첫 작업 스레드 ID.
  - 모델이 `refuse` → `refused`, 잠금 해제.
  - 요청자 아닌 사람의 `confirm` → `not-requester`, 상태 `awaiting` 유지. (Review Focus)
  - 30분 경과 → `timed-out`, `discard` 호출, 잠금 해제.
  - 검증 실패 → `failed`, 실패 tail 게시, push 없음, 잠금 해제.
  - diff 비어 있음 → `no-changes`, push 없음. (Review Focus)
  - 금지 경로 위반 → `violations`, push 없음.
  - 구현 중 관리자 `cancel` → 러너 signal abort, `canceled`, 잠금 해제.
  - 비요청자·비관리자 `cancel` → 거절.
  - `revise`: 확인 대기 중 요청자 피드백 → `runner.revise` 호출, 새 계획 게시, 타이머 재시작.
  - 계획 4500자 → 메시지 여러 개, 버튼은 마지막 메시지에만. (Review Focus)
  - `prepare`가 `project settings present`로 실패 → `failed`, 잠금 해제.
  - 러너 `reason: "sandbox"` → `failed`, push 없음.
  - 같은 날 `dailyQuota`번 잠금 획득 뒤 다음 `start` → `daily-limit`. 가짜 시계로 KST 자정을 넘기면 다시 가능.
  - `commitAndPush`에 넘긴 `message`에 요청자 ID가 없음.
- [ ] **Step 2: 실패 확인** → FAIL
- [ ] **Step 3: 구현** — 진행 중 작업은 메모리의 `Map<jobId, Job>` 하나로 둔다(동시에 한 건뿐이지만 끝난 작업의 `threadState` 응답을 위해 최근 20건을 남긴다).
- [ ] **Step 4: 통과 확인** — `npm test` → PASS
- [ ] **Step 5: 커밋** — `feat(bot): orchestrate code tasks from plan to draft PR`

### Task 11: 명령 판정·게이트웨이·조립

**Files:**
- Modify: `src/command.js`, `src/gateway.js`, `src/index.js`, `test/command.test.js`, `test/gateway.test.js`

**Interfaces:**
- Consumes: Task 10 서비스, Task 9 `CODE_TASK_THREAD_PREFIX`·문구.
- Produces:
  - `parseCommand(text)`가 `{ kind: "code-task", request }`(`/^!작업(?:\s+([\s\S]*))?$/`)와 `{ kind: "code-task-cancel" }`(`/^!취소$/`)를 더 돌려준다.
  - `startGateway({ ..., codeTask })` — `codeTask`가 없으면(설정 꺼짐) `!작업`에 `CODE_TASK_DISABLED`.
  - 버튼 `customId`: `codetask:confirm:<jobId>`, `codetask:cancel:<jobId>`. `Events.InteractionCreate`에서 처리하고 응답은 `ephemeral`.

- [ ] **Step 1: 실패하는 테스트 작성**
  - `command.test.js`: `"!작업 버튼 색 바꿔"` → `code-task`, `"!작업버튼"` → `question`, `"!작업"` → `code-task`·빈 요청, `"!취소"` → `code-task-cancel`.
  - `gateway.test.js`(기존 `fakeMessage`/`deliver` 확장):
    - 채널에서 `!작업 …` → `codeTask.start` 호출, 요청 문자열 전달.
    - 빈 요청 → `start` 호출 없이 사용법 답.
    - 봇 소유 `🛠 작업` 스레드에서 멘션 → 상태 `awaiting`이면 `revise`, 아니면 `CODE_TASK_FINISHED` 또는 진행 중 안내. `!취소` → `cancel`.
    - 사주 스레드 안의 `!작업`은 사주 입력으로 간다(기존 규칙 유지).
    - 일반 질문 스레드에서 `!작업` → 새 작업(스레드는 새로 연다).
    - 버튼 상호작용: `codetask:confirm:j1` → `confirm({ userId, jobId: "j1" })`, 서비스가 `finished`면 ephemeral `CODE_TASK_FINISHED`. (Review Focus: 낡은 버튼)
    - `codeTask` 미설정 → `CODE_TASK_DISABLED`.
- [ ] **Step 2: 실패 확인** → FAIL
- [ ] **Step 3: 구현** — `index.js`에서 `config.codeTask`가 있으면 부품을 조립해 `createCodeTaskService`를 만들고, 시작 시 `buildClaudeSettings`·`buildSrtSettings` 결과를 설정 파일 경로에 쓰고(`writeSettingsFile`), `service.recover()`를 `ClientReady` 뒤 호출한다. 시작 시 `github.checkCiGate()`도 한 번 돌려 결과를 로그에 남긴다(스펙 §5.5 "시작할 때와 작업마다"). 스레드 이름은 `codeTaskThreadName(request)`로 열고, 계획에서 받은 `title`로 바꾸지 않는다(이름 변경 API 호출을 줄인다). 버튼은 `ActionRowBuilder`/`ButtonBuilder`.
- [ ] **Step 4: 통과 확인** — `npm test` → PASS
- [ ] **Step 5: 커밋** — `feat(bot): route !작업 commands and confirm buttons to the code task service`

### Task 12: 문서와 실측

**Files:**
- Modify: `README.md`, `.env.example`

- [ ] **Step 1: `.env.example`에 스펙 §7 블록 추가** — `CODE_TASK_USER_IDS`, `CODE_TASK_ADMIN_IDS`, `CODE_TASK_HOME`, `CODE_TASK_GITHUB_REPO`, `CODE_TASK_GITHUB_TOKEN`, `CODE_TASK_DAILY_QUOTA`, `CODE_TASK_CLAUDE_SETTINGS_FILE`, `CODE_TASK_SRT_SETTINGS_FILE`, `SRT_BIN`.
- [ ] **Step 2: README 「코드 작업」 절 작성** — 스펙 §10 항목: 호출, 허용 목록, 잠금·취소, 호스트 준비(PAT 권한, `setup-code-task.sh`), 금지 경로와 이유, CI 선행 조건(§5.5), 받아들인 위험(§5.6), 수동 점검 절차. 첫 문단의 "읽기 전용 봇"을 "질의응답은 읽기 전용, 코드 작업은 샌드박스 안에서 쓰기"로 고친다.
- [ ] **Step 3: 전체 테스트** — `npm test` → 전부 PASS
- [ ] **Step 4: 수동 점검(사용자와 함께)** — 테스트 길드에서: `!작업`(CI 게이트 미충족이면 `CODE_TASK_CI_NOT_READY` 확인) → 게이트 충족 후 작은 문구 변경 요청 → 계획 → [진행] → draft PR 생성 → 체크·UI diff 보고. 두 번째 사용자의 동시 `!작업`이 거절되는지, 봇 재시작 시 `CODE_TASK_RESTARTED`가 남는지 확인. **draft PR 생성은 실제 리모트 쓰기이므로 사용자 확인 후에만 한다.**
- [ ] **Step 5: 커밋** — `docs(bot): document the code task command`

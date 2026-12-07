# 코드 작업 명령(`!작업`) 설계

- 작성일: 2026-12-07
- 상태: 설계 검토 중
- 범위: 디스코드 봇에 `@봇 !작업 <요청>` 명령을 추가해, 허용된 팀원의 요청으로 TEAMYG-Android 코드를
  고치고 draft PR을 연다

## 1. 목적

팀원이 디스코드에서 "OOO 기능을 ㅁㅁㅁ 하게 바꿔 줘"라고 하면, 봇이 develop 최신 코드를 보고 할 수
있는 작업인지 판단한 뒤 고쳐서 draft PR을 연다. **기획자도 개발자를 거치지 않고 코드 변경을 직접
제안할 수 있게 하는 것**이 목적이다. 머지 여부는 지금처럼 개발자가 PR 리뷰로 정한다.

지금 봇은 읽기 전용 질의응답 봇이다. 이 명령은 처음으로 **쓰기 권한과 코드 실행**을 봇에 들인다. 그래서
설계의 중심은 두 가지다.

- **피해 범위 축소**: 봇이 작성한 코드가 봇 소유자의 macOS 계정으로 gradle에서 실행된다(§4 A안). 계정
  경계로 막지 않는 대신 Claude Code 샌드박스, 좁은 PAT, 금지 경로 검사로 피해 범위를 줄인다.
- **특권 작업의 분리**: GitHub에 쓰는 일(push, PR 생성)은 모델이 아니라 봇의 Node 코드가 한다. 모델에게는
  GitHub 토큰을 넘기지 않는다.

## 2. 목표 · 비목표 · 반목표

**목표**
- 허용 목록의 팀원이 `@봇 !작업 <요청>`으로 작업을 시작한다.
- 봇은 먼저 변경 계획을 기획자도 읽을 수 있는 말로 스레드에 올리고, 요청자의 확인을 받은 뒤에 고친다.
- 봇 호스트에서 CI의 필수 체크와 같은 검사(`ktlintCheck`, `test`)를 통과한 변경만 draft PR로 연다.
- PR을 연 뒤 CI의 UI diff 코멘트와 체크 결과를 스레드에 옮겨, 기획자가 결과를 눈으로 확인하게 한다.

**비목표**
- 머지, ready 전환, 리뷰 승인. 이것은 개발자의 일로 남는다.
- PR을 연 뒤 같은 스레드에서 이어서 수정하는 것. v1에서는 새 `!작업`으로 새 PR을 연다.
- 빌드 설정·CI 변경(§5.3의 금지 경로). 이런 요청은 거절한다.
- APK 배포. 저장소에 배포 워크플로가 없고, 이번 범위에서 만들지 않는다.
- 문서 질의응답·Figma·사주의 동작 변경.
- 계정 수준 격리. 소유자가 A안을 골랐다(§4).

**반목표** (기술적으로 동작해도 실패로 본다)
- 모델에게 GitHub 토큰이 환경변수나 인자로 넘어간다.
- 봇이 `bot/*` 이외의 브랜치에 push한다.
- 작업 두 건이 동시에 돈다.
- 요청자가 확인하지 않은 변경이 PR로 올라간다.
- 기존 질의응답 봇의 읽기 전용 제약이 느슨해진다.
- 샌드박스가 꺼진 상태로 구현 단계가 돈다(§5.2).

## 3. 확정된 결정

봇 소유자와 대화에서 정한 것이다.

| 항목 | 결정 |
|---|---|
| 사용자 | 디스코드 사용자 ID 허용 목록. 소유자뿐 아니라 기획자를 포함한 팀원에게 연다 |
| 역할 | 요청자는 작업 요청과 draft PR 생성까지. ready 전환·머지는 개발자 |
| 작업 크기 | 미리 나누지 않는다. 봇이 계획을 올리고 요청자가 확인하는 단계가 크기 판단을 대신한다 |
| 거절 | 정책·디자인 미정, 서버 계약 변경 필요, 범위 과다면 계획 대신 이유를 답하고 멈춘다 |
| 코드 기준 | 작업마다 develop 최신에서 시작한다. 질의응답용 서브모듈 사본은 쓰지 않는다 |
| 검증 | 봇 호스트(개인 Mac, 상시 구동)에서 직접 빌드·테스트한다 |
| 결과 확인 | CI의 UI diff 코멘트(Roborazzi 전후 비교)를 스레드에 옮긴다 |
| 동시성 | 전역 잠금. 한 건이 진행 중이면 어느 스레드에서든 새 작업 요청을 거절한다 |
| 확인 대기 | 요청자가 30분 동안 확인하지 않으면 취소하고 잠금을 푼다 |
| 취소 | 요청자와 개발자(관리자 목록)가 진행 중인 작업을 취소할 수 있다 |
| 실행 계정 | 소유자 macOS 계정 그대로 (§4 A안). 위험을 알고 받아들였다(§5.6) |
| GitHub 인증 | 소유자의 fine-grained PAT (§4 2안). GitHub App은 조직 권한을 받을 수 없어 제외 |
| CI 시크릿 | `bot/*` 브랜치 PR에서는 CI가 진짜 시크릿·쓰기 토큰 없이 돌도록 팀에 CI 수정을 요청한다. 머지 전에는 `!작업`을 끈다(§5.5) |
| 리뷰 트리거 | `claude-code-review.yml`에 `ready_for_review` 트리거 추가를 같은 팀 PR로 요청한다(§6.6) |
| 요청자 표시 | PR 본문에 요청자 이름을 넣지 않고 디스코드 스레드 링크만 남긴다 |

## 4. 접근

### 실행 격리

`./gradlew test`는 봇이 작성한 Kotlin 코드를 실행한다. Claude Code의 도구 허용 규칙만으로는 그 코드가
무엇을 읽는지 막을 수 없다.

- **A. 같은 macOS 계정, 전용 클론만 분리** (채택): 별도 계정·컨테이너 준비가 없다. gradle이 소유자 계정으로
  돌아, 막지 않으면 `~/.ssh`, `bot/.env`, `gh` 인증 정보를 읽을 수 있다. Claude Code 샌드박스로 이 범위를
  줄인다(§5.2).
- **B. 전용 macOS 계정**: 소유자 홈을 파일 권한으로 막는다. 계정 생성·sudoers·SDK 이중 설치가 필요하다.
- **C. Docker 컨테이너**: 격리가 가장 강하다. Mac에서는 VM 위라 gradle이 느리고 SDK 이미지를 따로 관리한다.

소유자가 준비 부담을 이유로 A를 골랐다. B·C를 뺀 비용은 §5.6에 적는다.

### GitHub 인증

- **1. GitHub App**: 저장소 하나·짧은 토큰·봇 이름의 PR. 조직 관리자 설치가 필요한데 받을 수 없어 제외했다.
- **2. 소유자의 fine-grained PAT** (채택): TEAMYG-Android 하나에 Contents·Pull requests Read and write, Checks·Metadata Read만 준다(체크 결과 조회에 Checks 읽기가 필요하다).
  PR 작성자가 소유자로 찍히므로 제목 접두사와 본문으로 봇 PR임을 밝힌다(§6.6). 조직이 fine-grained
  PAT를 막아 classic PAT가 필요해지면 **진행을 멈추고 소유자에게 다시 묻는다.** classic PAT는 소유자가
  접근하는 모든 저장소에 권한이 생기고, A안에서는 그 토큰이 모델이 닿을 수 있는 곳에 있다.

인증 부분은 교체 가능하게 둔다. 나중에 App 권한을 받으면 토큰 발급 함수만 바꾼다.

## 5. 안전 규격

### 5.1 디렉토리

| 경로 | 용도 |
|---|---|
| `CODE_TASK_HOME/clone/TEAMYG-Android` | **작업 클론.** 모델이 읽고 고치고 gradle을 돌린다. 봇 코드가 커밋·push한다 |
| `CODE_TASK_HOME/gradle-home` | 봇 전용 `GRADLE_USER_HOME` |
| `CODE_TASK_HOME/android-home` | 봇 전용 `ANDROID_USER_HOME` |
| `bot/data/code-task/lock.json` | 전역 잠금(§6.3) |

- `CODE_TASK_HOME`은 **저장소(`REPO_ROOT`) 밖**이어야 하고, 안이면 시작 오류다. 사주 샌드박스와 같은 규칙이다.
  Claude Code는 작업 디렉토리의 모든 상위 디렉토리에서 `CLAUDE.md`를 읽으므로, 클론이 이 저장소 안에 있으면
  이 저장소의 루트 `CLAUDE.md`가 작업 세션에 실린다.
- 작업 클론은 소유자가 직접 쓰는 TEAMYG-Android 체크아웃과 **다른 클론**이다. 소유자 작업 중인 브랜치와
  커밋하지 않은 변경을 봇이 건드리지 않게 하기 위해서다.
- **gradle 홈을 소유자와 나누는 이유**: 같은 `~/.gradle`을 쓰면 샌드박스 안의 `./gradlew`가 소유자가 샌드박스
  밖에서 띄운 gradle 데몬을 재사용해, 빌드와 테스트가 샌드박스 밖에서 돈다. Kotlin 컴파일 데몬도 같다. 또
  `~/.gradle`에 쓸 수 있으면 봇 코드가 `init.d/*.gradle`을 심거나 빌드 캐시를 오염시켜, 소유자의 다음 빌드에서
  전체 권한으로 실행될 수 있다. 대가로 디스크 수 GB와 느린 첫 빌드를 감수한다.
- gradle은 `--no-daemon`과 `-Pkotlin.compiler.execution.strategy=in-process`로 돌린다. 데몬은 프로세스 그룹에서
  떨어져 나가 §6.3의 종료로 잡히지 않기 때문이다. 작업 시작마다 봇 gradle 홈의 `init.d/`와 `gradle.properties`를
  봇 코드가 정해 둔 내용으로 되돌린다.

### 5.2 Claude Code 샌드박스

구현 단계의 `claude`는 Claude Code 샌드박스(macOS Seatbelt)를 켠 상태로만 돈다. 샌드박스는 `Bash`와 그 자식
프로세스(gradle과 테스트 코드 포함)의 파일·네트워크 접근을 제한한다. 목표 구성은 이렇다.

- **쓰기**: `CODE_TASK_HOME` 아래(작업 클론, 봇 gradle 홈, 봇 Android 홈)만 허용한다.
- **읽기는 허용 목록으로 한다**: `sandbox.filesystem.denyRead: ["~/"]`로 홈 전체를 막고, `allowRead`로
  `CODE_TASK_HOME`, Android SDK, JDK처럼 빌드에 필요한 경로만 다시 연다. 막을 경로를 나열하는 방식은 새
  비밀값 파일을 놓치므로 쓰지 않는다. `bot/`, `~/.ssh`, `~/.gradle`, `~/.claude`는 다시 열지 않는다.
  보호 경로(`REPO_ROOT`, `bot/data/code-task/`, 설정 파일 디렉토리)는 `denyRead`에 이름으로도 넣어, 저장소가
  홈 밖에 있어도 막힌다. 보호 경로 목록은 필수 인자이고 비어 있으면 설정을 만들지 않는다.
- **네트워크**: `sandbox.network.allowedDomains`에 gradle 의존성 도메인(`repo.maven.apache.org`, `dl.google.com`,
  `maven.google.com`, `plugins.gradle.org`, `services.gradle.org` 등)만 둔다. 샌드박스는 로컬 프록시로 강제하고,
  macOS에서는 JVM용 프록시 설정을 `JAVA_TOOL_OPTIONS`로 직접 주입한다(계획 검수에서 `srt` 소스로 확인).
  정확한 도메인 목록은 빌드 로그로 정한다.
- **자동 승인**: `sandbox.autoAllowBashIfSandboxed: true`와 `permissions.allow: ["Edit(*)", "Write(*)"]`를 둔다.
  `dontAsk`는 승인이 필요한 호출을 모두 거부하므로, 이것이 없으면 구현 단계가 파일을 고치지도 gradle을
  돌리지도 못한다. 작업 디렉토리 밖 쓰기는 `blockWritesOutsideWorkingDirectories: true`로 막는다.
- **루프백**: gradle은 테스트 워커 JVM과 루프백 TCP로 통신하므로 `allowLocalBinding`을 켜야 한다(§5.6).
- **강제**: `sandbox.failIfUnavailable: true`, `allowUnsandboxedCommands: false`. 샌드박스가 시작 뒤에 실패하면
  명령이 `Sandbox is required…`로 거부되고 세션은 계속 돌므로, 봇 코드는 이 문구를 감지해 작업을 실패로 끝낸다.
- 샌드박스를 우회하는 설정(`excludedCommands`)은 쓰지 않는다.
- 샌드박스 설정은 `CODE_TASK_HOME` 밖, 봇 코드가 관리하는 파일에 두고 `--settings`로 넘긴다. 목록형 설정은
  출처끼리 합쳐지므로, 다른 출처가 `allowWrite`나 `excludedCommands`를 더하지 못하게 §5.4의 출처 제한과 함께 쓴다.

**검증 먼저**: gradle 데몬과 Android 빌드가 이 샌드박스 안에서 정상 동작하는지는 아직 확인하지 않았다.
구현 계획의 첫 태스크로 실제 작업 클론에서 `./gradlew ktlintCheck test`를 샌드박스 안에서 돌려 본다.
동작하지 않으면 구현을 멈추고 소유자에게 B·C안 재검토를 묻는다. 샌드박스 없이 A안을 진행하지 않는다.

§6.1의 5단계 검증(봇 코드가 직접 돌리는 gradle)도 같은 샌드박스 설정 아래에서 돌린다. 테스트 코드는
모델이 썼으므로 봇 코드가 실행하더라도 신뢰할 수 없다. 구현 방식(`claude` 경유 실행인지, Seatbelt
프로파일을 직접 쓰는지)은 첫 태스크의 검증 결과로 정한다.

### 5.3 금지 경로

CI의 `test.yml`·`ktlint.yml`은 PR 코드로 gradle을 돌리면서 `KAKAO_NATIVE_APP_KEY`·`GOOGLE_SERVICES_JSON`
시크릿을 넘긴다. 봇이 빌드 스크립트를 고치면 그 시크릿을 빼낼 수 있다. 그래서 diff가 아래를 건드리면
**push하기 전에 봇 코드가 거부한다.**

- `.github/**`
- `build-logic/**`
- `gradle/**` (`libs.versions.toml`, wrapper 포함)
- `*.gradle.kts`, `*.gradle`, `gradle.properties`, `gradlew`, `gradlew.bat`
- `local.properties`, `**/google-services.json`
- `.claude/**`, `CLAUDE.md`, `**/CLAUDE.md`
- 심볼릭 링크 추가, 서브모듈 변경, 실행 권한 변경

모델에게도 같은 목록을 알려 계획 단계에서 거절하게 하지만, **강제는 봇 코드의 검사가 한다.**

작업 클론에는 진짜 시크릿을 두지 않는다. `local.properties`에는 `KAKAO_NATIVE_APP_KEY=dummy`를,
`app/google-services.json`에는 패키지명만 맞춘 가짜 파일을 둔다. CI의 UI diff 워크플로도 같은 방식으로
시크릿 없이 빌드한다.

### 5.4 `claude` 실행 인자와 환경

- 작업 디렉토리는 작업 클론이다.
- **계획 단계**: 사주 러너처럼 `--tools "Read,Glob,Grep"`으로 내장 도구 자체를 이 셋으로 한정한다.
  `--allowed-tools`는 화이트리스트가 아니고, `dontAsk`에서도 승인이 필요 없는 호출(`Agent`, 읽기 전용 `Bash`)은
  목록에 없어도 돌기 때문이다.
- **구현 단계**: 같은 세션을 이어(`--resume`) `Read`, `Glob`, `Grep`, `Edit`, `Write`, `Bash`를 연다. `WebFetch`,
  `WebSearch`, `Agent`는 계속 끈다. `Bash(./gradlew:*)` 같은 접두사 규칙을 두더라도 읽기 전용 명령
  (`cat`, `grep`, `git log` 등)은 승인 없이 돌므로, **Bash의 실제 경계는 샌드박스다.** `git commit`·`git push`는
  거부 규칙으로 막는다. 커밋은 봇 코드가 한다.
- `Read`·`Edit`·`Write`는 샌드박스가 아니라 권한 규칙을 따른다. 작업 디렉토리 밖 `Read`는 `dontAsk`에서 거부된다.
  `blockReadsOutsideWorkingDirectories`는 켜지 않는다. 켜면 샌드박스 Bash가 봇 gradle 홈·Android SDK를 못 읽는다. `Grep(path)`·`Glob(path)` 경로 규칙은 매칭되지 않으므로 쓰지 않는다.
- `--resume`은 첫 실행의 시스템 프롬프트를 그대로 쓴다. 구현 단계 지시는 시스템 프롬프트가 아니라 사용자
  메시지로 넘긴다.
- **소유자 쪽 컨텍스트 차단**: `--setting-sources project`로 소유자 `~/.claude` 설정과 `CLAUDE.md`를 뺀다.
  `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`로 자동 메모리를 끈다. 자동 메모리는 승인 없이 써지므로, 켜 두면 한 작업의
  모델이 다음 작업에 메모를 남길 수 있다. 저장소 밖 `CODE_TASK_HOME`에 클론을 두어 상위 `CLAUDE.md`를 막는다(§5.1).
- **작업 클론의 프로젝트 설정**: TEAMYG-Android의 `CLAUDE.md`는 그 저장소 규칙이므로 로드되게 둔다. 그러려면
  `project` 출처가 필요한데, 같은 출처의 `.claude/settings*.json` 훅은 샌드박스 밖에서 돈다. develop에는 지금 이
  파일이 없다. 작업 준비 단계에서 이 파일이 있으면 작업을 시작하지 않고 실패로 끝낸다.
- 환경변수는 허용 목록으로 만든다. 기존 `withoutSecrets`는 거부 목록이므로 새 함수를 둔다. `GRADLE_USER_HOME`,
  `ANDROID_USER_HOME`, `JAVA_HOME`, `ANDROID_HOME`, `PATH`, `HOME` 정도만 넘긴다.
- 모델은 `claude-sonnet-5-5`를 쓴다(기존 러너와 같다).

### 5.5 CI 쪽 전제 (선행 조건)

봇이 쓴 코드는 CI에서도 실행된다. 현재 `test.yml`·`ktlint.yml`은 `bot/*` 같은 같은 저장소 브랜치의 PR에서
`restore-app-secrets`로 진짜 `local.properties`·`app/google-services.json`을 쓰고 `./gradlew test`를 돌린다. 또
`actions/checkout`이 `persist-credentials`를 끄지 않아 `checks: write`·`pull-requests: write` 권한의 `GITHUB_TOKEN`이
`.git/config`에 남는다. 그래서 봇이 쓴 코드(테스트든 본 코드든)가 사람이 리뷰하기 전에 다음을 할 수 있다.

- 진짜 시크릿을 읽어 밖으로 보낸다.
- `GITHUB_TOKEN`으로 `unit-test`라는 이름의 성공 체크를 만들어 develop ruleset의 필수 체크를 속인다.

§5.3의 금지 경로 검사는 이것을 막지 못한다. 테스트 코드 수정을 금지해도 막지 못한다. 테스트가 실행하는 본
코드도 봇이 고치기 때문이다. 그래서 **팀 개발자에게 TEAMYG-Android CI 수정 PR을 요청한다.**

- `test.yml`·`ktlint.yml`: PR의 head 브랜치가 `bot/`으로 시작하면 `restore-app-secrets` 대신 UI diff처럼 가짜 값
  (`KAKAO_NATIVE_APP_KEY=dummy`, 가짜 `google-services.json`)을 쓴다.
- 같은 두 워크플로의 `actions/checkout`에 `persist-credentials: false`를 넣는다.
- `claude-code-review.yml`에 `pull_request` `ready_for_review` 트리거를 더한다(§6.6).

**선행 조건으로 강제한다.** 봇은 시작할 때와 작업마다 GitHub API로 develop의 `test.yml`을 읽어, `bot/` 분기 조건과
`persist-credentials: false`가 있는지 확인한다. 없으면 `!작업`은 "CI 준비가 안 됐다"고 답하고 돌지 않는다. 확인
방식(문자열 표식인지 YAML 파싱인지)은 팀 PR의 실제 형태에 맞춰 정한다.

### 5.6 받아들인 위험

A안을 고르면서 받아들인 위험이다. 샌드박스가 기대대로 동작하는 것을 전제로 한다.

- **`allowRead`로 다시 연 경로**: SDK·JDK 등 다시 연 경로 안에 비밀값이 생기면 읽힌다.
- **루프백과 디버거 포트**: `allowLocalBinding` 때문에 샌드박스 안 코드가 이 Mac의 아무 localhost 포트에나 접속할 수 있다(adb 5037, IDE 서버, 로컬 개발 서버 등). adb는 닿는다고 보고 받아들이고, 봇 호스트에서 인증 없는 로컬 서버를 띄워 두지 않는다. JDWP(디버거
  포트)는 시작 때와 작업 중에 `-agentlib:jdwp` JVM이 있으면 거부하는 JDWP 가드로 줄인다. 전용 macOS 계정을
  써도 루프백은 공유하므로 막지 못한다.
- **`github.com`·`release-assets.githubusercontent.com` 허용**: gradle wrapper 내려받기 때문에만 네트워크 허용
  목록에 둔다.
- **모델의 gradle 의존성 내려받기 미검증**: Claude Code 샌드박스 안에서 모델이 직접 돌리는 gradle은 JVM 프록시
  에이전트가 주입되지 않아 시험하지 못했다. 의존성은 준비 스크립트가 미리 캐시하고, 판정은 `srt` 아래 봇 코드의
  검증이 한다.
- **PR 생성 실패 시 브랜치 잔존**: push 뒤 PR 생성이 실패하면 `bot/*` 브랜치가 리모트에 남는다.
- **도메인 프론팅**: 네트워크 허용 목록은 도메인 프론팅으로 우회될 수 있다고 문서가 경고한다.
- **샌드박스 자체의 결함이나 우회**: 그 경우 소유자 계정 전체가 노출된다. B·C안이라면 계정·컨테이너
  경계가 한 겹 더 있었다.
- **`claude` 인증 정보**: 모델 프로세스가 쓰는 인증 정보는 같은 계정에 있다. 유출되면 소유자 구독 사용량이
  도용된다. 의심되면 폐기하고 다시 발급한다.
- **PAT**: `bot/.env`에 있다. 샌드박스 읽기 거부로 막지만, 뚫리면 TEAMYG-Android 쓰기 권한이 샌다.
  fine-grained로 저장소 하나에 묶어 피해를 그 저장소로 한정한다. develop은 ruleset으로 보호돼 있다(§6.8).
- **간접 프롬프트 인젝션**: 저장소 코드·주석에 심은 지시를 모델이 따를 수 있다. 결과는 금지 경로 검사와
  요청자 확인, 개발자 리뷰를 거치므로 develop까지 가지 않는다. CI에서 실행되는 것은 §5.5로 막는다.
- **남은 프로세스 점검을 피하는 샌드박스 프로세스**: 점검은 봇 uid의 `lsof` 목록에서 클론이나
  `CODE_TASK_HOME` 아래의 작업 디렉토리·열린 파일·실행 파일을 쥔 프로세스만 본다. `cd /` 하고 파일을 닫은 채
  쓸 때만 잠깐 여는 프로세스는 보이지 않고 살아남는다. 그런 프로세스는 여전히 다음을 할 수 있다.
  - 준비·정리 단계의 재귀 삭제(중첩 `.git` 제거)와 경쟁해 중간 경로를 심볼릭 링크로 바꿔치기한다.
    `lstat` 확인과 삭제 사이의 틈은 삭제가 끝날 때까지 이어진다(Node에 `unlinkat`이 없다).
  - 허용된 `github.com` 출구로 저장소 코드를 내보낸다.
  - 봇이 클론 `.git` 아래에 쓰는 파일(fetch가 받는 객체 `objects/xx/*`·`objects/pack/*`, 준비가 쓰는 `HEAD`와
    `index`)의 상위 디렉토리를 심볼릭 링크로 바꿔, 해시 이름이나 고정 이름의 파일을 다른 디렉토리에 쓰게 한다.
    내용은 git 객체·커밋 SHA·index로 정해져 있어 공격자가 고를 수 없다. `.git` 자체를 바꿔치기하는 경우도 같다.
  - 클론 `.git/config`를 다시 심는다. 클론 `.git`을 그대로 쓰는 봇 호출(`rev-parse` 읽기, 기준 내보내기
    `pack-objects`)은 그 설정을 읽지만, 이 호출들이 따르는 키 가운데 명령을 실행하는 것은 없다(훅·fsmonitor는
    `-c`로 끈다). 이것은 git 버전마다 다시 확인해야 하는 전제다.

  다음은 더는 할 수 없다.
  - PAT를 얻는 것. 봇 전용 git 디렉토리에서 push하고, askpass는 `https://github.com` 두 프롬프트에만 답한다.
  - 검사하지 않은 트리를 push하는 것. 커밋은 해시 검증한 봇 전용 객체 저장소에서 만들고 검사한다.
  - 클론 설정의 필터(clean·smudge)·`insteadOf`·`protocol.*.allow`로 호스트 코드를 실행하는 것. 작업 트리를
    다루는 git과 fetch·push는 봇 전용 git 디렉토리의 고정 설정으로 돈다.
  - 심어 둔 `.git/logs/*` 심볼릭 링크로 reflog 줄(다시 심은 `user.name` 포함)을 호스트 파일에 덧붙이는 것.
    봇은 클론에서 ref를 쓰는 git을 부르지 않는다. `HEAD`는 봇이 직접 지우고 `wx`로 써서 기준 SHA에 분리해 두고,
    `sanitizeGitDir`이 `.git/logs`를 지운다. `core.logAllRefUpdates=false`로는 부족하다. git은 이미 있는 reflog에는
    그 설정과 상관없이 덧붙인다. 근본 원인은 같은 macOS 계정을 쓰는 A안(§4)이다. 전용 계정을
  쓰는 B안이면 uid로 프로세스를 가르고 계정 경계로 파일을 막아 이 틈이 닫힌다.

  이 방어들은 실제 `srt`·seatbelt 샌드박스 안에서는 아직 시험하지 않았다. 샌드박스가 클론 `.git` 아래에 쓸 수
  있는지, 점검을 피하는 프로세스를 실제로 남길 수 있는지는 모의·로컬 git 테스트로만 확인했다.

## 6. 구조

### 6.1 흐름

```
@봇 !작업 <요청>
 ├─ 허용 목록 아님 → 거절
 ├─ 잠금 있음 → "○○님 작업 진행 중" + 그 스레드 링크로 거절
 └─ 잠금 획득, 스레드 생성 (이름 "🛠 작업 · <요약>")
     1. 준비      작업 클론을 origin/develop 최신으로 초기화, 가짜 시크릿 배치
     2. 계획      claude(읽기 전용) → 계획 또는 거절 사유
                  ├─ 거절 → 스레드에 이유, 잠금 해제, 종료
                  └─ 계획 → 스레드에 계획 + [진행] [취소] 버튼
     3. 확인 대기  요청자만 [진행] 가능. 스레드에서 멘션하면 계획을 고쳐 다시 올린다
                  30분 무응답 → 취소
     4. 구현      claude(쓰기, 샌드박스) → 파일 수정, 스스로 gradle을 돌리며 고친다
     5. 검증      봇 코드가 직접 ./gradlew ktlintCheck test assembleAllDebugAndroidTest 실행
                  (CI 필수 체크와 같은 범위, 샌드박스, 모델의 "통과했다"를 믿지 않는다)
                  실패 → 스레드에 실패 요약, 잠금 해제, 종료
     6. 검사      git diff로 변경 파일 목록을 얻어 금지 경로 검사
     7. 게시      봇 코드가 커밋 → bot/<날짜>-<짧은id> push → draft PR 생성
                  스레드에 PR 링크와 변경 요약, 잠금 해제
     8. 후속      (잠금 없이) CI 체크 결과와 UI diff 코멘트를 기다려 스레드에 옮긴다
```

7단계의 push는 PAT를 인자에도 환경변수에도 넣지 않는다. 같은 uid의 프로세스는 다른 프로세스의 인자를
`ps`로 읽을 수 있기 때문이다. push마다 `bot/data/code-task/push-*/`(0700)에 0600 토큰 파일과 `GIT_ASKPASS`
도우미를 `wx`로 만들고, git은 도우미의 표준 출력으로 토큰을 받는다. 도우미 경로와 토큰 파일 경로만 환경으로
넘긴다. push가 끝나면 실패해도 디렉토리째 지운다. `bot/data/code-task/`는 보호 경로라 샌드박스 읽기 거부
목록(`denyRead`)에 이름으로 들어간다. 작업 클론의 `.git/config`나 credential helper에는 저장하지 않는다. 다음
작업의 모델이 읽을 수 있기 때문이다.

push하는 것은 검사한 커밋 그 자체다. 커밋은 클론이 아니라 push 디렉토리 안 봇 전용 git 디렉토리(고정 설정,
자기 객체 저장소, alternates 없음)에서 만든다.

1. 기준 커밋과 그 트리만(그 디렉토리의 `shallow`에 기준 SHA를 적어 역사를 끊는다) 클론 객체 저장소에서
   `pack-objects`로 꺼내고, `.pack`만 옮겨 `index-pack --strict`로 들여온다. git은 보통 읽기에서 객체 해시를
   확인하지 않으므로, 점검을 피한 프로세스가 클론 저장소에 팩이나 느슨한 객체를 심어 기준 트리를 바꿔치기하면
   클론을 통해 읽는 diff는 속는다. index-pack은 모든 객체 이름을 내용에서 다시 계산하므로 바뀐 객체는 다른
   이름으로 들어가고, 기준 트리가 빠져 실패한다.
2. 이후 클론 객체 저장소는 보지 않는다. 기준 트리를 새 인덱스로 읽고(`read-tree`) 클론 작업 트리를
   `add -A`로 스테이징해 금지 경로를 검사하고, `write-tree`·`commit-tree -p <기준>`으로 커밋을 만든다.
3. 그 커밋(SHA)을 다시 읽어 트리가 검사한 트리와 같은지, 부모가 기준 커밋 하나뿐인지 확인하고, 그 디렉토리에서
   `기준..SHA` diff의 금지 경로를 다시 검사한 다음 `<SHA>:refs/heads/bot/*`로 push한다.

인덱스·`HEAD`·브랜치 ref·객체 저장소 모두 봇 전용이라 클론 쪽에서 바꿀 수 없다. 대체 ref(`refs/replace`)와
graft는 꺼 둔다. 기준이 develop 끝이 아니면 기준 트리 전체가 함께 전송된다(받는 쪽이 이미 가진 객체).

작업 트리 파일을 해시하거나 쓰는 다른 git 호출(1단계의 fetch·`reset --hard`·`clean`, 6단계의 diff, 정리의
`reset --hard`·`clean`)도 클론 `.git`이 아니라 `bot/data/code-task/view-*`에 호출마다 새로 만드는 봇 전용 git
디렉토리를 `GIT_DIR`로, 클론을 `GIT_WORK_TREE`로 써서 돈다. 이미 있는 객체는 alternate로 클론에서 읽고 새
객체는 봇 디렉토리에 쓴다(fetch만 클론 저장소에 쓴다). 그래서 `sanitizeGitDir` 뒤에 클론 `.git/config`에 다시
심은 `filter.*.clean`·`smudge`·`url.*.insteadOf`·`protocol.ext.allow`는 작업 트리의 `filter=` 속성이 있어도
적용되지 않는다. 클론 index는 공격자가 만든 파일일 수 있어 읽지 않고 지운 뒤 새로 쓴다. 클론 `.git`을 그대로
쓰는 git 호출은 `rev-parse` 읽기와 기준 내보내기(`pack-objects`, 설정은 봇 디렉토리)뿐이다. 둘 다 클론 `.git`에
아무것도 쓰지 않고, 필터나 원격 도우미를 실행하지 않는다. 클론에서 ref를 쓰는 git(`update-ref`·`symbolic-ref`·
`checkout`)은 부르지 않는다. 이미 있는 reflog에는 `core.logAllRefUpdates`와 상관없이 덧붙이므로, 심어 둔
`.git/logs/HEAD` 심볼릭 링크로 호스트 파일에 줄이 붙기 때문이다. 준비는 클론 `HEAD`를 봇이 직접 지우고 `wx`로 써서
기준 SHA에 분리해 두고(`bot-work` 브랜치는 더 만들지 않는다), `sanitizeGitDir`은 `.git/logs`를 지운다. 다음 fetch의
협상 힌트는 클론 `HEAD`에서 읽는다.

봇이 샌드박스 밖에서 부르는 모든 git 호출은 훅·fsmonitor·untracked cache·서브모듈 검사를 끄는 `-c` 인자를
붙이고, 호출 직전에 작업 트리를 심볼릭 링크를 따라가지 않고 훑어 루트 외의 `.git`이 하나라도 있으면 거부한다.
중첩 저장소가 있으면 git이 그 안에서 `git status`를 띄우고, 그 저장소의 `core.fsmonitor` 같은 설정이 소유자
권한으로 실행되기 때문이다. 1단계 준비와 실패 뒤 정리는 그런 `.git`을 지우고 진행한다. 지우지 않으면 한 번
심어진 중첩 저장소 때문에 이후 작업이 모두 거부된다. `rmSync`는 경로 중간의 심볼릭 링크를 따라가므로, 이
삭제는 남은 프로세스 점검이 깨끗할 때만 돌고(아래), 지우기 직전에 상위 경로를 하나씩 `lstat`해 심볼릭
링크나 디렉토리가 아닌 것이 있으면 거부한다. 탐색은 `fs.promises`로 비동기로 돈다.

남은 프로세스 점검은 봇 uid의 열린 파일 목록(`lsof -n -P -u <uid> -F pRn`) 하나를 받아 `CODE_TASK_HOME`과
작업 클론 아래의 파일·작업 디렉토리·실행 파일을 잡은 프로세스를 찾고(심볼릭 링크를 푼 경로도 함께 비교),
`SIGKILL`로 종료한 뒤 다시 확인한다. `lsof +D`는 트리 전체를 훑어 작업이 파일을 잔뜩 만들면 시간 초과를
일으킬 수 있고 gradle 홈을 포함하면 너무 커서 쓰지 않는다. `setsid`·`nohup`으로 `claude`의 프로세스 그룹을
벗어난 자식은 §6.3의 그룹 종료로 잡히지 않기 때문에 이 점검이 필요하다. 봇 자신과 그 조상(`R` 필드로 따라
올라간다)은 범위 안에 있어도 죽이지 않는다. 그 밖에는 샌드박스 자식이 아니어도 범위 안의 봇 uid 프로세스는
모두 죽는다(소유자 셸, IDE, Spotlight 색인). 점검이 도는 때:

- `!작업` 시작 전(1단계 준비 앞). 동시에 들어온 두 번째 시작과 종료 처리(정리 포함)가 진행 중일 때의 시작은
  점검 없이 `busy`다. 진행 중인 작업이나 정리의 git 자식 프로세스를 죽이지 않기 위해서다.
- 4단계 구현 뒤, 5단계 검증 뒤(성공·실패·취소 모두).
- 7단계 커밋 직전과 push 직전. 작업 공간의 `commitAndPush`가 점검 함수를 필수 인자로 받는다.
- 정리(discard)를 하는 모든 종료 직전(실패, 런너 예외, 취소, 확인 시간 초과, 종료 신호).

`lsof`가 종료 코드 1을 내면 표준 출력과 표준 오류가 모두 비었을 때만 "없음"으로 보고, 그 밖의 실패·시간
초과는 깨끗하지 않은 것으로 본다. 깨끗하지 않으면 그 단계로 넘어가지 않고 `stray-processes`로 끝낸다.
이때와 정리 직전 점검이 깨끗하지 않을 때는 **격리**한다. 작업 클론을 정리하지 않고, 잠금을 풀지 않으며,
스레드에 `CODE_TASK_QUARANTINED`를 남긴다. 다음 `!작업`은 점검을 다시 해 깨끗하면 쥐고 있던 잠금을 풀고
시작하고, 아니면 `quarantined`(`CODE_TASK_QUARANTINE_HELD`)로 거절한다. 재시작 뒤 복구도 같은 점검을 하고
더러우면 잠금 파일을 남긴 채 격리 상태로 뜬다. 소유자가 남은 프로세스를 직접 종료하면 다음 요청이나
재시작에서 풀린다(README "격리"). 홈 밖에 작업 디렉토리를 두고 홈 아래 열린 파일도 없는 프로세스는 이
점검으로 잡지 못한다(최선 노력).

그런 프로세스가 점검 뒤에 `.git/config`를 고쳐도 push는 영향을 받지 않는다. push는 원격 이름이 아니라 봇이
만든 `https://github.com/<저장소>.git`으로 하고, 위에서 커밋을 만든 봇 전용 git 디렉토리를 `GIT_DIR`로 써서
돈다(클론 객체 저장소를 가리키는 환경 변수나 alternates 없음). 클론 설정 파일은 읽히지 않으므로
`url.*.insteadOf`·`remote.*.pushurl`·`http.proxy`·`http.sslVerify` 같은 키가 끼어들 수 없다. `-c`로는 다른
파일의 `insteadOf`를 무를 수 없어서 이렇게 했다. 그래도 `credential.helper=`·`http.sslVerify=true`·`http.proxy=`를
함께 넘긴다.
askpass 도우미는 git이 넘기는 프롬프트가 정확히 `Username for 'https://github.com': ` 또는
`Password for 'https://x-access-token@github.com': `일 때만 답하고, 다른 호스트에는 아무것도 출력하지 않고
실패한다. 강제 종료로 정리 코드가 돌지 못해 남은 `push-*`·`view-*` 디렉토리는 시작 복구가 지운다.

### 6.2 명령 판정 (`command.js`)

`!작업` 뒤에 공백과 요청이 있을 때만 명령이다. `!사주`와 같은 규칙이다. 요청이 비어 있으면 사용법을
답한다. 작업 스레드(봇 소유 + 이름 접두사 `🛠 작업`) 안의 멘션은 확인 대기 중일 때 계획 수정 요청으로
읽고, 그 밖의 상태에서는 "진행 중" 또는 "끝난 작업"이라고 답한다.

### 6.3 전역 잠금

- `lock.json`에 작업 id, 요청자 id, 스레드 id, 단계, 시작 시각을 적는다. `open(..., "wx")`로 만들어 원자적으로
  획득한다.
- 잠금 파일은 `bot/data/code-task/lock.json`(봇 디렉토리 기준)이다. 샌드박스가 쓸 수 있는 `CODE_TASK_HOME`에
  두면 작업 코드가 잠금을 지우거나, 요청자 id를 읽어 PR에 옮기거나, 봇이 쓰는 임시 파일 이름에 심볼릭 링크를
  심어 호스트 파일을 덮어쓰게 할 수 있다. 단계 갱신은 무작위 이름의 임시 파일을 `wx`·0600으로 만든 뒤
  `rename`한다.
- 새 `!작업`은 잠금 파일이 없어도 메모리에 끝나지 않은 작업이 있으면 거절한다.
- 봇이 시작할 때 잠금이 남아 있으면 그 작업은 프로세스와 함께 죽은 것이다. 남은 프로세스 점검이 깨끗하면
  잠금을 지우고, 아니면 잠금을 남긴 채 격리한다(§6.1). 어느 쪽이든 그 스레드에 "봇이 재시작돼 작업이
  중단됐다"고 남긴다.
- 남은 프로세스 점검이 깨끗하지 않게 끝난 작업은 잠금을 풀지 않는다(격리, §6.1). 다음 시작의 점검이
  깨끗할 때 풀린다.
- 잠금은 잠금 획득부터 PR 생성 또는 실패까지 유지한다. 확인 대기 중에도 잡고 있다.
- 단계별 시간 제한: 계획 10분, 확인 대기 30분, 구현 40분, 검증 20분. 넘으면 실패로 끝낸다.
  `claude`와 gradle은 프로세스 그룹째 종료한다.
- 기존 `rate-limiter`의 동시 실행 슬롯과는 별개다. 작업 모드는 이 잠금만 쓴다.

### 6.4 취소

[취소] 버튼 또는 스레드에서 `@봇 !취소`. 요청자와 `CODE_TASK_ADMIN_IDS`만 쓸 수 있다. 실행 중인 프로세스를
종료하고, 작업 클론의 변경을 버린 뒤 잠금을 푼다. 이미 PR을 연 뒤에는 취소할 것이 없다고 답한다.

### 6.5 계획 형식

기획자가 읽는 글이다. 아래만 담는다.

- 무엇이 어떻게 달라지는가 (화면·동작 기준)
- 바꿀 파일 수와 대표 경로
- 확인이 필요한 가정이 있으면 그 목록
- UI diff로 확인할 수 있는 변경인지 여부

계획과 모든 작업 모드 응답에는 질의응답 봇의 페르소나와 밈을 **싣지 않는다.** 기획자가 계획을 정확히 읽고
확인해야 하기 때문이다. 욕설 필터는 그대로 거친다.

### 6.6 PR 형식

- 제목: `[<유형>/bot] <요약>`. `<유형>`은 `Feature`·`Bug`·`Refactor` 중 하나로, 저장소의 `auto-assign.yml`이
  라벨을 붙이는 패턴(`^\[([A-Za-z]+)(?:\/[^\]]+)?\]`)에 맞춘다.
- draft로 연다. `claude-code-review.yml`은 draft에서 돌지 않는다. 지금은 `ready_for_review` 트리거도 없어서 ready로
  바꿔도 리뷰가 돌지 않는다. §5.5의 팀 PR로 트리거가 추가되면 개발자가 ready로 바꿀 때 리뷰가 돈다. 봇은
  `@claude` 코멘트를 달지 않는다.
- 본문: 원래 요청, 확인된 계획, 변경 요약, 로컬 검증 결과, 디스코드 스레드 링크, "디스코드 봇이 연 PR" 표시.
  **요청자 이름은 넣지 않는다.** 저장소가 public이고 표시 이름이 실명일 수 있다. 스레드 링크는 서버 멤버만
  열 수 있으므로 개발자는 링크로 요청자를 확인한다. 원래 요청 문구에 실명이 들어 있을 수 있으므로, 계획 확인
  단계에서 "이 요청 문구가 public PR에 그대로 실린다"고 요청자에게 알린다. 저장소의 `PULL_REQUEST_TEMPLATE.md`가 있으면 그 내용을 맨 위에 두고 봇 섹션을 아래에 붙인다(빈칸은 채우지 않는다).
- 커밋 작성자는 PAT 소유자다. 커밋 메시지는 저장소 관례를 따르고, 요청자 이름은 적지 않는다.

### 6.7 후속 보고

PR을 연 뒤 1분 간격으로 최대 40분 동안 GitHub API를 조회한다.

- `lint`, `unit-test` 체크 결과를 한 줄씩 스레드에 올린다.
- UI diff 코멘트는 작성자 `github-actions[bot]`, 본문 표식 `<!-- parfait-ui-diff-report -->`로 알아본다.
  코멘트는 새로 달리지 않고 제자리에서 고쳐지므로 `updated_at`을 본다. 생기면 코멘트 링크와 이미지 URL
  몇 개를 올린다. 이미지는 `ui-snapshots/pr-<N>` 브랜치에 있고, 저장소가 public이라 디스코드에서 바로 보인다.
- 코멘트가 끝내 없는 것도 정상이다. UI diff는 `feature/**`, `core/designsystem/**`, `core/ui/**` 등을 바꿀 때만
  돌고, 돌더라도 차이가 0이면 코멘트를 새로 달지 않는다. 이때는 "화면 비교 결과 없음(대상 경로 아님 또는
  차이 없음)"이라고 적는다.
- 봇이 재시작되면 후속 보고는 이어 하지 않는다. 손실을 감수한다.

### 6.8 GitHub 쪽 전제

develop은 ruleset으로 보호돼 있다. PR 필수, 코드 오너 승인 1명, `lint`·`unit-test` 통과가 있어야 머지된다.
봇 PR은 소유자 이름으로 올라가므로 **소유자는 자기 봇 PR을 승인할 수 없고 다른 개발자가 승인해야 한다.**
봇 코드는 push 대상 ref를 `refs/heads/bot/*`로 강제한다. PAT 자체로는 보호되지 않은 다른 브랜치에도
push할 수 있기 때문이다.

## 7. 설정 (`.env`)

```
# ── 코드 작업 (선택) ──
# 비우면 !작업 이 설정 안 됐다고 답한다
CODE_TASK_USER_IDS=          # 요청 허용 디스코드 사용자 ID, 쉼표 구분
CODE_TASK_ADMIN_IDS=         # 취소 권한이 있는 개발자 ID. 요청 허용 목록에도 포함된 것으로 본다
CODE_TASK_HOME=              # 저장소 밖 절대경로. 작업 클론·봇 gradle 홈이 여기 생긴다
CODE_TASK_GITHUB_REPO=mash-up-kr/TEAMYG-Android
CODE_TASK_GITHUB_TOKEN=      # fine-grained PAT. claude 쪽으로 넘기지 않는다
CODE_TASK_DAILY_QUOTA=10
```

`CODE_TASK_GITHUB_TOKEN`은 `SECRET_ENV_KEYS`에 넣어 기존 질의응답·사주 러너에도 넘어가지 않게 한다.

## 8. 호스트 준비

0. 팀 개발자가 §5.5의 CI 수정 PR을 develop에 머지한다. 그 전에는 `!작업`이 돌지 않는다.
1. GitHub에서 fine-grained PAT를 만든다. Resource owner `mash-up-kr`, 저장소 TEAMYG-Android만,
   권한 Contents·Pull requests Read and write, Checks·Metadata Read. 조직 승인이 필요하면 승인을 받는다.
2. `bot/scripts/setup-code-task.sh`를 돌린다. `CODE_TASK_HOME`에 작업 클론과 봇 gradle 홈을 만들고 가짜
   시크릿을 배치한 뒤, 샌드박스 안에서 `./gradlew ktlintCheck test assembleAllDebugAndroidTest`가 통과하는지
   확인한다. 첫 실행은 의존성을 새로 받으므로 오래 걸린다. 여러 번 돌려도 안전해야 한다.

## 9. 테스트

기존 봇 테스트(`node --test`)와 같은 방식으로, 외부 프로세스와 GitHub API는 가짜로 바꿔 끼운다.

- 명령 판정: `!작업` 판정, 빈 요청, 작업 스레드 안의 멘션 분기
- 허용 목록: 목록 밖 사용자 거절, 관리자의 취소
- 잠금: 동시 요청 거절, 재시작 시 남은 잠금 정리, 각 실패 경로에서 잠금 해제
- 시간 제한: 확인 대기 30분 경과 시 취소
- 금지 경로 검사: §5.3 목록 각각, 이름 변경으로 금지 경로에 들어가거나 나오는 경우, 심볼릭 링크, 서브모듈
- push 대상 ref가 `bot/*`가 아니면 거부
- 환경 허용 목록: `claude`와 gradle 쪽으로 토큰이 넘어가지 않음
- 샌드박스 설정이 빠지면 구현 단계를 시작하지 않음
- CI 선행 조건 확인: develop의 `test.yml`에 조건이 없으면 `!작업` 거절
- PR 본문·커밋 메시지에 요청자 이름이 들어가지 않음
- 실제 샌드박스·gradle을 쓰는 확인은 자동 테스트로 두지 않고, README에 수동 점검 절차로 남긴다.
  점검에는 "샌드박스 안의 테스트 코드가 `bot/.env`와 `~/.ssh`를 읽지 못한다"는 확인을 넣는다

## 10. README 갱신

`bot/README.md`에 「코드 작업」 절을 더한다. 호출 방법, 허용 목록, 잠금과 취소, 호스트 준비, 금지 경로와
그 이유, CI 선행 조건(§5.5), 받아들인 위험(§5.6), 수동 점검 절차를 적는다. 첫 문단의 "읽기 전용 봇"이라는 서술은
"질의응답은 읽기 전용, 코드 작업은 샌드박스 안에서 쓰기"로 고친다.

## 11. 빌더에게 남긴 것

- 디스코드 버튼(`InteractionCreate`) 처리와 기존 메시지 기반 흐름의 결합 방식
- 작업 클론 초기화 명령의 세부(`git clean` 범위, 가짜 시크릿 재배치 순서)
- 가짜 `google-services.json`의 최소 형태. 실제로 debug 빌드와 `test`가 통과하는지 먼저 확인한다
- 샌드박스 설정을 어디에 둘지(작업 클론 밖의 설정 파일을 `--settings`로 넘기는 방식 등). 작업 클론 안의
  `.claude/settings*.json`은 모델이 고칠 수 있으므로 쓰지 않는다
- 설정 출처 제한 방식과 계획·구현 단계에 넘길 시스템 프롬프트
- 후속 보고에서 UI diff 코멘트를 알아보는 기준

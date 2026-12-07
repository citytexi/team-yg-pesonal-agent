# 저장소 문서 질의응답 디스코드 봇

이 저장소의 문서를 근거로 디스코드에서 질문에 답하는 봇이다. 질의응답은 읽기 전용이고, 코드 작업(`!작업`)은 샌드박스 안에서 쓴다. 근거는 `wiki/`(정책)와
`parfait/`(구현·서버 계약), 그리고 기준선 커밋에 고정된 코드 사본 `TEAMYG-Android/` 셋이다. 설계는
[`specs/2026-09-17-wiki-discord-bot-design.md`](specs/2026-09-17-wiki-discord-bot-design.md)에 있고,
**답하는 규약은 `.claude/skills/ask/SKILL.md`에 있다** — 봇 코드에는 그 스킬을 로드하라는 한 줄만
들어 있으므로, 답변 방식을 바꿀 때는 스킬 파일을 고친다.

## 준비

1. 디스코드 개발자 포털에서 애플리케이션과 봇을 만든다.
2. Bot 설정에서 **Message Content Intent**를 켠다. 이게 없으면 멘션 본문을 못 읽는다.
3. OAuth2 URL 생성기에서 `bot` 스코프와 다음 권한을 골라 서버에 초대한다.
   View Channels, Send Messages, Send Messages in Threads, Create Public Threads,
   Read Message History.
4. `.env.example`을 `.env`로 복사하고 값을 채운다.

```bash
cd bot
npm install
cp .env.example .env
```

## 전용 클론

**봇은 작업 체크아웃과 다른 전용 클론에서 돌린다.** `REPO_ROOT`가 그 클론을 가리킨다. 이유는 둘이다.

- 봇은 `REPO_ROOT`의 작업 트리를 그대로 읽는다. 작업 체크아웃에서 돌리면 작업 중인 feature 브랜치와
  커밋하지 않은 변경을 근거로 답한다. 전용 클론은 `main`에 둔다.
- 코드 사본 `TEAMYG-Android/`는 전용 클론에서만 초기화한다. 작업 체크아웃(Obsidian vault로 여는
  클론)에서는 초기화하지 않는다(루트 `CLAUDE.md` "서브모듈 사본").

```bash
git clone <이 저장소> <전용 클론 경로>
cd <전용 클론 경로>
git submodule update --init TEAMYG-Android
cd bot && npm install
cp <기존 bot/.env> .env        # REPO_ROOT를 <전용 클론 경로>로 고친다
```

`.env`와 `data/`(세션·리포트)는 추적되지 않으므로 직접 옮긴다. 전용 클론에서는
`git config submodule.TEAMYG-Android.active false`를 설정하지 않는다(그 설정은 작업 체크아웃용이다).

## 저장소 갱신

전용 클론에서 실행한다.

```bash
git pull
git submodule update --init TEAMYG-Android
```

둘째 줄을 빠뜨리면 서브모듈이 gitlink와 다른 커밋에 남아 봇이 낡은 코드로 답한다. 시작 로그에
`TEAMYG-Android submodule is not at the pinned commit`이 찍히면 이 경우다. 서브모듈을 한 번도
초기화하지 않았으면 `not initialized`가 찍히고 봇은 문서만으로 답한다.

서브모듈 안에 비추적 파일이나 수정된 파일이 있어도 같은 `not at the pinned commit` 경고가 찍힌다.
`git status`가 두 경우를 같은 줄로 내기 때문이다.

경로를 반드시 적는다. `wiki/personal-private`는 봇 호스트에서 초기화하지 않아도 된다.
**서브모듈 안에 `local.properties`·keystore 같은 비추적 파일을 만들지 않는다.** 차단 목록에
없는 경로는 봇이 읽어 채널에 옮길 수 있다.

## 실행

```bash
cd bot
npm start
```

`npm start` 는 `--env-file=.env` 를 상대경로로 읽으므로 반드시 `bot/` 안에서 돌린다.
Node 22 이상이 필요하다.

## 호출

허용 채널에서 `@봇 질문`으로 부르면 스레드를 열어 답한다. 그 스레드에서 다시 `@봇`으로 부르면 같은
맥락으로 되물음이 이어진다.

**봇은 메시지 본문에 자기 멘션이 있을 때만 반응한다.** 봇이 만든 스레드 안이어도 멘션이 없으면
반응하지 않는다. 봇의 메시지에 답장하는 것, 역할 멘션, `@everyone`은 멘션으로 치지 않는다.
스레드의 모든 메시지에 반응하던 때에는 사람들끼리 나누는 대화마다 봇이 끼어들었다.

## 말투

봇은 구어체 반말로, 질문자를 깔보며 답한다. 첫머리부터 본문까지 팩트 사이사이에 비꼼을 섞는다. 이 페르소나는
`src/claude-runner.js`의 `PERSONA_DIRECTIVE`에 있고 **봇에만** 걸린다. 사람이 직접 `ask` 스킬을 부르면
스킬의 「어투」 절대로 존댓말이 나온다. Figma 리포트 요약에도 걸리지 않는다.

말투만 바꾼다. 근거 블록, 기준 시점, "없으면 없다고 말한다"는 그대로다. 금지는 셋이다. **욕설과 비속어는 쓰지 않는다**(변형·초성·가림표 포함, 욕이 나올 자리는 "쌰갈"로
대신한다). 외모·가족·신상은 건드리지 않고(저장소에서 읽은 실제 개인정보 포함), 혐오·차별 표현은
쓰지 않는다. 프롬프트는 부탁일 뿐이라, 모델이 쓴 답변과 Figma 요약은 Discord로 보내기 전에
`src/profanity-filter.js`가 한 번 더 걸러 욕을 "쌰갈"로 바꾼다. Figma 리포트 원문은 거르지 않는다.
걸러낼 낱말은 그 파일의 `PATTERNS`에 있다. 수위를 낮추거나 존댓말로 되돌리려면 그 상수의 문장을 고친다. 상수를 빈 문자열로
만들면 테스트가 실패하므로, 완전히 없앨 때는 테스트도 함께 고친다.

### 밈

봇은 답변 하나에 밈을 하나까지 섞는다. 쓸 수 있는 밈은 `src/memes.js`의 `MEMES`에 적힌 것뿐이고,
목록 밖의 밈은 쓰지 않는다. 허용 목록으로 둔 이유는 유행어 가운데 혐오 커뮤니티에서 나온 것이 많아서다.
항목은 문구(`phrase`)와 쓸 상황(`when`) 한 쌍이다. 밈은 몇 달이면 낡으므로 넣고 뺄 때는 이 목록만 고치고,
개수를 세는 테스트를 함께 맞춘다. 목록은 질문마다 시스템 프롬프트에 실리므로 길게 늘리지 않는다.

목록은 연도별 배열(`MEMES_2026`·`TEAM_MEMES`·`MEMES_2025`)로 나뉘고, 지시문에도 이 순서로 실린다.
상황에 맞는 밈이 여럿이면 2026년 밈과 팀 내부 밈을 먼저 고르게 했다. 새 밈은 해당 연도 배열에 넣는다.

## Figma 코멘트 리포트

허용 채널에서 `@봇 figma`(또는 `@봇 /figma`)라고 부르면 그날의 Figma 코멘트 리포트를
스레드에 올린다. 본문이 **정확히** `figma` 일 때만 명령으로 읽는다. 앞머리만 보고 가르면
"figma 코멘트 정책이 뭐야" 같은 진짜 질문이 리포트 실행으로 새어 나간다.

동작은 두 단계로 갈린다.

1. `scripts/figma_comment_scheduler.py` 를 Node 가 자식 프로세스로 띄우고, 그 표준 출력을
   **한 글자도 고치지 않고** 2000자씩 쪼개 올린다. 원문을 LLM에 통과시키지 않으므로
   요약·재해석이 구조적으로 일어나지 않는다.
2. 그 리포트 본문을 `claude` 에 한 번 넘겨 "개발 필요 항목" 요약만 받아 뒤에 덧붙인다.
   이때는 `ask` 스킬이 아니라 요약 전용 지시를 쓴다.

Figma API 를 치는 주체는 파이썬이지 `claude` 가 아니다. `claude` 쪽 `Bash`·`WebFetch`
차단을 풀 이유가 없다는 뜻이다. **풀지 마라.**

설정은 전부 `.env` 에 있다. 조회할 파일 목록도 코드가 아니라 `FIGMA_FILES` 에 둔다.

```
FIGMA_TOKEN=figd_...
FIGMA_FILES=<파일키1>:디자인,<파일키2>:기획
```

파일키는 Figma 파일 URL의 `/design/<파일키>/` 자리에 있는 값이다. 라벨은 리포트에
찍히는 이름이라 아무렇게나 붙여도 된다. 라벨에 콜론이 들어가도 첫 콜론에서만 가른다.

`FIGMA_TOKEN` 이나 `FIGMA_FILES` 가 비어 있으면 명령은 설정 문제라고 답하고 프로세스를
띄우지 않는다. 리포트 txt 는 `bot/data/reports/` 에 남고 git 추적에서 제외돼 있다.

스크립트는 표준 라이브러리만 쓰므로 추가 설치가 없다. `python3` 가 없으면 `PYTHON_BIN` 으로
경로를 지정한다.

## 사주

허용 채널에서 `@봇 !사주`라고 부르면 사주 전용 스레드(이름이 `🔮 사주`로 시작)를 만들고 입력 폼을
올린다. `@봇 !사주 1990-05-15 07:30 남 서울`처럼 입력을 붙이면 폼 없이 바로 계산한다. 이후 그
스레드에서는 멘션만 하면 이어서 답하고, 대운 같은 추가 분석도 같은 세션에서 이어진다.
`!사주`가 문장 중간에 있으면 명령으로 읽지 않는다.

- 사주 스레드는 문서 질의응답과 세션 파일(`SAJU_SESSION_FILE`)이 따로다. 페르소나·밈·`ask` 스킬도
  싣지 않는다.
- 계산은 스킬의 `saju.py`가 한다. 봇이 MCP 서버(`src/saju-mcp-server.js`)로 `saju_calc` 도구
  하나만 감싸 `claude`에 준다. `claude`가 `saju.py`를 직접 실행하지 않는다.
- 스레드 판정은 **이름**으로 한다. 서버 관리자가 사주 스레드 이름을 바꾸면 그 스레드는 문서 질문
  스레드로 읽힌다. 이름을 바꾸지 않는다.

설정은 `.env`의 `SAJU_SKILL_DIR`부터다.

```
SAJU_SKILL_DIR=<스킬 경로>
```

스킬은 **저장소 밖**에 둔다. 이 저장소는 public이라 스킬 코드·절기 데이터를 커밋하지 않는다.
`SAJU_SKILL_DIR`이 비어 있으면 `!사주`는 설정 문제라고 답하고 `claude`를 띄우지 않는다. 나머지 키
(`SAJU_SESSION_FILE`·`SAJU_SANDBOX_DIR`·`SAJU_TIMEOUT_MS`·`SAJU_ENGINE_TIMEOUT_MS`)는
`.env.example`에 설명이 있다. 샌드박스는 저장소 git 트리 밖이어야 한다.

## 코드 작업

허용 목록에 든 사용자가 `@봇 !작업 <요청>`으로 부르면 봇이 TEAMYG-Android 코드를 고쳐 **draft PR**까지
올린다. 설계는 [`specs/2026-12-07-discord-code-task-design.md`](specs/2026-12-07-discord-code-task-design.md)에
있다. `!작업` 뒤에 공백과 요청이 있을 때만 명령이고, 요청이 비면 사용법을 답한다. ready 전환과 머지는
개발자가 한다. 소유자는 자기 봇 PR을 승인할 수 없으므로 다른 개발자가 승인해야 한다.

`CODE_TASK_USER_IDS`·`CODE_TASK_GITHUB_TOKEN`·`CODE_TASK_HOME`이 모두 있어야 켜진다. 하나라도 비면
`!작업`은 설정 문제라고 답한다. 켜져 있으면 `JAVA_HOME`(JDK 17)·`ANDROID_HOME`·`TOOLCHAIN_JDK`(빌드
툴체인용 JDK 21)도 필수다. 키 목록은 `.env.example`에 있다.

### 진행 흐름

1. 스레드(`🛠 작업 · <요약>`)가 열리고 작업 클론을 `origin/develop` 최신으로 초기화한다.
2. 읽기 전용 `claude`가 계획을 올린다(최대 10분). 정책·디자인 미정, 서버 계약 변경 필요, 범위 과다면
   계획 대신 이유를 답하고 멈춘다. 계획 단계에서 요청 문구가 public PR에 그대로 실린다고 알린다.
3. 계획에 **[진행] [취소]** 버튼이 붙는다. 요청자만 [진행]을 누를 수 있고, 30분 안에 누르지 않으면
   취소된다. 확인 대기 중 스레드에서 멘션하면 계획을 고쳐 다시 올린다.
4. 구현(최대 40분). 샌드박스 안에서 `claude`가 파일을 고치고 gradle을 돌린다.
5. 검증(최대 20분). 봇 코드가 샌드박스 안에서 `./gradlew ktlintCheck test assembleAllDebugAndroidTest`를
   직접 돌린다. 모델의 "통과했다"는 믿지 않는다.
6. 금지 경로 검사를 통과하면 봇 코드가 커밋하고 `bot/<날짜>-<짧은id>`로 push한 뒤 draft PR을 연다.
7. 이후 1분 간격으로 최대 40번 CI 체크(`lint`·`unit-test`)와 UI diff 코멘트를 조회해 스레드에 옮긴다.
   봇이 재시작되면 이 후속 보고는 이어 하지 않는다.

잠금은 **전역 하나**다. 한 건이 진행 중이면 어느 스레드에서든 새 `!작업`을 거절하고 진행 중인 스레드
링크를 알려 준다. 확인 대기 중에도 잠금을 잡고 있다. 계획·구현·검증의 시간 제한을 넘기면 실패로 끝내고
`claude`와 gradle을 프로세스 그룹째 종료한다. 하루 상한은 `CODE_TASK_DAILY_QUOTA`다.

### 취소와 재시작

- 취소는 [취소] 버튼 또는 작업 스레드에서 `@봇 !취소`다. 요청자와 `CODE_TASK_ADMIN_IDS`만 쓸 수 있다.
  실행 중인 프로세스를 종료하고 작업 클론의 변경을 버린 뒤 잠금을 푼다. PR을 연 뒤에는 취소할 것이 없다.
- 봇은 로그인 직후 복구를 먼저 돌린다. 복구가 끝날 때까지 코드 작업 명령은 "준비 중"이라고 답한다.
  이때 남은 잠금이 있으면 그 작업은 프로세스와 함께 죽은 것이므로 잠금을 지우고 스레드에 알린다.
- `SIGTERM`·`SIGINT`를 받으면 실행 중인 작업을 취소하고 종료한다.
- 복구는 먼저 지난 실행이 남긴 `bot/data/code-task/push-*`(push 토큰)·`view-*`(봇 전용 git 디렉토리)를 지운다.

### 격리(남은 프로세스)

작업이 끝날 때 남은 프로세스 점검이 깨끗하지 않으면(죽지 않는 프로세스가 있거나 `lsof`가 실패·시간 초과)
봇은 작업 클론을 정리(discard)하지 않고 **잠금을 쥔 채** 작업만 끝낸다. 스레드에는 결과와 함께 "코드 작업을
잠가 두었다"는 안내가 붙는다. 살아 있는 샌드박스 프로세스가 경로를 바꿔치기하는 동안 봇이 샌드박스 밖에서
파일을 지우거나 git을 돌리면 호스트 파일이 지워질 수 있기 때문이다.

- 격리 중의 `!작업`은 시작 전에 다시 점검한다. 깨끗하면 잠금을 풀고 그대로 시작하고, 아니면
  `CODE_TASK_QUARANTINE_HELD`로 거절한다. 봇 재시작 때의 복구도 같은 점검을 하고, 더러우면 잠금 파일을
  남긴 채 격리 상태로 뜬다.
- 소유자가 푸는 법:
  1. 남은 프로세스를 찾는다. 봇 로그의 `code task: stray processes survived`에 pid가 남는다. 손으로는 봇과
     같은 점검을 돌린다: `lsof -n -P -u "$(id -u)" -F pn | awk '/^p/{p=substr($0,2)} /^n/ && index($0, "n<CODE_TASK_HOME>")==1 {print p}' | sort -u`.
     `<CODE_TASK_HOME>`은 절대 경로로 바꾸고, macOS에서는 `/private/...`로 시작하는 실제 경로로도 한 번 더 본다.
     `lsof +D`는 트리 전체를 돌아 gradle 캐시에서 매우 느리므로 쓰지 않는다.
  2. 그 프로세스를 직접 종료한다(`kill -9 <pid>`).
  3. 아무나 `!작업`을 다시 요청하면 점검이 깨끗하므로 잠금이 풀리고 시작한다. 봇을 재시작해도 된다.
  - 로그가 `code task: stray process check failed`라면 `lsof` 자체가 실패한 것이다. `lsof`가 PATH에 있는지,
    손으로 돌린 `lsof -n -P -u "$(id -u)" -F pn`이 종료 코드 0으로 끝나는지 확인한다. 해결되기 전까지는
    격리가 풀리지 않는다(실패 시 닫힘).
  - 잠금 파일(`bot/data/code-task/lock.json`)을 손으로 지우는 것만으로는 풀리지 않는다. 다음 시작이 점검을
    다시 하기 때문이다. 프로세스를 먼저 정리한다.
- 시작할 때마다 `claude`·`srt` 설정 파일(`CODE_TASK_CLAUDE_SETTINGS_FILE`·`CODE_TASK_SRT_SETTINGS_FILE`,
  기본은 `$HOME/.teamyg-bot/` 아래)을 봇이 다시 쓴다. 손으로 고친 내용은 사라진다.

### 호스트 준비

1. 팀 개발자가 아래 "CI 선행 조건"의 TEAMYG-Android CI 수정 PR을 develop에 머지한다.
2. GitHub에서 **fine-grained PAT**를 만든다. Resource owner `mash-up-kr`, 저장소는 `mash-up-kr/TEAMYG-Android`
   하나만, 권한은 Contents Read and write, Pull requests Read and write, Checks Read, Metadata Read.
   Checks는 후속 보고가 체크 결과를 읽는 데 쓴다. 조직이 fine-grained PAT를 막아 classic PAT가 필요해지면
   진행하지 말고 소유자에게 다시 묻는다(소유자가 접근하는 모든 저장소에 권한이 생긴다).
3. 호스트를 준비한다. 첫 실행은 의존성을 새로 받으므로 오래 걸리고, 여러 번 돌려도 안전하다.

```bash
cd bot
JAVA_HOME=/path/to/jdk-17 ANDROID_HOME=/path/to/android-sdk TOOLCHAIN_JDK=/path/to/jdk-21 \
  bash scripts/setup-code-task.sh /path/to/teamyg-bot-work
```

   스크립트는 `CODE_TASK_HOME`에 작업 클론·봇 전용 gradle 홈·Android 홈을 만들고, 가짜 `local.properties`와
   `google-services.json`을 두고, 샌드박스 설정을 `$HOME/.teamyg-bot/`에 쓴다. 그다음 샌드박스 안에서
   빌드·테스트가 통과하는지, 테스트 코드가 `bot/.env`와 `~/.ssh`를 읽지 못하는지 확인한다.
4. `.env`에 `CODE_TASK_*`와 `JAVA_HOME`·`ANDROID_HOME`·`TOOLCHAIN_JDK`를 채운다. `CODE_TASK_HOME`은
   `REPO_ROOT` 밖이어야 하고 설정 파일 디렉토리(`$HOME/.teamyg-bot`)와 겹치면 안 된다. 어기면 시작 오류다.
   쉘 환경변수는 `.env` 값보다 우선한다. 쉘의 `JAVA_HOME`이 JDK 21을 가리키면 `.env`의 JDK 17을 덮어쓴다.
   `setup-code-task.sh`는 `JAVA_HOME`·`ANDROID_HOME`·`TOOLCHAIN_JDK`를 `.env`가 아니라 쉘에서 읽으므로
   위 명령처럼 직접 넘긴다.

### 금지 경로

CI의 `test.yml`·`ktlint.yml`은 PR 코드로 gradle을 돌리면서 앱 시크릿을 넘긴다. 봇이 빌드 스크립트를 고치면
그 시크릿을 빼낼 수 있으므로, diff가 아래를 건드리면 **push 전에 봇 코드가 거부한다.** 같은 목록을 모델에게도
알려 계획 단계에서 거절하게 하지만 강제는 봇 코드의 검사가 한다.

- `.github/**`, `build-logic/**`, `gradle/**`(`libs.versions.toml`·wrapper 포함)
- `*.gradle.kts`, `*.gradle`, `gradle.properties`, `gradlew`, `gradlew.bat`
- `local.properties`, `**/google-services.json`
- `.claude/**`, `CLAUDE.md`, `**/CLAUDE.md`
- 심볼릭 링크 추가, 서브모듈 변경, 실행 권한 변경

### CI 선행 조건

현재 TEAMYG-Android CI는 같은 저장소 브랜치(`bot/*` 포함)의 PR에서도 진짜 시크릿을 쓰고, `GITHUB_TOKEN`이
`.git/config`에 남는다. 봇이 쓴 코드가 사람 리뷰 전에 시크릿을 읽거나 필수 체크를 속일 수 있다는 뜻이다. 그래서
팀에 CI 수정 PR을 요청한다.

- `test.yml`·`ktlint.yml`: head 브랜치가 `bot/`으로 시작하면 가짜 값(`KAKAO_NATIVE_APP_KEY=dummy`, 가짜
  `google-services.json`)을 쓴다.
- 같은 두 워크플로의 `actions/checkout`에 `persist-credentials: false`를 넣는다.
- `claude-code-review.yml`에 `ready_for_review` 트리거를 더한다(ready 전환 때 리뷰가 돌게).

봇은 시작할 때와 작업마다 develop의 `test.yml`을 읽어 앞의 두 조건을 확인한다. 없으면 `!작업`은
`CODE_TASK_CI_NOT_READY`로 답하고 돌지 않는다.

### 보안 조치

- `claude`와 gradle 자식 프로세스의 환경은 허용 목록으로 만든다. 디스코드·Figma·GitHub 토큰은 넘어가지 않는다.
- PAT는 명령 인자에도 환경변수에도 넣지 않는다. push 때마다 `bot/data/code-task/push-*/`에 0600 토큰 파일과
  `GIT_ASKPASS` 도우미를 만들고, git이 도우미의 출력으로 토큰을 받는다. push가 끝나면(실패해도) 디렉토리째
  지운다. 이 경로는 샌드박스 읽기 거부 목록에 있다. 작업 클론의 `.git/config`나 credential helper에는
  저장하지 않는다.
- 봇이 git을 부를 때마다 먼저 클론의 `.git/config`를 초기화하고 훅·fsmonitor·서브모듈 검사를 끈다. 소유자의
  전역 git 설정은 무시한다.
- 작업 트리 어디든 루트 외의 `.git`(디렉토리·파일·링크)이 있으면 git을 부르기 전에 거부한다. 중첩 저장소의
  설정이 샌드박스 밖에서 실행되는 것을 막기 위해서다. 이 탐색은 비동기라 이벤트 루프를 막지 않는다. 준비와
  정리(discard) 단계는 그 `.git`을 지우고 진행하되, 남은 프로세스 점검이 깨끗할 때만 돌고, 지우기 직전에
  상위 경로가 모두 실제 디렉토리인지 `lstat`으로 확인해 심볼릭 링크면 거부한다.
- 남은 프로세스 점검은 `lsof -n -P -u <봇 uid> -F pRn` 한 번으로 봇 uid의 열린 파일·작업 디렉토리 목록을 받아
  `CODE_TASK_HOME`(작업 클론·gradle 홈 포함) 아래를 잡은 프로세스를 찾고, `SIGKILL`로 종료한 뒤 다시 확인한다.
  **샌드박스 자식만이 아니라 봇 uid의 모든 프로세스가 대상이다.** 그 아래에 `cd`해 둔 소유자 셸, IDE,
  Spotlight 색인(`mdworker`)도 죽는다. 작업 중에는 그 디렉토리에 머물지 말고, Spotlight 색인에서
  `CODE_TASK_HOME`을 빼 둔다. 봇 자신과 그 조상 프로세스(봇을 띄운 셸 등)는 범위 안에 있어도 죽이지 않는다.
  정리(discard)가 진행되는 동안의 `!작업`은 점검 없이 "진행 중"으로 답한다. 시작 점검이 봇 자신의 정리 git을
  죽이지 않게 하기 위해서다.
  시작 전, 구현 뒤, 검증 뒤, 커밋 직전, push 직전, 그리고 정리(discard) 직전에 돈다. 깨끗하지 않으면 그 단계로
  넘어가지 않는다. `lsof`가 종료 코드 1을 내도 출력과 오류 메시지가 모두 비었을 때만 "없음"으로 보고, 그 밖의
  실패는 깨끗하지 않은 것으로 본다. 정리 직전 점검이 깨끗하지 않으면 위 "격리"로 간다.
- 작업 트리 파일을 해시하거나 쓰는 git 호출(준비의 fetch·`reset --hard`·`clean`, 확인 단계의 diff, 정리의
  `reset --hard`·`clean`)은 클론의 `.git`이 아니라 `bot/data/code-task/view-*`에 봇이 매번 새로 만드는 git
  디렉토리(`GIT_DIR`, 고정 설정)에서 클론 작업 트리를 대상으로 돈다. 클론 `.git/config`에 심어진 `filter.*`
  (clean·smudge)·`url.*.insteadOf`·`protocol.*.allow`는 적용되지 않는다. 클론의 index는 읽지 않고 지운 뒤
  새로 쓴다. 클론에서 그대로 도는 git은 `rev-parse` 읽기와 기준 내보내기뿐이고, 클론에서 ref를 쓰는 git은 부르지
  않는다. 준비는 클론 `HEAD`를 기준 SHA에 분리해 직접 쓰고(`bot-work` 브랜치는 더 없다), `.git/logs`를 지운다.
  심어 둔 `.git/logs/HEAD` 심볼릭 링크로 reflog 줄이 호스트 파일에 붙지 않게 하기 위해서다.
- 커밋은 클론이 아니라 push 디렉토리 안 봇 전용 git 디렉토리에서 만든다. 먼저 기준 커밋과 그 트리만
  `pack-objects`로 꺼내 `index-pack --strict`로 들여온다. index-pack이 모든 객체 이름을 내용에서 다시 계산하므로,
  클론 객체 저장소에 바꿔치기된 객체가 있으면 기준 트리가 빠져 실패한다. 그 뒤로는 클론 객체 저장소를
  보지 않는다(alternates 없음). 작업 트리를 기준 위에 스테이징해 금지 경로를 검사하고, 커밋 SHA를 만든 뒤
  그 커밋의 트리가 검사한 트리와 같은지, 부모가 기준 커밋 하나인지, `기준..SHA` diff의 금지 경로를 그 디렉토리에서
  다시 검사하고, 그 SHA를 `refs/heads/bot/*`로 push한다.
- push는 원격 이름이 아니라 봇이 만든 `https://github.com/<저장소>.git`으로, 같은 봇 전용 git 디렉토리에서
  돈다. 클론 `.git/config`에 심어진 `url.*.insteadOf`·`pushurl`·프록시는 적용되지 않는다. `GIT_ASKPASS`
  도우미는 `https://github.com`에 대한 두 프롬프트에만 답하고 다른 호스트에는 아무것도 출력하지 않는다.
  기준 커밋이 develop 끝이 아니면(그 사이 develop이 움직였으면) 기준 트리 전체가 함께 전송된다.
- 전역 잠금은 `bot/data/code-task/lock.json`이다. 샌드박스가 쓸 수 있는 `CODE_TASK_HOME` 밖에 두어, 작업
  코드가 잠금을 지우거나 요청자 id를 읽지 못하게 한다. 봇은 잠금 파일과 별개로 메모리의 진행 중 작업도 확인한다.
- 커밋 작성자는 `teamyg-bot <bot@teamyg.invalid>`다. 요청자 이름은 커밋·PR 본문에 넣지 않고 디스코드
  스레드 링크만 남긴다.
- 금지 경로 검사를 커밋 직전과 커밋 직후(커밋 SHA 기준)에 다시 돌린다. 기준 ref는 `refs/remotes/origin/develop`를 명시한다.
  push 대상은 `refs/heads/bot/*`로 강제한다.
- MCP 서버는 `--strict-mcp-config`로 끈다.
- CI 선행 조건은 시작할 때와 작업마다 확인한다.
- JDWP 가드: `-agentlib:jdwp`로 뜬 JVM이 하나라도 있으면 작업을 시작하지도 이어 가지도 않는다.
- 구현·검증은 Claude Code 샌드박스(macOS Seatbelt) 안에서만 돈다. 쓰기는 `CODE_TASK_HOME` 아래만 허용하고,
  읽기는 홈 전체를 막은 뒤 빌드에 필요한 경로만 다시 연다. 샌드박스가 없으면 구현 단계를 시작하지 않는다.

### 받아들인 위험

소유자 macOS 계정 그대로 돌리는 안을 고르면서 받아들인 위험이다(설계 스펙 §5.6).

- 샌드박스가 `allowLocalBinding`으로 localhost 전체 포트를 열어 둔다. 호스트의 adb(5037)와 로컬 서버에 샌드박스
  안 코드가 닿는다. 디버거 포트는 JDWP 가드가 막는다. 별도 macOS 계정을 써도 루프백은 공유하므로 소용없다.
  봇 호스트에서 인증 없는 로컬 서버를 띄워 두지 않는다.
- `github.com`·`release-assets.githubusercontent.com`은 gradle wrapper 내려받기 때문에만 네트워크 허용 목록에 있다.
- `allowRead`로 다시 연 경로(SDK·JDK) 안에 비밀값이 생기면 읽힌다.
- 모델이 Claude Code 샌드박스 안에서 직접 돌리는 gradle의 의존성 내려받기는 검증하지 않았다(JVM 프록시
  에이전트가 주입되지 않는다). 의존성은 준비 스크립트가 미리 캐시하고, 판정은 `srt` 아래 봇 코드의 검증이 한다.
- 샌드박스 자체의 결함이나 우회, `claude` 인증 정보 유출, PAT 유출, 저장소 코드에 심은 간접 프롬프트
  인젝션은 설계 스펙 §5.6에 있다.
- push 뒤 PR 생성이 실패하면 `bot/*` 브랜치가 리모트에 남는다. 개발자가 지운다.

### 수동 점검

실제 샌드박스·gradle·GitHub 쓰기가 필요해 자동 테스트로 두지 않는다. 테스트 길드에서 소유자와 함께 한다.
**draft PR 생성은 실제 리모트 쓰기이므로 소유자가 확인한 뒤에만 한다.**

1. CI 수정 PR이 머지되기 전에 `!작업 <요청>`을 보내 `CODE_TASK_CI_NOT_READY`로 거절되는지 본다.
2. 머지 뒤 작은 문구 변경을 요청한다. 계획이 올라오고 [진행]·[취소] 버튼이 붙는지 본다.
3. 요청자가 [진행]을 눌러 draft PR이 생기고, 스레드에 체크 결과와 UI diff 보고가 오는지 본다.
4. 진행 중에 허용 목록의 다른 사용자가 `!작업`을 보내 거절되는지 본다.
5. 진행 중에 봇을 재시작해 스레드에 중단 안내가 남고 잠금이 풀리는지 본다.
6. 목록 밖 사용자의 [진행] 클릭이 거부되고, 요청자·관리자의 `!취소`는 통하는지 본다.
7. 샌드박스 안 테스트 코드가 `bot/.env`와 `~/.ssh`를 읽지 못하는지는 `setup-code-task.sh`의 노출 점검이
   확인한다. 설정을 고친 뒤에는 스크립트를 다시 돌린다.

## 테스트

```bash
npm test
```

## 주의

- 질의응답·사주 호출은 저장소를 읽기만 한다(코드 작업은 위 「코드 작업」 절). `claude` 호출에서 `Bash`·`Edit`·`Write`·`NotebookEdit`·
  `WebFetch`·`WebSearch`·`Agent`·`Read(./bot/**)`·`Grep(./bot/**)`와 서브모듈 경로 다섯
  (`./TEAMYG-Android/wiki/**`·`docs/**`·`.claude/**`·`.github/**`·`CLAUDE.md`)의 `Read`·`Grep` 짝 열을 더해
  열아홉을 차단한다. 이 인자를 고칠 때 `Bash`와 `Read(./bot/**)`가 빠지지 않았는지 반드시 확인한다.
- 서브모듈 경로 다섯은 비밀값이 아니라 **근거 범위**를 지키는 차단이다. 그쪽 `wiki/`·`docs/`는 이
  저장소의 `wiki/`·`parfait/`와 주제가 겹치는 사본이고, 나머지 셋은 그쪽 저장소의 에이전트 지시문이다.
- `Grep(./bot/**)`은 지금은 중복이다. 경로 규칙이 도구 이름이 아니라 읽는 대상에 걸려서
  `Read(./bot/**)`만으로도 `bot/` 아래 `Grep` 이 거부된다(2026-09-17 실측). `parfait/` 확장으로
  `Grep` 이 봇의 주 탐색 도구가 됐기 때문에 의도를 표면에 남겨 둔 것이고, 빼도 당장은 동작이
  같지만 그 판정이 바뀌면 드러나지 않게 뚫린다.
- `--restricted`는 쓰지 않는다. 스킬 로드를 막아 위키 규약이 적용되지 않는다.
- 모델은 `claude-sonnet-5-5`로 고정돼 있다. 바꾸려면 `src/claude-runner.js`의 `MODEL` 상수와
  그 테스트를 함께 고친다.
- `.env`에는 디스코드 봇 토큰과 Figma 토큰이 들어간다. 이 저장소는 public이므로 절대
  커밋하지 않는다. 두 토큰 모두 `claude-runner.js`의 `SECRET_ENV_KEYS`에 올라 있어 `claude`
  자식 프로세스에는 넘어가지 않는다. **이 목록에서 빼면 채널에서 토큰을 물어 가져갈 수 있다.**
- `claude` 는 저장소 루트에서 돌기 때문에 `bot/` 아래 파일을 읽을 수 있다. 그래서
  `--disallowed-tools` 에 `Read(./bot/**)` 가 들어 있다. **이 규칙을 빼면 팀원이 봇에게
  `.env` 를 읽어 달라고 해서 토큰을 가져갈 수 있다.**
- `--allowed-tools` 는 화이트리스트가 아니다. 목록에 없는 도구도 `--permission-mode dontAsk`
  아래에서 그대로 돈다(실측 확인). 그래서 `WebSearch` 와 `Agent` 도 명시적으로 차단한다.
- 봇은 소유자 한 명의 구독 한도를 쓴다. `DAILY_QUOTA`로 상한을 관리한다.
- 사주 세션은 `Bash`를 열지 않는다. `--tools ""`로 내장 도구를 모두 끄고 `--strict-mcp-config`로
  `saju_calc` 하나만 남긴다. `test/claude-live.test.js`의 사주 라이브 테스트가 실제 `claude`로 확인한
  것은 셋이다. `saju_calc`가 `dontAsk`에서 승인된다, 모델이 대는 도구 목록이 `mcp__saju__saju_calc`
  하나뿐이다, 같은 격리 인자에서 시스템 프롬프트의 확인 토큰은 읽히지만 `cmux`·`feat/`·`Memory Index`·
  `TEAMYG`는 컨텍스트에 없다(전역 `CLAUDE.md`·git 상태·메모리 미유입). 이 인자를 고칠 때 `--tools ""`가
  빠지지 않았는지 확인하고 라이브 테스트를 다시 돌린다.
- 팀원이 입력한 생년월일시는 봇 호스트의 `~/.claude/projects/` 세션 기록에 남는다. 개인정보라는 점을
  팀원에게 알리고, 호스트 접근을 제한한다.
- 음력 입력은 봇 호스트에 `korean-lunar-calendar` 파이썬 패키지가 있어야 한다. 없으면 스킬 오류가 그대로
  전달된다.
- 사주 라이브 테스트는 `RUN_LIVE=1 SAJU_SKILL_DIR=<스킬 경로> node --test test/claude-live.test.js`로
  돌린다. 둘 중 하나라도 없으면 건너뛴다.

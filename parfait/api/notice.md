---
id: notice
title: 공지사항 (목록 조회)
server_module: http/notice
server_commit: b153ade
verified: 2026-12-07
android_status: done
related_spec:
related_adr:
tags: [api, parfait, server-contract, notice]
---

# 공지사항 API 계약

> 정본은 서버 코드(`mash-up-kr/TEAMYG-SERVER`). 이 문서는 미러다 — 어긋나면 서버가 옳다.
> 전역 계약(envelope·에러 체계·인증)은 [conventions.md](conventions.md).
> 서버 PR `[Feat/#221] 공지사항 조회 API 및 어드민 등록 API 추가`(#222)로 신설됐고, 마이그레이션 번호 충돌을 고친
> #224(`V25` → `V27`)와 함께 릴리스 머지 #223(`78be95a`)으로 서버 `main`에 들어왔다.

## 엔드포인트

| 메서드 | 경로 | 인증 | 요청 | 응답 | Android |
|---|---|---|---|---|---|
| GET | `/api/v1/notices?platform=` | 필요(JWT) | 쿼리 `platform` | List<`NoticeResponse`> | 구현됨 |
| POST | `/admin/notices` | `X-Notice-Token`(화이트리스트) | `RegisterNoticeRequest` | `AdminNoticeResponse` | 해당 없음(운영 전용) |
| PATCH | `/admin/notices/{id}` | `X-Notice-Token`(화이트리스트) | `UpdateNoticeRequest` | `AdminNoticeResponse` | 해당 없음(운영 전용) |

어드민 둘은 운영자가 Swagger로 쓰는 API라 앱이 부르지 않는다. `SecurityConfig` 화이트리스트(`/admin/notices`·`/admin/notices/**`)에
있어 JWT를 거치지 않고, 컨트롤러가 첫 줄에서 `NoticeAdminTokenVerifier`로 `X-Notice-Token`을 상수 시간 비교한다. 설정값
`notice.admin-token`이 비어 있으면 모든 요청을 401로 거절한다. `/admin/stats`([stats.md](stats.md))와 같은 형태다.

## 엔드포인트 상세

### GET /api/v1/notices

- **요청**: `platform`은 `IOS`·`ANDROID` 중 하나이고, 앱은 `ANDROID`를 보낸다. 쿼리 타입은 `NoticePlatform` enum이라
  `COMMON`도 바인딩은 되지만 `NoticeService.getNotices`가 400 `INVALID_NOTICE_PLATFORM`으로 막는다. enum에 없는 값이나
  파라미터 누락은 바인딩 단계에서 400 `INVALID_REQUEST`(`CommonErrorCode`)다.
- **조회 범위**: `platform IN (요청 플랫폼, COMMON)` 이고 게시일 ≤ 오늘(KST, `ClockConfig`의 `Asia/Seoul`). **게시일 내림차순, 같은 날은 id 내림차순**이라 앱은 배열 순서를 화면 순서로 그대로 쓴다.
- **응답 필드**

| JSON 키 | 타입 | 널 허용 | 비고 |
|---|---|---|---|
| `id` | Long | 아니오 | |
| `type` | String | 아니오 | `UPDATE` · `GUIDE`. 앱은 구분하지 않는다 |
| `title` | String | 아니오 | 서버가 저장 시점에 만든다(`파르페 v{버전} 업데이트 안내` 등) |
| `content` | String | 아니오 | 본문 전체 |
| `publishedDate` | String | 아니오 | `yyyy-MM-dd`(KST 게시일) |

- **에러 코드**(`NoticeErrorCode`)

| HTTP | code | 나는 곳 |
|---|---|---|
| 400 | `INVALID_NOTICE_PLATFORM` | 목록 조회에 `platform=COMMON` |
| 400 | `INVALID_NOTICE` | 어드민 등록·수정의 내용 검증 실패(아래) |
| 401 | `INVALID_NOTICE_TOKEN` | 어드민 `X-Notice-Token` 누락·불일치 |
| 404 | `NOTICE_NOT_FOUND` | 어드민 수정 대상 id 없음 |

앱이 닿는 것은 첫 줄뿐이고, 앱은 `ANDROID`만 보내므로 실제로는 닿지 않는다.

### POST /admin/notices · PATCH /admin/notices/{id} (운영 전용)

- **등록 요청**(`RegisterNoticeRequest`): `type`(`UPDATE`·`GUIDE`) · `platform`(`IOS`·`ANDROID`·`COMMON`) · `version`(String?) ·
  `revisionTarget`(`TERMS`·`PRIVACY`·`BOTH`, nullable) · `content`(`@NotBlank`) · `publishedDate`(LocalDate?, 생략하면 오늘 KST).
- **검증**(`Notice.create`·`revise`): `UPDATE`는 `version`이 `x.y.z`(각 자리 1~5자리 숫자)이고 `revisionTarget`이 없어야 한다.
  `GUIDE`는 `revisionTarget`이 있고 `version`이 없어야 한다. 어긋나면 400 `INVALID_NOTICE`다.
- **제목은 서버가 만든다**: `UPDATE`는 `파르페 v{version} 업데이트 안내`, `GUIDE`는 `revisionTarget`에 따라
  `이용약관 및 개인정보처리방침 개정 안내`·`이용약관 개정 안내`·`개인정보처리방침 개정 안내`다. 요청에 제목 필드가 없다.
- **수정 요청**(`UpdateNoticeRequest`): `content`·`version`·`revisionTarget` 셋 다 nullable이고 보낸 것만 바꾼다. 셋 다
  `null`이면 400 `INVALID_NOTICE`다. `type`·`platform`·`publishedDate`는 수정할 수 없고, 제목은 바뀐 값으로 다시 만든다.
- **응답**(`AdminNoticeResponse`): `NoticeResponse` 필드에 `platform`·`version`·`revisionTarget`을 더한다.

### 저장소

테이블 `notice`(Flyway `V27`)는 `title`·`content`(`LONGTEXT`)·`published_date`가 NOT NULL이고, 목록 조회 순서와 같은
`(platform, published_date DESC, id DESC)` 인덱스를 둔다. 공지 행을 지우는 경로는 코드에 없다.

## Android 매핑 · gotcha

- **상세 엔드포인트가 없다.** 목록이 본문까지 담는다. `NavKeyNoticeDetail`은 `noticeId`만 싣고, 상세 화면이 인메모리
  목록 캐시(`NoticeLocalDataSource`)에서 그 id로 찾는다. 캐시가 비어 있으면 목록을 한 번 다시 받고, 받은 목록에도 없으면
  "공지를 불러올 수 없어요"를 띄운다(`NoticeDetailState.isUnavailable`).
- **읽음 상태 필드가 없다.** "새 공지"는 앱이 게시 14일 미만(KST)이고 **이 계정이** 상세를 연 적 없는 공지로 판정한다
  (`GetNoticeItemsUseCase`). 읽음 기록은 계정 별칭 키로 나뉜 DataStore에 있다(develop 머지 #719 →
  [data-layer](../android/architecture/data-layer.md)). 14일 기준은 잠정이다 → [open-questions](../android/synthesis/open-questions.md) OQ-P-468.
- **호출 주체는 S-001 앱 설정이다.** `AppSettingViewModel`이 진입할 때 `RefreshNoticesUseCase`로 목록을 받아 두고, 공지 목록·상세는
  그 캐시를 구독한다. 캐시가 아직 비어 있을 때만 목록·상세가 직접 다시 받는다. 강제 로그아웃(`TokenAuthenticator`)과
  `LogoutUseCase`가 캐시를 비운다.
- 업데이트 공지에도 `COMMON`이 허용된다(서버 PR 리뷰 노트).

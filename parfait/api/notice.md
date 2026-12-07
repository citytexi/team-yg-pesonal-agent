---
id: notice
title: 공지사항 (목록 조회)
server_module: http/notice
server_commit: 6689a0c
verified: 2026-11-11
android_status: done
related_spec:
related_adr:
tags: [api, parfait, server-contract, notice]
---

# 공지사항 API 계약

> 정본은 서버 코드(`mash-up-kr/TEAMYG-SERVER`). 이 문서는 미러다 — 어긋나면 서버가 옳다.
> 전역 계약(envelope·에러 체계·인증)은 [conventions.md](conventions.md).
> 서버 PR `[Feat/#221] 공지사항 조회 API 및 어드민 등록 API 추가`(#222)로 신설됐다.
>
> ⚠️ **이 문서 전체가 미러 기준선 밖이다.** 서버 PR #222는 계약 미러 기준선([server-baseline](server-baseline.md),
> `1a36480`) 뒤에 서버 `main`에 머지됐다. 앱 PR(develop 머지 #705)이 결선하며 저쪽 문서에 먼저 적었고, 이쪽은
> 2026-12-07 develop 점검에서 그 문서를 옮겨 왔다. frontmatter `server_commit`·`verified`는 저쪽 문서가 서버 코드와
> 대조한 값을 그대로 실었다. 이쪽 미러 기준선·[README](README.md) 엔드포인트 총수·[conventions](conventions.md)의
> `/admin/notices` 화이트리스트 서술은 서버 계약 점검(`sync-teamyg-server-api`)이 기준선을 올릴 때 함께 고친다.

## 엔드포인트

| 메서드 | 경로 | 인증 | 요청 | 응답 | Android |
|---|---|---|---|---|---|
| GET | `/api/v1/notices?platform=` | 필요(JWT) | 쿼리 `platform` | List<`NoticeResponse`> | 구현됨 |

`POST /admin/notices`·`PATCH /admin/notices/{id}`는 운영자가 Swagger로 쓰는 어드민 API(`X-Notice-Token`)라 앱이 부르지 않는다.

## 엔드포인트 상세

### GET /api/v1/notices

- **요청**: `platform`은 `IOS`·`ANDROID`·`COMMON` 중 하나이고, 앱은 `ANDROID`를 보낸다.
- **조회 범위**: `platform IN (요청 플랫폼, COMMON)` 이고 게시일 ≤ 오늘(KST). **게시일 내림차순, 같은 날은 id 내림차순**이라 앱은 배열 순서를 화면 순서로 그대로 쓴다.
- **응답 필드**

| JSON 키 | 타입 | 널 허용 | 비고 |
|---|---|---|---|
| `id` | Long | 아니오 | |
| `type` | String | 아니오 | `UPDATE` · `GUIDE`. 앱은 구분하지 않는다 |
| `title` | String | 아니오 | 서버가 저장 시점에 만든다(`파르페 v{버전} 업데이트 안내` 등) |
| `content` | String | 아니오 | 본문 전체 |
| `publishedDate` | String | 아니오 | `yyyy-MM-dd`(KST 게시일) |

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

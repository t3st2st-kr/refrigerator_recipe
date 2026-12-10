# PRD Step 3 — 사용자 프로필 및 레시피 저장 (Supabase)

| 항목 | 내용 |
|---|---|
| 프로젝트 | 냉장고 재료 인식 & 레시피 추천 웹 앱 (전체 3단계 중 3단계) |
| 문서 버전 | v1.1 (2026-12-10) — v1.0 대비 인증·저장소를 **Supabase**로 변경 |
| 선행 단계 | [PRD_Step1.md](PRD_Step1.md), [PRD_Step2.md](PRD_Step2.md) |

## 1. 배경 및 목표

마음에 든 레시피를 다시 찾아볼 수 있도록 **사용자 프로필**을 만들고, 레시피를 **저장·조회·삭제**할 수 있게 한다. 프로필에 식단 취향(제외 재료·알레르기 등)을 저장해 2단계의 추천 조건에 자동 반영한다.

**인증 정보와 레시피 데이터는 Supabase(Auth + Postgres)에 저장한다.** 자체 비밀번호 해시·세션 구현은 하지 않고 Supabase Auth를 사용한다.

### 성공 기준
- 프로필을 만들고(또는 로그인하고) 레시피 상세 화면에서 한 번의 클릭으로 저장할 수 있다.
- 브라우저를 닫았다가 다시 열어도 저장한 레시피와 프로필 설정이 유지된다.
- 한 사용자의 데이터가 다른 사용자에게 보이지 않는다(RLS로 DB 레벨에서 보장).

### 비목표
- 소셜 로그인(구글 등), 결제, 레시피 공유/커뮤니티, 댓글·평점
- 저장 레시피 편집(제목·조리법 직접 수정) — 후속 개선
- 냉장고 재료 목록의 서버 저장·동기화
- 업로드한 냉장고 사진의 저장(Storage 사용 안 함)

## 2. Supabase 프로젝트 및 환경

| 항목 | 값 |
|---|---|
| 프로젝트 이름 | **VibeCoding** |
| Project ref | `quezktdzrutckmivpduv` |
| 리전 / DB | ap-south-1 / Postgres 17 |
| 상태 | ACTIVE_HEALTHY (2026-12-10 확인) |

### 2.1 환경 변수 (`.env`)
| 변수 | 상태 | 용도 | 노출 범위 |
|---|---|---|---|
| `SUPABASE_URL` | `.env`에 있음 | 프로젝트 API 주소 | 공개 가능 |
| `SUPABASE_SERVICE_ROLE_KEY` | `.env`에 있음(`sb_secret_…` 형식) | RLS를 우회하는 관리자 권한 키 | **서버 전용. 브라우저·로그·저장소 노출 절대 금지** |
| `SUPABASE_PUBLISHABLE_KEY` | **추가 필요** | 브라우저의 로그인·RLS 적용 조회용 키(`sb_publishable_…`) | 공개 가능(RLS가 보호) |

- `.env.example`에도 위 3개 변수명을 값 없이 추가한다. `.env`는 `.gitignore`로 이미 보호된다.
- `SUPABASE_SERVICE_ROLE_KEY`는 **계정 삭제처럼 관리자 권한이 꼭 필요한 서버 작업에만** 쓴다. 일반 저장·조회는 사용자 JWT + RLS로 처리한다.
- 서버 코드는 호스팅 환경에서도 이 키를 환경변수로만 주입받는다.

### 2.2 접속 테스트 결과 (2026-12-10)
| 점검 | 결과 |
|---|---|
| Auth 서비스 상태(`/auth/v1/health`) | 200 OK (GoTrue v2.199.0) |
| 관리자 권한 키 인증(`/auth/v1/admin/users`) | 200 OK — 키 유효, 현재 가입 사용자 0명 |
| REST API(`/rest/v1/`) | 200 OK |
| 관리 도구로 프로젝트 조회 | `VibeCoding` 프로젝트와 ref 일치, 정상 |

- **주의(발견 사항)**: 비밀 키(`sb_secret_…`)는 요청의 `User-Agent`가 브라우저(`Mozilla/…`)로 보이면 `401 Forbidden use of secret API key in browser`로 거부된다. PowerShell 기본 UA도 해당되므로, 서버(Node 등)에서만 사용하고 테스트 시에는 비브라우저 UA를 쓴다. 이는 보안상 정상 동작이며, 브라우저 코드에는 절대 이 키를 넣지 않는다는 원칙을 재확인한다.
- **기존 데이터**: 프로젝트 `public` 스키마에 기존 테이블 `todos`(RLS 켜짐, 6행)가 있다. 이 앱은 `todos`를 **수정·삭제하지 않으며**, 앱 전용 테이블에 `recipe_` 접두어 등 충돌 없는 이름을 사용한다.

## 3. 사용자 시나리오

- **A (첫 사용)**: 레시피 상세에서 "저장" → 로그인 안 했으면 가입/로그인 안내 → 완료 후 보던 레시피 화면으로 돌아와 저장 완료.
- **B (재방문)**: 로그인 유지 상태로 접속 → "내 레시피"에서 저장 목록 확인 → 상세·삭제.
- **C (취향 반영)**: 프로필에 제외 재료/알레르기·기본 인원수 저장 → 추천 시 조건에 자동 채워짐.
- **D (탈퇴)**: 프로필 삭제 시 저장 레시피까지 모두 삭제.

## 4. 기능 요구사항

### F1. 프로필 생성·인증 (Supabase Auth)
- 가입 정보: **이메일 + 비밀번호 + 닉네임**. 가입은 Supabase Auth(`signUp`)로 처리하고, 닉네임은 가입 시 `profiles` 행으로 저장한다(DB 트리거로 자동 생성).
- 비밀번호는 Supabase가 해시 저장한다(앱은 평문을 저장·로그하지 않음). 최소 8자, 프로젝트 Auth 설정과 일치시킨다.
- 로그인/로그아웃, **세션 유지**(Supabase 세션 토큰 자동 갱신).
- **이메일 확인 정책**: Supabase 기본값(이메일 확인 필요)을 따른다. 확인 메일 발송 한도 때문에 개발 중에는 확인 끄기를 허용하되, 공개 배포 전에는 켜고 커스텀 SMTP를 설정한다(Open Question).
- **비밀번호 재설정**: Supabase의 "재설정 메일" 기능으로 제공한다(v1.0에서는 제외였으나 이번에 포함).
- 헤더(1단계에서 확보한 프로필 자리)에 닉네임과 메뉴(내 레시피 / 프로필 설정 / 로그아웃) 표시. 비로그인 시 "로그인 / 가입" 버튼.
- **비로그인 사용 허용**: 재료 인식·레시피 추천은 로그인 없이 가능하고, **저장 시점에만** 로그인을 요구한다. 로그인 후 보던 레시피 화면으로 복귀해 저장을 이어간다.

### F2. 프로필 설정
| 항목 | 설명 |
|---|---|
| 닉네임 | 2~20자, 변경 가능 |
| 기본 인원수 | 1~6, 추천 조건 기본값 |
| 제외 재료/알레르기 | 칩 입력, 추천 시 자동 포함 |
| 선호 조리 시간 | 15/30/60/제한 없음 |
| 비밀번호 변경 | 로그인 상태에서 새 비밀번호 설정(Supabase `updateUser`) |
| 프로필 삭제 | 확인 대화상자("저장한 레시피도 모두 삭제되며 되돌릴 수 없어요") 후 삭제 |

- 설정은 로그인 시 2단계 추천 조건 패널에 **자동 반영**된다(그 자리에서 임시 변경 가능, 프로필 값은 유지).

### F3. 레시피 저장
- 2단계 상세 화면의 **"저장" 버튼**(♡ 토글)으로 저장/저장 취소.
- 저장 내용: 2단계 레시피 객체 전체(제목, 요약, 인원수, 조리 시간, 난이도, 재료, 조리 순서, 팁) + 저장 시각 + 생성 당시 재료 목록(참고용) + `schema_version`.
- **중복 저장 방지**: 같은 사용자의 동일 `fingerprint`(정규화한 제목 + 정렬된 재료명 해시)는 DB의 UNIQUE 제약으로 막고 "이미 저장된 레시피예요"를 안내한다.
- 사용자당 저장 한도 200개(초과 시 안내; DB 트리거 또는 서버 검사).

### F4. 내 레시피 (저장 목록)
- 카드 목록(제목, 요약, 조리 시간, 난이도, 저장일). 기본 정렬은 최신 저장순, 페이지당 20개(더 보기/무한 스크롤).
- **검색**(제목·재료명), **정렬**(최신/오래된/조리 시간).
- 카드 클릭 → 상세(2단계 상세 화면 재사용). 상세에서 **삭제**(확인 + 실행 취소 토스트).
- 빈 상태: "아직 저장한 레시피가 없어요" + 추천받기 화면 이동 버튼.

### F5. 오류·예외 처리
| 상황 | 동작 |
|---|---|
| 이메일 중복 가입 | "이미 가입된 이메일이에요" |
| 로그인 실패 | "이메일 또는 비밀번호를 확인해 주세요"(어느 쪽이 틀렸는지 구분하지 않음) |
| 이메일 미확인 로그인 | "메일함에서 이메일 확인을 완료해 주세요" + 재전송 버튼 |
| 세션 만료 상태에서 저장 | 로그인 유도 후 저장 이어서 수행 |
| 저장 실패(네트워크/서버) | 재시도 버튼, 화면의 레시피는 유지 |
| 한도 초과·중복 | 안내 메시지 |
| Supabase 요청 한도(429) | "잠시 후 다시 시도해 주세요" |

## 5. 기술 요구사항

### 5.1 아키텍처
- **브라우저**: `@supabase/supabase-js`를 **publishable 키**로 초기화해 로그인과 저장 레시피 CRUD를 직접 수행한다. 모든 접근은 로그인 사용자의 JWT로 이루어지며 **RLS가 DB 레벨에서 본인 데이터만 허용**한다.
- **백엔드(Express)**: AI 호출(1·2단계)과, 관리자 권한이 필요한 작업(계정 삭제)만 담당한다. 저장 레시피를 서버가 대신 처리할 필요는 없다.
- **계정 삭제**: 브라우저가 `DELETE /api/me`를 호출 → 서버가 요청의 사용자 JWT를 검증(`auth.getUser`) → 본인 확인 후 `service role` 키로 `auth.admin.deleteUser` 실행 → FK `ON DELETE CASCADE`로 프로필·레시피 자동 삭제.
- 서버에서 2단계 `/api/recipes`는 로그인 JWT가 있으면 프로필의 제외 재료를 병합해 적용한다.

### 5.2 데이터 모델 (Postgres, `public` 스키마)

```sql
-- 프로필 (Auth 사용자와 1:1)
create table public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  nickname text not null check (char_length(nickname) between 2 and 20),
  default_servings int not null default 2 check (default_servings between 1 and 6),
  preferred_max_time int,                       -- 15/30/60, null = 제한 없음
  excluded_ingredients text[] not null default '{}',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- 저장한 레시피
create table public.saved_recipes (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  title text not null,
  summary text,
  servings int,
  cook_time_min int,
  difficulty text,
  ingredients jsonb not null,
  steps jsonb not null,
  tips text,
  source_ingredients jsonb,
  fingerprint text not null,
  schema_version int not null default 1,
  created_at timestamptz not null default now(),
  unique (user_id, fingerprint)
);
create index on public.saved_recipes (user_id, created_at desc);
```

- 가입 시 `auth.users` INSERT 트리거로 `profiles` 행을 자동 생성(닉네임은 가입 메타데이터에서 가져옴). 트리거 함수는 `security definer` + 고정 `search_path`.
- `updated_at` 자동 갱신 트리거.
- 기존 `public.todos` 테이블은 건드리지 않는다.

### 5.3 RLS 정책 (필수)
두 테이블 모두 `enable row level security`, 정책은 `authenticated` 역할 한정:

```sql
-- profiles: 본인 행만 조회/수정 (삽입은 트리거가 담당)
create policy "own profile read"   on public.profiles for select to authenticated using (id = (select auth.uid()));
create policy "own profile update" on public.profiles for update to authenticated using (id = (select auth.uid())) with check (id = (select auth.uid()));

-- saved_recipes: 본인 행만 조회/저장/삭제
create policy "own recipes read"   on public.saved_recipes for select to authenticated using (user_id = (select auth.uid()));
create policy "own recipes insert" on public.saved_recipes for insert to authenticated with check (user_id = (select auth.uid()));
create policy "own recipes delete" on public.saved_recipes for delete to authenticated using (user_id = (select auth.uid()));
```

- `anon` 역할은 두 테이블에 어떤 권한도 갖지 않는다.
- 스키마 변경은 **마이그레이션 파일로 관리**하고(Supabase MCP `apply_migration` 또는 CLI), 적용 후 **Security Advisor(`get_advisors`)** 로 RLS 누락 경고가 없는지 점검한다.

### 5.4 보안
- **서비스 키(`sb_secret_…`)는 서버에서만 사용**하고 브라우저 번들·응답·로그에 노출하지 않는다. 수용 기준에서 번들 검사를 한다.
- 비밀번호는 Supabase Auth가 처리하므로 앱 DB에는 저장하지 않는다.
- 사용자 입력(닉네임, 검색어, 재료명)은 검증하고, 렌더링은 `textContent`(XSS 방지). SQL은 Supabase 클라이언트(파라미터화)로만 실행한다.
- 로그인 시도 제한은 Supabase Auth의 기본 rate limit을 사용하고, 대시보드에서 값을 확인한다.
- 서버 `/api/me` 삭제 요청은 JWT 검증 실패 시 `401`.
- 개인정보 최소 수집(이메일·닉네임). 업로드 사진은 저장하지 않는다.

## 6. 화면 구성 개요

```
헤더: 🧊 냉장고 레시피        [내 레시피] [🙂 닉네임 ▾ → 프로필 설정 / 로그아웃]
                              (비로그인: [로그인 / 가입])

레시피 상세:  토마토 달걀 볶음                [♡ 저장]
내 레시피:    [검색____] [정렬 ▾]
              ┌────────┐ ┌────────┐ ┌────────┐
              │ 카드    │ │ 카드    │ │ 카드    │
              └────────┘ └────────┘ └────────┘
프로필 설정:  닉네임 / 기본 인원수 / 제외 재료·알레르기 / 비밀번호 변경 / 프로필 삭제
```

## 7. 수용 기준

1. `.env`의 Supabase 변수로 VibeCoding 프로젝트에 접속할 수 있다(Auth 상태 200, 관리자 키 인증 200). *— 2026-12-10 확인 완료*
2. 이메일·비밀번호·닉네임으로 가입하고 로그인/로그아웃할 수 있으며, 가입 시 `profiles` 행이 자동 생성된다.
3. 로그인 없이도 인식·추천은 가능하며, 저장 시도 시 로그인 유도 후 로그인 완료 시 저장이 이어진다.
4. 상세 화면의 ♡ 버튼으로 저장·저장 취소가 되고, 같은 레시피 중복 저장은 막힌다.
5. 브라우저를 재시작해도 세션이 유지되고 저장 목록이 그대로 보인다.
6. "내 레시피"에서 검색·정렬·상세 보기·삭제(확인 + 실행 취소)가 동작한다.
7. 프로필의 제외 재료/알레르기·기본 인원수가 추천 조건에 자동 반영된다.
8. **RLS 검증**: 사용자 A의 토큰으로 사용자 B의 레시피를 조회·삭제하면 0건/거부된다. 비로그인(anon)은 두 테이블을 읽을 수 없다.
9. 프로필 삭제 시 Auth 사용자·`profiles`·`saved_recipes`가 모두 삭제된다.
10. 브라우저 번들·네트워크 응답에 `sb_secret_` 또는 `sk-or-` 문자열이 없다.
11. Security Advisor에 이 앱 테이블 관련 RLS 경고가 없다.
12. 기존 `todos` 테이블 데이터(6행)는 변경되지 않는다.

## 8. 테스트 계획

- **연결**: `/auth/v1/health`, 관리자 키로 `/auth/v1/admin/users`, `/rest/v1/` (완료, 2.2절).
- **통합**: 가입→로그인→저장→목록→삭제→탈퇴 전체 시나리오, 중복·한도·401·429 케이스.
- **RLS**: 테스트 계정 2개로 교차 접근 시도, anon 키로 직접 REST 호출, 서비스 키 미사용 확인.
- **보안**: SQL 인젝션/XSS 문자열을 닉네임·검색어·레시피 제목에 입력, 번들에서 비밀 키 문자열 검색.
- **UI**: 저장 후 목록 갱신, 로그인 유도 후 복귀, 빈 상태, 모바일 레이아웃.
- **E2E**: 사진 업로드 → 재료 수정 → 레시피 추천 → 저장 → 재방문 후 조회.
- 테스트용 계정·데이터는 테스트 후 정리한다.

## 9. 리스크 및 대응

| 리스크 | 대응 |
|---|---|
| 서비스 키 유출(RLS 우회 가능) | 서버 전용 사용, 번들 검사, 유출 의심 시 Supabase 대시보드에서 즉시 재발급 |
| RLS 정책 누락으로 타 사용자 데이터 노출 | 마이그레이션에 정책 포함, Advisor 점검, 교차 계정 테스트 필수 |
| 인증 메일 발송 한도(기본 SMTP) | 개발은 이메일 확인 끄기, 공개 전 커스텀 SMTP 설정 |
| 무료 플랜 제약(일정 기간 미사용 시 일시중지 등) | 운영 전 플랜 확인, 사용 중단 시 복구 방법 README에 기재 |
| 기존 `todos` 테이블과의 충돌 | 앱 전용 테이블만 생성, `todos` 미접촉 |
| 레시피 JSON 스키마 변경 | `schema_version` 컬럼 |

## 10. Open Questions

1. 이메일 확인을 켠 채로 갈지(운영 권장) 개발 중에는 끌지?
2. 공개 배포 시 커스텀 SMTP(발신 도메인) 준비가 가능한가?
3. `SUPABASE_PUBLISHABLE_KEY`를 `.env`에 추가해 주세요(대시보드 → Project Settings → API Keys). 브라우저 로그인에 필요합니다.
4. 즐겨찾기 기능을 1차에 포함할지?

## 11. 완료 정의

- 수용 기준 1~12 통과.
- 마이그레이션 SQL이 저장소에 포함되고, README에 `.env` 항목(`OPENROUTER_API_KEY`, `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY`, `SUPABASE_SERVICE_ROLE_KEY`)과 설정 방법이 기재됨.
- 전체 E2E(사진 → 재료 → 추천 → 저장 → 재방문 조회)가 끊김 없이 동작.

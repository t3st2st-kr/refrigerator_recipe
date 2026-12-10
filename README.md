# 냉장고 레시피 (재료 인식 · 레시피 추천 · 저장)

냉장고 사진을 올리면 AI가 재료를 인식하고(틀린 부분은 직접 수정·추가), 그 재료로 만들 수 있는 레시피 3개를 추천해 주는 웹 앱입니다.
단계별 기획은 [PRD_Step1.md](PRD_Step1.md), [PRD_Step2.md](PRD_Step2.md), [PRD_Step3.md](PRD_Step3.md) 참고.

## 실행 방법

1. Node.js 20 이상 필요 (이 PC: `%LOCALAPPDATA%\Programs\nodejs`, PATH 등록됨)
2. `.env.example`을 `.env`로 복사하고 값을 채웁니다. `OPENROUTER_API_KEY`는 필수이고, 로그인·레시피 저장에는 아래 Supabase 변수 3개가 필요합니다(없으면 해당 기능만 꺼집니다).
3. 설치 및 실행:

```powershell
npm install
npm start
```

4. 브라우저에서 http://127.0.0.1:3000 접속

테스트: `npm test` (파서·검증·저장 데이터 유닛 테스트)

## 구조

| 경로 | 역할 |
|---|---|
| `server.js` | Express 서버. `/api/recognize`(비전 모델)와 `/api/recipes`(텍스트 모델)가 OpenRouter를 호출 (키는 서버에서만 사용) |
| `lib/openrouter.js` | OpenRouter 호출 공용 모듈 (오류 매핑, 타임아웃, 클라이언트 취소 전파) |
| `lib/recipes.js` | 레시피 요청 검증, 프롬프트, 응답 파싱·정규화, 보유 재료 재계산, 제외 재료 후검증 |
| `lib/ingredients.js` | 모델 응답 JSON 추출·정규화, 이미지 data URL 검증 |
| `lib/supabase.js` | 토큰 검증, 계정 삭제(서비스 키 사용은 여기뿐), 프로필 제외 재료 조회 |
| `public/` | 프런트엔드 (HTML/CSS/JS, 인라인 스크립트·스타일 없음). `auth.js` 로그인·프로필, `saved.js` 저장·내 레시피 |
| `supabase/migrations/` | DB 스키마와 RLS 정책 |
| `tests/` | 유닛 테스트 |

## 설정 (환경변수)

| 변수 | 기본값 | 설명 |
|---|---|---|
| `OPENROUTER_API_KEY` | (필수) | OpenRouter 키. 브라우저로 전달되지 않음 |
| `OPENROUTER_BASE_URL` | `https://openrouter.ai/api/v1` | |
| `VISION_MODEL` | `nvidia/nemotron-3.5-super-vl:free` | 이미지 인식 모델 |
| `TEXT_MODEL` | `nvidia/nemotron-3-ultra-550b-a55b:free` | 레시피 생성 모델 |
| `SUPABASE_URL` | | Supabase 프로젝트 주소 |
| `SUPABASE_PUBLISHABLE_KEY` | | 브라우저에 전달되는 공개 키(`sb_publishable_…`). 데이터는 RLS가 보호 |
| `SUPABASE_SERVICE_ROLE_KEY` | | **서버 전용** 비밀 키(`sb_secret_…`). 계정 삭제에만 사용 |
| `PORT` / `HOST` | `3000` / `127.0.0.1` | 기본은 로컬에서만 접근 가능. **인증이 없으므로** 외부에 열면(`0.0.0.0` 등) 누구나 OpenRouter 무료 한도를 소진할 수 있어요(서버가 시작 시 경고를 출력). |
| `TRUST_PROXY` | (없음) | 리버스 프록시 뒤에 둘 때만 **프록시 홉 수**(예: `1`)를 지정. 지정하지 않으면 `X-Forwarded-For`를 신뢰하지 않음(IP 위조 방지). 프록시 뒤에서 미설정이면 모든 사용자가 한 IP로 집계되어 분당 20회를 공유함. |

## 구현 메모

- 비전 모델은 추론(reasoning) 모델이라, 추론을 켠 채 토큰 한도가 작으면 응답 `content`가 비어 옵니다.
  그래서 기본 호출은 `reasoning: { enabled: false }`로 빠르게(약 1~2초) 처리하고, 해석에 실패하면 추론을 켜고 토큰을 늘려 한 번 더 시도합니다.
- 업로드 이미지는 브라우저에서 긴 변 1280px 이하 JPEG로 줄여 전송하며, 서버는 사진을 저장하지 않습니다.
- 서버는 IP당 분당 20회로 호출을 제한합니다. 제한은 본문(최대 12MB)을 읽기 **전에** 검사합니다.
- 사진은 앱 서버에 저장되지 않지만, 인식을 위해 OpenRouter와 모델 제공자로 전송됩니다.
- 2단계가 사용할 현재 재료 목록: `window.fridge.getIngredients()` 및 `ingredients-changed` 이벤트.

## 2단계: 레시피 추천

- 재료 확인 영역의 **추천 조건**(인원수·최대 조리 시간·식사 종류·제외 재료/알레르기·기본 양념 가정)을 정하고 **레시피 추천받기**를 누르면 카드 3개가 나옵니다. 카드를 누르면 재료(보유 ✓ / 추가 필요)와 조리 순서가 보입니다.
- **다른 레시피 보기**는 직전 결과의 제목을 모델에 넘겨 겹치지 않는 레시피를 받습니다. 재료나 조건을 바꾸면 "다시 추천받기" 안내가 뜹니다. 생성 중에는 취소할 수 있습니다.
- `POST /api/recipes` (분당 10회/IP, 본문 100KB, 전체 처리 제한 90초)
  - 요청: `{ ingredients: string[], options: {servings, maxTime, mealType, exclude[], assumePantry}, previousTitles[] }`
  - 응답: `{ recipes: [{title, summary, servings, cook_time_min, difficulty, ingredients:[{name, amount, have}], steps[], tips}] }`
- **보유 여부(`have`)는 모델 응답을 믿지 않고 서버가 사용자의 재료 목록과 다시 비교**합니다. 제외 재료가 들어간 레시피는 서버가 걸러냅니다. 사용자 입력은 `<user_data>` 안의 JSON 데이터로만 모델에 전달하고, 화면에는 `textContent`로만 렌더링합니다(XSS 방지).
- 텍스트 모델도 추론 모델이라 기본 호출은 추론을 끄고(약 25초), 실패하면 추론을 켠 채 한 번 더 시도합니다.
- 3단계가 저장할 레시피 객체는 위 응답 스키마 그대로이며, 상세 화면의 저장 버튼 자리(`#btn-save-recipe`)는 숨겨 두었습니다.

## 3단계: 프로필과 레시피 저장 (Supabase)

- 재료 인식과 추천은 로그인 없이 쓰고, **저장할 때만** 로그인합니다. 로그인하면 보던 레시피가 바로 저장됩니다.
- 상세 화면의 ♡ 버튼으로 저장/취소, 상단 **내 레시피**에서 검색·정렬·삭제(실행 취소 가능).
- **프로필 설정**의 인원수·조리 시간·제외 재료(알레르기)는 추천 조건에 자동 반영됩니다. 서버도 로그인 사용자의 제외 재료를 한 번 더 적용합니다.
- 저장·조회는 브라우저가 Supabase에 직접 요청하며, **RLS 정책으로 본인 데이터만** 접근할 수 있습니다. 계정 삭제(`DELETE /api/me`)만 서버를 거칩니다.

### DB 준비
`supabase/migrations/`의 SQL을 적용합니다(이 저장소가 연결한 VibeCoding 프로젝트에는 2026-12-10에 적용 완료). 새 프로젝트라면 Supabase 대시보드의 SQL Editor에서 실행하세요.

### Supabase 대시보드에서 확인할 것
- **Authentication → URL Configuration**: Site URL과 Redirect URLs에 `http://127.0.0.1:3000`을 추가하세요. 가입 확인·비밀번호 재설정 메일의 링크가 이 주소로 돌아옵니다.
- **Authentication → Sign In / Providers → Email**: 이메일 확인이 켜져 있으면 가입 후 메일 링크를 눌러야 로그인됩니다. 기본 메일 발송은 한도가 작아서 개발 중에는 끄거나 커스텀 SMTP를 설정하세요. 비밀번호 최소 길이는 8자로 맞추세요.

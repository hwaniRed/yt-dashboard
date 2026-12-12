# 유튜브 채널 통합 대시보드

구글 계정과 그 계정이 관리하는 **브랜드 계정 채널까지** 한 화면에서 보는 개인용 대시보드입니다.

- 채널별 전체 조회수 / 구독자 수
- 오늘(한국 시간 0시 이후) 올라간 콘텐츠의 조회수·좋아요·댓글
- 채널별 일자별 조회수 추이 (7일 / 28일 / 90일 / 1년)
- 채널별 구독자 증감 추이 (신규 구독 · 구독 취소 · 구독자 수 추정)

외부 패키지 없이 **Node.js 18 이상**만 있으면 돌아갑니다. 토큰은 내 컴퓨터의 `data/channels.json`에만 저장되고 서버는 `127.0.0.1`에서만 열립니다.

## 바로 데모 보기

```bash
npm run demo        # 또는 node server.js (config.json이 없으면 자동으로 데모)
```

브라우저에서 http://localhost:3000 을 엽니다.

## 실제 채널 연결하기

### 1. Google Cloud 프로젝트와 API 켜기
1. https://console.cloud.google.com 에서 새 프로젝트를 만듭니다. (예: `yt-dashboard`)
2. **API 및 서비스 → 라이브러리**에서 아래 두 개를 **사용 설정**합니다.
   - YouTube Data API v3
   - YouTube Analytics API

### 2. OAuth 동의 화면 (Google Auth Platform)
1. **Google Auth Platform → 브랜딩**: 앱 이름, 지원 이메일 입력.
2. **대상(Audience)**: 사용자 유형 **외부**. 테스트 사용자에 내 구글 이메일 추가.
3. **데이터 액세스**: 범위 추가
   - `https://www.googleapis.com/auth/youtube.readonly`
   - `https://www.googleapis.com/auth/yt-analytics.readonly`

> ⚠️ 게시 상태가 **테스트**이면 refresh token이 **7일 뒤 만료**됩니다. 대상 화면에서 **앱 게시(프로덕션으로 푸시)** 를 하면 만료되지 않습니다(개인용이라 검증 없이 "확인되지 않은 앱" 경고만 뜹니다). 테스트 상태로 쓰면 일주일마다 대시보드 상단의 **다시 연결**을 눌러 주면 됩니다.

### 3. OAuth 클라이언트 만들기
1. **Google Auth Platform → 클라이언트 → 클라이언트 만들기**
2. 애플리케이션 유형: **웹 애플리케이션**
3. 승인된 리디렉션 URI: `http://localhost:3000/oauth/callback`
4. 만들어진 **클라이언트 ID**와 **클라이언트 보안 비밀번호**를 복사합니다.

### 4. 설정 파일 만들고 실행
```bash
cp config.example.json config.json   # 클라이언트 ID / 비밀번호 붙여넣기
# 또는 Google Cloud에서 내려받은 client_secret_….json 파일 이름을 config.json으로 바꿔 넣어도 됩니다
npm start
```

> `config.json`은 `server.js`와 **같은 폴더**(저장소 최상위)에 있어야 하고, 고친 뒤에는 서버를 껐다가(Ctrl+C) **`npm start`** 로 다시 켜야 반영됩니다. `npm run demo`로 켜면 설정이 있어도 항상 데모입니다. 데모 모드인 이유는 터미널 첫 줄과 화면 상단 안내에 표시됩니다.

### 5. 채널 추가 (브랜드 계정 포함)
- 대시보드 오른쪽 위 **+ 채널 연결** → 구글 계정 선택 → **채널(본인 / 브랜드 계정) 선택** → 허용.
- YouTube 권한은 **채널 하나당 한 번씩** 허락받는 구조입니다. 브랜드 계정 채널이 5개면 **+ 채널 연결**을 5번 눌러 각각 골라 주세요.
- 연결 해제는 페이지 맨 아래 채널 목록에서 할 수 있습니다.

## 숫자에 대해 알아둘 점
- **구독자 수**: YouTube Data API는 1,000명 이상이면 유효숫자 3자리로 반올림된 값을 줍니다(예: 182,345 → 182,000).
- **일자별 조회수·구독 증감**: YouTube Analytics 값이며 보통 **1~3일 늦게** 집계됩니다. 아직 집계 전인 날은 차트에서 비어 보입니다.
- **오늘 업로드 조회수**: 영상별 실시간에 가까운 조회수(Data API)라 Analytics보다 빠릅니다.
- **구독자 수 추이**: 현재 구독자 수에서 일별 순증감을 거꾸로 빼서 추정한 값입니다. 서버가 켜져 있으면 `data/snapshots.json`에 매일 실제 값도 쌓입니다.
- API 사용량: 채널 하나 새로고침에 Data API 약 3~4 유닛(하루 기본 10,000 유닛). 결과는 5분간 캐시됩니다.

## Mac에서 항상 켜 두기 (선택)
```bash
npm i -g pm2
pm2 start server.js --name yt-dashboard && pm2 save && pm2 startup
```

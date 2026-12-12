// 유튜브 채널 통합 대시보드 서버
// 외부 패키지 없이 Node 18+ 내장 모듈만 사용합니다.
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(ROOT, 'data');
const STORE = path.join(DATA_DIR, 'channels.json');
const SNAP = path.join(DATA_DIR, 'snapshots.json');

const CONFIG_PATH = path.join(ROOT, 'config.json');
let configProblem = '';
const config = await loadConfig();
const PLACEHOLDER = /여기에/;
if (!configProblem && config.clientId && (PLACEHOLDER.test(config.clientId) || PLACEHOLDER.test(config.clientSecret || ''))) {
  configProblem = 'config.json의 clientId / clientSecret이 아직 예시 값입니다.';
}
if (!configProblem && config.clientId && !config.clientSecret) configProblem = 'config.json에 clientSecret이 없습니다.';
if (!configProblem && !config.clientId) configProblem = 'config.json에 clientId가 없습니다.';
const DEMO = process.env.DEMO === '1' || !!configProblem;
const DEMO_REASON = process.env.DEMO === '1'
  ? '`npm run demo`로 실행해서 데모 모드입니다. 실제 데이터를 보려면 서버를 끄고 `npm start`로 다시 실행하세요.'
  : configProblem;
const PORT = Number(process.env.PORT || config.port || 3000);
const TZ = config.timezone || 'Asia/Seoul';
// 같은 네트워크의 다른 PC에서도 보려면 0.0.0.0 (기본). 이 Mac에서만 쓰려면 config.json에 "host": "127.0.0.1"
const HOST = process.env.HOST || config.host || '0.0.0.0';
const PASSWORD = config.password || ''; // 다른 PC에서 접속할 때 물어볼 비밀번호 (선택)
const REDIRECT = `http://localhost:${PORT}/oauth/callback`;
const SCOPES = [
  'https://www.googleapis.com/auth/youtube.readonly',
  'https://www.googleapis.com/auth/yt-analytics.readonly',
].join(' ');

const pendingStates = new Set();
const cache = new Map(); // key -> { at, data }
const CACHE_MS = 5 * 60 * 1000;

async function loadConfig() {
  let text;
  try {
    text = await fs.readFile(CONFIG_PATH, 'utf8');
  } catch {
    configProblem = `config.json을 찾지 못했습니다. 이 위치에 있어야 합니다: ${CONFIG_PATH}`;
    return {};
  }
  try {
    const raw = JSON.parse(text.replace(/^\uFEFF/, ''));
    // Google Cloud에서 내려받은 클라이언트 JSON({"web": {...}} 또는 {"installed": {...}})도 그대로 지원
    const g = raw.web || raw.installed;
    if (g) return { ...raw, clientId: g.client_id, clientSecret: g.client_secret };
    return raw;
  } catch (e) {
    configProblem = `config.json 형식이 올바른 JSON이 아닙니다 (${e.message}). 따옴표와 쉼표를 확인하세요.`;
    return {};
  }
}

async function readJson(file, fallback) {
  try { return JSON.parse(await fs.readFile(file, 'utf8')); } catch { return fallback; }
}
async function writeJson(file, data) {
  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.writeFile(file, JSON.stringify(data, null, 2), { mode: 0o600 });
}

// ---------- 날짜 도우미 (KST 기준) ----------
function ymd(date, tz = TZ) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}
function addDays(ymdStr, n) {
  const d = new Date(ymdStr + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
function tzOffsetMinutes(tz, at = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'longOffset' }).formatToParts(at);
  const name = parts.find(p => p.type === 'timeZoneName')?.value || 'GMT+00:00';
  const m = name.match(/GMT([+-])(\d{2}):?(\d{2})?/);
  if (!m) return 0;
  return (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3] || 0));
}
function startOfTodayUtc() {
  const today = ymd(new Date());
  const off = tzOffsetMinutes(TZ);
  return new Date(Date.parse(today + 'T00:00:00Z') - off * 60000);
}

// ---------- Google API ----------
async function exchangeCode(code) {
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code, client_id: config.clientId, client_secret: config.clientSecret,
      redirect_uri: REDIRECT, grant_type: 'authorization_code',
    }),
  });
  const json = await res.json();
  if (!res.ok) throw new Error('토큰 교환 실패: ' + (json.error_description || json.error));
  return json;
}

const accessTokens = new Map(); // channelId -> { token, exp }
async function accessTokenFor(ch) {
  const hit = accessTokens.get(ch.id);
  if (hit && hit.exp > Date.now() + 60000) return hit.token;
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: config.clientId, client_secret: config.clientSecret,
      refresh_token: ch.refreshToken, grant_type: 'refresh_token',
    }),
  });
  const json = await res.json();
  if (!res.ok) {
    const err = new Error(json.error === 'invalid_grant'
      ? '인증이 만료되었습니다. 채널을 다시 연결해 주세요.'
      : '토큰 갱신 실패: ' + (json.error_description || json.error));
    err.reauth = json.error === 'invalid_grant';
    throw err;
  }
  accessTokens.set(ch.id, { token: json.access_token, exp: Date.now() + json.expires_in * 1000 });
  return json.access_token;
}

async function gapi(url, token) {
  const res = await fetch(url, { headers: { authorization: `Bearer ${token}` } });
  const json = await res.json();
  if (!res.ok) throw new Error(json.error?.message || `API 오류 ${res.status}`);
  return json;
}

async function fetchChannelData(ch, days) {
  const token = await accessTokenFor(ch);
  const yt = 'https://www.googleapis.com/youtube/v3';

  // 1) 채널 기본 통계
  const info = await gapi(`${yt}/channels?part=snippet,statistics,contentDetails&mine=true`, token);
  const item = info.items?.[0];
  if (!item) throw new Error('채널 정보를 찾을 수 없습니다.');
  const stats = item.statistics;

  // 2) 일자별 조회수 / 구독자 증감 (YouTube Analytics, 보통 1~3일 지연)
  const end = ymd(new Date());
  const start = addDays(end, -(days - 1));
  const rep = await gapi(
    'https://youtubeanalytics.googleapis.com/v2/reports?' + new URLSearchParams({
      ids: 'channel==MINE', startDate: start, endDate: end,
      metrics: 'views,subscribersGained,subscribersLost', dimensions: 'day', sort: 'day',
    }), token);
  const byDay = new Map((rep.rows || []).map(r => [r[0], r]));
  const daily = [];
  for (let d = start; d <= end; d = addDays(d, 1)) {
    const r = byDay.get(d);
    daily.push(r
      ? { date: d, views: r[1], subsGained: r[2], subsLost: r[3] }
      : { date: d, views: null, subsGained: null, subsLost: null }); // 아직 집계 전
  }

  // 3) 오늘 올라간 콘텐츠 (업로드 재생목록 최신 50개 중 오늘 게시분)
  const uploads = item.contentDetails?.relatedPlaylists?.uploads;
  let today = [];
  if (uploads) {
    const since = startOfTodayUtc();
    const pl = await gapi(`${yt}/playlistItems?part=contentDetails&maxResults=50&playlistId=${uploads}`, token);
    const ids = (pl.items || [])
      .filter(i => new Date(i.contentDetails.videoPublishedAt) >= since)
      .map(i => i.contentDetails.videoId);
    if (ids.length) {
      const vids = await gapi(`${yt}/videos?part=snippet,statistics,contentDetails&id=${ids.join(',')}`, token);
      today = (vids.items || []).map(v => ({
        id: v.id,
        title: v.snippet.title,
        publishedAt: v.snippet.publishedAt,
        thumbnail: v.snippet.thumbnails?.medium?.url || v.snippet.thumbnails?.default?.url,
        duration: v.contentDetails.duration,
        views: Number(v.statistics.viewCount || 0),
        likes: Number(v.statistics.likeCount || 0),
        comments: Number(v.statistics.commentCount || 0),
      }));
    }
  }

  return {
    id: item.id,
    title: item.snippet.title,
    handle: item.snippet.customUrl || '',
    thumbnail: item.snippet.thumbnails?.default?.url,
    totalViews: Number(stats.viewCount || 0),
    subscribers: Number(stats.subscriberCount || 0),
    hiddenSubscribers: !!stats.hiddenSubscriberCount,
    videoCount: Number(stats.videoCount || 0),
    daily,
    today,
  };
}

// 매일 구독자/조회수 스냅샷을 남겨 두면 API 지연과 무관한 누적 추이를 볼 수 있습니다.
async function recordSnapshots(channels) {
  const snaps = await readJson(SNAP, {});
  const day = ymd(new Date());
  for (const c of channels) {
    if (c.error) continue;
    snaps[c.id] ??= {};
    snaps[c.id][day] = { subscribers: c.subscribers, totalViews: c.totalViews };
  }
  await writeJson(SNAP, snaps);
}

async function dashboard(days, force) {
  if (DEMO) return demoData(days);
  const key = 'd' + days;
  const hit = cache.get(key);
  if (!force && hit && Date.now() - hit.at < CACHE_MS) return hit.data;

  const stored = await readJson(STORE, []);
  const channels = await Promise.all(stored.map(async ch => {
    try {
      return await fetchChannelData(ch, days);
    } catch (e) {
      return { id: ch.id, title: ch.title, thumbnail: ch.thumbnail, error: e.message, reauth: !!e.reauth };
    }
  }));
  await recordSnapshots(channels).catch(() => {});
  const data = { demo: false, generatedAt: new Date().toISOString(), timezone: TZ, today: ymd(new Date()), days, channels };
  cache.set(key, { at: Date.now(), data });
  return data;
}

// ---------- 데모 데이터 ----------
function demoData(days) {
  const names = [
    ['게으른 요리', '@lazycook', 182000, 48_200_000],
    ['AI 실험실', '@ailab', 64300, 9_850_000],
    ['주말 캠핑로그', '@weekendcamp', 21800, 3_120_000],
    ['쇼츠 모음 채널', '@shortsdump', 5120, 1_040_000],
  ];
  let seed = 7;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const end = ymd(new Date());
  const now = Date.now();
  const channels = names.map(([title, handle, subs, total], i) => {
    const base = total / 900;
    const daily = [];
    for (let k = days - 1; k >= 0; k--) {
      const date = addDays(end, -k);
      if (k < 2) { daily.push({ date, views: null, subsGained: null, subsLost: null }); continue; }
      const wave = 1 + 0.25 * Math.sin((days - k) / 3.3 + i) + (rnd() < 0.08 ? 1.6 : 0);
      const views = Math.round(base * wave * (0.8 + rnd() * 0.4));
      const g = Math.round((subs / 2200) * wave * (0.6 + rnd() * 0.8));
      const l = Math.round((subs / 5200) * (0.5 + rnd() * (i === 3 ? 2.6 : 1)));
      daily.push({ date, views, subsGained: g, subsLost: l });
    }
    const today = i === 2 ? [] : Array.from({ length: i === 0 ? 2 : 1 }, (_, j) => ({
      id: `demo${i}${j}`,
      title: [['10분 완성 냉털 파스타', '편의점 재료로 만드는 라면 3종'], ['AI로 만든 자동 썸네일'], [], ['1분 요약: 오늘의 쇼츠']][i][j],
      publishedAt: new Date(now - (j + 1) * 3.2 * 3600_000).toISOString(),
      thumbnail: '',
      duration: 'PT8M12S',
      views: Math.round(base * (0.6 + rnd())),
      likes: Math.round(base * 0.04 * (0.5 + rnd())),
      comments: Math.round(base * 0.004 * (0.5 + rnd())),
    }));
    return { id: 'demo-' + i, title, handle, thumbnail: '', totalViews: total, subscribers: subs, hiddenSubscribers: false, videoCount: 120 + i * 37, daily, today };
  });
  return { demo: true, demoReason: DEMO_REASON, generatedAt: new Date().toISOString(), timezone: TZ, today: end, days, channels };
}

// ---------- HTTP ----------
function send(res, code, body, type = 'application/json; charset=utf-8') {
  res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store' });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}
function redirect(res, to) { res.writeHead(302, { location: to }); res.end(); }

function isLocal(req) {
  const a = req.socket.remoteAddress || '';
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
}
function passwordOk(req) {
  const h = req.headers.authorization || '';
  if (!h.startsWith('Basic ')) return false;
  const pass = Buffer.from(h.slice(6), 'base64').toString('utf8').split(':').slice(1).join(':');
  const a = Buffer.from(pass), b = Buffer.from(PASSWORD);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  const local = isLocal(req);
  if (!local && PASSWORD && !passwordOk(req)) {
    res.writeHead(401, { 'www-authenticate': 'Basic realm="yt-dashboard", charset="UTF-8"', 'content-type': 'text/plain; charset=utf-8' });
    return res.end('비밀번호가 필요합니다.');
  }
  // 채널 연결/해제는 OAuth가 localhost로만 돌아오므로 이 Mac에서만 허용
  const manageRoute = url.pathname.startsWith('/auth/') || url.pathname === '/oauth/callback' || req.method === 'DELETE';
  if (!local && manageRoute) {
    return send(res, 403, '채널 연결·해제는 대시보드를 실행 중인 Mac에서 http://localhost:' + PORT + ' 로 접속해 해 주세요.', 'text/plain; charset=utf-8');
  }
  try {
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      return send(res, 200, await fs.readFile(path.join(ROOT, 'public/index.html')), 'text/html; charset=utf-8');
    }

    if (url.pathname === '/api/dashboard') {
      const days = Math.min(Math.max(Number(url.searchParams.get('days')) || 28, 7), 365);
      return send(res, 200, { ...(await dashboard(days, url.searchParams.get('refresh') === '1')), canManage: local });
    }

    if (url.pathname === '/api/channels' && req.method === 'GET') {
      const stored = await readJson(STORE, []);
      return send(res, 200, { demo: DEMO, channels: stored.map(({ id, title, thumbnail, addedAt }) => ({ id, title, thumbnail, addedAt })) });
    }

    const del = url.pathname.match(/^\/api\/channels\/([\w-]+)$/);
    if (del && req.method === 'DELETE') {
      const stored = await readJson(STORE, []);
      await writeJson(STORE, stored.filter(c => c.id !== del[1]));
      cache.clear();
      return send(res, 200, { ok: true });
    }

    if (url.pathname === '/auth/add') {
      if (DEMO) return send(res, 400, '데모 모드라 채널을 연결할 수 없습니다. 이유: ' + DEMO_REASON, 'text/plain; charset=utf-8');
      const state = crypto.randomBytes(16).toString('hex');
      pendingStates.add(state);
      const q = new URLSearchParams({
        client_id: config.clientId, redirect_uri: REDIRECT, response_type: 'code',
        scope: SCOPES, access_type: 'offline', include_granted_scopes: 'true',
        // select_account: 계정/브랜드 계정 선택 화면을 매번 띄움, consent: refresh token 재발급
        prompt: 'select_account consent', state,
      });
      return redirect(res, 'https://accounts.google.com/o/oauth2/v2/auth?' + q);
    }

    if (url.pathname === '/oauth/callback') {
      const state = url.searchParams.get('state');
      if (!state || !pendingStates.delete(state)) return send(res, 400, '잘못된 요청(state 불일치)입니다.', 'text/plain; charset=utf-8');
      if (url.searchParams.get('error')) return redirect(res, '/?error=' + encodeURIComponent(url.searchParams.get('error')));
      const tok = await exchangeCode(url.searchParams.get('code'));
      const info = await gapi('https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true', tok.access_token);
      const item = info.items?.[0];
      if (!item) return redirect(res, '/?error=' + encodeURIComponent('선택한 계정에 유튜브 채널이 없습니다.'));
      const stored = await readJson(STORE, []);
      const prev = stored.find(c => c.id === item.id);
      const entry = {
        id: item.id,
        title: item.snippet.title,
        thumbnail: item.snippet.thumbnails?.default?.url,
        refreshToken: tok.refresh_token || prev?.refreshToken,
        addedAt: prev?.addedAt || new Date().toISOString(),
      };
      if (!entry.refreshToken) return redirect(res, '/?error=' + encodeURIComponent('refresh token을 받지 못했습니다. 다시 시도해 주세요.'));
      await writeJson(STORE, [...stored.filter(c => c.id !== item.id), entry]);
      accessTokens.set(item.id, { token: tok.access_token, exp: Date.now() + tok.expires_in * 1000 });
      cache.clear();
      return redirect(res, '/?added=' + encodeURIComponent(item.snippet.title));
    }

    send(res, 404, { error: 'not found' });
  } catch (e) {
    console.error(e);
    send(res, 500, { error: e.message });
  }
});

function lanAddresses() {
  return Object.values(os.networkInterfaces()).flat()
    .filter(i => i && i.family === 'IPv4' && !i.internal).map(i => i.address);
}

server.listen(PORT, HOST, () => {
  console.log(`\n  유튜브 통합 대시보드 → http://localhost:${PORT}`);
  if (HOST === '0.0.0.0') {
    for (const ip of lanAddresses()) console.log(`  같은 네트워크의 다른 PC → http://${ip}:${PORT}`);
    console.log(PASSWORD ? '  (다른 PC에서는 비밀번호를 물어봅니다)' : '  (다른 PC 접속 비밀번호 없음: config.json에 "password"를 넣으면 잠글 수 있어요)');
  }
  console.log(DEMO ? `  (데모 모드: ${DEMO_REASON})\n` : `  (실데이터 모드, 설정 파일: ${CONFIG_PATH})\n`);
});

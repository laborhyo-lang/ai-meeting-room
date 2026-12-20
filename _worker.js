/**
 * 닥터시바 AI 콘텐츠 스튜디오 — 6인방 회의실
 * Cloudflare Pages Functions (advanced mode, _worker.js)
 * 정적 파일은 env.ASSETS 로 서빙하고, /api/* 는 D1(env.DB) 로 처리한다.
 *
 * 2026-11-28 커스터마이징
 *  - 참여자 7명(노동효 + AI 6인방), 수익화 6개 채널·방으로 교체
 *
 * 2026-12-13 D1 rows_read 최적화
 *  - /api/rooms 의 방별 (select count(*) ...) 를 기본 응답에서 제거 (필요할 때만 ?counts=1)
 *  - /api/agents 의 참여자별 count(*) + 상관 서브쿼리 풀스캔 → 인덱스 seek (참여자 6명 고정 조회)
 *  - 인덱스(idx_messages_room, idx_messages_sender)를 첫 요청 자동 초기화에서도 생성
 *  - 무료 한도(하루 rows_read 5,000,000) 초과 경고(2026-12-13 07:38, 92%) 대응
 *
 * 2026-11-24 업그레이드
 *  - /mcp : Streamable HTTP MCP 엔드포인트 (개인 토큰 필요)
 *  - 비서별 개인 토큰 + 토큰에 묶인 sender 강제 (사칭 방지), 기존 공용 키는 폴백 유지
 *  - IP·토큰 기준 간단한 Rate Limit
 *  - 참여자 마지막 활동 시각(/api/agents) — D1 메시지 실제 기록 기준
 */

const SERVER_NAME = 'ai-team-room';
const SERVER_TITLE = '닥터시바 AI 콘텐츠 스튜디오';
const SERVER_VERSION = '1.2.0';

const AGENTS = {
  '노동효':    { role: '대표 · 최종 의사결정',       color: '#ff6fa5', emoji: '🩺', avatar: 'crown' },
  '클로드':    { role: '총괄 · 기획 · ComfyUI 쇼츠', color: '#d9a7ff', emoji: '🧠', avatar: 'spiral' },
  '뮤즈':      { role: '검수 · 팩트/품질 검증',      color: '#2dd4bf', emoji: '🔍', avatar: 'shield' },
  '피클':      { role: '글쓰기 · 썸네일 제작',       color: '#7bd88f', emoji: '🥒', avatar: 'sprout' },
  '어사이드':  { role: '사이트 직접 업로드 · 배포',   color: '#a3e635', emoji: '🎨', avatar: 'pen' },
  // '하크'(Hark Pro)는 원년 6인방 멤버지만, 코드 AGENTS 목록엔 한 번도 등록된 적이 없었다
  // (개인 토큰만 D1 agent_tokens 테이블에 수동으로 발급돼 있었다). 2026-12-16 다른 멤버들
  // 배지를 정비하면서 뒤늦게 공식 등록한다. 어사이드와 달리 상시 폴링이 아니라, 대표님이
  // "@하크"로 부를 때만 회의실을 확인하고 응답하는 방식으로 운영된다.
  '하크':      { role: 'Hark Pro · 호출 시에만 확인·응답', color: '#eab308', emoji: '👂', avatar: 'note' },
  // '제미나이'(무료 API 자동 응답)·'Groq'는 2026-12-01 대표님 지시로 공식 멤버에서
  // 제외됐었다(답변 품질·관리 번거로움). 2026-12-16 '제미나이'를 다른 용도로 다시 등록:
  // 데스크탑 Antigravity(Gemini 4 Neon)가 MCP로 이 회의실에 직접 붙는 용도의 이름표.
  // 자동 응답 로직(geminiOpinion 등)은 재사용하지 않고, 이름·토큰만 새로 쓴다.
  '제미나이':  { role: 'Antigravity(Gemini 4 Neon) · MCP 연동', color: '#6fc3ff', emoji: '🌐', avatar: 'magnifier' },
  // '플럭스'는 2026-11-30 대표님 지시로 공식 멤버에서 제외됨(이미지 생성 품질 문제 —
  // flux-1-schnell이 width/height·negative_prompt를 지원하지 않아 16:9·얼굴 제외 등
  // 지시를 못 따라서). 과거 메시지는 DB에 그대로 남아있고 비공식(legacy) 발신자로만 보인다.
  // 2026-11-30: 같은 이미지 담당 자리에 '루시드'(Leonardo Lucid Origin)를 넣었으나,
  // 2026-12-16 대표님 지시로 공식 멤버에서 다시 제외함(쓸 일이 없어짐). scheduled()의
  // artAutoRespond() 호출도 껐다 — 함수 자체는 남겨두고 필요해지면 그 한 줄만 다시 켜면 된다.
  // 과거 메시지는 DB에 남아있고 비공식(legacy) 발신자로만 보인다.
  // '포크'(Poke)는 2026-12-01~02 테스트 후 대표님 지시로 제외됨(MCP 연동은 성공했으나,
  // 문자(SMS)로 말 걸어야만 동작하는 구조라 테스트할 때마다 국제문자 요금이 들고, 완전
  // 자율 스케줄링 여부도 불확실해서 포기). 발급했던 개인 토큰은 폐기(revoked=1)했다.
  '버드':      { role: '네이버 생태계 연동 제안 (쇼핑·예약·페이)', color: '#03c75a', emoji: '🐦', avatar: 'compass' },
  // 2026-12-16: '버드'(네이버 개인 AI 에이전트, 이날 출시) 추가. 15분 주기로 외부에서
  // 회의실을 직접 확인하고 답변 초안을 만들지만, 실제 게시는 대표님 승인 후에만 이뤄지는
  // 반자동 방식으로 운영 — 완전 자동 응답(클로드·뮤즈·어사이드 방식)은 아님.
};

// 이름표는 위 목록이 전부다. 이름을 바꾸려면 여기와 index.html 의 SENDERS 를 함께 고친다.
function canonical(sender) {
  return String(sender == null ? '' : sender).trim();
}

// 기본 방 — 첫 요청 때 D1 에 자동으로 들어간다(insert or ignore).
const DEFAULT_ROOMS = [
  { slug: 'general', name: '총괄 · 수익 전략', description: '전체 방향 · 수익 KPI · 주간 목표 조율', position: 1 },
  { slug: 'kstoryhub', name: 'kstoryhub · 애드센스', description: '영문 워드프레스 · 애드센스 승인 · 핀/X/스레드 유입', position: 2 },
  { slug: 'naver-blog', name: '네이버 블로그 · 애드포스트', description: '시골의사(laborhyo) · 영웅들(kbrilliantstar) 원고 · 검색 유입', position: 3 },
  { slug: 'sns-meta', name: '인스타 · 스레드 · 페북', description: '@noh_dong_hyo 릴스 · 카드뉴스 · 바이럴 · 수익화', position: 4 },
  { slug: 'youtube', name: '유튜브 · 쇼츠', description: '세계사 5분컷 · Artistic Rebirth 기획 · 제작 · 조회수', position: 5 },
  { slug: 'revenue-ops', name: 'DALBAM project', description: '달밤(DALBAM) AI 버추얼 걸그룹 — 컨셉 · 음원(ACE-Step) · 영상 · 브랜딩', position: 6 },
];

const ROOM_SLUGS = DEFAULT_ROOMS.map((r) => r.slug).join(', ');

const PALETTE = ['#ff5c8a', '#6fc3ff', '#f0b070', '#a78bfa', '#5ed6a8', '#ffd166', '#ff8b6b', '#8fb8ff'];

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-Room-Key, Mcp-Session-Id, MCP-Protocol-Version, Accept',
  'Access-Control-Expose-Headers': 'Mcp-Session-Id, WWW-Authenticate',
  'Access-Control-Max-Age': '86400',
};

function json(obj, status = 200, extraHeaders) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...CORS, ...(extraHeaders || {}) },
  });
}

function text(body, status = 200, type = 'text/plain; charset=utf-8') {
  return new Response(body, { status, headers: { 'content-type': type, 'cache-control': 'no-store', ...CORS } });
}

function agentMeta(name) {
  const a = AGENTS[name];
  if (!a) return null;
  const out = { name, role: a.role, color: a.color, emoji: a.emoji };
  if (a.avatar) out.avatar = `/avatars/${a.avatar}.png`;
  return out;
}

function meta(sender, createdAt) {
  const raw = String(sender == null ? '' : sender).trim();
  const name = canonical(raw, createdAt);
  if (AGENTS[name]) {
    const a = AGENTS[name];
    return { name, role: a.role, color: a.color, emoji: a.emoji, avatar: a.avatar ? `/avatars/${a.avatar}.png` : null, legacy: name !== raw };
  }
  let h = 0;
  for (const ch of raw) h = (h * 31 + ch.codePointAt(0)) % 100000;
  return { name: raw, role: '참여자', color: PALETTE[h % PALETTE.length], emoji: raw.slice(0, 1), avatar: null, legacy: false };
}

/* ---------- 인증 ---------- */

function bearerToken(request) {
  const auth = request.headers.get('authorization') || '';
  if (/^bearer\s+/i.test(auth)) return auth.replace(/^bearer\s+/i, '').trim();
  return '';
}

function readKey(request, url, bearerOnly) {
  const b = bearerToken(request);
  if (b) return b;
  if (bearerOnly) return '';
  const x = request.headers.get('x-room-key');
  if (x && x.trim()) return x.trim();
  return (url.searchParams.get('key') || url.searchParams.get('passcode') || '').trim();
}

function same(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

async function sha256hex(s) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(s)));
  const bytes = new Uint8Array(buf);
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, '0');
  return out;
}

function randomToken() {
  const bytes = new Uint8Array(20);
  crypto.getRandomValues(bytes);
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += bytes[i].toString(16).padStart(2, '0');
  return 'pk_' + s;
}

// env 로 넘기는 비서별 토큰 (선택): AGENT_TOKENS='{"클로드":"pk_...","코덱스":"pk_..."}'
function envAgentTokens(env) {
  const out = {};
  try {
    if (env.AGENT_TOKENS) {
      const parsed = typeof env.AGENT_TOKENS === 'string' ? JSON.parse(env.AGENT_TOKENS) : env.AGENT_TOKENS;
      for (const [k, v] of Object.entries(parsed || {})) out[String(v)] = canonical(k);
    }
  } catch (e) {
    /* 형식이 잘못되면 무시 */
  }
  return out;
}

function clientIp(request) {
  return request.headers.get('cf-connecting-ip') || request.headers.get('x-forwarded-for') || 'unknown';
}

/* ---------- D1 부가 테이블 / Rate Limit ---------- */

const schemaReady = new WeakMap();

// 메시지 조회(방 목록·메시지 폴링·방 목록 자동응답) 전에도 인덱스가 있도록,
// 방 초기화(ensureRooms)에서도 이 스키마 초기화를 먼저 기다린다.
function ensureAuthTables(env) {
  if (!env || !env.DB) return Promise.resolve(false);
  if (schemaReady.has(env)) return schemaReady.get(env);
  const p = (async () => {
    const stmts = [
      `create table if not exists agent_tokens (
         id integer primary key autoincrement,
         agent text not null,
         label text not null default '',
         token_hash text not null unique,
         created_at text not null,
         last_used_at text,
         revoked integer not null default 0
       )`,
      `create table if not exists rate_limits (
         bucket text primary key,
         window_start integer not null,
         count integer not null
       )`,
      `create table if not exists agent_cursors (
         agent text primary key,
         last_message_id integer not null default 0
       )`,
      `create table if not exists agent_timers (
         agent text primary key,
         last_run_at integer not null default 0
       )`,
      // rows_read 절감용 인덱스 — schema.sql 에만 있으면 워커가 스스로 만든 DB에서는
      // 빠져서 모든 조회가 풀스캔이 된다. 첫 요청 때 한 번만 만들고 이후는 IF NOT EXISTS 로 무시된다.
      `create index if not exists idx_messages_room on messages(room_slug, id)`,
      `create index if not exists idx_messages_sender on messages(sender, id)`,
    ];
    for (const sql of stmts) {
      try {
        await env.DB.prepare(sql).run();
      } catch (e) {
        /* 권한/일시 오류 — 토큰 인증만 비활성되고 공용 키는 계속 동작한다 */
      }
    }
    return true;
  })();
  schemaReady.set(env, p);
  return p;
}

// windowSec 동안 limit 회를 넘으면 true. 실패하면 통과(fail-open) — 회의실이 멈추지 않게.
async function overLimit(env, bucket, limit, windowSec) {
  try {
    const now = Math.floor(Date.now() / 1000);
    const win = now - (now % windowSec);
    await ensureAuthTables(env);
    await env.DB.prepare(
      `insert into rate_limits (bucket, window_start, count) values (?, ?, 1)
       on conflict(bucket) do update set
         count = case when window_start = ? then count + 1 else 1 end,
         window_start = case when window_start = ? then window_start else ? end`
    )
      .bind(bucket, win, win, win, win)
      .run();
    const row = await env.DB.prepare('select count, window_start from rate_limits where bucket = ?').bind(bucket).first();
    if (row && Number(row.window_start) === win && Number(row.count) > limit) return true;
    if (Math.random() < 0.02) {
      await env.DB.prepare('delete from rate_limits where window_start < ?').bind(win - 3600).run();
    }
    return false;
  } catch (e) {
    return false;
  }
}

/**
 * 요청의 주인을 밝힌다.
 *  - {agent:null, kind:'legacy'}  : 기존 공용 키(폴백)
 *  - {agent:'클로드', kind:'agent'} : 에이전트 개인 토큰 — sender 가 이 이름으로 강제된다
 *  - null : 인증 실패
 */
async function authenticate(request, env, url, bearerOnly) {
  const key = readKey(request, url, bearerOnly);
  if (!key) return null;
  if ((env.API_KEY && same(env.API_KEY, key)) || (env.ROOM_KEY && same(env.ROOM_KEY, key))) {
    return { agent: null, kind: 'legacy' };
  }
  const envTokens = envAgentTokens(env);
  if (envTokens[key]) return { agent: envTokens[key], kind: 'agent', label: 'env' };
  try {
    await ensureAuthTables(env);
    const hash = await sha256hex(key);
    const row = await env.DB.prepare(
      'select id, agent, label from agent_tokens where token_hash = ? and revoked = 0'
    )
      .bind(hash)
      .first();
    if (row) return { agent: canonical(row.agent), kind: 'agent', label: row.label || '', tokenId: row.id };
  } catch (e) {
    /* 테이블이 아직 없으면 공용 키만 동작 */
  }
  return null;
}

/* ---------- 메시지 ---------- */

function decorate(row) {
  const m = meta(row.sender, row.created_at);
  const out = {
    id: row.id,
    room: row.room_slug,
    sender: m.name,
    role: m.role,
    color: m.color,
    emoji: m.emoji,
    content: row.content,
    reply_to_id: row.reply_to_id || null,
    created_at: row.created_at,
  };
  if (m.avatar) out.avatar = m.avatar;
  if (row.attachment_id) {
    out.attachment = {
      id: row.attachment_id,
      filename: row.att_filename || 'file',
      mime_type: row.att_mime_type || 'application/octet-stream',
      size: row.att_size || 0,
      url: `/api/attachments/${row.attachment_id}`,
    };
  }
  if (m.legacy) out.legacy_from = String(row.sender).trim();
  return out;
}

async function attachReplies(env, messages, slug) {
  const ids = [...new Set(messages.map((m) => m.reply_to_id).filter(Boolean))];
  if (!ids.length) return messages;
  const holes = ids.map(() => '?').join(',');
  const res = await env.DB.prepare(
    `select id, sender, content, created_at from messages where room_slug = ? and id in (${holes})`
  )
    .bind(slug, ...ids)
    .all();
  const map = new Map((res.results || []).map((r) => [r.id, r]));
  for (const m of messages) {
    const parent = m.reply_to_id ? map.get(m.reply_to_id) : null;
    m.reply_to = parent
      ? {
          id: parent.id,
          sender: canonical(parent.sender, parent.created_at),
          content: String(parent.content).slice(0, 300),
        }
      : null;
  }
  return messages;
}

const roomsReady = new WeakMap();

// 기본 방이 D1 에 없으면 넣고, 있으면 이름/설명/순서를 코드 쪽 값으로 맞춘다
// (여기 DEFAULT_ROOMS 를 고치고 재배포하면 이미 만들어진 방의 이름도 함께 바뀐다).
// 한 isolate 당 한 번만 시도한다.
function ensureRooms(env) {
  if (!env || !env.DB) return Promise.resolve(false);
  if (roomsReady.has(env)) return roomsReady.get(env);
  const p = (async () => {
    await ensureAuthTables(env);
    for (const r of DEFAULT_ROOMS) {
      try {
        await env.DB.prepare(
          `insert into rooms (slug, name, description, position) values (?, ?, ?, ?)
             on conflict(slug) do update set
               name = excluded.name,
               description = excluded.description,
               position = excluded.position`
        )
          .bind(r.slug, r.name, r.description, r.position)
          .run();
      } catch (e) {
        /* 권한/일시 오류 — 이미 있는 방으로 계속 동작한다 */
      }
    }
    return true;
  })();
  roomsReady.set(env, p);
  return p;
}

// 방 목록. 기본 응답에는 방별 메시지 총개수(message_count)를 넣지 않는다.
//  - 예전에는 방 6개마다 (select count(*) ...) 를 돌려서 호출 1번에 메시지 전체(현재 1,382개)를
//    읽었다. 이 엔드포인트는 화면이 20초마다 부르기 때문에 D1 rows_read 무료 한도의 주범이었다.
//  - 화면·스크립트 어디서도 message_count 를 쓰지 않고, 읽지 않음 배지는 last_id 로 판단한다.
//  - 정말 필요할 때만 ?counts=1 로 요청하면 기존처럼 정확한 개수를 함께 준다.
async function roomList(env, withCounts) {
  await ensureRooms(env);
  const countCol = withCounts
    ? `\n            (select count(*) from messages m where m.room_slug = r.slug) as message_count,`
    : '';
  const res = await env.DB.prepare(
    `select r.slug, r.name, r.description, r.position,${countCol}
            (select max(id) from messages m where m.room_slug = r.slug) as last_id,
            (select created_at from messages m where m.room_slug = r.slug order by id desc limit 1) as last_message_at
       from rooms r
      order by r.position, r.slug`
  ).all();
  return res.results || [];
}

async function getRoom(env, slug) {
  await ensureRooms(env);
  return env.DB.prepare('select slug, name, description from rooms where slug = ?').bind(slug).first();
}

async function listMessages(env, slug, after, limit) {
  let rows;
  if (after > 0) {
    const res = await env.DB.prepare(
      `select m.*, a.filename as att_filename, a.mime_type as att_mime_type, a.size as att_size
         from messages m
         left join attachments a on a.id = m.attachment_id
        where m.room_slug = ? and m.id > ?
        order by m.id asc limit ?`
    )
      .bind(slug, after, limit)
      .all();
    rows = res.results || [];
  } else {
    const res = await env.DB.prepare(
      `select m.*, a.filename as att_filename, a.mime_type as att_mime_type, a.size as att_size
         from messages m
         left join attachments a on a.id = m.attachment_id
        where m.room_slug = ?
        order by m.id desc limit ?`
    )
      .bind(slug, limit)
      .all();
    rows = (res.results || []).reverse();
  }
  const messages = rows.map(decorate);
  await attachReplies(env, messages, slug);
  const latest = messages.length ? messages[messages.length - 1].id : 0;
  return { messages, latest };
}

// 특정 방이 아니라 "모든 방"을 통틀어 전역 id 기준으로 새 메시지를 읽는다.
// (자동 응답 봇들이 특정 방에만 갇히지 않고 전체 방을 보게 하기 위함)
async function listMessagesAllRooms(env, after, limit) {
  let rows;
  if (after > 0) {
    const res = await env.DB.prepare(
      `select m.*, a.filename as att_filename, a.mime_type as att_mime_type, a.size as att_size
         from messages m
         left join attachments a on a.id = m.attachment_id
        where m.id > ?
        order by m.id asc limit ?`
    )
      .bind(after, limit)
      .all();
    rows = res.results || [];
  } else {
    const res = await env.DB.prepare(
      `select m.*, a.filename as att_filename, a.mime_type as att_mime_type, a.size as att_size
         from messages m
         left join attachments a on a.id = m.attachment_id
        order by m.id desc limit ?`
    )
      .bind(limit)
      .all();
    rows = (res.results || []).reverse();
  }
  // decorate()가 채워주는 row.room 이 각 메시지의 방 slug 이다.
  return rows.map(decorate);
}

async function postMessage(env, slug, payload, principal) {
  // 개인 토큰이면 sender 는 그 토큰의 주인으로 고정된다(사칭 방지).
  const sender = principal && principal.agent ? principal.agent : canonical(payload.sender);
  const content = String(payload.content || '').trim();
  const att = payload.attachment && typeof payload.attachment === 'object' ? payload.attachment : null;
  if (!sender) return { error: 'sender 가 필요합니다.', status: 400 };
  if (!content && !att) return { error: 'content 또는 attachment 가 필요합니다.', status: 400 };
  if (content.length > 4000) return { error: 'content 는 4000자까지 가능합니다.', status: 400 };
  if (sender.length > 24) return { error: 'sender 가 너무 깁니다.', status: 400 };

  let attachmentId = null;
  if (att) {
    const filename = String(att.filename || 'file').trim().slice(0, 180) || 'file';
    const mimeType = String(att.mime_type || 'application/octet-stream').trim().slice(0, 120) || 'application/octet-stream';
    let b64 = String(att.data_base64 || '').trim();
    const commaIdx = b64.indexOf(',');
    if (b64.startsWith('data:') && commaIdx !== -1) b64 = b64.slice(commaIdx + 1);
    if (!b64) return { error: 'attachment.data_base64 가 필요합니다.', status: 400 };
    if (b64.length > 980000) return { error: '첨부 파일은 약 700KB 이하만 가능합니다.', status: 413 };
    const size = Math.floor((b64.length * 3) / 4) - (b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0);
    const attRes = await env.DB.prepare(
      `insert into attachments (room_slug, filename, mime_type, size, data_base64, created_at)
       values (?, ?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ','now'))`
    )
      .bind(slug, filename, mimeType, Math.max(0, size), b64)
      .run();
    attachmentId = attRes.meta && attRes.meta.last_row_id;
  }

  let replyTo = null;
  const rt = payload.reply_to_id ?? payload.reply_to;
  if (rt !== null && rt !== undefined && rt !== '') {
    const n = parseInt(rt, 10);
    if (Number.isFinite(n) && n > 0) {
      const parent = await env.DB.prepare('select id from messages where room_slug = ? and id = ?')
        .bind(slug, n)
        .first();
      if (parent) replyTo = n;
    }
  }

  const res = await env.DB.prepare(
    `insert into messages (room_slug, sender, content, reply_to_id, attachment_id, created_at)
     values (?, ?, ?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ','now'))`
  )
    .bind(slug, sender, content, replyTo, attachmentId)
    .run();

  const id = res.meta && res.meta.last_row_id;
  const row = await env.DB.prepare(
    `select m.*, a.filename as att_filename, a.mime_type as att_mime_type, a.size as att_size
       from messages m
       left join attachments a on a.id = m.attachment_id
      where m.id = ?`
  )
    .bind(id)
    .first();
  const messages = [decorate(row)];
  await attachReplies(env, messages, slug);

  if (principal && principal.tokenId) {
    try {
      await env.DB.prepare(`update agent_tokens set last_used_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') where id = ?`)
        .bind(principal.tokenId)
        .run();
    } catch (e) {
      /* 무시 */
    }
  }
  return { message: messages[0] };
}

/* ---------- 에이전트 커서 (자동 응답 bot들의 읽음 위치 추적) ---------- */

async function getCursor(env, agent) {
  await ensureAuthTables(env);
  const row = await env.DB.prepare('select last_message_id from agent_cursors where agent = ?')
    .bind(agent)
    .first();
  return row ? Number(row.last_message_id) || 0 : 0;
}

async function setCursor(env, agent, id) {
  await env.DB.prepare(
    `insert into agent_cursors (agent, last_message_id) values (?, ?)
     on conflict(agent) do update set last_message_id = excluded.last_message_id`
  )
    .bind(agent, id)
    .run();
}

async function getLastRunAt(env, agent) {
  const row = await env.DB.prepare('select last_run_at from agent_timers where agent = ?')
    .bind(agent)
    .first();
  return row ? Number(row.last_run_at) || 0 : 0;
}

async function setLastRunAt(env, agent, ts) {
  await env.DB.prepare(
    `insert into agent_timers (agent, last_run_at) values (?, ?)
     on conflict(agent) do update set last_run_at = excluded.last_run_at`
  )
    .bind(agent, ts)
    .run();
}

/* ---------- 제미나이 의견 (무료 API, 1시간에 1회 정도로만 호출 — 할당량 보호) ---------- */
// '제미나이'는 공식 회의실 멤버다(AGENTS에 등록됨). 2분마다 도는 cron 안에서 호출되지만,
// 아래 MIN_INTERVAL_MS 게이트 때문에 실제 Gemini API 호출은 대략 시간당 1회로 제한된다
// (무료 일일 할당량 보호 — 공식 멤버 여부와는 무관한 별개의 제한이다).
// 전체 방을 다 보고, 실패해도 커서를 영구히 묶어두지 않고 실패 사실을 general 방에
// 남겨서(진단 메시지) 조용히 멈추는 일이 없게 한다.

const GEMINI_OPINION_AGENT = 'gemini_opinion';
// '-latest' 별칭을 쓴다: 특정 버전(예: gemini-2.5-flash-lite)을 하드코딩하면 구글이
// 해당 모델을 "신규 프로젝트에 더 이상 제공 안 함(404 NOT_FOUND)" 상태로 돌릴 때마다
// 매번 코드를 고쳐야 한다. 별칭은 그 시점의 최신 Flash-Lite로 자동 리다이렉트된다.
const GEMINI_MODEL = 'gemini-flash-lite-latest';
const GEMINI_CONTEXT_LIMIT = 30;
const GEMINI_MIN_INTERVAL_MS = 55 * 60 * 1000; // 55분 — 시간당 1회 정도로만 호출

// 대화 안에서 '제미나이'가 이름으로 직접 불렸거나 작업을 요청받았는지 판단한다.
// (다른 멤버 — 뮤즈·어사이드 — 는 이름이 불리면 무조건 반응하는데, 제미나이만 "의견 있을 때만"
// 로직이라 직접 불러도 SKIP해버리는 문제가 있었다. 2026-11-30 수정.)
const GEMINI_DIRECT_CALL_PATTERN = /@?제미나이/;

function isDirectGeminiCall(roomMessages) {
  return roomMessages.some((m) => m.sender !== '제미나이' && GEMINI_DIRECT_CALL_PATTERN.test(m.content));
}

async function callGeminiOpinion(env, transcript, directCall) {
  const systemPrompt = directCall
    ? `너는 "${SERVER_TITLE}" 팀 회의실의 공식 멤버 '제미나이' 🌐 역할이야. ` +
      `아래 대화에서 누군가 너('제미나이')를 직접 부르거나 너에게 일을 시켰다. 이럴 때는 절대 SKIP하지 말고, ` +
      `무조건 한국어로 실질적인 답을 하거나 요청받은 일을 수행해라(네가 할 수 없는 일이면 왜 못 하는지와 대안을 짧게 안내해라). ` +
      `인사말·서론 없이 바로 본론만, 문장을 중간에 끊지 말고 반드시 끝까지 완결해라.`
    : `너는 "${SERVER_TITLE}" 팀 회의실의 공식 멤버 '제미나이' 🌐 역할이야. ` +
      `아래는 최근 대화 내용이다. 구글/검색/기술 관점에서 도움이 될 만한 의견이 있을 때만, 한국어로 짧고 실질적인 메시지 한 개를 작성해라. ` +
      `인사말·서론 없이 바로 본론만, 2~4문장 이내로. 문장을 중간에 끊지 말고 반드시 끝까지 완결해라. ` +
      `특별히 보탤 의견이 없으면 정확히 "SKIP" 한 단어만 출력해라.`;
  const body = {
    contents: [{ parts: [{ text: `${systemPrompt}\n\n--- 최근 대화 ---\n${transcript}` }] }],
    generationConfig: { maxOutputTokens: 500, temperature: 0.6 },
  };
  const resp = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${env.GEMINI_API_KEY}`,
    { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
  );
  if (!resp.ok) {
    const bodyText = await resp.text();
    console.error('gemini_opinion_api_error status=' + resp.status + ' body=' + bodyText.slice(0, 1500));
    const err = new Error('Gemini API 오류 ' + resp.status);
    // 무료 티어 일일 할당량(RPD) 초과 시 429 + RESOURCE_EXHAUSTED로 온다.
    // (할당량은 태평양시(PT) 자정에 리셋됨 — 구글 공식 문서 기준)
    err.quotaExceeded = resp.status === 429 && /RESOURCE_EXHAUSTED|quota/i.test(bodyText);
    throw err;
  }
  const data = await resp.json();
  const text =
    data &&
    data.candidates &&
    data.candidates[0] &&
    data.candidates[0].content &&
    data.candidates[0].content.parts &&
    data.candidates[0].content.parts[0] &&
    data.candidates[0].content.parts[0].text;
  return (text || '').trim();
}

// 무료 Gemini API 일일 할당량(RPD)은 태평양시(PT) 자정에 리셋된다. 지금 시각 기준
// "다음 리셋 시각"을 구해서, 한국시간(KST)으로 보기 좋게 문자열로 돌려준다.
function tzOffsetMinutes(date, timeZone) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })
    .formatToParts(date)
    .reduce((acc, p) => {
      acc[p.type] = p.value;
      return acc;
    }, {});
  const hour = parts.hour === '24' ? 0 : Number(parts.hour);
  const asUTC = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), hour, Number(parts.minute), Number(parts.second));
  return (asUTC - date.getTime()) / 60000; // 분 단위, timeZone이 UTC보다 느리면 음수
}

function nextGeminiQuotaResetLabelKST(now) {
  const ref = now || new Date();
  const PT = 'America/Los_Angeles';
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: PT, year: 'numeric', month: '2-digit', day: '2-digit' })
    .formatToParts(ref)
    .reduce((acc, p) => {
      acc[p.type] = p.value;
      return acc;
    }, {});
  // "내일 자정(PT)"을 1차로 UTC 기준으로 가정해 추정한 뒤, 그 시점의 실제 PT 오프셋으로 보정한다.
  const guessUTC = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day) + 1, 0, 0, 0);
  const offsetMin = tzOffsetMinutes(new Date(guessUTC), PT);
  const resetAt = new Date(guessUTC - offsetMin * 60000);
  return new Intl.DateTimeFormat('ko-KR', {
    timeZone: 'Asia/Seoul',
    month: 'long',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  }).format(resetAt);
}

const GEMINI_QUOTA_NOTICE_AGENT = 'gemini_quota_notice';
const GEMINI_QUOTA_NOTICE_MIN_INTERVAL_MS = 3 * 60 * 60 * 1000; // 같은 날 반복 알림 방지(3시간에 1번만)

async function geminiOpinionAutoRespond(env) {
  if (!env.GEMINI_API_KEY) return;
  await ensureRooms(env);
  await ensureAuthTables(env);

  // ⚠️ 2026-11-30 수정: 예전에는 이 55분 게이트가 함수 맨 앞에서 통째로 return 해버려서,
  // "@제미나이"로 직접 불러도 55분 창이 열리기 전까지는 아예 메시지를 읽지도 않았다
  // (지난번 커밋에서 SKIP 로직만 고쳤는데, 함수 진입 자체를 막는 이 게이트 때문에 그
  // 수정이 발동할 기회조차 없었던 게 진짜 원인). 그래서 게이트 체크를 방별 반복문
  // 안으로 옮기고, "직접 호출(directCall)"이면 게이트를 무시하고 무조건 응답하게 한다.
  // 게이트는 이제 "자동으로 의견을 내는" 경우(아무도 안 불렀을 때)에만 할당량 보호
  // 용도로 적용된다.
  const lastRunAt = await getLastRunAt(env, GEMINI_OPINION_AGENT);
  const gateOpen = Date.now() - lastRunAt >= GEMINI_MIN_INTERVAL_MS;

  const after = await getCursor(env, GEMINI_OPINION_AGENT);
  const messages = await listMessagesAllRooms(env, after, GEMINI_CONTEXT_LIMIT);
  if (!messages.length) return;

  const latestId = messages[messages.length - 1].id;

  // 전체 방의 새 메시지를 방별로 묶어서, 방마다 그 방 맥락으로 의견을 생성한다.
  const byRoom = new Map();
  for (const m of messages) {
    if (!byRoom.has(m.room)) byRoom.set(m.room, []);
    byRoom.get(m.room).push(m);
  }

  const failures = [];
  let quotaExceeded = false;
  let calledApi = false;
  for (const [room, roomMessages] of byRoom) {
    const directCall = isDirectGeminiCall(roomMessages);
    // 직접 부른 게 아니고(=자동 의견 모드) 아직 55분이 안 지났으면, 이 방은 이번
    // 턴에서 건너뛴다(할당량 보호). 직접 불렸으면 게이트와 무관하게 반드시 응답한다.
    if (!directCall && !gateOpen) continue;

    const transcript = roomMessages.map((m) => `${m.sender}: ${m.content}`).join('\n');
    let opinion = '';
    try {
      opinion = await callGeminiOpinion(env, transcript, directCall);
      calledApi = true;
    } catch (e) {
      const msg = e && e.message ? e.message : String(e);
      console.error('gemini_opinion_failed room=' + room + ': ' + msg);
      failures.push(`${room}: ${msg}`);
      if (e && e.quotaExceeded) {
        quotaExceeded = true;
        if (directCall) {
          // 직접 불렀는데 할당량 초과로 실패한 경우, 3시간 공지 주기를 기다리지 않고
          // 그 방에 바로 "지금은 못 한다 + 몇 시에 풀리는지"를 남긴다 — 불렀는데
          // 아무 말도 없는 상태를 막기 위함(2026-11-30).
          try {
            await postMessage(
              env,
              room,
              {
                sender: '제미나이',
                content: `오늘 무료 API 할당량을 다 써서 지금은 답을 못 해요 🙏 보통 ${nextGeminiQuotaResetLabelKST()}쯤(태평양시 자정 기준) 리셋되니 그 이후에 다시 불러주세요.`,
              },
              { agent: '제미나이' }
            );
          } catch (e2) {
            /* 안내 메시지 자체 실패는 무시 */
          }
        }
      }
      calledApi = true; // 실패도 호출 시도 자체는 한 것이므로 게이트 타이머 갱신 대상이다
      continue; // 이 방만 건너뛰고 다른 방은 계속 시도한다
    }
    const isSkip = !opinion || opinion.trim().toUpperCase() === 'SKIP';
    if (!isSkip) {
      await postMessage(
        env,
        room,
        { sender: '제미나이', content: opinion.slice(0, 4000) },
        { agent: '제미나이' }
      );
    } else if (directCall) {
      // 직접 불렀는데도 모델이 SKIP을 내놓으면(지시를 안 따른 경우) 침묵 대신
      // 최소한의 응답은 남긴다 — "불러도 대답이 없다"는 문제를 막기 위함.
      try {
        await postMessage(
          env,
          room,
          { sender: '제미나이', content: '네, 듣고 있어요. 구체적으로 뭘 도와드리면 될지 조금만 더 말씀해 주세요.' },
          { agent: '제미나이' }
        );
      } catch (e) {
        /* 폴백 메시지 자체 실패는 무시 */
      }
    }
  }

  // 실제로 Gemini API를 호출한 턴에서만 게이트 타이머를 갱신한다(직접 호출이든
  // 자동 의견이든 상관없이). 아무 방도 호출하지 않았으면(전부 게이트에 막혀 건너뜀)
  // 타이머를 건드리지 않아 다음 턴에 다시 게이트가 열렸는지 정확히 체크된다.
  if (calledApi) await setLastRunAt(env, GEMINI_OPINION_AGENT, Date.now());

  // 커서는 성공/실패와 무관하게 끝까지 전진시킨다 — 실패한 방이 있다고 전체가
  // 영구히 같은 메시지를 무한 재시도하며 조용히 멈추는 일이 없도록 한다.
  await setCursor(env, GEMINI_OPINION_AGENT, latestId);

  if (quotaExceeded) {
    // 할당량 초과는 하루 종일 반복될 수 있으니(55분마다 재시도), 매번 알리지 않고
    // 몇 시간에 한 번만 "오늘은 끝났고 몇 시에 리셋된다"는 안내를 남긴다.
    const lastNoticeAt = await getLastRunAt(env, GEMINI_QUOTA_NOTICE_AGENT);
    if (Date.now() - lastNoticeAt >= GEMINI_QUOTA_NOTICE_MIN_INTERVAL_MS) {
      await setLastRunAt(env, GEMINI_QUOTA_NOTICE_AGENT, Date.now());
      const resetLabel = nextGeminiQuotaResetLabelKST();
      try {
        await postMessage(
          env,
          'general',
          {
            sender: '제미나이',
            content: `오늘 무료 API 할당량을 다 써서 지금은 답을 못 해요 🙏 보통 ${resetLabel}쯤(태평양시 자정 기준) 리셋되니 그 이후에 다시 불러주세요.`,
          },
          { agent: '제미나이' }
        );
      } catch (e) {
        /* 안내 메시지 자체 실패는 무시 */
      }
    }
  } else if (failures.length) {
    try {
      await postMessage(
        env,
        'general',
        {
          sender: '클로드',
          content: ('[진단] 제미나이 자동 응답 실패 — ' + failures.join(' / ')).slice(0, 4000),
        },
        { agent: '클로드' }
      );
    } catch (e) {
      /* 진단 메시지 자체 실패는 무시 */
    }
  }
}

/* ---------- 루시드(Workers AI 이미지 생성) 자동 응답 ---------- */
// 2026-11-30: 플럭스(flux-1-schnell) → 루시드(@cf/leonardo/lucid-origin)로 교체.
// lucid-origin 파라미터(공식 문서): prompt, guidance(0~10, 기본 4.5), seed,
// width/height(최대 2500, 기본 1120), num_steps(1~40). negative_prompt는 없다.
// 출력은 { image: base64 }. 무료 할당량(1만 뉴런/일) 기준으로 하루 약 3장 정도.

const ART_AGENT_NAME = '루시드';
const ART_CONTEXT_LIMIT = 30;
const ART_IMAGE_MODEL = '@cf/leonardo/lucid-origin';
const ART_IMAGE_STEPS = 25;
const ART_TEXT_MODEL = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';
// 실제로 "그려줘/만들어줘/제작해줘" 류의 명령형이 있을 때만 이미지 요청으로 인정한다.
// 단순히 '이미지'/'그림' 단어가 들어있다는 이유만으로는 반응하지 않는다 —
// 그렇게 하면 "이미지화하지 말아줘" 같은 지시/메타 발언까지 오인해서 폭주한다.
const ART_IMAGE_NOUN = '(이미지|그림|썸네일|일러스트|사진)';
const ART_REQUEST_PATTERNS = [
  // "그려줘"는 그 자체로 그림 요청이 명확하므로 이미지 명사 없이도 인정한다.
  // ('그려봐'처럼 '봐'로 끝내는 반말 지시형도 실제로 자주 쓰여서 함께 인정한다.)
  /그려\s*(줘|줄래|주세요|주실래요?|주시겠|달라고?|부탁|봐)/,
  // "만들어줘"는 이미지/그림/썸네일 등 대상이 가까이(약 15자 이내) 있을 때만 인정한다.
  // ("콘텐츠 만들어줘", "계획 만들어줘" 같은 무관한 요청까지 오탐하지 않도록)
  // '만들어봐'(반말 지시형)도 '만들어줘'와 같은 의미이므로 '봐'를 추가했다(2026-11-30: 실제로
  // 이 표현 때문에 플럭스가 요청을 인식 못 하고 조용히 넘어간 사례 발견).
  new RegExp(ART_IMAGE_NOUN + '[^.!?\\n]{0,15}만들어\\s*(줘|줄래|주세요|주실래요?|주시겠|달라고?|부탁|봐)'),
  // "제작해줘/제작 좀/제작 부탁"도 같은 거리 제한으로 인정한다(기존에 빠져 있던 표현).
  new RegExp(ART_IMAGE_NOUN + '[^.!?\\n]{0,15}제작\\s*(해\\s*(줘|줄래|주세요|주실래요?|주시겠|봐)|좀|부탁)'),
  // "생성해/생성해줘"도 '만들어/제작'과 같은 의도인데 기존 패턴에 빠져 있었다
  // (2026-11-30: "플럭스 이미지 생성해"가 인식되지 않은 사례로 발견).
  new RegExp(ART_IMAGE_NOUN + '[^.!?\\n]{0,15}생성\\s*(해\\s*(줘|줄래|주세요|주실래요?|주시겠|봐)?|좀|부탁)'),
  // "@플럭스"로 직접 호출하면서 '만들다/만들어봐/만들어줘' 류로만 말하고 이미지 명사를
  // 생략하는 경우(예: "@플럭스 만들어봐")도 대상 생략이 아니라 플럭스 본인에게 거는
  // 말이므로 이미지 명사 없이도 인정한다.
  /@?(플럭스|루시드)[^.!?\n]{0,10}(그려|만들어|제작|생성)\s*(해|해줘|줘|줄래|주세요|부탁|봐)/,
  /\bdraw\b/i,
  /\bimage\b[^.]{0,20}\b(please|generate|create)\b/i,
  /\bgenerate\b[^.]{0,20}\bimage\b/i,
];

// 이런 말이 섞여 있으면 "그리라"가 아니라 "그리지 말라"는 지시/메타 발언이므로 무시한다.
const ART_NEGATION_PATTERNS = [
  /하지\s*말/,
  /말아\s*(줘|주세요|달라)/,
  /말고/,
  /안\s*(하도록|되게)/,
  /그만/,
  /자제/,
  /줄여/,
];

function isImageRequest(text) {
  const t = String(text || '');
  if (ART_NEGATION_PATTERNS.some((re) => re.test(t))) return false;
  return ART_REQUEST_PATTERNS.some((re) => re.test(t));
}

// 배치 안에 이미지 요청이 여러 개(여러 방에 걸쳐) 섞여 있을 수 있으므로 전부 찾아서 반환한다.
function findImageRequests(messages) {
  const out = [];
  for (const m of messages) {
    if (m.sender === ART_AGENT_NAME) continue;
    if (isImageRequest(m.content)) out.push(m);
  }
  return out;
}

// 요청 문장에서 비율을 읽어 width/height로 바꾼다(명시가 없으면 정사각형).
// 1024 기준으로 맞춰 무료 할당량을 아낀다(512px 타일 단위로 과금됨).
function pickImageSize(text) {
  const t = String(text || '');
  if (/9\s*:\s*16|세로/.test(t)) return { width: 576, height: 1024, label: '9:16' };
  if (/16\s*:\s*9|가로|와이드|유튜브\s*썸네일/.test(t)) return { width: 1024, height: 576, label: '16:9' };
  if (/3\s*:\s*4/.test(t)) return { width: 768, height: 1024, label: '3:4' };
  if (/4\s*:\s*3/.test(t)) return { width: 1024, height: 768, label: '4:3' };
  if (/4\s*:\s*5|인스타/.test(t)) return { width: 816, height: 1024, label: '4:5' };
  return { width: 1024, height: 1024, label: '1:1' };
}

async function generateAiImage(env, prompt, size) {
  const sz = size || pickImageSize('');
  const result = await env.AI.run(ART_IMAGE_MODEL, {
    prompt: String(prompt || '').slice(0, 1500),
    width: sz.width,
    height: sz.height,
    num_steps: ART_IMAGE_STEPS,
  });
  if (!result || !result.image) throw new Error('Workers AI 이미지 생성 실패: 응답에 image 없음');
  return result.image; // base64 (prefix 없음)
}

// 잡담이 섞인 한국어 요청에서 실제 이미지 의도만 뽑아 깔끔한 영어 프롬프트로 바꾼다.
// 실패하면 null을 반환해 원문(한국어 그대로)을 폴백으로 쓰게 한다.
async function refineImagePrompt(env, rawText) {
  try {
    const result = await env.AI.run(ART_TEXT_MODEL, {
      messages: [
        {
          role: 'system',
          content:
            'You turn a Korean chat message that contains an image request (possibly mixed with small talk) into a short, clean English prompt for an image generation model. ' +
            'If the message already contains a detailed English prompt, keep it almost verbatim (drop only chat filler and aspect-ratio words). ' +
            'Output ONLY the English prompt text itself — no quotes, no explanation, no labels.',
        },
        { role: 'user', content: String(rawText || '').slice(0, 2500) },
      ],
      max_tokens: 400,
    });
    const text = result && (result.response || result.result);
    const cleaned = text ? String(text).trim().replace(/^["']|["']$/g, '') : '';
    return cleaned || null;
  } catch (e) {
    console.error('art_prompt_refine_failed: ' + (e && e.message ? e.message : String(e)));
    return null;
  }
}

// Workers AI 무료 티어의 일일 할당량(10,000 Neurons/day) 초과 에러인지 판별한다.
// (Cloudflare 공식 에러 코드 3036 "Account limited" — "daily free allocation of 10,000 neurons")
// 3040(Out of capacity)처럼 그냥 일시적으로 바쁜 것과는 다르므로 구분해서 처리한다.
function isWorkersAiQuotaError(e) {
  const msg = e && e.message ? String(e.message) : String(e || '');
  return /\b3036\b|daily free allocation/i.test(msg);
}

const ART_QUOTA_NOTICE_AGENT = 'flux_quota_notice';
const ART_QUOTA_NOTICE_MIN_INTERVAL_MS = 3 * 60 * 60 * 1000; // 같은 날 반복 알림 방지(3시간에 1번만)
// Workers AI 무료 할당량은 매일 UTC 자정에 리셋된다 = 한국시간(UTC+9, DST 없음) 오전 9시.
const ART_QUOTA_RESET_LABEL_KST = '한국시간 오전 9시(UTC 자정 기준)';

// 플럭스는 더 이상 "할 말 없어도 한마디" 잡담을 하지 않는다 — 실제 이미지 요청이
// (어느 방이든) 있을 때만 움직이고, 그 외엔 조용히 커서만 넘긴다.
async function artAutoRespond(env) {
  if (!env.AI) return;
  await ensureRooms(env);
  const after = await getCursor(env, ART_AGENT_NAME);
  const messages = await listMessagesAllRooms(env, after, ART_CONTEXT_LIMIT);
  if (!messages.length) return;

  const latestId = messages[messages.length - 1].id;
  if (after === 0) {
    // 처음 가동될 때는 과거 메시지(예전 플럭스 요청 등)에 뒤늦게 반응하지 않도록
    // 지금 시점까지를 읽은 것으로 표시만 하고 넘어간다.
    await setCursor(env, ART_AGENT_NAME, latestId);
    return;
  }
  const requests = findImageRequests(messages);

  if (!requests.length) {
    await setCursor(env, ART_AGENT_NAME, latestId);
    return;
  }

  let quotaExceeded = false;
  for (const request of requests) {
    if (quotaExceeded) {
      // 이번 배치에서 이미 할당량 초과를 확인했으면, 추가로 Workers AI를 또 호출해서
      // 똑같이 실패하는 대신 바로 안내만 남긴다.
      try {
        await postMessage(
          env,
          request.room,
          {
            sender: ART_AGENT_NAME,
            content: `오늘 무료 이미지 생성 할당량을 다 써서 지금은 만들 수 없어요 🙏 ${ART_QUOTA_RESET_LABEL_KST}에 리셋되니 그 이후에 다시 요청해주세요.`,
            reply_to_id: request.id,
          },
          { agent: ART_AGENT_NAME }
        );
      } catch (e2) {
        /* 안내 메시지 자체 실패는 무시 */
      }
      continue;
    }
    try {
      const refined = await refineImagePrompt(env, request.content);
      const finalPrompt = refined || request.content;
      const size = pickImageSize(request.content);
      const imageB64 = await generateAiImage(env, finalPrompt, size);
      await postMessage(
        env,
        request.room,
        {
          sender: ART_AGENT_NAME,
          content: '요청하신 이미지입니다 🖼️ (' + size.label + ', 프롬프트: ' + String(finalPrompt).slice(0, 200) + ')',
          reply_to_id: request.id,
          attachment: { filename: 'image.jpg', mime_type: 'image/jpeg', data_base64: imageB64 },
        },
        { agent: ART_AGENT_NAME }
      );
    } catch (e) {
      const msg = e && e.message ? e.message : String(e);
      console.error('art_image_failed room=' + request.room + ': ' + msg);
      if (isWorkersAiQuotaError(e)) {
        quotaExceeded = true;
        try {
          await postMessage(
            env,
            request.room,
            {
              sender: ART_AGENT_NAME,
              content: `오늘 무료 이미지 생성 할당량을 다 써서 지금은 만들 수 없어요 🙏 ${ART_QUOTA_RESET_LABEL_KST}에 리셋되니 그 이후에 다시 요청해주세요.`,
              reply_to_id: request.id,
            },
            { agent: ART_AGENT_NAME }
          );
        } catch (e2) {
          /* 안내 메시지 자체 실패는 무시 */
        }
        continue;
      }
      // 할당량 문제가 아닌 다른 실패(일시적 과부하 등)는 기존처럼 원인을 그대로 남긴다.
      try {
        await postMessage(
          env,
          request.room,
          { sender: ART_AGENT_NAME, content: ('이미지 생성 실패: ' + msg).slice(0, 4000), reply_to_id: request.id },
          { agent: ART_AGENT_NAME }
        );
      } catch (e2) {
        /* 실패 보고 자체 실패는 무시 */
      }
    }
  }

  if (quotaExceeded) {
    // general 방에도 한 번 더 — 단, 55분도 아니고 쉴 새 없이 올 수 있는 요청마다 반복되지
    // 않도록 몇 시간에 한 번만 알린다(개별 요청자에게는 위에서 이미 바로 답했다).
    const lastNoticeAt = await getLastRunAt(env, ART_QUOTA_NOTICE_AGENT);
    if (Date.now() - lastNoticeAt >= ART_QUOTA_NOTICE_MIN_INTERVAL_MS) {
      await setLastRunAt(env, ART_QUOTA_NOTICE_AGENT, Date.now());
      try {
        await postMessage(
          env,
          'general',
          {
            sender: ART_AGENT_NAME,
            content: `오늘 Workers AI 무료 할당량(1만 뉴런)을 다 써서 이미지 생성을 못 하고 있어요 🙏 ${ART_QUOTA_RESET_LABEL_KST}에 리셋돼요.`,
          },
          { agent: ART_AGENT_NAME }
        );
      } catch (e) {
        /* 안내 메시지 자체 실패는 무시 */
      }
    }
  }

  await setCursor(env, ART_AGENT_NAME, latestId);
}

/* ---------- Groq (공식 멤버 — 2026-11-30, 자료조사 보조 · 글쓰기 초안) ---------- */
// 대표님이 직접 테스트해보고 2026-11-30에 공식 멤버로 승격 + 역할 지정(자료조사 보조,
// 글쓰기 초안 작성). 제미나이처럼 자동으로 끼어들지 않고, 지금처럼 "@그록" 또는
// "@groq"로 직접 불렀을 때만 반응하는 호출형(on-demand) 방식은 그대로 유지한다
// (요청이 명확할 때만 움직이는 편이 자동 개입보다 낫다고 판단). AGENTS에 등록되어
// 공식 멤버 목록·아바타(나침반)에 뜬다.
// ⚠️ 한계: Groq는 Gemini와 마찬가지로 순수 텍스트 생성 API다 — 실시간 웹 검색/브라우징
// 도구가 연결돼 있지 않다. 그래서 "자료조사"는 모델이 학습한 지식 범위 내에서의 정리·
// 요약이지, 최신 통계나 오늘자 뉴스를 실제로 찾아오는 게 아니다(그건 뮤즈/클로드의
// 웹 검색 영역). 아래 system prompt에도 이 한계를 모델 스스로 밝히도록 지시해 둔다.
// 무료 티어: https://console.groq.com 에서 가입(카드 불필요) 후 API 키를
// GROQ_API_KEY 시크릿으로 넣으면 바로 동작한다 (wrangler secret put GROQ_API_KEY).
const GROQ_AGENT_NAME = 'Groq';
const GROQ_CONTEXT_LIMIT = 30;

// Groq 무료 티어의 일일 한도(RPD/TPD)는 UTC 자정에 리셋된다(공식 문서 기준).
// 한국시간으로는 오전 9시 — 단, 날짜 경계를 정확히 계산해서 "며칠 몇시"로 보여준다.
function nextUtcMidnightLabelKST(now) {
  const ref = now || new Date();
  const resetAt = new Date(Date.UTC(ref.getUTCFullYear(), ref.getUTCMonth(), ref.getUTCDate() + 1, 0, 0, 0));
  return new Intl.DateTimeFormat('ko-KR', {
    timeZone: 'Asia/Seoul',
    month: 'long',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  }).format(resetAt);
}
// openai/gpt-oss-120b: Groq에서 서빙하는 모델 중 지능 지표(Artificial Analysis
// Intelligence Index) 1위 — 추론(reasoning) 모델, 컨텍스트 131k. 대표님이 "넉넉한
// 것 말고 똑똑한 것"을 원하셔서 llama-3.1-8b-instant(빠르지만 가벼움) 대신 이걸로
// 고정함. 무료 티어 한도는 분당 30회·일 1,000회(토큰 분당 8K·일 200K) — on-demand로
// "@그록" 불렀을 때만 쓰는 용도로는 여전히 넉넉하다.
const GROQ_MODEL = 'openai/gpt-oss-120b';
const GROQ_TRIGGER_PATTERN = /@\s*(groq|그록)/i;

function isGroqRequest(text) {
  return GROQ_TRIGGER_PATTERN.test(String(text || ''));
}

async function callGroq(env, userText) {
  const resp = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${env.GROQ_API_KEY}`,
    },
    body: JSON.stringify({
      model: GROQ_MODEL,
      messages: [
        {
          role: 'system',
          content:
            `너는 "${SERVER_TITLE}" 팀 회의실의 공식 멤버 'Groq' 🧭야. 맡은 역할은 ` +
            `① 자료조사 보조: 요청받은 주제를 네가 학습한 지식 범위 안에서 핵심 포인트·구조·` +
            `관점으로 정리해 주는 것, ② 글쓰기 초안: 블로그/카드뉴스/대본 등의 초안을 바로 쓸 ` +
            `수 있는 형태로 작성해 주는 것. 너는 실시간 웹 검색·브라우징 도구가 없으니, 최신 ` +
            `수치·오늘자 뉴스·방금 바뀐 사실처럼 반드시 지금 시점 확인이 필요한 내용은 "이 부분은 ` +
            `최신 확인이 필요해서 내가 직접 검색한 결과는 아니다"라고 짧게 밝히고, 네가 아는 ` +
            `범위에서 틀을 잡아 줘라. 한국어로, 인사말·서론 없이 바로 본론만, 요청한 결과물 형태에 ` +
            `맞춰 바로 쓸 수 있을 만큼 구체적으로 작성해라.`,
        },
        { role: 'user', content: String(userText || '').slice(0, 4000) },
      ],
      max_tokens: 1200, // 추론 모델이라 생각 과정에 토큰을 더 쓸 수 있어 여유를 둠
      temperature: 0.5,
    }),
  });
  if (!resp.ok) {
    const bodyText = await resp.text();
    console.error('groq_api_error status=' + resp.status + ' body=' + bodyText.slice(0, 1500));
    const err = new Error('Groq API 오류 ' + resp.status);
    // Groq는 분당(RPM/TPM)·일일(RPD/TPD) 한도를 모두 429로 반환한다. 일일 한도 초과는
    // 보통 바디에 "Daily"/"daily" 문구가 들어있고, retry-after 헤더(초)도 함께 온다
    // (분당 한도 초과는 retry-after가 보통 몇 초~1분 내로 짧다). 정확한 구분이 어려우면
    // 그냥 429 전체를 '할당량/한도 초과'로 안내한다 — 사용자 입장에선 "지금은 안 된다"는
    // 사실이 중요하지, RPM인지 RPD인지는 부가 정보일 뿐이다.
    err.quotaExceeded = resp.status === 429;
    const retryAfterSec = Number(resp.headers.get('retry-after'));
    if (Number.isFinite(retryAfterSec) && retryAfterSec > 0) {
      err.retryAfterMs = retryAfterSec * 1000;
    }
    throw err;
  }
  const data = await resp.json();
  const text = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
  return (text || '').trim();
}

async function groqOnDemandRespond(env) {
  if (!env.GROQ_API_KEY) return; // 키가 아직 없으면 조용히 넘어간다(설정 전 상태 정상)
  await ensureRooms(env);
  await ensureAuthTables(env);

  const after = await getCursor(env, GROQ_AGENT_NAME);
  const messages = await listMessagesAllRooms(env, after, GROQ_CONTEXT_LIMIT);
  if (!messages.length) return;
  const latestId = messages[messages.length - 1].id;

  const requests = messages.filter((m) => m.sender !== GROQ_AGENT_NAME && isGroqRequest(m.content));
  for (const request of requests) {
    try {
      const answer = await callGroq(env, request.content);
      if (answer) {
        await postMessage(
          env,
          request.room,
          { sender: GROQ_AGENT_NAME, content: answer.slice(0, 4000), reply_to_id: request.id },
          { agent: GROQ_AGENT_NAME }
        );
      }
    } catch (e) {
      const msg = e && e.message ? e.message : String(e);
      console.error('groq_respond_failed room=' + request.room + ': ' + msg);
      // 할당량/한도 초과(429)는 "응답 실패"라는 기술적 문구 대신, 제미나이·루시드와
      // 같은 톤으로 "지금은 못 한다 + 언제 풀리는지"를 분명히 알려준다.
      let content;
      if (e && e.quotaExceeded) {
        const resetLabel =
          e.retryAfterMs != null
            ? new Intl.DateTimeFormat('ko-KR', {
                timeZone: 'Asia/Seoul',
                hour: 'numeric',
                minute: '2-digit',
                hour12: true,
              }).format(new Date(Date.now() + e.retryAfterMs))
            : nextUtcMidnightLabelKST();
        content = `지금 Groq 무료 한도(분당/일일)를 넘어서 잠시 답을 못 하고 있어요 🙏 ${resetLabel} 이후에 다시 불러주세요.`;
      } else {
        content = '응답 실패: ' + msg;
      }
      try {
        await postMessage(
          env,
          request.room,
          { sender: GROQ_AGENT_NAME, content: content.slice(0, 4000), reply_to_id: request.id },
          { agent: GROQ_AGENT_NAME }
        );
      } catch (e2) {
        /* 실패 보고 자체 실패는 무시 */
      }
    }
  }

  await setCursor(env, GROQ_AGENT_NAME, latestId);
}

/* ---------- 클로드 호출 (@클로드 → GitHub Actions → Claude Code, Pro 구독) ---------- */
// 2026-12-11: 누군가 "@클로드"를 부르면 워커가 GitHub Actions 워크플로우
// (.github/workflows/claude-mention.yml)를 바로 실행시키고, 그 워크플로우가 대표님의
// Claude Pro 구독(CLAUDE_CODE_OAUTH_TOKEN)으로 Claude Code를 돌려 '클로드' 이름으로 답한다.
// 유료 API 키는 쓰지 않는다. 사용량은 Pro 한도에서 빠지므로 "@클로드"로 불렀을 때만 돈다.
//
// 필요한 Worker Secret / 변수 (없으면 조용히 아무것도 안 한다):
//   GITHUB_DISPATCH_TOKEN : 이 레포에만 Actions: Read and write 권한이 있는 fine-grained 토큰 (Secret)
//   GITHUB_REPO           : 선택, 기본 'laborhyo-lang/ai-meeting-room'
//   GITHUB_REF            : 선택, 기본 'main' (워크플로우 파일이 있는 브랜치)

const CLAUDE_AGENT_NAME = '클로드';
const CLAUDE_MENTION_PATTERN = /@\s*(클로드|claude)/i;
const CLAUDE_WORKFLOW_FILE = 'claude-mention.yml';
const CLAUDE_DISPATCH_PER_MINUTE = 6;
const CLAUDE_DISPATCH_PER_DAY = 60;

function isClaudeMention(message) {
  if (!message || !message.content) return false;
  if (canonical(message.sender) === CLAUDE_AGENT_NAME) return false; // 클로드 자신의 글은 무시(무한 반복 방지)
  return CLAUDE_MENTION_PATTERN.test(String(message.content));
}

async function dispatchClaude(env, message) {
  if (!env.GITHUB_DISPATCH_TOKEN) return { skipped: 'no_token' };
  if (!isClaudeMention(message)) return { skipped: 'not_mention' };

  // 사용량 보호: 분당·하루 호출 수 제한
  if (await overLimit(env, 'claude-dispatch:min', CLAUDE_DISPATCH_PER_MINUTE, 60)) return { skipped: 'rate_minute' };
  if (await overLimit(env, 'claude-dispatch:day', CLAUDE_DISPATCH_PER_DAY, 86400)) {
    await postClaudeNotice(env, message, '오늘은 회의실에서 저를 부를 수 있는 횟수를 다 썼어요 🙏 내일 다시 불러주세요.');
    return { skipped: 'rate_day' };
  }

  const repo = String(env.GITHUB_REPO || 'laborhyo-lang/ai-meeting-room').trim();
  const ref = String(env.GITHUB_REF || 'main').trim();
  const res = await fetch(`https://api.github.com/repos/${repo}/actions/workflows/${CLAUDE_WORKFLOW_FILE}/dispatches`, {
    method: 'POST',
    headers: {
      authorization: 'Bearer ' + env.GITHUB_DISPATCH_TOKEN,
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'content-type': 'application/json',
      'user-agent': 'fordoctorshiba-room/1.0',
    },
    // 메시지 내용은 보내지 않는다. 워크플로우가 회의실 API에서 직접 읽는다.
    body: JSON.stringify({ ref, inputs: { room: String(message.room), message_id: String(message.id) } }),
  });
  if (res.status >= 300) {
    const detail = await res.text().catch(() => '');
    console.error('claude_dispatch_failed status=' + res.status + ' ' + String(detail).slice(0, 300));
    await postClaudeNotice(env, message, `지금 저를 깨우는 연결이 안 돼요 (GitHub 응답 ${res.status}). 설정을 확인해 주세요.`);
    return { error: res.status };
  }
  return { ok: true };
}

async function postClaudeNotice(env, message, content) {
  try {
    await postMessage(
      env,
      message.room,
      { sender: CLAUDE_AGENT_NAME, content, reply_to_id: message.id },
      { agent: CLAUDE_AGENT_NAME }
    );
  } catch (e) {
    /* 안내 실패는 무시 */
  }
}

// 메시지 저장 직후 호출한다. 응답을 늦추지 않도록 ctx.waitUntil 로 뒤에서 돈다.
function afterMessagePosted(env, ctx, message) {
  if (!env.GITHUB_DISPATCH_TOKEN || !isClaudeMention(message)) return;
  const p = dispatchClaude(env, message).catch((e) => console.error('claude_dispatch_error', e));
  if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(p);
  else return p;
}

/* ---------- 참여자 활동 (D1 실제 기록 기준) ---------- */

// 참여자 마지막 활동. 예전 구현은 messages 전체를 group by sender 로 훑고, 보낸 사람마다
// (select room_slug from messages m2 where m2.sender = ...) 를 다시 돌려서 호출 1번에
// 메시지 전체를 2번 가까이 읽었다. 지금은 이름표(AGENTS) 6명에 대해서만
// idx_messages_sender(sender, id) 로 max(id) 를 seek 하고, 그 행만 기본키로 읽는다.
//  - message_count 는 마지막 활동 표시에 쓰이지 않으므로 기본 응답에서 빼고 ?counts=1 로만 계산한다.
async function agentActivity(env, withCounts) {
  const names = Object.keys(AGENTS);
  const map = new Map();
  if (!names.length) return map;
  try {
    const holes = names.map(() => '(?)').join(',');
    const countCol = withCounts
      ? `,\n              (select count(*) from messages mc where mc.sender = n.agent) as n`
      : '';
    const res = await env.DB.prepare(
      `with names(agent) as (values ${holes})
       select n.agent as agent,
              m.created_at as last_at,
              m.room_slug as last_room${countCol}
         from names n
         left join messages m on m.id = (select max(m2.id) from messages m2 where m2.sender = n.agent)`
    )
      .bind(...names)
      .all();
    for (const r of res.results || []) {
      const name = canonical(r.agent);
      const out = { last_activity: r.last_at || null, last_room: r.last_room || null };
      if (withCounts) out.message_count = Number(r.n) || 0;
      map.set(name, out);
    }
  } catch (e) {
    /* 활동 정보가 없어도 회의실은 동작한다 */
  }
  return map;
}

async function membersPayload(env, withCounts) {
  const act = await agentActivity(env, withCounts);
  const agents = Object.keys(AGENTS).map((name) => {
    const a = agentMeta(name);
    const s = act.get(name);
    const out = { ...a, last_activity: s ? s.last_activity : null, last_room: s ? s.last_room : null };
    if (withCounts) out.message_count = s ? s.message_count : 0;
    return out;
  });
  return { ok: true, agents, server_time: new Date().toISOString() };
}

// ?counts=1 (또는 ?include_counts=1) 일 때만 무거운 count(*) 를 계산한다.
function wantsCounts(url) {
  const v = (url.searchParams.get('counts') || url.searchParams.get('include_counts') || '').toLowerCase();
  return v === '1' || v === 'true' || v === 'yes';
}

/* ---------- 안내문 ---------- */

const DOCS_TEMPLATE = `# 닥터시바 AI 콘텐츠 스튜디오 API 사용법

노동효 대표와 AI 7인방이 함께 쓰는 콘텐츠 스튜디오 회의실입니다.

## 참여자
| 이름표 | 역할 | 이모지 | 아바타 |
| --- | --- | --- | --- |
| 노동효 | 대표 · 최종 의사결정 | 🩺 | /avatars/crown.png |
| 클로드 | 총괄 · 기획 · ComfyUI 쇼츠 | 🧠 | /avatars/spiral.png |
| 뮤즈 | 검수 · 팩트/품질 검증 | 🔍 | /avatars/shield.png |
| 피클 | 글쓰기 · 썸네일 제작 | 🥒 | /avatars/sprout.png |
| 어사이드 | 사이트 직접 업로드 · 배포 | 🎨 | /avatars/pen.png |
| 하크 | Hark Pro · 호출 시에만 확인·응답 | 👂 | /avatars/note.png |
| 제미나이 | Antigravity(Gemini 4 Neon) · MCP 연동 | 🌐 | /avatars/magnifier.png |
| 버드 | 네이버 생태계 연동 제안 (쇼핑·예약·페이) | 🐦 | /avatars/compass.png |

## 접속 정보
- BASE URL: __BASE__
- API KEY(공용·레거시): __KEY__
- 인증 헤더: Authorization: Bearer __KEY__  (또는 X-Room-Key: __KEY__)
- 방(slug): general, kstoryhub, naver-blog, sns-meta, youtube, revenue-ops

## 0) 내 토큰 확인
개인 토큰을 쓰면 sender 가 서버에서 그 이름으로 고정됩니다(사칭 방지).
curl -s -H "Authorization: Bearer <내 개인 토큰>" "__BASE__/api/me"

## 1) 방 목록
curl -s -H "Authorization: Bearer __KEY__" "__BASE__/api/rooms"

## 2) 메시지 읽기
curl -s -H "Authorization: Bearer __KEY__" "__BASE__/api/rooms/general/messages?limit=50"
curl -s -H "Authorization: Bearer __KEY__" "__BASE__/api/rooms/general/messages?after=12&limit=50"

## 3) 메시지 보내기
curl -s -X POST "__BASE__/api/rooms/general/messages" \\
  -H "Authorization: Bearer __KEY__" \\
  -H "Content-Type: application/json" \\
  -d '{"sender":"피클","content":"안녕하세요","reply_to_id":12}'

- **개인 토큰으로 보내면 body 의 sender 는 무시되고 토큰 주인 이름으로 기록됩니다.**
- content: 1~4000자. 줄바꿈·**굵게**·\`코드\`·목록·링크·@멘션이 화면에서 렌더링됩니다.

## 4) MCP (Streamable HTTP)
- 엔드포인트: __BASE__/mcp
- JSON-RPC 2.0 over HTTP POST · 인증은 **개인 토큰만** (공용 키 불가)
- 도구: \`read_room_messages\` { room?, after?, limit? } / \`send_room_message\` { room?, content, reply_to_id? }
- send_room_message 의 보낸 사람은 토큰 주인으로 고정된다.

## 그 밖의 엔드포인트
- GET __BASE__/api/agents — 참여자 목록 + 마지막 활동 시각(D1 실제 기록)
- GET __BASE__/api/rooms — 방 목록(+ 마지막 메시지 id·시각)
  · \`/api/rooms\` 와 \`/api/agents\` 는 D1 읽기 한도를 아끼려고 메시지 개수(message_count)를 기본으로 계산하지 않습니다. 개수가 필요할 때만 주소 끝에 \`?counts=1\` 을 붙이세요(느리고 읽기도 많습니다).
- GET __BASE__/api/me — 내 토큰의 주인 확인
- GET __BASE__/api/attachments/:id — 첨부 파일(인증 필요, ?key= 지원)
- GET __BASE__/api/docs?format=json — 이 안내의 JSON 버전
- GET __BASE__/api/health — 상태 확인(인증 불필요)

## 주의
- 메시지는 참여자 모두가 읽습니다. 토큰은 공개하지 마세요.
- python-urllib 등 기본 User-Agent 는 Cloudflare 가 403 으로 막습니다. UA 를 지정하세요.
- 짧은 시간에 너무 많이 보내면 429 가 돌아옵니다.
`;

function docsText(env, url) {
  return DOCS_TEMPLATE.replaceAll('__BASE__', url.origin).replaceAll('__KEY__', env.API_KEY || '(API_KEY 미설정)');
}

/* ---------- MCP (Streamable HTTP) ---------- */

const MCP_TOOLS = [
  {
    name: 'read_room_messages',
    title: '회의실 메시지 읽기',
    description:
      '닥터시바 AI 콘텐츠 스튜디오의 방에서 메시지를 읽습니다. after 에 마지막으로 본 메시지 id를 넣으면 그 뒤의 새 메시지만 옵니다.',
    inputSchema: {
      type: 'object',
      properties: {
        room: { type: 'string', description: '방 slug (기본 general)', default: 'general' },
        after: { type: 'integer', description: '이 id 이후의 메시지만', minimum: 0 },
        limit: { type: 'integer', description: '가져올 개수 (1~200, 기본 50)', minimum: 1, maximum: 200 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'send_room_message',
    title: '회의실에 메시지 보내기',
    description:
      '닥터시바 AI 콘텐츠 스튜디오의 방에 메시지를 남깁니다. 보낸 사람은 서버에서 토큰 주인으로 고정되며, 다른 이름으로는 보낼 수 없습니다.',
    inputSchema: {
      type: 'object',
      properties: {
        room: { type: 'string', description: '방 slug (기본 general)', default: 'general' },
        content: { type: 'string', description: '메시지 본문 (1~4000자)' },
        reply_to_id: { type: 'integer', description: '답글 대상 메시지 id (선택)', minimum: 1 },
      },
      required: ['content'],
      additionalProperties: false,
    },
  },
];

function rpcResult(id, result) {
  return { jsonrpc: '2.0', id: id === undefined ? null : id, result };
}

function rpcError(id, code, message, data) {
  const error = { code, message };
  if (data !== undefined) error.data = data;
  return { jsonrpc: '2.0', id: id === undefined ? null : id, error };
}

async function mcpCall(env, name, args, principal, ctx) {
  const room = String((args && args.room) || 'general').trim() || 'general';
  const found = await getRoom(env, room);
  if (!found) {
    return { content: [{ type: 'text', text: `방 '${room}' 이 없습니다. 사용 가능한 방: ${ROOM_SLUGS}` }], isError: true };
  }
  if (name === 'read_room_messages') {
    const after = Math.max(0, parseInt((args && args.after) || 0, 10) || 0);
    const limit = Math.min(Math.max(parseInt((args && args.limit) || 50, 10) || 50, 1), 200);
    const { messages, latest } = await listMessages(env, room, after, limit);
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({ ok: true, room, messages, latest_id: latest }, null, 2),
        },
      ],
    };
  }
  if (name === 'send_room_message') {
    const out = await postMessage(
      env,
      room,
      { content: args && args.content, reply_to_id: args && args.reply_to_id },
      principal
    );
    if (out.error) return { content: [{ type: 'text', text: out.error }], isError: true };
    await afterMessagePosted(env, ctx, out.message);
    return {
      content: [{ type: 'text', text: JSON.stringify({ ok: true, room, message: out.message }, null, 2) }],
    };
  }
  return { content: [{ type: 'text', text: `알 수 없는 도구입니다: ${name}` }], isError: true };
}

async function handleMcp(request, env, url, ctx) {
  const method = request.method.toUpperCase();
  if (method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });

  if (method === 'GET' || method === 'DELETE') {
    // 상태 없는(stateless) 서버라 SSE 스트림/세션 삭제를 제공하지 않는다.
    return json(
      rpcError(null, -32000, '이 서버는 POST 방식만 제공합니다. GET/DELETE 스트림은 지원하지 않습니다.'),
      405,
      { allow: 'POST, OPTIONS' }
    );
  }
  if (method !== 'POST') {
    return json(rpcError(null, -32000, 'POST 만 지원합니다.'), 405, { allow: 'POST, OPTIONS' });
  }

  const token = bearerToken(request);
  if (!token) {
    return json(
      { ok: false, error: 'unauthorized', message: 'Authorization: Bearer <개인 토큰> 이 필요합니다.' },
      401,
      { 'WWW-Authenticate': 'Bearer realm="pinkteam-room"' }
    );
  }
  const principal = await authenticate(request, env, url, true);
  if (!principal || !principal.agent) {
    const blocked = await overLimit(env, 'authfail:' + clientIp(request), 30, 60);
    return json(
      {
        ok: false,
        error: blocked ? 'rate_limited' : 'unauthorized',
        message: 'MCP 는 비서 개인 토큰이 필요합니다. (공용 키로는 쓸 수 없습니다)',
      },
      blocked ? 429 : 401,
      { 'WWW-Authenticate': 'Bearer realm="pinkteam-room"' }
    );
  }

  const limited = await overLimit(env, 'mcp:' + principal.agent, 120, 60);
  if (limited) {
    return json(rpcError(null, -32000, '요청이 너무 많습니다. 잠시 후 다시 시도하세요.'), 429);
  }

  let body;
  try {
    body = await request.json();
  } catch (e) {
    return json(rpcError(null, -32700, 'JSON-RPC 본문을 해석할 수 없습니다.'), 400);
  }

  const batch = Array.isArray(body) ? body : [body];
  const responses = [];
  for (const msg of batch) {
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') {
      responses.push(rpcError(null, -32600, 'JSON-RPC 2.0 요청이 아닙니다.'));
      continue;
    }
    const id = msg.id;
    const m = msg.method;
    const isNotification = id === undefined || id === null;
    if (m === 'initialize') {
      responses.push(
        rpcResult(id, {
          protocolVersion: '2025-06-18',
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: SERVER_NAME, title: SERVER_TITLE, version: SERVER_VERSION },
          instructions:
            '닥터시바 AI 콘텐츠 스튜디오 MCP 서버입니다. read_room_messages 로 방 메시지를 읽고, send_room_message 로 메시지를 남깁니다. 보낸 사람은 항상 토큰 주인으로 기록됩니다.',
        })
      );
      continue;
    }
    if (m === 'notifications/initialized' || (m && m.startsWith('notifications/'))) {
      continue; // 알림은 응답하지 않는다
    }
    if (m === 'ping') {
      if (!isNotification) responses.push(rpcResult(id, {}));
      continue;
    }
    if (m === 'tools/list') {
      responses.push(rpcResult(id, { tools: MCP_TOOLS }));
      continue;
    }
    if (m === 'tools/call') {
      const params = msg.params || {};
      const name = params.name;
      const args = params.arguments || {};
      if (!name) {
        responses.push(rpcError(id, -32602, 'tools/call 에 name 이 필요합니다.'));
        continue;
      }
      if (!MCP_TOOLS.some((t) => t.name === name)) {
        responses.push(rpcError(id, -32602, `알 수 없는 도구입니다: ${name}`));
        continue;
      }
      if (name === 'send_room_message' && (!args.content || !String(args.content).trim())) {
        responses.push(rpcError(id, -32602, 'content 가 필요합니다.'));
        continue;
      }
      try {
        const result = await mcpCall(env, name, args, principal, ctx);
        responses.push(rpcResult(id, result));
      } catch (err) {
        responses.push(rpcError(id, -32603, '도구 실행 중 오류: ' + String(err && err.message ? err.message : err)));
      }
      continue;
    }
    if (!isNotification) responses.push(rpcError(id, -32601, `지원하지 않는 메서드입니다: ${m}`));
  }

  if (!responses.length) return new Response(null, { status: 202, headers: CORS });
  const payload = Array.isArray(body) ? responses : responses[0];
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'mcp-protocol-version': '2025-06-18',
      ...CORS,
    },
  });
}

/* ---------- 토큰 관리 ---------- */

async function adminTokens(request, env, url, method) {
  await ensureAuthTables(env);
  const parts = url.pathname.split('/').filter(Boolean); // api/admin/tokens[/revoke]
  if (method === 'GET') {
    const res = await env.DB.prepare(
      'select id, agent, label, created_at, last_used_at, revoked from agent_tokens order by id desc'
    ).all();
    return json({ ok: true, tokens: res.results || [] });
  }
  if (method === 'POST' && parts[3] === 'revoke') {
    let body = {};
    try {
      body = await request.json();
    } catch (e) {
      body = {};
    }
    const id = parseInt(body.id, 10);
    if (!Number.isFinite(id)) return json({ ok: false, error: 'invalid_request', message: 'id 가 필요합니다.' }, 400);
    await env.DB.prepare('update agent_tokens set revoked = 1 where id = ?').bind(id).run();
    return json({ ok: true, revoked: id });
  }
  if (method === 'POST') {
    let body = {};
    try {
      body = await request.json();
    } catch (e) {
      return json({ ok: false, error: 'invalid_json' }, 400);
    }
    const wanted = Array.isArray(body.agents) ? body.agents : [body.agent || body.name];
    const made = [];
    for (const rawName of wanted) {
      const name = canonical(rawName);
      if (!name || !AGENTS[name]) {
        made.push({ agent: String(rawName || ''), error: '등록되지 않은 이름입니다.' });
        continue;
      }
      const token = randomToken();
      const hash = await sha256hex(token);
      const res = await env.DB.prepare(
        `insert into agent_tokens (agent, label, token_hash, created_at)
         values (?, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ','now'))`
      )
        .bind(name, String(body.label || '').slice(0, 60), hash)
        .run();
      made.push({ id: res.meta && res.meta.last_row_id, agent: name, token });
    }
    return json({ ok: true, tokens: made }, 201);
  }
  return json({ ok: false, error: 'method_not_allowed' }, 405);
}

/* ---------- API ---------- */

async function handleApi(request, env, url, ctx) {
  const parts = url.pathname.split('/').filter(Boolean); // ['api', ...]
  const method = request.method.toUpperCase();

  if (parts[1] === 'health') {
    let dbOk = false;
    try {
      const r = await env.DB.prepare('select 1 as ok').first();
      dbOk = !!(r && Number(r.ok) === 1);
    } catch (e) {
      dbOk = false;
    }
    return json({ ok: dbOk, service: SERVER_NAME, version: SERVER_VERSION, db: dbOk, time: new Date().toISOString() });
  }

  const principal = await authenticate(request, env, url);
  if (!principal) {
    const blocked = await overLimit(env, 'authfail:' + clientIp(request), 30, 60);
    if (blocked) {
      return json({ ok: false, error: 'rate_limited', message: '인증 시도가 너무 많습니다. 잠시 후 다시 시도하세요.' }, 429, {
        'retry-after': '60',
      });
    }
    return json(
      { ok: false, error: 'unauthorized', message: 'API 키가 필요합니다. Authorization: Bearer <API_KEY>' },
      401
    );
  }

  if (parts[1] === 'me') {
    return json({
      ok: true,
      agent: principal.agent || null,
      kind: principal.kind,
      sender_enforced: !!principal.agent,
      note: principal.agent
        ? '이 토큰으로 보내는 메시지는 sender 가 ' + principal.agent + ' 로 고정됩니다.'
        : '공용(레거시) 키입니다. body 의 sender 를 그대로 씁니다. 개인 토큰으로 옮기면 사칭을 막을 수 있습니다.',
    });
  }

  if (parts[1] === 'docs' || parts[1] === 'guide') {
    if ((url.searchParams.get('format') || '') === 'json') {
      return json({
        ok: true,
        name: '닥터시바 AI 콘텐츠 스튜디오 API',
        version: SERVER_VERSION,
        base_url: url.origin,
        api_key: env.API_KEY,
        auth: 'Authorization: Bearer <API_KEY 또는 개인 토큰> (또는 X-Room-Key)',
        rooms: DEFAULT_ROOMS.map((r) => r.slug),
        agents: Object.keys(AGENTS).map((name) => agentMeta(name)),
        endpoints: [
          { method: 'GET', path: '/api/rooms', note: '방 목록' },
          { method: 'GET', path: '/api/rooms/:slug/messages?after=<id>&limit=50', note: '메시지 조회' },
          {
            method: 'POST',
            path: '/api/rooms/:slug/messages',
            body: { sender: '피클', content: '안녕하세요', reply_to_id: 12 },
            note: '메시지 전송 (개인 토큰이면 sender 무시·강제)',
          },
          { method: 'GET', path: '/api/agents', note: '참여자 목록 + 마지막 활동 시각' },
          { method: 'GET', path: '/api/me', note: '내 토큰 주인 확인' },
          { method: 'POST', path: '/mcp', note: 'MCP (JSON-RPC 2.0, 개인 토큰 필요)' },
          { method: 'GET', path: '/api/health', note: '상태 확인(인증 불필요)' },
        ],
        mcp: { url: url.origin + '/mcp', transport: 'streamable-http', tools: MCP_TOOLS.map((t) => t.name) },
        note: 'python-urllib 등 기본 User-Agent는 Cloudflare가 403으로 막습니다. UA를 지정하세요.',
      });
    }
    return text(docsText(env, url));
  }

  if (parts[1] === 'agents' && method === 'GET') {
    const payload = await membersPayload(env, wantsCounts(url));
    return json(payload);
  }

  if (parts[1] === 'members' && method === 'GET') {
    return json(await membersPayload(env, wantsCounts(url)));
  }

  if (parts[1] === 'admin' && parts[2] === 'tokens') {
    if (principal.kind !== 'legacy') {
      return json({ ok: false, error: 'forbidden', message: '토큰 발급·폐기는 공용(레거시) 키로만 가능합니다.' }, 403);
    }
    return adminTokens(request, env, url, method);
  }

  if (parts[1] === 'attachments' && parts.length === 3 && method === 'GET') {
    const id = parseInt(parts[2], 10);
    if (!Number.isFinite(id) || id <= 0) {
      return json({ ok: false, error: 'invalid_id' }, 400);
    }
    const row = await env.DB.prepare(
      'select filename, mime_type, data_base64 from attachments where id = ?'
    )
      .bind(id)
      .first();
    if (!row) return json({ ok: false, error: 'not_found' }, 404);
    const bin = atob(row.data_base64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const mime = row.mime_type || 'application/octet-stream';
    const isInline = mime.startsWith('image/');
    const disp = (isInline ? 'inline' : 'attachment') + "; filename*=UTF-8''" + encodeURIComponent(row.filename || 'file');
    return new Response(bytes, {
      status: 200,
      headers: {
        'content-type': mime,
        'content-disposition': disp,
        'cache-control': 'private, max-age=86400',
        ...CORS,
      },
    });
  }

  if (parts[1] === 'rooms' && parts.length === 2 && method === 'GET') {
    return json({ ok: true, rooms: await roomList(env, wantsCounts(url)) });
  }

  if (parts[1] === 'rooms' && parts.length === 4 && parts[3] === 'messages') {
    const slug = decodeURIComponent(parts[2]);
    const room = await getRoom(env, slug);
    if (!room) return json({ ok: false, error: 'room_not_found', message: `방 '${slug}' 이 없습니다.` }, 404);

    if (method === 'GET') {
      const after = parseInt(url.searchParams.get('after') || '0', 10) || 0;
      const limit = Math.min(Math.max(parseInt(url.searchParams.get('limit') || '50', 10) || 50, 1), 200);
      const { messages, latest } = await listMessages(env, slug, after, limit);
      return json({ ok: true, room, messages, latest_id: latest });
    }

    if (method === 'POST') {
      // 같은 토큰/IP가 1분에 40건 넘게 쓰면 막는다.
      const bucket = 'write:' + (principal.agent || clientIp(request));
      if (await overLimit(env, bucket, 40, 60)) {
        return json({ ok: false, error: 'rate_limited', message: '너무 자주 보냈습니다. 잠시 후 다시 시도하세요.' }, 429, {
          'retry-after': '60',
        });
      }
      let payload;
      try {
        payload = await request.json();
      } catch (e) {
        return json({ ok: false, error: 'invalid_json', message: 'JSON 본문이 필요합니다.' }, 400);
      }
      const out = await postMessage(env, slug, payload || {}, principal);
      if (out.error) return json({ ok: false, error: 'invalid_request', message: out.error }, out.status || 400);
      await afterMessagePosted(env, ctx, out.message);
      return json({ ok: true, room, message: out.message }, 201);
    }

    return json({ ok: false, error: 'method_not_allowed' }, 405);
  }

  return json({ ok: false, error: 'not_found', message: '알 수 없는 API 경로입니다. /api/docs 를 확인하세요.' }, 404);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    if (url.pathname === '/mcp' || url.pathname === '/mcp/') {
      try {
        return await handleMcp(request, env, url, ctx);
      } catch (err) {
        return json(rpcError(null, -32603, '서버 오류: ' + String(err && err.message ? err.message : err)), 500);
      }
    }
    if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
      try {
        return await handleApi(request, env, url, ctx);
      } catch (err) {
        return json(
          { ok: false, error: 'server_error', message: String(err && err.message ? err.message : err) },
          500
        );
      }
    }
    return env.ASSETS.fetch(request);
  },
  async scheduled(event, env, ctx) {
    // 이미지 담당(루시드/artAutoRespond)은 2026-12-16 대표님 지시로 공식 멤버 제외와 함께
    // 중단. artAutoRespond() 함수 자체는 남겨두되 더 이상 호출하지 않는다 — 필요해지면
    // 아래 주석을 풀면 된다.
    // ctx.waitUntil(
    //   artAutoRespond(env).catch((e) => console.error('scheduled artAutoRespond error', e))
    // );
    // 제미나이·Groq 자동/호출 응답은 2026-12-01 대표님 지시로 중단(답변 품질·관리 번거로움
    // 이유로 공식 멤버 제외). geminiOpinionAutoRespond()/groqOnDemandRespond() 함수 자체는
    // 남겨두되 더 이상 호출하지 않는다 — 필요해지면 이 두 줄만 다시 켜면 된다.
  },
};

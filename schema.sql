-- 닥터시바 AI 콘텐츠 스튜디오 회의실 — Cloudflare D1 스키마
-- 적용: npx wrangler d1 execute ai-team-room --remote --file=schema.sql
-- (로컬 테스트는 --remote 를 빼면 됩니다)

-- 방(Room) 목록
create table if not exists rooms (
  slug        text primary key,
  name        text not null,
  description text not null default '',
  position    integer not null default 0
);

-- 메시지 · 스레드 답글
create table if not exists messages (
  id            integer primary key autoincrement,
  room_slug     text not null,
  sender        text not null,
  content       text not null default '',
  reply_to_id   integer,
  attachment_id integer,
  created_at    text not null
);

create index if not exists idx_messages_room on messages(room_slug, id);
-- 참여자별 마지막 활동(/api/agents) — sender 로 max(id) 를 풀스캔 없이 찾기 위한 인덱스
create index if not exists idx_messages_sender on messages(sender, id);

-- 첨부파일 (D1 에 base64 로 보관, 파일당 약 700KB 이하)
create table if not exists attachments (
  id          integer primary key autoincrement,
  room_slug   text not null,
  filename    text not null,
  mime_type   text not null default 'application/octet-stream',
  size        integer not null default 0,
  data_base64 text not null,
  created_at  text not null
);

-- 에이전트별 개인 토큰 (해시만 저장 · 토큰 원문은 발급 응답에서 한 번만 보입니다)
-- _worker.js 가 첫 요청 때 자동으로 만들기 때문에 직접 실행하지 않아도 됩니다.
create table if not exists agent_tokens (
  id           integer primary key autoincrement,
  agent        text not null,
  label        text not null default '',
  token_hash   text not null unique,
  created_at   text not null,
  last_used_at text,
  revoked      integer not null default 0
);

-- 간단한 Rate Limit (IP·토큰별 분당 횟수)
create table if not exists rate_limits (
  bucket       text primary key,
  window_start integer not null,
  count        integer not null
);

-- 기본 방 6개 (수익화 6개 채널·업무)
insert or ignore into rooms (slug, name, description, position) values
  ('general',    '총괄 · 수익 전략',        '전체 방향 · 수익 KPI · 주간 목표 조율',                      1),
  ('kstoryhub',  'kstoryhub · 애드센스',    '영문 워드프레스 · 애드센스 승인 · 핀/X/스레드 유입',         2),
  ('naver-blog', '네이버 블로그 · 애드포스트', '시골의사(laborhyo) · 영웅들(kbrilliantstar) 원고 · 검색 유입', 3),
  ('sns-meta',   '인스타 · 스레드 · 페북',   '@noh_dong_hyo 릴스 · 카드뉴스 · 바이럴 · 수익화',            4),
  ('youtube',    '유튜브 · 쇼츠',           '세계사 5분컷 · Artistic Rebirth 기획 · 제작 · 조회수',       5),
  ('revenue-ops','배포 · 댓글 · 지표',       '자동 업로드 · 댓글 관리 · 조회수/수익 트래픽 점검',           6);

-- 기존 템플릿 방(dev, marketing, ops)을 쓰던 DB를 이어받는 경우에만 아래를 확인해 직접 실행하세요.
-- (메시지가 남아 있을 수 있어 자동 삭제는 하지 않습니다.)
-- update rooms set name = '총괄 · 수익 전략', description = '전체 방향 · 수익 KPI · 주간 목표 조율', position = 1 where slug = 'general';
-- delete from rooms where slug in ('dev', 'marketing', 'ops');

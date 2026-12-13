#!/usr/bin/env python3
"""_worker.js 를 V8 로 실제 실행해 보는 테스트 하네스.

Cloudflare 없이도 인증·MCP·sender 강제·rate limit·방 구성을 검증한다.
D1 은 SQL 패턴을 흉내내는 메모리 구현으로 대체한다.
의존성: pip install py_mini_racer
실행: python3 test_worker.py
"""
import json
import os
import sys

from py_mini_racer import MiniRacer

WORKER_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "_worker.js")
WORKER = open(WORKER_PATH, encoding="utf-8").read()
WORKER = WORKER.replace("export default {", "var __handler = {")

PRELUDE = r"""
// ---- 최소 웹 API 스텁 ----
function Headers(obj){ this._h = {}; for (var k in (obj||{})) this._h[k.toLowerCase()] = String(obj[k]); }
Headers.prototype.get = function(k){ var v = this._h[String(k).toLowerCase()]; return v === undefined ? null : v; };

function Response(body, init){
  init = init || {};
  this.body = body === undefined ? null : body;
  this.status = init.status || 200;
  this.headers = init.headers || {};
}
Response.prototype.json = function(){ return Promise.resolve(JSON.parse(this.body)); };
Response.prototype.text = function(){ return Promise.resolve(String(this.body)); };

function URL_(u){
  this.href = String(u);
  var m = String(u).match(/^(\w+:\/\/[^\/]+)([^?#]*)(\?[^#]*)?/);
  this.origin = m ? m[1] : '';
  this.pathname = m ? (m[2] || '/') : '/';
  var q = m && m[3] ? m[3].slice(1) : '';
  this.searchParams = { _q: q, get: function(k){
    var parts = this._q.split('&');
    for (var i=0;i<parts.length;i++){ var kv=parts[i].split('='); if (decodeURIComponent(kv[0])===k) return decodeURIComponent((kv[1]||'').replace(/\+/g,' ')); }
    return null;
  }};
}
globalThis.URL = URL_;
globalThis.Response = Response;
globalThis.Headers = Headers;
globalThis.atob = function(s){ return s; };  // 첨부 테스트에서는 쓰지 않음
globalThis.TextEncoder = function(){};
TextEncoder.prototype.encode = function(s){ return String(s); };
globalThis.crypto = {
  getRandomValues: function(arr){ for (var i=0;i<arr.length;i++) arr[i] = Math.floor(Math.random()*256); return arr; },
  subtle: { digest: function(alg, data){
    var s = String(data), h = 5381, out = [];
    for (var i=0;i<32;i++){ for (var j=0;j<s.length;j++) h = ((h*33) ^ s.charCodeAt(j)) >>> 0; out.push(h & 255); h = (h*31+i) >>> 0; }
    return Promise.resolve(new Uint8Array(out));
  }}
};

// ---- 메모리 D1 ----
function makeEnv(){
  var db = {
    // 처음에는 general 하나만 있는 D1 을 흉내낸다 — 나머지 5개 방은 _worker.js 의 DEFAULT_ROOMS 가 채운다.
    messages: [], nextId: 1, tokens: [], nextTokenId: 1, limits: {}, rooms: [
      {slug:'general', name:'총괄 · 수익 전략', description:'전체 방향 · 수익 KPI · 주간 목표 조율', position:1}
    ]
  };
  function norm(sql){ return String(sql).replace(/\s+/g, ' ').trim(); }
  function stmt(sql){
    var params = [];
    var api = {
      bind: function(){ params = Array.prototype.slice.call(arguments); return api; },
      first: function(){
        var s = norm(sql);
        if (s.indexOf('select 1 as ok') === 0) return Promise.resolve({ok:1});
        if (s.indexOf('select slug, name, description from rooms where slug = ?') === 0)
          return Promise.resolve(db.rooms.filter(function(r){return r.slug===params[0];})[0] || null);
        if (s.indexOf('select id, agent, label from agent_tokens') === 0)
          return Promise.resolve(db.tokens.filter(function(t){return t.token_hash===params[0] && !t.revoked;})[0] || null);
        if (s.indexOf('select count, window_start from rate_limits') === 0)
          return Promise.resolve(db.limits[params[0]] || null);
        if (s.indexOf('select id from messages where room_slug = ? and id = ?') === 0)
          return Promise.resolve(db.messages.filter(function(m){return m.room_slug===params[0] && m.id===params[1];})[0] || null);
        if (s.indexOf('select m.*, a.filename') === 0)
          return Promise.resolve(db.messages.filter(function(m){return m.id===params[0];})[0] || null);
        return Promise.resolve(null);
      },
      all: function(){
        var s = norm(sql);
        // 2026-12-13: 참여자 마지막 활동 — 이름표(AGENTS)별 max(id) 를 seek 하는 형태
        if (s.indexOf('with names(agent) as') === 0) {
          var wantCounts = s.indexOf('count(*)') !== -1;
          return Promise.resolve({results: params.map(function(name){
            var mine = db.messages.filter(function(m){ return String(m.sender).trim() === name; });
            var last = null;
            mine.forEach(function(m){ if (!last || m.id > last.id) last = m; });
            var row = { agent: name, last_at: last ? last.created_at : null, last_room: last ? last.room_slug : null };
            if (wantCounts) row.n = mine.length;
            return row;
          })});
        }
        if (s.indexOf('select sender,') === 0 && s.indexOf('group by sender') !== -1) {
          var agg = {};
          db.messages.forEach(function(m){
            var a = agg[m.sender] || (agg[m.sender] = {sender:m.sender, n:0, last_at:m.created_at, last_room:m.room_slug});
            a.n++; if (m.created_at > a.last_at){ a.last_at = m.created_at; a.last_room = m.room_slug; }
          });
          return Promise.resolve({results: Object.keys(agg).map(function(k){return agg[k];})});
        }
        if (s.indexOf('from rooms r') !== -1)
          return Promise.resolve({results: db.rooms.map(function(r){ var row = {slug:r.slug, name:r.name, description:r.description, position:r.position, last_id: 0, last_message_at: null}; if (s.indexOf('count(*)') !== -1) row.message_count = db.messages.filter(function(m){return m.room_slug===r.slug;}).length; return row; })});
        if (s.indexOf('where m.room_slug = ? and m.id > ?') !== -1)
          return Promise.resolve({results: db.messages.filter(function(m){return m.room_slug===params[0] && m.id>params[1];}).sort(function(a,b){return a.id-b.id;}).slice(0, params[2] || 50)});
        if (s.indexOf('where m.room_slug = ? order by m.id desc') !== -1)
          return Promise.resolve({results: db.messages.filter(function(m){return m.room_slug===params[0];}).sort(function(a,b){return b.id-a.id;}).slice(0, params[1] || 50)});
        if (s.indexOf('from messages where room_slug = ? and id in') === 0)
          return Promise.resolve({results: db.messages.filter(function(m){return m.room_slug===params[0] && params.slice(1).indexOf(m.id)!==-1;})});
        if (s.indexOf('select id, agent, label, created_at') === 0)
          return Promise.resolve({results: db.tokens});
        return Promise.resolve({results: []});
      },
      run: function(){
        var s = norm(sql);
        if (s.indexOf('create table') === 0) return Promise.resolve({meta:{}});
        if (s.indexOf('insert or ignore into rooms') === 0) {
          var exists = db.rooms.filter(function(r){return r.slug===params[0];}).length > 0;
          if (!exists) db.rooms.push({slug: params[0], name: params[1], description: params[2], position: params[3]});
          return Promise.resolve({meta:{}});
        }
        if (s.indexOf('insert into rate_limits') === 0) {
          var b = params[0], win = params[1], cur = db.limits[b];
          var now = Math.floor(Date.now()/1000);
          if (cur && cur.window_start === win) cur.count++;
          else db.limits[b] = {bucket:b, window_start:win, count:1};
          return Promise.resolve({meta:{}});
        }
        if (s.indexOf('insert into messages') === 0) {
          var row = {id: db.nextId++, room_slug: params[0], sender: params[1], content: params[2], reply_to_id: params[3], attachment_id: params[4], created_at: new Date().toISOString()};
          db.messages.push(row);
          return Promise.resolve({meta:{last_row_id: row.id}});
        }
        if (s.indexOf('insert into agent_tokens') === 0) {
          var t = {id: db.nextTokenId++, agent: params[0], label: params[1], token_hash: params[2], created_at: new Date().toISOString(), revoked: 0};
          db.tokens.push(t);
          return Promise.resolve({meta:{last_row_id: t.id}});
        }
        if (s.indexOf('update agent_tokens set last_used_at') === 0) return Promise.resolve({meta:{}});
        if (s.indexOf('update agent_tokens set revoked') === 0) return Promise.resolve({meta:{}});
        if (s.indexOf('delete from rate_limits') === 0) return Promise.resolve({meta:{}});
        return Promise.resolve({meta:{}});
      }
    };
    return api;
  }
  var env = {
    API_KEY: 'legacy-shared-key', ROOM_KEY: 'room-pass',
    ASSETS: { fetch: function(){ return new Response('asset', {status:200}); } },
    DB: { prepare: stmt, _raw: db }
  };
  return env;
}

function makeReq(url, opts){
  opts = opts || {};
  return {
    url: url, method: opts.method || 'GET',
    headers: new Headers(opts.headers || {}),
    json: function(){ return Promise.resolve(opts.body || {}); }
  };
}
"""

TESTS = r"""
(async function(){
  var out = [];
  function ok(name, cond, extra){ out.push({name:name, ok:!!cond, extra: extra === undefined ? '' : String(extra)}); }
  var env = makeEnv();

  // 1. health
  var r = await __handler.fetch(makeReq('https://x.pages.dev/api/health'), env);
  ok('health 200', r.status === 200, r.status);

  // 2. 인증 없음
  r = await __handler.fetch(makeReq('https://x.pages.dev/api/rooms'), env);
  ok('no auth 401', r.status === 401, r.status);

  // 3. 용 키 → legacy
  r = await __handler.fetch(makeReq('https://x.pages.dev/api/me', {headers:{authorization:'Bearer legacy-shared-key'}}), env);
  var me = JSON.parse(r.body);
  ok('legacy /api/me', r.status === 200 && me.kind === 'legacy' && me.agent === null, r.body);

  // 4. 토큰 발급(공용 키) — 6인방 이름
  r = await __handler.fetch(makeReq('https://x.pages.dev/api/admin/tokens', {method:'POST', headers:{authorization:'Bearer legacy-shared-key'}, body:{agents:['클로드','피클']}}), env);
  var made = JSON.parse(r.body);
  ok('mint tokens', r.status === 201 && made.tokens.length === 2 && /^pk_[0-9a-f]{40}$/.test(made.tokens[0].token), r.body.slice(0,120));
  var claudeToken = made.tokens[0].token, pickleToken = made.tokens[1].token;

  // 5. 개인 토큰 → /api/me
  r = await __handler.fetch(makeReq('https://x.pages.dev/api/me', {headers:{authorization:'Bearer ' + claudeToken}}), env);
  me = JSON.parse(r.body);
  ok('agent /api/me', me.kind === 'agent' && me.agent === '클로드' && me.sender_enforced === true, r.body);

  // 6. 개인 토큰으로 sender 사칭 시도 → 피클로 강제
  r = await __handler.fetch(makeReq('https://x.pages.dev/api/rooms/general/messages', {method:'POST', headers:{authorization:'Bearer ' + pickleToken}, body:{sender:'노동효', content:'사칭 시도'}}), env);
  var posted = JSON.parse(r.body);
  ok('sender enforced', r.status === 201 && posted.message.sender === '피클', r.body.slice(0,160));

  // 7. 공용 키는 body sender 그대로 (목록에 없는 이름)
  r = await __handler.fetch(makeReq('https://x.pages.dev/api/rooms/general/messages', {method:'POST', headers:{authorization:'Bearer legacy-shared-key'}, body:{sender:'외부게스트', content:'옛 이름'}}), env);
  posted = JSON.parse(r.body);
  ok('legacy sender passthrough', posted.message.sender === '외부게스트', r.body.slice(0,160));

  // 8. /api/agents 활동 — 7명(노동효 + 6인방)
  r = await __handler.fetch(makeReq('https://x.pages.dev/api/agents?counts=1', {headers:{authorization:'Bearer legacy-shared-key'}}), env);
  var ag = JSON.parse(r.body);
  var sel = ag.agents.filter(function(a){return a.name==='피클';})[0];
  var names = ag.agents.map(function(a){return a.name;}).join(',');
  var want = '노동효,클로드,뮤즈,코덱스,피클,제미나이,어사이드';
  ok('agents 7 lineup', r.status===200 && names === want && sel && sel.message_count >= 1 && !!sel.last_activity, names);

  // 8-1. 기본 응답에는 count(*) 를 쓰지 않는다 (D1 rows_read 절약) — ?counts=1 로만 계산
  r = await __handler.fetch(makeReq('https://x.pages.dev/api/agents', {headers:{authorization:'Bearer legacy-shared-key'}}), env);
  var ag0 = JSON.parse(r.body);
  var sel0 = ag0.agents.filter(function(a){return a.name==='피클';})[0] || {};
  var anyCount0 = ag0.agents.some(function(a){ return 'message_count' in a; });
  ok('agents 기본 응답 count 없음', r.status===200 && !anyCount0 && !!sel0.last_activity && sel0.last_room === 'general', JSON.stringify(sel0));

  // 9. MCP 인증 없음
  r = await __handler.fetch(makeReq('https://x.pages.dev/mcp', {method:'POST'}), env);
  ok('mcp 401', r.status === 401, r.status);

  // 10. MCP 공용 키 거부
  r = await __handler.fetch(makeReq('https://x.pages.dev/mcp', {method:'POST', headers:{authorization:'Bearer legacy-shared-key'}, body:{jsonrpc:'2.0', id:1, method:'initialize'}}), env);
  ok('mcp rejects legacy', r.status === 401, r.status);

  // 11. MCP initialize
  r = await __handler.fetch(makeReq('https://x.pages.dev/mcp', {method:'POST', headers:{authorization:'Bearer ' + claudeToken, 'content-type':'application/json'}, body:{jsonrpc:'2.0', id:1, method:'initialize', params:{protocolVersion:'2025-06-18', capabilities:{}, clientInfo:{name:'claude'}}}}), env);
  var init = JSON.parse(r.body);
  ok('mcp initialize', r.status===200 && init.result && init.result.protocolVersion === '2025-06-18' && init.result.serverInfo.name === 'ai-team-room' && init.result.serverInfo.title === '닥터시바 AI 콘텐츠 스튜디오', r.body.slice(0,240));

  // 12. MCP notification → 202
  r = await __handler.fetch(makeReq('https://x.pages.dev/mcp', {method:'POST', headers:{authorization:'Bearer ' + claudeToken}, body:{jsonrpc:'2.0', method:'notifications/initialized'}}), env);
  ok('mcp notification 202', r.status === 202, r.status);

  // 13. tools/list
  r = await __handler.fetch(makeReq('https://x.pages.dev/mcp', {method:'POST', headers:{authorization:'Bearer ' + claudeToken}, body:{jsonrpc:'2.0', id:2, method:'tools/list'}}), env);
  var tl = JSON.parse(r.body);
  var names2 = (tl.result.tools||[]).map(function(t){return t.name;}).sort().join(',');
  ok('mcp tools/list', names2 === 'read_room_messages,send_room_message', names2);

  // 14. tools/call send → sender 클로드
  r = await __handler.fetch(makeReq('https://x.pages.dev/mcp', {method:'POST', headers:{authorization:'Bearer ' + claudeToken}, body:{jsonrpc:'2.0', id:3, method:'tools/call', params:{name:'send_room_message', arguments:{room:'general', content:'클로드 인사', sender:'노동효'}}}}), env);
  var call = JSON.parse(r.body);
  var txt = call.result && call.result.content[0].text;
  var payload = JSON.parse(txt);
  ok('mcp send sender forced', payload.message.sender === '클로드', txt.slice(0,150));

  // 15. tools/call read
  r = await __handler.fetch(makeReq('https://x.pages.dev/mcp', {method:'POST', headers:{authorization:'Bearer ' + claudeToken}, body:{jsonrpc:'2.0', id:4, method:'tools/call', params:{name:'read_room_messages', arguments:{room:'general', limit:10}}}}), env);
  call = JSON.parse(r.body);
  payload = JSON.parse(call.result.content[0].text);
  ok('mcp read', payload.ok === true && payload.messages.length >= 3 && payload.latest_id > 0, payload.latest_id);

  // 16. 알 수 없는 도구
  r = await __handler.fetch(makeReq('https://x.pages.dev/mcp', {method:'POST', headers:{authorization:'Bearer ' + claudeToken}, body:{jsonrpc:'2.0', id:5, method:'tools/call', params:{name:'nope'}}}), env);
  var err = JSON.parse(r.body);
  ok('mcp unknown tool', err.error && err.error.code === -32602, r.body.slice(0,120));

  // 17. GET /mcp → 405
  r = await __handler.fetch(makeReq('https://x.pages.dev/mcp', {method:'GET', headers:{authorization:'Bearer ' + claudeToken}}), env);
  ok('mcp GET 405', r.status === 405, r.status);

  // 18. /api/docs — 방 6개·참여자 7명이 서버 설정과 일치
  r = await __handler.fetch(makeReq('https://x.pages.dev/api/docs?format=json', {headers:{authorization:'Bearer legacy-shared-key'}}), env);
  var docs = JSON.parse(r.body);
  var roomSlugs = (docs.rooms || []).join(',');
  var docAgents = (docs.agents || []).map(function(a){return a.name;}).join(',');
  ok('docs rooms 6', roomSlugs === 'general,kstoryhub,naver-blog,sns-meta,youtube,revenue-ops', roomSlugs);
  ok('docs agents 7', docAgents === '노동효,클로드,뮤즈,코덱스,피클,제미나이,어사이드', docAgents);

  // 19. 새 방(kstoryhub)에 쓰기·읽기 — DEFAULT_ROOMS 가 D1 을 채웠는지도 함께 확인
  r = await __handler.fetch(makeReq('https://x.pages.dev/api/rooms', {headers:{authorization:'Bearer legacy-shared-key'}}), env);
  var rooms = JSON.parse(r.body);
  var slugs = (rooms.rooms || []).map(function(x){return x.slug;}).join(',');
  ok('rooms auto-seeded 6', r.status === 200 && slugs === 'general,kstoryhub,naver-blog,sns-meta,youtube,revenue-ops', slugs);
  r = await __handler.fetch(makeReq('https://x.pages.dev/api/rooms/kstoryhub/messages', {method:'POST', headers:{authorization:'Bearer legacy-shared-key'}, body:{sender:'어사이드', content:'kstoryhub 글 24 업로드 완료'}}), env);
  var kpost = JSON.parse(r.body);
  ok('kstoryhub write', r.status === 201 && kpost.message.room === 'kstoryhub' && kpost.message.sender === '어사이드', r.body.slice(0,160));
  r = await __handler.fetch(makeReq('https://x.pages.dev/api/rooms/kstoryhub/messages?limit=10', {headers:{authorization:'Bearer legacy-shared-key'}}), env);
  var kread = JSON.parse(r.body);
  ok('kstoryhub read', r.status === 200 && kread.messages.length === 1 && kread.messages[0].content === 'kstoryhub 글 24 업로드 완료', r.body.slice(0,160));

  // 19-1. 방 목록은 기본으로 방별 count(*) 를 하지 않는다 (rows_read 절약). ?counts=1 이면 예전과 동일
  r = await __handler.fetch(makeReq('https://x.pages.dev/api/rooms', {headers:{authorization:'Bearer legacy-shared-key'}}), env);
  var rooms0 = JSON.parse(r.body);
  var anyCount = (rooms0.rooms || []).some(function(x){ return 'message_count' in x; });
  var shapeOk = (rooms0.rooms || []).every(function(x){ return 'last_id' in x && 'last_message_at' in x; });
  ok('rooms 기본 응답 count 없음', r.status === 200 && !anyCount && shapeOk, JSON.stringify((rooms0.rooms || [])[0]));
  r = await __handler.fetch(makeReq('https://x.pages.dev/api/rooms?counts=1', {headers:{authorization:'Bearer legacy-shared-key'}}), env);
  var rooms1 = JSON.parse(r.body);
  var cnts = (rooms1.rooms || []).map(function(x){ return x.message_count; });
  ok('rooms ?counts=1 count 있음', r.status === 200 && cnts.length === 6 && cnts.every(function(c){ return typeof c === 'number'; }) && cnts[0] >= 1, JSON.stringify(cnts));

  // 20. 없는 방 → 404
  r = await __handler.fetch(makeReq('https://x.pages.dev/api/rooms/dev/messages?limit=10', {headers:{authorization:'Bearer legacy-shared-key'}}), env);
  ok('unknown room 404', r.status === 404, r.status);

  // 21. rate limit (MCP 121회)
  var last = 0;
  for (var i=0;i<125;i++){
    r = await __handler.fetch(makeReq('https://x.pages.dev/mcp', {method:'POST', headers:{authorization:'Bearer ' + claudeToken}, body:{jsonrpc:'2.0', id:9, method:'ping'}}), env);
    last = r.status;
  }
  ok('mcp rate limited', last === 429, last);

  // 22. @클로드 호출 → GitHub Actions 워크플로우 실행 요청
  var env2 = makeEnv();
  env2.GITHUB_DISPATCH_TOKEN = 'gh-test-token';
  var calls = [], ghStatus = 204;
  globalThis.fetch = function(u, init){ calls.push({url: String(u), init: init}); return Promise.resolve(new Response(ghStatus === 204 ? null : '{"message":"Bad credentials"}', {status: ghStatus})); };
  var pending = [];
  var ctx2 = { waitUntil: function(p){ pending.push(p); } };
  async function flush(){ var ps = pending; pending = []; await Promise.all(ps); }
  r = await __handler.fetch(makeReq('https://x.pages.dev/api/admin/tokens', {method:'POST', headers:{authorization:'Bearer legacy-shared-key'}, body:{agents:['클로드','피클']}}), env2, ctx2);
  var toks = (await r.json()).tokens || [];
  var c2 = (toks.find(function(t){ return t.agent === '클로드'; }) || {}).token;
  var p2 = (toks.find(function(t){ return t.agent === '피클'; }) || {}).token;

  r = await __handler.fetch(makeReq('https://x.pages.dev/api/rooms/general/messages', {method:'POST', headers:{authorization:'Bearer room-pass'}, body:{sender:'노동효', content:'@클로드 이번 주 계획 봐줘'}}), env2, ctx2);
  var mid = (await r.json()).message.id;
  await flush();
  var body0 = calls[0] ? JSON.parse(calls[0].init.body) : {};
  ok('claude mention dispatch', calls.length === 1 && /actions\/workflows\/claude-mention\.yml\/dispatches$/.test(calls[0].url) && body0.ref === 'main' && body0.inputs.room === 'general' && body0.inputs.message_id === String(mid) && !('content' in body0.inputs), JSON.stringify(body0));

  r = await __handler.fetch(makeReq('https://x.pages.dev/api/rooms/general/messages', {method:'POST', headers:{authorization:'Bearer room-pass'}, body:{sender:'노동효', content:'클로드 없이 그냥 대화'}}), env2, ctx2);
  await flush();
  ok('no mention no dispatch', calls.length === 1, calls.length);

  r = await __handler.fetch(makeReq('https://x.pages.dev/api/rooms/general/messages', {method:'POST', headers:{authorization:'Bearer ' + c2}, body:{content:'@클로드 제 답이에요'}}), env2, ctx2);
  await flush();
  ok('claude own post ignored', r.status === 201 && calls.length === 1, r.status + '/' + calls.length);

  r = await __handler.fetch(makeReq('https://x.pages.dev/mcp', {method:'POST', headers:{authorization:'Bearer ' + p2}, body:{jsonrpc:'2.0', id:30, method:'tools/call', params:{name:'send_room_message', arguments:{room:'youtube', content:'@Claude 썸네일 문구 의견 주세요'}}}}), env2, ctx2);
  await flush();
  ok('mcp mention dispatch', calls.length === 2 && JSON.parse(calls[1].init.body).inputs.room === 'youtube', calls.length);

  ghStatus = 401;
  r = await __handler.fetch(makeReq('https://x.pages.dev/api/rooms/general/messages', {method:'POST', headers:{authorization:'Bearer room-pass'}, body:{sender:'노동효', content:'@클로드 다시'}}), env2, ctx2);
  await flush();
  r = await __handler.fetch(makeReq('https://x.pages.dev/api/rooms/general/messages?limit=5', {headers:{authorization:'Bearer room-pass'}}), env2, ctx2);
  var lastMsg = (await r.json()).messages.slice(-1)[0] || {};
  ok('dispatch failure notice', lastMsg.sender === '클로드' && /GitHub 응답 401/.test(lastMsg.content), lastMsg.content);

  var env3 = makeEnv(); calls = [];
  r = await __handler.fetch(makeReq('https://x.pages.dev/api/rooms/general/messages', {method:'POST', headers:{authorization:'Bearer room-pass'}, body:{sender:'노동효', content:'@클로드 토큰 없음'}}), env3, ctx2);
  await flush();
  ok('no token no dispatch', r.status === 201 && calls.length === 0, calls.length);

  globalThis.__out = out;
})().catch(function(e){ globalThis.__out = [{name:'EXCEPTION', ok:false, extra:String((e && e.stack) || e)}]; });
"""

SRC = PRELUDE + "\n" + WORKER + "\n" + TESTS
ctx = MiniRacer()
ctx.eval(SRC)
out = json.loads(ctx.eval("JSON.stringify(globalThis.__out || [])"))

# ---- 파일 간 일치 검사: index.html SENDERS ↔ _worker.js AGENTS, schema.sql 방 ↔ DEFAULT_ROOMS ----
import re

BASE = os.path.dirname(os.path.abspath(__file__))
html = open(os.path.join(BASE, "index.html"), encoding="utf-8").read()
senders = re.findall(r"\{name:'([^']+)', emoji:'([^']+)', role:'([^']+)'\}", html)
agents = json.loads(ctx.eval("JSON.stringify(AGENTS)"))
expected = [(name, a["emoji"], a["role"]) for name, a in agents.items()]
out.append({
    "name": "SENDERS = AGENTS",
    "ok": senders == expected,
    "extra": f"{len(senders)}/{len(expected)}" + ("" if senders == expected else f" index={senders} worker={expected}"),
})

schema = open(os.path.join(BASE, "schema.sql"), encoding="utf-8").read()
schema_slugs = re.findall(r"^\s*\('([^']+)',", schema, re.M)
worker_slugs = json.loads(ctx.eval("JSON.stringify(DEFAULT_ROOMS.map(function(r){return r.slug;}))"))
out.append({
    "name": "schema.sql = rooms",
    "ok": schema_slugs == worker_slugs,
    "extra": ",".join(schema_slugs) if schema_slugs == worker_slugs else f"schema={schema_slugs} worker={worker_slugs}",
})

# ---- 2026-12-13 rows_read 최적화: 인덱스가 schema.sql 과 워커 자동 초기화 양쪽에 있어야 한다 ----
IDX = ("idx_messages_room on messages(room_slug, id)", "idx_messages_sender on messages(sender, id)")
missing_idx = [s for s in IDX if s not in schema or s not in WORKER]
out.append({
    "name": "인덱스 DDL 일치",
    "ok": not missing_idx,
    "extra": "schema.sql + 워커 자동 초기화" if not missing_idx else "누락: " + ", ".join(missing_idx),
})
out.append({
    "name": "counts 옵션 문서화",
    "ok": "wantsCounts" in WORKER and ("?counts=1" in open(os.path.join(BASE, "skill.md"), encoding="utf-8").read()),
    "extra": "skill.md + /api/rooms · /api/agents",
})

# ---- 2026-11-28 노동효 님이 확정한 역할 분담이 코드·문서에 그대로 반영됐는지 ----
ROLES = {
    "노동효": ("🩺", "대표 · 최종 의사결정"),
    "클로드": ("🧠", "총괄 · 기획 · ComfyUI 쇼츠"),
    "뮤즈": ("🔍", "검수 · 팩트/품질 검증"),
    "코덱스": ("⚙️", "이미지 제작"),
    "피클": ("🥒", "글쓰기 · 썸네일 제작"),
    "제미나이": ("🌐", "최종 다듬기 · 구글 플로우"),
    "어사이드": ("🎨", "사이트 직접 업로드 · 배포"),
}
actual = {name: (a["emoji"], a["role"]) for name, a in agents.items()}
diff = [f"{n}={actual.get(n)}" for n, v in ROLES.items() if actual.get(n) != v]
out.append({
    "name": "확정 역할 7명",
    "ok": actual == ROLES,
    "extra": "노동효·클로드·뮤즈·코덱스·피클·제미나이·어사이드" if actual == ROLES else " / ".join(diff),
})

skill = open(os.path.join(BASE, "skill.md"), encoding="utf-8").read()
skill_rows = re.findall(r"^\| ([^|]+?) \| ([^|]+?) \| `/avatars/([^`]+)\.png` \|$", skill, re.M)
skill_ok = len(skill_rows) == len(ROLES) and all(
    name in ROLES and role == ROLES[name][1] for name, role, _ in skill_rows
)
out.append({
    "name": "skill.md 역할 표",
    "ok": skill_ok,
    "extra": f"{len(skill_rows)}명" + ("" if skill_ok else f" rows={skill_rows}"),
})

readme = open(os.path.join(BASE, "README.md"), encoding="utf-8").read()
readme_missing = [n for n, (_, role) in ROLES.items() if f"| {n} | {role} |" not in readme]
out.append({
    "name": "README.md 역할 표",
    "ok": not readme_missing,
    "extra": "7명 모두 일치" if not readme_missing else "빠짐/불일치: " + ",".join(readme_missing),
})
fail = 0
for t in out:
    mark = "PASS" if t["ok"] else "FAIL"
    if not t["ok"]:
        fail += 1
    print(f'{mark}  {t["name"]:<24} {t["extra"]}')
print(f"\n{len(out)-fail}/{len(out)} passed")
sys.exit(1 if fail else 0)

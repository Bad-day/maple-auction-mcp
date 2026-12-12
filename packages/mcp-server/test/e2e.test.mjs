/**
 * 통합 테스트: 실제 MCP 클라이언트(SDK)로 서버를 stdio 실행하고,
 * 크롬 확장 대신 가짜 WebSocket 클라이언트를 브릿지에 붙여 왕복을 검증한다.
 *
 * 실행: npm test (루트)
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import WebSocket from 'ws';

const here = path.dirname(fileURLToPath(import.meta.url));
const serverEntry = path.resolve(here, '../dist/index.js');

let portSeq = 19700 + Math.floor(Math.random() * 200);

async function startClient(extraEnv = {}) {
  const port = portSeq++;
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverEntry],
    env: {
      PATH: process.env.PATH ?? '',
      MAPLE_AUCTION_BRIDGE_PORT: String(port),
      LOCALAPPDATA: path.join(here, '.tmp-appdata'),
      ...extraEnv,
    },
    stderr: 'pipe',
  });
  const client = new Client({ name: 'e2e', version: '0.0.0' });
  await client.connect(transport);
  return { client, port };
}

function parse(result) {
  return JSON.parse(result.content[0].text);
}

function connectFakeExtension(port, handler, origin = 'chrome-extension://testextensionid') {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { origin });
    const seen = [];
    ws.on('open', () => resolve({ ws, seen }));
    ws.on('error', reject);
    ws.on('unexpected-response', (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      if (!msg.requestId) return;
      seen.push(msg.action);
      ws.send(JSON.stringify(handler(msg)));
    });
  });
}

const liveStatus = {
  connected: true,
  loggedIn: true,
  pageUrl: 'https://auction.maplestory.nexon.com/buy',
  character: { name: '테스트캐릭', level: 290, job: '히어로', combatPower: 1, combatPowerFormatted: '1' },
  currency: { meso: 1, mesoFormatted: '1', maplePoint: 0 },
  quota: { searchUsed: 3, searchLimit: 100, searchRemaining: 97, sellUsed: 0, sellLimit: 20 },
  capturedEndpoints: [],
  lastUpdated: new Date().toISOString(),
};

const sampleItem = (id, price) => ({
  itemId: id,
  itemName: '제네시스 너클',
  starforce: 22,
  price,
  priceFormatted: String(price),
  quantity: 1,
  totalOptions: {},
  auctionPageUrl: 'https://auction.maplestory.nexon.com/buy',
});

let s; // 기본 서버 (demo off)

before(async () => {
  s = await startClient();
});
after(async () => {
  await s.client.close();
});

test('tools/list: 9개 도구 노출', async () => {
  const { tools } = await s.client.listTools();
  const names = tools.map((t) => t.name).sort();
  assert.deepEqual(names, [
    'compare_spec_up',
    'get_auction_status',
    'get_bridge_health',
    'get_market_price',
    'get_my_character_equipment',
    'get_wishlist',
    'manage_wishlist',
    'open_item_in_browser',
    'search_auction_items',
  ]);
});

test('ping 응답', async () => {
  await s.client.ping();
});

test('확장 미연결 시 가짜 데이터 대신 명확한 에러', async () => {
  const res = await s.client.callTool({ name: 'search_auction_items', arguments: { itemName: '제네시스 너클' } });
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /확장 프로그램이 MCP 브릿지에 연결되어 있지 않습니다/);

  const health = parse(await s.client.callTool({ name: 'get_bridge_health', arguments: {} }));
  assert.equal(health.listening, true);
  assert.equal(health.extensionConnected, false);
  assert.equal(health.demoMode, false);
});

test('입력 검증: itemName 누락 시 에러', async () => {
  const res = await s.client.callTool({ name: 'search_auction_items', arguments: {} });
  assert.equal(res.isError, true);
});

test('알 수 없는 잠재 필터 키는 입력 단계에서 거부', async () => {
  const res = await s.client.callTool({
    name: 'search_auction_items',
    arguments: { itemName: 'x', potentialMin: { strPercentt: 30 } },
  });
  assert.equal(res.isError, true);
});

test('Nexon 키 없고 캐릭터명도 모르면 하드코딩 프로필 대신 에러', async () => {
  const res = await s.client.callTool({ name: 'get_my_character_equipment', arguments: {} });
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /캐릭터를 알 수 없습니다/);
});

test('일반 웹페이지 Origin의 브릿지 접속 차단', async () => {
  await assert.rejects(connectFakeExtension(s.port, () => ({}), 'https://evil.example.com'), /403/);
});

test('확장 연결 후 실데이터 왕복 (웹 옥션 원본 응답) + 요청 1회만 실행 + 캐시 + 찜 검증', async () => {
  const fx = (n) => JSON.parse(fs.readFileSync(path.join(here, '..', 'fixtures', n), 'utf8'));
  const search = fx('search.json');
  const sold = fx('sold.json');
  const dailyLimit = fx('daily-limit.json');
  const wishBase = fx('wishlist.json');
  let wish = structuredClone(wishBase);
  const payloads = [];

  const okResp = (req, data) => ({ requestId: req.requestId, success: true, data, timestamp: Date.now() });
  const ext = await connectFakeExtension(s.port, (req) => {
    payloads.push(req);
    switch (req.action) {
      case 'GET_STATUS':
        return okResp(req, liveStatus);
      case 'SEARCH_ITEMS':
        return okResp(req, { raw: search, dailyLimit });
      case 'GET_MARKET_PRICE':
        return okResp(req, { raw: sold, dailyLimit });
      case 'ADD_WISHLIST': {
        const src = search.items.find((i) => i.tradeSn === req.payload.tradeSn && i.subIdx === req.payload.subIdx);
        wish = { items: [...wish.items, src] };
        return okResp(req, { raw: wish });
      }
      case 'REMOVE_WISHLIST':
        // 웹 옥션이 반영하지 않은 상황 재현
        return okResp(req, { raw: wish });
      case 'GET_WISHLIST':
        return okResp(req, { raw: wish });
      default:
        return { requestId: req.requestId, success: false, error: { code: 'NOT_IMPLEMENTED', message: '미구현' }, timestamp: Date.now() };
    }
  });

  try {
    const status = parse(await s.client.callTool({ name: 'get_auction_status', arguments: {} }));
    assert.equal(status.dataSource, 'live');

    // 띄어쓰기가 다른 검색어 ("파이렛 케이프" vs 실제 "파이렛케이프")
    const r1 = parse(
      await s.client.callTool({ name: 'search_auction_items', arguments: { itemName: '에테르넬 파이렛 케이프' } })
    );
    assert.equal(r1.dataSource, 'live');
    assert.equal(r1.fromCache, false);
    assert.equal(r1.items.length, 5);
    assert.equal(r1.serverTotal, 440);
    assert.equal(r1.quota.searchLimit, 100);
    assert.equal(typeof r1.items[0].price, 'number');

    // 확장으로 간 요청 바디가 실제 웹 옥션 형식
    const sent = payloads.find((p) => p.action === 'SEARCH_ITEMS').payload.body;
    assert.deepEqual(sent, { page: 1, limit: 20, sortType: 'PRICE_PER_ITEM_ASC', filters: { keyword: '에테르넬 파이렛 케이프' } });

    // 같은 조건 + 로컬 정렬만 변경 → 캐시
    const r2 = parse(
      await s.client.callTool({
        name: 'search_auction_items',
        arguments: { itemName: '에테르넬 파이렛 케이프', sortBy: 'combat_power_desc' },
      })
    );
    assert.equal(r2.fromCache, true);
    assert.ok(r2.items[0].combatPowerDelta >= r2.items[1].combatPowerDelta);
    assert.equal(payloads.filter((p) => p.action === 'SEARCH_ITEMS').length, 1);

    // 시세
    const m = parse(await s.client.callTool({ name: 'get_market_price', arguments: { itemName: '에테르넬 파이렛 케이프' } }));
    assert.equal(m.summary.sampleCount, 5);
    assert.ok(m.summary.averagePrice > 0);

    // 찜 등록 → 재조회 결과로 검증
    const target = r1.items[0].itemId;
    const add = parse(await s.client.callTool({ name: 'manage_wishlist', arguments: { action: 'add', itemId: target } }));
    assert.equal(add.success, true);
    assert.equal(add.wishlistCount, wishBase.items.length + 1);
    const addReq = payloads.find((p) => p.action === 'ADD_WISHLIST').payload;
    assert.equal(`${addReq.tradeSn}:${addReq.subIdx}`, target);

    // 찜 해제가 반영되지 않으면 성공으로 위장하지 않음
    const rm = await s.client.callTool({ name: 'manage_wishlist', arguments: { action: 'remove', itemId: target } });
    assert.equal(rm.isError, true);
    assert.match(rm.content[0].text, /반영되지 않았습니다/);

    const wl = parse(await s.client.callTool({ name: 'get_wishlist', arguments: {} }));
    assert.equal(wl.count, wishBase.items.length + 1);
  } finally {
    ext.ws.close();
  }
});

test('MAPLE_AUCTION_DEMO_MODE=true 일 때만 데모 데이터, dataSource=demo 표시', async () => {
  const d = await startClient({ MAPLE_AUCTION_DEMO_MODE: 'true' });
  try {
    const r = parse(await d.client.callTool({ name: 'search_auction_items', arguments: { itemName: '에테르넬 파이렛 케이프' } }));
    assert.equal(r.dataSource, 'demo');
    assert.ok(r.items.length > 0);
  } finally {
    await d.client.close();
  }
});

test('포트 충돌 시 원인이 드러나는 에러', async () => {
  const d = await startClient();
  const port = d.port;
  await d.client.close();
  // 같은 포트를 먼저 점유한 뒤 서버 기동
  const held = new Set();
  const blocker = new (await import('node:net')).Server((s) => held.add(s));
  await new Promise((r) => blocker.listen(port, '127.0.0.1', r));
  portSeq = port; // 다음 startClient가 같은 포트 사용
  const c = await startClient();
  try {
    const res = await c.client.callTool({ name: 'get_auction_status', arguments: {} });
    assert.equal(res.isError, true);
    assert.match(res.content[0].text, /사용 중/);
  } finally {
    await c.client.close();
    blocker.close();
    for (const s of held) s.destroy();
  }
});

test('MCP 서버 여러 개: 나중에 뜬 서버는 peer로 붙어 확장과 통신, owner 종료 시 포트 인수', async () => {
  const a = await startClient();
  portSeq = a.port; // 같은 포트로 두 번째 서버
  const b = await startClient();
  assert.equal(b.port, a.port);

  try {
    const hb = parse(await b.client.callTool({ name: 'get_bridge_health', arguments: {} }));
    assert.equal(hb.mode, 'peer');
    assert.equal(hb.listening, true);
    assert.equal(hb.extensionConnected, false);

    // 확장은 owner(a)에 연결
    const ext = await connectFakeExtension(a.port, (req) =>
      req.action === 'GET_STATUS'
        ? { requestId: req.requestId, success: true, data: liveStatus, timestamp: Date.now() }
        : { requestId: req.requestId, success: false, error: { code: 'NOT_IMPLEMENTED', message: 'x' }, timestamp: Date.now() }
    );
    ext.ws.send(JSON.stringify({ type: 'HEARTBEAT', status: liveStatus }));
    await new Promise((r) => setTimeout(r, 200));

    // peer(b)를 통해 요청 → owner(a) → 확장
    const st = parse(await b.client.callTool({ name: 'get_auction_status', arguments: {} }));
    assert.equal(st.dataSource, 'live');
    assert.equal(st.character.name, '테스트캐릭');
    assert.deepEqual(ext.seen, ['GET_STATUS']);
    const hb2 = parse(await b.client.callTool({ name: 'get_bridge_health', arguments: {} }));
    assert.equal(hb2.extensionConnected, true);
    assert.equal(hb2.ready, true);

    // owner 종료 → b가 포트 인수
    ext.ws.close();
    await a.client.close();
    let mode = '';
    for (let i = 0; i < 30 && mode !== 'owner'; i++) {
      await new Promise((r) => setTimeout(r, 300));
      mode = parse(await b.client.callTool({ name: 'get_bridge_health', arguments: {} })).mode;
    }
    assert.equal(mode, 'owner');

    // 확장이 재접속하면 b가 직접 처리
    const ext2 = await connectFakeExtension(b.port, (req) => ({
      requestId: req.requestId,
      success: true,
      data: liveStatus,
      timestamp: Date.now(),
    }));
    const st2 = parse(await b.client.callTool({ name: 'get_auction_status', arguments: {} }));
    assert.equal(st2.dataSource, 'live');
    ext2.ws.close();
  } finally {
    await b.client.close().catch(() => {});
    await a.client.close().catch(() => {});
  }
});

test('포트가 비면 자동으로 브릿지를 연다 (재시작 불필요)', async () => {
  const net = await import('node:net');
  const port = portSeq++;
  const sockets = new Set();
  const blocker = new net.Server((s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });
  await new Promise((r) => blocker.listen(port, '127.0.0.1', r));
  portSeq = port;
  const c = await startClient();
  try {
    const h1 = parse(await c.client.callTool({ name: 'get_bridge_health', arguments: {} }));
    assert.equal(h1.mode, 'unavailable');
    await new Promise((r) => {
      blocker.close(r);
      for (const s of sockets) s.destroy();
    });
    let mode = '';
    for (let i = 0; i < 30 && mode !== 'owner'; i++) {
      await new Promise((r) => setTimeout(r, 300));
      mode = parse(await c.client.callTool({ name: 'get_bridge_health', arguments: {} })).mode;
    }
    assert.equal(mode, 'owner');
  } finally {
    await c.client.close();
  }
});

test('검색·시세 호출 간격 유지 + HTTP 429 시 자동 재시도', async () => {
  const fx = (n) => JSON.parse(fs.readFileSync(path.join(here, '..', 'fixtures', n), 'utf8'));
  const search = fx('search.json');
  const dailyLimit = fx('daily-limit.json');
  const d = await startClient({ MAPLE_AUCTION_MIN_INTERVAL_MS: '400', MAPLE_AUCTION_RATE_LIMIT_BACKOFF_MS: '200,300' });
  const times = [];
  let limitedLeft = 0;
  const ext = await connectFakeExtension(d.port, (req) => {
    times.push({ action: req.action, at: Date.now(), kw: req.payload?.body?.filters?.keyword });
    if (limitedLeft > 0) {
      limitedLeft--;
      return { requestId: req.requestId, success: false, error: { code: 'RATE_LIMITED', message: '429' }, timestamp: Date.now() };
    }
    return { requestId: req.requestId, success: true, data: { raw: search, dailyLimit }, timestamp: Date.now() };
  });
  try {
    const h = parse(await d.client.callTool({ name: 'get_bridge_health', arguments: {} }));
    assert.equal(h.minIntervalMs, 400);

    // 동시 호출 3건 → 확장에는 400ms 이상 간격으로 도착
    await Promise.all(
      ['가', '나', '다'].map((kw) => d.client.callTool({ name: 'get_market_price', arguments: { itemName: kw } }))
    );
    const t = times.filter((x) => x.action === 'GET_MARKET_PRICE').map((x) => x.at).sort((a, b) => a - b);
    assert.equal(t.length, 3);
    assert.ok(t[1] - t[0] >= 380 && t[2] - t[1] >= 380, `간격: ${t[1] - t[0]}, ${t[2] - t[1]}`);

    // 429 두 번 후 성공 → 사용자에게는 성공
    times.length = 0;
    limitedLeft = 2;
    const ok = parse(await d.client.callTool({ name: 'search_auction_items', arguments: { itemName: '재시도 성공' } }));
    assert.equal(ok.items.length, 5);
    assert.equal(times.filter((x) => x.action === 'SEARCH_ITEMS').length, 3);

    // 계속 429 → 재시도 2회 후 RATE_LIMITED 에러 (QUOTA_EXCEEDED 아님)
    times.length = 0;
    limitedLeft = 99;
    const fail = await d.client.callTool({ name: 'search_auction_items', arguments: { itemName: '재시도 실패' } });
    assert.equal(fail.isError, true);
    assert.match(fail.content[0].text, /RATE_LIMITED/);
    assert.match(fail.content[0].text, /재시도 2회/);
    assert.equal(times.filter((x) => x.action === 'SEARCH_ITEMS').length, 3);
  } finally {
    ext.ws.close();
    await d.client.close();
  }
});

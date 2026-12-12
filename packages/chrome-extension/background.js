/**
 * Maple Auction MCP Bridge - Background Service Worker (Manifest V3)
 *
 * - 로컬 MCP 서버와 WebSocket(ws://127.0.0.1:19595/ws) 단일 채널로 통신한다.
 *   (이전 버전은 WS + HTTP 폴링을 동시에 써서 같은 요청이 두 번 실행되고 검색 횟수가 2회 차감됐다.)
 * - 20초마다 PING을 보내 서비스 워커가 유휴 종료되지 않게 한다 (Chrome 116+).
 * - 서비스 워커가 종료돼도 chrome.alarms(30초)로 깨어나 재연결한다.
 */

const BRIDGE_PORT = 19595;
const WS_URL = `ws://127.0.0.1:${BRIDGE_PORT}/ws`;
const KEEPALIVE_MS = 20000;
const RECONNECT_ALARM = 'mcp-bridge-reconnect';

const ALLOWED_ACTIONS = new Set([
  'GET_STATUS',
  'SEARCH_ITEMS',
  'GET_MARKET_PRICE',
  'GET_WISHLIST',
  'ADD_WISHLIST',
  'REMOVE_WISHLIST',
  'GET_EQUIPPED',
  'FOCUS_AND_HIGHLIGHT',
]);

let socket = null;
let latestAuctionStatus = null;
let keepaliveTimer = null;

function setConnected(value) {
  chrome.storage.local.set({ mcpBridgeConnected: value });
}

function isOpen() {
  return socket && socket.readyState === WebSocket.OPEN;
}

function sendJson(obj) {
  if (!isOpen()) return false;
  socket.send(JSON.stringify(obj));
  return true;
}

function sendHeartbeat() {
  if (latestAuctionStatus) {
    sendJson({ type: 'HEARTBEAT', status: latestAuctionStatus });
  }
}

function connect() {
  if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) {
    return;
  }

  let ws;
  try {
    ws = new WebSocket(WS_URL);
  } catch {
    socket = null;
    return;
  }
  socket = ws;

  ws.onopen = () => {
    setConnected(true);
    sendHeartbeat();
    clearInterval(keepaliveTimer);
    keepaliveTimer = setInterval(() => sendJson({ type: 'PING', t: Date.now() }), KEEPALIVE_MS);
  };

  ws.onmessage = async (event) => {
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }
    if (!msg || msg.type === 'PONG' || !msg.requestId) return;

    let response;
    try {
      response = await handleBridgeRequest(msg);
    } catch (err) {
      response = {
        requestId: msg.requestId,
        success: false,
        error: { code: 'INTERNAL_ERROR', message: String(err) },
        timestamp: Date.now(),
      };
    }
    // 응답 도중 재연결됐다면 현재 소켓으로 전송 (서버는 requestId로 매칭)
    sendJson(response);
  };

  ws.onclose = () => {
    if (socket === ws) {
      socket = null;
      clearInterval(keepaliveTimer);
      keepaliveTimer = null;
      setConnected(false);
    }
  };

  ws.onerror = () => {
    // onclose가 뒤따라 호출됨
  };
}

/**
 * 열려 있는 메이플 옥션 탭 찾기
 * 우선순위: 로그인된 /buy 탭 > 활성 탭 > /buy 탭 > 첫 번째 탭
 */
async function findMapleAuctionTab() {
  const tabs = await chrome.tabs.query({ url: 'https://auction.maplestory.nexon.com/*' });
  if (!tabs || tabs.length === 0) return null;
  return (
    tabs.find((t) => t.url && t.url.includes('/buy') && latestAuctionStatus?.loggedIn) ||
    tabs.find((t) => t.active) ||
    tabs.find((t) => t.url && t.url.includes('/buy')) ||
    tabs[0]
  );
}

function errorResponse(requestId, code, message) {
  return { requestId, success: false, error: { code, message }, timestamp: Date.now() };
}

/**
 * MCP 서버 요청 검증 후 옥션 탭의 content script로 전달
 */
async function handleBridgeRequest(request) {
  const { requestId, action, payload } = request;

  if (!ALLOWED_ACTIONS.has(action)) {
    return errorResponse(requestId, 'FORBIDDEN_ACTION', `[보안 차단] 허용되지 않은 브릿지 액션입니다: ${action}`);
  }

  let tab = await findMapleAuctionTab();
  if (!tab && action === 'FOCUS_AND_HIGHLIGHT') {
    tab = await chrome.tabs.create({ url: 'https://auction.maplestory.nexon.com/buy', active: true });
    await waitForTabComplete(tab.id, 10000);
  }

  if (!tab || !tab.id) {
    return errorResponse(
      requestId,
      'TAB_NOT_FOUND',
      '크롬에 열려 있는 메이플 옥션(https://auction.maplestory.nexon.com/buy) 탭이 없습니다. 탭을 열고 로그인하세요.'
    );
  }

  if (action === 'FOCUS_AND_HIGHLIGHT') {
    await chrome.tabs.update(tab.id, { active: true });
    if (tab.windowId) await chrome.windows.update(tab.windowId, { focused: true });
  }

  return new Promise((resolve) => {
    chrome.tabs.sendMessage(
      tab.id,
      { type: 'MCP_BRIDGE_REQUEST', request: { requestId, action, payload } },
      (response) => {
        if (chrome.runtime.lastError || !response) {
          resolve(
            errorResponse(
              requestId,
              'NETWORK_ERROR',
              (chrome.runtime.lastError?.message || '응답 없음') +
                ' — 옥션 탭과 통신할 수 없습니다. 확장 설치/업데이트 후에는 옥션 페이지를 새로고침(F5)해야 합니다.'
            )
          );
          return;
        }
        resolve(response);
      }
    );
  });
}

function waitForTabComplete(tabId, timeoutMs) {
  return new Promise((resolve) => {
    const timer = setTimeout(done, timeoutMs);
    function listener(id, info) {
      if (id === tabId && info.status === 'complete') done();
    }
    function done() {
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(listener);
      resolve();
    }
    chrome.tabs.onUpdated.addListener(listener);
  });
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === 'AUCTION_STATUS_HEARTBEAT' && msg.status) {
    // 비로그인 탭이 로그인된 /buy 탭의 캐릭터 정보를 덮어쓰지 않도록 보호
    const incomingHasChar = Boolean(msg.status.character && msg.status.character.level > 0);
    const existingHasChar = Boolean(latestAuctionStatus?.character && latestAuctionStatus.character.level > 0);
    const existingAgeMs = latestAuctionStatus?.lastUpdated
      ? Date.now() - new Date(latestAuctionStatus.lastUpdated).getTime()
      : Infinity;

    if (incomingHasChar || !existingHasChar || existingAgeMs > 10000) {
      latestAuctionStatus = msg.status;
      chrome.storage.local.set({ latestAuctionStatus });
    }

    if (isOpen()) sendHeartbeat();
    else connect();
    sendResponse({ ok: true });
    return false;
  }

  if (msg?.type === 'GET_POPUP_STATE') {
    sendResponse({ mcpBridgeConnected: Boolean(isOpen()), latestAuctionStatus, wsUrl: WS_URL });
    return false;
  }

  return false;
});

chrome.alarms.create(RECONNECT_ALARM, { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === RECONNECT_ALARM) connect();
});
chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener(connect);

connect();

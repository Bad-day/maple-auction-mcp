/**
 * Maple Auction MCP Bridge - MAIN world API executor
 * 실행 대상: https://auction.maplestory.nexon.com/*
 *
 * 1. 페이지가 보내는 웹 옥션 API 요청에서 세션 컨텍스트를 수집한다.
 *    - accountId / worldId / characterId (쿼리스트링·JSON 바디)
 *    - x-client-version / x-device-id / x-platform 헤더
 * 2. content.js 요청을 받아, 화이트리스트에 있는 조회·찜 API만 페이지 세션(쿠키)으로 직접 호출한다.
 *    임의 URL/메서드 호출 경로는 없다. 구매·판매 엔드포인트는 호출할 방법이 없다.
 *
 * 월드 간(MAIN ↔ ISOLATED) 메시지는 JSON 문자열로 주고받는다.
 */
(function () {
  if (window.__MAPLE_AUCTION_MCP_INTERCEPTOR_INSTALLED__) return;
  window.__MAPLE_AUCTION_MCP_INTERCEPTOR_INSTALLED__ = true;

  const API_ORIGIN = 'https://api.mskr.nexon.com';
  const API_BASE = `${API_ORIGIN}/v1/market/web`;
  const CAPTURE_HEADERS = ['x-client-version', 'x-device-id', 'x-platform'];

  const ctx = {
    accountId: null,
    worldId: null,
    characterId: null,
    headers: {},
    updatedAt: null,
  };
  const capturedEndpoints = new Set();

  const originalFetch = window.fetch.bind(window);

  // -------------------------------------------------------------------------
  // 1. 세션 컨텍스트 수집
  // -------------------------------------------------------------------------

  function setNum(key, value) {
    if (value === undefined || value === null || value === '') return;
    const n = Number(value);
    if (Number.isFinite(n) && n > 0) {
      ctx[key] = n;
      ctx.updatedAt = Date.now();
    }
  }

  function absorbParams(obj) {
    if (!obj) return;
    setNum('accountId', obj.accountId);
    setNum('worldId', obj.worldId ?? obj.gameWorldId);
    setNum('characterId', obj.characterId);
  }

  function absorbHeaders(entries) {
    for (const [k, v] of entries) {
      const key = String(k).toLowerCase();
      if (CAPTURE_HEADERS.includes(key) && v) ctx.headers[key] = String(v);
    }
  }

  function observeRequest(method, url, bodyText) {
    let u;
    try {
      u = new URL(url, location.href);
    } catch {
      return;
    }
    if (u.origin !== API_ORIGIN) return;
    capturedEndpoints.add(`${String(method || 'GET').toUpperCase()} ${u.pathname}`);

    absorbParams(Object.fromEntries(u.searchParams.entries()));
    // /v1/accounts/{accountId}/gameWorlds/{worldId}/...
    const m = u.pathname.match(/\/accounts\/(\d+)\/gameWorlds\/(\d+)/);
    if (m) {
      setNum('accountId', m[1]);
      setNum('worldId', m[2]);
    }
    if (bodyText && typeof bodyText === 'string' && bodyText[0] === '{') {
      try {
        absorbParams(JSON.parse(bodyText));
      } catch {
        // ignore
      }
    }
  }

  // fetch 후킹 (관찰만, 동작 변경 없음)
  window.fetch = function (input, init) {
    try {
      const url = typeof input === 'string' ? input : input?.url || '';
      const method = init?.method || input?.method || 'GET';
      observeRequest(method, url, typeof init?.body === 'string' ? init.body : '');
      const h = init?.headers;
      if (h) absorbHeaders(h instanceof Headers ? h.entries() : Object.entries(h));
    } catch {
      // ignore
    }
    return originalFetch(input, init);
  };

  // XHR 후킹 (웹 옥션은 XHR 사용)
  const origOpen = XMLHttpRequest.prototype.open;
  const origSend = XMLHttpRequest.prototype.send;
  const origSetHeader = XMLHttpRequest.prototype.setRequestHeader;

  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    this.__mcpMethod = method;
    this.__mcpUrl = url;
    return origOpen.call(this, method, url, ...rest);
  };
  XMLHttpRequest.prototype.setRequestHeader = function (name, value) {
    try {
      if (String(this.__mcpUrl || '').includes('api.mskr.nexon.com')) absorbHeaders([[name, value]]);
    } catch {
      // ignore
    }
    return origSetHeader.call(this, name, value);
  };
  XMLHttpRequest.prototype.send = function (body) {
    try {
      observeRequest(this.__mcpMethod, this.__mcpUrl, typeof body === 'string' ? body : '');
    } catch {
      // ignore
    }
    return origSend.call(this, body);
  };

  // -------------------------------------------------------------------------
  // 2. 화이트리스트 API 실행기
  // -------------------------------------------------------------------------

  function requireCtx(...keys) {
    const missing = keys.filter((k) => !ctx[k]);
    if (missing.length) {
      const err = new Error(
        `웹 옥션 세션 정보(${missing.join(', ')})를 아직 확보하지 못했습니다. 옥션 페이지를 새로고침(F5)하고 로그인 상태를 확인하세요.`
      );
      err.code = 'NOT_LOGGED_IN';
      throw err;
    }
  }

  function searchBody(p) {
    const b = p?.body || {};
    return {
      worldId: ctx.worldId,
      accountId: ctx.accountId,
      page: b.page ?? 1,
      limit: b.limit ?? 20,
      sortType: b.sortType,
      filters: b.filters || {},
      saveRecentKeyword: false,
      characterId: ctx.characterId,
    };
  }

  function wishlistQuery() {
    return { accountId: ctx.accountId, gameWorldId: ctx.worldId, characterId: ctx.characterId };
  }

  function requireTrade(p) {
    const tradeSn = String(p?.tradeSn || '');
    const subIdx = Number(p?.subIdx);
    if (!/^[A-Za-z0-9_-]{10,}$/.test(tradeSn) || !Number.isInteger(subIdx) || subIdx < 0) {
      throw new Error('찜 대상 매물 식별자(tradeSn/subIdx)가 올바르지 않습니다.');
    }
    return { tradeSn, subIdx };
  }

  /** 허용 작업 → 요청 정의. 여기에 없는 호출은 실행할 수 없다. */
  const OPS = {
    DAILY_LIMIT: () => ({ method: 'GET', path: '/daily-limit' }),
    CHARACTER_INFO: () => {
      requireCtx('accountId', 'worldId', 'characterId');
      return {
        method: 'GET',
        path: '/character-info',
        query: { accountId: ctx.accountId, worldId: ctx.worldId, characterId: ctx.characterId },
      };
    },
    SEARCH_ACTIVE: (p) => {
      requireCtx('accountId', 'worldId', 'characterId');
      return { method: 'POST', path: '/items/searches/tool-tip', body: searchBody(p) };
    },
    SEARCH_SOLD: (p) => {
      requireCtx('accountId', 'worldId', 'characterId');
      return { method: 'POST', path: '/items/searches/sold/tool-tip', body: searchBody(p) };
    },
    INVENTORY_EQUIPPED: () => {
      requireCtx('accountId', 'worldId', 'characterId');
      return { method: 'GET', path: '/inventory/equipped', query: wishlistQuery() };
    },
    WISHLIST_GET: () => {
      requireCtx('accountId', 'worldId', 'characterId');
      return { method: 'GET', path: '/wishlists', query: wishlistQuery() };
    },
    WISHLIST_ADD: (p) => {
      requireCtx('accountId', 'worldId');
      const t = requireTrade(p);
      return {
        method: 'POST',
        path: '/wishlists',
        body: { accountId: ctx.accountId, gameWorldId: ctx.worldId, tradeSn: t.tradeSn, subIdx: t.subIdx },
      };
    },
    WISHLIST_REMOVE: (p) => {
      requireCtx('accountId', 'worldId');
      const t = requireTrade(p);
      return {
        method: 'DELETE',
        path: '/wishlists',
        query: { accountId: ctx.accountId, gameWorldId: ctx.worldId, tradeSn: t.tradeSn, subIdx: t.subIdx },
      };
    },
  };

  async function callApi(op, payload) {
    const def = OPS[op];
    if (!def) throw new Error(`허용되지 않은 API 작업입니다: ${op}`);
    const spec = def(payload);

    const url = new URL(API_BASE + spec.path);
    for (const [k, v] of Object.entries(spec.query || {})) {
      if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
    }
    const headers = { accept: 'application/json, text/plain, */*', ...ctx.headers };
    if (!headers['x-platform']) headers['x-platform'] = 'PC_WEB';
    if (spec.body) headers['content-type'] = 'application/json';

    const res = await originalFetch(url.toString(), {
      method: spec.method,
      credentials: 'include',
      headers,
      body: spec.body ? JSON.stringify(spec.body) : undefined,
    });
    const text = await res.text();
    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }
    }
    return { ok: res.ok, status: res.status, data, errorText: res.ok ? undefined : text.slice(0, 500) };
  }

  window.addEventListener('MAPLE_AUCTION_BRIDGE_EXEC', async (event) => {
    let req;
    try {
      req = JSON.parse(event.detail);
    } catch {
      return;
    }
    if (!req?.requestId) return;

    const reply = (result) => {
      window.dispatchEvent(
        new CustomEvent('MAPLE_AUCTION_BRIDGE_RESULT', { detail: JSON.stringify({ requestId: req.requestId, ...result }) })
      );
    };

    try {
      if (req.op === 'GET_CONTEXT') {
        reply({
          ok: true,
          data: {
            hasAccountId: Boolean(ctx.accountId),
            hasWorldId: Boolean(ctx.worldId),
            hasCharacterId: Boolean(ctx.characterId),
            capturedHeaders: Object.keys(ctx.headers),
            capturedEndpoints: Array.from(capturedEndpoints),
            updatedAt: ctx.updatedAt,
          },
        });
        return;
      }
      reply(await callApi(req.op, req.payload));
    } catch (err) {
      reply({ ok: false, status: 0, code: err?.code || 'INTERNAL_ERROR', errorText: String(err?.message || err) });
    }
  });
})();

import * as http from 'node:http';
import * as crypto from 'node:crypto';
import type { Duplex } from 'node:stream';
import { WebSocketServer, WebSocket } from 'ws';
import {
  AllowedBridgeAction,
  assertAllowedBridgeAction,
  AuctionStatus,
  BridgeRequest,
  BridgeResponse,
} from '@maple-auction/shared';
import { DemoBridge } from './demo-bridge.js';
import { log } from './log.js';

interface PendingRequest {
  resolve: (resp: BridgeResponse<any>) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export type DataSource = 'live' | 'demo';

/**
 * owner       : 이 프로세스가 브릿지 포트를 열고 확장과 직접 통신
 * peer        : 다른 MCP 서버 프로세스가 포트를 가지고 있어, 그 프로세스를 거쳐 확장과 통신
 * unavailable : 포트를 다른 프로그램이 사용 중 (주기적으로 재시도)
 * starting    : 시작/재연결 중
 */
export type BridgeMode = 'owner' | 'peer' | 'unavailable' | 'starting';

export interface BridgeHealth {
  port: number;
  mode: BridgeMode;
  listening: boolean;
  listenError: string | null;
  extensionConnected: boolean;
  extensionOrigin: string | null;
  lastHeartbeatAgeSec: number | null;
  lastStatus: AuctionStatus | null;
  demoMode: boolean;
  pendingRequests: number;
  peerCount: number;
  /** 검색·시세 최소 호출 간격 (ms) */
  minIntervalMs: number;
}

interface StatusMessage {
  type: 'STATUS';
  extensionConnected: boolean;
  extensionOrigin: string | null;
  lastStatus: AuctionStatus | null;
  lastHeartbeatAt: number;
}

const RETRY_MS = 3000;

function parseMsList(v: string | undefined, fallback: number[]): number[] {
  if (!v) return fallback;
  const list = v.split(',').map((x) => Number(x.trim())).filter((x) => Number.isFinite(x) && x >= 0);
  return list.length ? list : fallback;
}

/**
 * 웹 옥션 검색·시세 호출 최소 간격.
 * 실측: 1.2초 간격 연속 호출에서 HTTP 429 발생 → 기본 3초. MAPLE_AUCTION_MIN_INTERVAL_MS 로 조정 가능.
 */
const DEFAULT_MIN_INTERVAL_MS = 3000;
/** HTTP 429 수신 시 재시도 대기 (최대 재시도 횟수 = 목록 길이). 실측: 약 10초 후 재시도 성공 */
const DEFAULT_RATE_LIMIT_BACKOFF_MS = [5000, 10000];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * MCP 서버 ↔ 크롬(웨일 등 Chromium) 확장 브릿지.
 *
 * - 확장 채널: ws://127.0.0.1:<port>/ws, chrome-extension:// Origin만 허용.
 * - 같은 PC에서 MCP 서버가 여러 개 실행돼도 동작한다. (Claude 앱은 대화/세션별로 서버를 여러 개 띄울 수 있음)
 *   먼저 포트를 잡은 프로세스가 owner, 나머지는 /peer 로 owner에 붙어 요청을 중계한다.
 *   /peer 는 Origin 헤더가 없는 로컬 연결만 허용 (브라우저 페이지는 항상 Origin을 보내므로 접근 불가).
 *   owner가 종료되면 peer 중 하나가 포트를 이어받는다.
 * - 확장 미연결 시 기본은 에러. MAPLE_AUCTION_DEMO_MODE=true 일 때만 데모 응답.
 */
export class LocalBridgeServer {
  private mode: BridgeMode = 'starting';
  private stopped = false;
  private retryTimer: NodeJS.Timeout | null = null;
  private listenError: string | null = null;

  // owner 상태
  private httpServer: http.Server | null = null;
  private extWss: WebSocketServer | null = null;
  private peerWss: WebSocketServer | null = null;
  private client: WebSocket | null = null;
  private clientOrigin: string | null = null;
  private clientAlive = false;
  private keepaliveTimer: NodeJS.Timeout | null = null;
  private pending = new Map<string, PendingRequest>();
  private peers = new Set<WebSocket>();
  private lastStatus: AuctionStatus | null = null;
  private lastHeartbeatAt = 0;
  /** 다음 검색·시세 호출이 가능한 시각 (모든 peer 요청 포함 전역) */
  private nextAllowedAt = 0;

  // peer 상태
  private ownerSocket: WebSocket | null = null;
  private peerPending = new Map<string, PendingRequest>();
  private remote: StatusMessage | null = null;

  private readonly demo = new DemoBridge();
  /** 넥슨 웹 옥션 과호출 방지용 최소 간격 (검색/시세) — owner에서 모든 peer 요청까지 합쳐 적용 */
  private readonly minIntervalMs = Number(process.env.MAPLE_AUCTION_MIN_INTERVAL_MS) || DEFAULT_MIN_INTERVAL_MS;
  private readonly rateLimitBackoffMs = parseMsList(
    process.env.MAPLE_AUCTION_RATE_LIMIT_BACKOFF_MS,
    DEFAULT_RATE_LIMIT_BACKOFF_MS
  );

  constructor(
    private readonly port = Number(process.env.MAPLE_AUCTION_BRIDGE_PORT || 19595),
    private readonly demoMode = process.env.MAPLE_AUCTION_DEMO_MODE === 'true',
    private readonly allowedExtensionId = process.env.MAPLE_AUCTION_EXTENSION_ID?.trim() || null
  ) {}

  // -------------------------------------------------------------------------
  // 시작 / 종료 / 재시도
  // -------------------------------------------------------------------------

  public async start(): Promise<void> {
    this.stopped = false;
    await this.establish();
  }

  public async stop(): Promise<void> {
    this.stopped = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.rejectAll(this.pending, new Error('MCP 서버가 종료되었습니다.'));
    this.rejectAll(this.peerPending, new Error('MCP 서버가 종료되었습니다.'));
    this.ownerSocket?.terminate();
    this.ownerSocket = null;
    await this.closeOwner();
    this.mode = 'starting';
  }

  private async establish(): Promise<void> {
    if (this.stopped) return;
    if (await this.tryBecomeOwner()) return;
    if (await this.tryConnectAsPeer()) return;
    this.mode = 'unavailable';
    this.listenError = `브릿지 포트 127.0.0.1:${this.port}를 다른 프로그램이 사용 중입니다. 이전 Python 서버 등 다른 프로그램을 종료하세요 (포트가 비면 자동으로 다시 연결합니다). 포트를 바꾸려면 MAPLE_AUCTION_BRIDGE_PORT 환경변수와 확장 프로그램의 BRIDGE_PORT를 함께 변경해야 합니다.`;
    this.scheduleRetry();
  }

  private scheduleRetry(): void {
    if (this.stopped || this.retryTimer) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.establish();
    }, RETRY_MS);
    this.retryTimer.unref();
  }

  // -------------------------------------------------------------------------
  // owner 모드
  // -------------------------------------------------------------------------

  private async tryBecomeOwner(): Promise<boolean> {
    const server = http.createServer((req, res) => this.handleHttp(req, res));
    const extWss = new WebSocketServer({ noServer: true });
    const peerWss = new WebSocketServer({ noServer: true });

    server.on('upgrade', (req, socket, head) => this.handleUpgrade(req, socket, head, extWss, peerWss));
    extWss.on('connection', (ws, req) => this.onExtensionConnection(ws, req.headers.origin ?? null));
    peerWss.on('connection', (ws) => this.onPeerConnection(ws));

    const ok = await new Promise<boolean>((resolve) => {
      const onError = (err: NodeJS.ErrnoException) => {
        if (err.code !== 'EADDRINUSE') log(`브릿지 서버 시작 실패: ${err.message}`);
        resolve(false);
      };
      server.once('error', onError);
      server.listen(this.port, '127.0.0.1', () => {
        server.off('error', onError);
        resolve(true);
      });
    });

    if (!ok) {
      extWss.close();
      peerWss.close();
      return false;
    }

    server.on('error', (err) => log(`브릿지 서버 오류: ${err.message}`));
    this.httpServer = server;
    this.extWss = extWss;
    this.peerWss = peerWss;
    this.mode = 'owner';
    this.listenError = null;
    this.keepaliveTimer = setInterval(() => this.keepalive(), 20000);
    this.keepaliveTimer.unref();
    log(`브릿지 대기 중 (owner): ws://127.0.0.1:${this.port}/ws (demoMode=${this.demoMode})`);
    return true;
  }

  private async closeOwner(): Promise<void> {
    if (this.keepaliveTimer) clearInterval(this.keepaliveTimer);
    this.keepaliveTimer = null;
    this.client?.terminate();
    this.client = null;
    for (const p of this.peers) p.terminate();
    this.peers.clear();
    await new Promise<void>((r) => (this.extWss ? this.extWss.close(() => r()) : r()));
    await new Promise<void>((r) => (this.peerWss ? this.peerWss.close(() => r()) : r()));
    await new Promise<void>((r) => (this.httpServer ? this.httpServer.close(() => r()) : r()));
    this.httpServer = null;
    this.extWss = null;
    this.peerWss = null;
  }

  private handleUpgrade(
    req: http.IncomingMessage,
    socket: Duplex,
    head: Buffer,
    extWss: WebSocketServer,
    peerWss: WebSocketServer
  ): void {
    const path = (req.url ?? '').split('?')[0];
    const origin = req.headers.origin;
    const reject = (code: number, msg: string) => {
      socket.write(`HTTP/1.1 ${code} ${msg}\r\nConnection: close\r\n\r\n`);
      socket.destroy();
    };

    if (path === '/ws') {
      if (!this.isAllowedOrigin(origin)) {
        log(`확장 연결 거부: 허용되지 않은 Origin "${origin}"`);
        return reject(403, 'Forbidden');
      }
      extWss.handleUpgrade(req, socket, head, (ws) => extWss.emit('connection', ws, req));
      return;
    }

    if (path === '/peer') {
      const addr = req.socket.remoteAddress ?? '';
      const loopback = addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
      if (origin || !loopback) return reject(403, 'Forbidden');
      peerWss.handleUpgrade(req, socket, head, (ws) => peerWss.emit('connection', ws, req));
      return;
    }

    reject(404, 'Not Found');
  }

  private isAllowedOrigin(origin: string | undefined): boolean {
    if (!origin || !origin.startsWith('chrome-extension://')) return false;
    if (!this.allowedExtensionId) return true;
    return origin === `chrome-extension://${this.allowedExtensionId}`;
  }

  private onExtensionConnection(ws: WebSocket, origin: string | null): void {
    if (this.client && this.client !== ws) {
      log('새 확장 연결이 들어와 이전 연결을 교체합니다.');
      const old = this.client;
      this.client = null;
      old.close(4000, 'replaced');
      this.rejectAll(this.pending, new Error('확장 연결이 교체되어 요청이 취소되었습니다. 다시 시도하세요.'));
    }
    this.client = ws;
    this.clientOrigin = origin;
    this.clientAlive = true;
    log(`확장 프로그램 연결됨 (${origin})`);
    this.broadcastStatus();

    ws.on('pong', () => {
      this.clientAlive = true;
    });

    ws.on('message', (raw) => {
      this.clientAlive = true;
      let msg: any;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (msg?.type === 'PING') {
        ws.send(JSON.stringify({ type: 'PONG', t: Date.now() }));
        return;
      }
      if (msg?.type === 'HEARTBEAT') {
        if (msg.status) this.lastStatus = msg.status as AuctionStatus;
        this.lastHeartbeatAt = Date.now();
        this.broadcastStatus();
        return;
      }
      if (typeof msg?.requestId === 'string') {
        this.resolveFrom(this.pending, msg.requestId, msg as BridgeResponse<any>);
      }
    });

    ws.on('close', () => {
      if (this.client === ws) {
        this.client = null;
        this.clientOrigin = null;
        log('확장 프로그램 연결 종료');
        this.rejectAll(this.pending, new Error('처리 중 확장 프로그램 연결이 끊어졌습니다. 다시 시도하세요.'));
        this.broadcastStatus();
      }
    });
    ws.on('error', (err) => log(`확장 WebSocket 오류: ${err.message}`));
  }

  private onPeerConnection(ws: WebSocket): void {
    this.peers.add(ws);
    log(`다른 MCP 서버 프로세스가 브릿지에 연결됨 (peer ${this.peers.size}개)`);
    ws.send(JSON.stringify(this.statusMessage()));

    ws.on('message', async (raw) => {
      let msg: any;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (msg?.type !== 'PEER_REQUEST' || typeof msg.id !== 'string') return;
      try {
        const response = await this.sendAsOwner(msg.action, msg.payload, Number(msg.timeoutMs) || 15000);
        ws.send(JSON.stringify({ type: 'PEER_RESPONSE', id: msg.id, response }));
      } catch (err) {
        ws.send(
          JSON.stringify({ type: 'PEER_RESPONSE', id: msg.id, error: err instanceof Error ? err.message : String(err) })
        );
      }
    });
    ws.on('close', () => this.peers.delete(ws));
    ws.on('error', () => this.peers.delete(ws));
  }

  private statusMessage(): StatusMessage {
    return {
      type: 'STATUS',
      extensionConnected: this.ownerExtensionConnected(),
      extensionOrigin: this.clientOrigin,
      lastStatus: this.lastStatus,
      lastHeartbeatAt: this.lastHeartbeatAt,
    };
  }

  private broadcastStatus(): void {
    if (this.peers.size === 0) return;
    const text = JSON.stringify(this.statusMessage());
    for (const p of this.peers) if (p.readyState === WebSocket.OPEN) p.send(text);
  }

  private ownerExtensionConnected(): boolean {
    return this.client !== null && this.client.readyState === WebSocket.OPEN;
  }

  /**
   * 확장으로 요청 전송 + HTTP 429(호출 간격 제한) 시 대기 후 재시도.
   * 429 대기 시간은 전역 nextAllowedAt 에도 반영해 다른 요청(peer 포함)도 함께 늦춘다.
   */
  private async sendAsOwner<TResult>(
    action: AllowedBridgeAction,
    payload: unknown,
    timeoutMs: number
  ): Promise<BridgeResponse<TResult>> {
    for (let attempt = 0; ; attempt++) {
      const resp = await this.sendOnceAsOwner<TResult>(action, payload, timeoutMs);
      if (resp.success || resp.error?.code !== 'RATE_LIMITED' || attempt >= this.rateLimitBackoffMs.length) {
        if (!resp.success && resp.error?.code === 'RATE_LIMITED') {
          resp.error.message += ` (자동 재시도 ${attempt}회 후에도 제한됨)`;
        }
        return resp;
      }
      const wait = this.rateLimitBackoffMs[attempt];
      log(`웹 옥션 호출 간격 제한(429) → ${wait}ms 후 재시도 (${attempt + 1}/${this.rateLimitBackoffMs.length}, action=${action})`);
      this.nextAllowedAt = Math.max(this.nextAllowedAt, Date.now() + wait);
      await sleep(wait);
    }
  }

  private async sendOnceAsOwner<TResult>(
    action: AllowedBridgeAction,
    payload: unknown,
    timeoutMs: number
  ): Promise<BridgeResponse<TResult>> {
    assertAllowedBridgeAction(action);
    if (!this.ownerExtensionConnected()) {
      if (this.demoMode) return this.demo.handle<TResult>(action, payload);
      throw new Error(this.unavailableMessage());
    }
    if (action === 'SEARCH_ITEMS' || action === 'GET_MARKET_PRICE') {
      await this.enforceRateLimit();
    }
    const requestId = crypto.randomUUID();
    const request: BridgeRequest<unknown> = { requestId, action, payload, timestamp: Date.now() };
    const client = this.client!;

    return new Promise<BridgeResponse<TResult>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(
          new Error(
            `확장 응답 시간 초과 (${timeoutMs}ms, action=${action}). 옥션 탭(https://auction.maplestory.nexon.com/buy)이 열려 있고 로그인되어 있는지, 확장 설치 후 페이지를 새로고침(F5)했는지 확인하세요.`
          )
        );
      }, timeoutMs);
      this.pending.set(requestId, { resolve, reject, timer });
      client.send(JSON.stringify(request), (err) => {
        if (err) {
          clearTimeout(timer);
          this.pending.delete(requestId);
          reject(new Error(`확장 프로그램으로 요청 전송 실패: ${err.message}`));
        }
      });
    });
  }

  private keepalive(): void {
    const ws = this.client;
    if (!ws) return;
    if (!this.clientAlive) {
      log('확장 응답 없음 → 연결 종료');
      ws.terminate();
      return;
    }
    this.clientAlive = false;
    try {
      ws.ping();
    } catch {
      // ignore
    }
  }

  /** 검색·시세 호출을 전역 큐처럼 minIntervalMs 간격으로 배치 (동시 요청도 순서대로 간격 유지) */
  private async enforceRateLimit(): Promise<void> {
    const now = Date.now();
    const slot = Math.max(now, this.nextAllowedAt);
    this.nextAllowedAt = slot + this.minIntervalMs;
    if (slot > now) await sleep(slot - now);
  }

  /** 진단용: GET http://127.0.0.1:<port>/health */
  private handleHttp(req: http.IncomingMessage, res: http.ServerResponse): void {
    if (req.method === 'GET' && (req.url === '/health' || req.url === '/')) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          service: 'maple-auction-mcp-bridge',
          listening: true,
          extensionConnected: this.ownerExtensionConnected(),
          lastHeartbeatAgeSec: this.lastHeartbeatAt ? Math.round((Date.now() - this.lastHeartbeatAt) / 1000) : null,
          demoMode: this.demoMode,
          peerCount: this.peers.size,
        })
      );
      return;
    }
    res.writeHead(404);
    res.end();
  }

  // -------------------------------------------------------------------------
  // peer 모드
  // -------------------------------------------------------------------------

  private tryConnectAsPeer(): Promise<boolean> {
    return new Promise((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${this.port}/peer`);
      let settled = false;
      const settle = (v: boolean) => {
        if (!settled) {
          settled = true;
          resolve(v);
        }
      };
      const timer = setTimeout(() => {
        ws.terminate();
        settle(false);
      }, 3000);

      ws.on('open', () => {
        clearTimeout(timer);
        this.ownerSocket = ws;
        this.mode = 'peer';
        this.listenError = null;
        log(`다른 MCP 서버 프로세스가 브릿지 포트를 사용 중 → 해당 프로세스를 거쳐 확장과 통신 (peer)`);
        settle(true);
      });
      ws.on('message', (raw) => {
        let msg: any;
        try {
          msg = JSON.parse(raw.toString());
        } catch {
          return;
        }
        if (msg?.type === 'STATUS') {
          this.remote = msg as StatusMessage;
        } else if (msg?.type === 'PEER_RESPONSE' && typeof msg.id === 'string') {
          const p = this.peerPending.get(msg.id);
          if (!p) return;
          clearTimeout(p.timer);
          this.peerPending.delete(msg.id);
          if (msg.error) p.reject(new Error(msg.error));
          else p.resolve(msg.response);
        }
      });
      ws.on('error', () => {
        clearTimeout(timer);
        settle(false);
      });
      ws.on('close', () => {
        clearTimeout(timer);
        settle(false);
        if (this.ownerSocket === ws) {
          this.ownerSocket = null;
          this.remote = null;
          this.mode = 'starting';
          this.rejectAll(this.peerPending, new Error('브릿지를 맡은 MCP 서버 프로세스가 종료되었습니다. 잠시 후 다시 시도하세요.'));
          log('owner 프로세스 연결 종료 → 브릿지 포트 인수 시도');
          if (!this.stopped) {
            // 즉시 한 번 시도 후, 실패하면 재시도 루프
            void this.establish();
          }
        }
      });
    });
  }

  private sendAsPeer<TResult>(
    action: AllowedBridgeAction,
    payload: unknown,
    timeoutMs: number
  ): Promise<BridgeResponse<TResult>> {
    const ws = this.ownerSocket!;
    const id = crypto.randomUUID();
    return new Promise<BridgeResponse<TResult>>((resolve, reject) => {
      // owner 측 호출 간격 대기·429 재시도 시간을 고려해 여유를 둔다
      const budget = timeoutMs * (this.rateLimitBackoffMs.length + 1) +
        this.rateLimitBackoffMs.reduce((a, b) => a + b, 0) + 30000;
      const timer = setTimeout(() => {
        this.peerPending.delete(id);
        reject(new Error(`브릿지 응답 시간 초과 (action=${action})`));
      }, budget);
      this.peerPending.set(id, { resolve, reject, timer });
      ws.send(JSON.stringify({ type: 'PEER_REQUEST', id, action, payload, timeoutMs }), (err) => {
        if (err) {
          clearTimeout(timer);
          this.peerPending.delete(id);
          reject(new Error(`브릿지 프로세스로 요청 전송 실패: ${err.message}`));
        }
      });
    });
  }

  // -------------------------------------------------------------------------
  // 공개 API
  // -------------------------------------------------------------------------

  public isExtensionConnected(): boolean {
    if (this.mode === 'owner') return this.ownerExtensionConnected();
    if (this.mode === 'peer') return Boolean(this.remote?.extensionConnected);
    return false;
  }

  public isDemoMode(): boolean {
    return this.demoMode;
  }

  /** 다음 sendAction 호출이 어디서 응답을 받게 되는지 */
  public currentDataSource(): DataSource | null {
    if (this.isExtensionConnected()) return 'live';
    if (this.demoMode) return 'demo';
    return null;
  }

  public getLastStatus(): AuctionStatus | null {
    if (this.mode === 'peer') return this.remote?.lastStatus ?? null;
    return this.lastStatus;
  }

  public getHealth(): BridgeHealth {
    const isPeer = this.mode === 'peer';
    const hb = isPeer ? (this.remote?.lastHeartbeatAt ?? 0) : this.lastHeartbeatAt;
    return {
      port: this.port,
      mode: this.mode,
      listening: this.mode === 'owner' || this.mode === 'peer',
      listenError: this.listenError,
      extensionConnected: this.isExtensionConnected(),
      extensionOrigin: isPeer ? (this.remote?.extensionOrigin ?? null) : this.clientOrigin,
      lastHeartbeatAgeSec: hb ? Math.round((Date.now() - hb) / 1000) : null,
      lastStatus: this.getLastStatus(),
      demoMode: this.demoMode,
      pendingRequests: this.pending.size + this.peerPending.size,
      peerCount: this.peers.size,
      minIntervalMs: this.minIntervalMs,
    };
  }

  /**
   * 확장으로 명령 전송 (화이트리스트 검증 필수)
   */
  public async sendAction<TPayload, TResult>(
    action: AllowedBridgeAction,
    payload: TPayload,
    timeoutMs = 15000
  ): Promise<BridgeResponse<TResult>> {
    assertAllowedBridgeAction(action);

    if (this.mode === 'owner') return this.sendAsOwner<TResult>(action, payload, timeoutMs);

    if (this.mode === 'peer' && this.ownerSocket?.readyState === WebSocket.OPEN) {
      if (!this.remote?.extensionConnected && this.demoMode) return this.demo.handle<TResult>(action, payload);
      // 확장 미연결이어도 owner에게 보내면 owner가 원인 메시지를 돌려준다
      return this.sendAsPeer<TResult>(action, payload, timeoutMs);
    }

    if (this.demoMode) return this.demo.handle<TResult>(action, payload);
    throw new Error(this.listenError ?? '브릿지를 준비하는 중입니다. 몇 초 후 다시 시도하세요.');
  }

  private unavailableMessage(): string {
    return '브라우저 확장 프로그램이 MCP 브릿지에 연결되어 있지 않습니다. (1) 크롬/웨일에 "Maple Auction MCP Bridge" 확장이 로드되어 있고 옥션 사이트 접근이 허용되어 있는지, (2) https://auction.maplestory.nexon.com/buy 탭이 열려 있고 로그인되어 있는지 확인하세요. 확장은 최대 30초 안에 자동으로 재연결합니다.';
  }

  private resolveFrom(map: Map<string, PendingRequest>, id: string, resp: BridgeResponse<any>): void {
    const p = map.get(id);
    if (!p) return;
    clearTimeout(p.timer);
    map.delete(id);
    p.resolve(resp);
  }

  private rejectAll(map: Map<string, PendingRequest>, err: Error): void {
    for (const [id, p] of map) {
      clearTimeout(p.timer);
      p.reject(err);
      map.delete(id);
    }
  }
}

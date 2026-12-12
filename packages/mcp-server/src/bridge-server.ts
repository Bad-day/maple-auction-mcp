import * as http from 'node:http';
import * as crypto from 'node:crypto';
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
  action: AllowedBridgeAction;
}

export type DataSource = 'live' | 'demo';

export interface BridgeHealth {
  port: number;
  listening: boolean;
  listenError: string | null;
  extensionConnected: boolean;
  extensionOrigin: string | null;
  lastHeartbeatAgeSec: number | null;
  lastStatus: AuctionStatus | null;
  demoMode: boolean;
  pendingRequests: number;
}

/**
 * MCP 서버 ↔ 크롬 확장 프로그램 브릿지.
 *
 * - 채널은 WebSocket(ws://127.0.0.1:<port>/ws) 하나만 사용한다. (요청 중복 실행 방지)
 * - chrome-extension:// Origin 에서 온 연결만 허용한다. 일반 웹페이지가 localhost 로 붙어
 *   가짜 응답을 주입하거나 요청을 가로채는 것을 막는다.
 * - 활성 연결은 1개. 새 연결이 오면 이전 연결을 닫는다.
 * - 확장 미연결 시 기본은 에러. MAPLE_AUCTION_DEMO_MODE=true 일 때만 데모 응답.
 */
export class LocalBridgeServer {
  private httpServer: http.Server | null = null;
  private wss: WebSocketServer | null = null;
  private client: WebSocket | null = null;
  private clientOrigin: string | null = null;
  private clientAlive = false;
  private keepaliveTimer: NodeJS.Timeout | null = null;
  private pending = new Map<string, PendingRequest>();
  private lastStatus: AuctionStatus | null = null;
  private lastHeartbeatAt = 0;
  private lastRequestTimestamp = 0;
  private listenError: string | null = null;
  private listening = false;
  private readonly demo = new DemoBridge();

  /** 넥슨 웹 옥션 과호출 방지용 최소 간격 (검색/시세) */
  private readonly minIntervalMs = 1200;

  constructor(
    private readonly port = Number(process.env.MAPLE_AUCTION_BRIDGE_PORT || 19595),
    private readonly demoMode = process.env.MAPLE_AUCTION_DEMO_MODE === 'true',
    private readonly allowedExtensionId = process.env.MAPLE_AUCTION_EXTENSION_ID?.trim() || null
  ) {}

  public async start(): Promise<void> {
    if (this.httpServer) return;

    const server = http.createServer((req, res) => this.handleHttp(req, res));
    const wss = new WebSocketServer({
      server,
      path: '/ws',
      verifyClient: (info, cb) => {
        if (this.isAllowedOrigin(info.origin)) {
          cb(true);
        } else {
          log(`브릿지 연결 거부: 허용되지 않은 Origin "${info.origin}"`);
          cb(false, 403, 'Forbidden origin');
        }
      },
    });
    wss.on('connection', (ws, req) => this.onConnection(ws, req.headers.origin ?? null));
    wss.on('error', () => {
      // listen 에러는 http 서버 쪽에서 처리
    });

    this.httpServer = server;
    this.wss = wss;

    await new Promise<void>((resolve) => {
      const onError = (err: NodeJS.ErrnoException) => {
        this.listening = false;
        this.listenError =
          err.code === 'EADDRINUSE'
            ? `브릿지 포트 127.0.0.1:${this.port}가 이미 사용 중입니다. 다른 maple-auction MCP 서버(이전 Python 버전 포함)가 실행 중인지 확인하고 종료하세요. 포트를 바꾸려면 MAPLE_AUCTION_BRIDGE_PORT 환경변수와 확장 프로그램의 BRIDGE_PORT를 함께 변경해야 합니다.`
            : `브릿지 서버 시작 실패: ${err.message}`;
        log(this.listenError);
        resolve();
      };
      server.once('error', onError);
      server.listen(this.port, '127.0.0.1', () => {
        server.off('error', onError);
        this.listening = true;
        log(`브릿지 대기 중: ws://127.0.0.1:${this.port}/ws (demoMode=${this.demoMode})`);
        resolve();
      });
    });

    this.keepaliveTimer = setInterval(() => this.keepalive(), 20000);
    this.keepaliveTimer.unref();
  }

  public async stop(): Promise<void> {
    if (this.keepaliveTimer) clearInterval(this.keepaliveTimer);
    this.rejectAllPending(new Error('MCP 서버가 종료되었습니다.'));
    this.client?.terminate();
    this.client = null;
    await new Promise<void>((resolve) => (this.wss ? this.wss.close(() => resolve()) : resolve()));
    await new Promise<void>((resolve) =>
      this.httpServer && this.listening ? this.httpServer.close(() => resolve()) : resolve()
    );
    this.httpServer = null;
    this.wss = null;
    this.listening = false;
  }

  public isExtensionConnected(): boolean {
    return this.client !== null && this.client.readyState === WebSocket.OPEN;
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
    return this.lastStatus;
  }

  public getHealth(): BridgeHealth {
    return {
      port: this.port,
      listening: this.listening,
      listenError: this.listenError,
      extensionConnected: this.isExtensionConnected(),
      extensionOrigin: this.clientOrigin,
      lastHeartbeatAgeSec: this.lastHeartbeatAt
        ? Math.round((Date.now() - this.lastHeartbeatAt) / 1000)
        : null,
      lastStatus: this.lastStatus,
      demoMode: this.demoMode,
      pendingRequests: this.pending.size,
    };
  }

  /**
   * 크롬 확장 브릿지로 명령 전송 (화이트리스트 검증 필수)
   */
  public async sendAction<TPayload, TResult>(
    action: AllowedBridgeAction,
    payload: TPayload,
    timeoutMs = 15000
  ): Promise<BridgeResponse<TResult>> {
    assertAllowedBridgeAction(action);

    if (!this.isExtensionConnected()) {
      if (this.demoMode) {
        return this.demo.handle<TResult>(action, payload);
      }
      throw new Error(this.unavailableMessage());
    }

    if (action === 'SEARCH_ITEMS' || action === 'GET_MARKET_PRICE') {
      await this.enforceRateLimit();
    }

    const requestId = crypto.randomUUID();
    const request: BridgeRequest<TPayload> = { requestId, action, payload, timestamp: Date.now() };
    const client = this.client!;

    return new Promise<BridgeResponse<TResult>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(
          new Error(
            `크롬 확장 응답 시간 초과 (${timeoutMs}ms, action=${action}). 옥션 탭(https://auction.maplestory.nexon.com/buy)이 열려 있고 로그인되어 있는지, 확장 설치 후 페이지를 새로고침(F5)했는지 확인하세요.`
          )
        );
      }, timeoutMs);

      this.pending.set(requestId, { resolve, reject, timer, action });
      client.send(JSON.stringify(request), (err) => {
        if (err) {
          clearTimeout(timer);
          this.pending.delete(requestId);
          reject(new Error(`확장 프로그램으로 요청 전송 실패: ${err.message}`));
        }
      });
    });
  }

  private unavailableMessage(): string {
    if (this.listenError) return this.listenError;
    return '크롬 확장 프로그램이 MCP 브릿지에 연결되어 있지 않습니다. (1) 크롬에 "Maple Auction MCP Bridge" 확장이 로드되어 있는지, (2) https://auction.maplestory.nexon.com/buy 탭이 열려 있고 로그인되어 있는지 확인하세요. 확장은 최대 30초 안에 자동으로 재연결합니다.';
  }

  private isAllowedOrigin(origin: string | undefined): boolean {
    if (!origin || !origin.startsWith('chrome-extension://')) return false;
    if (!this.allowedExtensionId) return true;
    return origin === `chrome-extension://${this.allowedExtensionId}`;
  }

  private onConnection(ws: WebSocket, origin: string | null): void {
    if (this.client && this.client !== ws) {
      log('새 확장 연결이 들어와 이전 연결을 교체합니다.');
      const old = this.client;
      this.client = null;
      old.close(4000, 'replaced');
      this.rejectAllPending(new Error('확장 연결이 교체되어 요청이 취소되었습니다. 다시 시도하세요.'));
    }
    this.client = ws;
    this.clientOrigin = origin;
    this.clientAlive = true;
    log(`확장 프로그램 연결됨 (${origin})`);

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
        return;
      }
      if (typeof msg?.requestId === 'string') {
        this.resolvePending(msg as BridgeResponse<any>);
      }
    });

    ws.on('close', () => {
      if (this.client === ws) {
        this.client = null;
        this.clientOrigin = null;
        log('확장 프로그램 연결 종료');
        this.rejectAllPending(new Error('처리 중 확장 프로그램 연결이 끊어졌습니다. 다시 시도하세요.'));
      }
    });
    ws.on('error', (err) => log(`확장 WebSocket 오류: ${err.message}`));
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

  private resolvePending(resp: BridgeResponse<any>): void {
    const p = this.pending.get(resp.requestId);
    if (!p) return;
    clearTimeout(p.timer);
    this.pending.delete(resp.requestId);
    p.resolve(resp);
  }

  private rejectAllPending(err: Error): void {
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(err);
      this.pending.delete(id);
    }
  }

  private async enforceRateLimit(): Promise<void> {
    const elapsed = Date.now() - this.lastRequestTimestamp;
    if (elapsed < this.minIntervalMs) {
      await new Promise((r) => setTimeout(r, this.minIntervalMs - elapsed));
    }
    this.lastRequestTimestamp = Date.now();
  }

  /** 진단용: GET http://127.0.0.1:<port>/health */
  private handleHttp(req: http.IncomingMessage, res: http.ServerResponse): void {
    if (req.method === 'GET' && (req.url === '/health' || req.url === '/')) {
      const h = this.getHealth();
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          service: 'maple-auction-mcp-bridge',
          listening: h.listening,
          extensionConnected: h.extensionConnected,
          lastHeartbeatAgeSec: h.lastHeartbeatAgeSec,
          demoMode: h.demoMode,
        })
      );
      return;
    }
    res.writeHead(404);
    res.end();
  }
}

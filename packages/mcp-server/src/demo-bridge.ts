import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { AllowedBridgeAction, AuctionStatus, BridgeResponse } from '@maple-auction/shared';

const FIXTURE_DIR = fileURLToPath(new URL('../fixtures/', import.meta.url));

function loadFixture(name: string): any {
  return JSON.parse(fs.readFileSync(FIXTURE_DIR + name, 'utf-8'));
}

/**
 * 오프라인 데모 응답 (MAPLE_AUCTION_DEMO_MODE=true 일 때만 사용).
 *
 * 실제 웹 옥션 응답 형식을 그대로 가진 픽스처(fixtures/*.json, 공개 매물 데이터)를 돌려주므로
 * 서버의 정규화·필터 재검증 경로가 실데이터와 똑같이 실행된다.
 * 검색어와 무관하게 같은 픽스처를 반환하며, 응답에는 dataSource: "demo" 가 표시된다.
 */
export class DemoBridge {
  private wishlist: any[] | null = null;

  public handle<TResult>(action: AllowedBridgeAction, payload: any): BridgeResponse<TResult> {
    const ok = (data: unknown): BridgeResponse<TResult> => ({
      requestId: crypto.randomUUID(),
      success: true,
      data: data as TResult,
      timestamp: Date.now(),
    });
    const dailyLimit = loadFixture('daily-limit.json');

    switch (action) {
      case 'GET_STATUS': {
        const info = loadFixture('character-info.json');
        const status: AuctionStatus = {
          connected: false,
          loggedIn: true,
          pageUrl: 'https://auction.maplestory.nexon.com/buy',
          character: {
            name: '데모캐릭터',
            level: info.level,
            job: info.job,
            combatPower: info.attackPower,
            combatPowerFormatted: String(info.attackPower),
          },
          currency: null,
          quota: {
            searchUsed: dailyLimit.search.limit - dailyLimit.search.remaining,
            searchLimit: dailyLimit.search.limit,
            searchRemaining: dailyLimit.search.remaining,
            sellUsed: dailyLimit.register.limit - dailyLimit.register.remaining,
            sellLimit: dailyLimit.register.limit,
          },
          capturedEndpoints: [],
          lastUpdated: new Date().toISOString(),
        };
        return ok(status);
      }
      case 'SEARCH_ITEMS': {
        const hasOptionFilter = Boolean(payload?.body?.filters?.enhancementOption);
        return ok({ raw: loadFixture(hasOptionFilter ? 'filtered-search.json' : 'search.json'), dailyLimit });
      }
      case 'GET_MARKET_PRICE':
        return ok({ raw: loadFixture('sold.json'), dailyLimit });
      case 'GET_WISHLIST':
        return ok({ raw: { items: this.currentWishlist() } });
      case 'ADD_WISHLIST':
      case 'REMOVE_WISHLIST': {
        const list = this.currentWishlist();
        const key = `${payload?.tradeSn}:${payload?.subIdx}`;
        const idx = list.findIndex((it) => it._id === key);
        if (action === 'ADD_WISHLIST' && idx === -1) {
          const src = [...loadFixture('search.json').items, ...loadFixture('filtered-search.json').items].find(
            (it: any) => it._id === key
          );
          if (src) list.push(src);
        }
        if (action === 'REMOVE_WISHLIST' && idx !== -1) list.splice(idx, 1);
        return ok({ raw: { items: list } });
      }
      case 'GET_EQUIPPED':
        return {
          requestId: crypto.randomUUID(),
          success: false,
          error: { code: 'NOT_IMPLEMENTED', message: '데모 모드는 착용 장비 데이터를 제공하지 않습니다.' },
          timestamp: Date.now(),
        };
      case 'FOCUS_AND_HIGHLIGHT':
        return ok({
          focusedTabUrl: 'https://auction.maplestory.nexon.com/buy',
          target: payload?.target,
          highlightedItemId: payload?.itemId,
        });
      default:
        return {
          requestId: crypto.randomUUID(),
          success: false,
          error: { code: 'INTERNAL_ERROR', message: `Unhandled action: ${action}` },
          timestamp: Date.now(),
        };
    }
  }

  private currentWishlist(): any[] {
    if (!this.wishlist) this.wishlist = [...loadFixture('wishlist.json').items];
    return this.wishlist;
  }
}

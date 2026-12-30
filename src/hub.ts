import { getLive } from './metrics.js';
import { Env } from './types.js';

const TICK_MS = 1_000;
const WINDOWS = [15, 30, 60];

/**
 * One hub per live window. While at least one dashboard is connected it re-reads the last few
 * minutes once a second and pushes the result, so every viewer shares one query instead of each
 * polling on its own. With no viewers it holds no alarm and costs nothing.
 *
 * The timer is an alarm rather than a setTimeout: it survives eviction, and the WebSockets use the
 * hibernation API so an idle connection does not keep this object pinned in memory.
 */
export class LiveHub {
  private last = '';

  constructor(private ctx: DurableObjectState, private env: Env) {}

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get('Upgrade') !== 'websocket') return new Response('Expected a WebSocket', { status: 426 });
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1]!);
    // A viewer that just arrived should not wait a second for its first frame
    await this.push(true);
    await this.arm();
    return new Response(null, { status: 101, webSocket: pair[0]! });
  }

  async alarm(): Promise<void> {
    await this.push(false);
    await this.arm();
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    ws.close();
    await this.arm();
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    ws.close(1011);
    await this.arm();
  }

  /** Arms the next tick while anyone is watching, and stops entirely when nobody is. */
  private async arm(): Promise<void> {
    if (this.open().length) await this.ctx.storage.setAlarm(Date.now() + TICK_MS);
    else await this.ctx.storage.deleteAlarm();
  }

  private open(): WebSocket[] {
    return this.ctx.getWebSockets().filter(ws => ws.readyState === WebSocket.READY_STATE_OPEN);
  }

  private async push(force: boolean): Promise<void> {
    const sockets = this.open();
    if (!sockets.length) return;
    const minutes = WINDOWS.find(w => this.ctx.id.name === 'live-' + w) ?? 30;
    const payload = JSON.stringify(await getLive(this.env.DB, minutes));
    // Nothing new and the same minute still on the axis: leave the clients alone
    if (!force && payload === this.last) return;
    this.last = payload;
    for (const ws of sockets) {
      try { ws.send(payload); } catch { /* the socket went away; webSocketClose will catch up */ }
    }
  }
}

// Zotero Streaming API: https://www.zotero.org/support/dev/web_api/v3/streaming_api
// One WebSocket for all links; topicUpdated -> resync the links on that topic.

export const ZOTERO_STREAM_URL = process.env.ZOTERO_STREAM_URL ?? "wss://stream.zotero.org";

export interface Subscription {
  apiKey: string;
  topics: string[];
}

export class ZoteroStream {
  private ws: WebSocket | null = null;
  private subs: Subscription[] = [];
  private retryMs = 10_000;
  private failures = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;

  constructor(
    private readonly onTopic: (topic: string) => void,
    private readonly url: string = ZOTERO_STREAM_URL,
    private readonly log: (msg: string) => void = (m) => process.stderr.write(`[zotero-stream] ${m}\n`),
  ) {}

  get enabled(): boolean {
    return Boolean(this.url) && this.url !== "off" && typeof WebSocket !== "undefined";
  }

  /** Replace the subscription set; reconnects only when it actually changed. */
  setSubscriptions(subs: Subscription[]): void {
    const norm = subs.map((s) => ({ apiKey: s.apiKey, topics: [...new Set(s.topics)].sort() })).sort((a, b) => (a.apiKey < b.apiKey ? -1 : 1));
    if (JSON.stringify(norm) === JSON.stringify(this.subs)) return;
    this.subs = norm;
    if (!this.enabled) return;
    this.ws?.close();
    this.ws = null;
    if (this.subs.length) this.connect();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.ws?.close();
  }

  private connect(): void {
    if (this.stopped || this.ws || !this.subs.length) return;
    let ws: WebSocket;
    try {
      ws = new WebSocket(this.url);
    } catch (err) {
      this.log(`connect failed: ${String(err)}`);
      return this.reconnect();
    }
    this.ws = ws;
    ws.onmessage = (ev) => {
      let msg: { event?: string; retry?: number; topic?: string; errors?: unknown[] };
      try {
        msg = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      if (msg.event === "connected") {
        if (msg.retry) this.retryMs = msg.retry;
        this.failures = 0;
        ws.send(JSON.stringify({ action: "createSubscriptions", subscriptions: this.subs }));
      } else if (msg.event === "subscriptionsCreated" && msg.errors?.length) {
        this.log(`some subscriptions failed: ${JSON.stringify(msg.errors).slice(0, 300)}`);
      } else if (msg.event === "topicUpdated" && msg.topic) {
        this.onTopic(msg.topic);
      }
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.reconnect();
    };
    ws.onerror = () => ws.close();
  }

  private reconnect(): void {
    if (this.stopped || !this.subs.length) return;
    this.failures++;
    const delay = Math.min(this.retryMs * 2 ** Math.min(this.failures - 1, 5), 10 * 60_000);
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.connect();
    }, delay);
  }
}

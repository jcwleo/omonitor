// SessionClient — the only thing the UI talks to. MockClient (app/mock-client.js) and RealClient
// below implement the same contract, so swapping them needs no UI change.
import type { RequestId, RpcNotification, ServerRequest, Skill, InitializeParams, Turn, AgentTask, OpenResult, OpencodeVersion, OpencodeUpdateResult, OmonitorVersion, OmonitorUpdateResult, PlanUsage, UsageAuthState, UsageLogin, UsageProvider, GitSummary, ContextUsage } from './protocol';
import type { UnreadSnapshot } from '../unread';

export type ConnectionState = 'connecting' | 'open' | 'reconnecting' | 'closed';
export interface ConnectionEvent { state: ConnectionState; attempt?: number; retryInMs?: number; reconnected?: boolean }

export interface SessionClient {
  connect(): Promise<void>;
  wake(): Promise<void>;
  close(): void;
  request<R = unknown>(method: string, params?: unknown): Promise<R>;
  /** Answer a server → client request (approvals). */
  respond(id: RequestId, result: unknown): void;
  on(ev: 'notification', cb: (n: RpcNotification) => void): () => void;
  on(ev: 'serverRequest', cb: (r: ServerRequest) => void): () => void;
  on(ev: 'connection', cb: (e: ConnectionEvent) => void): () => void;
  /** Bun backend REST, not part of app-server. */
  backend?: {
    listSkills(): Promise<Skill[]>;
    /** Saved turns read from the opencode2 server. */
    history(threadId: string, onRecent?: (turns: Turn[]) => void): Promise<Turn[]>;
    /** Thread id → last activity time in milliseconds. */
    activity(): Promise<Record<string, number>>;
    /** Saves an attached file; its path goes into the message text because turn input takes no file items. url is empty
     * unless the file is a picture the page can show. */
    upload(file: File): Promise<{ path: string; url: string }>;
    /** A URL to the default browser of the Mac running omonitor, a file or folder to its default app; refused unless the
     * page is served from that Mac. A relative path is taken from cwd, the session's folder. */
    open(target: string, cwd?: string): Promise<OpenResult>;
    /** Subagent runs and context usage. */
    meta(threadId: string): Promise<{ agents: AgentTask[]; usage: ContextUsage | null }>;
    /** Relays a question or approval to the backend's Web Push, which drops repeats from other open dashboards. */
    pushRequest(body: { threadId: string; requestId: string | number; kind: 'question' | 'approval'; title: string; body: string }): Promise<{ sent: number }>;
    unread(): Promise<UnreadSnapshot>;
    markRead(threadId: string, notificationId: number): Promise<UnreadSnapshot>;
    /** Claude and ChatGPT plan usage of omonitor's own logins. */
    usage(): Promise<PlanUsage>;
    /** Usage logins, one per provider; tokens never reach the browser. */
    usageAuth(): Promise<UsageAuthState>;
    /** Starts a browser login; the page opens its url only from a user's tap. */
    usageLogin(provider: UsageProvider): Promise<UsageLogin>;
    /** Claude: the code#state its page shows. ChatGPT: the full redirected URL, when its local callback did not catch it. */
    usageComplete(provider: UsageProvider, id: string, input: string): Promise<{ ok: true }>;
    usageCancel(provider: UsageProvider, id: string): Promise<{ ok: true }>;
    /** Forgets omonitor's stored login only; the account's other logins stay signed in. */
    usageLogout(provider: UsageProvider): Promise<{ ok: true }>;
    /** Branch and worktree for each session folder, and the worktrees of their repos. */
    gitSummary(threads: { id: string; cwd: string; path?: string }[]): Promise<GitSummary>;
    /** The installed opencode2 CLI against its latest release and the version its shared service runs; null without opencode2. */
    opencodeVersion(): Promise<OpencodeVersion | null>;
    /** Upgrades opencode2 and restarts its shared service on the new binary. */
    opencodeUpdate(): Promise<OpencodeUpdateResult>;
    /** Restarts the opencode2 shared service on the installed binary. */
    opencodeRestart(): Promise<{ restart: string }>;
    /** omonitor's own clone against its upstream branch; null when it does not run from a git clone. */
    omonitorVersion(): Promise<OmonitorVersion | null>;
    /** Fast-forwards omonitor; when server code changed, the service restarts it and every open terminal closes. */
    omonitorUpdate(): Promise<OmonitorUpdateResult>;
  };
}

export interface RealClientOptions {
  /** Browser ⇄ Bun backend socket. The backend holds the opencode2 connection. */
  url?: string;
  /** Per-launch secret the backend injects into index.html; guards the local socket from other pages. */
  sessionKey?: string;
  maxBackoffMs?: number;
}

type Pending = { resolve: (v: unknown) => void; reject: (e: unknown) => void; method: string };

export class RealClient implements SessionClient {
  private ws: WebSocket | null = null;
  private seq = 0;
  private pending = new Map<RequestId, Pending>();
  private ls = { notification: new Set<Function>(), serverRequest: new Set<Function>(), connection: new Set<Function>() };
  private attempt = 0;
  private closedByUser = false;
  private everOpened = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private probing: WebSocket | null = null;
  private onFirstOpen?: () => void;
  constructor(private opts: RealClientOptions = {}) {}

  backend = {
    listSkills: async (): Promise<Skill[]> => (await fetch('/api/skills', { headers: this.hdr() })).json(),
    history: async (threadId: string, onRecent?: (turns: Turn[]) => void): Promise<Turn[]> => {
      const path = `/api/threads/${encodeURIComponent(threadId)}/history`;
      const read = async <T>(suffix: string): Promise<T> => {
        const r = await fetch(path + suffix, { headers: this.hdr() });
        if (!r.ok) throw new Error(await r.text());
        return r.json();
      };
      if (onRecent) {
        const page = await read<Turn[] | { turns: Turn[]; more: boolean }>('?recent=1');
        if (Array.isArray(page)) return page;
        if (!page.more) return page.turns;
        onRecent(page.turns);
      }
      return read<Turn[]>('');
    },
    meta: async (threadId: string): Promise<{ agents: AgentTask[]; usage: ContextUsage | null }> => {
      const r = await fetch(`/api/threads/${encodeURIComponent(threadId)}/meta`, { headers: this.hdr() });
      if (!r.ok) throw new Error(await r.text());
      return r.json();
    },
    upload: async (file: File): Promise<{ path: string; url: string }> => {
      const r = await fetch('/api/uploads', { method: 'POST', headers: { ...this.hdr(), 'content-type': file.type || 'application/octet-stream', 'x-file-name': encodeURIComponent(file.name || '') }, body: file });
      if (!r.ok) throw new Error(await r.text());
      return r.json();
    },
    open: async (target: string, cwd?: string): Promise<OpenResult> => {
      const r = await fetch('/api/open', { method: 'POST', headers: { ...this.hdr(), 'content-type': 'application/json' }, body: JSON.stringify({ target, cwd }) });
      if (!r.ok) throw new Error(await r.text());
      return r.json();
    },
    activity: async (): Promise<Record<string, number>> => {
      const r = await fetch('/api/threads/activity', { headers: this.hdr() });
      if (!r.ok) throw new Error(await r.text());
      return r.json();
    },
    pushRequest: async (body: { threadId: string; requestId: string | number; kind: 'question' | 'approval'; title: string; body: string }): Promise<{ sent: number }> => {
      const r = await fetch('/api/push/request', { method: 'POST', headers: { ...this.hdr(), 'content-type': 'application/json' }, body: JSON.stringify(body) });
      if (!r.ok) throw new Error(await r.text());
      return r.json();
    },
    unread: async (): Promise<UnreadSnapshot> => {
      const r = await fetch('/api/push/unread', { headers: this.hdr(), cache: 'no-store' });
      if (!r.ok) throw new Error(await r.text());
      return r.json();
    },
    markRead: async (threadId: string, notificationId: number): Promise<UnreadSnapshot> => {
      const r = await fetch('/api/push/read', { method: 'POST', headers: { ...this.hdr(), 'content-type': 'application/json' }, body: JSON.stringify({ threadId, notificationId }) });
      if (!r.ok) throw new Error(await r.text());
      return r.json();
    },
    usage: async (): Promise<PlanUsage> => {
      const r = await fetch('/api/usage', { headers: this.hdr() });
      if (!r.ok) throw new Error(await r.text());
      return r.json();
    },
    usageAuth: (): Promise<UsageAuthState> => this.usageAuthCall(''),
    usageLogin: (provider: UsageProvider): Promise<UsageLogin> => this.usageAuthCall(`/${provider}/start`, null),
    usageComplete: (provider: UsageProvider, id: string, input: string): Promise<{ ok: true }> => this.usageAuthCall(`/${provider}/complete`, { id, input }),
    usageCancel: (provider: UsageProvider, id: string): Promise<{ ok: true }> => this.usageAuthCall(`/${provider}/cancel`, { id }),
    usageLogout: (provider: UsageProvider): Promise<{ ok: true }> => this.usageAuthCall(`/${provider}/logout`, null),
    gitSummary: async (threads: { id: string; cwd: string; path?: string }[]): Promise<GitSummary> => {
      const r = await fetch('/api/git/summary', { method: 'POST', headers: { ...this.hdr(), 'content-type': 'application/json' }, body: JSON.stringify({ threads }) });
      if (!r.ok) throw new Error(await r.text());
      return r.json();
    },
    opencodeVersion: async (): Promise<OpencodeVersion | null> => {
      const r = await fetch('/api/opencode/version', { headers: this.hdr() });
      if (!r.ok) throw new Error(await r.text());
      return r.json();
    },
    opencodeUpdate: async (): Promise<OpencodeUpdateResult> => {
      const r = await fetch('/api/opencode/update', { method: 'POST', headers: this.hdr() });
      if (!r.ok) throw new Error(await r.text());
      return r.json();
    },
    opencodeRestart: async (): Promise<{ restart: string }> => {
      const r = await fetch('/api/opencode/restart', { method: 'POST', headers: this.hdr() });
      if (!r.ok) throw new Error(await r.text());
      return r.json();
    },
    omonitorVersion: async (): Promise<OmonitorVersion | null> => {
      const r = await fetch('/api/omonitor/version', { headers: this.hdr() });
      if (!r.ok) throw new Error(await r.text());
      return r.json();
    },
    omonitorUpdate: async (): Promise<OmonitorUpdateResult> => {
      const r = await fetch('/api/omonitor/update', { method: 'POST', headers: this.hdr() });
      if (!r.ok) throw new Error(await r.text());
      return r.json();
    },
  };
  private hdr() { return this.opts.sessionKey ? { 'x-mc-key': this.opts.sessionKey } : undefined; }
  /** Body undefined sends a GET, null a POST without a body. */
  private async usageAuthCall<R>(path: string, body?: Record<string, string> | null): Promise<R> {
    const r = await fetch(`/api/usage/auth${path}`, {
      method: body === undefined ? 'GET' : 'POST', cache: 'no-store', body: body ? JSON.stringify(body) : undefined,
      headers: { ...this.hdr(), ...(body ? { 'content-type': 'application/json' } : {}) },
    });
    if (!r.ok) throw new Error((await r.text()) || `HTTP ${r.status}`);
    return r.json();
  }

  on(ev: 'notification' | 'serverRequest' | 'connection', cb: any) { this.ls[ev].add(cb); return () => this.ls[ev].delete(cb); }
  private emit(ev: keyof RealClient['ls'], p: unknown) { this.ls[ev].forEach((f) => { try { (f as any)(p); } catch (e) { console.error(e); } }); }

  connect(): Promise<void> {
    this.closedByUser = false;
    return new Promise((resolve) => { this.onFirstOpen = resolve; this.open(); });
  }
  private open() {
    const base = this.opts.url ?? `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`;
    const url = this.opts.sessionKey ? `${base}?key=${encodeURIComponent(this.opts.sessionKey)}` : base;
    this.emit('connection', { state: this.everOpened ? 'reconnecting' : 'connecting', attempt: this.attempt });
    const ws = new WebSocket(url);
    this.ws = ws;
    ws.onopen = async () => {
      try {
        await this.request('initialize', { clientInfo: { name: 'omonitor', version: '0.1.0' }, capabilities: { experimentalApi: true } } satisfies InitializeParams);
        if (this.ws !== ws || this.closedByUser) return;
        const reconnected = this.everOpened;
        this.everOpened = true;
        this.attempt = 0;
        this.emit('connection', { state: 'open', reconnected });
        this.onFirstOpen?.();
        this.onFirstOpen = undefined;
      } catch { ws.close(); }
    };
    ws.onmessage = (ev) => { if (this.ws === ws) this.onMessage(String(ev.data)); };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      for (const [, p] of this.pending) {
        const sending = ['agent/message', 'turn/start', 'turn/steer', 'thread/aside/start'].includes(p.method);
        p.reject({ code: -32000, message: sending ? '연결이 끊겨 전달 여부를 확인하지 못했습니다' : `연결이 끊겨 ${p.method} 요청이 취소되었습니다`, ...(sending && { data: { deliveryUncertain: true } }) });
      }
      this.pending.clear();
      if (this.closedByUser) { this.emit('connection', { state: 'closed' }); return; }
      this.scheduleReconnect();
    };
  }
  private scheduleReconnect() {
    this.attempt++;
    const retryInMs = Math.min(this.opts.maxBackoffMs ?? 15000, 500 * 2 ** this.attempt);
    this.timer = setTimeout(() => this.reconnectNow(), retryInMs);
    this.emit('connection', { state: 'reconnecting', attempt: this.attempt, retryInMs });
  }
  /** Skip the backoff wait (UI "지금 다시 연결"). */
  async reconnectNow() {
    if (this.timer === null || this.closedByUser) return;
    clearTimeout(this.timer);
    this.timer = null;
    await this.refreshKey();
    if (!this.closedByUser && !this.ws) this.open();
  }
  async wake() {
    if (this.timer !== null) return this.reconnectNow();
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN || this.probing === ws) return;
    this.probing = ws;
    const timer = setTimeout(() => { if (this.ws === ws) ws.close(); }, 10000);
    try { await this.request('thread/loaded/list'); }
    catch { /* onclose handles transport failures. */ }
    finally { clearTimeout(timer); if (this.probing === ws) this.probing = null; }
  }
  /** The backend issues a new session key on every start, so a reconnect after a restart asks for it again. */
  private async refreshKey() {
    if (!this.opts.sessionKey) return;
    try {
      const r = await fetch('/api/config', { cache: 'no-store', signal: AbortSignal.timeout(8000) });
      const cfg = r.ok ? ((await r.json()) as { key?: string }) : null;
      if (cfg?.key) this.opts.sessionKey = cfg.key;
    } catch {}
  }

  private onMessage(raw: string) {
    let msg: any;
    try { msg = JSON.parse(raw); } catch { return; }
    const hasId = msg.id !== undefined && msg.id !== null;
    if (hasId && ('result' in msg || 'error' in msg)) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      'error' in msg ? p.reject(msg.error) : p.resolve(msg.result);
    } else if (hasId && typeof msg.method === 'string') {
      this.emit('serverRequest', msg);
    } else if (typeof msg.method === 'string') {
      this.emit('notification', msg);
    }
  }
  request<R = unknown>(method: string, params?: unknown): Promise<R> {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return Promise.reject({ code: -32000, message: 'opencode 서버에 연결되어 있지 않습니다' });
    const id = ++this.seq;
    return new Promise<R>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, method });
      ws.send(JSON.stringify({ id, method, params }));
    });
  }
  respond(id: RequestId, result: unknown) { this.ws?.send(JSON.stringify({ id, result })); }
  close() { this.closedByUser = true; if (this.timer) clearTimeout(this.timer); this.timer = null; this.ws?.close(); }
}

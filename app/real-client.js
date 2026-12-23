// RealClient — browser ⇄ local Bun backend (/ws) ⇄ the opencode2 server. Same contract as MockClient.
// JS twin of src/session-client.ts so the prototype runs without a build step.
export class RealClient {
  constructor(opts = {}) {
    this.opts = opts;
    this.ws = null;
    this.seq = 0;
    this.pending = new Map();
    this.ls = { notification: new Set(), serverRequest: new Set(), connection: new Set() };
    this.attempt = 0;
    this.everOpened = false;
    this.closedByUser = false;
    this.timer = null;
    this.serverInfo = null;
    const hdr = () => (opts.sessionKey ? { 'x-mc-key': opts.sessionKey } : {});
    const api = (p) => new URL(p, location.href).href;
    // omonitor's own Claude and ChatGPT logins for plan usage; tokens never leave the backend. body undefined = GET, null =
    // POST without a body.
    const usageAuth = async (path, body) => {
      const r = await fetch(api(`api/usage/auth${path}`), {
        method: body === undefined ? 'GET' : 'POST', cache: 'no-store', body: body ? JSON.stringify(body) : undefined,
        headers: { ...hdr(), ...(body && { 'content-type': 'application/json' }) },
      });
      if (!r.ok) throw new Error((await r.text()) || `HTTP ${r.status}`);
      return r.json();
    };
    this.backend = {
      listSkills: async () => {
        const r = await fetch(api('api/skills'), { headers: hdr() });
        if (!r.ok) throw new Error(await r.text());
        return r.json();
      },
      // Saved history (the latest turns) read from the opencode2 server by the backend.
      history: async (threadId, onRecent) => {
        const path = `api/threads/${encodeURIComponent(threadId)}/history`;
        const read = async (suffix) => {
          const r = await fetch(api(path + suffix), { headers: hdr() });
          if (!r.ok) throw new Error(await r.text());
          return r.json();
        };
        if (onRecent) {
          const page = await read('?recent=1');
          // Static assets can update before the running server knows about recent pages.
          if (Array.isArray(page)) return page;
          if (!page.more) return page.turns;
          onRecent(page.turns);
        }
        return read('');
      },
      // Thread id → last activity time (ms) of each top-level session.
      activity: async () => {
        const r = await fetch(api('api/threads/activity'), { headers: hdr() });
        if (!r.ok) throw new Error(await r.text());
        return r.json();
      },
      // Subagent runs (child sessions) and the context the last model call used → { agents, usage }.
      meta: async (threadId) => {
        const r = await fetch(api(`api/threads/${encodeURIComponent(threadId)}/meta`), { headers: hdr() });
        if (!r.ok) throw new Error(await r.text());
        return r.json();
      },
      // An attached file, saved by the backend → { path, url }; the message carries its path for the agent to open. url is
      // empty unless the file is a picture the page can show.
      upload: async (file) => {
        const r = await fetch(api('api/uploads'), { method: 'POST', headers: { ...hdr(), 'content-type': file.type || 'application/octet-stream', 'x-file-name': encodeURIComponent(file.name || '') }, body: file });
        if (!r.ok) throw new Error(await r.text());
        return r.json();
      },
      // A URL to the default browser of the Mac running omonitor, a file or folder to its default app → { opened }. The
      // backend refuses it unless this page is served from that Mac; a relative path is taken from the session's cwd.
      open: async (target, cwd) => {
        const r = await fetch(api('api/open'), { method: 'POST', headers: { ...hdr(), 'content-type': 'application/json' }, body: JSON.stringify({ target, cwd }) });
        if (!r.ok) throw new Error(await r.text());
        return r.json();
      },
      // Questions and approvals reach only subscribed connections, so the dashboard relays each one to the backend's Web
      // Push; the backend drops the repeats that other open dashboards send.
      pushRequest: async (body) => {
        const r = await fetch(api('api/push/request'), { method: 'POST', headers: { ...hdr(), 'content-type': 'application/json' }, body: JSON.stringify(body) });
        if (!r.ok) throw new Error(await r.text());
        return r.json();
      },
      // Shared unread ids and the latest short done/error preview per unread session.
      unread: async () => {
        const r = await fetch(api('api/push/unread'), { headers: hdr(), cache: 'no-store' });
        if (!r.ok) throw new Error(await r.text());
        return r.json();
      },
      markRead: async (threadId, notificationId) => {
        const r = await fetch(api('api/push/read'), { method: 'POST', headers: { ...hdr(), 'content-type': 'application/json' }, body: JSON.stringify({ threadId, notificationId }) });
        if (!r.ok) throw new Error(await r.text());
        return r.json();
      },
      // Branch and worktree of each session folder and the worktrees of their repos → GitSummary (src/protocol.ts).
      gitSummary: async (threads) => {
        const r = await fetch(api('api/git/summary'), { method: 'POST', headers: { ...hdr(), 'content-type': 'application/json' }, body: JSON.stringify({ threads }) });
        if (!r.ok) throw new Error(await r.text());
        return r.json();
      },
      // Plan usage of omonitor's own Claude and ChatGPT logins.
      usage: async () => {
        const r = await fetch(api('api/usage'), { headers: hdr() });
        if (!r.ok) throw new Error(await r.text());
        return r.json();
      },
      // → { accounts: [{ provider, connected, email, expiresAt }], pending: [UsageLogin] } (UsageAuthState, src/protocol.ts).
      usageAuth: () => usageAuth(''),
      // Starts a browser login → UsageLogin; the page opens its url only from a user's tap.
      usageLogin: (provider) => usageAuth(`/${provider}/start`, null),
      // Claude: the code#state its page shows; ChatGPT: the full redirected URL when the local callback did not catch it.
      usageComplete: (provider, id, input) => usageAuth(`/${provider}/complete`, { id, input }),
      usageCancel: (provider, id) => usageAuth(`/${provider}/cancel`, { id }),
      // Forgets omonitor's stored login only; the account's other logins stay signed in.
      usageLogout: (provider) => usageAuth(`/${provider}/logout`, null),
      // The installed opencode2 CLI, its latest release and the version its shared service runs → OpencodeVersion or null.
      opencodeVersion: async () => {
        const r = await fetch(api('api/opencode/version'), { headers: hdr() });
        if (!r.ok) throw new Error(await r.text());
        return r.json();
      },
      // `opencode upgrade`, then the service restart below → { update, restart } or { update, restartError }.
      opencodeUpdate: async () => {
        const r = await fetch(api('api/opencode/update'), { method: 'POST', headers: hdr() });
        if (!r.ok) throw new Error(await r.text());
        return r.json();
      },
      // Restarts the opencode2 shared service on the installed binary → { restart }.
      opencodeRestart: async () => {
        const r = await fetch(api('api/opencode/restart'), { method: 'POST', headers: hdr() });
        if (!r.ok) throw new Error(await r.text());
        return r.json();
      },
      // omonitor's own clone against its upstream branch (update.ts) → { current, latest, behind, commits, blocked, restartNeeded, ... } or null.
      omonitorVersion: async () => {
        const r = await fetch(api('api/omonitor/version'), { headers: hdr() });
        if (!r.ok) throw new Error(await r.text());
        return r.json();
      },
      // → { from, to, installed, restartNeeded, restarting }; restarting: the server exits and its service starts the new code.
      omonitorUpdate: async () => {
        const r = await fetch(api('api/omonitor/update'), { method: 'POST', headers: hdr() });
        if (!r.ok) throw new Error(await r.text());
        return r.json();
      },
    };
  }
  on(ev, cb) { this.ls[ev].add(cb); return () => this.ls[ev].delete(cb); }
  emit(ev, p) { for (const f of [...this.ls[ev]]) { try { f(p); } catch (e) { console.error(e); } } }

  connect() {
    this.closedByUser = false;
    return new Promise((resolve) => { this.onFirstOpen = resolve; this.open(); });
  }
  open() {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const base = this.opts.url || `${proto}://${location.host}/ws`;
    const q = new URLSearchParams({ ...(this.opts.sessionKey && { key: this.opts.sessionKey }) }).toString();
    const url = q ? `${base}?${q}` : base;
    this.emit('connection', { state: this.everOpened ? 'reconnecting' : 'connecting', attempt: this.attempt, firstConnect: !this.everOpened });
    const ws = new WebSocket(url);
    this.ws = ws;
    ws.onopen = async () => {
      try {
        const init = await this.request('initialize', { clientInfo: { name: 'omonitor', version: '0.1.0' }, capabilities: { experimentalApi: true } });
        if (this.ws !== ws || this.closedByUser) return;
        this.serverInfo = init?.serverInfo || null;
        this.userAgent = init?.userAgent || '';
        const reconnected = this.everOpened;
        this.everOpened = true;
        this.attempt = 0;
        this.emit('connection', { state: 'open', reconnected });
        if (this.onFirstOpen) { this.onFirstOpen(); this.onFirstOpen = null; }
      } catch { try { ws.close(); } catch {} }
    };
    ws.onmessage = (ev) => { if (this.ws === ws) this.onMessage(String(ev.data)); };
    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      this.ws = null;
      for (const p of this.pending.values()) {
        const sending = ['agent/message', 'turn/start', 'turn/steer', 'thread/aside/start'].includes(p.method);
        p.reject({ code: -32000, message: sending ? '연결이 끊겨 전달 여부를 확인하지 못했습니다' : `연결이 끊겨 ${p.method} 요청이 취소되었습니다`, ...(sending && { data: { deliveryUncertain: true } }) });
      }
      this.pending.clear();
      if (this.closedByUser) { this.emit('connection', { state: 'closed' }); return; }
      this.lastCloseReason = ev.reason || '';
      this.scheduleReconnect();
    };
  }
  scheduleReconnect() {
    this.attempt++;
    const retryInMs = Math.min(this.opts.maxBackoffMs || 15000, 500 * 2 ** this.attempt);
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.reconnectNow(), retryInMs);
    this.emit('connection', { state: 'reconnecting', attempt: this.attempt, retryInMs, firstConnect: !this.everOpened, reason: this.lastCloseReason });
  }
  async reconnectNow() {
    // A timer, a foreground transition and repeated taps all consume the same retry.
    if (this.timer === null || this.closedByUser) return;
    clearTimeout(this.timer);
    this.timer = null;
    await this.refreshKey();
    if (!this.closedByUser && !this.ws) this.open();
  }
  // An offline phone can come back with a socket that still says OPEN. Probe without sending user input.
  async wake() {
    if (this.timer !== null) return this.reconnectNow();
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN || this.probing === ws) return;
    this.probing = ws;
    const timer = setTimeout(() => { if (this.ws === ws) ws.close(); }, 10000);
    try { await this.request('thread/loaded/list'); }
    catch { /* A server error also proves reachability; onclose handles transport failures. */ }
    finally { clearTimeout(timer); if (this.probing === ws) this.probing = null; }
  }
  // The backend issues a new session key on every start, so a reconnect after a restart asks for it again.
  async refreshKey() {
    if (!this.opts.sessionKey) return;
    try {
      const r = await fetch(new URL('api/config', location.href).href, { cache: 'no-store', signal: AbortSignal.timeout(8000) });
      const cfg = r.ok ? await r.json() : null;
      if (cfg?.key) this.opts.sessionKey = cfg.key;
    } catch {}
  }
  onMessage(raw) {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    const hasId = msg.id !== undefined && msg.id !== null;
    if (hasId && ('result' in msg || 'error' in msg)) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if ('error' in msg) p.reject(msg.error); else p.resolve(msg.result);
    } else if (hasId && typeof msg.method === 'string') this.emit('serverRequest', msg);
    else if (typeof msg.method === 'string') this.emit('notification', msg);
  }
  request(method, params) {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return Promise.reject({ code: -32000, message: 'opencode 서버에 연결되어 있지 않습니다' });
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      ws.send(JSON.stringify({ id, method, params }));
    });
  }
  respond(id, result) { this.ws?.send(JSON.stringify({ id, result })); }
  close() { this.closedByUser = true; clearTimeout(this.timer); this.timer = null; this.ws?.close(); }
  // demo hooks are mock-only
  setSpeed() {}
  simulateDisconnect() {}
}

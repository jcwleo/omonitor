// Web Push to the devices that turned it on: a session that finished its work, stopped with an error, or waits for an
// answer. VAPID keys and device subscriptions live in ~/.omonitor/push.json. A finished or failed session is also
// marked unread (unread.ts) whether or not any device gets the push, and every push carries the unread count.
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import webpush from 'web-push';
import { z } from 'zod';
import type { UnreadStore } from './unread.ts';

const subscription = z.object({
  endpoint: z.url().refine((u) => u.startsWith('https://')),
  keys: z.object({ p256dh: z.string().min(1).max(512), auth: z.string().min(1).max(256) }),
});
const subscribeRequest = z.object({ subscription });
const endpointRequest = z.object({ endpoint: z.url() });
const relayRequest = z.object({
  threadId: z.string().min(1).max(256),
  requestId: z.union([z.string().min(1).max(256), z.number()]),
  kind: z.enum(['question', 'approval']),
  title: z.string().max(200),
  body: z.string().max(500),
});
const readRequest = z.object({ threadId: z.string().min(1).max(256), notificationId: z.number().int().positive() });

type Subscription = z.infer<typeof subscription> & { addedAt: number };
type PushFile = { vapid: { publicKey: string; privateKey: string }; subscriptions: Subscription[] };
export type PushMessage = { kind: 'done' | 'error' | 'proactive' | 'question' | 'approval' | 'test'; title: string; body: string; threadId?: string };
export type PushPayload = PushMessage & { revision: number; badgeCount: number; notificationId?: number };

export class PushError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

const RELAY_WINDOW_MS = 10 * 60_000;

export class PushService {
  #data: PushFile | null = null;
  #relayed = new Map<string, { at: number; delivered: Set<string>; queue: Promise<void> }>();
  constructor(private readonly file: string, private readonly subject: string, private readonly marks: UnreadStore) {}

  async #load(): Promise<PushFile> {
    if (this.#data) return this.#data;
    try {
      this.#data = JSON.parse(await readFile(this.file, 'utf8')) as PushFile;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      this.#data = { vapid: webpush.generateVAPIDKeys(), subscriptions: [] };
      await this.#save();
    }
    return this.#data;
  }

  // Written to a temporary file and renamed, so a crash mid-write never leaves a broken key file behind.
  async #save() {
    await mkdir(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    await writeFile(tmp, JSON.stringify(this.#data, null, 2), { mode: 0o600 });
    await rename(tmp, this.file);
  }

  async info() {
    const d = await this.#load();
    return { publicKey: d.vapid.publicKey, devices: d.subscriptions.length };
  }

  async hasDevices() {
    return (await this.#load()).subscriptions.length > 0;
  }

  async subscribe(body: unknown) {
    const parsed = subscribeRequest.safeParse(body);
    if (!parsed.success) throw new PushError('푸시 구독 정보가 올바르지 않습니다');
    const d = await this.#load();
    const { endpoint, keys } = parsed.data.subscription;
    d.subscriptions = [...d.subscriptions.filter((s) => s.endpoint !== endpoint), { endpoint, keys, addedAt: Date.now() }];
    await this.#save();
    return { devices: d.subscriptions.length };
  }

  async unsubscribe(body: unknown) {
    const parsed = endpointRequest.safeParse(body);
    if (!parsed.success) throw new PushError('푸시 구독 주소가 올바르지 않습니다');
    const d = await this.#load();
    d.subscriptions = d.subscriptions.filter((s) => s.endpoint !== parsed.data.endpoint);
    await this.#save();
    return { devices: d.subscriptions.length };
  }

  async test(body: unknown) {
    const parsed = endpointRequest.safeParse(body);
    if (!parsed.success) throw new PushError('푸시 구독 주소가 올바르지 않습니다');
    const r = await this.send({ kind: 'test', title: 'omonitor', body: '이 기기로 푸시 알림이 옵니다' }, parsed.data.endpoint);
    if (!r.sent) throw new PushError('푸시를 보내지 못했습니다. 서버 로그를 확인하세요', 502);
    return r;
  }

  // The bridge and each dashboard relay the same request; notify each device only once.
  async relay(body: unknown) {
    const parsed = relayRequest.safeParse(body);
    if (!parsed.success) throw new PushError('알림 요청이 올바르지 않습니다');
    const { threadId, requestId, kind, title, body: text } = parsed.data;
    const now = Date.now();
    for (const [k, { at }] of this.#relayed) if (now - at > RELAY_WINDOW_MS) this.#relayed.delete(k);
    const key = `${threadId}:${requestId}`;
    // Relays often overlap. Wait for the previous attempt so only devices it missed are retried.
    const relay = this.#relayed.get(key) ?? { at: now, delivered: new Set<string>(), queue: Promise.resolve() };
    this.#relayed.set(key, relay);
    const result = relay.queue.then(() => this.send({ kind, title, body: text, threadId }, undefined, relay.delivered));
    relay.queue = result.then(() => {}, () => {});
    return result;
  }

  unread() { return this.marks.snapshot(); }

  async markRead(body: unknown) {
    const parsed = readRequest.safeParse(body);
    if (!parsed.success) throw new PushError('읽음 요청이 올바르지 않습니다');
    return this.marks.read(parsed.data.threadId, parsed.data.notificationId);
  }

  // A session's finished or failed work is marked unread, then pushed to the devices if there are any.
  async notify(message: PushMessage) {
    if (!message.threadId || (message.kind !== 'done' && message.kind !== 'error' && message.kind !== 'proactive')) return this.send(message);
    const mark = await this.marks.add(message.threadId, message.kind, message.body);
    return { ...(await this.#deliver({ ...message, ...mark })), notificationId: mark.notificationId };
  }

  // Not marked unread (a test, a question or approval); the payload carries the current unread count.
  async send(message: PushMessage, only?: string, delivered?: Set<string>) {
    const s = await this.marks.snapshot();
    return this.#deliver({ ...message, revision: s.revision, badgeCount: Object.keys(s.unread).length }, only, delivered);
  }

  async #deliver(message: PushPayload, only?: string, delivered?: Set<string>) {
    const d = await this.#load();
    const targets = d.subscriptions.filter((s) => (!only || s.endpoint === only) && !delivered?.has(s.endpoint));
    if (!targets.length && delivered?.size) return { sent: 0, removed: 0, duplicate: true };
    if (only && !targets.length) throw new PushError('이 기기는 푸시 알림에 등록되어 있지 않습니다', 404);
    const urgent = message.kind !== 'done';
    const results = await Promise.allSettled(targets.map((s) => webpush.sendNotification(s, JSON.stringify(message), {
      TTL: urgent ? 600 : 3600,
      urgency: urgent ? 'high' : 'normal',
      vapidDetails: { subject: this.subject, publicKey: d.vapid.publicKey, privateKey: d.vapid.privateKey },
    })));
    // 404/410: the browser dropped the subscription (app removed, permission revoked), so the device is forgotten.
    const gone = new Set<string>();
    let sent = 0;
    results.forEach((r, i) => {
      if (r.status === 'fulfilled') { delivered?.add(targets[i].endpoint); sent++; return; }
      const code = (r.reason as { statusCode?: number } | undefined)?.statusCode;
      if (code === 404 || code === 410) gone.add(targets[i].endpoint);
      else console.error(`[push] ${new URL(targets[i].endpoint).host} ${code ?? ''} ${(r.reason as Error)?.message || r.reason}`);
    });
    if (gone.size) {
      d.subscriptions = d.subscriptions.filter((s) => !gone.has(s.endpoint));
      await this.#save();
    }
    return { sent, removed: gone.size };
  }
}

// Skip a leading quoted status block unless the whole reply is quoted.
const skipLeadingQuote = (s: string) => {
  const lines = s.split('\n');
  let i = 0;
  while (i < lines.length && (/^\s*>/.test(lines[i]) || !lines[i].trim())) i++;
  return i < lines.length ? lines.slice(i).join('\n') : s;
};
const clip = (s: string, n = 140) => {
  const t = skipLeadingQuote(s).replace(/```[\s\S]*?```/g, ' ').replace(/^\s*\|?[\s:|-]*-{3,}[\s:|-]*$/gm, ' ').replace(/\|/g, ' ').replace(/[*_`#>]+/g, '').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};
// A session may start another run as soon as it settles. Defer its alert until it stays idle. Finished and failed work
// goes to notify even without devices, since it is marked unread for the dashboards.
export function watchSessions(opts: {
  bridge: {
    on(event: 'settled', fn: (threadId: string, run: symbol) => void): unknown;
    on(event: 'question', fn: (q: { threadId: string; requestId: string; kind: 'question' | 'approval'; text: string; subagent?: string }) => void): unknown;
    takeSettledRun(threadId: string, run: symbol): boolean;
  };
  enabled: () => Promise<boolean>;
  notify: (message: PushMessage) => Promise<unknown>;
  relay: (body: unknown) => Promise<unknown>;
  lastTurn: (threadId: string) => Promise<any | null>;
  nameOf: (threadId: string) => Promise<string>;
  settleMs?: number;
}) {
  const settleMs = opts.settleMs ?? 2500;
  const timers = new Map<string, ReturnType<typeof setTimeout>>();

  async function settle(id: string, run: symbol) {
    timers.delete(id);
    const turn = await opts.lastTurn(id);
    if (!turn) return;
    const title = await opts.nameOf(id);
    let message: PushMessage;
    if (turn.status === 'failed') {
      const why = turn?.error?.message ? `: ${clip(turn.error.message, 120)}` : '';
      message = { kind: 'error', title, body: `오류로 멈췄습니다${why}`, threadId: id };
    } else if (turn?.status === 'completed') {
      const last = [...(turn.items || [])].reverse().find((i: any) => i.type === 'agentMessage' && i.text?.trim());
      message = { kind: 'done', title, body: last ? clip(last.text) : '작업을 마쳤습니다', threadId: id };
    } else return; // An interrupted turn was stopped by the user, so it needs no alert.
    if (!opts.bridge.takeSettledRun(id, run)) return;
    await opts.notify(message);
  }

  opts.bridge.on('settled', (id, run) => {
    clearTimeout(timers.get(id));
    timers.set(id, setTimeout(() => settle(id, run).catch((e) => console.error('[push] 세션 상태를 확인하지 못했습니다:', e?.message || e)), settleMs));
  });
  opts.bridge.on('question', (q) => {
    void (async () => {
      if (!(await opts.enabled())) return;
      const ask = q.kind === 'question';
      const text = q.text || (ask ? '답을 기다립니다' : '승인을 기다립니다');
      await opts.relay({
        threadId: q.threadId, requestId: q.requestId, kind: q.kind, title: `${await opts.nameOf(q.threadId)} · ${q.subagent ? '서브에이전트 ' : ''}${ask ? '질문' : '승인 요청'}`.slice(0, 200),
        body: (q.subagent ? `${q.subagent}: ${text}` : text).slice(0, 500),
      });
    })().catch((e) => console.error('[push] 질문 알림을 보내지 못했습니다:', e?.message || e));
  });
  return { stop() { for (const t of timers.values()) clearTimeout(t); } };
}

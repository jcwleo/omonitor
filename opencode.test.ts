import { afterAll, expect, jest, spyOn, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { viewItems } from './app/store.js';
import { apiCost } from './api-cost';

// opencode.ts reads OPENCODE_SERVICE_FILE once, on first import. Load it against this fixture so no bridge test finds the
// file gone and falls back to starting the real opencode service.
const serviceDir = await mkdtemp(join(tmpdir(), 'omonitor-'));
process.env.OPENCODE_SERVICE_FILE = join(serviceDir, 'service.json');
await writeFile(process.env.OPENCODE_SERVICE_FILE, JSON.stringify({ url: 'http://fixture.invalid', password: 'fixture' }));
await import('./opencode');
afterAll(() => rm(serviceDir, { recursive: true }));

test('running commands recover from missed exits without dropping foreground shells or trusting failed reads', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'omonitor-'));
  const file = join(dir, 'service.json');
  await writeFile(file, JSON.stringify({ url: 'http://fixture.invalid', password: 'fixture' }));
  const previous = process.env.OPENCODE_SERVICE_FILE;
  process.env.OPENCODE_SERVICE_FILE = file;
  const job = { kind: 'shell', sessionID: 's', shellID: 'bg', status: 'running', command: 'server' };
  const session = { id: 's', location: { directory: '/project' } };
  let stream: ReadableStreamDefaultController<Uint8Array>;
  const events = new ReadableStream<Uint8Array>({ start(controller) { stream = controller; } });
  let fail = true, reads = 0;
  const http: { fetch(url: string): Promise<Response> } = globalThis;
  const fetchMock = spyOn(http, 'fetch').mockImplementation(async (input) => {
    const url = new URL(String(input));
    switch (url.pathname) {
      case '/api/info': return Response.json({ version: '2' });
      case '/api/event': return new Response(events);
      case '/api/session': return Response.json({ data: url.searchParams.get('archived') === 'false' ? [session] : [] });
      case '/api/session/active': return Response.json({ data: {} });
      case '/api/experimental/job':
        if (++reads === 1) return Response.json({ data: [job] });
        return fail ? new Response(null, { status: 503 }) : Response.json({ data: [] });
      case '/api/shell':
        if (url.searchParams.get('location[directory]') === '/project') {
          return Response.json({ location: session.location, data: [{ id: 'fg', status: 'running' }] });
        }
    }
    throw new Error(`Unexpected request: ${url}`);
  });
  const immediate = setImmediate;
  const tick = async () => {
    jest.advanceTimersByTime(30_000);
    await new Promise<void>((resolve) => immediate(resolve));
  };
  jest.useFakeTimers();
  try {
    const { OpencodeBridge } = await import('./opencode');
    const bridge = new OpencodeBridge();
    const updates: string[][] = [];
    const client = bridge.addClient({ close() {}, send(raw) {
      const { method, params } = JSON.parse(raw);
      if (method === 'thread/commands/updated') updates.push(params.commands.map((c: { id: string }) => c.id));
    } });
    await client.ready;
    const emit = async (type: string, info: object) => {
      stream.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ type, data: { info } })}\n\n`));
      await Promise.resolve();
    };
    await emit('shell.created', { id: 'fg', status: 'running', metadata: { sessionID: 's' } });
    expect(updates.at(-1)).toEqual(['bg', 'fg']);
    await tick();
    expect(updates.at(-1)).toEqual(['bg', 'fg']);
    fail = false;
    await tick();
    expect(updates.at(-1)).toEqual(['fg']);
    await emit('experimental.job.updated', { ...job, shellID: 'fg', status: 'cancelled' });
    expect(updates.at(-1)).toEqual([]);
    await tick();
    expect(reads).toBe(3);
    bridge.removeClient(client);
  } finally {
    jest.useRealTimers();
    fetchMock.mockRestore();
    if (previous === undefined) delete process.env.OPENCODE_SERVICE_FILE;
    else process.env.OPENCODE_SERVICE_FILE = previous;
    await rm(dir, { recursive: true });
  }
});

test('question replies stay paired and visible between folded steps in saved chat', async () => {
  const { historyTurns } = await import('./opencode');
  const questions = [{ question: '이름은?' }, { question: '어디에 적용할까요?', multiple: true }];
  const read = (id: string) => ({ type: 'tool', id, name: 'read', state: { status: 'completed', input: { path: 'README.md' } } });
  const reply = (id: string, answers: string[][]) => ({
    id, type: 'tool', name: 'question', state: { status: 'completed', input: { questions: questions.slice(0, answers.length) }, metadata: { answers } },
  });
  const turns = historyTurns([{ type: 'assistant', id: 'a', content: [
    read('before'),
    reply('q1', [['직접 입력한 "A, B"'], ['홈', '설정', '전체 답변에 대한 추가 코멘트: 먼저 확인']]),
    read('after'),
    reply('q2', [['두 번째\n\n전체 답변에 대한 추가 코멘트: 별도 메모']]),
    reply('q3', [[], ['설정']]),
  ] }], '', 's');
  const rows = viewItems({ turns });
  expect(rows.map(row => row.key)).toEqual(['turn-file-a', 'steps-before', 'q1', 'steps-after', 'q2', 'q3']);
  expect(rows[2].pairs).toEqual([
    { question: '이름은?', answer: '직접 입력한 "A, B"' },
    { question: '어디에 적용할까요?', answer: '홈 · 설정' },
  ]);
  expect(rows[2].comment).toBe('먼저 확인');
  expect(rows[4].pairs).toEqual([{ question: '이름은?', answer: '두 번째' }]);
  expect(rows[4].comment).toBe('별도 메모');
  expect(rows[5].pairs).toEqual([{ question: '어디에 적용할까요?', answer: '설정' }]);
  expect(rows[5].comment).toBe('');
  expect(viewItems({ turns }, Date.now(), { 'steps-before': true, 'steps-after': true }).filter(row => row.isAnswer)).toHaveLength(3);
});

test('unfinished, failed and empty questions do not create a user answer', async () => {
  const { historyTurns } = await import('./opencode');
  const content = ['running', 'error', 'completed'].map(status => ({
    type: 'tool', name: 'question', id: status,
    state: { status, input: { questions: [{ question: '선택?' }] }, metadata: { answers: status === 'completed' ? [[]] : [['선택']] } },
  }));
  const turns = historyTurns([{ type: 'assistant', id: 'a', content }], '', 's');
  const rows = viewItems({ turns }, Date.now(), { 'steps-running': true });
  expect(rows.filter(row => row.isAnswer)).toHaveLength(0);
  expect(rows.filter(row => row.isTool)).toHaveLength(3);
});

// A bridge on a fixture opencode server: `route` answers the session-specific reads, `emit` pushes an event.
async function withBridge(sessions: object[], route: (url: URL, init?: RequestInit) => Response | null, run: (ctx: {
  bridge: any; client: any; sent: { method: string; params: any }[];
  emit: (type: string, data: object) => Promise<void>; push: (event: object) => Promise<void>; tick: (ms: number) => Promise<void>;
}) => Promise<void>) {
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const events = new ReadableStream<Uint8Array>({ start(controller) { stream = controller; } });
  const http: { fetch(url: string, init?: RequestInit): Promise<Response> } = globalThis;
  const fetchMock = spyOn(http, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    const answer = route(url, init);
    if (answer) return answer;
    switch (url.pathname) {
      case '/api/info': return Response.json({ version: '2' });
      case '/api/event': return new Response(events);
      case '/api/session': return Response.json({ data: url.searchParams.get('archived') === 'false' ? sessions : [] });
      case '/api/session/active': return Response.json({ data: {} });
      case '/api/experimental/job': return Response.json({ data: [] });
    }
    throw new Error(`Unexpected request: ${url}`);
  });
  const immediate = setImmediate;
  const flush = () => new Promise<void>((resolve) => immediate(resolve));
  jest.useFakeTimers();
  try {
    const { OpencodeBridge } = await import('./opencode');
    const bridge = new OpencodeBridge();
    const sent: { method: string; params: any }[] = [];
    const client = bridge.addClient({ close() {}, send(raw) { sent.push(JSON.parse(raw)); } });
    await client.ready;
    const push = async (event: object) => {
      stream.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`));
      await flush();
    };
    const emit = (type: string, data: object) => push({ type, data });
    const tick = async (ms: number) => { jest.advanceTimersByTime(ms); await flush(); };
    await run({ bridge, client, sent, emit, push, tick });
    bridge.removeClient(client);
  } finally {
    jest.useRealTimers();
    fetchMock.mockRestore();
  }
}

test('omonitor applies high to unconfigured prompts only, including the first prompt in a cold directory', async () => {
  const base = { providerID: 'local', id: 'reasoner' };
  const high = { ...base, variant: 'high' };
  const plain = { providerID: 'local', id: 'plain' };
  const models = [
    { ...base, variants: ['low', 'medium', 'high', 'persistent'].map(id => ({ id })) },
    { ...plain, variants: [{ id: 'medium' }, { id: 'max' }] },
  ];
  const existing = { id: 'old', title: '기존 세션', model: { ...base, variant: 'default' } };
  const writes: { path: string; model?: typeof base }[] = [];
  let loaded = false;
  const firstRead = Promise.withResolvers<void>();
  await withBridge([existing], (url, init) => {
    if (url.pathname === '/api/model') return Response.json({ data: models });
    if (url.pathname === '/api/model/default') {
      firstRead.resolve();
      return Response.json({ data: loaded ? models[0] : null });
    }
    if (init?.method !== 'POST') return null;
    const { model } = JSON.parse(String(init.body));
    writes.push({ path: url.pathname, model });
    if (url.pathname === '/api/session') return Response.json({ data: { id: `new${writes.length}`, title: '새 세션', model } });
    return Response.json({});
  }, async ({ bridge, client, sent, emit, tick }) => {
    const call = async (method: string, params: object) => {
      await bridge.message(client, JSON.stringify({ id: 1, method, params }));
      expect(sent.at(-1)).toMatchObject({ id: 1, result: expect.anything() });
    };
    const start = call('thread/start', { cwd: '/project' });
    await firstRead.promise;
    loaded = true;
    await emit('model.updated', {});
    await tick(300);
    await start;
    await call('thread/start', { cwd: '/project', model: 'local/reasoner' });
    await call('thread/start', { cwd: '/project', model: 'local/reasoner', effort: 'low' });
    await call('thread/start', { cwd: '/project', model: 'local/plain' });
    expect(writes.splice(0).map(w => w.model)).toEqual([high, high, { ...base, variant: 'low' }, plain]);

    const threadId = existing.id;
    const prompt = { threadId, input: [{ type: 'text', text: 'test' }] };
    await call('thread/resume', { threadId });
    expect(writes).toEqual([]);
    await call('turn/start', prompt);
    await call('thread/settings/update', { threadId, effort: 'persistent' });
    await call('turn/start', prompt);
    await call('thread/settings/update', { threadId, model: 'local/plain' });
    await call('turn/start', prompt);
    await call('thread/settings/update', { threadId, model: 'local/reasoner' });
    expect(writes).toEqual([
      { path: '/api/session/old/model', model: high },
      { path: '/api/session/old/prompt', model: undefined },
      { path: '/api/session/old/model', model: { ...base, variant: 'persistent' } },
      { path: '/api/session/old/prompt', model: undefined },
      { path: '/api/session/old/model', model: plain },
      { path: '/api/session/old/prompt', model: undefined },
      { path: '/api/session/old/model', model: high },
    ]);
  });
});

test('each subagent shows what it and the subagents it started spent, and the total follows live usage', async () => {
  const { parseTasks, viewSession } = await import('./app/store.js');
  const at = (n: number) => ({ created: n, updated: n });
  const sessions = [
    { id: 'p', title: '부모', location: { directory: '/project' }, cost: 1.5, time: at(1) },
    { id: 'c1', parentID: 'p', title: '탐색', agent: 'explore', cost: 0.2, time: at(2) },
    { id: 'g1', parentID: 'c1', title: '손자', agent: 'general', cost: 0.05, time: at(3) },
    { id: 'c2', parentID: 'p', title: 'agy', cost: 0, time: at(4), metadata: { via: 'agy', state: 'completed', rounds: [] } },
  ];
  await withBridge(sessions, () => null, async ({ bridge, sent, emit, tick }) => {
    const costs = (agents: any[]) => Object.fromEntries(agents.map((a) => [a.task_id, a.cost_usd]));
    const before = costs((await bridge.meta('p')).agents);
    expect(Object.keys(before)).toEqual(['c1', 'c2']);
    expect(before.c1).toBeCloseTo(0.25, 10);
    expect(before.c2).toBe(0);

    await emit('session.usage.updated', { sessionID: 'g1', cost: 0.15 });
    await emit('session.usage.updated', { sessionID: 'c1', cost: 0.3 });
    await emit('session.usage.updated', { sessionID: 'p', cost: 2 });
    const updates = () => sent.filter((m) => m.method === 'thread/agents/updated' && m.params.threadId === 'p');
    expect(updates()).toHaveLength(0);
    await tick(1000);
    expect(updates()).toHaveLength(1);
    const agents = updates()[0].params.agents;
    expect(costs(agents).c1).toBeCloseTo(0.45, 10);

    // The parent's own calls are not subagent spend; a subagent that spent nothing shows no price.
    const view: any = viewSession({ id: 'p', turns: [], tasks: parseTasks(agents) }, [], Date.now());
    expect(view.agentCost).toBe('$0.45');
    const rows = [...view.agents, ...view.doneAgents];
    expect(rows.find((a: any) => a.id === 'c1')).toMatchObject({ hasCost: true, costLabel: '$0.45' });
    expect(rows.find((a: any) => a.id === 'c2')).toMatchObject({ hasCost: false, costLabel: '' });
  });
});

test('subscription subagent tokens survive reload and follow cumulative updates without double counting', async () => {
  const { parseTasks } = await import('./app/store.js');
  const sessions = [
    { id: 'root', title: '부모', tokens: { input: 5000 } },
    { id: 'sub', parentID: 'root', cost: 0, tokens: { input: 50, output: 30, reasoning: 10, cache: { read: 900, write: 10 } } },
    { id: 'nested', parentID: 'sub', cost: 0, tokens: { input: 100, output: 20, cache: { read: 80 } } },
    { id: 'unknown', parentID: 'root', cost: 0 },
  ];
  await withBridge(sessions, () => null, async ({ bridge, sent, emit, tick }) => {
    const saved = parseTasks((await bridge.meta('root')).agents);
    expect(saved[0].stats).toMatchObject({ tokens: 1200, cached_tokens: 980 });
    expect(saved[1].stats.tokens).toBeUndefined();

    await emit('session.execution.started', { sessionID: 'sub' });
    const latest = () => parseTasks(sent.filter(m => m.method === 'thread/agents/updated' && m.params.threadId === 'root').at(-1)?.params.agents)[0];
    expect(latest()).toMatchObject({ state: 'running', cost: 0, stats: { tokens: 1200 } });
    const usage = { sessionID: 'sub', cost: 0, tokens: { input: 200, output: 40, reasoning: 30, cache: { read: 4500, write: 30 } } };
    await emit('session.usage.updated', usage);
    await emit('session.usage.updated', usage);
    await emit('session.usage.updated', { sessionID: 'nested', cost: 0, tokens: { input: 110, output: 40, cache: { read: 150 } } });
    await tick(1000);
    expect(latest()).toMatchObject({ state: 'running', cost: 0, stats: { tokens: 5100, cached_tokens: 4650 } });
    await emit('session.execution.succeeded', { sessionID: 'sub' });
    expect(latest()).toMatchObject({ state: 'done', stats: { tokens: 5100, cached_tokens: 4650 } });
    expect(parseTasks((await bridge.meta('root')).agents)[0].stats.tokens).toBe(5100);
  });
});

test('API equivalents separate cache, output and reasoning and apply long rates per request', () => {
  const model = { providerID: 'openai', id: 'gpt-6.3-astra' };
  const t = { input: 10_000, cache: { read: 260_000, write: 2_000 }, output: 8_000, reasoning: 2_000 };
  // At the boundary: $0.08 fresh, $0.104 cached, $0.02 written, $0.40 generated.
  expect(apiCost(model, t)).toBeCloseTo(0.604, 9);
  expect(apiCost(model, { ...t, input: 10_001 })).toBeCloseTo(1.008016, 9);
  expect(apiCost({ ...model, id: 'gpt-6.3-astra-fast' }, t)).toBeCloseTo(1.208, 9);
  expect(apiCost({ ...model, id: 'gpt-6.2-sol' }, t)).toBeCloseTo(0.151, 9);
  expect(apiCost({ ...model, providerID: 'other' }, t)).toBe(0);
  expect(apiCost({ ...model, id: 'unknown' }, t)).toBe(0);
});

test('subagent prices combine reported costs and subscription equivalents once, even as usage grows', async () => {
  const { parseTasks, viewSession } = await import('./app/store.js');
  const model = { providerID: 'openai', id: 'gpt-6.3-astra' };
  const sessions = [
    { id: 'p', title: '부모', cost: 50 },
    { id: 'agent', parentID: 'p', model, cost: 0, tokens: { cache: { read: 200_000 } } },
    { id: 'child', parentID: 'agent', model: { ...model, id: 'gpt-6.2-sol' }, cost: 0, tokens: { input: 10_000 } },
    { id: 'paid', parentID: 'p', model, cost: 0.13, tokens: { input: 10_000 } },
  ];
  await withBridge(sessions, () => null, async ({ bridge, emit, sent, tick }) => {
    const tasks = parseTasks((await bridge.meta('p')).agents);
    expect(viewSession({ turns: [], tasks }, [], Date.now())).toMatchObject({
      agentCost: '≈$0.23', agents: [{ costLabel: '≈$0.10', cost: 0 }, { costLabel: '$0.13', cost: 0.13 }],
    });
    // Two short requests exceed 272k cumulatively. A repeated snapshot isn't another model call.
    const data = { sessionID: 'agent', cost: 0, tokens: { cache: { read: 400_000 } } };
    await emit('session.usage.updated', data);
    await emit('session.usage.updated', data);
    await tick(1000);
    expect(sent.at(-1)?.params.agents[0].estimated_usd).toBeCloseTo(0.18, 9);
    await emit('session.usage.updated', { ...data, tokens: { cache: { read: 700_000 } } });
    await tick(1000);
    expect(sent.at(-1)?.params.agents[0].estimated_usd).toBeCloseTo(0.42, 9);
  });
});

test('saved subscription prices use individual assistant steps and keep later live usage', async () => {
  const model = { providerID: 'openai', id: 'gpt-6.3-astra' };
  const sessions = [{ id: 'p' }, { id: 'sub', parentID: 'p', model, cost: 0, tokens: { input: 400_000 } }];
  let reads = 0;
  await withBridge(sessions, url => {
    if (url.pathname !== '/api/session/sub/message') return null;
    reads++;
    const first = !url.searchParams.has('cursor');
    return Response.json({
      data: [{ type: 'assistant', model, tokens: { input: first ? 100_000 : 300_000 } }],
      cursor: { next: first ? 'second' : null },
    });
  }, async ({ bridge, emit, tick }) => {
    await bridge.meta('p');
    await emit('session.usage.updated', { sessionID: 'sub', cost: 0, tokens: { input: 410_000 } });
    await tick(1000);
    expect((await bridge.meta('p')).agents[0].estimated_usd).toBeCloseTo(5.68, 9);
    expect(reads).toBe(2);
  });
});

test('the cache hit rate follows the last model call, and only for models or sessions that cache', async () => {
  const model = (id: string, cacheRead: number) => ({ providerID: 'x', id, limit: { context: 200_000 }, cost: [{ input: 1, output: 2, cache: { read: cacheRead, write: 0 } }] });
  const tokens = (input: number, read: number, write = 0) => ({ input, output: 300, reasoning: 0, cache: { read, write } });
  const last: Record<string, object> = {
    warm: tokens(2, 130_011, 1_083),
    cold: tokens(5_000, 0),
    plain: tokens(5_000, 0),
  };
  const sessions = [
    { id: 'warm', title: 'warm', location: { directory: '/project' }, model: { providerID: 'x', id: 'cached' }, time: { created: 1, updated: 1 } },
    { id: 'cold', title: 'cold', location: { directory: '/project' }, model: { providerID: 'x', id: 'cached' }, time: { created: 2, updated: 2 } },
    { id: 'plain', title: 'plain', location: { directory: '/project' }, model: { providerID: 'x', id: 'uncached' }, time: { created: 3, updated: 3 } },
  ];
  const route = (url: URL) => {
    if (url.pathname === '/api/model') return Response.json({ data: [model('cached', 0.1), model('uncached', 0)] });
    const m = url.pathname.match(/^\/api\/session\/(\w+)\/message$/);
    if (!m) return null;
    const s = sessions.find((x) => x.id === m[1])!;
    return Response.json({ data: [{ type: 'assistant', id: 'running', model: s.model, tokens: null }, { type: 'assistant', id: 'done', model: s.model, tokens: last[m[1]] }] });
  };
  await withBridge(sessions, route, async ({ bridge, client, sent, emit }) => {
    expect((await bridge.meta('warm')).usage).toEqual({ used: 131_396, window: 200_000, cache: { hit: 99.1, cold: false, read: 130_011, prompt: 131_096 } });
    expect((await bridge.meta('cold')).usage.cache).toEqual({ hit: 0, cold: true, read: 0, prompt: 5_000 });
    expect((await bridge.meta('plain')).usage.cache).toBeNull();

    await bridge.message(client, JSON.stringify({ id: 1, method: 'thread/resume', params: { threadId: 'plain' } }));
    // Once a call reads the cache, the session counts as caching even on a model priced without it.
    for (const t of [tokens(2_102, 299_657), tokens(400, 600), tokens(1_000, 0)]) {
      await emit('session.step.ended', { sessionID: 'plain', tokens: t });
    }
    const usage = sent.filter((m) => m.method === 'thread/tokenUsage/updated').map((m) => m.params.tokenUsage.cache);
    expect(usage).toEqual([
      { hit: 99.3, cold: false, read: 299_657, prompt: 301_759 },
      { hit: 60, cold: false, read: 600, prompt: 1_000 },
      { hit: 0, cold: true, read: 0, prompt: 1_000 },
    ]);
  });
});

test('prompts sent during a run stay visible until delivered, and keep their steer or queue delivery', async () => {
  const { inboxView } = await import('./app/store.js');
  const model = { providerID: 'x', id: 'm', variant: 'high' };
  const sessions = [
    { id: 'run', title: '실행 중', location: { directory: '/project' }, model, time: { created: 1, updated: 1 } },
    { id: 'rest', title: '쉬는 중', location: { directory: '/project' }, model, time: { created: 2, updated: 2 } },
  ];
  const user = (id: string, text: string, delivery: string) => ({ id, type: 'user', delivery, payload: { text } });
  const writes: { method: string; path: string; body?: any }[] = [];
  let restRead = 0;
  const restInbox = Promise.withResolvers<void>();
  await withBridge(sessions, (url, init) => {
    const path = url.pathname, method = init?.method || 'GET';
    if (path === '/api/session/active') return Response.json({ data: { run: {} } });
    if (/\/(permission|form)$/.test(path)) return Response.json({ data: [] });
    if (path === '/api/session/run/inbox') return Response.json({ data: [user('q1', '끝나면 테스트도', 'queue')] });
    if (path === '/api/session/rest/inbox') {
      // The first read races a delivery and is read again.
      if (++restRead === 1) { restInbox.resolve(); return Response.json({ data: [user('old', '멈춘 뒤 남은 메시지', 'queue'), user('gone', '곧 전달됨', 'steer')] }); }
      return Response.json({ data: [user('old', '멈춘 뒤 남은 메시지', 'queue')] });
    }
    if (method !== 'GET') {
      writes.push({ method, path, ...(init?.body && { body: JSON.parse(String(init.body)) }) });
      return method === 'POST' ? Response.json({ data: {} }) : new Response(null, { status: 204 });
    }
    return null;
  }, async ({ bridge, client, sent, emit }) => {
    let n = 0;
    const call = async (method: string, params: object) => {
      const id = ++n;
      await bridge.message(client, JSON.stringify({ id, method, params }));
      const reply = sent.find((m: any) => m.id === id) as any;
      if (reply?.error) throw new Error(reply.error.message);
      return reply?.result;
    };
    const inboxOf = (threadId: string) => sent.filter((m) => m.method === 'thread/inbox/updated' && m.params.threadId === threadId).at(-1)?.params.inbox;

    // A running session's undelivered prompts are read at connect and come with the thread.
    const opened = await call('thread/resume', { threadId: 'run' });
    expect(opened.thread.inbox).toEqual([{ id: 'q1', text: '끝나면 테스트도', delivery: 'queue' }]);

    await emit('session.inbox.enqueued', { sessionID: 'run', inboxID: 's1', item: { type: 'user', delivery: 'steer', payload: { text: '방향 바꿔', skills: [{ id: 'review' }] } } });
    expect(inboxOf('run')).toEqual([
      { id: 'q1', text: '끝나면 테스트도', delivery: 'queue' },
      { id: 's1', text: '/skill:review 방향 바꿔', delivery: 'steer' },
    ]);
    const view = inboxView({ inbox: inboxOf('run') });
    expect(view.steer.map((r: any) => [r.inboxId, r.text, r.skills.map((k: any) => k.name)])).toEqual([['s1', '방향 바꿔', ['review']]]);
    expect(view.queue.map((r: any) => r.inboxId)).toEqual(['q1']);

    await emit('session.inbox.delivery.changed', { sessionID: 'run', inboxID: 'q1', delivery: 'steer' });
    expect(inboxOf('run').map((p: any) => p.delivery)).toEqual(['steer', 'steer']);

    // Delivery turns the prompt into the user message, under the same id, and takes it off the list.
    const before = sent.length;
    await emit('session.inbox.delivered', { sessionID: 'run', inboxID: 's1' });
    const after = sent.slice(before).filter((m: any) => m.method !== 'turn/started');
    expect(after.map((m: any) => m.method)).toEqual(['item/completed', 'thread/inbox/updated']);
    expect((after[0] as any).params.item).toMatchObject({ type: 'userMessage', id: 's1', content: [{ type: 'text', text: '/skill:review 방향 바꿔' }] });
    expect(inboxOf('run').map((p: any) => p.id)).toEqual(['q1']);

    // While running, a prompt steers unless queued; the dashboard can move or take back a waiting one.
    await emit('session.execution.started', { sessionID: 'run' });
    const input = [{ type: 'text', text: '다음 것' }];
    await call('turn/steer', { threadId: 'run', expectedTurnId: '', input });
    await call('turn/steer', { threadId: 'run', expectedTurnId: '', input, delivery: 'queue' });
    await call('thread/inbox/update', { threadId: 'run', inboxId: 'q1', delivery: 'queue' });
    await expect(call('thread/inbox/update', { threadId: 'run', inboxId: 'nope', delivery: 'queue' })).rejects.toThrow('이미 전달됐거나 취소된');

    const cancel = (inboxId: string) => bridge.message(client, JSON.stringify({ id: 900 + inboxId.length, method: 'thread/inbox/cancel', params: { threadId: 'run', inboxId } }));
    await emit('session.inbox.enqueued', { sessionID: 'run', inboxID: 'late', item: { type: 'user', delivery: 'steer', payload: { text: '늦은 취소' } } });
    const cancelled = cancel('q1');
    await emit('session.inbox.cancelled', { sessionID: 'run', inboxID: 'q1' });
    await cancelled;
    const tooLate = cancel('late');
    await emit('session.inbox.delivered', { sessionID: 'run', inboxID: 'late' });
    await tooLate;
    expect(sent.find((m: any) => m.id === 902)).toMatchObject({ result: { cancelled: true } });
    expect(sent.find((m: any) => m.id === 904)).toMatchObject({ result: { cancelled: false } });
    expect(writes).toEqual([
      { method: 'POST', path: '/api/session/run/prompt', body: { text: '다음 것', delivery: 'steer' } },
      { method: 'POST', path: '/api/session/run/prompt', body: { text: '다음 것', delivery: 'queue' } },
      { method: 'PATCH', path: '/api/session/run/inbox/q1', body: { delivery: 'queue' } },
      { method: 'DELETE', path: '/api/session/run/inbox/q1' },
      { method: 'DELETE', path: '/api/session/run/inbox/late' },
    ]);
    expect(inboxOf('run')).toEqual([]);

    // A session at rest is read when opened; a read raced by an inbox event is read again.
    const resting = call('thread/resume', { threadId: 'rest' });
    await restInbox.promise;
    await emit('session.inbox.delivered', { sessionID: 'rest', inboxID: 'gone' });
    expect((await resting).thread.inbox).toEqual([{ id: 'old', text: '멈춘 뒤 남은 메시지', delivery: 'queue' }]);
    expect(restRead).toBe(2);
  });
});

test('catalog reads name a location, so the service never opens its home directory as one', async () => {
  const { CATALOG_DIR } = await import('./opencode');
  const { homedir } = await import('node:os');
  const scoped = new Set(['/api/model', '/api/model/default', '/api/command', '/api/skill', '/api/agent', '/api/provider']);
  const reads: URL[] = [];
  const existing = { id: 'old', title: '기존 세션', location: { directory: '/project' }, model: { providerID: 'local', id: 'm' } };
  await withBridge([existing], (url, init) => {
    if (scoped.has(url.pathname)) reads.push(url);
    if (url.pathname === '/api/model') return Response.json({ data: [{ providerID: 'local', id: 'm' }] });
    if (url.pathname === '/api/model/default') return Response.json({ data: { providerID: 'local', id: 'm' } });
    if (url.pathname === '/api/command') return Response.json({ data: [{ name: 'review' }] });
    if (url.pathname === '/api/skill') return Response.json({ data: [] });
    if (init?.method === 'POST' && url.pathname === '/api/session') return Response.json({ data: { id: 'new', title: '새 세션' } });
    if (init?.method === 'POST') return Response.json({});
    return null;
  }, async ({ bridge, client, sent }) => {
    const call = async (method: string, params: object) => {
      await bridge.message(client, JSON.stringify({ id: 1, method, params }));
      expect(sent.at(-1)).toMatchObject({ id: 1, result: expect.anything() });
    };
    await bridge.palette();
    await call('thread/start', {});
    await call('thread/resume', { threadId: 'old' });
    await call('turn/start', { threadId: 'old', input: [{ type: 'text', text: '/review 지금' }] });
  });
  expect(new Set(reads.map((url) => url.pathname))).toEqual(new Set(['/api/model', '/api/model/default', '/api/command', '/api/skill']));
  for (const url of reads) {
    const directory = url.searchParams.get('location[directory]');
    expect(directory).toBeTruthy();
    expect(directory).not.toBe(homedir());
  }
  expect(reads.find((url) => url.pathname === '/api/command')?.searchParams.get('location[directory]')).toBe(CATALOG_DIR);
});

const opus = { providerID: 'anthropic', id: 'claude-opus-5-5', variant: 'high' };
const astra = { providerID: 'openai', id: 'gpt-6.3-astra', variant: 'high' };
const refusal = (detail = '') => ({ type: 'provider.content-filter', message: `Provider blocked the response${detail && `: ${detail}`}` });

test('a model change shows once, where it happened, and a new effort does not', async () => {
  const { historyTurns } = await import('./opencode');
  const { Store } = await import('./app/store.js');
  const session = { id: 's', title: '세션', location: { directory: '/project' }, model: opus, time: { created: 1, updated: 1 } };
  await withBridge([session], (url) => {
    if (url.pathname === '/api/model') return Response.json({ data: [] });
    if (/\/(permission|form|inbox)$/.test(url.pathname)) return Response.json({ data: [] });
    return null;
  }, async ({ bridge, client, sent, emit, push }) => {
    await bridge.message(client, JSON.stringify({ id: 1, method: 'thread/resume', params: { threadId: 's' } }));
    const select = (id: string, model: object, previous?: object) => push({ id, type: 'session.model.selected', data: { sessionID: 's', model, previous } });
    const changes = () => sent.filter((m) => m.params?.item?.type === 'modelChange').map((m) => [m.method, m.params.item.id, m.params.item.from, m.params.item.to]);

    await select('evt_first', opus);
    await select('evt_effort', { ...opus, variant: 'max' }, opus);
    expect(changes()).toEqual([]);
    // At rest it must not look like a running turn.
    await select('evt_rest', astra, opus);
    expect(changes()).toEqual([['thread/model/changed', 'msg_rest', 'anthropic/claude-opus-5-5', 'openai/gpt-6.3-astra']]);
    expect(sent.some((m) => m.method === 'turn/started')).toBe(false);
    await emit('session.execution.started', { sessionID: 's' });
    await select('evt_run', opus, astra);
    expect(changes().at(-1)).toEqual(['item/completed', 'msg_run', 'openai/gpt-6.3-astra', 'anthropic/claude-opus-5-5']);
  });

  // The saved copy has the live one's id, so the row is not doubled when both are read.
  const at = Date.parse('2026-12-23T14:59:00');
  const turns = historyTurns([
    { type: 'user', id: 'u', text: '질문', time: { created: at } },
    { type: 'assistant', id: 'a', model: opus, content: [{ type: 'text', text: '답' }], time: { created: at, completed: at } },
    { type: 'idle', id: 'i', outcome: 'succeeded', time: { created: at } },
    { type: 'model-switched', id: 'msg_effort', model: { ...opus, variant: 'max' }, previous: opus, time: { created: at + 9e6 } },
    { type: 'model-switched', id: 'msg_rest', model: astra, previous: opus, time: { created: at + 9e6 } },
  ], '', 's');
  expect(turns[0].lastAt).toBe(at);
  const T = { id: 's', turns };
  const store = Object.assign(Object.create(Store.prototype), { s: { threads: new Map([['s', T]]) }, historyReads: new Map(), emit() {} });
  store.onNote({ method: 'thread/model/changed', params: { threadId: 's', item: turns[0].items.at(-1) } });
  expect(viewItems(T).slice(-2).map((r) => r.isTime || r.text)).toEqual([true, '모델 변경: claude-opus-5-5 → gpt-6.3-astra']);
});

test('a policy refusal names its area, reason and model, live and in saved history; other errors stay plain', async () => {
  const { historyTurns } = await import('./opencode');
  const saved = (error: object) => historyTurns([
    { type: 'user', id: 'u', text: '질문' }, { type: 'assistant', id: 'a', model: opus, content: [], error },
    { type: 'idle', id: 'i', outcome: 'failed', error },
  ], '', 's')[0].error;
  const model = 'anthropic/claude-opus-5-5';
  const why = 'This request was blocked. See https://example.com/a. (details)';
  const cyber = { area: '사이버 보안', reason: why, model, retry: true };
  expect(saved(refusal(`${why} (cyber)`))).toEqual({ message: `정책 차단 · 사이버 보안 · ${why}`, policy: cyber });
  expect(saved(refusal('bio')).policy).toEqual({ area: '생물학·생명과학', reason: '', model, retry: true });
  expect(saved(refusal('Why (reasoning_extraction)')).policy).toEqual({ area: '추론 과정 출력', reason: 'Why', model, retry: false });
  // A category this version does not know stays readable in the reason.
  expect(saved(refusal('Why (new_area)')).policy).toEqual({ area: '', reason: 'Why (new_area)', model, retry: true });
  expect(saved(refusal())).toEqual({ message: '정책 차단', policy: { area: '', reason: '', model, retry: true } });
  expect(saved({ type: 'provider.transport', message: 'WebSocket closed' })).toEqual({ message: 'WebSocket closed' });

  const session = { id: 's', title: '세션', location: { directory: '/project' }, model: opus, time: { created: 1, updated: 1 } };
  await withBridge([session], (url) => (/\/(permission|form|inbox)$/.test(url.pathname) || url.pathname === '/api/model' ? Response.json({ data: [] }) : null), async ({ bridge, client, sent, emit }) => {
    await bridge.message(client, JSON.stringify({ id: 1, method: 'thread/resume', params: { threadId: 's' } }));
    await emit('session.execution.started', { sessionID: 's' });
    await emit('session.execution.failed', { sessionID: 's', error: refusal(`${why} (cyber)`) });
    expect(sent.find((m) => m.method === 'turn/completed')?.params.turn.error.policy).toEqual(cyber);
  });

  // The toast leaves the long explanation to the conversation, and a refusal on screen to its card.
  const { Store } = await import('./app/store.js');
  const toasts: string[] = [];
  const store = Object.assign(Object.create(Store.prototype), { s: { threads: new Map() }, shown: () => 'open', emit() {}, toast(text: string) { toasts.push(text); } });
  for (const threadId of ['s', 'open']) for (const error of [saved(refusal(`${why} (cyber)`)), { message: 'WebSocket closed' }]) store.onNote({ method: 'error', params: { threadId, error, willRetry: false } });
  expect(toasts).toEqual(['정책 차단 · 사이버 보안', 'WebSocket closed', 'WebSocket closed']);

  const rows = (error: object) => viewItems({ turns: [{ id: 't', status: 'failed', items: [], error }] });
  expect(rows(saved(refusal(`${why} (cyber)`))).at(-1)).toMatchObject({ isPolicy: true, title: '정책 차단 · 사이버 보안', text: why, retry: true, hint: '' });
  expect(rows(saved(refusal('reasoning_extraction'))).at(-1).hint).toContain('요청 내용을 바꿔서');
  expect(rows({ message: 'WebSocket closed' }).at(-1)).toMatchObject({ isError: true, text: 'WebSocket closed' });
});

test('a retry changes the model before it sends, and sends nothing when the change fails', async () => {
  const { Store } = await import('./app/store.js');
  const run = async (current: string, fail = '') => {
    const calls: [string, any][] = [];
    const T = { id: 's', turns: [], subscribed: true, status: { type: 'systemError' }, settings: { model: current } };
    const store = Object.assign(Object.create(Store.prototype), {
      s: { threads: new Map([['s', T]]) }, shown: () => 's', emit() {}, toast(text: string) { calls.push(['toast', text]); },
      c: { request: async (method: string, params: any) => { calls.push([method, params.model || params.input?.[0].text]); if (method === fail) throw new Error('끊김'); return {}; } },
    });
    await store.retryWith('s', 'openai/gpt-6.3-astra').catch(() => {});
    return calls;
  };
  const change = ['thread/settings/update', 'openai/gpt-6.3-astra'], send = ['turn/start', '마지막 요청을 이어서 진행해 주세요.'];
  expect(await run('anthropic/claude-opus-5-5')).toEqual([change, send] as any);
  expect(await run('openai/gpt-6.3-astra')).toEqual([send] as any);
  expect(await run('anthropic/claude-opus-5-5', 'thread/settings/update')).toEqual([change, ['toast', '설정을 바꾸지 못했습니다: 끊김']] as any);
  expect(await run('openai/gpt-6.3-astra', 'turn/start')).toEqual([send, ['toast', '다시 시도하지 못했습니다: 끊김']] as any);
});

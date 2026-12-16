import { expect, jest, spyOn, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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

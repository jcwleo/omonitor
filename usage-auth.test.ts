import { expect, spyOn, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import tls from 'node:tls';
import { createPlanUsage } from './usage.ts';
import { UsageAuth } from './usage-auth.ts';
import { UsageAuthStore } from './usage-auth-store.ts';
import { exchange } from './usage-oauth.ts';

test('login and usage requests accept a certificate that only the OS trust store trusts', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'omonitor-'));
  const key = join(dir, 'key.pem'), cert = join(dir, 'cert.pem');
  const made = Bun.spawnSync(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert,
    '-days', '2', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost']);
  expect(made.exitCode).toBe(0);
  const pem = await Bun.file(cert).text();
  // Stands in for a TLS-inspecting proxy: it answers for the providers with a certificate Bun does not bundle.
  const proxy = Bun.serve({
    hostname: 'localhost', port: 0, tls: { key: Bun.file(key), cert: Bun.file(cert) },
    fetch(request) {
      switch (new URL(request.url).pathname) {
        case '/oauth/token': return Response.json({ access_token: 'access', refresh_token: 'refresh', expires_in: 3600 });
        case '/backend-api/wham/usage':
          return Response.json({ plan_type: 'pro', rate_limit: { primary_window: { limit_window_seconds: 18000, used_percent: 12 } } });
      }
      return new Response(null, { status: 404 });
    },
  });
  const real = globalThis.fetch;
  const http: { fetch(url: string, init?: BunFetchRequestInit): Promise<Response> } = globalThis;
  const fetchMock = spyOn(http, 'fetch').mockImplementation((url, init) => real(`https://localhost:${proxy.port}${new URL(url).pathname}`, init));
  const certificates = tls.getCACertificates;
  const storeMock = spyOn(tls, 'getCACertificates').mockImplementation((type) => type === 'system' ? [pem] : certificates(type));
  const store = await UsageAuthStore.open(join(dir, 'usage-auth'));
  try {
    const credential = await exchange('chatgpt', { code: 'code', verifier: 'verifier', state: 'state' });
    expect(credential.access).toBe('access');
    store.save('chatgpt', store.claim('chatgpt', store.read('chatgpt').revision), credential);
    const { accounts } = await createPlanUsage(new UsageAuth(store))();
    expect(accounts.find((a) => a.provider === 'chatgpt')).toMatchObject({ plan: 'pro', windows: [{ label: '5시간', percent: 12 }] });
  } finally {
    store.close();
    storeMock.mockRestore();
    fetchMock.mockRestore();
    await proxy.stop(true);
    await rm(dir, { recursive: true });
  }
});

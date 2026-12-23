import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FILES_HEAD, IMAGES_HEAD, attachedFiles, splitImages, withImages } from './app/store.js';
import { MAX_UPLOAD, UPLOAD_PATH, safeName, saveUpload } from './uploads.ts';

let root: string;
beforeAll(async () => { root = await mkdtemp(join(tmpdir(), 'omonitor-uploads-')); });
afterAll(() => rm(root, { recursive: true, force: true }));

const send = (body: BodyInit, type: string, name = '') => saveUpload(new Request('http://127.0.0.1/api/uploads', {
  method: 'POST', body, headers: { 'content-type': type, 'x-file-name': encodeURIComponent(name) },
}), root);

test('any file is stored under its own name and gets no public URL', async () => {
  for (const [type, name] of [['application/pdf', '계약서 최종.pdf'], ['text/plain', 'a.txt'], ['application/json', 'a.json'], ['text/html', 'x.html'], ['image/svg+xml', 'x.svg'], ['application/octet-stream', 'Makefile']]) {
    const r = await send('hello', type, name);
    expect(r.status).toBe(200);
    const { path, url } = await r.json();
    expect(url).toBe('');
    expect(path.startsWith(`${root}/`)).toBe(true);
    expect(path.slice(root.length + 1)).toMatch(/^[0-9a-f-]{36}\/[^/]+$/);
    expect(path.split('/').pop()).toBe(name);
    expect(await Bun.file(path).text()).toBe('hello');
    expect(UPLOAD_PATH.test(`/uploads/${path.slice(root.length + 1)}`)).toBe(false);
  }
});

test('pictures keep a random name the page can show', async () => {
  const { path, url } = await (await send('png', 'image/png', '화면.png')).json();
  expect(UPLOAD_PATH.test(url)).toBe(true);
  expect(path).toBe(join(root, url.replace('/uploads/', '')));
});

test('empty and oversized files are refused', async () => {
  expect((await send('', 'text/plain', 'a.txt')).status).toBe(400);
  expect((await send(new Uint8Array(MAX_UPLOAD + 1), 'application/pdf', 'a.pdf')).status).toBe(413);
});

test('file names cannot leave their folder, break the message block or exceed the file system limit', () => {
  expect(safeName('../../etc/passwd')).not.toContain('/');
  expect(safeName('..')).toBe('file');
  expect(safeName('')).toBe('file');
  expect(safeName('a\n- /etc/hosts.txt')).not.toMatch(/[\n/]/);
  expect(safeName('$(rm).txt')).not.toContain('$');
  expect(safeName('스크린샷 3.12.00\u202fPM.pdf'.normalize('NFD'))).toBe('스크린샷 3.12.00 PM.pdf');
  const long = safeName(`${'가'.repeat(200)}.pdf`);
  expect(Buffer.byteLength(long)).toBeLessThanOrEqual(255);
  expect(long.endsWith('.pdf')).toBe(true);
});

test('attachments round-trip through the message text', () => {
  const id = '0f8fad5b-d9cb-469f-a165-70867728950e';
  const png = `/Users/me/.omonitor/uploads/${id}.png`, pdf = `/Users/me/.omonitor/uploads/${id}/보고서 1.pdf`;
  const mixed = withImages('요약해줘', [png, pdf]);
  expect(mixed).toContain(FILES_HEAD);
  expect(splitImages(mixed)).toEqual({ text: '요약해줘', images: [
    { path: png, url: `/uploads/${id}.png`, isImage: true }, { path: pdf, url: '', isImage: false },
  ] });
  expect(splitImages(`전에 보낸 것\n\n${IMAGES_HEAD}\n- ${png}`).images).toHaveLength(1);
  expect(withImages('', [png])).toBe(`${IMAGES_HEAD}\n- ${png}`);
});

test('pasted text wins over a picture of it, but not over a file copied with its name', () => {
  const paste = (text: string, name: string) => attachedFiles({ items: [], files: [new File(['x'], name)], getData: () => text }, { textWins: true });
  expect(paste('셀 1\t셀 2', 'image.png')).toHaveLength(0);
  expect(paste('보고서.pdf'.normalize('NFD'), '보고서.pdf')).toHaveLength(1);
  expect(paste('', 'image.png')).toHaveLength(1);
});

// Files attached to a message are saved on this machine; their paths go into the message text for the agent to open.
// Images get a random name the dashboard can show without the key. Any other file keeps its own name, which the agent
// and the user need to tell files apart, inside a random folder, and is never served: an HTML or SVG file from the
// dashboard's own origin could run scripts in it.
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';

const IMAGE_EXT: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };
export const MAX_UPLOAD = 20 * 1024 * 1024;
export const UPLOAD_PATH = /^\/uploads\/([0-9a-f-]{36}\.(?:png|jpg|gif|webp))$/;

// The name goes into a path the agent types into shell commands, one per line in the message.
export function safeName(raw: string) {
  let name = raw.normalize('NFC').replace(/[\s\p{Zs}]+/gu, ' ').replace(/[\p{Cc}\p{Cf}\p{Cs}/\\:*?"'<>|`$]/gu, '_').trim();
  if (!name || /^\.+$/.test(name)) name = 'file';
  const ext = name.match(/\.[^.]{1,16}$/)?.[0] || '';
  const stem = [...name.slice(0, name.length - ext.length)];
  // File systems cap a name at 255 bytes, and a Hangul syllable takes three.
  while (stem.length > 1 && Buffer.byteLength(stem.join('') + ext) > 200) stem.pop();
  return stem.join('') + ext;
}

// iPhones hand over HEIC photos, which neither the agent nor most browsers can open.
async function heicToJpeg(body: ArrayBuffer, root: string) {
  if (process.platform !== 'darwin') return null;
  const id = crypto.randomUUID(), src = join(root, `${id}.heic`), name = `${id}.jpg`;
  await Bun.write(src, body);
  try {
    const p = Bun.spawn(['/usr/bin/sips', '-s', 'format', 'jpeg', src, '--out', join(root, name)], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' });
    return (await p.exited) === 0 && (await Bun.file(join(root, name)).exists()) ? name : null;
  } finally { await rm(src, { force: true }); }
}

export async function saveUpload(req: Request, root: string) {
  const type = (req.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  let raw = '';
  try { raw = decodeURIComponent(req.headers.get('x-file-name') || ''); } catch {}
  const tooBig = () => new Response(`파일은 ${MAX_UPLOAD / 1024 / 1024}MB 이하만 첨부할 수 있습니다`, { status: 413 });
  if (Number(req.headers.get('content-length') || 0) > MAX_UPLOAD) return tooBig();
  const body = await req.arrayBuffer();
  if (!body.byteLength) return new Response('빈 파일입니다', { status: 400 });
  if (body.byteLength > MAX_UPLOAD) return tooBig();
  await mkdir(root, { recursive: true });
  let image: string | null = null;
  if (IMAGE_EXT[type]) {
    image = `${crypto.randomUUID()}.${IMAGE_EXT[type]}`;
    await Bun.write(join(root, image), body);
  } else if (/^image\/hei[cf]$/.test(type) || /\.hei[cf]$/i.test(raw)) image = await heicToJpeg(body, root);
  if (image) return Response.json({ path: join(root, image), url: `/uploads/${image}` });
  const path = join(root, crypto.randomUUID(), safeName(raw));
  await Bun.write(path, body);
  return Response.json({ path, url: '' });
}

import { MAX_ARTWORK_BYTES, resolveArtworkContentType } from './draft-orders.mjs';

const OPENAI_FILE_HOSTS = new Set(['files.oaiusercontent.com', 'files.openai.com', 'cdn.openai.com']);
const OPENAI_FILE_EDGE = /^sdmntpr[a-z0-9-]+\.oaiusercontent\.com$/;
const OPENAI_FILE_STORAGE = new Set(['oaisdmntprcentralus.blob.core.windows.net']);
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const GENERIC_CONTENT_TYPE = 'application/octet-stream';

function fail(code, message, status, details) {
  throw Object.assign(new Error(message), { code, status, details });
}

function oversized() {
  fail('FILE_TOO_LARGE', 'Choose an image of at most 50 MiB.', 413);
}

function imageSignature(buffer) {
  const bytes = new Uint8Array(buffer, 0, Math.min(buffer.byteLength, 64));
  const text = (start, end) => String.fromCharCode(...bytes.subarray(start, end));
  if (bytes[0] === 137 && text(1, 8) === 'PNG\r\n\x1a\n') return 'image/png';
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'image/jpeg';
  if (['GIF87a', 'GIF89a'].includes(text(0, 6))) return 'image/gif';
  if (text(0, 4) === 'RIFF' && text(8, 12) === 'WEBP') return 'image/webp';
  if (['II*\0', 'MM\0*', 'II+\0', 'MM\0+'].includes(text(0, 4))) return 'image/tiff';
  if (text(0, 2) === 'BM') return 'image/bmp';
  if (text(0, 4) === '\0\0\x01\0') return 'image/x-icon';
  if (text(0, 4) === '8BPS') return 'image/vnd.adobe.photoshop';
  if (text(4, 8) === 'ftyp') {
    const brands = [text(8, 12)];
    const boxSize = new DataView(buffer).getUint32(0);
    for (let at = 16; at + 4 <= Math.min(boxSize, bytes.length); at += 4) brands.push(text(at, at + 4));
    if (brands.some(brand => ['avif', 'avis'].includes(brand))) return 'image/avif';
    if (brands.some(brand => ['heic', 'heix', 'hevc', 'hevx'].includes(brand))) return 'image/heic';
    if (brands.includes('mif1')) return 'image/heif';
  }
  const prefix = new TextDecoder().decode(new Uint8Array(buffer, 0, Math.min(buffer.byteLength, 1024)));
  if (/^\s*(?:<\?xml[\s\S]*?\?>\s*)?(?:<!--[\s\S]*?-->\s*)*<svg[\s/>]/i.test(prefix)) return 'image/svg+xml';
  return GENERIC_CONTENT_TYPE;
}

function imageFile(buffer, { filename, contentType, defaultStem = 'artwork' } = {}) {
  if (!buffer.byteLength) fail('FILE_REQUIRED', 'Choose a non-empty image.', 400);
  if (buffer.byteLength > MAX_ARTWORK_BYTES) oversized();
  const name = typeof filename === 'string'
    ? filename.split(/[/\\]/).at(-1).replace(/[\u0000-\u001f\u007f]/g, '')
    : '';
  const suppliedType = resolveArtworkContentType(name, contentType);
  const type = suppliedType === GENERIC_CONTENT_TYPE ? imageSignature(buffer) : suppliedType;
  const extension = { 'image/jpeg': 'jpg', 'image/svg+xml': 'svg', 'image/x-icon': 'ico' }[type]
    || (/^image\/([a-z0-9]+)$/.exec(type)?.[1]) || 'bin';
  return { name: name || defaultStem + '.' + extension, type, size: buffer.byteLength, arrayBuffer: async () => buffer };
}

async function readBody(body, contentLength) {
  if (!body) fail('FILE_REQUIRED', 'Choose a non-empty image.', 400);
  const declared = /^\d+$/.test(contentLength ?? '') ? Number(contentLength) : null;
  if (declared > MAX_ARTWORK_BYTES) {
    await body.cancel().catch(() => {});
    oversized();
  }
  const growable = declared === null && typeof ArrayBuffer.prototype.transferToFixedLength === 'function'
    && typeof ArrayBuffer.prototype.resize === 'function';
  const buffer = growable ? new ArrayBuffer(0, { maxByteLength: MAX_ARTWORK_BYTES }) : new ArrayBuffer(declared ?? 0);
  const view = new Uint8Array(buffer);
  const chunks = declared === null && !growable ? [] : null;
  let size = 0;
  const reader = body.getReader();
  try {
    for (let part = await reader.read(); !part.done; part = await reader.read()) {
      const nextSize = size + part.value.byteLength;
      if (nextSize > MAX_ARTWORK_BYTES || (declared !== null && nextSize > declared)) {
        await reader.cancel().catch(() => {});
        if (nextSize > MAX_ARTWORK_BYTES) oversized();
        fail('FILE_SIZE_CHANGED', 'The image length changed while reading it. Select the file again.', 400);
      }
      if (chunks) {
        chunks.push(part.value);
      } else {
        if (growable && nextSize > buffer.byteLength) {
          buffer.resize(Math.min(MAX_ARTWORK_BYTES, Math.max(nextSize, buffer.byteLength * 2, 65_536)));
        }
        view.set(part.value, size);
      }
      size = nextSize;
    }
  } finally {
    reader.releaseLock();
  }
  if (declared !== null && size !== declared) {
    fail('FILE_SIZE_CHANGED', 'The image length changed while reading it. Select the file again.', 400);
  }
  if (growable) return buffer.transferToFixedLength(size);
  if (!chunks) return buffer;
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes.buffer;
}

export async function readAgentImageBody(body, { filename, contentType, contentLength, defaultStem } = {}) {
  return imageFile(await readBody(body, contentLength), { filename, contentType, defaultStem });
}

function checkedFileUrl(value, base) {
  let url;
  try {
    if (typeof value === 'string' && value.length <= 16_384) url = new URL(value, base);
  } catch {
    // Give the caller an action without echoing a signed URL.
  }
  const source = { stage: base ? 'redirect' : 'initial', scheme: url?.protocol.slice(0, -1) || 'local_or_missing' };
  if (url?.hostname) source.host = url.hostname;
  if (!url || url.protocol !== 'https:' || url.port || url.username || url.password) {
    fail('UNSUPPORTED_FILE_SOURCE', 'Send this file through the ChatGPT attachment or Library picker, or provide its original bytes.', 400, source);
  }
  if (OPENAI_FILE_STORAGE.has(url.hostname)) {
    const { searchParams } = url;
    const expires = Date.parse(searchParams.get('se'));
    if (searchParams.get('sp') !== 'r' || searchParams.get('sr') !== 'b' || !searchParams.get('sig') || !Number.isFinite(expires)) {
      fail('UNSUPPORTED_FILE_SOURCE', 'Send a signed ChatGPT file reference with read access to the original file.', 400, source);
    }
    if (expires <= Date.now()) fail('FILE_ACCESS_REQUIRED', 'The file link expired. Select the file again and retry.', 403);
  } else if (!OPENAI_FILE_HOSTS.has(url.hostname) && !OPENAI_FILE_EDGE.test(url.hostname)) {
    fail('UNSUPPORTED_FILE_SOURCE', 'Send this file through the ChatGPT attachment or Library picker, or provide its original bytes.', 400, source);
  }
  url.hash = '';
  return url;
}

async function downloadImage(file, download, defaultStem) {
  if (typeof file.file_id !== 'string' || !file.file_id.trim() || file.file_id.length > 512) {
    fail('FILE_REQUIRED', 'Select an image in ChatGPT.', 400);
  }
  let url = checkedFileUrl(file.download_url);
  const signal = AbortSignal.timeout(60_000);
  try {
    for (let hop = 0; hop <= 2; hop++) {
      const response = await download(url, { redirect: 'manual', credentials: 'omit', signal, cache: 'no-store' });
      if (REDIRECTS.has(response.status)) {
        const location = response.headers.get('Location');
        await response.body?.cancel().catch(() => {});
        if (!location || hop === 2) break;
        url = checkedFileUrl(location, url);
        continue;
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        if ([401, 403, 404, 410].includes(response.status)) {
          fail('FILE_ACCESS_REQUIRED', 'The file could not be accessed. Select it again and retry.', 403);
        }
        break;
      }
      const filename = file.file_name;
      const suppliedType = resolveArtworkContentType(filename, file.mime_type);
      const contentType = suppliedType === GENERIC_CONTENT_TYPE
        ? response.headers.get('Content-Type')?.split(';')[0] : suppliedType;
      const encoding = response.headers.get('Content-Encoding');
      const contentLength = encoding && encoding !== 'identity' ? null : response.headers.get('Content-Length');
      return await readAgentImageBody(response.body, { filename, contentType, contentLength, defaultStem });
    }
  } catch (error) {
    if (['UNSUPPORTED_FILE_SOURCE', 'FILE_ACCESS_REQUIRED', 'FILE_TOO_LARGE', 'FILE_REQUIRED', 'FILE_SIZE_CHANGED'].includes(error?.code)) throw error;
  }
  fail('FILE_FETCH_FAILED', 'The file could not be downloaded. Select it again and retry.', 502);
}

function localBytes(value) {
  if (typeof value !== 'string' || !value) fail('FILE_REQUIRED', 'Choose a local image file.', 400);
  if (value.length > 4 * Math.ceil(MAX_ARTWORK_BYTES / 3)) oversized();
  try {
    if (typeof Uint8Array.fromBase64 === 'function') return Uint8Array.fromBase64(value).buffer;
    const decoded = atob(value);
    const bytes = new Uint8Array(decoded.length);
    for (let index = 0; index < bytes.length; index++) bytes[index] = decoded.charCodeAt(index);
    return bytes.buffer;
  } catch {
    fail('INVALID_FILE_INPUT', 'Read and send the local image bytes as base64.', 400);
  }
}

export async function readAgentImage({ file, localImage, localPng }, { download = fetch, defaultStem } = {}) {
  if ([file, localImage, localPng].filter(source => source != null).length !== 1) {
    fail('FILE_REQUIRED', 'Choose exactly one image using ChatGPT or local Codex.', 400);
  }
  if (file != null) return downloadImage(file, download, defaultStem);
  const inline = localImage ?? localPng;
  return imageFile(localBytes(inline.dataBase64), { filename: inline.filename, contentType: inline.contentType, defaultStem });
}

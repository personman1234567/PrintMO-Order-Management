import { open, readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { MAX_ARTWORK_BYTES, resolveArtworkContentType } from './draft-orders.mjs';

const uploadTools = ['attach_mockup', 'replace_mockup', 'attach_print_file', 'replace_print_file', 'attach_order_mockup'];
const statusTools = ['read_status', 'list_assets', 'reassign_artwork'];

async function readImage(path) {
  const file = await open(path, 'r');
  try {
    const stat = await file.stat();
    if (!stat.isFile() || !stat.size || stat.size > MAX_ARTWORK_BYTES) {
      throw new Error('Select a non-empty image file of at most 50 MiB.');
    }
    const bytes = Buffer.alloc(stat.size + 1);
    let size = 0;
    while (size < bytes.length) {
      const { bytesRead } = await file.read(bytes, size, bytes.length - size, null);
      if (!bytesRead) break;
      size += bytesRead;
    }
    if (size !== stat.size) throw new Error('The image changed while it was read.');
    return bytes.subarray(0, size);
  } finally {
    await file.close();
  }
}

async function upload(endpoint, token, name, args, path) {
  if ([args.file, args.localImage, args.localPng].some(source => source != null)) {
    throw new Error('Use the selected local image path or an inline file in the arguments.');
  }
  if (!/\/mcp\/?$/.test(endpoint.pathname)) throw new Error('Set ORDER_AGENT_URL to the Order Manager MCP endpoint.');
  const destination = new URL(endpoint);
  destination.pathname = destination.pathname.replace(/\/mcp\/?$/, '/upload');
  const filename = basename(path);
  const contentType = resolveArtworkContentType(filename);
  const body = await readImage(path);
  const request = Buffer.from(JSON.stringify({ name, args, filename, contentType }), 'utf8').toString('base64url');
  const response = await fetch(destination, {
    method: 'POST', redirect: 'error', body,
    headers: {
      Authorization: 'Bearer ' + token,
      'Content-Type': 'application/octet-stream',
      'X-Order-Agent-Request': request,
    },
  });
  const result = await response.json().catch(() => ({
    code: 'REQUEST_FAILED', message: 'Order Manager upload returned HTTP ' + response.status + '.',
  }));
  console.log(JSON.stringify(result, null, 2));
  if (!response.ok || result?.code === 'REQUEST_FAILED') process.exitCode = 1;
}

async function run() {
  const [name, inputPath, imagePath, ...extra] = process.argv.slice(2);
  if ((!uploadTools.includes(name) && !statusTools.includes(name)) || !inputPath
      || (imagePath && !uploadTools.includes(name)) || extra.length) {
    throw new Error('Use: node order-agent-client.mjs <tool> <arguments.json> [selected image for a file upload]');
  }
  const endpoint = new URL(process.env.ORDER_AGENT_URL);
  const loopback = ['127.0.0.1', 'localhost'].includes(endpoint.hostname);
  if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash ||
      !(endpoint.protocol === 'https:' || (endpoint.protocol === 'http:' && loopback))) {
    throw new Error('Set ORDER_AGENT_URL to an HTTPS MCP endpoint or a local test endpoint.');
  }
  const token = process.env.ORDER_AGENT_TOKEN || '';
  if (!/^pmo_[A-Za-z0-9_-]{43}$/.test(token)) throw new Error('Set the scoped ORDER_AGENT_TOKEN outside the conversation.');
  const args = JSON.parse(await readFile(inputPath, 'utf8'));
  if (imagePath) return upload(endpoint, token, name, args, imagePath);

  const client = new Client({ name: 'Print-MO Windows file adapter', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(endpoint, {
    requestInit: { headers: { Authorization: 'Bearer ' + token }, redirect: 'error' },
  });
  try {
    await client.connect(transport);
    const result = await client.callTool({ name, arguments: args });
    console.log(JSON.stringify(result.structuredContent ?? result.content, null, 2));
    if (result.isError) process.exitCode = 1;
  } finally {
    await client.close();
  }
}

run().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});

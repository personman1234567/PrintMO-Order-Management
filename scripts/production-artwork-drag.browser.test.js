const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { spawn } = require('node:child_process');
const root = path.resolve(__dirname, '..');
async function connect(url) {
  const socket = new WebSocket(url), pending = new Map(); let sequence = 0, intercepted;
  await new Promise((resolve, reject) => { socket.addEventListener('open', resolve, { once: true }); socket.addEventListener('error', reject, { once: true }); });
  socket.addEventListener('message', event => { const result = JSON.parse(event.data); if (result.method === 'Input.dragIntercepted') { intercepted?.(result.params.data); return; } const task = pending.get(result.id); if (!task) return; pending.delete(result.id); clearTimeout(task.timer); result.error ? task.reject(new Error(JSON.stringify(result.error))) : task.resolve(result.result); });
  return { send(method, params = {}) { return new Promise((resolve, reject) => { const id = ++sequence, timer = setTimeout(() => { pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, 8000); pending.set(id, { resolve, reject, timer }); socket.send(JSON.stringify({ id, method, params })); }); }, drag() { return new Promise(resolve => { intercepted = resolve; }); }, close() { socket.close(); } };
}


test('Production uses native named SVG and PNG drags from the original image URLs', { timeout: 30000 }, async () => {
  const [html, artworkScript, renderer, shim] = await Promise.all([
    fs.readFile(path.join(root, 'order-manager-web/index.html'), 'utf8'),
    fs.readFile(path.join(root, 'order-manager-web/production-artwork-workspace.js')),
    fs.readFile(path.join(root, 'renderer.js'), 'utf8'),
    fs.readFile(path.join(root, 'order-manager-web/web-shim.js'), 'utf8'),
  ]);
  const panel = html.slice(html.indexOf('<section id="detail-design-panel"'), html.indexOf('<div id="production-blanks-summary"'));
  const openViewer = renderer.slice(renderer.indexOf('function openAssetViewer('), renderer.indexOf('function closeAssetViewer('));
  const downloadApi = shim.slice(shim.indexOf('function filenameFromDisposition('), shim.indexOf('window.api.subscribeQueueChanges ='));
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="100" height="60"><!-- Original bytes --><path d="M 1 2 L 5 8"/></svg>\n');
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  const files = [
    { assetId: 'private-svg', name: 'Production front.svg', contentType: 'image/svg+xml', side: 'front', body: svg },
    { assetId: 'private-png', name: 'Production José.png', contentType: 'image/png', side: 'back', body: png },
  ];
  const paths = Object.fromEntries(files.map(file => [file.assetId,
    '/order-manager/v1/assets/' + file.assetId + '/read/' + encodeURIComponent(file.name)]));
  const imageServer = http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    const file = files.find(item => paths[item.assetId] === pathname);
    if (!file && pathname !== '/fixture-artwork/original.svg') return res.writeHead(404).end();
    res.setHeader('Content-Type', file?.contentType || 'image/svg+xml');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition');
    if (file) res.setHeader('Content-Disposition', 'inline; filename="ASCII fallback.' +
      file.name.split('.').pop() + '"; filename*=UTF-8\'\'' + encodeURIComponent(file.name));
    res.end(file?.body || svg);
  });
  await new Promise(resolve => imageServer.listen(0, '127.0.0.1', resolve));
  const imageOrigin = 'http://127.0.0.1:' + imageServer.address().port;
  const urls = Object.fromEntries(files.map(file => [file.assetId, imageOrigin + paths[file.assetId] + '?ticket=synthetic']));
  const direct = imageOrigin + '/fixture-artwork/original.svg';
  const assets = files.map(({ body, ...file }) => file);
  assets.push({ url: direct, name: 'Direct artwork.svg', side: '' });
  const fixture = `<!doctype html><meta charset="utf-8">
    <style>.hidden,[hidden]{display:none!important}
    .production-selected-preview{position:fixed;top:148px;left:12px}
    .production-selected-preview img,#asset-viewer-img{display:block;width:100px;height:60px}
    .production-file-thumbnail img{width:24px;height:24px}
    #drop-zone{position:fixed;right:20px;top:20px;width:120px;height:80px;background:#ccc}</style>
    ${panel}<button id="production-manage-blanks"></button><div id="drop-zone"></div>
    <div id="asset-viewer" class="hidden"><img id="asset-viewer-img"><span id="asset-viewer-caption"></span></div>
    <script>
    const urls = ${JSON.stringify(urls)};
    const API_BASE = ${JSON.stringify(imageOrigin)};
    window.api = { getOrderArtworkUrl: async id => urls[id] };
    function candidateAssetObjectUrl(asset) { return window.api.getOrderArtworkUrl(asset.assetId); }
    function apiFetch(path) { return fetch(API_BASE + path); }
    ${openViewer}
    ${downloadApi}
    HTMLAnchorElement.prototype.click = function () {
      const name = this.download;
      window.capturedDownload = fetch(this.href).then(async response =>
        ({ name, bytes: [...new Uint8Array(await response.arrayBuffer())] }));
    };
    </script>
    <script src="/production-artwork-workspace.js"></script>
    <script>
    ProductionArtworkWorkspace.render({ _candidate: true, _gid: 'synthetic', assets: ${JSON.stringify(assets)} },
      { front: [], back: [], extras: [] });
    const dropZone = document.getElementById('drop-zone');
    dropZone.ondragover = event => event.preventDefault();
    dropZone.ondrop = event => {
      event.preventDefault();
      window.receivedArtwork = event.dataTransfer.getData('text/uri-list');
    };
    window.fixtureReady = true;
    </script>`;
  const server = http.createServer((req, res) => {
    if (req.url === '/') {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      return res.end(fixture);
    }
    if (req.url === '/production-artwork-workspace.js') {
      res.setHeader('Content-Type', 'text/javascript; charset=utf-8');
      return res.end(artworkScript);
    }
    res.writeHead(404).end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'printmo-native-artwork-drag-'));
  const pageUrl = 'http://127.0.0.1:' + server.address().port;
  const browser = spawn(process.env.PRINTMO_BROWSER_PATH || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    ['--headless=new', '--no-sandbox', '--no-first-run', '--remote-debugging-port=0', '--user-data-dir=' + profile, pageUrl],
    { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
  let cdp;
  try {
    const endpoint = await new Promise((resolve, reject) => {
      let stderr = '';
      const timer = setTimeout(() => reject(new Error('Browser unavailable: ' + stderr.slice(-500))), 12000);
      browser.once('error', error => { clearTimeout(timer); reject(error); });
      browser.stderr.on('data', data => {
        stderr += data;
        const found = stderr.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//);
        if (found) { clearTimeout(timer); resolve('http://127.0.0.1:' + found[1]); }
      });
    });
    const pages = await (await fetch(endpoint + '/json/list')).json();
    cdp = await connect(pages.find(page => page.type === 'page').webSocketDebuggerUrl);
    const evaluate = async expression => {
      const result = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
      return result.result.value;
    };
    const until = async expression => {
      for (let attempt = 0; attempt < 150; attempt++) {
        const value = await evaluate(expression);
        if (value) return value;
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      throw new Error('Timed out: ' + expression);
    };
    const preview = 'document.querySelector(".production-selected-preview img")';
    const mouse = (type, point, params = {}) => cdp.send('Input.dispatchMouseEvent', { type, ...point, ...params });
    async function startDrag(from, to) {
      const intercepted = cdp.drag();
      await mouse('mouseMoved', from);
      await mouse('mousePressed', from, { button: 'left', buttons: 1, clickCount: 1 });
      await mouse('mouseMoved', { x: from.x + 24, y: from.y }, { button: 'left', buttons: 1 });
      await mouse('mouseMoved', to, { button: 'left', buttons: 1 });
      let timer;
      const deadline = new Promise(resolve => { timer = setTimeout(() => resolve(null), 2000); });
      return Promise.race([intercepted, deadline]).finally(() => clearTimeout(timer));
    }
    await cdp.send('Page.navigate', { url: pageUrl });
    await until('Boolean(window.fixtureReady)');
    await cdp.send('Input.setInterceptDrags', { enabled: true });
    for (const file of files) {
      const row = 'document.querySelector("#design-' + file.side + '-list button")';
      const expectedUrl = urls[file.assetId];
      await evaluate(row + '.click()');
      assert.equal(await until(preview + '?.naturalWidth && ' + preview + '.src'), expectedUrl);
      assert.equal(await until(row + '?.querySelector("img")?.src'), expectedUrl, 'thumbnail uses the named original');
      const viewer = 'document.getElementById("asset-viewer-img")';
      const openingUrl = expectedUrl.replace('ticket=synthetic', 'ticket=opened');
      const hoveredUrl = expectedUrl.replace('ticket=synthetic', 'ticket=hovered');
      const updateFixtureUrl = url => evaluate('urls[' + JSON.stringify(file.assetId) + '] = ' + JSON.stringify(url));
      await updateFixtureUrl(openingUrl);
      await evaluate('document.querySelector(".production-selected-preview").click()');
      await until(viewer + '.src === ' + JSON.stringify(openingUrl));
      await updateFixtureUrl(hoveredUrl);
      await evaluate(viewer + '.dispatchEvent(new PointerEvent("pointerenter"))');
      await until(viewer + '.src === ' + JSON.stringify(hoveredUrl));
      await updateFixtureUrl(expectedUrl);
      await evaluate('document.getElementById("asset-viewer").classList.add("hidden")');

      const [from, to] = await evaluate(`[${preview}, document.getElementById("drop-zone")].map(item => {
        const rect = item.getBoundingClientRect();
        return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
      })`);
      let drag = await startDrag(from, to);
      if (!drag) {
        await mouse('mouseReleased', to, { button: 'left', buttons: 0, clickCount: 1 });
        drag = await startDrag(from, to);
      }
      assert.ok(drag, 'Chromium starts a native image drag for ' + file.name);
      assert.equal(drag.items.find(item => item.mimeType === 'text/uri-list')?.data, expectedUrl);
      assert.equal(drag.items.some(item => item.mimeType.toLowerCase() === 'downloadurl'), false);
      await evaluate('window.receivedArtwork = null');
      for (const type of ['dragEnter', 'dragOver', 'drop']) await cdp.send('Input.dispatchDragEvent', { type, ...to, data: drag });
      assert.equal(await until('window.receivedArtwork'), expectedUrl);
      assert.deepEqual(await evaluate('fetch(receivedArtwork).then(async r => [...new Uint8Array(await r.arrayBuffer())])'), [...file.body]);

      await evaluate('window.capturedDownload = null; document.querySelector(".production-inspector-actions .production-primary").click()');
      assert.deepEqual(await until('window.capturedDownload'), { name: file.name, bytes: [...file.body] });
    }
    await evaluate('document.querySelector("#design-extras-list button").click()');
    assert.equal(await until(preview + '?.src'), direct, 'existing direct source stays intact');
    assert.equal(await evaluate(`filenameFromDisposition('inline; filename="John\\'s label.png"; filename*=UTF-8\\'\\'%GG', 'caller.png')`), "John's label.png");
    assert.equal(await evaluate(`filenameFromDisposition("inline; filename*=UTF-8''%GG", 'Éxact caller.png')`), 'Éxact caller.png');
  } finally {
    cdp?.close();
    browser.kill();
    server.closeAllConnections();
    imageServer.closeAllConnections();
    await Promise.all([server, imageServer].map(item => new Promise(resolve => item.close(resolve))));
  }
});

'use strict';

// Live GitHub Pages end-to-end verification against https://sgndai.github.io/chat-archive/
// Uses an isolated headless Chrome profile inside workspace (tests/.tmp-cdp-live-profile).
// Never touches the user's everyday browser.

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const http = require('http');
const assert = require('assert');

const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PROFILE_DIR = path.join(__dirname, '.tmp-cdp-live-profile');
const VIEWER_DIR = path.resolve(__dirname, '..', 'viewer');
const WORKSPACE_ROOT = path.resolve(__dirname, '..', '..');
const LIVE_URL = 'https://sgndai.github.io/chat-archive/';
const GM_HOST_BASE = 'http://gemini.google.com.test:8099';
const CDP_PORT = 9371;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function httpJson(url) {
    return new Promise((resolve, reject) => {
        http.get(url, (res) => {
            let buf = '';
            res.on('data', (d) => { buf += d; });
            res.on('end', () => { try { resolve(JSON.parse(buf)); } catch (e) { reject(e); } });
        }).on('error', reject);
    });
}

async function connectCdp(wsUrl) {
    const ws = new WebSocket(wsUrl);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
    let nextId = 1;
    const pending = new Map();
    ws.onmessage = (ev) => {
        const msg = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8'));
        if (msg.id && pending.has(msg.id)) {
            const { resolve, reject } = pending.get(msg.id);
            pending.delete(msg.id);
            if (msg.error) reject(new Error(JSON.stringify(msg.error)));
            else resolve(msg.result);
        }
    };
    return {
        ws,
        send(method, params = {}) {
            const id = nextId++;
            return new Promise((resolve, reject) => {
                pending.set(id, { resolve, reject });
                ws.send(JSON.stringify({ id, method, params }));
            });
        }
    };
}

async function evalJs(client, expression) {
    let finalExpr = expression.trim();
    if (finalExpr.startsWith('() =>') || finalExpr.startsWith('()=>')) finalExpr = `(${finalExpr})()`;
    const res = await client.send('Runtime.evaluate', { expression: finalExpr, awaitPromise: true, returnByValue: true, timeout: 60000 });
    if (res.exceptionDetails) throw new Error('Page eval exception: ' + JSON.stringify(res.exceptionDetails).slice(0, 1200));
    return res.result ? res.result.value : undefined;
}

async function waitFor(fn, timeoutMs = 20000, interval = 200) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
        const v = await fn();
        if (v) return v;
        await sleep(interval);
    }
    throw new Error('waitFor timed out');
}

async function setInputFiles(client, selector, files) {
    await client.send('DOM.enable');
    const doc = await client.send('DOM.getDocument');
    const node = await client.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector });
    await client.send('DOM.setFileInputFiles', { nodeId: node.nodeId, files });
}

async function run() {
    fs.rmSync(PROFILE_DIR, { recursive: true, force: true });

    const sample1Raw = fs.readFileSync(path.join(WORKSPACE_ROOT, 'gemini_Canvas 格式测试_2026-12-28.json'), 'utf8');
    const pageInner = JSON.parse(sample1Raw).raw_snapshot.payload[0];
    const envelope = JSON.stringify(`)]}'\n\n${JSON.stringify([[['wrb.fr', 'hNvQHb', JSON.stringify(pageInner), null, 'generic']]])}\n`).replace(/<\//g, '<\\/');
    const gmMockHtml = `<!doctype html><html><body><h1>GM Mock for LIVE</h1><script>
window.WIZ_global_data = { SNlM0e: 'TOK', cfb2h: 'bl', FdrFJe: 'fsid' };
const envelope = ${envelope};
const nf = window.fetch.bind(window);
window.fetch = (input, init) => {
    const u = typeof input === 'string' ? input : (input && input.url) || '';
    if (u.includes('batchexecute')) return Promise.resolve(new Response(envelope, { status: 200 }));
    return nf(input, init);
};
window.GM_xmlhttpRequest = function(opts) {
    setTimeout(() => opts.onload && opts.onload({ status: 200, response: new Blob(['ok'], { type: 'text/plain' }) }), 50);
    return { abort() {} };
};
</script></body></html>`;
    const gmServer = http.createServer((req, res) => {
        if (req.url.startsWith('/app/')) { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(gmMockHtml); }
        else { res.writeHead(404); res.end(); }
    });
    await new Promise((res) => gmServer.listen(8099, '127.0.0.1', res));

    const chrome = spawn(CHROME, [
        '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
        `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${PROFILE_DIR}`,
        '--no-proxy-server', '--disable-popup-blocking', '--window-size=1920,1150',
        '--host-resolver-rules=MAP gemini.google.com.test 127.0.0.1',
        '--no-sandbox', 'about:blank'
    ], { stdio: 'ignore' });

    let liveClient = null, gmClient = null, pushClient = null;
    try {
        await waitFor(async () => { try { return await httpJson(`http://127.0.0.1:${CDP_PORT}/json/version`); } catch (_) { return null; } }, 15000);
        const pageTarget = (await httpJson(`http://127.0.0.1:${CDP_PORT}/json/list`)).find((t) => t.type === 'page' && t.url === 'about:blank');
        liveClient = await connectCdp(pageTarget.webSocketDebuggerUrl);
        await liveClient.send('Page.enable');
        await liveClient.send('Runtime.enable');
        await liveClient.send('Network.enable');
        const badResponses = [];
        liveClient.ws.addEventListener('message', (ev) => {
            const m = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8'));
            if (m.method === 'Network.responseReceived' && m.params.response.status >= 400) {
                badResponses.push(`${m.params.response.status} ${m.params.response.url}`);
            }
        });
        await liveClient.send('Page.navigate', { url: LIVE_URL });

        await waitFor(() => evalJs(liveClient, `() => Boolean(window.ChatArchive && window.ChatArchive.App && window.ChatArchive.LibraryStore && !document.getElementById('library-view').hidden)`), 20000);
        await waitFor(() => evalJs(liveClient, `() => document.getElementById('lib-storage-status').textContent.includes('IndexedDB 已连接')`), 10000);

        // Import fixture into live origin's IndexedDB and verify reload durability
        await setInputFiles(liveClient, '#lib-input-json', [path.join(__dirname, 'fixtures', 'gemini-archive-sample.json')]);
        await waitFor(() => evalJs(liveClient, `() => document.querySelectorAll('#lib-grid .lib-card').length === 1`), 10000);
        await liveClient.send('Page.reload', { ignoreCache: true });
        await waitFor(() => evalJs(liveClient, `() => window.ChatArchive && window.ChatArchive.App && document.getElementById('lib-storage-status').textContent.includes('IndexedDB 已连接')`), 20000);
        await evalJs(liveClient, `() => window.ChatArchive.App.refreshLibrary()`);
        assert.strictEqual(await evalJs(liveClient, `() => window.ChatArchive.App.getLibraryMetas().length`), 1, 'live IndexedDB persists library after reload');
        console.log('LIVE-1: Library homepage + IndexedDB persistence + reload OK on', LIVE_URL);

        // Cross-origin userscript push from mock Gemini origin to REAL GitHub Pages viewer
        const versionInfo = await httpJson(`http://127.0.0.1:${CDP_PORT}/json/version`);
        const browserWs = await connectCdp(versionInfo.webSocketDebuggerUrl);
        const created = await browserWs.send('Target.createTarget', { url: 'about:blank' });
        browserWs.ws.close();
        const targets = await httpJson(`http://127.0.0.1:${CDP_PORT}/json/list`);
        const blankTarget = targets.find((t) => t.id === created.targetId);
        gmClient = await connectCdp(blankTarget.webSocketDebuggerUrl);
        await gmClient.send('Page.enable');
        await gmClient.send('Runtime.enable');
        await gmClient.send('Page.navigate', { url: `${GM_HOST_BASE}/app/9876543210abcdef` });
        await sleep(1000);
        await evalJs(gmClient, `(() => {
            localStorage.setItem('chatArchive.viewerUrl', ${JSON.stringify(LIVE_URL)});
            const s = document.createElement('script');
            s.textContent = ${JSON.stringify(fs.readFileSync(path.join(__dirname, '..', 'userscript', 'chat-archive.user.js'), 'utf8'))};
            document.documentElement.appendChild(s);
            s.remove();
            return true;
        })()`);
        await evalJs(gmClient, `() => {
            const sr = document.getElementById('chat-archive-controls').shadowRoot;
            sr.querySelector('[data-role="viewer-url"]').value = ${JSON.stringify(LIVE_URL.replace(/\/$/, ''))}; // no trailing slash
            sr.querySelector('[data-role="viewer-url"]').dispatchEvent(new Event('change', { bubbles: true }));
            const host = document.getElementById('chat-archive-controls'); host.dispatchEvent(new PointerEvent('pointerenter')); host.dispatchEvent(new MouseEvent('mouseenter'));
            return true;
        }`);
        await sleep(150);
        await evalJs(gmClient, `() => { document.getElementById('chat-archive-controls').shadowRoot.querySelector('[data-role="preview"]').click(); return true; }`);

        const pushedTarget = await waitFor(async () => {
            const list = await httpJson(`http://127.0.0.1:${CDP_PORT}/json/list`);
            return list.find((t) => t.type === 'page' && t.url.startsWith(LIVE_URL) && t.id !== pageTarget.id) || null;
        }, 20000, 250);
        pushClient = await connectCdp(pushedTarget.webSocketDebuggerUrl);
        await pushClient.send('Page.enable');
        await pushClient.send('Runtime.enable');

        await waitFor(() => evalJs(pushClient, `() => {
            const app = window.ChatArchive && window.ChatArchive.App;
            if (!app || !app._getState().state.conversations.length) return false;
            const st = app._getState().state;
            return Boolean(st.activeSessionId) && st.openerOrigin === ${JSON.stringify(GM_HOST_BASE)} && !document.getElementById('workbench-shell').hidden;
        }`), 15000, 250);

        const liveCheck = await evalJs(pushClient, `(async () => {
            const fonts = await document.fonts.load('16px KaTeX_Main');
            const katexCssLoaded = [...document.styleSheets].some(s => (s.href || '').includes('/chat-archive/vendor/katex/katex.min.css'));
            const prismLoaded = Boolean(window.Prism && window.Prism.languages && window.Prism.languages.python);
            await window.ChatArchive.App.flushLibrarySync();
            await window.ChatArchive.App.refreshLibrary();
            return {
                href: location.href,
                katexCssLoaded, fontLoaded: fonts.length > 0, prismLoaded,
                convTitle: window.ChatArchive.App._getState().state.conversations[0].title,
                libCount: window.ChatArchive.App.getLibraryMetas().length,
                libIds: window.ChatArchive.App.getLibraryMetas().map(m => m.convId),
                pushedCid: window.ChatArchive.App._getState().state.conversations[0].conversationId,
                openerOrigin: window.ChatArchive.App._getState().state.openerOrigin
            };
        })()`);
        console.log('LIVE-2 cross-origin push result:', liveCheck);
        assert.strictEqual(liveCheck.href, LIVE_URL, 'workbench resolved to canonical /chat-archive/ URL after redirect');
        assert.ok(liveCheck.katexCssLoaded && liveCheck.fontLoaded && liveCheck.prismLoaded, 'KaTeX CSS/fonts & Prism load on live GitHub Pages');
        assert.strictEqual(liveCheck.openerOrigin, GM_HOST_BASE);
        assert.ok(liveCheck.libCount >= 2, 'pushed conversation auto-upserted into live origin IndexedDB alongside imported one');

        assert.deepStrictEqual(badResponses, [], 'no 4xx/5xx subresource responses on live site: ' + badResponses.join(', '));
        console.log('\nALL LIVE GITHUB PAGES E2E CHECKS PASSED');
    } finally {
        try { if (pushClient) pushClient.ws.close(); } catch (_) {}
        try { if (gmClient) gmClient.ws.close(); } catch (_) {}
        try { if (liveClient) liveClient.ws.close(); } catch (_) {}
        chrome.kill();
        gmServer.close();
        await sleep(800);
        try { fs.rmSync(PROFILE_DIR, { recursive: true, force: true }); } catch (_) {}
    }
}

run().catch((err) => { console.error(err); process.exit(1); });

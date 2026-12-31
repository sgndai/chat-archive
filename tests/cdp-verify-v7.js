'use strict';

// Real-browser acceptance for Stage A + Stage B on Chromium:
// 1) Default Library homepage on direct open; real file input JSON multi-import & multi-conv array split;
//    raw IndexedDB two-table record counts; card conv marks & filters; real Page.reload durability.
// 2) Workbench round trip via ← 总库 button, debounced title/mark auto-sync to IndexedDB without manual flush.
// 3) Stage A real layout: process <details> above body, global codeWrap computed white-space & horizontal overflow,
//    title-header collapse, compact deleted badge & decoupled checkbox.
// 4) Simulated GitHub Pages project-site subpath hosting under /chat-archive/ (static server mapping to viewer/),
//    real userscript push from mock Gemini origin to subpath URL -> handshake + postMessage targetOrigin + auto-upsert.

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const http = require('http');
const assert = require('assert');

const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PROFILE_DIR = path.join(__dirname, '.tmp-cdp-v7-profile');
const SHOT_DIR = path.join(__dirname, 'screenshots');
const VIEWER_DIR = path.resolve(__dirname, '..', 'viewer');
const WORKSPACE_ROOT = path.resolve(__dirname, '..', '..');
const VIEWER_URL = 'http://localhost:8070/';
const SUBPATH_BASE = 'http://127.0.0.1:8098';
const SUBPATH_VIEWER_URL = `${SUBPATH_BASE}/chat-archive/`;
const GM_HOST_BASE = 'http://gemini.google.com.test:8097';
const CDP_PORT = 9367;
const JSZip = require(path.join(VIEWER_DIR, 'vendor/jszip.min.js'));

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

async function waitFor(fn, timeoutMs = 20000, interval = 150) {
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

async function shot(client, name) {
    await sleep(200);
    const r = await client.send('Page.captureScreenshot', { format: 'png' });
    const file = path.join(SHOT_DIR, name);
    fs.writeFileSync(file, Buffer.from(r.data, 'base64'));
    console.log('saved screenshot:', file);
}

function mimeFor(p) {
    if (p.endsWith('.html')) return 'text/html; charset=utf-8';
    if (p.endsWith('.js')) return 'text/javascript; charset=utf-8';
    if (p.endsWith('.css')) return 'text/css; charset=utf-8';
    if (p.endsWith('.woff2')) return 'font/woff2';
    if (p.endsWith('.svg')) return 'image/svg+xml';
    if (p.endsWith('.png')) return 'image/png';
    if (p.endsWith('.json')) return 'application/json';
    return 'application/octet-stream';
}

async function run() {
    fs.rmSync(PROFILE_DIR, { recursive: true, force: true });
    fs.mkdirSync(SHOT_DIR, { recursive: true });

    const zipTmpDir = path.join(__dirname, '.tmp-cdp-v7-import');
    fs.rmSync(zipTmpDir, { recursive: true, force: true });
    fs.mkdirSync(zipTmpDir, { recursive: true });

    // Build a real zip file with two JSON archives inside
    const gmFixturePath = path.join(__dirname, 'fixtures', 'gemini-archive-sample.json');
    const cgFixturePath = path.join(__dirname, 'fixtures', 'chatgpt-archive-sample.json');
    const multiFixturePath = path.join(__dirname, 'fixtures', 'chatgpt-native-multi.json');
    const zip = new JSZip();
    zip.file('a/gemini.json', fs.readFileSync(gmFixturePath, 'utf8'));
    zip.file('a/chatgpt.json', fs.readFileSync(cgFixturePath, 'utf8'));
    const zipPath = path.join(zipTmpDir, 'bundle.zip');
    fs.writeFileSync(zipPath, await zip.generateAsync({ type: 'nodebuffer' }));

    // Subpath static server (simulates GitHub Pages serving repo's viewer/ at /chat-archive/)
    const subServer = http.createServer((req, res) => {
        const pathname = decodeURIComponent(new URL(req.url, SUBPATH_BASE).pathname);
        if (!pathname.startsWith('/chat-archive')) { res.writeHead(404); res.end('not found'); return; }
        let rel = pathname.slice('/chat-archive'.length).replace(/^\/+/, '');
        if (!rel) rel = 'index.html';
        const full = path.resolve(VIEWER_DIR, rel);
        if (!full.startsWith(VIEWER_DIR) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
            res.writeHead(404); res.end('not found'); return;
        }
        res.writeHead(200, { 'Content-Type': mimeFor(full), 'Cache-Control': 'no-store' });
        res.end(fs.readFileSync(full));
    });
    await new Promise((res) => subServer.listen(8098, '127.0.0.1', res));

    // Mock Gemini host for real userscript push to subpath URL
    const sample1Raw = fs.readFileSync(path.join(WORKSPACE_ROOT, 'gemini_Canvas 格式测试_2026-12-28.json'), 'utf8');
    const pageInner = JSON.parse(sample1Raw).raw_snapshot.payload[0];
    const envelope = JSON.stringify(`)]}'\n\n${JSON.stringify([[['wrb.fr', 'hNvQHb', JSON.stringify(pageInner), null, 'generic']]])}\n`).replace(/<\//g, '<\\/');
    const gmMockHtml = `<!doctype html><html><body><h1>GM Mock</h1><script>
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
    await new Promise((res) => gmServer.listen(8097, '127.0.0.1', res));

    const chrome = spawn(CHROME, [
        '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
        `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${PROFILE_DIR}`,
        '--no-proxy-server', '--disable-popup-blocking', '--window-size=1920,1150',
        '--host-resolver-rules=MAP gemini.google.com.test 127.0.0.1',
        '--no-sandbox', 'about:blank'
    ], { stdio: 'ignore' });

    let viewerClient = null, browserClient = null;
    try {
        const version = await waitFor(async () => { try { return await httpJson(`http://127.0.0.1:${CDP_PORT}/json/version`); } catch (_) { return null; } }, 15000);
        browserClient = await connectCdp(version.webSocketDebuggerUrl);
        const pageTarget = (await httpJson(`http://127.0.0.1:${CDP_PORT}/json/list`)).find((t) => t.type === 'page' && t.url === 'about:blank');
        viewerClient = await connectCdp(pageTarget.webSocketDebuggerUrl);
        await viewerClient.send('Page.enable');
        await viewerClient.send('Runtime.enable');
        await viewerClient.send('Emulation.setDeviceMetricsOverride', { width: 1800, height: 1080, deviceScaleFactor: 1, mobile: false });
        await viewerClient.send('Page.navigate', { url: VIEWER_URL });
        await waitFor(() => evalJs(viewerClient, `() => Boolean(window.ChatArchive && window.ChatArchive.App && !document.getElementById('library-view').hidden)`), 10000);

        // ============ B1: Real IndexedDB library import, filters, durability across reload ============
        await waitFor(() => evalJs(viewerClient, `() => document.getElementById('lib-storage-status').textContent.includes('IndexedDB 已连接')`), 10000);
        const emptyStateOk = await evalJs(viewerClient, `() => !document.getElementById('lib-empty').hidden && document.getElementById('workbench-shell').hidden`);
        assert.ok(emptyStateOk, 'default entry shows library onboarding empty state');

        // Real file input import: multi-conversation ChatGPT native array -> split into multiple records
        await setInputFiles(viewerClient, '#lib-input-json', [multiFixturePath]);
        const expectedSplitCount = await evalJs(viewerClient, `() => JSON.parse(${JSON.stringify(fs.readFileSync(multiFixturePath, 'utf8'))}).length`);
        await waitFor(() => evalJs(viewerClient, `() => document.querySelectorAll('#lib-grid .lib-card').length === ${expectedSplitCount} ? true : false`), 10000);
        // Also real ZIP input import (contains gemini + chatgpt)
        await setInputFiles(viewerClient, '#lib-input-zip', [zipPath]);
        const expectedTotal = expectedSplitCount + 2;
        await waitFor(() => evalJs(viewerClient, `() => document.querySelectorAll('#lib-grid .lib-card').length === ${expectedTotal} ? true : false`), 10000);

        const rawIdbCounts = await evalJs(viewerClient, `() => new Promise((resolve, reject) => {
            const r = indexedDB.open('ChatArchiveLibraryDB');
            r.onsuccess = () => {
                const db = r.result;
                const tx = db.transaction(['conversations_meta', 'conversations_payload'], 'readonly');
                const out = {};
                const q1 = tx.objectStore('conversations_meta').getAll();
                q1.onsuccess = () => { out.metaCount = q1.result.length; out.firstMetaKeys = Object.keys(q1.result[0]).sort(); };
                const q2 = tx.objectStore('conversations_payload').count();
                q2.onsuccess = () => { out.payloadCount = q2.result; };
                tx.oncomplete = () => resolve(out);
            };
            r.onerror = () => reject(r.error);
        })`);
        console.log('B1 raw IndexedDB table counts & meta keys:', rawIdbCounts);
        assert.strictEqual(rawIdbCounts.metaCount, expectedTotal);
        assert.strictEqual(rawIdbCounts.payloadCount, expectedTotal);
        assert.ok(rawIdbCounts.firstMetaKeys.includes('turnCount') && rawIdbCounts.firstMetaKeys.includes('convMarks') && rawIdbCounts.firstMetaKeys.includes('searchTextSnippet'));
        assert.ok(!rawIdbCounts.firstMetaKeys.includes('payload'), 'meta table holds lightweight fields only');

        // Card marks: star first card, delete second card -> hidden by default -> status=deleted shows it
        await evalJs(viewerClient, `() => {
            const cards = document.querySelectorAll('#lib-grid .lib-card');
            cards[0].querySelector('[data-lib-mark="starred"]').click();
            cards[1].querySelector('[data-lib-mark="deleted"]').click();
            return true;
        }`);
        await waitFor(() => evalJs(viewerClient, `() => document.querySelectorAll('#lib-grid .lib-card').length === ${expectedTotal - 1}`), 10000);
        const deletedFilterCount = await evalJs(viewerClient, `() => {
            const s = document.getElementById('lib-filter-status');
            s.value = 'deleted';
            s.dispatchEvent(new Event('change', { bubbles: true }));
            return document.querySelectorAll('#lib-grid .lib-card').length;
        }`);
        assert.strictEqual(deletedFilterCount, 1, 'deleted filter reveals only archived-deleted conversation');
        await evalJs(viewerClient, `() => { document.getElementById('lib-btn-reset-filters').click(); document.getElementById('lib-btn-starred').click(); return true; }`);
        assert.strictEqual(await evalJs(viewerClient, `() => document.querySelectorAll('#lib-grid .lib-card').length`), 1, 'Starred filter shows 1 starred card');
        await evalJs(viewerClient, `() => document.getElementById('lib-btn-starred').click()`);

        await shot(viewerClient, 'v7-01-library-home-filtered.png');

        // Real Page.reload -> library persists in real Chromium IndexedDB
        await viewerClient.send('Page.reload', { ignoreCache: true });
        await waitFor(() => evalJs(viewerClient, `() => window.ChatArchive && window.ChatArchive.App && !document.getElementById('library-view').hidden && document.getElementById('lib-storage-status').textContent.includes('IndexedDB 已连接')`), 15000);
        await waitFor(() => evalJs(viewerClient, `() => document.querySelectorAll('#lib-grid .lib-card').length`), 5000);
        await appRefreshLib(viewerClient);
        assert.strictEqual(await evalJs(viewerClient, `() => window.ChatArchive.App.getLibraryMetas().length`), expectedTotal, 'all meta records survive real browser reload');
        assert.strictEqual(await evalJs(viewerClient, `() => document.querySelectorAll('#lib-grid .lib-card').length`), expectedTotal - 1, 'default filter still hides deleted card after reload');

        // ============ B2 & A: Open card, workbench edits debounce-sync to IDB, ← 总库 roundtrip & Stage A checks ============
        await evalJs(viewerClient, `() => { window.ChatArchive.App.loadArchiveData(${JSON.stringify(fs.readFileSync(cgFixturePath, 'utf8'))}, 'cg.json'); return true; }`);
        const titleEdited = '浏览器回写同步标题';
        await evalJs(viewerClient, `(() => {
            const app = window.ChatArchive.App;
            document.getElementById('btn-rename-title').click();
            const inp = document.getElementById('conv-title-input');
            inp.value = ${JSON.stringify(titleEdited)};
            inp.dispatchEvent(new Event('input', { bubbles: true }));
            inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
            app.toggleMessageMark('a1_main', 'starred', true);
            return true;
        })()`);
        // Wait > debounce (700ms) for automatic writeback to IndexedDB
        await waitFor(async () => {
            const t = await evalJs(viewerClient, `() => new Promise((resolve, reject) => {
                const r = indexedDB.open('ChatArchiveLibraryDB');
                r.onsuccess = () => {
                    const db = r.result;
                    const tx = db.transaction('conversations_meta', 'readonly');
                    const q = tx.objectStore('conversations_meta').getAll();
                    q.onsuccess = () => resolve(q.result.some(m => m.title === ${JSON.stringify(titleEdited)}));
                };
            })`);
            return t;
        }, 8000, 250);
        console.log('B2 debounced title auto-sync to IndexedDB verified');

        // Stage A: process details top in detail + stream, global codeWrap real CSS wrapping
        const stageA = await evalJs(viewerClient, `(() => {
            const app = window.ChatArchive.App;
            const d = document.querySelector('.detail-card');
            const pd = d.querySelector('.stream-process');
            const procBeforeBody = pd ? (pd.compareDocumentPosition(d.querySelector('.detail-body')) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0 : 'no-proc-node';
            const longComment = '超长单行中文注释用于检验自动换行是否在右边界折行而不出现横向滚动条 '.repeat(30);
            const code = Array.from({ length: 14 }, (_, i) => 'print(' + i + ') # ' + longComment).join('\\n');
            const native = { title: 'WrapTest', mapping: { u1: { id: 'u1', parent: null, children: [], message: { id: 'm1', author: { role: 'user' }, content: { content_type: 'text', parts: ['\`\`\`python\\n' + code + '\\n\`\`\`'] } } } } };
            app.loadArchiveData(native, 'wrap.json');
            const pre = document.querySelector('#reading-pane pre.code-wrapable');
            const wrapBtn = document.querySelector('#reading-pane .code-wrap-btn');
            const initialWs = getComputedStyle(pre).whiteSpace;
            const initialScrollW = pre.scrollWidth, initialClientW = pre.clientWidth;
            wrapBtn.click();
            const afterWs = getComputedStyle(pre).whiteSpace;
            const afterScrollW = pre.scrollWidth;
            const wrapBtnsHighlightAfterOff = [...document.querySelectorAll('#reading-pane .code-wrap-btn')].every(b => b.getAttribute('aria-pressed') === 'false');
            wrapBtn.click(); // back on
            return { procBeforeBody, initialWs, afterWs, initialScrollW, initialClientW, afterScrollW, wrapBtnsHighlightAfterOff, wrapOnNow: getComputedStyle(pre).whiteSpace };
        })()`);
        console.log('Stage A real wrap metrics:', stageA);
        assert.strictEqual(stageA.initialWs, 'pre-wrap');
        assert.ok(stageA.initialScrollW <= stageA.initialClientW + 2, `wrapped pre has no horizontal overflow: ${stageA.initialScrollW} <= ${stageA.initialClientW}`);
        assert.strictEqual(stageA.afterWs, 'pre');
        assert.ok(stageA.afterScrollW > stageA.initialClientW, 'unwrapped pre has horizontal overflow as expected');
        assert.strictEqual(stageA.wrapBtnsHighlightAfterOff, true);
        assert.strictEqual(stageA.wrapOnNow, 'pre-wrap');

        // Title header click collapse & deleted decoupling in real browser
        const headerCheck = await evalJs(viewerClient, `(() => {
            const bodyHidden0 = document.getElementById('info-card-body').hidden;
            document.getElementById('conv-title-text').click();
            const bodyHidden1 = document.getElementById('info-card-body').hidden;
            document.querySelector('#info-card .info-title-row').click();
            const bodyHidden2 = document.getElementById('info-card-body').hidden;
            window.ChatArchive.App.toggleMessageMark('u1', 'deleted', true);
            const cb = document.querySelector('#msg-list [data-node-id="u1"] input.row-check');
            cb.checked = true;
            cb.dispatchEvent(new Event('change', { bubbles: true }));
            const delKept = window.ChatArchive.App._getState().currentConv().marks.messages.u1.deleted === true;
            const delBadge = Boolean(document.querySelector('#msg-list .mark-badge-del'));
            return { toggled: bodyHidden1 !== bodyHidden0, restored: bodyHidden2 === bodyHidden0, delKept, delBadge, externalGridGone: !document.querySelector('.left-batch-bar'), compactLinksInside: Boolean(document.querySelector('#info-card-body .left-compact-links')) };
        })()`);
        console.log('Stage A header & marks check:', headerCheck);
        assert.ok(headerCheck.toggled && headerCheck.restored && headerCheck.delKept && headerCheck.delBadge && headerCheck.externalGridGone && headerCheck.compactLinksInside);

        // ← 总库 button from workbench
        await evalJs(viewerClient, `() => { document.getElementById('btn-back-library').click(); return true; }`);
        await waitFor(() => evalJs(viewerClient, `() => !document.getElementById('library-view').hidden && document.getElementById('workbench-shell').hidden`), 5000);

        // ============ GitHub Pages subpath hosting + cross-origin userscript push ============
        const pageTarget2 = await browserClient.send('Target.createTarget', { url: 'about:blank' });
        const gmTarget = (await httpJson(`http://127.0.0.1:${CDP_PORT}/json/list`)).find((t) => t.id === pageTarget2.targetId);
        const gmClient = await connectCdp(gmTarget.webSocketDebuggerUrl);
        await gmClient.send('Page.enable');
        await gmClient.send('Runtime.enable');
        await gmClient.send('Page.navigate', { url: `${GM_HOST_BASE}/app/0123456789abcdef` });
        await sleep(800);
        await evalJs(gmClient, `(() => {
            localStorage.setItem('chatArchive.viewerUrl', ${JSON.stringify(SUBPATH_VIEWER_URL)});
            const s = document.createElement('script');
            s.textContent = ${JSON.stringify(fs.readFileSync(path.join(__dirname, '..', 'userscript', 'chat-archive.user.js'), 'utf8'))};
            document.documentElement.appendChild(s);
            s.remove();
            return true;
        })()`);
        await evalJs(gmClient, `() => {
            const sr = document.getElementById('chat-archive-controls').shadowRoot;
            const host = document.getElementById('chat-archive-controls'); host.dispatchEvent(new PointerEvent('pointerenter')); host.dispatchEvent(new MouseEvent('mouseenter'));
            const cb = sr.querySelector('[data-role="include-assets"]');
            if (!cb.checked) cb.click();
            return true;
        }`);
        await sleep(150);
        await evalJs(gmClient, `() => { document.getElementById('chat-archive-controls').shadowRoot.querySelector('[data-role="preview"]').click(); return true; }`);

        const subTarget = await waitFor(async () => {
            const list = await httpJson(`http://127.0.0.1:${CDP_PORT}/json/list`);
            return list.find((t) => t.type === 'page' && t.url.startsWith(SUBPATH_VIEWER_URL)) || null;
        }, 15000, 200);
        const subClient = await connectCdp(subTarget.webSocketDebuggerUrl);
        await subClient.send('Page.enable');
        await subClient.send('Runtime.enable');

        try {
            await waitFor(() => evalJs(subClient, `() => {
                const app = window.ChatArchive && window.ChatArchive.App;
                if (!app || !app._getState().state.conversations.length) return false;
                const st = app._getState().state;
                return Boolean(st.activeSessionId) && st.openerOrigin === 'http://gemini.google.com.test:8097' && !document.getElementById('workbench-shell').hidden;
            }`), 12000, 250);
        } catch (e) {
            const subDiag = await evalJs(subClient, `() => { const st = window.ChatArchive && window.ChatArchive.App && window.ChatArchive.App._getState().state; return { url: location.href, appLoaded: !!(window.ChatArchive && window.ChatArchive.App), convLen: st ? st.conversations.length : -1, sess: st && st.activeSessionId, openerOrigin: st && st.openerOrigin, wbHidden: document.getElementById('workbench-shell') && document.getElementById('workbench-shell').hidden }; }`);
            const gmDiag = await evalJs(gmClient, `() => { const h = document.getElementById('chat-archive-controls'); return { hasHost: !!h, status: h ? h.shadowRoot.querySelector('[data-role="status"]')?.textContent || h.shadowRoot.textContent.slice(0,200) : '' }; }`);
            console.log('SUBPATH DIAG:', { subDiag, gmDiag });
            throw e;
        }

        // Check relative vendor resources + KaTeX font load under /chat-archive/ subpath + auto-upsert into subpath IDB
        const subCheck = await evalJs(subClient, `(async () => {
            const fonts = await document.fonts.load('16px KaTeX_Main');
            const katexCssLoaded = [...document.styleSheets].some(s => (s.href || '').includes('/chat-archive/vendor/katex/katex.min.css'));
            const prismLoaded = Boolean(window.Prism && window.Prism.languages && window.Prism.languages.python);
            await window.ChatArchive.App.flushLibrarySync();
            await window.ChatArchive.App.refreshLibrary();
            return {
                href: location.href,
                katexCssLoaded, fontLoaded: fonts.length > 0, prismLoaded,
                libCount: window.ChatArchive.App.getLibraryMetas().length,
                openerOrigin: window.ChatArchive.App._getState().state.openerOrigin
            };
        })()`);
        console.log('GitHub Pages subpath simulation check:', subCheck);
        assert.strictEqual(subCheck.href, SUBPATH_VIEWER_URL);
        assert.ok(subCheck.katexCssLoaded && subCheck.fontLoaded && subCheck.prismLoaded, 'vendor assets load via relative paths under /chat-archive/');
        assert.ok(subCheck.libCount >= 1, 'pushed conversation auto-upserted into IndexedDB on subpath origin');
        assert.strictEqual(subCheck.openerOrigin, 'http://gemini.google.com.test:8097');

        try { await subClient.ws.close(); } catch (_) {}
        try { await gmClient.ws.close(); } catch (_) {}
        fs.rmSync(zipTmpDir, { recursive: true, force: true });
        console.log('\nALL CDP V7 STAGE A + B + PAGES SUBPATH CHECKS PASSED');
    } finally {
        try { if (viewerClient) viewerClient.ws.close(); } catch (_) {}
        try { if (browserClient) browserClient.ws.close(); } catch (_) {}
        chrome.kill();
        subServer.close();
        gmServer.close();
    }
}

async function appRefreshLib(client) {
    await evalJs(client, `() => window.ChatArchive.App.refreshLibrary()`);
}

run().catch((err) => { console.error(err); process.exit(1); });

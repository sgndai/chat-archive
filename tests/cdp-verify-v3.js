'use strict';

// Real-browser verification for userscript v3 (stay-on-page collection, cancel, timeout retry/degrade,
// popup-blocked fallback, theme/brand adaptation) and viewer reading width (symmetric drag + full-width).
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const http = require('http');
const assert = require('assert');

const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PROFILE_DIR = path.join(__dirname, '.tmp-cdp-v3-profile');
const SHOT_DIR = path.join(__dirname, 'screenshots');
const WORKSPACE_ROOT = path.resolve(__dirname, '..', '..');
const VIEWER_BASE = 'http://127.0.0.1:8091';
const HOST_BASE = 'http://gemini.google.com.test:8092';
const CG_HOST_BASE = 'http://chatgpt.com.test:8092';
const VIEWER_URL = `${VIEWER_BASE}/chat-archive/viewer/`;
const CDP_PORT = 9348;

fs.mkdirSync(SHOT_DIR, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.txt': 'text/plain; charset=utf-8'
};

function wrapGeminiEnvelope(innerP) {
    return `)]}'\n\n${JSON.stringify([[['wrb.fr', 'hNvQHb', JSON.stringify(innerP), null, 'generic']]])}\n`;
}

function buildMockGeminiHtml() {
    // Build 2 realistic pages from real Gemini export turns, plus an optional generated image for asset-cancel test.
    const gm = JSON.parse(fs.readFileSync(path.join(WORKSPACE_ROOT, 'gemini_01 研究生研究进展信息对齐_2026-12-28 (1).json'), 'utf8'));
    const realPage = gm.raw_snapshot.payload[0];
    const turns = realPage[0];
    const firstHalf = turns.slice(0, Math.ceil(turns.length / 2));
    const secondHalf = turns.slice(Math.ceil(turns.length / 2));
    const page1 = [firstHalf, 'CURSOR_PART_2'];
    const page2 = [secondHalf, null];

    // Turn copy with a synthetic generated image for asset cancellation test (keeps real turn structure otherwise)
    const assetTurn = JSON.parse(JSON.stringify(firstHalf[0]));
    const isCand = (n) => Array.isArray(n) && typeof n[0] === 'string' && n[0].startsWith('rc_');
    let node = assetTurn[3][0];
    const foundCands = [];
    for (let depth = 0; depth < 6 && Array.isArray(node); depth++) {
        if (isCand(node)) { foundCands.push(node); break; }
        if (node.some(isCand)) { foundCands.push(...node.filter(isCand)); break; }
        node = node[0];
    }
    const leaf = [null, 1, 'mock-gen.png', 'https://lh3.googleusercontent.com/mock/img123=s0', 0,0,0,0,0,0,0, 'image/png'];
    if (foundCands[0]) {
        foundCands[0][2] = Array.isArray(foundCands[0][2]) ? foundCands[0][2].concat([leaf]) : [leaf];
    }
    const singlePageWithImg = [[assetTurn].concat(firstHalf.slice(1)), null];

    const envelopes = {
        p1: wrapGeminiEnvelope(page1),
        p2: wrapGeminiEnvelope(page2),
        singleWithImg: wrapGeminiEnvelope(singlePageWithImg)
    };

    return `<!doctype html><html lang="zh-CN" class="dark-theme" style="color-scheme: dark;"><head><meta charset="utf-8"><title>Gemini Mock</title>
        <style>body{margin:0;padding:40px;background:#1b1c1e;color:#eee;font-family:sans-serif;}</style></head><body>
        <h1>Gemini Mock Host (Dark)</h1>
        <script>
            window.__fetchCalls = [];
            window.__scenario = 'hang-page2';
            window.__gmCalls = 0;
            window.__gmAborts = 0;
            window.WIZ_global_data = { SNlM0e: 'AT_MOCK_TOKEN', cfb2h: 'bl_mock', FdrFJe: 'fsid_mock' };
            const envelopes = ${JSON.stringify(envelopes)};
            const nativeFetch = window.fetch.bind(window);
            window.fetch = function(input, options) {
                const url = typeof input === 'string' ? input : (input && input.url) || '';
                if (url.includes('batchexecute')) {
                    window.__fetchCalls.push({ url, ts: Date.now() });
                    const params = new URLSearchParams(options && options.body || '');
                    const fReq = JSON.parse(params.get('f.req') || '[]');
                    const args = JSON.parse(fReq[0][0][1]);
                    const cursor = args[2];
                    const sig = options && options.signal;
                    if (window.__scenario === 'hang-page2') {
                        if (!cursor) return Promise.resolve(new Response(envelopes.p1, { status: 200 }));
                        return new Promise((resolve, reject) => {
                            window.__page2StartedAt = Date.now();
                            if (sig) sig.addEventListener('abort', () => { window.__page2Aborted = true; reject(new DOMException('Aborted', 'AbortError')); });
                        });
                    }
                    if (window.__scenario === 'fail-page1') {
                        return new Promise((resolve, reject) => {
                            window.__page1FailCalls = (window.__page1FailCalls || 0) + 1;
                            setTimeout(() => reject(new TypeError('Failed to fetch (mock page1)')), 30);
                        });
                    }
                    if (window.__scenario === 'fail-page2') {
                        if (!cursor) return Promise.resolve(new Response(envelopes.p1, { status: 200 }));
                        return new Promise((resolve, reject) => {
                            window.__page2FailCalls = (window.__page2FailCalls || 0) + 1;
                            setTimeout(() => reject(new TypeError('Failed to fetch (mock)')), 40);
                        });
                    }
                    if (window.__scenario === 'cancel-assets') {
                        return Promise.resolve(new Response(envelopes.singleWithImg, { status: 200 }));
                    }
                    return Promise.resolve(new Response(envelopes.singleWithImg, { status: 200 }));
                }
                return nativeFetch(input, options);
            };
            window.GM_xmlhttpRequest = function(opts) {
                window.__gmCalls++;
                let aborted = false;
                const handle = {
                    abort() {
                        if (aborted) return;
                        aborted = true;
                        window.__gmAborts++;
                        setTimeout(() => { if (opts.onabort) opts.onabort(); }, 0);
                    }
                };
                return handle;
            };
        </script></body></html>`;
}

function buildMockChatGPTHtml() {
    return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>ChatGPT Mock</title>
        <style>body{margin:0;padding:40px;background:#ffffff;color:#222;font-family:sans-serif;}</style>
        <script>
            localStorage.setItem('chatArchive.workspaceType', 'team');
            localStorage.setItem('chatArchive.workspaceId', '');
        </script></head><body><h1>ChatGPT Mock Host (Light)</h1></body></html>`;
}

function startServers() {
    const s1 = http.createServer((req, res) => {
        const urlPath = decodeURIComponent(new URL(req.url, VIEWER_BASE).pathname);
        const safePath = path.normalize(path.join(WORKSPACE_ROOT, urlPath));
        if (!safePath.startsWith(WORKSPACE_ROOT)) { res.writeHead(403); res.end(); return; }
        fs.stat(safePath, (err, st) => {
            let fp = safePath;
            if (!err && st.isDirectory()) fp = path.join(safePath, 'index.html');
            fs.stat(fp, (e2, st2) => {
                if (e2 || !st2.isFile()) { res.writeHead(404); res.end('not found'); return; }
                res.writeHead(200, { 'Content-Type': MIME[path.extname(fp).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-store' });
                fs.createReadStream(fp).pipe(res);
            });
        });
    });
    const s2 = http.createServer((req, res) => {
        const urlPath = decodeURIComponent(new URL(req.url, 'http://127.0.0.1:8092').pathname);
        if (urlPath.startsWith('/app/') || urlPath.startsWith('/u/')) {
            res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-store' });
            res.end(buildMockGeminiHtml());
            return;
        }
        if (urlPath.startsWith('/c/')) {
            res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-store' });
            res.end(buildMockChatGPTHtml());
            return;
        }
        res.writeHead(404); res.end();
    });
    return new Promise((resolve) => {
        let ready = 0;
        const done = () => { ready++; if (ready === 2) resolve({ s1, s2 }); };
        s1.listen(8091, '127.0.0.1', done);
        s2.listen(8092, '127.0.0.1', done);
    });
}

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
        const msg = JSON.parse(ev.data);
        if (msg.id && pending.has(msg.id)) {
            const { resolve, reject } = pending.get(msg.id);
            pending.delete(msg.id);
            if (msg.error) reject(new Error(JSON.stringify(msg.error)));
            else resolve(msg.result);
        }
    };
    function send(method, params = {}) {
        const id = nextId++;
        return new Promise((resolve, reject) => {
            pending.set(id, { resolve, reject });
            ws.send(JSON.stringify({ id, method, params }));
        });
    }
    return { ws, send };
}

async function evalJs(client, expression) {
    let finalExpr = expression.trim();
    if (finalExpr.startsWith('() =>') || finalExpr.startsWith('()=>')) finalExpr = `(${finalExpr})()`;
    const res = await client.send('Runtime.evaluate', { expression: finalExpr, awaitPromise: true, returnByValue: true, timeout: 30000 });
    if (res.exceptionDetails) throw new Error('Page eval exception: ' + JSON.stringify(res.exceptionDetails).slice(0, 800));
    return res.result.value;
}

async function waitFor(fn, timeoutMs = 15000, interval = 200) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
        const v = await fn();
        if (v) return v;
        await sleep(interval);
    }
    throw new Error('waitFor timed out');
}

async function shot(client, name) {
    await sleep(250);
    const r = await client.send('Page.captureScreenshot', { format: 'png' });
    const file = path.join(SHOT_DIR, name);
    fs.writeFileSync(file, Buffer.from(r.data, 'base64'));
    console.log('saved screenshot:', file);
}

async function findViewerTarget(urlSubstr) {
    return waitFor(async () => {
        const list = await httpJson(`http://127.0.0.1:${CDP_PORT}/json/list`);
        return list.find((t) => t.type === 'page' && t.url.includes(urlSubstr) && !t.url.includes('mock'));
    }, 12000);
}

async function injectUserscript(client) {
    const src = fs.readFileSync(path.resolve(__dirname, '..', 'userscript', 'chat-archive.user.js'), 'utf8');
    return evalJs(client, `(() => {
        localStorage.setItem('chatArchive.viewerUrl', ${JSON.stringify(VIEWER_URL)});
        const s = document.createElement('script');
        s.textContent = ${JSON.stringify(src)};
        document.documentElement.appendChild(s);
        s.remove();
        const host = document.getElementById('chat-archive-controls');
        return { injected: !!host, shadow: !!(host && host.shadowRoot) };
    })()`);
}

async function main() {
    const { s1, s2 } = await startServers();
    fs.rmSync(PROFILE_DIR, { recursive: true, force: true });
    const proc = spawn(CHROME, [
        '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
        '--window-size=1920,1080', `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${PROFILE_DIR}`,
        '--no-proxy-server', '--disable-popup-blocking', '--host-resolver-rules=MAP gemini.google.com.test 127.0.0.1, MAP chatgpt.com.test 127.0.0.1', '--no-sandbox', 'about:blank'
    ], { stdio: 'ignore' });

    const clients = [];
    try {
        let targets = null;
        for (let i = 0; i < 50; i++) {
            try { targets = await httpJson(`http://127.0.0.1:${CDP_PORT}/json/list`); if (targets && targets.length) break; } catch (_) {}
            await sleep(250);
        }
        const firstPage = targets.find((t) => t.type === 'page') || targets[0];
        const gmClient = await connectCdp(firstPage.webSocketDebuggerUrl);
        clients.push(gmClient);
        await gmClient.send('Page.enable');
        await gmClient.send('Runtime.enable');
        await gmClient.send('Emulation.setDeviceMetricsOverride', { width: 1600, height: 1000, deviceScaleFactor: 1, mobile: false });

        // ============ A. Gemini host dark mode + blue accent + cancel during page 2 ============
        await gmClient.send('Page.navigate', { url: `${HOST_BASE}/app/0123456789abcdef` });
        await sleep(1200);
        console.log('gm page url/title:', await evalJs(gmClient, '() => location.href + " | " + document.title'));
        const inj = await injectUserscript(gmClient);
        assert.ok(inj.injected && inj.shadow);
        await sleep(300);

        const gmInit = await evalJs(gmClient, `() => {
            const host = document.getElementById('chat-archive-controls');
            const sr = host.shadowRoot;
            const toggle = sr.getElementById('chat-archive-toggle');
            toggle.click();
            const panel = sr.getElementById('chat-archive-panel');
            const details = sr.querySelector('[data-role="advanced-details"]');
            const cancel = sr.querySelector('[data-role="cancel"]');
            return {
                darkClass: host.classList.contains('ca-dark'),
                geminiClass: host.classList.contains('ca-gemini'),
                accentVar: getComputedStyle(host).getPropertyValue('--ca-accent').trim(),
                panelBg: getComputedStyle(panel).backgroundColor,
                ballOpacityIdle: getComputedStyle(toggle).opacity,
                detailsOpenDefault: details.open,
                cancelHiddenInit: cancel.hidden
            };
        }`);
        console.log('Gemini panel init:', gmInit);
        assert.strictEqual(gmInit.darkClass, true);
        assert.strictEqual(gmInit.geminiClass, true);
        assert.strictEqual(gmInit.accentVar, '#669df6', 'dark Gemini star-blue accent');
        assert.strictEqual(gmInit.panelBg, 'rgb(42, 43, 48)', 'dark panel bg #2a2b30');
        assert.strictEqual(gmInit.detailsOpenDefault, false, 'advanced details collapsed by default');
        assert.strictEqual(gmInit.cancelHiddenInit, true);

        // MutationObserver live theme switch dark -> light -> dark
        const liveTheme = await evalJs(gmClient, `(async () => {
            const sleep = (ms) => new Promise(r => setTimeout(r, ms));
            const host = document.getElementById('chat-archive-controls');
            document.documentElement.style.colorScheme = 'light';
            document.documentElement.classList.remove('dark-theme');
            document.documentElement.style.backgroundColor = '#faf9f7';
            document.body.style.backgroundColor = '#faf9f7';
            await sleep(80);
            const lightClassApplied = !host.classList.contains('ca-dark');
            document.documentElement.style.colorScheme = 'dark';
            document.documentElement.classList.add('dark-theme');
            await sleep(80);
            const backToDark = host.classList.contains('ca-dark');
            document.documentElement.style.backgroundColor = '';
            document.body.style.backgroundColor = '';
            return { lightClassApplied, backToDark };
        })()`);
        console.log('MutationObserver theme switch:', liveTheme);
        assert.strictEqual(liveTheme.lightClassApplied, true);
        assert.strictEqual(liveTheme.backToDark, true);

        // Uncheck include-assets & start hang-page2 collection
        await evalJs(gmClient, `() => {
            const sr = document.getElementById('chat-archive-controls').shadowRoot;
            const cb = sr.querySelector('[data-role="include-assets"]');
            if (cb.checked) cb.click();
            sr.querySelector('[data-role="preview"]').click();
            return true;
        }`);
        await sleep(500);
        const duringCollect = await evalJs(gmClient, `() => {
            const host = document.getElementById('chat-archive-controls');
            const sr = host.shadowRoot;
            return {
                statusText: sr.querySelector('[data-role="status"]').textContent,
                cancelVisible: !sr.querySelector('[data-role="cancel"]').hidden,
                collectingClass: host.classList.contains('ca-collecting'),
                ballOpacityDuringCollect: getComputedStyle(sr.getElementById('chat-archive-toggle')).opacity
            };
        }`);
        console.log('During Gemini page 2 hang:', duringCollect);
        assert.ok(duringCollect.statusText.startsWith('正在读取第 2 页历史（已获 '), 'pre-fetch progress text shown: ' + duringCollect.statusText);
        assert.strictEqual(duringCollect.cancelVisible, true);
        assert.strictEqual(duringCollect.collectingClass, true);
        await shot(gmClient, 'v3-01-gemini-dark-collecting-cancel.png');

        // Click cancel -> pageFetch signal aborted, UI restored, NO window opened
        await evalJs(gmClient, `() => {
            document.getElementById('chat-archive-controls').shadowRoot.querySelector('[data-role="cancel"]').click();
            return true;
        }`);
        await sleep(400);
        const afterCancel = await evalJs(gmClient, `() => {
            const host = document.getElementById('chat-archive-controls');
            const sr = host.shadowRoot;
            return {
                page2Aborted: window.__page2Aborted === true,
                statusText: sr.querySelector('[data-role="status"]').textContent,
                cancelHidden: sr.querySelector('[data-role="cancel"]').hidden,
                collectingClass: host.classList.contains('ca-collecting'),
                previewText: sr.querySelector('[data-role="preview"]').textContent,
                tabsCountSameOrigin: performance.getEntriesByType('navigation').length
            };
        }`);
        const targetsAfterCancel = await httpJson(`http://127.0.0.1:${CDP_PORT}/json/list`);
        const viewerTabsAfterCancel = targetsAfterCancel.filter((t) => t.type === 'page' && t.url.includes('8091'));
        console.log('After cancel:', afterCancel, 'viewer tabs:', viewerTabsAfterCancel.length);
        assert.strictEqual(afterCancel.page2Aborted, true, 'cancel aborted in-flight pageFetch');
        assert.strictEqual(afterCancel.statusText, '已取消采集');
        assert.strictEqual(afterCancel.cancelHidden, true);
        assert.strictEqual(afterCancel.collectingClass, false);
        assert.strictEqual(afterCancel.previewText, '预览与拆解');
        assert.ok(viewerTabsAfterCancel.length <= 1, 'workbench window reserved in click gesture (reused named tab, at most 1)');
        if (viewerTabsAfterCancel.length === 1) {
            const wTab = await connectCdp(viewerTabsAfterCancel[0].webSocketDebuggerUrl);
            clients.push(wTab);
            await wTab.send('Runtime.enable');
            await sleep(400);
            const convCountInViewer = await evalJs(wTab, `() => (window.ChatArchive && window.ChatArchive.App._getState().state.conversations.length) || 0`);
            assert.strictEqual(convCountInViewer, 0, 'cancelled Phase 1 never pushed partial data to workbench');
            wTab.ws.close();
            clients.splice(clients.indexOf(wTab), 1);
        }

        // Collapsed ball collecting indicator screenshot (collapse panel during collecting)
        await evalJs(gmClient, `() => {
            window.__scenario = 'hang-page2';
            const host = document.getElementById('chat-archive-controls');
            const sr = host.shadowRoot;
            sr.querySelector('[data-role="preview"]').click();
            setTimeout(() => host.shadowRoot.getElementById('chat-archive-toggle').click(), 200);
        }`);
        await sleep(500);
        await shot(gmClient, 'v3-02-gemini-ball-collecting-ring.png');
        // Cancel again to clean state
        await evalJs(gmClient, `() => { document.getElementById('chat-archive-controls').shadowRoot.querySelector('[data-role="cancel"]').click(); return true; }`);
        await sleep(300);
        await evalJs(gmClient, `() => { const host = document.getElementById('chat-archive-controls'); if (host.classList.contains('chat-archive-open')) host.shadowRoot.getElementById('chat-archive-toggle').click(); return true; }`);

        // ============ B. Asset cancel aborts GM_xmlhttpRequest ============
        await evalJs(gmClient, `() => {
            window.__scenario = 'cancel-assets';
            const sr = document.getElementById('chat-archive-controls').shadowRoot;
            sr.querySelector('[data-role="include-assets"]').click(); // enable assets (gm request stub intercepts, no network)
            sr.querySelector('[data-role="preview"]').click();
            return true;
        }`);
        await waitFor(() => evalJs(gmClient, `() => window.__gmCalls > 0`), 5000);
        await evalJs(gmClient, `() => { document.getElementById('chat-archive-controls').shadowRoot.querySelector('[data-role="cancel"]').click(); return true; }`);
        await sleep(400);
        const gmCancelRes = await evalJs(gmClient, `() => ({
            gmCalls: window.__gmCalls, gmAborts: window.__gmAborts,
            status: document.getElementById('chat-archive-controls').shadowRoot.querySelector('[data-role="status"]').textContent
        })`);
        console.log('GM_xmlhttpRequest cancel:', gmCancelRes);
        assert.ok(gmCancelRes.gmAborts >= 1, 'GM_xmlhttpRequest.abort() called on cancel');
        assert.ok(gmCancelRes.status === '已取消采集' || gmCancelRes.status.includes('已取消剩余附件下载'), 'phase-2 cancel status shown (text already kept): ' + gmCancelRes.status);

        // ============ B3. Page 1 hard failure after all retries -> lock fully resets (no deadlock) ============
        const failLockRes = await evalJs(gmClient, `(async () => {
            const sleep = (ms) => new Promise(r => setTimeout(r, ms));
            const host = document.getElementById('chat-archive-controls');
            const sr = host.shadowRoot;
            window.__scenario = 'fail-page1';
            window.__page1FailCalls = 0;
            sr.querySelector('[data-role="preview"]').click();
            let observedCollecting = host.classList.contains('ca-collecting');
            for (let i = 0; i < 100; i++) {
                await sleep(100);
                if (host.classList.contains('ca-collecting')) observedCollecting = true;
                const st = sr.querySelector('[data-role="status"]').textContent;
                if (observedCollecting && !host.classList.contains('ca-collecting') && st) break;
            }
            const btn = sr.querySelector('[data-role="preview"]');
            const dl = sr.querySelector('[data-role="download"]');
            const status = sr.querySelector('[data-role="status"]').textContent;
            if (host.classList.contains('chat-archive-open')) sr.getElementById('chat-archive-toggle').click();
            await sleep(350);
            const ballEl = sr.getElementById('chat-archive-toggle');
            return {
                failCalls: window.__page1FailCalls,
                observedCollecting,
                collectingAfter: host.classList.contains('ca-collecting'),
                btnText: btn.textContent,
                btnDisabled: btn.disabled,
                dlDisabled: dl.disabled,
                status,
                hostRect: window.__hostRect, hoverState: window.__hoverState,
                ballOpacityIdle: getComputedStyle(ballEl).opacity
            };
        })()`);
        console.log('Page1 failure lock reset:', failLockRes);
        assert.ok(failLockRes.failCalls >= 2, 'page 1 retried before failing');
        assert.strictEqual(failLockRes.observedCollecting, true);
        assert.strictEqual(failLockRes.collectingAfter, false, 'collecting lock cleared in finally');
        assert.strictEqual(failLockRes.btnDisabled, false);
        assert.strictEqual(failLockRes.dlDisabled, false);
        assert.strictEqual(failLockRes.btnText, '预览与拆解');
        assert.ok(failLockRes.status.includes('解析失败') || failLockRes.status.length > 4, 'understandable error shown');
        let idleOpacity = failLockRes.ballOpacityIdle;
        if (idleOpacity !== '0.45') {
            await gmClient.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1500, y: 900 });
            await sleep(400);
            idleOpacity = await evalJs(gmClient, `() => getComputedStyle(document.getElementById('chat-archive-controls').shadowRoot.getElementById('chat-archive-toggle')).opacity`);
        }
        console.log('Idle ball opacity after mouse-away check:', { initial: failLockRes.ballOpacityIdle, hoverState: failLockRes.hoverState, hostRect: failLockRes.hostRect, final: idleOpacity });
        assert.strictEqual(idleOpacity, '0.45', 'idle ball returns to translucent sleep opacity');
        await evalJs(gmClient, `() => { window.__scenario = 'fast-ok'; return true; }`);

        // ============ C. Page 2 retry-then-degrade -> auto-opens viewer & pushes real data (dark theme sync) ============
        await evalJs(gmClient, `() => {
            window.__scenario = 'fail-page2';
            window.__page2FailCalls = 0;
            // Turn include-assets off for fast deterministic degrade check
            const sr = document.getElementById('chat-archive-controls').shadowRoot;
            const cb = sr.querySelector('[data-role="include-assets"]');
            if (cb.checked) cb.click();
            sr.querySelector('[data-role="preview"]').click();
            return true;
        }`);
        const openedViewerTarget = await findViewerTarget('8091/chat-archive/viewer');
        const viewerClient = await connectCdp(openedViewerTarget.webSocketDebuggerUrl);
        clients.push(viewerClient);
        await viewerClient.send('Page.enable');
        await viewerClient.send('Runtime.enable');
        await viewerClient.send('Emulation.setDeviceMetricsOverride', { width: 1600, height: 1000, deviceScaleFactor: 1, mobile: false });

        await evalJs(viewerClient, `() => { window.__bootToken = 'boot_keep_' + Math.random().toString(36).slice(2); return window.__bootToken; }`);
        await waitFor(async () => {
            const st = await evalJs(gmClient, `() => document.getElementById('chat-archive-controls').shadowRoot.querySelector('[data-role="status"]').textContent`);
            return st.includes('已发送到工作台') || st.includes('全部完成');
        }, 15000);
        await sleep(500);

        const degradeCheck = await evalJs(gmClient, `() => {
            const sr = document.getElementById('chat-archive-controls').shadowRoot;
            return { page2FailCalls: window.__page2FailCalls, panelStatus: sr.querySelector('[data-role="status"]').textContent };
        }`);
        const viewerStateAfterDegrade = await evalJs(viewerClient, `() => {
            const conv = window.ChatArchive.App._getState().currentConv();
            return {
                title: document.getElementById('conv-title-input').value,
                model: document.getElementById('conv-model').textContent,
                theme: document.documentElement.getAttribute('data-theme'),
                warnings: (conv && conv.warnings) || [],
                pagesFetched: conv && conv.rawSource && conv.rawSource.raw_snapshot ? conv.rawSource.raw_snapshot.pages_fetched : null
            };
        }`);
        console.log('Degrade & push result:', degradeCheck, viewerStateAfterDegrade);
        assert.strictEqual(degradeCheck.page2FailCalls, 2, 'page 2 attempted 1 initial + 1 retry');
        assert.ok(degradeCheck.panelStatus.includes('已发送到工作台'), 'panel reports sent');
        assert.strictEqual(viewerStateAfterDegrade.pagesFetched, 1, 'degraded archive kept only page 1');
        assert.ok(viewerStateAfterDegrade.warnings.some((w) => w.includes('第 2 页')), 'metadata.warnings includes page 2 failure');
        assert.strictEqual(viewerStateAfterDegrade.theme, 'dark', 'viewer received host dark theme');

        // Reuse fixed named tab: second fast-ok run must NOT create a new tab
        const tabCountBeforeReuse = (await httpJson(`http://127.0.0.1:${CDP_PORT}/json/list`)).filter((t) => t.type === 'page').length;
        await evalJs(gmClient, `() => {
            window.__scenario = 'fast-ok';
            // bring origin page to front? headless fine; click preview via JS directly (simulating normal user click)
            document.getElementById('chat-archive-controls').shadowRoot.querySelector('[data-role="preview"]').click();
            return true;
        }`);
        await waitFor(async () => {
            const st = await evalJs(gmClient, `() => document.getElementById('chat-archive-controls').shadowRoot.querySelector('[data-role="status"]').textContent`);
            return st.includes('全部完成') || st.includes('已发送到工作台');
        }, 15000);
        await sleep(800);
        const tabsAfterReuse = await httpJson(`http://127.0.0.1:${CDP_PORT}/json/list`);
        const viewerPagesCount = tabsAfterReuse.filter((t) => t.type === 'page' && t.url.includes('8091/chat-archive/viewer')).length;
        const bootAfterReuse = await evalJs(viewerClient, `() => window.__bootToken || null`);
        console.log('Tab reuse count (expected 1) & boot token preserved:', viewerPagesCount, bootAfterReuse);
        assert.strictEqual(viewerPagesCount, 1, 'fixed window name conversation_archive_workbench reused existing viewer tab');
        assert.ok(bootAfterReuse && bootAfterReuse.startsWith('boot_keep_'), 'reusing existing workbench tab does NOT reload/navigate it');

        // ============ D. Popup-blocked fallback -> cached in memory -> click opens without re-fetch ============
        const fallbackRes = await evalJs(gmClient, `(async () => {
            const sleep = (ms) => new Promise(r => setTimeout(r, ms));
            const sr = document.getElementById('chat-archive-controls').shadowRoot;
            if (document.getElementById('chat-archive-controls').classList.contains('chat-archive-open') === false) {
                sr.getElementById('chat-archive-toggle').click();
            }
            window.__scenario = 'fast-ok';
            const origOpen = window.open.bind(window);
            let blockedCalls = 0;
            window.open = function(url, name) {
                window.__fallbackOpenArgs = [url, name];
                blockedCalls++;
                return null;
            };
            window.__blockedCalls = () => blockedCalls;
            sr.querySelector('[data-role="preview"]').click();
            for (let i = 0; i < 40; i++) {
                await sleep(100);
                const txt = sr.querySelector('[data-role="preview"]').textContent;
                if (txt === '打开工作台查看') break;
            }
            const btn = sr.querySelector('[data-role="preview"]');
            const fetchCallsBeforeClick = window.__fetchCalls.length;
            const previewTextAfterCollect = btn.textContent;
            const readyClass = btn.classList.contains('ca-ready-btn');
            const statusAfterCollect = sr.querySelector('[data-role="status"]').textContent;
            // Restore real open (record call count) then click main button again
            window.open = function(url, name) { window.__secondOpenArgs = [url, name]; return origOpen(url, name); };
            btn.click();
            await sleep(500);
            const fetchCallsAfterClick = window.__fetchCalls.length;
            window.open = origOpen;
            return {
                blockedCalls, previewTextAfterCollect, readyClass, statusAfterCollect,
                firstOpenName: window.__fallbackOpenArgs && window.__fallbackOpenArgs[1],
                secondOpenName: window.__secondOpenArgs && window.__secondOpenArgs[1],
                fetchCallsBeforeClick, fetchCallsAfterClick,
                mainBtnRestoredAfterSuccess: btn.textContent
            };
        })()`);
        console.log('Popup-blocked fallback:', fallbackRes);
        assert.strictEqual(fallbackRes.blockedCalls, 1);
        assert.strictEqual(fallbackRes.previewTextAfterCollect, '打开工作台查看');
        assert.strictEqual(fallbackRes.readyClass, true);
        assert.ok(fallbackRes.statusAfterCollect.includes('采集已完成'));
        assert.strictEqual(fallbackRes.firstOpenName, 'conversation_archive_workbench');
        assert.strictEqual(fallbackRes.secondOpenName, 'conversation_archive_workbench');
        assert.strictEqual(fallbackRes.fetchCallsAfterClick, fallbackRes.fetchCallsBeforeClick, 'fallback click reuses cached archive without re-fetching');
        assert.strictEqual(fallbackRes.mainBtnRestoredAfterSuccess, '预览与拆解');

        // ============ E. ChatGPT panel: team-mode auto-reset, advanced <details>, green light/dark brand ============
        const cgClient = await connectCdp((await httpJson(`http://127.0.0.1:${CDP_PORT}/json/list`)).find((t) => t.type === 'page' && t.url.includes('gemini.google.com.test:8092/app/')).webSocketDebuggerUrl);
        // Use a fresh tab via browser-level target creation is simpler: navigate gmClient to chatgpt route on 8092
        cgClient.ws.close();
        clients.splice(clients.indexOf(cgClient), 1);

        await gmClient.send('Page.navigate', { url: `${CG_HOST_BASE}/c/abcdef1234567890` });
        await sleep(1200);
        await injectUserscript(gmClient);
        await sleep(300);
        const cgCheck = await evalJs(gmClient, `() => {
            const host = document.getElementById('chat-archive-controls');
            const sr = host.shadowRoot;
            sr.getElementById('chat-archive-toggle').click();
            const details = sr.querySelector('[data-role="advanced-details"]');
            const viewerInput = sr.querySelector('[data-role="viewer-url"]');
            const wsWrap = sr.querySelector('[data-role="chatgpt-workspace-wrap"]');
            const workspaceResetLs = localStorage.getItem('chatArchive.workspaceType');
            const teamChecked = sr.querySelector('[data-role="team-mode"]').checked;
            const hiddenInsideDetails = details.contains(viewerInput) && details.contains(wsWrap);
            const closedDetailsH = details.getBoundingClientRect().height;
            details.open = true;
            const openDetailsH = details.getBoundingClientRect().height;
            details.open = false;
            const collapsedBeforeOpen = closedDetailsH < 40;
            const expandedWhenOpen = openDetailsH > closedDetailsH + 60;
            return {
                closedDetailsH, openDetailsH,
                isDarkOnLightHost: host.classList.contains('ca-dark'),
                geminiClassOnCg: host.classList.contains('ca-gemini'),
                accent: getComputedStyle(host).getPropertyValue('--ca-accent').trim(),
                workspaceResetLs, teamChecked, hiddenInsideDetails, collapsedBeforeOpen, expandedWhenOpen, closedDetailsH, openDetailsH
            };
        }`);
        console.log('ChatGPT panel checks:', cgCheck);
        assert.strictEqual(cgCheck.isDarkOnLightHost, false);
        assert.strictEqual(cgCheck.geminiClassOnCg, false);
        assert.strictEqual(cgCheck.accent, '#10a37f');
        assert.strictEqual(cgCheck.workspaceResetLs, 'personal');
        assert.strictEqual(cgCheck.teamChecked, false);
        assert.strictEqual(cgCheck.hiddenInsideDetails, true);
        assert.strictEqual(cgCheck.collapsedBeforeOpen, true);
        assert.strictEqual(cgCheck.expandedWhenOpen, true);
        await shot(gmClient, 'v3-03-chatgpt-light-panel.png');

        // Dark ChatGPT panel
        await evalJs(gmClient, `() => {
            document.documentElement.style.colorScheme = 'dark';
            document.body.style.backgroundColor = '#202124';
            return true;
        }`);
        await sleep(200);
        await shot(gmClient, 'v3-04-chatgpt-dark-panel.png');

        // ============ F. Viewer reading width: real symmetric drag, full-width button, dblclick reset ============
        await viewerClient.send('Emulation.setDeviceMetricsOverride', { width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false });
        await viewerClient.send('Page.navigate', { url: VIEWER_URL });
        await sleep(1400);
        await evalJs(viewerClient, `(async () => {
            localStorage.removeItem('chatArchive.readingWidth');
            localStorage.removeItem('chatArchive.readingFullWidth');
            localStorage.setItem('chatArchive.theme', 'light');
            location.reload();
            return true;
        })()`);
        await sleep(1600);
        await evalJs(viewerClient, `(async () => {
            const r = await fetch('${VIEWER_BASE}/' + encodeURIComponent('chatgpt_翻译歌词寓意_2026-12-28 (1).json'));
            window.ChatArchive.App.loadArchiveData(await r.text(), 'cg.json');
            return true;
        })()`);
        await sleep(300);

        const widthDefault = await evalJs(viewerClient, `() => {
            const card = document.querySelector('.detail-card');
            const r = card.getBoundingClientRect();
            const paneEl = document.getElementById('reading-pane');
            const pane = paneEl.getBoundingClientRect();
            const contentLeft = pane.left + paneEl.clientLeft;
            const contentRight = contentLeft + paneEl.clientWidth;
            return {
                cardW: Math.round(r.width), leftGap: Math.round(r.left - contentLeft), rightGap: Math.round(contentRight - r.right),
                cssVar: document.querySelector('.right-col').style.getPropertyValue('--reading-max-width').trim(),
                btnPosOk: document.getElementById('view-mode-toggle').nextElementSibling.id === 'btn-reading-width'
            };
        }`);
        console.log('Viewer default width:', widthDefault);
        assert.strictEqual(widthDefault.cssVar, '960px');
        assert.ok(Math.abs(widthDefault.cardW - 960) <= 2);
        assert.ok(Math.abs(widthDefault.leftGap - widthDefault.rightGap) <= 2, 'centered by default');
        assert.strictEqual(widthDefault.btnPosOk, true);
        await shot(viewerClient, 'v3-05-viewer-default-960-light.png');

        // Click full-width button
        await evalJs(viewerClient, `() => { document.getElementById('btn-reading-width').click(); return true; }`);
        await sleep(150);
        const widthFull = await evalJs(viewerClient, `() => {
            const cardW = document.querySelector('.detail-card').getBoundingClientRect().width;
            return { cardW: Math.round(cardW), lsFull: localStorage.getItem('chatArchive.readingFullWidth'), cssVar: document.querySelector('.right-col').style.getPropertyValue('--reading-max-width').trim() };
        }`);
        console.log('Viewer full width:', widthFull);
        assert.ok(widthFull.cardW > widthDefault.cardW + 200, 'full-width button expands content');
        assert.strictEqual(widthFull.lsFull, '1');
        await shot(viewerClient, 'v3-06-viewer-fullwidth-light.png');

        // Drag outward from custom 960px on right handle -> symmetric +2*dx
        await evalJs(viewerClient, `(() => {
            document.getElementById("btn-theme").click(); // switch dark for dark-width shot
            window.ChatArchive.App._getState().state.readingFullWidth = false;
            window.ChatArchive.App._getState().state.readingWidth = 960;
            window.ChatArchive.App.applyReadingWidth(true);
            return true;
        })()`);
        await sleep(150);
        const hRight = await evalJs(viewerClient, `() => {
            const h = document.querySelector(".reading-width-handle[data-handle-side='right']");
            const r = h.getBoundingClientRect();
            return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + 180) };
        }`);
        const beforeDragW = await evalJs(viewerClient, `() => document.querySelector(".detail-card").getBoundingClientRect().width`);
        await clientHover(viewerClient, hRight.x, hRight.y);
        await sleep(200);
        await shot(viewerClient, "v3-07-handle-hover-highlight.png");

        await viewerClient.send("Input.dispatchMouseEvent", { type: "mousePressed", x: hRight.x, y: hRight.y, button: "left", clickCount: 1, pointerType: "mouse" });
        for (let i = 1; i <= 8; i++) {
            await viewerClient.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: hRight.x + i * 15, y: hRight.y, button: "left", pointerType: "mouse" });
            await sleep(20);
        }
        await viewerClient.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: hRight.x + 120, y: hRight.y, button: "left", clickCount: 1, pointerType: "mouse" });
        await sleep(200);

        const afterDrag = await evalJs(viewerClient, `() => {
            const card = document.querySelector(".detail-card");
            const r = card.getBoundingClientRect();
            const paneEl = document.getElementById("reading-pane");
            const pane = paneEl.getBoundingClientRect();
            const contentLeft = pane.left + paneEl.clientLeft;
            const contentRight = contentLeft + paneEl.clientWidth;
            return {
                cardW: Math.round(r.width), leftGap: Math.round(r.left - contentLeft), rightGap: Math.round(contentRight - r.right),
                lsW: localStorage.getItem("chatArchive.readingWidth"), lsFull: localStorage.getItem("chatArchive.readingFullWidth")
            };
        }`);
        console.log("After real symmetric drag from 960 (+120px pointer):", { beforeDragW: Math.round(beforeDragW), ...afterDrag });
        const widthDelta = afterDrag.cardW - Math.round(beforeDragW);
        assert.ok(widthDelta >= 225 && widthDelta <= 250, "symmetric delta ~240px expected, got " + widthDelta);
        assert.ok(Math.abs(afterDrag.leftGap - afterDrag.rightGap) <= 3, "remains horizontally centered");
        assert.strictEqual(afterDrag.lsW, String(afterDrag.cardW));
        await shot(viewerClient, "v3-08-viewer-symmetric-dragged-dark.png");

        // Drag inward on left handle from full-width mode -> exits full-width and follows gesture
        await evalJs(viewerClient, `() => { document.getElementById("btn-reading-width").click(); return true; }`);
        await sleep(150);
        const hLeft = await evalJs(viewerClient, `() => {
            const h = document.querySelector(".reading-width-handle[data-handle-side='left']");
            const r = h.getBoundingClientRect();
            return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + 180) };
        }`);
        await viewerClient.send("Input.dispatchMouseEvent", { type: "mousePressed", x: hLeft.x, y: hLeft.y, button: "left", clickCount: 1, pointerType: "mouse" });
        await viewerClient.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: hLeft.x + 60, y: hLeft.y, button: "left", pointerType: "mouse" });
        await viewerClient.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: hLeft.x + 60, y: hLeft.y, button: "left", clickCount: 1, pointerType: "mouse" });
        await sleep(150);
        const inwardRes = await evalJs(viewerClient, `() => ({
            w: Math.round(document.querySelector(".detail-card").getBoundingClientRect().width),
            full: localStorage.getItem("chatArchive.readingFullWidth")
        })`);
        console.log("Drag inward from full-width on left handle (+60px):", inwardRes, "prev full width was", widthFull.cardW);
        assert.strictEqual(inwardRes.full, "0");
        assert.ok(inwardRes.w < widthFull.cardW - 90 && inwardRes.w > widthFull.cardW - 150, "width shrank ~120px symmetrically from full width");

        // Double-click handle via real CDP events resets to 960
        const h2 = await evalJs(viewerClient, `() => {
            const h = document.querySelector('.reading-width-handle[data-handle-side="right"]');
            const r = h.getBoundingClientRect();
            return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + 160) };
        }`);
        await viewerClient.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: h2.x, y: h2.y, button: 'left', clickCount: 1, pointerType: 'mouse' });
        await viewerClient.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: h2.x, y: h2.y, button: 'left', clickCount: 1, pointerType: 'mouse' });
        await viewerClient.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: h2.x, y: h2.y, button: 'left', clickCount: 2, pointerType: 'mouse' });
        await viewerClient.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: h2.x, y: h2.y, button: 'left', clickCount: 2, pointerType: 'mouse' });
        await sleep(250);
        const afterDbl = await evalJs(viewerClient, `() => ({
            cardW: Math.round(document.querySelector('.detail-card').getBoundingClientRect().width),
            cssVar: document.querySelector('.right-col').style.getPropertyValue('--reading-max-width').trim(),
            lsW: localStorage.getItem('chatArchive.readingWidth'), lsFull: localStorage.getItem('chatArchive.readingFullWidth')
        })`);
        console.log('After handle dblclick reset:', afterDbl);
        assert.strictEqual(afterDbl.cssVar, '960px');
        assert.strictEqual(afterDbl.lsW, '960');
        assert.strictEqual(afterDbl.lsFull, '0');
        assert.ok(Math.abs(afterDbl.cardW - 960) <= 2);

        console.log('\nALL CDP V3 REAL-BROWSER CHECKS PASSED');
    } finally {
        for (const c of clients) { try { c.ws.close(); } catch (_) {} }
        proc.kill('SIGKILL');
        s1.close();
        s2.close();
        await sleep(500);
        try { fs.rmSync(PROFILE_DIR, { recursive: true, force: true }); } catch (_) {}
    }
}

async function clientHover(client, x, y) {
    await client.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', pointerType: 'mouse' });
}

main().catch((e) => { console.error(e); process.exit(1); });

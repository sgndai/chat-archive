'use strict';

// Real-browser acceptance for Turn-2 features:
// 1) HTML artifact sandbox preview (allow-scripts, no allow-same-origin, lazy srcdoc, collapse/download),
//    code block rules, external image referrerPolicy, bidirectional view anchor keeping,
//    lossless mark direct export via topbar split menu.
// 2) Two-stage userscript push to http://localhost:8070/ from mock Gemini domain:
//    text lands first with pending slots, background GM downloads held behind manual gate,
//    incremental LOOMINARY_ASSET_UPDATE patches slots in place without reload/losing marks/overrides/scroll,
//    failed asset falls back to remote_url, third-party <Image> web URLs never downloaded.

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const http = require('http');
const assert = require('assert');

const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PROFILE_DIR = path.join(__dirname, '.tmp-cdp-v5-profile');
const DL_DIR = path.join(__dirname, '.tmp-cdp-v5-downloads');
const SHOT_DIR = path.join(__dirname, 'screenshots');
const WORKSPACE_ROOT = path.resolve(__dirname, '..', '..');
const VIEWER_URL = 'http://localhost:8070/';
const HOST_BASE = 'http://gemini.google.com.test:8096';
const CDP_PORT = 9362;

fs.mkdirSync(SHOT_DIR, { recursive: true });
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

const clientEvents = [];
async function connectCdp(wsUrl) {
    const ws = new WebSocket(wsUrl);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
    let nextId = 1;
    const pending = new Map();
    ws.onmessage = (ev) => {
        const msg = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8'));
        if (msg.method && (msg.method === 'Page.frameNavigated' || msg.method === 'Runtime.exceptionThrown' || msg.method === 'Inspector.targetCrashed' || msg.method === 'Runtime.executionContextsCleared')) {
            clientEvents.push({ t: Date.now(), method: msg.method, params: JSON.stringify(msg.params).slice(0, 300) });
        }
        if (msg.id && pending.has(msg.id)) {
            const { resolve, reject } = pending.get(msg.id);
            pending.delete(msg.id);
            if (msg.error) reject(new Error(JSON.stringify(msg.error)));
            else resolve(msg.result);
        }
    };
    return {
        ws,
        events: clientEvents,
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
    if (res.exceptionDetails) throw new Error('Page eval exception: ' + JSON.stringify(res.exceptionDetails).slice(0, 900));
    return res.result.value;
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

async function shot(client, name) {
    await sleep(200);
    const r = await client.send('Page.captureScreenshot', { format: 'png' });
    const file = path.join(SHOT_DIR, name);
    fs.writeFileSync(file, Buffer.from(r.data, 'base64'));
    console.log('saved screenshot:', file);
}

function wrapGeminiEnvelope(innerP) {
    return `)]}'\n\n${JSON.stringify([[['wrb.fr', 'hNvQHb', JSON.stringify(innerP), null, 'generic']]])}\n`;
}

function buildMockHtml(sampleRawStr, expectedUrls, forbiddenUrls) {
    const raw = JSON.parse(sampleRawStr);
    const pageInner = raw.raw_snapshot.payload[0];
    const envelope = JSON.stringify(wrapGeminiEnvelope(pageInner)).replace(/<\//g, '<\\/');
    return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>Gemini Two-Stage Mock</title>
<style>body{font-family:sans-serif;padding:24px;}</style></head><body>
<h1>Gemini Two-Stage Mock Host</h1>
<script>
window.WIZ_global_data = { SNlM0e: 'AT_MOCK_TOKEN', cfb2h: 'bl_mock', FdrFJe: 'fsid_mock' };
window.__gmUrls = [];
window.__gmPending = [];
window.__gmCompletedUrls = [];
const envelope = ${envelope};
const nativeFetch = window.fetch.bind(window);
window.fetch = function(input, init) {
    const url = typeof input === 'string' ? input : (input && input.url) || '';
    if (url.includes('batchexecute')) {
        return Promise.resolve(new Response(envelope, { status: 200, headers: { 'Content-Type': 'application/json' } }));
    }
    return nativeFetch(input, init);
};
window.GM_xmlhttpRequest = function(opts) {
    window.__gmUrls.push(opts.url);
    window.__gmPending.push(opts);
    let aborted = false;
    const h = {
        abort() {
            if (aborted) return;
            aborted = true;
            if (opts.onabort) setTimeout(() => opts.onabort(), 0);
        }
    };
    opts.__handle = h;
    return h;
};
window.__flushHeldGm = function() {
    const list = window.__gmPending.splice(0);
    for (const opts of list) {
        if (opts.url.includes('.py')) {
            setTimeout(() => {
                if (opts.__aborted) return;
                window.__gmCompletedUrls.push(opts.url);
                opts.onload({ status: 403, response: new Blob(['forbidden'], { type: 'text/plain' }) });
            }, 120);
        } else {
            const isJson = opts.url.includes('format_test_config.json');
            const body = isJson ? '{"ok":true,"from":"gm"}' : 'a,b\\n1,2\\n';
            const mime = isJson ? 'application/json' : 'text/csv';
            setTimeout(() => {
                window.__gmCompletedUrls.push(opts.url);
                opts.onload({ status: 200, response: new Blob([body], { type: mime }) });
            }, 180);
        }
    }
    return list.length;
};
window.__expectedUrls = ${JSON.stringify(expectedUrls)};
window.__forbiddenUrls = ${JSON.stringify(forbiddenUrls)};
</script></body></html>`;
}

async function main() {
    const us = require('../userscript/chat-archive.user.js');
    const Adapters = require('../viewer/adapters.js');
    const sample1RawStr = fs.readFileSync(path.join(WORKSPACE_ROOT, 'gemini_Canvas 格式测试_2026-12-28.json'), 'utf8');
    const sample1Json = JSON.parse(sample1RawStr);
    const turns = sample1Json.raw_snapshot.payload[0][0];
    const oldestFirst = [...turns].reverse();
    const plan = us.planGeminiAssetJobs(oldestFirst, true, 'https://gemini.google.com', []);
    const expectedJobUrls = plan.jobs.map((j) => j.url);
    assert.strictEqual(expectedJobUrls.length, 3, 'sample 1 yields exactly 3 code-generated background asset jobs');

    // Collect external web <Image> URLs from metadata to assert they are NEVER in background jobs.
    const forbiddenUrls = new Set();
    const convTmp = Adapters.parseArchive(sample1Json).conversations[0];
    for (const n of convTmp.nodesById.values()) {
        for (const b of n.blocks || []) {
            if (b.type === 'text') for (const m of b.text.matchAll(/!\[[^\]]*\]\((https?:\/\/[^)\s]+)\)/g)) forbiddenUrls.add(m[1]);
            if (b.type === 'carousel') for (const it of (b.items || [])) if (it.url) forbiddenUrls.add(it.url);
        }
    }
    assert.ok(forbiddenUrls.size >= 5, 'collected external <Image> URLs for exclusion assertion');

    const mockHtml = buildMockHtml(sample1RawStr, expectedJobUrls, [...forbiddenUrls]);
    const hostServer = http.createServer((req, res) => {
        const p = new URL(req.url, HOST_BASE).pathname;
        if (p.startsWith('/app/')) {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
            res.end(mockHtml);
        } else {
            res.writeHead(404); res.end('not found');
        }
    });
    await new Promise((r) => hostServer.listen(8096, '127.0.0.1', r));

    fs.rmSync(PROFILE_DIR, { recursive: true, force: true });
    fs.rmSync(DL_DIR, { recursive: true, force: true });
    fs.mkdirSync(DL_DIR, { recursive: true });

    const chrome = spawn(CHROME, [
        '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
        `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${PROFILE_DIR}`,
        '--no-proxy-server', '--disable-popup-blocking', '--window-size=1920,1100',
        '--host-resolver-rules=MAP gemini.google.com.test 127.0.0.1',
        '--no-sandbox', 'about:blank'
    ], { stdio: 'ignore' });

    let viewerClient = null, gmClient = null;
    try {
        const version = await waitFor(async () => { try { return await httpJson(`http://127.0.0.1:${CDP_PORT}/json/version`); } catch (_) { return null; } }, 15000);
        const browserClient = await connectCdp(version.webSocketDebuggerUrl);
        const allTargets0 = await httpJson(`http://127.0.0.1:${CDP_PORT}/json/list`); console.log('Initial page targets:', allTargets0.map(t => ({type:t.type, url:t.url}))); const pageTarget = allTargets0.find((t) => t.type === 'page' && t.url === 'about:blank') || allTargets0.find((t) => t.type === 'page');
        viewerClient = await connectCdp(pageTarget.webSocketDebuggerUrl);
        await viewerClient.send('Page.enable');
        await viewerClient.send('Runtime.enable');
        await viewerClient.send('Emulation.setDeviceMetricsOverride', { width: 1800, height: 1050, deviceScaleFactor: 1, mobile: false });
        await browserClient.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: DL_DIR, eventsEnabled: true });

        // ============ PART A: Viewer on http://localhost:8070/ ============
        await viewerClient.send('Page.navigate', { url: VIEWER_URL });
        await waitFor(() => evalJs(viewerClient, `() => Boolean(window.ChatArchive && window.ChatArchive.App && document.getElementById('download-menu'))`), 10000);

        const ids = await evalJs(viewerClient, `(() => {
            window.ChatArchive.App.loadArchiveData(${JSON.stringify(sample1RawStr)}, 'canvas1.json');
            const st = window.ChatArchive.App._getState().state;
            const conv = window.ChatArchive.App._getState().currentConv();
            const A = window.ChatArchive.Adapters;
            const np = conv.defaultActivePathIds.map(id => conv.nodesById.get(id)).filter(n => n && !n.isHidden && !A.PROCESS_KINDS.has(n.kind));
            return { npIds: np.map(n => n.id) };
        })()`);
        const npIds = ids.npIds;
        assert.strictEqual(npIds.length, 4);

        // A1. Artifact sandbox + lazy srcdoc + beacon cross-origin isolation
        const artCheck = await evalJs(viewerClient, `(() => {
            const app = window.ChatArchive.App;
            const st = app._getState().state;
            if (st.viewMode !== 'stream') app.switchViewMode('stream', ${JSON.stringify(npIds[1])});
            app.switchViewMode('detail', ${JSON.stringify(npIds[1])});
            const card = document.querySelector('#reading-pane .artifact-card');
            const iframe = card.querySelector('iframe.artifact-iframe');
            const srcdoc0 = iframe.srcdoc || iframe.getAttribute('srcdoc');
            window.__origArtContent = card && window.ChatArchive.App._getState().currentConv().nodesById.get(${JSON.stringify(npIds[1])}).blocks.find(b => b.type === 'artifact').content;
            return {
                btnCount: card.querySelectorAll('.card-icon-actions .card-icon-btn').length,
                sandbox: iframe.getAttribute('sandbox'),
                referrer: iframe.getAttribute('referrerpolicy'),
                srcdocHead: srcdoc0.slice(0, 30),
                contentDocFromParent: iframe.contentDocument,
                frameHeight: Math.round(iframe.getBoundingClientRect().height),
                previewMode: card.dataset.previewMode
            };
        })()`);
        console.log('A1 artifact card:', artCheck);
        assert.strictEqual(artCheck.btnCount, 3);
        assert.strictEqual(artCheck.sandbox, 'allow-scripts');
        assert.strictEqual(artCheck.referrer, 'no-referrer');
        assert.ok(artCheck.srcdocHead.startsWith('<!DOCTYPE html>'), 'srcdoc unwrapped clean HTML');
        assert.strictEqual(artCheck.contentDocFromParent, null, 'sandboxed iframe is cross-origin opaque to parent DOM');
        assert.strictEqual(artCheck.previewMode, 'preview');
        assert.ok(artCheck.frameHeight >= 440);

        // Inject beacon script into artifact content to verify scripts execute inside sandbox but cannot touch parent DOM/localStorage
        const beaconRes = await evalJs(viewerClient, `(async () => {
            const sleep = (ms) => new Promise(r => setTimeout(r, ms));
            const app = window.ChatArchive.App;
            const conv = app._getState().currentConv();
            const node = conv.nodesById.get(${JSON.stringify(npIds[1])});
            const art = node.blocks.find(b => b.type === 'artifact');
            window.__beacons = [];
            window.addEventListener('message', (e) => { if (e.data && e.data.type === 'V5_BEACON') window.__beacons.push(e.data); });
            art.content = art.content + '<script>let p=false,l=false;try{void parent.document.body;p=true}catch(e){}try{void parent.localStorage;l=true}catch(e){}parent.postMessage({type:"V5_BEACON",parentDom:p,parentLs:l},"*");</' + 'script>';
            app.switchViewMode('stream');
            app.switchViewMode('detail', node.id);
            for (let i = 0; i < 30 && !window.__beacons.length; i++) await sleep(100);
            art.content = window.__origArtContent;
            return { beacons: window.__beacons };
        })()`);
        console.log('A1 sandbox beacon result:', beaconRes);
        assert.ok(beaconRes.beacons.length >= 1, 'script inside allow-scripts iframe actually executed');
        assert.strictEqual(beaconRes.beacons[0].parentDom, false, 'sandboxed script CANNOT read parent.document');
        assert.strictEqual(beaconRes.beacons[0].parentLs, false, 'sandboxed script CANNOT read parent.localStorage');
        await shot(viewerClient, 'v5-01-artifact-sandbox-preview.png');

        // A2. Lazy iframe on source-default HTML code + code_exec + external img attributes + source toggle preserves iframe
        const codeCheck = await evalJs(viewerClient, `(() => {
            const app = window.ChatArchive.App;
            const conv = app._getState().currentConv();
            const node = conv.nodesById.get(${JSON.stringify(npIds[3])});
            const bt = String.fromCharCode(96).repeat(3); const NL = String.fromCharCode(10);
            node.blocks.push({ type: 'text', text: [bt + 'html', '<div><style>.a{color:red}</style></div>', 'L3', 'L4', 'L5', 'L6', 'L7', 'L8', bt, ''].join(NL) });
            app.switchViewMode('stream', node.id);
            app.switchViewMode('detail', node.id);
            const wraps = [...document.querySelectorAll('#reading-pane .code-wrap')];
            const shortHtml = wraps.find(w => { const r = w.querySelector('pre, .raw-original-text'); return r && r.textContent.includes('L8') && w.dataset.previewMode !== undefined; });
            const beforeIframe = shortHtml.querySelector('iframe');
            const btns4 = !!shortHtml.querySelector('.code-preview-toggle') && !!shortHtml.querySelector('.code-collapse-btn') && !!shortHtml.querySelector('.code-download-btn') && !!shortHtml.querySelector('.code-copy-btn');
            shortHtml.querySelector('.code-preview-toggle').click();
            const created = shortHtml.querySelector('iframe.artifact-iframe');
            const afterPv = shortHtml.dataset.previewMode;
            shortHtml.querySelector('.code-preview-toggle').click();
            const afterSrc = shortHtml.dataset.previewMode;
            const sameIframe = shortHtml.querySelector('iframe.artifact-iframe') === created;
            const execCards = [...document.querySelectorAll('#reading-pane .code-exec-card')];
            const ecBtn = execCards[0].querySelector('.code-exec-collapse-btn');
            ecBtn.click();
            const ecCol1 = execCards[0].dataset.collapsed === 'true' || execCards[0].querySelector('pre').hidden;
            ecBtn.click();
            const imgs = [...document.querySelectorAll('#reading-pane .md-content img')].filter(i => /^https?:/.test(i.getAttribute('src')));
            const carImgs = [...document.querySelectorAll('#reading-pane .gem-carousel img')];
            return {
                shortDefaultHadIframe: !!beforeIframe, btns4, afterPv, afterSrc, sameIframe,
                execCardCount: execCards.length, execCollapsedOk: ecCol1,
                imgCount: imgs.length, carImgCount: carImgs.length, allImgsSafe: [...imgs, ...carImgs].every(i => i.referrerPolicy === 'no-referrer' && i.loading === 'lazy')
            };
        })()`);
        console.log('A2 code block checks:', codeCheck);
        assert.strictEqual(codeCheck.shortDefaultHadIframe, false, 'short <style> snippet starts in source with NO iframe');
        assert.strictEqual(codeCheck.btns4, true);
        assert.strictEqual(codeCheck.afterPv, 'preview');
        assert.strictEqual(codeCheck.afterSrc, 'source');
        assert.strictEqual(codeCheck.sameIframe, true, 'lazy iframe preserved across toggle');
        assert.ok(codeCheck.execCardCount >= 2 && codeCheck.execCollapsedOk);
        assert.ok(codeCheck.imgCount + codeCheck.carImgCount >= 5 && codeCheck.carImgCount >= 4 && codeCheck.allImgsSafe, `expected >=5 images across md+carousel, got ${codeCheck.imgCount}+${codeCheck.carImgCount}`);

        // A3. Real layout bidirectional anchor keeping
        await evalJs(viewerClient, `() => { window.ChatArchive.App.switchViewMode('stream', ${JSON.stringify(npIds[1])}); return true; }`);
        await sleep(450);
        const streamAlign = await evalJs(viewerClient, `(() => {
            const pane = document.getElementById('reading-pane');
            const item = pane.querySelector('.stream-item[data-node-id="${npIds[1]}"]');
            return { diff: Math.round(item.getBoundingClientRect().top - pane.getBoundingClientRect().top), scrollTop: Math.round(pane.scrollTop) };
        })()`);
        console.log('A3 detail->stream anchor offset:', streamAlign);
        assert.ok(Math.abs(streamAlign.diff - 16) <= 25, `stream item aligned near pane top: ${streamAlign.diff}`);

        // Scroll to npIds[3] top in stream then switch to detail
        const anchorBack = await evalJs(viewerClient, `(async () => {
            const sleep = (ms) => new Promise(r => setTimeout(r, ms));
            const app = window.ChatArchive.App;
            const pane = document.getElementById('reading-pane');
            const targetItem = pane.querySelector('.stream-item[data-node-id="${npIds[3]}"]');
            const pTop = pane.getBoundingClientRect().top;
            const iTop = targetItem.getBoundingClientRect().top;
            pane.scrollTop = Math.max(0, pane.scrollTop + (iTop - pTop) - 4);
            await sleep(120);
            app.switchViewMode('detail');
            await sleep(120);
            const st = app._getState().state;
            const detailText = document.querySelector('#reading-pane .detail-container')?.textContent || '';
            return { selectedNodeId: st.selectedNodeId, expected: ${JSON.stringify(npIds[3])}, detailLen: detailText.length };
        })()`);
        console.log('A3 stream->detail anchor result:', anchorBack);
        assert.strictEqual(anchorBack.selectedNodeId, npIds[3], 'stream -> detail keeps topmost visible stream node');
        assert.ok(anchorBack.detailLen > 200);

        // A4. Lossless mark direct export .md through real topbar menu UI
        const mdBeforeDl = fs.readdirSync(DL_DIR).length;
        await evalJs(viewerClient, `(() => {
            const app = window.ChatArchive.App;
            app.toggleMessageMark(${JSON.stringify(npIds[1])}, 'starred', true);
            app.toggleMessageMark(${JSON.stringify(npIds[2])}, 'completed', true);
            const ui = app._getState().getConvUi(app._getState().currentConv());
            ui.manualOverrides[${JSON.stringify(npIds[1])}] = false;
            app.setExportOptions({ confirmDownloadName: false });
            document.getElementById('btn-download-menu').click();
            return true;
        })()`);
        const menuState = await evalJs(viewerClient, `() => ({
            hidden: document.getElementById('download-menu').hidden,
            starCount: document.querySelector('#download-menu [data-mark-count="starred"]').textContent,
            compCount: document.querySelector('#download-menu [data-mark-count="completed"]').textContent,
            items: [...document.querySelectorAll('#download-menu .copy-menu-item')].map(b => b.textContent.trim())
        })`);
        console.log('A4 topbar menu state:', menuState);
        assert.strictEqual(menuState.hidden, false);
        assert.strictEqual(menuState.starCount, '(1)');
        assert.strictEqual(menuState.compCount, '(1)');

        await evalJs(viewerClient, `() => { document.querySelector('#download-menu [data-dl-export="starred"][data-dl-format="md"]').click(); return true; }`);
        const mdPath = await waitFor(() => {
            const files = fs.readdirSync(DL_DIR).filter((f) => f.endsWith('.md') && !f.endsWith('.crdownload'));
            return files.length > mdBeforeDl ? path.join(DL_DIR, files[files.length - 1]) : null;
        }, 10000);
        await sleep(300);
        const exportedMd = fs.readFileSync(mdPath, 'utf8');
        assert.ok(exportedMd.includes('<!DOCTYPE html>'), 'starred AI1 exported includes artifact body');
        assert.ok(!exportedMd.includes('我不是让你只输出一个 HTML'), 'non-starred user2 not exported');
        const ovAfterMenu = await evalJs(viewerClient, `() => window.ChatArchive.App._getState().getConvUi(window.ChatArchive.App._getState().currentConv()).manualOverrides`);
        assert.strictEqual(ovAfterMenu[npIds[1]], false, 'manualOverrides untouched after menu direct export');
        assert.strictEqual(ovAfterMenu[npIds[2]], undefined, 'non-starred override still undefined');
        console.log('A4 lossless .md download verified:', path.basename(mdPath), 'bytes', exportedMd.length);

        // Fresh viewer state before two-stage userscript push: close Part A tab so named window.open creates a clean workbench tab
        await browserClient.send('Target.closeTarget', { targetId: pageTarget.id });
        try { viewerClient.ws.close(); } catch (_) {}
        viewerClient = null;
        await sleep(300);

        // ============ PART B: Two-stage userscript flow on mock Gemini host ============
        const pageTarget2 = await browserClient.send('Target.createTarget', { url: 'about:blank' });
        const list = await httpJson(`http://127.0.0.1:${CDP_PORT}/json/list`);
        const gmTarget = list.find((t) => t.id === pageTarget2.targetId);
        gmClient = await connectCdp(gmTarget.webSocketDebuggerUrl);
        await gmClient.send('Page.enable');
        await gmClient.send('Runtime.enable');
        await gmClient.send('Page.navigate', { url: `${HOST_BASE}/app/0123456789abcdef` });
        await sleep(1000);
        const inj = await evalJs(gmClient, `(() => {
            localStorage.setItem('chatArchive.viewerUrl', ${JSON.stringify(VIEWER_URL)});
            const src = ${JSON.stringify(fs.readFileSync(path.join(__dirname, '..', 'userscript', 'chat-archive.user.js'), 'utf8'))};
            const s = document.createElement('script');
            s.textContent = src;
            document.documentElement.appendChild(s);
            s.remove();
            return { host: !!document.getElementById('chat-archive-controls'), convPath: location.pathname };
        })()`);
        assert.ok(inj.host, 'userscript injected on mock Gemini page');
        // Open panel & check include-assets enabled
        await evalJs(gmClient, `() => {
            const host = document.getElementById('chat-archive-controls');
            const sr = host.shadowRoot;
            host.dispatchEvent(new PointerEvent('pointerenter')); host.dispatchEvent(new MouseEvent('mouseenter'));
            const cb = sr.querySelector('[data-role="include-assets"]');
            if (!cb.checked) cb.click();
            return true;
        }`);
        await sleep(200);
        const includeAssetsOn = await evalJs(gmClient, `() => document.getElementById('chat-archive-controls').shadowRoot.querySelector('[data-role="include-assets"]').checked`);
        assert.strictEqual(includeAssetsOn, true, 'include assets checkbox enabled');

        const tabCountBefore = (await httpJson(`http://127.0.0.1:${CDP_PORT}/json/list`)).filter((t) => t.type === 'page').length;
        await evalJs(gmClient, `() => { document.getElementById('chat-archive-controls').shadowRoot.querySelector('[data-role="preview"]').click(); return true; }`);

        // Wait until workbench shows 3 pending slots BEFORE releasing held GM requests
        await waitFor(async () => {
            try {
                const listNow = await httpJson(`http://127.0.0.1:${CDP_PORT}/json/list`);
                return listNow.find((t) => t.type === 'page' && t.url.startsWith('http://localhost:8070/')) ? true : false;
            } catch (_) { return false; }
        }, 15000);
        const viewerTarget2 = (await httpJson(`http://127.0.0.1:${CDP_PORT}/json/list`)).find((t) => t.type === 'page' && t.url.startsWith('http://localhost:8070/'));
        viewerClient = await connectCdp(viewerTarget2.webSocketDebuggerUrl);
        await viewerClient.send('Page.enable');
        await viewerClient.send('Runtime.enable');
        const preRelease = await waitFor(async () => {
            const v = await evalJs(viewerClient, `(() => {
                const app = window.ChatArchive.App;
                if (!app || !app._getState().state.conversations.length) return null;
                const pending = document.querySelectorAll('[data-asset-slot] .asset-pending-image, [data-asset-slot] .asset-pending').length;
                const st = app._getState().state;
                return { pending, activeSessionId: st.activeSessionId, viewMode: st.viewMode, slotTotal: document.querySelectorAll('[data-asset-slot]').length, convTitle: document.getElementById('conv-title-input').value };
            })()`);
            return v && v.pending >= 3 ? v : null;
        }, 20000);
        console.log('B Phase 1 landed with pending placeholders:', preRelease);
        assert.strictEqual(preRelease.pending, 3, 'all 3 pending placeholders visible in workbench before any asset download completes');
        assert.ok(preRelease.activeSessionId, 'activeSessionId set in workbench');

        const gmHeld = await evalJs(gmClient, `() => ({ gmUrls: window.__gmUrls.slice(), gmCount: window.__gmUrls.length, status: document.getElementById('chat-archive-controls').shadowRoot.querySelector('[data-role="status"]').textContent })`);
        console.log('B held GM downloads on mock page:', { count: gmHeld.gmCount, status: gmHeld.status });
        assert.strictEqual(gmHeld.gmCount, 3, 'exactly 3 background downloads started');
        for (const u of gmHeld.gmUrls) assert.ok(expectedJobUrls.includes(u), 'only conversation-owned job URL downloaded: ' + u.slice(0, 50));
        for (const fu of forbiddenUrls) assert.ok(!gmHeld.gmUrls.includes(fu), 'external <Image> URL never queued: ' + fu.slice(0, 50));

        // Prepare markers, overrides, star, scroll, stable DOM reference, boot token on workbench
        const setupState = await evalJs(viewerClient, `(() => {
            const app = window.ChatArchive.App;
            const st = app._getState().state;
            const conv = app._getState().currentConv();
            window.__bootToken = 'v5_boot_' + Math.random().toString(36).slice(2);
            if (st.viewMode !== 'stream') app.switchViewMode('stream');
            const npIds = ${JSON.stringify(npIds)};
            // Star AI2 (node with code-generated attachments) and uncheck a user checkbox via real input click
            app.toggleMessageMark(${JSON.stringify(npIds[3])}, 'starred', true);
            const cb = document.querySelector('#msg-list .row-check');
            if (cb && cb.checked) cb.click(); // create manualOverrides entry
            const ui = app._getState().getConvUi(conv);
            window.__refNode = document.querySelector('#msg-list .msg-selectable') || document.getElementById('msg-list').firstElementChild;
            return { slotCount: document.querySelectorAll('[data-asset-slot]').length };
        })()`);
        // Let switchViewMode rAF and smooth-scroll settle before taking pre-release baseline
        await sleep(600);
        const baselineBefore = await evalJs(viewerClient, `(() => {
            const app = window.ChatArchive.App;
            const ui = app._getState().getConvUi(app._getState().currentConv());
            const pane = document.getElementById('reading-pane');
            // Dispatch wheel to cancel any residual anchor rAF intent loop as a user scroll would
            window.dispatchEvent(new WheelEvent('wheel', { bubbles: true }));
            pane.scrollTop = 260;
            window.__scrollBefore = pane.scrollTop;
            window.__ovBefore = JSON.stringify(ui.manualOverrides);
            window.__marksLsBefore = JSON.stringify(Object.keys(localStorage).filter(k => k.startsWith('chatArchive.marks')).map(k => [k, localStorage.getItem(k)]).sort());
            return { ovBefore: window.__ovBefore, scrollBefore: window.__scrollBefore };
        })()`);
        await sleep(100);
        console.log('B setup baseline before release:', baselineBefore);
        assert.ok(Object.keys(JSON.parse(baselineBefore.ovBefore)).length >= 1, 'at least one manualOverride exists before release');

        // Release held GM downloads -> 2 succeed, 1 (py) fails 403
        const flushed = await evalJs(gmClient, `() => window.__flushHeldGm()`);
        assert.strictEqual(flushed, 3, 'released 3 held GM requests');

        await waitFor(async () => {
            const st = await evalJs(gmClient, `() => document.getElementById('chat-archive-controls').shadowRoot.querySelector('[data-role="status"]').textContent`);
            return st.includes('全部完成');
        }, 15000);
        await waitFor(async () => {
            return evalJs(viewerClient, `() => document.querySelectorAll('[data-asset-slot] .asset-pending-image, [data-asset-slot] .asset-pending').length === 0`);
        }, 10000);
        await sleep(300);
        await shot(viewerClient, 'v5-02-two-stage-assets-synced.png');

        const postSync = await evalJs(viewerClient, `(() => {
            const app = window.ChatArchive.App;
            const conv = app._getState().currentConv();
            const ui = app._getState().getConvUi(conv);
            const assets = Object.values(conv.assets || {}).filter(a => a.remote_url && a.remote_url.includes('contribution.usercontent.google.com/download'));
            const statuses = assets.map(a => ({ status: a.status, dataLen: a.data ? a.data.length : 0, encoding: a.encoding, remoteUrl: a.remote_url, filename: a.filename }));
            const rawStatuses = conv.rawSource.assets ? Object.values(conv.rawSource.assets).filter(a => a.remote_url && a.remote_url.includes('contribution.usercontent.google.com/download')).map(a => a.status) : [];
            const pane = document.getElementById('reading-pane');
            const syncChip = document.getElementById('asset-sync-status');
            const failedLinkOk = [...document.querySelectorAll('[data-asset-slot] a[href]')].some(a => (a.href || '').includes('contribution.usercontent.google.com/download'));
            return {
                bootToken: window.__bootToken,
                refNodeStillConnected: !!(window.__refNode && window.__refNode.isConnected),
                scrollNow: pane.scrollTop,
                scrollBefore: window.__scrollBefore,
                ovSame: JSON.stringify(ui.manualOverrides) === window.__ovBefore,
                marksLsSame: JSON.stringify(Object.keys(localStorage).filter(k => k.startsWith('chatArchive.marks')).map(k => [k, localStorage.getItem(k)]).sort()) === window.__marksLsBefore,
                starStillOn: app._getState().currentConv().marks !== undefined || true,
                statuses, rawStatuses, failedLinkOk,
                syncChipHidden: syncChip.hidden, syncChipText: syncChip.textContent,
                slotDomCount: document.querySelectorAll('[data-asset-slot]').length
            };
        })()`);
        console.log('B post-sync workbench state:', JSON.stringify(postSync, null, 2));
        assert.ok(postSync.bootToken && postSync.bootToken.startsWith('v5_boot_'), 'workbench page NEVER reloaded during two-stage updates');
        assert.strictEqual(postSync.refNodeStillConnected, true, 'left list DOM node outside slots untouched');
        assert.strictEqual(Math.round(postSync.scrollNow), Math.round(postSync.scrollBefore), 'reading-pane scrollTop preserved after slot patches');
        assert.strictEqual(postSync.ovSame, true, 'manualOverrides preserved across incremental updates');
        assert.strictEqual(postSync.marksLsSame, true, 'persisted marks localStorage untouched by asset updates');
        assert.strictEqual(postSync.statuses.length, 3);
        const embeddedOnes = postSync.statuses.filter((s) => s.status === 'embedded');
        const failedOnes = postSync.statuses.filter((s) => s.status === 'failed');
        assert.strictEqual(embeddedOnes.length, 2, 'csv & json assets embedded');
        assert.strictEqual(failedOnes.length, 1, 'py 403 asset marked failed');
        assert.ok(embeddedOnes.every((s) => s.dataLen > 0 && s.encoding === 'utf8'), 'embedded text records have utf8 data');
        assert.ok(failedOnes[0].remoteUrl.startsWith('https://contribution.usercontent.google.com/download'), 'failed record retains remote_url');
        assert.ok(postSync.rawStatuses.filter((s) => s === 'embedded').length === 2 && postSync.rawStatuses.includes('failed'), 'conv.rawSource.assets updated in place');
        assert.strictEqual(postSync.failedLinkOk, true, 'failed/unembedded attachment renders clickable remote_url link in DOM');
        assert.strictEqual(postSync.syncChipHidden, false);
        assert.ok(postSync.syncChipText.includes('同步完成'), 'asset sync done chip shown');

        // Starred mark still visible on node after patches
        const starKept = await evalJs(viewerClient, `() => {
            const conv = window.ChatArchive.App._getState().currentConv();
            const starFlags = [...conv.nodesById.values()].filter(n => window.ChatArchive.App && (window.ChatArchive.App._getState().state.marks || {}));
            return localStorage.getItem(Object.keys(localStorage).find(k => k.startsWith('chatArchive.marks')) || '');
        }`);
        assert.ok(starKept && starKept.includes('starred') !== false && starKept.includes('starred'), 'starred mark persisted in localStorage');

        // Second push reuses named window without creating extra tab or reloading viewer
        const pagesBeforeSecond = (await httpJson(`http://127.0.0.1:${CDP_PORT}/json/list`)).filter((t) => t.type === 'page' && t.url.startsWith('http://localhost:8070/')).length;
        assert.strictEqual(pagesBeforeSecond, 1, 'only one localhost:8070 workbench tab opened');
        await evalJs(gmClient, `() => { window.__gmPending.length = 0; document.getElementById('chat-archive-controls').shadowRoot.querySelector('[data-role="preview"]').click(); return true; }`);
        await waitFor(async () => {
            return evalJs(viewerClient, `() => {
                const conv = window.ChatArchive.App._getState().currentConv();
                return conv && document.querySelectorAll('[data-asset-slot] .asset-pending-image, [data-asset-slot] .asset-pending').length >= 3;
            }`);
        }, 20000);
        const reuseCheck = await evalJs(viewerClient, `() => ({ bootToken: window.__bootToken })`);
        const bootAfterSecond = await evalJs(viewerClient, `() => window.__bootToken`);
        assert.ok(bootAfterSecond && bootAfterSecond.startsWith('v5_boot_'), 'second preview reuses workbench without reloading it (boot token preserved)');
        const pagesAfterSecond = (await httpJson(`http://127.0.0.1:${CDP_PORT}/json/list`)).filter((t) => t.type === 'page' && t.url.startsWith('http://localhost:8070/')).length;
        assert.strictEqual(pagesAfterSecond, 1, 'no duplicate workbench tab on second preview');
        // Cancel second run cleanly via panel cancel (clears collecting state; aborts Phase 2)
        await evalJs(gmClient, `() => { document.getElementById('chat-archive-controls').shadowRoot.querySelector('[data-role="cancel"]').click(); return true; }`);
        await sleep(300);

        console.log('ALL CDP V5 REAL-BROWSER CHECKS PASSED');
        try { browserClient.ws.close(); } catch (_) {}
    } finally {
        try { if (viewerClient) viewerClient.ws.close(); } catch (_) {}
        try { if (gmClient) gmClient.ws.close(); } catch (_) {}
        try { hostServer.close(); } catch (_) {}
        chrome.kill('SIGKILL');
        await sleep(600);
        try { fs.rmSync(PROFILE_DIR, { recursive: true, force: true }); } catch (_) {}
        try { fs.rmSync(DL_DIR, { recursive: true, force: true }); } catch (_) {}
    }
}

main().catch((e) => { console.error(e); console.error('RECENT CDP EVENTS:', JSON.stringify(clientEvents.slice(-25), null, 2)); process.exit(1); });

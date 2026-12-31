'use strict';

// Real-browser acceptance for Round-6 features on http://localhost:8070/:
// 1) Local KaTeX CSS + woff2 fonts render 7 formulas with real layout boxes; security boundaries intact.
// 2) Local Prism token computed colors (VS Code Dark+ / Light+) & sandbox srcdoc untouched.
// 3) Carousel 220px horizontal snap strip, thumbUrl priority + real HTTP 404 -> onerror fallback to url,
//    lightbox loads original url and closes on real Escape key; Timeline & Sequence cards.
// 4) Inline filename rename persisted across Page.reload, naming rules, name-confirm popover real Enter/Esc/remember
//    and real downloaded filename on disk.
// 5) Real cross-origin window.opener LOOMINARY_RETRY_ASSET round trip with the real userscript injected on a mock
//    Gemini origin: failed .py asset -> click 重试内嵌 in viewer -> userscript re-fetches -> in-place embedded card.

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const http = require('http');
const assert = require('assert');

const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PROFILE_DIR = path.join(__dirname, '.tmp-cdp-v6-profile');
const DL_DIR = path.join(__dirname, '.tmp-cdp-v6-downloads');
const SHOT_DIR = path.join(__dirname, 'screenshots');
const WORKSPACE_ROOT = path.resolve(__dirname, '..', '..');
const VIEWER_URL = 'http://localhost:8070/';
const HOST_BASE = 'http://gemini.google.com.test:8099';
const MOCK_PORT = 8099;
const CDP_PORT = 9365;

const PNG_1PX = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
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
    if (res.exceptionDetails) throw new Error('Page eval exception: ' + JSON.stringify(res.exceptionDetails).slice(0, 1000));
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

async function pressKey(client, key, code, virtualKeyCode) {
    await client.send('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode: virtualKeyCode, nativeVirtualKeyCode: virtualKeyCode });
    await client.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: virtualKeyCode, nativeVirtualKeyCode: virtualKeyCode });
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

function buildRetryMockHtml(sampleRawStr) {
    const raw = JSON.parse(sampleRawStr);
    const pageInner = raw.raw_snapshot.payload[0];
    const envelope = JSON.stringify(wrapGeminiEnvelope(pageInner)).replace(/<\//g, '<\\/');
    return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>Gemini Retry Mock</title>
<style>body{font-family:sans-serif;padding:24px;}</style></head><body>
<h1>Gemini Retry Mock Host</h1>
<script>
window.WIZ_global_data = { SNlM0e: 'AT_MOCK_TOKEN', cfb2h: 'bl_mock', FdrFJe: 'fsid_mock' };
window.__gmCalls = [];
window.__gmMsgEvents = [];
window.addEventListener('message', (ev) => {
    if (ev.data && (ev.data.type === 'LOOMINARY_ASSET_UPDATE' || ev.data.type === 'LOOMINARY_HANDSHAKE')) {
        window.__gmMsgEvents.push({ origin: ev.origin, type: ev.data.type });
    }
});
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
    const prevCount = window.__gmCalls.filter(c => c.url === opts.url).length;
    window.__gmCalls.push({ url: opts.url, attempt: prevCount + 1 });
    const h = { abort() {} };
    setTimeout(() => {
        if (opts.url.includes('.py') && prevCount === 0) {
            // First attempt fails -> status failed card; retry (prevCount >= 1) succeeds.
            opts.onload && opts.onload({ status: 403, response: new Blob(['forbidden'], { type: 'text/plain' }) });
            return;
        }
        let body = 'a,b\\n1,2\\n', mime = 'text/csv';
        if (opts.url.includes('.py')) { body = 'print("retry-ok")\\n'; mime = 'text/x-python'; }
        else if (opts.url.includes('.json')) { body = '{"retry":true}'; mime = 'application/json'; }
        opts.onload && opts.onload({ status: 200, response: new Blob([body], { type: mime }) });
    }, 80);
    return h;
};
</script></body></html>`;
}

async function run() {
    fs.rmSync(PROFILE_DIR, { recursive: true, force: true });
    fs.rmSync(DL_DIR, { recursive: true, force: true });
    fs.mkdirSync(DL_DIR, { recursive: true });

    const sample1RawStr = fs.readFileSync(path.join(WORKSPACE_ROOT, 'gemini_Canvas 格式测试_2026-12-28.json'), 'utf8');
    const mockHtml = buildRetryMockHtml(sample1RawStr);
    const hostServer = http.createServer((req, res) => {
        const u = new URL(req.url, HOST_BASE);
        if (u.pathname.startsWith('/app/')) {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
            res.end(mockHtml);
        } else if (u.pathname.startsWith('/img/missing')) {
            res.writeHead(404, { 'Content-Type': 'text/plain' });
            res.end('no such thumb');
        } else if (u.pathname.startsWith('/img/')) {
            res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' });
            res.end(PNG_1PX);
        } else {
            res.writeHead(404); res.end('not found');
        }
    });
    await new Promise((res) => hostServer.listen(MOCK_PORT, '127.0.0.1', res));

    const chrome = spawn(CHROME, [
        '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
        `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${PROFILE_DIR}`,
        '--no-proxy-server', '--disable-popup-blocking', '--window-size=1920,1150',
        '--host-resolver-rules=MAP gemini.google.com.test 127.0.0.1',
        '--no-sandbox', 'about:blank'
    ], { stdio: 'ignore' });

    let browserClient = null, viewerClient = null, gmClient = null;
    try {
        const version = await waitFor(async () => { try { return await httpJson(`http://127.0.0.1:${CDP_PORT}/json/version`); } catch (_) { return null; } }, 15000);
        browserClient = await connectCdp(version.webSocketDebuggerUrl);
        const pageTarget = (await httpJson(`http://127.0.0.1:${CDP_PORT}/json/list`)).find((t) => t.type === 'page' && t.url === 'about:blank');
        viewerClient = await connectCdp(pageTarget.webSocketDebuggerUrl);
        await viewerClient.send('Page.enable');
        await viewerClient.send('Runtime.enable');
        await viewerClient.send('Emulation.setDeviceMetricsOverride', { width: 1800, height: 1080, deviceScaleFactor: 1, mobile: false });
        await browserClient.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: DL_DIR, eventsEnabled: true });
        await viewerClient.send('Page.navigate', { url: VIEWER_URL });
        await waitFor(() => evalJs(viewerClient, `() => Boolean(window.ChatArchive && window.ChatArchive.App && document.getElementById('btn-download-menu'))`), 10000);

        // ================= PART A1: KaTeX local CSS/fonts + real layout =================
        const mathRes = await evalJs(viewerClient, `(async () => {
            const sample = [
                '一 $a\\\\,b = 1$',
                '代码 \` \`\`\` \` 后 $c^2$',
                '三 $\\\\alpha + \\\\beta$',
                '四 $E=mc^2$',
                '五 $x \\\\in \\\\mathbb{R}$',
                '六 $\\\\sum_{i=1}^n i$',
                '$$\\\\begin{aligned} a &= b \\\\\\\\[6pt] c &= d\\\\,e \\\\end{aligned}$$',
                '<span style="color:red">红字</span><iframe src="https://evil.test"></iframe>'
            ].join('\\n\\n');
            const native = { title: 'KaTeX真实渲染', mapping: { u1: { id: 'u1', parent: null, children: [], message: { id: 'm1', author: { role: 'user' }, content: { content_type: 'text', parts: [sample] } } } } };
            window.ChatArchive.App.loadArchiveData(native, 'katex.json');
            const loadedFonts = await document.fonts.load('16px KaTeX_Main');
            await document.fonts.ready;
            const ks = [...document.querySelectorAll('#reading-pane .katex')];
            const fontsWoff2 = performance.getEntriesByType('resource').filter(r => r.name.includes('/vendor/katex/fonts/') && r.name.endsWith('.woff2'));
            const rect = ks.length ? ks[0].getBoundingClientRect() : { width: 0, height: 0 };
            const anns = [...document.querySelectorAll('#reading-pane annotation')].map(a => a.textContent).join(' ');
            const userSpan = [...document.querySelectorAll('#reading-pane .md-content span')].find(s => s.textContent === '红字');
            return {
                count: ks.length, fontFacesLoaded: loadedFonts.length, fontFamily: ks.length ? getComputedStyle(ks[0]).fontFamily : '',
                h: rect.height, w: rect.width, woff2Count: fontsWoff2.length,
                hasThin: anns.includes('\\\\,'), hasBr: anns.includes('\\\\\\\\[6pt]') || anns.includes('\\\\[6pt]'),
                iframeCount: document.querySelectorAll('#reading-pane .md-content iframe').length,
                userSpanStyle: userSpan ? userSpan.hasAttribute('style') : null
            };
        })()`);
        console.log('A1 KaTeX real render:', mathRes);
        assert.strictEqual(mathRes.count, 7, '7 .katex nodes rendered');
        assert.ok(mathRes.fontFacesLoaded > 0 && mathRes.woff2Count > 0, 'KaTeX woff2 fonts actually fetched and loaded');
        assert.ok(mathRes.fontFamily.includes('KaTeX'), 'computed font-family is KaTeX');
        assert.ok(mathRes.w > 20 && mathRes.h > 10, 'formula has non-zero layout box');
        assert.ok(mathRes.hasThin && mathRes.hasBr, '\\, and \\\\[6pt] intact');
        assert.strictEqual(mathRes.iframeCount, 0, 'iframe in message markdown blocked');
        assert.strictEqual(mathRes.userSpanStyle, false, 'user span style stripped');

        // ================= PART A2: Prism real computed token colors dark vs light =================
        const prismRes = await evalJs(viewerClient, `(() => {
            const code = 'const x = "hello"; // comment\\nfunction f(a) { return a + x; }';
            const py = 'def foo(n):\\n    return n + 1  # tail\\n' + Array.from({length:13}, (_, i) => 'print(' + i + ')').join('\\n');
            const native = { title: 'Prism真实着色', mapping: { u1: { id: 'u1', parent: null, children: [], message: { id: 'm1', author: { role: 'user' }, content: { content_type: 'text', parts: ['\`\`\`js\\n' + code + '\\n\`\`\`\\n\\n\`\`\`python\\n' + py + '\\n\`\`\`'] } } } } };
            window.ChatArchive.App.loadArchiveData(native, 'prism.json');
            const kwEl = document.querySelector('#reading-pane pre.prism-code .token.keyword');
            const strEl = document.querySelector('#reading-pane pre.prism-code .token.string');
            const darkKw = getComputedStyle(kwEl).color;
            const darkStr = getComputedStyle(strEl).color;
            const darkPreBg = getComputedStyle(kwEl.closest('pre')).backgroundColor;
            if (document.documentElement.getAttribute('data-theme') !== 'dark') document.getElementById('btn-theme').click();
            const kwDark2 = getComputedStyle(document.querySelector('#reading-pane pre.prism-code .token.keyword')).color;
            document.getElementById('btn-theme').click(); // switch to light
            const themeNow = document.documentElement.getAttribute('data-theme');
            const kwLight = getComputedStyle(document.querySelector('#reading-pane pre.prism-code .token.keyword')).color;
            const strLight = getComputedStyle(document.querySelector('#reading-pane pre.prism-code .token.string')).color;
            const sbColor = getComputedStyle(document.querySelector('#reading-pane pre.prism-code')).scrollbarColor;
            return { darkKw: kwDark2, darkStr, darkPreBg, themeNow, kwLight, strLight, sbColor };
        })()`);
        console.log('A2 Prism computed colors:', prismRes);
        assert.strictEqual(prismRes.darkKw, 'rgb(86, 156, 214)', 'dark keyword uses VS Code Dark+ #569cd6');
        assert.strictEqual(prismRes.darkStr, 'rgb(206, 145, 120)', 'dark string uses VS Code Dark+ #ce9178');
        assert.strictEqual(prismRes.themeNow, 'light');
        assert.strictEqual(prismRes.kwLight, 'rgb(0, 0, 255)', 'light keyword switches to Light+ #0000ff');
        assert.strictEqual(prismRes.strLight, 'rgb(163, 21, 21)', 'light string switches to Light+ #a31515');
        assert.ok(prismRes.sbColor && !prismRes.sbColor.includes('rgb(255, 255, 255) 255'), 'scrollbar color not white track');

        // ================= PART A3: Carousel real 220px strip, thumb + real 404 onerror fallback + lightbox =================
        const carSetup = await evalJs(viewerClient, `(() => {
            window.ChatArchive.App.setExportOptions({ confirmDownloadName: false, artifactNamingRule: 'original' });
            window.ChatArchive.App.loadArchiveData(${JSON.stringify(sample1RawStr)}, 'canvas1.json');
            const app = window.ChatArchive.App;
            const conv = app._getState().currentConv();
            const np = conv.defaultActivePathIds.map(id => conv.nodesById.get(id)).filter(n => n && !n.isHidden && !window.ChatArchive.Adapters.PROCESS_KINDS.has(n.kind));
            const ai2 = np[3];
            ai2.blocks.push({ type: 'artifact', artifactId: 'v6_art_extra', title: '深海补充卡片', filename: 'orig_extra.html', language: 'html', content: '<!DOCTYPE html><html><body>EXTRA</body></html>' });
            const car = ai2.blocks.find(b => b.type === 'carousel');
            window.__v6CarUrls = car.items.map((it, i) => ({ url: 'http://127.0.0.1:8099/img/orig-' + i + '.png', thumb: 'http://127.0.0.1:8099/img/thumb-' + i + '.png' }));
            car.items.forEach((it, i) => {
                it.url = window.__v6CarUrls[i].url;
                it.thumbUrl = i === 1 ? 'http://127.0.0.1:8099/img/missing-thumb-1.png' : window.__v6CarUrls[i].thumb;
            });
            if (app._getState().state.viewMode !== 'detail') app.switchViewMode('detail');
            app.jumpToNode(ai2.id);
            window.__v6Ai2Id = ai2.id;
            return { itemCount: car.items.length };
        })()`);
        assert.strictEqual(carSetup.itemCount, 4);

        // Ensure detail view renders ai2
        await evalJs(viewerClient, `(() => {
            const app = window.ChatArchive.App;
            if (app._getState().state.viewMode !== 'detail') app.switchViewMode('detail');
            app.jumpToNode(window.__v6Ai2Id);
            return app._getState().state.viewMode;
        })()`);

        await evalJs(viewerClient, `() => { document.querySelector('#reading-pane .gem-carousel')?.scrollIntoView({ block: 'center' }); return true; }`);
        try {
            await waitFor(() => evalJs(viewerClient, `() => {
                const car = document.querySelector('#reading-pane .gem-carousel');
                if (!car) return false;
                const imgs = [...car.querySelectorAll('img')];
                return imgs.length === 4 && imgs.every(im => im.complete && im.naturalWidth > 0) && imgs[1].src.includes('/img/orig-1.png');
            }`), 8000, 150);
        } catch (e) {
            const diag = await evalJs(viewerClient, `() => {
                const car = document.querySelector('#reading-pane .gem-carousel');
                const st = window.ChatArchive.App._getState();
                return { viewMode: st.state.viewMode, selectedId: st.state.selectedNodeId, ai2Id: window.__v6Ai2Id, carFound: !!car,
                    cards: [...document.querySelectorAll('#reading-pane .step-card, #reading-pane .media-block')].map(c => c.className).slice(0, 20),
                    imgs: car ? [...car.querySelectorAll('img')].map(im => ({ src: im.src, complete: im.complete, nw: im.naturalWidth })) : null };
            }`);
            console.log('CAROUSEL DIAG:', JSON.stringify(diag, null, 2));
            throw e;
        }

        const carMetrics = await evalJs(viewerClient, `(() => {
            const car = document.querySelector('#reading-pane .gem-carousel');
            const track = car.querySelector('.gem-carousel-track');
            const cs = getComputedStyle(track);
            const itemRect = car.querySelector('.gem-carousel-item').getBoundingClientRect();
            return {
                itemH: Math.round(itemRect.height),
                overflowX: cs.overflowX,
                snapType: cs.scrollSnapType,
                scrollW: track.scrollWidth, clientW: track.clientWidth,
                img0Src: car.querySelectorAll('img')[0].src,
                img1Src: car.querySelectorAll('img')[1].src,
                prevHidden: car.querySelector('.carousel-prev').hidden,
                nextHidden: car.querySelector('.carousel-next').hidden,
                tlItems: document.querySelectorAll('#reading-pane .gem-timeline-item').length,
                seqNums: [...document.querySelectorAll('#reading-pane .gem-seq-num')].map(e => e.textContent)
            };
        })()`);
        console.log('A3 carousel metrics:', carMetrics);
        assert.ok(Math.abs(carMetrics.itemH - 220) <= 4, `carousel item height ~220px, got ${carMetrics.itemH}`);
        assert.ok(['auto', 'scroll'].includes(carMetrics.overflowX), 'carousel track overflow-x auto/scroll');
        assert.ok(carMetrics.snapType && carMetrics.snapType.includes('x'), `scroll-snap-type x mandatory: ${carMetrics.snapType}`);
        assert.strictEqual(carMetrics.img0Src, `http://127.0.0.1:8099/img/thumb-0.png`, 'carousel img0 uses thumbUrl');
        assert.strictEqual(carMetrics.img1Src, `http://127.0.0.1:8099/img/orig-1.png`, 'carousel img1 404 thumb fell back to original url');
        assert.deepStrictEqual(carMetrics.seqNums, ['1', '2', '3', '4']);
        assert.strictEqual(carMetrics.tlItems, 4);
        assert.ok(carMetrics.scrollW > carMetrics.clientW, `track overflows horizontally: ${carMetrics.scrollW} > ${carMetrics.clientW}`);
        assert.strictEqual(carMetrics.prevHidden, true, 'prev button hidden at scrollLeft=0');
        assert.strictEqual(carMetrics.nextHidden, false, 'next button visible when overflowing');

        // Lightbox via real click & real CDP Escape
        await evalJs(viewerClient, `() => { document.querySelector('#reading-pane .gem-carousel .gem-carousel-img-btn').click(); return true; }`);
        const lbOpen = await evalJs(viewerClient, `() => ({ hidden: document.getElementById('lightbox').hidden, src: document.getElementById('lightbox-img').src, orig: document.getElementById('lightbox-orig-link').href })`);
        assert.strictEqual(lbOpen.hidden, false);
        assert.strictEqual(lbOpen.src, `http://127.0.0.1:8099/img/orig-0.png`, 'lightbox loads high-res original url');
        assert.strictEqual(lbOpen.orig, `http://127.0.0.1:8099/img/orig-0.png`);
        await pressKey(viewerClient, 'Escape', 'Escape', 27);
        assert.strictEqual(await evalJs(viewerClient, `() => document.getElementById('lightbox').hidden`), true, 'real Escape closes lightbox');
        await shot(viewerClient, 'v6-01-carousel-structured-cards.png');

        // ================= PART A4: Inline rename persists across Page.reload + confirm popover Enter/Esc/remember + real downloads =================
        const inlineName = '真实重命名_深海卡片.html';
        await evalJs(viewerClient, `(() => {
            const app = window.ChatArchive.App;
            app.loadArchiveData(${JSON.stringify(sample1RawStr)}, 'canvas1.json');
            const conv = app._getState().currentConv();
            const np = conv.defaultActivePathIds.map(id => conv.nodesById.get(id)).filter(n => n && !n.isHidden && !window.ChatArchive.Adapters.PROCESS_KINDS.has(n.kind));
            const ai2 = np[3];
            ai2.blocks.push({ type: 'artifact', artifactId: 'v6_art_extra', title: '深海补充卡片', filename: 'orig_extra.html', language: 'html', content: '<!DOCTYPE html><html><body>EXTRA</body></html>' });
            window.__v6Ai2Id = ai2.id;
            if (app._getState().state.viewMode !== 'detail') app.switchViewMode('detail');
            app.jumpToNode(ai2.id);
            return true;
        })()`);

        await evalJs(viewerClient, `() => {
            const card = document.querySelector('.artifact-card[data-artifact-id="v6_art_extra"]');
            card.querySelector('button.artifact-filename').click();
            const inp = card.querySelector('input.artifact-rename-input');
            inp.value = ${JSON.stringify(inlineName)};
            inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
            return true;
        }`);
        assert.strictEqual(await evalJs(viewerClient, `() => document.querySelector('.artifact-card[data-artifact-id="v6_art_extra"] button.artifact-filename').textContent`), inlineName);

        // Real page reload -> manual name must still come back from localStorage
        await viewerClient.send('Page.reload', { ignoreCache: true });
        await waitFor(() => evalJs(viewerClient, `() => Boolean(window.ChatArchive && window.ChatArchive.App)`), 10000);
        await browserClient.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: DL_DIR, eventsEnabled: true });
        const persistedAfterReload = await evalJs(viewerClient, `(async () => {
            window.ChatArchive.App.setExportOptions({ confirmDownloadName: false, artifactNamingRule: 'title' });
            window.ChatArchive.App.loadArchiveData(${JSON.stringify(sample1RawStr)}, 'canvas1.json');
            const app = window.ChatArchive.App;
            const conv = app._getState().currentConv();
            const np = conv.defaultActivePathIds.map(id => conv.nodesById.get(id)).filter(n => n && !n.isHidden && !window.ChatArchive.Adapters.PROCESS_KINDS.has(n.kind));
            const ai2 = np[3];
            ai2.blocks.push({ type: 'artifact', artifactId: 'v6_art_extra', title: '深海补充卡片', filename: 'orig_extra.html', language: 'html', content: '<!DOCTYPE html><html><body>EXTRA</body></html>' });
            ai2.blocks.push({ type: 'artifact', artifactId: 'v6_art_second', title: '深海补充卡片', filename: 'other.html', language: 'html', content: '<!DOCTYPE html><html><body>C</body></html>' });
            window.__v6Ai2Id = ai2.id;
            if (app._getState().state.viewMode !== 'detail') app.switchViewMode('detail');
            app.jumpToNode(ai2.id);
            return {
                renamed: document.querySelector('.artifact-card[data-artifact-id="v6_art_extra"] button.artifact-filename').textContent,
                secondTitleRule: document.querySelector('.artifact-card[data-artifact-id="v6_art_second"] button.artifact-filename').textContent
            };
        })()`);
        console.log('A4 after Page.reload names:', persistedAfterReload);
        assert.strictEqual(persistedAfterReload.renamed, inlineName, 'manual name persists across real browser reload');
        assert.strictEqual(persistedAfterReload.secondTitleRule, '深海补充卡片.html', 'title rule applies to non-renamed card');

        // Ensure confirmDownloadName ON via settings modal checkbox
        await evalJs(viewerClient, `() => {
            window.ChatArchive.App.openExportModal();
            const cb = document.getElementById('opt-confirm-download-name');
            cb.checked = true;
            cb.dispatchEvent(new Event('change', { bubbles: true }));
            window.ChatArchive.App.closeExportModal();
            return true;
        }`);

        // Trigger download -> popover -> real Enter after real text insertion -> file on disk
        await evalJs(viewerClient, `() => { document.querySelector('.artifact-card[data-artifact-id="v6_art_extra"] .artifact-download-btn').click(); return true; }`);
        await sleep(120);
        const popState = await evalJs(viewerClient, `() => {
            const m = document.getElementById('name-confirm-modal'), i = document.getElementById('name-confirm-input');
            return { hidden: m.hidden, val: i.value, s: i.selectionStart, e: i.selectionEnd };
        }`);
        console.log('A4 popover initial:', popState);
        assert.strictEqual(popState.hidden, false);
        assert.strictEqual(popState.val, inlineName);
        assert.strictEqual(popState.s, 0);
        assert.strictEqual(popState.e, inlineName.lastIndexOf('.'), 'stem selected in popover input');

        await shot(viewerClient, 'v6-02-name-confirm-popover.png');
        const customDlName = 'keyboard_confirm_download.html';
        await evalJs(viewerClient, `() => { const i = document.getElementById('name-confirm-input'); i.setSelectionRange(0, i.value.length); i.focus(); return true; }`);
        await viewerClient.send('Input.insertText', { text: customDlName });
        await pressKey(viewerClient, 'Enter', 'Enter', 13);
        const dlFile1 = await waitFor(() => {
            const fsFound = fs.readdirSync(DL_DIR).find((f) => f === customDlName && !fs.readdirSync(DL_DIR).some((x) => x.endsWith('.crdownload')));
            return fsFound ? path.join(DL_DIR, fsFound) : null;
        }, 10000);
        assert.ok(fs.existsSync(dlFile1) && fs.readFileSync(dlFile1, 'utf8').includes('EXTRA'), 'real downloaded file uses confirmed filename and exact bytes');

        // Esc cancels (no new file)
        const filesBeforeEsc = fs.readdirSync(DL_DIR).length;
        await evalJs(viewerClient, `() => { document.querySelector('.artifact-card[data-artifact-id="v6_art_extra"] .artifact-download-btn').click(); return true; }`);
        await sleep(100);
        assert.strictEqual(await evalJs(viewerClient, `() => document.getElementById('name-confirm-modal').hidden`), false);
        await pressKey(viewerClient, 'Escape', 'Escape', 27);
        await sleep(150);
        assert.strictEqual(await evalJs(viewerClient, `() => document.getElementById('name-confirm-modal').hidden`), true);
        assert.strictEqual(fs.readdirSync(DL_DIR).length, filesBeforeEsc, 'Esc produced no download');

        // Remember checkbox disables confirm setting & syncs modal checkbox, downloads immediately
        await evalJs(viewerClient, `() => { document.querySelector('.artifact-card[data-artifact-id="v6_art_extra"] .artifact-download-btn').click(); return true; }`);
        await sleep(100);
        await evalJs(viewerClient, `() => { document.getElementById('name-confirm-remember').click(); document.getElementById('name-confirm-ok').click(); return true; }`);
        await sleep(250);
        const afterRemember = await evalJs(viewerClient, `() => ({
            hidden: document.getElementById('name-confirm-modal').hidden,
            setting: window.ChatArchive.App._getState().state.settings.confirmDownloadName,
            cbChecked: document.getElementById('opt-confirm-download-name').checked
        })`);
        assert.strictEqual(afterRemember.hidden, true);
        assert.strictEqual(afterRemember.setting, false);
        assert.strictEqual(afterRemember.cbChecked, false);
        console.log('A4 popover Enter/Esc/remember all verified on disk');

        // ================= PART B: Real cross-origin LOOMINARY_RETRY_ASSET round trip =================
        const pageTarget2 = await browserClient.send('Target.createTarget', { url: 'about:blank' });
        const gmTarget = (await httpJson(`http://127.0.0.1:${CDP_PORT}/json/list`)).find((t) => t.id === pageTarget2.targetId);
        gmClient = await connectCdp(gmTarget.webSocketDebuggerUrl);
        await gmClient.send('Page.enable');
        await gmClient.send('Runtime.enable');
        await gmClient.send('Page.navigate', { url: `${HOST_BASE}/app/0123456789abcdef` });
        await sleep(1000);
        await evalJs(gmClient, `(() => {
            localStorage.setItem('chatArchive.viewerUrl', ${JSON.stringify(VIEWER_URL)});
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
        await sleep(200);
        // Close Part A viewer tab so only the freshly pushed workbench matches localhost:8070
        await browserClient.send('Target.closeTarget', { targetId: pageTarget.id });
        try { viewerClient.ws.close(); } catch (_) {}
        viewerClient = null;
        await sleep(300);
        await evalJs(gmClient, `() => { document.getElementById('chat-archive-controls').shadowRoot.querySelector('[data-role="preview"]').click(); return true; }`);

        const workbenchTarget = await waitFor(async () => {
            const list = await httpJson(`http://127.0.0.1:${CDP_PORT}/json/list`);
            return list.find((t) => t.type === 'page' && t.url.startsWith('http://localhost:8070/')) || null;
        }, 15000, 200);
        const wbClient = await connectCdp(workbenchTarget.webSocketDebuggerUrl);
        await wbClient.send('Page.enable');
        await wbClient.send('Runtime.enable');
        await wbClient.send('Emulation.setDeviceMetricsOverride', { width: 1800, height: 1080, deviceScaleFactor: 1, mobile: false });

        // Wait for two-stage phase 2 to finish with 1 failed (.py) and 2 embedded
        await waitFor(() => evalJs(wbClient, `() => {
            const app = window.ChatArchive.App;
            const st = app && app._getState().state;
            if (!st || !st.conversations.length) return false;
            const assets = Object.values(app._getState().currentConv().assets || {});
            return assets.length >= 3 && assets.every(a => a.status !== 'pending') && assets.some(a => a.status === 'failed');
        }`), 30000, 250);

        // Switch to stream so all asset cards rendered; set boot sentinel
        await evalJs(wbClient, `(() => {
            window.__bootSentinel = 'no-reload-marker';
            window.__assetUpdateOrigins = [];
            window.addEventListener('message', (e) => { if (e.data && e.data.type === 'LOOMINARY_ASSET_UPDATE') window.__assetUpdateOrigins.push(e.origin); });
            const app = window.ChatArchive.App;
            if (app._getState().state.viewMode !== 'stream') app.switchViewMode('stream');
            return true;
        })()`);
        await sleep(300);
        const failedUi = await evalJs(wbClient, `(() => {
            const card = document.querySelector('.attachment-card.is-failed');
            if (!card) return null;
            const sync = document.getElementById('asset-sync-status');
            return {
                meta: card.querySelector('.attachment-meta-failed')?.textContent,
                title: card.querySelector('.attachment-meta-failed')?.title,
                linkText: card.querySelector('.attachment-open-orig')?.textContent,
                retryText: card.querySelector('.attachment-retry-btn')?.textContent,
                syncText: sync.textContent, syncHidden: sync.hidden
            };
        })()`);
        console.log('B failed card UI after Phase 2:', failedUi);
        assert.ok(failedUi, 'failed card rendered in workbench');
        assert.ok(failedUi.meta.startsWith('未离线内嵌（') && failedUi.meta.endsWith('）'), 'failed meta shows short error reason');
        assert.strictEqual(failedUi.linkText, '下载/查看原文件');
        assert.strictEqual(failedUi.retryText, '重试内嵌');
        assert.ok(!/\d+\/\d+/.test(failedUi.syncText), `sync chip has no stale ratio: ${failedUi.syncText}`);

        const pyCallsBefore = await evalJs(gmClient, `() => window.__gmCalls.filter(c => c.url.includes('.py')).length`);
        assert.strictEqual(pyCallsBefore, 1, 'initial phase 2 downloaded .py once and failed');

        // Real click on 重试内嵌
        await evalJs(wbClient, `() => { document.querySelector('.attachment-card.is-failed .attachment-retry-btn').click(); return true; }`);

        await waitFor(async () => {
            const ok = await evalJs(wbClient, `() => {
                const app = window.ChatArchive.App;
                const conv = app._getState().currentConv();
                return Object.values(conv.assets || {}).filter(a => a.status === 'embedded').length >= 3;
            }`);
            return ok;
        }, 15000, 200);

        await sleep(300);
        const afterRetry = await evalJs(wbClient, `() => ({
            sentinel: window.__bootSentinel,
            failedCards: document.querySelectorAll('#reading-pane .attachment-card.is-failed').length,
            syncText: document.getElementById('asset-sync-status').textContent,
            updateOrigins: window.__assetUpdateOrigins || []
        })`);
        const gmStats = await evalJs(gmClient, `() => ({
            pyAttempts: window.__gmCalls.filter(c => c.url.includes('.py')).map(c => c.attempt),
            msgOrigins: window.__gmMsgEvents.filter(e => e.type === 'LOOMINARY_ASSET_UPDATE').map(e => e.origin).slice(-5)
        })`);
        console.log('B after retry:', { afterRetry, gmStats });
        assert.deepStrictEqual(gmStats.pyAttempts, [1, 2], 'userscript actually re-fetched failed .py asset once on retry message');
        assert.strictEqual(afterRetry.failedCards, 0, 'failed card updated in place to embedded after retry');
        assert.strictEqual(afterRetry.sentinel, 'no-reload-marker', 'workbench never reloaded during retry round trip');
        assert.ok(afterRetry.updateOrigins.length > 0 && afterRetry.updateOrigins.every((o) => o === HOST_BASE), 'viewer received LOOMINARY_ASSET_UPDATE from exact userscript origin: ' + JSON.stringify(afterRetry.updateOrigins));
        assert.ok(!afterRetry.syncText.includes('未内嵌'), 'sync chip summary refreshed after successful retry: ' + afterRetry.syncText);
        await shot(wbClient, 'v6-03-retry-asset-completed.png');

        console.log('\nALL CDP V6 REAL-BROWSER ROUND-6 CHECKS PASSED');
        try { await wbClient.ws.close(); } catch (_) {}
        try { await gmClient.ws.close(); } catch (_) {}
    } finally {
        try { if (viewerClient) viewerClient.ws.close(); } catch (_) {}
        try { if (browserClient) browserClient.ws.close(); } catch (_) {}
        chrome.kill();
        hostServer.close();
    }
}

run().catch((err) => { console.error(err); process.exit(1); });

'use strict';

// Real-browser CDP verification using real root JSON samples. Saves screenshots to tests/screenshots/.
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const http = require('http');
const assert = require('assert');

const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PROFILE_DIR = path.join(__dirname, '.tmp-cdp-rework-profile');
const SHOT_DIR = path.join(__dirname, 'screenshots');
const WORKSPACE_ROOT = path.resolve(__dirname, '..', '..');
const VIEWER_URL = 'http://127.0.0.1:8088/chat-archive/viewer/';
const CDP_PORT = 9345;
const HTTP_PORT = 8088;

fs.mkdirSync(SHOT_DIR, { recursive: true });

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.txt': 'text/plain; charset=utf-8'
};

function startStaticServer() {
    const server = http.createServer((req, res) => {
        const urlPath = decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname);
        if (urlPath === '/mock-host.html') {
            res.writeHead(200, { 'Content-Type': MIME['.html'] });
            res.end('<!doctype html><html><head><meta charset="utf-8"><title>Mock ChatGPT</title><style>body{font-family:sans-serif;margin:40px;background:#f7f7f8}.other-widget{position:fixed;right:14px;top:42%;width:120px;height:180px;background:#d1fae5;border:1px solid #10a37f;border-radius:10px;padding:10px;z-index:99999}</style></head><body><nav><a href="/app/abcdef1234567890">错误的侧边栏置顶标题</a></nav><h1>ChatGPT 页面模拟宿主</h1><div class="other-widget">其他插件悬浮组件（右边缘中部）</div></body></html>');
            return;
        }
        const safePath = path.normalize(path.join(WORKSPACE_ROOT, urlPath));
        if (!safePath.startsWith(WORKSPACE_ROOT)) { res.writeHead(403); res.end(); return; }
        fs.stat(safePath, (err, st) => {
            let filePath = safePath;
            if (!err && st.isDirectory()) filePath = path.join(safePath, 'index.html');
            fs.stat(filePath, (e2, st2) => {
                if (e2 || !st2.isFile()) { res.writeHead(404); res.end('not found'); return; }
                const ext = path.extname(filePath).toLowerCase();
                res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': 'no-store' });
                fs.createReadStream(filePath).pipe(res);
            });
        });
    });
    return new Promise((resolve) => server.listen(HTTP_PORT, '127.0.0.1', () => resolve(server)));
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

async function shot(client, name) {
    await sleep(350);
    const r = await client.send('Page.captureScreenshot', { format: 'png' });
    const file = path.join(SHOT_DIR, name);
    fs.writeFileSync(file, Buffer.from(r.data, 'base64'));
    console.log('saved screenshot:', file);
}

async function fetchAndLoad(client, filename) {
    return evalJs(client, `(async () => {
        const resp = await fetch('/' + encodeURIComponent(${JSON.stringify(filename)}));
        if (!resp.ok) throw new Error('fetch failed: ' + resp.status);
        const txt = await resp.text();
        const ok = window.ChatArchive.App.loadArchiveData(txt, ${JSON.stringify(filename)});
        return { ok, bytes: txt.length };
    })()`);
}

async function main() {
    const server = await startStaticServer();
    fs.rmSync(PROFILE_DIR, { recursive: true, force: true });
    const proc = spawn(CHROME, [
        '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
        '--window-size=1600,1000', `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${PROFILE_DIR}`,
        '--no-sandbox', 'about:blank'
    ], { stdio: 'ignore' });

    try {
        let targets = null;
        for (let i = 0; i < 50; i++) {
            try { targets = await httpJson(`http://127.0.0.1:${CDP_PORT}/json/list`); if (targets && targets.length) break; } catch (_) {}
            await sleep(250);
        }
        if (!targets) throw new Error('Could not connect to headless Chrome');
        const pageTarget = targets.find((t) => t.type === 'page') || targets[0];
        const client = await connectCdp(pageTarget.webSocketDebuggerUrl);
        await client.send('Page.enable');
        await client.send('Runtime.enable');
        await client.send('Emulation.setDeviceMetricsOverride', { width: 1600, height: 1000, deviceScaleFactor: 1, mobile: false });
        await client.send('Page.navigate', { url: VIEWER_URL });
        await sleep(1800);

        // Clear persisted UI state for deterministic default screenshots
        await evalJs(client, `() => { localStorage.clear(); location.reload(); return true; }`);
        await sleep(1600);

        // ---- 1. ChatGPT (1).json default compact dark ----
        const load1 = await fetchAndLoad(client, 'chatgpt_翻译歌词寓意_2026-12-28 (1).json');
        assert.strictEqual(load1.ok, true);
        const check1 = await evalJs(client, `() => {
            const A = window.ChatArchive.Adapters;
            const conv = window.ChatArchive.App._getState().currentConv();
            const rows = Array.from(document.querySelectorAll('#msg-list .msg-row-compact'));
            const lefts = new Set(rows.map(r => Math.round(r.getBoundingClientRect().left)));
            const heights = rows.slice(0, 10).map(r => Math.round(r.getBoundingClientRect().height));
            const transRow = rows.find(r => r.textContent.includes('过渡'));
            // Find AI reply containing Just Falling in Love on active branch
            const pathIds = A.getActivePathIds(conv, window.ChatArchive.App._getState().getConvUi(conv).branchSelection);
            const target = pathIds.map(id => conv.nodesById.get(id)).find(n => n && n.kind === 'assistant_message' && (n.rawText || '').includes('Just Falling in Love'));
            if (target) window.ChatArchive.App.jumpToNode(target.id);
            return {
                title: document.getElementById('conv-title-input').value,
                model: document.getElementById('conv-model').textContent,
                rowCount: rows.length,
                leftColumnAlignedCount: lefts.size,
                firstRowHeights: heights,
                hasCommentaryRow: !!transRow,
                commentaryCheckedDefault: transRow ? transRow.querySelector('input.row-check').checked : null,
                targetFound: !!target,
                targetId: target ? target.id : null
            };
        }`);
        console.log('ChatGPT default compact check:', JSON.stringify(check1));
        assert.strictEqual(check1.model, 'gpt-6-2-thinking');
        assert.strictEqual(check1.leftColumnAlignedCount, 1, 'left rows not staircase indented');
        assert.ok(check1.firstRowHeights.every((h) => h >= 30 && h <= 34), 'compact rows ~32px');
        assert.strictEqual(check1.hasCommentaryRow, true);
        assert.strictEqual(check1.commentaryCheckedDefault, false);
        await sleep(300);

        const entityRenderCheck = await evalJs(client, `() => {
            const md = document.querySelector('.detail-body .md-content');
            const text = md ? md.textContent : '';
            return {
                hasWangWangMang: text.includes('网望茫'),
                hasEntityTag: text.includes('Entity value') || text.includes('<Entity'),
                hasCiteTag: text.includes('<Cite') || text.includes('refs='),
                hasUtm: text.includes('utm_source'),
                sampleHead: text.slice(0, 240)
            };
        }`);
        console.log('Entity render check:', JSON.stringify(entityRenderCheck));
        assert.strictEqual(entityRenderCheck.hasWangWangMang, true);
        assert.strictEqual(entityRenderCheck.hasEntityTag, false);
        assert.strictEqual(entityRenderCheck.hasCiteTag, false);
        assert.strictEqual(entityRenderCheck.hasUtm, false);
        await shot(client, 'rework-01-chatgpt-compact-entity-clean.png');

        // Manually check commentary row in omit mode -> export preview contains it
        const manualOverrideRes = await evalJs(client, `() => {
            const rows = Array.from(document.querySelectorAll('#msg-list .msg-row-compact'));
            const transRow = rows.find(r => r.textContent.includes('过渡'));
            const cb = transRow.querySelector('input.row-check');
            cb.click();
            const settings = { ...window.ChatArchive.App._getState().state.settings };
            const conv = window.ChatArchive.App._getState().currentConv();
            const ui = window.ChatArchive.App._getState().getConvUi(conv);
            const built = window.ChatArchive.MarkdownBuilder.buildMarkdown(conv, { ...settings, manualOverrides: ui.manualOverrides, scope: ui.scope, branchSelection: ui.branchSelection });
            return { cbNowChecked: transRow.querySelector('input.row-check').checked, previewHasTrans: built.markdown.includes('我会先按台语原词逐段翻译'), floors: built.stats.floors };
        }`);
        console.log('Manual commentary check override:', manualOverrideRes);
        assert.strictEqual(manualOverrideRes.cbNowChecked, true);
        assert.strictEqual(manualOverrideRes.previewHasTrans, true);

        // ---- 2. Thinking & tools tab ----
        const procTabCheck = await evalJs(client, `() => {
            const A = window.ChatArchive.Adapters;
            const conv = window.ChatArchive.App._getState().currentConv();
            const best = Array.from(conv.nodesById.values())
                .filter(n => n.kind === 'assistant_message' && !n.isHidden && (n.processNodeIds || []).length > 0)
                .sort((a, b) => b.processNodeIds.length - a.processNodeIds.length)[0];
            window.ChatArchive.App.jumpToNode(best.id);
            document.querySelector('.process-tab').click();
            return { processIdsCount: best.processNodeIds.length, renderedStepCards: document.querySelectorAll('.detail-body .step-item').length, tabText: document.querySelector('.process-tab').textContent };
        }`);
        console.log('Thinking & tools tab check:', procTabCheck);
        assert.strictEqual(procTabCheck.renderedStepCards, procTabCheck.processIdsCount);
        assert.ok(procTabCheck.renderedStepCards >= 3);
        await shot(client, 'rework-02-chatgpt-thinking-tools-tab.png');

        // ---- 3. Comfortable density + light warm theme ----
        await evalJs(client, `() => {
            document.querySelector('#density-toggle [data-density="comfortable"]').click();
            document.getElementById('btn-theme').click();
            return true;
        }`);
        await sleep(300);
        const comfCheck = await evalJs(client, `() => {
            const cards = Array.from(document.querySelectorAll('#msg-list .msg-card-comfortable'));
            return {
                cardsCount: cards.length,
                theme: document.documentElement.getAttribute('data-theme'),
                savedDensity: localStorage.getItem('chatArchive.listDensity'),
                firstCardTime: cards[0] ? cards[0].querySelector('.comf-time').textContent : null
            };
        }`);
        console.log('Comfortable check:', comfCheck);
        assert.strictEqual(comfCheck.savedDensity, 'comfortable');
        assert.strictEqual(comfCheck.theme, 'light');
        assert.match(comfCheck.firstCardTime, /^#\d+ · \d{2}-\d{2} \d{2}:\d{2}$/);
        await shot(client, 'rework-03-chatgpt-comfortable-light.png');

        // Reset localStorage density to compact for modal shot
        await evalJs(client, `() => {
            document.querySelector('#density-toggle [data-density="compact"]').click();
            document.getElementById('btn-theme').click();
            return true;
        }`);

        // ---- 4. Export wide modal (citation links mode + default omit + manual commentary) ----
        const modalCheck = await evalJs(client, `() => {
            const app = window.ChatArchive.App;
            // Open via real button
            document.getElementById('btn-open-export').click();
            const modal = document.getElementById('export-modal');
            const linkRadio = modal.querySelector('input[name="opt-citation"][value="links"]');
            linkRadio.click();
            const preview = document.getElementById('export-preview-source');
            const settingsEl = modal.querySelector('.export-settings');
            const dlgRect = modal.querySelector('.export-dialog').getBoundingClientRect();
            const pvRect = preview.getBoundingClientRect();
            const val = preview.value;
            const nums = [...val.matchAll(/^# (\\d+)\\. /gm)].map(m => Number(m[1]));
            const settingsRect = settingsEl.getBoundingClientRect();
            return {
                modalVisible: !modal.hidden,
                dialogWidth: Math.round(dlgRect.width),
                previewHeight: Math.round(pvRect.height),
                settingsFitsNoScroll: settingsEl.scrollHeight <= settingsEl.clientHeight + 2,
                settingsScrollH: settingsEl.scrollHeight, settingsClientH: settingsEl.clientHeight,
                hasWangWangMang: val.includes('网望茫'),
                hasMarkdownSourceLinks: /\\]\\(https?:\\/\\//.test(val),
                hasUtm: val.includes('utm_source'),
                hasCiteResidue: /<Cite|Entity value/.test(val),
                numberingConsecutive: nums.every((n, i) => n === i + 1),
                floorsCount: nums.length,
                previewStatsText: document.getElementById('export-stats').textContent
            };
        }`);
        console.log('Export modal check:', modalCheck);
        assert.strictEqual(modalCheck.modalVisible, true);
        assert.ok(modalCheck.dialogWidth > 1300, 'wide modal');
        assert.ok(modalCheck.previewHeight > 650, 'full-height preview');
        assert.strictEqual(modalCheck.hasWangWangMang, true);
        assert.strictEqual(modalCheck.hasMarkdownSourceLinks, true);
        assert.strictEqual(modalCheck.hasUtm, false);
        assert.strictEqual(modalCheck.hasCiteResidue, false);
        assert.strictEqual(modalCheck.numberingConsecutive, true);
        await shot(client, 'rework-04-export-wide-modal-links.png');

        // Also test fallbackMarkdown priority in modal & verify live preview updates
        const fallbackCheck = await evalJs(client, `() => {
            const modal = document.getElementById('export-modal');
            modal.querySelector('input[name="opt-dil"][value="fallback"]').click();
            const v1 = document.getElementById('export-preview-source').value;
            modal.querySelector('input[name="opt-dil"][value="dil"]').click();
            const v2 = document.getElementById('export-preview-source').value;
            modal.querySelector('input[name="opt-citation"][value="strip"]').click();
            window.ChatArchive.App.closeExportModal();
            return { fallbackHasWang: v1.includes('网望茫'), fallbackDiffersOrWorks: v1.length > 1000, dilHasWang: v2.includes('网望茫') };
        }`);
        console.log('DIL/fallback live switch check:', fallbackCheck);
        assert.ok(fallbackCheck.fallbackHasWang && fallbackCheck.dilHasWang);

        // Left column width drag via pointer events + localStorage persistence
        const widthDragCheck = await evalJs(client, `() => {
            const resizer = document.getElementById('col-resizer');
            const beforeW = document.getElementById('left-col').getBoundingClientRect().width;
            const mk = (type, x) => { const ev = new MouseEvent(type, { bubbles: true, clientX: x, clientY: 300, button: 0 }); Object.defineProperty(ev, 'pointerId', { value: 1 }); return ev; };
            const origSet = resizer.setPointerCapture; resizer.setPointerCapture = () => {}; resizer.releasePointerCapture = () => {};
            resizer.dispatchEvent(mk('pointerdown', beforeW, 300));
            window.dispatchEvent(mk('pointermove', beforeW + 90, 300));
            window.dispatchEvent(mk('pointerup', beforeW + 90, 300));
            resizer.setPointerCapture = origSet;
            const afterW = document.getElementById('left-col').getBoundingClientRect().width;
            return { beforeW, afterW, saved: localStorage.getItem('chatArchive.leftWidth') };
        }`);
        console.log('Left width drag check:', widthDragCheck);
        assert.ok(widthDragCheck.afterW - widthDragCheck.beforeW > 80, 'left width draggable');
        assert.strictEqual(Math.round(widthDragCheck.afterW), Number(widthDragCheck.saved));

        // Detail view with citationMode='links' rendered links + continuous reading stream view
        await evalJs(client, `() => {
            const app = window.ChatArchive.App;
            app.setExportOptions({ citationMode: 'links' });
            app.jumpToNode(${JSON.stringify(check1.targetId)});
            return true;
        }`);
        await sleep(200);
        await evalJs(client, `() => { const b = Array.from(document.querySelectorAll('.detail-tab')).find(x => x.textContent === '正文'); if (b) b.click(); return true; }`);
        const linkAnchorCount = await evalJs(client, `() => document.querySelectorAll('.detail-body .md-content a[href^="https://"]').length`);
        assert.ok(linkAnchorCount >= 3, 'citation links rendered as clickable anchors in detail view');
        await shot(client, 'rework-08-detail-citation-links.png');

        await evalJs(client, `() => {
            document.querySelector('#view-mode-toggle [data-view-mode="stream"]').click();
            const conv = window.ChatArchive.App._getState().currentConv();
            const target = Array.from(document.querySelectorAll('.stream-item')).find(el => el.dataset.nodeId === "09526e3e-c809-4f8d-b484-9b1685882bbf");
            if (target) document.getElementById('reading-pane').scrollTop = Math.max(0, target.offsetTop - 60);
            void conv;
            return true;
        }`);
        await sleep(200);
        await shot(client, 'rework-09-continuous-stream.png');

        await evalJs(client, `() => {
            window.ChatArchive.App.setExportOptions({ citationMode: 'strip' });
            document.querySelector('#view-mode-toggle [data-view-mode="detail"]').click();
            return true;
        }`);

        // ---- 6. New layout & marks verification on real ChatGPT sample ----
        await fetchAndLoad(client, 'chatgpt_翻译歌词寓意_2026-12-28 (1).json');

        const layoutPosCheck = await evalJs(client, `() => {
            const toggle = document.getElementById('view-mode-toggle');
            const openBtn = document.getElementById('btn-open-files');
            const topbarActions = document.querySelector('.topbar-actions');
            const card = document.getElementById('info-card');
            const body = document.getElementById('info-card-body');
            const expandedH = card.getBoundingClientRect().height;
            const metaRowHasBoth = document.querySelector('.info-meta-row').contains(document.getElementById('checked-summary'));
            // Collapse via real button click
            document.getElementById('btn-toggle-info').click();
            const collapsedH = card.getBoundingClientRect().height;
            const bodyHiddenWhenCollapsed = body.hidden && getComputedStyle(body).display === 'none';
            const titleVisibleCollapsed = document.getElementById('conv-title-input').getBoundingClientRect().height > 0;
            const convStarVisibleCollapsed = document.getElementById('conv-mark-starred').getBoundingClientRect().height > 0;
            const savedCollapsed = localStorage.getItem('chatArchive.infoCollapsed');
            // Switch light theme for user-screenshot parity
            if (document.documentElement.getAttribute('data-theme') !== 'light') document.getElementById('btn-theme').click();
            return {
                inTopbar: topbarActions.contains(toggle),
                beforeOpenJson: Boolean(toggle.compareDocumentPosition(openBtn) & Node.DOCUMENT_POSITION_FOLLOWING) && toggle.getBoundingClientRect().right <= openBtn.getBoundingClientRect().left + 1,
                noReadingToolbar: !document.querySelector('.reading-toolbar'),
                expandedH: Math.round(expandedH), collapsedH: Math.round(collapsedH),
                bodyHiddenWhenCollapsed, titleVisibleCollapsed, convStarVisibleCollapsed, savedCollapsed,
                metaRowHasBoth, filterRowExists: !!document.getElementById('mark-filter-toggle')
            };
        }`);
        console.log('Layout & info-card collapse check:', layoutPosCheck);
        assert.strictEqual(layoutPosCheck.inTopbar, true);
        assert.strictEqual(layoutPosCheck.beforeOpenJson, true);
        assert.strictEqual(layoutPosCheck.noReadingToolbar, true);
        assert.strictEqual(layoutPosCheck.bodyHiddenWhenCollapsed, true);
        assert.strictEqual(layoutPosCheck.titleVisibleCollapsed, true);
        assert.strictEqual(layoutPosCheck.convStarVisibleCollapsed, true);
        assert.strictEqual(layoutPosCheck.savedCollapsed, '1');
        assert.ok(layoutPosCheck.collapsedH < 56 && layoutPosCheck.expandedH - layoutPosCheck.collapsedH > 120, 'collapsed shrinks card drastically: ' + JSON.stringify(layoutPosCheck));
        assert.strictEqual(layoutPosCheck.metaRowHasBoth, true);
        await shot(client, 'marks-01-info-collapsed-light.png');

        await evalJs(client, `() => { document.getElementById('btn-toggle-info').click(); return true; }`);
        await shot(client, 'marks-02-info-expanded-slim-light.png');

        // Message-level marks via buttons + keyboard + filter + export select linkage
        const marksFlow = await evalJs(client, `() => {
            const app = window.ChatArchive.App;
            const A = window.ChatArchive.Adapters;
            const B = window.ChatArchive.MarkdownBuilder;
            const conv = app._getState().currentConv();
            const ui = app._getState().getConvUi(conv);
            const pathIds = A.getActivePathIds(conv, ui.branchSelection);
            const nonProc = pathIds.map(id => conv.nodesById.get(id)).filter(n => n && !n.isHidden && !A.PROCESS_KINDS.has(n.kind));
            const nStar = nonProc.find(n => n.kind === 'user_message');
            const nDone = nonProc.find(n => n.kind === 'assistant_message');
            const nDel = nonProc.find(n => n.kind === 'assistant_message' && n.id !== nDone.id) || nonProc[nonProc.length - 1];

            app.jumpToNode(nStar.id);
            document.querySelector('.detail-header [data-mark="starred"]').click();

            app.jumpToNode(nDone.id);
            document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', bubbles: true, cancelable: true }));

            app.jumpToNode(nDel.id);
            const cbBeforeDel = document.querySelector('.detail-check').checked;
            document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'd', bubbles: true, cancelable: true }));
            const cbAfterDel = document.querySelector('.detail-check').checked;

            // Select nStar in detail for screenshot, also show star toggle active in header
            app.jumpToNode(nStar.id);

            const starRow = document.querySelector('#msg-list .msg-row-compact[data-node-id="' + CSS.escape(nStar.id) + '"]');
            const delRow = document.querySelector('#msg-list .msg-row-compact[data-node-id="' + CSS.escape(nDel.id) + '"]');
            const compactHasToggleBtns = !!starRow.querySelector('button[data-mark]');
            const delHasClass = delRow.classList.contains('is-deleted') && !delRow.querySelector('input.row-check').checked;

            const built = B.buildMarkdown(conv, { ...app._getState().state.settings, manualOverrides: ui.manualOverrides, branchSelection: ui.branchSelection });
            const delRawSnippet = (nDel.rawText || '').trim().slice(0, 24);

            // Filter: starred then undeleted then all
            document.querySelector('#mark-filter-toggle [data-mark-filter="starred"]').click();
            const starredOnlyIds = Array.from(document.querySelectorAll('#msg-list .msg-selectable')).map(r => r.dataset.nodeId);
            document.querySelector('#mark-filter-toggle [data-mark-filter="undeleted"]').click();
            const undelIds = Array.from(document.querySelectorAll('#msg-list .msg-selectable')).map(r => r.dataset.nodeId);
            document.querySelector('#mark-filter-toggle [data-mark-filter="all"]').click();

            return {
                nStar: nStar.id, nDone: nDone.id, nDel: nDel.id,
                starMarked: conv.marks.messages[nStar.id] && conv.marks.messages[nStar.id].starred === true,
                doneMarked: conv.marks.messages[nDone.id] && conv.marks.messages[nDone.id].completed === true,
                delMarked: conv.marks.messages[nDel.id] && conv.marks.messages[nDel.id].deleted === true,
                cbBeforeDel, cbAfterDel,
                starRowBadge: !!starRow.querySelector('.mark-badge-star'),
                compactHasToggleBtns, delHasClass,
                delExcludedFromExport: delRawSnippet.length < 10 || !built.markdown.includes(delRawSnippet),
                starredOnlyOk: starredOnlyIds.length === 1 && starredOnlyIds[0] === nStar.id,
                undelOk: !undelIds.includes(nDel.id),
                localStorageKey: A.getMarksStorageKey(conv),
                detailHasCopyAndMarks: !!(document.querySelector('.detail-header .btn-copy-node') && document.querySelectorAll('.detail-header [data-mark]').length === 3)
            };
        }`);
        console.log('Message marks flow check:', marksFlow);
        assert.strictEqual(marksFlow.starMarked, true);
        assert.strictEqual(marksFlow.doneMarked, true);
        assert.strictEqual(marksFlow.delMarked, true);
        assert.strictEqual(marksFlow.cbBeforeDel, true);
        assert.strictEqual(marksFlow.cbAfterDel, false);
        assert.strictEqual(marksFlow.starRowBadge, true);
        assert.strictEqual(marksFlow.compactHasToggleBtns, false);
        assert.strictEqual(marksFlow.delHasClass, true);
        assert.strictEqual(marksFlow.delExcludedFromExport, true);
        assert.strictEqual(marksFlow.starredOnlyOk, true);
        assert.strictEqual(marksFlow.undelOk, true);
        assert.strictEqual(marksFlow.detailHasCopyAndMarks, true);
        assert.ok(marksFlow.localStorageKey.startsWith('chatArchive.marks.chatgpt:'));

        await evalJs(client, `() => { window.ChatArchive.App.jumpToNode(${JSON.stringify(marksFlow.nStar)}); return true; }`);
        await shot(client, 'marks-03-message-marks-compact-light.png');

        // Quick select starred in export modal
        const quickSelCheck = await evalJs(client, `() => {
            document.getElementById('btn-open-export').click();
            document.getElementById('btn-select-starred').click();
            const val = document.getElementById('export-preview-source').value;
            const stats = document.getElementById('export-stats').textContent;
            const btnCount = ['btn-select-starred', 'btn-select-completed'].filter(id => !!document.getElementById(id)).length;
            window.ChatArchive.App.closeExportModal();
            return { btnCount, stats, hasStarUser: val.length > 30 };
        }`);
        console.log('Export quick-select check:', quickSelCheck);
        assert.strictEqual(quickSelCheck.btnCount, 2);
        assert.ok(quickSelCheck.stats.startsWith('1 楼'), '仅选星标消息 yields 1 floor when 1 starred, got: ' + quickSelCheck.stats);

        // Comfortable density cards have mark buttons; then save-JSON roundtrip on real sample
        await evalJs(client, `() => {
            document.querySelector('#density-toggle [data-density="comfortable"]').click();
            const app = window.ChatArchive.App;
            app.jumpToNode(${JSON.stringify(marksFlow.nDone)});
            return true;
        }`);
        const comfMarkCheck = await evalJs(client, `() => {
            const btns = document.querySelectorAll('#msg-list .msg-card-comfortable .comf-head button[data-mark]');
            return { markToggleBtnCount: btns.length, sampleHeadH: document.querySelector('.msg-card-comfortable .comf-head').getBoundingClientRect().height };
        }`);
        assert.strictEqual(comfMarkCheck.markToggleBtnCount % 3, 0);
        assert.ok(comfMarkCheck.markToggleBtnCount >= 30, 'comfortable cards have mark buttons');
        await shot(client, 'marks-04-message-marks-comfortable.png');
        await evalJs(client, `() => { document.querySelector('#density-toggle [data-density="compact"]').click(); return true; }`);

        const roundtripCheck = await evalJs(client, `() => {
            const app = window.ChatArchive.App;
            const A = window.ChatArchive.Adapters;
            const ti = document.getElementById('conv-title-input');
            ti.value = '翻译歌词寓意（已加标记回写测试）';
            ti.dispatchEvent(new Event('input', { bubbles: true }));
            document.getElementById('conv-mark-starred').click();

            const savedText = app.buildSaveArchiveJson();
            const parsedJson = JSON.parse(savedText);
            const savedTitleInMeta = parsedJson.metadata.title;
            const marksNodeCountInFile = Object.keys(parsedJson.marks.messages).length;

            // Wipe localStorage to prove marks come from the JSON file itself
            localStorage.clear();
            const ok = app.loadArchiveData(savedText, 'roundtrip.json');
            const conv = app._getState().currentConv();
            const ui = app._getState().getConvUi(conv);
            return {
                savedTitleInMeta, marksNodeCountInFile, ok,
                reloadedTitle: conv.title,
                inputTitle: document.getElementById('conv-title-input').value,
                convStarKept: conv.marks.conversation.starred === true,
                starKept: conv.marks.messages[${JSON.stringify(marksFlow.nStar)}]?.starred === true,
                doneKept: conv.marks.messages[${JSON.stringify(marksFlow.nDone)}]?.completed === true,
                delKept: conv.marks.messages[${JSON.stringify(marksFlow.nDel)}]?.deleted === true,
                delOverrideKept: ui.manualOverrides[${JSON.stringify(marksFlow.nDel)}] === false,
                delRowDimmed: document.querySelector('#msg-list .msg-row-compact[data-node-id="' + CSS.escape(${JSON.stringify(marksFlow.nDel)}) + '"]').classList.contains('is-deleted')
            };
        }`);
        console.log('Save JSON roundtrip check:', roundtripCheck);
        assert.strictEqual(roundtripCheck.savedTitleInMeta, '翻译歌词寓意（已加标记回写测试）');
        assert.strictEqual(roundtripCheck.marksNodeCountInFile, 3, 'only non-empty marked messages in file');
        assert.strictEqual(roundtripCheck.ok, true);
        assert.strictEqual(roundtripCheck.reloadedTitle, '翻译歌词寓意（已加标记回写测试）');
        assert.strictEqual(roundtripCheck.convStarKept, true);
        assert.strictEqual(roundtripCheck.starKept, true);
        assert.strictEqual(roundtripCheck.doneKept, true);
        assert.strictEqual(roundtripCheck.delKept, true);
        assert.strictEqual(roundtripCheck.delOverrideKept, true);
        assert.strictEqual(roundtripCheck.delRowDimmed, true);

        // Multi-conversation selector prefix & stream copy button on real sample
        const multiConvCheck = await evalJs(client, `(async () => {
            const resp = await fetch('/chat-archive/tests/fixtures/chatgpt-native-multi.json');
            const multiTxt = await resp.text();
            const ok = window.ChatArchive.App.loadArchiveData(multiTxt, 'multi.json');
            document.getElementById('conv-mark-starred').click();
            document.getElementById('conv-mark-deleted').click();
            const sel = document.getElementById('conv-selector');
            const optText = sel.options[0].textContent;
            const selVisible = !sel.hidden;
            return { ok, selVisible, optText };
        })()`);
        console.log('Multi-conversation option prefix check:', multiConvCheck);
        assert.strictEqual(multiConvCheck.ok, true);
        assert.strictEqual(multiConvCheck.selVisible, true);
        assert.ok(multiConvCheck.optText.startsWith('★ [已删] '), 'option prefix got: ' + multiConvCheck.optText);

        // Stream view copy & mark buttons on real sample (light -> dark reset afterwards)
        await fetchAndLoad(client, 'chatgpt_翻译歌词寓意_2026-12-28 (1).json');
        await evalJs(client, `() => {
            localStorage.clear();
            document.querySelector('#view-mode-toggle [data-view-mode="stream"]').click();
            return true;
        }`);
        await sleep(200);
        const streamCheck = await evalJs(client, `() => ({
            items: document.querySelectorAll('.stream-item').length,
            copyBtns: document.querySelectorAll('.stream-item-head .btn-copy-node').length,
            markBtns: document.querySelectorAll('.stream-item-head button[data-mark]').length
        })`);
        assert.ok(streamCheck.items >= 3 && streamCheck.copyBtns === streamCheck.items && streamCheck.markBtns === streamCheck.items * 3, 'stream headers have copy + 3 mark buttons');
        await shot(client, 'marks-05-stream-headers-marks-copy.png');

        // Restore default dark + detail view + clean localStorage for remaining original checks
        await evalJs(client, `() => {
            localStorage.clear();
            if (document.documentElement.getAttribute('data-theme') !== 'dark') document.getElementById('btn-theme').click();
            document.querySelector('#view-mode-toggle [data-view-mode="detail"]').click();
            return true;
        }`);

        // Also verify Loominary native JSON export loads in viewer (chatgpt-native format)
        const loomNativeLoad = await fetchAndLoad(client, 'chatgpt_翻译歌词寓意_2026-12-28 loominary导出.json');
        assert.strictEqual(loomNativeLoad.ok, true);

        // ---- 5. Gemini real samples ----
        for (const [idx, fname] of [
            [5, 'gemini_01 研究生研究进展信息对齐_2026-12-28.json'],
            [6, 'gemini_01 研究生研究进展信息对齐_2026-12-28 (1).json']
        ]) {
            const gmLoad = await fetchAndLoad(client, fname);
            assert.strictEqual(gmLoad.ok, true);
            const gmInfo = await evalJs(client, `() => {
                const A = window.ChatArchive.Adapters;
                const app = window.ChatArchive.App;
                const conv = app._getState().currentConv();
                // pick a message with thinking or artifacts if any
                const base = window.ChatArchive.MarkdownBuilder.getCandidateMessageNodes(conv, { scope: 'current', branchSelection: app._getState().getConvUi(conv).branchSelection });
                const interesting = base.find(n => (n.processNodeIds || []).length > 0) || base[1] || base[0];
                if (interesting) app.jumpToNode(interesting.id);
                return {
                    title: document.getElementById('conv-title-input').value,
                    model: document.getElementById('conv-model').textContent,
                    iconSrc: document.getElementById('conv-platform-icon').getAttribute('src'),
                    leftRows: document.querySelectorAll('#msg-list .msg-row-compact').length,
                    procTabText: document.querySelector('.process-tab').textContent,
                    selectedModelText: document.querySelector('.detail-card') ? document.querySelector('.detail-card').textContent.slice(0, 90) : null
                };
            }`);
            console.log(`Gemini sample ${idx} info:`, gmInfo);
            assert.strictEqual(gmInfo.model, 'gemini-4-carbon');
            assert.strictEqual(gmInfo.iconSrc, 'icons/Gemini.svg');
            await shot(client, `rework-0${idx}-gemini-sample.png`);
        }

        // ---- 7. Floating ball Shadow DOM + free drag + click-only in real Chromium ----
        await client.send('Page.navigate', { url: 'http://127.0.0.1:8088/mock-host.html' });
        await sleep(800);
        const userscriptSrc = fs.readFileSync(path.resolve(__dirname, '..', 'userscript', 'chat-archive.user.js'), 'utf8');
        const ballInfo = await evalJs(client, `(() => {
            const s = document.createElement('script');
            s.textContent = ${JSON.stringify(userscriptSrc)};
            document.documentElement.appendChild(s);
            s.remove();
            const host = document.getElementById('chat-archive-controls');
            return {
                exists: !!host,
                hasShadow: !!(host && host.shadowRoot),
                zIndex: host ? getComputedStyle(host).zIndex : null,
                left: host ? host.style.left : null,
                top: host ? host.style.top : null,
                openInitially: host ? host.classList.contains('chat-archive-open') : null
            };
        })()`);
        console.log('Ball initial info:', ballInfo);
        assert.ok(ballInfo.hasShadow);
        assert.strictEqual(ballInfo.zIndex, '2147483647');

        // Real CDP Input.dispatchMouseEvent drag to (260, 220)
        const before = await evalJs(client, `() => { const h = document.getElementById('chat-archive-controls'); return { x: parseInt(h.style.left, 10), y: parseInt(h.style.top, 10) }; }`);
        const targetX = 280, targetY = 230;
        await client.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: before.x + 17, y: before.y + 17, button: 'left', clickCount: 1, pointerType: 'mouse' });
        for (let step = 1; step <= 6; step++) {
            const px = before.x + 17 + ((targetX + 17) - (before.x + 17)) * (step / 6);
            const py = before.y + 17 + ((targetY + 17) - (before.y + 17)) * (step / 6);
            await client.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: px, y: py, button: 'left', pointerType: 'mouse' });
            await sleep(25);
        }
        await client.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: targetX + 17, y: targetY + 17, button: 'left', clickCount: 1, pointerType: 'mouse' });
        await sleep(300);

        const afterDrag = await evalJs(client, `() => {
            const host = document.getElementById('chat-archive-controls');
            const saved = JSON.parse(localStorage.getItem('chatArchive.floatPos.v1'));
            return { saved, left: host.style.left, top: host.style.top, openRightAfterDragRelease: host.classList.contains('chat-archive-open') };
        }`);
        console.log('After real mouse drag:', afterDrag);
        assert.ok(afterDrag.saved && Math.abs(afterDrag.saved.x - targetX) <= 4 && Math.abs(afterDrag.saved.y - targetY) <= 4, 'drag persisted {x,y} near target');
        assert.strictEqual(afterDrag.openRightAfterDragRelease, false, 'panel stays closed after drag release');

        // Now real click toggles panel open
        await client.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: targetX + 17, y: targetY + 17, button: 'left', clickCount: 1, pointerType: 'mouse' });
        await client.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: targetX + 17, y: targetY + 17, button: 'left', clickCount: 1, pointerType: 'mouse' });
        await sleep(300);
        const afterClickOpen = await evalJs(client, `() => {
            const host = document.getElementById('chat-archive-controls');
            const panel = host.shadowRoot.getElementById('chat-archive-panel');
            const r = panel.getBoundingClientRect();
            return { open: host.classList.contains('chat-archive-open'), panelDisplay: getComputedStyle(panel).display, panelRect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) } };
        }`);
        console.log('After click open:', afterClickOpen);
        assert.strictEqual(afterClickOpen.open, true);
        assert.strictEqual(afterClickOpen.panelDisplay, 'block');
        await shot(client, 'rework-07-floating-ball-shadow-open.png');

        console.log('\nALL CDP REAL-BROWSER CHECKS PASSED');
        client.ws.close();
    } finally {
        proc.kill('SIGKILL');
        server.close();
        await sleep(500);
        try { fs.rmSync(PROFILE_DIR, { recursive: true, force: true }); } catch (_) {}
    }
}

main().catch((e) => { console.error(e); process.exit(1); });

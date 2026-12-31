'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const http = require('http');
const assert = require('assert');

const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PROFILE_DIR = path.join(__dirname, '.tmp-cdp-v4-profile');
const DL_DIR = path.join(__dirname, '.tmp-cdp-v4-downloads');
const SHOT_DIR = path.join(__dirname, 'screenshots');
const WORKSPACE_ROOT = path.resolve(__dirname, '..', '..');
const VIEWER_URL = 'http://localhost:8070/';
const CDP_PORT = 9356;

const JSZip = require('../viewer/vendor/jszip.min.js');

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
    const res = await client.send('Runtime.evaluate', { expression: finalExpr, awaitPromise: true, returnByValue: true, timeout: 60000 });
    if (res.exceptionDetails) throw new Error('Page eval exception: ' + JSON.stringify(res.exceptionDetails).slice(0, 800));
    return res.result ? res.result.value : undefined;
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

async function run() {
    fs.rmSync(PROFILE_DIR, { recursive: true, force: true });
    fs.rmSync(DL_DIR, { recursive: true, force: true });
    fs.mkdirSync(DL_DIR, { recursive: true });

    const chrome = spawn(CHROME, [
        '--headless=new', `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${PROFILE_DIR}`,
        '--no-first-run', '--no-proxy-server', '--disable-popup-blocking', '--window-size=1800,1100', 'about:blank'
    ], { stdio: 'ignore' });

    let pageClient = null, browserClient = null;
    try {
        const pageTarget = await waitFor(async () => {
            try {
                const list = await httpJson(`http://127.0.0.1:${CDP_PORT}/json/list`);
                return list.find((t) => t.type === 'page');
            } catch (_) { return null; }
        }, 15000, 200);
        const version = await httpJson(`http://127.0.0.1:${CDP_PORT}/json/version`);
        browserClient = await connectCdp(version.webSocketDebuggerUrl);
        pageClient = await connectCdp(pageTarget.webSocketDebuggerUrl);
        await pageClient.send('Page.enable');
        await pageClient.send('Runtime.enable');
        await browserClient.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: DL_DIR, eventsEnabled: true });
        await pageClient.send('Emulation.setDeviceMetricsOverride', { width: 1800, height: 1100, deviceScaleFactor: 1, mobile: false });
        await pageClient.send('Page.navigate', { url: VIEWER_URL });
        await waitFor(() => evalJs(pageClient, `() => Boolean(window.ChatArchive && window.ChatArchive.App && document.getElementById('btn-download-menu'))`), 10000);

        // ============ 1. Swarm sample: 1 user + 1 AI, 3 subagent cards in process panel, presets, compact JSON ============
        const swarmRaw = fs.readFileSync(path.join(WORKSPACE_ROOT, 'gemini_蜂群模式协同测试_2026-12-28.json'), 'utf8');
        const swarmLoad = await evalJs(pageClient, `(() => {
            const ok = window.ChatArchive.App.loadArchiveData(${JSON.stringify(swarmRaw)}, 'swarm.json');
            const rows = [...document.querySelectorAll('#msg-list .msg-selectable')];
            return { ok, rowCount: rows.length, listText: document.getElementById('msg-list').textContent, summaries: rows.map(r => r.textContent.slice(0, 60)) };
        })()`);
        console.log('Swarm loaded:', swarmLoad);
        assert.strictEqual(swarmLoad.ok, true);
        assert.strictEqual(swarmLoad.rowCount, 2, 'swarm left list has exactly 2 rows');
        assert.ok(!swarmLoad.listText.includes('媒体 / 附件消息'), 'no fake media/attachment user floor');

        // Click AI row and open process tab -> 3 subagent cards
        await evalJs(pageClient, `() => { document.querySelectorAll('#msg-list .msg-selectable')[1].click(); const d = document.querySelector('.detail-card > .stream-process'); if (d && !d.open) { d.open = true; d.dispatchEvent(new Event('toggle')); } return true; }`);
        const procUi = await evalJs(pageClient, `() => ({
            cards: document.querySelectorAll('.stream-process .subagent-card').length,
            doneBadges: document.querySelectorAll('.stream-process .subagent-status.done').length,
            traces: document.querySelectorAll('.stream-process .subagent-trace').length,
            traceRows: [...document.querySelectorAll('.stream-process .subagent-trace ul li')].length,
            text: document.querySelector('.stream-process').textContent.slice(0, 500)
        })`);
        console.log('Swarm process panel UI:', procUi);
        assert.strictEqual(procUi.cards, 3);
        assert.strictEqual(procUi.doneBadges, 3);
        assert.strictEqual(procUi.traces, 3);
        assert.ok(procUi.traceRows >= 9, 'search and browse actions listed inside traces');
        await shot(pageClient, 'v4-01-swarm-process-subagents.png');

        // Open export modal and verify 3 presets on real UI
        await evalJs(pageClient, `() => {
            window.ChatArchive.App.setExportOptions({ confirmDownloadName: false });
            window.ChatArchive.App.openExportModal();
            const det = document.getElementById('export-source-details');
            det.open = true;
            det.dispatchEvent(new Event('toggle'));
            return true;
        }`);
        const presetResults = {};
        for (const key of ['concise', 'reasoning', 'debug']) {
            const wantThinking = key !== 'concise';
            const wantTools = key === 'debug';
            presetResults[key] = await evalJs(pageClient, `(() => {
                const t = document.getElementById('opt-include-thinking');
                const tools = document.getElementById('opt-include-tools');
                t.checked = ${wantThinking}; tools.checked = ${wantTools};
                t.dispatchEvent(new Event('change', { bubbles: true }));
                tools.dispatchEvent(new Event('change', { bubbles: true }));
                return { stats: document.getElementById('export-source-summary').textContent, md: document.getElementById('export-preview-source').value };
            })()`);
        }
        assert.ok(presetResults.concise.stats.includes('已勾选 2 条'), 'concise summary 2 floors');
        assert.ok(presetResults.concise.md.includes('# 1. User') && presetResults.concise.md.includes('# 2. Gemini') && !presetResults.concise.md.includes('正在分别检索'), 'concise body clean');
        assert.ok(presetResults.reasoning.md.includes('fflate 库技术评估') && !presetResults.reasoning.md.includes('Browsing fflate GitHub README'), 'reasoning preset summary without full trace');
        assert.ok(presetResults.debug.md.includes('Browsing fflate GitHub README'), 'debug preset includes full trace');
        await shot(pageClient, 'v4-02-swarm-export-presets.png');

        // Compact JSON via 另存 .json real download
        await evalJs(pageClient, `() => { document.getElementById('btn-download-json').click(); return true; }`);
        const savedJsonPath = await waitFor(() => {
            const files = fs.readdirSync(DL_DIR).filter((f) => f.endsWith('.json') && !f.endsWith('.crdownload'));
            return files.length ? path.join(DL_DIR, files[0]) : null;
        }, 10000);
        const savedJsonBytes = fs.statSync(savedJsonPath).size;
        const savedJsonStr = fs.readFileSync(savedJsonPath, 'utf8');
        const rawUserscriptBytes = fs.statSync(path.join(WORKSPACE_ROOT, 'gemini_蜂群模式协同测试_2026-12-28.json')).size;
        const prettyWorkspaceBytes = fs.statSync(path.join(WORKSPACE_ROOT, '蜂群模式协同测试.json')).size;
        console.log('JSON sizes:', { savedJsonBytes, rawUserscriptBytes, prettyWorkspaceBytes });
        assert.strictEqual(savedJsonStr.includes('\n'), false, 'downloaded 另存 .json is single-line compact');
        assert.ok(JSON.parse(savedJsonStr).marks, 'marks preserved in compact saved JSON');
        assert.ok(savedJsonBytes < rawUserscriptBytes * 1.05, `saved size ${savedJsonBytes} within 5% of raw userscript ${rawUserscriptBytes}`);

        // ============ 2. Attachments: real sample metadata fallback + pure-attachment ZIP download roundtrip ============
        const attRealPath = path.join(WORKSPACE_ROOT, 'gemini_Canvas 格式测试_2026-12-28 (1).json');
        if (fs.existsSync(attRealPath)) {
            const attRealRes = await evalJs(pageClient, `(() => {
                window.ChatArchive.App.closeExportModal();
                window.ChatArchive.App.loadArchiveData(${JSON.stringify(fs.readFileSync(attRealPath, 'utf8'))}, 'canvas-att.json');
                const conv = window.ChatArchive.App._getState().currentConv();
                const uAtt = [...conv.nodesById.values()].find(n => n.role === 'user' && n.blocks.some(b => b.type === 'attachment'));
                window.ChatArchive.App.jumpToNode(uAtt.id);
                return { filename: uAtt.blocks.find(b => b.type === 'attachment').filename, remoteUrl: uAtt.blocks.find(b => b.type === 'attachment').remoteUrl, cardText: document.querySelector('.detail-body .attachment-card')?.textContent || '', hasRemoteLink: Boolean(document.querySelector('.detail-body .attachment-card a[href]')) };
            })()`);
            console.log('Real PDF attachment card UI:', attRealRes);
            assert.strictEqual(attRealRes.filename, 'ssrn-6662143 (2).pdf');
            assert.ok(attRealRes.remoteUrl.startsWith('https://contribution.usercontent.google.com/download'), 'remote fallback url merged from raw T[2]');
            assert.strictEqual(attRealRes.hasRemoteLink, true);
            assert.ok(attRealRes.cardText.includes('ssrn-6662143 (2).pdf'));
        }

        // Synthetic pure-attachment (same filename x2 embedded) + metadata-only turn -> floor count + ZIP
        const mkTurn = (rId, parentRId, ts, userText, attList, body) => {
            const attWrap = attList ? [[null, null, null, attList]] : null;
            const u0 = userText || attWrap ? [userText || '', null, null, null, attWrap] : [];
            return [['c_attv', rId], parentRId ? ['c_attv', parentRId, `rc_${parentRId}`] : null, [u0, 2, null, 1], [[`rc_${rId}`, [body]]], [ts, 0]];
        };
        const a = (name) => [null, 11, name, null, null, null, null, ['', 'https://example.test/dl', ''], 1, null, null, 'application/pdf'];
        const T1 = mkTurn('r_p1', null, 1798370000, '', [a('同 名.pdf')], '第一份已收到');
        const T2 = mkTurn('r_p2', 'r_p1', 1798370100, '', [a('同 名.pdf')], '第二份已收到');
        const T3 = mkTurn('r_m3', 'r_p2', 1798370200, '只剩文件名的一轮', [a('仅元数据.pdf')], '元数据已读');
        const attArchive = {
            archive_format: 'conversation-archive', metadata: { platform: 'gemini', conversation_id: 'c_att_v4', title: '纯附件验收' },
            raw_snapshot: { payload: [[T3, T2, T1], null] },
            assets: {
                e1: { filename: '同 名.pdf', mime_type: 'application/pdf', size: 7, encoding: 'base64', data: Buffer.from('BYTES-ONE').toString('base64'), status: 'embedded', message_refs: ['user:r_p1'] },
                e2: { filename: '同 名.pdf', mime_type: 'application/pdf', size: 7, encoding: 'base64', data: Buffer.from('BYTES-TWO').toString('base64'), status: 'embedded', message_refs: ['user:r_p2'] }
            }
        };
        const attView = await evalJs(pageClient, `(() => {
            window.ChatArchive.App.loadArchiveData(${JSON.stringify(attArchive)}, 'att-synth.json');
            window.ChatArchive.App.openExportModal();
            const tCb = document.getElementById('opt-include-thinking'), tlCb = document.getElementById('opt-include-tools');
            if (tCb.checked) { tCb.checked = false; tCb.dispatchEvent(new Event('change', { bubbles: true })); }
            if (tlCb.checked) { tlCb.checked = false; tlCb.dispatchEvent(new Event('change', { bubbles: true })); }
            document.getElementById('export-source-details').open = true; document.getElementById('export-source-details').dispatchEvent(new Event('toggle')); return { summary: document.getElementById('checked-summary').textContent, stats: document.getElementById('export-source-summary').textContent, preview: document.getElementById('export-preview-source').value, userRowCount: document.querySelectorAll('#msg-list .msg-selectable').length };
        })()`);
        console.log('Attachment floor counts & preview:', { summary: attView.summary, stats: attView.stats, userRowCount: attView.userRowCount });
        assert.strictEqual(attView.userRowCount, 6, '3 user + 3 AI floors rendered in left list');
        assert.ok(attView.preview.includes('仅元数据.pdf') && attView.preview.includes('仅文件名记录'), 'metadata-only filename preserved in Markdown');
        assert.ok(attView.preview.includes('](attachments/'), 'embedded attachments linked relatively');

        // Trigger ZIP download in real Chrome
        await evalJs(pageClient, `() => { document.getElementById('btn-download-zip').click(); return true; }`);
        const zipPath = await waitFor(() => {
            const files = fs.readdirSync(DL_DIR).filter((f) => f.endsWith('.zip') && !f.endsWith('.crdownload'));
            return files.length ? path.join(DL_DIR, files[0]) : null;
        }, 15000);
        const zipBuf = fs.readFileSync(zipPath);
        const zip = await JSZip.loadAsync(zipBuf);
        const zipMdName = Object.keys(zip.files).find((n) => n.endsWith('.md') && !zip.files[n].dir);
        const zipMd = await zip.file(zipMdName).async('string');
        const zipAtts = Object.keys(zip.files).filter((n) => n.startsWith('attachments/') && !zip.files[n].dir).sort();
        console.log('Downloaded ZIP contents:', { zipMdName, zipAtts });
        assert.strictEqual(zipAtts.length, 2, '2 embedded PDFs in zip attachments/');
        assert.ok(zipAtts[0] !== zipAtts[1] && zipAtts.every((p) => p.includes('同 名_') && p.endsWith('.pdf')));
        assert.ok(!zipAtts.some((p) => p.includes('仅元数据')), 'metadata-only file not faked in zip');
        for (const p of zipAtts) {
            const content = await zip.file(p).async('string');
            assert.ok(['BYTES-ONE', 'BYTES-TWO'].includes(content), 'embedded bytes roundtrip intact');
            assert.ok(zipMd.includes(`](${encodeURI(p).replace(/\(/g, '%28').replace(/\)/g, '%29')})`), 'md link matches zip path');
        }
        await evalJs(pageClient, `() => { document.querySelector('#export-modal .export-body').scrollTop = 0; return true; }`);
        await shot(pageClient, 'v4-03-attachment-export-modal.png');
        await evalJs(pageClient, `() => { window.ChatArchive.App.closeExportModal(); return true; }`);

        // ============ 3. Width symmetric handles & full-width on 8070 + system theme auto-adapt ============
        await evalJs(pageClient, `() => { localStorage.removeItem('chatArchive.theme'); localStorage.removeItem('chatArchive.readingWidth'); localStorage.removeItem('chatArchive.readingFullWidth'); return true; }`);
        await pageClient.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] });
        await pageClient.send('Page.reload');
        await waitFor(() => evalJs(pageClient, `() => Boolean(window.ChatArchive && window.ChatArchive.App && document.documentElement.getAttribute('data-theme'))`), 10000);
        await sleep(300);
        const themeLight = await evalJs(pageClient, `() => ({ theme: document.documentElement.getAttribute('data-theme'), ls: localStorage.getItem('chatArchive.theme') })`);
        assert.strictEqual(themeLight.theme, 'light');
        assert.strictEqual(themeLight.ls, null, 'auto system theme not prematurely written to localStorage');
        await pageClient.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] });
        await sleep(300);
        const themeDark = await evalJs(pageClient, `() => document.documentElement.getAttribute('data-theme')`);
        assert.strictEqual(themeDark, 'dark', 'system dark media change auto-updates viewer theme');
        await pageClient.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] });
        await sleep(200);
        await evalJs(pageClient, `() => { window.ChatArchive.App.loadArchiveData(${JSON.stringify(swarmRaw)}, 'swarm-light.json'); document.querySelectorAll('#msg-list .msg-selectable')[1].click(); const d = document.querySelector('.detail-card > .stream-process'); if (d && !d.open) { d.open = true; d.dispatchEvent(new Event('toggle')); } return true; }`);
        await shot(pageClient, 'v4-04-swarm-light-theme.png');

        // Measure default 960 centered & gaps on 8070
        const measureCard = '(() => { const card = document.querySelector(".detail-container"); const pane = document.getElementById("reading-pane"); const r = card.getBoundingClientRect(), p = pane.getBoundingClientRect(); return { w: Math.round(r.width), leftGap: Math.round(r.left - (p.left + pane.clientLeft)), rightGap: Math.round((p.left + pane.clientWidth) - r.right) }; })()';
        const m0 = await evalJs(pageClient, measureCard);
        assert.strictEqual(m0.w, 960, 'default reading width 960px on 8070');
        assert.ok(Math.abs(m0.leftGap - m0.rightGap) <= 1, 'centered symmetric left/right gaps');

        // Real mouse drag on right handle by +80px -> width grows by 160 symmetrically and persists
        const handlePos = await evalJs(pageClient, `() => { const r = document.querySelector('.reading-width-handle[data-handle-side="right"]').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + Math.min(200, r.height / 2) }; }`);
        await pageClient.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: handlePos.x, y: handlePos.y, button: 'left', clickCount: 1 });
        for (let step = 1; step <= 5; step++) {
            await pageClient.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: handlePos.x + step * 16, y: handlePos.y, button: 'left' });
            await sleep(20);
        }
        await pageClient.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: handlePos.x + 80, y: handlePos.y, button: 'left', clickCount: 1 });
        await sleep(200);
        const mAfterDrag = await evalJs(pageClient, measureCard);
        console.log('8070 drag width result:', { before: m0, after: mAfterDrag });
        assert.strictEqual(mAfterDrag.w, 1120, 'symmetric drag +80px pointer expands container by +160px');
        assert.ok(Math.abs(mAfterDrag.leftGap - mAfterDrag.rightGap) <= 1, 'still centered after symmetric drag');
        assert.strictEqual(await evalJs(pageClient, `() => localStorage.getItem('chatArchive.readingWidth')`), '1120');

        // Full-width click on real 8070
        await evalJs(pageClient, `() => { document.getElementById('btn-reading-width').click(); return true; }`);
        const fullState = await evalJs(pageClient, `() => ({ lsFull: localStorage.getItem('chatArchive.readingFullWidth'), varVal: document.querySelector('.right-col').style.getPropertyValue('--reading-max-width') })`);
        assert.strictEqual(fullState.lsFull, '1');
        assert.strictEqual(fullState.varVal, '100%');
        await evalJs(pageClient, `() => { document.getElementById('btn-reading-width').click(); return true; }`);
        const backState = await evalJs(pageClient, `() => localStorage.getItem('chatArchive.readingWidth')`);
        assert.strictEqual(backState, '1120', 'toggling full-width off restores custom dragged width');

        console.log('ALL CDP V4 ACCEPTANCE CHECKS PASSED');
    } finally {
        try { if (pageClient) pageClient.ws.close(); } catch (_) {}
        try { if (browserClient) browserClient.ws.close(); } catch (_) {}
        chrome.kill('SIGKILL');
        await sleep(500);
        try { fs.rmSync(PROFILE_DIR, { recursive: true, force: true }); } catch (_) {}
        try { fs.rmSync(DL_DIR, { recursive: true, force: true }); } catch (_) {}
    }
}

run().catch((e) => { console.error(e); process.exit(1); });

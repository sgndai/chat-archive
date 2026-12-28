'use strict';

// Read-only browser comparison & screenshot tool. Does not modify viewer/userscript code.
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const http = require('http');

const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PROFILE_DIR = path.join(__dirname, '.tmp-cdp-profile');
const SHOT_DIR = path.join(__dirname, 'screenshots');
fs.mkdirSync(SHOT_DIR, { recursive: true });
const PORT = 9333;
const WORKSPACE_ROOT = path.resolve(__dirname, '..', '..');
const FIXTURE_BASE_8072 = 'http://127.0.0.1:8072';
const VIEWER_URL = 'http://127.0.0.1:8071/chat-archive/viewer/';

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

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
    const trimmed = expression.trim();
    let finalExpr = trimmed;
    if (trimmed.startsWith('() =>') || trimmed.startsWith('()=>')) {
        const body = trimmed.endsWith('}()') ? trimmed.slice(0, -2) : trimmed;
        finalExpr = `(${body})()`;
    }
    const res = await client.send('Runtime.evaluate', {
        expression: finalExpr,
        awaitPromise: true,
        returnByValue: true,
        timeout: 30000
    });
    if (res.exceptionDetails) throw new Error('Page eval exception: ' + JSON.stringify(res.exceptionDetails).slice(0, 600));
    return res.result.value;
}

async function shot(client, name) {
    await sleep(350);
    const r = await client.send('Page.captureScreenshot', { format: 'png' });
    const file = path.join(SHOT_DIR, name);
    fs.writeFileSync(file, Buffer.from(r.data, 'base64'));
    console.log('saved screenshot:', file);
}

async function navigate(client, url) {
    await client.send('Page.navigate', { url });
    await sleep(2500);
}

async function main() {
    fs.rmSync(PROFILE_DIR, { recursive: true, force: true });
    const proc = spawn(CHROME, [
        '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
        '--window-size=1920,1200', `--remote-debugging-port=${PORT}`, `--user-data-dir=${PROFILE_DIR}`,
        '--no-sandbox', 'about:blank'
    ], { stdio: 'ignore' });

    try {
        let targets = null;
        for (let i = 0; i < 40; i++) {
            try { targets = await httpJson(`http://127.0.0.1:${PORT}/json/list`); if (targets && targets.length) break; } catch (_) {}
            await sleep(300);
        }
        if (!targets) throw new Error('Could not connect to headless Chrome CDP');
        const pageTarget = targets.find((t) => t.type === 'page') || targets[0];
        const client = await connectCdp(pageTarget.webSocketDebuggerUrl);
        await client.send('Page.enable');
        await client.send('Runtime.enable');
        await client.send('Emulation.setDeviceMetricsOverride', { width: 1920, height: 1200, deviceScaleFactor: 1, mobile: false });

        // 1. Loominary hosted app with Loominary ChatGPT export
        await navigate(client, 'https://laumss.github.io/react/');
        const loomFileUrl = `${FIXTURE_BASE_8072}/${encodeURIComponent('chatgpt_翻译歌词寓意_2026-12-28 loominary导出.json')}`;
        const loomImport = await evalJs(client, `(async () => {
            const resp = await fetch(${JSON.stringify(loomFileUrl)});
            const text = await resp.text();
            const file = new File([text], 'chatgpt_loominary.json', { type: 'application/json' });
            const origClick = HTMLInputElement.prototype.click;
            window.__capInput = null;
            HTMLInputElement.prototype.click = function() { if (this.type === 'file') { window.__capInput = this; return; } return origClick.apply(this, arguments); };
            const btn = Array.from(document.querySelectorAll('button')).find(b => b.textContent.includes('openJson'));
            btn.click();
            HTMLInputElement.prototype.click = origClick;
            const input = window.__capInput;
            if (!input) return { error: 'no input' };
            const dt = new DataTransfer(); dt.items.add(file); input.files = dt.files;
            input.dispatchEvent(new Event('change', { bubbles: true }));
            return { ok: true };
        })()`);
        await sleep(3000);
        console.log('loom import:', loomImport);

        const loomLayout = await evalJs(client, `() => {
            const text = document.body.innerText;
            const m = text.match(/Displayed messages[\\s\\n]+(\\d+)/) || text.match(/显示消息数[\\s\\n]+(\\d+)/);
            const colDivs = Array.from(document.querySelectorAll('div')).map(el => {
                const r = el.getBoundingClientRect();
                return { el, r };
            }).filter(({r}) => r.height > 700 && r.width >= 200 && r.width < 1800 && r.top < 100);
            const cols = [];
            const seenX = new Set();
            for (const {r, el} of colDivs) {
                const x = Math.round(r.x);
                if (seenX.has(x)) continue;
                seenX.add(x);
                cols.push({ x, w: Math.round(r.width), cls: String(el.className).slice(0, 50), head: (el.innerText || '').slice(0, 45).replace(/\\n/g, ' ') });
            }
            return { displayedMsgText: m ? m[0] : null, cols: cols.slice(0, 8) };
        }()`);
        console.log('Loominary layout:', JSON.stringify(loomLayout, null, 2));
        await shot(client, '01-loominary-hosted-top.png');

        // Click left message containing 曹雅雯的 or 网望茫 entity answer to inspect its render
        const loomEntity = await evalJs(client, `() => {
            // Find clickable message cards in left column (x < 700) whose text mentions 曹雅雯 or Just Falling
            const candidates = Array.from(document.querySelectorAll('div')).filter(el => {
                const r = el.getBoundingClientRect();
                return r.left < 680 && r.width > 200 && r.width < 680 && r.height > 40 && r.height < 320 && (el.innerText || '').includes('Just Falling');
            });
            // pick innermost clickable or deepest small container
            let clicked = false;
            if (candidates.length) {
                candidates.sort((a, b) => a.getBoundingClientRect().height - b.getBoundingClientRect().height);
                candidates[0].click();
                clicked = true;
            }
            // Also find main content text
            const mainDivs = Array.from(document.querySelectorAll('div')).filter(el => el.getBoundingClientRect().left > 680 && el.getBoundingClientRect().width > 700);
            let bestText = '';
            for (const d of mainDivs) {
                const t = d.innerText || '';
                if (t.includes('Just Falling in Love') && t.length < bestText.length || (t.includes('Just Falling in Love') && !bestText)) bestText = t;
            }
            return { clicked, bestTextSnippet: bestText.slice(0, 700) };
        }`);
        await sleep(800);
        console.log('Loominary entity message view:', JSON.stringify(loomEntity, null, 2));
        await shot(client, '02-loominary-hosted-entity-message.png');

        // 2. Our viewer with SAME Loominary native JSON (via same-origin fetch on 8071)
        await navigate(client, VIEWER_URL);
        const oursLoomRes = await evalJs(client, `(async () => {
            const resp = await fetch('http://127.0.0.1:8071/' + encodeURIComponent('chatgpt_翻译歌词寓意_2026-12-28 loominary导出.json'));
            const txt = await resp.text();
            const ok = window.ChatArchive.App.loadArchiveData(txt, 'loominary-export.json');
            await new Promise(r => setTimeout(r, 600));
            const conv = window.ChatArchive.App._getState().currentConv();
            const activeIds = window.ChatArchive.Adapters.getActivePathIds(conv, window.ChatArchive.App._getState().getConvUi(conv).branchSelection);
            const card = Array.from(document.querySelectorAll('.msg-card')).find(c => c.textContent.includes('Just Falling in Love'));
            const cardText = card ? card.textContent.slice(0, 500) : null;
            return {
                ok,
                activeVisibleIdsCount: activeIds.length,
                renderedCards: document.querySelectorAll('.msg-card').length,
                renderedProcessGroups: document.querySelectorAll('.process-group').length,
                title: document.getElementById('conv-title').textContent,
                cardTextAroundEntity: cardText ? cardText.slice(Math.max(0, cardText.indexOf('曹雅雯')), Math.max(0, cardText.indexOf('曹雅雯')) + 160) : null
            };
        })()`);
        console.log('Ours (Loominary JSON):', JSON.stringify(oursLoomRes, null, 2));
        await shot(client, '03-ours-with-loominary-json-top.png');
        await evalJs(client, `() => {
            const card = Array.from(document.querySelectorAll('.msg-card')).find(c => c.textContent.includes('Just Falling in Love'));
            if (card) { document.getElementById('timeline').scrollTop = card.offsetTop - 20; }
            return !!card;
        }()`);
        await shot(client, '04-ours-with-loominary-json-entity.png');

        // 3. Our viewer with Gemini Japanese export
        await navigate(client, VIEWER_URL);
        const gmRes = await evalJs(client, `(async () => {
            const resp = await fetch('http://127.0.0.1:8071/' + encodeURIComponent('gemini_01 研究生研究进展信息对齐_2026-12-28 (1).json'));
            const txt = await resp.text();
            window.ChatArchive.App.loadArchiveData(txt, 'gemini-jp.json');
            await new Promise(r => setTimeout(r, 500));
            return { title: document.getElementById('conv-title').textContent, cards: document.querySelectorAll('.msg-card').length };
        })()`);
        console.log('Ours Gemini:', gmRes);
        await shot(client, '05-ours-gemini-japanese.png');

        client.ws.close();
    } finally {
        proc.kill('SIGKILL');
        await sleep(500);
        try { fs.rmSync(PROFILE_DIR, { recursive: true, force: true }); } catch (_) {}
    }
}

main().catch((e) => { console.error(e); process.exit(1); });

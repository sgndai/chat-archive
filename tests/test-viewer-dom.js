'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

let JSDOM;
try {
    ({ JSDOM } = require(path.resolve(__dirname, '..', '..', 'loominary', 'node_modules', 'jsdom')));
} catch (e) {
    console.log('jsdom not found, skipping DOM test:', e.message);
    process.exit(0);
}

const VIEWER_DIR = path.resolve(__dirname, '..', 'viewer');
const html = fs.readFileSync(path.join(VIEWER_DIR, 'index.html'), 'utf8')
    .replace(/<script[^>]*src="[^"]+"[^>]*><\/script>/g, '');

const scripts = [
    'vendor/marked.min.js',
    'vendor/purify.min.js',
    'vendor/katex/katex.min.js',
    'vendor/prism/prism.min.js',
    'vendor/jszip.min.js',
    'content-normalizer.js',
    'adapters.js',
    'markdown-builder.js',
    'library-store.js',
    'app.js'
].map((rel) => fs.readFileSync(path.join(VIEWER_DIR, rel), 'utf8'));

function createViewerDom(url, seedStorage = null) {
    const dom = new JSDOM(html, {
        url,
        runScripts: 'outside-only',
        pretendToBeVisual: true,
        beforeParse(window) {
            if (seedStorage) for (const [k, v] of Object.entries(seedStorage)) window.localStorage.setItem(k, v);
            window.indexedDB = createMockIndexedDB();
            let blobSeq = 0;
            window.URL.createObjectURL = () => `blob:mock-${++blobSeq}`;
            window.URL.revokeObjectURL = () => {};
            window.HTMLElement.prototype.scrollIntoView = function () {};
            if (!window.matchMedia) window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
            window.__clipboardWrites = [];
            try {
                Object.defineProperty(window.navigator, 'clipboard', {
                    configurable: true,
                    value: { writeText: async (t) => { window.__clipboardWrites.push(t); } }
                });
            } catch (_) {}
        }
    });
    for (const code of scripts) dom.window.eval(code);
    dom.window.ChatArchive.App.init();
    return dom;
}

let passed = 0, failed = 0;
async function test(name, fn) {
    try { await fn(); passed++; console.log(`  ✓ ${name}`); }
    catch (err) { failed++; console.error(`  ✗ ${name}\n    ${err.stack || err}`); }
}

const { createMockIndexedDB } = require('./helpers/mock-indexeddb.js');
const JSZipNode = require(path.join(VIEWER_DIR, 'vendor/jszip.min.js'));
const loadFixture = (name) => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8'));
const openExportSource = (win, doc) => {
    const det = doc.getElementById('export-source-details');
    det.open = true;
    det.dispatchEvent(new win.Event('toggle'));
};

async function run() {
    console.log('\n[Viewer 2-column UI / XSS / interaction tests]');
    const dom = createViewerDom('http://localhost:8070/');
    const win = dom.window;
    const doc = win.document;

    await test('默认紧凑左栏、过渡消息可见可勾选、无工具行混入左栏', () => {
        const app = win.ChatArchive.App;
        assert.strictEqual(win.localStorage.getItem('chatArchive.listDensity'), null);
        assert.strictEqual(app.loadArchiveData(loadFixture('chatgpt-archive-sample.json'), 'cg.json'), true);

        const compactRows = doc.querySelectorAll('#msg-list .msg-row-compact');
        assert.ok(compactRows.length >= 4, 'compact rows rendered');
        assert.ok(compactRows[0].querySelector('.row-check'), 'each row has export checkbox');
        assert.ok(compactRows[0].querySelector('.role-pill'), 'role pill rendered');
        assert.ok(compactRows[0].querySelector('.row-summary'), 'single-line summary rendered');

        const texts = Array.from(compactRows).map((r) => r.textContent);
        assert.ok(texts.some((t) => t.includes('过渡') && t.includes('正在整理公式')), '过渡 commentary row visible in left list');
        assert.ok(!texts.some((t) => t.includes('tool_result') && t.length < 15), 'no summary-less tool result rows');

        // Commentary default unchecked in omit mode; checking it updates export preview
        const transRow = Array.from(compactRows).find((r) => r.textContent.includes('正在整理公式'));
        const cb = transRow.querySelector('input.row-check');
        assert.strictEqual(cb.checked, false, 'commentary default unchecked under omit');
        cb.checked = true;
        cb.dispatchEvent(new win.Event('change', { bubbles: true }));
        assert.strictEqual(cb.checked, true);

        doc.getElementById('btn-open-export').click();
        assert.strictEqual(doc.getElementById('export-modal').hidden, false);
        assert.strictEqual(doc.getElementById('export-preview-source').value, '', 'textarea not populated while <details> collapsed');
        openExportSource(win, doc);
        assert.ok(doc.getElementById('export-preview-source').value.includes('正在整理公式'), 'manually checked commentary in live preview');
        assert.match(doc.getElementById('export-source-summary').textContent, /^展开预览将导出的 Markdown 文本（当前左侧已勾选 \d+ 条消息 · 共 [\d,]+ 字）$/);
        assert.strictEqual(doc.querySelectorAll('.export-settings textarea').length, 0, 'no nested textarea in settings panel');
        doc.getElementById('btn-close-export').click();
        assert.strictEqual(doc.getElementById('export-modal').hidden, true);
    });

    await test('紧凑/宽松切换与 localStorage 持久化、宽松时间格式与行宽拖拽样式', () => {
        const app = win.ChatArchive.App;
        app.loadArchiveData(loadFixture('chatgpt-archive-sample.json'), 'cg.json');
        const comfortableBtn = doc.querySelector('#density-toggle [data-density="comfortable"]');
        comfortableBtn.click();
        assert.strictEqual(win.localStorage.getItem('chatArchive.listDensity'), 'comfortable');
        const cards = doc.querySelectorAll('#msg-list .msg-card-comfortable');
        assert.ok(cards.length > 0, 'comfortable cards rendered');
        assert.strictEqual(doc.querySelectorAll('#msg-list .msg-row-compact').length, 0, 'compact rows replaced');
        const timeText = cards[0].querySelector('.comf-time').textContent;
        assert.match(timeText, /^#\d+ · \d{2}-\d{2} \d{2}:\d{2}$/, 'human short time format, got: ' + timeText);

        doc.querySelector('#density-toggle [data-density="compact"]').click();
        assert.strictEqual(win.localStorage.getItem('chatArchive.listDensity'), 'compact');
        assert.ok(doc.getElementById('conv-model').textContent.length > 0);
    });

    await test('右侧单条详情、思考与工具顶部折叠面板、清洗/原文切换与安全 Markdown/LaTeX 渲染', () => {
        win.__xssTriggered = 0;
        const app = win.ChatArchive.App;
        app.loadArchiveData(loadFixture('chatgpt-archive-sample.json'), 'cg.json');
        app.jumpToNode('a1_main');

        const detail = doc.querySelector('.detail-card');
        assert.ok(detail, 'detail card rendered');
        assert.strictEqual(doc.querySelectorAll('#msg-list .selected').length, 1);

        // Math, table, links, PUA stripped, no XSS
        const md = doc.querySelector('.detail-body .md-content');
        assert.ok(md.querySelectorAll('table').length >= 1, 'markdown table rendered');
        assert.ok(md.querySelectorAll('.math-inline, .math-display').length >= 2, 'math spans restored');
        for (const m of md.querySelectorAll('.math-inline, .math-display')) {
            assert.strictEqual(m.querySelector('em, i'), null, 'no italic inside formula');
        }
        assert.ok(!md.textContent.includes('\uE200') && !md.textContent.includes('<Cite'), 'no raw citation tags in cleaned view');
        for (const a of md.querySelectorAll('a[href]')) {
            const href = a.getAttribute('href');
            if (href && !href.startsWith('#')) assert.ok(/^(https?:|mailto:)/i.test(href), 'safe href: ' + href);
        }
        assert.strictEqual(doc.querySelectorAll('.detail-body script, .detail-body img[onerror]').length, 0);

        // Process details placed at TOP of card, above .detail-body, default collapsed
        assert.strictEqual(doc.querySelector('.process-tab'), null, 'old mutually-exclusive process tab removed');
        const procDetails = doc.querySelector('.detail-card > .stream-process');
        assert.ok(procDetails, 'process <details> placed directly above detail body');
        assert.strictEqual(procDetails.open, false, 'process details collapsed by default');
        assert.ok(procDetails.compareDocumentPosition(doc.querySelector('.detail-body')) & win.Node.DOCUMENT_POSITION_FOLLOWING, 'process details before body');
        assert.match(procDetails.textContent, /思考与工具（\d+ 步）/);
        procDetails.open = true;
        procDetails.dispatchEvent(new win.Event('toggle'));
        const steps = doc.querySelectorAll('.detail-card .stream-process .step-item');
        assert.ok(steps.length >= 5, `expected >=5 process steps, got ${steps.length}`);

        // Raw source toggle shows raw PUA uncleaned without leaving the message
        const rawSrcBtn = Array.from(doc.querySelectorAll('.source-switch .seg-btn')).find((b) => b.textContent === '原文');
        assert.ok(rawSrcBtn, '原文 source button exists');
        rawSrcBtn.click();
        const rawPre = doc.querySelector('.raw-view-text');
        assert.ok(rawPre && rawPre.textContent.includes('\uE200'), 'raw uncleaned text displays original markers');
        assert.strictEqual(win.__xssTriggered, 0);
    });

    await test('详情中 Evil 公式 payload 以纯文本呈现不执行，XSS 完全阻断', () => {
        win.__xssTriggered = 0;
        const evilConv = {
            conversation_id: 'evil_math', title: 'evil', default_model_slug: 'gpt-x', current_node: 'u1',
            mapping: {
                u1: { id: 'u1', parent: null, children: [], message: { id: 'm1', author: { role: 'user' }, content: { content_type: 'text', parts: [
                    '行内 $x_{i} = <img src=x onerror="window.__xssTriggered=88">$ 与代码 `a_b_c` 以及 `$inside_code$`'
                ] } } }
            }
        };
        win.ChatArchive.App.loadArchiveData(evilConv, 'evil.json');
        assert.strictEqual(win.__xssTriggered, 0);
        const span = doc.querySelector('.detail-body .math-inline');
        assert.ok(span, 'math span restored');
        assert.strictEqual(span.querySelector('img, script, iframe, object'), null, 'no executable/injected elements inside math');
        assert.ok(!doc.querySelector('.detail-body .math-inline img'), 'raw img payload not parsed as DOM element');
        assert.ok(Array.from(doc.querySelectorAll('.detail-body code')).some((c) => c.textContent.includes('$inside_code$')));
    });

    await test('分支 < 1 / N > 切换、当前/全部分支范围、键盘上下键与连续阅读流', () => {
        const app = win.ChatArchive.App;
        app.loadArchiveData(loadFixture('chatgpt-archive-sample.json'), 'cg.json');
        assert.ok(!Array.from(doc.querySelectorAll('#msg-list .msg-row-compact')).some((r) => r.dataset.nodeId === 'u1_alt_root'), 'inactive branch hidden in current scope');

        // Switch scope to all branches -> u1_alt_root appears flat without indentation classes
        doc.querySelector('#branch-scope-toggle [data-scope="all"]').click();
        const allRows = Array.from(doc.querySelectorAll('#msg-list .msg-row-compact'));
        assert.ok(allRows.some((r) => r.dataset.nodeId === 'u1_alt_root'), 'all-branches scope shows inactive root');
        assert.ok(allRows.every((r) => r.className === 'msg-row-compact msg-selectable' || r.className === 'msg-row-compact msg-selectable selected'), 'rows not tree-indented');
        doc.querySelector('#branch-scope-toggle [data-scope="current"]').click();

        // Branch switcher < k / N > present on fork row
        const forkRow = Array.from(doc.querySelectorAll('#msg-list .msg-row-compact')).find((r) => r.querySelector('.row-branch'));
        assert.ok(forkRow, 'branch switcher rendered on forked message only');
        forkRow.querySelectorAll('.row-branch button')[1].click();
        const newActive = app._getState().state.selectedNodeId;
        assert.ok(newActive, 'branch switch selects valid node');

        // Keyboard ArrowDown changes selected node
        const before = newActive;
        doc.body.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
        assert.notStrictEqual(app._getState().state.selectedNodeId, before, 'ArrowDown moves selection');

        // Stream view renders current branch continuous items
        doc.querySelector('#view-mode-toggle [data-view-mode="stream"]').click();
        assert.ok(doc.querySelectorAll('#reading-pane .stream-item').length >= 3, 'stream items rendered');
        doc.querySelector('#view-mode-toggle [data-view-mode="detail"]').click();
        assert.ok(doc.querySelector('.detail-card'), 'detail restored');
    });

    await test('导出设置弹窗：全平铺零预设零折叠零推荐评语、新大白话文案与示例、设置项实时更新源码预览', () => {
        const app = win.ChatArchive.App;
        app.loadArchiveData(loadFixture('chatgpt-archive-sample.json'), 'cg.json');
        app.openExportModal();
        const modal = doc.getElementById('export-modal');
        assert.strictEqual(modal.hidden, false);
        assert.strictEqual(doc.getElementById('export-dialog-title').textContent.trim(), 'Markdown 导出设置');
        assert.strictEqual(doc.getElementById('btn-open-export').textContent.trim(), 'Markdown 设置');
        assert.ok(doc.getElementById('export-dialog-title').querySelector('svg') && doc.getElementById('btn-open-export').querySelector('svg'), 'export settings buttons use inline SVG icons');
        assert.strictEqual(doc.querySelector('.export-rule-note').textContent.trim(), '以下选项仅决定「复制 / 下载 Markdown（含 ZIP 内 Markdown）」时写入哪些内容，不影响主页面阅读展示与 JSON 完整备份');
        assert.strictEqual(doc.querySelector('.export-advanced-details'), null, 'no collapsed export-advanced-details');
        assert.strictEqual(doc.getElementById('md-preset-group'), null, 'md-preset-group removed');
        assert.strictEqual(doc.querySelectorAll('[data-md-preset]').length, 0, 'no data-md-preset buttons in DOM');
        const settingsText = doc.querySelector('.export-settings').textContent;
        for (const banned of ['（推荐）', '（默认）', '（一般无需改动）']) assert.ok(!settingsText.includes(banned), `no banned label: ${banned}`);
        assert.strictEqual(doc.querySelectorAll('input[name="opt-dil"]').length, 2, 'DIL radios present flat');
        assert.strictEqual(doc.querySelector('input[name="opt-dil"]').closest('details'), null, 'DIL radios not inside any details');
        const twoCols = doc.querySelectorAll('.export-settings > .export-two-col');
        assert.strictEqual(twoCols.length, 2, 'two two-column rows');
        assert.ok(twoCols[0].querySelector('input[name="opt-citation"]') && twoCols[0].querySelector('input[name="opt-commentary"]'), 'row 1: citation links left + commentary right');
        assert.ok(twoCols[1].querySelector('input[name="opt-dil"]') && twoCols[1].querySelector('#artifact-naming-rule') && twoCols[1].querySelector('#opt-confirm-download-name'), 'row 2: DIL left + naming right');
        assert.ok(twoCols[0].querySelectorAll('.sub-group')[0].querySelector('h4').textContent.includes('网页参考来源链接'), 'citation column on left');
        assert.ok(twoCols[0].querySelectorAll('.sub-group')[1].querySelector('h4').textContent.includes('ChatGPT 检索前过渡短句'), 'commentary column on right');
        assert.ok(doc.getElementById('opt-include-thinking').parentElement.textContent.includes('附带 AI 思考过程') && doc.getElementById('opt-include-thinking').parentElement.textContent.includes('<details><summary>思考与子任务过程</summary>…</details>'), 'thinking checkbox label and literal example');
        assert.ok(doc.getElementById('opt-include-tools').parentElement.textContent.includes('附带网页搜索词、代码执行与工具返回全文'));
        assert.ok(doc.getElementById('opt-confirm-download-name').parentElement.textContent.includes('下载文件前先弹窗输入文件名'));
        assert.ok(doc.querySelector('#artifact-naming-rule option[value="original"]').textContent.includes('使用卡片原始文件名（例：index.html）'));
        assert.strictEqual(doc.querySelector('input[name="opt-citation"][value="links"]').checked, true, 'citation links radio default checked');
        assert.strictEqual(doc.getElementById('opt-confirm-download-name').checked, false, 'confirmDownloadName default unchecked');
        doc.getElementById('export-source-details').open = false;
        app.openExportModal();
        assert.strictEqual(doc.getElementById('export-source-details').open, false, 'source details stays collapsed until user expands');
        openExportSource(win, doc);
        const preview = doc.getElementById('export-preview-source');
        assert.ok(preview.value.includes('# 1. User'));
        const cssText = fs.readFileSync(path.join(VIEWER_DIR, 'style.css'), 'utf8');
        assert.ok(/\.export-settings\s*\{[^}]*overflow-x:\s*hidden/s.test(cssText), 'export-settings has overflow-x:hidden in stylesheet');

        const thinkingCb = doc.getElementById('opt-include-thinking');
        thinkingCb.checked = true;
        thinkingCb.dispatchEvent(new win.Event('change', { bubbles: true }));
        assert.ok(preview.value.includes('思考摘要'), 'toggling includeThinking updates preview live');

        const linkRadio = doc.querySelector('input[name="opt-citation"][value="links"]');
        linkRadio.checked = true;
        linkRadio.dispatchEvent(new win.Event('change', { bubbles: true }));
        assert.ok(preview.value.includes('https://en.wikipedia.org/wiki/Fibonacci_sequence'), 'citation links toggle updates preview');

        const commentaryRadio = doc.querySelector('input[name="opt-commentary"][value="separate"]');
        commentaryRadio.checked = true;
        commentaryRadio.dispatchEvent(new win.Event('change', { bubbles: true }));
        assert.ok(/^# \d+\. 过渡$/m.test(preview.value), 'separate commentary mode reflected in preview');
        app.closeExportModal();
    });

    await test('postMessage 双向握手、LOAD_DATA 兼容与 Gemini 样本加载', () => {
        const replies = [];
        const fakeSource = { postMessage(msg, origin) { replies.push({ msg, origin }); } };
        win.dispatchEvent(new win.MessageEvent('message', {
            data: { type: 'LOOMINARY_HANDSHAKE', nonce: 'n0nce' },
            origin: 'http://localhost:8070',
            source: fakeSource
        }));
        assert.strictEqual(replies.length, 1);
        assert.strictEqual(replies[0].msg.type, 'LOOMINARY_READY');
        assert.strictEqual(replies[0].msg.nonce, 'n0nce');
        assert.strictEqual(replies[0].origin, 'http://localhost:8070');

        const gm = loadFixture('gemini-archive-sample.json');
        win.dispatchEvent(new win.MessageEvent('message', {
            data: { type: 'LOOMINARY_LOAD_DATA', data: { content: gm, filename: 'gm.json', theme: 'light' } },
            origin: 'https://gemini.google.com',
            source: fakeSource
        }));
        assert.strictEqual(doc.getElementById('conv-title-input').value, gm.metadata.title);
        assert.strictEqual(doc.documentElement.getAttribute('data-theme'), 'light');
        assert.strictEqual(doc.getElementById('conv-platform-icon').getAttribute('src'), 'icons/Gemini.svg');

        const cg = loadFixture('chatgpt-archive-sample.json');
        win.dispatchEvent(new win.MessageEvent('message', {
            data: { type: 'LOOMINARY_LOAD_DATA', data: { content: JSON.stringify(cg), filename: 'cg.json' } },
            origin: 'https://chatgpt.com',
            source: fakeSource
        }));
        assert.strictEqual(doc.getElementById('conv-title-input').value, cg.metadata.title);
        dom.window.close();
    });

    await test('file:// 协议直接初始化与导入无模块报错', () => {
        const fileDom = createViewerDom('file:///D:/Jetbra/Export%20AI%20Talk/chat-archive/viewer/index.html');
        const ok = fileDom.window.ChatArchive.App.loadArchiveData(loadFixture('chatgpt-archive-sample.json'), 'cg.json');
        assert.strictEqual(ok, true);
        assert.ok(fileDom.window.document.querySelectorAll('.msg-row-compact').length > 0);
        fileDom.window.close();
    });

    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitForCond = async (fn, timeoutMs = 3000) => { const t0 = Date.now(); while (Date.now() - t0 < timeoutMs) { if (fn()) return true; await sleep(25); } return false; };
    const dom2 = createViewerDom('http://localhost:8070/');
    const win2 = dom2.window;
    const doc2 = win2.document;

    await test('布局调整：顶栏左组数据源/中组阅读布局分区、移除 reading-toolbar、信息卡合并元数据与搜索跳转行', () => {
        const toggle = doc2.getElementById('view-mode-toggle');
        assert.ok(toggle.closest('.topbar-actions'), 'view toggle inside .topbar-actions');
        assert.ok(doc2.getElementById('btn-open-files').compareDocumentPosition(toggle) & win2.Node.DOCUMENT_POSITION_FOLLOWING, '导入 .json in left nav group before view toggle');
        assert.ok(toggle.compareDocumentPosition(doc2.getElementById('btn-copy-md')) & win2.Node.DOCUMENT_POSITION_FOLLOWING, 'view toggle before export group');
        assert.strictEqual(doc2.querySelector('.reading-toolbar'), null, 'reading-toolbar removed');
        assert.ok(doc2.getElementById('info-card-body').querySelector('.info-meta-row').contains(doc2.getElementById('checked-summary')));
        assert.ok(doc2.getElementById('info-card-body').querySelector('.info-search-row').contains(doc2.getElementById('btn-jump-last')));
        assert.ok(doc2.getElementById('mark-filter-toggle'), 'mark filter row exists');
        assert.strictEqual(doc2.getElementById('btn-select-starred'), null, '仅选星标 quick grid removed');
        assert.ok(doc2.querySelector('#info-card-body .left-compact-links #btn-select-all-visible') && doc2.querySelector('#info-card-body .left-compact-links #btn-reset-overrides'), 'compact links live inside collapsible info-card body');
        assert.strictEqual(doc2.querySelector('.left-batch-bar'), null, 'external left-batch-bar removed');
    });

    await test('左上信息卡收起/展开切换、持久化且收起时标题与会话标记按钮保留', () => {
        const app = win2.ChatArchive.App;
        app.loadArchiveData(loadFixture('chatgpt-archive-sample.json'), 'cg.json');
        const card = doc2.getElementById('info-card');
        const body = doc2.getElementById('info-card-body');
        const btn = doc2.getElementById('btn-toggle-info');
        assert.strictEqual(card.classList.contains('collapsed'), false);
        assert.strictEqual(body.hidden, false);

        btn.click();
        assert.strictEqual(card.classList.contains('collapsed'), true);
        assert.strictEqual(body.hidden, true);
        assert.strictEqual(win2.localStorage.getItem('chatArchive.infoCollapsed'), '1');
        assert.strictEqual(body.contains(doc2.getElementById('conv-mark-starred')), false, 'conv marks outside collapsible body');
        assert.ok(doc2.querySelector('.info-title-row').contains(doc2.getElementById('conv-mark-starred')), 'conv marks in title row');

        btn.click();
        assert.strictEqual(card.classList.contains('collapsed'), false);
        assert.strictEqual(body.hidden, false);
        assert.strictEqual(win2.localStorage.getItem('chatArchive.infoCollapsed'), '0');
    });

    await test('消息标记：详情按钮、快捷键守卫、Deleted 勾选联动与紧凑行视觉态', () => {
        const app = win2.ChatArchive.App;
        app.loadArchiveData(loadFixture('chatgpt-archive-sample.json'), 'cg.json');
        const conv = app._getState().currentConv();
        const ui = app._getState().getConvUi(conv);
        app.jumpToNode('a1_main');

        // Detail header star button
        doc2.querySelector('.detail-header [data-mark="starred"]').click();
        assert.strictEqual(conv.marks.messages.a1_main.starred, true);
        const compactA1 = () => doc2.querySelector('#msg-list .msg-row-compact[data-node-id="a1_main"]');
        assert.ok(compactA1().querySelector('.mark-badge-star'), 'amber star badge in compact row');
        assert.strictEqual(compactA1().querySelector('button[data-mark]'), null, 'no toggle buttons in compact row');
        const savedLs = JSON.parse(win2.localStorage.getItem(win2.ChatArchive.Adapters.getMarksStorageKey(conv)));
        assert.strictEqual(savedLs.messages.a1_main.starred, true, 'marks persisted to localStorage immediately');

        // Keyboard 'c' toggles completed; guarded modifiers do not trigger
        const key = (k, extra = {}, target = doc2.body) => target.dispatchEvent(new win2.KeyboardEvent('keydown', Object.assign({ key: k, bubbles: true, cancelable: true }, extra)));
        key('c');
        assert.strictEqual(conv.marks.messages.a1_main.completed, true);
        assert.ok(compactA1().querySelector('.mark-badge-done'));
        key('s', { ctrlKey: true });
        key('s', { shiftKey: true });
        assert.strictEqual(conv.marks.messages.a1_main.starred, true, 'Ctrl+S / Shift+S do not toggle star');
        key('s', {}, doc2.getElementById('conv-title-input'));
        assert.strictEqual(conv.marks.messages.a1_main.starred, true, 's inside input ignored');

        // Modal open blocks s
        app.openExportModal();
        key('s');
        assert.strictEqual(conv.marks.messages.a1_main.starred, true, 'shortcut ignored while modal open');
        app.closeExportModal();

        // 'd' marks deleted and unchecks export
        key('d');
        assert.strictEqual(conv.marks.messages.a1_main.deleted, true);
        assert.strictEqual(ui.manualOverrides.a1_main, false, 'deleted sets manualOverrides false');
        assert.strictEqual(compactA1().classList.contains('is-deleted'), true);
        assert.strictEqual(compactA1().querySelector('input.row-check').checked, false);

        // Regular uncheck of another message does NOT mark deleted
        const otherRow = Array.from(doc2.querySelectorAll('#msg-list .msg-row-compact')).find((r) => r.dataset.nodeId !== 'a1_main');
        const otherId = otherRow.dataset.nodeId;
        const otherCb = otherRow.querySelector('input.row-check');
        otherCb.checked = false;
        otherCb.dispatchEvent(new win2.Event('change', { bubbles: true }));
        assert.notStrictEqual(getComputedMarks(conv, otherId).deleted, true, 'uncheck alone never sets deleted');

        // Uncheck deleted (press 'd') removes forced override and restores default check
        key('d');
        assert.strictEqual(conv.marks.messages.a1_main.deleted, false);
        assert.strictEqual(Object.prototype.hasOwnProperty.call(ui.manualOverrides, 'a1_main'), false, 'override removed on undelete');
        assert.strictEqual(compactA1().querySelector('input.row-check').checked, true);

        // Mark deleted again, then manually re-check left checkbox -> does NOT clear deleted mark
        key('d');
        assert.strictEqual(conv.marks.messages.a1_main.deleted, true);
        const cb = compactA1().querySelector('input.row-check');
        cb.checked = true;
        cb.dispatchEvent(new win2.Event('change', { bubbles: true }));
        assert.strictEqual(conv.marks.messages.a1_main.deleted, true, 'manual re-check preserves deleted mark');
        assert.strictEqual(conv.marks.messages.a1_main.deleted, true);
        assert.strictEqual(compactA1().classList.contains('is-deleted'), true, 'row keeps deleted visual state');
        assert.ok(compactA1().querySelector('.mark-badge-del'), 'compact row shows mini deleted badge');
        assert.strictEqual(compactA1().querySelector('input.row-check').checked, true);

        function getComputedMarks(c, id) {
            const m = (c.marks.messages || {})[id];
            return { starred: Boolean(m && m.starred), completed: Boolean(m && m.completed), deleted: Boolean(m && m.deleted) };
        }

        // Filter row: starred / completed / undeleted / all
        app.toggleMessageMark('u1', 'starred', true);
        doc2.querySelector('#mark-filter-toggle [data-mark-filter="starred"]').click();
        const starredRowIds = Array.from(doc2.querySelectorAll('#msg-list .msg-selectable')).map((r) => r.dataset.nodeId);
        assert.ok(starredRowIds.includes('u1') && starredRowIds.includes('a1_main'));
        assert.ok(starredRowIds.every((id) => conv.marks.messages[id] && conv.marks.messages[id].starred));
        app.toggleMessageMark('u2', 'deleted', true);
        doc2.querySelector('#mark-filter-toggle [data-mark-filter="undeleted"]').click();
        const undelIds = Array.from(doc2.querySelectorAll('#msg-list .msg-selectable')).map((r) => r.dataset.nodeId);
        assert.ok(!undelIds.includes('u2') && undelIds.length > 0);
        doc2.querySelector('#mark-filter-toggle [data-mark-filter="all"]').click();
        assert.ok(doc2.querySelectorAll('#msg-list .msg-selectable').length > starredRowIds.length);

        // Compact batch links inside info-card: 全选 / 清空 / 恢复默认 update manualOverrides + live preview
        app.setExportOptions({ confirmDownloadName: false });
        openExportSource(win2, doc2);
        app.openExportModal();
        openExportSource(win2, doc2);
        doc2.getElementById('btn-select-all-visible').click();
        assert.ok(doc2.getElementById('export-preview-source').value.length > 50, 'select all updates live preview');
        doc2.getElementById('btn-select-none-visible').click();
        assert.ok(doc2.getElementById('export-preview-source').value.length < 50 || !doc2.getElementById('export-preview-source').value.includes('斐波那契'), 'clear all unchecks visible items');
        doc2.getElementById('btn-reset-overrides').click();
        const baseIds = win2.ChatArchive.MarkdownBuilder.getCandidateMessageNodes(conv, { scope: ui.scope, branchSelection: ui.branchSelection }).map((n) => n.id);
        assert.strictEqual(baseIds.filter((id) => ui.manualOverrides[id] === true).length, 0, '恢复默认 clears manualOverrides true entries');
        assert.ok(baseIds.length > 0, 'candidate nodes exist');
        app.closeExportModal();

        // Comfortable mode has toggle buttons in card head
        doc2.querySelector('#density-toggle [data-density="comfortable"]').click();
        assert.ok(doc2.querySelector('#msg-list .msg-card-comfortable .comf-head [data-mark="starred"]'), 'comfortable head has mark buttons');
        doc2.querySelector('#density-toggle [data-density="compact"]').click();

        // Clean up marks & overrides for later tests
        for (const id of Object.keys(conv.marks.messages)) app.toggleMessageMark(id, 'deleted', false);
        for (const id of ['u1', 'a1_main']) {
            app.toggleMessageMark(id, 'starred', false);
            app.toggleMessageMark(id, 'completed', false);
        }
        app.toggleMessageMark('u2', 'deleted', false);
        ui.manualOverrides = {};
    });

    await test('会话级标记按钮、多会话下拉前缀与单条复制当前文本源', async () => {
        const app = win2.ChatArchive.App;
        app.loadArchiveData(loadFixture('chatgpt-native-multi.json'), 'multi.json');
        assert.strictEqual(doc2.getElementById('conv-selector').hidden, false);
        doc2.getElementById('conv-mark-starred').click();
        doc2.getElementById('conv-mark-completed').click();
        let opt0 = doc2.getElementById('conv-selector').options[0];
        assert.ok(opt0.textContent.startsWith('★ ✓ '), `option prefix got: ${opt0.textContent}`);
        doc2.getElementById('conv-mark-deleted').click();
        opt0 = doc2.getElementById('conv-selector').options[0];
        assert.ok(opt0.textContent.includes('[已删] '), 'deleted prefix in option');
        const conv = app._getState().currentConv();
        assert.strictEqual(conv.marks.conversation.starred, true);
        doc2.getElementById('conv-mark-starred').click();
        assert.strictEqual(conv.marks.conversation.starred, false);

        // Single copy respects contentSource in detail view
        app.jumpToNode('u1');
        const u1Clean = win2.ChatArchive.App._getState().currentConv().nodesById.get('u1').rawText;
        doc2.querySelector('.detail-header .btn-copy-node').click();
        await sleep(20);
        assert.ok(win2.__clipboardWrites.length >= 1);
        assert.strictEqual(win2.__clipboardWrites.pop(), u1Clean);

        app.loadArchiveData(loadFixture('chatgpt-archive-sample.json'), 'cg.json');
        app.jumpToNode('a1_main');
        doc2.querySelector('.source-switch [data-content-source="raw"]').click();
        doc2.querySelector('.detail-header .btn-copy-node').click();
        await sleep(20);
        assert.ok(win2.__clipboardWrites.pop().includes(''), 'raw source copy preserves original PUA markers');

        doc2.querySelector('.source-switch [data-content-source="clean"]').click();
        doc2.querySelector('.detail-header .btn-copy-node').click();
        await sleep(20);
        assert.ok(!win2.__clipboardWrites.pop().includes(''), 'clean source copy has no PUA');

        doc2.querySelector('#view-mode-toggle [data-view-mode="stream"]').click();
        const streamBtns = doc2.querySelectorAll('#reading-pane .stream-item-head .btn-copy-node');
        assert.ok(streamBtns.length >= 3, 'stream headers have copy buttons');
        assert.ok(doc2.querySelectorAll('#reading-pane .stream-item-head [data-mark="starred"]').length >= 3, 'stream headers have mark toggles');
        streamBtns[0].click();
        await sleep(20);
        assert.ok(win2.__clipboardWrites.length >= 1 && win2.__clipboardWrites.pop().length > 5);
        doc2.querySelector('#view-mode-toggle [data-view-mode="detail"]').click();
    });

    await test('另存 .json 写回标题与 marks，重新导入（localStorage 清空）后完整恢复', () => {
        win2.localStorage.clear();
        const app = win2.ChatArchive.App;
        app.loadArchiveData(loadFixture('chatgpt-archive-sample.json'), 'cg.json');
        doc2.getElementById('btn-rename-title').click();
        const titleInput = doc2.getElementById('conv-title-input');
        assert.strictEqual(titleInput.hidden, false, 'pencil reveals title input');
        titleInput.value = '另存后的新标题';
        titleInput.dispatchEvent(new win2.Event('input', { bubbles: true }));
        titleInput.dispatchEvent(new win2.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        assert.strictEqual(doc2.getElementById('conv-title-text').textContent, '另存后的新标题', 'static title text updated after Enter');

        app.toggleMessageMark('u1', 'starred', true);
        app.toggleMessageMark('a1_main', 'deleted', true);
        app.toggleMessageMark('u2', 'starred', true);
        app.toggleMessageMark('u2', 'starred', false); // toggled on then off -> must be pruned from file marks
        app.toggleConversationMark('starred', true);

        const saved = JSON.parse(app.buildSaveArchiveJson());
        assert.strictEqual(saved.metadata.title, '另存后的新标题');
        assert.strictEqual(saved.marks.conversation.starred, true);
        assert.strictEqual(saved.marks.messages.u1.starred, true);
        assert.strictEqual(saved.marks.messages.a1_main.deleted, true);
        assert.strictEqual(saved.marks.messages.u2, undefined, 'all-false message entry pruned from saved marks');

        // Clear localStorage so restoration must come from the file itself
        win2.localStorage.clear();
        assert.strictEqual(app.loadArchiveData(JSON.stringify(saved), 'saved.json'), true);
        const conv = app._getState().currentConv();
        assert.strictEqual(doc2.getElementById('conv-title-input').value, '另存后的新标题');
        assert.strictEqual(conv.marks.messages.u1.starred, true);
        assert.strictEqual(conv.marks.messages.a1_main.deleted, true);
        assert.strictEqual(app._getState().getConvUi(conv).manualOverrides.a1_main, false, 'imported deleted mark seeds export exclusion');
        assert.ok(doc2.querySelector('#msg-list .msg-row-compact[data-node-id="a1_main"]').classList.contains('is-deleted'));

        // Native format roundtrip writes title on top-level title
        app.loadArchiveData(loadFixture('chatgpt-native-multi.json'), 'native.json');
        doc2.getElementById('btn-rename-title').click();
        const titleIn2 = doc2.getElementById('conv-title-input');
        titleIn2.value = '原生标题回写';
        titleIn2.dispatchEvent(new win2.Event('change', { bubbles: true }));
        app.toggleConversationMark('completed', true);
        const savedNative = JSON.parse(app.buildSaveArchiveJson());
        assert.strictEqual(savedNative.title, '原生标题回写');
        assert.strictEqual(savedNative.marks.conversation.completed, true);
        win2.localStorage.clear();
        app.loadArchiveData(savedNative, 'native-saved.json');
        assert.strictEqual(app._getState().currentConv().title, '原生标题回写');
        assert.strictEqual(app._getState().currentConv().marks.conversation.completed, true);
        win2.localStorage.removeItem('chatArchive.marks.chatgpt:' + app._getState().currentConv().conversationId);
    });

    await test('阅读区宽度：顶栏满宽按钮位置、左右对称拖拽（含满宽态拖手柄退出满宽）与双击复位持久化', () => {
        const app = win2.ChatArchive.App;
        app.loadArchiveData(loadFixture('chatgpt-archive-sample.json'), 'cg.json');
        win2.localStorage.removeItem('chatArchive.readingWidth');
        win2.localStorage.removeItem('chatArchive.readingFullWidth');
        app.applyReadingWidth(false);

        const vmToggle = doc2.getElementById('view-mode-toggle');
        const widthBtn = doc2.getElementById('btn-reading-width');
        assert.strictEqual(vmToggle.nextElementSibling, widthBtn, 'width button right of view-mode toggle');
        assert.strictEqual(widthBtn.parentElement, vmToggle.parentElement, 'width button grouped with view-mode toggle in layout group');

        const rightCol = doc2.querySelector('.right-col');
        const getVar = () => rightCol.style.getPropertyValue('--reading-max-width').trim();
        assert.strictEqual(getVar(), '960px', 'default width 960px');

        // Full width toggle persists
        widthBtn.click();
        assert.strictEqual(getVar(), '100%');
        assert.strictEqual(win2.localStorage.getItem('chatArchive.readingFullWidth'), '1');
        assert.strictEqual(widthBtn.classList.contains('active'), true);

        // Dragging right handle while in full-width mode switches back to custom symmetric width
        const mkPtr = (type, clientX) => {
            const ev = new win2.MouseEvent(type, { bubbles: true, cancelable: true, clientX, button: 0 });
            try { Object.defineProperty(ev, 'pointerId', { value: 7 }); } catch (_) {}
            return ev;
        };
        const pane = doc2.getElementById('reading-pane');
        let leftHandle = pane.querySelector('.reading-width-handle[data-handle-side="left"]');
        let rightHandle = pane.querySelector('.reading-width-handle[data-handle-side="right"]');
        assert.ok(leftHandle && rightHandle, 'handles exist on detail container');

        // jsdom layout width is 0 so fallback uses state.readingWidth (960); simulate explicit width first by preset
        win2.ChatArchive.App._getState().state.readingWidth = 960;
        rightHandle.dispatchEvent(mkPtr('pointerdown', 1000));
        win2.dispatchEvent(mkPtr('pointermove', 1040));
        win2.dispatchEvent(mkPtr('pointerup', 1040));

        assert.strictEqual(win2.ChatArchive.App._getState().state.readingFullWidth, false, 'drag exits full-width');
        assert.strictEqual(getVar(), '1040px', 'right handle +40px -> +80px symmetric width');
        assert.strictEqual(win2.localStorage.getItem('chatArchive.readingWidth'), '1040');

        // Left handle drag to left by 50px -> +100px width
        leftHandle = pane.querySelector('.reading-width-handle[data-handle-side="left"]');
        leftHandle.dispatchEvent(mkPtr('pointerdown', 500));
        win2.dispatchEvent(mkPtr('pointermove', 450));
        win2.dispatchEvent(mkPtr('pointerup', 450));
        assert.strictEqual(win2.localStorage.getItem('chatArchive.readingWidth'), '1140');

        // Pure symmetric math clamp tests
        assert.strictEqual(app.computeSymmetricReadingWidth('right', 700, -200, 2000), 680, 'clamped to min 680');
        assert.strictEqual(app.computeSymmetricReadingWidth('left', 700, -100, 750), 750, 'clamped to maxAllowed');

        // Double-click resets to 960 and exits full-width
        leftHandle = pane.querySelector('.reading-width-handle[data-handle-side="left"]');
        leftHandle.dispatchEvent(new win2.MouseEvent('dblclick', { bubbles: true, cancelable: true }));
        assert.strictEqual(getVar(), '960px');
        assert.strictEqual(win2.localStorage.getItem('chatArchive.readingWidth'), '960');
        assert.strictEqual(win2.localStorage.getItem('chatArchive.readingFullWidth'), '0');

        // Stream view also carries handles
        doc2.querySelector('#view-mode-toggle [data-view-mode="stream"]').click();
        assert.strictEqual(doc2.querySelectorAll('#reading-pane .stream-container > .reading-width-handle').length, 2);
        doc2.querySelector('#view-mode-toggle [data-view-mode="detail"]').click();
        win2.localStorage.removeItem('chatArchive.readingWidth');
        win2.localStorage.removeItem('chatArchive.readingFullWidth');
    });

    await test('App.applyMarkdownPreset 方法兼容联动复选框、另存紧凑 JSON 与 ZIP 附件导出命名消重闭环', async () => {
        const app = win2.ChatArchive.App;
        win2.localStorage.clear();
        app.setExportOptions({ confirmDownloadName: false, commentaryMode: 'omit', includeThinking: false, includeTools: false });
        app.loadArchiveData(loadFixture('chatgpt-archive-sample.json'), 'cg.json');
        app.openExportModal();
        openExportSource(win2, doc2);
        assert.strictEqual(doc2.getElementById('md-preset-group'), null, 'preset button group removed from DOM');

        assert.strictEqual(app.applyMarkdownPreset('reasoning'), true);
        assert.strictEqual(doc2.getElementById('opt-include-thinking').checked, true);
        assert.strictEqual(doc2.getElementById('opt-include-tools').checked, false);
        assert.ok(doc2.getElementById('export-preview-source').value.includes('思考与子任务过程'), 'reasoning preset preview includes process');

        assert.strictEqual(app.applyMarkdownPreset('debug'), true);
        assert.strictEqual(doc2.getElementById('opt-include-thinking').checked && doc2.getElementById('opt-include-tools').checked, true);

        const toolCb = doc2.getElementById('opt-include-tools');
        toolCb.checked = false;
        toolCb.dispatchEvent(new win2.Event('change', { bubbles: true }));
        assert.strictEqual(app._getState().state.settings.includeTools, false, 'manual checkbox change updates includeTools');
        assert.strictEqual(app._getState().state.settings.includeThinking, true, 'includeThinking unchanged by manual tools toggle');
        app.applyMarkdownPreset('concise');
        app.closeExportModal();

        // Compact JSON save has zero pretty-print newlines and small size on deeply nested arrays
        const cgNative = { title: '嵌套深度测试', mapping: { r1: { id: 'r1', parent: null, children: [], message: { id: 'r1', author: { role: 'user' }, content: { content_type: 'text', parts: ['嵌套测试'] } } } } };
        let nest = ['leaf'];
        for (let i = 0; i < 25; i++) nest = [nest];
        cgNative.deep = nest;
        app.loadArchiveData(cgNative, 'native.json');
        const compactStr = app.buildSaveArchiveJson();
        assert.strictEqual(compactStr.includes('\n'), false, 'saved JSON is single-line compact');
        const prettyLen = JSON.stringify(JSON.parse(compactStr), null, 2).length;
        assert.ok(compactStr.length < prettyLen * 0.6, `compact length ${compactStr.length} < 60% of pretty ${prettyLen}`);

        // ZIP export end-to-end with two identical filenames -> dedup paths + matching Markdown relative links
        const b64One = btoa('PDF-ONE-BYTES'), b64Two = btoa('PDF-TWO-BYTES');
        const zipArchive = {
            archive_format: 'conversation-archive', metadata: { platform: 'gemini', conversation_id: 'c_zip_test', title: 'ZIP附件测试' },
            raw_snapshot: { payload: [] }, assets: {}
        };
        const mkPure = (rId, ts, attArr, parentRId) => [
            ['c_zip', rId], parentRId ? ['c_zip', parentRId, `rc_${parentRId}`] : null,
            [['', null, null, null, [[null, null, null, attArr]]], 2, null, 1],
            [[`rc_${rId}`, [`处理 ${rId}`]]], [ts, 0]
        ];
        const att1 = [null, 11, '报告 (终版).pdf', null, null, null, null, ['', 'https://example.test/1', ''], 1, null, 'application/pdf'];
        const att2 = [null, 11, '报告 (终版).pdf', null, null, null, null, ['', 'https://example.test/2', ''], 1, null, 'application/pdf'];
        zipArchive.raw_snapshot.payload = [[mkPure('r_2', 1798370100, [att2], 'r_1'), mkPure('r_1', 1798370000, [att1], null)], null];
        zipArchive.assets = {
            a1: { filename: '报告 (终版).pdf', mime_type: 'application/pdf', size: 13, encoding: 'base64', data: b64One, status: 'embedded', message_refs: ['user:r_1'] },
            a2: { filename: '报告 (终版).pdf', mime_type: 'application/pdf', size: 13, encoding: 'base64', data: b64Two, status: 'embedded', message_refs: ['user:r_2'] }
        };
        assert.ok(app.loadArchiveData(zipArchive, 'zip.json'), 'pure-attachment sample loaded');

        let capturedBlob = null;
        let clickedDownload = '';
        const origCreate = win2.URL.createObjectURL;
        const origAClick = win2.HTMLAnchorElement.prototype.click;
        const origZip = win2.JSZip;
        const JSZip = require(path.join(VIEWER_DIR, 'vendor/jszip.min.js'));
        win2.JSZip = JSZip;
        win2.URL.createObjectURL = (blob) => { capturedBlob = blob; return 'blob:capture'; };
        win2.HTMLAnchorElement.prototype.click = function () { clickedDownload = this.download; };
        try {
            const ok = await app.downloadExportZip();
            assert.strictEqual(ok, true);
        } finally {
            win2.URL.createObjectURL = origCreate;
            win2.HTMLAnchorElement.prototype.click = origAClick;
            win2.JSZip = origZip;
        }
        assert.ok(capturedBlob && clickedDownload.endsWith('.zip'), 'zip blob generated and download triggered');
        const ab = await new Promise((res, rej) => { const fr = new win2.FileReader(); fr.onload = () => res(fr.result); fr.onerror = rej; fr.readAsArrayBuffer(capturedBlob); });
        const z = await JSZip.loadAsync(new Uint8Array(ab));
        const mdFiles = Object.keys(z.files).filter((n) => n.endsWith('.md') && !z.files[n].dir);
        assert.strictEqual(mdFiles.length, 1, 'exactly one markdown file in zip');
        const mdText = await z.file(mdFiles[0]).async('string');
        const attEntries = Object.keys(z.files).filter((n) => n.startsWith('attachments/') && !z.files[n].dir).sort();
        assert.strictEqual(attEntries.length, 2, 'both same-name attachments saved under attachments/');
        assert.notStrictEqual(attEntries[0], attEntries[1]);
        assert.ok(attEntries.every((p) => /_202\d-/.test(p)), 'date suffix naming present');
        const contents = [];
        for (const p of attEntries) {
            contents.push(await z.file(p).async('string'));
            const link = `(${encodeURI(p).replace(/\(/g, '%28').replace(/\)/g, '%29')})`;
            assert.ok(mdText.includes(link), `markdown references exact zip entry ${p}`);
        }
        assert.deepStrictEqual(contents.sort(), ['PDF-ONE-BYTES', 'PDF-TWO-BYTES']);
    });

    await test('蜂群样本工作台过程面板展示 3 个子智能体卡片且左栏收敛为 2 行', () => {
        const p = path.resolve(__dirname, '..', '..', 'gemini_蜂群模式协同测试_2026-12-28.json');
        if (!fs.existsSync(p)) return;
        const app = win2.ChatArchive.App;
        win2.localStorage.clear();
        app.loadArchiveData(JSON.parse(fs.readFileSync(p, 'utf8')), 'swarm.json');
        assert.strictEqual(doc2.querySelectorAll('#msg-list .msg-selectable').length, 2, 'left list has 1 user + 1 AI row');
        assert.ok(!doc2.getElementById('msg-list').textContent.includes('媒体 / 附件消息'), 'no fake media/attachment summary');
        const aiRow = [...doc2.querySelectorAll('#msg-list .msg-selectable')].find((r) => r.querySelector('.role-pill')?.textContent === 'Gemini');
        aiRow.click();
        const pd = doc2.querySelector('.detail-card > .stream-process');
        assert.ok(pd && pd.compareDocumentPosition(doc2.querySelector('.detail-body')) & win2.Node.DOCUMENT_POSITION_FOLLOWING, 'stream-process above detail body');
        pd.open = true;
        pd.dispatchEvent(new win2.Event('toggle'));
        assert.strictEqual(doc2.querySelectorAll('.detail-card .stream-process .subagent-card').length, 3, '3 subagent cards rendered in process panel');
        assert.strictEqual(doc2.querySelectorAll('.detail-card .stream-process .subagent-status.done').length, 3);
        assert.strictEqual(doc2.querySelectorAll('.detail-card .stream-process .subagent-trace').length, 3, 'search/browse traces collapsible');
        assert.ok(doc2.querySelector('.detail-card .stream-process').textContent.includes('c_cd9720edb14b93c1'), 'subagent session id visible');
        // Switch to stream and verify stream-process precedes content
        doc2.querySelector('#view-mode-toggle [data-view-mode="stream"]').click();
        const firstAiStream = Array.from(doc2.querySelectorAll('#reading-pane .stream-item')).find((el) => el.querySelector('.stream-process'));
        assert.ok(firstAiStream, 'stream item has process details');
        assert.strictEqual(firstAiStream.firstElementChild.classList.contains('stream-head') || firstAiStream.children[1].classList.contains('stream-process') || firstAiStream.children[0].classList.contains('stream-process'), true, 'stream process details right after header / before content');
        doc2.querySelector('#view-mode-toggle [data-view-mode="detail"]').click();
        doc2.querySelector('#view-mode-toggle [data-view-mode="stream"]').click();
        assert.strictEqual(doc2.querySelectorAll('#reading-pane .stream-item').length, 2, 'stream view also has 2 items');
        doc2.querySelector('#view-mode-toggle [data-view-mode="detail"]').click();
    });

    win2.close();

    await test('无本地已存主题时自动跟随系统 prefers-color-scheme 且不提前写盘', () => {
        const dom = new JSDOM(html, {
            url: 'http://localhost:8070/',
            runScripts: 'outside-only',
            pretendToBeVisual: true,
            beforeParse(window) {
                window.URL.createObjectURL = () => 'blob:x';
                window.HTMLElement.prototype.scrollIntoView = function () {};
                window.matchMedia = (q) => ({ matches: q.includes('prefers-color-scheme: light'), media: q, addEventListener() {}, removeEventListener() {} });
            }
        });
        for (const code of scripts) dom.window.eval(code);
        dom.window.ChatArchive.App.init();
        assert.strictEqual(dom.window.document.documentElement.getAttribute('data-theme'), 'light', 'system light preferred on fresh load');
        assert.strictEqual(dom.window.localStorage.getItem('chatArchive.theme'), null, 'auto theme not persisted prematurely');
        dom.window.document.getElementById('btn-theme').click();
        assert.strictEqual(dom.window.document.documentElement.getAttribute('data-theme'), 'dark');
        assert.strictEqual(dom.window.localStorage.getItem('chatArchive.theme'), 'dark', 'manual toggle persists explicit theme');
        dom.window.close();
    });

    const sample1Path = path.resolve(VIEWER_DIR, '..', '..', 'gemini_Canvas 格式测试_2026-12-28.json');
    const loadSample1Raw = () => JSON.parse(fs.readFileSync(sample1Path, 'utf8'));
    const nonProcVia = (win, conv) => conv.defaultActivePathIds.map((id) => conv.nodesById.get(id)).filter((n) => n && !n.isHidden && !win.ChatArchive.Adapters.PROCESS_KINDS.has(n.kind));
    const showDetailNode = (win, app, id) => {
        const st = app._getState().state;
        if (st.viewMode !== 'stream') app.switchViewMode('stream', id);
        app.switchViewMode('detail', id);
    };

    await test('真实样本卡片：HTML artifact 默认预览沙箱、懒挂载 srcdoc 源码切换保留 iframe、折叠与下载、code_exec 折叠、HTML/普通代码块规则与外部图片属性', async () => {
        const dom = createViewerDom('http://localhost:8070/');
        const w = dom.window, d = w.document;
        w.HTMLAnchorElement.prototype.click = function () { this.__clicked = true; };
        const app = w.ChatArchive.App;
        app.setExportOptions({ confirmDownloadName: false });
        assert.strictEqual(app.loadArchiveData(loadSample1Raw(), 'sample1.json'), true);
        const conv = app._getState().currentConv();
        const np = nonProcVia(w, conv);
        const ai1 = np[1], ai2 = np[3];

        showDetailNode(w, app, ai1.id);
        const artCard = d.querySelector('#reading-pane .artifact-card');
        assert.ok(artCard, 'artifact card rendered inline in detail');
        assert.strictEqual(artCard.dataset.previewMode, 'preview', 'HTML artifact defaults to preview');
        const pvBtn = artCard.querySelector('.artifact-preview-toggle'), colBtn = artCard.querySelector('.artifact-collapse-btn'), dlBtn = artCard.querySelector('.artifact-download-btn');
        assert.ok(pvBtn && colBtn && dlBtn && pvBtn.querySelector('svg'), '3 compact SVG buttons present');
        let iframe = artCard.querySelector('iframe.artifact-iframe');
        assert.ok(iframe, 'iframe created in preview mode');
        assert.strictEqual(iframe.getAttribute('sandbox'), 'allow-scripts', 'sandbox only allow-scripts (no allow-same-origin)');
        assert.strictEqual(iframe.getAttribute('referrerpolicy'), 'no-referrer');
        assert.ok(String(iframe.srcdoc || iframe.getAttribute('srcdoc')).includes('<!DOCTYPE html>'), 'srcdoc populated with unwrapped HTML');
        assert.strictEqual(artCard.querySelectorAll('iframe').length, 1);
        assert.ok(!d.querySelector('#reading-pane .md-content iframe'), 'message markdown itself never injects iframes');

        const srcdocBefore = iframe.srcdoc || iframe.getAttribute('srcdoc');
        pvBtn.click();
        assert.strictEqual(artCard.dataset.previewMode, 'source');
        assert.strictEqual(artCard.querySelector('iframe.artifact-iframe'), iframe, 'same iframe kept in DOM when switching to source');
        assert.strictEqual((iframe.srcdoc || iframe.getAttribute('srcdoc')), srcdocBefore, 'srcdoc not rewritten');
        pvBtn.click();
        assert.strictEqual(artCard.dataset.previewMode, 'preview');
        assert.strictEqual(artCard.querySelector('iframe.artifact-iframe'), iframe, 'same iframe reused on return to preview');

        const bodyWrap = artCard.querySelector('.artifact-card-body');
        colBtn.click();
        assert.strictEqual(bodyWrap.hidden, true);
        assert.strictEqual(artCard.dataset.collapsed, 'true');
        colBtn.click();
        assert.strictEqual(bodyWrap.hidden, false);
        dlBtn.click();
        await sleep(10);
        assert.ok(d.getElementById('toast').textContent.includes('canvas_benchmark_dashboard.html'), 'download toast shows artifact filename');

        // AI2: code_exec collapse + >12-line code collapse + HTML code default preview rules + external imgs
        ai2.blocks.push({
            type: 'text',
            text: '下面是两段代码：\n\n```html\n<div class="box"><style>.box{color:#333}</style></div>\n第3行\n第4行\n第5行\n第6行\n第7行\n第8行\n```\n\n```html\n<!DOCTYPE html>\n<html><body>短文档</body></html>\n```\n'
        });
        showDetailNode(w, app, ai2.id);
        const execCard = d.querySelector('#reading-pane .code-exec-card');
        assert.ok(execCard, 'code_exec card rendered');
        execCard.querySelector('.code-exec-collapse-btn').click();
        assert.strictEqual(execCard.querySelector('.code-exec-body, pre').hidden || execCard.dataset.collapsed === 'true', true, 'code_exec collapses');
        execCard.querySelector('.code-exec-collapse-btn').click();

        const htmlWraps = Array.from(d.querySelectorAll('#reading-pane .code-wrap')).filter((el) => el.dataset.previewMode !== undefined);
        assert.ok(htmlWraps.length >= 2, 'two html code-wraps built with preview mode');
        const shortWrap = htmlWraps.find((el) => el.textContent.includes('class="box"')) || htmlWraps[0];
        const fullWrap = htmlWraps.find((el) => el !== shortWrap) || htmlWraps[1];
        const shortByContent = htmlWraps.find((el) => {
            const raw = el.querySelector('pre, .raw-original-text');
            return raw && raw.textContent.includes('第8行');
        });
        const shortTarget = shortByContent || shortWrap;
        assert.strictEqual(shortTarget.dataset.previewMode, 'source', 'HTML snippet <style> with <=15 lines defaults to source');
        assert.strictEqual(shortTarget.querySelector('iframe'), null, 'iframe lazily NOT created while in default source mode');
        assert.ok(shortTarget.querySelector('.code-preview-toggle') && shortTarget.querySelector('.code-collapse-btn') && shortTarget.querySelector('.code-download-btn') && shortTarget.querySelector('.code-copy-btn'), 'HTML code block has all 4 buttons');
        shortTarget.querySelector('.code-preview-toggle').click();
        assert.strictEqual(shortTarget.dataset.previewMode, 'preview');
        const lazyIframe = shortTarget.querySelector('iframe.artifact-iframe');
        assert.ok(lazyIframe, 'iframe created only after clicking preview');
        shortTarget.querySelector('.code-preview-toggle').click();
        assert.strictEqual(shortTarget.dataset.previewMode, 'source');
        assert.strictEqual(shortTarget.querySelector('iframe.artifact-iframe'), lazyIframe, 'lazy iframe kept once mounted');

        const fullTarget = htmlWraps.find((el) => el !== shortTarget);
        assert.strictEqual(fullTarget.dataset.previewMode, 'preview', '<!DOCTYPE html> short HTML defaults to preview');
        assert.ok(fullTarget.querySelector('iframe.artifact-iframe'), 'full html iframe mounted immediately');

        const longPlainWrap = Array.from(d.querySelectorAll('#reading-pane .code-wrap')).find((el) => el.dataset.previewMode === undefined && el.querySelector('.code-collapse-btn'));
        assert.ok(longPlainWrap, '>12-line normal code block has collapse button and no preview button');
        assert.strictEqual(longPlainWrap.querySelector('.code-preview-toggle'), null);
        longPlainWrap.querySelector('.code-collapse-btn').click();
        assert.strictEqual(longPlainWrap.dataset.collapsed, 'true');

        const extImgs = Array.from(d.querySelectorAll('#reading-pane .md-content img')).filter((im) => /^https?:/.test(im.src || ''));
        assert.ok(extImgs.length >= 1, 'standalone external markdown image rendered');
        assert.ok(extImgs.every((im) => im.classList.contains('web-image-thumb')), 'web images use bounded web-image-thumb class');
        for (const im of extImgs.slice(0, 5)) {
            assert.strictEqual(im.getAttribute('referrerpolicy'), 'no-referrer');
            assert.strictEqual(im.getAttribute('loading'), 'lazy');
            assert.strictEqual(im.referrerPolicy, 'no-referrer');
            assert.strictEqual(im.loading, 'lazy');
        }
        dom.window.close();
    });

    await test('视图切换双向锚点保持（detail↔stream）及 wheel/touchstart/pointerdown/keydown 取消 rAF 二次定位', async () => {
        const dom = createViewerDom('http://localhost:8070/');
        const w = dom.window, d = w.document;
        const app = w.ChatArchive.App;
        app.loadArchiveData(loadSample1Raw(), 'sample1.json');
        const conv = app._getState().currentConv();
        const np = nonProcVia(w, conv);
        const pane = d.getElementById('reading-pane');
        pane.getBoundingClientRect = () => ({ top: 100, bottom: 700, left: 0, right: 800, width: 800, height: 600 });

        showDetailNode(w, app, np[2].id);
        app.switchViewMode('stream', np[1].id);
        assert.strictEqual(app._getState().state.viewMode, 'stream');
        const targetItem = pane.querySelector(`.stream-item[data-node-id="${np[1].id}"]`);
        assert.ok(targetItem, 'stream rendered target item');
        assert.ok(targetItem.classList.contains('anchor-pulse'), 'target stream item gets anchor-pulse highlight');

        // Mock stream item rects dependent on scrollTop, scroll so item #3 is topmost visible under threshold
        const items = Array.from(pane.querySelectorAll('.stream-item[data-node-id]'));
        for (let i = 0; i < items.length; i++) {
            items[i].getBoundingClientRect = () => {
                const top = 100 + i * 200 - pane.scrollTop;
                return { top, bottom: top + 180, height: 180, left: 0, right: 800, width: 800 };
            };
        }
        // Cancel any pending rAF from previous switch by switching to detail first
        app.switchViewMode('detail', np[0].id);
        pane.scrollTop = 2 * 200 + 140; // item 2 bottom = 100+400+180-540 = 140 < threshold 164 -> item 3 topmost visible
        items.forEach((el) => { /* rects re-evaluated on query after re-render */ });
        app.switchViewMode('stream', np[3].id);
        // Rebind rect mocks on fresh stream items then scroll manually and switch back to detail
        const items2 = Array.from(pane.querySelectorAll('.stream-item[data-node-id]'));
        for (let i = 0; i < items2.length; i++) {
            items2[i].getBoundingClientRect = () => {
                const top = 100 + i * 200 - pane.scrollTop;
                return { top, bottom: top + 180, height: 180, left: 0, right: 800, width: 800 };
            };
        }
        pane.scrollTop = 2 * 200 + 140;
        app.switchViewMode('detail');
        assert.strictEqual(app._getState().state.selectedNodeId, np[3].id, 'stream -> detail picks topmost visible stream item (#3 index 3)');
        assert.ok(d.querySelector('#reading-pane .detail-container'), 'detail card rendered for anchored node');

        // rAF cancellation test with manual rAF queue
        let rafSeq = 0;
        const rafQueue = new Map(), cancelledIds = [];
        w.requestAnimationFrame = (cb) => { const id = ++rafSeq; rafQueue.set(id, cb); return id; };
        w.cancelAnimationFrame = (id) => { rafQueue.delete(id); cancelledIds.push(id); };

        for (const evType of ['wheel', 'touchstart', 'pointerdown', 'keydown']) {
            // enter detail first then switch to stream so switch actually runs and arms rAF
            if (app._getState().state.viewMode !== 'detail') { app.switchViewMode('detail', np[1].id); }
            rafQueue.clear();
            app.switchViewMode('stream', np[2].id);
            assert.ok(rafQueue.size >= 1, `rAF scheduled after switching to stream for ${evType}`);
            const runQueue = () => { for (const cb of Array.from(rafQueue.values())) cb(); };
            runQueue(); // run outer rAF -> schedules inner rAF and performs 1st adjust
            runQueue();
            assert.strictEqual(rafQueue.size, 0, 'initial two rAF frames drained');
            // Now re-arm via a fresh switch and fire user intent before frames run
            app.switchViewMode('detail', np[2].id);
            rafQueue.clear();
            app.switchViewMode('stream', np[3].id);
            assert.ok(rafQueue.size >= 1);
            const pendingBefore = Array.from(rafQueue.keys());
            if (evType === 'keydown') w.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
            else w.dispatchEvent(new w.Event(evType, { bubbles: true }));
            const paneAfterIntentScroll = pane.scrollTop;
            // Mutate pane scrollTop to sentinel: if adjust ran afterwards it would overwrite
            pane.scrollTop = 4321;
            for (const cb of Array.from(rafQueue.values())) cb();
            rafQueue.clear();
            assert.strictEqual(pane.scrollTop, 4321, `${evType} cancels follow-up rAF adjustment so user scroll is untouched`);
            assert.ok(pendingBefore.every((id) => cancelledIds.includes(id)), `${evType} cancels pending rAF handles`);
        }
        dom.window.close();
    });

    await test('无损标记直导出 UI：顶栏全部未删/仅星标/仅已完成与下载菜单、弹窗瘦身去重叠、不动 manualOverrides 与 marks', async () => {
        const dom = createViewerDom('http://localhost:8070/');
        const w = dom.window, d = w.document;
        w.HTMLAnchorElement.prototype.click = function () { this.__clicked = true; this.dataset.downloadName = this.download; };
        const app = w.ChatArchive.App;
        app.setExportOptions({ confirmDownloadName: false, commentaryMode: 'omit' });
        app.loadArchiveData(loadSample1Raw(), 'sample1.json');
        const conv = app._getState().currentConv();
        const np = nonProcVia(w, conv);
        const ui = app._getState().getConvUi(conv);

        app.toggleMessageMark(np[1].id, 'starred', true);
        app.toggleMessageMark(np[2].id, 'completed', true);
        app.toggleMessageMark(np[3].id, 'starred', true);
        app.toggleMessageMark(np[3].id, 'deleted', true);
        ui.manualOverrides[np[1].id] = false;
        ui.manualOverrides[np[0].id] = true;

        const overridesSnapshot = JSON.stringify(ui.manualOverrides);
        const marksStorageSnapshot = JSON.stringify(Object.keys(w.localStorage).filter((k) => k.startsWith('chatArchive.marks')).sort().map((k) => [k, w.localStorage.getItem(k)]));

        assert.ok(d.getElementById('btn-copy-md').textContent.includes('复制 Markdown'), 'main copy button labeled 复制 Markdown');
        assert.ok(!d.getElementById('btn-copy-md').textContent.includes('一键复制'), 'no legacy 一键复制 label');
        assert.strictEqual(d.querySelectorAll('#btn-select-starred').length, 0, 'old 仅选星标 quick button removed');
        assert.ok(d.querySelector('#info-card-body').contains(d.getElementById('btn-reset-overrides')), '恢复默认 inside collapsible info-card');
        assert.ok(d.querySelector('.left-compact-links').contains(d.getElementById('btn-select-all-visible')) && d.querySelector('.left-compact-links').contains(d.getElementById('btn-select-none-visible')), '全选/清空 compact links inside info-card');

        d.getElementById('btn-download-menu').click();
        const menu = d.getElementById('download-menu');
        assert.strictEqual(menu.hidden, false);
        const copyItems = Array.from(menu.querySelectorAll('[data-mark-export]'));
        assert.strictEqual(copyItems.length, 3, '3 direct copy items');
        assert.deepStrictEqual(copyItems.map((b) => b.dataset.markExport), ['undeleted', 'starred', 'completed']);
        assert.strictEqual(menu.querySelector('[data-mark-count="starred"]').textContent, '(1)');
        assert.strictEqual(menu.querySelector('[data-mark-count="completed"]').textContent, '(1)');
        assert.match(menu.querySelector('[data-mark-count="undeleted"]').textContent, /^\(\d+\)$/);
        assert.strictEqual(d.getElementById('btn-copy-md-menu'), null, 'legacy copy split button removed');
        assert.strictEqual(d.getElementById('copy-md-menu'), null, 'legacy copy menu removed');

        assert.ok(menu.querySelectorAll('[data-dl-export="current"]').length === 0, 'current download items moved to topbar');
        assert.strictEqual(menu.querySelectorAll('[data-dl-export]').length, 6, '6 marked direct download items');
        assert.ok(menu.querySelector('[data-dl-export="undeleted"][data-dl-format="md"]') && menu.querySelector('[data-dl-export="starred"][data-dl-format="zip"]') && menu.querySelector('[data-dl-export="completed"][data-dl-format="zip"]'), 'all 3 marks have md and zip direct downloads');
        menu.hidden = true;

        app.openExportModal();
        assert.strictEqual(d.querySelectorAll('[data-modal-mark-export]').length, 0, 'modal has no direct-mark-export group');
        assert.strictEqual(d.getElementById('btn-modal-copy'), null, 'modal copy button removed');
        assert.strictEqual(d.getElementById('btn-modal-save-json'), null, 'modal save json button removed');
        assert.strictEqual(d.getElementById('export-stats'), null, 'old export-stats removed');
        assert.ok(d.querySelector('.export-body .filter-rules-group') && d.querySelector('.export-body .naming-sub-group #artifact-naming-rule'), 'modal has flat export content group and naming select');
        assert.ok(d.querySelector('#left-col #btn-select-starred') === null || d.querySelector('#export-modal #btn-select-starred') === null, 'modal contains no quick-select grid');
        app.closeExportModal();

        // undeleted copy via real menu click
        d.getElementById('btn-download-menu').click();
        menu.querySelector('[data-mark-export="undeleted"][data-mode="copy"]').click();
        await sleep(30);
        const copiedUndeleted = w.__clipboardWrites[w.__clipboardWrites.length - 1] || '';
        assert.ok(copiedUndeleted.includes('现在开始生成完整的应用代码'), 'undeleted copy includes unmarked AI1');
        assert.ok(!copiedUndeleted.includes('用户未发此句_哨兵不存在'), 'sanity check string absent');

        app.openExportModal();
        const sepRadio = d.querySelector('input[name="opt-commentary"][value="separate"]');
        sepRadio.checked = true;
        sepRadio.dispatchEvent(new w.Event('change', { bubbles: true }));
        app.closeExportModal();

        const item = menu.querySelector('[data-mark-export="starred"][data-mode="copy"]');
        assert.ok(menu.hidden);
        menu.querySelector('[data-mark-export="starred"]').click();
        await sleep(30);
        const copied = w.__clipboardWrites[w.__clipboardWrites.length - 1] || '';
        assert.ok(copied.includes('现在开始生成完整的应用代码') || copied.includes('canvas_benchmark_dashboard'), 'starred AI1 content copied');
        assert.ok(!copied.includes('我不是让你只输出一个 HTML') && !copied.includes('测试一下你前端页面'), 'unstarred user prompts not copied in starred mode');
        assert.ok(menu.hidden, 'menu closes after item click');

        assert.strictEqual(JSON.stringify(ui.manualOverrides), overridesSnapshot, 'manualOverrides untouched after direct export');
        const marksAfter = JSON.stringify(Object.keys(w.localStorage).filter((k) => k.startsWith('chatArchive.marks')).sort().map((k) => [k, w.localStorage.getItem(k)]));
        assert.strictEqual(marksAfter, marksStorageSnapshot, 'persisted marks untouched by export');

        const okCopy = await app.runMarkExport('completed', 'copy');
        assert.strictEqual(okCopy, true);
        const copiedCompleted = w.__clipboardWrites[w.__clipboardWrites.length - 1] || '';
        assert.ok(copiedCompleted.includes('我不是让你只输出一个 HTML'), 'completed node np[2] copied via direct export');

        let lastDownload = '';
        w.HTMLAnchorElement.prototype.click = function () { lastDownload = this.download || ''; };
        const okMd = await app.runMarkExport('starred', 'md');
        assert.strictEqual(okMd, true, 'starred .md download succeeds');
        assert.ok(lastDownload.endsWith('.md'), 'mark .md filename ends with .md');
        const origZip = w.JSZip;
        w.JSZip = require(path.join(VIEWER_DIR, 'vendor/jszip.min.js'));
        let okZip = false, okUndeletedZip = false;
        try {
            okZip = await app.runMarkExport('starred', 'zip');
            okUndeletedZip = await app.runDownloadMenuItem('undeleted', 'zip');
        } finally { w.JSZip = origZip; }
        assert.strictEqual(okZip, true, 'starred .zip download succeeds');
        assert.strictEqual(okUndeletedZip, true, 'undeleted .zip direct download succeeds');
        assert.ok(lastDownload.endsWith('.zip'));
        assert.strictEqual(JSON.stringify(ui.manualOverrides), overridesSnapshot, 'manualOverrides still identical after copy/md/zip exports');
        dom.window.close();
    });

    await test('两阶段 postMessage：pending 占位、错误 sessionId 忽略、原位替换 media-slot 不动周边 DOM/滚动/勾选/marks、进度与另存 pending toast', async () => {
        const dom = createViewerDom('http://localhost:8070/');
        const w = dom.window, d = w.document;
        w.HTMLAnchorElement.prototype.click = function () { this.__clicked = true; };
        const app = w.ChatArchive.App;
        app.setExportOptions({ confirmDownloadName: false });
        const archive = loadSample1Raw();
        // Find user responseId from first turn to attach pending image via message_refs
        const convPre = w.ChatArchive.Adapters.parseArchive(archive).conversations[0];
        const npPre = nonProcVia(w, convPre);
        const userNode = npPre[0], userNode2 = npPre[2];
        const ref1 = `user:${userNode.id.slice('user:'.length)}`;
        const ref2 = `user:${userNode2.id.slice('user:'.length)}`;
        const pendingRec = (name, url, refs) => ({ filename: name, mime_type: 'image/png', size: 0, encoding: 'base64', data: '', origin: 'assistant_generated', status: 'pending', error: null, remote_url: url, message_refs: refs });
        archive.assets = archive.assets || {};
        archive.assets.asset_p1 = pendingRec('p1.png', 'https://lh3.googleusercontent.com/p1=s0', [ref1]);
        archive.assets.asset_p2 = pendingRec('p2.png', 'https://lh3.googleusercontent.com/p2=s0', [ref2]);

        const msg = (data) => w.dispatchEvent(new w.MessageEvent('message', { data, origin: 'http://localhost:8070' }));
        msg({ type: 'LOOMINARY_LOAD_DATA', sessionId: 'sess-two', data: { content: archive, filename: 'two-stage.json', sessionId: 'sess-two', deferredAssets: true, assetTotal: 2 } });
        assert.strictEqual(app._getState().state.activeSessionId, 'sess-two', 'LOAD_DATA sessionId recorded');

        const conv = app._getState().currentConv();
        const ui = app._getState().getConvUi(conv);
        ui.manualOverrides = { [npPre[1].id]: false };
        const ovSnap = JSON.stringify(ui.manualOverrides);
        const marksSnap = w.localStorage.getItem('chatArchive.marks.gemini') || JSON.stringify(Object.keys(w.localStorage).map((k) => [k, w.localStorage.getItem(k)]));

        showDetailNode(w, app, npPre[0].id);
        const slot1 = d.querySelector('[data-asset-slot="asset_p1"]');
        assert.ok(slot1 && slot1.querySelector('.asset-pending-image'), 'pending image compact placeholder rendered for asset_p1');
        assert.ok(slot1.querySelector('.asset-pending-badge') && slot1.querySelector('.asset-pending-badge').textContent === '离线转存中…', 'pending badge 离线转存中… shown');
        assert.ok(slot1.querySelector('.asset-pending-image img.msg-image'), 'pending image renders remote <img> inside compact placeholder');
        assert.ok(slot1.closest('.msg-image-gallery'), 'pending image lives inside msg-image-gallery');
        // Put an unrelated sibling sentinel inside the same container next to slot1 to verify it is never replaced
        const sentinel = d.createElement('span');
        sentinel.className = 'sentinel-marker';
        sentinel.textContent = 'keep-me';
        slot1.parentNode.insertBefore(sentinel, slot1);
        const pane = d.getElementById('reading-pane');
        pane.scrollTop = 77;

        // Wrong session update must be ignored
        msg({ type: 'LOOMINARY_ASSET_UPDATE', sessionId: 'wrong-session', updates: [{ assetId: 'asset_p1', record: Object.assign({}, archive.assets.asset_p1, { status: 'embedded', data: 'iVBORw0KGgo=' }) }] });
        assert.ok(slot1.querySelector('.asset-pending-image'), 'wrong sessionId ignored');

        // Correct partial update for asset_p1 only
        msg({
            type: 'LOOMINARY_ASSET_UPDATE', sessionId: 'sess-two',
            updates: [{ assetId: 'asset_p1', record: Object.assign({}, archive.assets.asset_p1, { status: 'embedded', encoding: 'base64', size: 8, data: 'iVBORw0KGgo=' }) }],
            progress: { done: 1, total: 2 }
        });
        const slot1After = d.querySelector('[data-asset-slot="asset_p1"]');
        assert.strictEqual(slot1After, slot1, 'same media-slot wrapper node preserved (not re-created)');
        assert.strictEqual(slot1.previousSibling, sentinel, 'adjacent DOM sibling reference identical');
        assert.ok(slot1.querySelector('img.msg-image'), 'pending placeholder replaced by embedded <img>');
        assert.strictEqual(slot1.querySelector('.asset-pending-image'), null);
        assert.strictEqual(slot1.querySelector('.asset-pending-badge'), null);
        assert.strictEqual(pane.scrollTop, 77, 'scrollTop untouched by slot patch');
        assert.strictEqual(conv.assets.asset_p2.status, 'pending', 'asset_p2 record still pending');
        assert.strictEqual(JSON.stringify(ui.manualOverrides), ovSnap, 'manualOverrides untouched by incremental update');

        // Save JSON while asset_p2 still pending -> toast mentions count and remote_url
        await app.downloadCurrentJson();
        const toastTxt = d.getElementById('toast').textContent;
        assert.ok(toastTxt.includes('1') && toastTxt.includes('remote_url'), `pending save toast mentions count and remote_url: ${toastTxt}`);

        // Switch to stream so both pending slots visible; patched asset_p1 must still be embedded and asset_p2 pending
        app.switchViewMode('stream');
        const streamSlot1 = d.querySelector('[data-asset-slot="asset_p1"]');
        const streamSlot2 = d.querySelector('[data-asset-slot="asset_p2"]');
        assert.ok(streamSlot1 && streamSlot1.querySelector('img.msg-image'), 'stream re-render keeps asset_p1 embedded image');
        assert.ok(streamSlot2 && streamSlot2.querySelector('.asset-pending-image'), 'asset_p2 still pending in stream view');

        // Complete asset_p2 (failed fallback) and LOOMINARY_ASSETS_DONE
        msg({
            type: 'LOOMINARY_ASSET_UPDATE', sessionId: 'sess-two',
            updates: [{ assetId: 'asset_p2', record: Object.assign({}, archive.assets.asset_p2, { status: 'failed', error: '403' }) }],
            progress: { done: 2, total: 2 }
        });
        assert.strictEqual(streamSlot2.querySelector('.asset-pending-image'), null, 'asset_p2 placeholder replaced after failed/final update');
        const origInfo = w.console.info;
        const infoLogs = [];
        w.console.info = (...args) => { infoLogs.push(args); };
        try {
            msg({ type: 'LOOMINARY_ASSETS_DONE', sessionId: 'sess-two', stats: { failed: 0, total: 2, diag: { winningGmMode: 'partition-origin' } } });
        } finally { w.console.info = origInfo; }
        assert.ok(infoLogs.some((a) => a[0] === '[ChatArchive] ASSETS_DONE' && a[1] && a[1].diag && a[1].diag.winningGmMode === 'partition-origin'), 'LOOMINARY_ASSETS_DONE logs [ChatArchive] ASSETS_DONE stats via console.info');
        const syncChip = d.getElementById('asset-sync-status');
        assert.strictEqual(syncChip.hidden, false);
        assert.ok(syncChip.textContent.includes('附件已同步完成') || syncChip.textContent.includes('附件同步完成'));
        assert.strictEqual(conv.rawSource.assets.asset_p1.status, 'embedded', 'rawSource.assets updated in place');
        assert.strictEqual(JSON.stringify(ui.manualOverrides), ovSnap, 'manualOverrides still untouched at completion');
        dom.window.close();
    });


    // ================= Round-6: 6 required assertion groups =================

    await test('Round6-1 CommonMark 数学扫描 + 本地 KaTeX：7 公式全渲染、\\, 与 \\\\[6pt] 零丢失、XSS 与 style/iframe 仍被拦', () => {
        const dom = createViewerDom('http://localhost:8070/');
        const w = dom.window, d = w.document;
        w.__mathXss = 0;
        const sample = [
            '公式一 $a\\,b = 1$ 结束。',
            '',
            '内联代码包住三反引号 ` ``` ` 后紧跟 $c^2$ 公式。',
            '',
            '公式三 $\\alpha + \\beta$。',
            '',
            '公式四 $E=mc^2$。',
            '',
            '公式五 $x \\in \\mathbb{R}$。',
            '',
            '公式六 $\\sum_{i=1}^n i$。',
            '',
            '$$\\begin{aligned} a &= b \\\\[6pt] c &= d\\,e \\end{aligned}$$',
            '',
            '```python',
            '$inside_fence$ 不应当渲染',
            '```',
            '',
            '<span style="color:red" onclick="window.__mathXss=1">带样式红字</span><iframe src="https://evil.example/x"></iframe><script>window.__mathXss=2<\/script>'
        ].join('\n');
        const convRaw = {
            archive_format: 'conversation-archive',
            metadata: { platform: 'chatgpt', conversation_id: 'katex_7_test', title: 'KaTeX七公式测试' },
            raw_snapshot: {},
            assets: {}
        };
        // Use native ChatGPT mapping wrapper for simple node construction
        const native = {
            title: 'KaTeX七公式测试',
            mapping: { u1: { id: 'u1', parent: null, children: [], message: { id: 'm1', author: { role: 'user' }, content: { content_type: 'text', parts: [sample] } } } }
        };
        const app = w.ChatArchive.App;
        assert.strictEqual(app.loadArchiveData(native, 'math7.json'), true);
        const katexEls = d.querySelectorAll('#reading-pane .md-content .katex');
        const mounted = d.querySelectorAll('#reading-pane .math-inline.katex-mounted, #reading-pane .math-display.katex-mounted');
        assert.strictEqual(mounted.length, 7, `exactly 7 formulas mounted with KaTeX, got ${mounted.length} (katex roots ${katexEls.length})`);
        assert.strictEqual(katexEls.length, 7, '7 .katex nodes rendered');
        const anns = Array.from(d.querySelectorAll('#reading-pane .md-content annotation')).map((el) => el.textContent).join('\n');
        assert.ok(anns.includes('\\,'), `\\, preserved in rendered TeX annotation, got: ${anns}`);
        assert.ok(anns.includes('\\\\[6pt]') || anns.includes('\\[6pt]'), `\\\\[6pt] preserved, got: ${JSON.stringify(anns)}`);
        assert.ok(Array.from(d.querySelectorAll('#reading-pane code')).some((c) => c.textContent.includes('```')), 'triple-backtick inline code preserved as code');
        assert.ok(Array.from(d.querySelectorAll('#reading-pane code')).some((c) => c.textContent.includes('$inside_fence$')), 'math inside fence left unrendered');
        assert.strictEqual(w.__mathXss, 0, 'no script or onclick executed');
        assert.strictEqual(d.querySelectorAll('#reading-pane .md-content iframe, #reading-pane .md-content script').length, 0, 'no iframe or script in message markdown');
        const userSpan = Array.from(d.querySelectorAll('#reading-pane .md-content span')).find((el) => el.textContent === '带样式红字');
        assert.ok(userSpan && !userSpan.hasAttribute('style') && !userSpan.hasAttribute('onclick'), 'FORBID_ATTR style still enforced on user markdown');
        assert.strictEqual(d.querySelectorAll('#reading-pane .md-content table[style], #reading-pane .md-content a[style]').length, 0, 'no user element style attributes survive');

        // Export keeps original $ / $$ source
        const conv = app._getState().currentConv();
        const md = w.ChatArchive.MarkdownBuilder.buildMarkdown(conv, {}).markdown;
        assert.ok(md.includes('$a\\,b = 1$'), 'export keeps inline $...$ with \\,');
        assert.ok(md.includes('\\\\[6pt]') || md.includes('\\[6pt]'), 'export keeps display linebreak');
        assert.ok(md.includes('$$'), 'export keeps $$ delimiters');
        dom.window.close();
    });

    await test('Round6-2 本地 Prism：正文/源码态/code_exec 高亮、>100k 跳过、不污染 iframe.srcdoc 且亮暗主题 CSS 存在', () => {
        const dom = createViewerDom('http://localhost:8070/');
        const w = dom.window, d = w.document;
        const pyCode = Array.from({ length: 14 }, (_, i) => `def fn_${i}(x): return x + ${i} # comment`).join('\n');
        const jsCode = 'const answer = 42; // note\nfunction greet(name) { return `hi ${name}`; }';
        const htmlSnippet = '<div class="box"><style>.box{color:#333}</style></div>\n' + Array.from({ length: 6 }, (_, i) => `<!-- line ${i} -->`).join('\n');
        const fullHtml = '<!DOCTYPE html>\n<html><head><title>P</title></head><body><script>const x = 1;</scr' + 'ipt></body></html>\n' + Array.from({ length: 12 }, (_, i) => `<p>l${i}</p>`).join('\n');
        const longLine = 'x = 1\n'.repeat(1) + 'a'.repeat(100001);
        const text = `前段\n\n\`\`\`python\n${pyCode}\n\`\`\`\n\n\`\`\`js\n${jsCode}\n\`\`\`\n\n\`\`\`html\n${htmlSnippet}\n\`\`\`\n\n\`\`\`html\n${fullHtml}\n\`\`\`\n\n\`\`\`python\n${longLine}\n\`\`\``;
        const native = { title: 'Prism 测试', mapping: { u1: { id: 'u1', parent: null, children: [], message: { id: 'm1', author: { role: 'user' }, content: { content_type: 'text', parts: [text] } } } } };
        const app = w.ChatArchive.App;
        app.loadArchiveData(native, 'prism.json');
        // Append code_exec card via block injection on node
        const conv = app._getState().currentConv();
        const node = conv.nodesById.get('u1');
        node.blocks.push({ type: 'code_exec', language: 'typescript', mode: 'reference', content: 'interface User { id: number; name: string; }\nconst u: User = { id: 1, name: "a" };' });
        showDetailNode(w, app, node.id);
        const mdWraps = Array.from(d.querySelectorAll('#reading-pane .code-wrap'));
        assert.ok(mdWraps.length >= 4, 'code wraps built');
        const pyPre = mdWraps.find((el) => el.textContent.includes('def fn_0'))?.querySelector('pre');
        assert.ok(pyPre && pyPre.classList.contains('prism-code') && pyPre.querySelector('.token.keyword'), 'python pre highlighted with keyword tokens');
        const jsPre = mdWraps.find((el) => el.textContent.includes('const answer'))?.querySelector('pre');
        assert.ok(jsPre && jsPre.querySelector('.token.string'), 'js pre has string tokens');

        // HTML snippet default source mode: srcPre in pair should be highlighted and no iframe
        const htmlWraps = mdWraps.filter((el) => el.dataset.previewMode !== undefined);
        const snippetWrap = htmlWraps.find((el) => el.textContent.includes('class="box"'));
        assert.strictEqual(snippetWrap.dataset.previewMode, 'source');
        const snippetPre = snippetWrap.querySelector('pre.prism-code');
        assert.ok(snippetPre && snippetPre.querySelector('.token.tag'), 'HTML source pre highlighted with tag tokens');

        // Full HTML default preview: iframe.srcdoc must never contain Prism token spans, and switching to source highlights srcPre
        const fullWrap = htmlWraps.find((el) => el.textContent.includes('<title>P</title>'));
        assert.strictEqual(fullWrap.dataset.previewMode, 'preview');
        const iframe = fullWrap.querySelector('iframe.artifact-iframe');
        assert.ok(iframe && iframe.srcdoc.includes('<title>P</title>'));
        assert.ok(!iframe.srcdoc.includes('class="token'), 'iframe srcdoc untouched by Prism');
        assert.strictEqual(fullWrap.querySelector('iframe').contentDocument?.querySelectorAll('.token').length || 0, 0, 'sandbox iframe DOM has no prism tokens');
        fullWrap.querySelector('.code-preview-toggle').click();
        assert.strictEqual(fullWrap.dataset.previewMode, 'source');
        assert.ok(fullWrap.querySelector('.html-source-host pre.prism-code .token.tag'), 'source-mode pre highlighted after toggle');

        // >100k chars skipped
        const longWrap = mdWraps.find((el) => el.textContent.includes('aaaaa'));
        assert.ok(longWrap && !longWrap.querySelector('pre.prism-code') && !longWrap.querySelector('.token'), '>100,000 char block skipped by Prism');

        // code_exec block
        const execPre = d.querySelector('#reading-pane .code-exec-card pre.prism-code');
        assert.ok(execPre && execPre.querySelector('.token.keyword'), 'code_exec block highlighted');

        const css = fs.readFileSync(path.join(VIEWER_DIR, 'style.css'), 'utf8');
        assert.ok(css.includes('pre.prism-code .token.keyword') && css.includes('[data-theme="light"] pre.prism-code .token.keyword'), 'dark & light Prism theme rules present');
        assert.ok(/::-webkit-scrollbar-track[^{]*\{[^}]*background:\s*var\(--bg-code\)/s.test(css) || css.includes('--bg-code'), 'scrollbar track styled with code bg');
        dom.window.close();
    });

    await test('Round6-3 Carousel 缩略图+灯箱原图+Esc、Timeline 与 Sequence 圆徽 DOM 与 GFM 导出双端一致', async () => {
        const dom = createViewerDom('http://localhost:8070/');
        const w = dom.window, d = w.document;
        const app = w.ChatArchive.App;
        app.setExportOptions({ confirmDownloadName: false });
        app.loadArchiveData(loadSample1Raw(), 'sample1.json');
        const conv = app._getState().currentConv();
        const ai2 = nonProcVia(w, conv)[3];
        showDetailNode(w, app, ai2.id);

        const car = d.querySelector('#reading-pane .gem-carousel');
        assert.ok(car, 'carousel structured card rendered');
        assert.ok(car.querySelector('.gem-carousel-track'), 'horizontal track present');
        assert.ok(car.querySelector('.carousel-prev') && car.querySelector('.carousel-next'), 'overflow nav buttons present');
        const itemsDom = Array.from(car.querySelectorAll('.gem-carousel-item'));
        assert.strictEqual(itemsDom.length, 4, '4 carousel items rendered as cards');
        car.querySelector('.carousel-next').click();

        const bCar = ai2.blocks.find((b) => b.type === 'carousel');
        const thumbIdx = bCar.items.findIndex((it) => it.thumbUrl && it.thumbUrl !== it.url);
        if (thumbIdx >= 0) {
            const cardEl = itemsDom[thumbIdx];
            const img = cardEl.querySelector('img');
            assert.strictEqual(img.getAttribute('src'), bCar.items[thumbIdx].thumbUrl, 'thumbUrl preferred for carousel display');
            img.dispatchEvent(new w.Event('error'));
            assert.strictEqual(img.src, bCar.items[thumbIdx].url, 'onerror falls back to original url');
            cardEl.querySelector('.gem-carousel-img-btn').click();
        } else {
            itemsDom[0].querySelector('.gem-carousel-img-btn').click();
        }
        assert.strictEqual(d.getElementById('lightbox').hidden, false, 'click opens lightbox');
        const firstUrl = thumbIdx >= 0 ? bCar.items[thumbIdx].url : bCar.items[0].url;
        assert.strictEqual(d.getElementById('lightbox-img').src, firstUrl, 'lightbox loads original high-res url');
        assert.ok(!d.getElementById('lightbox-img').src.includes('encrypted-tbn') || !bCar.items[thumbIdx].thumbUrl.includes('encrypted-tbn'), 'lightbox does not use encrypted-tbn thumb');
        assert.strictEqual(d.getElementById('lightbox-orig-link').href, firstUrl, 'lightbox original link points to url');
        d.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        assert.strictEqual(d.getElementById('lightbox').hidden, true, 'Escape closes lightbox');

        // Timeline
        const tl = d.querySelector('#reading-pane .gem-timeline');
        assert.ok(tl && tl.querySelectorAll('.gem-timeline-item').length === ai2.blocks.find((b) => b.type === 'timeline').items.length, 'timeline items rendered');
        assert.ok(tl.querySelector('.gem-timeline-time').textContent.includes('1991'), 'time badge rendered');
        assert.ok(tl.querySelector('.gem-timeline-rail') && tl.querySelector('.gem-timeline-title'), 'rail dot and bold title rendered');
        assert.ok(tl.querySelector('.gem-timeline-body code') || tl.querySelector('.gem-timeline-title code'), 'inline markdown code rendered in timeline');

        // Sequence
        const seq = d.querySelector('#reading-pane .gem-sequence');
        assert.ok(seq, 'sequence rendered');
        assert.deepStrictEqual(Array.from(seq.querySelectorAll('.gem-seq-num')).map((n) => n.textContent), ['1', '2', '3', '4'], '1-4 numbered badges');
        assert.ok(seq.querySelector('.gem-seq-subtitle') && seq.querySelector('.gem-seq-content code'), 'subtitle and inline code in sequence body');

        // GFM export
        const md = w.ChatArchive.MarkdownBuilder.buildMarkdown(conv, { includeArtifactContent: true }).markdown;
        const marked = w.marked;
        const html = marked.parse(md, { gfm: true, breaks: false });
        assert.ok(!md.includes('<Carousel') && !md.includes('<Sequence'), 'no JSX tags in markdown export');
        if (bCar.items[thumbIdx >= 0 ? thumbIdx : 0].thumbUrl !== firstUrl) {
            assert.ok(!md.includes(bCar.items[thumbIdx >= 0 ? thumbIdx : 0].thumbUrl), 'markdown export does not use thumb url');
        }
        // Find single <ol> containing sequence titles with 4 li and no start attr
        const tmp = d.createElement('div');
        tmp.innerHTML = html;
        const ols = Array.from(tmp.querySelectorAll('ol')).filter((ol) => ol.textContent.includes('读取流式响应分块'));
        assert.strictEqual(ols.length, 1, 'sequence renders as one contiguous <ol>');
        assert.strictEqual(ols[0].querySelectorAll(':scope > li').length, 4, '4 list items inside single <ol>');
        assert.strictEqual(ols[0].getAttribute('start'), null, 'no start attribute needed');
        dom.window.close();
    });

    await test('Round6-4 产物徽章、内联改名持久化、命名规则下拉与下载前确认浮层（Enter/Esc/记住）', async () => {
        const dom = createViewerDom('http://localhost:8070/');
        const w = dom.window, d = w.document;
        let lastDownload = '';
        w.HTMLAnchorElement.prototype.click = function () { lastDownload = this.download || ''; };
        const app = w.ChatArchive.App;
        app.setExportOptions({ confirmDownloadName: false });
        app.loadArchiveData(loadSample1Raw(), 'sample1.json');
        const conv = app._getState().currentConv();
        const ai2 = nonProcVia(w, conv)[3];
        ai2.blocks.push({ type: 'artifact', artifactId: 'rt_a', title: '同名深海卡片', filename: 'orig_deep.html', language: 'html', content: '<!DOCTYPE html><html><body>A</body></html>' });
        ai2.blocks.push({ type: 'artifact', artifactId: 'rt_b', title: '同名深海卡片', filename: 'orig_deep.html', language: 'html', content: '<!DOCTYPE html><html><body>B</body></html>' });
        showDetailNode(w, app, ai2.id);

        const findCard = (aid) => d.querySelector(`.artifact-card[data-artifact-id="${aid}"]`);
        const c1 = findCard('rt_a'), c2 = findCard('rt_b');
        assert.strictEqual(c1.querySelector('.artifact-badge').textContent, 'HTML', 'HTML badge shown');
        assert.strictEqual(c1.querySelector('.artifact-title').textContent, '同名深海卡片', 'pure title without Canvas 代码 prefix');
        assert.ok(!c1.querySelector('.artifact-title').textContent.includes('·'));

        // Inline rename via button click + Enter
        const fnBtn1 = c1.querySelector('button.artifact-filename');
        assert.ok(fnBtn1, 'filename is clickable button');
        fnBtn1.click();
        const input = c1.querySelector('input.artifact-rename-input');
        assert.ok(input, 'inline rename input opened');
        input.value = '我的深海定制.html';
        input.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        assert.strictEqual(c1.querySelector('button.artifact-filename').textContent, '我的深海定制.html', 'manual name shown on card');
        assert.ok((w.localStorage.getItem('chatArchive.artifactNames.v1') || '').includes('我的深海定制.html'), 'manual name persisted in localStorage');
        assert.strictEqual(app._getState().getConvUi(conv).artifactNames['rt_a'], '我的深海定制.html');

        // Naming rule: original vs title vs conv_title collision _2
        app.openExportModal();
        const sel = d.getElementById('artifact-naming-rule');
        assert.strictEqual(sel.value, 'original');
        sel.value = 'title';
        sel.dispatchEvent(new w.Event('change', { bubbles: true }));
        app.closeExportModal();
        const freshFn1 = () => findCard('rt_a').querySelector('button.artifact-filename').textContent;
        const freshFn2 = () => findCard('rt_b').querySelector('button.artifact-filename').textContent;
        assert.strictEqual(freshFn1(), '我的深海定制.html', 'manual name wins over rule');
        assert.strictEqual(freshFn2(), '同名深海卡片.html', 'title rule for non-overridden card');

        app.openExportModal();
        sel.value = 'conv_title';
        sel.dispatchEvent(new w.Event('change', { bubbles: true }));
        app.closeExportModal();
        assert.ok(freshFn2().includes('同名深海卡片') && freshFn2() !== freshFn1(), 'conv_title rule applied to non-overridden card');


        // Reload archive with fresh convUi -> persisted manual name still applied from localStorage
        app.loadArchiveData(loadSample1Raw(), 'sample1.json');
        const conv2 = app._getState().currentConv();
        conv2.nodesById.get(ai2.id).blocks.push({ type: 'artifact', artifactId: 'rt_a', title: '同名深海卡片', filename: 'orig_deep.html', language: 'html', content: '<!DOCTYPE html><html><body>A</body></html>' });
        showDetailNode(w, app, conv2.nodesById.get(ai2.id).id);
        assert.strictEqual(d.querySelector('.artifact-card[data-artifact-id="rt_a"] button.artifact-filename').textContent, '我的深海定制.html', 'manual name survives reload via localStorage');

        // Confirm popover: Esc cancels, Enter confirms, remember turns off setting
        app.setExportOptions({ confirmDownloadName: true });
        c1.querySelector('.artifact-download-btn')?.click();
        // c1 is stale DOM after reload; re-query fresh card button
        const freshCard = d.querySelector('.artifact-card[data-artifact-id="rt_a"]');
        if (d.getElementById('name-confirm-modal').hidden) freshCard.querySelector('.artifact-download-btn').click();
        assert.strictEqual(d.getElementById('name-confirm-modal').hidden, false, 'confirm popover opens by default');
        await sleep(10);
        const popInput = d.getElementById('name-confirm-input');
        assert.strictEqual(popInput.value, '我的深海定制.html', 'popover prefilled with computed/manual name');
        assert.ok(popInput.selectionStart === 0 && popInput.selectionEnd === popInput.value.lastIndexOf('.'), 'stem selected (excluding extension)');

        lastDownload = '';
        d.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        assert.strictEqual(d.getElementById('name-confirm-modal').hidden, true, 'Esc closes popover');
        assert.strictEqual(lastDownload, '', 'Esc cancels download');

        // Reopen and confirm via Enter
        freshCard.querySelector('.artifact-download-btn').click();
        popInput.value = '浮层改名确认.html';
        popInput.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        await sleep(10);
        assert.strictEqual(d.getElementById('name-confirm-modal').hidden, true, 'Enter closes popover');
        assert.strictEqual(lastDownload, '浮层改名确认.html', 'Enter triggers download with entered name');

        // Remember checkbox disables setting and syncs settings modal checkbox
        app.setExportOptions({ confirmDownloadName: true });
        freshCard.querySelector('.artifact-download-btn').click();
        assert.strictEqual(d.getElementById('name-confirm-modal').hidden, false);
        d.getElementById('name-confirm-remember').checked = true;
        d.getElementById('name-confirm-ok').click();
        await sleep(10);
        assert.strictEqual(app._getState().state.settings.confirmDownloadName, false, 'remember unchecks confirm setting');
        assert.strictEqual(d.getElementById('opt-confirm-download-name').checked, false, 'settings modal checkbox synced');
        assert.ok(JSON.parse(w.localStorage.getItem('chatArchive.exportSettings.v2')).confirmDownloadName === false, 'setting persisted');
        dom.window.close();
    });

    await test('Round6-5 顶栏无损直复制/直下载全部未删（S1 口径遵循 commentary omit 且不看 manualOverrides）', async () => {
        const dom = createViewerDom('http://localhost:8070/');
        const w = dom.window, d = w.document;
        let lastDownload = '';
        w.HTMLAnchorElement.prototype.click = function () { lastDownload = this.download || ''; };
        const app = w.ChatArchive.App;
        app.setExportOptions({ confirmDownloadName: false, commentaryMode: 'omit' });
        app.loadArchiveData(loadFixture('chatgpt-archive-sample.json'), 'cg.json');
        const conv = app._getState().currentConv();
        const nodes = w.ChatArchive.MarkdownBuilder.getCandidateMessageNodes(conv, { scope: 'current', branchSelection: {} });
        const nonCommentary = nodes.filter((n) => n.kind !== 'commentary' && !n.isCommentary);
        const comm = nodes.find((n) => n.kind === 'commentary' || n.isCommentary);
        assert.ok(comm, 'fixture has commentary node');
        app.toggleMessageMark(nonCommentary[0].id, 'deleted', true);
        app.toggleMessageMark(nonCommentary[1].id, 'starred', true);
        const ui = app._getState().getConvUi(conv);
        for (const n of nodes) ui.manualOverrides[n.id] = false; // uncheck everything manually
        const ovSnap = JSON.stringify(ui.manualOverrides);

        // undeleted count = nonCommentary count minus the 1 deleted node
        const expectedUndeleted = nonCommentary.length - 1;
        d.getElementById('btn-download-menu').click();
        assert.strictEqual(d.querySelector('#download-menu [data-mark-count="undeleted"]').textContent, `(${expectedUndeleted})`, `undeleted count ${expectedUndeleted}`);
        d.querySelector('#download-menu [data-mark-export="undeleted"][data-mode="copy"]').click();
        await sleep(20);
        const md = w.__clipboardWrites[w.__clipboardWrites.length - 1] || '';
        assert.ok(md.length > 50, 'undeleted markdown copied despite all manualOverrides=false');
        assert.ok(!md.includes(comm.rawText.slice(0, 12)), 'commentary omitted when commentaryMode=omit');
        assert.ok(!md.includes(w.ChatArchive.MarkdownBuilder.buildMarkdown(conv, { exactSelectedNodes: true, selectedNodeIds: new Set([nonCommentary[0].id]), manualOverrides: null }).markdown.trim()), 'deleted node excluded from undeleted');
        assert.strictEqual(JSON.stringify(ui.manualOverrides), ovSnap, 'manualOverrides untouched by undeleted copy');

        // commentaryMode=separate -> commentary included in undeleted
        app.setExportOptions({ commentaryMode: 'separate', confirmDownloadName: false });
        await app.runMarkExport('undeleted', 'copy');
        const mdSep = w.__clipboardWrites[w.__clipboardWrites.length - 1] || '';
        assert.ok(mdSep.includes(comm.rawText.slice(0, 12)), 'commentary included when commentaryMode=separate');
        app.setExportOptions({ commentaryMode: 'omit', confirmDownloadName: false });

        // Download menu DOM clicks for undeleted .md and starred .zip
        w.JSZip = require(path.join(VIEWER_DIR, 'vendor/jszip.min.js'));
        d.getElementById('btn-download-menu').click();
        d.querySelector('#download-menu [data-dl-export="undeleted"][data-dl-format="md"]').click();
        await sleep(20);
        assert.ok(lastDownload.endsWith('.md'), 'download menu undeleted .md triggered');
        d.getElementById('btn-download-menu').click();
        d.querySelector('#download-menu [data-dl-export="starred"][data-dl-format="zip"]').click();
        await sleep(120);
        assert.ok(lastDownload.endsWith('.zip'), 'download menu starred .zip triggered');
        assert.strictEqual(JSON.stringify(ui.manualOverrides), ovSnap, 'manualOverrides untouched by direct downloads');
        dom.window.close();
    });

    await test('Round6-6 updateAssetSyncStatus 离开 pending 收尾不卡旧进度、失败卡层级与 LOOMINARY_RETRY_ASSET 跨窗消息往返', async () => {
        const dom = createViewerDom('http://localhost:8070/');
        const w = dom.window, d = w.document;
        const sentToOpener = [];
        const fakeOpener = {
            closed: false,
            postMessage(msg, origin) {
                sentToOpener.push({ msg, origin });
                if (msg.type === 'LOOMINARY_RETRY_ASSET' && msg.assetId === 'asset_r1') {
                    setTimeout(() => {
                        w.dispatchEvent(new w.MessageEvent('message', {
                            origin,
                            data: {
                                type: 'LOOMINARY_ASSET_UPDATE',
                                sessionId: msg.sessionId,
                                updates: [{ assetId: 'asset_r1', record: { filename: 'r1.pdf', mime_type: 'application/pdf', size: 10, encoding: 'base64', data: 'UERGREFUQQ==', status: 'embedded', error: null, remote_url: 'https://contribution.usercontent.google.com/download?c=r1', message_refs: [] } }]
                            }
                        }));
                    }, 10);
                }
            }
        };
        Object.defineProperty(w, 'opener', { configurable: true, value: fakeOpener });

        const pendingRec = (name, url) => ({ filename: name, mime_type: 'application/pdf', size: 0, encoding: 'base64', data: '', origin: 'code_generated', status: 'pending', error: null, remote_url: url, message_refs: [] });
        const convArchive = loadSample1Raw();
        convArchive.assets = Object.assign({}, convArchive.assets, {
            asset_r1: pendingRec('r1.pdf', 'https://contribution.usercontent.google.com/download?c=r1'),
            asset_r2: pendingRec('r2.pdf', 'https://contribution.usercontent.google.com/download?c=r2')
        });
        const app = w.ChatArchive.App;
        app.setExportOptions({ confirmDownloadName: false });
        const msg = (data, origin) => w.dispatchEvent(new w.MessageEvent('message', { data, origin: origin || 'https://gemini.google.com' }));
        msg({ type: 'LOOMINARY_LOAD_DATA', sessionId: 'sess-retry-1', data: { content: convArchive, filename: 'retry.json', sessionId: 'sess-retry-1', deferredAssets: true, assetTotal: 2 } });
        assert.strictEqual(app._getState().state.activeSessionId, 'sess-retry-1');
        assert.strictEqual(app._getState().state.openerOrigin, 'https://gemini.google.com', 'opener origin recorded from LOAD_DATA');

        const conv = app._getState().currentConv();
        const someNode = nonProcVia(w, conv)[1]; // assistant reply node
        someNode.blocks = someNode.blocks || [];
        someNode.blocks.push({ type: 'attachment', assetId: 'asset_r1', filename: 'r1.pdf', remoteUrl: 'https://contribution.usercontent.google.com/download?c=r1', status: 'pending' });
        someNode.blocks.push({ type: 'attachment', assetId: 'asset_r2', filename: 'r2.pdf', remoteUrl: 'https://contribution.usercontent.google.com/download?c=r2', status: 'pending' });
        showDetailNode(w, app, someNode.id);

        assert.ok(d.getElementById('asset-sync-status').textContent.includes('后台下载'), 'status shows background download while pending');
        // Two updates arrive, all assets leave pending, NO ASSETS_DONE sent
        msg({ type: 'LOOMINARY_ASSET_UPDATE', sessionId: 'sess-retry-1', updates: [{ assetId: 'asset_r1', record: Object.assign({}, convArchive.assets.asset_r1, { status: 'failed', error: '下载超时（25 秒）' }) }], progress: { done: 1, total: 2 } });
        msg({ type: 'LOOMINARY_ASSET_UPDATE', sessionId: 'sess-retry-1', updates: [{ assetId: 'asset_r2', record: Object.assign({}, convArchive.assets.asset_r2, { status: 'embedded', encoding: 'base64', size: 5, data: 'aGVsbG8=' }) }], progress: { done: 2, total: 2 } });

        const statusEl = d.getElementById('asset-sync-status');
        assert.strictEqual(statusEl.hidden, false);
        assert.ok(!/\d+\/\d+/.test(statusEl.textContent), `no stale done/total ratio stuck: ${statusEl.textContent}`);
        assert.ok(statusEl.textContent.includes('未内嵌 1'), 'summary reports 1 unembedded item');

        // Failed card hierarchy
        const failedCard = d.querySelector('.attachment-card.is-failed[data-asset-id="asset_r1"]') || Array.from(d.querySelectorAll('.attachment-card.is-failed')).find((el) => el.textContent.includes('r1.pdf'));
        assert.ok(failedCard, 'failed attachment card rendered with is-failed');
        const muted = failedCard.querySelector('.attachment-meta-failed');
        assert.strictEqual(muted.textContent, '未离线内嵌（下载超时（25 秒））', 'failed card meta directly displays short error reason');
        assert.ok(muted.title.includes('下载超时') && muted.title.includes('请检查 Tampermonkey 跨域权限是否已允许'), 'error and Tampermonkey permission hint in title');
        const origLink = failedCard.querySelector('.attachment-open-orig');
        assert.ok(origLink && origLink.textContent === '下载/查看原文件' && origLink.href.includes('contribution.usercontent.google.com'), 'primary action is download/view original link');
        const retryBtn = failedCard.querySelector('.attachment-retry-btn');
        assert.ok(retryBtn && retryBtn.textContent === '重试内嵌');

        // Click retry -> LOOMINARY_RETRY_ASSET posted to openerOrigin -> LOOMINARY_ASSET_UPDATE back -> in-place embedded card
        retryBtn.click();
        assert.strictEqual(sentToOpener.length, 1, 'one retry message posted to opener');
        assert.strictEqual(JSON.stringify(sentToOpener[0].msg), JSON.stringify({ type: 'LOOMINARY_RETRY_ASSET', sessionId: 'sess-retry-1', assetId: 'asset_r1' }));
        assert.strictEqual(sentToOpener[0].origin, 'https://gemini.google.com', 'postMessage uses exact targetOrigin, never *');
        assert.ok(d.querySelector('.attachment-retry-btn').textContent.includes('重试中'), 'button shows retrying state immediately');
        await sleep(40);
        const slotAfter = d.querySelector('[data-asset-slot="asset_r1"]');
        assert.ok(slotAfter && slotAfter.querySelector('.attachment-card:not(.is-failed)'), 'failed card replaced in place by embedded card');
        assert.ok(slotAfter.textContent.includes('已内嵌'), 'slot reports embedded after retry round trip');
        assert.strictEqual(app._getState().state.retryingAssetIds.has('asset_r1'), false, 'retrying flag cleared');

        // Opener closed branch -> toast guidance, no message sent
        fakeOpener.closed = true;
        const okRetryClosed = app.retryAssetInBackground('asset_r2');
        assert.strictEqual(okRetryClosed, false);
        assert.strictEqual(sentToOpener.length, 1, 'no postMessage when opener closed');
        assert.ok(d.getElementById('toast').textContent.includes('原采集页已关闭'), 'toast explains opener closed');
        dom.window.close();
    });


    await test('StageA 专项：思考导出置顶 Markdown、codeWrap 全局同步换行、勾选不抹除 deleted、整条标题头折叠与铅笔重命名', () => {
        const dom = createViewerDom('http://localhost:8070/');
        const w = dom.window, d = w.document;
        const app = w.ChatArchive.App;
        app.setExportOptions({ confirmDownloadName: false, includeThinking: true, includeTools: false, codeWrap: true });

        // Load sample with process steps
        app.loadArchiveData(loadFixture('chatgpt-archive-sample.json'), 'cg.json');
        app.jumpToNode('a1_main');
        const conv = app._getState().currentConv();
        const aiNode = conv.nodesById.get('a1_main');

        // 1) Markdown export process steps before formal body
        const md = w.ChatArchive.MarkdownBuilder.buildMarkdown(conv, app._getState().state.settings).markdown;
        const procIdx = md.search(/思考|过程|步骤|拆解/);
        assert.ok(procIdx > -1, 'process export content present when includeThinking=true');
        // Direct unit check on renderNodeBody order via buildMarkdown for single selected node:
        const mdSingle = w.ChatArchive.MarkdownBuilder.buildMarkdown(conv, { includeThinking: true, includeTools: true, includeArtifactContent: false, manualOverrides: null, selectedNodeIds: new Set(['a1_main']), exactSelectedNodes: true }).markdown;
        const bodySnippet = (aiNode.rawText || '').replace(/\s+/g, ' ').slice(0, 18);
        if (bodySnippet) {
            const bIdx = mdSingle.replace(/\s+/g, ' ').indexOf(bodySnippet);
            const pIdx = mdSingle.replace(/\s+/g, ' ').indexOf('步骤');
            if (pIdx > -1 && bIdx > -1) assert.ok(pIdx < bIdx, `process section index ${pIdx} before body index ${bIdx}`);
        }

        // Stream DOM: .stream-process before content blocks and default closed
        app.switchViewMode('stream');
        app.jumpToNode('a1_main');
        const streamItem = d.querySelector('#reading-pane .stream-item[data-node-id="a1_main"]');
        const sp = streamItem.querySelector('.stream-process');
        assert.ok(sp && !sp.open, 'stream process details present & closed');
        assert.strictEqual(sp.nextElementSibling !== null, true, 'content follows process details in stream');

        // 2) codeWrap global linked toggle across markdown pre, code_exec pre, HTML source pre
        const native = { title: '换行测试', mapping: { u1: { id: 'u1', parent: null, children: [], message: { id: 'm1', author: { role: 'user' }, content: { content_type: 'text', parts: ['```python\n' + Array.from({length: 14}, (_, i) => `print(${i}) # ${'超长中文注释'.repeat(20)}`).join('\n') + '\n```'] } } } } };
        app.loadArchiveData(native, 'wrap.json');
        const node1 = app._getState().currentConv().nodesById.get('u1');
        node1.blocks.push({ type: 'code_exec', language: 'python', mode: 'reference', content: 'print("exec")' });
        if (app._getState().state.viewMode !== 'detail') app.switchViewMode('detail');
        app.jumpToNode('u1');
        const wrapPres = d.querySelectorAll('#reading-pane pre.code-wrapable');
        assert.ok(wrapPres.length >= 2, 'both markdown code pre and code_exec pre marked code-wrapable');
        assert.ok(Array.from(wrapPres).every((p) => p.classList.contains('is-wrapped')), 'default codeWrap=true applies is-wrapped to all');
        const wrapBtns = d.querySelectorAll('#reading-pane button.code-wrap-btn');
        assert.ok(wrapBtns.length >= 2, 'wrap toggle button on both code card types');
        wrapBtns[0].click();
        assert.strictEqual(app._getState().state.settings.codeWrap, false, 'clicking one wrap button flips global codeWrap');
        assert.ok(Array.from(d.querySelectorAll('pre.code-wrapable')).every((p) => !p.classList.contains('is-wrapped')), 'all code blocks unwrapped simultaneously');
        assert.ok(Array.from(d.querySelectorAll('button.code-wrap-btn')).every((b) => b.getAttribute('aria-pressed') === 'false'), 'all wrap buttons unhighlighted');
        assert.strictEqual(JSON.parse(w.localStorage.getItem('chatArchive.exportSettings.v2')).codeWrap, false, 'codeWrap persisted to localStorage');
        const wrapBtns2 = d.querySelectorAll('#reading-pane button.code-wrap-btn');
        wrapBtns2[wrapBtns2.length - 1].click();
        assert.strictEqual(app._getState().state.settings.codeWrap, true, 'clicking another block wrap button restores wrap');
        assert.ok(Array.from(d.querySelectorAll('pre.code-wrapable')).every((p) => p.classList.contains('is-wrapped')));
        const css = fs.readFileSync(path.join(VIEWER_DIR, 'style.css'), 'utf8');
        assert.ok(/pre\.code-wrapable\.is-wrapped\s*\{[^}]*white-space:\s*pre-wrap;\s*overflow-wrap:\s*anywhere;\s*word-break:\s*break-word;\s*overflow-x:\s*hidden;/s.test(css), 'wrapped CSS rule has exact required properties');

        // 3) Mark deleted -> manual checkbox never erases it; reading pane collapses body
        app.toggleMessageMark('u1', 'deleted', true);
        assert.strictEqual(app._getState().getConvUi(app._getState().currentConv()).manualOverrides.u1, false, 'marking deleted forces override false');
        const cbRow = d.querySelector('#msg-list .msg-selectable[data-node-id="u1"] input.row-check');
        cbRow.checked = true;
        cbRow.dispatchEvent(new w.Event('change', { bubbles: true }));
        assert.strictEqual(convMarksDeleted(app), true, 'manual check on deleted row leaves deleted flag intact');
        function convMarksDeleted(a) { return a._getState().currentConv().marks.messages.u1.deleted; }
        app.jumpToNode('u1');
        const delDet = d.querySelector('.detail-card.is-marked-deleted .deleted-content-details');
        assert.ok(delDet && !delDet.open, 'deleted message body wrapped in collapsed details in reading pane');

        // 4) Whole title header click collapse & conv-mark isolation & pencil rename & double-click cancel
        const infoBody = d.getElementById('info-card-body');
        const beforeCollapsed = infoBody.hidden;
        d.getElementById('conv-title-text').click();
        assert.strictEqual(infoBody.hidden, !beforeCollapsed, 'clicking static title text toggles info card collapse');
        assert.strictEqual(d.querySelector('.left-compact-links').closest('#info-card-body').hidden, infoBody.hidden, 'batch compact links hide with info card body');
        d.querySelector('#info-card .info-title-row').dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
        assert.strictEqual(infoBody.hidden, beforeCollapsed, 'clicking header row again restores collapse state');

        // Conv mark click must NOT toggle collapse
        const collapsedBeforeMark = infoBody.hidden;
        d.getElementById('conv-mark-starred').click();
        assert.strictEqual(infoBody.hidden, collapsedBeforeMark, 'conv mark click isolated from header collapse');
        assert.strictEqual(d.querySelector('.conv-mark-btn').title.includes('标记整篇会话（用于总库筛选）'), true);

        // Pencil rename -> Enter commits, does not change collapse state
        const collapsedBeforeRename = infoBody.hidden;
        d.getElementById('btn-rename-title').click();
        assert.strictEqual(infoBody.hidden, collapsedBeforeRename, 'pencil click does not collapse card');
        const tIn = d.getElementById('conv-title-input');
        assert.strictEqual(tIn.hidden, false);
        tIn.value = '铅笔重命名标题';
        tIn.dispatchEvent(new w.Event('input', { bubbles: true }));
        tIn.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        assert.strictEqual(tIn.hidden, true);
        assert.strictEqual(d.getElementById('conv-title-text').textContent, '铅笔重命名标题');

        // Double-click title enters edit; Escape cancels without collapse change
        const colBeforeDbl = infoBody.hidden;
        d.getElementById('conv-title-text').dispatchEvent(new w.MouseEvent('dblclick', { bubbles: true }));
        assert.strictEqual(tIn.hidden, false, 'dblclick enters rename edit');
        tIn.value = '不该生效的名字';
        tIn.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        assert.strictEqual(d.getElementById('conv-title-text').textContent, '铅笔重命名标题', 'Escape cancels rename');
        assert.strictEqual(infoBody.hidden, colBeforeDbl, 'dblclick edit did not leave collapse changed');

        dom.window.close();
    });


    await test('StageB 总库首页：默认空库引导、多会话数组拆分入库、筛选/星标/删除隐藏、打开会话与回写同步往返、ZIP 导入', async () => {
        const dom = createViewerDom('http://localhost:8070/');
        const w = dom.window, d = w.document;
        const app = w.ChatArchive.App;
        app.setExportOptions({ confirmDownloadName: false });

        // Initial direct entry shows library homepage with onboarding empty state
        assert.strictEqual(d.getElementById('library-view').hidden, false, 'library view visible on direct entry');
        assert.strictEqual(d.getElementById('workbench-shell').hidden, true, 'workbench hidden initially');
        await app.refreshLibrary();
        assert.strictEqual(d.getElementById('lib-empty').hidden, false, 'empty onboarding state shown');
        assert.strictEqual(d.getElementById('lib-stats-text').textContent, '显示 0 / 0 篇对话');

        // Multi-conversation ChatGPT official array split import
        const native1 = { title: 'Alpha 研究对话', conversation_id: 'cg_alpha', mapping: { u1: { id: 'u1', parent: null, children: [], message: { id: 'm1', author: { role: 'user' }, content: { content_type: 'text', parts: ['深海珊瑚生态报告'] } } } } };
        const native2 = { title: 'Beta 代码对话', conversation_id: 'cg_beta', mapping: { u1: { id: 'u1', parent: null, children: [], message: { id: 'm2', author: { role: 'user' }, content: { content_type: 'text', parts: ['Python 单元测试重构'] } } } } };
        const native3 = { title: 'Gamma Gemini 对话', conversation_id: 'gm_gamma', mapping: { u1: { id: 'u1', parent: null, children: [], message: { id: 'm3', author: { role: 'user' }, content: { content_type: 'text', parts: ['天文学观测记录'] } } } } };
        native3.title = 'Gamma Gemini 对话';
        const imp1 = await app.importLibraryJsonData([native1, native2], { isNewImport: true });
        assert.strictEqual(imp1.imported, 2, 'ChatGPT official array split into 2 library entries');

        // Also import a Gemini archive via LOOMINARY_LOAD_DATA push -> auto-upsert and switch to workbench
        const gmPush = loadFixture('gemini-archive-sample.json');
        w.dispatchEvent(new w.MessageEvent('message', {
            data: { type: 'LOOMINARY_LOAD_DATA', sessionId: 'sess-lib-push', data: { content: gmPush, filename: 'push.json', sessionId: 'sess-lib-push' } },
            origin: 'https://gemini.google.com',
            source: { postMessage() {} }
        }));
        assert.strictEqual(d.getElementById('workbench-shell').hidden, false, 'LOOMINARY push opens workbench view');
        assert.strictEqual(d.getElementById('library-view').hidden, true);
        await app.flushLibrarySync();
        await app.refreshLibrary();
        const metasAfterPush = app.getLibraryMetas();
        assert.ok(metasAfterPush.some((m) => m.platform === 'gemini'), 'pushed conversation auto-upserted into IndexedDB library');

        // Import 3rd chatgpt record too and go back via topbar button
        await app.importLibraryJsonData(native3, { isNewImport: true });
        // Above native3 has mapping -> parsed as chatgpt; rename platform not needed, test chatgpt filter
        await app.openLibraryView();
        await app.flushLibrarySync();
        assert.strictEqual(d.getElementById('library-view').hidden, false);
        assert.ok(d.getElementById('lib-stats-text').textContent.includes(`显示 ${metasAfterPush.length + 1}`) || d.getElementById('lib-stats-text').textContent.match(/显示 \d+ \/ \d+ 篇对话/), 'stats format rendered');

        // Filter by keyword '珊瑚'
        d.getElementById('lib-filter-keyword').value = '珊瑚';
        d.getElementById('lib-filter-keyword').dispatchEvent(new w.Event('input', { bubbles: true }));
        assert.strictEqual(d.querySelectorAll('#lib-grid .lib-card').length, 1, 'keyword search narrows cards');
        assert.ok(d.querySelector('#lib-grid .lib-card .lib-card-title').textContent.includes('Alpha'));

        // Reset filters, then filter platform chatgpt
        d.getElementById('lib-btn-reset-filters').click();
        d.getElementById('lib-filter-platform').value = 'chatgpt';
        d.getElementById('lib-filter-platform').dispatchEvent(new w.Event('change', { bubbles: true }));
        const cgCardsCount = d.querySelectorAll('#lib-grid .lib-card').length;
        assert.ok(cgCardsCount >= 2, 'platform chatgpt filter shows chatgpt cards');
        d.getElementById('lib-filter-platform').value = 'gemini';
        d.getElementById('lib-filter-platform').dispatchEvent(new w.Event('change', { bubbles: true }));
        assert.strictEqual(d.querySelectorAll('#lib-grid .lib-card').length, 1, 'platform gemini filter shows only 1 gemini card');
        d.getElementById('lib-btn-reset-filters').click();

        // Card star toggle -> Starred filter shows only starred; deleted hidden by default
        const firstCard = d.querySelector('#lib-grid .lib-card');
        const targetConvId = firstCard.dataset.convId;
        firstCard.querySelector('[data-lib-mark="starred"]').click();
        await waitForCond(() => (app.getLibraryMetas().find((m) => m.convId === targetConvId)?.convMarks || {}).starred === true);
        const starBtn = d.getElementById('lib-btn-starred');
        starBtn.click();
        await sleep(10);
        const starredCards = Array.from(d.querySelectorAll('#lib-grid .lib-card'));
        assert.strictEqual(starredCards.length, 1, 'Starred filter shows only starred card');
        assert.strictEqual(starredCards[0].dataset.convId, targetConvId);
        starBtn.click();

        // Mark another card conversation-deleted -> hidden from default list, visible in status=deleted
        const otherCard = Array.from(d.querySelectorAll('#lib-grid .lib-card')).find((c) => c.dataset.convId !== targetConvId);
        const otherId = otherCard.dataset.convId;
        otherCard.querySelector('[data-lib-mark="deleted"]').click();
        await waitForCond(() => !(Array.from(d.querySelectorAll('#lib-grid .lib-card')).some((c) => c.dataset.convId === otherId)));
        assert.ok(!Array.from(d.querySelectorAll('#lib-grid .lib-card')).some((c) => c.dataset.convId === otherId), 'session-deleted card hidden by default');
        d.getElementById('lib-filter-status').value = 'deleted';
        d.getElementById('lib-filter-status').dispatchEvent(new w.Event('change', { bubbles: true }));
        assert.strictEqual(d.querySelectorAll('#lib-grid .lib-card').length, 1, 'status=deleted shows archived deleted cards');
        assert.strictEqual(d.querySelector('#lib-grid .lib-card').dataset.convId, otherId);
        d.getElementById('lib-btn-reset-filters').click();

        // Open card -> workbench view; rename + message star -> flush sync -> back to library retains filter/scroll and reflects edits
        const openCard = Array.from(d.querySelectorAll('#lib-grid .lib-card')).find((c) => c.dataset.convId === targetConvId);
        const titleBefore = openCard.querySelector('.lib-card-title').textContent;
        await app.openConversationFromLibrary(targetConvId);
        assert.strictEqual(d.getElementById('workbench-shell').hidden, false);
        assert.strictEqual(d.getElementById('library-view').hidden, true);
        d.getElementById('btn-rename-title').click();
        const tIn = d.getElementById('conv-title-input');
        tIn.value = `${titleBefore}_已改名`;
        tIn.dispatchEvent(new w.Event('input', { bubbles: true }));
        tIn.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        const activeNode = app._getState().state.selectedNodeId || [...app._getState().currentConv().nodesById.keys()][0];
        app.toggleMessageMark(activeNode, 'starred', true);
        await app.flushLibrarySync();

        // Preserve keyword filter & scroll across return
        d.getElementById('lib-filter-keyword').value = titleBefore.slice(0, 5);
        d.getElementById('lib-filter-keyword').dispatchEvent(new w.Event('input', { bubbles: true }));
        d.getElementById('lib-scroll').scrollTop = 42;
        d.getElementById('btn-back-library').click();
        await sleep(60);
        assert.strictEqual(d.getElementById('library-view').hidden, false, '← 总库 button switches back to library');
        assert.strictEqual(d.getElementById('lib-filter-keyword').value, titleBefore.slice(0, 5), 'filter keyword retained after round trip');
        const renamedCard = Array.from(d.querySelectorAll('#lib-grid .lib-card')).find((c) => c.dataset.convId === targetConvId);
        assert.ok(renamedCard, 'renamed card still in filtered list');
        assert.ok(renamedCard.querySelector('.lib-card-title').textContent.includes('_已改名'), 'library card shows synced title edit');
        assert.ok(renamedCard.querySelector('.lib-star-count').textContent.includes('★ 1'), 'library card shows synced message star count');
        assert.ok(d.getElementById('lib-back-count').textContent === String(app.getLibraryMetas().length));

        // ZIP import via importLibraryFiles with a real zip containing 2 JSON files
        const zip = new JSZipNode();
        zip.file('folder/conversations.json', JSON.stringify([Object.assign({}, native1, { title: 'ZIP拆分一', conversation_id: 'z1' }), Object.assign({}, native1, { title: 'ZIP拆分二', conversation_id: 'z2' })]));
        zip.file('folder/__MACOSX/skip.json', '{"bad":1}');
        const zipBuf = await zip.generateAsync({ type: 'nodebuffer' });
        const fakeZipFile = { name: 'bundle.zip', type: 'application/zip', arrayBuffer: async () => zipBuf.buffer.slice(zipBuf.byteOffset, zipBuf.byteOffset + zipBuf.byteLength) };
        const origJsZipW = w.JSZip;
        w.JSZip = JSZipNode;
        let zipRes;
        try { zipRes = await app.importLibraryFiles([fakeZipFile]); } finally { w.JSZip = origJsZipW; }
        assert.strictEqual(zipRes.imported, 2, 'ZIP import scans inner conversations.json and splits 2 conversations');
        await app.refreshLibrary();
        assert.ok(app.getLibraryMetas().some((m) => m.title === 'ZIP拆分一') && app.getLibraryMetas().some((m) => m.title === 'ZIP拆分二'), 'ZIP split conversations present in library');

        dom.window.close();
    });

    await test('Batch1 UI：Gemini/GPT 胶囊、定时徽章与耗时悬停、紧凑行时钟 SVG 时间、包含消息时间开关联动持久化且不动预设高亮', async () => {
        const domB = createViewerDom('http://localhost:8070/');
        const w = domB.window, doc = w.document, app = w.ChatArchive.App;
        const S = 1767225600;
        const cand = new Array(13).fill(null);
        cand[0] = 'rc_ui_auto1'; cand[1] = ['UI 定时简报正文内容测试']; cand[12] = { '96': ['t_ui', 'Summarize game theory papers', 'run_ui_1', '每天'] };
        const ev = new Array(18).fill(null); ev[12] = new Array(10).fill(null); ev[12][3] = 'UI 思考步骤'; ev[17] = (S + 162) * 1e6;
        const T = new Array(14).fill(null);
        T[0] = ['c_ui_sched', 'r_ui_auto1']; T[1] = ['c_ui_sched'];
        T[2] = [['']]; T[3] = new Array(5).fill(null); T[3][0] = [cand]; T[3][3] = 'rc_ui_auto1'; T[3][4] = [ev];
        T[4] = [S, 0]; T[13] = [true];
        const arch = { archive_format: 'conversation-archive', metadata: { platform: 'gemini', conversation_id: 'c_ui_sched', title: 'UI定时测试' }, raw_snapshot: { payload: [[[T]]] }, assets: {} };
        assert.ok(app.loadArchiveData(JSON.stringify(arch), 'sched.json'));

        const detail = doc.querySelector('.detail-card');
        assert.ok(detail, 'detail card rendered');
        assert.strictEqual(detail.querySelector('.role-pill').textContent, 'Gemini');
        const badge = detail.querySelector('.scheduled-task-badge');
        assert.ok(badge && badge.querySelector('svg') && badge.textContent.includes('Summarize game theory papers · 每天') && !badge.textContent.includes('⏰'), 'scheduled badge clock SVG + text');
        const timeEl = detail.querySelector('.detail-time');
        assert.ok(timeEl && /\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(timeEl.textContent) && timeEl.textContent.includes('耗时 2m42s'), `time & duration: ${timeEl && timeEl.textContent}`);
        assert.ok(timeEl.title.includes('发送/触发：') && timeEl.title.includes('→ 完成：'), 'hover title shows sent -> completed');

        const schedRow = [...doc.querySelectorAll('#msg-list .msg-row-compact')].find((r) => r.dataset.nodeId.includes('r_ui_auto1'));
        assert.ok(schedRow && schedRow.querySelector('.role-pill').textContent === 'Gemini');
        const rt = schedRow.querySelector('.row-time.is-scheduled');
        assert.ok(rt && rt.querySelector('svg') && /^\d{2}-\d{2} \d{2}:\d{2}$/.test(rt.textContent.trim()) && /\d{2}:\d{2}:\d{2}$/.test(rt.title), 'compact row clock SVG + short time + full seconds hover');

        app.switchViewMode('stream');
        await sleep(80);
        assert.ok(doc.querySelector('.stream-item .scheduled-task-badge'), 'stream item header also renders scheduled badge');

        const tsCb = doc.getElementById('opt-include-timestamps');
        assert.ok(tsCb && tsCb.checked === false, 'timestamp checkbox present and unchecked by default');
        app.openExportModal();
        const thinkingBefore = app._getState().state.settings.includeThinking;
        tsCb.checked = true;
        tsCb.dispatchEvent(new w.Event('change', { bubbles: true }));
        assert.strictEqual(app._getState().state.settings.includeTimestamps, true);
        assert.strictEqual(JSON.parse(w.localStorage.getItem('chatArchive.exportSettings.v2')).includeTimestamps, true, 'persisted to exportSettings.v2');
        assert.strictEqual(app._getState().state.settings.includeThinking, thinkingBefore, 'includeThinking unchanged by timestamp toggle');

        openExportSource(w, doc);
        const previewMd = doc.getElementById('export-preview-source').value;
        assert.ok(/^# \d+\. Gemini.*\(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\)/m.test(previewMd), `preview markdown contains timestamp suffix: ${previewMd.slice(0, 200)}`);

        app.loadArchiveData(JSON.parse(JSON.stringify(loadFixture('chatgpt-archive-sample.json'))), 'cg.json');
        app.switchViewMode('detail');
        await sleep(50);
        assert.strictEqual(doc.querySelector('.detail-card .role-pill')?.textContent, 'GPT', 'ChatGPT detail pill is GPT');
        domB.window.close();
    });

    await test('Batch2-1 单条详情左栏滚轮切条：上下移动、边界钳制、节流累积、Alt+滚轮与 stream 原生滚动', async () => {
        const dom = createViewerDom('http://localhost:8070/');
        const w = dom.window, doc = w.document, app = w.ChatArchive.App;
        app.loadArchiveData(loadFixture('chatgpt-archive-sample.json'), 'cg.json');
        app.switchViewMode('detail');
        const listEl = doc.getElementById('msg-list');
        const rows = [...listEl.querySelectorAll('.msg-selectable')];
        assert.ok(rows.length >= 4, 'enough rows for wheel navigation');
        app._getState().state.selectedNodeId = rows[0].dataset.nodeId;
        rows[0].querySelector('.row-summary').click();
        const sel = () => app._getState().state.selectedNodeId;

        const wheel = (opts) => { const ev = new w.WheelEvent('wheel', Object.assign({ bubbles: true, cancelable: true }, opts)); listEl.dispatchEvent(ev); return ev; };
        const evDown = wheel({ deltaY: 120 });
        assert.strictEqual(evDown.defaultPrevented, true, 'detail wheel is preventDefault');
        assert.strictEqual(sel(), rows[1].dataset.nodeId, 'wheel down steps to next item');

        for (let i = 0; i < rows.length + 2; i++) wheel({ deltaY: 120 });
        assert.strictEqual(sel(), rows[rows.length - 1].dataset.nodeId, 'clamped at last row, never out of bounds');

        wheel({ deltaY: -120 });
        assert.strictEqual(sel(), rows[rows.length - 2].dataset.nodeId, 'wheel up steps back');

        const altEv = wheel({ deltaY: 120, altKey: true });
        assert.strictEqual(altEv.defaultPrevented, false, 'Alt+wheel not intercepted');
        assert.strictEqual(sel(), rows[rows.length - 2].dataset.nodeId, 'Alt+wheel keeps selection');

        // Trackpad micro deltas accumulate to >=36 and respect ~45ms minimum interval
        app._getState().state.selectedNodeId = rows[0].dataset.nodeId;
        rows[0].click();
        await sleep(50);
        wheel({ deltaY: 12 }); wheel({ deltaY: 12 });
        assert.strictEqual(sel(), rows[0].dataset.nodeId, 'accum below 36 does not step');
        wheel({ deltaY: 12 });
        assert.strictEqual(sel(), rows[1].dataset.nodeId, 'accum >=36 steps once');
        wheel({ deltaY: 12 }); wheel({ deltaY: 12 }); wheel({ deltaY: 12 });
        assert.strictEqual(sel(), rows[1].dataset.nodeId, 'rapid trackpad burst within 45ms throttled without fly-jump');
        await sleep(55);
        wheel({ deltaY: 12 }); wheel({ deltaY: 12 }); wheel({ deltaY: 12 });
        assert.strictEqual(sel(), rows[2].dataset.nodeId, 'after interval trackpad can step again');

        doc.querySelector('#view-mode-toggle [data-view-mode="stream"]').click();
        assert.strictEqual(app._getState().state.viewMode, 'stream');
        const streamEv = wheel({ deltaY: 120 });
        assert.strictEqual(streamEv.defaultPrevented, false, 'stream mode wheel native scroll');
        assert.strictEqual(sel(), rows[2].dataset.nodeId, 'stream mode wheel does not change selectedNodeId');
        dom.window.close();
    });

    await test('Batch2-2 按住拖动连片勾选/取消、防漏行、边缘吞 click、Shift 区间选、避让控件与 Ctrl+A', async () => {
        const dom = createViewerDom('http://localhost:8070/');
        const w = dom.window, doc = w.document, app = w.ChatArchive.App;
        app.loadArchiveData(loadFixture('chatgpt-archive-sample.json'), 'cg.json');
        const listEl = doc.getElementById('msg-list');
        const getRows = () => [...listEl.querySelectorAll('.msg-selectable')];
        const pe = (target, type, extra = {}) => target.dispatchEvent(new w.MouseEvent(type, Object.assign({ bubbles: true, cancelable: true, button: 0 }, extra)));

        // Mode A: start on row0 checkbox, jump directly to row2 (skip row1 target) -> all rows 0..2 swept
        const selBefore = app._getState().state.selectedNodeId;
        pe(getRows()[0].querySelector('input.row-check'), 'pointerdown', { clientX: 8, clientY: 20 });
        assert.ok(listEl.classList.contains('is-drag-selecting'), 'drag mode class applied during drag');
        pe(getRows()[2].querySelector('.row-summary'), 'pointermove', { clientX: 20, clientY: 60 });
        pe(w, 'pointerup', { clientX: 20, clientY: 60 });
        assert.ok(!listEl.classList.contains('is-drag-selecting'), 'drag class removed on pointerup');
        const rowsA = getRows();
        assert.strictEqual(rowsA[0].querySelector('input.row-check').checked, false);
        assert.strictEqual(rowsA[1].querySelector('input.row-check').checked, false, 'skipped middle row also unchecked (interval fill)');
        assert.strictEqual(rowsA[2].querySelector('input.row-check').checked, false);
        // Release click swallowed synchronously
        rowsA[2].querySelector('.row-summary').dispatchEvent(new w.MouseEvent('click', { bubbles: true, cancelable: true }));
        assert.strictEqual(app._getState().state.selectedNodeId, selBefore, 'drag release click swallowed without changing preview');
        await sleep(10);

        // Mode A single click (no movement) toggles once and is not reverted by click
        pe(rowsA[0].querySelector('input.row-check'), 'pointerdown', { clientY: 20 });
        pe(w, 'pointerup', { clientY: 20 });
        getRows()[0].querySelector('input.row-check').dispatchEvent(new w.MouseEvent('click', { bubbles: true, cancelable: true }));
        assert.strictEqual(getRows()[0].querySelector('input.row-check').checked, true, 'single checkbox press-release toggles once');
        await sleep(10);

        // Mode B: press on summary, drag vertically >6px across rows to sweep, then plain small press preserves click select
        const startChecked = getRows()[3].querySelector('input.row-check').checked;
        pe(getRows()[3].querySelector('.row-summary'), 'pointerdown', { clientX: 60, clientY: 10 });
        assert.strictEqual(app._getState().state.selectedNodeId, selBefore, 'not yet moved -> no sweep yet');
        pe(getRows()[5].querySelector('.row-summary'), 'pointermove', { clientX: 60, clientY: 40 });
        assert.strictEqual(getRows()[3].querySelector('input.row-check').checked, !startChecked, 'Mode B upgraded to sweep with !isChecked(start)');
        assert.strictEqual(getRows()[4].querySelector('input.row-check').checked, !startChecked);
        assert.strictEqual(getRows()[5].querySelector('input.row-check').checked, !startChecked);
        pe(w, 'pointerup', { clientX: 60, clientY: 40 });
        getRows()[5].querySelector('.row-summary').dispatchEvent(new w.MouseEvent('click', { bubbles: true, cancelable: true }));
        assert.strictEqual(app._getState().state.selectedNodeId, selBefore, 'Mode B release click swallowed');
        await sleep(10);

        // Plain small press on row summary + click -> normal selectNode behavior preserved
        const row3Summary = getRows()[3].querySelector('.row-summary');
        pe(row3Summary, 'pointerdown', { clientX: 60, clientY: 100 });
        pe(row3Summary, 'pointermove', { clientX: 60, clientY: 103 });
        pe(w, 'pointerup', { clientX: 60, clientY: 103 });
        row3Summary.click();
        assert.strictEqual(app._getState().state.selectedNodeId, getRows()[3].dataset.nodeId, 'normal row click selects node after non-drag press');

        // Avoid interactive controls (comfortable .mark-btn)
        doc.querySelector('#density-toggle [data-density="comfortable"]').click();
        const markBtn = doc.querySelector('#msg-list .msg-card-comfortable .mark-btn');
        const beforeAvoidChecks = getRows().map((r) => r.querySelector('input.row-check').checked);
        pe(markBtn, 'pointerdown', { clientY: 10 });
        pe(getRows()[4], 'pointermove', { clientY: 50 });
        pe(w, 'pointerup', { clientY: 50 });
        assert.ok(!listEl.classList.contains('is-drag-selecting') && getRows().every((r, i) => r.querySelector('input.row-check').checked === beforeAvoidChecks[i]), 'mark button press never starts drag sweep');
        doc.querySelector('#density-toggle [data-density="compact"]').click();

        // Shift+click checkbox range: single click row0 sets anchor, Shift+click row2 covers 0..2
        doc.getElementById('btn-reset-overrides').click(); // deterministic baseline: non-commentary rows checked
        const cb0 = getRows()[0].querySelector('input.row-check');
        cb0.click(); // toggles row0 true->false via change handler and sets lastCheckAnchorId = row0
        assert.strictEqual(cb0.checked, false, 'anchor checkbox clicked to unchecked');
        assert.strictEqual(getRows()[3].querySelector('input.row-check').checked, true, 'row3 checked before Shift');
        const cb3 = getRows()[3].querySelector('input.row-check');
        cb3.dispatchEvent(new w.MouseEvent('click', { bubbles: true, cancelable: true, shiftKey: true }));
        await sleep(5); // allow post-cancel activation DOM sync
        for (let i = 0; i <= 3; i++) assert.strictEqual(getRows()[i].querySelector('input.row-check').checked, false, 'Shift+checkbox click range 0..3 all unchecked');
        assert.strictEqual(getRows()[4].querySelector('input.row-check').checked, true, 'row4 outside Shift range untouched');

        // Shift+click on list row: applies range from anchor to clicked row without jumping preview
        const selBeforeShiftRow = app._getState().state.selectedNodeId;
        getRows()[4].querySelector('.row-summary').dispatchEvent(new w.MouseEvent('click', { bubbles: true, cancelable: true, shiftKey: true }));
        assert.strictEqual(app._getState().state.selectedNodeId, selBeforeShiftRow, 'Shift+click row does not change preview selection');
        assert.strictEqual(getRows()[4].querySelector('input.row-check').checked, false, 'Shift+click row applies range from anchor to clicked row');

        // Ctrl+A inside left-col selects all and prevents browser blue-highlight default
        const caEv = new w.KeyboardEvent('keydown', { key: 'a', ctrlKey: true, bubbles: true, cancelable: true });
        listEl.dispatchEvent(caEv);
        assert.strictEqual(caEv.defaultPrevented, true, 'Ctrl+A in left-col preventDefault');
        assert.ok(getRows().every((r) => r.querySelector('input.row-check').checked), 'Ctrl+A checks all visible rows');
        const searchInput = doc.getElementById('msg-search');
        const caInputEv = new w.KeyboardEvent('keydown', { key: 'a', ctrlKey: true, bubbles: true, cancelable: true });
        searchInput.dispatchEvent(caInputEv);
        assert.strictEqual(caInputEv.defaultPrevented, false, 'Ctrl+A inside input not hijacked');
        dom.window.close();
    });

    await test('Batch2-3 清空记忆与挑勾快照、全选/恢复默认恢复默认勾选、viewMode/scope/markFilter/总库筛选跨重载保持', async () => {
        const cgPayload = loadFixture('chatgpt-archive-sample.json').raw_snapshot.payload;
        const mkNative = (cid, title) => { const c = JSON.parse(JSON.stringify(cgPayload)); c.conversation_id = cid; c.title = title; return c; };
        const nA = mkNative('conv_mem_A', '记忆会话A'), nB = mkNative('conv_mem_B', '记忆会话B'), nC = mkNative('conv_mem_C', '记忆会话C');

        const dom1 = createViewerDom('http://localhost:8070/');
        const w1 = dom1.window, d1 = w1.document, a1 = w1.ChatArchive.App;
        a1.loadArchiveData(JSON.stringify([nA, nB]), 'two.json');
        const summary = (doc) => doc.getElementById('checked-summary').textContent;
        assert.ok(summary(d1).startsWith('已选 ') && !summary(d1).startsWith('已选 0 /'), 'initial default non-zero checked');

        d1.getElementById('btn-select-none-visible').click();
        assert.strictEqual(w1.localStorage.getItem('chatArchive.defaultSelectionMode'), 'none');
        assert.ok(summary(d1).startsWith('已选 0 /'), 'after 清空 summary is 0/N');
        const rows1 = [...d1.querySelectorAll('#msg-list .msg-selectable')];
        rows1[0].querySelector('input.row-check').click();
        rows1[2].querySelector('input.row-check').click(); // tick 2 explicit rows (skip commentary row1)
        assert.ok(summary(d1).startsWith('已选 2 /'), 'manual picks give 2 checked, got: ' + summary(d1));
        assert.strictEqual(w1.localStorage.getItem('chatArchive.defaultSelectionMode'), 'none', 'manual picks keep defaultSelectionMode none');

        const sel = d1.getElementById('conv-selector');
        sel.value = '1'; sel.dispatchEvent(new w1.Event('change', { bubbles: true }));
        assert.ok(summary(d1).startsWith('已选 0 /'), 'switching to unseen conv B defaults to 0/N');
        sel.value = '0'; sel.dispatchEvent(new w1.Event('change', { bubbles: true }));
        assert.ok(summary(d1).startsWith('已选 2 /'), 'switching back to conv A restores 2 picks');

        // Cross-window reload with shared localStorage snapshot
        const seed = {};
        for (let i = 0; i < w1.localStorage.length; i++) { const k = w1.localStorage.key(i); seed[k] = w1.localStorage.getItem(k); }
        const dom2 = createViewerDom('http://localhost:8070/', seed);
        const w2 = dom2.window, d2 = w2.document, a2 = w2.ChatArchive.App;
        a2.loadArchiveData(JSON.stringify([nA, nB]), 'two.json');
        assert.ok(summary(d2).startsWith('已选 2 /'), 'after full reload conv A restores 2 checked from convSelections snapshot');
        a2.loadArchiveData(JSON.stringify(nC), 'c.json');
        assert.ok(summary(d2).startsWith('已选 0 /'), 'brand-new conv C after reload defaults to 0/N');

        d2.getElementById('btn-select-all-visible').click();
        assert.strictEqual(w2.localStorage.getItem('chatArchive.defaultSelectionMode'), 'all');
        a2.loadArchiveData(JSON.stringify(nC), 'c2.json');
        assert.ok(!summary(d2).startsWith('已选 0 /'), 'new conv defaults back to checked after 全选');

        a2.loadArchiveData(JSON.stringify([nA]), 'a.json');
        d2.getElementById('btn-reset-overrides').click();
        const savedMap = JSON.parse(w2.localStorage.getItem('chatArchive.convSelections.v1') || '{}');
        assert.ok(!Object.prototype.hasOwnProperty.call(savedMap, 'conv_mem_A'), '恢复默认 clears persisted convSelections entry for conv A');
        const uiA = a2._getState().getConvUi(a2._getState().currentConv());
        assert.strictEqual(uiA.defaultChecked, true);
        assert.strictEqual(Object.values(uiA.manualOverrides).filter((v) => v === true).length, 0, 'manualOverrides no true residues after 恢复默认');
        dom2.window.close();

        // View/branch/mark/library filter persistence across reload
        const dom3 = createViewerDom('http://localhost:8070/');
        const w3 = dom3.window, d3 = w3.document, a3 = w3.ChatArchive.App;
        a3.loadArchiveData(loadFixture('chatgpt-archive-sample.json'), 'cg.json');
        d3.querySelector('#view-mode-toggle [data-view-mode="stream"]').click();
        d3.querySelector('#branch-scope-toggle [data-scope="all"]').click();
        d3.querySelector('#mark-filter-toggle [data-mark-filter="undeleted"]').click();
        d3.getElementById('lib-filter-platform').value = 'gemini';
        d3.getElementById('lib-filter-platform').dispatchEvent(new w3.Event('change', { bubbles: true }));
        d3.getElementById('lib-filter-time').value = '30d';
        d3.getElementById('lib-filter-time').dispatchEvent(new w3.Event('change', { bubbles: true }));
        d3.getElementById('lib-filter-status').value = 'completed';
        d3.getElementById('lib-filter-status').dispatchEvent(new w3.Event('change', { bubbles: true }));
        d3.getElementById('lib-filter-sort').value = 'turnCount';
        d3.getElementById('lib-filter-sort').dispatchEvent(new w3.Event('change', { bubbles: true }));
        d3.getElementById('lib-btn-starred').click();
        d3.getElementById('lib-filter-keyword').value = '临时关键词勿存';
        d3.getElementById('lib-filter-keyword').dispatchEvent(new w3.Event('input', { bubbles: true }));
        const libSaved = JSON.parse(w3.localStorage.getItem('chatArchive.libraryFilters.v1'));
        assert.deepStrictEqual(libSaved, { platform: 'gemini', timeRange: '30d', status: 'completed', sortBy: 'turnCount', starredOnly: true }, 'library filters persisted without keyword');

        const seed3 = {};
        for (let i = 0; i < w3.localStorage.length; i++) { const k = w3.localStorage.key(i); seed3[k] = w3.localStorage.getItem(k); }
        dom3.window.close();

        const dom4 = createViewerDom('http://localhost:8070/', seed3);
        const d4 = dom4.window.document, a4 = dom4.window.ChatArchive.App;
        assert.strictEqual(a4._getState().state.viewMode, 'stream', 'viewMode restored on init');
        assert.ok(d4.querySelector('#view-mode-toggle [data-view-mode="stream"]').classList.contains('active'), 'view-mode-toggle active class synced');
        a4.loadArchiveData(loadFixture('chatgpt-archive-sample.json'), 'cg.json');
        const ui4 = a4._getState().getConvUi(a4._getState().currentConv());
        assert.strictEqual(ui4.scope, 'all');
        assert.strictEqual(ui4.markFilter, 'undeleted');
        assert.ok(d4.querySelector('#branch-scope-toggle [data-scope="all"]').classList.contains('active'));
        assert.ok(d4.querySelector('#mark-filter-toggle [data-mark-filter="undeleted"]').classList.contains('active'));
        assert.strictEqual(d4.getElementById('lib-filter-platform').value, 'gemini');
        assert.strictEqual(d4.getElementById('lib-filter-time').value, '30d');
        assert.strictEqual(d4.getElementById('lib-filter-status').value, 'completed');
        assert.strictEqual(d4.getElementById('lib-filter-sort').value, 'turnCount');
        assert.strictEqual(d4.getElementById('lib-btn-starred').getAttribute('aria-pressed'), 'true');
        assert.ok(d4.getElementById('lib-btn-starred').classList.contains('active'));
        assert.strictEqual(d4.getElementById('lib-filter-keyword').value, '', 'keyword not restored');

        // Library 重置筛选 also persists defaults
        d4.getElementById('lib-btn-reset-filters').click();
        const libAfterReset = JSON.parse(dom4.window.localStorage.getItem('chatArchive.libraryFilters.v1'));
        assert.strictEqual(libAfterReset.platform, 'all');
        assert.strictEqual(libAfterReset.starredOnly, false);
        dom4.window.close();
    });

    await test('Batch3 顶栏 4 个独立一键导出按钮 + 标记与管理下拉菜单（三组内容、批量标记与关闭行为）', async () => {
        const dom = createViewerDom('http://localhost:8070/');
        const w = dom.window, d = w.document, app = w.ChatArchive.App;
        app.setExportOptions({ confirmDownloadName: false });
        app.loadArchiveData(loadFixture('chatgpt-archive-sample.json'), 'cg.json');
        const downloads = [];
        w.HTMLAnchorElement.prototype.click = function () { downloads.push(this.download || ''); };
        const origZip = w.JSZip;
        w.JSZip = JSZipNode;

        const btnIds = ['btn-copy-md', 'btn-download-md', 'btn-download-zip', 'btn-download-json'];
        const expectedLabels = ['复制 Markdown', '下载 Markdown', '下载 ZIP', '下载 JSON'];
        btnIds.forEach((id, i) => {
            const b = d.getElementById(id);
            assert.ok(b && b.tagName === 'BUTTON' && b.classList.contains('btn'), `${id} is standalone .btn`);
            assert.ok(b.textContent.trim() === expectedLabels[i], `${id} text = ${expectedLabels[i]}`);
            assert.strictEqual(b.closest('#download-menu'), null, `${id} not nested in menu`);
        });
        assert.strictEqual(d.getElementById('btn-copy-md-menu'), null);

        d.getElementById('btn-copy-md').click();
        await sleep(30);
        assert.ok((w.__clipboardWrites[w.__clipboardWrites.length - 1] || '').includes('斐波那契'), 'btn-copy-md directly copies markdown');

        d.getElementById('btn-download-md').click();
        await sleep(30);
        assert.ok(downloads[downloads.length - 1] && downloads[downloads.length - 1].endsWith('.md'), 'btn-download-md directly downloads .md');

        d.getElementById('btn-download-zip').click();
        for (let i = 0; i < 40 && !(downloads[downloads.length - 1] || '').endsWith('.zip'); i++) await sleep(50);
        assert.ok(downloads[downloads.length - 1].endsWith('.zip'), 'btn-download-zip directly downloads .zip');

        d.getElementById('btn-download-json').click();
        await sleep(30);
        assert.ok(downloads[downloads.length - 1].endsWith('.json'), 'btn-download-json directly downloads .json');

        // Menu content groups & close behaviors
        d.getElementById('btn-download-menu').click();
        const menu = d.getElementById('download-menu');
        assert.strictEqual(menu.hidden, false);
        assert.ok(menu.querySelector('#copy-menu-scope-label'), 'scope label retained');
        assert.strictEqual(menu.querySelectorAll('[data-mark-export][data-mode="copy"]').length, 3, 'group 1: 3 mark copy items');
        assert.strictEqual(menu.querySelectorAll('[data-dl-export]').length, 6, 'group 2: 6 mark download items');
        assert.strictEqual(menu.querySelectorAll('[data-dl-export="current"]').length, 0, 'no legacy current items');
        assert.strictEqual(menu.querySelectorAll('[data-batch-mark]').length, 3, 'group 3: 3 batch mark items');
        assert.strictEqual(menu.querySelectorAll('.copy-menu-sep').length, 2, 'two group separators');
        d.body.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        assert.strictEqual(menu.hidden, true, 'Escape closes menu');

        d.getElementById('btn-download-menu').click();
        assert.strictEqual(menu.hidden, false);
        d.getElementById('conv-title-text').dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
        assert.strictEqual(menu.hidden, true, 'outside click closes menu');

        // Batch mark management on currently checked items only
        const conv = app._getState().currentConv();
        const ui = app._getState().getConvUi(conv);
        const candidates = w.ChatArchive.MarkdownBuilder.getCandidateMessageNodes(conv, { scope: ui.scope, branchSelection: ui.branchSelection });
        const nonComm = candidates.filter((n) => n.kind !== 'commentary' && !n.isCommentary);
        const targets = [nonComm[0], nonComm[2]];
        for (const n of candidates) ui.manualOverrides[n.id] = false;
        for (const t of targets) ui.manualOverrides[t.id] = true;

        d.getElementById('btn-download-menu').click();
        menu.querySelector('[data-batch-mark="starred"]').click();
        assert.strictEqual(menu.hidden, true, 'batch mark closes menu');
        assert.ok(targets.every((t) => conv.marks.messages[t.id] && conv.marks.messages[t.id].starred === true), '2 checked items starred');
        const starredInStore = Object.keys(w.localStorage).filter((k) => k.startsWith('chatArchive.marks.')).map((k) => w.localStorage.getItem(k)).join('|');
        assert.ok(targets.every((t) => starredInStore.includes(t.id)), 'batch marks persisted to localStorage');

        d.getElementById('btn-download-menu').click();
        menu.querySelector('[data-batch-mark="completed"]').click();
        assert.ok(targets.every((t) => conv.marks.messages[t.id].completed === true), 'checked items marked completed');

        d.getElementById('btn-download-menu').click();
        menu.querySelector('[data-batch-mark="deleted"]').click();
        assert.ok(targets.every((t) => conv.marks.messages[t.id].deleted === true && ui.manualOverrides[t.id] === false), 'batch delete sets mark and unchecks override consistent with single mark');

        w.JSZip = origZip;
        dom.window.close();
    });

    await test('前端视觉减噪-1 详情与阅读流统一 .detail-view-seg：渲染/原文/JSON 内联切换、JSON 直接内联渲染不弹 #raw-modal 且可复制', async () => {
        const dom = createViewerDom('http://localhost:8070/');
        const w = dom.window, d = w.document, app = w.ChatArchive.App;
        assert.strictEqual(app.loadArchiveData(JSON.stringify(loadFixture('gemini-archive-sample.json')), 'g.json'), true);
        const conv = app._getState().currentConv();
        const node = nonProcVia(w, conv)[0];
        showDetailNode(w, app, node.id);

        assert.strictEqual(d.querySelector('.detail-source-bar'), null, 'detail-source-bar removed');
        const sw = d.querySelector('.detail-header .detail-header-actions .detail-view-seg');
        assert.ok(sw && sw.classList.contains('source-switch'), '.detail-view-seg with source-switch class inside detail header actions');
        assert.ok(sw.querySelector('[data-content-source="clean"]') && sw.querySelector('[data-content-source="clean"]').textContent === '渲染', 'clean label is 渲染');
        assert.strictEqual(sw.querySelector('[data-view="json"]')?.textContent, 'JSON', 'JSON button has data-view=json');
        assert.strictEqual(d.querySelector('.detail-header-actions').querySelectorAll('.header-sep').length, 2, 'three action groups separated by two separators');

        sw.querySelector('[data-content-source="raw"]').click();
        assert.strictEqual(app._getState().getConvUi(conv).contentSource, 'raw', 'switch to raw updates contentSource');
        assert.ok(d.querySelector('.detail-view-seg [data-content-source="raw"]').classList.contains('active'), 'raw button active');
        d.querySelector('.detail-view-seg [data-content-source="clean"]').click();
        assert.strictEqual(app._getState().getConvUi(conv).contentSource, 'clean', 'switch back to clean');

        d.querySelector('.detail-view-seg [data-view="json"]').click();
        assert.strictEqual(d.getElementById('raw-modal').hidden, true, 'JSON click does NOT open raw modal');
        assert.strictEqual(app._getState().getConvUi(conv).contentSource, 'json', 'JSON click sets contentSource json');
        const jsonPre = d.querySelector('.detail-body .json-view-pre');
        assert.ok(jsonPre && jsonPre.classList.contains('is-wrapped') && jsonPre.textContent.includes('"'), 'inline formatted JSON pre rendered with wrap enabled');
        const copyJsonBtn = d.querySelector('.detail-body .copy-json-btn');
        assert.ok(copyJsonBtn && copyJsonBtn.textContent === '复制 JSON', '复制 JSON button top-right present');
        copyJsonBtn.click();
        await sleep(30);
        assert.ok(w.__clipboardWrites.length && w.__clipboardWrites[w.__clipboardWrites.length - 1] === JSON.stringify(node.rawRef, null, 2), 'copy JSON writes exact formatted JSON');
        d.querySelector('.detail-view-seg [data-view="clean"]').click();
        assert.strictEqual(app._getState().getConvUi(conv).contentSource, 'clean', 'switch back to clean');

        app.switchViewMode('stream');
        await sleep(40);
        const streamHead = d.querySelector('.stream-item-head');
        assert.ok(streamHead.querySelector('.stream-seq') && streamHead.querySelector('.stream-item-actions') && streamHead.querySelector('.check-inline .detail-check'), 'stream head aligned groups');
        assert.ok(!streamHead.firstElementChild.matches('input[type="checkbox"]'), 'stream checkbox moved to right group');
        assert.ok(streamHead.querySelector('.detail-view-seg [data-view="json"]'), 'stream header also has inline JSON segment button');
        streamHead.querySelector('.detail-view-seg [data-view="json"]').click();
        assert.ok(d.querySelector('#reading-pane .stream-item-body .json-view-pre'), 'stream card renders inline JSON body');
        assert.strictEqual(d.getElementById('raw-modal').hidden, true, 'stream JSON also never opens raw modal');
        dom.window.close();
    });

    await test('前端视觉减噪-2 信息卡防跳动与同行聚类：无 collapsed padding 覆写、meta-row 聚合勾选摘要与批量链接', () => {
        const dom = createViewerDom('http://localhost:8070/');
        const w = dom.window, d = w.document, app = w.ChatArchive.App;
        app.loadArchiveData(JSON.stringify(loadFixture('chatgpt-archive-sample.json')), 'cg.json');
        const css = fs.readFileSync(path.join(VIEWER_DIR, 'style.css'), 'utf8');
        assert.ok(!/\.info-card\.collapsed\s*\{[^}]*padding/s.test(css), 'no collapsed padding override rule');
        assert.ok(/\.info-title-row\s*\{[^}]*height:\s*30px/s.test(css), 'info-title-row fixed height');
        assert.ok(/scrollbar-gutter:\s*stable/.test(css), 'scrollbar-gutter stable present');

        const styleEl = d.createElement('style');
        styleEl.textContent = css;
        d.head.appendChild(styleEl);

        const card = d.getElementById('info-card');
        const row = d.querySelector('.info-title-row');
        const metaRow = d.getElementById('info-card-body').querySelector('.info-meta-row');
        assert.ok(metaRow.contains(d.getElementById('checked-summary')) && metaRow.contains(metaRow.querySelector('.left-compact-links')), 'meta-row holds summary and compact links');
        assert.ok(metaRow.querySelector('.left-compact-links').contains(d.getElementById('btn-select-all-visible')) && metaRow.querySelector('.left-compact-links').contains(d.getElementById('btn-reset-overrides')), 'three batch buttons in compact links');
        assert.strictEqual(d.getElementById('branch-scope-toggle').parentElement, d.getElementById('density-toggle').parentElement, 'scope and density share same row');
        assert.ok(d.getElementById('branch-scope-toggle').parentElement.classList.contains('info-seg-pair'));

        const before = {
          padding: w.getComputedStyle(card).padding,
          rowH: w.getComputedStyle(row).height,
          rowTop: row.getBoundingClientRect().top
        };
        d.getElementById('btn-toggle-info').click();
        assert.ok(card.classList.contains('collapsed') && d.getElementById('info-card-body').hidden);
        const after = {
          padding: w.getComputedStyle(card).padding,
          rowH: w.getComputedStyle(row).height,
          rowTop: row.getBoundingClientRect().top
        };
        assert.strictEqual(after.padding, before.padding, 'card padding identical across collapse');
        assert.strictEqual(after.rowH, before.rowH, 'title row height identical across collapse');
        d.getElementById('btn-toggle-info').click();
        dom.window.close();
    });

    await test('前端视觉减噪-3 代码块整条标题栏点击折叠：箭头左置、点标签/空白可切换、右侧按钮不误触', () => {
        const dom = createViewerDom('http://localhost:8070/');
        const w = dom.window, d = w.document, app = w.ChatArchive.App;
        app.loadArchiveData(JSON.stringify(loadFixture('gemini-archive-sample.json')), 'g.json');
        const conv = app._getState().currentConv();
        const node = nonProcVia(w, conv)[0];
        const codeLines = Array.from({ length: 14 }, (_, i) => `const line${i + 1} = ${i + 1};`).join('\n');
        node.blocks = [{ type: 'text', text: '```javascript\n' + codeLines + '\n```' }];
        showDetailNode(w, app, node.id);

        const bar = d.querySelector('#reading-pane .code-block-bar');
        assert.ok(bar, 'code bar rendered');
        const collapseBtn = bar.querySelector('.code-collapse-btn');
        assert.ok(bar.firstElementChild.classList.contains('code-bar-left') && bar.firstElementChild.firstElementChild === collapseBtn, 'collapse arrow at far left');
        assert.ok(bar.querySelector('.code-bar-label').textContent.startsWith('javascript'), 'label next to arrow');
        assert.ok(!bar.querySelector('.card-icon-actions').contains(collapseBtn), 'collapse button not inside right actions');

        const wrap = bar.closest('.code-wrap');
        const label = bar.querySelector('.code-bar-label');
        label.click();
        assert.strictEqual(wrap.dataset.collapsed, 'true', 'click label collapses');
        assert.strictEqual(wrap.querySelector('.code-body').hidden, true, 'body hidden after collapse');
        bar.dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
        assert.strictEqual(wrap.dataset.collapsed, 'false', 'click bar blank area expands again');
        assert.strictEqual(wrap.querySelector('.code-body').hidden, false);

        bar.querySelector('.code-wrap-btn').click();
        assert.strictEqual(wrap.dataset.collapsed, 'false', 'right-side wrap button does not toggle collapse');
        collapseBtn.click();
        assert.strictEqual(wrap.dataset.collapsed, 'true', 'arrow button still toggles once');
        dom.window.close();
    });

    await test('前端视觉减噪-4 skipped 附件：不计入失败统计，显示加载按钮并可在线发送 LOOMINARY_RETRY_ASSET', async () => {
        const dom = createViewerDom('http://localhost:8070/');
        const w = dom.window, d = w.document;
        const sent = [];
        const fakeOpener = {
            closed: false,
            postMessage: (msg, origin) => { sent.push({ msg, origin }); }
        };
        Object.defineProperty(w, 'opener', { configurable: true, value: fakeOpener });

        const arch = JSON.parse(JSON.stringify(loadFixture('gemini-archive-sample.json')));
        arch.assets = arch.assets || {};
        const skipId = 'asset_skipped_demo_1';
        arch.assets[skipId] = { filename: 'skipped.pdf', mime_type: 'application/pdf', size: 0, encoding: 'base64', data: '', status: 'skipped', error: null, remote_url: 'https://example.com/skipped.pdf', message_refs: [] };

        const app = w.ChatArchive.App;
        app.setExportOptions({ confirmDownloadName: false });
        const msg = (data, origin) => w.dispatchEvent(new w.MessageEvent('message', { data, origin: origin || 'https://gemini.google.com' }));
        msg({ type: 'LOOMINARY_LOAD_DATA', sessionId: 'sess-skip-1', data: { content: arch, filename: 'skip.json', deferredAssets: true } });
        assert.strictEqual(app._getState().state.activeSessionId, 'sess-skip-1');

        const conv = app._getState().currentConv();
        const node = nonProcVia(w, conv)[0];
        node.blocks = (node.blocks || []).concat([
            { type: 'attachment', assetId: skipId, filename: 'skipped.pdf', remoteUrl: 'https://example.com/skipped.pdf', status: 'skipped' }
        ]);
        showDetailNode(w, app, node.id);

        const statusEl = d.getElementById('asset-sync-status');
        assert.ok(!statusEl.textContent.includes('未内嵌 1') && !statusEl.textContent.includes('未内嵌 2'), `skipped not counted as failed: ${statusEl.textContent}`);

        const card = d.querySelector(`.attachment-card[data-asset-id="${skipId}"]`);
        assert.ok(card && !card.classList.contains('is-failed'), 'skipped card rendered without is-failed');
        const btn = card.querySelector('.attachment-retry-btn');
        assert.ok(btn && btn.textContent.includes('加载到工作台') && btn.querySelector('svg'), 'load-to-workbench button with download SVG');

        btn.click();
        assert.strictEqual(sent.length, 1, 'one retry message posted');
        assert.strictEqual(JSON.stringify(sent[0].msg), JSON.stringify({ type: 'LOOMINARY_RETRY_ASSET', sessionId: 'sess-skip-1', assetId: skipId }));
        assert.strictEqual(sent[0].origin, 'https://gemini.google.com', 'exact opener origin, never *');
        assert.strictEqual(btn.textContent, '加载中…', 'button shows loading state');
        dom.window.close();
    });

    await test('失败图片优先直显在线原图（含行内重试离线内嵌按钮），onerror 回退失败卡与 25s 无回包保底恢复', async () => {
        const dom = createViewerDom('http://localhost:8070/');
        const w = dom.window, d = w.document;
        const sent = [];
        const fakeOpener = { closed: false, postMessage(msg, origin) { sent.push({ msg, origin }); } };
        Object.defineProperty(w, 'opener', { configurable: true, value: fakeOpener });

        const remoteImg = 'https://lh3.google.com/img/failed-but-online.png';
        const convArchive = loadSample1Raw();
        const failedImgRec = { filename: 'online.png', mime_type: 'image/png', size: 0, encoding: 'base64', data: '', origin: 'assistant_generated', status: 'failed', error: 'HTTP 403', remote_url: remoteImg, message_refs: [] };
        convArchive.assets = Object.assign({}, convArchive.assets, { asset_img_fail: failedImgRec });
        const app = w.ChatArchive.App;
        app.setExportOptions({ confirmDownloadName: false });
        const msg = (data) => w.dispatchEvent(new w.MessageEvent('message', { data, origin: 'https://gemini.google.com' }));
        msg({ type: 'LOOMINARY_LOAD_DATA', sessionId: 'sess-img-fail', data: { content: convArchive, filename: 'img.json', sessionId: 'sess-img-fail', deferredAssets: false } });
        const conv = app._getState().currentConv();
        const node = nonProcVia(w, conv)[1];
        node.blocks = (node.blocks || []).concat([
            { type: 'image', assetId: 'asset_img_fail', filename: 'online.png', mimeType: 'image/png', remoteUrl: remoteImg, status: 'failed', failed: true }
        ]);
        showDetailNode(w, app, node.id);

        const slot = () => d.querySelector('[data-asset-slot="asset_img_fail"]');
        let img = slot() && slot().querySelector('img.msg-image');
        assert.ok(img, 'failed image with remote_url renders direct <img.msg-image>');
        assert.strictEqual(img.getAttribute('src'), remoteImg);
        assert.strictEqual(img.getAttribute('referrerpolicy'), 'no-referrer');
        assert.ok(!slot().querySelector('.attachment-card.is-failed'), 'no immediate failed card for image with valid remote');
        assert.ok(slot().querySelector('.media-caption').textContent.includes('online.png（在线原图，未离线内嵌）'));
        const inlineBtn = slot().querySelector('.media-inline-retry-btn');
        assert.ok(inlineBtn && inlineBtn.textContent === '重试离线内嵌', 'inline retry button present');

        // Inline retry -> request sent; embedded update replaces online img with data URI img.
        inlineBtn.click();
        assert.strictEqual(sent.length, 1);
        assert.strictEqual(sent[0].msg.type, 'LOOMINARY_RETRY_ASSET');
        assert.strictEqual(sent[0].origin, 'https://gemini.google.com');
        msg({ type: 'LOOMINARY_ASSET_UPDATE', sessionId: 'sess-img-fail', updates: [{ assetId: 'asset_img_fail', record: { filename: 'online.png', mime_type: 'image/png', size: 8, encoding: 'base64', data: 'iVBORw0KGgo=', status: 'embedded', error: null, remote_url: remoteImg, message_refs: [] } }] });
        assert.ok(/^(?:data:image\/png;base64,|blob:)/.test(slot().querySelector('img.msg-image').getAttribute('src')), 'slot replaced with embedded image (blob/data URL) after inline retry');

        // Simulate later failed update -> online img again -> trigger img error -> falls back to failed card with 重试内嵌.
        msg({ type: 'LOOMINARY_ASSET_UPDATE', sessionId: 'sess-img-fail', updates: [{ assetId: 'asset_img_fail', record: Object.assign({}, failedImgRec) }] });
        img = slot().querySelector('img.msg-image');
        assert.ok(img && !slot().querySelector('.is-failed'), 'failed update with remote URL still shows online image');
        img.dispatchEvent(new w.Event('error'));
        const failCard = slot().querySelector('.attachment-card.is-failed');
        assert.ok(failCard, 'img error event falls back to failed attachment card');
        const cardRetry = failCard.querySelector('.attachment-retry-btn');
        assert.strictEqual(cardRetry.textContent, '重试内嵌');

        // Watchdog timeout: opener never replies -> retrying flag cleared, UI button restored and toast shown.
        const realSetTimeout = w.setTimeout.bind(w);
        w.setTimeout = (fn, ms, ...rest) => realSetTimeout(fn, ms === 25000 ? 40 : ms, ...rest);
        cardRetry.click();
        assert.strictEqual(app._getState().state.retryingAssetIds.has('asset_img_fail'), true);
        assert.strictEqual(slot().querySelector('.attachment-retry-btn, .media-inline-retry-btn').textContent, '重试中…');
        await sleep(120);
        w.setTimeout = realSetTimeout;
        assert.strictEqual(app._getState().state.retryingAssetIds.has('asset_img_fail'), false, 'watchdog cleared retrying flag');
        const restoredBtn = slot().querySelector('.attachment-retry-btn, .media-inline-retry-btn');
        assert.ok(restoredBtn && !restoredBtn.disabled && (restoredBtn.textContent === '重试内嵌' || restoredBtn.textContent === '重试离线内嵌'), 'retry button restored clickable');
        assert.ok(d.getElementById('toast').textContent.includes('原采集页未响应，请确认原标签页未刷新或关闭'), 'timeout toast shown');
        dom.window.close();
    });

    await test('短代码块 <=12 行默认 code-wrapable is-wrapped 且反引号链接还原为 <a>', () => {
        const dom = createViewerDom('http://localhost:8070/');
        const w = dom.window, d = w.document;
        const app = w.ChatArchive.App;
        const shortCode = Array.from({ length: 5 }, (_, i) => `const value_${i} = "${'很长的内容'.repeat(30)}";`).join('\n');
        const parts = [
            `短代码示例：\n\n\`\`\`javascript\n${shortCode}\n\`\`\`\n\n误包链接：\`[点击访问参考页](https://example.com/wrapped-link)\`\n\n围栏内不动：\n\n\`\`\`text\n\`[围栏内链接](https://example.com/fence-link)\`\n\`\`\``
        ];
        app.loadArchiveData({
            title: '短代码与反引号链接', current_node: 'u_sc',
            mapping: { u_sc: { id: 'u_sc', parent: null, children: [], message: { id: 'm_sc', author: { role: 'user' }, content: { content_type: 'text', parts } } } }
        }, 'short-code.json');
        if (app._getState().state.viewMode !== 'detail') app.switchViewMode('detail');
        app.jumpToNode('u_sc');
        const pane = d.getElementById('reading-pane');
        const shortPre = Array.from(pane.querySelectorAll('pre.code-wrapable')).find((p) => p.textContent.includes('value_0') && p.textContent.includes('value_4'));
        assert.ok(shortPre, 'short <=12 line code pre marked code-wrapable');
        assert.ok(shortPre.classList.contains('is-wrapped'), 'short code block wrapped by default codeWrap=true');
        const link = Array.from(pane.querySelectorAll('.md-content a[href]')).find((a) => a.getAttribute('href') === 'https://example.com/wrapped-link');
        assert.ok(link && link.textContent === '点击访问参考页', 'backtick-wrapped link rendered as clickable <a>');
        assert.ok(!pane.querySelector('a[href="https://example.com/fence-link"]'), 'link inside fenced code not unwrapped');
        assert.ok(Array.from(pane.querySelectorAll('code')).some((c) => c.textContent.includes('[围栏内链接](https://example.com/fence-link)')), 'fence code text preserved verbatim');
        dom.window.close();
    });

    await test('分支控件大热区 SVG 箭头、滚轮切分支 420ms 停顿吸能与循环及 12 分支目录浮层第 9 条直跳', async () => {
        const dom = createViewerDom('http://localhost:8070/');
        const w = dom.window, d = w.document;
        const app = w.ChatArchive.App;
        const mapping = {
            root_u: { id: 'root_u', parent: null, children: Array.from({ length: 12 }, (_, i) => `b${i}`), message: { id: 'm_root', author: { role: 'user' }, create_time: 1700000000, content: { content_type: 'text', parts: ['顶层提问：请给出方案'] } } }
        };
        for (let i = 0; i < 12; i++) {
            mapping[`b${i}`] = {
                id: `b${i}`, parent: 'root_u', children: [],
                message: {
                    id: `m_b${i}`, author: { role: 'assistant' }, metadata: { model_slug: 'gpt-branch-test' }, create_time: 1700000100 + i * 60,
                    content: { content_type: 'text', parts: [`第 ${i + 1} 号方案的独特开头摘要 ` + `后续详细内容${i}`.repeat(25)] }
                }
            };
        }
        app.loadArchiveData({ title: '12 分支会话', current_node: 'b0', mapping }, 'branches12.json');
        const conv = app._getState().currentConv();
        if (app._getState().state.viewMode !== 'detail') app.switchViewMode('detail');
        app.jumpToNode('b0');
        const ui = app._getState().getConvUi(conv);

        let branchWrap = d.querySelector('#reading-pane .detail-card .row-branch');
        assert.ok(branchWrap && branchWrap.classList.contains('is-detail-branch'), 'detail branch control has is-detail-branch class');
        const arrows = branchWrap.querySelectorAll('button');
        assert.strictEqual(arrows.length, 2, 'strictly two <button> arrows so .row-branch button matches [prev,next]');
        assert.ok(arrows[0].querySelector('svg') && arrows[1].querySelector('svg'), 'arrow buttons use inline SVG icons, not raw < >');
        let trigger = branchWrap.querySelector('span.branch-index-trigger[role="button"]');
        assert.ok(trigger && trigger.getAttribute('tabindex') === '0' && trigger.textContent.includes('1 / 12 ▾'), 'span trigger with k / N ▾ label');
        const css = fs.readFileSync(path.join(VIEWER_DIR, 'style.css'), 'utf8');
        assert.ok(/\.row-branch\.is-detail-branch\s*\{[^}]*height:\s*28px/s.test(css) && /\.row-branch\.is-detail-branch button\s*\{[^}]*width:\s*28px;\s*height:\s*26px/s.test(css), 'detail branch hot zones 28px / 28x26px in CSS');

        trigger.click();
        const pop = d.querySelector('body > .branch-popover');
        assert.ok(pop, 'popover mounted on document.body');
        const items = pop.querySelectorAll('.branch-popover-item');
        assert.strictEqual(items.length, 12, 'popover lists all 12 siblings');
        assert.ok(pop.querySelector('.branch-popover-item.active'), 'active sibling highlighted');
        for (const it of items) assert.ok(it.querySelector('.branch-pop-item-summary').textContent.length <= 70 && it.querySelector('.branch-pop-item-summary').textContent.length > 0, 'summary non-empty and <=70 chars');
        assert.ok(items[0].querySelector('.branch-pop-item-meta').textContent.includes('gpt-branch-test'), 'model name shown in item meta');

        const wheelOnPop = new w.WheelEvent('wheel', { deltaY: 120, bubbles: true, cancelable: true });
        pop.dispatchEvent(wheelOnPop);
        assert.strictEqual(ui.branchSelection['root_u'], 'b0', 'wheel inside popover does not switch branch');

        items[8].click();
        assert.strictEqual(d.querySelector('.branch-popover'), null, 'popover closed after item click');
        assert.strictEqual(ui.branchSelection['root_u'], 'b8', 'click item 9 jumped directly to 9th sibling b8');

        branchWrap = d.querySelector('#reading-pane .detail-card .row-branch');
        const fireWheel = async (deltaY) => {
            branchWrap = d.querySelector('#reading-pane .detail-card .row-branch');
            const ev = new w.WheelEvent('wheel', { deltaY, deltaX: 0, bubbles: true, cancelable: true });
            branchWrap.dispatchEvent(ev);
            assert.strictEqual(ev.defaultPrevented, true, 'branch wheel preventDefault stops outer list/page scroll');
            await sleep(80);
        };
        assert.ok(branchWrap.querySelector('.branch-index-trigger').textContent.includes('9 / 12'), 'trigger updated to 9 / 12');
        await fireWheel(-120);
        assert.strictEqual(ui.branchSelection['root_u'], 'b7', 'wheel deltaY<0 moves to previous branch');
        await fireWheel(120);
        assert.strictEqual(ui.branchSelection['root_u'], 'b8', 'wheel deltaY>0 moves to next branch');

        trigger = branchWrap.querySelector('.branch-index-trigger');
        trigger.click();
        d.querySelectorAll('.branch-popover .branch-popover-item')[11].click();
        assert.strictEqual(ui.branchSelection['root_u'], 'b11');
        branchWrap = d.querySelector('#reading-pane .detail-card .row-branch');
        await fireWheel(120);
        assert.strictEqual(ui.branchSelection['root_u'], 'b0', 'wheel at last branch when already idle at boundary loops to first');

        // Step b0 -> ... into boundary b11 via wheel locks for 420ms and absorbs inertia, then wraps after timeout
        trigger = branchWrap.querySelector('.branch-index-trigger');
        trigger.click();
        d.querySelectorAll('.branch-popover .branch-popover-item')[10].click();
        assert.strictEqual(ui.branchSelection['root_u'], 'b10');
        await fireWheel(120);
        assert.strictEqual(ui.branchSelection['root_u'], 'b11', 'wheel from b10 steps into last boundary b11');
        await fireWheel(120);
        assert.strictEqual(ui.branchSelection['root_u'], 'b11', 'inertia within 420ms absorbed at boundary, no premature wrap');
        await fireWheel(-120);
        assert.strictEqual(ui.branchSelection['root_u'], 'b10', 'reverse wheel immediately unlocks and steps back');
        await fireWheel(120);
        assert.strictEqual(ui.branchSelection['root_u'], 'b11');
        await sleep(460);
        await fireWheel(120);
        assert.strictEqual(ui.branchSelection['root_u'], 'b0', 'wheel after 420ms pause at last boundary loops to first');

        branchWrap = d.querySelector('#reading-pane .detail-card .row-branch');
        branchWrap.querySelectorAll('button')[1].click();
        assert.strictEqual(ui.branchSelection['root_u'], 'b1', 'click next arrow switches to b1');
        trigger = branchWrap.querySelector('.branch-index-trigger');
        trigger.click();
        d.querySelectorAll('.branch-popover .branch-popover-item')[0].click();
        await sleep(20);
        branchWrap = d.querySelector('#reading-pane .detail-card .row-branch');
        await fireWheel(-120);
        assert.strictEqual(ui.branchSelection['root_u'], 'b11', 'wheel up at first branch when idle at boundary loops to last');

        branchWrap.querySelector('.branch-index-trigger').click();
        assert.ok(d.querySelector('.branch-popover'), 'popover reopened');
        d.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        assert.strictEqual(d.querySelector('.branch-popover'), null, 'Escape closes branch popover');
        dom.window.close();
    });

    await test('单行文件胶囊条 + 自适应图片画廊聚合（详情与阅读流一致）、文本附件点按展开预览、pending 图片紧凑叠角标不跳版', () => {
        const dom = createViewerDom('http://localhost:8070/');
        const w = dom.window, d = w.document, app = w.ChatArchive.App;
        assert.strictEqual(app.loadArchiveData(loadFixture('chatgpt-archive-sample.json'), 'cg.json'), true);
        const conv = app._getState().currentConv();
        const node = nonProcVia(w, conv)[1];
        conv.assets = conv.assets || {};
        Object.assign(conv.assets, {
            fc_txt: { status: 'embedded', encoding: 'utf8', data: 'Hello File Preview', mime_type: 'text/plain', filename: 'notes.txt', size: 18 },
            fc_pdf: { status: 'failed', error: 'HTTP 403', mime_type: 'application/pdf', filename: 'report.pdf', remote_url: 'https://example.com/r.pdf' },
            fc_zip: { status: 'skipped', mime_type: 'application/zip', filename: 'pack.zip' },
            fc_i1: { status: 'embedded', encoding: 'base64', data: 'iVBORw0KGgo=', mime_type: 'image/png', filename: 'p1.png' },
            fc_i2: { status: 'embedded', encoding: 'base64', data: 'iVBORw0KGgo=', mime_type: 'image/png', filename: 'p2.png' },
            fc_i3: { status: 'embedded', encoding: 'base64', data: 'iVBORw0KGgo=', mime_type: 'image/png', filename: 'p3.png' }
        });
        node.blocks = [
            { type: 'text', text: '这是正文开头', rawText: '这是正文开头' },
            { type: 'attachment', assetId: 'fc_pdf', filename: 'report.pdf', mimeType: 'application/pdf', remoteUrl: 'https://example.com/r.pdf' },
            { type: 'image', assetId: 'fc_i1', filename: 'p1.png', mimeType: 'image/png' },
            { type: 'attachment', assetId: 'fc_txt', filename: 'notes.txt', mimeType: 'text/plain' },
            { type: 'image', assetId: 'fc_i2', filename: 'p2.png', mimeType: 'image/png' },
            { type: 'attachment', assetId: 'fc_zip', filename: 'pack.zip', mimeType: 'application/zip', remoteUrl: 'https://example.com/pack.zip' },
            { type: 'image', assetId: 'fc_i3', filename: 'p3.png', mimeType: 'image/png' }
        ];
        showDetailNode(w, app, node.id);

        const body = d.querySelector('.detail-body');
        const strip = body.querySelector('.msg-file-strip');
        const gal = body.querySelector('.msg-image-gallery');
        assert.ok(strip && gal, 'both msg-file-strip and msg-image-gallery rendered');
        assert.ok(body.querySelector('.md-content') && body.querySelector('.md-content').compareDocumentPosition(strip) & w.Node.DOCUMENT_POSITION_FOLLOWING, 'file strip below text body');
        assert.strictEqual(strip.compareDocumentPosition(gal) & w.Node.DOCUMENT_POSITION_FOLLOWING, w.Node.DOCUMENT_POSITION_FOLLOWING, 'image gallery immediately after strip section');
        assert.strictEqual(strip.querySelectorAll('.attachment-card.file-chip').length, 3, 'all 3 non-image attachments grouped into 3 chips');
        assert.strictEqual(strip.querySelectorAll('img.msg-image').length, 0, 'no images inside file strip');
        assert.strictEqual(gal.querySelectorAll('img.msg-image').length, 3, 'all 3 images grouped inside gallery');
        assert.strictEqual(gal.dataset.count, 'many', '3 images use data-count=many');
        assert.ok(node.blocks.length === 7, 'source blocks unchanged');

        // CSS layout checks for chip and gallery
        const css = fs.readFileSync(path.join(VIEWER_DIR, 'style.css'), 'utf8');
        assert.ok(/\.attachment-card\.file-chip\s*\{[^}]*display:\s*inline-flex[^}]*height:\s*30px/s.test(css), 'file-chip inline-flex 30px rule');
        assert.ok(/\.msg-file-strip\s*\{[^}]*display:\s*flex[^}]*flex-wrap:\s*wrap[^}]*gap:\s*6px[^}]*margin:\s*8px 0/s.test(css), 'msg-file-strip flex wrap rule');
        assert.ok(/\.msg-image-gallery\[data-count="2"\]\s*\{[^}]*repeat\(2,\s*minmax\(0,\s*1fr\)\)/s.test(css), '2-image grid rule');
        assert.ok(/\.msg-image-gallery\[data-count="many"\]\s*\{[^}]*repeat\(auto-fill,\s*minmax\(180px,\s*1fr\)\)/s.test(css), 'many-image auto-fill rule');

        // Chip details
        const pdfChip = strip.querySelector('[data-asset-id="fc_pdf"]');
        assert.ok(pdfChip.classList.contains('is-failed') && pdfChip.querySelector('.attachment-retry-btn') && pdfChip.querySelector('.attachment-open-orig'), 'failed chip keeps retry + open-orig classes');
        assert.ok(pdfChip.querySelector('.attachment-meta-failed').textContent.startsWith('未离线内嵌（'), 'failed chip short error meta');
        assert.ok(strip.querySelector('[data-asset-id="fc_zip"] .attachment-retry-btn svg'), 'skipped chip inline load button with SVG');
        const allBtnsAre22 = Array.from(strip.querySelectorAll('.file-chip-btn')).every((b) => b.classList.contains('file-chip-btn'));
        assert.ok(allBtnsAre22, 'chip action buttons use compact class');

        // Embedded text chip filename click toggles preview below strip
        const txtName = strip.querySelector('[data-asset-id="fc_txt"] .file-chip-name');
        assert.ok(txtName.classList.contains('is-text-previewable'), 'text chip filename clickable');
        const previewHost = body.querySelector('.file-chip-preview-host');
        assert.ok(previewHost && previewHost.hidden, 'preview host initially collapsed');
        txtName.click();
        assert.strictEqual(previewHost.hidden, false, 'click expands text preview');
        assert.strictEqual(previewHost.querySelector('pre').textContent, 'Hello File Preview', 'preview shows exact embedded text');
        assert.strictEqual(strip.nextElementSibling, previewHost, 'preview box located directly below msg-file-strip');
        txtName.click();
        assert.strictEqual(previewHost.hidden, true, 'second click collapses text preview');

        // data-count transitions 3 -> 2 -> 1
        node.blocks = node.blocks.filter((b) => b.type !== 'image' || b.assetId === 'fc_i1');
        showDetailNode(w, app, node.id);
        assert.strictEqual(d.querySelector('.detail-body .msg-image-gallery').dataset.count, '1', 'single image data-count=1');
        node.blocks = node.blocks.concat([{ type: 'image', assetId: 'fc_i2', filename: 'p2.png', mimeType: 'image/png' }]);
        showDetailNode(w, app, node.id);
        assert.strictEqual(d.querySelector('.detail-body .msg-image-gallery').dataset.count, '2', 'two images data-count=2');

        // Stream view grouping parity
        app.switchViewMode('stream');
        const sItem = d.querySelector(`.stream-item[data-node-id="${cssEscTest(node.id)}"]`);
        assert.ok(sItem && sItem.querySelector('.msg-file-strip') && sItem.querySelectorAll('.msg-file-strip .file-chip').length === 3 && sItem.querySelector('.msg-image-gallery[data-count="2"]'), 'stream card groups file strip and 2-col image gallery identically');

        // Pending image: compact box + non-flow badge + error stays compact + embedded replaces in place
        conv.assets.fc_pend = { status: 'pending', mime_type: 'image/png', filename: 'pend.png', remote_url: 'https://lh3.google.com/img/pend-remote.png' };
        node.blocks = node.blocks.concat([{ type: 'image', assetId: 'fc_pend', filename: 'pend.png', mimeType: 'image/png', remoteUrl: 'https://lh3.google.com/img/pend-remote.png', status: 'pending' }]);
        app._getState().state.activeSessionId = 'sess-pend-dom';
        showDetailNode(w, app, node.id);
        const pSlot = () => d.querySelector('[data-asset-slot="fc_pend"]');
        assert.ok(pSlot().querySelector('.asset-pending-image') && !pSlot().querySelector('.asset-pending'), 'pending image uses compact placeholder not wide text bar');
        assert.strictEqual(pSlot().querySelector('.asset-pending-badge').textContent, '离线转存中…');
        const pendImg = pSlot().querySelector('img.msg-image');
        assert.strictEqual(pendImg.getAttribute('src'), 'https://lh3.google.com/img/pend-remote.png');
        pendImg.dispatchEvent(new w.Event('error'));
        assert.ok(pSlot().querySelector('.asset-pending-image') && !pSlot().querySelector('.attachment-card.is-failed'), 'failed remote while pending keeps soft compact box without failed card');
        assert.ok(pendImg.classList.contains('is-load-failed'), 'broken image hidden softly inside placeholder');

        w.dispatchEvent(new w.MessageEvent('message', {
            data: { type: 'LOOMINARY_ASSET_UPDATE', sessionId: 'sess-pend-dom', updates: [{ assetId: 'fc_pend', record: { status: 'embedded', encoding: 'base64', data: 'iVBORw0KGgo=', mime_type: 'image/png', filename: 'pend.png' } }] },
            origin: 'http://localhost:8070'
        }));
        assert.strictEqual(pSlot().querySelector('.asset-pending-badge'), null, 'badge removed once base64 arrives');
        assert.ok(/^(?:data:image\/png;base64,|blob:)/.test(pSlot().querySelector('img.msg-image').src), 'img replaced with embedded bytes URL');
        dom.window.close();
    });

    function cssEscTest(s) { return String(s).replace(/["\\]/g, '\\$&'); }

    await test('全站通用 wireWheelCycle 覆盖 7 类控件：.detail-view-seg 滚轮切渲染/原文/JSON 首尾不绕圈、阅读宽度 5 档滚轮、下拉与轮播滚轮', async () => {
        const dom = createViewerDom('http://localhost:8070/');
        const w = dom.window, d = w.document, app = w.ChatArchive.App;
        assert.strictEqual(typeof app.wireWheelCycle, 'function', 'App.wireWheelCycle exposed');
        assert.strictEqual(app.loadArchiveData(loadFixture('chatgpt-archive-sample.json'), 'cg.json'), true);
        const conv = app._getState().currentConv();
        const node = nonProcVia(w, conv)[1];
        showDetailNode(w, app, node.id);

        const fireWheel = async (el, deltaY, extra = {}) => {
            const ev = new w.WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY, ...extra });
            el.dispatchEvent(ev);
            await sleep(80);
            return ev;
        };

        // 1) .detail-view-seg wheel cycles 渲染 -> 原文 -> JSON with inline body and boundary stop
        const seg = () => d.querySelector('.detail-header .detail-view-seg');
        assert.ok(seg() && seg().dataset.wheelCycle === '1', 'detail-view-seg bound with wireWheelCycle');
        await fireWheel(seg(), 120);
        assert.strictEqual(app._getState().getConvUi(conv).contentSource, 'raw', 'wheel down from 渲染 -> 原文');
        assert.ok(d.querySelector('.detail-body .raw-view-text') || d.querySelector('.detail-body'), 'raw view body rendered');
        await fireWheel(seg(), 120);
        assert.strictEqual(app._getState().getConvUi(conv).contentSource, 'json', 'wheel down from 原文 -> JSON');
        assert.ok(d.querySelector('.detail-body .json-view-pre') && d.querySelector('.detail-body .copy-json-btn'), 'inline JSON pre + copy button shown');
        assert.strictEqual(d.getElementById('raw-modal').hidden, true, 'raw-modal never opened by wheel JSON');
        await fireWheel(seg(), 120);
        assert.strictEqual(app._getState().getConvUi(conv).contentSource, 'json', 'wheel down at JSON does not wrap to 渲染');
        await fireWheel(seg(), -120);
        assert.strictEqual(app._getState().getConvUi(conv).contentSource, 'raw', 'wheel up from JSON -> 原文');
        await fireWheel(seg(), -120);
        assert.strictEqual(app._getState().getConvUi(conv).contentSource, 'clean', 'wheel up from 原文 -> 渲染');
        await fireWheel(seg(), -120);
        assert.strictEqual(app._getState().getConvUi(conv).contentSource, 'clean', 'wheel up at 渲染 stays at 渲染');

        // 2) .row-branch wired
        const branchEl = d.querySelector('#msg-list .row-branch') || d.querySelector('#reading-pane .row-branch');
        assert.ok(branchEl && branchEl.dataset.wheelCycle === '1', '.row-branch bound via wireWheelCycle');

        // 3) #view-mode-toggle wheel
        const vmToggle = d.getElementById('view-mode-toggle');
        assert.strictEqual(vmToggle.dataset.wheelCycle, '1');
        const vmStart = app._getState().state.viewMode;
        await fireWheel(vmToggle, vmStart === 'detail' ? 120 : -120);
        assert.strictEqual(app._getState().state.viewMode, vmStart === 'detail' ? 'stream' : 'detail', 'view-mode wheel switches mode');
        const vmAfter = app._getState().state.viewMode;
        await fireWheel(vmToggle, 120);
        await fireWheel(vmToggle, -120);
        assert.strictEqual(app._getState().state.viewMode, vmAfter === 'stream' ? 'detail' : 'stream', 'view-mode wheel up/down returns predictably without wrap');

        // 4) #btn-reading-width wheel across 5 presets + persistence + toast
        const widthBtn = d.getElementById('btn-reading-width');
        assert.strictEqual(widthBtn.dataset.wheelCycle, '1');
        app._getState().state.readingFullWidth = false;
        app._getState().state.readingWidth = 760;
        app.applyReadingWidth(false);
        const rightCol = d.querySelector('.right-col');
        await fireWheel(widthBtn, 120);
        assert.strictEqual(rightCol.style.getPropertyValue('--reading-max-width'), '920px');
        assert.strictEqual(w.localStorage.getItem('chatArchive.readingWidth'), '920', 'wheel width persisted to localStorage');
        assert.ok(d.getElementById('toast').textContent.includes('920px'), 'toast shows current width');
        await fireWheel(widthBtn, 120);
        await fireWheel(widthBtn, 120);
        assert.strictEqual(rightCol.style.getPropertyValue('--reading-max-width'), '1320px');
        await fireWheel(widthBtn, 120);
        assert.strictEqual(rightCol.style.getPropertyValue('--reading-max-width'), '100%', 'fifth step is 100% full width');
        await fireWheel(widthBtn, 120);
        assert.strictEqual(rightCol.style.getPropertyValue('--reading-max-width'), '100%', '100% full width stops at upper boundary without wrap');
        await fireWheel(widthBtn, -120);
        assert.strictEqual(rightCol.style.getPropertyValue('--reading-max-width'), '1320px');

        // 5) Left info 3 seg groups wheel with boundary stop
        for (const id of ['mark-filter-toggle', 'branch-scope-toggle', 'density-toggle']) {
            assert.strictEqual(d.getElementById(id).dataset.wheelCycle, '1', `${id} wired`);
        }
        await fireWheel(d.getElementById('branch-scope-toggle'), 120);
        assert.strictEqual(app._getState().getConvUi(conv).scope, 'all');
        await fireWheel(d.getElementById('branch-scope-toggle'), 120);
        assert.strictEqual(app._getState().getConvUi(conv).scope, 'all', 'branch-scope wheel stops at last instead of wrapping');
        await fireWheel(d.getElementById('branch-scope-toggle'), -120);
        assert.strictEqual(app._getState().getConvUi(conv).scope, 'current');
        await fireWheel(d.getElementById('density-toggle'), 120);
        assert.strictEqual(app._getState().state.density, 'comfortable');
        await fireWheel(d.getElementById('density-toggle'), -120);
        assert.strictEqual(app._getState().state.density, 'compact');

        // 6) <select> wheel changes value and fires change handler
        const namingSel = d.getElementById('artifact-naming-rule');
        assert.strictEqual(namingSel.dataset.wheelCycle, '1', 'artifact-naming-rule select wired');
        namingSel.value = 'original';
        namingSel.selectedIndex = 0;
        await fireWheel(namingSel, 120);
        assert.strictEqual(namingSel.value, 'title', 'select wheel advances selectedIndex');
        assert.strictEqual(app._getState().state.settings.artifactNamingRule, 'title', 'select change event fired and persisted');
        assert.strictEqual(d.getElementById('lib-filter-platform').dataset.wheelCycle, '1', 'library platform select wired');

        // 7) .gem-carousel wheel drives horizontal smooth scroll
        node.blocks = (node.blocks || []).concat([{ type: 'carousel', items: [
            { url: 'https://img.example/c1.png' }, { url: 'https://img.example/c2.png' }, { url: 'https://img.example/c3.png' }
        ] }]);
        showDetailNode(w, app, node.id);
        const car = d.querySelector('#reading-pane .gem-carousel');
        assert.ok(car && car.dataset.wheelCycle === '1', '.gem-carousel wired');
        const track = car.querySelector('.gem-carousel-track');
        Object.defineProperty(track, 'clientWidth', { configurable: true, value: 400 });
        Object.defineProperty(track, 'scrollWidth', { configurable: true, value: 1600 });
        track.scrollLeft = 0;
        const scrollCalls = [];
        track.scrollBy = (opt) => { scrollCalls.push(opt); track.scrollLeft += opt.left; };
        const carWheel = new w.WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 120 });
        car.dispatchEvent(carWheel);
        assert.strictEqual(carWheel.defaultPrevented, true, 'carousel wheel preventDefault stops page scroll');
        assert.strictEqual(scrollCalls.length, 1, 'vertical wheel triggered horizontal scrollBy');
        assert.strictEqual(scrollCalls[0].behavior, 'smooth', 'horizontal scroll is smooth');
        assert.ok(scrollCalls[0].left > 0 && track.scrollLeft > 0, 'scrolled right along carousel');

        dom.window.close();
    });

    await test('灯箱大图滚轮翻图（首尾 420ms 停顿循环）、Ctrl+滚轮缩放、双击缩放、拖拽平移、ArrowLeft/Right 与背景/Escape 关闭', async () => {
        const dom = createViewerDom('http://localhost:8070/');
        const w = dom.window, d = w.document, app = w.ChatArchive.App;
        assert.strictEqual(app.loadArchiveData(loadFixture('chatgpt-archive-sample.json'), 'cg.json'), true);
        const conv = app._getState().currentConv();
        const node = nonProcVia(w, conv)[1];
        conv.assets = conv.assets || {};
        for (const k of [1, 2, 3]) conv.assets['lb_' + k] = { status: 'embedded', encoding: 'base64', data: Buffer.from('png-payload-' + k).toString('base64'), mime_type: 'image/png', filename: `lb${k}.png` };
        node.blocks = [
            { type: 'text', text: '灯箱测试正文', rawText: '灯箱测试正文' },
            { type: 'image', assetId: 'lb_1', filename: 'lb1.png' },
            { type: 'image', assetId: 'lb_2', filename: 'lb2.png' },
            { type: 'image', assetId: 'lb_3', filename: 'lb3.png' }
        ];
        showDetailNode(w, app, node.id);

        const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
        const fireWheel = async (el, deltaY, extra = {}) => {
            el.dispatchEvent(new w.WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY, ...extra }));
            await sleepMs(80);
        };

        const imgs = d.querySelectorAll('.detail-body .msg-image-gallery img.msg-image');
        assert.strictEqual(imgs.length, 3);
        imgs[1].dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
        const lb = d.getElementById('lightbox');
        const cap = d.getElementById('lightbox-caption');
        assert.strictEqual(lb.hidden, false, 'clicking image opens lightbox');
        const m = cap.textContent.match(/^(\d+) \/ (\d+) · (.+)$/);
        assert.ok(m && m[3] === 'lb2.png', 'caption shows k / N · filename: ' + cap.textContent);
        const startIdx = Number(m[1]), totalN = Number(m[2]);
        assert.ok(totalN >= 3 && startIdx >= 2, 'collected all visible-path images and located current index');
        assert.ok(d.getElementById('lightbox-prev') && d.getElementById('lightbox-next'), 'large prev/next buttons present');
        assert.ok(d.getElementById('lightbox-orig-link') && !d.getElementById('lightbox-orig-link').hidden, 'original link present');

        await fireWheel(lb, 120);
        assert.ok(cap.textContent.startsWith(`${startIdx + 1} / ${totalN} · `), 'wheel down moves to next image: ' + cap.textContent);
        await fireWheel(lb, -120);
        assert.ok(cap.textContent.startsWith(`${startIdx} / ${totalN} · `), 'wheel up moves back to previous image');

        // Keyboard to boundaries (buttons/keys hard-stop at ends), wheel loops per 420ms boundary spec
        for (let i = 0; i < totalN + 5; i++) d.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
        assert.ok(cap.textContent.startsWith(`1 / ${totalN} · `), 'ArrowLeft stops at first image');
        await fireWheel(lb, -120);
        assert.ok(cap.textContent.startsWith(`${totalN} / ${totalN} · `), 'wheel up at first image when idle loops to last');
        for (let i = 0; i < totalN + 5; i++) d.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
        assert.ok(cap.textContent.startsWith(`${totalN} / ${totalN} · `), 'ArrowRight stops at last image');
        for (let i = 0; i < totalN + 5; i++) d.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
        for (let i = 0; i < totalN - 1; i++) { await fireWheel(lb, 120); }
        assert.ok(cap.textContent.startsWith(`${totalN} / ${totalN} · `), 'wheel from first stepped to last image');
        await fireWheel(lb, 120);
        assert.ok(cap.textContent.startsWith(`${totalN} / ${totalN} · `), 'wheel inertia absorbed within 420ms at last image');
        await sleepMs(450);
        await fireWheel(lb, 120);
        assert.ok(cap.textContent.startsWith(`1 / ${totalN} · `), 'wheel down after 420ms at last image loops to first');

        // Ctrl+wheel zoom & double-click & drag pan
        const lbImg = d.getElementById('lightbox-img');
        await fireWheel(lb, -100, { ctrlKey: true });
        assert.ok(lbImg.style.transform.includes('scale(1.2)'), 'Ctrl+wheel zooms in: ' + lbImg.style.transform);
        lbImg.dispatchEvent(new w.MouseEvent('dblclick', { bubbles: true, cancelable: true, clientX: 500, clientY: 300 }));
        assert.ok(lbImg.style.transform.includes('scale(1)'), 'double-click resets zoom to 1x: ' + lbImg.style.transform);
        lbImg.dispatchEvent(new w.MouseEvent('dblclick', { bubbles: true, cancelable: true, clientX: 500, clientY: 300 }));
        assert.ok(lbImg.style.transform.includes('scale(2)'), 'double-click zooms to 2x');

        const pmBefore = lbImg.style.transform.match(/translate\((-?[\d.]+)px,\s*(-?[\d.]+)px\)/);
        const panBefore = pmBefore ? { x: Number(pmBefore[1]), y: Number(pmBefore[2]) } : { x: 0, y: 0 };
        lbImg.dispatchEvent(new w.MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, clientX: 200, clientY: 200 }));
        w.dispatchEvent(new w.MouseEvent('pointermove', { bubbles: true, clientX: 260, clientY: 240 }));
        w.dispatchEvent(new w.MouseEvent('pointerup', { bubbles: true, clientX: 260, clientY: 240 }));
        assert.ok(lbImg.style.transform.includes(`translate(${panBefore.x + 60}px, ${panBefore.y + 40}px)`), 'drag while zoomed pans image by exact delta: ' + lbImg.style.transform);

        // Click dark background closes
        lb.dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
        assert.strictEqual(lb.hidden, true, 'clicking dark backdrop closes lightbox');
        d.querySelectorAll('.detail-body .msg-image-gallery img.msg-image')[0].dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
        assert.strictEqual(lb.hidden, false, 'reopen lightbox');
        d.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        assert.strictEqual(lb.hidden, true, 'Escape closes lightbox');
        dom.window.close();
    });

    await test('主阅读页固定保留参考链接不受 citationMode strip 影响，UI 默认 citationMode=links / confirmDownloadName=false 且尊重 localStorage', () => {
        const fresh = createViewerDom('http://localhost:8070/');
        assert.strictEqual(fresh.window.ChatArchive.App._getState().state.settings.citationMode, 'links', 'default citationMode is links');
        assert.strictEqual(fresh.window.ChatArchive.App._getState().state.settings.confirmDownloadName, false, 'default confirmDownloadName is false');

        const nativeCite = {
            title: 'citation-reader-test', current_node: 'n2',
            mapping: {
                root: { id: 'root', parent: null, children: ['n1'], message: null },
                n1: { id: 'n1', parent: 'root', children: ['n2'], message: { id: 'm1', author: { role: 'user' }, content: { content_type: 'text', parts: ['你好'] } } },
                n2: {
                    id: 'n2', parent: 'n1', children: [],
                    message: {
                        id: 'm2', author: { role: 'assistant' },
                        content: { content_type: 'text', parts: ['结论如下 <Cite refs={["c1"]}/>'] },
                        metadata: { content_references: [{ items: [{ ref_id: 'c1', url: 'https://ref.example/doc?utm_source=chatgpt.com', title: '参考文档' }] }] }
                    }
                }
            }
        };
        const app = fresh.window.ChatArchive.App;
        assert.strictEqual(app.loadArchiveData(nativeCite, 'cite.json'), true);
        showDetailNode(fresh.window, app, 'n2');
        app.setExportOptions({ citationMode: 'strip' });
        const link = fresh.window.document.querySelector('.detail-body .md-content a[href]');
        assert.ok(link && link.getAttribute('href') === 'https://ref.example/doc' && link.textContent.includes('参考文档'), 'reading body still renders citation hyperlink even when export citationMode=strip');

        fresh.window.ChatArchive.App.openExportModal();
        assert.strictEqual(fresh.window.document.querySelector('input[name="opt-citation"][value="strip"]').checked, true, 'export modal radio reflects user strip setting');
        fresh.window.ChatArchive.App.closeExportModal();
        fresh.window.close();

        const seeded = createViewerDom('http://localhost:8070/', {
            'chatArchive.exportSettings.v2': JSON.stringify({ citationMode: 'strip', confirmDownloadName: true })
        });
        assert.strictEqual(seeded.window.ChatArchive.App._getState().state.settings.citationMode, 'strip', 'localStorage citationMode choice respected');
        assert.strictEqual(seeded.window.ChatArchive.App._getState().state.settings.confirmDownloadName, true, 'localStorage confirmDownloadName choice respected');
        seeded.window.close();
    });

    await test('Gemini citationMode=links 且未导出工具时在回答末尾追加去重参考来源汇总，includeTools 或 strip 时不重复附加', () => {
        const dom = createViewerDom('http://localhost:8070/');
        const w = dom.window, app = w.ChatArchive.App;
        assert.strictEqual(app.loadArchiveData(loadFixture('gemini-archive-sample.json'), 'g.json'), true);
        const conv = app._getState().currentConv();
        const pathNodes = conv.defaultActivePathIds.map((id) => conv.nodesById.get(id)).filter((n) => n && !n.isHidden && !w.ChatArchive.Adapters.PROCESS_KINDS.has(n.kind));
        const aiNode = pathNodes.find((n) => n.role !== 'user');
        assert.ok(aiNode, 'found Gemini answer node');
        conv.nodesById.set('ws_src_test', {
            id: 'ws_src_test', parentId: aiNode.parentId, childIds: [], kind: 'web_search', role: 'assistant', isHidden: true,
            sources: [
                { title: '来源甲', url: 'https://src-a.example/p1' },
                { title: '来源甲重复标题', url: 'https://src-a.example/p1' },
                { title: '来源乙', url: 'https://src-b.example/p2?a=1' }
            ],
            blocks: [{ type: 'web_search', query: 'q', sources: [{ title: '来源甲', url: 'https://src-a.example/p1' }] }]
        });
        aiNode.processNodeIds = (aiNode.processNodeIds || []).concat(['ws_src_test']);
        const opts = { scope: 'current', branchSelection: app._getState().getConvUi(conv).branchSelection, commentaryMode: 'omit' };
        const linksMd = w.ChatArchive.MarkdownBuilder.buildMarkdown(conv, Object.assign({}, opts, { citationMode: 'links', includeTools: false })).markdown;
        assert.ok(linksMd.includes('> 参考来源：[来源甲](https://src-a.example/p1) · [来源乙](https://src-b.example/p2?a=1)'), 'compact source summary line appended at answer end with dedupe');
        const posLine = linksMd.indexOf('> 参考来源：');
        assert.ok(posLine > linksMd.indexOf(aiNode.rawText ? aiNode.rawText.slice(0, 6) : '正文') - 200 && !linksMd.includes('来源甲重复标题'), 'duplicate source title/url omitted');
        const sourcesLine = linksMd.slice(posLine).split('\n')[0];
        assert.strictEqual((sourcesLine.match(/https:\/\/src-a\.example/g) || []).length, 1, 'duplicate URL appears only once in sources line');

        const toolsMd = w.ChatArchive.MarkdownBuilder.buildMarkdown(conv, Object.assign({}, opts, { citationMode: 'links', includeTools: true })).markdown;
        assert.ok(!toolsMd.includes('> 参考来源：'), 'includeTools=true does not append duplicate compact sources summary');
        const stripMd = w.ChatArchive.MarkdownBuilder.buildMarkdown(conv, Object.assign({}, opts, { citationMode: 'strip', includeTools: false })).markdown;
        assert.ok(!stripMd.includes('> 参考来源：'), 'citationMode=strip does not append compact sources summary');
        dom.window.close();
    });


    await test('行内 <code> 双击复制纯文本，公式双击复制 texInner、Shift+双击复制含 $ 原文并闪烁高亮', async () => {
        const dom = createViewerDom('http://localhost:8070/');
        const w = dom.window, d = w.document, app = w.ChatArchive.App;
        const nativeConv = {
            title: 'copy-test', current_node: 'n2',
            mapping: {
                root: { id: 'root', parent: null, children: ['n1'], message: null },
                n1: { id: 'n1', parent: 'root', children: ['n2'], message: { id: 'm1', author: { role: 'user' }, content: { content_type: 'text', parts: ['q'] } } },
                n2: { id: 'n2', parent: 'n1', children: [], message: { id: 'm2', author: { role: 'assistant' }, content: { content_type: 'text', parts: ['占位'] } } }
            }
        };
        assert.strictEqual(app.loadArchiveData(nativeConv, 'c.json'), true);
        const conv = app._getState().currentConv();
        const node = conv.nodesById.get('n2');
        const md = "正文 `alpha-beta` 与 $E = mc^2$ 及 $$a+b=c$$\n\n```js\nconst z = 1;\n```";
        node.blocks = [{ type: 'text', rawText: md, text: md }];
        app._getState().state.viewMode = 'detail';
        app.jumpToNode('n2');

        const body = d.querySelector('.detail-body');
        const codeEl = [...body.querySelectorAll('code')].find((c) => !c.closest('pre') && c.textContent === 'alpha-beta');
        assert.ok(codeEl, 'inline code rendered');
        assert.strictEqual(codeEl.getAttribute('title'), '双击复制');
        codeEl.dispatchEvent(new w.MouseEvent('dblclick', { bubbles: true, cancelable: true }));
        await new Promise((r) => setTimeout(r, 15));
        assert.strictEqual(w.__clipboardWrites[w.__clipboardWrites.length - 1], 'alpha-beta', 'inline code copied exact textContent');
        assert.ok(codeEl.classList.contains('is-copied-flash'), '.is-copied-flash added on code');
        assert.ok(d.getElementById('toast').textContent.includes('已复制：alpha-beta'), 'toast shows copied snippet');

        const mathEl = body.querySelector('.math-inline');
        assert.ok(mathEl && mathEl.dataset.texInner === 'E = mc^2' && mathEl.dataset.tex.includes('E = mc^2'), 'math dataset has texInner and raw tex');
        assert.ok(mathEl.getAttribute('title').includes('双击复制 LaTeX 源码'), 'math title set');
        const innerKatex = mathEl.querySelector('.katex') || mathEl;
        innerKatex.dispatchEvent(new w.MouseEvent('dblclick', { bubbles: true, cancelable: true }));
        await new Promise((r) => setTimeout(r, 15));
        assert.strictEqual(w.__clipboardWrites[w.__clipboardWrites.length - 1], 'E = mc^2', 'double-click copies clean texInner without $');
        assert.ok(mathEl.classList.contains('is-copied-flash'), 'math gets .is-copied-flash');
        assert.ok(d.getElementById('toast').textContent.startsWith('已复制 LaTeX：'), 'LaTeX toast prefix');

        mathEl.dispatchEvent(new w.MouseEvent('dblclick', { bubbles: true, cancelable: true, shiftKey: true }));
        await new Promise((r) => setTimeout(r, 15));
        assert.strictEqual(w.__clipboardWrites[w.__clipboardWrites.length - 1], mathEl.dataset.tex, 'Shift+double-click copies raw delimited tex');
        assert.ok(w.__clipboardWrites[w.__clipboardWrites.length - 1].includes('$'), 'copied Shift payload includes $ delimiters');

        const preCode = body.querySelector('pre code');
        const cntBefore = w.__clipboardWrites.length;
        preCode.dispatchEvent(new w.MouseEvent('dblclick', { bubbles: true, cancelable: true }));
        await Promise.resolve();
        assert.strictEqual(w.__clipboardWrites.length, cntBefore, 'pre > code double-click is NOT intercepted as inline code');
        dom.window.close();
    });

    await test('markdown 围栏块默认渲染、点击/滚轮切源码、复制始终拿原始源码、嵌套围栏不递归且默认源码', async () => {
        const dom = createViewerDom('http://localhost:8070/');
        const w = dom.window, d = w.document, app = w.ChatArchive.App;
        const nativeConv = {
            title: 'fence-test', current_node: 'n2',
            mapping: {
                root: { id: 'root', parent: null, children: ['n1'], message: null },
                n1: { id: 'n1', parent: 'root', children: ['n2'], message: { id: 'm1', author: { role: 'user' }, content: { content_type: 'text', parts: ['q'] } } },
                n2: { id: 'n2', parent: 'n1', children: [], message: { id: 'm2', author: { role: 'assistant' }, content: { content_type: 'text', parts: ['占位'] } } }
            }
        };
        assert.strictEqual(app.loadArchiveData(nativeConv, 'f.json'), true);
        const conv = app._getState().currentConv();
        const node = conv.nodesById.get('n2');
        const outerSource = "# 外层大标题\n- 列表项甲\n这里含 `inner-token` 行内代码\n```markdown\n## 内层小标题\n内层文字\n```";
        const md = "````markdown\n# 外层大标题\n- 列表项甲\n这里含 `inner-token` 行内代码\n```markdown\n## 内层小标题\n内层文字\n```\n````";
        node.blocks = [{ type: 'text', rawText: md, text: md }];
        app._getState().state.viewMode = 'detail';
        app.jumpToNode('n2');

        const wrap = d.querySelector('.detail-body .code-wrap.is-md-fence');
        assert.ok(wrap, 'markdown fence wrapped in .is-md-fence .code-wrap');
        assert.ok(wrap.classList.contains('has-code-bar'), 'has .has-code-bar');
        assert.strictEqual(wrap.dataset.previewMode, 'preview', 'outer fence defaults to preview mode');
        const prev = wrap.querySelector('.md-fence-preview');
        assert.strictEqual(prev.hidden, false, 'preview visible by default');
        assert.ok(prev.querySelector('h1') && prev.querySelector('h1').textContent.includes('外层大标题'), 'preview rendered h1 HTML');
        assert.ok(prev.querySelector('ul li'), 'preview rendered list item HTML');
        assert.ok(wrap.querySelector('.code-bar-label').textContent.includes('markdown') && /· \d+ 行/.test(wrap.querySelector('.code-bar-label').textContent), 'label is markdown · N 行');

        const innerWrap = prev.querySelector('.code-wrap.is-md-fence');
        assert.ok(innerWrap, 'nested markdown fence created');
        assert.strictEqual(innerWrap.dataset.previewMode, 'source', 'depth>=1 fence defaults to source mode');
        assert.strictEqual(innerWrap.querySelector('.md-fence-preview').children.length, 0, 'nested preview not rendered by default (no infinite recursion)');

        const copyBtn = wrap.querySelector('.code-block-bar .code-copy-btn');
        copyBtn.dispatchEvent(new w.MouseEvent('click', { bubbles: true, cancelable: true }));
        await new Promise((r) => setTimeout(r, 15));
        const copiedRaw = w.__clipboardWrites[w.__clipboardWrites.length - 1];
        assert.strictEqual(copiedRaw.replace(/\n$/, ''), outerSource, 'copy button copies raw markdown source (minus pre trailing newline)');
        assert.ok(!copiedRaw.includes('<h1>') && copiedRaw.includes('```markdown'), 'copied text is raw source with fences, not rendered HTML');
        assert.strictEqual(d.getElementById('toast').textContent, 'Markdown 源码已复制');

        const seg = wrap.querySelector('.md-fence-seg');
        seg.querySelector('[data-md-fence-mode="source"]').dispatchEvent(new w.MouseEvent('click', { bubbles: true, cancelable: true }));
        assert.strictEqual(wrap.dataset.previewMode, 'source', 'click switched to source mode');
        assert.strictEqual(wrap.querySelector('.md-fence-preview').hidden, true);
        const srcPre = [...wrap.querySelectorAll('.md-fence-source-host pre')].find((p) => p.closest('.is-md-fence') === wrap);
        assert.strictEqual(srcPre.hidden, false);
        assert.ok(srcPre.classList.contains('code-wrapable'), 'source pre marked with markCodeWrapTarget');
        assert.strictEqual(srcPre.textContent, copiedRaw, 'source pre holds same raw codeText copied by button');
        assert.strictEqual(wrap.querySelector('.code-bar-wrap-btn').hidden, false, 'auto-wrap button visible in source mode');

        seg.dispatchEvent(new w.WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: -120 }));
        assert.strictEqual(wrap.dataset.previewMode, 'preview', 'wheel up switched back to preview mode');
        assert.strictEqual(wrap.querySelector('.code-bar-wrap-btn').hidden, true, 'auto-wrap button hidden in preview mode');

        const innerCode = [...prev.querySelectorAll('code')].find((c) => !c.closest('pre') && c.textContent === 'inner-token');
        assert.ok(innerCode, 'inline code rendered inside md fence preview');
        innerCode.dispatchEvent(new w.MouseEvent('dblclick', { bubbles: true, cancelable: true }));
        await new Promise((r) => setTimeout(r, 15));
        assert.strictEqual(w.__clipboardWrites[w.__clipboardWrites.length - 1], 'inner-token', 'nested preview inline code copied');

        const shortRaw = "```md\n短段落\n```";
        node.blocks = [{ type: 'text', rawText: shortRaw, text: shortRaw }];
        app.jumpToNode('n2');
        assert.ok(d.querySelector('.detail-body .code-wrap.is-md-fence .md-fence-preview p'), 'short md fence also auto-rendered');
        dom.window.close();
    });

    await test('切楼层向 opener 发送 LOOMINARY_PRIORITIZE_ASSETS（精确 targetOpenerOrigin），Blob 缓存复用与灯箱原图链接策略', async () => {
        const dom = createViewerDom('http://localhost:8070/');
        const w = dom.window, d = w.document, app = w.ChatArchive.App;
        const nativeConv = {
            title: 'prio-test', current_node: 'n3',
            mapping: {
                root: { id: 'root', parent: null, children: ['n1'], message: null },
                n1: { id: 'n1', parent: 'root', children: ['n2'], message: { id: 'm1', author: { role: 'user' }, content: { content_type: 'text', parts: ['图一'] } } },
                n2: { id: 'n2', parent: 'n1', children: ['n3'], message: { id: 'm2', author: { role: 'assistant' }, content: { content_type: 'text', parts: ['图二'] } } },
                n3: { id: 'n3', parent: 'n2', children: [], message: { id: 'm3', author: { role: 'user' }, content: { content_type: 'text', parts: ['尾'] } } }
            }
        };
        assert.strictEqual(app.loadArchiveData(nativeConv, 'p.json', 'sess-prio-live'), true);
        const st = app._getState().state;
        const conv = app._getState().currentConv();
        conv.assets = {
            p_a: { status: 'pending', mime_type: 'image/png', filename: 'a.png', remote_url: 'https://lh3.google.com/gg/a=s0' },
            p_b: { status: 'pending', mime_type: 'image/png', filename: 'b.png', remote_url: 'https://lh3.google.com/gg/b=s0' },
            emb: { status: 'embedded', encoding: 'base64', mime_type: 'image/png', filename: 'e.png', data: 'iVBORw0KGgo=' }
        };
        conv.nodesById.get('n1').blocks = [{ type: 'image', assetId: 'p_a', filename: 'a.png', remoteUrl: 'https://lh3.google.com/gg/a=s0', status: 'pending' }];
        conv.nodesById.get('n2').blocks = [{ type: 'image', assetId: 'p_b', filename: 'b.png', remoteUrl: 'https://lh3.google.com/gg/b=s0', status: 'pending' }];
        conv.nodesById.get('n3').blocks = [{ type: 'text', text: '无图' }, { type: 'image', assetId: 'emb', filename: 'e.png', remoteUrl: 'https://lh3.google.com/gg/emb=w800', status: 'embedded' }];

        const sent = [];
        const fakeOpener = { closed: false, postMessage(m, o) { sent.push({ m, o }); } };
        Object.defineProperty(w, 'opener', { configurable: true, value: fakeOpener });
        st.openerOrigin = 'https://gemini.google.com';
        st.viewMode = 'detail';
        app.jumpToNode('n1');
        const pMsgs1 = sent.filter((x) => x.m.type === 'LOOMINARY_PRIORITIZE_ASSETS');
        assert.ok(pMsgs1.length >= 1 && pMsgs1[pMsgs1.length - 1].m.assetIds.includes('p_a'), 'detail render for n1 sent LOOMINARY_PRIORITIZE_ASSETS with p_a');
        assert.strictEqual(pMsgs1[pMsgs1.length - 1].m.sessionId, 'sess-prio-live');
        assert.strictEqual(pMsgs1[pMsgs1.length - 1].o, 'https://gemini.google.com', 'exact targetOrigin used (never *)');

        sent.length = 0;
        app.jumpToNode('n2');
        const pMsgs2 = sent.filter((x) => x.m.type === 'LOOMINARY_PRIORITIZE_ASSETS');
        assert.ok(pMsgs2.some((x) => x.m.assetIds.includes('p_b') && !x.m.assetIds.includes('p_a')), 'floor switch to n2 prioritized p_b');

        const embRec = conv.assets.emb;
        const u1 = app.getEmbeddedImageSrc(embRec, 'image/png');
        const u2 = app.getEmbeddedImageSrc(embRec, 'image/png');
        assert.ok(u1 && u1 === u2 && embRec._blobUrl === u1, 'blob URL cached and reused');
        assert.strictEqual(Object.keys(embRec).includes('_blobUrl'), false, '_blobUrl is non-enumerable');

        app.jumpToNode('n3');
        app.openLightbox(embRec._blobUrl || 'https://lh3.google.com/gg/emb=w800', { assetId: 'emb', origUrl: 'https://lh3.google.com/gg/emb=w800' });
        const origLink = d.getElementById('lightbox-orig-link');
        assert.strictEqual(origLink.getAttribute('href'), embRec._blobUrl, 'lightbox orig link points to local _blobUrl for embedded image');
        app.closeLightbox();
        app.openLightbox('https://lh3.google.com/gg/nonemb-token', { origUrl: 'https://lh3.google.com/gg/nonemb-token=w400' });
        assert.strictEqual(d.getElementById('lightbox-orig-link').getAttribute('href'), 'https://lh3.google.com/gg/nonemb-token=s0', 'lightbox orig link uses toLh3FullResUrl for non-embedded remote');
        app.closeLightbox();
        dom.window.close();
    });


    await test('v1.1.5 stepWheelBoundary 纯状态机：420ms 吸能不延长、反向解锁、超时循环与边界主动拨一格', () => {
        const app = win.ChatArchive.App;
        const st = { lockDir: 0, lockUntil: 0 };
        // 0 -> 1 -> 2 (boundary entered at t=1000)
        assert.strictEqual(app.stepWheelBoundary(st, 1, 0, 3, 1000).index, 1);
        const enterRes = app.stepWheelBoundary(st, 1, 1, 3, 1000);
        assert.strictEqual(enterRes.index, 2);
        assert.strictEqual(enterRes.enteredBoundary, true);
        // absorbed at t=1100, 1200 without extending deadline past 1420
        const a1 = app.stepWheelBoundary(st, 1, 2, 3, 1100);
        assert.strictEqual(a1.changed, false);
        assert.strictEqual(a1.absorbed, true);
        const a2 = app.stepWheelBoundary(st, 1, 2, 3, 1300);
        assert.strictEqual(a2.absorbed, true);
        assert.ok(st.lockUntil <= 1420, 'absorbed inertia does not extend lock deadline');
        // still locked at t=1400, wraps at t>=1420
        assert.strictEqual(app.stepWheelBoundary(st, 1, 2, 3, 1400).absorbed, true);
        const wrapRes = app.stepWheelBoundary(st, 1, 2, 3, 1420);
        assert.strictEqual(wrapRes.wrapped, true);
        assert.strictEqual(wrapRes.index, 0);
        // reverse immediately unlocks from top boundary lock
        const st2 = { lockDir: -1, lockUntil: 5000 };
        const rev = app.stepWheelBoundary(st2, 1, 0, 3, 100);
        assert.strictEqual(rev.index, 1);
        assert.strictEqual(st2.lockDir, 0);
        // already at boundary with no lock -> one nudge wraps
        const nudge = app.stepWheelBoundary({ lockDir: 0, lockUntil: 0 }, -1, 0, 3, 2000);
        assert.strictEqual(nudge.index, 2);
        assert.strictEqual(nudge.wrapped, true);
        // 2-item short segment and 1-item are safe
        assert.strictEqual(app.stepWheelBoundary({ lockDir: 0, lockUntil: 0 }, 1, 0, 1, 0).index, 0);
    });

    await test('v1.1.5 #msg-list 详情滚轮：触底 420ms 吸能 + 轻提示 + 超时循环回 #1', async () => {
        const dom = createViewerDom('http://localhost:8070/');
        try {
            const w = dom.window, d = w.document, app = w.ChatArchive.App;
            app.loadArchiveData(loadFixture('chatgpt-archive-sample.json'), 'cg.json');
            app.switchViewMode('detail');
            const listEl = d.getElementById('msg-list');
            const rows = [...listEl.querySelectorAll('.msg-selectable')];
            rows[rows.length - 2].click();
            const sel = () => app._getState().state.selectedNodeId;
            const wheel = (dy) => listEl.dispatchEvent(new w.WheelEvent('wheel', { deltaY: dy, bubbles: true, cancelable: true }));
            wheel(120);
            assert.strictEqual(sel(), rows[rows.length - 1].dataset.nodeId, 'stepped into #N last row');
            wheel(120);
            assert.strictEqual(sel(), rows[rows.length - 1].dataset.nodeId, 'absorbed inertia stays at #N');
            const toast = d.getElementById('toast');
            assert.ok(!toast.hidden && toast.textContent.includes('已到底部'), 'bottom boundary hint shown: ' + toast.textContent);
            wheel(-120);
            assert.strictEqual(sel(), rows[rows.length - 2].dataset.nodeId, 'reverse wheel unlocks and steps back');
            await sleep(60);
            wheel(120);
            assert.strictEqual(sel(), rows[rows.length - 1].dataset.nodeId, 're-enter last boundary');
            await sleep(460);
            wheel(120);
            assert.strictEqual(sel(), rows[0].dataset.nodeId, 'after 420ms timeout wheel down loops from #N to #1');
        } finally { dom.window.close(); }
    });

    await test('v1.1.5 二进制 rawBuffer 批次推入直出 Blob URL 渲染、流式阶段不写 IDB、DONE/空闲统一落库，灯箱 =s0 升级保缩放平移与异步 JSON/ZIP 自包含', async () => {
        const dom = createViewerDom('http://localhost:8070/');
        try {
            const w = dom.window, d = w.document, app = w.ChatArchive.App;
            const sentToOpener = [];
            const fakeOpener = { closed: false, postMessage(m, o) { sentToOpener.push({ m, o }); } };
            try { Object.defineProperty(w, 'opener', { value: fakeOpener, configurable: true }); } catch (_) { w.opener = fakeOpener; }

            const raw = loadFixture('chatgpt-archive-sample.json');
            // Clone wrapper structure while ensuring asset ids on one node
            const convProbe = w.ChatArchive.Adapters.parseArchive(raw).conversations[0];
            const node = Array.from(convProbe.nodesById.values()).find((n) => n && !n.isHidden && n.role === 'assistant');
            // Build clean ChatGPT native fixture with 2 image blocks mapped to assets
            const native = {
                title: '二进制推图测试', conversation_id: 'bin_live_1', mapping: {
                    u1: { id: 'u1', parent: null, children: ['a1'], message: { id: 'u1', author: { role: 'user' }, content: { content_type: 'text', parts: ['看图'] } } },
                    a1: { id: 'a1', parent: 'u1', children: [], message: { id: 'a1', author: { role: 'assistant' }, content: { content_type: 'text', parts: ['图在这里'] } } }
                }
            };
            const wrap = { archive_format: 'conversation-archive', schema_version: 1, metadata: { platform: 'chatgpt', conversation_id: 'bin_live_1', title: '二进制推图测试' }, raw_snapshot: { payload: native }, assets: {} };
            // Inject two image blocks directly into conv after load for deterministic slot placement
            app.loadArchiveData(wrap, 'bin.json', 'sess_bin');
            const conv = app._getState().currentConv();
            const targetNode = Array.from(conv.nodesById.values()).find((n) => n && !n.isHidden && n.role === 'assistant');
            targetNode.blocks = [
                { type: 'text', text: '图在这里', rawText: '图在这里' },
                { type: 'image', assetId: 'b_a1', filename: 'a1.png', mimeType: 'image/png', status: 'pending' },
                { type: 'image', assetId: 'b_a2', filename: 'a2.png', mimeType: 'image/png', status: 'pending' }
            ];
            conv.assets = {
                b_a1: { filename: 'a1.png', mime_type: 'image/png', status: 'pending', encoding: 'base64', data: '', remote_url: 'https://lh3.google.com/gg/BinA=w800' },
                b_a2: { filename: 'a2.png', mime_type: 'image/png', status: 'pending', encoding: 'base64', data: '', remote_url: 'https://lh3.google.com/gg/BinB=w800' }
            };
            app.switchViewMode('detail');
            app._getState().getConvUi(conv).scope = 'all';
            // Re-render detail for this node
            app.jumpToNode(targetNode.id);
            void node;

            // Simulate deferred LOAD_DATA session via message event
            w.dispatchEvent(new w.MessageEvent('message', {
                data: { type: 'LOOMINARY_LOAD_DATA', sessionId: 'sess_bin', data: { content: wrap, filename: 'bin.json', sessionId: 'sess_bin', deferredAssets: true, assetTotal: 2 } },
                origin: 'https://chatgpt.com'
            }));
            const conv2 = app._getState().currentConv();
            const tNode2 = Array.from(conv2.nodesById.values()).find((n) => n && !n.isHidden && n.role === 'assistant');
            // Add blocks into loaded conv DOM by pushing updates whose findBlockForAsset matches blocks
            tNode2.blocks.push(
                { type: 'image', assetId: 'b_a1', filename: 'a1.png', mimeType: 'image/png', status: 'pending' },
                { type: 'image', assetId: 'b_a2', filename: 'a2.png', mimeType: 'image/png', status: 'pending' }
            );
            conv2.assets = conv2.assets || {};
            conv2.assets.b_a1 = { filename: 'a1.png', mime_type: 'image/png', status: 'pending', remote_url: 'https://lh3.google.com/gg/BinA=w800' };
            conv2.assets.b_a2 = { filename: 'a2.png', mime_type: 'image/png', status: 'pending', remote_url: 'https://lh3.google.com/gg/BinB=w800' };
            app.jumpToNode(tNode2.id);

            const store = w.ChatArchive.LibraryStore.createLibraryStore({ indexedDB: w.indexedDB });
            await app.flushLibrarySync();
            // Clear library DB so we can detect writes cleanly
            const beforeMetas = await store.listMeta();
            const beforeCount = beforeMetas.length;

            const b1 = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 11, 12, 13, 14]);
            const b2 = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 21, 22, 23, 24]);
            const fullB1 = new Uint8Array(256); fullB1.set(b1, 0); fullB1[20] = 99;

            w.dispatchEvent(new w.MessageEvent('message', {
                data: { type: 'LOOMINARY_ASSET_UPDATE', sessionId: 'sess_bin', updates: [{ assetId: 'b_a1', record: { filename: 'a1.png', mime: 'image/png', mime_type: 'image/png', encoding: 'binary', data: '', rawBuffer: b1.buffer.slice(0), byte_size: b1.length, status: 'embedded', quality: 'preview', full_url: 'https://lh3.google.com/gg/BinA=s0' } }], progress: { done: 1, total: 2 } },
                origin: 'https://chatgpt.com'
            }));
            w.dispatchEvent(new w.MessageEvent('message', {
                data: { type: 'LOOMINARY_ASSET_BATCH', sessionId: 'sess_bin', updates: [{ assetId: 'b_a2', record: { filename: 'a2.png', mime: 'image/png', mime_type: 'image/png', encoding: 'binary', data: '', rawBuffer: b2.buffer.slice(0), byte_size: b2.length, status: 'embedded', quality: 'preview', full_url: 'https://lh3.google.com/gg/BinB=s0' } }], progress: { done: 2, total: 2 } },
                origin: 'https://chatgpt.com'
            }));

            const imgsAfterBatch = [...d.querySelectorAll('#reading-pane img.msg-image')];
            assert.ok(imgsAfterBatch.some((im) => im.src.startsWith('blob:')), 'binary batch rendered Blob URL image immediately: ' + imgsAfterBatch.map((i) => i.src).join(','));
            const recA1 = conv2.assets.b_a1;
            assert.ok(recA1.blob && recA1.blob.size === b1.length && !recA1.rawBuffer, 'rawBuffer converted to rec.blob and rawBuffer removed');
            const metasDuringStream = await store.listMeta();
            assert.strictEqual(metasDuringStream.length, beforeCount, 'no IndexedDB upsert during streaming batches');

            // Open lightbox on preview image -> silent fullRes requests for current + next, hd status visible
            const clickImg = imgsAfterBatch.find((im) => im.src.startsWith('blob:')) || d.querySelector('#reading-pane img.msg-image');
            clickImg.dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
            assert.strictEqual(d.getElementById('lightbox').hidden, false);
            const hdStatus = d.getElementById('lightbox-hd-status');
            assert.strictEqual(hdStatus.hidden, false, '高清加载中 status visible for preview image');
            assert.ok(hdStatus.textContent.includes('高清加载中'));
            const hdReqs = sentToOpener.filter((x) => x.m.type === 'LOOMINARY_RETRY_ASSET' && x.m.fullRes === true);
            assert.ok(hdReqs.length >= 1 && hdReqs.every((x) => x.o === 'https://chatgpt.com'), 'LOOMINARY_RETRY_ASSET fullRes sent with exact opener origin');
            assert.ok(hdReqs.some((x) => x.m.assetId === 'b_a1') && hdReqs.some((x) => x.m.assetId === 'b_a2'), 'current and adjacent next image requested in background');

            const lbImg = d.getElementById('lightbox-img');
            const beforeSrc = lbImg.src;
            // Zoom & pan before full arrives
            lbImg.dispatchEvent(new w.MouseEvent('dblclick', { bubbles: true, cancelable: true, clientX: 500, clientY: 300 }));
            assert.ok(lbImg.style.transform.includes('scale(2)'), 'lightbox zoomed to 2x');
            lbImg.dispatchEvent(new w.MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, clientX: 200, clientY: 200 }));
            w.dispatchEvent(new w.MouseEvent('pointermove', { bubbles: true, clientX: 240, clientY: 230 }));
            w.dispatchEvent(new w.MouseEvent('pointerup', { bubbles: true, clientX: 240, clientY: 230 }));
            const transformBeforeFull = lbImg.style.transform;
            assert.ok(/translate\((-?\d+)px,\s*(-?\d+)px\)/.test(transformBeforeFull) && transformBeforeFull.includes('scale(2)'), 'pan transform set before full: ' + transformBeforeFull);

            w.dispatchEvent(new w.MessageEvent('message', {
                data: { type: 'LOOMINARY_ASSET_UPDATE', sessionId: 'sess_bin', updates: [{ assetId: 'b_a1', record: { filename: 'a1.png', mime: 'image/png', mime_type: 'image/png', encoding: 'binary', data: '', rawBuffer: fullB1.buffer.slice(0), byte_size: fullB1.length, status: 'embedded', quality: 'full', full_url: 'https://lh3.google.com/gg/BinA=s0' } }], progress: { done: 2, total: 2 } },
                origin: 'https://chatgpt.com'
            }));
            assert.notStrictEqual(lbImg.src, beforeSrc, 'lightbox img.src upgraded to new full blob URL');
            assert.ok(lbImg.src.startsWith('blob:'), 'upgraded src is local Blob URL');
            assert.strictEqual(lbImg.style.transform, transformBeforeFull, 'zoom and pan preserved exactly after HD upgrade');
            assert.strictEqual(hdStatus.hidden, true, 'HD status hidden once full quality arrived');
            app.closeLightbox();

            // ASSETS_DONE triggers one unified write to IndexedDB
            w.dispatchEvent(new w.MessageEvent('message', {
                data: { type: 'LOOMINARY_ASSETS_DONE', sessionId: 'sess_bin', stats: { total: 2, ok: 2, failed: 0 } },
                origin: 'https://chatgpt.com'
            }));
            await sleep(150);
            const metasAfterDone = await store.listMeta();
            assert.ok(metasAfterDone.some((m) => m.title === '二进制推图测试'), 'conversation persisted once after ASSETS_DONE');

            // Async JSON export via FileReader embeds blob as base64 data URL -> data
            const jsonText = await app.buildSaveArchiveJsonAsync();
            const savedObj = JSON.parse(jsonText);
            const savedB1 = savedObj.assets.b_a1;
            assert.ok(savedB1 && typeof savedB1.data === 'string' && savedB1.data.length > 0, 'async JSON embedded blob base64 data');
            assert.ok(savedB1.blob === undefined && savedB1.rawBuffer === undefined, 'no blob/rawBuffer fields leaked into JSON');
            assert.strictEqual(Buffer.from(savedB1.data, 'base64')[0], 0x89, 'base64 decodes back to PNG magic byte');

            // Attachment plan feeds rec.blob for ZIP
            const plan = w.ChatArchive.MarkdownBuilder.buildExportPlan(conv2, { scope: 'all', selectedNodeIds: [tNode2.id], exactSelectedNodes: true });
            assert.ok(plan.attachmentFiles.length >= 1, 'attachment plan includes blob-backed files: ' + JSON.stringify(plan.stats));
        } finally { dom.window.close(); }
    });

    await test('v1.1.5 五色划词高亮创建/换色/备注/删除/5档筛选/左栏色点、跨内联标签叠涂与代码/双击避让', () => {
        const dom = createViewerDom('http://localhost:8070/');
        try {
            const w = dom.window, d = w.document, app = w.ChatArchive.App;
            assert.strictEqual(d.querySelectorAll('#mark-filter-toggle [data-mark-filter]').length, 5, '5 filter buttons in toggle');
            assert.strictEqual(d.querySelectorAll('#mark-filter-toggle .hl-dot, #hl-selection-bar .hl-dot').length >= 0, true);
            app.loadArchiveData(loadFixture('chatgpt-archive-sample.json'), 'cg.json');
            app.switchViewMode('detail');
            const conv = app._getState().currentConv();
            const conv0Nodes = (a) => Array.from(a._getState().currentConv().nodesById.values()).filter((x) => x && !x.isHidden);
            let bodyEl = d.querySelector('.detail-body[data-node-id]');
            if (!bodyEl || !bodyEl.textContent || bodyEl.textContent.trim().length < 30) {
                const rich = Array.from(conv0Nodes(app)).find((n) => n.rawText && n.rawText.trim().length > 40);
                if (rich) app.jumpToNode(rich.id);
                bodyEl = d.querySelector('.detail-body[data-node-id]');
            }
            assert.ok(bodyEl, 'detail body with data-node-id rendered');
            const nodeId = bodyEl.dataset.nodeId;
            // Find a text node inside .md-content not in code/pre/katex
            let textNode = null;
            const walker = d.createTreeWalker(bodyEl.querySelector('.md-content'), 4, null);
            let tn;
            while ((tn = walker.nextNode())) {
                if (tn.nodeValue.trim().length >= 6 && !(tn.parentElement && tn.parentElement.closest('code, pre, .katex'))) { textNode = tn; break; }
            }
            assert.ok(textNode, 'found selectable text node in markdown content');
            const start = textNode.nodeValue.indexOf(' ') > 2 ? 0 : 1;
            const selectedStr = textNode.nodeValue.slice(start, start + 6);
            const range = d.createRange();
            range.setStart(textNode, start);
            range.setEnd(textNode, start + 6);
            const sel = w.getSelection();
            sel.removeAllRanges(); sel.addRange(range);
            bodyEl.dispatchEvent(new w.MouseEvent('mouseup', { bubbles: true, button: 0 }));
            const bar = d.getElementById('hl-selection-bar');
            assert.strictEqual(bar.hidden, false, 'selection bar appears above non-code selection');
            bodyEl.querySelector('.md-content').dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
            assert.strictEqual(bar.hidden, false, 'follow-up click event after mouseup does not dismiss selection bar');
            assert.strictEqual(bar.querySelectorAll('.hl-dot-btn').length, 5, 'bar has 5 color dot buttons');
            bar.querySelector('.hl-dot-btn[data-hl-color="green"]').click();
            assert.strictEqual((conv.highlights || []).length, 1, 'conv.highlights record created');
            assert.strictEqual(conv.highlights[0].color, 'green');
            assert.strictEqual(conv.highlights[0].nodeId, nodeId);
            assert.strictEqual(conv.highlights[0].text.length, 6, 'highlight text exact length');
            assert.ok(bodyEl.querySelector('mark.ca-hl[data-color="green"]'), 'DOM painted with mark.ca-hl');
            assert.strictEqual(bar.hidden, true, 'bar hidden after applying highlight');
            assert.strictEqual(d.querySelector('#msg-list .msg-selectable[data-node-id="' + nodeId + '"] .row-hl-dots .hl-dot-green') !== null, true, 'left row shows tiny highlight color dot');

            // Overlapping selection in different color updates/merges
            const markEl0 = bodyEl.querySelector('mark.ca-hl');
            // Click mark opens edit popover
            markEl0.dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
            const pop = d.getElementById('hl-edit-popover');
            assert.strictEqual(pop.hidden, false, 'edit popover opens on mark click');
            assert.ok(pop.querySelector('.hl-dot-btn.is-current').dataset.hlColor === 'green');
            pop.querySelector('.hl-dot-btn[data-hl-color="purple"]').click();
            assert.strictEqual(conv.highlights[0].color, 'purple', 'popover color change updates highlight');
            assert.ok(bodyEl.querySelector('mark.ca-hl[data-color="purple"]'), 'DOM mark recolored');
            const noteInput = d.getElementById('hl-note-input');
            noteInput.value = '重点批注';
            noteInput.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
            assert.strictEqual(conv.highlights[0].note, '重点批注', 'Enter saves note');
            assert.ok(bodyEl.querySelector('mark.ca-hl[data-note="重点批注"]'), 'data-note attribute set for underline styling');

            // 5-state filter highlighted
            d.querySelector('#mark-filter-toggle [data-mark-filter="highlighted"]').click();
            const filteredRes = app._getState().getFilteredLeftItems(conv);
            assert.ok(filteredRes.filtered.length === 1 && filteredRes.filtered[0].id === nodeId, 'highlighted filter keeps only highlighted node');

            // Delete via popover button
            bodyEl.querySelector('mark.ca-hl').dispatchEvent(new w.MouseEvent('click', { bubbles: true }));
            d.getElementById('hl-delete-btn').click();
            assert.strictEqual(conv.highlights.length, 0, 'highlight removed');
            assert.strictEqual(bodyEl.querySelector('mark.ca-hl'), null, 'DOM mark unwrapped');
            assert.strictEqual(app._getState().getFilteredLeftItems(conv).filtered.length, 0, 'highlighted filter now empty');

            // Inline code selection does not show bar; dblclick hides bar
            const codeEl = bodyEl.querySelector('code');
            if (codeEl && codeEl.firstChild) {
                const r2 = d.createRange(); r2.selectNodeContents(codeEl);
                sel.removeAllRanges(); sel.addRange(r2);
                bodyEl.dispatchEvent(new w.MouseEvent('mouseup', { bubbles: true, button: 0 }));
                assert.strictEqual(d.getElementById('hl-selection-bar').hidden, true, 'selection inside inline code never opens bar');
            }
            sel.removeAllRanges();

            // Cross-inline tag highlight wrapping (strong + a)
            const tmp = d.createElement('div');
            tmp.innerHTML = '<p>前段 <strong>粗体文字</strong> 与 <a href="https://example.com">链接部分</a> 后段</p>';
            const n = app.applyHighlightsToContainer(tmp, [{ id: 'cross1', text: '粗体文字 与 链接', color: 'blue', note: '' }]);
            assert.ok(n >= 2, 'highlight spans across multiple inline elements');
            assert.strictEqual(tmp.textContent, '前段 粗体文字 与 链接部分 后段', 'DOM text unchanged after cross-inline wrap');
            const ids = new Set([...tmp.querySelectorAll('mark.ca-hl[data-color="blue"]')].map((m) => m.getAttribute('data-hl-id')));
            assert.ok(ids.size === 1 && ids.has('cross1'), 'all fragments share data-hl-id');

            // Imported <mark> color style -> data-color, style stripped, XSS blocked
            const nativeX = {
                title: 'mark-import', mapping: { u1: { id: 'u1', parent: null, children: [], message: { id: 'u1', author: { role: 'user' }, content: { content_type: 'text', parts: ['前 <mark data-color="purple" style="background-color: purple;">紫标</mark> 中 <mark style="background-color: rgba(34, 197, 94, 0.26);">绿标</mark> <script>window.__hlXss=1<\/script> <span onclick="window.__hlXss=2">点</span> 后'] } } } }
            };
            app.loadArchiveData(nativeX, 'mark.json');
            app.switchViewMode('detail');
            const mb = d.querySelector('.detail-body');
            assert.ok(mb.querySelector('mark[data-color="purple"]'), 'imported data-color mark preserved');
            assert.strictEqual(mb.querySelector('mark[data-color="purple"]').getAttribute('style'), null, 'style attribute stripped by DOMPurify');
            assert.ok(mb.querySelector('mark[data-color="green"]'), 'mark with green rgba background auto-tagged data-color=green');
            assert.strictEqual(w.__hlXss, undefined, 'script/onclick not executed');
            assert.strictEqual(mb.querySelector('script'), null);
            void selectedStr;
        } finally { dom.window.close(); }
    });

    await test('v1.1.6 跨站工作台 Gemini /gg* pending 不挂外链 img 只渲染离线转存中占位，二进制更新原位替换 blob: 图', () => {
        const dom = createViewerDom('https://sgndai.github.io/chat-archive/');
        try {
            const w = dom.window, d = w.document, app = w.ChatArchive.App;
            assert.strictEqual(app.loadArchiveData(loadFixture('gemini-archive-sample.json'), 'gg-pend.json'), true);
            app.switchViewMode('detail');
            const conv = app._getState().currentConv();
            const nodes = conv.defaultActivePathIds.map((id) => conv.nodesById.get(id)).filter((n) => n && !n.isHidden && !w.ChatArchive.Adapters.PROCESS_KINDS.has(n.kind));
            const n1 = nodes[0], n2 = nodes[2] || nodes[1];
            conv.assets.gg_a = { status: 'pending', mime_type: 'image/png', filename: 'a.png', remote_url: 'https://lh3.googleusercontent.com/gg/RealTokA=s0' };
            conv.assets.gg_b = { status: 'pending', mime_type: 'image/png', filename: 'b.png', remote_url: 'https://lh3.google.com/u/2/gg/RealTokB=w800' };
            conv.assets.gg_c = { status: 'pending', mime_type: 'image/png', filename: 'c.png', remote_url: 'https://lh3.googleusercontent.com/rd-gg/RdTokC' };
            conv.assets.non_gg = { status: 'pending', mime_type: 'image/png', filename: 'd.png', remote_url: 'https://lh3.googleusercontent.com/img/normalTok=s0' };
            n1.blocks = [
                { type: 'image', assetId: 'gg_a', filename: 'a.png', mimeType: 'image/png', remoteUrl: 'https://lh3.googleusercontent.com/gg/RealTokA=s0', status: 'pending' },
                { type: 'image', assetId: 'gg_b', filename: 'b.png', mimeType: 'image/png', remoteUrl: 'https://lh3.google.com/u/2/gg/RealTokB=w800', status: 'pending' },
                { type: 'image', assetId: 'gg_c', filename: 'c.png', mimeType: 'image/png', remoteUrl: 'https://lh3.googleusercontent.com/rd-gg/RdTokC', status: 'pending' }
            ];
            n2.blocks = [
                { type: 'image', assetId: 'non_gg', filename: 'd.png', mimeType: 'image/png', remoteUrl: 'https://lh3.googleusercontent.com/img/normalTok=s0', status: 'pending' }
            ];
            app._getState().state.activeSessionId = 'sess-gg-pend';
            app.jumpToNode(n1.id);
            app.switchViewMode('detail', n1.id);

            for (const aid of ['gg_a', 'gg_b', 'gg_c']) {
                const slot = d.querySelector(`[data-asset-slot="${aid}"]`);
                assert.ok(slot && slot.querySelector('.asset-pending-image'), aid + ' renders .asset-pending-image placeholder');
                assert.strictEqual(slot.querySelector('img'), null, aid + ' mounts NO external <img> on non-google workbench origin');
                assert.strictEqual(slot.querySelector('.asset-pending-badge').textContent, '离线转存中…', aid + ' shows clean 离线转存中… badge');
            }
            app.jumpToNode(n2.id);
            app.switchViewMode('detail', n2.id);
            const nonGgSlot = d.querySelector('[data-asset-slot="non_gg"]');
            assert.ok(nonGgSlot.querySelector('img.msg-image'), 'non-gg path keeps remote preview on non-google origin');

            // Back to n1 and deliver binary rawBuffer for gg_a -> slot wrapper preserved, blob: <img> mounted
            app.jumpToNode(n1.id);
            app.switchViewMode('detail', n1.id);
            const beforeSlot = d.querySelector('[data-asset-slot="gg_a"]');
            const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
            w.dispatchEvent(new w.MessageEvent('message', {
                data: {
                    type: 'LOOMINARY_ASSET_UPDATE', sessionId: 'sess-gg-pend',
                    updates: [{ assetId: 'gg_a', record: { status: 'embedded', encoding: 'binary', data: '', rawBuffer: png.buffer.slice(0), byte_size: png.length, mime_type: 'image/png', mime: 'image/png', filename: 'a.png', quality: 'preview', full_url: 'https://lh3.google.com/gg/RealTokA=s0' } }],
                    progress: { done: 1, total: 3 }
                },
                origin: 'https://gemini.google.com'
            }));
            const afterSlot = d.querySelector('[data-asset-slot="gg_a"]');
            assert.strictEqual(afterSlot, beforeSlot, 'slot wrapper node preserved for in-place replacement');
            assert.strictEqual(afterSlot.querySelector('.asset-pending-badge'), null, 'pending badge removed after binary arrives');
            const img = afterSlot.querySelector('img.msg-image');
            assert.ok(img && img.src.startsWith('blob:'), 'embedded binary renders local blob: <img>: ' + (img && img.src));
            assert.strictEqual(afterSlot.querySelector('.asset-pending-image'), null, 'pending placeholder container replaced');
        } finally { dom.window.close(); }
    });

    await test('v1.1.8 左栏 selectNode 焦点垂直居中滚动而鼠标点击行保持 scrollTop 不跳动', async () => {
        const dom = createViewerDom('http://localhost:8070/');
        const w = dom.window, d = w.document;
        const app = w.ChatArchive.App;
        app.loadArchiveData(loadSample1Raw(), 'center-left.json');
        if (app._getState().state.viewMode !== 'detail') app.switchViewMode('detail');

        const listEl = d.getElementById('msg-list');
        const rows = Array.from(listEl.querySelectorAll('.msg-selectable[data-node-id]'));
        assert.ok(rows.length >= 4, 'left list rendered >= 4 selectable rows');
        listEl.getBoundingClientRect = () => ({ top: 100, bottom: 600, left: 0, right: 300, width: 300, height: 500 });
        Object.defineProperty(listEl, 'clientHeight', { configurable: true, value: 500 });

        const targetRow = rows[rows.length - 1];
        const targetId = targetRow.dataset.nodeId;
        targetRow.getBoundingClientRect = () => ({ top: 580, bottom: 620, height: 40 });
        listEl.scrollTop = 0;
        app.selectNode(targetId);
        // targetTop = 0 + (580 - 100) - 500/2 + 40/2 = 250
        assert.strictEqual(listEl.scrollTop, 250, 'selectNode scrolls row to exact vertical center via formula');
        assert.strictEqual(app._getState().state.selectedNodeId, targetId);
        assert.ok(targetRow.classList.contains('selected'), 'target left row highlighted selected');

        const clickRow = rows[0];
        listEl.scrollTop = 333;
        clickRow.click();
        assert.strictEqual(app._getState().state.selectedNodeId, clickRow.dataset.nodeId, 'mouse click selected clicked row');
        assert.strictEqual(listEl.scrollTop, 333, 'mouse click left row keeps scrollTop unchanged (no jump)');
        dom.window.close();
    });

    await test('v1.1.8 跨站 /gg/ 图片 failed 时不插入外链 <img> 直接渲染带重试按钮失败胶囊卡片', async () => {
        for (const remoteImg of ['https://lh3.google.com/gg/crossFailGg', 'https://lh3.googleusercontent.com/gg/crossFailUc']) {
            const dom = createViewerDom('http://localhost:8070/');
            const w = dom.window, d = w.document;
            const fakeOpener = { closed: false, postMessage() {} };
            Object.defineProperty(w, 'opener', { configurable: true, value: fakeOpener });
            const convArchive = loadSample1Raw();
            const aid = 'asset_cross_gg_fail';
            convArchive.assets = Object.assign({}, convArchive.assets, {
                [aid]: { filename: 'ggfail.png', mime_type: 'image/png', size: 0, encoding: 'base64', data: '', status: 'failed', error: 'HTTP 403', remote_url: remoteImg, message_refs: [] }
            });
            const app = w.ChatArchive.App;
            const msg = (data) => w.dispatchEvent(new w.MessageEvent('message', { data, origin: 'https://gemini.google.com' }));
            msg({ type: 'LOOMINARY_LOAD_DATA', sessionId: 'sess-gg-fail', data: { content: convArchive, filename: 'gg.json', sessionId: 'sess-gg-fail', deferredAssets: false } });
            const conv = app._getState().currentConv();
            const node = nonProcVia(w, conv)[1];
            node.blocks = (node.blocks || []).concat([
                { type: 'image', assetId: aid, filename: 'ggfail.png', mimeType: 'image/png', remoteUrl: remoteImg, status: 'failed', failed: true }
            ]);
            showDetailNode(w, app, node.id);
            const slot = d.querySelector(`[data-asset-slot="${aid}"]`);
            assert.ok(slot, 'asset slot rendered for ' + remoteImg);
            assert.strictEqual(slot.querySelector('img'), null, 'no <img> inserted into slot for cross-site /gg/ failed image');
            const card = slot.querySelector('.attachment-card.is-failed');
            assert.ok(card, 'renders failed attachment chip card directly');
            const btn = card.querySelector('.attachment-retry-btn');
            assert.ok(btn && btn.textContent === '重试内嵌', 'failed card has clickable 重试内嵌 button');
            dom.window.close();
        }
    });

    await test('v1.1.8 downloadMarkdown 遇到 pending 图片先置顶请求并等待内嵌完成后产出 data: base64 图片', async () => {
        const dom = createViewerDom('http://localhost:8070/');
        const w = dom.window, d = w.document;
        const sent = [];
        const fakeOpener = { closed: false, postMessage(msg, origin) { sent.push({ msg, origin }); } };
        Object.defineProperty(w, 'opener', { configurable: true, value: fakeOpener });

        const convArchive = loadSample1Raw();
        const aid = 'asset_pending_md_wait';
        const remoteImg = 'https://lh3.google.com/gg/pendingExportWaitTok';
        convArchive.assets = Object.assign({}, convArchive.assets, {
            [aid]: { filename: 'wait.png', mime_type: 'image/png', size: 0, encoding: 'base64', data: '', status: 'pending', remote_url: remoteImg, message_refs: [] }
        });
        const app = w.ChatArchive.App;
        const msg = (data) => w.dispatchEvent(new w.MessageEvent('message', { data, origin: 'https://gemini.google.com' }));
        msg({ type: 'LOOMINARY_LOAD_DATA', sessionId: 'sess-pending-md', data: { content: convArchive, filename: 'pend.json', sessionId: 'sess-pending-md', deferredAssets: true } });
        const conv = app._getState().currentConv();
        const node = nonProcVia(w, conv)[0];
        node.blocks = (node.blocks || []).concat([
            { type: 'image', assetId: aid, filename: 'wait.png', mimeType: 'image/png', remoteUrl: remoteImg, status: 'pending' }
        ]);
        showDetailNode(w, app, node.id);

        const urlMap = new Map();
        let capSeq = 0;
        w.URL.createObjectURL = (b) => { const u = 'blob:capture-' + (++capSeq); urlMap.set(u, b); return u; };
        w.URL.revokeObjectURL = (u) => { urlMap.delete(u); };
        const savedDownloads = [];
        w.HTMLAnchorElement.prototype.click = function () {
            if (this.download) savedDownloads.push({ name: this.download, blob: urlMap.get(this.getAttribute('href')) });
        };

        const pngBytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 41, 42, 43, 44]);
        const b64 = Buffer.from(pngBytes).toString('base64');
        let settled = false;
        const promise = app.downloadMarkdown().then((r) => { settled = true; return r; });
        await sleep(80);
        const pri = sent.find((s) => s.msg && s.msg.type === 'LOOMINARY_PRIORITIZE_ASSETS');
        assert.ok(pri, 'LOOMINARY_PRIORITIZE_ASSETS sent to opener when pending image present');
        assert.strictEqual(pri.origin, 'https://gemini.google.com', 'prioritize message uses exact opener origin');
        assert.ok(pri.msg.assetIds && pri.msg.assetIds.includes(aid), 'pending assetId included in prioritize list');
        assert.strictEqual(settled, false, 'downloadMarkdown still waiting for pending asset to finish');
        assert.strictEqual(savedDownloads.length, 0, 'no .md file downloaded before pending asset resolves');

        msg({ type: 'LOOMINARY_ASSET_UPDATE', sessionId: 'sess-pending-md', updates: [{ assetId: aid, record: { filename: 'wait.png', mime_type: 'image/png', size: pngBytes.length, encoding: 'base64', data: b64, status: 'embedded', remote_url: remoteImg, message_refs: [] } }] });
        const ok = await promise;
        assert.strictEqual(ok, true, 'downloadMarkdown completed after asset embedded');
        assert.strictEqual(savedDownloads.length, 1, 'exactly one .md file downloaded');
        assert.ok(savedDownloads[0].name.endsWith('.md'), 'download filename ends with .md');
        const text = await new Promise((resolve, reject) => {
            const fr = new w.FileReader();
            fr.onload = () => resolve(fr.result);
            fr.onerror = reject;
            fr.readAsText(savedDownloads[0].blob);
        });
        assert.ok(text.includes(`[data:image/png;base64,${b64}]`), 'downloaded .md embeds inline base64 image instead of attachments path');
        assert.ok(!text.includes('attachments/'), 'downloaded .md never references missing attachments/ paths');
        dom.window.close();
    });

    console.log(`\nViewer DOM tests: ${passed} passed, ${failed} failed`);
    if (failed) process.exitCode = 1;
}

run();

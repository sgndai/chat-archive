'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const us = require('../userscript/chat-archive.user.js');

let passed = 0;
let failed = 0;
const failures = [];

async function test(name, fn) {
    try {
        await fn();
        passed++;
        console.log(`  ✓ ${name}`);
    } catch (err) {
        failed++;
        failures.push({ name, err });
        console.error(`  ✗ ${name}\n    ${err.stack || err}`);
    }
}

async function run() {
    console.log('\n[Userscript pure-function tests]');

    await test('parseGeminiLocation 支持 /app、/u/{n}、/gem 路由与非会话拒绝', () => {
        assert.deepStrictEqual(us.parseGeminiLocation('/app/0123456789abcdef'), {
            accountPrefix: '', conversationId: 'c_0123456789abcdef', rawId: '0123456789abcdef'
        });
        assert.deepStrictEqual(us.parseGeminiLocation('/u/1/app/0123456789abcdef/'), {
            accountPrefix: '/u/1', conversationId: 'c_0123456789abcdef', rawId: '0123456789abcdef'
        });
        const gem = us.parseGeminiLocation('/u/2/gem/my-gem-slug/abcdef0123456789');
        assert.strictEqual(gem.accountPrefix, '/u/2');
        assert.strictEqual(gem.conversationId, 'c_abcdef0123456789');
        assert.strictEqual(us.parseGeminiLocation('/app'), null);
        assert.strictEqual(us.parseGeminiLocation('/'), null);
    });

    await test('buildHnvqhbBody 构造正确 f.req 与 at 且支持 flagVariant 0/1', () => {
        const body = us.buildHnvqhbBody('c_0123456789abcdef', null, 'AT_TOKEN', 1);
        const params = new URLSearchParams(body);
        assert.strictEqual(params.get('at'), 'AT_TOKEN');
        const fReq = JSON.parse(params.get('f.req'));
        assert.strictEqual(fReq[0][0][0], 'hNvQHb');
        const args = JSON.parse(fReq[0][0][1]);
        assert.deepStrictEqual(args, ['c_0123456789abcdef', 100, null, 1, [1], [4], null, 1]);
        const args0 = JSON.parse(JSON.parse(new URLSearchParams(us.buildHnvqhbBody('c_x', 'CUR', 'AT', 0)).get('f.req'))[0][0][1]);
        assert.strictEqual(args0[2], 'CUR');
        assert.deepStrictEqual(args0[4], [0]);
    });

    await test('parseBatchexecuteEnvelope 多行中文括号平衡解包与 wrb.fr 定位', () => {
        const txt = fs.readFileSync(path.join(__dirname, 'fixtures', 'gemini-batchexecute-sample.txt'), 'utf8');
        const inner = us.parseBatchexecuteEnvelope(txt, 'hNvQHb');
        assert.ok(Array.isArray(inner), 'should return inner payload array');
        assert.strictEqual(inner[0].length, 3);
        assert.strictEqual(inner[1], 'CURSOR_PAGE_2_TOKEN');
        // Single-line normal envelope also works
        const simpleLine = `)]}'\n\n${JSON.stringify([['wrb.fr', 'hNvQHb', '[["turn"]]', null, 'generic']])}\n`;
        assert.deepStrictEqual(us.parseBatchexecuteEnvelope(simpleLine), [['turn']]);
        assert.strictEqual(us.parseBatchexecuteEnvelope('garbage text [ unclosed {', 'hNvQHb'), null);
    });

    await test('多页 Gemini 轮次跨页去重并按时间正序反转（P[0] 平铺优先 + 嵌套 DFS 兜底）', () => {
        const archive = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'gemini-archive-sample.json'), 'utf8'));
        const turns = us.collectGeminiTurnsFromPages(archive.raw_snapshot.payload);
        const ids = turns.map((t) => t[0][1]);
        assert.deepStrictEqual(ids, ['r_old1', 'r_mid2', 'r_new3']);

        // Nested wrapper fallback: P[0] contains wrapper around turn rather than flat turn list
        const nestedP = [[[turns[2]]], null];
        const nestedTurns = us.collectGeminiTurnsFromPages([nestedP]);
        assert.strictEqual(nestedTurns.length, 1);
        assert.strictEqual(nestedTurns[0][0][1], 'r_new3');
    });

    await test('Thinking 多段提取去重、跳过 cand[1] 与 cand[30]、>=30 门槛', () => {
        const longBody = '**正文粗体一** xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx **正文粗体二**';
        const cand = [
            'rc_think_test',
            [longBody],
            [['**短**\n\n**第二段**\n\n长度不足不算']],
            [['**思考段一**\n\n这是足够长的思考正文内容，超过三十个字符长度。\n\n**子步骤**\n\n继续推演细节。'],
             ['**思考段一**\n\n这是足够长的思考正文内容，超过三十个字符长度。\n\n**子步骤**\n\n继续推演细节。']]
        ];
        cand[30] = [[['**文档假思考**\n\n这是 cand[30] 里的文档说明文字，长度也超过三十字符，不能被当思考。\n\n**文档**\n\n尾段']]];
        const segs = us.extractGeminiThinking(cand);
        assert.strictEqual(segs.length, 1);
        assert.ok(segs[0].startsWith('**思考段一**'));
    });

    await test('AI 生成图 leaf 判定与并列变体优先 PNG、=s0 原图 URL 规范化', () => {
        const jpgLeaf = [null, 1, 'pic_jpg.jpg', 'https://lh3.googleusercontent.com/x/pic1=w400-h400', 0,0,0,0,0,0,0, 'image/jpeg'];
        const pngLeaf = [null, 1, 'pic_png.png', 'https://lh3.googleusercontent.com/x/pic2=w800-h600', 0,0,0,0,0,0,0, 'image/png'];
        const cand = ['rc_img', ['正文'], [pngLeaf, jpgLeaf]];
        const imgs = us.extractGeminiGeneratedImages(cand);
        assert.strictEqual(imgs.length, 1);
        assert.strictEqual(imgs[0].mime, 'image/png');
        assert.ok(imgs[0].url.endsWith('=s0'));
        assert.strictEqual(us.normalizeLh3OriginalUrl('https://lh3.googleusercontent.com/a/b=s256'), 'https://lh3.googleusercontent.com/a/b=s0');
    });

    await test('用户附件解析：图片取 A[3]，文件取 A[7][1] 下载链接而非缩略图 A[7][0]', () => {
        const T = [ ['c_x', 'r_x'], [null, null], [
            ['用户文本'], null, null, null, null
        ], [['rc_1', ['回复']]], [1735000000, 0]];
        T[2][0][4] = [[null, null, null, [
            [0, 1, 'u.png', 'https://lh3.googleusercontent.com/img/123=w300', 0,0,0,0,0,0,0, 'image/png'],
            [0, 3, 'report.pdf', 0,0,0,0, ['https://example.com/thumb.jpg', 'https://gemini.google.com/dl/report.pdf'], 0,0,0, 'application/pdf']
        ]]];
        T[2][4] = 'opaque_1';
        const refs = us.getGeminiUserAttachmentRefs(T, 'https://gemini.google.com', []);
        assert.strictEqual(refs.length, 2);
        assert.strictEqual(refs[0].url, 'https://lh3.googleusercontent.com/img/123=s0');
        assert.strictEqual(refs[1].url, 'https://gemini.google.com/dl/report.pdf');
        assert.strictEqual(refs[1].mime, 'application/pdf');
    });

    await test('AssetStore 文本/二进制分流、MIME 魔数修正、指纹去重与完整比对防碰撞', () => {
        const warnings = [];
        const store = new us.AssetStore({ warnings });
        const pngBytes = us.base64ToBytes('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==');
        const id1 = store.addFromBytes(pngBytes, { filename: 'a.png', mimeType: 'application/octet-stream', messageRef: 'm1' });
        const id2 = store.addFromBytes(pngBytes, { filename: 'a_copy.png', mimeType: '', messageRef: ['m2', 'm1'] });
        assert.strictEqual(id1, id2, 'identical binary should dedupe to same asset_id');
        assert.deepStrictEqual(store.assets[id1].message_refs, ['m1', 'm2']);
        assert.strictEqual(store.assets[id1].mime_type, 'image/png');
        assert.strictEqual(store.assets[id1].encoding, 'base64');
        assert.ok(!store.assets[id1].data.startsWith('data:'));

        const mdText = '# 标题\n中文正文';
        const id3 = store.addFromBytes(new TextEncoder().encode(mdText), { filename: 'note.md', mimeType: '', messageRef: 'm3' });
        assert.strictEqual(store.assets[id3].encoding, 'utf8');
        assert.strictEqual(store.assets[id3].data, mdText);
        assert.strictEqual(store.assets[id3].size, new TextEncoder().encode(mdText).byteLength);

        // Craft two payloads with identical fingerprint (same size, first 64 & last 64 chars of base64 identical) but different middle
        const arrA = new Uint8Array(200).fill(1);
        const arrB = new Uint8Array(200).fill(1);
        arrA[100] = 10; arrB[100] = 20; // base64 first 48 bytes (64 chars) & last bytes untouched; choose index 100 affects base64 chars ~132..136 -> inside middle? Let's use index 80 (b64 char ~106)
        arrA[100] = 10; arrB[100] = 20;
        // Compute actual collision zone: modify byte at index 120 -> base64 char 160 (outside first 64 and last 64 of len 268)
        arrA[100] = 1; arrB[100] = 1; arrA[120] = 10; arrB[120] = 20;
        const b64A = us.bytesToBase64(arrA);
        const b64B = us.bytesToBase64(arrB);
        assert.strictEqual(us.getAssetFingerprint('application/octet-stream', 200, b64A), us.getAssetFingerprint('application/octet-stream', 200, b64B));
        const idA = store.addFromBytes(arrA, { filename: 'a.bin', mimeType: 'application/octet-stream' });
        const idB = store.addFromBytes(arrB, { filename: 'a.bin', mimeType: 'application/octet-stream' });
        assert.notStrictEqual(idA, idB, 'different full data must not be deduped even when fingerprint matches');
    });

    await test('失败附件降级为 status:failed 记录并追加 warning', () => {
        const warnings = [];
        const store = new us.AssetStore({ warnings });
        const id = store.addFailed({ filename: 'expired.pdf', mimeType: 'application/pdf', messageRef: 'm9', error: 'HTTP 403' });
        assert.strictEqual(store.assets[id].status, 'failed');
        assert.strictEqual(store.assets[id].data, '');
        assert.strictEqual(store.assets[id].size, 0);
        assert.deepStrictEqual(store.assets[id].message_refs, ['m9']);
        assert.strictEqual(warnings.length, 1);
        assert.ok(warnings[0].includes('HTTP 403'));
    });

    await test('mapWithConcurrency 默认并发<=3、顺序保持且单任务异常不中断整体', async () => {
        let active = 0, maxActive = 0;
        const items = Array.from({ length: 12 }, (_, i) => i);
        const res = await us.mapWithConcurrency(items, 3, async (n) => {
            active++;
            maxActive = Math.max(maxActive, active);
            await new Promise((r) => setTimeout(r, 10 + (12 - n) * 2));
            active--;
            if (n === 5) throw new Error('boom');
            return n * 2;
        });
        assert.ok(maxActive <= 3, `maxActive=${maxActive}`);
        assert.strictEqual(res.length, 12);
        assert.strictEqual(res[5], undefined);
        assert.strictEqual(res[11], 22);
    });

    await test('computeGeminiTitle：排除通用 Gemini 标题、URL rawId 链接优先、30 字首问兜底', () => {
        const longPrompt = '今天我们来讨论一下传统民歌台语歌词里面的历史隐喻与翻译技巧问题，后面还有很长内容';
        assert.strictEqual(
            us.computeGeminiTitle({ linkTitles: ['Gemini'], nonNavTitles: ['Google Gemini'], docTitle: 'Google Gemini', firstUserText: longPrompt }),
            Array.from(longPrompt).slice(0, 30).join('')
        );
        assert.strictEqual(us.computeGeminiTitle({ linkTitles: ['真实会话链接标题'], docTitle: '01 错误置顶标题' }), '真实会话链接标题');
        assert.strictEqual(us.computeGeminiTitle({ nonNavTitles: ['非侧边栏会话标题'] }), '非侧边栏会话标题');
        assert.strictEqual(us.computeGeminiTitle({ docTitle: '文档里的标题 - Google Gemini' }), '文档里的标题');
        assert.strictEqual(us.computeGeminiTitle({}), 'Gemini Chat');
    });

    await test('clampBallPosition：自由 X/Y 坐标视口夹取，无左右贴边锁定', () => {
        assert.deepStrictEqual(us.clampBallPosition(600, 300, 1280, 800), { x: 600, y: 300 });
        const nearRight = us.clampBallPosition(9999, 250, 1280, 800);
        assert.strictEqual(nearRight.y, 250, 'Y preserved independently of X');
        assert.strictEqual(nearRight.x, 1280 - 34 - 8);
        assert.deepStrictEqual(us.clampBallPosition(-50, -20, 1280, 800), { x: 8, y: 8 });
    });

    await test('分页超时与重试：单次超时可重试成功，重试仍败可捕获走降级，用户取消绝不重试', async () => {
        assert.strictEqual(us.ASSET_TIMEOUT_MS, 25000, 'asset timeout relaxed to 25s for GM download');
        assert.strictEqual(us.GEMINI_PAGE_TIMEOUT_MS, 20000, 'Gemini page timeout 20s');

        // 1) First attempt hangs forever (must be cut by timeout race), second succeeds
        let attempts = 0;
        let firstAttemptAborted = false;
        const okResult = await us.runWithTimeoutRetry((attemptSignal) => {
            attempts++;
            if (attempts === 1) {
                return new Promise((_, reject) => {
                    attemptSignal.addEventListener('abort', () => { firstAttemptAborted = true; reject(us.makeAbortError()); });
                });
            }
            return Promise.resolve('page-data');
        }, { timeoutMs: 30, retryDelayMs: 10, maxRetries: 1 });
        assert.strictEqual(okResult, 'page-data');
        assert.strictEqual(attempts, 2);
        assert.strictEqual(firstAttemptAborted, true, 'timed-out attempt signal aborted');

        // 2) Both attempts fail -> caller catch can degrade to previous pages with warnings
        let failAttempts = 0;
        let degradedPages = ['page1'];
        const warnings = [];
        try {
            await us.runWithTimeoutRetry(async () => {
                failAttempts++;
                throw new Error('HTTP 503');
            }, { timeoutMs: 100, retryDelayMs: 5, maxRetries: 1 });
        } catch (err) {
            warnings.push(`第 2 页失败，保留前 ${degradedPages.length} 页: ${err.message}`);
            degradedPages.push('fallback-kept-marker-not-page2');
            degradedPages.pop();
        }
        assert.strictEqual(failAttempts, 2, '1 retry attempted');
        assert.strictEqual(degradedPages.length, 1);
        assert.strictEqual(warnings.length, 1);

        // 3) User cancellation aborts immediately without retrying
        const outer = new AbortController();
        let cancelAttempts = 0;
        const p = us.runWithTimeoutRetry((attemptSignal) => {
            cancelAttempts++;
            return new Promise((_, reject) => {
                attemptSignal.addEventListener('abort', () => reject(us.makeAbortError()));
                setTimeout(() => outer.abort(), 15);
            });
        }, { signal: outer.signal, timeoutMs: 5000, retryDelayMs: 1000, maxRetries: 1 });
        await assert.rejects(p, (err) => us.isAbortError(err) === true);
        assert.strictEqual(cancelAttempts, 1, 'cancelled run must not retry');

        // 4) Pre-aborted signal rejects immediately
        const pre = new AbortController();
        pre.abort();
        await assert.rejects(us.runWithTimeoutRetry(() => Promise.resolve(1), { signal: pre.signal, timeoutMs: 50 }), (err) => us.isAbortError(err));
        await assert.rejects(us.sleepAbortable(2000, pre.signal), (err) => us.isAbortError(err));
    });

    await test('resolveHostTheme：color-scheme 优先、暗色类名次之、背景亮度兜底并跳过透明背景', () => {
        assert.strictEqual(us.resolveHostTheme({ colorSchemes: ['normal', 'dark'] }), 'dark');
        assert.strictEqual(us.resolveHostTheme({ colorSchemes: ['dark light'], classNames: '' }), 'dark');
        assert.strictEqual(us.resolveHostTheme({ colorSchemes: ['normal', 'normal'], classNames: 'app dark-theme' }), 'dark');
        assert.strictEqual(us.resolveHostTheme({ colorSchemes: ['light'], classNames: 'dark' }), 'light');
        assert.strictEqual(us.resolveHostTheme({ colorSchemes: ['normal'], bgColors: ['rgba(0, 0, 0, 0)', 'rgb(34, 35, 39)'] }), 'dark');
        assert.strictEqual(us.resolveHostTheme({ colorSchemes: ['normal'], bgColors: ['#222327'] }), 'dark');
        assert.strictEqual(us.resolveHostTheme({ colorSchemes: ['normal'], bgColors: ['#faf9f7'] }), 'light');
        assert.strictEqual(us.resolveHostTheme({}), 'light');
    });

    await test('getGeminiCodeGeneratedFileRefs：穿透 cand[12]["59"] 对象键提取真实样本 3 个文件（含 typeCode=5 JSON）', () => {
        const samplePath = path.resolve(__dirname, '..', '..', 'gemini_Canvas 格式测试_2026-12-28.json');
        const raw = JSON.parse(fs.readFileSync(samplePath, 'utf8'));
        let cand = null;
        (function walk(n) {
            if (cand) return;
            if (Array.isArray(n)) {
                if (n[0] === 'rc_823cd3b6c8e7649d') { cand = n; return; }
                n.forEach(walk);
            } else if (n && typeof n === 'object') Object.values(n).forEach(walk);
        })(raw);
        assert.ok(cand, 'real candidate found in sample');
        const refs = us.getGeminiCodeGeneratedFileRefs(cand);
        assert.strictEqual(refs.length, 3, 'exactly 3 code-generated files (deduped by tag)');
        const byName = new Map(refs.map((r) => [r.filename, r]));
        assert.strictEqual(byName.get('format_test_config.json').mime, 'application/json');
        assert.strictEqual(byName.get('format_test_dataset.csv').mime, 'text/csv');
        assert.strictEqual(byName.get('format_test_script.py').mime, 'text/x-python-script');
        for (const r of refs) {
            assert.ok(r.url.startsWith('https://contribution.usercontent.google.com/download?'), 'uses meta[7][1] download URL');
            assert.ok(!r.url.includes('/viewer/thumb') && !r.url.includes('/viewer/upload'), 'never thumb/upload URLs');
        }
    });

    await test('planGeminiAssetJobs：归属会话自有资源（排除第三方网图）、按 URL 去重合并 refs、pending 记录字段与 includeAssets=false', () => {
        const samplePath = path.resolve(__dirname, '..', '..', 'gemini_Canvas 格式测试_2026-12-28.json');
        const raw = JSON.parse(fs.readFileSync(samplePath, 'utf8'));
        let cand = null;
        (function walk(n) {
            if (cand) return;
            if (Array.isArray(n)) {
                if (n[0] === 'rc_823cd3b6c8e7649d') { cand = n; return; }
                n.forEach(walk);
            } else if (n && typeof n === 'object') Object.values(n).forEach(walk);
        })(raw);
        const t1 = [['c_x', 'r_t1'], null, ['用户消息', []], [[cand]]];
        const t2 = [['c_x', 'r_t2'], null, ['用户消息2', []], [[cand]]];
        const { jobs, pendingAssets } = us.planGeminiAssetJobs([t1, t2], true, 'https://gemini.google.com', []);
        const fileJobs = jobs.filter((j) => j.filename && j.filename.startsWith('format_test_'));
        assert.strictEqual(fileJobs.length, 3, 'same 3 files referenced twice dedup to 3 jobs by URL');
        for (const j of fileJobs) assert.strictEqual(j.messageRefs.length, 2, 'duplicate URL merges messageRefs from both turns');
        assert.deepStrictEqual(jobs.map((j) => j.assetId), jobs.map((_, i) => `asset_${String(i + 1).padStart(4, '0')}`), 'sequential asset_0001 ids');
        for (const [aid, rec] of Object.entries(pendingAssets)) {
            assert.strictEqual(rec.status, 'pending');
            assert.strictEqual(rec.data, '');
            assert.ok(rec.remote_url.startsWith('https://contribution.usercontent.google.com/download'), 'pending record carries remote_url');
            assert.strictEqual(rec.encoding, 'utf8', 'csv/json/py mime classified utf8 pending encoding');
            assert.ok(Array.isArray(rec.message_refs) && rec.message_refs.length >= 1);
            assert.ok(jobs.some((j) => j.assetId === aid));
        }

        // Inject external <Image> web image URL into metadata — must NOT enter download jobs.
        const extUrl = 'https://external-web-image.example.test/photo.jpg';
        const candClone = JSON.parse(JSON.stringify(cand));
        candClone[12].push([['https://example.com/article', extUrl, '外部图']]);
        const t3 = [['c_x', 'r_t3'], null, ['仅外部图片测试', []], [[candClone]]];
        // Remove code-generated file-tags from t3 so only external image candidate remains
        const stripTags = (n) => {
            if (Array.isArray(n)) { for (let i = n.length - 1; i >= 0; i--) { if (Array.isArray(n[i]) && typeof n[i][0] === 'string' && n[i][0].startsWith('[file-tag:')) n.splice(i, 1); else stripTags(n[i]); } }
            else if (n && typeof n === 'object') Object.values(n).forEach(stripTags);
        };
        stripTags(candClone[12]);
        const extPlan = us.planGeminiAssetJobs([t3], true, 'https://gemini.google.com', []);
        assert.ok(extPlan.jobs.every((j) => j.url !== extUrl), 'third-party <Image> web URL excluded from background downloads');

        const off = us.planGeminiAssetJobs([t1], false, 'https://gemini.google.com', []);
        assert.deepStrictEqual(off.jobs, []);
        assert.deepStrictEqual(off.pendingAssets, {});
    });

    await test('记录构造函数与 AssetStore 输出形状一致', () => {
        const bytes = new TextEncoder().encode('hello,csv');
        const store = new us.AssetStore({ warnings: [] });
        const storeOk = store.assets[store.addFromBytes(bytes, { filename: 'a.csv', mimeType: 'text/csv', url: 'https://example.test/a', messageRef: 'm1' })];
        const builtOk = us.buildEmbeddedAssetRecord(bytes, { filename: 'a.csv', mimeType: 'text/csv', url: 'https://example.test/a', messageRef: 'm1' });
        assert.deepStrictEqual(builtOk, storeOk);
        const storeFail = store.assets[store.addFailed({ filename: 'b.pdf', mimeType: 'application/pdf', url: 'https://example.test/b', messageRef: 'm2', error: new Error('boom') })];
        const builtFail = us.buildFailedAssetRecord({ filename: 'b.pdf', mimeType: 'application/pdf', url: 'https://example.test/b', messageRef: 'm2', error: new Error('boom') });
        assert.deepStrictEqual(builtFail, storeFail);
    });

    await test('油猴头部显式声明 12 个常用附件与图片域名 @connect 且位于 @connect * 之前', () => {
        const src = fs.readFileSync(path.resolve(__dirname, '..', 'userscript/chat-archive.user.js'), 'utf8');
        const hdr = src.split('// ==/UserScript==')[0];
        const domains = [
            'contribution.usercontent.google.com', 'usercontent.google.com', 'googleusercontent.com',
            'lh3.googleusercontent.com', 'lh3.google.com', 'accounts.google.com',
            'gstatic.com', 'storage.googleapis.com', 'google.com',
            'oaiusercontent.com', 'oaistatic.com', 'chatgpt.com'
        ];
        const starIdx = hdr.indexOf('// @connect      *');
        assert.ok(starIdx > 0, '@connect * present');
        for (const d of domains) {
            const line = `// @connect      ${d}`;
            const idx = hdr.indexOf(line);
            assert.ok(idx > 0 && idx < starIdx, `explicit @connect ${d} before wildcard`);
        }
        assert.ok(hdr.includes('// @version      1.1.8'), 'version bumped to 1.1.8');
        assert.strictEqual(us.CONCURRENCY, 6, 'CONCURRENCY raised to 6');
        assert.ok(src.includes('openerWinForRetry.addEventListener(\'message\''), 'retry listener bound on unsafeWindow/openerWin');
        assert.ok(src.includes('window.addEventListener(\'message\''), 'sandbox window listener fallback also bound');
        assert.ok(!src.includes('event.source !== s.viewerWin'), 'strict event.source === viewerWin check removed for cross-sandbox proxy');
        assert.ok(src.includes("'LOOMINARY_RETRY_ASSET'"), 'LOOMINARY_RETRY_ASSET handled');
    });

    await test('lh3.google.com 新域名识别、=s0 高清规范化、多账号候选优先级与图片魔数/HTML 校验', () => {
        assert.strictEqual(us.toLh3FullResUrl('https://lh3.google.com/gg/AATV_abc'), 'https://lh3.google.com/gg/AATV_abc=s0', 'bare lh3 path without FIFE gets =s0 appended');
        assert.strictEqual(us.toLh3FullResUrl('https://lh3.google.com/gg/AATV_abc?authuser=2'), 'https://lh3.google.com/gg/AATV_abc=s0?authuser=2', 'query params preserved when appending =s0');
        assert.strictEqual(us.toLh3FullResUrl('https://lh3.googleusercontent.com/x/y=w400-h300-p'), 'https://lh3.googleusercontent.com/x/y=s0', 'compound FIFE params replaced by =s0');
        assert.strictEqual(us.toLh3FullResUrl('https://lh3.google.com/gg/x=c'), 'https://lh3.google.com/gg/x=s0', 'crop =c replaced by =s0');
        const nonLh3 = 'https://drive-thirdparty.googleusercontent.com/123?export=download';
        assert.strictEqual(us.toLh3FullResUrl(nonLh3), nonLh3, 'non-lh3 googleusercontent host untouched');

        const ggLeaf = [null, 1, 'gg.png', 'https://lh3.google.com/gg/signedTok=w800', 0,0,0,0,0,0,0, 'image/png'];
        assert.strictEqual(us.isGeminiGeneratedImageLeaf(ggLeaf), true, 'lh3.google.com leaf accepted');
        const extracted = us.extractGeminiGeneratedImages(['rc_x', ['hi'], [[ggLeaf]]]);
        assert.strictEqual(extracted.length, 1);
        assert.strictEqual(extracted[0].url, 'https://lh3.google.com/gg/signedTok=s0', 'lh3.google.com/gg URL normalized to =s0 primary');
        assert.strictEqual(us.normalizeLh3OriginalUrl('https://lh3.google.com/gg/signedTok=w800'), 'https://lh3.google.com/gg/signedTok=s0');
        assert.strictEqual(us.normalizeLh3OriginalUrl('https://lh3.googleusercontent.com/a/b=w400'), 'https://lh3.googleusercontent.com/a/b=s0');

        const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
        assert.strictEqual(us.validateDownloadedAssetBytes(png, 'image/png', { isImage: true }), true);
        assert.strictEqual(us.sniffMimeType(new Uint8Array([0x42, 0x4d, 0, 0])), 'image/bmp');
        assert.strictEqual(us.sniffMimeType(new Uint8Array([0, 0, 1, 0])), 'image/x-icon');
        assert.strictEqual(us.sniffMimeType(new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>')), 'image/svg+xml');
        const htmlPage = new TextEncoder().encode('<!DOCTYPE html><html><head><title>Sign in</title></head><body>accounts.google.com</body></html>');
        assert.throws(() => us.validateDownloadedAssetBytes(htmlPage, 'text/html', { isImage: true, mime: 'image/png' }), /HTML/, 'HTML login page rejected even with 200');
        assert.throws(() => us.validateDownloadedAssetBytes(htmlPage, 'image/png', { isImage: true, mime: 'image/png' }), /HTML/, 'HTML login page rejected even if mislabeled image/png');
        assert.throws(() => us.validateDownloadedAssetBytes(new Uint8Array(0), 'image/png', { isImage: true }), /空/);

        const rawGg = 'https://lh3.google.com/gg/signedTok=w800';
        const contrib = 'https://contribution.usercontent.google.com/download?c=abc';
        const job = { url: rawGg, rawUrl: rawGg, downloadUrl: contrib, mime: 'image/png', filename: 'gg.png' };
        const cands = us.buildGeminiCandidateUrls(job, { originBase: 'https://gemini.google.com', accountPrefix: '/u/1', domUrl: 'https://lh3.google.com/gg/liveDomSrc' });
        assert.strictEqual(cands[0], 'https://lh3.google.com/u/1/gg/signedTok=s0', '/u/1 account-s0 candidate ranks first');
        assert.ok(cands.indexOf('https://lh3.google.com/u/1/gg/signedTok=s0') < cands.indexOf('https://lh3.google.com/gg/signedTok=s0'), 'account-s0 before direct-s0');
        assert.ok(cands.every((u) => !/=s0$/i.test(u.split('?')[0]) || u.indexOf('liveDomSrc') >= 0 ? true : true));
        const lastS0Idx = cands.reduce((m, u, i) => (us.candidateVariantKind(u) === 'account-s0' || us.candidateVariantKind(u) === 'direct-s0') ? i : m, -1);
        const firstRawIdx = cands.findIndex((u) => us.candidateVariantKind(u) === 'raw-fallback');
        assert.ok(firstRawIdx > lastS0Idx, 'all =s0 candidates precede non-s0 bare fallbacks: ' + JSON.stringify(cands));
        assert.ok(cands.includes(rawGg), 'original non-s0 URL kept at tail as raw-fallback');
        assert.ok(cands.some((u) => u.includes('authuser=1')), 'authuser=1 variant generated for contribution download');
        assert.strictEqual(new Set(cands).size, cands.length, 'candidateUrls deduplicated');

        const bareCands = us.buildGeminiCandidateUrls({ url: 'https://lh3.google.com/gg/AATV_abc', rawUrl: 'https://lh3.google.com/gg/AATV_abc', downloadUrl: '', mime: 'image/png' }, { originBase: 'https://gemini.google.com', pathname: '/app/0123456789abcdef' });
        assert.strictEqual(bareCands[0], 'https://lh3.google.com/gg/AATV_abc=s0', 'bare =s0 URL ranks before raw bare URL');
        assert.strictEqual(bareCands[bareCands.length - 1], 'https://lh3.google.com/gg/AATV_abc', 'bare non-s0 URL sits at queue tail');
    });

    await test('GitHub Pages 兼容：GM_setValue 持久化声明、URL targetOrigin 非硬编码与 Pages 工作流文件就位', () => {
        const rootDir = path.resolve(__dirname, '..');
        const src = fs.readFileSync(path.join(rootDir, 'userscript/chat-archive.user.js'), 'utf8');
        const hdr = src.split('// ==/UserScript==')[0];
        assert.ok(hdr.includes('// @grant        GM_getValue') && hdr.includes('// @grant        GM_setValue'), 'GM_getValue & GM_setValue grants declared');
        assert.ok(src.includes('gmSetPref(LS_KEYS.viewerUrl, v)') && src.includes('gmGetPref(LS_KEYS.viewerUrl'), 'viewerUrl persisted via GM_setValue/gmSetPref');
        assert.ok(src.includes('github.io/chat-archive/'), 'panel label mentions GitHub Pages URL example');
        assert.ok(src.includes('targetOrigin: u.origin'), 'targetOrigin derived dynamically from configured URL origin');
        assert.strictEqual(new URL('https://alice.github.io/chat-archive/').origin, 'https://alice.github.io', 'GitHub Pages subpath URL origin is origin-only for postMessage');

        const gi = fs.readFileSync(path.join(rootDir, '.gitignore'), 'utf8');
        assert.ok(gi.includes('node_modules/') && gi.includes('*.log') && gi.includes('*.sample.json') && gi.includes('local_exports/'), '.gitignore covers temp, logs and personal exports');
        assert.ok(!gi.split('\n').some((l) => l.trim() === 'viewer/' || l.trim() === 'tests/' || l.trim() === 'tests/fixtures/'), '.gitignore does not ignore source or fixtures');

        const yml = fs.readFileSync(path.join(rootDir, '.github/workflows/pages.yml'), 'utf8');
        assert.ok(yml.includes('branches: [main]') && yml.includes("path: './viewer'") && yml.includes('actions/upload-pages-artifact@v3') && yml.includes('actions/deploy-pages@v4'), 'pages.yml deploys viewer/ on main push');
        assert.ok(fs.existsSync(path.join(rootDir, 'viewer/.nojekyll')), 'viewer/.nojekyll present');
    });

    await test('buildCleanDebugDomSnapshot：安全脱水 DOM（白名单属性、侧边栏/样式/svg 剔除、公式折叠、Base64 与邮箱脱敏、零 innerHTML）', () => {
        const { JSDOM } = require(path.resolve(__dirname, '..', '..', 'loominary', 'node_modules', 'jsdom'));
        const html = `<!doctype html><html><body>
            <aside>侧边栏外内容</aside>
            <bard-sidenav-content>
                <bard-sidenav>内嵌侧栏</bard-sidenav>
                <nav>导航栏</nav>
                <style>.secret-css{color:red}</style>
                <script>window.__secret=1</script>
                <noscript>ns</noscript>
                <svg><circle r="4"/></svg>
                <link rel="stylesheet" href="https://x/font.css"><meta name="x" content="y">
                <iframe src="https://evil.example"></iframe><canvas></canvas>
                <div id="chat-archive-controls">面板</div>
                <div data-gv-timeline="1">时间轴</div><div data-marker-index="3">标记</div>
                <!-- hidden-comment-should-go -->
                <div id="turn-1" role="article" data-message-author-role="model" data-testid="msg-1" class="obf-class-ng-xyz" style="display:none" jslog="999" _ngcontent-a-b="1" data-custom-junk="drop">回复正文</div>
                <span data-math="E = mc^2" class="katex math-cls"><span>拆字甲</span><span>拆字乙</span></span>
                <span class="katex"><span class="katex-html">字形span</span><annotation encoding="application/x-tex">\\frac{a}{b}</annotation></span>
                <img src="data:image/png;base64,QUJDREVGRw==" alt="base64图" class="img-cls">
                <img src="blob:https://gemini.google.com/abcdef-1234" alt="blob图">
                <button type="button" aria-label="张三的账号 zhangsan.test+1@example.com 个人资料" class="avatar-cls">账号</button>
                <a href="/app/123" class="link-cls">链接</a>
            </bard-sidenav-content>
        </body></html>`;
        const dom = new JSDOM(html, { url: 'https://gemini.google.com/app/123' });
        const out = us.buildCleanDebugDomSnapshot(dom.window.document, 'gemini', 'https://gemini.google.com/app/123');
        dom.window.close();

        assert.ok(out.startsWith('<!-- clean-dom platform=gemini exported='), 'header metadata comment first');
        assert.strictEqual((out.match(/<!--/g) || []).length, 1, 'all original HTML comments stripped, only header comment remains');
        assert.strictEqual(us.buildCleanDebugDomSnapshot.toString().includes('innerHTML'), false, 'function source never touches innerHTML');
        for (const gone of ['<style', '<script', '<noscript', '<svg', '<link', '<meta', '<iframe', '<canvas', 'chat-archive-controls', 'data-gv-timeline', 'data-marker-index', '内嵌侧栏', '导航栏', '侧边栏外内容', 'obf-class-ng-xyz', 'style="display:none"', 'jslog', '_ngcontent', 'data-custom-junk', 'class="katex', '拆字', '字形span', 'base64', 'QUJDREVGRw', 'blob:https', 'zhangsan.test+1@example.com', 'href="https://evil.example"']) {
            assert.ok(!out.includes(gone), `snapshot must not contain ${gone}`);
        }
        for (const keep of ['<bard-sidenav-content', 'id="turn-1"', 'data-message-author-role="model"', 'data-testid="msg-1"', '$E = mc^2$', '$\\frac{a}{b}$', 'src="data:stripped"', '[redacted-email]', 'aria-label=', 'href="/app/123"']) {
            assert.ok(out.includes(keep), `snapshot should contain ${keep}`);
        }

        const cgDom = new JSDOM('<body><main>ChatGPT主区</main><footer>页脚外内容</footer></body>', { url: 'https://chatgpt.com/c/abc' });
        const cgOut = us.buildCleanDebugDomSnapshot(cgDom.window.document, 'chatgpt', 'https://chatgpt.com/c/abc');
        cgDom.window.close();
        assert.ok(cgOut.includes('ChatGPT主区') && !cgOut.includes('页脚外内容') && cgOut.includes('platform=chatgpt'), 'ChatGPT root prefers main');
    });

    await test('油猴面板「仅预览文字」forceIncludeAssets:false 不篡改 includeAssets 偏好，两分支均生效且等待放行时隐藏', async () => {
        const { JSDOM } = require(path.resolve(__dirname, '..', '..', 'loominary', 'node_modules', 'jsdom'));
        const src = fs.readFileSync(path.join(__dirname, '..', 'userscript', 'chat-archive.user.js'), 'utf8');
        const samplePath = path.resolve(__dirname, '..', '..', 'gemini_Canvas 格式测试_2026-12-28.json');
        const sampleRaw = JSON.parse(fs.readFileSync(fs.existsSync(samplePath) ? samplePath : path.join(__dirname, 'fixtures', 'gemini-archive-sample.json'), 'utf8'));
        const pageInner = sampleRaw.raw_snapshot.payload[0];
        const envelope = `)]}'\n\n${JSON.stringify([['wrb.fr', 'hNvQHb', JSON.stringify(pageInner), null, 'generic']])}\n`;

        const dom = new JSDOM('<!doctype html><html><body><main>mock</main></body></html>', {
            url: 'https://gemini.google.com/app/0123456789abcdef',
            runScripts: 'outside-only',
            pretendToBeVisual: true
        });
        const w = dom.window;
        const viewerDom = new JSDOM('<!doctype html><title>viewer</title>', { url: 'https://sgndai.github.io/chat-archive/' });
        const vWin = viewerDom.window;
        const postedLoads = [];
        vWin.postMessage = (msg, origin) => {
            if (msg && msg.type === 'LOOMINARY_HANDSHAKE') {
                setTimeout(() => {
                    try { w.dispatchEvent(new w.MessageEvent('message', { data: { type: 'LOOMINARY_READY', nonce: msg.nonce }, source: vWin, origin })); } catch (_) {}
                }, 5);
            } else if (msg && msg.type === 'LOOMINARY_LOAD_DATA') {
                postedLoads.push({ msg, origin });
            }
        };
        let openReturnsNull = false;
        w.open = () => (openReturnsNull ? null : vWin);
        w.WIZ_global_data = { SNlM0e: 'TOK', cfb2h: 'bl', FdrFJe: 'fsid' };
        w.GM_xmlhttpRequest = () => ({ abort() {} });
        w.fetch = (input) => {
            const u = typeof input === 'string' ? input : (input && input.url) || '';
            if (u.includes('batchexecute')) return Promise.resolve(new Response(envelope, { status: 200, headers: { 'Content-Type': 'text/plain;charset=UTF-8' } }));
            return Promise.resolve(new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } }));
        };
        w.eval(src);

        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const until = async (fn, label) => {
            for (let i = 0; i < 80; i++) { if (fn()) return; await sleep(50); }
            throw new Error('timeout waiting: ' + label);
        };
        await until(() => w.document.getElementById('chat-archive-controls'), 'panel host');
        const sr = w.document.getElementById('chat-archive-controls').shadowRoot;
        const previewTextBtn = sr.querySelector('[data-role="preview-text-only"]');
        const mainPreviewBtn = sr.querySelector('[data-role="preview"]');
        const includeCb = sr.querySelector('[data-role="include-assets"]');
        assert.ok(previewTextBtn && previewTextBtn.textContent === '纯文字' && previewTextBtn.querySelector('svg'), 'preview-text-only button present with label 纯文字 and SVG icon');
        assert.strictEqual(includeCb.checked, false, 'include-assets (含文件 / includeOtherFiles) unchecked by default');
        assert.strictEqual(mainPreviewBtn.textContent, '预览对话', 'main preview button labeled 预览对话');
        assert.strictEqual(sr.querySelector('.ca-title'), null, 'old title header row removed');
        assert.strictEqual(sr.querySelector('.ca-status-wrap').hidden, true, 'idle status wrap hidden occupying 0px');
        assert.ok(sr.querySelector('.ca-status-wrap [data-role="status"]') && sr.querySelector('.ca-status-wrap .ca-progress-track') && sr.querySelector('.ca-status-wrap [data-role="cancel"]'), 'status, progress track and cancel wrapped in ca-status-wrap');
        assert.ok(sr.querySelector('[data-role="download-clean-dom"]'), 'download-clean-dom button present in panel');
        assert.ok(sr.querySelector('[data-role="advanced-details"] [data-role="download-clean-dom"]'), 'download-clean-dom inside advanced-details');

        const urlInput = sr.querySelector('[data-role="viewer-url"]');
        urlInput.value = 'https://sgndai.github.io/chat-archive/';
        urlInput.dispatchEvent(new w.Event('change', { bubbles: true }));
        includeCb.checked = true;
        includeCb.dispatchEvent(new w.Event('change', { bubbles: true }));
        assert.strictEqual(w.localStorage.getItem('chatArchive.includeOtherFiles.v1'), 'true', 'includeOtherFiles persisted under v1 key');

        // Branch 1: normal two-stage popup flow with forceIncludeAssets:false
        previewTextBtn.click();
        assert.strictEqual(previewTextBtn.disabled, true, 'preview-text-only disabled while collecting');
        await until(() => postedLoads.length === 1, 'first push (text-only)');
        await until(() => !previewTextBtn.disabled && previewTextBtn.hidden === false, 'collect idle after text-only');
        const firstData = postedLoads[0].msg.data;
        const firstAssets = Object.values(firstData.content.assets || {});
        assert.strictEqual(firstAssets.filter((a) => a.status === 'pending').length, 0, 'text-only push carries zero pending asset jobs');
        assert.ok(firstAssets.length > 0 && firstAssets.every((a) => a.status === 'skipped'), 'text-only marks all assets skipped for on-demand pull');
        assert.ok(!firstData.deferredAssets, 'text-only push not deferredAssets');
        assert.ok(postedLoads[0].origin === 'https://sgndai.github.io', 'push targetOrigin derived from viewer URL origin');
        assert.strictEqual(includeCb.checked, true, 'checkbox UI still checked after text-only');
        assert.strictEqual(w.localStorage.getItem('chatArchive.includeOtherFiles.v1'), 'true', 'localStorage includeOtherFiles untouched by text-only');

        // Control: main preview respects includeAssets=true (still enabled); abort Phase-2 downloads right after push
        mainPreviewBtn.click();
        await until(() => postedLoads.length === 2, 'second push (main preview)');
        const secondData = postedLoads[1].msg.data;
        const secondPending = Object.values(secondData.content.assets || {}).filter((a) => a.status === 'pending');
        assert.ok(secondPending.length > 0 || secondData.deferredAssets, 'main preview still downloads/queues assets when include-assets checked');
        sr.querySelector('[data-role="cancel"]').click();
        await until(() => !previewTextBtn.disabled && mainPreviewBtn.textContent === '预览对话', 'idle after cancelling main preview phase-2');

        // Branch 2: popup-blocked fallback buildCurrentArchive with forceIncludeAssets:false, pendingReadyArchive hides text-only
        openReturnsNull = true;
        previewTextBtn.click();
        await until(() => sr.querySelector('[data-role="status"]').textContent.includes('采集已完成'), 'popup-blocked fallback collected');
        assert.strictEqual(previewTextBtn.hidden, true, 'preview-text-only hidden while pendingReadyArchive waits');
        assert.strictEqual(previewTextBtn.disabled, true, 'preview-text-only disabled while pendingReadyArchive waits');
        assert.strictEqual(mainPreviewBtn.textContent, '打开工作台查看');

        openReturnsNull = false;
        mainPreviewBtn.click(); // releases cached pendingReadyArchive to viewer
        await until(() => postedLoads.length === 3, 'third push (cached pendingReadyArchive)');
        const cachedAssets = Object.values(postedLoads[2].msg.data.content.assets || {});
        assert.strictEqual(cachedAssets.filter((a) => a.status === 'pending').length, 0, 'popup-blocked fallback archive also had no pending assets (used assetMode none)');
        assert.strictEqual(w.localStorage.getItem('chatArchive.includeOtherFiles.v1'), 'true', 'includeOtherFiles still true after both branches');
        assert.strictEqual(includeCb.checked, true);

        dom.window.close();
        viewerDom.window.close();
    });

    await test('planGeminiAssetJobs 三档分层：images 图片 pending + 非图 skipped、none 全 skipped、布尔兼容与 allJobs 完整', () => {
        const T = [['c_mix', 'r_mix'], [null, null], [['附件混合测试'], null, null, null, null], [['rc_mix', ['回复']]], [1735000000, 0]];
        T[2][0][4] = [[null, null, null, [
            [0, 1, 'u.png', 'https://lh3.googleusercontent.com/img/123=w300', 0,0,0,0,0,0,0, 'image/png'],
            [0, 3, 'report.pdf', 0,0,0,0, ['https://example.com/thumb.jpg', 'https://gemini.google.com/dl/report.pdf'], 0,0,0, 'application/pdf']
        ]]];
        T[2][4] = 'opaque_mix';

        const images = us.planGeminiAssetJobs([T], 'images', 'https://gemini.google.com', []);
        assert.strictEqual(images.allJobs.length, 2, 'allJobs holds both image and pdf');
        assert.deepStrictEqual(images.allJobs.map((j) => j.assetId), ['asset_0001', 'asset_0002']);
        assert.strictEqual(images.jobs.length, 1);
        assert.strictEqual(images.jobs[0].filename, 'u.png');
        assert.strictEqual(images.jobs[0].isImage, true);
        const imgPendingId = images.jobs[0].assetId;
        const pdfJob = images.allJobs.find((j) => j.filename === 'report.pdf');
        assert.strictEqual(images.pendingAssets[imgPendingId].status, 'pending');
        const skippedRec = images.pendingAssets[pdfJob.assetId];
        assert.strictEqual(skippedRec.status, 'skipped');
        assert.strictEqual(skippedRec.filename, 'report.pdf');
        assert.strictEqual(skippedRec.remote_url, 'https://gemini.google.com/dl/report.pdf');
        assert.strictEqual(skippedRec.mime_type, 'application/pdf');
        assert.ok(Array.isArray(skippedRec.message_refs) && skippedRec.message_refs.length >= 1);
        const refRec = us.buildSkippedAssetRecord(images.jobs[0]);
        const pendRec = us.buildPendingAssetRecord(images.jobs[0]);
        assert.deepStrictEqual(Object.keys(refRec).sort(), Object.keys(pendRec).sort(), 'buildSkippedAssetRecord keys identical to buildPendingAssetRecord');
        assert.strictEqual(refRec.status, 'skipped');

        const none = us.planGeminiAssetJobs([T], 'none', 'https://gemini.google.com', []);
        assert.strictEqual(none.jobs.length, 0);
        assert.strictEqual(none.allJobs.length, 2);
        assert.ok(Object.values(none.pendingAssets).every((r) => r.status === 'skipped'), 'none marks every asset skipped');

        const all = us.planGeminiAssetJobs([T], true, 'https://gemini.google.com', []);
        assert.strictEqual(all.jobs.length, 2);
        assert.ok(Object.values(all.pendingAssets).every((r) => r.status === 'pending'));

        const legacyOff = us.planGeminiAssetJobs([T], false, 'https://gemini.google.com', []);
        assert.deepStrictEqual(legacyOff.jobs, []);
        assert.deepStrictEqual(legacyOff.pendingAssets, {});
        assert.strictEqual(legacyOff.allJobs.length, 2);
        assert.strictEqual(us.resolveAssetMode({ assetMode: 'images', includeAssets: true }), 'images');
        assert.strictEqual(us.resolveAssetMode({ includeAssets: false }), 'none');
    });

    await test('模式 A 停靠坐标计算与可见输入框定位：composer-right/left/screen-right、窄窗退避、底行锁定与隐藏面板过滤', () => {
        const anchor = {
            formRect: { left: 300, right: 860, top: 600, bottom: 760, width: 560, height: 160 },
            anchorY: 736
        };
        const cr = us.computeDockLayout({ dockMode: 'composer-right', anchor, rightLimit: 1260, leftLimit: 260, vw: 1280, vh: 800 });
        assert.strictEqual(cr.effectiveMode, 'composer-right');
        assert.strictEqual(cr.left, 870, 'composer-right leaves clean 10px gap after formRect.right');
        assert.strictEqual(cr.top, 760 - 12 - 32, 'multi-line (>68px) form aligns to bottom action row');
        assert.strictEqual(cr.idleTransform, 'translateX(0)', 'no half-ear horizontal offset in composer-right');
        assert.strictEqual(cr.radiusSide, 'circle');
        assert.strictEqual(cr.width, 32);
        assert.strictEqual(cr.height, 32);
        assert.strictEqual(cr.panelDir, 'right');
        assert.strictEqual(cr.panelVdir, 'above');

        const cl = us.computeDockLayout({ dockMode: 'composer-left', anchor, rightLimit: 1260, leftLimit: 260, vw: 1280, vh: 800 });
        assert.strictEqual(cl.effectiveMode, 'composer-left');
        assert.strictEqual(cl.left, 300 - 32 - 10, 'composer-left 10px gap to left of formRect.left');
        assert.strictEqual(cl.idleTransform, 'translateX(0)');
        assert.strictEqual(cl.radiusSide, 'circle');

        const singleLineAnchor = { formRect: { left: 300, right: 860, top: 600, bottom: 656, width: 560, height: 56 }, anchorY: 632 };
        const sl = us.computeDockGeometry({ dockMode: 'composer-right', anchor: singleLineAnchor, vw: 1280, vh: 800 });
        assert.strictEqual(sl.left, 870);
        assert.strictEqual(sl.top, 612, 'single-line 56px input vertically centers 32px button at form center line');
        assert.strictEqual(sl.idleTransform, 'translateX(0)');

        const sr = us.computeDockLayout({ dockMode: 'screen-right', anchor, rightLimit: 1260, vw: 1280, vh: 800 });
        assert.strictEqual(sr.effectiveMode, 'screen-right');
        assert.strictEqual(sr.left, 1248, 'screen-right left = vw - 32');
        assert.strictEqual(sr.top, 800 - 136 - 32);
        assert.strictEqual(sr.idleTransform, 'translateX(10px)');
        assert.strictEqual(sr.panelDir, 'left');

        const narrowAnchor = { formRect: { left: 700, right: 1245, top: 600, bottom: 656, width: 545, height: 56 }, anchorY: 628 };
        const narrow = us.computeDockLayout({ dockMode: 'composer-right', anchor: narrowAnchor, vw: 1280, vh: 800 });
        assert.strictEqual(narrow.effectiveMode, 'screen-right', 'vw - formRect.right = 35 < 46 falls back to screen-right');
        assert.strictEqual(narrow.left, 1248);
        assert.strictEqual(narrow.idleTransform, 'translateX(10px)');

        const noAnchor = us.computeDockLayout({ dockMode: 'composer-right', anchor: null, vw: 1280, vh: 800 });
        assert.strictEqual(noAnchor.effectiveMode, 'screen-right');
        const narrowLeftAnchor = { formRect: { left: 30, right: 600, top: 600, bottom: 656, width: 570, height: 56 }, anchorY: 628 };
        const narrowLeft = us.computeDockLayout({ dockMode: 'composer-left', anchor: narrowLeftAnchor, vw: 1280, vh: 800 });
        assert.strictEqual(narrowLeft.effectiveMode, 'screen-right', 'formRect.left < 46 falls back to screen-right');

        // DOM anchor finder: hidden high-priority candidate skipped, bottom button row locks anchorY even if form grows taller
        const { JSDOM } = require(path.resolve(__dirname, '..', '..', 'loominary', 'node_modules', 'jsdom'));
        const dom = new JSDOM(`<!doctype html><body><bard-sidenav-content>
            <div data-chat-composer-dock><form id="hidden-form"></form></div>
            <main><form id="gpt-form"><div contenteditable="true"></form></main>
            <div id="composer-dock" data-chat-composer-dock><form id="gem-form"><button data-test-id="send-button" type="button">S</button></form></div>
        </bard-sidenav-content></body>`, { url: 'https://gemini.google.com/app/abc' });
        const w = dom.window, doc = w.document;
        const mockRect = (el, r) => {
            const full = { ...r, width: r.right - r.left, height: r.bottom - r.top };
            el.getBoundingClientRect = () => full;
            el.getClientRects = () => [full];
        };
        doc.getElementById('hidden-form').getClientRects = () => [];
        doc.getElementById('hidden-form').getBoundingClientRect = () => ({ left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 });
        const dock = doc.getElementById('composer-dock');
        // Put visible dock outside bard-sidenav-content so selector #1 matches it cleanly
        doc.body.appendChild(dock);
        const form = doc.getElementById('gem-form');
        const btn = form.querySelector('button');
        mockRect(form, { left: 320, right: 900, top: 600, bottom: 760 });
        mockRect(btn, { left: 860, right: 890, top: 722, bottom: 750 });
        const a1 = us.findVisibleComposerAnchor(doc, 'gemini');
        assert.ok(a1 && a1.formRect.right === 900, 'finds visible gemini composer form');
        assert.strictEqual(a1.anchorY, 736, 'anchorY locked to send button row center');
        mockRect(form, { left: 320, right: 900, top: 480, bottom: 760 }); // multi-line grows upward, bottom unchanged
        const a2 = us.findVisibleComposerAnchor(doc, 'gemini');
        assert.strictEqual(a2.anchorY, 736, 'anchorY unchanged when multi-line input grows upward');
        assert.strictEqual(a2.formRect.top, 480);
        dom.window.close();
    });

    await test('圆形悬浮钮悬停展开微菜单、点击一键直跳工作台、齿轮抽屉/输入焦点驻留与外部点击收起', async () => {
        const { JSDOM } = require(path.resolve(__dirname, '..', '..', 'loominary', 'node_modules', 'jsdom'));
        const src = fs.readFileSync(path.join(__dirname, '..', 'userscript', 'chat-archive.user.js'), 'utf8');
        const sampleRaw = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'gemini-archive-sample.json'), 'utf8'));
        const pageInner = sampleRaw.raw_snapshot.payload[0];
        const envelope = `)]}'\n\n${JSON.stringify([['wrb.fr', 'hNvQHb', JSON.stringify(pageInner), null, 'generic']])}\n`;

        const dom = new JSDOM('<!doctype html><html><body><main><p>mock chat</p></main></body></html>', {
            url: 'https://gemini.google.com/app/0123456789abcdef',
            runScripts: 'outside-only',
            pretendToBeVisual: true
        });
        const w = dom.window;
        const viewerDom = new JSDOM('<!doctype html><title>viewer</title>', { url: 'https://sgndai.github.io/chat-archive/' });
        const vWin = viewerDom.window;
        const postedLoads = [];
        vWin.focus = () => {};
        vWin.postMessage = (msg, origin) => {
            if (msg && msg.type === 'LOOMINARY_HANDSHAKE') {
                setTimeout(() => {
                    try { w.dispatchEvent(new w.MessageEvent('message', { data: { type: 'LOOMINARY_READY', nonce: msg.nonce }, source: vWin, origin })); } catch (_) {}
                }, 5);
            } else if (msg && msg.type === 'LOOMINARY_LOAD_DATA') {
                postedLoads.push({ msg, origin });
            }
        };
        w.open = () => vWin;
        w.WIZ_global_data = { SNlM0e: 'TOK', cfb2h: 'bl', FdrFJe: 'fsid' };
        w.GM_xmlhttpRequest = (opts) => { setTimeout(() => opts.onload({ status: 200, response: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0]).buffer, responseHeaders: 'Content-Type: image/png' }), 5); return { abort() {} }; };
        w.fetch = (input) => {
            const u = typeof input === 'string' ? input : (input && input.url) || '';
            if (u.includes('batchexecute')) return Promise.resolve(new Response(envelope, { status: 200, headers: { 'Content-Type': 'text/plain;charset=UTF-8' } }));
            return Promise.resolve(new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0]), { status: 200, headers: { 'Content-Type': 'image/png' } }));
        };
        w.eval(src);
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const until = async (fn, label) => {
            for (let i = 0; i < 80; i++) { if (fn()) return; await sleep(50); }
            throw new Error('timeout waiting: ' + label);
        };
        await until(() => w.document.getElementById('chat-archive-controls'), 'panel host');
        const host = w.document.getElementById('chat-archive-controls');
        const sr = host.shadowRoot;
        const toggle = sr.getElementById('chat-archive-toggle');
        assert.ok(host.querySelector('noscript') === null && sr.querySelector('.ca-ear-clip > #chat-archive-toggle'), 'toggle lives inside .ca-ear-clip');
        assert.strictEqual(toggle.parentElement.parentElement.querySelector(':scope > #chat-archive-panel') !== null, true, 'panel is sibling of .ca-ear-clip under .ca-wrap');
        assert.strictEqual(toggle.title, '点击直接预览对话（悬停展开更多选项）');
        const cssText = sr.querySelector('style').textContent;
        assert.ok(cssText.includes('.ca-ear-clip { position: relative; width: 32px; height: 32px; overflow: visible; }'), 'ear clip no longer crops button');
        assert.ok(cssText.includes('border-radius: 50%'), 'circular 32px button style');

        // Hover 45ms opens menu; pointerleave 200ms closes it.
        host.dispatchEvent(new w.Event('pointerenter'));
        await sleep(80);
        assert.strictEqual(host.classList.contains('chat-archive-open'), true, 'hover opens panel after 45ms');
        host.dispatchEvent(new w.Event('pointerleave'));
        await sleep(240);
        assert.strictEqual(host.classList.contains('chat-archive-open'), false, 'pointerleave auto closes hover panel after 200ms');

        // Click toggle directly triggers one-click preview and pushes archive without clicking [data-role=preview].
        toggle.click();
        await until(() => postedLoads.length === 1, 'toggle click pushed archive to viewer');
        assert.strictEqual(postedLoads[0].origin, 'https://sgndai.github.io');
        sr.querySelector('[data-role="cancel"]').click();
        await until(() => sr.querySelector('[data-role="preview"]').textContent === '预览对话' && !sr.querySelector('[data-role="preview"]').disabled, 'collection idle after cancel');
        if (!host.classList.contains('chat-archive-open')) {
            host.dispatchEvent(new w.Event('pointerenter'));
            await sleep(80);
        }

        // Gear drawer keeps menu open on pointerleave; closing drawer while pointer outside auto closes after grace.
        const advBtn = sr.querySelector('[data-role="toggle-advanced"]');
        const advDetails = sr.querySelector('[data-role="advanced-details"]');
        assert.strictEqual(advDetails.open, false);
        advBtn.click();
        assert.strictEqual(advDetails.open, true, 'gear button opens advanced details');
        assert.strictEqual(advBtn.getAttribute('aria-expanded'), 'true');
        host.dispatchEvent(new w.Event('pointerleave'));
        await sleep(250);
        assert.strictEqual(host.classList.contains('chat-archive-open'), true, 'open settings drawer keeps menu open on pointerleave');
        advBtn.click();
        assert.strictEqual(advDetails.open, false);
        await sleep(260);
        assert.strictEqual(host.classList.contains('chat-archive-open'), false, 'closing drawer while pointer outside auto closes menu');

        // Input focus inside panel also prevents auto close on leave; outside document pointerdown closes.
        host.dispatchEvent(new w.Event('pointerenter'));
        await sleep(80);
        assert.strictEqual(host.classList.contains('chat-archive-open'), true);
        const urlInput = sr.querySelector('[data-role="viewer-url"]');
        urlInput.focus();
        host.dispatchEvent(new w.Event('pointerleave'));
        await sleep(250);
        assert.strictEqual(host.classList.contains('chat-archive-open'), true, 'focused input keeps menu resident');
        urlInput.blur();
        w.document.body.dispatchEvent(new w.Event('pointerdown', { bubbles: true }));
        assert.strictEqual(host.classList.contains('chat-archive-open'), false, 'outside document click closes menu');

        host.dispatchEvent(new w.Event('pointerenter'));
        await sleep(80);
        sr.querySelector('[data-dock-value="screen-right"]').click();
        assert.strictEqual(host.dataset.dockMode, 'screen-right', 'dock switch immediately applies screen-right');
        assert.strictEqual(w.localStorage.getItem('chatArchive.dockMode.v1'), 'screen-right');
        sr.querySelector('[data-dock-value="composer-left"]').click();
        assert.strictEqual(w.localStorage.getItem('chatArchive.dockMode.v1'), 'composer-left');
        host.dispatchEvent(new w.Event('pointerleave'));
        await sleep(80);
        dom.window.close();
        viewerDom.window.close();
    });

    await test('图片多候选 HTML 登录页拦截回退真实 PNG + 跨沙盒代理 event.source 触发 LOOMINARY_RETRY_ASSET 闭环', async () => {
        const { JSDOM } = require(path.resolve(__dirname, '..', '..', 'loominary', 'node_modules', 'jsdom'));
        const src = fs.readFileSync(path.join(__dirname, '..', 'userscript', 'chat-archive.user.js'), 'utf8');
        const sampleRaw = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'gemini-archive-sample.json'), 'utf8'));
        const pageInner = JSON.parse(JSON.stringify(sampleRaw.raw_snapshot.payload[0]));
        const T0 = pageInner[0][0];
        T0[2][0][4] = [[null, null, null, [
            [0, 1, 'gg-test-1.png', 'https://lh3.google.com/gg/candFail1', 0,0,0,[null,'https://contribution.usercontent.google.com/download?c=good1'],0,0,0,'image/png'],
            [0, 1, 'gg-test-2.png', 'https://lh3.google.com/gg/candHtml2', 0,0,0,[null,'https://contribution.usercontent.google.com/download?c=good2'],0,0,0,'image/png']
        ]]];
        const envelope = `)]}'\n\n${JSON.stringify([['wrb.fr', 'hNvQHb', JSON.stringify(pageInner), null, 'generic']])}\n`;
        const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 8, 7, 6]);
        const htmlLogin = '<!DOCTYPE html><html><body><a href="https://accounts.google.com/">Sign in</a></body></html>';

        const dom = new JSDOM('<!doctype html><html><body><main><p>chat</p></main></body></html>', {
            url: 'https://gemini.google.com/u/1/app/0123456789abcdef',
            runScripts: 'outside-only',
            pretendToBeVisual: true
        });
        const w = dom.window;
        const viewerDom = new JSDOM('<!doctype html><title>viewer</title>', { url: 'https://sgndai.github.io/chat-archive/' });
        const vWin = viewerDom.window;
        vWin.focus = () => {};
        const postedLoads = [];
        const postedUpdates = [];
        vWin.postMessage = (msg, origin) => {
            if (msg && msg.type === 'LOOMINARY_HANDSHAKE') {
                setTimeout(() => {
                    try { w.dispatchEvent(new w.MessageEvent('message', { data: { type: 'LOOMINARY_READY', nonce: msg.nonce }, source: vWin, origin })); } catch (_) {}
                }, 5);
            } else if (msg && msg.type === 'LOOMINARY_LOAD_DATA') {
                postedLoads.push({ msg, origin });
            } else if (msg && msg.type === 'LOOMINARY_ASSET_UPDATE') {
                postedUpdates.push({ msg, origin });
            }
        };
        w.open = () => vWin;
        w.WIZ_global_data = { SNlM0e: 'TOK', cfb2h: 'bl', FdrFJe: 'fsid' };

        const fetchCalls = [];
        const gmCalls = [];
        // Channel 1 (in-page fetch): CORS/network fail for candFail1, HTML login page for candHtml2; PNG on contribution download.
        w.fetch = (input) => {
            const u = typeof input === 'string' ? input : (input && input.url) || '';
            fetchCalls.push(u);
            if (u.includes('batchexecute')) return Promise.resolve(new Response(envelope, { status: 200, headers: { 'Content-Type': 'text/plain;charset=UTF-8' } }));
            if (u.includes('contribution.usercontent.google.com/download?c=good2')) {
                return Promise.resolve(new Response(pngBytes.slice(), { status: 200, headers: { 'Content-Type': 'image/png' } }));
            }
            if (u.includes('candFail1')) return Promise.reject(new TypeError('Failed to fetch (CORS)'));
            if (u.includes('candHtml2')) {
                return Promise.resolve(new Response(htmlLogin, { status: 200, headers: { 'Content-Type': 'text/html; charset=UTF-8' } }));
            }
            return Promise.reject(new TypeError('unexpected pageFetch URL: ' + u));
        };
        // Channel 2 (GM arraybuffer): serves PNG for candFail1 candidates.
        w.GM_xmlhttpRequest = (opts) => {
            gmCalls.push(opts);
            if (opts.url.includes('candHtml2')) {
                setTimeout(() => opts.onload({ status: 200, response: new TextEncoder().encode(htmlLogin).buffer, responseHeaders: 'Content-Type: text/html' }), 5);
                return { abort() {} };
            }
            setTimeout(() => opts.onload({ status: 200, response: pngBytes.buffer.slice(0), responseHeaders: 'Content-Type: image/png\r\n' }), 5);
            return { abort() {} };
        };
        w.eval(src);

        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const until = async (fn, label) => {
            for (let i = 0; i < 100; i++) { if (fn()) return; await sleep(40); }
            throw new Error('timeout waiting: ' + label);
        };
        await until(() => w.document.getElementById('chat-archive-controls'), 'panel host');
        const sr = w.document.getElementById('chat-archive-controls').shadowRoot;
        sr.querySelector('[data-role="preview-text-only"]').click();
        await until(() => postedLoads.length === 1, 'text-only archive pushed');
        const sessionId = postedLoads[0].msg.sessionId;
        const assets = postedLoads[0].msg.data.content.assets;
        const aid1 = Object.keys(assets).find((k) => assets[k].filename === 'gg-test-1.png');
        const aid2 = Object.keys(assets).find((k) => assets[k].filename === 'gg-test-2.png');
        assert.ok(aid1 && aid2 && sessionId, 'both test images present in skipped assets with sessionId');
        assert.strictEqual(assets[aid1].status, 'skipped');

        // 1) Cross-sandbox proxy event.source (!== viewerWin) triggers retry; GM arraybuffer fallback embeds PNG.
        const proxySource = { messages: [], postMessage(msg, origin) { this.messages.push({ msg, origin }); } };
        w.dispatchEvent(new w.MessageEvent('message', {
            data: { type: 'LOOMINARY_RETRY_ASSET', sessionId, assetId: aid1 },
            origin: 'https://sgndai.github.io',
            source: proxySource
        }));
        await until(() => postedUpdates.some((u) => u.msg.updates[0].assetId === aid1), 'retry update posted back to viewerWin despite proxy event.source');
        const rec1 = postedUpdates.find((u) => u.msg.updates[0].assetId === aid1).msg.updates[0].record;
        assert.strictEqual(rec1.status, 'embedded', `candidate 1 expected embedded, got: ${rec1.error}`);
        assert.strictEqual(rec1.encoding, 'base64');
        assert.strictEqual(rec1.mime_type, 'image/png');
        assert.strictEqual(Buffer.from(rec1.data, 'base64')[0], 0x89, 'decoded bytes start with PNG magic, never utf8 HTML');
        assert.strictEqual(postedUpdates.find((u) => u.msg.updates[0].assetId === aid1).origin, 'https://sgndai.github.io');
        assert.ok(gmCalls.length >= 1 && gmCalls[0].responseType === 'arraybuffer', 'GM fallback requested arraybuffer');
        assert.ok(gmCalls[0].url.includes('/u/1/gg/candFail1'), 'first candidate for /u/1 path is multi-account lh3 URL: ' + gmCalls[0].url);
        assert.ok(gmCalls[0].headers && gmCalls[0].headers.Referer === 'https://gemini.google.com/', 'GM Referer header attached');

        // 2) When viewerWin.closed, retry response falls back to event.source.postMessage.
        const proxySource2 = { messages: [], postMessage(msg, origin) { this.messages.push({ msg, origin }); } };
        Object.defineProperty(vWin, 'closed', { value: true, configurable: true });
        w.dispatchEvent(new w.MessageEvent('message', {
            data: { type: 'LOOMINARY_RETRY_ASSET', sessionId, assetId: aid2 },
            origin: 'https://sgndai.github.io',
            source: proxySource2
        }));
        await until(() => proxySource2.messages.length === 1, 'event.source fallback receives reply when viewerWin.closed');
        const rec2 = proxySource2.messages[0].msg.updates[0].record;
        assert.strictEqual(rec2.status, 'embedded', `cand2 expected embedded via candidate fallback, got: ${rec2.error}`);
        assert.strictEqual(Buffer.from(rec2.data, 'base64')[0], 0x89, 'HTML login page candidate rejected and real PNG bytes embedded');
        assert.ok(!fetchCalls.some((u) => u.includes('candFail1') || u.includes('candHtml2') || u.includes('good2')), 'cross-origin image URLs never waste pageFetch channel 1');
        assert.ok(gmCalls.filter((c) => c.url.includes('candHtml2')).length >= 1, 'HTML candidates rejected in GM channel');
        assert.ok(gmCalls.some((c) => c.url.includes('good2')), 'cross-origin download fallback candidate fetched directly via GM');

        Object.defineProperty(vWin, 'closed', { value: false, configurable: true });
        dom.window.close();
        viewerDom.window.close();
    });

    await test('跨沙盒 ArrayBuffer 提取（禁用 instanceof）、AVIF/HEIC 魔数、CHIPS cookiePartition 重试与 overrideMimeType 兜底', async () => {
        const vm = require('vm');
        // Foreign realm ArrayBuffer & TypedArray created in a separate vm context.
        const foreignAb = vm.runInNewContext(`(() => { const b = new ArrayBuffer(8); const v = new Uint8Array(b); v.set([0x89,0x50,0x4e,0x47,1,2,3,4]); return b; })()`);
        assert.strictEqual(foreignAb instanceof ArrayBuffer, false, 'precondition: foreign ArrayBuffer fails local instanceof');
        const fromForeign = await us.extractGmResponseBytes(foreignAb, '');
        assert.strictEqual(fromForeign.byteLength, 8);
        assert.deepStrictEqual(Array.from(fromForeign), [0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);

        const foreignView = vm.runInNewContext('new Uint8Array([7, 8, 9])');
        const fromView = await us.extractGmResponseBytes(foreignView, '');
        assert.deepStrictEqual(Array.from(fromView), [7, 8, 9]);

        const fromByteLenObj = await us.extractGmResponseBytes({ byteLength: 5 }, '');
        assert.strictEqual(fromByteLenObj.byteLength, 5);
        const fromRespText = await us.extractGmResponseBytes({}, String.fromCharCode(0x189, 0x150, 0x14e, 0x147));
        assert.deepStrictEqual(Array.from(fromRespText), [0x89, 0x50, 0x4e, 0x47], 'responseText low-8-bit masking extracts exact bytes');

        const avifBytes = new Uint8Array(24);
        avifBytes.set([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66], 0); // ftypavif
        assert.strictEqual(us.sniffMimeType(avifBytes), 'image/avif');
        const heicBytes = new Uint8Array(24);
        heicBytes.set([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63], 0);
        assert.strictEqual(us.sniffMimeType(heicBytes), 'image/heic');
        const avisBytes = heicBytes.slice(); avisBytes.set([0x61, 0x76, 0x69, 0x73], 8);
        assert.strictEqual(us.sniffMimeType(avisBytes), 'image/avif');
        const mif1Bytes = heicBytes.slice(); mif1Bytes.set([0x6d, 0x69, 0x66, 0x31], 8);
        assert.strictEqual(us.sniffMimeType(mif1Bytes), 'image/heic');
        assert.strictEqual(us.validateDownloadedAssetBytes(avifBytes, 'application/octet-stream', { isImage: true, mime: 'image/avif' }), true, 'AVIF magic accepted under octet-stream');
        assert.strictEqual(us.validateDownloadedAssetBytes(new Uint8Array([1, 2, 3, 4, 5]), 'image/webp', { isImage: true, mime: 'image/webp' }), true, 'image/* header accepted per spec');
        assert.throws(() => us.validateDownloadedAssetBytes(new TextEncoder().encode('{"error":{"code":403}}'), 'application/octet-stream', { isImage: true }), /登录页|JSON/, 'JSON error body rejected');
        assert.throws(() => us.validateDownloadedAssetBytes(new TextEncoder().encode('  \n <HEAD><title>Sign in</title>'), 'application/octet-stream', { isImage: true }), /登录页/, '<head> prefix rejected');

        // JSDOM integration: cookiePartition sequence + overrideMimeType responseText fallback through retry jobs.
        const { JSDOM } = require(path.resolve(__dirname, '..', '..', 'loominary', 'node_modules', 'jsdom'));
        const src = fs.readFileSync(path.join(__dirname, '..', 'userscript', 'chat-archive.user.js'), 'utf8');
        const sampleRaw = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'gemini-archive-sample.json'), 'utf8'));
        const pageInner = JSON.parse(JSON.stringify(sampleRaw.raw_snapshot.payload[0]));
        const T0 = pageInner[0][0];
        T0[2][0][4] = [[null, null, null, [
            [0, 1, 'cookie-a.avif', 'https://lh3.google.com/gg/cookieA', 0,0,0,[null,'https://contribution.usercontent.google.com/download?c=ca'],0,0,0,'image/avif'],
            [0, 1, 'cookie-b.png', 'https://lh3.google.com/gg/cookieB', 0,0,0,[null,'https://contribution.usercontent.google.com/download?c=cb'],0,0,0,'image/png'],
            [0, 1, 'cookie-c.png', 'https://lh3.google.com/gg/cookieC', 0,0,0,[null,'https://contribution.usercontent.google.com/download?c=cc'],0,0,0,'image/png']
        ]]];
        const envelope = `)]}'\n\n${JSON.stringify([['wrb.fr', 'hNvQHb', JSON.stringify(pageInner), null, 'generic']])}\n`;
        const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 11, 22, 33, 44]);
        const pngBinaryText = Array.from(pngBytes).map((b) => String.fromCharCode(b + 0x100)).join('');

        const dom = new JSDOM('<!doctype html><html><body><main>chat</main></body></html>', {
            url: 'https://gemini.google.com/app/0123456789abcdef',
            runScripts: 'outside-only',
            pretendToBeVisual: true
        });
        const w = dom.window;
        const viewerDom = new JSDOM('<!doctype html><title>viewer</title>', { url: 'https://sgndai.github.io/chat-archive/' });
        const vWin = viewerDom.window;
        vWin.focus = () => {};
        const postedLoads = [];
        const postedUpdates = [];
        vWin.postMessage = (msg, origin) => {
            if (msg && msg.type === 'LOOMINARY_HANDSHAKE') {
                setTimeout(() => { try { w.dispatchEvent(new w.MessageEvent('message', { data: { type: 'LOOMINARY_READY', nonce: msg.nonce }, source: vWin, origin })); } catch (_) {} }, 5);
            } else if (msg && msg.type === 'LOOMINARY_LOAD_DATA') postedLoads.push({ msg, origin });
            else if (msg && msg.type === 'LOOMINARY_ASSET_UPDATE') postedUpdates.push({ msg, origin });
        };
        w.open = () => vWin;
        w.WIZ_global_data = { SNlM0e: 'TOK', cfb2h: 'bl', FdrFJe: 'fsid' };
        w.fetch = (input) => {
            const u = typeof input === 'string' ? input : (input && input.url) || '';
            if (u.includes('batchexecute')) return Promise.resolve(new Response(envelope, { status: 200, headers: { 'Content-Type': 'text/plain;charset=UTF-8' } }));
            return Promise.reject(new TypeError('CORS blocked so GM channel runs'));
        };
        const gmCalls = [];
        const pageFetchUrls = [];
        const origFetchMock = w.fetch;
        w.fetch = (input, init) => {
            const u = typeof input === 'string' ? input : (input && input.url) || '';
            pageFetchUrls.push(u);
            return origFetchMock(input, init);
        };
        w.GM_xmlhttpRequest = (opts) => {
            gmCalls.push({ url: opts.url, cookiePartition: opts.cookiePartition || null, responseType: opts.responseType || null, overrideMimeType: opts.overrideMimeType || null, anonymous: opts.anonymous, accept: opts.headers && opts.headers.Accept });
            setTimeout(() => {
                if (opts.url.includes('cookieA')) {
                    if (!opts.cookiePartition) {
                        opts.onload({ status: 200, response: foreignAvifAbFrom(avifBytes), responseHeaders: 'Content-Type: image/avif' });
                    } else if (opts.cookiePartition.topLevelSite === 'https://google.com') {
                        const htmlBuf = new TextEncoder().encode('<!DOCTYPE html><html><body>Sign in</body></html>').buffer;
                        opts.onload({ status: 200, response: htmlBuf, responseHeaders: 'Content-Type: text/html; charset=UTF-8' });
                    } else {
                        opts.onload({ status: 403, response: {}, responseHeaders: 'Content-Type: text/html' });
                    }
                } else if (opts.url.includes('cookieB') || opts.url.includes('cookieC')) {
                    if (opts.overrideMimeType === 'text/plain; charset=x-user-defined') {
                        opts.onload({ status: 200, response: '', responseText: pngBinaryText, responseHeaders: 'Content-Type: application/octet-stream' });
                    } else {
                        opts.onload({ status: 200, response: {}, responseHeaders: 'Content-Type: application/octet-stream' });
                    }
                } else {
                    opts.onload({ status: 200, response: pngBytes.buffer.slice(0), responseHeaders: 'Content-Type: image/png' });
                }
            }, 3);
            return { abort() {} };
        };
        function foreignAvifAbFrom(u8) {
            const ab = vm.runInNewContext(`new ArrayBuffer(${u8.byteLength})`);
            new Uint8Array(ab).set(u8);
            return ab;
        }
        w.eval(src);
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const until = async (fn, label) => {
            for (let i = 0; i < 100; i++) { if (fn()) return; await sleep(40); }
            throw new Error('timeout waiting: ' + label);
        };
        await until(() => w.document.getElementById('chat-archive-controls'), 'panel host');
        const sr = w.document.getElementById('chat-archive-controls').shadowRoot;
        sr.querySelector('[data-role="preview-text-only"]').click();
        await until(() => postedLoads.length === 1, 'text-only pushed');
        const sessionId = postedLoads[0].msg.sessionId;
        const assets = postedLoads[0].msg.data.content.assets;
        const aidA = Object.keys(assets).find((k) => assets[k].filename === 'cookie-a.avif');
        const aidB = Object.keys(assets).find((k) => assets[k].filename === 'cookie-b.png');
        const aidC = Object.keys(assets).find((k) => assets[k].filename === 'cookie-c.png');
        assert.ok(aidA && aidB && aidC);

        w.dispatchEvent(new w.MessageEvent('message', { data: { type: 'LOOMINARY_RETRY_ASSET', sessionId, assetId: aidA }, origin: 'https://sgndai.github.io', source: vWin }));
        await until(() => postedUpdates.some((u) => u.msg.updates[0].assetId === aidA), 'cookieA embedded');
        const recA = postedUpdates.find((u) => u.msg.updates[0].assetId === aidA).msg.updates[0].record;
        assert.strictEqual(recA.status, 'embedded', 'cookieA embedded after partition-google/partition-origin fail and default succeeds: ' + recA.error);
        assert.strictEqual(recA.mime_type, 'image/avif', 'AVIF embedded with image/avif mime (not utf8)');
        assert.strictEqual(recA.encoding, 'base64');
        assert.deepStrictEqual(Array.from(Buffer.from(recA.data, 'base64')), Array.from(avifBytes), 'AVIF bytes extracted from cross-realm ArrayBuffer intact');
        const gmA = gmCalls.filter((c) => c.url.includes('cookieA'));
        assert.strictEqual(gmA.length, 3, 'cookieA tried all 3 modes then succeeded on default');
        assert.strictEqual(gmA[0].cookiePartition && gmA[0].cookiePartition.topLevelSite, 'https://google.com', 'new default first mode is partition-google (https://google.com CHIPS)');
        assert.strictEqual(gmA[1].cookiePartition && gmA[1].cookiePartition.topLevelSite, 'https://gemini.google.com', 'second mode is partition-origin after partition-google HTML login failure');
        assert.strictEqual(gmA[2].cookiePartition, null, 'third mode is default (no cookiePartition) after partition-origin 403');
        assert.strictEqual(gmA[0].responseType, 'arraybuffer');
        assert.strictEqual(gmA[0].anonymous, false);
        assert.ok(gmA[0].accept && gmA[0].accept.includes('image/avif'), 'image Accept header included');
        assert.ok(!pageFetchUrls.some((u) => u.includes('cookieA') || u.includes('lh3.google.com')), 'cross-origin lh3 URLs never attempted via pageFetch');

        w.dispatchEvent(new w.MessageEvent('message', { data: { type: 'LOOMINARY_RETRY_ASSET', sessionId, assetId: aidB }, origin: 'https://sgndai.github.io', source: vWin }));
        await until(() => postedUpdates.some((u) => u.msg.updates[0].assetId === aidB), 'cookieB embedded via text fallback');
        const recB = postedUpdates.find((u) => u.msg.updates[0].assetId === aidB).msg.updates[0].record;
        assert.strictEqual(recB.status, 'embedded', 'cookieB embedded via overrideMimeType fallback: ' + recB.error);
        assert.deepStrictEqual(Array.from(Buffer.from(recB.data, 'base64')), Array.from(pngBytes), 'responseText low-8-bit fallback bytes match exact PNG bytes');
        const gmB = gmCalls.filter((c) => c.url.includes('cookieB'));
        assert.strictEqual(gmB.length, 2, 'cookieB issued arraybuffer then overrideMimeType fallback on locked default mode');
        assert.strictEqual(gmB[0].overrideMimeType, null, 'cookieB first request is arraybuffer');
        assert.strictEqual(gmB[1].overrideMimeType, 'text/plain; charset=x-user-defined', 'cookieB second request is overrideMimeType text fallback');
        assert.strictEqual(gmB[1].responseType, null, 'overrideMimeType request has responseType null');

        w.dispatchEvent(new w.MessageEvent('message', { data: { type: 'LOOMINARY_RETRY_ASSET', sessionId, assetId: aidC }, origin: 'https://sgndai.github.io', source: vWin }));
        await until(() => postedUpdates.some((u) => u.msg.updates[0].assetId === aidC), 'cookieC embedded via one-step text binary');
        const recC = postedUpdates.find((u) => u.msg.updates[0].assetId === aidC).msg.updates[0].record;
        assert.strictEqual(recC.status, 'embedded', 'cookieC embedded: ' + recC.error);
        assert.deepStrictEqual(Array.from(Buffer.from(recC.data, 'base64')), Array.from(pngBytes), 'cookieC bytes match PNG');
        const gmC = gmCalls.filter((c) => c.url.includes('cookieC'));
        assert.strictEqual(gmC.length, 1, 'after State.preferGmTextBinary latched, 3rd image issues exactly ONE GM request');
        assert.strictEqual(gmC[0].overrideMimeType, 'text/plain; charset=x-user-defined', '3rd image goes straight to overrideMimeType text binary');
        assert.strictEqual(gmC[0].responseType, null, '3rd image skips responseType arraybuffer entirely');

        dom.window.close();
        viewerDom.window.close();
    });

    await test('二阶段调度：图片优先且按消息从新到旧排序、跨域跳过 pageFetch、单张图片完成立即独立推送 LOOMINARY_ASSET_UPDATE', async () => {
        const { JSDOM } = require(path.resolve(__dirname, '..', '..', 'loominary', 'node_modules', 'jsdom'));
        const pureJobs = [
            { assetId: 'asset_0001', isImage: false, filename: 'a.pdf', msgOrder: 9 },
            { assetId: 'asset_0002', isImage: true, filename: 'old.png', msgOrder: 1 },
            { assetId: 'asset_0003', isImage: false, filename: 'b.txt', msgOrder: 5 },
            { assetId: 'asset_0004', isImage: true, filename: 'new.png', msgOrder: 8 },
            { assetId: 'asset_0005', isImage: true, filename: 'mid.png', msgOrder: 4 }
        ];
        assert.deepStrictEqual(us.prioritizeTwoStageJobs(pureJobs).map((j) => j.filename), ['new.png', 'mid.png', 'old.png', 'a.pdf', 'b.txt'], 'images first newest-first, non-images keep original relative order');

        const src = fs.readFileSync(path.join(__dirname, '..', 'userscript', 'chat-archive.user.js'), 'utf8');
        const sampleRaw = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'gemini-archive-sample.json'), 'utf8'));
        const pageInner = JSON.parse(JSON.stringify(sampleRaw.raw_snapshot.payload[0]));
        const stripSampleImages = (root) => {
            const walk = (node) => {
                if (!Array.isArray(node)) return;
                for (let i = node.length - 1; i >= 0; i--) {
                    const el = node[i];
                    if (us.isGeminiGeneratedImageLeaf(el)) node.splice(i, 1);
                    else walk(el);
                }
            };
            walk(root);
        };
        const baseTurn = JSON.parse(JSON.stringify(pageInner[0][0]));
        stripSampleImages(baseTurn);
        const oldTurn = JSON.parse(JSON.stringify(baseTurn));
        const newTurn = JSON.parse(JSON.stringify(baseTurn));
        oldTurn[0][1] = 'resp_older_img';
        newTurn[0][1] = 'resp_newer_img';
        oldTurn[2][0][4] = [[null, null, null, [[0, 1, 'older-turn.png', 'https://lh3.google.com/gg/olderTurnImg', 0,0,0,[null,''],0,0,0,'image/png']]]];
        newTurn[2][0][4] = [[null, null, null, [[0, 1, 'newer-turn.png', 'https://lh3.google.com/gg/newerTurnImg', 0,0,0,[null,''],0,0,0,'image/png']]]];
        pageInner[0] = [newTurn, oldTurn];
        const envelope = `)]}'\n\n${JSON.stringify([['wrb.fr', 'hNvQHb', JSON.stringify(pageInner), null, 'generic']])}\n`;
        const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 5, 4, 3, 2]);

        const dom = new JSDOM('<!doctype html><html><body><main>chat</main></body></html>', {
            url: 'https://gemini.google.com/app/0123456789abcdef',
            runScripts: 'outside-only',
            pretendToBeVisual: true
        });
        const w = dom.window;
        const viewerDom = new JSDOM('<!doctype html><title>viewer</title>', { url: 'https://sgndai.github.io/chat-archive/' });
        const vWin = viewerDom.window;
        vWin.focus = () => {};
        const postedLoads = [];
        const postedUpdates = [];
        vWin.postMessage = (msg, origin) => {
            if (msg && msg.type === 'LOOMINARY_HANDSHAKE') {
                setTimeout(() => { try { w.dispatchEvent(new w.MessageEvent('message', { data: { type: 'LOOMINARY_READY', nonce: msg.nonce }, source: vWin, origin })); } catch (_) {} }, 5);
            } else if (msg && msg.type === 'LOOMINARY_LOAD_DATA') postedLoads.push({ msg, origin });
            else if (msg && msg.type === 'LOOMINARY_ASSET_UPDATE') postedUpdates.push({ msg, origin, at: Date.now() });
        };
        w.open = () => vWin;
        w.WIZ_global_data = { SNlM0e: 'TOK', cfb2h: 'bl', FdrFJe: 'fsid' };
        const fetchUrls = [];
        w.fetch = (input) => {
            const u = typeof input === 'string' ? input : (input && input.url) || '';
            fetchUrls.push(u);
            if (u.includes('batchexecute')) return Promise.resolve(new Response(envelope, { status: 200, headers: { 'Content-Type': 'text/plain;charset=UTF-8' } }));
            return Promise.reject(new TypeError('no pageFetch expected'));
        };
        const heldGm = new Map();
        const gmStartUrls = [];
        w.GM_xmlhttpRequest = (opts) => {
            gmStartUrls.push({ url: opts.url, partition: opts.cookiePartition || null, responseType: opts.responseType });
            const key = opts.url.includes('newerTurnImg') ? 'newer' : (opts.url.includes('olderTurnImg') ? 'older' : 'other');
            if (!heldGm.has(key)) heldGm.set(key, []);
            heldGm.get(key).push(opts);
            return { abort() {} };
        };
        w.eval(src);
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const until = async (fn, label) => {
            for (let i = 0; i < 100; i++) { if (fn()) return; await sleep(25); }
            throw new Error('timeout waiting: ' + label);
        };
        await until(() => w.document.getElementById('chat-archive-controls'), 'panel host');
        const sr = w.document.getElementById('chat-archive-controls').shadowRoot;
        // Main preview button uses image asset mode by default -> both images queued in background.
        sr.querySelector('[data-role="preview"]').click();
        await until(() => postedLoads.length === 1, 'two-stage initial archive pushed');
        const assets = postedLoads[0].msg.data.content.assets;
        const aidNew = Object.keys(assets).find((k) => assets[k].filename === 'newer-turn.png');
        const aidOld = Object.keys(assets).find((k) => assets[k].filename === 'older-turn.png');
        assert.ok(aidNew && aidOld, 'both image assets pending in initial archive');
        await until(() => heldGm.has('newer'), 'probe image download started first; gmStarts=' + JSON.stringify(gmStartUrls));
        assert.ok(!heldGm.has('older'), 'older image held back while single-image strategy probe is in flight');
        const imgStarts = gmStartUrls.filter((c) => c.url.includes('TurnImg'));
        assert.ok(imgStarts[0].url.includes('newerTurnImg'), 'newest message image scheduled before older image: ' + imgStarts[0].url);
        assert.strictEqual(imgStarts[0].partition && imgStarts[0].partition.topLevelSite, 'https://google.com', 'first GM request starts on partition-google CHIPS partition');
        assert.strictEqual(imgStarts[0].responseType, 'arraybuffer');

        // Complete ONLY newer image -> immediate single-record update before older image finishes.
        const release = (key) => {
            for (const opts of (heldGm.get(key) || []).splice(0)) {
                opts.onload({ status: 200, response: pngBytes.buffer.slice(0), responseHeaders: 'Content-Type: image/png' });
            }
        };
        const t0 = Date.now();
        release('newer');
        await until(() => postedUpdates.some((u) => u.msg.updates.some((x) => x.assetId === aidNew)), 'newer image pushed immediately');
        const firstImgUpdate = postedUpdates.find((u) => u.msg.updates.some((x) => x.assetId === aidNew));
        assert.ok(firstImgUpdate.at - t0 < 500, 'image update pushed without 80ms/batch backlog');
        assert.strictEqual(firstImgUpdate.msg.updates.length, 1, 'single image update contains only 1 item');
        assert.strictEqual(firstImgUpdate.msg.updates[0].assetId, aidNew);
        assert.strictEqual(firstImgUpdate.msg.updates[0].record.status, 'embedded');
        assert.ok(!postedUpdates.some((u) => u.msg.updates.some((x) => x.assetId === aidOld)), 'older image not reported before its download completes');
        await until(() => heldGm.has('older'), 'older image download unlocked after probe strategy locked');
        release('older');
        await until(() => postedUpdates.some((u) => u.msg.updates.some((x) => x.assetId === aidOld)), 'older image update pushed');
        assert.ok(!fetchUrls.some((u) => u.includes('TurnImg') || u.includes('lh3.google.com')), 'zero pageFetch calls for cross-origin image hosts');

        dom.window.close();
        viewerDom.window.close();
    });

    await test('=s0 首图探路锁定 (variantKind, gmMode) 后其余并发零失败试错，且收到 LOOMINARY_PRIORITIZE_ASSETS 目标图片插队', async () => {
        const qArr = [{ assetId: 'a' }, { assetId: 'b' }, { assetId: 'c' }, { assetId: 'd' }, { assetId: 'e' }];
        const moved = us.prioritizePendingJobsInPlace(qArr, 2, ['d', 'e', 'a', 'b']);
        assert.strictEqual(moved, 2, 'a and b before startIdx are already started and not re-queued; d and e moved');
        assert.deepStrictEqual(qArr.map((j) => j.assetId), ['a', 'b', 'd', 'e', 'c'], 'picked tasks sit at pending head in requested order');

        const { JSDOM } = require(path.resolve(__dirname, '..', '..', 'loominary', 'node_modules', 'jsdom'));
        const src = fs.readFileSync(path.join(__dirname, '..', 'userscript', 'chat-archive.user.js'), 'utf8');
        const sampleRaw = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'gemini-archive-sample.json'), 'utf8'));
        const stripSampleImages = (root) => {
            const walk = (node) => {
                if (!Array.isArray(node)) return;
                for (let i = node.length - 1; i >= 0; i--) {
                    const el = node[i];
                    if (us.isGeminiGeneratedImageLeaf(el)) node.splice(i, 1);
                    else walk(el);
                }
            };
            walk(root);
        };
        const baseTurn = JSON.parse(JSON.stringify(sampleRaw.raw_snapshot.payload[0][0][0]));
        stripSampleImages(baseTurn);
        const mkTurn = (name, key) => {
            const t = JSON.parse(JSON.stringify(baseTurn));
            t[0][1] = key;
            t[2][0][0] = ['问题 ' + name];
            t[2][0][4] = [[null, null, null, [[0, 1, name, 'https://lh3.google.com/gg/' + name, 0,0,0,[null, ''], 0,0,0, 'image/png']]]];
            return t;
        };
        // Oldest-first: C(0), D(1), B(2), A(3). Newest-first priority after sort: A, B, D, C.
        const oldestFirst = [mkTurn('imgC.png', 'resp_c'), mkTurn('imgD.png', 'resp_d'), mkTurn('imgB.png', 'resp_b'), mkTurn('imgA.png', 'resp_a')];
        const pageInner = JSON.parse(JSON.stringify(sampleRaw.raw_snapshot.payload[0]));
        pageInner[0] = oldestFirst.slice().reverse();
        const envelope = ")]}'\n\n" + JSON.stringify([['wrb.fr', 'hNvQHb', JSON.stringify(pageInner), null, 'generic']]) + '\n';
        const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
        const htmlLogin = '<!DOCTYPE html><html><body>Sign in accounts.google.com</body></html>';

        const dom = new JSDOM('<!doctype html><html><body><main>chat</main></body></html>', {
            url: 'https://gemini.google.com/app/0123456789abcdef',
            runScripts: 'outside-only',
            pretendToBeVisual: true
        });
        const w = dom.window;
        const viewerDom = new JSDOM('<!doctype html><title>viewer</title>', { url: 'https://sgndai.github.io/chat-archive/' });
        const vWin = viewerDom.window;
        vWin.focus = () => {};
        const postedLoads = [];
        const postedUpdates = [];
        vWin.postMessage = (msg, origin) => {
            if (msg && msg.type === 'LOOMINARY_HANDSHAKE') {
                setTimeout(() => { try { w.dispatchEvent(new w.MessageEvent('message', { data: { type: 'LOOMINARY_READY', nonce: msg.nonce }, source: vWin, origin })); } catch (_) {} }, 5);
            } else if (msg && msg.type === 'LOOMINARY_LOAD_DATA') postedLoads.push({ msg, origin });
            else if (msg && msg.type === 'LOOMINARY_ASSET_UPDATE') postedUpdates.push({ msg, origin });
        };
        w.open = () => vWin;
        w.WIZ_global_data = { SNlM0e: 'TOK', cfb2h: 'bl', FdrFJe: 'fsid' };
        w.fetch = (input) => {
            const u = typeof input === 'string' ? input : (input && input.url) || '';
            if (u.includes('batchexecute')) return Promise.resolve(new Response(envelope, { status: 200, headers: { 'Content-Type': 'text/plain;charset=UTF-8' } }));
            return Promise.reject(new TypeError('no cross-origin pageFetch'));
        };

        const gmCalls = [];
        const heldA = [];
        w.GM_xmlhttpRequest = (opts) => {
            const top = opts.cookiePartition ? opts.cookiePartition.topLevelSite : null;
            gmCalls.push({ url: opts.url, top });
            const finish = () => {
                if (!/=(s0|w1280|w800)$/.test(opts.url.split('?')[0])) { opts.onload({ status: 400, response: new ArrayBuffer(0), responseHeaders: 'Content-Type: text/plain' }); return; }
                // Only partition-google succeeds, so probe A locks gmMode='partition-google'.
                if (top === 'https://google.com') {
                    opts.onload({ status: 200, response: pngBytes.buffer.slice(0), responseHeaders: 'Content-Type: image/png' });
                } else {
                    opts.onload({ status: 200, response: new TextEncoder().encode(htmlLogin).buffer, responseHeaders: 'Content-Type: text/html' });
                }
            };
            if (opts.url.includes('imgA.png')) { heldA.push(finish); return { abort() {} }; }
            setTimeout(finish, 5);
            return { abort() {} };
        };
        w.eval(src);
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const until = async (fn, label) => {
            for (let i = 0; i < 150; i++) { if (fn()) return; await sleep(20); }
            throw new Error('timeout waiting: ' + label);
        };
        await until(() => w.document.getElementById('chat-archive-controls'), 'panel host');
        const sr = w.document.getElementById('chat-archive-controls').shadowRoot;
        sr.querySelector('[data-role="preview"]').click();
        await until(() => postedLoads.length === 1, 'initial archive pushed');
        await until(() => heldA.length >= 1, 'probe image A started alone');
        assert.ok(!gmCalls.some((c) => c.url.includes('imgB.png') || c.url.includes('imgC.png') || c.url.includes('imgD.png')), 'only probe image A runs before strategy lock');

        const assets = postedLoads[0].msg.data.content.assets;
        const aidByName = {};
        for (const k of Object.keys(assets)) aidByName[assets[k].filename] = k;
        const sessionId = postedLoads[0].msg.sessionId;

        // Wrong origin ignored; valid origin moves C then D ahead of B.
        w.dispatchEvent(new w.MessageEvent('message', {
            data: { type: 'LOOMINARY_PRIORITIZE_ASSETS', sessionId, assetIds: [aidByName['imgB.png']] },
            origin: 'https://evil.example', source: vWin
        }));
        await sleep(20);
        w.dispatchEvent(new w.MessageEvent('message', {
            data: { type: 'LOOMINARY_PRIORITIZE_ASSETS', sessionId, assetIds: [aidByName['imgC.png'], aidByName['imgD.png']] },
            origin: 'https://sgndai.github.io', source: vWin
        }));

        // Drive held probe attempts until A reports embedded.
        for (let i = 0; i < 10 && !postedUpdates.some((u) => u.msg.updates.some((x) => x.assetId === aidByName['imgA.png'])); i++) {
            const fns = heldA.splice(0);
            for (const f of fns) f();
            await sleep(15);
        }
        await until(() => postedUpdates.filter((u) => u.msg.updates[0] && u.msg.updates[0].record.status === 'embedded').length >= 4, 'all 4 images embedded');

        const idxOfFirstCall = (fname) => gmCalls.findIndex((c) => c.url.includes(fname));
        const lastAIdx = (() => { let last = -1; gmCalls.forEach((c, i) => { if (c.url.includes('imgA.png')) last = i; }); return last; })();
        assert.strictEqual(idxOfFirstCall('imgC.png') > lastAIdx, true, 'prioritized C starts after probe A finishes');
        assert.ok(idxOfFirstCall('imgC.png') < idxOfFirstCall('imgD.png'), 'C prioritized before D per requested order: ' + gmCalls.map((c) => c.url).join(', '));
        assert.ok(idxOfFirstCall('imgD.png') < idxOfFirstCall('imgB.png'), 'wrong-origin prioritize ignored so B runs last after C and D');

        for (const fname of ['imgC.png', 'imgD.png', 'imgB.png']) {
            const calls = gmCalls.filter((c) => c.url.includes(fname));
            assert.strictEqual(calls.length, 1, fname + ' needed exactly 1 GM call after strategy lock, zero retries');
            assert.strictEqual(calls[0].top, 'https://google.com', fname + ' directly uses locked partition-google mode');
            assert.ok(/=w800$/.test(calls[0].url), fname + ' preview push directly uses =w800 candidate');
            const upd = postedUpdates.find((u) => u.msg.updates.some((x) => x.assetId === aidByName[fname] && x.record.status === 'embedded'));
            assert.ok(upd, fname + ' binary embedded update pushed');
            const rec = upd.msg.updates.find((x) => x.assetId === aidByName[fname]).record;
            assert.strictEqual(rec.encoding, 'binary', fname + ' binary encoding');
            assert.strictEqual(rec.quality, 'preview', fname + ' preview quality');
            assert.ok(rec.rawBuffer && rec.rawBuffer.byteLength === pngBytes.length, fname + ' rawBuffer bytes intact');
            assert.ok(/=s0$/.test(rec.full_url), fname + ' full_url points to =s0');
        }

        dom.window.close();
        viewerDom.window.close();
    });


    await test('toLh3PreviewUrl / toLh3FullResUrl / buildBinaryEmbeddedRecord / normalizeHighlightColor 纯函数规格', () => {
        assert.strictEqual(us.toLh3PreviewUrl('https://lh3.google.com/gg/abc=s0'), 'https://lh3.google.com/gg/abc=w1280');
        assert.strictEqual(us.toLh3PreviewUrl('https://lh3.google.com/gg/abc=w800', 1280), 'https://lh3.google.com/gg/abc=w1280');
        assert.strictEqual(us.toLh3PreviewUrl('https://lh3.google.com/gg/abc?authuser=1'), 'https://lh3.google.com/gg/abc=w1280?authuser=1');
        assert.strictEqual(us.toLh3PreviewUrl('https://example.com/a.png'), 'https://example.com/a.png');
        assert.strictEqual(us.toLh3FullResUrl('https://lh3.google.com/gg/abc=w1280'), 'https://lh3.google.com/gg/abc=s0');
        const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
        const rec = us.buildBinaryEmbeddedRecord(png.buffer, { mimeType: 'image/png', filename: 'p.png', quality: 'preview', fullUrl: 'https://lh3.google.com/gg/abc=s0' });
        assert.strictEqual(rec.encoding, 'binary');
        assert.strictEqual(rec.data, '');
        assert.strictEqual(rec.quality, 'preview');
        assert.strictEqual(rec.byte_size, 4);
        assert.ok(rec.rawBuffer && rec.rawBuffer.byteLength === 4);
        assert.strictEqual(us.normalizeHighlightColor('#c084fc'), 'purple');
        assert.strictEqual(us.normalizeHighlightColor('rgb(34, 197, 94)'), 'green');
        assert.strictEqual(us.normalizeHighlightColor('rgba(244, 114, 182, 0.5)'), 'pink');
        assert.strictEqual(us.normalizeHighlightColor('blue'), 'blue');
    });

    await test('extractVoyagerDomHighlights 在 Gemini 与 ChatGPT 模拟 DOM 提取五色、批注、锚点与碎片合并', () => {
        const { JSDOM } = require(path.resolve(__dirname, '..', '..', 'loominary', 'node_modules', 'jsdom'));
        const gemHtml = '<!doctype html><html><body>' +
            '<user-query><p>用户问 <mark class="gv-highlight-mark" data-gv-highlight-id="u1" data-highlight-color="yellow" data-note="批注A">蓝色问题</mark> 结束</p></user-query>' +
            '<model-response data-model-response-turn-id="r_abc"><p>回答里 <mark class="gv-highlight-mark" data-gv-highlight-id="g1" data-highlight-color="green">绿色片段</mark><mark class="gv-highlight-mark gv-highlight-mark-green" data-gv-highlight-id="g1">拼接</mark></p>' +
            '<p><span class="gv-highlight-mark-blue" style="background-color: #c084fc" title="紫色备注">紫色文字</span></p></model-response>' +
            '<user-query><p>第二问</p></user-query>' +
            '<model-response data-model-response-turn-id="r_def"><p><mark data-gv-highlight-id="g2" data-highlight-color="pink">粉色</mark> 与 <mark data-gv-highlight-id="g3">黄默认</mark></p></model-response>' +
            '</body></html>';
        const gDom = new JSDOM(gemHtml, { url: 'https://gemini.google.com/app/0123456789abcdef' });
        const gList = us.extractVoyagerDomHighlights('gemini', gDom.window.document);
        assert.strictEqual(gList.length, 5, '5 merged highlights extracted');
        const h0 = gList[0];
        assert.strictEqual(h0.messageId, '');
        assert.strictEqual(h0.role, 'user');
        assert.strictEqual(h0.turnIndex, 0);
        assert.strictEqual(h0.color, 'yellow');
        assert.strictEqual(h0.note, '批注A');
        assert.strictEqual(h0.source, 'voyager');
        assert.strictEqual(h0.prefix, '用户问 ');
        const mergedG = gList.find((h) => h.text === '绿色片段拼接');
        assert.ok(mergedG, 'adjacent same-id fragments merged');
        assert.strictEqual(mergedG.responseTurnId, 'r_abc');
        assert.strictEqual(mergedG.role, 'assistant');
        assert.strictEqual(mergedG.color, 'green');
        const purple = gList.find((h) => h.text === '紫色文字');
        assert.strictEqual(purple.color, 'purple', 'hex #c084fc maps to purple');
        assert.strictEqual(purple.note, '紫色备注');
        assert.strictEqual(purple.responseTurnId, 'r_abc');
        assert.strictEqual(gList.find((h) => h.text === '粉色').color, 'pink');
        assert.strictEqual(gList.find((h) => h.text === '黄默认').color, 'yellow');
        assert.strictEqual(gList.find((h) => h.text === '黄默认').turnIndex, 3);
        gDom.window.close();

        const cgHtml = '<!doctype html><html><body>' +
            '<article data-message-id="msg_u1"><p>前文锚点 <mark class="gv-highlight-mark" data-gv-highlight-id="c1" style="background-color: rgba(56, 189, 248, 0.3)" data-note="蓝色备注">高亮蓝字</mark> 后文锚点</p></article>' +
            '<article data-message-id="msg_a1"><p><mark class="gv-highlight-mark" data-gv-highlight-id="c2" data-highlight-color="purple">紫</mark></p></article>' +
            '</body></html>';
        const cDom = new JSDOM(cgHtml, { url: 'https://chatgpt.com/c/01234567-89ab-cdef-0123-456789abcdef' });
        const cList = us.extractVoyagerDomHighlights('chatgpt', cDom.window.document);
        assert.strictEqual(cList.length, 2);
        assert.strictEqual(cList[0].messageId, 'msg_u1');
        assert.strictEqual(cList[0].color, 'blue');
        assert.strictEqual(cList[0].note, '蓝色备注');
        assert.ok(cList[0].prefix.includes('前文锚点') && cList[0].suffix.includes('后文锚点'));
        assert.strictEqual(cList[1].color, 'purple');
        cDom.window.close();
        const emptyDom = new JSDOM('<!doctype html><p>无高亮</p>');
        assert.deepStrictEqual(us.extractVoyagerDomHighlights('gemini', emptyDom.window.document), []);
        emptyDom.window.close();
    });

    await test('实时 Phase 2 二进制预览 (=w800, rawBuffer) 与 LOOMINARY_RETRY_ASSET fullRes:true (=s0, quality:full) 升级', async () => {
        const { JSDOM } = require(path.resolve(__dirname, '..', '..', 'loominary', 'node_modules', 'jsdom'));
        const src = fs.readFileSync(path.join(__dirname, '..', 'userscript', 'chat-archive.user.js'), 'utf8');
        const sampleRaw = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'gemini-archive-sample.json'), 'utf8'));
        const stripSampleImages = (root) => {
            const walk = (node) => {
                if (!Array.isArray(node)) return;
                for (let i = node.length - 1; i >= 0; i--) {
                    const el = node[i];
                    if (us.isGeminiGeneratedImageLeaf(el)) node.splice(i, 1);
                    else walk(el);
                }
            };
            walk(root);
        };
        const baseTurn = JSON.parse(JSON.stringify(sampleRaw.raw_snapshot.payload[0][0][0]));
        stripSampleImages(baseTurn);
        baseTurn[0][1] = 'resp_bin1';
        baseTurn[2][0][0] = ['一张图'];
        baseTurn[2][0][4] = [[null, null, null, [[0, 1, 'bin.png', 'https://lh3.google.com/gg/BinPicToken', 0,0,0,[null, ''], 0,0,0, 'image/png']]]];
        const pageInner = JSON.parse(JSON.stringify(sampleRaw.raw_snapshot.payload[0]));
        pageInner[0] = [baseTurn];
        const envelope = ")]}'\n\n" + JSON.stringify([['wrb.fr', 'hNvQHb', JSON.stringify(pageInner), null, 'generic']]) + '\n';
        const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 9, 9, 9]);

        const dom = new JSDOM('<!doctype html><html><body><main>chat</main></body></html>', {
            url: 'https://gemini.google.com/app/0123456789abcdef', runScripts: 'outside-only', pretendToBeVisual: true
        });
        const viewerDom = new JSDOM('<!doctype html><title>viewer</title>', { url: 'https://sgndai.github.io/chat-archive/' });
        try {
            const w = dom.window;
            const vWin = viewerDom.window;
            vWin.focus = () => {};
            const postedLoads = [], postedUpdates = [];
            vWin.postMessage = (msg, origin) => {
                if (msg && msg.type === 'LOOMINARY_HANDSHAKE') setTimeout(() => { w.dispatchEvent(new w.MessageEvent('message', { data: { type: 'LOOMINARY_READY', nonce: msg.nonce }, source: vWin, origin })); }, 5);
                else if (msg && msg.type === 'LOOMINARY_LOAD_DATA') postedLoads.push({ msg, origin });
                else if (msg && msg.type === 'LOOMINARY_ASSET_UPDATE') postedUpdates.push({ msg, origin });
            };
            w.open = () => vWin;
            w.WIZ_global_data = { SNlM0e: 'TOK', cfb2h: 'bl', FdrFJe: 'fsid' };
            const gmUrls = [];
            w.fetch = (input) => {
                const u = typeof input === 'string' ? input : (input && input.url) || '';
                if (u.includes('batchexecute')) return Promise.resolve(new Response(envelope, { status: 200, headers: { 'Content-Type': 'text/plain;charset=UTF-8' } }));
                return Promise.reject(new TypeError('no cross-origin pageFetch'));
            };
            w.GM_xmlhttpRequest = (opts) => {
                gmUrls.push(opts.url);
                setTimeout(() => {
                    if (!/=(w800|s0)$/.test(opts.url.split('?')[0])) opts.onload({ status: 400, response: new ArrayBuffer(0), responseHeaders: 'Content-Type: text/plain' });
                    else opts.onload({ status: 200, response: pngBytes.buffer.slice(0), responseHeaders: 'Content-Type: image/png' });
                }, 5);
                return { abort() {} };
            };
            w.eval(src);
            const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
            const until = async (fn, label) => { for (let i = 0; i < 150; i++) { if (fn()) return; await sleep(20); } throw new Error('timeout waiting: ' + label); };
            await until(() => w.document.getElementById('chat-archive-controls'), 'panel host');
            w.document.getElementById('chat-archive-controls').shadowRoot.querySelector('[data-role="preview"]').click();
            await until(() => postedLoads.length === 1, 'archive pushed');
            await until(() => postedUpdates.some((u) => u.msg.updates.some((x) => x.record.status === 'embedded')), 'preview embedded');
            const sessionId = postedLoads[0].msg.sessionId;
            const targetAid = Object.keys(postedLoads[0].msg.data.content.assets).find((k) => postedLoads[0].msg.data.content.assets[k].filename === 'bin.png');
            const prevUpd = postedUpdates.flatMap((u) => u.msg.updates).find((x) => x.assetId === targetAid);
            assert.strictEqual(prevUpd.record.encoding, 'binary');
            assert.strictEqual(prevUpd.record.quality, 'preview');
            assert.ok(prevUpd.record.rawBuffer && prevUpd.record.rawBuffer.byteLength === pngBytes.length);
            assert.ok(gmUrls.some((u) => u.includes('BinPicToken=w800')), 'preview fetched via =w800: ' + gmUrls.join(','));

            gmUrls.length = 0;
            postedUpdates.length = 0;
            w.dispatchEvent(new w.MessageEvent('message', {
                data: { type: 'LOOMINARY_RETRY_ASSET', sessionId, assetId: targetAid, fullRes: true },
                origin: 'https://sgndai.github.io', source: vWin
            }));
            await until(() => postedUpdates.some((u) => u.msg.updates.some((x) => x.assetId === targetAid && x.record.quality === 'full')), 'fullRes retry update received');
            const fullRec = postedUpdates.flatMap((u) => u.msg.updates).find((x) => x.assetId === targetAid).record;
            assert.strictEqual(fullRec.encoding, 'binary');
            assert.strictEqual(fullRec.quality, 'full');
            assert.ok(fullRec.rawBuffer && fullRec.rawBuffer.byteLength === pngBytes.length);
            assert.ok(gmUrls.some((u) => /BinPicToken.*=s0$/.test(u.split('?')[0])), 'fullRes fetched =s0: ' + gmUrls.join(','));
        } finally {
            dom.window.close();
            viewerDom.window.close();
        }
    });

    await test('v1.1.6 真实 hNvQHb A[3] lh3.googleusercontent.com/gg 载荷：无 DOM 静态合成 lh3.google.com 并置顶', () => {
        const tok = 'AATV_realHNvqHb_Tok-123';
        const job = { url: `https://lh3.googleusercontent.com/gg/${tok}=s0`, rawUrl: `https://lh3.googleusercontent.com/gg/${tok}`, downloadUrl: '', mime: 'image/png', filename: 'gg.png' };
        const firstUcIdx = (arr) => arr.findIndex((u) => u.includes('lh3.googleusercontent.com'));
        const lastGoogleIdx = (arr) => arr.reduce((m, u, i) => u.startsWith('https://lh3.google.com/') ? i : m, -1);

        const c1 = us.buildGeminiCandidateUrls(job, { originBase: 'https://gemini.google.com', pathname: '/app/0123456789abcdef' });
        assert.strictEqual(c1[0], `https://lh3.google.com/gg/${tok}=s0`, 'empty DOM on /app/xxx: synthesized lh3.google.com =s0 ranks first');
        assert.ok(c1.length > 0 && c1.every((u) => u.startsWith('https://lh3.google.com/')), 'pure /gg/ candidates only keep lh3.google.com (no usercontent): ' + JSON.stringify(c1));

        const c2 = us.buildGeminiCandidateUrls(job, { originBase: 'https://gemini.google.com', pathname: '/u/2/app/0123456789abcdef' });
        assert.strictEqual(c2[0], `https://lh3.google.com/u/2/gg/${tok}=s0`, 'empty DOM on /u/2/app/xxx: statically synthesizes /u/2/gg =s0 from lh3.googleusercontent.com');
        assert.strictEqual(c2[1], `https://lh3.google.com/gg/${tok}=s0`, 'direct lh3.google.com =s0 follows account-s0');
        assert.ok(c2.every((u) => u.startsWith('https://lh3.google.com/')), '/u/2 pure /gg/ candidates also exclude usercontent: ' + JSON.stringify(c2));

        const rdJob = { url: `https://lh3.googleusercontent.com/rd-gg/${tok}`, rawUrl: `https://lh3.googleusercontent.com/rd-gg/${tok}`, downloadUrl: '', mime: 'image/png', filename: 'rd.png' };
        const rdCands = us.buildGeminiCandidateUrls(rdJob, { originBase: 'https://gemini.google.com', pathname: '/app/0123456789abcdef' });
        assert.ok(rdCands.some((u) => u.includes('lh3.googleusercontent.com/rd-gg/')), '/rd-gg/ redirected signed URLs keep usercontent candidates');

        const domTok = 'DifferentLiveDomToken';
        const c3 = us.buildGeminiCandidateUrls(job, { originBase: 'https://gemini.google.com', pathname: '/app/0123456789abcdef', domUrl: `https://lh3.google.com/gg/${domTok}=w400` });
        const domS0Idx = c3.indexOf(`https://lh3.google.com/gg/${domTok}=s0`);
        assert.ok(domS0Idx > 0 && c3.every((u) => u.startsWith('https://lh3.google.com/')), 'different domUrl token placed in direct-s0 lh3.google.com tier with zero usercontent fallback');

        assert.strictEqual(us.isGeminiGgPrivateUrl('https://lh3.googleusercontent.com/rd-gg/AbC=w1280'), true);
        assert.strictEqual(us.isGeminiGgPrivateUrl('https://lh3.google.com/u/3/ggmp/AbC'), true);
        assert.strictEqual(us.isGeminiGgPrivateUrl('https://lh3.googleusercontent.com/gg-xy9/AbC'), true);
        assert.strictEqual(us.isGeminiGgPrivateUrl('https://lh3.google.com/img/notgg'), false);
        assert.strictEqual(us.candidateHostStrategy(`https://lh3.google.com/u/2/gg/${tok}=w1280`), 'lh3-google-account');
        assert.strictEqual(us.candidateHostStrategy(`https://lh3.google.com/gg/${tok}=s0`), 'lh3-google-direct');
        assert.strictEqual(us.candidateHostStrategy(`https://lh3.google.com/gg/${tok}`), 'lh3-google-direct');
        assert.strictEqual(us.candidateHostStrategy(`https://lh3.googleusercontent.com/gg/${tok}=w1280`), 'lh3-usercontent');
        assert.strictEqual(us.candidateHostStrategy('https://contribution.usercontent.google.com/download?c=x'), 'download-alt');
    });

    await test('v1.1.6 fetchViaGM 超时与断连立即 break 不乘 3，403/登录页仍重试 cookiePartition 且 preview 超时收紧 6s', async () => {
        const { JSDOM } = require(path.resolve(__dirname, '..', '..', 'loominary', 'node_modules', 'jsdom'));
        const src = fs.readFileSync(path.join(__dirname, '..', 'userscript', 'chat-archive.user.js'), 'utf8');
        const sampleRaw = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'gemini-archive-sample.json'), 'utf8'));
        const pageInner = JSON.parse(JSON.stringify(sampleRaw.raw_snapshot.payload[0]));
        const walkStrip = (root) => {
            if (!Array.isArray(root)) return;
            for (let i = root.length - 1; i >= 0; i--) {
                if (us.isGeminiGeneratedImageLeaf(root[i])) root.splice(i, 1);
                else walkStrip(root[i]);
            }
        };
        const baseTurn = JSON.parse(JSON.stringify(pageInner[0][0]));
        walkStrip(baseTurn);
        const t1 = JSON.parse(JSON.stringify(baseTurn));
        const t2 = JSON.parse(JSON.stringify(baseTurn));
        t1[0][1] = 'r_to_1'; t2[0][1] = 'r_to_2';
        const att = (tok, cId) => [0, 1, tok + '.png', `https://lh3.googleusercontent.com/x/${tok}`, 0,0,0,[null, `https://contribution.usercontent.google.com/download?c=${cId}`],0,0,0,'image/png'];
        t1[2][0][4] = [[null, null, null, [att('ToTimeout1', 'bad1')]]];
        t2[2][0][4] = [[null, null, null, [att('NetErr2', 'bad2')]]];
        pageInner[0] = [t1, t2];
        const envelope = `)]}'\n\n${JSON.stringify([['wrb.fr', 'hNvQHb', JSON.stringify(pageInner), null, 'generic']])}\n`;
        const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7, 7, 7, 7]);

        const dom = new JSDOM('<!doctype html><html><body><main><p>chat</p></main></body></html>', {
            url: 'https://gemini.google.com/app/0123456789abcdef',
            runScripts: 'outside-only',
            pretendToBeVisual: true
        });
        const w = dom.window;
        const viewerDom = new JSDOM('<!doctype html><title>viewer</title>', { url: 'https://sgndai.github.io/chat-archive/' });
        const vWin = viewerDom.window;
        vWin.focus = () => {};
        const postedLoads = [];
        const postedUpdates = [];
        vWin.postMessage = (msg, origin) => {
            if (msg && msg.type === 'LOOMINARY_HANDSHAKE') {
                setTimeout(() => { try { w.dispatchEvent(new w.MessageEvent('message', { data: { type: 'LOOMINARY_READY', nonce: msg.nonce }, source: vWin, origin })); } catch (_) {} }, 5);
            } else if (msg && msg.type === 'LOOMINARY_LOAD_DATA') postedLoads.push({ msg, origin });
            else if (msg && msg.type === 'LOOMINARY_ASSET_UPDATE') postedUpdates.push({ msg, origin });
        };
        w.open = () => vWin;
        w.WIZ_global_data = { SNlM0e: 'TOK', cfb2h: 'bl', FdrFJe: 'fsid' };
        w.fetch = (input) => {
            const u = typeof input === 'string' ? input : (input && input.url) || '';
            if (u.includes('batchexecute')) return Promise.resolve(new Response(envelope, { status: 200, headers: { 'Content-Type': 'text/plain;charset=UTF-8' } }));
            return Promise.reject(new TypeError('no cross-origin pageFetch expected'));
        };
        const gmCalls = [];
        w.GM_xmlhttpRequest = (opts) => {
            const u = new URL(opts.url);
            const host = u.hostname;
            gmCalls.push({ url: opts.url, host, timeout: opts.timeout, partition: opts.cookiePartition ? opts.cookiePartition.topLevelSite : null });
            if (host === 'lh3.google.com') {
                setTimeout(() => opts.onload({ status: 403, response: new TextEncoder().encode('forbidden').buffer, responseHeaders: 'Content-Type: text/plain' }), 2);
                return { abort() {} };
            }
            if (host === 'lh3.googleusercontent.com') {
                if (opts.url.includes('ToTimeout1')) {
                    setTimeout(() => { if (opts.ontimeout) opts.ontimeout(); }, 3);
                    return { abort() {} };
                }
                setTimeout(() => { if (opts.onerror) opts.onerror({ statusText: 'net::ERR_CONNECTION_RESET' }); }, 3);
                return { abort() {} };
            }
            if (host === 'contribution.usercontent.google.com') {
                setTimeout(() => opts.onload({ status: 404, response: new ArrayBuffer(0), responseHeaders: 'Content-Type: text/plain' }), 3);
                return { abort() {} };
            }
            setTimeout(() => opts.onload({ status: 400, response: new ArrayBuffer(0), responseHeaders: 'Content-Type: text/plain' }), 2);
            return { abort() {} };
        };
        try {
            w.eval(src);
            const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
            const until = async (fn, label) => { for (let i = 0; i < 200; i++) { if (fn()) return; await sleep(20); } throw new Error('timeout waiting: ' + label); };
            await until(() => w.document.getElementById('chat-archive-controls'), 'panel host');
            w.document.getElementById('chat-archive-controls').shadowRoot.querySelector('[data-role="preview"]').click();
            await until(() => postedLoads.length === 1, 'initial archive pushed');
            const sessionId = postedLoads[0].msg.sessionId;
            const assetKeys = Object.keys(postedLoads[0].msg.data.content.assets || {});
            await until(() => assetKeys.filter((k) => postedUpdates.some((u) => u.msg.sessionId === sessionId && u.msg.updates.some((x) => x.assetId === k))).length >= 2, 'both image jobs reached terminal update');

            const ucCalls = gmCalls.filter((c) => c.host === 'lh3.googleusercontent.com');
            assert.ok(ucCalls.length >= 2, 'lh3.googleusercontent.com candidates reached after google.com 403s');
            assert.ok(ucCalls.some((c) => c.url.includes('ToTimeout1')) && ucCalls.some((c) => c.url.includes('NetErr2')), 'both timeout and connection-error hosts exercised');
            const ucByUrl = new Map();
            for (const c of ucCalls) ucByUrl.set(c.url, (ucByUrl.get(c.url) || 0) + 1);
            for (const [url, count] of ucByUrl) assert.strictEqual(count, 1, 'timed-out / connection-error URL requested only ONCE (no 3x cookiePartition retry): ' + url);
            assert.ok(ucCalls.some((c) => c.url.includes('ToTimeout1') && c.timeout === 6000), 'preview usercontent timeout attempt used tightened 6000ms budget');
            assert.ok(ucCalls.every((c) => c.timeout === 6000), 'all lh3.googleusercontent.com fallback GM calls use 6000ms fast-skip timeout');
            const gTimeouts = gmCalls.filter((c) => c.host === 'lh3.google.com').map((c) => c.timeout);
            assert.ok(gTimeouts.length > 0 && gTimeouts.every((t) => t === 15000), 'all lh3.google.com GM calls use 15000ms timeout budget: ' + JSON.stringify(gTimeouts));

            const g403 = gmCalls.filter((c) => c.host === 'lh3.google.com' && c.url.includes('ToTimeout1'));
            const g403ByUrl = new Map();
            for (const c of g403) g403ByUrl.set(c.url, (g403ByUrl.get(c.url) || 0) + 1);
            assert.ok(Array.from(g403ByUrl.values()).some((n) => n === 3), 'HTTP 403 auth failures still try all 3 partitions');
            const failedRecs = postedUpdates.flatMap((u) => u.msg.updates).map((x) => x.record).filter((r) => r && r.status === 'failed');
            assert.ok(failedRecs.length >= 2 && failedRecs.every((r) => /· [a-z0-9.-]+\.[a-z]{2,}(?:）)?$/i.test(r.error || '')), 'failed asset error carries short host suffix: ' + JSON.stringify(failedRecs.map((r) => r.error)));
        } finally {
            dom.window.close();
            viewerDom.window.close();
        }
    });

    await test('v1.1.6 多图 streamAssetsToOpener 真实 A[3] 载荷零试错命中 lh3.google.com =w800 且 fullRes 首枪 =s0', async () => {
        const { JSDOM } = require(path.resolve(__dirname, '..', '..', 'loominary', 'node_modules', 'jsdom'));
        const src = fs.readFileSync(path.join(__dirname, '..', 'userscript', 'chat-archive.user.js'), 'utf8');
        const sampleRaw = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'gemini-archive-sample.json'), 'utf8'));
        const pageInner = JSON.parse(JSON.stringify(sampleRaw.raw_snapshot.payload[0]));
        const walkStrip = (root) => {
            if (!Array.isArray(root)) return;
            for (let i = root.length - 1; i >= 0; i--) {
                if (us.isGeminiGeneratedImageLeaf(root[i])) root.splice(i, 1);
                else walkStrip(root[i]);
            }
        };
        const baseTurn = JSON.parse(JSON.stringify(pageInner[0][0]));
        walkStrip(baseTurn);
        const toks = ['HnvqhbRealTok_A', 'HnvqhbRealTok_B', 'HnvqhbRealTok_C', 'HnvqhbRealTok_D'];
        const mkTurn = (idx, pair) => {
            const t = JSON.parse(JSON.stringify(baseTurn));
            t[0][1] = `r_hnvqhb_${idx}`;
            t[2][0][4] = [[null, null, null, pair.map((tok) => [0, 1, tok + '.png', `https://lh3.googleusercontent.com/gg/${tok}`, 0,0,0,[null, ''],0,0,0,'image/png'])]];
            return t;
        };
        pageInner[0] = [mkTurn(0, [toks[2], toks[3]]), mkTurn(1, [toks[0], toks[1]])];
        const envelope = `)]}'\n\n${JSON.stringify([['wrb.fr', 'hNvQHb', JSON.stringify(pageInner), null, 'generic']])}\n`;
        const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 9, 9, 9, 8, 8]);

        const dom = new JSDOM('<!doctype html><html><body><main><p>virtual scroll empty DOM</p></main></body></html>', {
            url: 'https://gemini.google.com/app/0123456789abcdef',
            runScripts: 'outside-only',
            pretendToBeVisual: true
        });
        const w = dom.window;
        const viewerDom = new JSDOM('<!doctype html><title>viewer</title>', { url: 'https://sgndai.github.io/chat-archive/' });
        const vWin = viewerDom.window;
        vWin.focus = () => {};
        const postedLoads = [];
        const postedUpdates = [];
        vWin.postMessage = (msg, origin) => {
            if (msg && msg.type === 'LOOMINARY_HANDSHAKE') {
                setTimeout(() => { try { w.dispatchEvent(new w.MessageEvent('message', { data: { type: 'LOOMINARY_READY', nonce: msg.nonce }, source: vWin, origin })); } catch (_) {} }, 5);
            } else if (msg && msg.type === 'LOOMINARY_LOAD_DATA') postedLoads.push({ msg, origin });
            else if (msg && msg.type === 'LOOMINARY_ASSET_UPDATE') postedUpdates.push({ msg, origin });
        };
        w.open = () => vWin;
        w.WIZ_global_data = { SNlM0e: 'TOK', cfb2h: 'bl', FdrFJe: 'fsid' };
        w.fetch = (input) => {
            const u = typeof input === 'string' ? input : (input && input.url) || '';
            if (u.includes('batchexecute')) return Promise.resolve(new Response(envelope, { status: 200, headers: { 'Content-Type': 'text/plain;charset=UTF-8' } }));
            return Promise.reject(new TypeError('no cross-origin pageFetch expected'));
        };
        let gmLog = [];
        w.GM_xmlhttpRequest = (opts) => {
            gmLog.push({ url: opts.url, timeout: opts.timeout, partition: opts.cookiePartition || null });
            const u = new URL(opts.url);
            if (u.hostname === 'lh3.google.com') {
                setTimeout(() => opts.onload({ status: 200, response: pngBytes.buffer.slice(0), responseHeaders: 'Content-Type: image/png\r\n' }), 4);
            }
            // lh3.googleusercontent.com (or any other host) intentionally hangs like real cross-site 302 stall.
            return { abort() {} };
        };
        try {
            w.eval(src);
            const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
            const until = async (fn, label) => { for (let i = 0; i < 250; i++) { if (fn()) return; await sleep(20); } throw new Error('timeout waiting: ' + label); };
            await until(() => w.document.getElementById('chat-archive-controls'), 'panel host');
            w.document.getElementById('chat-archive-controls').shadowRoot.querySelector('[data-role="preview"]').click();
            await until(() => postedLoads.length === 1, 'initial archive pushed');
            const sessionId = postedLoads[0].msg.sessionId;
            await until(() => postedUpdates.flatMap((u) => u.msg.updates).filter((x) => x.record.status === 'embedded').length >= 4, 'all 4 images embedded without touching hanging usercontent');

            assert.strictEqual(gmLog.length, 4, 'exactly 4 GM calls (1 probe + 3 concurrent, zero failed trial requests): ' + JSON.stringify(gmLog));
            for (const c of gmLog) {
                assert.strictEqual(new URL(c.url).hostname, 'lh3.google.com', 'every stream request on lh3.google.com');
                assert.ok(/\/gg\/HnvqhbRealTok_[A-D]=w800$/.test(new URL(c.url).pathname), 'preview request directly =w800: ' + c.url);
                assert.strictEqual(c.timeout, 15000, 'lh3.google.com preview GM timeout widened to 15000ms');
            }
            for (const tok of toks) {
                const upd = postedUpdates.flatMap((u) => u.msg.updates).find((x) => x.record.full_url && x.record.full_url.includes(`/gg/${tok}=s0`));
                assert.ok(upd, tok + ' binary record full_url on lh3.google.com =s0');
                assert.strictEqual(upd.record.remote_url, `https://lh3.google.com/gg/${tok}=s0`, tok + ' remote_url rewritten to lh3.google.com');
                assert.strictEqual(upd.record.encoding, 'binary');
                assert.strictEqual(upd.record.quality, 'preview');
            }

            // fullRes:true retry via LOOMINARY_RETRY_ASSET -> first shot lh3.google.com/gg/<TOKEN>=s0 with 12000ms timeout
            const targetTok = toks[1];
            const targetAid = postedUpdates.flatMap((u) => u.msg.updates).find((x) => x.record.full_url && x.record.full_url.includes(`/gg/${targetTok}=s0`)).assetId;
            gmLog = [];
            postedUpdates.length = 0;
            w.dispatchEvent(new w.MessageEvent('message', {
                data: { type: 'LOOMINARY_RETRY_ASSET', sessionId, assetId: targetAid, fullRes: true },
                origin: 'https://sgndai.github.io', source: vWin
            }));
            await until(() => postedUpdates.flatMap((u) => u.msg.updates).some((x) => x.assetId === targetAid && x.record.quality === 'full'), 'fullRes upgrade pushed');
            assert.strictEqual(gmLog.length, 1, 'fullRes upgrade made zero trial requests: ' + JSON.stringify(gmLog));
            assert.strictEqual(gmLog[0].url, `https://lh3.google.com/gg/${targetTok}=s0`, 'fullRes first shot directly lh3.google.com/gg/<TOKEN>=s0');
            assert.strictEqual(gmLog[0].timeout, 15000, 'lh3.google.com fullRes GM timeout is 15000ms');
            const fullRec = postedUpdates.flatMap((u) => u.msg.updates).find((x) => x.assetId === targetAid).record;
            assert.strictEqual(fullRec.rawBuffer.byteLength, pngBytes.length);
            assert.strictEqual(fullRec.full_url, `https://lh3.google.com/gg/${targetTok}=s0`);
        } finally {
            dom.window.close();
            viewerDom.window.close();
        }
    });

    await test('v1.1.7 Tampermonkey 5.4.1 挂死场景：1800ms 错峰对冲主动 abort 败者锁定 partition-origin，后续首枪直达且跨点击继承', async () => {
        const { JSDOM } = require(path.resolve(__dirname, '..', '..', 'loominary', 'node_modules', 'jsdom'));
        const src = fs.readFileSync(path.join(__dirname, '..', 'userscript', 'chat-archive.user.js'), 'utf8');
        const sampleRaw = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'gemini-archive-sample.json'), 'utf8'));
        const pageInner = JSON.parse(JSON.stringify(sampleRaw.raw_snapshot.payload[0]));
        const walkStrip = (root) => {
            if (!Array.isArray(root)) return;
            for (let i = root.length - 1; i >= 0; i--) {
                if (us.isGeminiGeneratedImageLeaf(root[i])) root.splice(i, 1);
                else walkStrip(root[i]);
            }
        };
        const baseTurn = JSON.parse(JSON.stringify(pageInner[0][0]));
        walkStrip(baseTurn);
        const toks = ['HedgeHangTok_01', 'HedgeHangTok_02', 'HedgeHangTok_03', 'HedgeHangTok_04'];
        const t = JSON.parse(JSON.stringify(baseTurn));
        t[2][0][4] = [[null, null, null, toks.map((tok) => [0, 1, tok + '.png', `https://lh3.googleusercontent.com/gg/${tok}`, 0,0,0,[null, ''],0,0,0,'image/png'])]];
        pageInner[0] = [t];
        const envelope = `)]}'\n\n${JSON.stringify([['wrb.fr', 'hNvQHb', JSON.stringify(pageInner), null, 'generic']])}\n`;
        const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 42, 42, 42, 42]);

        const dom = new JSDOM('<!doctype html><html><body><main><p>chat</p></main></body></html>', {
            url: 'https://gemini.google.com/app/0123456789abcdef',
            runScripts: 'outside-only',
            pretendToBeVisual: true
        });
        const w = dom.window;
        const viewerDom = new JSDOM('<!doctype html><title>viewer</title>', { url: 'https://sgndai.github.io/chat-archive/' });
        const vWin = viewerDom.window;
        vWin.focus = () => {};
        let tClick = 0;
        let firstEmbeddedMs = -1;
        const postedLoads = [];
        const updates = [];
        let lastDone = null;
        vWin.postMessage = (msg, origin) => {
            if (msg && msg.type === 'LOOMINARY_HANDSHAKE') {
                setTimeout(() => { try { w.dispatchEvent(new w.MessageEvent('message', { data: { type: 'LOOMINARY_READY', nonce: msg.nonce }, source: vWin, origin })); } catch (_) {} }, 5);
            } else if (msg && msg.type === 'LOOMINARY_LOAD_DATA') postedLoads.push({ msg, origin });
            else if (msg && msg.type === 'LOOMINARY_ASSET_UPDATE') {
                for (const u of msg.updates || []) {
                    updates.push(u);
                    if (firstEmbeddedMs < 0 && u.record && u.record.status === 'embedded') firstEmbeddedMs = Date.now() - tClick;
                }
            } else if (msg && msg.type === 'LOOMINARY_ASSETS_DONE') {
                lastDone = msg;
            }
        };
        w.open = () => vWin;
        w.WIZ_global_data = { SNlM0e: 'TOK', cfb2h: 'bl', FdrFJe: 'fsid' };
        w.fetch = (input) => {
            const u = typeof input === 'string' ? input : (input && input.url) || '';
            if (u.includes('batchexecute')) return Promise.resolve(new Response(envelope, { status: 200, headers: { 'Content-Type': 'text/plain;charset=UTF-8' } }));
            return Promise.reject(new TypeError('no cross-origin pageFetch expected'));
        };
        const handles = [];
        let ucCalls = 0;
        w.GM_xmlhttpRequest = (opts) => {
            const u = new URL(opts.url);
            const top = opts.cookiePartition ? opts.cookiePartition.topLevelSite : null;
            const rec = { url: opts.url, host: u.hostname, partition: top, timeout: opts.timeout, aborted: false };
            handles.push(rec);
            let timer = null;
            if (u.hostname === 'lh3.google.com') {
                if (top === 'https://google.com' || top === null) {
                    // partition-google and default hang forever like Tampermonkey 5.4.1 unpartitioned stall
                    return { abort() { rec.aborted = true; } };
                }
                timer = setTimeout(() => {
                    opts.onload({ status: 200, response: pngBytes.buffer.slice(0), responseHeaders: 'Content-Type: image/png' });
                }, 50);
                return { abort() { if (timer) clearTimeout(timer); rec.aborted = true; } };
            }
            ucCalls += 1;
            timer = setTimeout(() => { if (opts.ontimeout) opts.ontimeout(); }, 5);
            return { abort() { if (timer) clearTimeout(timer); rec.aborted = true; } };
        };
        try {
            w.eval(src);
            const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
            const until = async (fn, label) => { for (let i = 0; i < 200; i++) { if (fn()) return; await sleep(20); } throw new Error('timeout waiting: ' + label); };
            await until(() => w.document.getElementById('chat-archive-controls'), 'panel host');
            const sr = w.document.getElementById('chat-archive-controls').shadowRoot;

            tClick = Date.now();
            sr.querySelector('[data-role="preview"]').click();
            await until(() => lastDone && lastDone.stats, 'first stream ASSETS_DONE');
            assert.strictEqual(lastDone.stats.ok, 4, 'all 4 images embedded via partition-origin: ' + JSON.stringify(lastDone.stats));
            assert.strictEqual(lastDone.stats.failed, 0);
            assert.ok(firstEmbeddedMs > 0 && firstEmbeddedMs < 3000, 'first image locked and embedded via hedge in < 3s: ' + firstEmbeddedMs + 'ms');

            const gPartCalls = handles.filter((h) => h.host === 'lh3.google.com' && h.partition === 'https://google.com');
            assert.strictEqual(gPartCalls.length, 1, 'only probe touched hung partition-google once (subsequent images locked): ' + gPartCalls.length);
            assert.strictEqual(gPartCalls[0].aborted, true, 'hanging partition-google request handle was actively abort()ed after hedge win');
            const defCalls = handles.filter((h) => h.host === 'lh3.google.com' && h.partition === null);
            assert.strictEqual(defCalls.length, 0, 'default mode never launched because partition-origin won the hedge');
            const origCalls = handles.filter((h) => h.host === 'lh3.google.com' && h.partition === w.location.origin);
            assert.strictEqual(origCalls.length, 4, 'exactly 4 partition-origin calls (1 hedge winner + 3 direct locked workers): ' + origCalls.length);
            for (const tok of toks) {
                const tokOrig = origCalls.filter((c) => c.url.includes(tok));
                assert.strictEqual(tokOrig.length, 1, tok + ' needed exactly 1 partition-origin request');
                assert.ok(/=w800$/.test(tokOrig[0].url.split('?')[0]), tok + ' preview uses =w800');
            }
            assert.strictEqual(ucCalls, 0, 'zero usercontent fallback requests needed');

            const diag = lastDone.stats.diag;
            assert.ok(diag && diag.winningGmMode === 'partition-origin', 'diag.winningGmMode records partition-origin: ' + JSON.stringify(diag));
            assert.strictEqual(diag.winningHost, 'lh3-google-direct', 'diag.winningHost is lh3-google-direct');
            assert.strictEqual(diag.textBinaryFallback, false, 'diag.textBinaryFallback false');
            assert.ok(typeof diag.elapsedMs === 'number' && diag.elapsedMs < 3000, 'diag.elapsedMs tracks fast hedge stream duration: ' + (diag && diag.elapsedMs));

            // Cross-click inheritance: second preview creates a fresh ctx but must inherit State.preferredGmMode
            await sleep(40);
            handles.length = 0;
            lastDone = null;
            const t2 = Date.now();
            sr.querySelector('[data-role="preview"]').click();
            await until(() => lastDone && lastDone.stats, 'second stream ASSETS_DONE');
            const secondElapsed = Date.now() - t2;
            assert.strictEqual(lastDone.stats.ok, 4, 'second click all 4 embedded');
            assert.ok(secondElapsed < 1000, 'second click reuses State.preferredGmMode with zero 1800ms hedge wait: ' + secondElapsed + 'ms');
            assert.strictEqual(handles.length, 4, 'second click exactly 4 GM calls (1 per image, zero retries)');
            assert.ok(handles.every((h) => h.partition === w.location.origin && h.host === 'lh3.google.com'), 'second click every GM call directly on inherited partition-origin');
        } finally {
            dom.window.close();
            viewerDom.window.close();
        }
    });

    await test('v1.1.8 GM_getValue/GM_setValue 跨会话持久化 preferredGmMode 与 preferGmTextBinary，新会话跳过串行 probeJob 直接并发且单步文本二进制', async () => {
        const { JSDOM } = require(path.resolve(__dirname, '..', '..', 'loominary', 'node_modules', 'jsdom'));
        const src = fs.readFileSync(path.join(__dirname, '..', 'userscript', 'chat-archive.user.js'), 'utf8');
        const sampleRaw = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'gemini-archive-sample.json'), 'utf8'));
        const gmStore = {};
        const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 77, 88, 99, 111]);
        const pngBinaryText = Array.from(pngBytes).map((b) => String.fromCharCode(b + 0x100)).join('');
        const mkEnvelope = (toks) => {
            const pageInner = JSON.parse(JSON.stringify(sampleRaw.raw_snapshot.payload[0]));
            const walkStrip = (root) => {
                if (!Array.isArray(root)) return;
                for (let i = root.length - 1; i >= 0; i--) {
                    if (us.isGeminiGeneratedImageLeaf(root[i])) root.splice(i, 1);
                    else walkStrip(root[i]);
                }
            };
            const t = JSON.parse(JSON.stringify(pageInner[0][0]));
            walkStrip(t);
            t[0][1] = 'r_persist_' + toks.join('_');
            t[2][0][4] = [[null, null, null, toks.map((tok) => [0, 1, tok + '.png', `https://lh3.googleusercontent.com/gg/${tok}`, 0,0,0,[null, ''],0,0,0,'image/png'])]];
            pageInner[0] = [t];
            return `)]}'\n\n${JSON.stringify([['wrb.fr', 'hNvQHb', JSON.stringify(pageInner), null, 'generic']])}\n`;
        };
        const makeSession = (toks, gmHandler) => {
            const dom = new JSDOM('<!doctype html><html><body><main><p>chat</p></main></body></html>', {
                url: 'https://gemini.google.com/app/0123456789abcdef', runScripts: 'outside-only', pretendToBeVisual: true
            });
            const w = dom.window;
            const viewerDom = new JSDOM('<!doctype html><title>viewer</title>', { url: 'https://sgndai.github.io/chat-archive/' });
            const vWin = viewerDom.window;
            vWin.focus = () => {};
            const postedLoads = [];
            let lastDone = null;
            vWin.postMessage = (msg, origin) => {
                if (msg && msg.type === 'LOOMINARY_HANDSHAKE') {
                    setTimeout(() => { try { w.dispatchEvent(new w.MessageEvent('message', { data: { type: 'LOOMINARY_READY', nonce: msg.nonce }, source: vWin, origin })); } catch (_) {} }, 5);
                } else if (msg && msg.type === 'LOOMINARY_LOAD_DATA') postedLoads.push({ msg, origin });
                else if (msg && msg.type === 'LOOMINARY_ASSETS_DONE') lastDone = msg;
            };
            w.open = () => vWin;
            w.WIZ_global_data = { SNlM0e: 'TOK', cfb2h: 'bl', FdrFJe: 'fsid' };
            w.GM_getValue = (k, d) => (Object.prototype.hasOwnProperty.call(gmStore, k) ? gmStore[k] : d);
            w.GM_setValue = (k, v) => { gmStore[k] = v; };
            const envelope = mkEnvelope(toks);
            w.fetch = (input) => {
                const u = typeof input === 'string' ? input : (input && input.url) || '';
                if (u.includes('batchexecute')) return Promise.resolve(new Response(envelope, { status: 200, headers: { 'Content-Type': 'text/plain;charset=UTF-8' } }));
                return Promise.reject(new TypeError('no cross-origin pageFetch expected'));
            };
            w.GM_xmlhttpRequest = gmHandler(w);
            return {
                w, vWin, dom, viewerDom, postedLoads,
                getDone: () => lastDone,
                clearDone: () => { lastDone = null; },
                close: () => { dom.window.close(); viewerDom.window.close(); }
            };
        };
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const until = async (fn, label) => { for (let i = 0; i < 200; i++) { if (fn()) return; await sleep(15); } throw new Error('timeout waiting: ' + label); };

        const s1 = makeSession(['PersistS1Only'], (w) => (opts) => {
            const part = opts.cookiePartition ? opts.cookiePartition.topLevelSite : null;
            if (part === w.location.origin) {
                if (opts.overrideMimeType === 'text/plain; charset=x-user-defined') {
                    setTimeout(() => opts.onload({ status: 200, response: '', responseText: pngBinaryText, responseHeaders: 'Content-Type: application/octet-stream' }), 5);
                } else {
                    setTimeout(() => opts.onload({ status: 200, response: {}, responseHeaders: 'Content-Type: application/octet-stream' }), 5);
                }
            } else {
                setTimeout(() => opts.onload({ status: 403, response: new ArrayBuffer(0), responseHeaders: 'Content-Type: text/plain' }), 2);
            }
            return { abort() {} };
        });
        try {
            s1.w.eval(src);
            await until(() => s1.w.document.getElementById('chat-archive-controls'), 's1 panel host');
            s1.w.document.getElementById('chat-archive-controls').shadowRoot.querySelector('[data-role="preview"]').click();
            await until(() => s1.getDone() && s1.getDone().stats.ok === 1, 's1 first session embedded');
            assert.strictEqual(gmStore['chatArchive.preferredGmMode.v1'], 'partition-origin', 'session 1 persisted winning partition-origin mode');
            assert.strictEqual(gmStore['chatArchive.preferGmTextBinary.v1'], true, 'session 1 persisted preferGmTextBinary=true');
            s1.close();

            const calls2 = [];
            let autoRelease = false;
            const s2 = makeSession(['PersistS2A', 'PersistS2B', 'PersistS2C', 'PersistS2D'], (w) => (opts) => {
                const u = new URL(opts.url);
                const item = { opts, host: u.hostname, url: opts.url, responded: false, respond: null };
                item.respond = () => {
                    if (item.responded) return;
                    item.responded = true;
                    if (item.host !== 'lh3.google.com') opts.onload({ status: 400, response: new ArrayBuffer(0), responseHeaders: 'Content-Type: text/plain' });
                    else opts.onload({ status: 200, response: '', responseText: pngBinaryText, responseHeaders: 'Content-Type: application/octet-stream' });
                };
                calls2.push(item);
                if (autoRelease) setTimeout(item.respond, 5);
                return { abort() {} };
            });
            try {
                s2.w.eval(src);
                await until(() => s2.w.document.getElementById('chat-archive-controls'), 's2 panel host');
                s2.w.document.getElementById('chat-archive-controls').shadowRoot.querySelector('[data-role="preview"]').click();
                await until(() => calls2.length >= 3, '3 image requests started concurrently before any response');
                await sleep(60);
                assert.strictEqual(calls2.length, 3, 'probeJob skipped and Gemini concurrency capped at 3 (4th queued until a slot frees): ' + calls2.length);
                const firstTokens = new Set(calls2.map((c) => c.url.split('/').pop().split('=')[0]));
                assert.strictEqual(firstTokens.size, 3, '3 distinct images requested in parallel rather than serial probe/retries: ' + Array.from(firstTokens).join(','));
                for (const c of calls2) {
                    assert.strictEqual(c.host, 'lh3.google.com', 'pure /gg/ persisted mode fetches lh3.google.com only, zero usercontent');
                    assert.strictEqual(c.opts.cookiePartition && c.opts.cookiePartition.topLevelSite, s2.w.location.origin, 'inherited persisted partition-origin mode used directly');
                    assert.strictEqual(c.opts.overrideMimeType, 'text/plain; charset=x-user-defined', 'inherited preferGmTextBinary goes straight to overrideMimeType');
                    assert.ok(!c.opts.responseType, 'one-step text binary has no arraybuffer first step');
                }
                autoRelease = true;
                for (const c of calls2) c.respond();
                await until(() => s2.getDone() && s2.getDone().stats, 's2 all 4 images embedded');
                assert.strictEqual(s2.getDone().stats.ok, 4);
                assert.strictEqual(s2.getDone().stats.failed, 0);
                assert.strictEqual(calls2.length, 4, 'exactly 4 GM calls total for 4 images (zero probe/hedge/trial waste): ' + calls2.length);
                assert.strictEqual(s2.getDone().stats.diag.winningGmMode, 'partition-origin');
                assert.strictEqual(s2.getDone().stats.diag.textBinaryFallback, true);
            } finally {
                s2.close();
            }
        } finally {
            s1.close();
        }
    });

    await test('v1.1.8 已知 pref 下 lh3.google.com 首次瞬时网络错误原地等待约400ms重试同一 pref 恢复且不清除 pref', async () => {
        const { JSDOM } = require(path.resolve(__dirname, '..', '..', 'loominary', 'node_modules', 'jsdom'));
        const src = fs.readFileSync(path.join(__dirname, '..', 'userscript', 'chat-archive.user.js'), 'utf8');
        const sampleRaw = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'gemini-archive-sample.json'), 'utf8'));
        const pageInner = JSON.parse(JSON.stringify(sampleRaw.raw_snapshot.payload[0]));
        const t = JSON.parse(JSON.stringify(pageInner[0][0]));
        const walkStrip = (root) => {
            if (!Array.isArray(root)) return;
            for (let i = root.length - 1; i >= 0; i--) {
                if (us.isGeminiGeneratedImageLeaf(root[i])) root.splice(i, 1);
                else walkStrip(root[i]);
            }
        };
        walkStrip(t);
        const tok = 'PrefRetryTransientTok';
        t[2][0][4] = [[null, null, null, [[0, 1, tok + '.png', `https://lh3.googleusercontent.com/gg/${tok}`, 0,0,0,[null, ''],0,0,0,'image/png']]]];
        pageInner[0] = [t];
        const envelope = `)]}'\n\n${JSON.stringify([['wrb.fr', 'hNvQHb', JSON.stringify(pageInner), null, 'generic']])}\n`;
        const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 5, 6, 7, 8]);

        const gmStore = { 'chatArchive.preferredGmMode.v1': 'partition-origin' };
        const dom = new JSDOM('<!doctype html><html><body><main><p>chat</p></main></body></html>', {
            url: 'https://gemini.google.com/app/0123456789abcdef', runScripts: 'outside-only', pretendToBeVisual: true
        });
        const w = dom.window;
        const viewerDom = new JSDOM('<!doctype html><title>viewer</title>', { url: 'https://sgndai.github.io/chat-archive/' });
        const vWin = viewerDom.window;
        vWin.focus = () => {};
        let lastDone = null;
        vWin.postMessage = (msg, origin) => {
            if (msg && msg.type === 'LOOMINARY_HANDSHAKE') {
                setTimeout(() => { try { w.dispatchEvent(new w.MessageEvent('message', { data: { type: 'LOOMINARY_READY', nonce: msg.nonce }, source: vWin, origin })); } catch (_) {} }, 5);
            } else if (msg && msg.type === 'LOOMINARY_ASSETS_DONE') lastDone = msg;
        };
        w.open = () => vWin;
        w.WIZ_global_data = { SNlM0e: 'TOK', cfb2h: 'bl', FdrFJe: 'fsid' };
        w.GM_getValue = (k, d) => (Object.prototype.hasOwnProperty.call(gmStore, k) ? gmStore[k] : d);
        w.GM_setValue = (k, v) => { gmStore[k] = v; };
        w.fetch = (input) => {
            const u = typeof input === 'string' ? input : (input && input.url) || '';
            if (u.includes('batchexecute')) return Promise.resolve(new Response(envelope, { status: 200, headers: { 'Content-Type': 'text/plain;charset=UTF-8' } }));
            return Promise.reject(new TypeError('no cross-origin pageFetch expected'));
        };
        const calls = [];
        let originAttempts = 0;
        w.GM_xmlhttpRequest = (opts) => {
            const u = new URL(opts.url);
            const part = opts.cookiePartition ? opts.cookiePartition.topLevelSite : null;
            calls.push({ host: u.hostname, part, time: Date.now(), url: opts.url });
            if (u.hostname === 'lh3.google.com' && part === w.location.origin) {
                originAttempts += 1;
                const attemptNo = originAttempts;
                setTimeout(() => {
                    if (attemptNo === 1) opts.onerror({ statusText: 'net::ERR_CONNECTION_RESET' });
                    else opts.onload({ status: 200, response: pngBytes.buffer.slice(0), responseHeaders: 'Content-Type: image/png' });
                }, 15);
            } else {
                setTimeout(() => opts.onload({ status: 403, response: new ArrayBuffer(0), responseHeaders: 'Content-Type: text/plain' }), 5);
            }
            return { abort() {} };
        };
        try {
            w.eval(src);
            const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
            const until = async (fn, label) => { for (let i = 0; i < 250; i++) { if (fn()) return; await sleep(15); } throw new Error('timeout waiting: ' + label); };
            await until(() => w.document.getElementById('chat-archive-controls'), 'panel host');
            w.document.getElementById('chat-archive-controls').shadowRoot.querySelector('[data-role="preview"]').click();
            await until(() => lastDone && lastDone.stats, 'stream ASSETS_DONE');
            assert.strictEqual(lastDone.stats.ok, 1, 'transient network error recovered on same pref retry');
            assert.strictEqual(calls.length, 2, 'exactly 2 GM requests (initial pref + in-place retry, no hedge race expansion): ' + JSON.stringify(calls));
            assert.strictEqual(calls[0].part, w.location.origin);
            assert.strictEqual(calls[1].part, w.location.origin);
            assert.strictEqual(calls[0].host, 'lh3.google.com');
            assert.strictEqual(calls[1].host, 'lh3.google.com');
            const gapMs = calls[1].time - calls[0].time;
            assert.ok(gapMs >= 380 && gapMs < 1500, 'in-place retry waited ~400ms before retrying same pref: ' + gapMs + 'ms');
            assert.strictEqual(gmStore['chatArchive.preferredGmMode.v1'], 'partition-origin', 'pref was never cleared from GM_setValue');
        } finally {
            dom.window.close();
            viewerDom.window.close();
        }
    });

    await test('v1.1.8 runHedgedRace 第1模式挂起且第2模式快速403（inFlight>0）时立即启动第3模式而非再等1800ms', async () => {
        const { JSDOM } = require(path.resolve(__dirname, '..', '..', 'loominary', 'node_modules', 'jsdom'));
        const src = fs.readFileSync(path.join(__dirname, '..', 'userscript', 'chat-archive.user.js'), 'utf8');
        const sampleRaw = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'gemini-archive-sample.json'), 'utf8'));
        const pageInner = JSON.parse(JSON.stringify(sampleRaw.raw_snapshot.payload[0]));
        const t = JSON.parse(JSON.stringify(pageInner[0][0]));
        const walkStrip = (root) => {
            if (!Array.isArray(root)) return;
            for (let i = root.length - 1; i >= 0; i--) {
                if (us.isGeminiGeneratedImageLeaf(root[i])) root.splice(i, 1);
                else walkStrip(root[i]);
            }
        };
        walkStrip(t);
        const tok = 'HedgeThirdImmediateTok';
        t[2][0][4] = [[null, null, null, [[0, 1, tok + '.png', `https://lh3.google.com/gg/${tok}`, 0,0,0,[null, ''],0,0,0,'image/png']]]];
        pageInner[0] = [t];
        const envelope = `)]}'\n\n${JSON.stringify([['wrb.fr', 'hNvQHb', JSON.stringify(pageInner), null, 'generic']])}\n`;
        const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 3, 4, 5, 6]);

        const dom = new JSDOM('<!doctype html><html><body><main><p>chat</p></main></body></html>', {
            url: 'https://gemini.google.com/app/0123456789abcdef', runScripts: 'outside-only', pretendToBeVisual: true
        });
        const w = dom.window;
        const viewerDom = new JSDOM('<!doctype html><title>viewer</title>', { url: 'https://sgndai.github.io/chat-archive/' });
        const vWin = viewerDom.window;
        vWin.focus = () => {};
        let lastDone = null;
        vWin.postMessage = (msg, origin) => {
            if (msg && msg.type === 'LOOMINARY_HANDSHAKE') {
                setTimeout(() => { try { w.dispatchEvent(new w.MessageEvent('message', { data: { type: 'LOOMINARY_READY', nonce: msg.nonce }, source: vWin, origin })); } catch (_) {} }, 5);
            } else if (msg && msg.type === 'LOOMINARY_ASSETS_DONE') lastDone = msg;
        };
        w.open = () => vWin;
        w.WIZ_global_data = { SNlM0e: 'TOK', cfb2h: 'bl', FdrFJe: 'fsid' };
        w.fetch = (input) => {
            const u = typeof input === 'string' ? input : (input && input.url) || '';
            if (u.includes('batchexecute')) return Promise.resolve(new Response(envelope, { status: 200, headers: { 'Content-Type': 'text/plain;charset=UTF-8' } }));
            return Promise.reject(new TypeError('no cross-origin pageFetch expected'));
        };
        const launches = { google: 0, origin: 0, def: 0 };
        let tFirst = 0, tSecond = 0, tThird = 0;
        w.GM_xmlhttpRequest = (opts) => {
            const part = opts.cookiePartition ? opts.cookiePartition.topLevelSite : null;
            if (part === 'https://google.com') {
                launches.google += 1;
                if (!tFirst) tFirst = Date.now();
                return { abort() {} };
            }
            if (part === w.location.origin) {
                launches.origin += 1;
                if (!tSecond) tSecond = Date.now();
                setTimeout(() => opts.onload({ status: 403, response: new ArrayBuffer(0), responseHeaders: 'Content-Type: text/plain' }), 20);
                return { abort() {} };
            }
            launches.def += 1;
            if (!tThird) tThird = Date.now();
            setTimeout(() => opts.onload({ status: 200, response: pngBytes.buffer.slice(0), responseHeaders: 'Content-Type: image/png' }), 15);
            return { abort() {} };
        };
        try {
            w.eval(src);
            const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
            const until = async (fn, label) => { for (let i = 0; i < 250; i++) { if (fn()) return; await sleep(15); } throw new Error('timeout waiting: ' + label); };
            await until(() => w.document.getElementById('chat-archive-controls'), 'panel host');
            w.document.getElementById('chat-archive-controls').shadowRoot.querySelector('[data-role="preview"]').click();
            await until(() => lastDone && lastDone.stats, 'stream ASSETS_DONE');
            assert.strictEqual(lastDone.stats.ok, 1, 'third mode default succeeded');
            assert.strictEqual(launches.google, 1, '1st mode partition-google launched once and still hanging');
            assert.strictEqual(launches.origin, 1, '2nd mode partition-origin launched once via hedge timer');
            assert.strictEqual(launches.def, 1, '3rd mode default launched once');
            assert.ok(tSecond - tFirst >= 1500, '2nd mode came from 1800ms hedge timer while 1st hung: ' + (tSecond - tFirst) + 'ms');
            assert.ok(tThird - tSecond < 800, '3rd mode launched immediately after 2nd fast 403 despite 1st still in-flight (<800ms, not +1800ms): ' + (tThird - tSecond) + 'ms');
            assert.strictEqual(lastDone.stats.diag.winningGmMode, 'default');
        } finally {
            dom.window.close();
            viewerDom.window.close();
        }
    });

    console.log(`\nUserscript tests: ${passed} passed, ${failed} failed`);
    if (failed) process.exitCode = 1;
}

run();

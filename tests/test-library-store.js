'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const LibStore = require('../viewer/library-store.js');
const Adapters = require('../viewer/adapters.js');
const { createMockIndexedDB } = require('./helpers/mock-indexeddb.js');
const JSZip = require('../viewer/vendor/jszip.min.js');

const FIX = (name) => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8'));

let passed = 0, failed = 0;
async function test(name, fn) {
    try { await fn(); passed++; console.log(`  ✓ ${name}`); }
    catch (err) { failed++; console.error(`  ✗ ${name}\n    ${err.stack || err}`); }
}

async function run() {
    console.log('\n[LibraryStore dual-table IndexedDB & filter/sort tests]');
    const idb = createMockIndexedDB();

    await test('双表 upsert/getPayload 往返、导入时间与手动编辑回写保留、deleteConv/clearAll 清理两张表', async () => {
        const store = LibStore.createLibraryStore({ indexedDB: idb });
        const gmRaw = FIX('gemini-archive-sample.json');
        const cgRaw = FIX('chatgpt-archive-sample.json');
        const convGm = Adapters.parseArchive(gmRaw).conversations[0];
        const convCg = Adapters.parseArchive(cgRaw).conversations[0];

        const meta1 = await store.upsertConversation(convGm, { isNewImport: true, nowMs: 1700000000000 });
        const meta2 = await store.upsertConversation(convCg, { isNewImport: true, nowMs: 1700001000000 });
        assert.strictEqual(meta1.platform, 'gemini');
        assert.strictEqual(meta2.platform, 'chatgpt');
        assert.ok(meta1.convId.startsWith('gemini:') && meta2.convId.startsWith('chatgpt:'));

        const allMeta = await store.listMeta();
        assert.strictEqual(allMeta.length, 2, 'conversations_meta holds 2 lightweight records');
        assert.ok(!('raw_snapshot' in allMeta[0]) && !('nodesById' in allMeta[0]), 'meta records do not contain heavy payload');

        // Roundtrip payload through real parser
        const payload1 = await store.getPayload(meta1.convId);
        const parsedBack = Adapters.parseArchive(JSON.stringify(payload1)).conversations[0];
        assert.strictEqual(parsedBack.conversationId, convGm.conversationId);
        assert.strictEqual(parsedBack.nodesById.size, convGm.nodesById.size);

        // Workbench edits (title + message marks + conv marks) -> isNewImport:false preserves importedAt
        convGm.title = '回写后的会话标题';
        convGm.marks = { updated_at: new Date().toISOString(), conversation: { starred: true, completed: false, deleted: false }, messages: {} };
        const someNodeId = convGm.defaultActivePathIds[0];
        convGm.marks.messages[someNodeId] = { starred: true, completed: true, deleted: false };
        await store.upsertConversation(convGm, { isNewImport: false, nowMs: 1700999999999 });
        const listAfterSync = await store.listMeta();
        assert.strictEqual(listAfterSync.length, 2, 'upsert same convId updates existing row rather than duplicating');
        const syncedMeta = listAfterSync.find((m) => m.convId === meta1.convId);
        assert.strictEqual(syncedMeta.title, '回写后的会话标题');
        assert.strictEqual(syncedMeta.importedAt, 1700000000000, 'edit sync preserves original importedAt');
        assert.strictEqual(syncedMeta.starredMsgCount, 1);
        assert.strictEqual(syncedMeta.completedMsgCount, 1);
        assert.strictEqual(syncedMeta.convMarks.starred, true);
        assert.ok(syncedMeta.searchTextSnippet.length > 0 && syncedMeta.searchTextSnippet.length <= 600, 'searchTextSnippet populated and bounded');
        const payloadAfterSync = await store.getPayload(meta1.convId);
        const reparsed = Adapters.parseArchive(JSON.stringify(payloadAfterSync)).conversations[0];
        assert.strictEqual(reparsed.title, '回写后的会话标题');
        assert.strictEqual(reparsed.marks.messages[someNodeId].starred, true);

        // Re-open a NEW store instance over the same IndexedDB factory (simulates browser reload)
        const store2 = LibStore.createLibraryStore({ indexedDB: idb });
        assert.strictEqual((await store2.listMeta()).length, 2, 'separate store instance sees persisted records');

        // updateConvMarks on card toggles both meta and payload marks
        const toggledMeta = await store2.updateConvMarks(meta2.convId, 'completed', true);
        assert.strictEqual(toggledMeta.convMarks.completed, true);
        const p2 = await store2.getPayload(meta2.convId);
        assert.strictEqual(p2.marks.conversation.completed, true);

        // deleteConv removes both tables
        await store2.deleteConv(meta2.convId);
        assert.strictEqual((await store2.listMeta()).length, 1);
        assert.strictEqual(await store2.getPayload(meta2.convId), null, 'payload row deleted alongside meta');

        await store2.clearAll();
        assert.strictEqual((await store2.listMeta()).length, 0);
        assert.strictEqual(await store2.getPayload(meta1.convId), null);
    });

    await test('ChatGPT 官方多会话数组拆分入库 + 单会话原生 JSON 解析导入', async () => {
        const multi = FIX('chatgpt-native-multi.json');
        const baseItem = Array.isArray(multi) ? multi[0] : multi;
        const arr = [baseItem];
        const fakeTwo = [Object.assign({}, baseItem, { title: '会话甲', conversation_id: 'conv_A' }), Object.assign({}, baseItem, { title: '会话乙', conversation_id: 'conv_B' })];
        const parsed = LibStore.parseImportData(JSON.stringify(fakeTwo), Adapters);
        assert.strictEqual(parsed.conversations.length, 2, 'two ChatGPT native items split into two conversations');
        assert.strictEqual(parsed.errors.length, 0);

        const store = LibStore.createLibraryStore({ indexedDB: createMockIndexedDB() });
        for (const c of parsed.conversations) await store.upsertConversation(c, { isNewImport: true });
        const metas = await store.listMeta();
        assert.strictEqual(metas.length, 2, 'two split conversations stored independently');
        const titles = metas.map((m) => m.title).sort();
        assert.deepStrictEqual(titles, ['会话乙', '会话甲'].sort());

        // Non-conversation JSON mixed into array is reported in errors without dropping valid items
        const mixed = LibStore.parseImportData([fakeTwo[0], { hello: 'world' }], Adapters);
        assert.strictEqual(mixed.conversations.length, 1);
        assert.strictEqual(mixed.errors.length, 1);
        assert.strictEqual(arr.length >= 1, true);
    });

    await test('filterAndSortMetas：默认隐藏会话级已删除、Starred 快捷筛选、平台/时间/状态/关键词与四种排序', () => {
        const now = 1700100000000;
        const day = 86400000;
        const metas = [
            { convId: '1', title: 'Gemini 深海研究', platform: 'gemini', updatedAt: now - day, importedAt: now - 3 * day, turnCount: 20, convMarks: { starred: true, completed: false, deleted: false }, searchTextSnippet: '珊瑚 海洋' },
            { convId: '2', title: 'ChatGPT 代码助手', platform: 'chatgpt', updatedAt: now - 10 * day, importedAt: now - day, turnCount: 50, convMarks: { starred: false, completed: true, deleted: false }, searchTextSnippet: 'python 重构' },
            { convId: '3', title: '已归档旧会话', platform: 'chatgpt', updatedAt: now - 2 * day, importedAt: now - 2 * day, turnCount: 5, convMarks: { starred: true, completed: false, deleted: true }, searchTextSnippet: '归档' },
            { convId: '4', title: '其他平台会话', platform: 'claude', updatedAt: now - 100 * day, importedAt: now - 4 * day, turnCount: 8, convMarks: { starred: false, completed: false, deleted: false }, searchTextSnippet: '测试' }
        ];
        const defaultList = LibStore.filterAndSortMetas(metas, {}, now);
        assert.deepStrictEqual(defaultList.map((m) => m.convId), ['1', '2', '4'], 'deleted hidden by default; sorted by updatedAt desc');

        assert.deepStrictEqual(LibStore.filterAndSortMetas(metas, { status: 'deleted' }, now).map((m) => m.convId), ['3']);
        assert.deepStrictEqual(LibStore.filterAndSortMetas(metas, { starredOnly: true }, now).map((m) => m.convId), ['1']);
        assert.deepStrictEqual(LibStore.filterAndSortMetas(metas, { platform: 'other' }, now).map((m) => m.convId), ['4']);
        assert.deepStrictEqual(LibStore.filterAndSortMetas(metas, { platform: 'gemini' }, now).map((m) => m.convId), ['1']);
        assert.deepStrictEqual(LibStore.filterAndSortMetas(metas, { status: 'unprocessed' }, now).map((m) => m.convId), ['4']);
        assert.deepStrictEqual(LibStore.filterAndSortMetas(metas, { status: 'completed' }, now).map((m) => m.convId), ['2']);
        assert.deepStrictEqual(LibStore.filterAndSortMetas(metas, { timeRange: '7d' }, now).map((m) => m.convId), ['1']);
        assert.deepStrictEqual(LibStore.filterAndSortMetas(metas, { timeRange: '30d' }, now).map((m) => m.convId), ['1', '2']);
        assert.deepStrictEqual(LibStore.filterAndSortMetas(metas, { keyword: '珊瑚' }, now).map((m) => m.convId), ['1'], 'keyword matches searchTextSnippet');
        assert.deepStrictEqual(LibStore.filterAndSortMetas(metas, { sortBy: 'importedAt' }, now).map((m) => m.convId), ['2', '1', '4']);
        assert.deepStrictEqual(LibStore.filterAndSortMetas(metas, { sortBy: 'turnCount' }, now).map((m) => m.convId), ['2', '1', '4']);
        assert.deepStrictEqual(LibStore.filterAndSortMetas(metas, { sortBy: 'title' }, now).map((m) => m.convId).length, 3);
    });

    await test('ZIP 导入附件回填：唯一文件名未内嵌资产匹配字节，重名歧义跳过', async () => {
        const zip = new JSZip();
        zip.file('attachments/unique.pdf', Buffer.from('UNIQUE-PDF').toString('base64'), { base64: true });
        zip.file('other/dup.pdf', 'dup1');
        zip.file('more/dup.pdf', 'dup2');
        const built = await zip.generateAsync({ type: 'nodebuffer' });
        const loaded = await JSZip.loadAsync(built);

        const payload = {
            assets: {
                a1: { filename: 'unique.pdf', status: 'failed', data: '', encoding: 'base64', remote_url: 'https://x/1' },
                a2: { filename: 'dup.pdf', status: 'failed', data: '', encoding: 'base64', remote_url: 'https://x/2' },
                a3: { filename: 'already.bin', status: 'embedded', data: 'AAAA' }
            }
        };
        const count = await LibStore.attachZipFilesToPayload(loaded, payload);
        assert.strictEqual(count, 1);
        assert.strictEqual(Buffer.from(payload.assets.a1.data, 'base64').toString('utf8'), 'UNIQUE-PDF');
        assert.strictEqual(payload.assets.a1.status, 'embedded');
        assert.strictEqual(payload.assets.a2.data, '', 'ambiguous duplicate filename left untouched');
    });

    await test('原生 Blob 二进制资产与 highlights 经 IDB upsert/getPayload 保留，highlightCount 与 nodeId 映射正确', async () => {
        const store = LibStore.createLibraryStore({ indexedDB: createMockIndexedDB() });
        const cgRaw = FIX('chatgpt-archive-sample.json');
        const cgConv = Adapters.parseArchive(cgRaw).conversations[0];
        const cgTargetNode = Array.from(cgConv.nodesById.values()).find((n) => n && !n.isHidden && n.role === 'user');
        const binBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10, 1, 2, 3, 4]);
        cgConv.assets['bin_asset_1'] = {
            filename: 'blob-pic.png', mime_type: 'image/png', mime: 'image/png',
            encoding: 'binary', data: '', status: 'embedded', quality: 'preview',
            blob: new Blob([binBytes], { type: 'image/png' }),
            rawBuffer: binBytes.buffer.slice(0),
            _blobUrl: 'blob:old-cache-url',
            full_url: 'https://lh3.google.com/gg/x=s0'
        };
        cgConv.assets['plain_b64'] = { filename: 'keep-b64.png', mime_type: 'image/png', encoding: 'base64', data: 'iVBORw0KGgo=', status: 'embedded' };
        cgConv.highlights = [
            { id: 'hl_ls_1', messageId: cgTargetNode.nativeId || cgTargetNode.id, text: cgTargetNode.rawText.slice(0, 6) || '高亮', color: 'pink', note: '存库批注', prefix: '', suffix: '' },
            { id: 'hl_ls_2', nodeId: cgTargetNode.id, text: cgTargetNode.rawText.slice(0, 4) || '词', color: 'green', note: '' }
        ];
        const origMapping = cgRaw.raw_snapshot.payload.mapping;
        const meta = await store.upsertConversation(cgConv, { isNewImport: true });
        assert.strictEqual(meta.highlightCount, 2, 'meta highlightCount recorded');
        const payload = await store.getPayload(meta.convId);
        assert.strictEqual(payload.assets.bin_asset_1._blobUrl, undefined, 'transient _blobUrl stripped');
        assert.strictEqual(payload.assets.bin_asset_1.rawBuffer, undefined, 'rawBuffer stripped');
        assert.ok(payload.assets.bin_asset_1.blob && payload.assets.bin_asset_1.blob.size === binBytes.length, 'native Blob stored on asset');
        assert.ok(!payload.assets.bin_asset_1.data, 'non-utf8 blob asset does not store duplicate large base64 data');
        assert.strictEqual(payload.assets.plain_b64.data, 'iVBORw0KGgo=', 'base64-only asset retains data string');
        const serDirect = LibStore.serializeConvPayload(cgConv);
        assert.strictEqual(serDirect.raw_snapshot.payload.mapping, origMapping, 'serializeConvPayload keeps raw_snapshot payload mapping shallow ref');
        assert.deepStrictEqual(payload.raw_snapshot.payload.mapping, origMapping, 'IDB stored raw_snapshot mapping intact');
        assert.strictEqual(payload.highlights.length, 2);

        const backConv = Adapters.parseArchive(payload).conversations[0];
        assert.ok(backConv.assets.bin_asset_1.blob && backConv.assets.bin_asset_1.blob.size === binBytes.length, 'parseArchive(payload) directly preserves rec.blob');
        const roundBytes = new Uint8Array(await backConv.assets.bin_asset_1.blob.arrayBuffer());
        assert.deepStrictEqual(Array.from(roundBytes), Array.from(binBytes), 'Blob bytes intact after roundtrip');
        assert.strictEqual(backConv.highlights.length, 2, 'conv.highlights roundtrips');
        assert.strictEqual(backConv.highlights[0].nodeId, cgTargetNode.id, 'messageId highlight resolved to nodeId');
        assert.strictEqual(backConv.highlights[0].note, '存库批注');

        const gmRaw = FIX('gemini-archive-sample.json');
        const gmConv = Adapters.parseArchive(gmRaw).conversations[0];
        const gmAsst = Array.from(gmConv.nodesById.values()).find((n) => n && !n.isHidden && n.role === 'assistant' && n.rawText && n.rawText.length > 10);
        const gmRt = (gmAsst.rawRef && gmAsst.rawRef.responseId) || gmAsst.nativeId || gmAsst.id;
        gmConv.highlights = [{ id: 'gv_1', responseTurnId: gmRt, role: 'assistant', text: gmAsst.rawText.slice(0, 5), color: 'purple', source: 'voyager' }];
        const gmMeta = await store.upsertConversation(gmConv, { isNewImport: true });
        assert.strictEqual(gmMeta.highlightCount, 1);
        const gmPayload = await store.getPayload(gmMeta.convId);
        const gmBack = Adapters.parseArchive(gmPayload).conversations[0];
        assert.strictEqual(gmBack.highlights.length, 1);
        assert.strictEqual(gmBack.highlights[0].nodeId, gmAsst.id, 'responseTurnId highlight resolved to gemini node');
        assert.strictEqual(gmBack.highlights[0].color, 'purple');
    });

    console.log(`\nLibrary store tests: ${passed} passed, ${failed} failed`);
    if (failed) process.exitCode = 1;
}

run();

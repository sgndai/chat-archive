/*
 * library-store.js
 * Dual-table IndexedDB store + pure import-splitting & filter/sort helpers for the Library view.
 * Runs in browser (window.ChatArchive.LibraryStore) and Node (module.exports).
 */
(function () {
    'use strict';

    const root = typeof window !== 'undefined' ? window : globalThis;
    root.ChatArchive = root.ChatArchive || {};

    const DB_NAME = 'ChatArchiveLibraryDB';
    const DB_VERSION = 1;
    const STORE_META = 'conversations_meta';
    const STORE_PAYLOAD = 'conversations_payload';
    const CONV_MARK_TYPES = ['starred', 'completed', 'deleted'];

    function getAdapters() {
        return root.ChatArchive.Adapters || (typeof require === 'function' ? require('./adapters.js') : null);
    }

    function processKindsSet() {
        const A = getAdapters();
        return (A && A.PROCESS_KINDS) || new Set(['thinking', 'tool_call', 'tool_result', 'web_search', 'empty_event', 'artifact']);
    }

    function cloneJson(v) {
        return v === undefined ? undefined : JSON.parse(JSON.stringify(v));
    }

    function normMs(ts) {
        if (typeof ts === 'string' && ts.trim() && !Number.isFinite(Number(ts))) {
            const d = Date.parse(ts);
            return Number.isFinite(d) ? d : 0;
        }
        const n = Number(ts);
        if (!Number.isFinite(n) || n <= 0) return 0;
        return n < 1e12 ? Math.round(n * 1000) : Math.round(n);
    }

    function cleanMarks(conv) {
        const m = conv && conv.marks ? conv.marks : {};
        const convIn = m.conversation || {};
        const messages = {};
        for (const [id, v] of Object.entries(m.messages || {})) {
            if (v && (v.starred || v.completed || v.deleted)) {
                messages[id] = { starred: Boolean(v.starred), completed: Boolean(v.completed), deleted: Boolean(v.deleted) };
            }
        }
        return {
            updated_at: m.updated_at || new Date().toISOString(),
            conversation: {
                starred: Boolean(convIn.starred),
                completed: Boolean(convIn.completed),
                deleted: Boolean(convIn.deleted)
            },
            messages
        };
    }

    function serializeAssetsForStore(assetsMap) {
        const out = {};
        for (const [aid, rec] of Object.entries(assetsMap || {})) {
            if (!rec || typeof rec !== 'object') { out[aid] = rec; continue; }
            const copy = Object.assign({}, rec);
            delete copy._blobUrl;
            delete copy.rawBuffer;
            let blob = rec.blob && typeof rec.blob.size === 'number' ? rec.blob : null;
            if (!blob && rec.rawBuffer && typeof Blob !== 'undefined') {
                try { blob = new Blob([rec.rawBuffer], { type: rec.mime_type || rec.mime || 'application/octet-stream' }); } catch (_) {}
            }
            if (blob) {
                copy.blob = blob;
                if (copy.encoding !== 'utf8') {
                    delete copy.data;
                    if (copy.encoding === 'base64') copy.encoding = 'binary';
                }
            } else {
                delete copy.blob;
            }
            out[aid] = copy;
        }
        return out;
    }

    function serializeConvPayload(conv) {
        const marks = cleanMarks(conv);
        const assets = serializeAssetsForStore(conv.assets || {});
        const rawHighlights = Array.isArray(conv.highlights) ? conv.highlights
            : (conv.rawSource && Array.isArray(conv.rawSource.highlights) ? conv.rawSource.highlights : []);
        const highlights = cloneJson(rawHighlights) || [];
        const title = String(conv.title || '未命名会话');
        const cid = conv.conversationId || conv.id || '';
        const rawSrc = conv.rawSource && typeof conv.rawSource === 'object' ? conv.rawSource : {};
        const isWrapper = rawSrc.archive_format === 'conversation-archive';

        if (conv.platform === 'gemini') {
            const base = isWrapper ? Object.assign({}, rawSrc) : { archive_format: 'conversation-archive', schema_version: 1, raw_snapshot: rawSrc };
            base.metadata = Object.assign({}, base.metadata || {}, { platform: 'gemini', conversation_id: cid, title });
            base.marks = marks;
            base.highlights = highlights;
            base.assets = assets;
            return base;
        }

        const prevPayload = isWrapper && rawSrc.raw_snapshot && rawSrc.raw_snapshot.payload && typeof rawSrc.raw_snapshot.payload === 'object'
            ? rawSrc.raw_snapshot.payload : rawSrc;
        const nativeObj = Object.assign({}, prevPayload, { title });
        const snap = isWrapper && rawSrc.raw_snapshot && typeof rawSrc.raw_snapshot === 'object' ? Object.assign({}, rawSrc.raw_snapshot) : {};
        snap.payload = nativeObj;
        return {
            archive_format: 'conversation-archive',
            schema_version: 1,
            metadata: {
                platform: 'chatgpt',
                conversation_id: cid,
                title,
                source_url: conv.sourceUrl || '',
                exported_at: conv.exportedAt || ''
            },
            raw_snapshot: snap,
            assets,
            marks,
            highlights
        };
    }

    function metaConvId(conv) {
        const cid = conv.conversationId || conv.id || 'unknown';
        return `${String(conv.platform || 'other').toLowerCase()}:${cid}`;
    }

    function buildConvMeta(conv, prevMeta = null, opts = {}) {
        const isNewImport = opts.isNewImport !== undefined ? Boolean(opts.isNewImport) : true;
        const nowMs = opts.nowMs || Date.now();
        const P = processKindsSet();
        const times = [];
        let turnCount = 0;
        const snippets = [];
        for (const n of (conv.nodesById ? conv.nodesById.values() : [])) {
            if (!n || n.isHidden || P.has(n.kind)) continue;
            turnCount += 1;
            const t = normMs(n.timestamp);
            if (t) times.push(t);
            if (snippets.length < 5 && typeof n.rawText === 'string' && n.rawText.trim()) snippets.push(n.rawText.replace(/\s+/g, ' ').trim());
        }
        const exportedMs = normMs(conv.exportedAt || '');
        const createdAt = times.length ? Math.min(...times) : (prevMeta && prevMeta.createdAt) || exportedMs || nowMs;
        const updatedAt = times.length ? Math.max(...times) : (exportedMs || (isNewImport ? nowMs : (prevMeta && prevMeta.updatedAt) || nowMs));

        const marks = cleanMarks(conv);
        let starredMsgCount = 0, completedMsgCount = 0;
        for (const m of Object.values(marks.messages)) {
            if (m.starred) starredMsgCount += 1;
            if (m.completed) completedMsgCount += 1;
        }

        const snippet = snippets.length ? snippets.join(' … ').slice(0, 600) : (prevMeta && prevMeta.searchTextSnippet) || '';
        return {
            convId: metaConvId(conv),
            title: String(conv.title || '未命名会话'),
            platform: String(conv.platform || 'other').toLowerCase(),
            model: conv.modelSlug || '',
            createdAt,
            updatedAt,
            importedAt: isNewImport ? nowMs : ((prevMeta && prevMeta.importedAt) || nowMs),
            turnCount,
            assetCount: Object.keys(conv.assets || {}).length,
            starredMsgCount,
            completedMsgCount,
            highlightCount: Array.isArray(conv.highlights) ? conv.highlights.length : (Array.isArray(conv.rawSource && conv.rawSource.highlights) ? conv.rawSource.highlights.length : 0),
            convMarks: {
                starred: Boolean(marks.conversation.starred),
                completed: Boolean(marks.conversation.completed),
                deleted: Boolean(marks.conversation.deleted)
            },
            searchTextSnippet: snippet
        };
    }

    function parseImportData(input, adapters) {
        const A = adapters || getAdapters();
        let data = input;
        if (typeof data === 'string') data = JSON.parse(data);
        const items = Array.isArray(data) ? data.filter((x) => x && typeof x === 'object') : [data];
        const conversations = [];
        const errors = [];
        for (const item of items) {
            try {
                const parsed = A.parseArchive(item);
                for (const c of (parsed.conversations || [])) conversations.push(c);
            } catch (err) {
                errors.push(err && err.message ? err.message : String(err));
            }
        }
        return { conversations, errors };
    }

    function filterAndSortMetas(metas, filters, nowMs) {
        const f = Object.assign({ keyword: '', platform: 'all', timeRange: 'all', status: 'all', sortBy: 'updatedAt', starredOnly: false }, filters || {});
        const now = nowMs || Date.now();
        const kw = String(f.keyword || '').trim().toLowerCase();
        const dayMs = 24 * 3600 * 1000;
        let rangeMs = 0;
        if (f.timeRange === '7d') rangeMs = 7 * dayMs;
        else if (f.timeRange === '30d') rangeMs = 30 * dayMs;
        else if (f.timeRange === '90d') rangeMs = 90 * dayMs;

        const filtered = (metas || []).filter((m) => {
            if (!m || !m.convId) return false;
            const cm = m.convMarks || {};
            if (f.status === 'deleted') { if (!cm.deleted) return false; }
            else if (cm.deleted) return false; // deleted conversations hidden by default unless explicitly selected

            if (f.starredOnly && !cm.starred) return false;
            if (f.platform === 'other' && (m.platform === 'gemini' || m.platform === 'chatgpt')) return false;
            else if (f.platform !== 'all' && f.platform !== 'other' && m.platform !== f.platform) return false;

            if (f.status === 'unprocessed' && (cm.starred || cm.completed)) return false;
            else if (f.status === 'starred' && !cm.starred) return false;
            else if (f.status === 'completed' && !cm.completed) return false;

            if (rangeMs > 0) {
                const t = m.updatedAt || m.importedAt || 0;
                if (!t || now - t > rangeMs) return false;
            }
            if (kw) {
                const hay = `${m.title || ''}\n${m.searchTextSnippet || ''}`.toLowerCase();
                if (!hay.includes(kw)) return false;
            }
            return true;
        });

        const sortBy = f.sortBy;
        filtered.sort((a, b) => {
            if (sortBy === 'importedAt') return (b.importedAt || 0) - (a.importedAt || 0);
            if (sortBy === 'turnCount') return (b.turnCount || 0) - (a.turnCount || 0);
            if (sortBy === 'title') return String(a.title || '').localeCompare(String(b.title || ''), 'zh-CN');
            return (b.updatedAt || b.importedAt || 0) - (a.updatedAt || a.importedAt || 0);
        });
        return filtered;
    }

    function reqP(req) {
        return new Promise((resolve, reject) => {
            req.onsuccess = () => resolve(req.result);
            req.onerror = (e) => {
                if (e && e.preventDefault) e.preventDefault();
                reject(req.error || new Error('IndexedDB request failed'));
            };
        });
    }

    async function withTx(db, names, mode, work) {
        const tx = db.transaction(names, mode);
        let failed = null;
        const done = new Promise((resolve, reject) => {
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error || new Error('IndexedDB transaction error'));
            tx.onabort = () => reject(tx.error || failed || new Error('IndexedDB transaction aborted'));
        });
        try {
            await work(tx);
        } catch (err) {
            failed = err;
            try { if (tx.abort) tx.abort(); } catch (_) {}
            throw err;
        }
        await done;
    }

    function createLibraryStore(opts = {}) {
        const idb = opts.indexedDB !== undefined ? opts.indexedDB : (root.indexedDB || null);
        const dbName = opts.dbName || DB_NAME;
        let dbPromise = null;

        function open() {
            if (!idb) return Promise.reject(new Error('当前环境不支持 IndexedDB'));
            if (dbPromise) return dbPromise;
            dbPromise = new Promise((resolve, reject) => {
                const req = idb.open(dbName, DB_VERSION);
                req.onupgradeneeded = () => {
                    const db = req.result;
                    if (!db.objectStoreNames.contains(STORE_META)) db.createObjectStore(STORE_META, { keyPath: 'convId' });
                    if (!db.objectStoreNames.contains(STORE_PAYLOAD)) db.createObjectStore(STORE_PAYLOAD, { keyPath: 'convId' });
                };
                req.onsuccess = () => resolve(req.result);
                req.onerror = (e) => { if (e && e.preventDefault) e.preventDefault(); reject(req.error || new Error('IndexedDB 打开失败')); };
            }).catch((err) => { dbPromise = null; throw err; });
            return dbPromise;
        }

        async function listMeta() {
            const db = await open();
            let rows = [];
            await withTx(db, [STORE_META], 'readonly', async (tx) => {
                rows = (await reqP(tx.objectStore(STORE_META).getAll())) || [];
            });
            return rows;
        }

        async function getPayload(convId) {
            const db = await open();
            let rec = null;
            await withTx(db, [STORE_PAYLOAD], 'readonly', async (tx) => {
                rec = (await reqP(tx.objectStore(STORE_PAYLOAD).get(convId))) || null;
            });
            return rec ? rec.payload : null;
        }

        async function upsertConversation(conv, o = {}) {
            if (!conv) throw new Error('会话为空');
            const convId = metaConvId(conv);
            const db = await open();
            let meta = null;
            const payload = o.payload || serializeConvPayload(conv);
            await withTx(db, [STORE_META, STORE_PAYLOAD], 'readwrite', async (tx) => {
                const prev = await reqP(tx.objectStore(STORE_META).get(convId));
                meta = buildConvMeta(conv, prev || null, { isNewImport: o.isNewImport !== false, nowMs: o.nowMs || Date.now() });
                tx.objectStore(STORE_META).put(meta);
                tx.objectStore(STORE_PAYLOAD).put({ convId, payload });
            });
            return meta;
        }

        async function updateConvMarks(convId, type, forceValue) {
            if (!CONV_MARK_TYPES.includes(type)) throw new Error(`未知标记类型: ${type}`);
            const db = await open();
            let updatedMeta = null;
            await withTx(db, [STORE_META, STORE_PAYLOAD], 'readwrite', async (tx) => {
                const meta = await reqP(tx.objectStore(STORE_META).get(convId));
                if (!meta) throw new Error('总库中找不到该会话记录');
                const convMarks = Object.assign({ starred: false, completed: false, deleted: false }, meta.convMarks || {});
                convMarks[type] = forceValue !== undefined ? Boolean(forceValue) : !convMarks[type];
                meta.convMarks = convMarks;
                updatedMeta = meta;
                tx.objectStore(STORE_META).put(meta);

                const rec = await reqP(tx.objectStore(STORE_PAYLOAD).get(convId));
                if (rec && rec.payload) {
                    if (!rec.payload.marks || typeof rec.payload.marks !== 'object') {
                        rec.payload.marks = { updated_at: new Date().toISOString(), conversation: {}, messages: {} };
                    }
                    if (!rec.payload.marks.conversation) rec.payload.marks.conversation = {};
                    rec.payload.marks.conversation.starred = convMarks.starred;
                    rec.payload.marks.conversation.completed = convMarks.completed;
                    rec.payload.marks.conversation.deleted = convMarks.deleted;
                    rec.payload.marks.updated_at = new Date().toISOString();
                    tx.objectStore(STORE_PAYLOAD).put(rec);
                }
            });
            return updatedMeta;
        }

        async function deleteConv(convId) {
            const db = await open();
            await withTx(db, [STORE_META, STORE_PAYLOAD], 'readwrite', async (tx) => {
                tx.objectStore(STORE_META).delete(convId);
                tx.objectStore(STORE_PAYLOAD).delete(convId);
            });
            return true;
        }

        async function clearAll() {
            const db = await open();
            await withTx(db, [STORE_META, STORE_PAYLOAD], 'readwrite', async (tx) => {
                tx.objectStore(STORE_META).clear();
                tx.objectStore(STORE_PAYLOAD).clear();
            });
            return true;
        }

        function close() {
            if (dbPromise) {
                dbPromise.then((db) => { try { db.close(); } catch (_) {} }).catch(() => {});
                dbPromise = null;
            }
        }

        return { open, listMeta, getPayload, upsertConversation, updateConvMarks, deleteConv, clearAll, close, dbName };
    }

    // Merge attachment bytes from a ZIP into unembedded asset records of a wrapper payload by unique filename.
    async function attachZipFilesToPayload(zip, payload) {
        if (!zip || !payload || !payload.assets) return 0;
        const byName = new Map();
        const collisions = new Set();
        Object.entries(zip.files).forEach(([pathName, entry]) => {
            if (entry.dir || /(^|\/)__MACOSX\//.test(pathName) || /\.json$/i.test(pathName) || /^\./.test(pathName.split('/').pop())) return;
            const base = pathName.split('/').pop();
            if (!base) return;
            if (byName.has(base)) collisions.add(base);
            else byName.set(base, entry);
        });
        const assetEntries = Object.values(payload.assets).filter((r) => r && r.filename);
        const nameCount = new Map();
        for (const r of assetEntries) nameCount.set(r.filename, (nameCount.get(r.filename) || 0) + 1);

        let embedded = 0;
        for (const rec of assetEntries) {
            if (rec.data || rec.status === 'embedded') continue;
            const entry = byName.get(rec.filename);
            if (!entry || collisions.has(rec.filename) || nameCount.get(rec.filename) !== 1) continue;
            try {
                const b64 = await entry.async('base64');
                rec.data = b64;
                rec.encoding = 'base64';
                rec.size = b64.length ? Math.floor(b64.length * 0.75) : 0;
                rec.status = 'embedded';
                if (!rec.mime_type) rec.mime_type = 'application/octet-stream';
                embedded += 1;
            } catch (_) {}
        }
        return embedded;
    }

    root.ChatArchive.LibraryStore = {
        DB_NAME,
        DB_VERSION,
        STORE_META,
        STORE_PAYLOAD,
        metaConvId,
        buildConvMeta,
        serializeConvPayload,
        parseImportData,
        filterAndSortMetas,
        createLibraryStore,
        attachZipFilesToPayload
    };

    if (typeof module !== 'undefined' && module.exports) module.exports = root.ChatArchive.LibraryStore;
})();

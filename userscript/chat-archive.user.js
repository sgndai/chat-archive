// ==UserScript==
// @name         Chat Archive Exporter (ChatGPT / Gemini)
// @name:zh-CN   AI 对话单文件归档导出（ChatGPT / Gemini）
// @namespace    https://github.com/local/chat-archive
// @version      1.1.8
// @description  将 ChatGPT 与 Gemini 普通对话采集为自包含单文件 JSON（内嵌图片与附件），支持一键发送到网页工作台或下载 JSON。不含任何第三方打包库。
// @author       local
// @match        https://chatgpt.com/*
// @match        https://chat.openai.com/*
// @match        https://gemini.google.com/*
// @grant        GM_xmlhttpRequest
// @grant        GM_addStyle
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        unsafeWindow
// @connect      contribution.usercontent.google.com
// @connect      usercontent.google.com
// @connect      googleusercontent.com
// @connect      lh3.googleusercontent.com
// @connect      lh3.google.com
// @connect      accounts.google.com
// @connect      gstatic.com
// @connect      storage.googleapis.com
// @connect      google.com
// @connect      oaiusercontent.com
// @connect      oaistatic.com
// @connect      chatgpt.com
// @connect      *
// @run-at       document-start
// @license      MIT
// ==/UserScript==

(function () {
    'use strict';

    const PAGE_SIZE = 100;
    const DEFAULT_VIEWER_URL = 'https://sgndai.github.io/chat-archive/';
    const CONCURRENCY = 6;
    const GEMINI_STREAM_CONCURRENCY = 3;
    const MAX_GEMINI_PAGES = 200;
    const ASSET_TIMEOUT_MS = 25000;
    const GEMINI_PAGE_TIMEOUT_MS = 20000;

    const LS_KEYS = {
        includeAssets: 'chatArchive.includeAssets',
        includeOtherFiles: 'chatArchive.includeOtherFiles.v1',
        dockMode: 'chatArchive.dockMode.v1',
        viewerUrl: 'chatArchive.viewerUrl',
        workspaceType: 'chatArchive.workspaceType',
        workspaceId: 'chatArchive.workspaceId'
    };

    const TEXT_EXTENSIONS = new Set([
        '.txt', '.md', '.markdown', '.json', '.jsonl', '.csv', '.tsv', '.py',
        '.js', '.jsx', '.ts', '.tsx', '.html', '.htm', '.css', '.xml', '.yaml',
        '.yml', '.toml', '.sql', '.sh', '.tex'
    ]);

    const EXT_MIME_MAP = {
        '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
        '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml',
        '.bmp': 'image/bmp', '.ico': 'image/x-icon', '.pdf': 'application/pdf',
        '.txt': 'text/plain', '.md': 'text/markdown', '.markdown': 'text/markdown',
        '.json': 'application/json', '.jsonl': 'application/jsonl',
        '.csv': 'text/csv', '.tsv': 'text/tab-separated-values',
        '.html': 'text/html', '.htm': 'text/html', '.css': 'text/css',
        '.js': 'text/javascript', '.ts': 'text/plain', '.tsx': 'text/plain',
        '.py': 'text/x-python', '.xml': 'application/xml', '.yaml': 'text/yaml',
        '.yml': 'text/yaml', '.zip': 'application/zip', '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
        '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.mp4': 'video/mp4'
    };

    const FILE_ENDPOINT_TEMPLATES = [
        (id, cid) => `/backend-api/files/download/${id}?inline=true&check_context_scopes_for_conversation_id=${cid}`,
        (id, cid) => `/backend-api/files/download/${id}?conversation_id=${cid}&inline=true`,
        (id, cid) => `/backend-api/files/download/${id}`,
        (id, cid) => `/backend-api/files/${id}/download?conversation_id=${cid}`,
        (id, cid) => `/backend-api/files/${id}/download`
    ];

    // ---------------------------------------------------------------------
    // Pure helpers (also exercised directly by Node unit tests)
    // ---------------------------------------------------------------------

    function getAssetFingerprint(mime, size, data) {
        const s = typeof data === 'string' ? data : '';
        return `${size}_${mime}_${s.slice(0, 64)}_${s.slice(-64)}`;
    }

    function getExtension(filename) {
        const m = String(filename || '').toLowerCase().match(/\.[a-z0-9]{1,10}(?:$|[?#])/);
        return m ? m[0].replace(/[?#]/g, '') : '';
    }

    function isTextAsset(mime, filename) {
        if (typeof mime === 'string' && mime.toLowerCase().startsWith('text/')) return true;
        return TEXT_EXTENSIONS.has(getExtension(filename));
    }

    function toUint8Bytes(bytes) {
        if (!bytes) return null;
        if (bytes instanceof Uint8Array) return bytes;
        if (ArrayBuffer.isView(bytes)) return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        if (typeof bytes.byteLength === 'number') return new Uint8Array(bytes.buffer || bytes);
        return null;
    }

    function sniffMimeType(bytes) {
        const u8 = toUint8Bytes(bytes);
        if (!u8 || u8.length < 4) return '';
        if (u8[0] === 0x89 && u8[1] === 0x50 && u8[2] === 0x4e && u8[3] === 0x47) return 'image/png';
        if (u8[0] === 0xff && u8[1] === 0xd8 && u8[2] === 0xff) return 'image/jpeg';
        if (u8[0] === 0x47 && u8[1] === 0x49 && u8[2] === 0x46 && u8[3] === 0x38) return 'image/gif';
        if (u8.length >= 12 && u8[0] === 0x52 && u8[1] === 0x49 && u8[2] === 0x46 && u8[3] === 0x46 &&
            u8[8] === 0x57 && u8[9] === 0x45 && u8[10] === 0x42 && u8[11] === 0x50) return 'image/webp';
        if (u8[0] === 0x42 && u8[1] === 0x4d) return 'image/bmp';
        if (u8[0] === 0x00 && u8[1] === 0x00 && u8[2] === 0x01 && u8[3] === 0x00) return 'image/x-icon';
        if (u8[0] === 0x25 && u8[1] === 0x50 && u8[2] === 0x44 && u8[3] === 0x46) return 'application/pdf';
        if (u8.length >= 12 && u8[4] === 0x66 && u8[5] === 0x74 && u8[6] === 0x79 && u8[7] === 0x70) {
            const brand = String.fromCharCode(u8[8], u8[9], u8[10], u8[11]).toLowerCase();
            if (brand === 'avif' || brand === 'avis') return 'image/avif';
            if (brand === 'heic' || brand === 'heix' || brand === 'mif1') return 'image/heic';
        }
        let head = '';
        for (let i = 0; i < Math.min(u8.length, 256); i++) head += String.fromCharCode(u8[i]);
        if (/^\s*(?:<\?xml[^>]*>\s*)?<svg[\s>]/i.test(head)) return 'image/svg+xml';
        return '';
    }

    function looksLikeLoginOrErrorPayload(u8, headerMime = '', job = null) {
        const cleanHeader = String(headerMime || '').split(';')[0].trim().toLowerCase();
        const jobMime = String(job?.mime || '').toLowerCase();
        const jobName = String(job?.filename || '').toLowerCase();
        const expectedHtml = jobMime.includes('html') || jobName.endsWith('.html') || jobName.endsWith('.htm');
        const expectedJson = jobMime.includes('json') || jobName.endsWith('.json');
        let headText = '';
        for (let i = 0; i < Math.min(u8.length, 512); i++) headText += String.fromCharCode(u8[i]);
        if (headText.charCodeAt(0) === 0xfeff) headText = headText.slice(1);
        const lowerHead = headText.trimStart().toLowerCase();
        const compactHead = lowerHead.replace(/\s+/g, '');
        const errorPrefix = lowerHead.startsWith('<!doctype html') || lowerHead.startsWith('<html') ||
            lowerHead.startsWith('<head') || lowerHead.startsWith('<body') || lowerHead.startsWith('{"error"') ||
            compactHead.startsWith('<!doctypehtml') || compactHead.startsWith('{"error"');
        if (!expectedHtml && (cleanHeader === 'text/html' || cleanHeader === 'application/xhtml+xml' || errorPrefix)) return true;
        if (!expectedJson && cleanHeader === 'application/json') return true;
        return false;
    }

    function validateDownloadedAssetBytes(bytes, headerMime = '', job = {}) {
        const u8 = toUint8Bytes(bytes);
        if (!u8 || u8.byteLength === 0) throw new Error('下载内容为空');
        const cleanHeader = String(headerMime || '').split(';')[0].trim().toLowerCase();
        if (looksLikeLoginOrErrorPayload(u8, cleanHeader, job)) {
            throw new Error('候选地址返回 HTML 登录页或 JSON 错误而非图片数据');
        }
        const expectImage = Boolean(job && (job.isImage || String(job.mime || job.mimeType || '').toLowerCase().startsWith('image/')));
        if (expectImage) {
            const magic = sniffMimeType(u8);
            const magicOk = Boolean(magic && magic.startsWith('image/'));
            if (!magicOk && !cleanHeader.startsWith('image/') && cleanHeader !== 'application/octet-stream') {
                throw new Error(`图片内容校验失败（header=${cleanHeader || 'unknown'}, sniff=${magic || 'unknown'}）`);
            }
        }
        return true;
    }

    function isGoogleCookieHost(url) {
        try {
            const h = new URL(url).hostname.toLowerCase();
            return h === 'google.com' || h.endsWith('.google.com') || h === 'googleusercontent.com' || h.endsWith('.googleusercontent.com');
        } catch (_) {
            return false;
        }
    }

    function extractGmResponseBytes(resp, responseText) {
        const fromBinaryString = (str) => {
            const out = new Uint8Array(str.length);
            for (let i = 0; i < str.length; i++) out[i] = str.charCodeAt(i) & 0xff;
            return out;
        };
        try {
            if (resp && typeof resp.arrayBuffer === 'function') {
                return Promise.resolve(resp.arrayBuffer()).then((ab) => new Uint8Array(ab));
            }
            if (Object.prototype.toString.call(resp) === '[object ArrayBuffer]' ||
                (resp && typeof resp === 'object' && typeof resp.byteLength === 'number' && !('byteOffset' in resp))) {
                const u8 = new Uint8Array(resp);
                if (u8.byteLength === 0 && resp.byteLength > 0) return Promise.resolve(new Uint8Array(resp.byteLength));
                return Promise.resolve(u8);
            }
            if (ArrayBuffer.isView(resp) || (resp && resp.buffer && typeof resp.byteLength === 'number')) {
                return Promise.resolve(new Uint8Array(resp.buffer, resp.byteOffset || 0, resp.byteLength));
            }
            if (typeof resp === 'string' && resp.length > 0) return Promise.resolve(fromBinaryString(resp));
            if (typeof responseText === 'string' && responseText.length > 0) return Promise.resolve(fromBinaryString(responseText));
        } catch (err) {
            if (typeof responseText === 'string' && responseText.length > 0) return Promise.resolve(fromBinaryString(responseText));
            return Promise.reject(err);
        }
        return Promise.resolve(new Uint8Array(0));
    }

    function resolveMimeType(headerMime, bytes, filename) {
        const cleanHeader = String(headerMime || '').split(';')[0].trim().toLowerCase();
        if (cleanHeader && cleanHeader !== 'application/octet-stream') return cleanHeader;
        const magic = sniffMimeType(bytes);
        if (magic) return magic;
        const extMime = EXT_MIME_MAP[getExtension(filename)] || '';
        if (extMime) return extMime;
        return cleanHeader || 'application/octet-stream';
    }

    function bytesToBase64(bytes) {
        let binary = '';
        const CHUNK = 0x8000;
        for (let i = 0; i < bytes.length; i += CHUNK) {
            binary += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(i + CHUNK, bytes.length)));
        }
        return btoa(binary);
    }

    function base64ToBytes(base64) {
        const clean = String(base64 || '').replace(/^data:[^,]+,/, '').replace(/\s+/g, '');
        const binary = atob(clean);
        const out = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
        return out;
    }

    function stripFilePointerPrefix(id) {
        return String(id || '').replace(/^(?:sediment|file-service):\/\//, '');
    }

    function extractFileIdFromPointer(pointer) {
        if (typeof pointer !== 'string' || !pointer) return '';
        if (pointer.startsWith('sediment://') || pointer.startsWith('file-service://')) {
            return stripFilePointerPrefix(pointer);
        }
        return '';
    }

    function formatErrorMessage(err) {
        if (!err) return 'Unknown error';
        if (typeof err === 'string') return err;
        return err.message || String(err);
    }

    function uniquePush(arr, item) {
        if (item != null && !arr.includes(item)) arr.push(item);
    }

    function normalizeRefs(refs) {
        const list = [];
        if (Array.isArray(refs)) refs.forEach((r) => uniquePush(list, r));
        else if (refs != null) uniquePush(list, refs);
        return list;
    }

    function buildEmbeddedAssetRecord(bytesInput, meta = {}) {
        const bytes = bytesInput instanceof Uint8Array ? bytesInput : new Uint8Array(bytesInput);
        const filename = meta.filename || 'attachment';
        const mimeType = resolveMimeType(meta.mimeType, bytes, filename);
        const size = bytes.byteLength;
        const refs = normalizeRefs(meta.messageRefs || meta.messageRef);
        let encoding, data;
        if (isTextAsset(mimeType, filename)) {
            encoding = 'utf8';
            data = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
        } else {
            encoding = 'base64';
            data = bytesToBase64(bytes);
        }
        return {
            filename,
            mime_type: mimeType,
            size,
            encoding,
            data,
            origin: meta.origin || 'user_upload',
            status: 'embedded',
            error: null,
            remote_url: meta.url || meta.remoteUrl || '',
            message_refs: refs
        };
    }

    function buildFailedAssetRecord(meta = {}) {
        const filename = meta.filename || 'attachment';
        const mimeType = String(meta.mimeType || 'application/octet-stream').split(';')[0].trim() || 'application/octet-stream';
        const errorText = formatErrorMessage(meta.error);
        return {
            filename,
            mime_type: mimeType,
            size: 0,
            encoding: 'base64',
            data: '',
            origin: meta.origin || 'user_upload',
            status: 'failed',
            error: errorText,
            remote_url: meta.url || meta.remoteUrl || '',
            message_refs: normalizeRefs(meta.messageRefs || meta.messageRef)
        };
    }

    function buildPendingAssetRecord(job) {
        const mime = String(job.mime || 'application/octet-stream').split(';')[0].trim() || 'application/octet-stream';
        return {
            filename: job.filename || 'attachment',
            mime_type: mime,
            size: 0,
            encoding: isTextAsset(mime, job.filename) ? 'utf8' : 'base64',
            data: '',
            origin: job.origin || 'user_upload',
            status: 'pending',
            error: null,
            remote_url: preferredGeminiRemoteUrl(job) || job.url || '',
            message_refs: normalizeRefs(job.messageRefs || job.messageRef)
        };
    }

    function buildSkippedAssetRecord(job) {
        return { ...buildPendingAssetRecord(job), status: 'skipped' };
    }

    function isImageAssetJob(job) {
        if (!job) return false;
        if (job.isImage) return true;
        const mime = String(job.mime || job.mimeType || '').toLowerCase();
        if (mime.startsWith('image/')) return true;
        const fn = String(job.filename || job.url || '').split('?')[0].toLowerCase();
        return /\.(png|jpe?g|gif|webp|svg|bmp|ico|avif)$/.test(fn);
    }

    function prioritizeTwoStageJobs(jobs) {
        const list = Array.isArray(jobs) ? jobs : [];
        return list.map((job, idx) => {
            const isImg = Boolean(job && (job.isImage || isImageAssetJob(job)));
            let order = Number(job && (job.msgOrder !== undefined ? job.msgOrder : job.turnIndex));
            if (!Number.isFinite(order)) {
                const m = String((job && job.assetId) || '').match(/(\d+)$/);
                order = m ? parseInt(m[1], 10) : idx;
            }
            return { job, idx, isImg, order };
        }).sort((a, b) => {
            if (a.isImg !== b.isImg) return a.isImg ? -1 : 1;
            if (a.isImg && b.isImg && a.order !== b.order) return b.order - a.order;
            return a.idx - b.idx;
        }).map((x) => x.job);
    }

    function isSameOriginResourceUrl(u) {
        try { return new URL(u, location.origin).origin === location.origin; } catch (_) { return false; }
    }

    function resolveAssetMode(opts = {}, fallback = 'images') {
        const m = opts.assetMode;
        if (m === 'all' || m === 'images' || m === 'none') return m;
        if (opts.includeAssets === true) return 'all';
        if (opts.includeAssets === false) return 'none';
        return fallback;
    }

    class AssetStore {
        constructor(options = {}) {
            this.assets = {};
            this.warnings = Array.isArray(options.warnings) ? options.warnings : [];
            this.byFingerprint = new Map();
            this.counter = 0;
        }

        _nextId() {
            this.counter += 1;
            let id = `asset_${String(this.counter).padStart(4, '0')}`;
            while (this.assets[id]) {
                this.counter += 1;
                id = `asset_${String(this.counter).padStart(4, '0')}`;
            }
            return id;
        }

        _insertDedup(record, fingerprintKey, dedup = true) {
            if (dedup) {
                const candidates = this.byFingerprint.get(fingerprintKey) || [];
                for (const assetId of candidates) {
                    const existing = this.assets[assetId];
                    if (existing && existing.data === record.data) {
                        for (const ref of record.message_refs) uniquePush(existing.message_refs, ref);
                        return assetId;
                    }
                }
            }
            const assetId = this._nextId();
            this.assets[assetId] = record;
            if (dedup) {
                if (!this.byFingerprint.has(fingerprintKey)) this.byFingerprint.set(fingerprintKey, []);
                this.byFingerprint.get(fingerprintKey).push(assetId);
            }
            return assetId;
        }

        addFromBytes(bytesInput, meta = {}) {
            const record = buildEmbeddedAssetRecord(bytesInput, meta);
            return this._insertDedup(record, getAssetFingerprint(record.mime_type, record.size, record.data), true);
        }

        addFromBase64(base64Data, meta = {}) {
            const bytes = base64ToBytes(base64Data);
            return this.addFromBytes(bytes, meta);
        }

        addFailed(meta = {}) {
            const record = buildFailedAssetRecord(meta);
            const assetId = this._insertDedup(record, '', false);
            this.warnings.push(`附件下载失败: ${record.filename} (${record.error})`);
            return assetId;
        }
    }

    async function mapWithConcurrency(items, limit = 3, workerFn, signal = null) {
        const list = Array.isArray(items) ? items : [];
        const results = new Array(list.length);
        const concurrency = Math.max(1, Math.min(Number(limit) || 3, list.length || 1));
        let nextIndex = 0;
        async function worker() {
            while (nextIndex < list.length && !(signal && signal.aborted)) {
                const current = nextIndex++;
                try {
                    results[current] = await workerFn(list[current], current);
                } catch (err) {
                    results[current] = undefined;
                }
            }
        }
        await Promise.all(Array.from({ length: concurrency }, worker));
        return results;
    }

    // ----- Gemini pure helpers -----

    function parseGeminiLocation(pathname = '') {
        const prefixMatch = String(pathname).match(/^\/(u\/\d+)(?=\/)/i);
        const accountPrefix = prefixMatch ? `/${prefixMatch[1]}` : '';
        const rest = prefixMatch ? pathname.slice(prefixMatch[0].length) : pathname;
        const convMatch = rest.match(/^\/(?:app|gem\/[^/]+)\/([0-9a-f]{12,})(?:\/|$)/i);
        if (!convMatch) return null;
        const rawId = convMatch[1];
        const conversationId = rawId.startsWith('c_') ? rawId : `c_${rawId}`;
        return { accountPrefix, conversationId, rawId };
    }

    function buildHnvqhbBody(conversationId, cursor, atToken, flagVariant = 1) {
        const args = [
            conversationId,
            PAGE_SIZE,
            cursor || null,
            1,
            [flagVariant],
            [4],
            null,
            1
        ];
        const rpcCall = ['hNvQHb', JSON.stringify(args), null, 'generic'];
        const params = new URLSearchParams();
        params.set('f.req', JSON.stringify([[rpcCall]]));
        params.set('at', atToken);
        return params.toString();
    }

    function extractBalancedJsonSlice(text, startIndex) {
        const stack = [];
        let inString = false;
        let escaped = false;
        for (let i = startIndex; i < text.length; i++) {
            const ch = text[i];
            if (inString) {
                if (escaped) escaped = false;
                else if (ch === '\\') escaped = true;
                else if (ch === '"') inString = false;
                continue;
            }
            if (ch === '"') {
                inString = true;
                continue;
            }
            if (ch === '[' || ch === '{') {
                stack.push(ch === '[' ? ']' : '}');
            } else if (ch === ']' || ch === '}') {
                if (stack.length === 0 || stack[stack.length - 1] !== ch) return null;
                stack.pop();
                if (stack.length === 0) return { text: text.slice(startIndex, i + 1), end: i + 1 };
            }
        }
        return null;
    }

    function findWrbFrPayload(node, rpcId = 'hNvQHb', depth = 0, seen = null) {
        if (!node || typeof node !== 'object' || depth > 60) return null;
        const visited = seen || new Set();
        if (visited.has(node)) return null;
        visited.add(node);
        if (Array.isArray(node) && node[0] === 'wrb.fr' && node[1] === rpcId && typeof node[2] === 'string') {
            try {
                return JSON.parse(node[2]);
            } catch (_) {
                return null;
            }
        }
        const children = Array.isArray(node) ? node : Object.values(node);
        for (const child of children) {
            const hit = findWrbFrPayload(child, rpcId, depth + 1, visited);
            if (hit !== null) return hit;
        }
        return null;
    }

    function parseBatchexecuteEnvelope(responseText, rpcId = 'hNvQHb') {
        if (typeof responseText !== 'string' || !responseText) return null;
        let text = responseText;
        if (text.startsWith(")]}'")) text = text.slice(4);
        text = text.replace(/^\s*\n/, '');

        const candidates = [];
        for (const line of text.split(/\r?\n/)) {
            const trimmed = line.trim();
            if (!trimmed || /^\d+$/.test(trimmed) || !trimmed.startsWith('[')) continue;
            try {
                candidates.push(JSON.parse(trimmed));
            } catch (_) {
                // Fall through to balanced-bracket scanner for multi-line chunks.
            }
        }

        let i = 0;
        while (i < text.length) {
            if (text[i] !== '[') {
                i += 1;
                continue;
            }
            const slice = extractBalancedJsonSlice(text, i);
            if (!slice) break;
            try {
                candidates.push(JSON.parse(slice.text));
            } catch (_) {
                // Keep scanning subsequent top-level blocks.
            }
            i = slice.end;
        }

        for (const candidate of candidates) {
            const payload = findWrbFrPayload(candidate, rpcId);
            if (payload !== null) return payload;
        }
        return null;
    }

    function isGeminiTurn(node) {
        return Array.isArray(node) &&
            node.length >= 4 &&
            Array.isArray(node[0]) &&
            typeof node[0][1] === 'string' &&
            node[0][1].length > 0 &&
            Array.isArray(node[2]);
    }

    function getGeminiUserText(T) {
        const raw = T?.[2]?.[0]?.[0];
        if (typeof raw === 'string') return raw;
        if (Array.isArray(raw)) {
            const first = raw.find((v) => typeof v === 'string');
            if (first !== undefined) return first;
        }
        return '';
    }

    function getGeminiTurnsFromPageInner(P) {
        if (!Array.isArray(P)) return [];
        const flatSource = Array.isArray(P[0]) ? P[0] : [];
        const flat = flatSource.filter(isGeminiTurn);
        if (flat.length > 0) return flat;
        const found = [];
        const visit = (node, depth) => {
            if (!Array.isArray(node) || depth > 40) return;
            if (isGeminiTurn(node)) {
                found.push(node);
                for (const child of node) visit(child, depth + 1);
                return;
            }
            for (const child of node) visit(child, depth + 1);
        };
        visit(flatSource.length ? flatSource : P, 0);
        return found;
    }

    function collectGeminiTurnsFromPages(rawPages) {
        const newestFirst = [];
        const seen = new Set();
        for (const P of rawPages || []) {
            const turns = getGeminiTurnsFromPageInner(P);
            for (const T of turns) {
                const id = T?.[0]?.[1];
                const key = id
                    ? `id:${id}`
                    : `fallback:${T?.[4]?.[0] || ''}:${getGeminiUserText(T)}:${String(T?.[3]?.[0]?.[0]?.[1]?.[0] || '').slice(0, 120)}`;
                if (seen.has(key)) continue;
                seen.add(key);
                newestFirst.push(T);
            }
        }
        newestFirst.reverse();
        return newestFirst;
    }

    function isGeminiCandidateNode(node) {
        return Array.isArray(node) && typeof node[0] === 'string' && node[0].startsWith('rc_');
    }

    function getGeminiCandidateList(T) {
        let node = T?.[3]?.[0];
        for (let depth = 0; depth < 6 && Array.isArray(node); depth++) {
            if (isGeminiCandidateNode(node)) return [node];
            if (node.some(isGeminiCandidateNode)) {
                return node.filter(isGeminiCandidateNode);
            }
            node = node[0];
        }
        return [];
    }

    function extractGeminiThinking(cand) {
        if (!isGeminiCandidateNode(cand)) return [];
        const bodyText = typeof cand?.[1]?.[0] === 'string' ? cand[1][0] : '';
        const segments = [];
        const seen = new Set();

        const visit = (node, depth) => {
            if (!Array.isArray(node) || depth > 20) return;
            if (depth === 0) {
                for (let idx = 0; idx < node.length; idx++) {
                    if (idx === 1 || idx === 30) continue;
                    visit(node[idx], depth + 1);
                }
                return;
            }
            if (node.length === 1 && typeof node[0] === 'string') {
                const str = node[0];
                if (str !== bodyText && str.startsWith('**') &&
                    (str.match(/\*\*/g) || []).length >= 4 && str.length >= 30) {
                    if (!seen.has(str)) {
                        seen.add(str);
                        segments.push(str);
                    }
                }
            }
            for (const child of node) visit(child, depth + 1);
        };
        visit(cand, 0);
        return segments;
    }

    const LH3_FIFE_TAIL_RE = /=(?:s\d+|w\d+|h\d+|c|p|n|k|rj|rw|no|v\d|d)(?:-[a-z0-9_]+)*$/i;

    function isLh3HostName(hostname) {
        const h = String(hostname || '').toLowerCase();
        return h === 'lh3.google.com' || h === 'lh3.googleusercontent.com';
    }

    const GEMINI_GG_PATH_RE = /^(?:\/u\/\d+)?\/(?:rd-)?gg(?:-[a-z0-9]+|mp)?\//i;
    const GEMINI_GG_COOKIE_PATH_RE = /^(?:\/u\/\d+)?\/gg\//i;

    function isGeminiGgPrivateUrl(url) {
        try {
            const u = new URL(url);
            return isLh3HostName(u.hostname) && GEMINI_GG_PATH_RE.test(u.pathname);
        } catch (_) {
            return false;
        }
    }

    function isGeminiGgCookiePathUrl(url) {
        try {
            const u = new URL(url);
            return isLh3HostName(u.hostname) && GEMINI_GG_COOKIE_PATH_RE.test(u.pathname);
        } catch (_) {
            return false;
        }
    }

    function toLh3GoogleComUrl(url) {
        try {
            const u = new URL(url);
            if (!isLh3HostName(u.hostname)) return '';
            return `https://lh3.google.com${u.pathname}${u.search}`;
        } catch (_) {
            return '';
        }
    }

    function preferredGeminiRemoteUrl(job) {
        const raw = (job && (job.url || job.rawUrl)) || '';
        if (isGeminiGgPrivateUrl(raw)) return toLh3GoogleComUrl(raw) || raw;
        return raw;
    }

    function candidateHostStrategy(url) {
        try {
            const u = new URL(url);
            const h = u.hostname.toLowerCase();
            if (h === 'lh3.google.com') return /^\/u\/\d+\//i.test(u.pathname) ? 'lh3-google-account' : 'lh3-google-direct';
            if (h === 'lh3.googleusercontent.com') return 'lh3-usercontent';
            if (h === 'contribution.usercontent.google.com' || h === 'usercontent.google.com') return 'download-alt';
        } catch (_) {}
        return '';
    }

    function toLh3FullResUrl(url) {
        if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) return typeof url === 'string' ? url : '';
        try {
            const u = new URL(url);
            if (!isLh3HostName(u.hostname)) return url;
            u.pathname = LH3_FIFE_TAIL_RE.test(u.pathname) ? u.pathname.replace(LH3_FIFE_TAIL_RE, '=s0') : `${u.pathname}=s0`;
            return u.toString();
        } catch (_) {
            return url;
        }
    }

    function candidateVariantKind(url) {
        try {
            const u = new URL(url);
            const h = u.hostname.toLowerCase();
            if (isLh3HostName(h)) {
                const isS0 = /=s0$/i.test(u.pathname);
                if (/^\/u\/\d+\//i.test(u.pathname)) return isS0 ? 'account-s0' : 'raw-fallback';
                return isS0 ? 'direct-s0' : 'raw-fallback';
            }
            if (h === 'contribution.usercontent.google.com' || h === 'usercontent.google.com') return 'download-alt';
        } catch (_) {}
        return 'raw-fallback';
    }

    function prioritizePendingJobsInPlace(arr, startIdx, assetIds) {
        if (!Array.isArray(arr) || !Array.isArray(assetIds) || !assetIds.length) return 0;
        const start = Math.max(0, Math.min(arr.length, Number(startIdx) || 0));
        if (start >= arr.length) return 0;
        const ids = [];
        const seen = new Set();
        for (const raw of assetIds) {
            const id = String(raw || '');
            if (id && !seen.has(id)) { seen.add(id); ids.push(id); }
        }
        if (!ids.length) return 0;
        const rest = arr.slice(start);
        const byId = new Map();
        for (const j of rest) if (j && j.assetId && !byId.has(j.assetId)) byId.set(j.assetId, j);
        const picked = [];
        const pickedIds = new Set();
        for (const id of ids) {
            const j = byId.get(id);
            if (j && !pickedIds.has(j.assetId)) { picked.push(j); pickedIds.add(j.assetId); }
        }
        if (!picked.length) return 0;
        const remaining = rest.filter((j) => !j || !pickedIds.has(j.assetId));
        arr.splice(start, arr.length - start, ...picked, ...remaining);
        return picked.length;
    }

    function toLh3PreviewUrl(url, maxWidth = 1280) {
        const w = Number.isFinite(Number(maxWidth)) && Number(maxWidth) > 0 ? Math.round(Number(maxWidth)) : 1280;
        if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) return typeof url === 'string' ? url : '';
        try {
            const u = new URL(url);
            if (!isLh3HostName(u.hostname)) return url;
            const tag = '=w' + w;
            u.pathname = LH3_FIFE_TAIL_RE.test(u.pathname) ? u.pathname.replace(LH3_FIFE_TAIL_RE, tag) : u.pathname + tag;
            return u.toString();
        } catch (_) {
            return url;
        }
    }

    function isArrayBufferData(v) {
        return Object.prototype.toString.call(v) === '[object ArrayBuffer]' || ArrayBuffer.isView(v);
    }

    function buildBinaryEmbeddedRecord(bytesInput, meta = {}) {
        const bytes = bytesInput instanceof Uint8Array
            ? bytesInput
            : (ArrayBuffer.isView(bytesInput) ? new Uint8Array(bytesInput.buffer, bytesInput.byteOffset, bytesInput.byteLength) : new Uint8Array(bytesInput || 0));
        const filename = meta.filename || 'attachment';
        const mimeType = resolveMimeType(meta.mimeType, bytes, filename);
        const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
        return {
            filename,
            mime: mimeType,
            mime_type: mimeType,
            size: ab.byteLength,
            byte_size: ab.byteLength,
            encoding: 'binary',
            data: '',
            rawBuffer: ab,
            quality: meta.quality === 'full' ? 'full' : 'preview',
            full_url: meta.fullUrl || meta.full_url || '',
            origin: meta.origin || 'user_upload',
            status: 'embedded',
            error: null,
            remote_url: meta.url || meta.remoteUrl || '',
            message_refs: normalizeRefs(meta.messageRefs || meta.messageRef)
        };
    }

    const HL_COLOR_NAMES = ['yellow', 'green', 'blue', 'pink', 'purple'];
    const HL_COLOR_HUES = { yellow: 48, green: 138, blue: 204, pink: 332, purple: 272 };

    function normalizeHighlightColor(raw) {
        const s0 = String(raw || '').trim().toLowerCase();
        if (!s0) return 'yellow';
        for (const c of HL_COLOR_NAMES) {
            if (s0 === c || s0.includes('hl-' + c) || s0.includes('highlight-mark-' + c) || s0 === c + '-mark') return c;
        }
        const aliases = [
            [/\bred\b|\brose\b|\bcoral\b|\bsalmon\b/, 'pink'],
            [/\borange\b|\bamber\b|\bgold/, 'yellow'],
            [/\bteal\b|\blime\b|\bemerald\b/, 'green'],
            [/\bcyan\b|\bsky\b|\bazure\b|\bnavy\b/, 'blue'],
            [/\bviolet\b|\bmauve\b|\blavender\b|\bindigo\b/, 'purple'],
            [/\bmagenta\b|\bfuchsia\b/, 'pink']
        ];
        for (const [re, name] of aliases) if (re.test(s0)) return name;

        let r = NaN, g = NaN, b = NaN;
        let m = s0.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
        if (m) {
            const h = m[1];
            if (h.length === 3) { r = parseInt(h[0] + h[0], 16); g = parseInt(h[1] + h[1], 16); b = parseInt(h[2] + h[2], 16); }
            else { r = parseInt(h.slice(0, 2), 16); g = parseInt(h.slice(2, 4), 16); b = parseInt(h.slice(4, 6), 16); }
        } else {
            m = s0.match(/rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/i);
            if (m) { r = Number(m[1]); g = Number(m[2]); b = Number(m[3]); }
        }
        if (![r, g, b].every(Number.isFinite)) return 'yellow';
        r /= 255; g /= 255; b /= 255;
        const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
        if (max > 0 && max - min < 0.06) return 'yellow';
        let h = 0;
        if (d > 1e-6) {
            if (max === r) h = 60 * (((g - b) / d) % 6);
            else if (max === g) h = 60 * ((b - r) / d + 2);
            else h = 60 * ((r - g) / d + 4);
        }
        h = ((h % 360) + 360) % 360;
        let best = 'yellow', bestDist = Infinity;
        for (const name of HL_COLOR_NAMES) {
            const diff = Math.abs(h - HL_COLOR_HUES[name]);
            const dist = Math.min(diff, 360 - diff);
            if (dist < bestDist) { bestDist = dist; best = name; }
        }
        return best;
    }

    function extractVoyagerDomHighlights(platform, docOverride) {
        const doc = docOverride || (typeof document !== 'undefined' ? document : null);
        if (!doc || typeof doc.querySelectorAll !== 'function') return [];
        const plat = platform || ((typeof location !== 'undefined' && /gemini\.google/.test(location.hostname)) ? 'gemini' : 'chatgpt');
        const sel = '.gv-highlight-mark, mark[data-gv-highlight-id], [class*="gv-highlight-mark-"]';
        let nodes = [];
        try { nodes = Array.from(doc.querySelectorAll(sel)); } catch (_) { return []; }
        const seenEl = new Set();
        nodes = nodes.filter((el) => {
            if (!el || seenEl.has(el)) return false;
            seenEl.add(el);
            const parentMatch = el.parentElement && typeof el.parentElement.closest === 'function' ? el.parentElement.closest(sel) : null;
            if (parentMatch) {
                const pId = parentMatch.getAttribute('data-gv-highlight-id');
                const myId = el.getAttribute('data-gv-highlight-id');
                if (!myId || pId === myId || el.classList.contains('gv-highlight-mark')) return false;
            }
            return true;
        });
        if (!nodes.length) return [];

        let turnList = [];
        if (plat !== 'chatgpt') {
            const tSel = 'user-query, model-response';
            let ts = [];
            try { ts = Array.from(doc.querySelectorAll(tSel)); } catch (_) { ts = []; }
            turnList = ts.filter((t, i) => t && ts.indexOf(t) === i);
            if (!turnList.length) {
                try { turnList = Array.from(doc.querySelectorAll('[data-model-response-turn-id]')); } catch (_) { turnList = []; }
            }
        }

        const groups = new Map();
        nodes.forEach((el, idx) => {
            let container = null, messageId = '', responseTurnId = '', turnIndex = -1, role = 'assistant';
            if (plat === 'chatgpt') {
                container = (typeof el.closest === 'function' && el.closest('[data-message-id]')) || el.parentElement || doc.body;
                messageId = (container && container.getAttribute && container.getAttribute('data-message-id')) || el.getAttribute('data-message-id') || '';
            } else {
                const turnEl = typeof el.closest === 'function' ? el.closest('[data-model-response-turn-id], user-query, model-response, [data-response-turn-id]') : null;
                container = turnEl || el.parentElement || doc.body;
                if (turnEl) {
                    responseTurnId = turnEl.getAttribute('data-model-response-turn-id') || turnEl.getAttribute('data-response-turn-id') || turnEl.getAttribute('data-turn-id') || '';
                    const tag = String(turnEl.tagName || '').toLowerCase();
                    if (tag === 'user-query' || turnEl.getAttribute('data-turn-role') === 'user') role = 'user';
                    turnIndex = turnList.indexOf(turnEl);
                    if (turnIndex < 0 && responseTurnId) {
                        turnIndex = turnList.findIndex((t) => (t.getAttribute('data-model-response-turn-id') || '') === responseTurnId);
                    }
                }
                const parentTurn = turnEl && turnEl.parentElement && typeof turnEl.parentElement.closest === 'function' ? turnEl.parentElement.closest('[data-response-turn-id]') : null;
                if (!responseTurnId && parentTurn) responseTurnId = parentTurn.getAttribute('data-response-turn-id') || '';
            }
            const gvId = el.getAttribute('data-gv-highlight-id') || el.getAttribute('data-highlight-id') || '';
            const key = (messageId || (responseTurnId ? 'r:' + responseTurnId : 'ti:' + turnIndex + ':' + role)) + '::' + (gvId || 'frag_' + idx);
            if (!groups.has(key)) {
                groups.set(key, { gvId, els: [], container, messageId, responseTurnId, turnIndex, role });
            }
            groups.get(key).els.push(el);
        });

        const out = [];
        for (const grp of groups.values()) {
            const els = grp.els;
            if (!els.length) continue;
            const firstEl = els[0];
            const text = els.map((e) => e.textContent || '').join('');
            if (!text) continue;
            const rawColor = firstEl.getAttribute('data-highlight-color') || firstEl.getAttribute('data-color') ||
                (firstEl.style && firstEl.style.backgroundColor) ||
                (String(firstEl.getAttribute('style') || '').match(/background(?:-color)?\s*:\s*([^;]+)/i)?.[1] || '') ||
                (Array.from(firstEl.classList || []).find((c) => /^gv-highlight-mark-(yellow|green|blue|pink|purple)$/i.test(c)) || '');
            const color = normalizeHighlightColor(rawColor);
            const note = firstEl.getAttribute('data-note') || firstEl.getAttribute('data-gv-note') || firstEl.getAttribute('title') || '';

            const container = grp.container;
            const fullText = (container && container.textContent) || text;
            let start = 0, end = text.length;
            try {
                if (container && typeof doc.createTreeWalker === 'function') {
                    const walker = doc.createTreeWalker(container, 4, null);
                    let pos = 0, minStart = -1, maxEnd = -1, tn;
                    while ((tn = walker.nextNode())) {
                        const v = tn.nodeValue || '';
                        let inside = false;
                        for (const e of els) { if (e === tn || (e.contains && e.contains(tn))) { inside = true; break; } }
                        if (inside) {
                            if (minStart < 0) minStart = pos;
                            maxEnd = pos + v.length;
                        }
                        pos += v.length;
                    }
                    if (minStart >= 0) { start = minStart; end = maxEnd; }
                }
            } catch (_) {}

            const occPos = [];
            if (text) {
                let from = 0;
                while (from <= fullText.length - text.length) {
                    const hit = fullText.indexOf(text, from);
                    if (hit < 0) break;
                    occPos.push(hit);
                    from = hit + Math.max(1, text.length);
                    if (occPos.length > 1000) break;
                }
            }
            let occurrence = 0;
            for (let i = 0; i < occPos.length; i++) { if (occPos[i] < start) occurrence = i + 1; }
            const prefix = fullText.slice(Math.max(0, start - 24), start);
            const suffix = fullText.slice(end, end + 24);
            const baseId = grp.gvId || ('gv_hl_' + (out.length + 1));
            out.push({
                id: out.some((o) => o.id === baseId) ? (baseId + '_' + out.length) : baseId,
                messageId: grp.messageId || '',
                responseTurnId: grp.responseTurnId || '',
                turnIndex: Number.isFinite(grp.turnIndex) ? grp.turnIndex : -1,
                role: grp.role || 'assistant',
                text,
                prefix,
                suffix,
                occurrence,
                color,
                note: String(note || '').trim(),
                source: 'voyager'
            });
        }
        return out;
    }

    function normalizeLh3OriginalUrl(url) {
        if (typeof url !== 'string') return '';
        return toLh3FullResUrl(url);
    }

    function isGeminiGeneratedImageLeaf(node) {
        return Array.isArray(node) &&
            node.length >= 12 &&
            node[0] === null &&
            node[1] === 1 &&
            typeof node[2] === 'string' &&
            typeof node[3] === 'string' &&
            /^https:\/\/lh3\.google(?:usercontent)?\.com\//i.test(node[3]) &&
            typeof node[11] === 'string' &&
            node[11].startsWith('image/');
    }

    function extractGeminiGeneratedImages(cand) {
        const out = [];
        const seenUrls = new Set();
        const seenNames = new Set();
        const visit = (node, depth) => {
            if (!Array.isArray(node) || depth > 20) return;
            const leaves = node.filter(isGeminiGeneratedImageLeaf);
            if (leaves.length > 0) {
                const pick = leaves.find((c) => c[11] === 'image/png') || leaves[0];
                if (!seenUrls.has(pick[3]) && !seenNames.has(pick[2])) {
                    seenUrls.add(pick[3]);
                    seenNames.add(pick[2]);
                    out.push({ filename: pick[2] || 'generated.png', url: normalizeLh3OriginalUrl(pick[3]), rawUrl: pick[3], mime: pick[11] });
                }
                return;
            }
            for (const child of node) visit(child, depth + 1);
        };
        visit(cand, 0);
        return out;
    }

    function getGeminiUserAttachmentRefs(T, originBase = 'https://gemini.google.com', warnings = null) {
        const wrapper = T?.[2]?.[0]?.[4];
        const rawAttList =
            Array.isArray(wrapper?.[0]?.[3]) ? wrapper[0][3] :
            Array.isArray(wrapper?.[1]) ? wrapper[1] :
            Array.isArray(wrapper?.[0]) ? wrapper[0] : [];
        const out = [];
        for (const A of rawAttList) {
            if (!Array.isArray(A) || A.length < 3) continue;
            const typeCode = A[1];
            const filename = typeof A[2] === 'string' && A[2] ? A[2] : 'attachment';
            const mime = typeof A[11] === 'string' ? A[11] : '';
            if (typeCode === 1) {
                const rawA3 = typeof A[3] === 'string' && A[3] ? (A[3].startsWith('/') ? `${originBase}${A[3]}` : A[3]) : '';
                const rawDl = typeof A?.[7]?.[1] === 'string' && A[7][1]
                    ? (A[7][1].startsWith('/') ? `${originBase}${A[7][1]}` : A[7][1])
                    : '';
                if (rawA3 || rawDl) {
                    out.push({
                        filename,
                        mime: mime || 'image/png',
                        url: rawA3 ? normalizeLh3OriginalUrl(rawA3) : rawDl,
                        rawUrl: rawA3,
                        downloadUrl: rawDl,
                        typeCode,
                        origin: 'user_upload',
                        isImage: true
                    });
                }
                continue;
            }
            if (typeCode === 3 || typeCode === 16 || typeof A?.[7]?.[1] === 'string') {
                const rawUrl = typeof A?.[7]?.[1] === 'string' ? A[7][1] : '';
                if (!rawUrl) continue;
                const url = rawUrl.startsWith('/') ? `${originBase}${rawUrl}` : rawUrl;
                out.push({
                    filename,
                    mime: mime || 'application/octet-stream',
                    url,
                    origin: 'user_upload',
                    isImage: (mime || '').startsWith('image/')
                });
                continue;
            }
            if (typeof A[3] === 'string' && A[3].startsWith('https://')) {
                if (warnings) warnings.push(`发现未识别的 Gemini 附件类型 typeCode=${typeCode}，尝试直接下载: ${filename}`);
                out.push({ filename, mime: mime || 'application/octet-stream', url: A[3], origin: 'user_upload', isImage: false });
            }
        }
        return out;
    }

    function getGeminiCodeGeneratedFileRefs(cand) {
        const out = [];
        const seenTags = new Set();
        const visit = (node, depth) => {
            if (depth > 26 || !node) return;
            if (!Array.isArray(node)) {
                if (typeof node === 'object') for (const v of Object.values(node)) visit(v, depth + 1);
                return;
            }
            if (node.length >= 3 && typeof node[0] === 'string' && /^\[file-tag:\s*[^\]\n]+\]$/i.test(node[0]) && Array.isArray(node[2])) {
                const tag = node[0];
                if (!seenTags.has(tag)) {
                    seenTags.add(tag);
                    const meta = node[2];
                    const urls = Array.isArray(meta[7]) ? meta[7] : [];
                    const url = typeof urls[1] === 'string' && /^https?:\/\//i.test(urls[1]) ? urls[1] : '';
                    const filename = typeof meta[2] === 'string' && meta[2] ? meta[2] : 'code-generated-file';
                    const ext = (/\.([a-z0-9]+)$/i.exec(filename)?.[1] || '').toLowerCase();
                    const dotExt = ext ? `.${ext}` : '';
                    const mime = typeof meta[11] === 'string' && meta[11] ? meta[11] : (EXT_MIME_MAP[dotExt] || 'application/octet-stream');
                    if (url) out.push({ tag, filename, mime, url, origin: 'assistant_generated', isImage: (mime || '').startsWith('image/') });
                }
                return;
            }
            for (const child of node) visit(child, depth + 1);
        };
        if (Array.isArray(cand?.[12])) for (const item of cand[12]) visit(item, 0);
        return out;
    }

    function planGeminiAssetJobs(allTurnsOldestFirst, modeOrBool = true, originBase = 'https://gemini.google.com', warnings = null) {
        const rawJobs = [];
        (allTurnsOldestFirst || []).forEach((T, turnIdx) => {
            const responseId = T?.[0]?.[1];
            if (!responseId) return;
            const userRef = `user:${responseId}`;
            for (const att of getGeminiUserAttachmentRefs(T, originBase, warnings)) rawJobs.push({ ...att, turnIndex: turnIdx, messageRef: userRef });
            for (const cand of getGeminiCandidateList(T)) {
                const candRef = `cand:${responseId}:${cand[0]}`;
                for (const img of extractGeminiGeneratedImages(cand)) {
                    rawJobs.push({ ...img, turnIndex: turnIdx, origin: 'assistant_generated', messageRef: candRef });
                }
                for (const f of getGeminiCodeGeneratedFileRefs(cand)) {
                    rawJobs.push({ ...f, turnIndex: turnIdx, origin: 'assistant_generated', messageRef: candRef });
                }
            }
        });

        const byUrl = new Map();
        for (const job of rawJobs) {
            if (!job || typeof job.url !== 'string' || !/^https?:\/\//i.test(job.url)) continue;
            const prev = byUrl.get(job.url);
            if (prev) {
                for (const r of normalizeRefs(job.messageRef || job.messageRefs)) uniquePush(prev.messageRefs, r);
                if (prev.filename === 'attachment' && job.filename && job.filename !== 'attachment') prev.filename = job.filename;
                if ((!prev.mime || prev.mime === 'application/octet-stream') && job.mime) prev.mime = job.mime;
                if (job.isImage) prev.isImage = true;
                if (Number.isFinite(job.turnIndex) && job.turnIndex > (prev.turnIndex || 0)) prev.turnIndex = job.turnIndex;
            } else {
                byUrl.set(job.url, {
                    kind: 'url',
                    url: job.url,
                    rawUrl: job.rawUrl || job.url,
                    downloadUrl: job.downloadUrl || '',
                    typeCode: job.typeCode,
                    filename: job.filename || 'attachment',
                    mime: job.mime || '',
                    origin: job.origin || 'user_upload',
                    isImage: Boolean(job.isImage),
                    turnIndex: Number.isFinite(job.turnIndex) ? job.turnIndex : 0,
                    messageRefs: normalizeRefs(job.messageRef || job.messageRefs)
                });
            }
        }

        const allJobs = [];
        let seq = 0;
        for (const job of byUrl.values()) {
            seq += 1;
            job.assetId = `asset_${String(seq).padStart(4, '0')}`;
            job.isImage = isImageAssetJob(job);
            job.msgOrder = job.turnIndex || 0;
            allJobs.push(job);
        }
        attachGeminiCandidateUrls(allJobs, { originBase });

        if (modeOrBool === false) return { jobs: [], pendingAssets: {}, allJobs };

        const mode = typeof modeOrBool === 'string' && ['all', 'images', 'none'].includes(modeOrBool) ? modeOrBool : 'all';
        const jobs = [];
        const pendingAssets = {};
        for (const job of allJobs) {
            const runThis = mode === 'all' || (mode === 'images' && job.isImage);
            if (runThis) {
                jobs.push(job);
                pendingAssets[job.assetId] = buildPendingAssetRecord(job);
            } else {
                pendingAssets[job.assetId] = buildSkippedAssetRecord(job);
            }
        }
        return { jobs, pendingAssets, allJobs };
    }

    function buildGeminiCandidateUrls(job, env = {}) {
        const originBase = env.originBase || (typeof location !== 'undefined' ? location.origin : 'https://gemini.google.com');
        const pathname = env.pathname !== undefined
            ? env.pathname
            : (typeof location !== 'undefined' ? location.pathname : '');
        const loc = pathname ? parseGeminiLocation(pathname) : null;
        const accountPrefix = env.accountPrefix !== undefined ? env.accountPrefix : (loc ? loc.accountPrefix : '');
        const acctMatch = String(accountPrefix || '').match(/^\/u\/(\d+)$/i);
        const acctNum = acctMatch ? acctMatch[1] : '';

        const accountS0 = [];
        const directS0Google = [];
        const directS0Usercontent = [];
        const downloadAlt = [];
        const rawGoogle = [];
        const rawOther = [];
        const seen = new Set();
        const pushInto = (bucket, rawU) => {
            if (typeof rawU !== 'string' || !rawU) return;
            let full = rawU;
            if (full.startsWith('/')) full = `${originBase}${full}`;
            if (!/^https?:\/\//i.test(full) || seen.has(full)) return;
            seen.add(full);
            bucket.push(full);
        };
        const pureGgCookie = isGeminiGgCookiePathUrl(job.url) || isGeminiGgCookiePathUrl(job.rawUrl);
        const pushS0ByHost = (s0u) => {
            if (!s0u || !/=s0$/i.test(String(s0u).split('?')[0])) return;
            const hStrategy = candidateHostStrategy(s0u);
            if (pureGgCookie && hStrategy !== 'lh3-google-account' && hStrategy !== 'lh3-google-direct') return;
            const kind = candidateVariantKind(s0u);
            if (kind === 'account-s0') pushInto(accountS0, s0u);
            else if (hStrategy === 'lh3-google-direct') pushInto(directS0Google, s0u);
            else pushInto(directS0Usercontent, s0u);
        };

        for (const u of [job.url, job.rawUrl].filter(Boolean)) {
            const s0u = toLh3FullResUrl(u);
            pushS0ByHost(s0u);
            try {
                const rawParsed = new URL(u);
                if (isLh3HostName(rawParsed.hostname)) {
                    const cleanP = rawParsed.pathname.replace(/^\/u\/\d+(?=\/)/i, '');
                    const googleDirectS0 = toLh3FullResUrl(`https://lh3.google.com${cleanP}${rawParsed.search}`);
                    pushInto(directS0Google, googleDirectS0);
                    if (acctNum) {
                        pushInto(accountS0, `https://lh3.google.com/u/${acctNum}${googleDirectS0.slice('https://lh3.google.com'.length)}`);
                    }
                }
            } catch (_) {}
        }
        if (env.domUrl) pushS0ByHost(toLh3FullResUrl(env.domUrl));

        const accountS0Ordered = accountS0.filter((u) => candidateVariantKind(u) === 'account-s0');
        const directS0GoogleOrdered = directS0Google.filter((u) => candidateVariantKind(u) === 'direct-s0');
        const directS0UsercontentOrdered = directS0Usercontent.filter((u) => candidateVariantKind(u) === 'direct-s0');

        for (const u of [job.downloadUrl].filter(Boolean)) {
            pushInto(downloadAlt, u);
            if (acctNum) {
                try {
                    const parsed = new URL(u.startsWith('/') ? `${originBase}${u}` : u);
                    if (parsed.hostname.toLowerCase() === 'contribution.usercontent.google.com' && !parsed.searchParams.has('authuser')) {
                        parsed.searchParams.set('authuser', acctNum);
                        pushInto(downloadAlt, parsed.toString());
                    }
                } catch (_) {}
            }
        }

        for (const u of [env.domUrl, job.rawUrl, job.url]) {
            if (typeof u !== 'string' || !u) continue;
            try {
                const parsed = new URL(u.startsWith('/') ? `${originBase}${u}` : u);
                if (/=s0$/i.test(parsed.pathname)) continue;
                if (parsed.hostname.toLowerCase() === 'lh3.google.com') pushInto(rawGoogle, u);
                else if (!(pureGgCookie && parsed.hostname.toLowerCase() === 'lh3.googleusercontent.com')) pushInto(rawOther, u);
            } catch (_) {}
        }
        for (const u of [job.url, job.rawUrl].filter(Boolean)) {
            if (!isGeminiGgPrivateUrl(u)) continue;
            const googleBase = toLh3GoogleComUrl(u);
            if (googleBase) {
                try {
                    const gp = new URL(googleBase);
                    gp.pathname = gp.pathname.replace(LH3_FIFE_TAIL_RE, '');
                    pushInto(rawGoogle, gp.toString());
                } catch (_) {}
            }
        }
        return [
            ...accountS0Ordered,
            ...directS0GoogleOrdered,
            ...(pureGgCookie ? [] : directS0UsercontentOrdered),
            ...downloadAlt,
            ...rawGoogle,
            ...(pureGgCookie ? [] : rawOther)
        ];
    }

    function collectGeminiDomImageHints(doc) {
        const hints = [];
        if (!doc || typeof doc.querySelectorAll !== 'function') return hints;
        const root = doc.querySelector('main') || doc.querySelector('chat-window') || doc;
        for (const img of root.querySelectorAll('img[src^="https://lh3.google"]')) {
            const url = img.currentSrc || img.src || img.getAttribute('src') || '';
            if (!/^https:\/\/lh3\.google/i.test(url)) continue;
            const alt = String(img.getAttribute('alt') || '').trim();
            let ariaName = '';
            const holder = (typeof img.closest === 'function' && img.closest('button')) ||
                (img.parentElement && typeof img.parentElement.querySelector === 'function' ? img.parentElement.querySelector('button[aria-label]') : null) ||
                (img.parentElement && img.parentElement.parentElement && typeof img.parentElement.parentElement.querySelector === 'function' ? img.parentElement.parentElement.querySelector('button[aria-label]') : null);
            if (holder) ariaName = String(holder.getAttribute('aria-label') || '').trim();
            hints.push({ url, alt, ariaName });
        }
        return hints;
    }

    function geminiLh3BasePath(url) {
        try {
            const u = new URL(url);
            const p = u.pathname.replace(/^\/u\/\d+(?=\/)/i, '').replace(/=[^=]+$/, '');
            return `${u.hostname.toLowerCase()}${p}`;
        } catch (_) {
            return '';
        }
    }

    function matchGeminiDomImageUrl(job, hints) {
        if (!Array.isArray(hints) || !hints.length) return '';
        const jobPaths = [job.rawUrl, job.url, ...(job.candidateUrls || [])].map(geminiLh3BasePath).filter(Boolean);
        for (const h of hints) {
            const hp = geminiLh3BasePath(h.url);
            if (hp && jobPaths.some((jp) => jp === hp || jp.endsWith(hp.slice(hp.indexOf('.com') + 4)) || hp.endsWith(jp.slice(jp.indexOf('.com') + 4)))) return h.url;
        }
        const fname = String(job.filename || '').trim();
        if (fname && fname !== 'attachment') {
            for (const h of hints) {
                if (h.alt === fname || h.ariaName === fname || (h.ariaName && h.ariaName.includes(fname))) return h.url;
            }
        }
        return '';
    }

    function attachGeminiCandidateUrls(allJobs, env = {}) {
        for (const job of allJobs || []) {
            const mergedEnv = { ...env };
            if (!mergedEnv.domUrl && env.domHints) mergedEnv.domUrl = matchGeminiDomImageUrl(job, env.domHints);
            job.candidateUrls = buildGeminiCandidateUrls(job, mergedEnv);
        }
    }

    function isGeminiAssetHostUrl(u) {
        try {
            const h = new URL(u).hostname.toLowerCase();
            return h === 'google.com' || h.endsWith('.google.com') || h === 'googleusercontent.com' || h.endsWith('.googleusercontent.com');
        } catch (_) {
            return false;
        }
    }

    function isGenericGeminiTitle(text) {
        const t = String(text || '').replace(/\s+/g, ' ').trim().toLowerCase();
        return !t || t === 'gemini' || t === 'google gemini' || t === 'gemini chat';
    }

    // Pure title picker: current-conversation link -> non-sidebar title -> cleaned doc title -> first prompt 30 chars.
    function computeGeminiTitle({ linkTitles = [], nonNavTitles = [], docTitle = '', firstUserText = '' } = {}) {
        const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();
        for (const t of linkTitles) {
            const c = clean(t);
            if (!isGenericGeminiTitle(c)) return c;
        }
        for (const t of nonNavTitles) {
            const c = clean(t);
            if (!isGenericGeminiTitle(c)) return c;
        }
        const strippedDoc = clean(docTitle).replace(/\s*[-–|]\s*(?:Google\s+)?Gemini\s*$/i, '').trim();
        if (!isGenericGeminiTitle(strippedDoc)) return strippedDoc;
        const first = clean(firstUserText);
        if (first) return Array.from(first).slice(0, 30).join('');
        return 'Gemini Chat';
    }

    const FLOAT_BALL_SIZE = 34;

    function clampBallPosition(x, y, vw, vh, size = FLOAT_BALL_SIZE) {
        const width = Number.isFinite(vw) && vw > 0 ? vw : 1280;
        const height = Number.isFinite(vh) && vh > 0 ? vh : 800;
        const margin = 8;
        const maxX = Math.max(margin, width - size - margin);
        const maxY = Math.max(margin, height - size - margin);
        const nx = Number.isFinite(x) ? x : maxX;
        const ny = Number.isFinite(y) ? y : maxY;
        return { x: Math.min(maxX, Math.max(margin, Math.round(nx))), y: Math.min(maxY, Math.max(margin, Math.round(ny))) };
    }

    const DOCK_MODES = ['composer-right', 'composer-left', 'screen-right'];
    const EAR_WIDTH = 32;
    const EAR_HEIGHT = 32;

    function computeDockLayout(opts = {}) {
        const requested = DOCK_MODES.includes(opts.dockMode) ? opts.dockMode : 'composer-right';
        const vw = Number.isFinite(opts.vw) && opts.vw > 0 ? opts.vw : 1280;
        const vh = Number.isFinite(opts.vh) && opts.vh > 0 ? opts.vh : 800;
        const anchor = opts.anchor || null;
        const fr = anchor && anchor.formRect;
        let effective = requested;

        if (requested === 'composer-right') {
            if (!fr || (vw - fr.right) < 46) effective = 'screen-right';
        } else if (requested === 'composer-left') {
            if (!fr || fr.left < 46) effective = 'screen-right';
        }

        if (effective === 'screen-right') {
            const top = Math.max(8, Math.round(vh - 136 - EAR_HEIGHT));
            return {
                effectiveMode: effective,
                left: Math.round(vw) - EAR_WIDTH,
                top,
                width: EAR_WIDTH,
                height: EAR_HEIGHT,
                radiusSide: 'left',
                idleTransform: 'translateX(10px)',
                panelDir: 'left',
                panelVdir: 'above'
            };
        }

        const rawTop = fr.height <= 68
            ? Math.round(fr.top + (fr.height - EAR_HEIGHT) / 2)
            : Math.round(fr.bottom - 12 - EAR_HEIGHT);
        const top = Math.min(Math.max(8, rawTop), Math.max(8, Math.round(vh) - EAR_HEIGHT - 8));
        if (effective === 'composer-left') {
            return {
                effectiveMode: effective,
                left: Math.round(fr.left - EAR_WIDTH - 10),
                top,
                width: EAR_WIDTH,
                height: EAR_HEIGHT,
                radiusSide: 'circle',
                idleTransform: 'translateX(0)',
                panelDir: 'left',
                panelVdir: 'above'
            };
        }

        const left = Math.round(fr.right + 10);
        const panelDir = (left + 212 <= vw - 8) ? 'right' : 'left';
        return {
            effectiveMode: effective,
            left,
            top,
            width: EAR_WIDTH,
            height: EAR_HEIGHT,
            radiusSide: 'circle',
            idleTransform: 'translateX(0)',
            panelDir,
            panelVdir: 'above'
        };
    }

    function findVisibleComposerAnchor(doc, platform = 'gemini') {
        if (!doc || !doc.querySelectorAll) return null;
        const view = doc.defaultView || (typeof window !== 'undefined' ? window : null);
        const vw = (view && view.innerWidth) || 1280;
        const isShown = (el, minW = 0, minH = 0) => {
            if (!el || typeof el.getBoundingClientRect !== 'function') return false;
            if (typeof el.getClientRects === 'function' && el.getClientRects().length === 0) return false;
            if (view && typeof view.getComputedStyle === 'function') {
                const st = view.getComputedStyle(el);
                if (st && (st.display === 'none' || st.visibility === 'hidden')) return false;
            }
            const r = el.getBoundingClientRect();
            return r.width >= minW && r.height >= minH;
        };
        const rectOf = (el) => {
            const r = el.getBoundingClientRect();
            return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
        };
        const firstShown = (root, sel, minW = 0, minH = 0) => {
            if (!root || !root.querySelectorAll) return null;
            for (const el of root.querySelectorAll(sel)) if (isShown(el, minW, minH)) return el;
            return null;
        };
        const pickAnchorButton = (el, selectors) => {
            for (const sel of selectors) {
                const b = firstShown(el, sel, 1, 1);
                if (b) return b;
            }
            if (el.parentElement) {
                for (const sel of selectors) {
                    const b = firstShown(el.parentElement, sel, 1, 1);
                    if (b) return b;
                }
            }
            return null;
        };

        if (platform === 'chatgpt') {
            const mains = Array.from(doc.querySelectorAll('main')).filter((m) => isShown(m, 200, 100));
            for (const main of mains) {
                let form = null;
                for (const f of main.querySelectorAll('form')) {
                    if (!isShown(f, 200, 32)) continue;
                    if (f.matches?.('#prompt-textarea, [contenteditable="true"]') || firstShown(f, '#prompt-textarea, [data-testid="send-button"], [data-testid="stop-button"], [contenteditable="true"]', 1, 1)) {
                        form = f;
                        break;
                    }
                }
                if (!form) continue;
                const btn = pickAnchorButton(form, ['[data-testid="send-button"]', '[data-testid="stop-button"]', 'button[type="submit"]']);
                const fr = rectOf(form);
                const bRect = btn ? btn.getBoundingClientRect() : null;
                const mr = main.getBoundingClientRect();
                return {
                    el: form,
                    containerEl: main,
                    formRect: fr,
                    anchorY: bRect ? (bRect.top + bRect.height / 2) : (fr.bottom - 24),
                    rightLimit: Math.min(mr.right - 4, vw - 8),
                    leftLimit: mr.left
                };
            }
            return null;
        }

        const selectors = [
            '[data-chat-composer-dock] form',
            'bard-sidenav-content form',
            'input-container, .input-area-container'
        ];
        for (const sel of selectors) {
            const el = firstShown(doc, sel, 200, 32);
            if (!el) continue;
            const btn = pickAnchorButton(el, ['[data-test-id="send-button"]', 'button[type="submit"]', '[data-test-id="bard-mode-menu-button"]']);
            const fr = rectOf(el);
            const bRect = btn ? btn.getBoundingClientRect() : null;
            const col = el.closest('[data-testid="chat-split-transcript-column"], bard-sidenav-content, main');
            const cr = col && isShown(col, 1, 1) ? col.getBoundingClientRect() : null;
            return {
                el,
                containerEl: col || el,
                formRect: fr,
                anchorY: bRect ? (bRect.top + bRect.height / 2) : (fr.bottom - 24),
                rightLimit: cr ? Math.min(cr.right - 4, vw - 8) : (vw - 8),
                leftLimit: cr ? cr.left : 0
            };
        }
        return null;
    }

    function makeAbortError(message = '采集已取消') {
        const err = new Error(message);
        err.name = 'AbortError';
        return err;
    }

    function isAbortError(err) {
        return Boolean(err && (err.name === 'AbortError' || err.code === 'ABORT_ERR'));
    }

    function sleepAbortable(ms, signal) {
        return new Promise((resolve, reject) => {
            if (signal && signal.aborted) { reject(makeAbortError()); return; }
            const onAbort = () => { clearTimeout(timer); cleanup(); reject(makeAbortError()); };
            const cleanup = () => { if (signal && signal.removeEventListener) signal.removeEventListener('abort', onAbort); };
            const timer = setTimeout(() => { cleanup(); resolve(); }, ms);
            if (signal && signal.addEventListener) signal.addEventListener('abort', onAbort, { once: true });
        });
    }

    // Runs runOnce(attemptSignal) with per-attempt timeout and retry. User signal abort never retries.
    async function runWithTimeoutRetry(runOnce, opts = {}) {
        const timeoutMs = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : GEMINI_PAGE_TIMEOUT_MS;
        const retryDelayMs = Number.isFinite(opts.retryDelayMs) ? opts.retryDelayMs : 1000;
        const maxRetries = Number.isFinite(opts.maxRetries) ? opts.maxRetries : 1;
        const outerSignal = opts.signal || null;
        const maxAttempts = Math.max(1, maxRetries + 1);
        let lastErr = null;

        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
            if (outerSignal && outerSignal.aborted) throw makeAbortError();
            const attemptCtrl = new AbortController();
            let timedOut = false;
            const onOuterAbort = () => { try { attemptCtrl.abort(); } catch (_) {} };
            if (outerSignal) outerSignal.addEventListener('abort', onOuterAbort, { once: true });

            let timer = null;
            const timeoutPromise = new Promise((_, reject) => {
                timer = setTimeout(() => {
                    timedOut = true;
                    try { attemptCtrl.abort(); } catch (_) {}
                    const e = new Error(`请求超时（${Math.round(timeoutMs / 1000)} 秒无响应）`);
                    e.name = 'TimeoutError';
                    reject(e);
                }, timeoutMs);
            });

            try {
                return await Promise.race([Promise.resolve().then(() => runOnce(attemptCtrl.signal)), timeoutPromise]);
            } catch (err) {
                lastErr = err;
                if (outerSignal && outerSignal.aborted) throw makeAbortError();
                if (attempt >= maxAttempts) {
                    if (isAbortError(err) && timedOut) throw new Error(`请求超时（${Math.round(timeoutMs / 1000)} 秒无响应）`);
                    throw err;
                }
                await sleepAbortable(retryDelayMs, outerSignal);
            } finally {
                if (timer) clearTimeout(timer);
                if (outerSignal) outerSignal.removeEventListener('abort', onOuterAbort);
            }
        }
        throw lastErr;
    }

    function buildCleanDebugDomSnapshot(doc, platform, urlStr) {
        const docRef = doc || (typeof document !== 'undefined' ? document : null);
        if (!docRef) return '';
        const plat = platform || 'other';
        const rootEl = plat === 'chatgpt'
            ? (docRef.querySelector('main') || docRef.body)
            : (docRef.querySelector('bard-sidenav-content') || docRef.querySelector('main') || docRef.body);
        if (!rootEl) return '';
        const clone = rootEl.cloneNode(true);

        clone.querySelectorAll('style, script, noscript, svg, link, meta, iframe, canvas, bard-sidenav, side-navigation-v2, nav, #chat-archive-controls, [data-gv-timeline], [data-marker-index]').forEach((el) => el.remove());

        const walker = docRef.createTreeWalker(clone, 128);
        const comments = [];
        while (walker.nextNode()) comments.push(walker.currentNode);
        for (const c of comments) if (c.parentNode) c.parentNode.removeChild(c);

        for (const el of Array.from(clone.querySelectorAll('[data-math]'))) {
            el.textContent = '$' + (el.getAttribute('data-math') || '') + '$';
        }
        for (const el of Array.from(clone.querySelectorAll('.katex'))) {
            if (el.hasAttribute('data-math')) continue;
            let tex = '';
            for (const a of Array.from(el.querySelectorAll('annotation'))) {
                if ((a.getAttribute('encoding') || '').toLowerCase().includes('x-tex')) { tex = String(a.textContent || '').trim(); break; }
            }
            if (tex) el.textContent = '$' + tex + '$';
        }

        const KEEP = new Set(['id', 'role', 'href', 'type', 'name', 'aria-label', 'aria-expanded', 'aria-pressed', 'aria-selected', 'aria-haspopup', 'data-test-id', 'data-testid', 'data-turn-status', 'data-math', 'data-message-author-role', 'data-message-id']);
        const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
        for (const el of [clone, ...Array.from(clone.querySelectorAll('*'))]) {
            if (!el || el.nodeType !== 1) continue;
            const tag = String(el.tagName || '').toLowerCase();
            for (const attr of Array.from(el.attributes || [])) {
                if (!KEEP.has(attr.name) && !(tag === 'img' && attr.name === 'src')) el.removeAttribute(attr.name);
            }
            if (tag === 'img' && el.hasAttribute('src')) {
                const src = el.getAttribute('src') || '';
                if (/^(data|blob):/i.test(src)) el.setAttribute('src', 'data:stripped');
            }
            for (const attr of Array.from(el.attributes || [])) {
                const cleaned = attr.value.replace(EMAIL_RE, '[redacted-email]');
                if (cleaned !== attr.value) el.setAttribute(attr.name, cleaned);
            }
        }

        const escText = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
        const escAttr = (s) => escText(s).replace(/"/g, '&quot;');
        const VOID = new Set(['area', 'base', 'br', 'col', 'hr', 'img', 'input', 'source', 'wbr']);
        const ser = (node) => {
            if (node.nodeType === 3) return escText(node.nodeValue);
            if (node.nodeType !== 1) return '';
            const tag = String(node.tagName || '').toLowerCase();
            let attrs = '';
            for (const a of Array.from(node.attributes || [])) attrs += ' ' + a.name + '="' + escAttr(a.value) + '"';
            if (VOID.has(tag)) return '<' + tag + attrs + '>';
            let body = '';
            for (const ch of Array.from(node.childNodes || [])) body += ser(ch);
            return '<' + tag + attrs + '>' + body + '</' + tag + '>';
        };
        const compact = ser(clone).replace(/[ \t]{2,}/g, ' ').replace(/\n{3,}/g, '\n\n');
        return `<!-- clean-dom platform=${plat} exported=${new Date().toISOString()} -->\n` + compact;
    }

    function resolveHostTheme({ colorSchemes = [], classNames = '', bgColors = [], prefersColorScheme = '' } = {}) {
        for (const cs of colorSchemes) {
            const tokens = String(cs || '').trim().toLowerCase().split(/\s+/);
            if (tokens.includes('dark')) return 'dark';
            if (tokens.includes('light')) return 'light';
        }
        const cls = String(classNames || '').toLowerCase();
        if (/(?:^|\s)(?:dark|dark-theme|theme-dark|night|night-mode)(?:\s|$)/.test(cls)) return 'dark';
        for (const bg of bgColors) {
            const s = String(bg || '').trim().toLowerCase();
            if (!s || s === 'transparent') continue;
            const m = s.match(/rgba?\(\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)(?:\s*,\s*([\d.]+))?\s*\)/);
            if (m) {
                if (m[4] !== undefined && Number(m[4]) === 0) continue;
                const lum = 0.299 * Number(m[1]) + 0.587 * Number(m[2]) + 0.114 * Number(m[3]);
                return lum < 128 ? 'dark' : 'light';
            }
            const hex = s.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
            if (hex) {
                const h = hex[1];
                const r = parseInt(h.length === 3 ? h[0] + h[0] : h.slice(0, 2), 16);
                const g = parseInt(h.length === 3 ? h[1] + h[1] : h.slice(2, 4), 16);
                const b = parseInt(h.length === 3 ? h[2] + h[2] : h.slice(4, 6), 16);
                const lum = 0.299 * r + 0.587 * g + 0.114 * b;
                return lum < 128 ? 'dark' : 'light';
            }
        }
        const pcs = String(prefersColorScheme || '').trim().toLowerCase();
        if (pcs === 'dark') return 'dark';
        return 'light';
    }

    // ---------------------------------------------------------------------
    // Browser-only runtime (guarded so Node tests can require this file)
    // ---------------------------------------------------------------------

    function startUserscript() {
        const pw = (typeof unsafeWindow !== 'undefined' && unsafeWindow) ? unsafeWindow : window;
        const pageFetch = (pw && pw.fetch ? pw.fetch : window.fetch).bind(pw);
        const pageWindowOpen = pw.open ? pw.open.bind(pw) : window.open.bind(window);

        let trustedPolicy = null;
        if (window.trustedTypes && typeof window.trustedTypes.createPolicy === 'function') {
            try {
                trustedPolicy = window.trustedTypes.createPolicy('chat-archive-policy', { createHTML: (s) => s });
            } catch (_) {}
        }

        function safeSetInnerHTML(el, html) {
            if (!el) return;
            try {
                el.innerHTML = trustedPolicy ? trustedPolicy.createHTML(html) : html;
            } catch (_) {
                try {
                    const doc = new DOMParser().parseFromString(html, 'text/html');
                    el.replaceChildren(...Array.from(doc.body.childNodes));
                } catch (__) {
                    el.textContent = html;
                }
            }
        }

        function addStyles(css) {
            if (typeof GM_addStyle === 'function') {
                GM_addStyle(css);
            } else {
                const style = document.createElement('style');
                style.textContent = css;
                (document.head || document.documentElement).appendChild(style);
            }
        }

        function gmGetPref(key, fallback) {
            try { if (typeof GM_getValue === 'function') { const v = GM_getValue(key, undefined); if (v !== undefined && v !== null && v !== '') return v; } } catch (_) {}
            try { return localStorage.getItem(key) || fallback; } catch (_) { return fallback; }
        }
        function gmSetPref(key, value) {
            try { if (typeof GM_setValue === 'function') GM_setValue(key, value); } catch (_) {}
            try { localStorage.setItem(key, value); } catch (_) {}
        }

        const GM_MODE_KEY = 'chatArchive.preferredGmMode.v1';
        const GM_TEXT_BIN_KEY = 'chatArchive.preferGmTextBinary.v1';
        const gmChannelMem = { mode: '', text: false };
        const VALID_GM_MODES = ['partition-google', 'partition-origin', 'default'];
        function readInitialGmMode() {
            try {
                if (typeof GM_getValue === 'function') {
                    const v = GM_getValue(GM_MODE_KEY, '');
                    return VALID_GM_MODES.includes(v) ? v : '';
                }
            } catch (_) {}
            return VALID_GM_MODES.includes(gmChannelMem.mode) ? gmChannelMem.mode : '';
        }
        function readInitialGmTextBinary() {
            try { if (typeof GM_getValue === 'function') return Boolean(GM_getValue(GM_TEXT_BIN_KEY, false)); } catch (_) {}
            return Boolean(gmChannelMem.text);
        }
        function writePreferredGmMode(value) {
            const clean = VALID_GM_MODES.includes(value) ? value : '';
            gmChannelMem.mode = clean;
            State.preferredGmMode = clean;
            try { if (typeof GM_setValue === 'function') GM_setValue(GM_MODE_KEY, clean); } catch (_) {}
        }
        function writePreferGmTextBinary(value) {
            const clean = Boolean(value);
            gmChannelMem.text = clean;
            State.preferGmTextBinary = clean;
            try { if (typeof GM_setValue === 'function') GM_setValue(GM_TEXT_BIN_KEY, clean); } catch (_) {}
        }

        const savedDockMode = gmGetPref(LS_KEYS.dockMode, 'composer-right');
        const savedOtherFiles = gmGetPref(LS_KEYS.includeOtherFiles, false);
        const State = {
            platform: location.hostname.includes('gemini.google.com') ? 'gemini' : 'chatgpt',
            chatgptAccessToken: null,
            isPanelPinned: false,
            panelInjected: false,
            includeAssets: savedOtherFiles === true || savedOtherFiles === 'true',
            includeOtherFiles: savedOtherFiles === true || savedOtherFiles === 'true',
            dockMode: DOCK_MODES.includes(savedDockMode) ? savedDockMode : 'composer-right',
            viewerUrl: gmGetPref(LS_KEYS.viewerUrl, DEFAULT_VIEWER_URL),
            workspaceType: localStorage.getItem(LS_KEYS.workspaceType) || 'personal',
            workspaceId: localStorage.getItem(LS_KEYS.workspaceId) || '',
            preferredGmMode: readInitialGmMode(),
            preferGmTextBinary: readInitialGmTextBinary(),
            lastKnownUrl: location.href
        };
        if (State.workspaceType === 'team' && !String(State.workspaceId || '').trim()) {
            State.workspaceType = 'personal';
            try { localStorage.setItem(LS_KEYS.workspaceType, 'personal'); } catch (_) {}
        }

        function detectHostTheme() {
            try {
                const rootEl = document.documentElement;
                const bodyEl = document.body;
                const cs = [];
                const bgs = [];
                if (rootEl && typeof getComputedStyle === 'function') {
                    const st = getComputedStyle(rootEl);
                    cs.push(st.colorScheme || '');
                    bgs.push(st.backgroundColor || '');
                }
                if (bodyEl && typeof getComputedStyle === 'function') {
                    const st = getComputedStyle(bodyEl);
                    cs.push(st.colorScheme || '');
                    bgs.unshift(st.backgroundColor || '');
                }
                const classNames = `${rootEl ? rootEl.className : ''} ${bodyEl ? bodyEl.className : ''}`;
                let prefersColorScheme = '';
                try { prefersColorScheme = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'; } catch (_) {}
                return resolveHostTheme({ colorSchemes: cs, classNames, bgColors: bgs, prefersColorScheme });
            } catch (_) { return 'light'; }
        }

        function applyHostAppearance() {
            if (!activeHost) return;
            activeHost.classList.toggle('ca-dark', detectHostTheme() === 'dark');
            activeHost.classList.toggle('ca-gemini', State.platform === 'gemini');
        }

        function installFetchHook(targetWindow) {
            if (!targetWindow || targetWindow.__chatArchiveFetchHooked) return;
            const rawFetch = targetWindow.fetch;
            if (typeof rawFetch !== 'function') return;
            try {
                const wrapped = function (resource, options) {
                    try {
                        const headers = options && options.headers;
                        let authHeader = null;
                        if (headers) {
                            if (typeof headers === 'string') authHeader = headers;
                            else if (typeof Headers !== 'undefined' && headers instanceof Headers) authHeader = headers.get('Authorization');
                            else authHeader = headers.Authorization || headers.authorization;
                        }
                        if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
                            const token = authHeader.slice(7).trim();
                            if (token && token.toLowerCase() !== 'dummy') State.chatgptAccessToken = token;
                        }
                    } catch (_) {}
                    return rawFetch.apply(this, arguments);
                };
                targetWindow.fetch = wrapped;
                targetWindow.__chatArchiveFetchHooked = true;
            } catch (_) {}
        }

        const Utils = {
            sanitizeFilename(name) {
                if (!name) return 'unnamed';
                return String(name)
                    .replace(/[<>:"/\\|?*\x00-\x1F]/g, '')
                    .replace(/\s+/g, ' ')
                    .trim()
                    .replace(/^[. ]+|[. ]+$/g, '')
                    .substring(0, 80) || 'unnamed';
            },
            blobToBase64(blob) {
                return blob.arrayBuffer().then((buf) => bytesToBase64(new Uint8Array(buf)));
            },
            downloadBlob(blob, filename) {
                const url = URL.createObjectURL(blob);
                const a = document.createElement('a');
                a.href = url;
                a.download = filename;
                document.body.appendChild(a);
                a.click();
                setTimeout(() => {
                    a.remove();
                    URL.revokeObjectURL(url);
                }, 1000);
            },
            downloadJSON(jsonString, filename) {
                Utils.downloadBlob(new Blob([jsonString], { type: 'application/json;charset=utf-8' }), filename);
            }
        };

        function gmRequestOnce(url, details, timeoutMs = ASSET_TIMEOUT_MS, signal = null) {
            return new Promise((resolve, reject) => {
                if (signal && signal.aborted) { reject(makeAbortError()); return; }
                let settled = false;
                let timer = null;
                let reqHandle = null;
                const cleanup = () => {
                    if (timer) clearTimeout(timer);
                    if (signal && signal.removeEventListener) signal.removeEventListener('abort', onAbort);
                };
                const finish = (fn, val) => { if (settled) return; settled = true; cleanup(); fn(val); };
                const onAbort = () => {
                    try { if (reqHandle && typeof reqHandle.abort === 'function') reqHandle.abort(); } catch (_) {}
                    finish(reject, makeAbortError());
                };
                if (signal) signal.addEventListener('abort', onAbort, { once: true });
                timer = setTimeout(() => {
                    try { if (reqHandle && typeof reqHandle.abort === 'function') reqHandle.abort(); } catch (_) {}
                    finish(reject, new Error(`下载超时（${Math.round(timeoutMs / 1000)} 秒）`));
                }, timeoutMs + 500);

                const opts = {
                    method: 'GET',
                    url,
                    headers: details.headers || {},
                    anonymous: details.anonymous !== undefined ? details.anonymous : false,
                    timeout: timeoutMs,
                    onload: (r) => {
                        extractGmResponseBytes(r && r.response, r && r.responseText).then((u8) => {
                            const copy = new Uint8Array(u8.byteLength);
                            copy.set(u8);
                            const headerMatch = String(r && r.responseHeaders || '').match(/content-type\s*:\s*([^\r\n]+)/i);
                            const mimeType = headerMatch ? headerMatch[1].trim() : ((r && r.response && r.response.type) || '');
                            finish(resolve, { status: r ? r.status : 0, bytes: copy, buffer: copy.buffer, mimeType, raw: r ? r.response : null });
                        }, (err) => finish(reject, err));
                    },
                    onerror: (e) => finish(reject, new Error(e?.statusText || 'Network error')),
                    ontimeout: () => finish(reject, new Error(`下载超时（${Math.round(timeoutMs / 1000)} 秒）`)),
                    onabort: () => finish(reject, makeAbortError())
                };
                if (details.responseType !== null) opts.responseType = details.responseType || 'arraybuffer';
                if (details.cookiePartition) opts.cookiePartition = details.cookiePartition;
                if (details.overrideMimeType) opts.overrideMimeType = details.overrideMimeType;
                try {
                    reqHandle = GM_xmlhttpRequest(opts);
                } catch (err) {
                    finish(reject, err);
                }
            });
        }

        function gmRequestWithTextFallback(url, baseDetails, timeoutMs, signal, ctx = null, onFirstStep200 = null) {
            const TEXT_OVERRIDE = 'text/plain; charset=x-user-defined';
            if (State.preferGmTextBinary || (ctx && ctx.preferGmTextBinary)) {
                return gmRequestOnce(url, { ...baseDetails, responseType: null, overrideMimeType: TEXT_OVERRIDE }, timeoutMs, signal);
            }
            return gmRequestOnce(url, { ...baseDetails, responseType: 'arraybuffer' }, timeoutMs, signal).then(async (first) => {
                const rawIsEmptyObj = first.raw && typeof first.raw === 'object' && Object.prototype.toString.call(first.raw) !== '[object ArrayBuffer]' &&
                    !ArrayBuffer.isView(first.raw) && !(typeof first.raw.arrayBuffer === 'function') && Object.keys(first.raw).length === 0;
                if (first.status === 200 && (first.bytes.byteLength === 0 || rawIsEmptyObj)) {
                    if (typeof onFirstStep200 === 'function') { try { onFirstStep200(); } catch (_) {} }
                    try {
                        const fallback = await gmRequestOnce(url, {
                            ...baseDetails,
                            responseType: null,
                            overrideMimeType: TEXT_OVERRIDE
                        }, timeoutMs, signal);
                        if (fallback.bytes.byteLength > 0) {
                            writePreferGmTextBinary(true);
                            if (ctx) ctx.preferGmTextBinary = true;
                            return fallback;
                        }
                    } catch (err) {
                        if (signal && signal.aborted) throw err;
                    }
                }
                return first;
            });
        }

        const GM_HEDGE_DELAY_MS = 1800;

        function fetchViaGM(url, headers = {}, timeoutMs = ASSET_TIMEOUT_MS, signal = null, ctx = null) {
            if (signal && signal.aborted) return Promise.reject(makeAbortError());
            if (typeof GM_xmlhttpRequest === 'undefined') {
                return pageFetch(url, { headers: { Referer: `${location.origin}/`, ...headers }, credentials: 'include', signal })
                    .then((r) => (r.ok ? r.arrayBuffer().then((buf) => ({ buffer: buf, mimeType: r.headers.get('content-type') || '', gmMode: 'default' })) : Promise.reject(new Error(`HTTP ${r.status}`))));
            }

            const referer = headers.Referer || `${location.origin}/`;
            const acceptHeader = 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8';
            const baseHeaders = { Accept: acceptHeader, ...headers, Referer: referer };
            if (ctx && !ctx.preferredGmMode && State.preferredGmMode) ctx.preferredGmMode = State.preferredGmMode;

            const byMode = {
                'default': { key: 'default', cookiePartition: null, headers: baseHeaders },
                'partition-google': { key: 'partition-google', cookiePartition: { topLevelSite: 'https://google.com' }, headers: baseHeaders },
                'partition-origin': { key: 'partition-origin', cookiePartition: { topLevelSite: location.origin }, headers: baseHeaders }
            };
            const baseOrder = ['partition-google', 'partition-origin', 'default'];
            const prefRaw = ctx ? (ctx.preferredGmMode || (ctx.winningStrategy && ctx.winningStrategy.gmMode) || State.preferredGmMode) : State.preferredGmMode;
            const pref = typeof prefRaw === 'string' && byMode[prefRaw] ? prefRaw : '';
            const orderedKeys = pref ? [pref, ...baseOrder.filter((k) => k !== pref)] : baseOrder.slice();

            let urlHost = '';
            try { urlHost = new URL(url).hostname.toLowerCase(); } catch (_) {}

            const rememberMode = (modeKey) => {
                if (modeKey) {
                    writePreferredGmMode(modeKey);
                    if (ctx) ctx.preferredGmMode = modeKey;
                }
            };

            const runOneMode = async (attempt, sig, onFirstStep200 = null) => {
                const details = { headers: attempt.headers, anonymous: false };
                if (attempt.cookiePartition) details.cookiePartition = attempt.cookiePartition;
                const res = await gmRequestWithTextFallback(url, details, timeoutMs, sig, ctx, onFirstStep200);
                if (res.status >= 200 && res.status < 300) {
                    if (res.bytes.byteLength === 0) throw new Error('返回空字节');
                    if (looksLikeLoginOrErrorPayload(res.bytes, res.mimeType, null)) throw new Error('返回 HTML 登录页而非资源数据');
                    return { buffer: res.buffer, mimeType: res.mimeType, gmMode: attempt.key };
                }
                throw new Error(`HTTP ${res.status}`);
            };

            const runSequentialAuthModes = async (attempts) => {
                let lastError = new Error('下载失败');
                for (const attempt of attempts) {
                    if (signal && signal.aborted) throw makeAbortError();
                    try {
                        return await runOneMode(attempt, signal);
                    } catch (err) {
                        if (signal && signal.aborted) throw makeAbortError();
                        if (isAbortError(err)) throw err;
                        lastError = err;
                        const msg = formatErrorMessage(err);
                        const authRetry = /返回空字节|返回 HTML 登录页|HTTP 401|HTTP 403/.test(msg);
                        if (!authRetry) break;
                    }
                }
                throw lastError;
            };

            const runHedgedRace = (modeAttempts) => new Promise((resolve, reject) => {
                if (!modeAttempts.length) { reject(new Error('无可用分区模式')); return; }
                const localCtrl = new AbortController();
                let settled = false;
                let hedgeTimer = null;
                let nextIdx = 0;
                let inFlight = 0;
                let lastError = new Error('下载失败');

                const onOuterAbort = () => {
                    if (settled) return;
                    settled = true;
                    if (hedgeTimer) { clearTimeout(hedgeTimer); hedgeTimer = null; }
                    try { localCtrl.abort(); } catch (_) {}
                    reject(makeAbortError());
                };
                if (signal) {
                    if (signal.aborted) { onOuterAbort(); return; }
                    signal.addEventListener('abort', onOuterAbort, { once: true });
                }
                const cleanupOuter = () => {
                    if (signal && signal.removeEventListener) signal.removeEventListener('abort', onOuterAbort);
                };
                const scheduleHedge = () => {
                    if (hedgeTimer) clearTimeout(hedgeTimer);
                    hedgeTimer = null;
                    if (settled || nextIdx >= modeAttempts.length) return;
                    hedgeTimer = setTimeout(() => {
                        hedgeTimer = null;
                        launchNext();
                    }, GM_HEDGE_DELAY_MS);
                };
                const launchNext = () => {
                    if (settled || nextIdx >= modeAttempts.length) return;
                    const attempt = modeAttempts[nextIdx++];
                    inFlight += 1;
                    scheduleHedge();
                    runOneMode(attempt, localCtrl.signal, () => { if (!settled) scheduleHedge(); }).then((res) => {
                        inFlight -= 1;
                        if (settled) return;
                        settled = true;
                        if (hedgeTimer) { clearTimeout(hedgeTimer); hedgeTimer = null; }
                        cleanupOuter();
                        try { localCtrl.abort(); } catch (_) {}
                        resolve(res);
                    }, (err) => {
                        inFlight -= 1;
                        if (settled) return;
                        if (signal && signal.aborted) { onOuterAbort(); return; }
                        if (!isAbortError(err)) lastError = err;
                        if (!isAbortError(err) && nextIdx < modeAttempts.length) {
                            launchNext();
                        } else if (nextIdx >= modeAttempts.length && inFlight === 0) {
                            settled = true;
                            if (hedgeTimer) { clearTimeout(hedgeTimer); hedgeTimer = null; }
                            cleanupOuter();
                            reject(lastError);
                        }
                    });
                };
                launchNext();
            });

            if (urlHost === 'lh3.google.com') {
                return (async () => {
                    if (pref) {
                        try {
                            const res = await runOneMode(byMode[pref], signal);
                            rememberMode(pref);
                            return res;
                        } catch (err) {
                            if (signal && signal.aborted) throw makeAbortError();
                            try {
                                await sleepAbortable(400, signal);
                            } catch (sleepErr) {
                                throw (signal && signal.aborted) ? makeAbortError() : sleepErr;
                            }
                            try {
                                const res = await runOneMode(byMode[pref], signal);
                                rememberMode(pref);
                                return res;
                            } catch (retryErr) {
                                if (signal && signal.aborted) throw makeAbortError();
                            }
                            writePreferredGmMode('');
                            if (ctx && ctx.preferredGmMode === pref) ctx.preferredGmMode = '';
                            const res = await runHedgedRace(orderedKeys.map((k) => byMode[k]));
                            rememberMode(res.gmMode);
                            return res;
                        }
                    }
                    const res = await runHedgedRace(orderedKeys.map((k) => byMode[k]));
                    rememberMode(res.gmMode);
                    return res;
                })();
            }

            if (urlHost === 'lh3.googleusercontent.com') {
                const firstAttempt = byMode[pref || orderedKeys[0]] || byMode[baseOrder[0]];
                return runOneMode(firstAttempt, signal).then((res) => { rememberMode(res.gmMode); return res; });
            }

            const attempts = isGoogleCookieHost(url)
                ? orderedKeys.map((k) => byMode[k])
                : [{ key: 'default', cookiePartition: null, headers: baseHeaders }];
            return runSequentialAuthModes(attempts).then((res) => { if (isGoogleCookieHost(url)) rememberMode(res.gmMode); return res; });
        }

        async function processImageElement(imgElement, accessToken = null) {
            if (!imgElement) return null;
            const url = imgElement.src;
            if (!url) return null;
            try {
                if (url.startsWith('data:')) {
                    const [head, b64] = url.split(',');
                    const m = head.match(/^data:([^;]+);base64$/i);
                    if (!m || !b64) return null;
                    const bytes = base64ToBytes(b64);
                    return { type: 'image', format: m[1], size: bytes.byteLength, data: b64, original_src: url };
                }
                let blob;
                if (url.startsWith('blob:')) {
                    blob = await fetch(url).then((r) => (r.ok ? r.blob() : Promise.reject(new Error(`HTTP ${r.status}`))));
                } else {
                    const headers = {};
                    if ((url.includes('backend-api') || url.includes('/backend-api/files/')) && accessToken) {
                        headers['Authorization'] = `Bearer ${accessToken}`;
                    }
                    const gmRes = await fetchViaGM(url, headers, 45000);
                    const gmBytes = toUint8Bytes(gmRes.buffer) || new Uint8Array(0);
                    const gmMime = resolveMimeType(gmRes.mimeType, gmBytes, url);
                    return { type: 'image', format: gmMime, size: gmBytes.byteLength, data: bytesToBase64(gmBytes), original_src: url };
                }
                const base64Data = await Utils.blobToBase64(blob);
                const bytes = base64ToBytes(base64Data);
                const mimeType = resolveMimeType(blob.type, bytes, url);
                return { type: 'image', format: mimeType, size: bytes.byteLength, data: base64Data, original_src: url };
            } catch (e) {
                return null;
            }
        }

        const ChatGPTAuth = {
            ensureAccessToken: async () => {
                if (State.chatgptAccessToken) return State.chatgptAccessToken;
                for (const endpoint of ['/api/auth/session?unstable_client=true', '/api/auth/session']) {
                    try {
                        const resp = await pageFetch(endpoint, { credentials: 'include' });
                        if (!resp.ok) continue;
                        const session = await resp.json();
                        if (session && session.accessToken) {
                            State.chatgptAccessToken = session.accessToken;
                            return session.accessToken;
                        }
                    } catch (_) {}
                }
                throw new Error('未获取到 ChatGPT Bearer Token，请刷新页面并确认已登录后重试');
            },
            getOaiDeviceId: () => {
                const m = document.cookie.match(/oai-did=([^;]+)/);
                return m ? m[1] : null;
            },
            getCurrentConversationId: () => {
                const m = location.pathname.match(/\/c\/([a-zA-Z0-9-]+)/);
                return m ? m[1] : null;
            },
            buildHeaders: (token) => {
                const headers = { 'Authorization': `Bearer ${token}` };
                const deviceId = ChatGPTAuth.getOaiDeviceId();
                if (deviceId) headers['oai-device-id'] = deviceId;
                if (State.workspaceType === 'team' && State.workspaceId) {
                    headers['ChatGPT-Account-Id'] = State.workspaceId;
                }
                return headers;
            }
        };

        function isSameOriginChatGPTDownload(url) {
            try {
                const u = new URL(url, location.origin);
                const h = u.hostname.toLowerCase();
                return u.origin === location.origin || h === 'chatgpt.com' || h.endsWith('.chatgpt.com') || h === 'openai.com' || h.endsWith('.openai.com');
            } catch (_) {
                return false;
            }
        }

        async function downloadUrlToBuffer(url, authHeaders = null, timeoutMs = ASSET_TIMEOUT_MS, signal = null) {
            if (signal && signal.aborted) throw makeAbortError();
            if (authHeaders && isSameOriginChatGPTDownload(url)) {
                const ctrl = new AbortController();
                const timer = setTimeout(() => { try { ctrl.abort(); } catch (_) {} }, timeoutMs);
                const onAbort = () => { try { ctrl.abort(); } catch (_) {} };
                if (signal) signal.addEventListener('abort', onAbort, { once: true });
                try {
                    const resp = await pageFetch(url, { headers: authHeaders, credentials: 'include', signal: ctrl.signal });
                    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
                    const buf = await resp.arrayBuffer();
                    return { buffer: buf, mimeType: resp.headers.get('content-type') || '' };
                } catch (err) {
                    if (signal && signal.aborted) throw makeAbortError();
                    throw err;
                } finally {
                    clearTimeout(timer);
                    if (signal) signal.removeEventListener('abort', onAbort);
                }
            }
            const gmRes = await fetchViaGM(url, {}, timeoutMs, signal);
            if (gmRes && gmRes.buffer) return { buffer: gmRes.buffer, mimeType: gmRes.mimeType || '' };
            return { buffer: await gmRes.arrayBuffer(), mimeType: gmRes.type || '' };
        }

        function fetchPageWithLocalTimeout(url, timeoutMs, outerSignal) {
            const ctrl = new AbortController();
            const onOuterAbort = () => { try { ctrl.abort(); } catch (_) {} };
            if (outerSignal) {
                if (outerSignal.aborted) ctrl.abort();
                else outerSignal.addEventListener('abort', onOuterAbort, { once: true });
            }
            let timer = null;
            const timeoutPromise = new Promise((_, reject) => {
                timer = setTimeout(() => {
                    try { ctrl.abort(); } catch (_) {}
                    reject(new Error(`页内拉取超时（${timeoutMs}ms）`));
                }, timeoutMs);
            });
            const work = (async () => {
                const resp = await pageFetch(url, { credentials: 'include', signal: ctrl.signal });
                if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
                const buffer = await resp.arrayBuffer();
                return { buffer, mimeType: (resp.headers && resp.headers.get('content-type')) || '' };
            })();
            return Promise.race([work, timeoutPromise]).finally(() => {
                clearTimeout(timer);
                if (outerSignal) outerSignal.removeEventListener('abort', onOuterAbort);
            });
        }

        async function downloadJobWithFallbacks(job, signal = null, ctx = null, opts = {}) {
            if (ctx && !ctx.preferredGmMode && State.preferredGmMode) ctx.preferredGmMode = State.preferredGmMode;
            const pureGgCookieJob = isGeminiGgCookiePathUrl(job.url) || isGeminiGgCookiePathUrl(job.rawUrl);
            const isExcludedGgUsercontent = (u) => {
                if (!pureGgCookieJob || typeof u !== 'string') return false;
                try {
                    const pu = new URL(u);
                    return pu.hostname.toLowerCase() === 'lh3.googleusercontent.com' && GEMINI_GG_COOKIE_PATH_RE.test(pu.pathname);
                } catch (_) { return false; }
            };
            const urls = [];
            for (const u of [...(Array.isArray(job.candidateUrls) ? job.candidateUrls : []), job.url]) {
                if (typeof u === 'string' && /^https?:\/\//i.test(u) && !isExcludedGgUsercontent(u) && !urls.includes(u)) urls.push(u);
            }
            const useGeminiDualChannel = job.candidateUrls || urls.some(isGeminiAssetHostUrl);
            if (!useGeminiDualChannel) {
                return downloadUrlToBuffer(job.url, null, ASSET_TIMEOUT_MS, signal);
            }
            let orderedUrls = urls;
            const isImgJob = Boolean(job.isImage || isImageAssetJob(job));
            if (isImgJob && (opts.preview || opts.fullRes)) {
                const mapped = [];
                for (const u of urls) {
                    if (isExcludedGgUsercontent(u)) continue;
                    const mu = opts.fullRes ? toLh3FullResUrl(u) : toLh3PreviewUrl(u, 800);
                    if (mu && !isExcludedGgUsercontent(mu) && !mapped.includes(mu)) mapped.push(mu);
                }
                orderedUrls = opts.fullRes
                    ? mapped
                    : ((pureGgCookieJob && mapped.length) ? mapped : [...mapped, ...urls.filter((u) => !mapped.includes(u) && !isExcludedGgUsercontent(u))]);
            }
            if (ctx && ctx.winningStrategy && (ctx.winningStrategy.hostStrategy || ctx.winningStrategy.variantKind)) {
                const winHost = ctx.winningStrategy.hostStrategy || '';
                const winKind = ctx.winningStrategy.variantKind || '';
                const rank = (u) => {
                    if (winHost && candidateHostStrategy(u) === winHost) return 0;
                    if (!winHost && winKind && candidateVariantKind(u) === winKind) return 0;
                    return 1;
                };
                orderedUrls = orderedUrls
                    .map((u, i) => ({ u, i }))
                    .sort((a, b) => (rank(a.u) - rank(b.u)) || (a.i - b.i))
                    .map((x) => x.u);
            }
            let lastErr = new Error('无可用下载地址');
            let lastHost = '';
            for (const candidateUrl of orderedUrls) {
                if (signal && signal.aborted) throw makeAbortError();
                let candidateHost = '';
                try { candidateHost = new URL(candidateUrl).hostname.toLowerCase(); } catch (_) {}
                lastHost = candidateHost || lastHost;
                const gmTimeoutMs = candidateHost === 'lh3.google.com'
                    ? 15000
                    : (candidateHost === 'lh3.googleusercontent.com' ? 6000 : (opts.preview === true ? 6000 : 12000));
                // Channel 1 only for same-origin URLs; cross-origin image hosts go straight to GM.
                if (isSameOriginResourceUrl(candidateUrl)) {
                    try {
                        const res = await fetchPageWithLocalTimeout(candidateUrl, 5000, signal);
                        validateDownloadedAssetBytes(res.buffer, res.mimeType, job);
                        return { ...res, mimeType: res.mimeType || sniffMimeType(res.buffer) || job.mime || '' };
                    } catch (err) {
                        if (signal && signal.aborted) throw makeAbortError();
                        lastErr = err;
                    }
                }
                try {
                    const gmRes = await fetchViaGM(candidateUrl, { Referer: `${location.origin}/` }, gmTimeoutMs, signal, ctx);
                    validateDownloadedAssetBytes(gmRes.buffer, gmRes.mimeType, job);
                    const vKind = candidateVariantKind(candidateUrl);
                    if (ctx) {
                        if (gmRes.gmMode) ctx.preferredGmMode = gmRes.gmMode;
                        if (gmRes.gmMode) ctx.winningStrategy = { variantKind: vKind, hostStrategy: candidateHostStrategy(candidateUrl), gmMode: gmRes.gmMode };
                    }
                    return { buffer: gmRes.buffer, mimeType: gmRes.mimeType || sniffMimeType(gmRes.buffer) || job.mime || '', gmMode: gmRes.gmMode || 'default', variantKind: vKind };
                } catch (err) {
                    if (signal && signal.aborted) throw makeAbortError();
                    lastErr = err;
                }
            }
            const rawMsg = formatErrorMessage(lastErr);
            let finalMsg = rawMsg;
            if (lastHost) {
                const tm = rawMsg.match(/下载超时（(\d+)\s*秒）/);
                if (tm) finalMsg = `下载超时（${tm[1]} 秒 · ${lastHost}）`;
                else if (!rawMsg.includes(lastHost)) finalMsg = `${rawMsg} · ${lastHost}`;
            }
            throw new Error(finalMsg);
        }

        function filenameFromUrl(url, fallbackMime) {
            try {
                const u = new URL(url, location.origin);
                const last = decodeURIComponent(u.pathname.split('/').filter(Boolean).pop() || '');
                if (last && /\.[a-z0-9]{2,6}$/i.test(last)) return Utils.sanitizeFilename(last);
            } catch (_) {}
            const ext = Object.keys(EXT_MIME_MAP).find((k) => EXT_MIME_MAP[k] === fallbackMime) || '.png';
            return `image_${Math.random().toString(36).slice(2, 8)}${ext}`;
        }

        function collectChatGPTAssetTasks(rawConv) {
            const filesById = new Map();
            const sandboxes = [];
            const sandboxSeen = new Set();
            const directUrls = [];

            const ensureFile = (id, info = {}) => {
                if (!id) return null;
                if (!filesById.has(id)) {
                    filesById.set(id, {
                        fileId: id,
                        filename: info.filename || '',
                        mimeType: info.mimeType || '',
                        messageRefs: [],
                        isAssistant: !!info.isAssistant,
                        sandboxPaths: []
                    });
                }
                const entry = filesById.get(id);
                if (info.filename && !entry.filename) entry.filename = info.filename;
                if (info.mimeType && !entry.mimeType) entry.mimeType = info.mimeType;
                for (const r of info.messageRefs || []) uniquePush(entry.messageRefs, r);
                if (info.isAssistant) entry.isAssistant = true;
                return entry;
            };

            for (const [nodeId, node] of Object.entries(rawConv.mapping || {})) {
                const msg = node?.message;
                if (!msg) continue;
                const messageId = msg.id || nodeId;
                const role = msg.author?.role || '';
                const isAssistant = role === 'assistant' || role === 'tool';
                const originType = role === 'user' ? 'user_upload' : 'assistant_generated';

                const parts = Array.isArray(msg.content?.parts) ? msg.content.parts : [];
                for (const part of parts) {
                    if (typeof part === 'string') {
                        const re = /!?\[[^\]\n]*\]\((sandbox:[^)\s]+)\)/g;
                        let m;
                        while ((m = re.exec(part))) {
                            const sandboxPath = m[1].replace(/^sandbox:/, '');
                            const key = `${messageId}|${sandboxPath}`;
                            if (!sandboxSeen.has(key)) {
                                sandboxSeen.add(key);
                                sandboxes.push({
                                    messageId,
                                    sandboxPath,
                                    filename: Utils.sanitizeFilename(sandboxPath.split('/').filter(Boolean).pop() || 'file'),
                                    originType
                                });
                            }
                        }
                    } else if (part && typeof part === 'object') {
                        const fileId = extractFileIdFromPointer(part.asset_pointer);
                        if (fileId) {
                            ensureFile(fileId, { messageRefs: [messageId], isAssistant, originType });
                        }
                    }
                }

                const atts = Array.isArray(msg.metadata?.attachments) ? msg.metadata.attachments : [];
                for (const att of atts) {
                    if (!att || !att.id) continue;
                    const fileId = stripFilePointerPrefix(att.id);
                    ensureFile(fileId, {
                        filename: att.name || '',
                        mimeType: att.mime_type || '',
                        messageRefs: [messageId],
                        isAssistant
                    });
                }

                const aggMessages = msg.metadata?.aggregate_result?.messages;
                if (Array.isArray(aggMessages)) {
                    for (const item of aggMessages) {
                        const u = item?.image_url || item?.url;
                        if (typeof u === 'string' && /^https?:\/\//.test(u)) {
                            directUrls.push({ url: u, filename: filenameFromUrl(u, 'image/png'), originType, messageRefs: [messageId] });
                        }
                    }
                }
            }

            return {
                fileTasks: Array.from(filesById.values()),
                sandboxes,
                directUrls
            };
        }

        async function fetchChatGPTFileViaTemplates(task, conversationId, authHeaders, preferredRef, signal = null) {
            const indices = [];
            if (preferredRef.value >= 0 && preferredRef.value < FILE_ENDPOINT_TEMPLATES.length) {
                indices.push(preferredRef.value);
            }
            for (let i = 0; i < FILE_ENDPOINT_TEMPLATES.length; i++) {
                if (!indices.includes(i)) indices.push(i);
            }
            let lastErr = 'No download endpoint succeeded';
            for (const idx of indices) {
                if (signal && signal.aborted) throw makeAbortError();
                const path = FILE_ENDPOINT_TEMPLATES[idx](encodeURIComponent(task.fileId), encodeURIComponent(conversationId));
                try {
                    const ctrl = new AbortController();
                    const timer = setTimeout(() => { try { ctrl.abort(); } catch (_) {} }, ASSET_TIMEOUT_MS);
                    const onAbort = () => { try { ctrl.abort(); } catch (_) {} };
                    if (signal) signal.addEventListener('abort', onAbort, { once: true });
                    let resp;
                    try {
                        resp = await pageFetch(path, { headers: authHeaders, credentials: 'include', signal: ctrl.signal });
                    } finally {
                        clearTimeout(timer);
                        if (signal) signal.removeEventListener('abort', onAbort);
                    }
                    if (!resp.ok) {
                        lastErr = `HTTP ${resp.status}`;
                        continue;
                    }
                    const meta = await resp.json();
                    if (!meta || !meta.download_url) {
                        lastErr = 'Missing download_url';
                        continue;
                    }
                    preferredRef.value = idx;
                    const downloaded = await downloadUrlToBuffer(meta.download_url, authHeaders, ASSET_TIMEOUT_MS, signal);
                    return {
                        buffer: downloaded.buffer,
                        mimeType: downloaded.mimeType || meta.mime_type || task.mimeType,
                        filename: task.filename || meta.file_name || filenameFromUrl(meta.download_url, task.mimeType)
                    };
                } catch (err) {
                    if (isAbortError(err) || (signal && signal.aborted)) throw makeAbortError();
                    lastErr = formatErrorMessage(err);
                }
            }
            throw new Error(lastErr);
        }

        async function extractChatGPTDomImages(conversationId, accessToken, assetStore, onProgress) {
            if (ChatGPTAuth.getCurrentConversationId() !== conversationId) return 0;
            const groups = document.querySelectorAll('[data-testid^="conversation-turn-"]');
            const items = [];
            const seenSrcs = new Set();

            for (const group of groups) {
                const userContainer = group.querySelector('[data-message-author-role="user"]');
                const assistantContainer = group.querySelector('[data-message-author-role="assistant"]');
                const findMessageId = (el) => el?.getAttribute('data-message-id') ||
                    el?.closest('[data-message-id]')?.getAttribute('data-message-id') ||
                    group.querySelector('[data-message-id]')?.getAttribute('data-message-id') || '';

                const collectContainerImages = (container, originType) => {
                    if (!container) return;
                    const messageId = findMessageId(container);
                    const imgs = new Set(container.querySelectorAll('img'));
                    if (originType === 'assistant_generated') {
                        group.querySelectorAll('[id^="image-"] img, img[src*="estuary/content"], img[alt*="Generated"], img[alt*="generated"], img[alt*="生成"]').forEach((i) => imgs.add(i));
                    }
                    for (const img of imgs) {
                        if (!img.src || img.src.startsWith('data:') || img.src.startsWith('blob:')) {
                            if (!img.src || seenSrcs.has(img.src)) continue;
                        }
                        if (seenSrcs.has(img.src)) continue;
                        if (originType === 'assistant_generated' && img.closest('[data-message-author-role="user"]')) continue;
                        seenSrcs.add(img.src);
                        items.push({ img, messageId, originType });
                    }
                };

                collectContainerImages(userContainer, 'user_upload');
                collectContainerImages(assistantContainer, 'assistant_generated');
            }

            await mapWithConcurrency(items, CONCURRENCY, async (item) => {
                const imgData = await processImageElement(item.img, accessToken);
                if (imgData) {
                    assetStore.addFromBase64(imgData.data, {
                        filename: filenameFromUrl(item.original_src || imgData.original_src, imgData.format),
                        mimeType: imgData.format,
                        origin: item.originType,
                        messageRefs: item.messageId ? [item.messageId] : []
                    });
                }
                if (onProgress) onProgress();
            });
            return items.length;
        }

        async function collectChatGPTArchive({ includeAssets, signal = null }, progress) {
            progress('正在获取 ChatGPT 登录凭证...', 2);
            const token = await ChatGPTAuth.ensureAccessToken();
            if (signal && signal.aborted) throw makeAbortError();
            const conversationId = ChatGPTAuth.getCurrentConversationId();
            if (!conversationId) throw new Error('当前页面不是具体的 ChatGPT 会话（未找到 /c/{id}），请先打开一段对话');
            const authHeaders = ChatGPTAuth.buildHeaders(token);

            const resp = await pageFetch(`/backend-api/conversation/${encodeURIComponent(conversationId)}`, {
                headers: authHeaders,
                credentials: 'include',
                signal
            });
            if (resp.status === 401 || resp.status === 403) {
                State.chatgptAccessToken = null;
                throw new Error(`ChatGPT 鉴权失败 (HTTP ${resp.status})，请刷新页面或检查登录状态后重试`);
            }
            if (resp.status === 404) {
                throw new Error('未找到该会话 (HTTP 404)，请检查当前「个人区 / 团队空间」开关及工作区 ID 设置是否正确');
            }
            if (!resp.ok) throw new Error(`获取 ChatGPT 会话失败: HTTP ${resp.status}`);
            const rawConv = await resp.json();
            const warnings = [];

            const assetStore = new AssetStore({ warnings });
            if (includeAssets) {
                const { fileTasks, sandboxes, directUrls } = collectChatGPTAssetTasks(rawConv);
                const totalUnits = fileTasks.length + sandboxes.length + directUrls.length;
                let done = 0;
                const tick = () => {
                    done += 1;
                    progress(`正在下载图片与附件 (${done}/${totalUnits})…`, totalUnits ? Math.round((done / Math.max(1, totalUnits)) * 90) : 95);
                };
                if (totalUnits) progress(`正在下载图片与附件 (0/${totalUnits})…`, 10);

                const preferredRef = { value: -1 };
                await mapWithConcurrency(fileTasks, CONCURRENCY, async (task) => {
                    try {
                        const result = await fetchChatGPTFileViaTemplates(task, conversationId, authHeaders, preferredRef, signal);
                        assetStore.addFromBytes(result.buffer, {
                            filename: result.filename,
                            mimeType: result.mimeType,
                            origin: task.isAssistant ? 'assistant_generated' : 'user_upload',
                            messageRefs: task.messageRefs
                        });
                    } catch (err) {
                        if (isAbortError(err) || (signal && signal.aborted)) return;
                        assetStore.addFailed({
                            filename: task.filename || `file_${task.fileId}`,
                            mimeType: task.mimeType,
                            origin: task.isAssistant ? 'assistant_generated' : 'user_upload',
                            messageRefs: task.messageRefs,
                            error: formatErrorMessage(err)
                        });
                    }
                    if (!(signal && signal.aborted)) tick();
                }, signal);

                await mapWithConcurrency(sandboxes, CONCURRENCY, async (task) => {
                    try {
                        const url = `/backend-api/conversation/${encodeURIComponent(conversationId)}/interpreter/download?message_id=${encodeURIComponent(task.messageId)}&sandbox_path=${encodeURIComponent(task.sandboxPath)}`;
                        const metaResp = await pageFetch(url, { headers: authHeaders, credentials: 'include', signal });
                        if (!metaResp.ok) throw new Error(`HTTP ${metaResp.status}`);
                        const meta = await metaResp.json();
                        if (!meta?.download_url) throw new Error('Missing download_url');
                        const downloaded = await downloadUrlToBuffer(meta.download_url, authHeaders, ASSET_TIMEOUT_MS, signal);
                        assetStore.addFromBytes(downloaded.buffer, {
                            filename: task.filename,
                            mimeType: downloaded.mimeType || meta.mime_type || '',
                            origin: task.originType,
                            messageRefs: [task.messageId]
                        });
                    } catch (err) {
                        if (isAbortError(err) || (signal && signal.aborted)) return;
                        assetStore.addFailed({
                            filename: task.filename,
                            origin: task.originType,
                            messageRefs: [task.messageId],
                            error: formatErrorMessage(err)
                        });
                    }
                    if (!(signal && signal.aborted)) tick();
                }, signal);

                await mapWithConcurrency(directUrls, CONCURRENCY, async (task) => {
                    try {
                        const downloaded = await downloadUrlToBuffer(task.url, null, ASSET_TIMEOUT_MS, signal);
                        assetStore.addFromBytes(downloaded.buffer, {
                            filename: task.filename,
                            mimeType: downloaded.mimeType || '',
                            origin: task.originType,
                            messageRefs: task.messageRefs
                        });
                    } catch (err) {
                        if (isAbortError(err) || (signal && signal.aborted)) return;
                        assetStore.addFailed({
                            filename: task.filename,
                            origin: task.originType,
                            messageRefs: task.messageRefs,
                            error: formatErrorMessage(err)
                        });
                    }
                    if (!(signal && signal.aborted)) tick();
                }, signal);

                if (signal && signal.aborted) throw makeAbortError();
                progress('正在补充当前页面 DOM 中的图片...', 94);
                try {
                    await extractChatGPTDomImages(conversationId, token, assetStore, () => {});
                } catch (err) {
                    warnings.push(`DOM 图片补充采集异常: ${formatErrorMessage(err)}`);
                }
            }

            return {
                archive_format: 'conversation-archive',
                schema_version: '1.0',
                metadata: {
                    platform: 'chatgpt',
                    mode: 'chat',
                    conversation_id: conversationId,
                    title: (typeof rawConv.title === 'string' && rawConv.title.trim()) || 'ChatGPT Conversation',
                    source_url: `${location.origin}${location.pathname}`,
                    exported_at: new Date().toISOString(),
                    warnings
                },
                raw_snapshot: {
                    endpoint: 'chatgpt-backend-api',
                    pages_fetched: 1,
                    payload: rawConv
                },
                realtime_patches: [],
                assets: assetStore.assets,
                highlights: extractVoyagerDomHighlights('chatgpt')
            };
        }

        // ----- Gemini network & archive -----

        function getGeminiWizParams() {
            const wiz = pw.WIZ_global_data || {};
            let at = wiz.SNlM0e || '';
            let bl = wiz.cfb2h || '';
            let fSid = wiz.FdrFJe || '';
            if (!at || !bl || !fSid) {
                for (const s of document.scripts) {
                    const txt = s.textContent || '';
                    if (!txt.includes('SNlM0e') && !txt.includes('WIZ_global_data')) continue;
                    if (!at) at = txt.match(/"SNlM0e"\s*:\s*"([^"]+)"/)?.[1] || '';
                    if (!bl) bl = txt.match(/"cfb2h"\s*:\s*"([^"]+)"/)?.[1] || '';
                    if (!fSid) fSid = txt.match(/"FdrFJe"\s*:\s*"([^"]+)"/)?.[1] || '';
                    if (at && bl && fSid) break;
                }
            }
            return { at, bl, fSid };
        }

        function getGeminiTitle(fallbackTurns, rawId) {
            const linkTitles = [];
            if (rawId) {
                const safeId = String(rawId).replace(/[^a-zA-Z0-9_-]/g, '');
                if (safeId) {
                    for (const a of document.querySelectorAll(`a[href*="${safeId}"]`)) linkTitles.push(a.textContent || '');
                }
            }
            const nonNavTitles = [];
            const navFilter = 'nav, aside, [role="navigation"], [class*="sidebar"], [data-test-id*="sidebar"]';
            for (const el of document.querySelectorAll('[data-test-id="conversation-title"], .conversation-title, main h1, header h1')) {
                if (!el.closest(navFilter)) nonNavTitles.push(el.textContent || '');
            }
            const firstText = fallbackTurns && fallbackTurns[0] ? getGeminiUserText(fallbackTurns[0]).trim() : '';
            return computeGeminiTitle({
                linkTitles,
                nonNavTitles,
                docTitle: document.title || '',
                firstUserText: firstText
            });
        }

        async function fetchGeminiPageInner(loc, wizParams, cursor, flagVariant, signal = null) {
            const url = new URL(`${location.origin}${loc.accountPrefix}/_/BardChatUi/data/batchexecute`);
            url.searchParams.set('rpcids', 'hNvQHb');
            url.searchParams.set('source-path', location.pathname);
            if (wizParams.bl) url.searchParams.set('bl', wizParams.bl);
            if (wizParams.fSid) url.searchParams.set('f.sid', wizParams.fSid);
            const hl = (document.documentElement.lang || navigator.language || 'en').split('-')[0];
            if (hl) url.searchParams.set('hl', hl);
            url.searchParams.set('_reqid', String(Math.floor(100000 + Math.random() * 900000)));
            url.searchParams.set('rt', 'c');

            const body = buildHnvqhbBody(loc.conversationId, cursor, wizParams.at, flagVariant);
            const resp = await pageFetch(url.toString(), {
                method: 'POST',
                credentials: 'same-origin',
                headers: {
                    'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
                    'X-Same-Domain': '1'
                },
                body,
                signal
            });
            if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
            const text = await resp.text();
            return parseBatchexecuteEnvelope(text, 'hNvQHb');
        }

        function fetchGeminiPageWithRetry(loc, wizParams, cursor, flagVariant, signal) {
            return runWithTimeoutRetry(
                (attemptSignal) => fetchGeminiPageInner(loc, wizParams, cursor, flagVariant, attemptSignal),
                { signal, timeoutMs: GEMINI_PAGE_TIMEOUT_MS, retryDelayMs: 1000, maxRetries: 1 }
            );
        }

        async function fetchGeminiRawPages({ signal = null }, progress = () => {}) {
            const loc = parseGeminiLocation(location.pathname);
            if (!loc) throw new Error('请先打开或开始一段具体的 Gemini 对话后再导出');
            const wizParams = getGeminiWizParams();
            if (!wizParams.at) throw new Error('未提取到 Gemini 鉴权参数 SNlM0e，请刷新 Gemini 页面后重试');

            const warnings = [];
            const rawPages = [];
            let flagVariant = 1;
            const seenCursors = new Set();

            progress('正在读取第 1 页历史…', 4);
            let firstPage = null;
            try {
                firstPage = await fetchGeminiPageWithRetry(loc, wizParams, null, 1, signal);
            } catch (err) {
                if (isAbortError(err) || (signal && signal.aborted)) throw makeAbortError();
                firstPage = null;
            }
            if (!Array.isArray(firstPage)) {
                try {
                    firstPage = await fetchGeminiPageWithRetry(loc, wizParams, null, 0, signal);
                    if (Array.isArray(firstPage)) flagVariant = 0;
                } catch (err) {
                    if (isAbortError(err) || (signal && signal.aborted)) throw makeAbortError();
                    firstPage = null;
                }
            }
            if (!Array.isArray(firstPage) || !Array.isArray(firstPage[0])) {
                throw new Error('Gemini 首页数据解析失败（未获取到有效 wrb.fr 载荷），请刷新页面重试');
            }
            rawPages.push(firstPage);
            let fetchedTurns = firstPage[0].length;
            let nextCursor = (typeof firstPage[1] === 'string' && firstPage[1].length > 0) ? firstPage[1] : null;
            progress(`第 1 页历史已读取（${fetchedTurns} 轮）`, 10);

            while (nextCursor !== null) {
                if (signal && signal.aborted) throw makeAbortError();
                if (seenCursors.has(nextCursor)) {
                    warnings.push(`Gemini 分页游标重复，已在第 ${rawPages.length + 1} 页前停止翻页`);
                    break;
                }
                if (rawPages.length >= MAX_GEMINI_PAGES) {
                    warnings.push(`Gemini 分页页数超过上限 ${MAX_GEMINI_PAGES}，已提前停止翻页`);
                    break;
                }
                const prevPageTurns = rawPages[rawPages.length - 1]?.[0];
                if (Array.isArray(prevPageTurns) && prevPageTurns.length === 0) {
                    warnings.push('Gemini 上一页返回 0 条轮次但游标非空，已停止翻页防止死循环');
                    break;
                }
                seenCursors.add(nextCursor);
                const pageNum = rawPages.length + 1;
                progress(`正在读取第 ${pageNum} 页历史（已获 ${fetchedTurns} 轮）…`, Math.min(45, 10 + pageNum * 5));
                try {
                    const P = await fetchGeminiPageWithRetry(loc, wizParams, nextCursor, flagVariant, signal);
                    if (!Array.isArray(P)) throw new Error('未解析到有效的内层分页数据');
                    rawPages.push(P);
                    const turns = Array.isArray(P[0]) ? P[0] : null;
                    if (turns === null) {
                        warnings.push(`Gemini 第 ${pageNum} 页轮次列表缺失，已停止翻页`);
                        break;
                    }
                    fetchedTurns += turns.length;
                    nextCursor = (typeof P[1] === 'string' && P[1].length > 0) ? P[1] : null;
                    progress(`第 ${pageNum} 页已读取（累计 ${fetchedTurns} 轮）`, Math.min(46, 10 + pageNum * 5));
                } catch (err) {
                    if (isAbortError(err) || (signal && signal.aborted)) throw makeAbortError();
                    warnings.push(`Gemini 第 ${pageNum} 页分页请求超时或失败（已保留前 ${rawPages.length} 页）: ${formatErrorMessage(err)}`);
                    break;
                }
            }

            if (signal && signal.aborted) throw makeAbortError();
            const allTurnsOldestFirst = collectGeminiTurnsFromPages(rawPages);
            return { rawPages, warnings, loc, allTurnsOldestFirst };
        }

        function buildGeminiArchiveObject(rawPages, allTurnsOldestFirst, loc, warnings, assets) {
            return {
                archive_format: 'conversation-archive',
                schema_version: '1.0',
                metadata: {
                    platform: 'gemini',
                    mode: 'chat',
                    conversation_id: loc.conversationId,
                    title: getGeminiTitle(allTurnsOldestFirst, loc.rawId),
                    source_url: `${location.origin}${location.pathname}`,
                    exported_at: new Date().toISOString(),
                    warnings
                },
                raw_snapshot: {
                    endpoint: 'gemini-batchexecute-hNvQHb',
                    pages_fetched: rawPages.length,
                    payload: rawPages
                },
                realtime_patches: [],
                assets: assets || {},
                highlights: extractVoyagerDomHighlights('gemini')
            };
        }

        async function collectGeminiArchive({ includeAssets, signal = null }, progress) {
            const { rawPages, warnings, loc, allTurnsOldestFirst } = await fetchGeminiRawPages({ signal }, progress);
            const assetStore = new AssetStore({ warnings });
            if (includeAssets) {
                const planned = planGeminiAssetJobs(allTurnsOldestFirst, true, location.origin, warnings);
                const jobs = planned.jobs;
                attachGeminiCandidateUrls(planned.allJobs, {
                    originBase: location.origin,
                    accountPrefix: loc.accountPrefix,
                    domHints: collectGeminiDomImageHints(document)
                });
                let done = 0;
                const dlCtx = {};
                progress(`正在下载图片与附件 (0/${jobs.length})…`, 50);
                await mapWithConcurrency(prioritizeTwoStageJobs(jobs), CONCURRENCY, async (job) => {
                    try {
                        const downloaded = await downloadJobWithFallbacks(job, signal, dlCtx);
                        assetStore.addFromBytes(downloaded.buffer, {
                            filename: job.filename,
                            mimeType: downloaded.mimeType || job.mime,
                            origin: job.origin,
                            url: job.url,
                            messageRefs: job.messageRefs
                        });
                    } catch (err) {
                        if (isAbortError(err) || (signal && signal.aborted)) return;
                        assetStore.addFailed({
                            filename: job.filename,
                            mimeType: job.mime,
                            origin: job.origin,
                            url: job.url,
                            messageRefs: job.messageRefs,
                            error: formatErrorMessage(err)
                        });
                    }
                    if (!(signal && signal.aborted)) {
                        done += 1;
                        progress(`正在下载图片与附件 (${done}/${jobs.length})…`, jobs.length ? Math.round(50 + (done / jobs.length) * 48) : 95);
                    }
                }, signal);
                if (signal && signal.aborted) throw makeAbortError();
            }
            return buildGeminiArchiveObject(rawPages, allTurnsOldestFirst, loc, warnings, assetStore.assets);
        }

        async function collectGeminiTextArchive({ assetMode, includeAssets, signal = null } = {}, progress = () => {}) {
            const mode = resolveAssetMode({ assetMode, includeAssets }, 'all');
            const { rawPages, warnings, loc, allTurnsOldestFirst } = await fetchGeminiRawPages({ signal }, progress);
            const planned = planGeminiAssetJobs(allTurnsOldestFirst, mode, location.origin, warnings);
            attachGeminiCandidateUrls(planned.allJobs, {
                originBase: location.origin,
                accountPrefix: loc.accountPrefix,
                domHints: collectGeminiDomImageHints(document)
            });
            const archive = buildGeminiArchiveObject(rawPages, allTurnsOldestFirst, loc, warnings, planned.pendingAssets);
            progress(`文字数据已读取（${allTurnsOldestFirst.length} 轮）`, 50);
            return { archive, jobs: planned.jobs, allJobs: planned.allJobs };
        }

        function buildChatGPTAssetPlan(rawConv, mode) {
            const { fileTasks, sandboxes, directUrls } = collectChatGPTAssetTasks(rawConv);
            const rawJobs = [
                ...fileTasks.map((task) => ({
                    kind: 'file', task, filename: task.filename || `file_${task.fileId}`, mime: task.mimeType || '',
                    origin: task.isAssistant ? 'assistant_generated' : 'user_upload', messageRefs: task.messageRefs || [], url: ''
                })),
                ...sandboxes.map((task) => ({
                    kind: 'sandbox', task, filename: task.filename || 'file', mime: '',
                    origin: task.originType || 'assistant_generated', messageRefs: [task.messageId], url: ''
                })),
                ...directUrls.map((task) => ({
                    kind: 'url', task, url: task.url, filename: task.filename || 'attachment', mime: task.mimeType || '',
                    origin: task.originType || 'assistant_generated', messageRefs: task.messageRefs || []
                }))
            ];
            const mapping = rawConv?.mapping || {};
            const msgOrderMap = new Map();
            const visitedIds = new Set();
            const roots = Object.keys(mapping).filter((id) => mapping[id] && (!mapping[id].parent || !mapping[mapping[id].parent]));
            const stack = roots.slice().reverse();
            let seq = 0;
            while (stack.length) {
                const nid = stack.pop();
                if (visitedIds.has(nid) || !mapping[nid]) continue;
                visitedIds.add(nid);
                const m = mapping[nid].message;
                if (m) msgOrderMap.set(m.id || nid, seq);
                seq += 1;
                const kids = Array.isArray(mapping[nid].children) ? mapping[nid].children : [];
                for (let k = kids.length - 1; k >= 0; k--) stack.push(kids[k]);
            }
            for (const [nid, val] of Object.entries(mapping)) {
                if (!mapping[nid] || !mapping[nid].message) continue;
                const key = mapping[nid].message.id || nid;
                if (!msgOrderMap.has(key)) msgOrderMap.set(key, seq++);
            }
            const allJobs = rawJobs.map((j, idx) => {
                const refs = j.messageRefs || j.task?.messageRefs || (j.task?.messageId ? [j.task.messageId] : []);
                let msgOrder = -1;
                for (const r of refs) {
                    if (msgOrderMap.has(r)) msgOrder = Math.max(msgOrder, msgOrderMap.get(r));
                }
                return { ...j, assetId: `asset_${String(idx + 1).padStart(4, '0')}`, isImage: isImageAssetJob(j), msgOrder: msgOrder >= 0 ? msgOrder : idx };
            });
            const jobs = [];
            const pendingAssets = {};
            for (const job of allJobs) {
                const runThis = mode === 'all' || (mode === 'images' && job.isImage);
                if (runThis) {
                    jobs.push(job);
                    pendingAssets[job.assetId] = buildPendingAssetRecord(job);
                } else {
                    pendingAssets[job.assetId] = buildSkippedAssetRecord(job);
                }
            }
            return { allJobs, jobs, pendingAssets };
        }

        async function collectChatGPTTextArchive({ assetMode, includeAssets, signal = null } = {}, progress = () => {}) {
            progress('正在获取 ChatGPT 登录凭证...', 2);
            const token = await ChatGPTAuth.ensureAccessToken();
            if (signal && signal.aborted) throw makeAbortError();
            const conversationId = ChatGPTAuth.getCurrentConversationId();
            if (!conversationId) throw new Error('当前页面不是具体的 ChatGPT 会话（未找到 /c/{id}），请先打开一段对话');
            const authHeaders = ChatGPTAuth.buildHeaders(token);
            progress('正在拉取会话正文数据...', 6);
            const resp = await pageFetch(`/backend-api/conversation/${encodeURIComponent(conversationId)}`, {
                headers: authHeaders, credentials: 'include', signal
            });
            if (resp.status === 401 || resp.status === 403) {
                State.chatgptAccessToken = null;
                throw new Error(`ChatGPT 鉴权失败 (HTTP ${resp.status})，请刷新页面或检查登录状态后重试`);
            }
            if (resp.status === 404) throw new Error('未找到该会话 (HTTP 404)，请检查工作区设置');
            if (!resp.ok) throw new Error(`获取 ChatGPT 会话失败: HTTP ${resp.status}`);
            const rawConv = await resp.json();
            const warnings = [];
            const mode = resolveAssetMode({ assetMode, includeAssets }, 'all');
            const planned = buildChatGPTAssetPlan(rawConv, mode);
            const { jobs, pendingAssets } = planned;
            progress('会话文字数据已读取', 50);
            const archive = {
                archive_format: 'conversation-archive',
                schema_version: '1.0',
                metadata: {
                    platform: 'chatgpt',
                    mode: 'chat',
                    conversation_id: conversationId,
                    title: (typeof rawConv.title === 'string' && rawConv.title.trim()) || 'ChatGPT Conversation',
                    source_url: `${location.origin}${location.pathname}`,
                    exported_at: new Date().toISOString(),
                    warnings
                },
                raw_snapshot: { endpoint: 'chatgpt-backend-api', pages_fetched: 1, payload: rawConv },
                realtime_patches: [],
                assets: pendingAssets,
                highlights: extractVoyagerDomHighlights('chatgpt')
            };
            return { archive, jobs, allJobs: planned.allJobs, ctx: { conversationId, authHeaders, token } };
        }

        function candidateForFull(u, job) {
            const isGg = isGeminiGgPrivateUrl(u) || Boolean(job && (isGeminiGgPrivateUrl(job.url) || isGeminiGgPrivateUrl(job.rawUrl)));
            if (isGg) {
                const cands = (job && Array.isArray(job.candidateUrls)) ? job.candidateUrls : [];
                const googleCand = cands.find((c) => candidateHostStrategy(c) === 'lh3-google-direct' || candidateHostStrategy(c) === 'lh3-google-account');
                if (googleCand) return toLh3FullResUrl(googleCand);
                for (const base of [u, job && job.rawUrl, job && job.url]) {
                    const mapped = toLh3GoogleComUrl(base);
                    if (mapped) return toLh3FullResUrl(mapped);
                }
            }
            try {
                if (isLh3HostName(new URL(u).hostname)) return u;
            } catch (_) {}
            return (job && job.rawUrl) || (Array.isArray(job?.candidateUrls) ? job.candidateUrls[0] : '') || u || '';
        }

        async function runTwoStageAssetJob(job, ctx, signal, opts = {}) {
            const commonMeta = { filename: job.filename, mimeType: job.mime, origin: job.origin, messageRefs: job.messageRefs };
            try {
                if (job.kind === 'file') {
                    const preferredRef = ctx.preferredRef || (ctx.preferredRef = { value: -1 });
                    const result = await fetchChatGPTFileViaTemplates(job.task, ctx.conversationId, ctx.authHeaders, preferredRef, signal);
                    return buildEmbeddedAssetRecord(result.buffer, {
                        ...commonMeta, filename: result.filename || job.filename, mimeType: result.mimeType || job.mime, url: job.url || ''
                    });
                }
                if (job.kind === 'sandbox') {
                    const url = `/backend-api/conversation/${encodeURIComponent(ctx.conversationId)}/interpreter/download?message_id=${encodeURIComponent(job.task.messageId)}&sandbox_path=${encodeURIComponent(job.task.sandboxPath)}`;
                    const metaResp = await pageFetch(url, { headers: ctx.authHeaders, credentials: 'include', signal });
                    if (!metaResp.ok) throw new Error(`HTTP ${metaResp.status}`);
                    const meta = await metaResp.json();
                    if (!meta?.download_url) throw new Error('Missing download_url');
                    job.url = meta.download_url;
                    const downloaded = await downloadUrlToBuffer(meta.download_url, ctx.authHeaders, ASSET_TIMEOUT_MS, signal);
                    return buildEmbeddedAssetRecord(downloaded.buffer, {
                        ...commonMeta, mimeType: downloaded.mimeType || meta.mime_type || '', url: meta.download_url
                    });
                }
                const isImgJob = Boolean(job.isImage || isImageAssetJob(job));
                if (opts.binaryTransport && isImgJob) {
                    const isFull = Boolean(opts.fullRes);
                    const downloaded = await downloadJobWithFallbacks(job, signal, ctx, { preview: !isFull, fullRes: isFull });
                    const origUrl = job.url || job.rawUrl || '';
                    return buildBinaryEmbeddedRecord(downloaded.buffer, {
                        ...commonMeta, mimeType: downloaded.mimeType || job.mime, url: preferredGeminiRemoteUrl(job) || origUrl, fullUrl: toLh3FullResUrl(candidateForFull(origUrl, job)), quality: isFull ? 'full' : 'preview'
                    });
                }
                const downloaded = await downloadJobWithFallbacks(job, signal, ctx, opts);
                return buildEmbeddedAssetRecord(downloaded.buffer, { ...commonMeta, mimeType: downloaded.mimeType || job.mime, url: job.url });
            } catch (err) {
                if (isAbortError(err) || (signal && signal.aborted)) return null;
                return buildFailedAssetRecord({ ...commonMeta, url: job.url || '', error: formatErrorMessage(err) });
            }
        }

        async function buildCurrentArchive({ assetMode, includeAssets, signal = null } = {}, progress = () => {}) {
            const mode = resolveAssetMode({ assetMode, includeAssets }, State.includeOtherFiles ? 'all' : 'images');
            progress('开始读取会话数据...', 1);
            const res = State.platform === 'gemini'
                ? await collectGeminiTextArchive({ assetMode: mode, signal }, progress)
                : await collectChatGPTTextArchive({ assetMode: mode, signal }, progress);
            if (signal && signal.aborted) throw makeAbortError();
            const jobs = prioritizeTwoStageJobs(res.jobs || []);
            if (jobs.length) {
                let done = 0;
                const jobCtx = res.ctx || (res.ctx = {});
                progress(`正在下载对话附件 (0/${jobs.length})…`, 55);
                await mapWithConcurrency(jobs, CONCURRENCY, async (job) => {
                    const record = await runTwoStageAssetJob(job, jobCtx, signal);
                    if (record) res.archive.assets[job.assetId] = record;
                    if (!(signal && signal.aborted)) {
                        done += 1;
                        progress(`正在下载对话附件 (${done}/${jobs.length})…`, jobs.length ? Math.round(55 + (done / jobs.length) * 43) : 98);
                    }
                }, signal);
            }
            if (signal && signal.aborted) throw makeAbortError();
            progress('归档数据已生成', 100);
            return res.archive;
        }

        // ----- Docked edge bookmark ear UI (hover slide-out, pin on click) -----

        const archiveBoxIcon = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="4" rx="1"/><path d="M5 8v11a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8M10 12h4"/></svg>';

        const SHADOW_CSS = `
            :host {
                all: initial;
                position: fixed; width: 32px; height: 32px; z-index: 2147483647; display: block;
                font-family: system-ui, -apple-system, "Segoe UI", sans-serif;
                --ca-accent: #10a37f; --ca-accent-hover: #0d8c6d;
                --ca-bg: #f7f6f2; --ca-panel: #ffffff; --ca-text: #23262b; --ca-muted: #5c6270;
                --ca-border: #e1dfd8; --ca-input-bg: #ffffff; --ca-sub-bg: #f3f2ee; --ca-status-bg: #f5f4f0;
                --ca-error-text: #b42318; --ca-error-bg: rgba(217, 45, 32, 0.09);
                --ca-ear-bg: rgba(0, 0, 0, 0.035); --ca-ear-border: rgba(0, 0, 0, 0.09); --ca-ear-fg: #4b5563;
            }
            :host(.ca-gemini) { --ca-accent: #1a73e8; --ca-accent-hover: #1559b8; }
            :host(.ca-dark) {
                --ca-accent: #19c37d; --ca-accent-hover: #2bd189;
                --ca-bg: #222327; --ca-panel: #2a2b30; --ca-text: #e9e7e2; --ca-muted: #a5a29a;
                --ca-border: #3b3d44; --ca-input-bg: #1d1e22; --ca-sub-bg: #303138; --ca-status-bg: #1e1f24;
                --ca-error-text: #f39a90; --ca-error-bg: rgba(240, 95, 82, 0.14);
                --ca-ear-bg: rgba(255, 255, 255, 0.045); --ca-ear-border: rgba(255, 255, 255, 0.09); --ca-ear-fg: #d4d6dc;
            }
            :host(.ca-dark.ca-gemini) { --ca-accent: #669df6; --ca-accent-hover: #82b2f8; }
            *, *::before, *::after { box-sizing: border-box; }
            [hidden] { display: none !important; }
            .ca-wrap { position: relative; width: 32px; height: 32px; overflow: visible; }
            .ca-ear-clip { position: relative; width: 32px; height: 32px; overflow: visible; }
            #chat-archive-toggle {
                position: absolute; top: 0; left: 0; width: 32px; height: 32px; padding: 0;
                border-radius: 50%; background: var(--ca-ear-bg); color: var(--ca-ear-fg);
                border: 1px solid var(--ca-ear-border);
                opacity: 1; transform: translateX(0);
                box-shadow: none;
                display: flex; align-items: center; justify-content: center;
                cursor: pointer; user-select: none; z-index: 2;
                transition: transform 160ms cubic-bezier(0.2, 0.8, 0.2, 1), opacity 160ms cubic-bezier(0.2, 0.8, 0.2, 1), background 160ms cubic-bezier(0.2, 0.8, 0.2, 1), border-color 160ms cubic-bezier(0.2, 0.8, 0.2, 1), box-shadow 160ms cubic-bezier(0.2, 0.8, 0.2, 1), color 160ms cubic-bezier(0.2, 0.8, 0.2, 1);
            }
            #chat-archive-toggle svg { opacity: 0.52; transition: opacity 160ms cubic-bezier(0.2, 0.8, 0.2, 1); }
            :host([data-dock-mode="screen-right"]) #chat-archive-toggle {
                border-radius: 16px 0 0 16px; border-right: none; transform: translateX(10px);
                background: rgba(255, 255, 255, 0.86); border-color: rgba(0, 0, 0, 0.10);
            }
            :host(.ca-dark[data-dock-mode="screen-right"]) #chat-archive-toggle {
                background: rgba(40, 42, 48, 0.88); border-color: rgba(255, 255, 255, 0.10);
            }
            :host([data-dock-mode="screen-right"]:hover) #chat-archive-toggle,
            :host([data-dock-mode="screen-right"].chat-archive-open) #chat-archive-toggle {
                transform: translateX(0); opacity: 1; background: var(--ca-panel);
                border-color: var(--ca-border); color: var(--ca-accent); box-shadow: 0 4px 14px rgba(0, 0, 0, 0.22);
            }
            :host(:hover) #chat-archive-toggle,
            :host(.chat-archive-open) #chat-archive-toggle,
            :host(.ca-collecting) #chat-archive-toggle {
                transform: translateX(0); opacity: 1; background: var(--ca-panel);
                border-color: var(--ca-border); color: var(--ca-accent); box-shadow: 0 4px 14px rgba(0, 0, 0, 0.22);
            }
            :host(:hover) #chat-archive-toggle svg,
            :host(.chat-archive-open) #chat-archive-toggle svg,
            :host(.ca-collecting) #chat-archive-toggle svg,
            :host([data-dock-mode="screen-right"]:hover) #chat-archive-toggle svg,
            :host([data-dock-mode="screen-right"].chat-archive-open) #chat-archive-toggle svg { opacity: 1; }
            #chat-archive-toggle:active { transform: scale(0.95); }
            :host([data-dock-mode="screen-right"]) #chat-archive-toggle:active { transform: translateX(0) scale(0.95); }
            :host(.ca-collecting) #chat-archive-toggle::after {
                content: ''; position: absolute; inset: 2px; border-radius: 50%;
                border: 1.5px solid transparent; border-top-color: var(--ca-ear-fg);
                animation: ca-spin 1s linear infinite; pointer-events: none;
            }
            @keyframes ca-spin { to { transform: rotate(360deg); } }
            :host(.chat-archive-open) .ca-wrap::before {
                content: ''; position: absolute; bottom: 100%; left: -24px; right: -24px; height: 10px;
                background: transparent; pointer-events: auto;
            }
            #chat-archive-panel {
                display: none; position: absolute; width: 212px;
                max-height: calc(100vh - 20px); overflow-y: auto;
                background: var(--ca-panel); color: var(--ca-text);
                border: 1px solid var(--ca-border); border-radius: 10px; padding: 6px 8px;
                box-shadow: 0 8px 24px rgba(0,0,0,0.24); z-index: 3;
            }
            :host(.chat-archive-open) #chat-archive-panel { display: block; }
            #chat-archive-panel[data-dir="left"] { right: 0; left: auto; }
            #chat-archive-panel[data-dir="right"] { left: 0; right: auto; }
            #chat-archive-panel[data-vdir="above"] { bottom: calc(100% + 8px); top: auto; }
            #chat-archive-panel[data-vdir="below"] { top: calc(100% + 8px); bottom: auto; }
            .ca-row-main { display: flex; align-items: center; gap: 6px; height: 30px; }
            .ca-row-tools { display: flex; align-items: center; gap: 6px; height: 28px; margin-top: 6px; }
            .ca-main-btn {
                display: inline-flex; align-items: center; justify-content: center; gap: 5px;
                min-width: 0; height: 30px; border: none; border-radius: 6px; padding: 0 6px;
                font-size: 12px; font-weight: 600; cursor: pointer; line-height: 1; white-space: nowrap;
            }
            .ca-row-main .ca-main-btn { flex: 1; }
            .ca-main-btn:disabled { opacity: 0.6; cursor: wait; }
            .ca-btn-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
            .ca-btn-primary { background: var(--ca-accent); color: #ffffff; }
            .ca-btn-primary:not(:disabled):hover { background: var(--ca-accent-hover); }
            .ca-btn-primary.ca-ready-btn { box-shadow: 0 0 0 2px var(--ca-border); }
            .ca-btn-secondary { background: var(--ca-sub-bg); color: var(--ca-text); border: 1px solid var(--ca-border); }
            .ca-tool-btn {
                display: inline-flex; align-items: center; justify-content: center; gap: 4px;
                height: 28px; padding: 0 8px; border: 1px solid var(--ca-border); border-radius: 6px;
                background: var(--ca-sub-bg); color: var(--ca-text); font-size: 11.5px; font-weight: 500; cursor: pointer; flex-shrink: 0;
            }
            .ca-inline-toggle { flex: 1; display: inline-flex; align-items: center; gap: 4px; font-size: 11.5px; color: var(--ca-text); cursor: pointer; white-space: nowrap; user-select: none; }
            .ca-inline-toggle input { width: 13px; height: 13px; margin: 0; flex-shrink: 0; }
            .ca-icon-btn {
                width: 28px; height: 28px; flex: 0 0 28px; padding: 0;
                display: inline-flex; align-items: center; justify-content: center;
                border: 1px solid var(--ca-border); border-radius: 6px;
                background: transparent; color: var(--ca-muted); cursor: pointer;
            }
            .ca-icon-btn:hover, .ca-icon-btn.active { color: var(--ca-text); background: var(--ca-sub-bg); }
            .ca-btn-cancel { width: 100%; height: 24px; margin-top: 4px; font-size: 11px; background: var(--ca-error-bg); color: var(--ca-error-text); }
            .ca-status-wrap { margin-top: 6px; }
            .ca-status { font-size: 11px; color: var(--ca-muted); background: var(--ca-status-bg); border-radius: 5px; padding: 5px 6px; line-height: 1.4; word-break: break-word; }
            .ca-status.ca-error { color: var(--ca-error-text); background: var(--ca-error-bg); }
            .ca-progress-track { height: 3px; background: var(--ca-border); border-radius: 3px; margin-top: 4px; overflow: hidden; }
            .ca-progress-bar { height: 100%; width: 0%; background: var(--ca-accent); transition: width 0.2s ease; }
            .ca-row { display: flex; align-items: center; justify-content: space-between; font-size: 12px; margin: 6px 0; gap: 6px; }
            .ca-label { font-size: 11.5px; color: var(--ca-muted); margin-top: 4px; display: block; }
            .ca-input { width: 100%; font-size: 11px; padding: 4px 6px; border: 1px solid var(--ca-border); border-radius: 5px; margin-top: 3px; background: var(--ca-input-bg); color: var(--ca-text); }
            .ca-details { margin-top: 0; border-top: 0; padding-top: 0; }
            .ca-details summary { display: none; }
            .ca-details[open] { margin-top: 6px; border-top: 1px solid var(--ca-border); padding-top: 6px; }
            .ca-dock-seg { display: flex; gap: 3px; padding: 2px; border: 1px solid var(--ca-border); border-radius: 6px; background: var(--ca-sub-bg); margin-bottom: 6px; }
            .ca-dock-seg button { flex: 1; height: 22px; border: none; border-radius: 4px; background: transparent; color: var(--ca-muted); font-size: 11px; cursor: pointer; padding: 0; white-space: nowrap; }
            .ca-dock-seg button.active { background: var(--ca-panel); color: var(--ca-text); font-weight: 600; box-shadow: 0 1px 2px rgba(0,0,0,0.12); }
            .ca-field-block { border-top: 1px solid var(--ca-border); padding-top: 4px; margin-top: 4px; }
        `;

        let activeHost = null;
        let activeShadowRoot = null;
        let collectAbortCtrl = null;
        let activeTwoStage = null;
        let pendingReadyArchive = null;
        let pendingReadyFilename = '';
        let hostThemeObserver = null;
        let dockResizeObserver = null;
        let dockObservedTargets = [];
        let dockRafId = 0;
        let hoverOpenTimer = null;
        let hoverCloseTimer = null;
        let hostPointerInside = false;
        let statusHideTimer = null;
        let statusVisibleUntil = 0;
        let lastStatusIsError = false;

        function clearUiTimers() {
            if (hoverOpenTimer) { clearTimeout(hoverOpenTimer); hoverOpenTimer = null; }
            if (hoverCloseTimer) { clearTimeout(hoverCloseTimer); hoverCloseTimer = null; }
            if (statusHideTimer) { clearTimeout(statusHideTimer); statusHideTimer = null; }
            if (dockRafId) { if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(dockRafId); else clearTimeout(dockRafId); dockRafId = 0; }
        }

        function refreshDockPosition() {
            if (!activeHost || !activeHost.isConnected || !document.body) return;
            const vw = window.innerWidth || 1280;
            const vh = window.innerHeight || 800;
            const anchor = State.dockMode === 'screen-right' ? null : findVisibleComposerAnchor(document, State.platform);
            const layout = computeDockLayout({
                dockMode: State.dockMode,
                anchor,
                rightLimit: anchor ? anchor.rightLimit : (vw - 8),
                leftLimit: anchor ? anchor.leftLimit : 0,
                vw, vh
            });
            activeHost.dataset.dockMode = layout.effectiveMode;
            activeHost.dataset.dockRadius = layout.radiusSide;
            activeHost.style.left = layout.left + 'px';
            activeHost.style.top = layout.top + 'px';
            activeHost.style.right = 'auto';
            activeHost.style.width = layout.width + 'px';
            activeHost.style.height = layout.height + 'px';
            const panelEl = activeShadowRoot && activeShadowRoot.querySelector('#chat-archive-panel');
            if (panelEl) {
                panelEl.dataset.dir = layout.panelDir;
                panelEl.dataset.vdir = layout.panelVdir;
            }
            const nextTargets = anchor ? [document.documentElement, anchor.el, anchor.containerEl].filter(Boolean) : [document.documentElement];
            if (dockResizeObserver && (nextTargets.length !== dockObservedTargets.length || nextTargets.some((t, i) => t !== dockObservedTargets[i]))) {
                dockResizeObserver.disconnect();
                for (const t of nextTargets) dockResizeObserver.observe(t);
                dockObservedTargets = nextTargets;
            }
        }

        function scheduleDockPosition() {
            if (dockRafId || !activeHost || !activeHost.isConnected || !document.body) return;
            if (typeof requestAnimationFrame === 'function') dockRafId = requestAnimationFrame(() => { dockRafId = 0; refreshDockPosition(); });
            else dockRafId = setTimeout(() => { dockRafId = 0; refreshDockPosition(); }, 16);
        }

        function setPanelOpen(open, opts = {}) {
            if (!activeHost) return;
            const next = Boolean(open);
            if (opts.pinned === true) State.isPanelPinned = true;
            else if (opts.pinned === false) State.isPanelPinned = false;
            activeHost.classList.toggle('chat-archive-open', next);
            if (!next && hoverOpenTimer) { clearTimeout(hoverOpenTimer); hoverOpenTimer = null; }
            if (next) refreshDockPosition();
        }

        function canAutoClosePanel() {
            if (State.isPanelPinned) return false;
            if (collectAbortCtrl || pendingReadyArchive) return false;
            const adv = activeShadowRoot && activeShadowRoot.querySelector('[data-role="advanced-details"]');
            if (adv && adv.open) return false;
            const ae = activeShadowRoot && activeShadowRoot.activeElement;
            if (ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA' || ae.tagName === 'SELECT')) return false;
            return true;
        }

        function updateStatusWrapVisibility() {
            if (!activeShadowRoot) return;
            const wrap = activeShadowRoot.querySelector('.ca-status-wrap');
            if (!wrap) return;
            const show = Boolean(collectAbortCtrl) || Boolean(pendingReadyArchive) || lastStatusIsError || Date.now() < statusVisibleUntil;
            wrap.hidden = !show;
        }

        function setPanelStatus(text, isError = false, percent = null) {
            const root = activeShadowRoot;
            if (!root) return;
            const st = root.querySelector('[data-role="status"]');
            const bar = root.querySelector('[data-role="progress-bar"]');
            lastStatusIsError = Boolean(isError);
            statusVisibleUntil = Date.now() + 3500;
            if (st) {
                st.textContent = text;
                st.classList.toggle('ca-error', Boolean(isError));
            }
            if (bar && Number.isFinite(percent)) bar.style.width = `${Math.max(0, Math.min(100, percent))}%`;
            if (statusHideTimer) clearTimeout(statusHideTimer);
            statusHideTimer = setTimeout(() => {
                statusHideTimer = null;
                if (!lastStatusIsError) statusVisibleUntil = 0;
                updateStatusWrapVisibility();
            }, 3600);
            updateStatusWrapVisibility();
        }

        function syncCollectButtons() {
            if (!activeShadowRoot || !activeHost) return;
            const previewBtn = activeShadowRoot.querySelector('[data-role="preview"]');
            const previewTextBtn = activeShadowRoot.querySelector('[data-role="preview-text-only"]');
            const downloadBtn = activeShadowRoot.querySelector('[data-role="download"]');
            const cancelBtn = activeShadowRoot.querySelector('[data-role="cancel"]');
            if (!previewBtn || !downloadBtn || !cancelBtn) return;

            const busy = Boolean(collectAbortCtrl);
            activeHost.classList.toggle('ca-collecting', busy);
            const setLabel = (txt) => {
                const lbl = previewBtn.querySelector('.ca-btn-label');
                if (lbl) lbl.textContent = txt; else previewBtn.textContent = txt;
            };
            if (busy) {
                previewBtn.disabled = true;
                downloadBtn.disabled = true;
                if (previewTextBtn) { previewTextBtn.hidden = false; previewTextBtn.disabled = true; }
                setLabel('正在采集…');
                previewBtn.classList.remove('ca-ready-btn');
                cancelBtn.hidden = false;
                updateStatusWrapVisibility();
                return;
            }
            previewBtn.disabled = false;
            downloadBtn.disabled = false;
            cancelBtn.hidden = true;
            if (previewTextBtn) { previewTextBtn.hidden = Boolean(pendingReadyArchive); previewTextBtn.disabled = Boolean(pendingReadyArchive); }
            if (pendingReadyArchive) {
                setLabel('打开工作台查看');
                previewBtn.classList.add('ca-ready-btn');
            } else {
                setLabel('预览对话');
                previewBtn.classList.remove('ca-ready-btn');
            }
            updateStatusWrapVisibility();
        }

        function resolveViewerTarget() {
            const viewerUrl = (State.viewerUrl || DEFAULT_VIEWER_URL).trim();
            try {
                const u = new URL(viewerUrl, location.origin);
                if (u.protocol !== 'http:' && u.protocol !== 'https:') return { error: '工作台地址必须使用 http:// 或 https:// 地址（不支持 file:// 热加载）' };
                return { viewerUrl: u.toString(), targetOrigin: u.origin };
            } catch (_) {
                return { error: '工作台地址 URL 格式无效，请检查输入' };
            }
        }

        function pushArchiveToViewer(viewerWin, archive, filename, targetOrigin, extra = {}) {
            const openerWin = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
            return new Promise((resolve) => {
                const nonce = Math.random().toString(36).slice(2);
                const lang = (navigator.language || 'zh-CN').toLowerCase().startsWith('zh') ? 'zh' : 'en';
                const theme = detectHostTheme();
                let settled = false;

                const cleanup = () => {
                    if (pollTimer) clearInterval(pollTimer);
                    clearTimeout(timeoutTimer);
                    openerWin.removeEventListener('message', onMessage);
                };
                const finish = (ok, msg, isErr) => {
                    if (settled) return;
                    settled = true;
                    cleanup();
                    setPanelStatus(msg, isErr, ok ? 100 : undefined);
                    resolve(ok);
                };
                const sendData = () => {
                    try {
                        viewerWin.postMessage({
                            type: 'LOOMINARY_LOAD_DATA',
                            nonce,
                            ...(extra.sessionId ? { sessionId: extra.sessionId } : {}),
                            data: {
                                content: archive, filename, lang, theme,
                                ...(extra.sessionId ? { sessionId: extra.sessionId } : {}),
                                ...(extra.deferredAssets ? { deferredAssets: true, assetTotal: extra.assetTotal || 0 } : {})
                            }
                        }, targetOrigin);
                    } catch (_) {}
                };
                const onMessage = (event) => {
                    if (settled) return;
                    if (event.source !== viewerWin || event.origin !== targetOrigin) return;
                    if (event.data?.type === 'LOOMINARY_VIEWER_READY') {
                        try { viewerWin.postMessage({ type: 'LOOMINARY_HANDSHAKE', nonce }, targetOrigin); } catch (_) {}
                        return;
                    }
                    if (event.data?.type !== 'LOOMINARY_READY') return;
                    if (event.data.nonce !== undefined && event.data.nonce !== nonce) return;
                    settled = true;
                    cleanup();
                    sendData();
                    setPanelStatus('已发送到工作台', false, 100);
                    resolve(true);
                };
                const pollTimer = setInterval(() => {
                    if (settled) return;
                    if (viewerWin.closed) { finish(false, '工作台标签页已被关闭', true); return; }
                    try { viewerWin.postMessage({ type: 'LOOMINARY_HANDSHAKE', nonce }, targetOrigin); } catch (_) {}
                }, 400);
                const timeoutTimer = setTimeout(() => {
                    finish(false, '工作台握手超时（20 秒）：请确认工作台已正常加载，或改用「下载 JSON」手动导入', true);
                }, 20000);

                openerWin.addEventListener('message', onMessage);
                try { viewerWin.postMessage({ type: 'LOOMINARY_HANDSHAKE', nonce }, targetOrigin); } catch (_) {}
            });
        }

        function makeDefaultFilename(archive) {
            const plat = archive.metadata.platform;
            const title = Utils.sanitizeFilename(archive.metadata.title);
            return `${plat}_${title}_${new Date().toISOString().slice(0, 10)}.json`;
        }

        function postMessageToViewer(viewerWin, msg, targetOrigin, transferableBuffer) {
            if (!viewerWin || viewerWin.closed) return;
            if (transferableBuffer && typeof transferableBuffer.byteLength === 'number') {
                try { viewerWin.postMessage(msg, targetOrigin, [transferableBuffer]); return; } catch (_) {}
            }
            try { viewerWin.postMessage(msg, targetOrigin); } catch (_) {}
        }

        async function streamAssetsToOpener(opts = {}) {
            const { viewerWin, targetOrigin, sessionId, jobs = [], archive, binaryTransport = true } = opts;
            const assetCtx = opts.assetCtx || {};
            if (!assetCtx.preferredGmMode && State.preferredGmMode) assetCtx.preferredGmMode = State.preferredGmMode;
            if (!assetCtx.preferGmTextBinary && State.preferGmTextBinary) assetCtx.preferGmTextBinary = true;
            const ctrl = opts.ctrl || { signal: null };
            const streamStartMs = Date.now();
            const total = jobs.length;
            let done = 0, okCount = 0, failCount = 0;
            let queue = [], flushTimer = null;
            const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : () => {};

            const sendMsg = typeof opts.sendMessage === 'function'
                ? opts.sendMessage
                : (msg, rawBuf) => postMessageToViewer(viewerWin, msg, targetOrigin, rawBuf);
            const flushQueue = () => {
                if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
                if (!queue.length || (ctrl.signal && ctrl.signal.aborted)) return;
                const batch = queue;
                queue = [];
                sendMsg({ type: 'LOOMINARY_ASSET_UPDATE', sessionId, updates: batch, progress: { done, total } }, null);
            };
            const enqueueUpdate = (assetId, record, isImageJob) => {
                const rb = record && record.encoding === 'binary' && record.rawBuffer ? record.rawBuffer : null;
                if (isImageJob || rb) {
                    flushQueue();
                    sendMsg({ type: 'LOOMINARY_ASSET_UPDATE', sessionId, updates: [{ assetId, record }], progress: { done, total } }, rb);
                    return;
                }
                queue.push({ assetId, record });
                if (queue.length >= 4) flushQueue();
                else if (!flushTimer) flushTimer = setTimeout(flushQueue, 80);
            };

            try {
                const orderedJobs = prioritizeTwoStageJobs(jobs);
                const qState = { arr: orderedJobs.slice(), idx: 0 };
                const processJob = async (job) => {
                    const record = await runTwoStageAssetJob(job, assetCtx, ctrl.signal, { binaryTransport });
                    if ((ctrl.signal && ctrl.signal.aborted) || !record) return;
                    archive.assets[job.assetId] = record;
                    if (record.status === 'embedded') okCount += 1; else failCount += 1;
                    done += 1;
                    enqueueUpdate(job.assetId, record, Boolean(job.isImage || isImageAssetJob(job)));
                    onProgress(done, total);
                };
                if (activeTwoStage && activeTwoStage.sessionId === sessionId) {
                    activeTwoStage.prioritize = (assetIds) => prioritizePendingJobsInPlace(qState.arr, qState.idx, assetIds);
                    activeTwoStage.queueState = qState;
                    if (Array.isArray(activeTwoStage.pendingPrioritizeIds) && activeTwoStage.pendingPrioritizeIds.length) {
                        prioritizePendingJobsInPlace(qState.arr, qState.idx, activeTwoStage.pendingPrioritizeIds);
                        activeTwoStage.pendingPrioritizeIds = [];
                    }
                }

                const imageCount = qState.arr.reduce((n, j) => n + (j && (j.isImage || isImageAssetJob(j)) ? 1 : 0), 0);
                const hasKnownGmMode = Boolean(assetCtx.winningStrategy || assetCtx.preferredGmMode || State.preferredGmMode);
                if (!hasKnownGmMode && imageCount > 1) {
                    const probePos = qState.arr.findIndex((j) => j && (j.isImage || isImageAssetJob(j)));
                    if (probePos >= qState.idx && probePos >= 0) {
                        const probeJob = qState.arr.splice(probePos, 1)[0];
                        await processJob(probeJob);
                    }
                }
                const runWorkerLoop = async () => {
                    while (!(ctrl.signal && ctrl.signal.aborted) && qState.idx < qState.arr.length) {
                        const job = qState.arr[qState.idx++];
                        await processJob(job);
                    }
                };
                const maxStreamWorkers = (archive && archive.metadata && archive.metadata.platform === 'gemini') ? GEMINI_STREAM_CONCURRENCY : CONCURRENCY;
                const workerCount = Math.min(maxStreamWorkers, Math.max(0, qState.arr.length - qState.idx));
                await Promise.all(Array.from({ length: workerCount }, () => runWorkerLoop()));

                flushQueue();
                if (ctrl.signal && ctrl.signal.aborted) {
                    setPanelStatus(`已取消剩余附件下载（正文保留，已同步 ${done}/${total}）`, false, 0);
                    return { done, okCount, failCount, aborted: true };
                }
                sendMsg({
                    type: 'LOOMINARY_ASSETS_DONE',
                    sessionId,
                    stats: {
                        total,
                        ok: okCount,
                        failed: failCount,
                        diag: {
                            winningHost: (assetCtx.winningStrategy && assetCtx.winningStrategy.hostStrategy) || '',
                            winningGmMode: assetCtx.preferredGmMode || State.preferredGmMode || '',
                            textBinaryFallback: Boolean(State.preferGmTextBinary),
                            elapsedMs: Date.now() - streamStartMs
                        }
                    }
                }, null);
                setPanelStatus(`全部完成：正文与 ${okCount}/${total} 项附件已同步${failCount ? `（${failCount} 项失败，已保留原链接回退）` : ''}`, false, 100);
                return { done, okCount, failCount, aborted: false };
            } finally {
                if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
            }
        }

        function onPreviewClicked(opts = {}) {
            if (collectAbortCtrl) return;
            const assetMode = opts.assetMode || (typeof opts.forceIncludeAssets === 'boolean' ? (opts.forceIncludeAssets ? 'all' : 'none') : (State.includeOtherFiles ? 'all' : 'images'));
            const target = resolveViewerTarget();
            if (target.error) { setPanelStatus(target.error, true); return; }
            const openerWin = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;

            if (pendingReadyArchive) {
                const cachedArchive = pendingReadyArchive;
                const cachedFilename = pendingReadyFilename || makeDefaultFilename(cachedArchive);
                const cachedWin = openerWin.open('', 'conversation_archive_workbench') || openerWin.open(target.viewerUrl, 'conversation_archive_workbench');
                if (!cachedWin) {
                    setPanelStatus('浏览器仍拦截弹窗，请允许本站弹窗后再次点击该按钮', true, 100);
                    return;
                }
                try { if (cachedWin.location.href === 'about:blank') cachedWin.location.href = target.viewerUrl; } catch (_) {}
                pendingReadyArchive = null;
                pendingReadyFilename = '';
                syncCollectButtons();
                try { cachedWin.focus(); } catch (_) {}
                setPanelStatus('正在推送到工作台…', false, 100);
                pushArchiveToViewer(cachedWin, cachedArchive, cachedFilename, target.targetOrigin);
                return;
            }

            // Synchronous user-gesture window reservation; empty URL reuses an existing tab without reloading it.
            const viewerWin = openerWin.open('', 'conversation_archive_workbench');
            try {
                if (viewerWin && viewerWin.location.href === 'about:blank') viewerWin.location.href = target.viewerUrl;
            } catch (_) {}

            const ctrl = new AbortController();
            collectAbortCtrl = ctrl;
            pendingReadyArchive = null;
            pendingReadyFilename = '';
            const sessionId = `sess_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
            syncCollectButtons();
            setPanelStatus('开始拉取会话文字分页…', false, 1);

            if (!viewerWin) {
                // Popup blocked even on direct click: fall back to full one-shot collection + manual open button.
                (async () => {
                    try {
                        const archive = await buildCurrentArchive(
                            { assetMode, signal: ctrl.signal },
                            (text, pct) => setPanelStatus(text, false, pct)
                        );
                        if (ctrl.signal.aborted) throw makeAbortError();
                        pendingReadyArchive = archive;
                        pendingReadyFilename = makeDefaultFilename(archive);
                        setPanelStatus('采集已完成！浏览器拦截了自动弹窗，请点击下方「打开工作台查看」', false, 100);
                    } catch (err) {
                        setPanelStatus(isAbortError(err) || ctrl.signal.aborted ? '已取消采集' : formatErrorMessage(err), isAbortError(err) || ctrl.signal.aborted ? false : true, 0);
                    } finally {
                        if (collectAbortCtrl === ctrl) collectAbortCtrl = null;
                        syncCollectButtons();
                    }
                })();
                return;
            }

            (async () => {
                try {
                    const { archive, jobs, allJobs, ctx: chatCtx } = State.platform === 'gemini'
                        ? await collectGeminiTextArchive({ assetMode, signal: ctrl.signal }, (text, pct) => setPanelStatus(text, false, pct))
                        : await collectChatGPTTextArchive({ assetMode, signal: ctrl.signal }, (text, pct) => setPanelStatus(text, false, pct));
                    if (ctrl.signal.aborted) throw makeAbortError();

                    const filename = makeDefaultFilename(archive);
                    const assetCtx = chatCtx || {};
                    activeTwoStage = { sessionId, viewerWin, targetOrigin: target.targetOrigin, jobsByAssetId: new Map((allJobs && allJobs.length ? allJobs : jobs).map(j => [j.assetId, j])), archive, ctx: assetCtx, retrying: new Set(), prioritize: null, pendingPrioritizeIds: [] };
                    if (!jobs.length) {
                        const pushed = await pushArchiveToViewer(viewerWin, archive, filename, target.targetOrigin, {
                            sessionId, deferredAssets: false, assetTotal: 0
                        });
                        if (pushed && !ctrl.signal.aborted) setPanelStatus('已发送到工作台（无后台附件下载任务）', false, 100);
                        return;
                    }

                    let pushDone = false;
                    let flushedCount = 0;
                    const pendingOutbound = [];
                    const bufferedSend = (msg, rawBuf) => {
                        if (pushDone) postMessageToViewer(viewerWin, msg, target.targetOrigin, rawBuf);
                        else pendingOutbound.push({ msg, rawBuf });
                    };
                    let streamSettled = false;
                    const streamPromise = streamAssetsToOpener({
                        viewerWin, targetOrigin: target.targetOrigin, sessionId, jobs, archive, assetCtx,
                        ctrl, binaryTransport: true, sendMessage: bufferedSend,
                        onProgress: (done, total) => {
                            if (pushDone) setPanelStatus(`正文已在工作台显示 · 后台下载附件 ${done}/${total}（可取消）`, false, Math.round(50 + (done / total) * 50));
                        }
                    });
                    streamPromise.then(() => { streamSettled = true; }, () => { streamSettled = true; });
                    const pushed = await pushArchiveToViewer(viewerWin, archive, filename, target.targetOrigin, {
                        sessionId, deferredAssets: true, assetTotal: jobs.length
                    });
                    if (!pushed || ctrl.signal.aborted) {
                        ctrl.abort();
                        try { await streamPromise; } catch (_) {}
                        return;
                    }
                    try { viewerWin.focus(); } catch (_) {}
                    for (const item of pendingOutbound) {
                        postMessageToViewer(viewerWin, item.msg, target.targetOrigin, item.rawBuf);
                        flushedCount += 1;
                    }
                    pendingOutbound.length = 0;
                    pushDone = true;
                    if (!ctrl.signal.aborted && !streamSettled) {
                        setPanelStatus('正文已在工作台显示 · 附件后台下载中（可取消）', false, 50);
                    }
                    await streamPromise;
                } catch (err) {
                    if (isAbortError(err) || ctrl.signal.aborted) {
                        setPanelStatus('已取消采集', false, 0);
                    } else {
                        setPanelStatus(formatErrorMessage(err), true);
                    }
                } finally {
                    if (collectAbortCtrl === ctrl) collectAbortCtrl = null;
                    if (activeTwoStage && activeTwoStage.sessionId === sessionId && ctrl.signal.aborted) activeTwoStage = null;
                    syncCollectButtons();
                }
            })();
        }

        async function handleRetryAssetMessage(event) {
            const s = activeTwoStage;
            if (!s || !event || event.data?.type !== 'LOOMINARY_RETRY_ASSET') return;
            if (event.origin !== s.targetOrigin) return;
            if (event.data.sessionId !== s.sessionId) return;
            const innerD = event.data.data && typeof event.data.data === 'object' ? event.data.data : null;
            const assetId = String(event.data.assetId || (innerD && innerD.assetId) || '');
            const fullRes = event.data.fullRes === true || (innerD && innerD.fullRes === true);
            const job = s.jobsByAssetId.get(assetId);
            const busyKey = fullRes ? assetId + ':full' : assetId;
            if (!job || s.retrying.has(busyKey)) return;
            s.retrying.add(busyKey);
            const sendRetryResult = (record) => {
                const dest = (s.viewerWin && !s.viewerWin.closed) ? s.viewerWin : event.source;
                const rb = record && record.encoding === 'binary' && record.rawBuffer ? record.rawBuffer : null;
                postMessageToViewer(dest, {
                    type: 'LOOMINARY_ASSET_UPDATE',
                    sessionId: s.sessionId,
                    updates: [{ assetId, record }],
                    retry: true
                }, s.targetOrigin, rb);
            };
            try {
                const ctrl = new AbortController();
                const record = await runTwoStageAssetJob(job, s.ctx, ctrl.signal, { binaryTransport: fullRes, fullRes });
                if (record) {
                    s.archive.assets[assetId] = record;
                    sendRetryResult(record);
                }
            } catch (err) {
                const failedRecord = buildFailedAssetRecord({
                    filename: job.filename,
                    mimeType: job.mime,
                    origin: job.origin,
                    url: job.url || '',
                    messageRefs: job.messageRefs,
                    error: formatErrorMessage(err)
                });
                sendRetryResult(failedRecord);
            } finally {
                s.retrying.delete(busyKey);
            }
        }
        function handlePrioritizeAssetsMessage(event) {
            const s = activeTwoStage;
            if (!s || !event || !event.data || event.data.type !== 'LOOMINARY_PRIORITIZE_ASSETS') return;
            if (event.origin !== s.targetOrigin) return;
            if (event.data.sessionId !== s.sessionId) return;
            if (!Array.isArray(event.data.assetIds)) return;
            if (typeof s.prioritize === 'function') {
                try { s.prioritize(event.data.assetIds); } catch (_) {}
            } else {
                if (!Array.isArray(s.pendingPrioritizeIds)) s.pendingPrioritizeIds = [];
                for (const raw of event.data.assetIds) {
                    const id = String(raw || '');
                    if (id && !s.pendingPrioritizeIds.includes(id)) s.pendingPrioritizeIds.push(id);
                }
            }
        }

        const openerWinForRetry = typeof unsafeWindow !== 'undefined' && unsafeWindow ? unsafeWindow : window;
        const onTwoStageControlMessage = (event) => {
            handleRetryAssetMessage(event);
            handlePrioritizeAssetsMessage(event);
        };
        if (openerWinForRetry && typeof openerWinForRetry.addEventListener === 'function') {
            openerWinForRetry.addEventListener('message', onTwoStageControlMessage);
        }
        if (typeof window !== 'undefined' && window !== openerWinForRetry && typeof window.addEventListener === 'function') {
            window.addEventListener('message', onTwoStageControlMessage);
        }

        function onDownloadClicked() {
            if (collectAbortCtrl) return;
            const ctrl = new AbortController();
            collectAbortCtrl = ctrl;
            syncCollectButtons();
            setPanelStatus('开始采集并准备下载…', false, 1);
            (async () => {
                try {
                    const assetMode = State.includeOtherFiles ? 'all' : 'images';
                    const archive = await buildCurrentArchive(
                        { assetMode, signal: ctrl.signal },
                        (text, pct) => setPanelStatus(text, false, pct)
                    );
                    if (ctrl.signal.aborted) throw makeAbortError();
                    const filename = makeDefaultFilename(archive);
                    Utils.downloadJSON(JSON.stringify(archive), filename);
                    const recs = Object.values(archive.assets || {});
                    const embeddedCount = recs.filter((r) => r && r.status === 'embedded').length;
                    const skippedCount = recs.filter((r) => r && r.status === 'skipped').length;
                    setPanelStatus(`已下载 ${filename}（内嵌 ${embeddedCount} 项${skippedCount ? ` · 按需跳过 ${skippedCount} 项` : ''}）`, false, 100);
                } catch (err) {
                    if (isAbortError(err) || ctrl.signal.aborted) {
                        setPanelStatus('已取消下载', false, 0);
                    } else {
                        setPanelStatus(formatErrorMessage(err), true);
                    }
                } finally {
                    if (collectAbortCtrl === ctrl) collectAbortCtrl = null;
                    syncCollectButtons();
                }
            })();
        }

        function createPanel() {
            if (!State.platform) return false;
            clearUiTimers();
            if (dockResizeObserver) { try { dockResizeObserver.disconnect(); } catch (_) {} }
            dockResizeObserver = null;
            dockObservedTargets = [];
            const existing = document.getElementById('chat-archive-controls');
            if (existing) existing.remove();

            const container = document.createElement('div');
            container.id = 'chat-archive-controls';
            container.style.cssText = 'position:fixed;left:0;top:0;width:32px;height:32px;z-index:2147483647;display:block;margin:0;padding:0;background:transparent;overflow:visible;';
            const shadow = container.attachShadow({ mode: 'open' });
            const styleEl = document.createElement('style');
            styleEl.textContent = SHADOW_CSS;
            shadow.appendChild(styleEl);

            const wrapEl = document.createElement('div');
            wrapEl.className = 'ca-wrap';
            shadow.appendChild(wrapEl);

            const earClip = document.createElement('div');
            earClip.className = 'ca-ear-clip';
            wrapEl.appendChild(earClip);

            const toggle = document.createElement('button');
            toggle.type = 'button';
            toggle.id = 'chat-archive-toggle';
            toggle.title = '点击直接预览对话（悬停展开更多选项）';
            toggle.setAttribute('aria-label', 'Chat Archive 菜单');
            safeSetInnerHTML(toggle, archiveBoxIcon);
            earClip.appendChild(toggle);

            const panel = document.createElement('div');
            panel.id = 'chat-archive-panel';
            const previewIcon = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 4h6v6M20 4l-9 9M19 13v6a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1h6"/></svg>';
            const docIcon = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 3H6a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8Z"/><path d="M14 3v5h5M9 13h6M9 17h4"/></svg>';
            const dlIcon = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 4v11M7.5 11.5 12 16l4.5-4.5M4 20h16"/></svg>';
            const gearIcon = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82.33l.06.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>';
            const codeIcon = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m8 7-5 5 5 5M16 7l5 5-5 5M13.5 5l-3 14"/></svg>';
            safeSetInnerHTML(panel, `
                <div class="ca-row-main">
                    <button type="button" class="ca-main-btn ca-btn-primary" data-role="preview" title="预览对话：秒开文字并自动加载对话图片（勾选含文件则连同大附件一起加载）">${previewIcon}<span class="ca-btn-label">预览对话</span></button>
                    <button type="button" class="ca-main-btn ca-btn-secondary" data-role="preview-text-only" title="0 后台附件请求，纯文字秒开（图片与文件可在工作台按需加载）">${docIcon}<span>纯文字</span></button>
                </div>
                <div class="ca-row-tools">
                    <button type="button" class="ca-tool-btn" data-role="download" title="下载 JSON 归档文件">${dlIcon}<span>JSON</span></button>
                    <label class="ca-inline-toggle" title="勾选后一并下载非图片大附件（.zip / .pdf / 文档等）；未勾选时默认仅自动加载对话图片"><input type="checkbox" data-role="include-assets"><span>含文件</span></label>
                    <button type="button" class="ca-icon-btn" data-role="toggle-advanced" aria-expanded="false" title="高级设置" aria-label="高级设置">${gearIcon}</button>
                </div>
                <div class="ca-status-wrap" hidden>
                    <div class="ca-status" data-role="status">就绪</div>
                    <div class="ca-progress-track"><div class="ca-progress-bar" data-role="progress-bar"></div></div>
                    <button type="button" class="ca-btn-cancel" data-role="cancel" hidden>取消</button>
                </div>
                <details class="ca-details" data-role="advanced-details">
                    <summary>连接与高级设置</summary>
                    <div class="ca-dock-seg" role="group" aria-label="停靠位置">
                        <button type="button" data-dock-value="composer-right">输入框右</button>
                        <button type="button" data-dock-value="composer-left">输入框左</button>
                        <button type="button" data-dock-value="screen-right">屏幕右缘</button>
                    </div>
                    <label class="ca-label">工作台地址（Viewer URL）</label>
                    <input type="text" class="ca-input" data-role="viewer-url" placeholder="https://sgndai.github.io/chat-archive/" spellcheck="false" aria-label="工作台地址 Viewer URL">
                    <div data-role="chatgpt-workspace-wrap" class="ca-field-block">
                        <label class="ca-row"><span>团队空间（ChatGPT-Account-Id）</span><input type="checkbox" data-role="team-mode"></label>
                        <div data-role="workspace-id-wrap" style="display:none;">
                            <label class="ca-label">工作区 ID</label>
                            <input type="text" class="ca-input" data-role="workspace-id" placeholder="输入 ChatGPT-Account-Id" spellcheck="false">
                        </div>
                    </div>
                    <button type="button" class="ca-main-btn ca-btn-secondary" data-role="download-clean-dom" style="width:100%;font-size:11.5px;margin-top:8px;">${codeIcon}<span>精简排障 DOM (.txt)</span></button>
                    <small style="display:block;font-weight:400;opacity:0.82;line-height:1.35;color:var(--ca-muted);margin-top:4px">仅提取主对话区结构，剔除字体/样式/侧边栏与账号信息</small>
                </details>
            `);
            wrapEl.appendChild(panel);

            activeHost = container;
            activeShadowRoot = shadow;
            document.body.appendChild(container);
            State.isPanelPinned = false;
            statusVisibleUntil = 0;
            lastStatusIsError = false;
            applyHostAppearance();

            if (!hostThemeObserver && typeof MutationObserver === 'function') {
                hostThemeObserver = new MutationObserver(() => applyHostAppearance());
                hostThemeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style', 'data-theme'] });
                if (document.body) hostThemeObserver.observe(document.body, { attributes: true, attributeFilter: ['class', 'style', 'data-theme'] });
            }

            const q = (sel) => panel.querySelector(sel);
            const includeCb = q('[data-role="include-assets"]');
            includeCb.checked = State.includeOtherFiles;
            includeCb.addEventListener('change', () => {
                State.includeOtherFiles = Boolean(includeCb.checked);
                State.includeAssets = State.includeOtherFiles;
                gmSetPref(LS_KEYS.includeOtherFiles, State.includeOtherFiles);
            });

            const advDetails = q('[data-role="advanced-details"]');
            const advBtn = q('[data-role="toggle-advanced"]');
            advBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                advDetails.open = !advDetails.open;
                advBtn.setAttribute('aria-expanded', String(advDetails.open));
                advBtn.classList.toggle('active', advDetails.open);
                if (!advDetails.open) {
                    setTimeout(() => {
                        if (activeHost === container && !hostPointerInside && canAutoClosePanel()) setPanelOpen(false);
                    }, 200);
                }
            });
            panel.addEventListener('focusout', () => {
                setTimeout(() => {
                    if (activeHost === container && !hostPointerInside && canAutoClosePanel()) setPanelOpen(false);
                }, 200);
            });

            const dockBtns = Array.from(panel.querySelectorAll('[data-dock-value]'));
            const syncDockSegButtons = () => {
                for (const b of dockBtns) b.classList.toggle('active', b.dataset.dockValue === State.dockMode);
            };
            syncDockSegButtons();
            for (const b of dockBtns) {
                b.addEventListener('click', (e) => {
                    e.stopPropagation();
                    const val = b.dataset.dockValue;
                    if (!DOCK_MODES.includes(val)) return;
                    State.dockMode = val;
                    gmSetPref(LS_KEYS.dockMode, val);
                    syncDockSegButtons();
                    refreshDockPosition();
                });
            }

            const wsWrap = q('[data-role="chatgpt-workspace-wrap"]');
            const wsIdWrap = q('[data-role="workspace-id-wrap"]');
            const teamCb = q('[data-role="team-mode"]');
            const wsIdInput = q('[data-role="workspace-id"]');
            wsWrap.style.display = State.platform === 'chatgpt' ? 'block' : 'none';
            teamCb.checked = State.workspaceType === 'team';
            wsIdWrap.style.display = teamCb.checked ? 'block' : 'none';
            wsIdInput.value = State.workspaceId;
            teamCb.addEventListener('change', () => {
                State.workspaceType = teamCb.checked ? 'team' : 'personal';
                localStorage.setItem(LS_KEYS.workspaceType, State.workspaceType);
                wsIdWrap.style.display = teamCb.checked ? 'block' : 'none';
            });
            wsIdInput.addEventListener('change', () => {
                State.workspaceId = wsIdInput.value.trim();
                localStorage.setItem(LS_KEYS.workspaceId, State.workspaceId);
            });

            const urlInput = q('[data-role="viewer-url"]');
            urlInput.value = State.viewerUrl;
            const persistViewerUrl = () => {
                const v = urlInput.value.trim() || DEFAULT_VIEWER_URL;
                State.viewerUrl = v;
                urlInput.value = v;
                gmSetPref(LS_KEYS.viewerUrl, v);
            };
            urlInput.addEventListener('change', persistViewerUrl);
            urlInput.addEventListener('blur', persistViewerUrl);

            syncCollectButtons();
            q('[data-role="preview"]').addEventListener('click', () => onPreviewClicked());
            q('[data-role="preview-text-only"]').addEventListener('click', () => onPreviewClicked({ assetMode: 'none' }));
            q('[data-role="download-clean-dom"]').addEventListener('click', () => {
                try {
                    const content = buildCleanDebugDomSnapshot(document, State.platform, location.href);
                    const m = String(location.href || '').match(/\/(?:app|c)\/([a-zA-Z0-9_-]+)/);
                    const cid = m ? m[1] : '';
                    const plat = String(State.platform || 'other').replace(/[^a-z]/gi, '') || 'other';
                    const filename = `${plat}_clean_dom_${cid || Date.now()}.txt`;
                    Utils.downloadBlob(new Blob([content], { type: 'text/plain;charset=utf-8' }), filename);
                    const kb = (new Blob([content]).size / 1024).toFixed(1);
                    setPanelStatus(`已下载精简排障 DOM（${filename}，约 ${kb} KB）`, false, 100);
                } catch (err) {
                    setPanelStatus('导出精简 DOM 失败：' + (err && err.message ? err.message : String(err)), true);
                }
            });
            q('[data-role="cancel"]').addEventListener('click', (e) => {
                e.stopPropagation();
                if (collectAbortCtrl) {
                    try { collectAbortCtrl.abort(); } catch (_) {}
                    setPanelStatus('正在取消采集…', false);
                }
            });
            q('[data-role="download"]').addEventListener('click', (e) => { e.stopPropagation(); onDownloadClicked(); });

            const onHostEnter = () => {
                hostPointerInside = true;
                if (hoverCloseTimer) { clearTimeout(hoverCloseTimer); hoverCloseTimer = null; }
                if (container.classList.contains('chat-archive-open')) return;
                if (hoverOpenTimer) clearTimeout(hoverOpenTimer);
                hoverOpenTimer = setTimeout(() => {
                    hoverOpenTimer = null;
                    if (activeHost === container && !container.classList.contains('chat-archive-open')) setPanelOpen(true);
                }, 45);
            };
            const onHostLeave = () => {
                hostPointerInside = false;
                if (hoverOpenTimer) { clearTimeout(hoverOpenTimer); hoverOpenTimer = null; }
                if (hoverCloseTimer) clearTimeout(hoverCloseTimer);
                hoverCloseTimer = setTimeout(() => {
                    hoverCloseTimer = null;
                    if (activeHost === container && container.classList.contains('chat-archive-open') && canAutoClosePanel()) {
                        setPanelOpen(false);
                    }
                }, 200);
            };
            container.addEventListener('pointerenter', onHostEnter);
            container.addEventListener('mouseenter', onHostEnter);
            container.addEventListener('pointerleave', onHostLeave);
            container.addEventListener('mouseleave', onHostLeave);

            toggle.addEventListener('click', (e) => {
                e.stopPropagation();
                if (hoverOpenTimer) { clearTimeout(hoverOpenTimer); hoverOpenTimer = null; }
                if (collectAbortCtrl) {
                    setPanelOpen(true);
                    if (activeTwoStage && activeTwoStage.viewerWin && !activeTwoStage.viewerWin.closed) {
                        try { activeTwoStage.viewerWin.focus(); } catch (_) {}
                    }
                    return;
                }
                setPanelOpen(true);
                onPreviewClicked();
            });

            if (!State.docOutsidePinBound) {
                State.docOutsidePinBound = true;
                document.addEventListener('pointerdown', (e) => {
                    if (!activeHost) return;
                    const path = typeof e.composedPath === 'function' ? e.composedPath() : [];
                    if (path.includes(activeHost) || e.target === activeHost || (activeHost.contains && activeHost.contains(e.target))) return;
                    if (activeHost.classList.contains('chat-archive-open')) setPanelOpen(false, { pinned: false });
                }, true);
            }

            if (typeof window.ResizeObserver === 'function') {
                dockResizeObserver = new window.ResizeObserver(() => scheduleDockPosition());
                dockObservedTargets = [document.documentElement];
                dockResizeObserver.observe(document.documentElement);
            }
            if (!State.ballResizeBound) {
                State.ballResizeBound = true;
                window.addEventListener('resize', () => { scheduleDockPosition(); });
            }

            refreshDockPosition();
            scheduleDockPosition();
            State.panelInjected = true;
            return true;
        }

        function startKeepAlive() {
            let timer = null;
            const check = () => {
                scheduleDockPosition();
                clearTimeout(timer);
                timer = setTimeout(() => {
                    if (!document.body) return;
                    const hostInDom = activeHost && activeHost.isConnected;
                    if (!hostInDom) {
                        activeHost = null;
                        activeShadowRoot = null;
                        State.panelInjected = false;
                        createPanel();
                        return;
                    }
                    const platformNow = location.hostname.includes('gemini.google.com') ? 'gemini' : 'chatgpt';
                    if (platformNow !== State.platform || location.href !== State.lastKnownUrl) {
                        State.platform = platformNow;
                        State.lastKnownUrl = location.href;
                        State.chatgptAccessToken = null;
                        createPanel();
                    }
                    scheduleDockPosition();
                }, 500);
            };
            new MutationObserver(check).observe(document.body, { childList: true, subtree: true });
            window.addEventListener('popstate', check);
        }


        installFetchHook(window);
        if (pw && pw !== window) installFetchHook(pw);

        const bootPanel = () => {
            if (!document.body) {
                document.addEventListener('DOMContentLoaded', bootPanel, { once: true });
                return;
            }
            createPanel();
            startKeepAlive();
        };
        bootPanel();
    }

    if (typeof window !== 'undefined' && typeof document !== 'undefined' &&
        typeof document.location !== 'undefined' && /^https?:$/.test(document.location.protocol)) {
        startUserscript();
    }

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = {
            PAGE_SIZE,
            CONCURRENCY,
            DEFAULT_VIEWER_URL,
            FILE_ENDPOINT_TEMPLATES,
            AssetStore,
            getAssetFingerprint,
            isTextAsset,
            buildEmbeddedAssetRecord,
            buildFailedAssetRecord,
            buildPendingAssetRecord,
            buildSkippedAssetRecord,
            isImageAssetJob,
            prioritizeTwoStageJobs,
            resolveAssetMode,
            validateDownloadedAssetBytes,
            buildGeminiCandidateUrls,
            collectGeminiDomImageHints,
            attachGeminiCandidateUrls,
            computeDockLayout,
            computeDockGeometry: computeDockLayout,
            findVisibleComposerAnchor,
            getGeminiCodeGeneratedFileRefs,
            planGeminiAssetJobs,
            resolveMimeType,
            sniffMimeType,
            extractGmResponseBytes,
            bytesToBase64,
            base64ToBytes,
            stripFilePointerPrefix,
            mapWithConcurrency,
            parseGeminiLocation,
            buildHnvqhbBody,
            extractBalancedJsonSlice,
            parseBatchexecuteEnvelope,
            isGeminiTurn,
            getGeminiTurnsFromPageInner,
            collectGeminiTurnsFromPages,
            getGeminiCandidateList,
            extractGeminiThinking,
            normalizeLh3OriginalUrl,
            toLh3FullResUrl,
            toLh3PreviewUrl,
            buildBinaryEmbeddedRecord,
            extractVoyagerDomHighlights,
            normalizeHighlightColor,
            candidateVariantKind,
            candidateHostStrategy,
            isGeminiGgPrivateUrl,
            isGeminiGgCookiePathUrl,
            GEMINI_STREAM_CONCURRENCY,
            prioritizePendingJobsInPlace,
            isGeminiGeneratedImageLeaf,
            extractGeminiGeneratedImages,
            getGeminiUserAttachmentRefs,
            computeGeminiTitle,
            clampBallPosition,
            isGenericGeminiTitle,
            ASSET_TIMEOUT_MS,
            GEMINI_PAGE_TIMEOUT_MS,
            makeAbortError,
            isAbortError,
            sleepAbortable,
            runWithTimeoutRetry,
            resolveHostTheme,
            buildCleanDebugDomSnapshot
        };
    }
})();

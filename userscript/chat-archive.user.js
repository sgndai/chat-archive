// ==UserScript==
// @name         Chat Archive Exporter (ChatGPT / Gemini)
// @name:zh-CN   AI 对话单文件归档导出（ChatGPT / Gemini）
// @namespace    https://github.com/local/chat-archive
// @version      1.2.4
// @description  将 ChatGPT 与 Gemini 对话后台静默同步到工作台，支持聊天页直下纯文本/带图 Markdown、全量 ZIP 与 JSON 归档。
// @author       local
// @match        https://chatgpt.com/*
// @match        https://chat.openai.com/*
// @match        https://gemini.google.com/*
// @match        https://sgndai.github.io/chat-archive/*
// @match        http://localhost:*/*
// @match        http://127.0.0.1:*/*
// @grant        GM_xmlhttpRequest
// @grant        GM_addStyle
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_openInTab
// @grant        GM_addValueChangeListener
// @grant        GM_removeValueChangeListener
// @grant        GM_deleteValue
// @grant        GM_listValues
// @grant        GM_notification
// @grant        window.focus
// @grant        unsafeWindow
// @require      https://sgndai.github.io/chat-archive/vendor/jszip.min.js
// @require      https://sgndai.github.io/chat-archive/content-normalizer.js?v=20270113
// @require      https://sgndai.github.io/chat-archive/adapters.js?v=20270113
// @require      https://sgndai.github.io/chat-archive/markdown-builder.js?v=20270113
// @connect      contribution.usercontent.google.com
// @connect      usercontent.google.com
// @connect      googleusercontent.com
// @connect      lh3.googleusercontent.com
// @connect      lh3.google.com
// @connect      accounts.google.com
// @connect      gstatic.com
// @connect      storage.googleapis.com
// @connect      google.com
// @connect      files.oaiusercontent.com
// @connect      oaiusercontent.com
// @connect      oaistatic.com
// @connect      chatgpt.com
// @run-at       document-start
// @license      MIT
// ==/UserScript==

(function () {
    'use strict';

    const PAGE_SIZE = 100;
    const DEFAULT_VIEWER_URL = 'https://sgndai.github.io/chat-archive/';
    const CONCURRENCY = 6;
    const GEMINI_STREAM_CONCURRENCY = 2;
    const MAX_GEMINI_PAGES = 200;
    const ASSET_TIMEOUT_MS = 25000;
    const GEMINI_PAGE_TIMEOUT_MS = 20000;
    const MAX_AUTO_TEXT_BYTES = 5 * 1024 * 1024;

    const LS_KEYS = {
        dockMode: 'chatArchive.dockMode.v1',
        viewerUrl: 'chatArchive.viewerUrl',
        workspaceId: 'chatArchive.workspaceId'
    };

    const TEXT_EXTENSIONS = new Set([
        '.txt', '.md', '.markdown', '.json', '.jsonl', '.csv', '.tsv', '.py',
        '.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.html', '.htm', '.css', '.scss', '.less',
        '.xml', '.yaml', '.yml', '.toml', '.ini', '.cfg', '.conf', '.env', '.sql', '.sh', '.bash', '.zsh', '.ps1', '.bat',
        '.tex', '.c', '.cpp', '.cc', '.h', '.hpp', '.java', '.kt', '.swift', '.rs', '.go', '.rb', '.php', '.lua', '.r', '.vue', '.svelte', '.log'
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
    // Pure helpers
    // ---------------------------------------------------------------------

    function getExtension(filename) {
        const m = String(filename || '').toLowerCase().match(/\.[a-z0-9]{1,10}(?:$|[?#])/);
        return m ? m[0].replace(/[?#]/g, '') : '';
    }

    function isTextAsset(mime, filename) {
        const m = String(mime || '').toLowerCase();
        if (m.startsWith('text/') || /json|xml|javascript|x-sh|csv/.test(m)) return true;
        return TEXT_EXTENSIONS.has(getExtension(filename));
    }

    function isAutoFetchTextJob(job, mimeOverride = '') {
        if (!job) return false;
        const mime = mimeOverride || job.mime || job.mimeType || '';
        const fn = job.filename || '';
        return isTextAsset(mime, fn) && !(Number(job.sizeBytes) > MAX_AUTO_TEXT_BYTES);
    }

    function extractKnownSizeBytes(obj) {
        if (!obj || typeof obj !== 'object') return 0;
        for (const k of ['size_bytes', 'sizeBytes', 'file_size', 'byte_size', 'size']) {
            const n = Number(obj[k]);
            if (Number.isFinite(n) && n > 0) return Math.round(n);
        }
        return 0;
    }

    function isOversizeTextPayload(byteLength, job, mimeType = '') {
        if (!byteLength || byteLength <= MAX_AUTO_TEXT_BYTES) return false;
        const mime = mimeType || job?.mime || job?.mimeType || '';
        if (String(mime).toLowerCase().startsWith('image/') || isImageAssetJob(job)) return false;
        return isTextAsset(mime, job?.filename);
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

    const AUTHORIZED_HOSTS_KEY = 'chatArchive.authorizedHosts.v1';
    let authorizedHostsMem = null;
    function readAuthorizedHostsMap() {
        if (authorizedHostsMem) return authorizedHostsMem;
        let map = {};
        try {
            if (typeof GM_getValue === 'function') {
                const raw = GM_getValue(AUTHORIZED_HOSTS_KEY, {});
                if (raw && typeof raw === 'string') { try { map = JSON.parse(raw) || {}; } catch (_) { map = {}; } }
                else if (raw && typeof raw === 'object') map = { ...raw };
            }
        } catch (_) {}
        authorizedHostsMem = map && typeof map === 'object' ? map : {};
        return authorizedHostsMem;
    }
    function isHostAuthorized(host) {
        if (!host) return false;
        const map = readAuthorizedHostsMap();
        return Boolean(map[String(host).toLowerCase()]);
    }
    function markHostAuthorized(host) {
        if (!host) return;
        try {
            const map = readAuthorizedHostsMap();
            const key = String(host).toLowerCase();
            if (map[key]) return;
            map[key] = Date.now();
            if (typeof GM_setValue === 'function') GM_setValue(AUTHORIZED_HOSTS_KEY, map);
        } catch (_) {}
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
        if (resp && typeof resp === 'object' && typeof resp.size === 'number' && typeof resp.slice === 'function') {
            if (resp.size === 0) return Promise.resolve(new Uint8Array(0));
            const readViaFileReader = (blob) => new Promise((resolve, reject) => {
                const ctors = [];
                if (typeof FileReader !== 'undefined') ctors.push(FileReader);
                try {
                    const w = typeof pw !== 'undefined' ? pw : (typeof unsafeWindow !== 'undefined' ? unsafeWindow : null);
                    if (w && typeof w.FileReader === 'function' && !ctors.includes(w.FileReader)) ctors.push(w.FileReader);
                } catch (_) {}
                const tryAt = (idx) => {
                    if (idx >= ctors.length) { reject(new Error('FileReader 读取 Blob 失败')); return; }
                    try {
                        const fr = new ctors[idx]();
                        fr.onload = () => {
                            try {
                                const b64 = String(fr.result || '');
                                const bytes = base64ToBytes(b64);
                                if (bytes.byteLength > 0 || blob.size === 0) resolve(bytes);
                                else tryAt(idx + 1);
                            } catch (e) { tryAt(idx + 1); }
                        };
                        fr.onerror = () => tryAt(idx + 1);
                        fr.onabort = () => tryAt(idx + 1);
                        fr.readAsDataURL(blob);
                    } catch (_) { tryAt(idx + 1); }
                };
                tryAt(0);
            });
            const tryArrayBuffer = async () => {
                try {
                    if (typeof resp.arrayBuffer !== 'function') return null;
                    const ab = await resp.arrayBuffer();
                    const out = new Uint8Array(ab.byteLength || 0);
                    if (out.byteLength) out.set(new Uint8Array(ab));
                    return out.byteLength > 0 ? out : null;
                } catch (_) { return null; }
            };
            return tryArrayBuffer().then((u8) => (u8 ? u8 : readViaFileReader(resp))).catch(() => {
                if (typeof responseText === 'string' && responseText.length > 0) return fromBinaryString(responseText);
                return new Uint8Array(0);
            });
        }
        try {
            if (resp && typeof resp.arrayBuffer === 'function') {
                return Promise.resolve(resp.arrayBuffer()).then((ab) => new Uint8Array(ab));
            }
            if (Object.prototype.toString.call(resp) === '[object ArrayBuffer]' ||
                (resp && typeof resp === 'object' && typeof resp.byteLength === 'number' && !('byteOffset' in resp))) {
                const u8 = new Uint8Array(resp);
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
            size: Number(job.sizeBytes) || 0,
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
            if (a.order !== b.order) return a.order - b.order;
            return a.idx - b.idx;
        }).map((x) => x.job);
    }

    function isSameOriginResourceUrl(u) {
        try { return new URL(u, location.origin).origin === location.origin; } catch (_) { return false; }
    }

    function resolveAssetMode(opts = {}, fallback = 'images') {
        const m = opts.assetMode;
        if (m === 'all' || m === 'images' || m === 'none') return m;
        return fallback;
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

    const LH3_FIFE_TAIL_RE = /=(?:s\d+|w\d+|h\d+|c|p|n|k|rj|rw|no|v\d|d)(?:-[a-z0-9_]+)*$/i;

    function isLh3HostName(hostname) {
        const h = String(hostname || '').toLowerCase();
        return h === 'lh3.google.com' || h === 'lh3.googleusercontent.com';
    }

    const GEMINI_GG_PATH_RE = /^(?:\/u\/\d+)?\/(?:rd-)?gg(?:-[a-z0-9]+|mp)?\//i;

    function isGeminiGgPrivateUrl(url) {
        try {
            const u = new URL(url);
            return isLh3HostName(u.hostname) && GEMINI_GG_PATH_RE.test(u.pathname);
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
        return typeof raw === 'string' ? raw : '';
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
                    sizeBytes: extractKnownSizeBytes(A),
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
                    if (url) out.push({ tag, filename, mime, url, origin: 'assistant_generated', sizeBytes: extractKnownSizeBytes(meta), isImage: (mime || '').startsWith('image/') });
                }
                return;
            }
            for (const child of node) visit(child, depth + 1);
        };
        if (Array.isArray(cand?.[12])) for (const item of cand[12]) visit(item, 0);
        return out;
    }

    function planGeminiAssetJobs(allTurnsOldestFirst, modeOrBool = true, originBase = 'https://gemini.google.com', warnings = null) {
        const totalTurns = (allTurnsOldestFirst || []).length;
        const rawJobs = [];
        (allTurnsOldestFirst || []).forEach((T, turnIdx) => {
            const responseId = T?.[0]?.[1];
            if (!responseId) return;
            const userRef = `user:${responseId}`;
            let userImgSeq = 0;
            for (const att of getGeminiUserAttachmentRefs(T, originBase, warnings)) {
                const uImg = Boolean(att.isImage || isImageAssetJob(att));
                rawJobs.push({ ...att, turnIndex: turnIdx, totalTurns, turnRole: 'user', ...(uImg ? { intraRoleImageIndex: userImgSeq++ } : {}), messageRef: userRef });
            }
            let assistantImgSeq = 0;
            for (const cand of getGeminiCandidateList(T)) {
                const candRef = `cand:${responseId}:${cand[0]}`;
                for (const img of extractGeminiGeneratedImages(cand)) {
                    rawJobs.push({ ...img, turnIndex: turnIdx, totalTurns, turnRole: 'assistant', intraRoleImageIndex: assistantImgSeq++, origin: 'assistant_generated', messageRef: candRef });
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
                if (Number(job.sizeBytes) > 0 && !prev.sizeBytes) prev.sizeBytes = Number(job.sizeBytes);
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
                    sizeBytes: Number(job.sizeBytes) || 0,
                    isImage: Boolean(job.isImage),
                    turnIndex: Number.isFinite(job.turnIndex) ? job.turnIndex : 0,
                    totalTurns,
                    turnRole: job.turnRole || '',
                    intraRoleImageIndex: Number.isInteger(job.intraRoleImageIndex) ? job.intraRoleImageIndex : -1,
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

        if (modeOrBool === false) return { jobs: [], pendingAssets: {}, allJobs };

        const mode = typeof modeOrBool === 'string' && ['all', 'images', 'none'].includes(modeOrBool) ? modeOrBool : 'all';
        const jobs = [];
        const pendingAssets = {};
        for (const job of allJobs) {
            const runThis = mode === 'all' || (mode === 'images' && (job.isImage || isAutoFetchTextJob(job)));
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
        const targetTail = env.fullRes ? '=s0' : '=w800';

        const out = [];
        const seen = new Set();
        const push = (rawU) => {
            if (typeof rawU !== 'string' || !rawU) return;
            const full = rawU.startsWith('/') ? `${originBase}${rawU}` : rawU;
            if (!/^https?:\/\//i.test(full) || seen.has(full)) return;
            seen.add(full);
            out.push(full);
        };
        let rawPathname = '';
        for (const raw of [job.rawUrl, job.url, env.domUrl]) {
            if (typeof raw !== 'string' || !raw) continue;
            try {
                const u = new URL(raw, originBase);
                if (isLh3HostName(u.hostname)) { rawPathname = u.pathname; break; }
            } catch (_) {}
        }
        const noAcctP = rawPathname.replace(LH3_FIFE_TAIL_RE, '').replace(/^\/u\/\d+(?=\/)/i, '');

        const nonLh3Urls = [];
        const pushNonLh3 = (full) => {
            if (nonLh3Urls.includes(full)) return;
            nonLh3Urls.push(full);
            push(full);
        };
        for (const raw of [job.downloadUrl, job.url, job.rawUrl]) {
            if (typeof raw !== 'string' || !/^https?:\/\//i.test(raw)) continue;
            try {
                const u = new URL(raw, originBase);
                if (isLh3HostName(u.hostname)) continue;
                pushNonLh3(u.toString());
                const h = u.hostname.toLowerCase();
                if ((h === 'contribution.usercontent.google.com' || h === 'usercontent.google.com') && !u.searchParams.has('authuser') && acctNum) {
                    u.searchParams.set('authuser', acctNum);
                    pushNonLh3(u.toString());
                }
            } catch (_) {}
        }

        const hasLh3Url = Boolean(noAcctP) || [job.rawUrl, job.url, env.domUrl].some((raw) => {
            try { return isLh3HostName(new URL(raw, originBase).hostname); } catch (_) { return false; }
        });
        if (!hasLh3Url) return nonLh3Urls.slice();

        let domIsGgPrivate = false;
        try { domIsGgPrivate = Boolean(env.domUrl) && GEMINI_GG_PATH_RE.test(new URL(env.domUrl, originBase).pathname); } catch (_) {}
        const isGgPrivate = GEMINI_GG_PATH_RE.test(noAcctP) || domIsGgPrivate;
        const domGoogleUrl = (() => {
            try {
                if (!env.domUrl || !isLh3HostName(new URL(env.domUrl, originBase).hostname)) return '';
                return toLh3GoogleComUrl(env.domUrl);
            } catch (_) { return ''; }
        })();
        const pushAcctVariant = (baseUrl) => {
            if (!baseUrl || !acctNum) return;
            try {
                const u = new URL(baseUrl);
                if (u.pathname.includes(`/u/${acctNum}`)) return;
                u.pathname = `/u/${acctNum}${u.pathname.replace(/^\/u\/\d+(?=\/)/i, '')}`;
                push(u.toString());
            } catch (_) {}
        };

        if (domGoogleUrl && !env.fullRes) {
            push(domGoogleUrl);
            pushAcctVariant(domGoogleUrl);
            if (noAcctP) {
                push(`https://lh3.google.com${noAcctP}`);
                if (acctNum) push(`https://lh3.google.com/u/${acctNum}${noAcctP}`);
                push(`https://lh3.google.com${noAcctP}${targetTail}`);
                if (acctNum) push(`https://lh3.google.com/u/${acctNum}${noAcctP}${targetTail}`);
            }
        } else if (domGoogleUrl && env.fullRes) {
            const domS0 = toLh3FullResUrl(domGoogleUrl);
            push(domS0);
            pushAcctVariant(domS0);
            if (noAcctP) {
                push(`https://lh3.google.com${noAcctP}=s0`);
                if (acctNum) push(`https://lh3.google.com/u/${acctNum}${noAcctP}=s0`);
            }
            push(domGoogleUrl);
            pushAcctVariant(domGoogleUrl);
        } else if (noAcctP) {
            if (acctNum) push(`https://lh3.google.com/u/${acctNum}${noAcctP}${targetTail}`);
            push(`https://lh3.google.com${noAcctP}${targetTail}`);
            push(`https://lh3.google.com${noAcctP}`);
            if (acctNum) push(`https://lh3.google.com/u/${acctNum}${noAcctP}`);
        }

        for (const u of nonLh3Urls) push(u);

        if (!isGgPrivate && noAcctP) {
            push(`https://lh3.googleusercontent.com${noAcctP}${targetTail}`);
            push(`https://lh3.googleusercontent.com${noAcctP}`);
        }

        return out;
    }

    function collectGeminiDomImageHints(doc) {
        if (!doc || typeof doc.querySelectorAll !== 'function') return { flatHints: [], userTurnImgs: [], modelTurnImgs: [] };
        try {
            for (const img of doc.querySelectorAll('user-query img, model-response img')) {
                if (img && img.loading === 'lazy') { try { img.loading = 'eager'; } catch (_) {} }
            }
        } catch (_) {}
        const makeHint = (img) => {
            const url = (img && (img.currentSrc || img.getAttribute('src') || img.src || img.getAttribute('data-src'))) || '';
            if (!/^https:\/\/lh3\.google/i.test(url)) return null;
            try {
                const p = new URL(url).pathname.replace(/^\/u\/\d+(?=\/)/i, '');
                if (p.startsWith('/a/') || p.startsWith('/ogw/')) return null;
            } catch (_) { return null; }
            const alt = String(img.getAttribute('alt') || '').trim();
            let ariaName = '';
            const holder = (typeof img.closest === 'function' && img.closest('button')) ||
                (img.parentElement && typeof img.parentElement.querySelector === 'function' ? img.parentElement.querySelector('button[aria-label]') : null) ||
                (img.parentElement && img.parentElement.parentElement && typeof img.parentElement.parentElement.querySelector === 'function' ? img.parentElement.parentElement.querySelector('button[aria-label]') : null);
            if (holder) ariaName = String(holder.getAttribute('aria-label') || '').trim();
            return { url, alt, ariaName, img, ready: Boolean(img.complete && img.naturalWidth > 0) };
        };
        const hintsFromRoot = (rootEl) => {
            const arr = [];
            if (!rootEl || typeof rootEl.querySelectorAll !== 'function') return arr;
            for (const img of rootEl.querySelectorAll('img')) {
                const h = makeHint(img);
                if (h) arr.push(h);
            }
            return arr;
        };
        const root = doc.querySelector('main') || doc.querySelector('chat-window') || doc;
        const userTurnImgs = Array.from(doc.querySelectorAll('user-query')).map((el) => hintsFromRoot(el));
        const modelTurnImgs = Array.from(doc.querySelectorAll('model-response')).map((el) => hintsFromRoot(el));
        return { flatHints: hintsFromRoot(root), userTurnImgs, modelTurnImgs };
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

    function matchGeminiDomImageHint(job, hintsBundle) {
        const flatHints = (hintsBundle && Array.isArray(hintsBundle.flatHints))
            ? hintsBundle.flatHints
            : (Array.isArray(hintsBundle) ? hintsBundle : []);
        if (flatHints.length) {
            const jobPaths = [job.rawUrl, job.url].map(geminiLh3BasePath).filter(Boolean);
            for (const h of flatHints) {
                const hp = geminiLh3BasePath(h.url);
                if (hp && jobPaths.some((jp) => jp === hp || jp.endsWith(hp.slice(hp.indexOf('.com') + 4)) || hp.endsWith(jp.slice(jp.indexOf('.com') + 4)))) return h;
            }
            const fname = String(job.filename || '').trim();
            if (fname && fname !== 'attachment') {
                for (const h of flatHints) {
                    if (h.alt === fname || h.ariaName === fname || (h.ariaName && h.ariaName.includes(fname))) return h;
                }
            }
        }
        if (job && Number.isFinite(Number(job.turnIndex)) && Number.isFinite(Number(job.totalTurns)) && Number.isInteger(job.intraRoleImageIndex) && job.intraRoleImageIndex >= 0) {
            const turnImgs = job.turnRole === 'user'
                ? (hintsBundle && Array.isArray(hintsBundle.userTurnImgs) ? hintsBundle.userTurnImgs : [])
                : (hintsBundle && Array.isArray(hintsBundle.modelTurnImgs) ? hintsBundle.modelTurnImgs : []);
            const domTurnIdx = Number(job.turnIndex) - (Number(job.totalTurns) - turnImgs.length);
            const inner = (domTurnIdx >= 0 && domTurnIdx < turnImgs.length) ? turnImgs[domTurnIdx] : null;
            const h = Array.isArray(inner) ? inner[job.intraRoleImageIndex] : null;
            if (h && h.url) {
                try {
                    const u = new URL(h.url);
                    const p = u.pathname.replace(/^\/u\/\d+(?=\/)/i, '');
                    if (p.startsWith('/gg/')) {
                        u.protocol = 'https:';
                        u.hostname = 'lh3.google.com';
                        u.port = '';
                        return { ...h, url: u.toString() };
                    }
                } catch (_) {}
            }
        }
        return null;
    }

    function attachGeminiCandidateUrls(allJobs, env = {}) {
        for (const job of allJobs || []) {
            const mergedEnv = { ...env };
            const hint = env.domHints ? matchGeminiDomImageHint(job, env.domHints) : null;
            if (!mergedEnv.domUrl && hint) mergedEnv.domUrl = hint.url;
            job.geminiEnv = mergedEnv;
            job.domImgHint = hint && hint.ready ? { url: hint.url, img: hint.img } : null;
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
        const t = String(text || '').replace(/\s+/g, ' ').trim().replace(/\s*[-–|]\s*(?:Google\s+)?Gemini\s*$/i, '').trim().toLowerCase();
        if (!t) return true;
        return /^(?:gemini|google\s+gemini|gemini\s+(?:chat|conversation)|(?:chat|conversation)\s+with\s+gemini|new\s+(?:chat|conversation)|untitled(?:\s+(?:chat|conversation))?|(?:(?:与|和)\s*gemini\s*(?:对话|聊天)|gemini\s*(?:对话|聊天)|(?:新|新建)\s*(?:对话|聊天)|新的(?:对话|聊天)|未命名(?:对话|聊天)|对话|聊天))$/.test(t);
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

    const DOCK_MODES = ['composer-right', 'composer-left'];
    const EAR_WIDTH = 32;
    const EAR_HEIGHT = 32;

    function computeDockLayout(opts = {}) {
        const requested = DOCK_MODES.includes(opts.dockMode) ? opts.dockMode : 'composer-right';
        const vw = Number.isFinite(opts.vw) && opts.vw > 0 ? opts.vw : 1280;
        const vh = Number.isFinite(opts.vh) && opts.vh > 0 ? opts.vh : 800;
        const anchor = opts.anchor || null;
        const fr = anchor && anchor.formRect;
        if (!fr) return null;
        const effective = requested;

        const rawTop = fr.height <= 68
            ? Math.round(fr.top + (fr.height - EAR_HEIGHT) / 2)
            : Math.round(fr.bottom - 12 - EAR_HEIGHT);
        const top = Math.min(Math.max(8, rawTop), Math.max(8, Math.round(vh) - EAR_HEIGHT - 8));
        if (effective === 'composer-left') {
            return {
                effectiveMode: effective,
                left: Math.max(8, Math.min(Math.round(fr.left - EAR_WIDTH - 10), Math.round(vw) - EAR_WIDTH - 8)),
                top,
                width: EAR_WIDTH,
                height: EAR_HEIGHT,
                radiusSide: 'circle',
                idleTransform: 'translateX(0)',
                panelDir: 'left',
                panelVdir: 'above'
            };
        }

        const left = Math.max(8, Math.min(Math.round(fr.right + 10), Math.round(vw) - EAR_WIDTH - 8));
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
            '.input-area-container',
            '.text-input-field',
            '.input-area',
            'rich-textarea',
            '[contenteditable="true"][role="textbox"]',
            'input-container'
        ];
        for (const sel of selectors) {
            const hit = firstShown(doc, sel, 160, 28);
            if (!hit) continue;
            let el = hit;
            if (sel === 'rich-textarea' || sel === '[contenteditable="true"][role="textbox"]') {
                const wrap = typeof hit.closest === 'function'
                    ? hit.closest('.input-area-container, .text-input-field, form, input-container')
                    : null;
                if (wrap && isShown(wrap, 160, 28)) el = wrap;
            }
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
    // Cross-tab GM bridge & background notification helpers
    // ---------------------------------------------------------------------

    const GM_BRIDGE_PREFIX = 'chatArchive.gmBridge.v1.';
    const GM_BRIDGE_CHUNK_CHARS = 1024 * 1024;
    const GM_BRIDGE_STALE_MS = 5 * 60 * 1000;

    function gmBridgeBellKey(dir, sessionId) {
        return `${GM_BRIDGE_PREFIX}bell.${dir}.${sessionId}`;
    }

    function gmBridgeSerialize(msg) {
        return JSON.stringify(msg);
    }

    function gmBridgeDeserialize(json) {
        return JSON.parse(json);
    }

    const gmBridgeWriteStates = new Map();

    function gmBridgePost(dir, sessionId, msg) {
        if (typeof GM_setValue !== 'function') return Promise.resolve(false);
        const chainKey = `${dir}:${sessionId}`;
        let st = gmBridgeWriteStates.get(chainKey);
        if (!st) {
            st = { tail: Promise.resolve(), nextSeq: 1 };
            gmBridgeWriteStates.set(chainKey, st);
        }
        const next = st.tail.then(async () => {
            try {
                const seq = st.nextSeq++;
                const json = gmBridgeSerialize(msg);
                const ts = Date.now();
                const qKey = `${GM_BRIDGE_PREFIX}q.${dir}.${sessionId}.${seq}`;
                let envelope;
                if (json.length <= GM_BRIDGE_CHUNK_CHARS) {
                    envelope = { ts, seq, json };
                } else {
                    const partKeys = [];
                    const partCount = Math.ceil(json.length / GM_BRIDGE_CHUNK_CHARS);
                    for (let i = 0; i < partCount; i++) {
                        const pk = `${GM_BRIDGE_PREFIX}part.${ts}.${sessionId}.${seq}.${i}`;
                        partKeys.push(pk);
                        await Promise.resolve(GM_setValue(pk, json.slice(i * GM_BRIDGE_CHUNK_CHARS, (i + 1) * GM_BRIDGE_CHUNK_CHARS)));
                    }
                    envelope = { ts, seq, partKeys };
                }
                await Promise.resolve(GM_setValue(qKey, envelope));
                await Promise.resolve(GM_setValue(gmBridgeBellKey(dir, sessionId), { lastSeq: seq, ts }));
                return true;
            } catch (_) { return false; }
        });
        st.tail = next.catch(() => false);
        return next;
    }

    function gmBridgeListen(dir, sessionId, handler) {
        if (typeof GM_addValueChangeListener !== 'function' || typeof GM_getValue !== 'function') return () => {};
        const bellKey = gmBridgeBellKey(dir, sessionId);
        let consumedSeq = 0;
        let stopped = false;
        const readAndDispatch = async (targetLastSeq) => {
            const target = Number(targetLastSeq);
            if (!Number.isFinite(target)) return;
            while (!stopped && consumedSeq < target) {
                const nextSeq = consumedSeq + 1;
                const qKey = `${GM_BRIDGE_PREFIX}q.${dir}.${sessionId}.${nextSeq}`;
                let entry = null;
                try { entry = await Promise.resolve(GM_getValue(qKey, null)); } catch (_) { break; }
                if (!entry || typeof entry !== 'object') break;
                let json = typeof entry.json === 'string' ? entry.json : '';
                if (!json && Array.isArray(entry.partKeys)) {
                    const parts = [];
                    let missingPart = false;
                    for (const pk of entry.partKeys) {
                        let pv = null;
                        try { pv = await Promise.resolve(GM_getValue(pk, null)); } catch (_) { pv = null; }
                        if (pv === null || pv === undefined) { missingPart = true; break; }
                        parts.push(String(pv));
                    }
                    if (missingPart) break;
                    json = parts.join('');
                }
                if (Array.isArray(entry.partKeys)) {
                    for (const pk of entry.partKeys) { try { await Promise.resolve(GM_deleteValue(pk)); } catch (_) {} }
                }
                try { await Promise.resolve(GM_deleteValue(qKey)); } catch (_) {}
                consumedSeq = nextSeq;
                if (!json) continue;
                let parsedMsg;
                try { parsedMsg = gmBridgeDeserialize(json); } catch (_) { continue; }
                await handler(parsedMsg);
            }
        };
        let dispatchChain = Promise.resolve();
        const enqueueBell = (bellVal) => {
            if (stopped || bellVal === null || bellVal === undefined) return;
            const targetLastSeq = typeof bellVal === 'object' ? bellVal.lastSeq : bellVal;
            dispatchChain = dispatchChain.then(() => readAndDispatch(targetLastSeq)).catch(() => {});
        };
        const listener = (_name, _oldVal, newVal) => { enqueueBell(newVal); };
        const listenerId = GM_addValueChangeListener(bellKey, listener);
        try {
            const current = GM_getValue(bellKey, null);
            if (current && typeof current.then === 'function') current.then((v) => enqueueBell(v)).catch(() => {});
            else enqueueBell(current);
        } catch (_) {}
        return () => {
            stopped = true;
            try {
                if (listenerId !== undefined && listenerId !== null && typeof GM_removeValueChangeListener === 'function') {
                    GM_removeValueChangeListener(listenerId);
                }
            } catch (_) {}
        };
    }

    async function gmBridgeSweepStaleKeys() {
        if (typeof GM_listValues !== 'function' || typeof GM_deleteValue !== 'function') return;
        try {
            const keys = await Promise.resolve(GM_listValues());
            const cutoff = Date.now() - GM_BRIDGE_STALE_MS;
            for (const k of keys || []) {
                if (typeof k !== 'string' || k.indexOf(GM_BRIDGE_PREFIX) !== 0) continue;
                if (k.indexOf(`${GM_BRIDGE_PREFIX}q.`) === 0 || k.indexOf(`${GM_BRIDGE_PREFIX}bell.`) === 0) {
                    try {
                        const v = typeof GM_getValue === 'function' ? await Promise.resolve(GM_getValue(k, null)) : null;
                        if (!v || typeof v.ts !== 'number' || v.ts < cutoff) await Promise.resolve(GM_deleteValue(k));
                    } catch (_) {}
                } else {
                    const m = k.match(/^chatArchive\.gmBridge\.v1\.part\.(\d+)\./);
                    if (m && Number(m[1]) < cutoff) { try { await Promise.resolve(GM_deleteValue(k)); } catch (_) {} }
                }
            }
        } catch (_) {}
    }

    let sharedAudioCtx = null;

    function unlockSharedAudioContext() {
        try {
            const AC = window.AudioContext || window.webkitAudioContext;
            if (!AC) return null;
            if (!sharedAudioCtx) sharedAudioCtx = new AC();
            if (sharedAudioCtx.state === 'suspended' && typeof sharedAudioCtx.resume === 'function') {
                try { const p = sharedAudioCtx.resume(); if (p && typeof p.catch === 'function') p.catch(() => {}); } catch (_) {}
            }
            const src = sharedAudioCtx.createBufferSource();
            src.buffer = sharedAudioCtx.createBuffer(1, 1, sharedAudioCtx.sampleRate || 44100);
            src.connect(sharedAudioCtx.destination);
            src.start(0);
            return sharedAudioCtx;
        } catch (_) { return null; }
    }

    function playReadyChimeSound() {
        try {
            const ctx = sharedAudioCtx || unlockSharedAudioContext();
            if (!ctx) return;
            const t0 = ctx.currentTime + 0.01;
            [[1046, 0, 0.12], [1318, 0.11, 0.13]].forEach(([freq, offset, dur]) => {
                const osc = ctx.createOscillator();
                const gain = ctx.createGain();
                osc.type = 'sine';
                osc.frequency.setValueAtTime(freq, t0 + offset);
                gain.gain.setValueAtTime(0.0001, t0 + offset);
                gain.gain.exponentialRampToValueAtTime(0.16, t0 + offset + 0.018);
                gain.gain.exponentialRampToValueAtTime(0.0001, t0 + offset + dur);
                osc.connect(gain);
                gain.connect(ctx.destination);
                osc.start(t0 + offset);
                osc.stop(t0 + offset + dur + 0.02);
            });
        } catch (_) {}
    }

    function startWorkbenchBridgeSession(sessionId) {
        let stopped = false;
        let appReady = false;
        let initialReceived = false;
        const pageQueue = [];
        gmBridgeSweepStaleKeys();

        const postToPage = (msg) => {
            const payload = Object.assign({}, msg, { __caBridgeInject: true, viaBridge: true });
            try { window.postMessage(payload, location.origin); } catch (_) {}
        };
        const deliverToPage = (item) => postToPage(item.msg);
        const handleSourceGm = (msg) => {
            if (stopped || !msg || typeof msg !== 'object') return;
            if (msg.type === 'CA_ACTIVATE_TAB') {
                if (msg.sessionId === sessionId) { try { window.focus(); } catch (_) {} }
                return;
            }
            if (msg.sessionId && msg.sessionId !== sessionId) return;
            if (msg.type === 'LOOMINARY_LOAD_DATA') {
                if (initialReceived) return;
                initialReceived = true;
            }
            const item = { msg: Object.assign({}, msg) };
            if (appReady) deliverToPage(item); else pageQueue.push(item);
        };
        const onPageMessage = (event) => {
            const d = event && event.data;
            if (stopped || !d || typeof d !== 'object' || d.__caBridgeInject) return;
            if (d.type === 'CA_BRIDGE_PONG') {
                if (d.sessionId && d.sessionId !== sessionId) return;
                if (!appReady) {
                    appReady = true;
                    for (const item of pageQueue.splice(0)) deliverToPage(item);
                }
                return;
            }
            if (d.sessionId !== sessionId) return;
            if (['CA_DATA_RENDERED', 'LOOMINARY_RETRY_ASSET', 'LOOMINARY_PRIORITIZE_ASSETS', 'CA_FETCH_ASSETS_BATCH', 'LOOMINARY_DATA_APPLIED', 'CA_ASSETS_FLUSH_ACK'].includes(d.type)) {
                gmBridgePost('w2s', sessionId, d);
            }
        };
        window.addEventListener('message', onPageMessage);
        const stopGmListen = gmBridgeListen('s2w', sessionId, handleSourceGm);
        const sendPing = () => {
            if (appReady || stopped) return;
            try { window.postMessage({ type: 'CA_BRIDGE_PING', sessionId, __caBridgeInject: true }, location.origin); } catch (_) {}
        };
        sendPing();
        const pingTimer = setInterval(sendPing, 250);
        const pingStopTimer = setTimeout(() => clearInterval(pingTimer), 20000);
        gmBridgePost('w2s', sessionId, { type: 'CA_BRIDGE_READY', sessionId });

        const teardown = () => {
            if (stopped) return;
            stopped = true;
            clearInterval(pingTimer);
            clearTimeout(pingStopTimer);
            window.removeEventListener('message', onPageMessage);
            stopGmListen();
        };
        window.addEventListener('pagehide', teardown, { once: true });
        window.addEventListener('beforeunload', teardown, { once: true });
    }

    function startWorkbenchBridgeBootstrap() {
        const tryStart = () => {
            if (typeof document === 'undefined' || !document.getElementById('workbench-shell')) return false;
            let sessionId = '';
            try { sessionId = String(new URLSearchParams(String(location.hash || '').replace(/^#/, '')).get('session') || '').trim(); }
            catch (_) {
                const m = String(location.hash || '').match(/[#&]session=([^&]+)/);
                sessionId = m ? decodeURIComponent(m[1]) : '';
            }
            if (!sessionId) return true;
            try { history.replaceState(history.state || null, '', location.pathname + location.search); } catch (_) {}
            startWorkbenchBridgeSession(sessionId);
            return true;
        };
        if (tryStart()) return;
        const timer = setInterval(() => { if (tryStart()) clearInterval(timer); }, 150);
        setTimeout(() => clearInterval(timer), 20000);
    }

    // ---------------------------------------------------------------------
    // Browser-only runtime
    // ---------------------------------------------------------------------

    function startUserscript() {
        const PLATFORM_HANDLERS = {
            chatgpt: {
                matchHost: (hostname) => /(^|\.)chatgpt\.com$|(^|\.)openai\.com$/.test(String(hostname || '').toLowerCase()),
                collectText: (opts, progress) => collectChatGPTTextArchive(opts, progress)
            },
            gemini: {
                matchHost: (hostname) => /(^|\.)gemini\.google\.com$/.test(String(hostname || '').toLowerCase()),
                collectText: (opts, progress) => collectGeminiTextArchive(opts, progress)
            }
        };
        const detectPlatformByHost = (hostname) =>
            Object.keys(PLATFORM_HANDLERS).find((k) => PLATFORM_HANDLERS[k].matchHost(hostname)) || 'chatgpt';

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

        function gmGetPref(key, fallback) {
            try { if (typeof GM_getValue === 'function') { const v = GM_getValue(key, undefined); if (v !== undefined && v !== null && v !== '') return v; } } catch (_) {}
            try { return localStorage.getItem(key) || fallback; } catch (_) { return fallback; }
        }
        function gmSetPref(key, value) {
            try { if (typeof GM_setValue === 'function') GM_setValue(key, value); } catch (_) {}
            try { localStorage.setItem(key, value); } catch (_) {}
        }

        const GM_MODE_KEY = 'chatArchive.preferredGmTransport.gemini.v3';
        const GM_TEXT_BIN_KEY = 'chatArchive.preferGmTextBinary.v1';
        const gmChannelMem = { mode: '', text: false };
        const VALID_GM_MODES = ['sw-fetch-default', 'sw-fetch-partition', 'xhr-arraybuffer-default', 'xhr-text-default'];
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
        const State = {
            platform: detectPlatformByHost(location.hostname),
            chatgptAccessToken: null,
            isPanelPinned: false,
            panelInjected: false,
            dockMode: DOCK_MODES.includes(savedDockMode) ? savedDockMode : 'composer-right',
            viewerUrl: gmGetPref(LS_KEYS.viewerUrl, DEFAULT_VIEWER_URL),
            workspaceId: localStorage.getItem(LS_KEYS.workspaceId) || '',
            preferredGmMode: readInitialGmMode(),
            preferGmTextBinary: readInitialGmTextBinary(),
            lastKnownUrl: location.href
        };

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

        function gmRequestOnce(url, details, timeoutMs = ASSET_TIMEOUT_MS, signal = null, attempts = null) {
            return new Promise((resolve, reject) => {
                const t0 = performance.now();
                const urlStr = String(url || '');
                const host = (() => { try { return new URL(urlStr).hostname.toLowerCase(); } catch (_) { return ''; } })();
                const transport = details.transportLabel || (details.fetch ? 'sw-fetch' : 'xhr');
                const gmMode = details.gmMode || details.transportLabel || (details.cookiePartition ? 'partition-google' : 'default');
                const urlSample = urlStr.length <= 65 ? urlStr : (urlStr.slice(0, 52) + '…' + urlStr.slice(-10));
                let recorded = false;
                const pushAttempt = (status, byteLen, errMsg) => {
                    if (recorded || !Array.isArray(attempts)) return;
                    recorded = true;
                    attempts.push({
                        host, gmMode, transport, urlSample,
                        status: Number(status) || 0,
                        bytes: Number(byteLen) || 0,
                        ms: Math.max(0, Math.round(performance.now() - t0)),
                        err: errMsg || ''
                    });
                };
                if (signal && signal.aborted) {
                    pushAttempt(0, 0, '已取消');
                    reject(makeAbortError());
                    return;
                }
                let settled = false;
                let timer = null;
                let reqHandle = null;
                const cleanup = () => {
                    if (timer) clearTimeout(timer);
                    if (signal && signal.removeEventListener) signal.removeEventListener('abort', onAbort);
                };
                const finish = (fn, val, meta) => {
                    if (settled) return;
                    settled = true;
                    cleanup();
                    const st = meta ? meta.status : 0;
                    if (fn === reject && val && typeof val === 'object') { try { val.gmStatus = st; } catch (_) {} }
                    if (meta) pushAttempt(meta.status, meta.bytes, meta.err);
                    else pushAttempt(st, 0, formatErrorMessage(val));
                    fn(val);
                };
                const onAbort = () => {
                    try { if (reqHandle && typeof reqHandle.abort === 'function') reqHandle.abort(); } catch (_) {}
                    finish(reject, makeAbortError(), { status: 0, bytes: 0, err: '已取消' });
                };
                if (signal) signal.addEventListener('abort', onAbort, { once: true });
                timer = setTimeout(() => {
                    try { if (reqHandle && typeof reqHandle.abort === 'function') reqHandle.abort(); } catch (_) {}
                    const terr = new Error(`下载超时（${(timeoutMs / 1000).toFixed(1)}s）`);
                    finish(reject, terr, { status: 0, bytes: 0, err: terr.message });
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
                            const status = r ? r.status : 0;
                            const okStatus = status >= 200 && status < 300;
                            finish(resolve, { status, bytes: copy, buffer: copy.buffer, mimeType, raw: r ? r.response : null }, { status, bytes: copy.byteLength, err: okStatus ? '' : `HTTP ${status}` });
                        }, (err) => finish(reject, err));
                    },
                    onerror: (e) => { const err = new Error(e?.statusText || 'Network error'); finish(reject, err, { status: (e && e.status) || 0, bytes: 0, err: err.message }); },
                    ontimeout: () => { const err = new Error(`下载超时（${(timeoutMs / 1000).toFixed(1)}s）`); finish(reject, err, { status: 0, bytes: 0, err: err.message }); },
                    onabort: () => finish(reject, makeAbortError(), { status: 0, bytes: 0, err: '已取消' })
                };
                if (details.fetch === true) opts.fetch = true;
                if (details.responseType) opts.responseType = details.responseType;
                if (details.cookiePartition) opts.cookiePartition = details.cookiePartition;
                if (typeof details.overrideMimeType === 'string' && details.overrideMimeType) opts.overrideMimeType = details.overrideMimeType;
                try {
                    reqHandle = GM_xmlhttpRequest(opts);
                } catch (err) {
                    finish(reject, err);
                }
            });
        }

        const GM_TRANSPORT_SCHEMES = [
            { key: 'sw-fetch-default', opts: { fetch: true, responseType: 'blob', overrideMimeType: null, cookiePartition: null, transportLabel: 'sw-fetch-default' } },
            { key: 'sw-fetch-partition', opts: { fetch: true, responseType: 'blob', overrideMimeType: null, cookiePartition: { topLevelSite: 'https://google.com' }, transportLabel: 'sw-fetch-partition' } },
            { key: 'xhr-arraybuffer-default', opts: { fetch: false, responseType: 'arraybuffer', overrideMimeType: '', cookiePartition: null, transportLabel: 'xhr-arraybuffer-default' } },
            { key: 'xhr-text-default', opts: { fetch: false, responseType: null, overrideMimeType: 'text/plain; charset=x-user-defined', cookiePartition: null, transportLabel: 'xhr-text-default' } }
        ];
        function findGmTransportScheme(key) {
            return GM_TRANSPORT_SCHEMES.find((s) => s.key === key) || null;
        }

        function fetchViaGM(url, headers = {}, timeoutMs = ASSET_TIMEOUT_MS, signal = null, ctx = null, attempts = null, probeTimeoutMs = 0) {
            if (signal && signal.aborted) return Promise.reject(makeAbortError());
            const urlHost = (() => { try { return new URL(url).hostname.toLowerCase(); } catch (_) { return ''; } })();
            const urlSample = String(url).length <= 65 ? String(url) : (String(url).slice(0, 52) + '…' + String(url).slice(-10));
            const googleCookie = isGoogleCookieHost(url);
            const acceptHeader = 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8';
            const baseHeaders = { Accept: acceptHeader };
            if (!googleCookie) {
                for (const k of Object.keys(headers || {})) {
                    if (k.toLowerCase() !== 'referer') baseHeaders[k] = headers[k];
                }
                baseHeaders.Referer = headers.Referer || `${location.origin}/`;
            }
            if (ctx && ctx.gmDeadCircuit) {
                const deadErr = new Error('Tampermonkey 跨域通道未响应 (status=0)，请确认已允许跨域域名权限');
                deadErr.gmDeadCircuit = true;
                return Promise.reject(deadErr);
            }
            if (typeof GM_xmlhttpRequest === 'undefined') {
                const t0 = performance.now();
                return pageFetch(url, { headers: baseHeaders, credentials: 'include', signal })
                    .then(async (r) => {
                        if (!r.ok) throw new Error(`HTTP ${r.status}`);
                        const buf = await r.arrayBuffer();
                        if (Array.isArray(attempts)) attempts.push({ host: urlHost, gmMode: 'page-fetch', transport: 'page-fetch', urlSample, status: r.status, bytes: buf.byteLength, ms: Math.round(performance.now() - t0), err: '' });
                        return { buffer: buf, mimeType: r.headers.get('content-type') || '', gmMode: 'page-fetch' };
                    });
            }

            const perProbeTimeout = Number(probeTimeoutMs) > 0 ? Number(probeTimeoutMs) : 10000;
            const localStatuses = [];
            let triedCount = 0;

            const rememberTransport = (key) => {
                writePreferredGmMode(key);
                if (ctx) {
                    ctx.preferredGmMode = key;
                    ctx.verifiedTransport = key;
                    ctx.sessionModeVerified = true;
                }
            };

            const runScheme = async (scheme, perTimeoutMs) => {
                triedCount += 1;
                const details = {
                    headers: baseHeaders,
                    anonymous: false,
                    gmMode: scheme.key,
                    transportLabel: scheme.opts.transportLabel,
                    fetch: scheme.opts.fetch === true,
                    responseType: scheme.opts.responseType || null,
                    overrideMimeType: scheme.opts.overrideMimeType || null
                };
                if (scheme.opts.cookiePartition) details.cookiePartition = scheme.opts.cookiePartition;
                let res;
                try {
                    res = await gmRequestOnce(url, details, perTimeoutMs, signal, attempts);
                } catch (err) {
                    localStatuses.push((err && err.gmStatus) || 0);
                    throw err;
                }
                localStatuses.push(res.status);
                if (res.status > 0) markHostAuthorized(urlHost);
                if (res.status < 200 || res.status >= 300) throw new Error(`HTTP ${res.status}`);
                if (!res.bytes || res.bytes.byteLength === 0) throw new Error('返回空字节');
                if (looksLikeLoginOrErrorPayload(res.bytes, res.mimeType, null)) throw new Error('返回 HTML 登录页而非资源数据');
                return { buffer: res.buffer, mimeType: res.mimeType, gmMode: scheme.key };
            };

            const lockTransport = (res) => {
                rememberTransport(res.gmMode);
                if (ctx) {
                    ctx.winningStrategy = { hostStrategy: candidateHostStrategy(url), gmMode: res.gmMode, variantKind: candidateVariantKind(url) };
                }
            };

            return (async () => {
                const prefRaw = (ctx && ctx.preferredGmMode) || State.preferredGmMode || '';
                const prefScheme = findGmTransportScheme(prefRaw);
                const orderedSchemes = prefScheme
                    ? [prefScheme, ...GM_TRANSPORT_SCHEMES.filter((s) => s.key !== prefScheme.key)]
                    : GM_TRANSPORT_SCHEMES.slice();

                if (ctx && ctx.verifiedTransport && findGmTransportScheme(ctx.verifiedTransport)) {
                    const lockedScheme = findGmTransportScheme(ctx.verifiedTransport);
                    try {
                        const res = await runScheme(lockedScheme, timeoutMs);
                        lockTransport(res);
                        return res;
                    } catch (err) {
                        if (isAbortError(err) || (signal && signal.aborted)) throw makeAbortError();
                        ctx.verifiedTransport = '';
                        ctx.sessionModeVerified = false;
                        writePreferredGmMode('');
                    }
                    let lastLockedErr = null;
                    for (const scheme of orderedSchemes.filter((s) => s.key !== lockedScheme.key)) {
                        if (signal && signal.aborted) throw makeAbortError();
                        try {
                            const res = await runScheme(scheme, perProbeTimeout);
                            lockTransport(res);
                            return res;
                        } catch (err) {
                            if (isAbortError(err) || (signal && signal.aborted)) throw makeAbortError();
                            lastLockedErr = err || lastLockedErr;
                        }
                    }
                    if (!ctx.gmDeadCircuit && triedCount >= GM_TRANSPORT_SCHEMES.length && localStatuses.length >= triedCount && localStatuses.every((st) => st === 0)) {
                        ctx.gmDeadCircuit = true;
                        lastLockedErr = new Error('Tampermonkey 跨域通道未响应 (status=0)，请确认已允许跨域域名权限');
                        lastLockedErr.gmDeadCircuit = true;
                    }
                    throw lastLockedErr || new Error('所有 GM 传输通道均失败');
                }

                let lastError = new Error('下载失败');
                for (const scheme of orderedSchemes) {
                    if (signal && signal.aborted) throw makeAbortError();
                    try {
                        const res = await runScheme(scheme, perProbeTimeout);
                        lockTransport(res);
                        return res;
                    } catch (err) {
                        if (isAbortError(err) || (signal && signal.aborted)) throw makeAbortError();
                        lastError = err || lastError;
                    }
                }
                if (ctx && !ctx.gmDeadCircuit && triedCount >= GM_TRANSPORT_SCHEMES.length && localStatuses.length >= triedCount && localStatuses.every((st) => st === 0)) {
                    ctx.gmDeadCircuit = true;
                    lastError = new Error('Tampermonkey 跨域通道未响应 (status=0)，请确认已允许跨域域名权限');
                    lastError.gmDeadCircuit = true;
                }
                throw lastError;
            })();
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
                const workspaceId = String(State.workspaceId || '').trim();
                if (workspaceId) {
                    headers['ChatGPT-Account-Id'] = workspaceId;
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

        async function downloadUrlToBuffer(url, authHeaders = null, timeoutMs = ASSET_TIMEOUT_MS, signal = null, attempts = null, ctx = null) {
            if (signal && signal.aborted) throw makeAbortError();
            if (authHeaders && isSameOriginChatGPTDownload(url)) {
                const t0 = performance.now();
                const ctrl = new AbortController();
                const timer = setTimeout(() => { try { ctrl.abort(); } catch (_) {} }, timeoutMs);
                const onAbort = () => { try { ctrl.abort(); } catch (_) {} };
                if (signal) signal.addEventListener('abort', onAbort, { once: true });
                try {
                    const resp = await pageFetch(url, { headers: authHeaders, credentials: 'include', signal: ctrl.signal });
                    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
                    const buf = await resp.arrayBuffer();
                    if (Array.isArray(attempts)) attempts.push({ host: (() => { try { return new URL(url).hostname.toLowerCase(); } catch (_) { return ''; } })(), gmMode: 'page-fetch', status: resp.status, bytes: buf.byteLength, ms: Math.round(performance.now() - t0), err: '' });
                    return { buffer: buf, mimeType: resp.headers.get('content-type') || '', gmMode: 'page-fetch', winning_host: (() => { try { return new URL(url).hostname.toLowerCase(); } catch (_) { return ''; } })() };
                } catch (err) {
                    if (Array.isArray(attempts)) attempts.push({ host: (() => { try { return new URL(url).hostname.toLowerCase(); } catch (_) { return ''; } })(), gmMode: 'page-fetch', status: 0, bytes: 0, ms: Math.round(performance.now() - t0), err: formatErrorMessage(err) });
                    if (signal && signal.aborted) throw makeAbortError();
                    throw err;
                } finally {
                    clearTimeout(timer);
                    if (signal) signal.removeEventListener('abort', onAbort);
                }
            }
            const gmRes = await fetchViaGM(url, {}, timeoutMs, signal, ctx, attempts);
            if (gmRes && gmRes.buffer) return { buffer: gmRes.buffer, mimeType: gmRes.mimeType || '', gmMode: gmRes.gmMode || 'default', winning_host: (() => { try { return new URL(url).hostname.toLowerCase(); } catch (_) { return ''; } })() };
            return { buffer: await gmRes.arrayBuffer(), mimeType: gmRes.type || '', gmMode: 'default' };
        }

        function fetchPageWithLocalTimeout(url, timeoutMs, outerSignal, attempts = null) {
            const t0 = performance.now();
            const host = (() => { try { return new URL(url, location.origin).hostname.toLowerCase(); } catch (_) { return ''; } })();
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
                if (!resp.ok) throw Object.assign(new Error(`HTTP ${resp.status}`), { status: resp.status });
                const buffer = await resp.arrayBuffer();
                return { buffer, mimeType: (resp.headers && resp.headers.get('content-type')) || '', status: resp.status };
            })();
            return Promise.race([work, timeoutPromise]).then((res) => {
                if (Array.isArray(attempts)) attempts.push({ host, gmMode: 'page-fetch', status: res.status || 200, bytes: res.buffer ? res.buffer.byteLength : 0, ms: Math.round(performance.now() - t0), err: '' });
                return res;
            }, (err) => {
                if (Array.isArray(attempts)) attempts.push({ host, gmMode: 'page-fetch', status: (err && err.status) || 0, bytes: 0, ms: Math.round(performance.now() - t0), err: formatErrorMessage(err) });
                throw err;
            }).finally(() => {
                clearTimeout(timer);
                if (outerSignal) outerSignal.removeEventListener('abort', onOuterAbort);
            });
        }

        async function downloadJobWithFallbacks(job, signal = null, ctx = null, opts = {}) {
            if (ctx && !ctx.preferredGmMode && State.preferredGmMode) ctx.preferredGmMode = State.preferredGmMode;
            const attempts = Array.isArray(opts.attempts) ? opts.attempts : [];
            const urls = [];
            for (const u of [...(Array.isArray(job.candidateUrls) ? job.candidateUrls : []), job.url]) {
                if (typeof u === 'string' && /^https?:\/\//i.test(u) && !urls.includes(u)) urls.push(u);
            }
            const isGeminiJob = Boolean(job.geminiEnv || Array.isArray(job.candidateUrls));
            const isImgJob = Boolean(job.isImage || isImageAssetJob(job));
            const useGeminiDualChannel = isGeminiJob || urls.some(isGeminiAssetHostUrl);
            if (!useGeminiDualChannel) {
                return downloadUrlToBuffer(job.url, null, 15000, signal, attempts, ctx);
            }
            let orderedUrls = urls;
            if (isGeminiJob) {
                if (isImgJob && !(job.geminiEnv && job.geminiEnv.domUrl) && typeof document !== 'undefined') {
                    try {
                        const liveHint = matchGeminiDomImageHint(job, collectGeminiDomImageHints(document));
                        if (liveHint && liveHint.url) {
                            job.geminiEnv = { ...(job.geminiEnv || {}), domUrl: liveHint.url };
                            if (!job.domImgHint && liveHint.ready) job.domImgHint = { url: liveHint.url, img: liveHint.img };
                        }
                    } catch (_) {}
                }
                const rebuilt = buildGeminiCandidateUrls(job, { ...(job.geminiEnv || {}), fullRes: Boolean(opts.fullRes) });
                if (rebuilt.length) orderedUrls = rebuilt;
                if (isImgJob && !opts.fullRes) orderedUrls = orderedUrls.slice(0, 2);
            } else {
                if (isImgJob && (opts.preview || opts.fullRes)) {
                    const mapped = [];
                    for (const u of urls) {
                        const mu = opts.fullRes ? toLh3FullResUrl(u) : toLh3PreviewUrl(u, 800);
                        if (mu && !mapped.includes(mu)) mapped.push(mu);
                    }
                    orderedUrls = [...mapped, ...urls.filter((u) => !mapped.includes(u))];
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
            }
            let lastErr = new Error('无可用下载地址');
            let lastHost = '';
            const gmTimeoutMs = (isImgJob && !opts.fullRes) ? 10000 : 15000;
            for (const candidateUrl of orderedUrls) {
                if (signal && signal.aborted) throw makeAbortError();
                let candidateHost = '';
                try { candidateHost = new URL(candidateUrl).hostname.toLowerCase(); } catch (_) {}
                lastHost = candidateHost || lastHost;
                // Channel 1 only for same-origin URLs; cross-origin image hosts go straight to GM.
                if (isSameOriginResourceUrl(candidateUrl)) {
                    try {
                        const res = await fetchPageWithLocalTimeout(candidateUrl, 5000, signal, attempts);
                        validateDownloadedAssetBytes(res.buffer, res.mimeType, job);
                        return { ...res, mimeType: res.mimeType || sniffMimeType(res.buffer) || job.mime || '', gmMode: 'page-fetch', winning_host: candidateHost, attempts };
                    } catch (err) {
                        if (signal && signal.aborted) throw makeAbortError();
                        lastErr = err;
                    }
                }
                try {
                    const reqHeaders = isGoogleCookieHost(candidateUrl) ? {} : { Referer: `${location.origin}/` };
                    const gmRes = await fetchViaGM(candidateUrl, reqHeaders, gmTimeoutMs, signal, ctx, attempts, Number(opts.probeTimeoutMs) || 0);
                    validateDownloadedAssetBytes(gmRes.buffer, gmRes.mimeType, job);
                    const vKind = candidateVariantKind(candidateUrl);
                    if (ctx) {
                        if (gmRes.gmMode) ctx.preferredGmMode = gmRes.gmMode;
                        if (gmRes.gmMode) ctx.winningStrategy = { variantKind: vKind, hostStrategy: candidateHostStrategy(candidateUrl), gmMode: gmRes.gmMode };
                    }
                    return { buffer: gmRes.buffer, mimeType: gmRes.mimeType || sniffMimeType(gmRes.buffer) || job.mime || '', gmMode: gmRes.gmMode || 'default', variantKind: vKind, winning_host: candidateHost, attempts };
                } catch (err) {
                    if (signal && signal.aborted) throw makeAbortError();
                    lastErr = err;
                    if (err && (err.gmDeadCircuit || (ctx && ctx.gmDeadCircuit))) break;
                }
            }
            const rawMsg = formatErrorMessage(lastErr);
            const isTimeout = /超时/.test(rawMsg);
            const detail = attempts.length ? `[${attempts.map((a) => `${a.gmMode} ${a.ms}ms`).join(', ')}]` : '';
            const hostPart = lastHost || '未知主机';
            const finalMsg = isTimeout
                ? `下载超时（${(gmTimeoutMs / 1000).toFixed(1)}s · ${hostPart}${detail ? ` ${detail}` : ''}）`
                : `${rawMsg}${lastHost && !rawMsg.includes(lastHost) ? ` · ${lastHost}` : ''}${detail ? ` ${detail}` : ''}`;
            const outErr = new Error(finalMsg);
            outErr.attempts = attempts;
            outErr.timedOut = isTimeout;
            outErr.winning_host = lastHost;
            throw outErr;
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
                        sizeBytes: info.sizeBytes || 0,
                        messageRefs: [],
                        isAssistant: !!info.isAssistant,
                        sandboxPaths: []
                    });
                }
                const entry = filesById.get(id);
                if (info.filename && !entry.filename) entry.filename = info.filename;
                if (info.mimeType && !entry.mimeType) entry.mimeType = info.mimeType;
                if (info.sizeBytes > 0 && !entry.sizeBytes) entry.sizeBytes = info.sizeBytes;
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
                            ensureFile(fileId, { messageRefs: [messageId], isAssistant, originType, sizeBytes: extractKnownSizeBytes(part) });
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
                        isAssistant,
                        sizeBytes: extractKnownSizeBytes(att)
                    });
                }

                const aggMessages = msg.metadata?.aggregate_result?.messages;
                if (Array.isArray(aggMessages)) {
                    for (const item of aggMessages) {
                        const u = item?.image_url || item?.url;
                        if (typeof u === 'string' && /^https?:\/\//.test(u)) {
                            directUrls.push({ url: u, filename: filenameFromUrl(u, 'image/png'), originType, messageRefs: [messageId], sizeBytes: extractKnownSizeBytes(item) });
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

        async function fetchChatGPTFileViaTemplates(task, conversationId, authHeaders, preferredRef, signal = null, attempts = null) {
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
                    const downloaded = await downloadUrlToBuffer(meta.download_url, authHeaders, ASSET_TIMEOUT_MS, signal, attempts);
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

        async function collectGeminiTextArchive({ assetMode, signal = null } = {}, progress = () => {}) {
            const mode = resolveAssetMode({ assetMode }, 'images');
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
                    kind: 'file', task, filename: task.filename || `file_${task.fileId}`, mime: task.mimeType || '', sizeBytes: task.sizeBytes || 0,
                    origin: task.isAssistant ? 'assistant_generated' : 'user_upload', messageRefs: task.messageRefs || [], url: ''
                })),
                ...sandboxes.map((task) => ({
                    kind: 'sandbox', task, filename: task.filename || 'file', mime: '', sizeBytes: task.sizeBytes || 0,
                    origin: task.originType || 'assistant_generated', messageRefs: [task.messageId], url: ''
                })),
                ...directUrls.map((task) => ({
                    kind: 'url', task, url: task.url, filename: task.filename || 'attachment', mime: task.mimeType || '', sizeBytes: task.sizeBytes || 0,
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
                const runThis = mode === 'all' || (mode === 'images' && (job.isImage || isAutoFetchTextJob(job)));
                if (runThis) {
                    jobs.push(job);
                    pendingAssets[job.assetId] = buildPendingAssetRecord(job);
                } else {
                    pendingAssets[job.assetId] = buildSkippedAssetRecord(job);
                }
            }
            return { allJobs, jobs, pendingAssets };
        }

        async function collectChatGPTTextArchive({ assetMode, signal = null } = {}, progress = () => {}) {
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
            const mode = resolveAssetMode({ assetMode }, 'images');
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

        function parseDataUrlBytes(dataUrl) {
            const m = /^data:([^;,]*)(;base64)?,([\s\S]*)$/i.exec(String(dataUrl || ''));
            if (!m) return null;
            const mime = m[1] || 'image/png';
            try {
                if (m[2]) {
                    const bin = atob(m[3].replace(/\s+/g, ''));
                    const bytes = new Uint8Array(bin.length);
                    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
                    return { buffer: bytes.buffer, mimeType: mime };
                }
                const bytes = new TextEncoder().encode(decodeURIComponent(m[3]));
                return { buffer: bytes.buffer, mimeType: mime };
            } catch (_) { return null; }
        }

        async function readLoadedDomImageBytes(job) {
            const hint = job && job.domImgHint;
            const img = hint && hint.img;
            if (!img || !(img.complete && img.naturalWidth > 0)) return null;
            const src = img.currentSrc || img.src || hint.url || '';
            try {
                if (src.startsWith('data:')) return parseDataUrlBytes(src);
                if (src.startsWith('blob:')) {
                    try {
                        if (new URL(src).origin !== location.origin) return null;
                    } catch (_) { return null; }
                    const resp = await fetch(src);
                    if (!resp.ok) return null;
                    const buffer = await resp.arrayBuffer();
                    return buffer.byteLength ? { buffer, mimeType: resp.headers.get('content-type') || 'image/png' } : null;
                }
            } catch (_) {}
            return null;
        }

        async function runTwoStageAssetJob(job, ctx, signal, opts = {}) {
            const commonMeta = { filename: job.filename, mimeType: job.mime, origin: job.origin, messageRefs: job.messageRefs };
            const tJob0 = performance.now();
            const attempts = [];
            const applyTiming = (rec, winHost = '', winMode = '') => {
                if (!rec) return rec;
                rec.fetch_ms = Math.max(0, Math.round(performance.now() - tJob0));
                const lastAtt = attempts.length ? attempts[attempts.length - 1] : null;
                rec.winning_host = winHost || (lastAtt && lastAtt.status >= 200 && lastAtt.status < 300 ? lastAtt.host : '') || '';
                rec.gm_mode = winMode || (lastAtt ? lastAtt.gmMode : '');
                rec.attempts = attempts;
                return rec;
            };
            const skippedWithSize = (byteLength, extraMeta = {}, winHost = '', winMode = '') => {
                const rec = buildSkippedAssetRecord(job);
                rec.size = byteLength || 0;
                if (extraMeta.url && !rec.remote_url) rec.remote_url = extraMeta.url;
                return applyTiming(rec, winHost, winMode);
            };
            try {
                if (job.kind === 'file') {
                    const preferredRef = ctx.preferredRef || (ctx.preferredRef = { value: -1 });
                    const result = await fetchChatGPTFileViaTemplates(job.task, ctx.conversationId, ctx.authHeaders, preferredRef, signal, attempts);
                    if (isOversizeTextPayload(result.buffer && result.buffer.byteLength, job, result.mimeType)) {
                        return skippedWithSize(result.buffer.byteLength);
                    }
                    return applyTiming(buildEmbeddedAssetRecord(result.buffer, {
                        ...commonMeta, filename: result.filename || job.filename, mimeType: result.mimeType || job.mime, url: job.url || ''
                    }), result.winning_host || '', result.gmMode || 'page-fetch');
                }
                if (job.kind === 'sandbox') {
                    const url = `/backend-api/conversation/${encodeURIComponent(ctx.conversationId)}/interpreter/download?message_id=${encodeURIComponent(job.task.messageId)}&sandbox_path=${encodeURIComponent(job.task.sandboxPath)}`;
                    const tMeta = performance.now();
                    const metaResp = await pageFetch(url, { headers: ctx.authHeaders, credentials: 'include', signal });
                    if (!metaResp.ok) throw new Error(`HTTP ${metaResp.status}`);
                    const meta = await metaResp.json();
                    attempts.push({ host: location.hostname.toLowerCase(), gmMode: 'page-fetch', status: metaResp.status, bytes: 0, ms: Math.round(performance.now() - tMeta), err: '' });
                    if (!meta?.download_url) throw new Error('Missing download_url');
                    job.url = meta.download_url;
                    const downloaded = await downloadUrlToBuffer(meta.download_url, ctx.authHeaders, 12000, signal, attempts, ctx);
                    if (isOversizeTextPayload(downloaded.buffer && downloaded.buffer.byteLength, job, downloaded.mimeType || meta.mime_type)) {
                        return skippedWithSize(downloaded.buffer.byteLength, { url: meta.download_url });
                    }
                    return applyTiming(buildEmbeddedAssetRecord(downloaded.buffer, {
                        ...commonMeta, mimeType: downloaded.mimeType || meta.mime_type || '', url: meta.download_url
                    }), downloaded.winning_host || '', downloaded.gmMode || '');
                }
                const isImgJob = Boolean(job.isImage || isImageAssetJob(job));
                const isFull = Boolean(opts.fullRes);
                const origUrl = job.url || job.rawUrl || '';
                const finishImageRec = (rec, urlBase) => {
                    if (rec && rec.status === 'embedded' && isImgJob) {
                        rec.quality = isFull ? 'full' : 'preview';
                        rec.full_url = toLh3FullResUrl(candidateForFull(urlBase || origUrl, job));
                    }
                    return rec;
                };
                if (isImgJob && !isFull) {
                    const domRes = await readLoadedDomImageBytes(job);
                    if (domRes && domRes.buffer && domRes.buffer.byteLength > 0) {
                        const domUrl = preferredGeminiRemoteUrl(job) || job.url || '';
                        return applyTiming(finishImageRec(buildEmbeddedAssetRecord(domRes.buffer, {
                            ...commonMeta, mimeType: domRes.mimeType || commonMeta.mimeType, url: domUrl
                        }), domUrl), 'dom-cache', 'dom-cache');
                    }
                }
                const downloaded = await downloadJobWithFallbacks(job, signal, ctx, { ...opts, fullRes: isFull, preview: !isFull, attempts });
                if (isOversizeTextPayload(downloaded.buffer && downloaded.buffer.byteLength, job, downloaded.mimeType)) {
                    return skippedWithSize(downloaded.buffer.byteLength);
                }
                return applyTiming(finishImageRec(buildEmbeddedAssetRecord(downloaded.buffer, {
                    ...commonMeta, mimeType: downloaded.mimeType || job.mime, url: preferredGeminiRemoteUrl(job) || job.url
                }), origUrl), downloaded.winning_host || '', downloaded.gmMode || '');
            } catch (err) {
                if (isAbortError(err) || (signal && signal.aborted)) return null;
                const errAttempts = Array.isArray(err && err.attempts) ? err.attempts : attempts;
                let errText = formatErrorMessage(err);
                if (errAttempts.length && !errText.includes('[')) {
                    errText += ` [${errAttempts.map((a) => `${a.gmMode} ${a.ms}ms`).join(', ')}]`;
                }
                const failRec = buildFailedAssetRecord({ ...commonMeta, url: job.url || '', error: errText });
                const lastAtt = errAttempts.length ? errAttempts[errAttempts.length - 1] : null;
                failRec.fetch_ms = Math.max(0, Math.round(performance.now() - tJob0));
                failRec.winning_host = (err && err.winning_host) || (lastAtt ? lastAtt.host : '') || '';
                failRec.gm_mode = lastAtt ? lastAtt.gmMode : '';
                failRec.attempts = errAttempts;
                return failRec;
            }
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
            :host(:hover) #chat-archive-toggle,
            :host(.chat-archive-open) #chat-archive-toggle,
            :host(.ca-collecting) #chat-archive-toggle {
                transform: translateX(0); opacity: 1; background: var(--ca-panel);
                border-color: var(--ca-border); color: var(--ca-accent); box-shadow: 0 4px 14px rgba(0, 0, 0, 0.22);
            }
            :host(:hover) #chat-archive-toggle svg,
            :host(.chat-archive-open) #chat-archive-toggle svg,
            :host(.ca-collecting) #chat-archive-toggle svg { opacity: 1; }
            #chat-archive-toggle:active { transform: scale(0.95); }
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
                display: none; position: absolute; width: 232px;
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
            .ca-icon-btn {
                width: 28px; height: 28px; flex: 0 0 28px; padding: 0;
                display: inline-flex; align-items: center; justify-content: center;
                border: 1px solid var(--ca-border); border-radius: 6px;
                background: transparent; color: var(--ca-muted); cursor: pointer;
            }
            .ca-icon-btn:hover, .ca-icon-btn.active { color: var(--ca-text); background: var(--ca-sub-bg); }
            .ca-tool-btn:disabled { opacity: 0.55; cursor: wait; }
            .ca-row-md .ca-tool-btn, .ca-row-archive .ca-tool-btn { flex: 1; min-width: 0; padding: 0 5px; font-size: 11px; font-weight: 500; overflow: hidden; white-space: nowrap; }
            .ca-tool-btn svg { flex: 0 0 auto; }
            .ca-btn-cancel { width: 100%; height: 24px; margin-top: 4px; font-size: 11px; background: var(--ca-error-bg); color: var(--ca-error-text); }
            .ca-btn-view-now { width: 100%; height: 23px; margin-top: 4px; font-size: 11px; font-weight: 500; border: 1px solid var(--ca-accent); border-radius: 5px; background: transparent; color: var(--ca-accent); cursor: pointer; }
            .ca-btn-view-now:hover { background: var(--ca-sub-bg); }
            .ca-status-wrap { margin-top: 6px; }
            .ca-status { font-size: 11px; color: var(--ca-muted); background: var(--ca-status-bg); border-radius: 5px; padding: 5px 6px; line-height: 1.4; word-break: break-word; }
            .ca-status.ca-ready-link { color: var(--ca-accent); cursor: pointer; }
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
            .ca-dock-seg button { flex: 1; height: 22px; border: none; border-radius: 4px; background: transparent; color: var(--ca-muted); font-size: 11px; font-weight: 500; cursor: pointer; padding: 0; white-space: nowrap; }
            .ca-dock-seg button.active { background: var(--ca-panel); color: var(--ca-text); font-weight: 500; box-shadow: 0 1px 2px rgba(0,0,0,0.12); }
            .ca-field-block { border-top: 1px solid var(--ca-border); padding-top: 4px; margin-top: 4px; }
        `;

        let activeHost = null;
        let activeShadowRoot = null;
        let collectAbortCtrl = null;
        let activeTwoStage = null;
        let activePreviewSession = null;
        let readySessionAction = null;
        let activeGmSessionStop = null;
        let hostThemeObserver = null;
        let dockResizeObserver = null;
        let dockObservedTargets = [];
        let dockRafId = 0;
        let hoverCloseTimer = null;
        let hostPointerInside = false;
        let statusHideTimer = null;
        let statusVisibleUntil = 0;
        let lastStatusIsError = false;

        function clearUiTimers() {
            if (hoverCloseTimer) { clearTimeout(hoverCloseTimer); hoverCloseTimer = null; }
            if (statusHideTimer) { clearTimeout(statusHideTimer); statusHideTimer = null; }
            if (dockRafId) { if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(dockRafId); else clearTimeout(dockRafId); dockRafId = 0; }
        }

        function refreshDockPosition() {
            if (!activeHost || !activeHost.isConnected || !document.body) return;
            const vw = window.innerWidth || 1280;
            const vh = window.innerHeight || 800;
            const anchor = findVisibleComposerAnchor(document, State.platform);
            const layout = computeDockLayout({
                dockMode: State.dockMode,
                anchor,
                rightLimit: anchor ? anchor.rightLimit : (vw - 8),
                leftLimit: anchor ? anchor.leftLimit : 0,
                vw, vh
            });
            const applied = layout || {
                effectiveMode: State.dockMode,
                left: Math.max(8, vw - EAR_WIDTH - 20),
                top: Math.max(8, vh - EAR_HEIGHT - 36),
                width: EAR_WIDTH,
                height: EAR_HEIGHT,
                radiusSide: 'circle',
                panelDir: 'left',
                panelVdir: 'above'
            };
            activeHost.style.display = 'block';
            activeHost.dataset.dockMode = applied.effectiveMode;
            activeHost.dataset.dockRadius = applied.radiusSide;
            activeHost.style.left = applied.left + 'px';
            activeHost.style.top = applied.top + 'px';
            activeHost.style.right = 'auto';
            activeHost.style.width = applied.width + 'px';
            activeHost.style.height = applied.height + 'px';
            const panelEl = activeShadowRoot && activeShadowRoot.querySelector('#chat-archive-panel');
            if (panelEl) {
                panelEl.dataset.dir = applied.panelDir;
                panelEl.dataset.vdir = applied.panelVdir;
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
            if (next) refreshDockPosition();
        }

        function canAutoClosePanel() {
            if (State.isPanelPinned) return false;
            if (collectAbortCtrl) return false;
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
            const viewBtn = wrap.querySelector('[data-role="view-now"]');
            if (viewBtn) viewBtn.hidden = !readySessionAction;
            const show = Boolean(collectAbortCtrl) || Boolean(readySessionAction) || lastStatusIsError || Date.now() < statusVisibleUntil;
            wrap.hidden = !show;
        }

        function setPanelStatus(text, isError = false, percent = null, holdMs = 3500) {
            const root = activeShadowRoot;
            if (!root) return;
            const st = root.querySelector('[data-role="status"]');
            const bar = root.querySelector('[data-role="progress-bar"]');
            lastStatusIsError = Boolean(isError);
            statusVisibleUntil = Date.now() + holdMs;
            if (st) {
                st.textContent = text;
                st.classList.toggle('ca-error', Boolean(isError));
                st.classList.toggle('ca-ready-link', Boolean(readySessionAction) && !isError);
            }
            if (bar && Number.isFinite(percent)) bar.style.width = `${Math.max(0, Math.min(100, percent))}%`;
            if (statusHideTimer) clearTimeout(statusHideTimer);
            const stamp = statusVisibleUntil;
            statusHideTimer = setTimeout(() => {
                statusHideTimer = null;
                if (!lastStatusIsError && statusVisibleUntil === stamp) statusVisibleUntil = 0;
                updateStatusWrapVisibility();
            }, holdMs + 100);
            updateStatusWrapVisibility();
        }

        function syncCollectButtons() {
            if (!activeShadowRoot || !activeHost) return;
            const previewBtn = activeShadowRoot.querySelector('[data-role="preview"]');
            const cancelBtn = activeShadowRoot.querySelector('[data-role="cancel"]');
            if (!previewBtn || !cancelBtn) return;
            const actionBtns = activeShadowRoot.querySelectorAll('[data-role="preview"], [data-role="md-text"], [data-role="md-images"], [data-role="download-zip"], [data-role="download-json"]');
            const busy = Boolean(collectAbortCtrl);
            activeHost.classList.toggle('ca-collecting', busy);
            const lbl = previewBtn.querySelector('.ca-btn-label');
            for (const b of actionBtns) b.disabled = busy;
            if (lbl) lbl.textContent = busy ? '后台准备中…' : '在工作台打开';
            cancelBtn.hidden = !busy;
            updateStatusWrapVisibility();
        }

        const READY_TITLE_PREFIX = '【工作台已就绪】';
        let readyTitleHookBound = false;
        function clearReadyTitlePrefix() {
            if (String(document.title || '').startsWith(READY_TITLE_PREFIX)) {
                document.title = document.title.slice(READY_TITLE_PREFIX.length);
            }
        }
        function showReadyTitlePrefix() {
            clearReadyTitlePrefix();
            document.title = READY_TITLE_PREFIX + document.title;
            if (!readyTitleHookBound) {
                readyTitleHookBound = true;
                const onReturn = () => {
                    if (document.visibilityState === 'visible' && document.hasFocus()) clearReadyTitlePrefix();
                };
                window.addEventListener('focus', onReturn);
                document.addEventListener('visibilitychange', onReturn);
                document.addEventListener('pointerdown', () => clearReadyTitlePrefix(), true);
            }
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

        function makeDefaultFilename(archive) {
            const plat = archive.metadata.platform;
            const title = Utils.sanitizeFilename(archive.metadata.title);
            return `${plat}_${title}_${new Date().toISOString().slice(0, 10)}.json`;
        }

        function postMessageToViewer(viewerWin, msg, targetOrigin) {
            if (!viewerWin || viewerWin.closed) return;
            try { viewerWin.postMessage(msg, targetOrigin); } catch (_) {}
        }

        async function streamAssetsToOpener(opts = {}) {
            const { viewerWin, targetOrigin, sessionId, jobs = [], archive } = opts;
            const assetCtx = opts.assetCtx || {};
            if (!assetCtx.preferredGmMode && State.preferredGmMode) assetCtx.preferredGmMode = State.preferredGmMode;
            if (!assetCtx.preferGmTextBinary && State.preferGmTextBinary) assetCtx.preferGmTextBinary = true;
            if (typeof assetCtx.sessionModeVerified !== 'boolean') assetCtx.sessionModeVerified = false;
            const ctrl = opts.ctrl || { signal: null };
            const silentStatus = opts.silentStatus === true;
            const streamStartPerf = performance.now();
            const textMs = Number(opts.textMs) || 0;
            const preList = (Array.isArray(opts.precompleted) ? opts.precompleted : []).filter((x) => x && x.job && x.record);
            const isJobImg = (j) => Boolean(j && (j.isImage || isImageAssetJob(j)));
            const makePerAssetEntry = (job, record) => ({
                assetId: job.assetId,
                filename: record.filename || job.filename || '',
                isImage: isJobImg(job),
                status: record.status || '',
                size: record.size || 0,
                fetch_ms: Number(record.fetch_ms) || 0,
                winning_host: record.winning_host || '',
                gm_mode: record.gm_mode || '',
                attempts: Array.isArray(record.attempts) ? record.attempts : []
            });
            const total = jobs.length + preList.length;
            let done = 0, okCount = 0, failCount = 0;
            const perAsset = [];
            for (const item of preList) {
                done += 1;
                if (item.record.status === 'embedded') okCount += 1;
                else if (item.record.status !== 'skipped') failCount += 1;
                perAsset.push(makePerAssetEntry(item.job, item.record));
            }
            const orderedJobs = prioritizeTwoStageJobs(jobs);
            const preImgCount = preList.filter((x) => isJobImg(x.job)).length;
            const imageTotal = orderedJobs.filter(isJobImg).length + preImgCount;
            let imageDone = preImgCount;
            let imageOk = preList.filter((x) => isJobImg(x.job) && x.record.status === 'embedded').length;
            let imagesSettledFired = false;
            const onImagesSettled = typeof opts.onImagesSettled === 'function' ? opts.onImagesSettled : null;
            let queue = [], flushTimer = null;
            const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : () => {};

            const sendMsg = typeof opts.sendMessage === 'function'
                ? opts.sendMessage
                : (msg) => postMessageToViewer(viewerWin, msg, targetOrigin);
            const flushQueue = () => {
                if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
                if (!queue.length || (ctrl.signal && ctrl.signal.aborted)) return;
                const batch = queue;
                queue = [];
                sendMsg({ type: 'LOOMINARY_ASSET_UPDATE', sessionId, updates: batch, progress: { done, total } }, null);
            };
            const maybeFireImagesSettled = () => {
                if (imagesSettledFired || imageDone < imageTotal) return;
                imagesSettledFired = true;
                flushQueue();
                if (onImagesSettled) {
                    try { onImagesSettled({ imageTotal, imageOk }); } catch (_) {}
                }
            };
            const enqueueUpdate = (assetId, record, isImageJob) => {
                if (isImageJob) {
                    flushQueue();
                    sendMsg({ type: 'LOOMINARY_ASSET_UPDATE', sessionId, updates: [{ assetId, record }], progress: { done, total } }, null);
                    return;
                }
                queue.push({ assetId, record });
                if (queue.length >= 4) flushQueue();
                else if (!flushTimer) flushTimer = setTimeout(flushQueue, 80);
            };

            try {
                const qState = { arr: orderedJobs.slice(), idx: 0 };
                let imageGateResolve = null;
                const imageGate = new Promise((r) => { imageGateResolve = r; });
                let firstImageClaimed = false;

                const downloadOneJob = async (job, isImg) => {
                    const getFullSet = () => (activeTwoStage && activeTwoStage.sessionId === sessionId ? activeTwoStage.fullQualityAssetIds : null);
                    const fullBefore = getFullSet();
                    const wantFull = Boolean(isImg && fullBefore && fullBefore.has(job.assetId));
                    let record = await runTwoStageAssetJob(job, assetCtx, ctrl.signal, wantFull ? { fullRes: true } : {});
                    const fullAfter = getFullSet();
                    if (record && !wantFull && isImg && fullAfter && fullAfter.has(job.assetId)) {
                        record = await runTwoStageAssetJob(job, assetCtx, ctrl.signal, { fullRes: true }) || record;
                    }
                    if ((ctrl.signal && ctrl.signal.aborted) || !record) return;
                    archive.assets[job.assetId] = record;
                    if (record.status === 'embedded') okCount += 1;
                    else if (record.status !== 'skipped') failCount += 1;
                    done += 1;
                    perAsset.push(makePerAssetEntry(job, record));
                    enqueueUpdate(job.assetId, record, isImg);
                    onProgress(done, total);
                    if (isImg) {
                        imageDone += 1;
                        if (record.status === 'embedded') imageOk += 1;
                        maybeFireImagesSettled();
                    }
                };

                const processJob = async (job) => {
                    const isImg = Boolean(job && (job.isImage || isImageAssetJob(job)));
                    if (isImg && !assetCtx.sessionModeVerified) {
                        if (!firstImageClaimed) {
                            firstImageClaimed = true;
                            try { await downloadOneJob(job, isImg); } finally { imageGateResolve(); }
                            return;
                        }
                        await imageGate;
                        if (ctrl.signal && ctrl.signal.aborted) return;
                        await downloadOneJob(job, isImg);
                        return;
                    }
                    await downloadOneJob(job, isImg);
                };
                if (activeTwoStage && activeTwoStage.sessionId === sessionId) {
                    activeTwoStage.prioritize = (assetIds) => prioritizePendingJobsInPlace(qState.arr, qState.idx, assetIds);
                    activeTwoStage.queueState = qState;
                    if (Array.isArray(activeTwoStage.pendingPrioritizeIds) && activeTwoStage.pendingPrioritizeIds.length) {
                        prioritizePendingJobsInPlace(qState.arr, qState.idx, activeTwoStage.pendingPrioritizeIds);
                        activeTwoStage.pendingPrioritizeIds = [];
                    }
                }

                const runWorkerLoop = async () => {
                    while (!(ctrl.signal && ctrl.signal.aborted) && qState.idx < qState.arr.length) {
                        const job = qState.arr[qState.idx++];
                        await processJob(job);
                    }
                };
                maybeFireImagesSettled();
                const maxStreamWorkers = (archive && archive.metadata && archive.metadata.platform === 'gemini') ? GEMINI_STREAM_CONCURRENCY : CONCURRENCY;
                const workerCount = Math.min(maxStreamWorkers, Math.max(0, qState.arr.length - qState.idx));
                await Promise.all(Array.from({ length: workerCount }, () => runWorkerLoop()));

                flushQueue();
                const assetsMs = Math.max(0, Math.round(performance.now() - streamStartPerf));
                const totalMs = Math.max(0, Math.round(textMs + assetsMs));
                const statsPayload = {
                    total,
                    ok: okCount,
                    failed: failCount,
                    textMs,
                    assetsMs,
                    totalMs,
                    winningGmMode: assetCtx.verifiedTransport || assetCtx.preferredGmMode || State.preferredGmMode || '',
                    perAsset
                };
                if (ctrl.signal && ctrl.signal.aborted) {
                    if (!silentStatus) setPanelStatus(`已取消剩余附件下载（正文保留，已同步 ${done}/${total}）`, false, 0);
                    return { done, okCount, failCount, total, textMs, assetsMs, totalMs, aborted: true };
                }
                if (total > 0) sendMsg({
                    type: 'LOOMINARY_ASSETS_DONE',
                    sessionId,
                    stats: {
                        ...statsPayload,
                        diag: {
                            winningHost: (assetCtx.winningStrategy && assetCtx.winningStrategy.hostStrategy) || '',
                            winningGmMode: statsPayload.winningGmMode,
                            textBinaryFallback: Boolean(State.preferGmTextBinary),
                            elapsedMs: assetsMs
                        }
                    }
                }, null);
                if (!silentStatus) setPanelStatus(`全部完成：正文与 ${okCount}/${total} 项附件已同步${failCount ? `（${failCount} 项失败，已保留原链接回退）` : ''} · 实测 ${(totalMs / 1000).toFixed(1)} 秒`, false, 100, 15000);
                return { done, okCount, failCount, total, textMs, assetsMs, totalMs, aborted: false };
            } finally {
                if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
            }
        }

        function onPreviewClicked() {
            if (collectAbortCtrl) { setPanelOpen(true); return; }
            unlockSharedAudioContext();
            const target = resolveViewerTarget();
            if (target.error) { setPanelStatus(target.error, true); return; }

            const sessionId = `sess_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
            let viewerBootUrl = target.viewerUrl;
            try { const u = new URL(target.viewerUrl); u.hash = `session=${sessionId}`; viewerBootUrl = u.toString(); } catch (_) {}
            let tabRef = null;
            try {
                if (typeof GM_openInTab === 'function') tabRef = GM_openInTab(viewerBootUrl, { active: false, insert: true });
                else tabRef = pageWindowOpen(viewerBootUrl, '_blank');
            } catch (_) {
                try { tabRef = pageWindowOpen(viewerBootUrl, '_blank'); } catch (__) {}
            }
            if (!tabRef) { setPanelStatus('无法打开工作台标签页，请允许本站打开标签页后重试', true); return; }

            if (activeGmSessionStop) { try { activeGmSessionStop(); } catch (_) {} activeGmSessionStop = null; }
            clearReadyTitlePrefix();
            readySessionAction = null;

            const ps = { sessionId, userLeftTab: false, tabRef };
            activePreviewSession = ps;
            const onVisHidden = () => { if (document.visibilityState === 'hidden') ps.userLeftTab = true; };
            const onWinBlur = () => { ps.userLeftTab = true; };
            document.addEventListener('visibilitychange', onVisHidden);
            window.addEventListener('blur', onWinBlur);
            const removeLeftSignals = () => {
                document.removeEventListener('visibilitychange', onVisHidden);
                window.removeEventListener('blur', onWinBlur);
            };
            ps.activateWorkbench = () => {
                clearReadyTitlePrefix();
                gmBridgePost('s2w', sessionId, { type: 'CA_ACTIVATE_TAB', sessionId });
            };

            const ctrl = new AbortController();
            collectAbortCtrl = ctrl;
            const tSession0 = performance.now();
            let textMs = 0;
            let liveMode = 'text';
            let textStageText = '后台拉取会话文字…';
            let textStagePct = 2;
            let liveDone = 0, liveTotal = 0;
            let archiveRef = null;
            let plannedJobs = [];
            const liveTimer = setInterval(() => {
                if (ctrl.signal.aborted) return;
                const sec = ((performance.now() - tSession0) / 1000).toFixed(1);
                if (liveMode === 'assets') {
                    setPanelStatus(`后台准备中：图片与附件 ${liveDone}/${liveTotal} · 已用 ${sec} 秒`, false, liveTotal ? Math.round((liveDone / liveTotal) * 100) : 95);
                } else if (liveMode === 'wait') {
                    setPanelStatus(`图片已拉取完成，等待工作台接收落定… · 已用 ${sec} 秒`, false, 98);
                } else {
                    setPanelStatus(`${textStageText} · 已用 ${sec} 秒`, false, textStagePct);
                }
            }, 250);
            const stopLiveTimer = () => clearInterval(liveTimer);
            ctrl.signal.addEventListener('abort', stopLiveTimer, { once: true });
            setPanelOpen(true);
            syncCollectButtons();
            setPanelStatus('后台拉取会话文字… · 已用 0.0 秒', false, 2);

            let dataApplied = false;
            let renderedDone = false;
            let assetsSettled = false;
            let notified = false;
            let loadRetryTimer = null;
            let loadMsg = null;
            let readyTimeout = null;
            let flushMarkerSent = false;
            const flushMarkerId = `mk_${sessionId}`;
            const clearLoadRetry = () => { if (loadRetryTimer) { clearInterval(loadRetryTimer); loadRetryTimer = null; } };
            const finishBusyState = () => {
                if (collectAbortCtrl === ctrl) collectAbortCtrl = null;
                syncCollectButtons();
            };
            const sendFlushMarker = () => {
                if (flushMarkerSent || ctrl.signal.aborted) return;
                flushMarkerSent = true;
                gmBridgePost('s2w', sessionId, { type: 'CA_ASSETS_FLUSH_MARKER', sessionId, markerId: flushMarkerId });
            };
            const maybeNotifyReady = () => {
                if (notified || !renderedDone || !assetsSettled || ctrl.signal.aborted) return;
                notified = true;
                stopLiveTimer();
                if (readyTimeout) { clearTimeout(readyTimeout); readyTimeout = null; }
                clearLoadRetry();
                removeLeftSignals();
                const stayedOnChat = !ps.userLeftTab && document.visibilityState === 'visible' && document.hasFocus();
                readySessionAction = sessionId;
                const synced = archiveRef ? plannedJobs.filter((j) => archiveRef.assets[j.assetId] && archiveRef.assets[j.assetId].status === 'embedded').length : 0;
                const totalCnt = plannedJobs.length;
                const asMs = Math.max(0, Math.round(performance.now() - tSession0 - textMs));
                const totMs = textMs + asMs;
                const readyMsg = `工作台已就绪：已同步 ${synced}/${totalCnt} 项 · 实测 ${(totMs / 1000).toFixed(1)} 秒（正文 ${(textMs / 1000).toFixed(1)}s + 附件 ${(asMs / 1000).toFixed(1)}s）`;
                if (stayedOnChat) {
                    ps.activateWorkbench();
                    setPanelStatus(readyMsg, false, 100, 15000);
                } else {
                    playReadyChimeSound();
                    showReadyTitlePrefix();
                    setPanelStatus(readyMsg, false, 100, 15000);
                }
                finishBusyState();
            };
            const sendSessionGm = (m) => gmBridgePost('s2w', sessionId, m);
            const stopGm = gmBridgeListen('w2s', sessionId, (msg) => {
                if (!msg || msg.sessionId !== sessionId || ctrl.signal.aborted) return;
                if (msg.type === 'CA_BRIDGE_READY') {
                    if (loadMsg && !dataApplied) gmBridgePost('s2w', sessionId, loadMsg);
                } else if (msg.type === 'LOOMINARY_DATA_APPLIED') {
                    dataApplied = true;
                    clearLoadRetry();
                } else if (msg.type === 'CA_DATA_RENDERED') {
                    renderedDone = true;
                    dataApplied = true;
                    clearLoadRetry();
                    maybeNotifyReady();
                } else if (msg.type === 'CA_ASSETS_FLUSH_ACK') {
                    if (msg.markerId === flushMarkerId) {
                        assetsSettled = true;
                        maybeNotifyReady();
                    }
                } else if (activeTwoStage && activeTwoStage.sessionId === sessionId) {
                    handleSourceGmControlMessage(activeTwoStage, msg, sendSessionGm);
                }
            });
            activeGmSessionStop = () => { stopLiveTimer(); stopGm(); clearLoadRetry(); removeLeftSignals(); if (readyTimeout) clearTimeout(readyTimeout); };
            readyTimeout = setTimeout(() => {
                if (notified || ctrl.signal.aborted) return;
                notified = true;
                stopLiveTimer();
                clearLoadRetry();
                removeLeftSignals();
                readySessionAction = sessionId;
                setPanelStatus('等待工作台响应超时（点击「立即查看」前往检查）', false, 100);
                finishBusyState();
            }, 60000);

            (async () => {
                try {
                    const handler = PLATFORM_HANDLERS[State.platform] || PLATFORM_HANDLERS.chatgpt;
                    const { archive, jobs, allJobs, ctx: chatCtx } = await handler.collectText(
                        { assetMode: 'images', signal: ctrl.signal },
                        (text, pct) => { if (!ctrl.signal.aborted) { textStageText = text; textStagePct = Number.isFinite(pct) ? pct : textStagePct; } }
                    );
                    if (ctrl.signal.aborted) throw makeAbortError();
                    textMs = Math.max(0, Math.round(performance.now() - tSession0));
                    archiveRef = archive;
                    plannedJobs = Array.isArray(jobs) ? jobs : [];
                    const assetCtx = chatCtx || {};
                    assetCtx.sessionModeVerified = false;

                    activeTwoStage = {
                        sessionId, viewerWin: null, useGmBridge: true, targetOrigin: target.targetOrigin,
                        jobsByAssetId: new Map((allJobs && allJobs.length ? allJobs : jobs).map(j => [j.assetId, j])),
                        archive, ctx: assetCtx, ctrl, retrying: new Set(), prioritize: null, pendingPrioritizeIds: [],
                        fullQualityAssetIds: new Set(), runningBatches: new Set(), completedBatchIds: new Set()
                    };
                    const lang = (navigator.language || 'zh-CN').toLowerCase().startsWith('zh') ? 'zh' : 'en';
                    loadMsg = {
                        type: 'LOOMINARY_LOAD_DATA', sessionId,
                        data: {
                            content: archive, filename: makeDefaultFilename(archive), lang, theme: detectHostTheme(), sessionId,
                            deferredAssets: jobs.length > 0, assetTotal: jobs.length
                        }
                    };
                    gmBridgePost('s2w', sessionId, loadMsg);
                    loadRetryTimer = setInterval(() => {
                        if (dataApplied || ctrl.signal.aborted) { clearLoadRetry(); return; }
                        gmBridgePost('s2w', sessionId, loadMsg);
                    }, 1600);

                    liveMode = 'assets';
                    liveDone = 0;
                    liveTotal = jobs.length;
                    const res = await streamAssetsToOpener({
                        viewerWin: null, targetOrigin: target.targetOrigin, sessionId, jobs, archive, assetCtx,
                        ctrl, silentStatus: true, textMs, sessionStartMs: tSession0,
                        sendMessage: (msg) => { gmBridgePost('s2w', sessionId, msg); },
                        onImagesSettled: () => {
                            if (ctrl.signal.aborted) return;
                            liveMode = 'wait';
                            sendFlushMarker();
                        },
                        onProgress: (done, total) => {
                            if (!ctrl.signal.aborted) { liveDone = done; liveTotal = total; }
                        }
                    });
                    liveDone = res.done || 0;
                    if (ctrl.signal.aborted || (res && res.aborted)) {
                        stopLiveTimer();
                        clearTimeout(readyTimeout);
                        if (activeGmSessionStop) { activeGmSessionStop(); activeGmSessionStop = null; }
                        if (activeTwoStage && activeTwoStage.sessionId === sessionId) activeTwoStage = null;
                        setPanelStatus('已取消后台准备', false, 0);
                        return;
                    }
                    if (!flushMarkerSent) sendFlushMarker();
                    maybeNotifyReady();
                } catch (err) {
                    stopLiveTimer();
                    if (readyTimeout) clearTimeout(readyTimeout);
                    if (activeGmSessionStop) { activeGmSessionStop(); activeGmSessionStop = null; }
                    if (activeTwoStage && activeTwoStage.sessionId === sessionId) activeTwoStage = null;
                    const aborted = isAbortError(err) || ctrl.signal.aborted;
                    setPanelStatus(aborted ? '已取消采集' : formatErrorMessage(err), !aborted, aborted ? 0 : undefined);
                    if (aborted) readySessionAction = null;
                    finishBusyState();
                } finally {
                    if (ctrl.signal.aborted) { if (readyTimeout) clearTimeout(readyTimeout); finishBusyState(); }
                }
            })();
        }

        async function runSingleAssetRetry(s, assetId, fullRes, sendMsg) {
            if (!s || !assetId || s !== activeTwoStage) return;
            if (s.ctx && s.ctx.gmDeadCircuit) s.ctx.gmDeadCircuit = false;
            const job = s.jobsByAssetId.get(assetId);
            const busyKey = fullRes ? assetId + ':full' : assetId;
            if (!job || s.retrying.has(busyKey)) return;
            s.retrying.add(busyKey);
            try {
                const signal = new AbortController().signal;
                const record = await runTwoStageAssetJob(job, s.ctx, signal, { fullRes });
                if (record) {
                    s.archive.assets[assetId] = record;
                    sendMsg({ type: 'LOOMINARY_ASSET_UPDATE', sessionId: s.sessionId, updates: [{ assetId, record }], retry: true });
                }
            } catch (err) {
                const failedRecord = buildFailedAssetRecord({
                    filename: job.filename, mimeType: job.mime, origin: job.origin, url: job.url || '',
                    messageRefs: job.messageRefs, error: formatErrorMessage(err)
                });
                sendMsg({ type: 'LOOMINARY_ASSET_UPDATE', sessionId: s.sessionId, updates: [{ assetId, record: failedRecord }], retry: true });
            } finally {
                s.retrying.delete(busyKey);
            }
        }

        function prioritizeIdsForSession(s, assetIds) {
            if (!s || !Array.isArray(assetIds)) return;
            if (typeof s.prioritize === 'function') {
                try { s.prioritize(assetIds); } catch (_) {}
            } else {
                if (!Array.isArray(s.pendingPrioritizeIds)) s.pendingPrioritizeIds = [];
                for (const raw of assetIds) {
                    const id = String(raw || '');
                    if (id && !s.pendingPrioritizeIds.includes(id)) s.pendingPrioritizeIds.push(id);
                }
            }
        }

        async function runBatchFetchForSession(s, msg, sendGm) {
            if (s && s.ctx && s.ctx.gmDeadCircuit) s.ctx.gmDeadCircuit = false;
            const batchId = String(msg.batchId || '');
            if (!batchId || s.runningBatches.has(batchId) || s.completedBatchIds.has(batchId)) return;
            s.runningBatches.add(batchId);
            const merged = new Map();
            for (const it of (Array.isArray(msg.items) ? msg.items : [])) {
                const id = String((it && it.assetId) || '');
                if (!id) continue;
                const prev = merged.get(id);
                merged.set(id, { assetId: id, fullRes: Boolean((prev && prev.fullRes) || (it && it.fullRes)) });
            }
            const items = Array.from(merged.values());
            const signal = new AbortController().signal;
            let done = 0, ok = 0, failed = 0;
            try {
                const batchConcurrency = (s.archive && s.archive.metadata && s.archive.metadata.platform === 'gemini') ? 2 : 4;
                await mapWithConcurrency(items, batchConcurrency, async (item) => {
                    const job = s.jobsByAssetId.get(item.assetId);
                    let record = null;
                    if (job && !signal?.aborted) {
                        record = await runTwoStageAssetJob(job, s.ctx, signal, { fullRes: item.fullRes });
                        if (record) {
                            if (item.fullRes && (job.isImage || isImageAssetJob(job)) && record.status === 'embedded' && s.fullQualityAssetIds) {
                                s.fullQualityAssetIds.add(job.assetId);
                            }
                            s.archive.assets[job.assetId] = record;
                        }
                    }
                    if (record && record.status === 'embedded') ok += 1;
                    else if (record && record.status !== 'skipped') failed += 1;
                    done += 1;
                    if (record) {
                        sendGm({ type: 'LOOMINARY_ASSET_UPDATE', sessionId: s.sessionId, updates: [{ assetId: item.assetId, record }], progress: { done, total: items.length } });
                    }
                }, signal);
            } finally {
                s.runningBatches.delete(batchId);
                s.completedBatchIds.add(batchId);
                sendGm({ type: 'CA_ASSETS_BATCH_DONE', sessionId: s.sessionId, batchId, done, total: items.length, stats: { total: items.length, ok, failed } });
            }
        }

        function handleSourceGmControlMessage(s, msg, sendGm) {
            if (!s || s !== activeTwoStage || !msg || msg.sessionId !== s.sessionId) return;
            if (msg.type === 'LOOMINARY_RETRY_ASSET') {
                runSingleAssetRetry(s, String(msg.assetId || ''), msg.fullRes === true, sendGm);
            } else if (msg.type === 'LOOMINARY_PRIORITIZE_ASSETS') {
                prioritizeIdsForSession(s, msg.assetIds);
            } else if (msg.type === 'CA_FETCH_ASSETS_BATCH') {
                runBatchFetchForSession(s, msg, sendGm);
            }
        }

        async function handleRetryAssetMessage(event) {
            const s = activeTwoStage;
            if (!s || s.useGmBridge || !event || event.data?.type !== 'LOOMINARY_RETRY_ASSET') return;
            if (event.origin !== s.targetOrigin || event.data.sessionId !== s.sessionId) return;
            const innerD = event.data.data && typeof event.data.data === 'object' ? event.data.data : null;
            const assetId = String(event.data.assetId || (innerD && innerD.assetId) || '');
            const fullRes = event.data.fullRes === true || (innerD && innerD.fullRes === true);
            const dest = (s.viewerWin && !s.viewerWin.closed) ? s.viewerWin : event.source;
            await runSingleAssetRetry(s, assetId, fullRes, (msg) => postMessageToViewer(dest, msg, s.targetOrigin));
        }
        function handlePrioritizeAssetsMessage(event) {
            const s = activeTwoStage;
            if (!s || s.useGmBridge || !event || !event.data || event.data.type !== 'LOOMINARY_PRIORITIZE_ASSETS') return;
            if (event.origin !== s.targetOrigin || event.data.sessionId !== s.sessionId) return;
            prioritizeIdsForSession(s, event.data.assetIds);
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

        function getDirectExportModules() {
            const w = (typeof window !== 'undefined' && window) ? window : globalThis;
            const ca = w.ChatArchive || (typeof globalThis !== 'undefined' ? globalThis.ChatArchive : null) || {};
            if (!ca.Adapters || !ca.MarkdownBuilder) throw new Error('同仓 Markdown/解析模块未加载（请检查脚本管理器的 @require 是否成功获取 GitHub Pages 脚本）');
            const JSZipCtor = w.JSZip || (typeof globalThis !== 'undefined' ? globalThis.JSZip : null) || (pw && pw.JSZip);
            return { AdaptersMod: ca.Adapters, MarkdownBuilder: ca.MarkdownBuilder, JSZipCtor };
        }

        function onDirectExportClicked(kind) {
            if (collectAbortCtrl) return;
            unlockSharedAudioContext();
            const cfg = {
                'md-text': { assetMode: 'none', label: '纯文本 .md 文本附件', fullRes: false },
                'md-images': { assetMode: 'images', label: '带图 .md 图片与附件', fullRes: false },
                zip: { assetMode: 'all', label: '全量 ZIP 高清原图与附件', fullRes: true },
                json: { assetMode: 'images', label: 'JSON 图片与附件', fullRes: false }
            }[kind] || { assetMode: 'images', label: '导出附件', fullRes: false };

            const ctrl = new AbortController();
            collectAbortCtrl = ctrl;
            let directLeftTab = false;
            const onVis = () => { if (document.visibilityState === 'hidden') directLeftTab = true; };
            const onBlur = () => { directLeftTab = true; };
            document.addEventListener('visibilitychange', onVis);
            window.addEventListener('blur', onBlur);
            const tSession0 = performance.now();
            let liveText = '后台拉取会话文字…';
            let livePct = 1;
            const liveTimer = setInterval(() => {
                if (ctrl.signal.aborted) return;
                setPanelStatus(`${liveText} · 已用 ${((performance.now() - tSession0) / 1000).toFixed(1)} 秒`, false, livePct);
            }, 250);
            const stopLiveTimer = () => clearInterval(liveTimer);
            ctrl.signal.addEventListener('abort', stopLiveTimer, { once: true });
            setPanelOpen(true);
            syncCollectButtons();
            setPanelStatus('后台拉取会话文字… · 已用 0.0 秒', false, 1);

            (async () => {
                try {
                    const handler = PLATFORM_HANDLERS[State.platform] || PLATFORM_HANDLERS.chatgpt;
                    const { archive, jobs, allJobs, ctx: chatCtx } = await handler.collectText(
                        { assetMode: cfg.assetMode, signal: ctrl.signal },
                        (text, pct) => { if (!ctrl.signal.aborted) { liveText = text; livePct = Math.min(45, pct || 0); } }
                    );
                    if (ctrl.signal.aborted) throw makeAbortError();
                    const assetCtx = chatCtx || {};
                    assetCtx.sessionModeVerified = false;

                    let targetJobs = jobs || [];
                    if (kind === 'md-text') targetJobs = (allJobs || []).filter((j) => isAutoFetchTextJob(j));
                    else if (kind === 'zip') targetJobs = (allJobs && allJobs.length ? allJobs : jobs) || [];

                    const orderedJobs = prioritizeTwoStageJobs(targetJobs);
                    let unauthHostHint = '';
                    try {
                        const j0 = orderedJobs[0];
                        const u0 = j0 ? ((Array.isArray(j0.candidateUrls) && j0.candidateUrls[0]) || j0.url || '') : '';
                        const h0 = u0 ? new URL(u0).hostname.toLowerCase() : '';
                        if (u0 && !isSameOriginResourceUrl(u0) && h0 && !isHostAuthorized(h0)) {
                            unauthHostHint = `首次访问 ${h0}（若弹授权页请点「总是允许全部域名」）· `;
                        }
                    } catch (_) {}
                    const total = orderedJobs.length;
                    let done = 0;
                    const workers = archive.metadata?.platform === 'gemini' ? GEMINI_STREAM_CONCURRENCY : CONCURRENCY;
                    await mapWithConcurrency(orderedJobs, workers, async (job) => {
                        const rec = await runTwoStageAssetJob(job, assetCtx, ctrl.signal, { fullRes: cfg.fullRes });
                        if (rec) archive.assets[job.assetId] = rec;
                        done += 1;
                        if (!ctrl.signal.aborted) {
                            liveText = `${assetCtx.sessionModeVerified ? '' : unauthHostHint}${cfg.label}：${done}/${total}`;
                            livePct = total ? Math.round(45 + (done / total) * 50) : 95;
                        }
                    }, ctrl.signal);
                    if (ctrl.signal.aborted) throw makeAbortError();

                    const title = String(archive.metadata?.title || 'conversation');
                    const baseName = Utils.sanitizeFilename(title || 'conversation');
                    if (kind === 'json') {
                        const filename = makeDefaultFilename(archive);
                        Utils.downloadJSON(JSON.stringify(archive), filename);
                        stopLiveTimer();
                        setPanelStatus(`已下载 ${filename}（实测 ${((performance.now() - tSession0) / 1000).toFixed(1)} 秒）`, false, 100, 15000);
                    } else if (kind === 'zip') {
                        liveText = '正在打包全量 ZIP';
                        const { AdaptersMod, MarkdownBuilder, JSZipCtor } = getDirectExportModules();
                        if (!JSZipCtor) throw new Error('JSZip 未加载，无法打包 ZIP');
                        const parsed = AdaptersMod.parseArchive(archive);
                        const conv = parsed && parsed.conversations && parsed.conversations[0];
                        if (!conv) throw new Error('未解析到可导出的会话');
                        const plan = MarkdownBuilder.buildExportPlan(conv, { imageMode: 'relative', includeTextAttachments: true, citationMode: 'links' });
                        const zip = new JSZipCtor();
                        zip.file('conversation.md', plan.markdown);
                        for (const f of plan.attachmentFiles || []) {
                            if (f.blob) zip.file(f.path, f.blob);
                            else if (f.rawBuffer) zip.file(f.path, f.rawBuffer);
                            else if (f.encoding === 'utf8') zip.file(f.path, f.data || '');
                            else zip.file(f.path, String(f.data || '').replace(/^data:[^,]+,/, ''), { base64: true });
                        }
                        const bytes = await zip.generateAsync({ type: 'uint8array' });
                        Utils.downloadBlob(new Blob([bytes], { type: 'application/zip' }), `${baseName}.zip`);
                        stopLiveTimer();
                        setPanelStatus(`已下载 ${baseName}.zip（实测 ${((performance.now() - tSession0) / 1000).toFixed(1)} 秒）`, false, 100, 15000);
                    } else {
                        const { AdaptersMod, MarkdownBuilder } = getDirectExportModules();
                        const parsed = AdaptersMod.parseArchive(archive);
                        const conv = parsed && parsed.conversations && parsed.conversations[0];
                        if (!conv) throw new Error('未解析到可导出的会话');
                        const imageMode = kind === 'md-text' ? 'link' : 'inline-data';
                        const plan = MarkdownBuilder.buildMarkdown(conv, { imageMode, includeTextAttachments: true, citationMode: 'links' });
                        Utils.downloadBlob(new Blob([plan.markdown], { type: 'text/markdown;charset=utf-8' }), `${baseName}.md`);
                        stopLiveTimer();
                        setPanelStatus(`已下载 ${baseName}.md（实测 ${((performance.now() - tSession0) / 1000).toFixed(1)} 秒）`, false, 100, 15000);
                    }
                    if (directLeftTab || document.visibilityState !== 'visible' || !document.hasFocus()) playReadyChimeSound();
                } catch (err) {
                    stopLiveTimer();
                    if (isAbortError(err) || ctrl.signal.aborted) setPanelStatus('已取消下载', false, 0);
                    else setPanelStatus(formatErrorMessage(err), true, 0);
                } finally {
                    stopLiveTimer();
                    document.removeEventListener('visibilitychange', onVis);
                    window.removeEventListener('blur', onBlur);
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
            toggle.title = '在工作台打开（后台静默准备，悬停展开直下与设置）';
            toggle.setAttribute('aria-label', 'Chat Archive 在工作台打开');
            safeSetInnerHTML(toggle, archiveBoxIcon);
            earClip.appendChild(toggle);

            const panel = document.createElement('div');
            panel.id = 'chat-archive-panel';
            const previewIcon = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 4h6v6M20 4l-9 9M19 13v6a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1h6"/></svg>';
            const dlIcon = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 4v11M7.5 11.5 12 16l4.5-4.5M4 20h16"/></svg>';
            const gearIcon = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82.33l.06.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>';
            const codeIcon = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m8 7-5 5 5 5M16 7l5 5-5 5M13.5 5l-3 14"/></svg>';
            const mdIcon = '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><path d="M14 3v6h6M8 13h8M8 17h5"/></svg>';
            const imgIcon = '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="8.5" cy="9.5" r="1.5"/><path d="m21 15-5-5L5 20"/></svg>';
            const zipIcon = '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="18" height="5" rx="1"/><path d="M5 8v11a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8M10 12h4"/></svg>';
            safeSetInnerHTML(panel, `
                <div class="ca-row-main">
                    <button type="button" class="ca-main-btn ca-btn-primary" data-role="preview" title="在工作台后台静默打开：文字、图片与 ≤5MB 文本附件就绪后自动呈现">${previewIcon}<span class="ca-btn-label">在工作台打开</span></button>
                </div>
                <div class="ca-row-tools ca-row-md">
                    <button type="button" class="ca-tool-btn" data-role="md-text" title="纯文本直下：仅拉取文字与 ≤5MB 文本/代码附件，0 图片请求">${mdIcon}<span>纯文本 .md</span></button>
                    <button type="button" class="ca-tool-btn" data-role="md-images" title="带图直下：拉齐文字、轻量文本附件与全部图片，生成内嵌 Base64 的单文件 .md">${imgIcon}<span>带图 .md</span></button>
                </div>
                <div class="ca-row-tools ca-row-archive">
                    <button type="button" class="ca-tool-btn" data-role="download-zip" title="全量离线 ZIP：高清原图（=s0）与全部二进制附件打包">${zipIcon}<span>下载 ZIP</span></button>
                    <button type="button" class="ca-tool-btn" data-role="download-json" title="后台生成完整 conversation-archive JSON 并下载">${dlIcon}<span>下载 JSON</span></button>
                    <button type="button" class="ca-icon-btn" data-role="toggle-advanced" aria-expanded="false" title="设置" aria-label="设置">${gearIcon}</button>
                </div>
                <div class="ca-status-wrap" hidden>
                    <div class="ca-status" data-role="status">就绪</div>
                    <div class="ca-progress-track"><div class="ca-progress-bar" data-role="progress-bar"></div></div>
                    <button type="button" class="ca-btn-cancel" data-role="cancel" hidden>取消</button>
                    <button type="button" class="ca-btn-view-now" data-role="view-now" hidden>立即查看</button>
                </div>
                <details class="ca-details" data-role="advanced-details">
                    <summary>设置</summary>
                    <label class="ca-label" style="margin-top:0">工作台 URL</label>
                    <input type="text" class="ca-input" data-role="viewer-url" placeholder="https://sgndai.github.io/chat-archive/" spellcheck="false" aria-label="工作台 URL">
                    <div class="ca-dock-seg" role="group" aria-label="停靠位置" style="margin-top:6px">
                        <button type="button" data-dock-value="composer-right">输入框右</button>
                        <button type="button" data-dock-value="composer-left">输入框左</button>
                    </div>
                    <div data-role="chatgpt-workspace-wrap" class="ca-field-block">
                        <label class="ca-label">ChatGPT Team Account ID（留空则不携带）</label>
                        <input type="text" class="ca-input" data-role="workspace-id" placeholder="ChatGPT-Account-Id" spellcheck="false">
                    </div>
                    <button type="button" class="ca-main-btn ca-btn-secondary" data-role="download-clean-dom" style="width:100%;font-size:11.5px;margin-top:8px;">${codeIcon}<span>精简排障 DOM (.txt)</span></button>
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
            const wsIdInput = q('[data-role="workspace-id"]');
            wsWrap.style.display = State.platform === 'chatgpt' ? 'block' : 'none';
            wsIdInput.value = State.workspaceId;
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
            const activateReadyWorkbench = (e) => {
                e.stopPropagation();
                if (readySessionAction && activePreviewSession && typeof activePreviewSession.activateWorkbench === 'function') {
                    activePreviewSession.activateWorkbench();
                    readySessionAction = null;
                    setPanelStatus('已请求切换到工作台', false, 100);
                    updateStatusWrapVisibility();
                }
            };
            q('[data-role="view-now"]').addEventListener('click', activateReadyWorkbench);
            q('[data-role="status"]').addEventListener('click', (e) => { if (readySessionAction) activateReadyWorkbench(e); });
            q('[data-role="preview"]').addEventListener('click', (e) => { e.stopPropagation(); onPreviewClicked(); });
            q('[data-role="md-text"]').addEventListener('click', (e) => { e.stopPropagation(); onDirectExportClicked('md-text'); });
            q('[data-role="md-images"]').addEventListener('click', (e) => { e.stopPropagation(); onDirectExportClicked('md-images'); });
            q('[data-role="download-zip"]').addEventListener('click', (e) => { e.stopPropagation(); onDirectExportClicked('zip'); });
            q('[data-role="download-json"]').addEventListener('click', (e) => { e.stopPropagation(); onDirectExportClicked('json'); });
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
                    readySessionAction = null;
                    setPanelStatus('正在取消采集…', false);
                }
            });

            const onHostEnter = () => {
                hostPointerInside = true;
                if (hoverCloseTimer) { clearTimeout(hoverCloseTimer); hoverCloseTimer = null; }
                if (!container.classList.contains('chat-archive-open')) setPanelOpen(true);
            };
            const onHostLeave = () => {
                hostPointerInside = false;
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
                if (collectAbortCtrl) { setPanelOpen(true); return; }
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
            for (const ms of [60, 180, 450, 1000, 2200, 4000]) {
                setTimeout(() => scheduleDockPosition(), ms);
            }
            if (!State.dockLoadBound) {
                State.dockLoadBound = true;
                window.addEventListener('load', scheduleDockPosition, { once: true });
            }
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
                    const platformNow = detectPlatformByHost(location.hostname);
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
        const hostNow = String(location.hostname || '').toLowerCase();
        const isChatHostNow = /(^|\.)chatgpt\.com$|(^|\.)openai\.com$|(^|\.)gemini\.google\.com$/.test(hostNow);
        if (isChatHostNow) startUserscript();
        else startWorkbenchBridgeBootstrap();
    }
})();

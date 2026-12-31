// ==UserScript==
// @name         Chat Archive Exporter (ChatGPT / Gemini)
// @name:zh-CN   AI 对话单文件归档导出（ChatGPT / Gemini）
// @namespace    https://github.com/local/chat-archive
// @version      1.0.0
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
    const CONCURRENCY = 3;
    const MAX_GEMINI_PAGES = 200;
    const ASSET_TIMEOUT_MS = 25000;
    const GEMINI_PAGE_TIMEOUT_MS = 20000;

    const LS_KEYS = {
        includeAssets: 'chatArchive.includeAssets',
        viewerUrl: 'chatArchive.viewerUrl',
        workspaceType: 'chatArchive.workspaceType',
        workspaceId: 'chatArchive.workspaceId',
        floatPos: 'chatArchive.floatPos.v1'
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

    function sniffMimeType(bytes) {
        if (!bytes || bytes.length < 4) return '';
        if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
        if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
        if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) return 'image/gif';
        if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
            bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return 'image/webp';
        if (bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46) return 'application/pdf';
        return '';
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
            remote_url: job.url || '',
            message_refs: normalizeRefs(job.messageRefs || job.messageRef)
        };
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

    function normalizeLh3OriginalUrl(url) {
        if (typeof url !== 'string') return '';
        return url.replace(/=(?:s\d+|w\d+(?:-h\d+)?(?:-[a-zA-Z0-9_-]+)?|h\d+)$/i, '=s0');
    }

    function isGeminiGeneratedImageLeaf(node) {
        return Array.isArray(node) &&
            node.length >= 12 &&
            node[0] === null &&
            node[1] === 1 &&
            typeof node[2] === 'string' &&
            typeof node[3] === 'string' &&
            node[3].startsWith('https://lh3.googleusercontent.com/') &&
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
                    out.push({ filename: pick[2] || 'generated.png', url: normalizeLh3OriginalUrl(pick[3]), mime: pick[11] });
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
                if (typeof A[3] === 'string' && A[3]) {
                    out.push({
                        filename,
                        mime: mime || 'image/png',
                        url: normalizeLh3OriginalUrl(A[3]),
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

    function planGeminiAssetJobs(allTurnsOldestFirst, includeAssets, originBase = 'https://gemini.google.com', warnings = null) {
        const rawJobs = [];
        for (const T of allTurnsOldestFirst || []) {
            const responseId = T?.[0]?.[1];
            if (!responseId) continue;
            const userRef = `user:${responseId}`;
            for (const att of getGeminiUserAttachmentRefs(T, originBase, warnings)) rawJobs.push({ ...att, messageRef: userRef });
            for (const cand of getGeminiCandidateList(T)) {
                const candRef = `cand:${responseId}:${cand[0]}`;
                for (const img of extractGeminiGeneratedImages(cand)) {
                    rawJobs.push({ ...img, origin: 'assistant_generated', messageRef: candRef });
                }
                for (const f of getGeminiCodeGeneratedFileRefs(cand)) {
                    rawJobs.push({ ...f, origin: 'assistant_generated', messageRef: candRef });
                }
            }
        }

        const byUrl = new Map();
        for (const job of rawJobs) {
            if (!job || typeof job.url !== 'string' || !/^https?:\/\//i.test(job.url)) continue;
            const prev = byUrl.get(job.url);
            if (prev) {
                for (const r of normalizeRefs(job.messageRef || job.messageRefs)) uniquePush(prev.messageRefs, r);
                if (prev.filename === 'attachment' && job.filename && job.filename !== 'attachment') prev.filename = job.filename;
                if ((!prev.mime || prev.mime === 'application/octet-stream') && job.mime) prev.mime = job.mime;
            } else {
                byUrl.set(job.url, {
                    kind: 'url',
                    url: job.url,
                    filename: job.filename || 'attachment',
                    mime: job.mime || '',
                    origin: job.origin || 'user_upload',
                    isImage: Boolean(job.isImage),
                    messageRefs: normalizeRefs(job.messageRef || job.messageRefs)
                });
            }
        }

        const jobs = [];
        const pendingAssets = {};
        let seq = 0;
        for (const job of byUrl.values()) {
            seq += 1;
            job.assetId = `asset_${String(seq).padStart(4, '0')}`;
            jobs.push(job);
            if (includeAssets) pendingAssets[job.assetId] = buildPendingAssetRecord(job);
        }
        return { jobs: includeAssets ? jobs : [], pendingAssets };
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

        const State = {
            platform: location.hostname.includes('gemini.google.com') ? 'gemini' : 'chatgpt',
            chatgptAccessToken: null,
            isPanelPinned: false,
            panelInjected: false,
            includeAssets: localStorage.getItem(LS_KEYS.includeAssets) !== 'false',
            viewerUrl: gmGetPref(LS_KEYS.viewerUrl, DEFAULT_VIEWER_URL),
            workspaceType: localStorage.getItem(LS_KEYS.workspaceType) || 'personal',
            workspaceId: localStorage.getItem(LS_KEYS.workspaceId) || '',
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

        function fetchViaGM(url, headers = {}, timeoutMs = ASSET_TIMEOUT_MS, signal = null) {
            return new Promise((resolve, reject) => {
                if (signal && signal.aborted) { reject(makeAbortError()); return; }
                let settled = false;
                let timer = null;
                let reqHandle = null;
                let fbCtrl = null;
                const cleanup = () => {
                    if (timer) clearTimeout(timer);
                    if (signal && signal.removeEventListener) signal.removeEventListener('abort', onAbort);
                };
                const finish = (fn, val) => { if (settled) return; settled = true; cleanup(); fn(val); };
                const onAbort = () => {
                    try { if (reqHandle && typeof reqHandle.abort === 'function') reqHandle.abort(); } catch (_) {}
                    try { if (fbCtrl) fbCtrl.abort(); } catch (_) {}
                    finish(reject, makeAbortError());
                };
                if (signal) signal.addEventListener('abort', onAbort, { once: true });

                if (typeof GM_xmlhttpRequest === 'undefined') {
                    fbCtrl = new AbortController();
                    timer = setTimeout(() => { try { fbCtrl.abort(); } catch (_) {} finish(reject, new Error('下载超时')); }, timeoutMs);
                    pageFetch(url, { headers, credentials: 'include', signal: fbCtrl.signal })
                        .then((r) => (r.ok ? r.blob() : Promise.reject(new Error(`HTTP ${r.status}`))))
                        .then((b) => finish(resolve, b), (err) => finish(reject, (signal && signal.aborted) ? makeAbortError() : err));
                    return;
                }

                // Hard safety timer in addition to GM's own timeout, guarantees settle even if GM stalls.
                timer = setTimeout(() => {
                    try { if (reqHandle && typeof reqHandle.abort === 'function') reqHandle.abort(); } catch (_) {}
                    finish(reject, new Error(`下载超时（${Math.round(timeoutMs / 1000)} 秒）`));
                }, timeoutMs + 500);

                reqHandle = GM_xmlhttpRequest({
                    method: 'GET',
                    url,
                    headers,
                    responseType: 'blob',
                    anonymous: false,
                    timeout: timeoutMs,
                    onload: (r) => {
                        if (r.status >= 200 && r.status < 300) finish(resolve, r.response);
                        else finish(reject, new Error(`HTTP ${r.status}`));
                    },
                    onerror: (e) => finish(reject, new Error(e?.statusText || 'Network error')),
                    ontimeout: () => finish(reject, new Error(`下载超时（${Math.round(timeoutMs / 1000)} 秒）`)),
                    onabort: () => finish(reject, makeAbortError())
                });
            });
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
                    blob = await fetchViaGM(url, headers, 45000);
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
            const blob = await fetchViaGM(url, {}, timeoutMs, signal);
            return { buffer: await blob.arrayBuffer(), mimeType: blob.type || '' };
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
                assets: assetStore.assets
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
                assets: assets || {}
            };
        }

        async function collectGeminiArchive({ includeAssets, signal = null }, progress) {
            const { rawPages, warnings, loc, allTurnsOldestFirst } = await fetchGeminiRawPages({ signal }, progress);
            const assetStore = new AssetStore({ warnings });
            if (includeAssets) {
                const { jobs } = planGeminiAssetJobs(allTurnsOldestFirst, true, location.origin, warnings);
                let done = 0;
                progress(`正在下载图片与附件 (0/${jobs.length})…`, 50);
                await mapWithConcurrency(jobs, CONCURRENCY, async (job) => {
                    try {
                        const downloaded = await downloadUrlToBuffer(job.url, null, ASSET_TIMEOUT_MS, signal);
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

        async function collectGeminiTextArchive({ includeAssets = true, signal = null } = {}, progress = () => {}) {
            const { rawPages, warnings, loc, allTurnsOldestFirst } = await fetchGeminiRawPages({ signal }, progress);
            const planned = planGeminiAssetJobs(allTurnsOldestFirst, includeAssets, location.origin, warnings);
            const archive = buildGeminiArchiveObject(rawPages, allTurnsOldestFirst, loc, warnings, planned.pendingAssets);
            progress(`文字数据已读取（${allTurnsOldestFirst.length} 轮）`, 50);
            return { archive, jobs: planned.jobs };
        }

        async function collectChatGPTTextArchive({ includeAssets = true, signal = null } = {}, progress = () => {}) {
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
            const jobs = [];
            const pendingAssets = {};

            if (includeAssets) {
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
                        kind: 'url', task, url: task.url, filename: task.filename || 'attachment', mime: '',
                        origin: task.originType || 'assistant_generated', messageRefs: task.messageRefs || []
                    }))
                ];
                rawJobs.forEach((j, idx) => {
                    j.assetId = `asset_${String(idx + 1).padStart(4, '0')}`;
                    jobs.push(j);
                    pendingAssets[j.assetId] = buildPendingAssetRecord(j);
                });
            }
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
                assets: pendingAssets
            };
            return { archive, jobs, ctx: { conversationId, authHeaders, token } };
        }

        async function runTwoStageAssetJob(job, ctx, signal) {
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
                const downloaded = await downloadUrlToBuffer(job.url, null, ASSET_TIMEOUT_MS, signal);
                return buildEmbeddedAssetRecord(downloaded.buffer, { ...commonMeta, mimeType: downloaded.mimeType || job.mime, url: job.url });
            } catch (err) {
                if (isAbortError(err) || (signal && signal.aborted)) return null;
                return buildFailedAssetRecord({ ...commonMeta, url: job.url || '', error: formatErrorMessage(err) });
            }
        }

        async function buildCurrentArchive({ includeAssets = State.includeAssets, signal = null } = {}, progress = () => {}) {
            progress('开始读取会话数据...', 1);
            const archive = State.platform === 'gemini'
                ? await collectGeminiArchive({ includeAssets, signal }, progress)
                : await collectChatGPTArchive({ includeAssets, signal }, progress);
            if (signal && signal.aborted) throw makeAbortError();
            progress('归档数据已生成', 100);
            return archive;
        }

        // ----- Shadow DOM floating ball UI (free X/Y drag, click-only toggle) -----

        const collapseIcon = '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v3m0 12v3M3 12h3m12 0h3M5.6 5.6l2.1 2.1m8.6 8.6l2.1 2.1M5.6 18.4l2.1-2.1m8.6-8.6l2.1-2.1"/><circle cx="12" cy="12" r="3.2"/></svg>';

        const SHADOW_CSS = `
            :host {
                all: initial;
                position: fixed; width: 34px; height: 34px; z-index: 2147483647; display: block;
                font-family: system-ui, -apple-system, "Segoe UI", sans-serif;
                --ca-accent: #10a37f; --ca-accent-hover: #0d8c6d;
                --ca-bg: #f7f6f2; --ca-panel: #ffffff; --ca-text: #23262b; --ca-muted: #5c6270;
                --ca-border: #e1dfd8; --ca-input-bg: #ffffff; --ca-sub-bg: #f3f2ee; --ca-status-bg: #f5f4f0;
                --ca-error-text: #b42318; --ca-error-bg: rgba(217, 45, 32, 0.09);
            }
            :host(.ca-gemini) { --ca-accent: #1a73e8; --ca-accent-hover: #1559b8; }
            :host(.ca-dark) {
                --ca-accent: #19c37d; --ca-accent-hover: #2bd189;
                --ca-bg: #222327; --ca-panel: #2a2b30; --ca-text: #e9e7e2; --ca-muted: #a5a29a;
                --ca-border: #3b3d44; --ca-input-bg: #1d1e22; --ca-sub-bg: #303138; --ca-status-bg: #1e1f24;
                --ca-error-text: #f39a90; --ca-error-bg: rgba(240, 95, 82, 0.14);
            }
            :host(.ca-dark.ca-gemini) { --ca-accent: #669df6; --ca-accent-hover: #82b2f8; }
            *, *::before, *::after { box-sizing: border-box; }
            [hidden] { display: none !important; }
            .ca-wrap { position: relative; width: 34px; height: 34px; overflow: visible; }
            #chat-archive-toggle {
                position: relative; width: 34px; height: 34px; padding: 0; border-radius: 50%;
                background: var(--ca-bg); color: var(--ca-accent);
                border: 1.5px solid var(--ca-accent); opacity: 0.45;
                box-shadow: 0 2px 10px rgba(0,0,0,0.22);
                display: flex; align-items: center; justify-content: center;
                cursor: grab; user-select: none; touch-action: none; z-index: 2;
                transition: opacity 0.2s ease, background 0.15s ease, color 0.15s ease;
            }
            :host(:hover) #chat-archive-toggle,
            :host(.chat-archive-open) #chat-archive-toggle,
            :host(.ca-dragging) #chat-archive-toggle,
            :host(.ca-collecting) #chat-archive-toggle { opacity: 1; }
            #chat-archive-toggle:active { cursor: grabbing; }
            :host(.chat-archive-open) #chat-archive-toggle { color: #ffffff; background: var(--ca-accent); }
            :host(.ca-collecting) #chat-archive-toggle::after {
                content: ''; position: absolute; inset: -6px; border-radius: 50%;
                border: 2px solid transparent; border-top-color: var(--ca-accent); border-right-color: var(--ca-accent);
                animation: ca-spin 1s linear infinite; pointer-events: none;
            }
            @keyframes ca-spin { to { transform: rotate(360deg); } }
            #chat-archive-panel {
                display: none; position: absolute; width: 268px;
                max-height: calc(100vh - 20px); overflow-y: auto;
                background: var(--ca-panel); color: var(--ca-text);
                border: 1px solid var(--ca-border); border-radius: 11px; padding: 12px;
                box-shadow: 0 10px 28px rgba(0,0,0,0.28); z-index: 1;
            }
            :host(.chat-archive-open) #chat-archive-panel { display: block; }
            #chat-archive-panel[data-dir="left"] { right: calc(100% + 10px); left: auto; }
            #chat-archive-panel[data-dir="right"] { left: calc(100% + 10px); right: auto; }
            #chat-archive-panel[data-vdir="above"] { bottom: calc(100% + 10px); top: auto; }
            #chat-archive-panel[data-vdir="below"] { top: calc(100% + 10px); bottom: auto; }
            .ca-title { font-size: 13px; font-weight: 700; margin-bottom: 10px; display: flex; justify-content: space-between; align-items: center; }
            .ca-main-btn { display: block; width: 100%; border: none; border-radius: 7px; padding: 8px 10px; font-size: 12px; font-weight: 600; cursor: pointer; margin-bottom: 6px; text-align: left; }
            .ca-main-btn:disabled { opacity: 0.6; cursor: wait; }
            .ca-btn-primary { background: var(--ca-accent); color: #ffffff; }
            .ca-btn-primary:not(:disabled):hover { background: var(--ca-accent-hover); }
            .ca-btn-primary.ca-ready-btn { box-shadow: 0 0 0 3px var(--ca-border), 0 0 0 4px var(--ca-accent); font-weight: 700; }
            .ca-btn-secondary { background: var(--ca-sub-bg); color: var(--ca-text); border: 1px solid var(--ca-border); }
            .ca-btn-cancel { background: var(--ca-error-bg); color: var(--ca-error-text); border: 1px solid transparent; text-align: center; }
            .ca-row { display: flex; align-items: center; justify-content: space-between; font-size: 12px; margin: 8px 0; gap: 6px; }
            .ca-label { font-size: 12px; color: var(--ca-muted); margin-top: 6px; display: block; }
            .ca-input { width: 100%; font-size: 11px; padding: 5px 6px; border: 1px solid var(--ca-border); border-radius: 5px; margin-top: 3px; background: var(--ca-input-bg); color: var(--ca-text); }
            .ca-status { margin-top: 8px; font-size: 11px; color: var(--ca-muted); background: var(--ca-status-bg); border-radius: 5px; padding: 6px; min-height: 26px; line-height: 1.4; word-break: break-word; }
            .ca-status.ca-error { color: var(--ca-error-text); background: var(--ca-error-bg); }
            .ca-progress-track { height: 4px; background: var(--ca-border); border-radius: 3px; margin-top: 5px; overflow: hidden; }
            .ca-progress-bar { height: 100%; width: 0%; background: var(--ca-accent); transition: width 0.2s ease; }
            .ca-details { margin-top: 6px; border-top: 1px solid var(--ca-border); padding-top: 8px; }
            .ca-details summary { cursor: pointer; font-size: 11.5px; color: var(--ca-muted); display: flex; align-items: center; gap: 5px; list-style: none; user-select: none; }
            .ca-details summary::-webkit-details-marker { display: none; }
            .ca-details summary:hover { color: var(--ca-text); }
            .ca-details[open] summary { color: var(--ca-text); }
            .ca-field-block { border-top: 1px solid var(--ca-border); padding-top: 4px; margin-top: 4px; }
        `;

        let activeHost = null;
        let activeShadowRoot = null;
        let currentBallPos = null;
        let collectAbortCtrl = null;
        let activeTwoStage = null;
        let pendingReadyArchive = null;
        let pendingReadyFilename = '';
        let hostThemeObserver = null;

        function readSavedBallPos() {
            const vw = window.innerWidth || 1280;
            const vh = window.innerHeight || 800;
            const defaultPos = { x: vw - 84, y: vh - 108 };
            try {
                const saved = JSON.parse(localStorage.getItem(LS_KEYS.floatPos) || 'null');
                if (saved && Number.isFinite(Number(saved.x)) && Number.isFinite(Number(saved.y))) {
                    return clampBallPosition(Number(saved.x), Number(saved.y), vw, vh, FLOAT_BALL_SIZE);
                }
            } catch (_) {}
            return clampBallPosition(defaultPos.x, defaultPos.y, vw, vh, FLOAT_BALL_SIZE);
        }

        function applyFloatingPosition(hostEl, pos) {
            const el = hostEl || activeHost;
            if (!el) return;
            const p = clampBallPosition(pos ? pos.x : (currentBallPos ? currentBallPos.x : 0), pos ? pos.y : (currentBallPos ? currentBallPos.y : 0), window.innerWidth, window.innerHeight, FLOAT_BALL_SIZE);
            currentBallPos = p;
            el.style.left = p.x + 'px';
            el.style.top = p.y + 'px';
            if (activeShadowRoot) {
                const panelEl = activeShadowRoot.querySelector('#chat-archive-panel');
                if (panelEl) {
                    panelEl.dataset.dir = p.x > window.innerWidth / 2 ? 'left' : 'right';
                    panelEl.dataset.vdir = p.y > window.innerHeight / 2 ? 'above' : 'below';
                }
            }
        }

        function saveFloatingPosition() {
            if (!currentBallPos) return;
            try { localStorage.setItem(LS_KEYS.floatPos, JSON.stringify({ x: currentBallPos.x, y: currentBallPos.y })); } catch (_) {}
        }

        function setPanelOpen(open) {
            if (!activeHost) return;
            const next = Boolean(open);
            State.isPanelPinned = next;
            activeHost.classList.toggle('chat-archive-open', next);
            applyFloatingPosition(activeHost, currentBallPos);
        }

        function setPanelStatus(text, isError = false, percent = null) {
            const root = activeShadowRoot;
            if (!root) return;
            const st = root.querySelector('[data-role="status"]');
            const bar = root.querySelector('[data-role="progress-bar"]');
            if (st) {
                st.textContent = text;
                st.classList.toggle('ca-error', Boolean(isError));
            }
            if (bar && Number.isFinite(percent)) bar.style.width = `${Math.max(0, Math.min(100, percent))}%`;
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
            if (busy) {
                previewBtn.disabled = true;
                downloadBtn.disabled = true;
                if (previewTextBtn) { previewTextBtn.hidden = false; previewTextBtn.disabled = true; }
                previewBtn.textContent = '正在本页采集…';
                previewBtn.classList.remove('ca-ready-btn');
                cancelBtn.hidden = false;
                return;
            }
            previewBtn.disabled = false;
            downloadBtn.disabled = false;
            cancelBtn.hidden = true;
            if (previewTextBtn) { previewTextBtn.hidden = Boolean(pendingReadyArchive); previewTextBtn.disabled = Boolean(pendingReadyArchive); }
            if (pendingReadyArchive) {
                previewBtn.textContent = '打开工作台查看';
                previewBtn.classList.add('ca-ready-btn');
            } else {
                previewBtn.textContent = '预览与拆解';
                previewBtn.classList.remove('ca-ready-btn');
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

        function onPreviewClicked(opts = {}) {
            if (collectAbortCtrl) return;
            const effectiveIncludeAssets = typeof opts.forceIncludeAssets === 'boolean' ? opts.forceIncludeAssets : Boolean(State.includeAssets);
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
                            { includeAssets: effectiveIncludeAssets, signal: ctrl.signal },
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
                let flushTimer = null;
                try {
                    const includeAssets = effectiveIncludeAssets;
                    const { archive, jobs, ctx: chatCtx } = State.platform === 'gemini'
                        ? await collectGeminiTextArchive({ includeAssets, signal: ctrl.signal }, (text, pct) => setPanelStatus(text, false, pct))
                        : await collectChatGPTTextArchive({ includeAssets, signal: ctrl.signal }, (text, pct) => setPanelStatus(text, false, pct));
                    if (ctrl.signal.aborted) throw makeAbortError();

                    const filename = makeDefaultFilename(archive);
                    const pushed = await pushArchiveToViewer(viewerWin, archive, filename, target.targetOrigin, {
                        sessionId, deferredAssets: jobs.length > 0, assetTotal: jobs.length
                    });
                    if (!pushed || ctrl.signal.aborted) {
                        if (ctrl.signal.aborted) ctrl.abort();
                        return;
                    }
                    try { viewerWin.focus(); } catch (_) {}
                    activeTwoStage = { sessionId, viewerWin, targetOrigin: target.targetOrigin, jobsByAssetId: new Map(jobs.map(j => [j.assetId, j])), archive, ctx: chatCtx || {}, retrying: new Set() };
                    if (!jobs.length) {
                        setPanelStatus('已发送到工作台（无后台附件下载任务）', false, 100);
                        return;
                    }

                    let done = 0, okCount = 0, failCount = 0;
                    let queue = [];
                    const sendMsg = (msg) => {
                        try { if (!viewerWin.closed) viewerWin.postMessage(msg, target.targetOrigin); } catch (_) {}
                    };
                    const flushQueue = () => {
                        flushTimer = null;
                        if (!queue.length || ctrl.signal.aborted) return;
                        const batch = queue;
                        queue = [];
                        sendMsg({ type: 'LOOMINARY_ASSET_UPDATE', sessionId, updates: batch, progress: { done, total: jobs.length } });
                    };
                    const enqueueUpdate = (assetId, record) => {
                        queue.push({ assetId, record });
                        if (queue.length >= 4) {
                            if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
                            flushQueue();
                        } else if (!flushTimer) {
                            flushTimer = setTimeout(flushQueue, 80);
                        }
                    };

                    await mapWithConcurrency(jobs, CONCURRENCY, async (job) => {
                        const record = await runTwoStageAssetJob(job, chatCtx || {}, ctrl.signal);
                        if (ctrl.signal.aborted || !record) return;
                        archive.assets[job.assetId] = record;
                        if (record.status === 'embedded') okCount += 1; else failCount += 1;
                        done += 1;
                        enqueueUpdate(job.assetId, record);
                        setPanelStatus(`正文已在工作台显示 · 后台下载附件 ${done}/${jobs.length}（可取消）`, false, Math.round(50 + (done / jobs.length) * 50));
                    }, ctrl.signal);

                    if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
                    if (ctrl.signal.aborted) {
                        setPanelStatus(`已取消剩余附件下载（正文保留，已同步 ${done}/${jobs.length}）`, false, 0);
                        return;
                    }
                    flushQueue();
                    sendMsg({ type: 'LOOMINARY_ASSETS_DONE', sessionId, stats: { total: jobs.length, ok: okCount, failed: failCount } });
                    setPanelStatus(`全部完成：正文与 ${okCount}/${jobs.length} 项附件已同步${failCount ? `（${failCount} 项失败，已保留原链接回退）` : ''}`, false, 100);
                } catch (err) {
                    if (isAbortError(err) || ctrl.signal.aborted) {
                        setPanelStatus('已取消采集', false, 0);
                    } else {
                        setPanelStatus(formatErrorMessage(err), true);
                    }
                } finally {
                    if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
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
            if (event.source && event.source !== s.viewerWin) return;
            if (event.data.sessionId !== s.sessionId) return;
            const assetId = String(event.data.assetId || '');
            const job = s.jobsByAssetId.get(assetId);
            if (!job || s.retrying.has(assetId)) return;
            s.retrying.add(assetId);
            const sendRetryResult = (record) => {
                try {
                    if (s.viewerWin && !s.viewerWin.closed) {
                        s.viewerWin.postMessage({
                            type: 'LOOMINARY_ASSET_UPDATE',
                            sessionId: s.sessionId,
                            updates: [{ assetId, record }],
                            retry: true
                        }, s.targetOrigin);
                    }
                } catch (_) {}
            };
            try {
                const ctrl = new AbortController();
                const record = await runTwoStageAssetJob(job, s.ctx, ctrl.signal);
                if (record) {
                    s.archive.assets[assetId] = record;
                    sendRetryResult(record);
                }
            } finally {
                s.retrying.delete(assetId);
            }
        }
        if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
            window.addEventListener('message', (event) => { handleRetryAssetMessage(event); });
        }

        function onDownloadClicked() {
            if (collectAbortCtrl) return;
            const ctrl = new AbortController();
            collectAbortCtrl = ctrl;
            syncCollectButtons();
            setPanelStatus('开始采集并准备下载…', false, 1);
            (async () => {
                try {
                    const archive = await buildCurrentArchive(
                        { includeAssets: State.includeAssets, signal: ctrl.signal },
                        (text, pct) => setPanelStatus(text, false, pct)
                    );
                    if (ctrl.signal.aborted) throw makeAbortError();
                    const filename = makeDefaultFilename(archive);
                    Utils.downloadJSON(JSON.stringify(archive), filename);
                    const assetCount = Object.keys(archive.assets || {}).length;
                    setPanelStatus(`已下载 ${filename}（内嵌附件记录 ${assetCount} 项）`, false, 100);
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
            const existing = document.getElementById('chat-archive-controls');
            if (existing) existing.remove();

            const container = document.createElement('div');
            container.id = 'chat-archive-controls';
            container.style.cssText = 'position:fixed;left:0;top:0;width:34px;height:34px;z-index:2147483647;display:block;margin:0;padding:0;background:transparent;overflow:visible;';
            const shadow = container.attachShadow({ mode: 'open' });
            const styleEl = document.createElement('style');
            styleEl.textContent = SHADOW_CSS;
            shadow.appendChild(styleEl);

            const wrapEl = document.createElement('div');
            wrapEl.className = 'ca-wrap';
            shadow.appendChild(wrapEl);

            const toggle = document.createElement('button');
            toggle.type = 'button';
            toggle.id = 'chat-archive-toggle';
            toggle.title = 'Chat Archive Exporter';
            safeSetInnerHTML(toggle, collapseIcon);
            wrapEl.appendChild(toggle);

            const panel = document.createElement('div');
            panel.id = 'chat-archive-panel';
            const gearIcon = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>';
            safeSetInnerHTML(panel, `
                <div class="ca-title"><span>Chat Archive</span><span class="ca-platform"></span></div>
                <button type="button" class="ca-main-btn ca-btn-primary" data-role="preview">预览与拆解</button>
                <button type="button" class="ca-main-btn ca-btn-secondary" data-role="preview-text-only" title="仅拉取对话文字快速打开工作台，不下载图片与生成附件">仅预览文字</button>
                <button type="button" class="ca-main-btn ca-btn-secondary" data-role="download">下载 JSON</button>
                <button type="button" class="ca-main-btn ca-btn-cancel" data-role="cancel" hidden>取消采集</button>
                <label class="ca-row"><span>含附件/图片</span><input type="checkbox" data-role="include-assets"></label>
                <div class="ca-status" data-role="status">就绪</div>
                <div class="ca-progress-track"><div class="ca-progress-bar" data-role="progress-bar"></div></div>
                <details class="ca-details" data-role="advanced-details">
                    <summary>${gearIcon}<span>连接与高级设置</span></summary>
                    <label class="ca-label">工作台地址（Viewer URL）<small style="display:block;font-weight:400;opacity:0.82;margin-top:2px;line-height:1.4">支持本地 http://localhost:8070/ 或 GitHub Pages 在线地址（如 https://&lt;用户名&gt;.github.io/chat-archive/），自动保存（GM_setValue）</small></label>
                    <input type="text" class="ca-input" data-role="viewer-url" placeholder="https://sgndai.github.io/chat-archive/" spellcheck="false">
                    <div data-role="chatgpt-workspace-wrap" class="ca-field-block">
                        <label class="ca-row"><span>团队空间（ChatGPT-Account-Id）</span><input type="checkbox" data-role="team-mode"></label>
                        <div data-role="workspace-id-wrap" style="display:none;">
                            <label class="ca-label">工作区 ID</label>
                            <input type="text" class="ca-input" data-role="workspace-id" placeholder="输入 ChatGPT-Account-Id" spellcheck="false">
                        </div>
                    </div>
                    <button type="button" class="ca-main-btn ca-btn-secondary" data-role="download-clean-dom" style="font-size:11.5px;padding:6px 8px;margin-top:8px;margin-bottom:2px;">下载精简排障 DOM (.txt)</button>
                    <small style="display:block;font-weight:400;opacity:0.82;line-height:1.35;color:var(--ca-muted)">仅提取主对话区结构，剔除字体/样式/侧边栏与账号信息</small>
                </details>
            `);
            wrapEl.appendChild(panel);

            activeHost = container;
            activeShadowRoot = shadow;
            document.body.appendChild(container);
            State.isPanelPinned = false;
            applyHostAppearance();
            applyFloatingPosition(container, readSavedBallPos());

            if (!hostThemeObserver && typeof MutationObserver === 'function') {
                hostThemeObserver = new MutationObserver(() => applyHostAppearance());
                hostThemeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style', 'data-theme'] });
                if (document.body) hostThemeObserver.observe(document.body, { attributes: true, attributeFilter: ['class', 'style', 'data-theme'] });
            }

            const q = (sel) => panel.querySelector(sel);
            q('.ca-platform').textContent = State.platform === 'gemini' ? 'Gemini' : 'ChatGPT';
            const includeCb = q('[data-role="include-assets"]');
            includeCb.checked = State.includeAssets;
            includeCb.addEventListener('change', () => {
                State.includeAssets = includeCb.checked;
                localStorage.setItem(LS_KEYS.includeAssets, String(includeCb.checked));
            });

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
            q('[data-role="preview-text-only"]').addEventListener('click', () => onPreviewClicked({ forceIncludeAssets: false }));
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
            q('[data-role="cancel"]').addEventListener('click', () => {
                if (collectAbortCtrl) {
                    try { collectAbortCtrl.abort(); } catch (_) {}
                    setPanelStatus('正在取消采集…', false);
                }
            });

            q('[data-role="download"]').addEventListener('click', () => onDownloadClicked());

            applyFloatingPosition(container, currentBallPos);

            let dragStartX = 0, dragStartY = 0, originPos = null, dragging = false, suppressClick = false;
            toggle.addEventListener('pointerdown', (e) => {
                if (e.button !== 0) return;
                dragStartX = e.clientX;
                dragStartY = e.clientY;
                originPos = currentBallPos || readSavedBallPos();
                dragging = false;
                try { toggle.setPointerCapture(e.pointerId); } catch (_) {}
                const onMove = (ev) => {
                    const dx = ev.clientX - dragStartX;
                    const dy = ev.clientY - dragStartY;
                    if (!dragging && Math.hypot(dx, dy) <= 5) return;
                    dragging = true;
                    activeHost.classList.add('ca-dragging');
                    applyFloatingPosition(container, clampBallPosition(originPos.x + dx, originPos.y + dy, window.innerWidth, window.innerHeight, FLOAT_BALL_SIZE));
                    ev.preventDefault();
                    ev.stopPropagation();
                };
                const onUp = (ev) => {
                    window.removeEventListener('pointermove', onMove, true);
                    window.removeEventListener('pointerup', onUp, true);
                    try { toggle.releasePointerCapture(ev.pointerId); } catch (_) {}
                    activeHost.classList.remove('ca-dragging');
                    if (dragging) {
                        saveFloatingPosition();
                        suppressClick = true;
                        setTimeout(() => { suppressClick = false; }, 200);
                        ev.preventDefault();
                        ev.stopPropagation();
                    }
                    dragging = false;
                };
                window.addEventListener('pointermove', onMove, true);
                window.addEventListener('pointerup', onUp, true);
            }, true);

            toggle.addEventListener('click', (e) => {
                if (suppressClick) {
                    suppressClick = false;
                    e.preventDefault();
                    e.stopPropagation();
                    e.stopImmediatePropagation();
                    return;
                }
                e.stopPropagation();
                setPanelOpen(!activeHost.classList.contains('chat-archive-open'));
            }, true);

            if (!State.ballResizeBound) {
                State.ballResizeBound = true;
                window.addEventListener('resize', () => { if (activeHost) applyFloatingPosition(activeHost, currentBallPos); });
            }

            State.panelInjected = true;
            return true;
        }

        function startKeepAlive() {
            let timer = null;
            const check = () => {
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
            DEFAULT_VIEWER_URL,
            FILE_ENDPOINT_TEMPLATES,
            AssetStore,
            getAssetFingerprint,
            isTextAsset,
            buildEmbeddedAssetRecord,
            buildFailedAssetRecord,
            buildPendingAssetRecord,
            getGeminiCodeGeneratedFileRefs,
            planGeminiAssetJobs,
            resolveMimeType,
            sniffMimeType,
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

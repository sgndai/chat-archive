/*
 * markdown-builder.js
 * Pure Markdown export builder. Uses ContentNormalizer for DIL/entity/citation/math cleaning.
 * Runs in browser (window.ChatArchive.MarkdownBuilder) and Node (module.exports).
 */
(function () {
    'use strict';

    const root = typeof window !== 'undefined' ? window : globalThis;
    root.ChatArchive = root.ChatArchive || {};

    const ContentNormalizer = root.ChatArchive.ContentNormalizer || (typeof require === 'function' ? require('./content-normalizer.js') : null);
    const Adapters = root.ChatArchive.Adapters || (typeof require === 'function' ? require('./adapters.js') : null);
    const PROCESS_KINDS = Adapters ? Adapters.PROCESS_KINDS : new Set(['thinking', 'tool_call', 'tool_result', 'web_search', 'empty_event', 'artifact']);
    const VIRTUAL_ROOT = '__ROOT__';

    const DEFAULT_OPTIONS = {
        scope: 'current',             // 'current' active branch | 'all' all branches
        commentaryMode: 'omit',       // 'omit' | 'merge' | 'separate'
        citationMode: 'links',        // 'strip' | 'links'
        includeThinking: false,
        includeTools: false,
        includeTextAttachments: true,
        includeArtifactContent: true,
        includeTimestamps: false,
        manualOverrides: null,        // { [nodeId]: boolean }
        defaultChecked: true,
        selectedNodeIds: null,        // optional explicit array/Set of node ids
        exactSelectedNodes: false,    // bypass manualOverrides/isNodeChecked for explicit selectedNodeIds
        branchSelection: null,
        imageMode: 'relative'
    };

    function normalizeOptions(options) {
        const merged = Object.assign({}, DEFAULT_OPTIONS, options || {});
        if (!['omit', 'merge', 'separate'].includes(merged.commentaryMode)) merged.commentaryMode = 'omit';
        merged.citationMode = merged.citationMode === 'links' ? 'links' : 'strip';
        if (!['relative', 'inline-data', 'link'].includes(merged.imageMode)) merged.imageMode = 'relative';
        return merged;
    }

    function isCommentaryNode(node) {
        return Boolean(node && (node.kind === 'commentary' || node.isCommentary));
    }

    const foldedCommentarySetCache = new WeakMap();
    function getFoldedCommentaryIdSet(conv) {
        if (!conv || typeof conv !== 'object' || !conv.nodesById) return new Set();
        if (foldedCommentarySetCache.has(conv)) return foldedCommentarySetCache.get(conv);
        const set = new Set();
        for (const n of conv.nodesById.values()) {
            if (Array.isArray(n.precedingCommentaryIds)) {
                for (const id of n.precedingCommentaryIds) set.add(id);
            }
        }
        foldedCommentarySetCache.set(conv, set);
        return set;
    }

    function isFoldedCommentary(conv, node, mode) {
        if (!isCommentaryNode(node)) return false;
        if (mode !== 'omit' && mode !== 'merge') return false;
        return getFoldedCommentaryIdSet(conv).has(node.id);
    }

    // Single source of truth for left-row checkbox state (shared by UI & builder).
    function isNodeChecked(node, options) {
        const opts = normalizeOptions(options);
        const overrides = opts.manualOverrides;
        if (overrides && Object.prototype.hasOwnProperty.call(overrides, node.id) && typeof overrides[node.id] === 'boolean') {
            return overrides[node.id];
        }
        if (isCommentaryNode(node) && opts.commentaryMode === 'omit') return false;
        return opts.defaultChecked !== false;
    }

    function isExportableMessageNode(node) {
        return Boolean(node && !node.isHidden && !PROCESS_KINDS.has(node.kind));
    }

    function getActivePathIds(conv, branchSelection) {
        if (Adapters) return Adapters.getActivePathIds(conv, branchSelection || {});
        const path = [];
        let parentKey = VIRTUAL_ROOT;
        const guard = new Set();
        while (!guard.has(parentKey)) {
            guard.add(parentKey);
            const children = parentKey === VIRTUAL_ROOT
                ? (conv.rootIds || []).map((id) => conv.nodesById.get(id)).filter(Boolean)
                : (conv.nodesById.get(parentKey)?.childIds || []).map((id) => conv.nodesById.get(id)).filter((n) => n && !n.isHidden);
            if (!children.length) break;
            const chosen = children.find((c) => c.id === (branchSelection || {})[parentKey]) || children[0];
            path.push(chosen.id);
            parentKey = chosen.id;
        }
        return path;
    }

    function dfsVisibleOrder(conv) {
        const order = [];
        const visited = new Set();
        function visit(id) {
            if (visited.has(id) || !conv.nodesById.has(id)) return;
            visited.add(id);
            const n = conv.nodesById.get(id);
            if (n.isHidden) {
                for (const cid of n.childIds || []) visit(cid);
                return;
            }
            order.push(id);
            for (const cid of n.childIds || []) visit(cid);
        }
        for (const rid of conv.rootIds || []) visit(rid);
        for (const id of conv.nodesById.keys()) visit(id);
        return order;
    }

    function getCandidateMessageNodes(conv, options) {
        const opts = normalizeOptions(options);
        let orderedIds;
        if (opts.scope === 'all') orderedIds = dfsVisibleOrder(conv);
        else orderedIds = getActivePathIds(conv, opts.branchSelection || {});
        let nodes = orderedIds.map((id) => conv.nodesById.get(id)).filter(isExportableMessageNode)
            .filter((n) => !isFoldedCommentary(conv, n, opts.commentaryMode));

        if (opts.selectedNodeIds) {
            const set = opts.selectedNodeIds instanceof Set ? opts.selectedNodeIds : new Set(opts.selectedNodeIds);
            if (opts.scope === 'all' || opts.selectedNodeIds instanceof Set) {
                // Include explicitly selected nodes even if off current branch when scope is 'all'.
                if (opts.scope === 'all') {
                    const inList = new Set(nodes.map((n) => n.id));
                    for (const id of set) {
                        if (!inList.has(id)) {
                            const n = conv.nodesById.get(id);
                            if (isExportableMessageNode(n)) nodes.push(n);
                        }
                    }
                }
            }
            nodes = nodes.filter((n) => set.has(n.id));
        }
        return nodes;
    }

    function decodeBase64Utf8(b64) {
        if (typeof b64 !== 'string' || !b64) return '';
        try {
            if (typeof Buffer !== 'undefined') return Buffer.from(b64, 'base64').toString('utf8');
            const bin = atob(b64);
            const bytes = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
            return new TextDecoder('utf-8').decode(bytes);
        } catch (_) { return ''; }
    }

    function looksLikeTextAsset(rec) {
        if (!rec) return false;
        const mime = String(rec.mime_type || rec.mimeType || rec.mime || '').toLowerCase();
        if (mime.startsWith('text/') || /json|xml|javascript|x-sh|csv/.test(mime)) return true;
        return /\.(txt|md|markdown|json|jsonl|csv|tsv|py|js|jsx|ts|tsx|mjs|cjs|html|htm|css|scss|less|xml|yaml|yml|toml|ini|cfg|conf|env|sql|sh|bash|zsh|ps1|bat|tex|c|cpp|cc|h|hpp|java|kt|swift|rs|go|rb|php|lua|r|vue|svelte|log)$/i.test(String(rec.filename || ''));
    }

    function dynamicFence(content, minLen = 3) {
        let maxRun = 0;
        const matches = String(content || '').match(/`+/g) || [];
        for (const run of matches) if (run.length > maxRun) maxRun = run.length;
        const len = Math.max(minLen, maxRun + 1);
        return '`'.repeat(len);
    }

    function pad2(n) { return String(n).padStart(2, '0'); }

    function attachmentDateStr(node) {
        const d = node && node.timestamp ? new Date(node.timestamp) : new Date();
        const valid = d && Number.isFinite(d.getTime()) ? d : new Date();
        return `${valid.getFullYear()}-${pad2(valid.getMonth() + 1)}-${pad2(valid.getDate())}`;
    }

    function splitAttachmentFilename(filename) {
        const clean = String(filename || 'attachment').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/, '').trim() || 'attachment';
        const m = clean.match(/^(.*?)(\.[A-Za-z0-9]{1,12})$/);
        if (m && m[1]) return { base: m[1], ext: m[2] };
        return { base: clean, ext: '' };
    }

    function escapeBracketText(s) { return String(s || '').replace(/[\[\]]/g, (c) => (c === '[' ? '【' : '】')); }

    function encodeMarkdownLinkPath(p) {
        return encodeURI(String(p)).replace(/\(/g, '%28').replace(/\)/g, '%29');
    }

    function imageRemoteUrl(b, rec) {
        const pool = [b && b.fullUrl, rec && rec.full_url, b && b.remoteUrl, rec && rec.remote_url];
        for (const u of pool) {
            if (typeof u === 'string' && /^https?:\/\//i.test(u)) return u;
        }
        return '';
    }

    function plainAssetRemoteUrl(b, rec) {
        const pool = [b && b.remoteUrl, rec && rec.remote_url];
        for (const u of pool) {
            if (typeof u === 'string' && /^https?:\/\//i.test(u)) return u;
        }
        return '';
    }

    function bytesToBase64Str(u8) {
        if (typeof Buffer !== 'undefined') return Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength).toString('base64');
        let bin = '';
        for (let i = 0; i < u8.length; i++) bin += String.fromCharCode(u8[i]);
        return btoa(bin);
    }

    function extractInlineBase64(rec) {
        if (!rec) return '';
        if (typeof rec.data === 'string' && rec.data && rec.encoding !== 'utf8') {
            const clean = rec.data.replace(/^data:[^,]+,/, '').trim();
            if (clean) return clean;
        }
        const rb = rec.rawBuffer;
        if (rb) {
            if (Object.prototype.toString.call(rb) === '[object ArrayBuffer]') return bytesToBase64Str(new Uint8Array(rb));
            if (ArrayBuffer.isView(rb) && rb.byteLength > 0) return bytesToBase64Str(new Uint8Array(rb.buffer, rb.byteOffset, rb.byteLength));
            if (typeof rb.byteLength === 'number' && rb.byteLength > 0) {
                try { return bytesToBase64Str(new Uint8Array(rb)); } catch (_) {}
            }
        }
        return '';
    }

    function createAttachmentPlan(conv, selectedNodes) {
        const pathByBlock = new Map();
        const fileByPath = new Map();
        const usedPaths = new Set();
        let metadataOnlyCount = 0;
        const mediaBlocks = [];
        for (const node of selectedNodes || []) {
            for (const b of node.blocks || []) {
                if (b.type !== 'image' && b.type !== 'attachment') continue;
                mediaBlocks.push({ node, b });
                const rec = b.assetId && conv.assets ? conv.assets[b.assetId] : null;
                const hasBlob = Boolean(rec && rec.blob && typeof rec.blob.size === 'number' && rec.blob.size > 0);
                const hasRawBuffer = Boolean(rec && rec.rawBuffer && (rec.rawBuffer.byteLength > 0 || (rec.rawBuffer.buffer && rec.rawBuffer.byteLength > 0)));
                const hasBase64 = Boolean(rec && typeof rec.data === 'string' && rec.data);
                const hasBinary = Boolean(rec && (hasBlob || hasRawBuffer || hasBase64) && rec.status !== 'failed' && !b.failed);
                if (!hasBinary) { metadataOnlyCount++; continue; }
                const original = b.filename || rec.filename || 'attachment';
                const { base, ext } = splitAttachmentFilename(original);
                const dateStr = attachmentDateStr(node);
                let name = `${base}_${dateStr}${ext}`;
                let seq = 2;
                while (usedPaths.has(`attachments/${name}`)) {
                    name = `${base}_${dateStr}_${seq}${ext}`;
                    seq++;
                }
                const relPath = `attachments/${name}`;
                usedPaths.add(relPath);
                pathByBlock.set(b, relPath);
                fileByPath.set(relPath, {
                    path: relPath,
                    filename: original,
                    mimeType: rec.mime_type || b.mimeType || 'application/octet-stream',
                    encoding: rec.encoding === 'utf8' ? 'utf8' : (hasBlob || hasRawBuffer ? 'binary' : 'base64'),
                    data: hasBase64 ? rec.data : '',
                    blob: rec.blob && typeof rec.blob.size === 'number' ? rec.blob : null,
                    rawBuffer: rec.rawBuffer || null
                });
            }
        }
        return { pathByBlock, fileByPath, mediaCount: mediaBlocks.length, metadataOnlyCount };
    }

    function decodeAssetTextContent(rec) {
        if (!rec || typeof rec !== 'object') return '';
        if (typeof rec._decodedText === 'string' && rec._decodedText) return rec._decodedText;
        if (rec.encoding === 'utf8' && typeof rec.data === 'string' && rec.data) return rec.data;
        if (typeof rec.data === 'string' && rec.data.trim()) {
            const fromB64 = decodeBase64Utf8(rec.data.replace(/^data:[^,]+,/, '').trim());
            if (fromB64) return fromB64;
        }
        const rb = rec.rawBuffer;
        if (rb) {
            try {
                const dec = new TextDecoder('utf-8');
                if (Object.prototype.toString.call(rb) === '[object ArrayBuffer]') return dec.decode(new Uint8Array(rb));
                if (ArrayBuffer.isView(rb) && rb.byteLength > 0) return dec.decode(new Uint8Array(rb.buffer, rb.byteOffset, rb.byteLength));
                if (typeof rb.byteLength === 'number' && rb.byteLength > 0) return dec.decode(new Uint8Array(rb));
            } catch (_) {}
        }
        return '';
    }

    function renderAssetBlocks(conv, blocks, opts, pathByBlock, onPathEmitted, inlineSink) {
        const out = [];
        for (const b of blocks || []) {
            const relPath = pathByBlock ? pathByBlock.get(b) : null;
            const rec = conv.assets && b.assetId ? conv.assets[b.assetId] : null;
            if (b.type === 'image') {
                const name = escapeBracketText(b.filename || rec?.filename || 'image');
                const remoteUrl = imageRemoteUrl(b, rec);
                if (opts.imageMode === 'inline-data') {
                    const hasBin = rec && rec.status !== 'failed' && !b.failed;
                    const b64 = hasBin ? extractInlineBase64(rec) : '';
                    if (b64) {
                        const mime = String(rec.mime_type || rec.mime || b.mimeType || 'image/png').split(';')[0].trim() || 'image/png';
                        const idx = inlineSink ? inlineSink.length : 0;
                        if (inlineSink) inlineSink.push(`![${name}](data:${mime};base64,${b64})`);
                        out.push(`\u0000LOOMINARY_INLINE_IMG_${idx}\u0000`);
                    } else if (remoteUrl) {
                        out.push(`[图片: ${name}](${encodeMarkdownLinkPath(remoteUrl)})`);
                    } else {
                        out.push(`[图片: ${name}]`);
                    }
                } else if (opts.imageMode === 'link') {
                    out.push(remoteUrl ? `[图片: ${name}](${encodeMarkdownLinkPath(remoteUrl)})` : `[图片: ${name}]`);
                } else {
                    const relPath = pathByBlock ? pathByBlock.get(b) : null;
                    if (relPath) {
                        onPathEmitted && onPathEmitted(relPath);
                        out.push(`![${escapeBracketText(b.filename || 'image')}](${encodeMarkdownLinkPath(relPath)})`);
                    } else if (remoteUrl) {
                        out.push(`[图片: ${name}](${encodeMarkdownLinkPath(remoteUrl)})`);
                    } else {
                        out.push(`[图片: ${name}]`);
                    }
                }
            } else if (b.type === 'attachment') {
                const label = escapeBracketText(b.filename || rec?.filename || 'attachment');
                const remote = plainAssetRemoteUrl(b, rec);
                const text = (opts.includeTextAttachments && rec && looksLikeTextAsset(rec)) ? decodeAssetTextContent(rec) : '';
                const pushInlineText = () => {
                    const fence = dynamicFence(text, 4);
                    const extMatch = String(b.filename || '').match(/\.([A-Za-z0-9]+)$/);
                    const langTag = extMatch ? (extMatch[1].toLowerCase() === 'md' ? 'markdown' : extMatch[1].toLowerCase()) : 'text';
                    out.push(`<attachments>\n<file name="${String(b.filename || 'file.txt').replace(/"/g, '')}">\n${fence}${langTag}\n${text}\n${fence}\n</file>\n</attachments>`);
                };
                if (opts.imageMode === 'relative') {
                    if (relPath) {
                        onPathEmitted && onPathEmitted(relPath);
                        out.push(`[附件: ${label}](${encodeMarkdownLinkPath(relPath)})`);
                        if (text.trim()) pushInlineText();
                    } else {
                        out.push(remote ? `[附件: ${label}](${encodeMarkdownLinkPath(remote)})` : `[附件: ${label}]`);
                    }
                } else if (text.trim()) {
                    pushInlineText();
                } else {
                    out.push(remote ? `[附件: ${label}](${encodeMarkdownLinkPath(remote)})` : `[附件: ${label}]`);
                }
            } else if (b.type === 'artifact') {
                if (opts.includeArtifactContent && b.content && b.content.trim()) {
                    const lang = b.language || 'markdown';
                    const fence = dynamicFence(b.content, 3);
                    out.push(`**${b.kindLabel || 'Canvas'}：《${b.title || 'Untitled'}》**\n\n${fence}${lang}\n${b.content}\n${fence}`);
                } else {
                    out.push(`[${b.kindLabel || 'Canvas'}: ${b.title || 'Untitled'}]`);
                }
            }
        }
        return out.filter(Boolean);
    }

    function renderProcessSteps(conv, node, opts) {
        const ids = Array.isArray(node.processNodeIds) ? node.processNodeIds : [];
        if (!ids.length || (!opts.includeThinking && !opts.includeTools && !opts.includeArtifactContent)) return { markdown: '', count: 0 };
        const chunks = [];
        let includedSteps = 0;
        for (const pid of ids) {
            const pn = conv.nodesById.get(pid);
            if (!pn || pn.isHidden) continue;
            const blocks = Array.isArray(pn.blocks) ? pn.blocks : [];
            let renderedAny = false;

            const subBlocks = blocks.filter((b) => b.type === 'subagent');
            if (subBlocks.length && (opts.includeThinking || opts.includeTools)) {
                const lines = subBlocks.map((b, idx) => {
                    const status = b.completed ? '已完成' : '未完成/未知';
                    const row = [`- **子智能体 ${idx + 1}：${b.title || '子任务'}**（子会话 \`${b.subConvId || '未知'}\`，状态：${status}）`];
                    if (b.taskDesc) row.push(`  - 任务：${b.taskDesc}`);
                    for (const bullet of b.bullets || []) row.push(`  - ${bullet}`);
                    if (b.summary) row.push(`  - 结果摘要：${b.summary}`);
                    if (opts.includeTools && (b.actions || []).length) {
                        row.push('  - 搜索与工具轨迹：');
                        for (const a of b.actions) row.push(`    - ${a.tool ? `${a.tool}：` : ''}${a.label}`);
                    }
                    return row.join('\n');
                });
                chunks.push(lines.join('\n\n'));
                renderedAny = true;
            }

            if (pn.kind === 'thinking' && opts.includeThinking) {
                const texts = blocks.filter((b) => b.type === 'thinking' && b.text && b.text.trim())
                    .map((b) => ContentNormalizer.normalizeMarkdown(b.text, { citationMode: opts.citationMode }));
                if (texts.length) { chunks.push(`**思考摘要**\n\n${texts.join('\n\n')}`); renderedAny = true; }
            } else if (pn.kind === 'tool_call' && opts.includeTools) {
                for (const b of blocks) {
                    if (b.type !== 'tool_call') continue;
                    const content = b.input || '';
                    const fence = dynamicFence(content, 3);
                    chunks.push(`**工具调用 · ${b.name || pn.recipient || 'tool'}**\n\n${fence}${b.language || 'text'}\n${content}\n${fence}`);
                    renderedAny = true;
                }
            } else if ((pn.kind === 'tool_result' || pn.kind === 'web_search') && opts.includeTools) {
                for (const b of blocks) {
                    if (b.type === 'tool_result' && b.text) {
                        const text = b.text.length > 50000 ? b.text.slice(0, 50000) + '\n…（工具返回过长已截断，完整内容见原始归档）' : b.text;
                        const fence = dynamicFence(text, 3);
                        chunks.push(`**工具返回 · ${b.name || 'tool'}**\n\n${fence}text\n${text}\n${fence}`);
                        renderedAny = true;
                    } else if (b.type === 'web_search') {
                        const srcLinks = (b.sources || []).map((s) => `- [${String(s.title).replace(/[[\]]/g, '')}](${ContentNormalizer.cleanUrl(s.url)})`);
                        const head = `**搜索 / 浏览${b.query ? ' · ' + b.query : ''}**`;
                        if (srcLinks.length) { chunks.push(`${head}\n\n${srcLinks.join('\n')}`); renderedAny = true; }
                    }
                }
            }

            if (renderedAny) includedSteps++;
        }
        if (!chunks.length) return { markdown: '', count: 0 };
        return {
            markdown: `<details>\n<summary>思考与子任务过程（${includedSteps} 步）</summary>\n\n${chunks.join('\n\n')}\n\n</details>`,
            count: includedSteps
        };
    }

    function renderStructuredGemBlock(b) {
        const items = Array.isArray(b.items) ? b.items : [];
        if (b.type === 'carousel') {
            const out = [];
            for (const it of items) {
                if (!it || !it.url) continue;
                const alt = escapeBracketText(it.alt || it.caption || 'image');
                const pic = `![${alt}](${encodeMarkdownLinkPath(it.url)})`;
                out.push(it.page && /^https?:\/\//i.test(it.page) ? `[${pic}](${encodeMarkdownLinkPath(it.page)})` : pic);
                if (it.caption) out.push(`_${String(it.caption).replace(/\n+/g, ' ')}_`);
            }
            return out.join('\n\n');
        }
        if (b.type === 'timeline') {
            return items.map((it) => {
                const head = `- **${it.title || '事件'}**${it.time ? `（${it.time}）` : ''}`;
                const lines = String(it.body || '').trim().split('\n');
                if (!String(it.body || '').trim()) return head;
                return [head, ...lines.map((l) => (l.trim() ? `  ${l}` : ''))].join('\n');
            }).join('\n');
        }
        if (b.type === 'sequence') {
            return items.map((it, idx) => {
                const marker = `${idx + 1}. `;
                const head = `${marker}**${it.title || '步骤'}**${it.subtitle ? ` — ${it.subtitle}` : ''}`;
                const body = String(it.body || '').trim();
                if (!body) return head;
                const pad = ' '.repeat(marker.length);
                return [head, ...body.split('\n').map((l) => (l.trim() ? `${pad}${l}` : ''))].join('\n');
            }).join('\n');
        }
        return '';
    }

    function computeArtifactDownloadName(opts) {
        const o = opts || {};
        const safe = (s, fallback) => {
            const clean = String(s || '').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/, '').trim();
            return clean || fallback;
        };
        const orig = String(o.origFilename || '').trim();
        const title = String(o.title || '').trim();
        const origSplit = splitAttachmentFilename(orig || '');
        const ext = origSplit.ext || (o.ext ? (String(o.ext).startsWith('.') ? o.ext : `.${o.ext}`) : '.html');
        const baseTitle = safe(title, origSplit.base || 'artifact');
        if (o.manualName && String(o.manualName).trim()) {
            const mClean = safe(o.manualName, `artifact${ext}`);
            return /\.[A-Za-z0-9]{1,12}$/.test(mClean) ? mClean : mClean + ext;
        }
        const rule = o.rule || 'original';
        let baseName;
        if (rule === 'title') baseName = `${baseTitle}${ext}`;
        else if (rule === 'conv_title') baseName = `${safe(o.convTitle, '会话')}_${baseTitle}${ext}`;
        else baseName = orig ? safe(orig, `artifact${ext}`) : `${baseTitle}${ext}`;
        const used = o.usedNames;
        if (rule !== 'original' && used && typeof used.has === 'function') {
            const sp = splitAttachmentFilename(baseName);
            let candidate = baseName, n = 2;
            while (used.has(candidate)) candidate = `${sp.base}_${n++}${sp.ext}`;
            return candidate;
        }
        return baseName;
    }

    function collectWebSearchSources(conv, node) {
        const out = [];
        const seen = new Set();
        const pushOne = (s) => {
            if (!s || typeof s.url !== 'string') return;
            const url = ContentNormalizer.cleanUrl(s.url) || s.url;
            if (!/^https?:\/\//i.test(url) || seen.has(url)) return;
            seen.add(url);
            const title = String(s.title || s.name || url).replace(/[[\]\r\n]/g, ' ').replace(/\s+/g, ' ').trim() || url;
            out.push({ title, url });
        };
        for (const pid of (Array.isArray(node.processNodeIds) ? node.processNodeIds : [])) {
            const pn = conv.nodesById.get(pid);
            if (!pn || pn.kind !== 'web_search') continue;
            if (Array.isArray(pn.sources)) pn.sources.forEach(pushOne);
            if (Array.isArray(pn.metadataRef?.sources)) pn.metadataRef.sources.forEach(pushOne);
            for (const b of (Array.isArray(pn.blocks) ? pn.blocks : [])) {
                if (b && b.type === 'web_search' && Array.isArray(b.sources)) b.sources.forEach(pushOne);
            }
        }
        return out;
    }

    const HL_MD_BG = {
        yellow: 'rgba(234, 179, 8, 0.28)',
        green: 'rgba(34, 197, 94, 0.26)',
        blue: 'rgba(56, 189, 248, 0.26)',
        pink: 'rgba(244, 114, 182, 0.26)',
        purple: 'rgba(192, 132, 252, 0.28)'
    };

    function findHighlightSpans(text, hl, occurrence) {
        const needle = String(hl.text || '');
        if (!needle) return [];
        const hits = [];
        const plainIdx = [];
        const plainChars = [];
        const protectedRanges = [];
        const addRange = (a, b) => { if (b > a) protectedRanges.push([a, b]); };
        const fenceRe = /(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n\1(?=\n|$)|$)/g;
        let fm;
        while ((fm = fenceRe.exec(text)) !== null) addRange(fm.index, fm.index + fm[0].length);
        let i = 0;
        while (i < text.length) {
            if (protectedRanges.some(([a, b]) => i >= a && i < b)) { i++; continue; }
            const ch = text[i];
            if (ch === '`') {
                let n = 1;
                while (text[i + n] === '`') n++;
                const closeIdx = text.indexOf('`'.repeat(n), i + n);
                if (closeIdx > i) { addRange(i, closeIdx + n); i = closeIdx + n; continue; }
            }
            if (ch === '$' && text[i + 1] !== '$') {
                const closeD = text.indexOf('$', i + 1);
                if (closeD > i + 1 && closeD - i < 400) { addRange(i, closeD + 1); i = closeD + 1; continue; }
            }
            if (ch === '<') {
                const closeT = text.indexOf('>', i + 1);
                if (closeT > i && closeT - i < 300) { addRange(i, closeT + 1); i = closeT + 1; continue; }
            }
            i++;
        }
        protectedRanges.sort((a, b) => a[0] - b[0]);
        for (let p = 0; p < text.length; p++) {
            if (protectedRanges.some(([a, b]) => p >= a && p < b)) continue;
            plainIdx.push(p);
            plainChars.push(text[p]);
        }
        const hayChars = [];
        const hayMap = [];
        let prevSpace = false;
        for (let k = 0; k < plainChars.length; k++) {
            const ch = plainChars[k];
            if (/\s/.test(ch)) {
                if (prevSpace) continue;
                hayChars.push(' ');
                hayMap.push(k);
                prevSpace = true;
            } else {
                hayChars.push(ch);
                hayMap.push(k);
                prevSpace = false;
            }
        }
        const hay = hayChars.join('');
        const searchNeedle = needle.replace(/\s+/g, ' ').trim();
        if (!searchNeedle) return [];
        let pos = 0;
        while (pos <= hay.length - searchNeedle.length) {
            const at = hay.indexOf(searchNeedle, pos);
            if (at === -1) break;
            hits.push(at);
            pos = at + Math.max(1, searchNeedle.length);
        }
        if (!hits.length) return [];
        let chosen = hits[Math.min(Math.max(0, occurrence || 0), hits.length - 1)];
        if (hl.prefix) {
            const pref = String(hl.prefix).replace(/\s+/g, ' ').slice(-24);
            const matched = hits.find((h) => h >= pref.length && hay.slice(h - pref.length, h) === pref);
            if (matched !== undefined) chosen = matched;
        }
        const lastCharIdx = chosen + searchNeedle.length - 1;
        if (lastCharIdx >= hayMap.length || !hayMap.length) return [];
        const startTextIdx = plainIdx[hayMap[chosen]];
        const endTextIdx = plainIdx[hayMap[lastCharIdx]] + 1;
        return [[startTextIdx, endTextIdx]];
    }

    function applyHighlightsToMarkdown(md, highlights) {
        if (!Array.isArray(highlights) || !highlights.length || !md) return md;
        const valid = highlights.filter((h) => h && h.text);
        const spans = [];
        for (const h of valid) {
            const color = HL_MD_BG[h.color] ? h.color : 'yellow';
            const found = findHighlightSpans(md, h, h.occurrence || 0);
            for (const [s, e] of found) {
                if (e > s) spans.push({ s, e, color, id: h.id });
            }
        }
        if (!spans.length) return md;
        spans.sort((a, b) => (b.s - a.s) || (b.e - a.e));
        const accepted = [];
        for (const sp of spans) {
            if (accepted.some((a) => sp.s < a.e && a.s < sp.e)) continue;
            accepted.push(sp);
        }
        let out = md;
        for (const sp of accepted) {
            const inner = out.slice(sp.s, sp.e);
            if (!inner.trim()) continue;
            const bg = HL_MD_BG[sp.color];
            out = out.slice(0, sp.s) + '<mark data-color="' + sp.color + '" style="background-color: ' + bg + ';">' + inner + '</mark>' + out.slice(sp.e);
        }
        return out;
    }

    function renderNodeBody(conv, node, opts, pathByBlock, onPathEmitted, inlineSink = null) {
        const blocks = Array.isArray(node.blocks) ? node.blocks : [];
        const metadata = node.metadataRef || (node.rawRef && node.rawRef.metadata) || null;
        const parts = [];
        const seenArtIds = new Set();
        let textBuf = [];
        let hasArtifactContent = false;

        const flushText = () => {
            if (!textBuf.length) return;
            const rawRun = textBuf.map((b) => (b.rawText !== undefined ? b.rawText : b.text)).filter((s) => typeof s === 'string' && s.trim()).join('\n\n');
            textBuf = [];
            const normalized = ContentNormalizer.normalizeMarkdown(rawRun || '', {
                metadata,
                citationMode: opts.citationMode,
                fallbackMarkdown: node.fallbackMarkdown || ''
            });
            if (normalized.trim()) parts.push(normalized);
        };

        const emitAssetBlock = (b) => {
            const md = renderAssetBlocks(conv, [b], opts, pathByBlock, onPathEmitted, inlineSink);
            if (md.length) {
                parts.push(md.join('\n\n'));
                if (b.type === 'artifact') hasArtifactContent = true;
            }
        };

        for (const b of blocks) {
            if (!b) continue;
            if (b.type === 'text' || b.type === 'commentary') { textBuf.push(b); continue; }
            if (b.type === 'image' || b.type === 'attachment' || b.type === 'artifact') {
                flushText();
                if (b.type === 'artifact') {
                    if (seenArtIds.has(b.artifactId)) continue;
                    seenArtIds.add(b.artifactId);
                }
                emitAssetBlock(b);
            } else if (b.type === 'carousel' || b.type === 'timeline' || b.type === 'sequence') {
                flushText();
                const md = renderStructuredGemBlock(b);
                if (md.trim()) parts.push(md);
            } else if (b.type === 'code_exec' && b.content && b.content.trim()) {
                flushText();
                const fence = dynamicFence(b.content, 3);
                const label = b.mode === 'stdout' ? '**运行输出**' : `**代码执行${b.language ? `（${b.language}）` : ''}**`;
                parts.push(`${label}\n\n${fence}${b.language || 'text'}\n${b.content}\n${fence}`);
            }
        }
        flushText();
        if (!parts.length && node.rawText && String(node.rawText).trim()) {
            const fallbackText = ContentNormalizer.normalizeMarkdown(node.rawText, {
                metadata, citationMode: opts.citationMode, fallbackMarkdown: node.fallbackMarkdown || ''
            });
            if (fallbackText.trim()) parts.push(fallbackText);
        }

        const tailArtifacts = [];
        for (const pid of node.processNodeIds || []) {
            const pn = conv.nodesById.get(pid);
            if (!pn) continue;
            for (const b of pn.blocks || []) {
                if (b.type !== 'artifact' || seenArtIds.has(b.artifactId)) continue;
                seenArtIds.add(b.artifactId);
                tailArtifacts.push(b);
            }
        }
        if (tailArtifacts.length) {
            const tailMd = renderAssetBlocks(conv, tailArtifacts, opts, pathByBlock, onPathEmitted, inlineSink);
            if (tailMd.length) { parts.push(tailMd.join('\n\n')); hasArtifactContent = true; }
        }

        if (conv && conv.platform !== 'chatgpt' && opts.citationMode === 'links' && !opts.includeTools) {
            const sources = collectWebSearchSources(conv, node);
            if (sources.length) {
                const links = sources.map((s) => `[${s.title.replace(/\]/g, '')}](${encodeMarkdownLinkPath(s.url)})`);
                parts.push(`> 参考来源：${links.join(' · ')}`);
            }
        }

        const proc = renderProcessSteps(conv, node, opts);
        const finalParts = proc.markdown ? [proc.markdown, ...parts] : parts;
        return { body: finalParts.join('\n\n').trim(), hasArtifactContent };
    }

    function stripTrailingSeparators(body) {
        let value = String(body || '').trimEnd();
        while (value) {
            const next = value.replace(/(?:\r\n|\n|\r)[ \t]*(?:---+|\*{3,}|_{3,})[ \t]*$/, '').trimEnd();
            if (next === value) break;
            value = next;
        }
        return value;
    }

    function roleLabelForNode(node, conv) {
        if (node.kind === 'commentary' || node.isCommentary) return '过渡';
        if (node.role === 'user' || node.kind === 'user_message') return 'User';
        if (conv?.platform === 'gemini') return 'Gemini';
        if (conv?.platform === 'chatgpt') return 'GPT';
        const author = node.authorName && String(node.authorName).trim();
        return author && author !== 'assistant' ? author : 'AI';
    }

    function formatExportTime(iso) {
        if (!iso) return null;
        const d = new Date(iso);
        if (!Number.isFinite(d.getTime())) return null;
        const p = (n) => String(n).padStart(2, '0');
        return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
    }

    function formatDurationZh(ms) {
        const sec = Math.max(1, Math.round(ms / 1000));
        const h = Math.floor(sec / 3600);
        const m = Math.floor((sec % 3600) / 60);
        const s = sec % 60;
        const p = (n) => String(n).padStart(2, '0');
        if (h > 0) return `${h}小时${p(m)}分${p(s)}秒`;
        if (m > 0) return s ? `${m}分${p(s)}秒` : `${m}分`;
        return `${s}秒`;
    }

    function formatExportTiming(item) {
        const isUser = item.role === 'User';
        const sMs = item.sentAt ? Date.parse(item.sentAt) : NaN;
        const cMs = item.completedAt ? Date.parse(item.completedAt) : NaN;
        if (!isUser && Number.isFinite(sMs) && Number.isFinite(cMs) && cMs - sMs >= 1000) {
            const sd = new Date(sMs), cd = new Date(cMs);
            const p = (n) => String(n).padStart(2, '0');
            const sameDay = sd.getFullYear() === cd.getFullYear() && sd.getMonth() === cd.getMonth() && sd.getDate() === cd.getDate();
            const endText = sameDay
                ? `${p(cd.getHours())}:${p(cd.getMinutes())}:${p(cd.getSeconds())}`
                : `${p(cd.getMonth() + 1)}-${p(cd.getDate())} ${p(cd.getHours())}:${p(cd.getMinutes())}:${p(cd.getSeconds())}`;
            return `${formatExportTime(new Date(sMs).toISOString())} → ${endText} · 耗时 ${formatDurationZh(cMs - sMs)}`;
        }
        return formatExportTime(item.timestamp || item.sentAt || item.completedAt);
    }

    function buildMarkdown(conversation, options) {
        const opts = normalizeOptions(options);
        const candidates = getCandidateMessageNodes(conversation, opts);
        const selected = (opts.exactSelectedNodes && opts.selectedNodeIds) ? candidates : candidates.filter((n) => isNodeChecked(n, opts));
        const skippedFloors = candidates.length - selected.length;
        const attPlan = createAttachmentPlan(conversation, selected);
        const baseNodes = getCandidateMessageNodes(conversation, Object.assign({}, opts, { selectedNodeIds: null }));
        const floorNumById = new Map(baseNodes.map((n, i) => [n.id, i + 1]));
        const inlineSink = [];

        const items = [];
        for (const node of selected) {
            const itemPaths = new Set();
            const rendered = renderNodeBody(conversation, node, opts, attPlan.pathByBlock, (p) => itemPaths.add(p), inlineSink);
            const hlList = Array.isArray(conversation.highlights) ? conversation.highlights.filter((h) => h && h.nodeId === node.id) : [];
            const hlBody = applyHighlightsToMarkdown(rendered.body, hlList);
            const partsBeforeFormal = [];
            const nodeIsComm = isCommentaryNode(node);
            if (!nodeIsComm && (node.kind === 'assistant_message' || node.role === 'assistant') && opts.commentaryMode === 'merge' && Array.isArray(node.precedingCommentaryIds)) {
                const seenComm = new Set();
                for (const cid of node.precedingCommentaryIds) {
                    if (seenComm.has(cid)) continue;
                    seenComm.add(cid);
                    const cn = conversation.nodesById.get(cid);
                    if (!cn || cn.isHidden) continue;
                    const cr = renderNodeBody(conversation, cn, opts, attPlan.pathByBlock, (p) => itemPaths.add(p), inlineSink);
                    const chl = Array.isArray(conversation.highlights) ? conversation.highlights.filter((h) => h && h.nodeId === cn.id) : [];
                    const cb = applyHighlightsToMarkdown(cr.body, chl).trim();
                    if (cb) partsBeforeFormal.push(cb);
                }
            }
            const combinedRaw = [...partsBeforeFormal, hlBody].filter((s) => String(s || '').trim()).join('\n\n');
            const restored = opts.imageMode === 'inline-data'
                ? combinedRaw.replace(/\u0000LOOMINARY_INLINE_IMG_(\d+)\u0000/g, (m, idx) => inlineSink[Number(idx)] || '')
                : combinedRaw;
            const body = stripTrailingSeparators(restored);
            if (!ContentNormalizer.isMeaningfulMarkdown(body)) continue;
            items.push({
                node,
                role: roleLabelForNode(node, conversation),
                body,
                timestamp: node.timestamp || null,
                sentAt: node.sentAt || null,
                completedAt: node.completedAt || null,
                scheduledTask: node.scheduledTask || null,
                isCommentary: nodeIsComm,
                floorNumber: floorNumById.get(node.id) || 1,
                usedPaths: itemPaths
            });
        }
        const keptPaths = new Set();
        for (const item of items) for (const p of item.usedPaths) keptPaths.add(p);
        const attachmentFiles = [];
        for (const p of keptPaths) {
            const f = attPlan.fileByPath.get(p);
            if (f) attachmentFiles.push(f);
        }
        const attachmentMissingCount = items.reduce((sum, item) => sum +
            (item.node.blocks || []).filter((b) => (b.type === 'image' || b.type === 'attachment') && !attPlan.pathByBlock.has(b)).length, 0);

        const floors = items.map((item) => ({
            role: item.role,
            body: item.body,
            timestamp: item.timestamp,
            sentAt: item.sentAt,
            completedAt: item.completedAt,
            scheduledTask: item.scheduledTask,
            floorNumber: item.floorNumber
        }));

        const title = String(conversation.title || '对话导出').replace(/\s+/g, ' ').trim();
        const header = title && opts.includeTitle !== false ? `# ${title}\n\n` : '';
        const renderedFloors = floors.map((f) => {
            let head = `# ${f.floorNumber}. ${f.role}`;
            if (f.scheduledTask && f.scheduledTask.isAutoRun) {
                const t = String(f.scheduledTask.title || '').trim();
                head += t ? ` [定时任务: ${t}]` : ' [定时任务]';
            }
            if (opts.includeTimestamps === true) {
                const ts = formatExportTiming(f);
                if (ts) head += ` (${ts})`;
            }
            return `${head}\n\n${f.body.trim()}`;
        });
        const markdown = (header + renderedFloors.join('\n\n')).trimEnd() + '\n';

        return {
            markdown,
            stats: {
                charCount: markdown.length,
                floors: floors.length,
                messageCount: floors.length,
                candidateCount: candidates.length,
                skippedFloors,
                emptyFloorsRemoved: selected.length - items.length,
                commentaryMode: opts.commentaryMode,
                attachmentFilesCount: attachmentFiles.length,
                attachmentMissingCount
            },
            attachmentFiles,
            attachmentMissingCount
        };
    }

    root.ChatArchive.MarkdownBuilder = {
        DEFAULT_OPTIONS,
        normalizeOptions,
        isNodeChecked,
        isFoldedCommentary,
        computeArtifactDownloadName,
        getCandidateMessageNodes,
        applyHighlightsToMarkdown,
        buildMarkdown(conversation, options) { return buildMarkdown(conversation, options); },
        buildExportPlan(conversation, options) { return buildMarkdown(conversation, options); },
        selectExportNodes(conversation, options) { return getCandidateMessageNodes(conversation, options).filter((n) => isNodeChecked(n, options)); },
        summarizeSelection(conversation, options) { return buildMarkdown(conversation, options).stats; }
    };

    if (typeof module !== 'undefined' && module.exports) module.exports = root.ChatArchive.MarkdownBuilder;
})();

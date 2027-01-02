(function () {
    'use strict';

    const root = typeof window !== 'undefined' ? window : globalThis;
    root.ChatArchive = root.ChatArchive || {};

    const VIRTUAL_ROOT = '__ROOT__';
    // Internal process steps are grouped into their owning AI reply's detail tab, not left-list rows.
    const PROCESS_KINDS = new Set(['thinking', 'tool_call', 'tool_result', 'web_search', 'empty_event', 'artifact']);

    function isObject(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }

    function safeIsoTimestampFromParts(sec, nanos) {
        if (!Number.isFinite(sec)) return null;
        const n = Number(nanos);
        const ms = sec * 1000 + (Number.isFinite(n) ? n / 1e6 : 0);
        if (!Number.isFinite(ms)) return null;
        const d = new Date(ms);
        return Number.isFinite(d.getTime()) ? d.toISOString() : null;
    }

    function formatBytes(bytes) {
        const n = Number(bytes) || 0;
        if (n >= 1048576) return `${(n / 1048576).toFixed(1)} MB`;
        if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
        return `${n} B`;
    }

    function stripPointerPrefix(id) { return String(id || '').replace(/^(?:sediment|file-service):\/\//, ''); }

    // ---------------------------------------------------------------------
    // Persistent marks (message-level by stable node.id + conversation-level)
    // ---------------------------------------------------------------------

    function emptyMarkFlags() { return { starred: false, completed: false, deleted: false }; }

    function pickMarkFlags(raw) {
        const src = isObject(raw) ? raw : {};
        return { starred: Boolean(src.starred), completed: Boolean(src.completed), deleted: Boolean(src.deleted) };
    }

    function normalizeMarks(raw) {
        if (!isObject(raw)) return null;
        const messages = {};
        const rawMsgs = isObject(raw.messages) ? raw.messages : {};
        for (const [nodeId, entry] of Object.entries(rawMsgs)) {
            if (!nodeId || !isObject(entry)) continue;
            const flags = pickMarkFlags(entry);
            if (flags.starred || flags.completed || flags.deleted) messages[nodeId] = flags;
        }
        return {
            updated_at: typeof raw.updated_at === 'string' && raw.updated_at ? raw.updated_at : new Date(0).toISOString(),
            conversation: pickMarkFlags(raw.conversation),
            messages
        };
    }

    function getMarksStorageKey(platformOrConv, conversationId) {
        const platform = isObject(platformOrConv) ? platformOrConv.platform : platformOrConv;
        const cid = isObject(platformOrConv)
            ? (platformOrConv.conversationId || platformOrConv.id)
            : conversationId;
        return `chatArchive.marks.${platform}:${cid}`;
    }

    function getLocalStorageSafe() {
        try {
            if (typeof window !== 'undefined' && window.localStorage) return window.localStorage;
            if (typeof localStorage !== 'undefined') return localStorage;
        } catch (_) {}
        return null;
    }

    function readLocalMarks(platform, conversationId) {
        const store = getLocalStorageSafe();
        if (!store) return null;
        try {
            const raw = store.getItem(getMarksStorageKey(platform, conversationId));
            if (!raw) return null;
            return normalizeMarks(JSON.parse(raw));
        } catch (_) { return null; }
    }

    function mergeMarks(fileMarks, localMarks) {
        const f = normalizeMarks(fileMarks);
        const l = normalizeMarks(localMarks);
        let chosen = null;
        if (f && l) {
            const ft = Date.parse(f.updated_at) || 0;
            const lt = Date.parse(l.updated_at) || 0;
            chosen = lt >= ft ? l : f;
        } else chosen = l || f;
        if (!chosen) {
            return { updated_at: new Date().toISOString(), conversation: emptyMarkFlags(), messages: {} };
        }
        return JSON.parse(JSON.stringify(chosen));
    }

    function resolveInitialMarks(platform, conversationId, fileMarks) {
        return mergeMarks(fileMarks, readLocalMarks(platform, conversationId));
    }

    function isImageMime(mime, filename) {
        if (typeof mime === 'string' && mime.toLowerCase().startsWith('image/')) return true;
        return /\.(?:png|jpe?g|gif|webp|bmp|svg)$/i.test(String(filename || ''));
    }

    function makeAssetIndex(assets) {
        const byRef = new Map();
        const all = assets && typeof assets === 'object' ? assets : {};
        for (const [assetId, rec] of Object.entries(all)) {
            if (!rec || typeof rec !== 'object') continue;
            const refs = Array.isArray(rec.message_refs) ? rec.message_refs : [];
            for (const ref of refs) {
                if (!byRef.has(ref)) byRef.set(ref, []);
                byRef.get(ref).push(assetId);
            }
        }
        return { all, byRef };
    }

    function buildAssetBlocks(assetIds, assetsAll, seenSet) {
        const blocks = [];
        for (const assetId of assetIds || []) {
            if (seenSet && seenSet.has(assetId)) continue;
            if (seenSet) seenSet.add(assetId);
            const rec = assetsAll[assetId];
            if (!rec) continue;
            if (rec.status === 'failed') {
                blocks.push({
                    type: isImageMime(rec.mime_type, rec.filename) ? 'image' : 'attachment',
                    assetId,
                    filename: rec.filename || 'attachment',
                    mimeType: rec.mime_type || 'application/octet-stream',
                    size: rec.size || 0,
                    encoding: rec.encoding || 'base64',
                    remoteUrl: rec.remote_url || rec.url || '',
                    status: rec.status,
                    error: rec.error || '',
                    failed: true
                });
            } else if (isImageMime(rec.mime_type, rec.filename)) {
                blocks.push({
                    type: 'image',
                    assetId,
                    filename: rec.filename || 'image.png',
                    mimeType: rec.mime_type || 'image/png',
                    size: rec.size || 0,
                    remoteUrl: rec.remote_url || rec.url || '',
                    status: rec.status || 'embedded'
                });
            } else {
                blocks.push({
                    type: 'attachment',
                    assetId,
                    filename: rec.filename || 'attachment',
                    mimeType: rec.mime_type || 'application/octet-stream',
                    size: rec.size || 0,
                    encoding: rec.encoding || 'base64',
                    remoteUrl: rec.remote_url || rec.url || '',
                    status: rec.status || 'embedded'
                });
            }
        }
        return blocks;
    }

    // ---------------------------------------------------------------------
    // ChatGPT classification & extraction
    // ---------------------------------------------------------------------

    function extractChatGPTPartsText(content) {
        if (!isObject(content)) return '';
        if (Array.isArray(content.parts)) {
            const strings = content.parts
                .filter((p) => typeof p === 'string' || (isObject(p) && typeof p.text === 'string'))
                .map((p) => (typeof p === 'string' ? p : p.text));
            return strings.join('\n\n');
        }
        if (typeof content.text === 'string') return content.text;
        if (typeof content.result === 'string') return content.result;
        return '';
    }

    function hasChatGPTMediaOrAttachments(msg) {
        const parts = Array.isArray(msg?.content?.parts) ? msg.content.parts : [];
        const hasPointer = parts.some((p) => isObject(p) && typeof p.asset_pointer === 'string');
        const atts = Array.isArray(msg?.metadata?.attachments) && msg.metadata.attachments.length > 0;
        return hasPointer || atts;
    }

    function classifyChatGPTNode(mappingNode) {
        const msg = mappingNode && mappingNode.message;
        if (!msg) {
            return { kind: 'system_root', isHidden: true, role: 'system', authorName: null, channel: null, recipient: null, contentType: null };
        }
        const roleRaw = msg.author?.role || '';
        const authorName = msg.author?.name || null;
        const channel = msg.channel || null;
        const recipient = msg.recipient || null;
        const contentType = msg.content?.content_type || null;
        const metaHidden = msg.metadata?.is_visually_hidden_from_conversation === true;

        let kind = 'raw';
        const role = (roleRaw === 'user' || roleRaw === 'assistant' || roleRaw === 'tool' || roleRaw === 'system') ? roleRaw : 'unknown';
        let forcedHidden = false;

        if (roleRaw === 'system' || contentType === 'user_editable_context' || contentType === 'model_editable_context') {
            kind = 'system_init';
            forcedHidden = true;
        } else if (roleRaw === 'user') {
            kind = 'user_message';
        } else if (roleRaw === 'tool' && ((authorName && authorName.startsWith('canmore.')) || msg.metadata?.canvas)) {
            kind = 'artifact';
        } else if (roleRaw === 'tool' && contentType === 'system_error') {
            kind = 'tool_result';
        } else if (contentType && (contentType === 'tether_browsing_display' || contentType === 'tether_quote' || contentType.startsWith('tether_'))) {
            kind = 'web_search';
        } else if (roleRaw === 'tool' || contentType === 'execution_output') {
            kind = 'tool_result';
        } else if (roleRaw === 'assistant' && contentType === 'thoughts') {
            kind = 'thinking';
        } else if (roleRaw === 'assistant' && contentType === 'reasoning_recap') {
            kind = 'thinking';
        } else if (roleRaw === 'assistant' && channel === 'commentary' && (!recipient || recipient === 'all')) {
            kind = 'commentary';
        } else if (roleRaw === 'assistant' && recipient && recipient !== 'all') {
            kind = 'tool_call';
        } else if (roleRaw === 'assistant' && contentType === 'code' && (!recipient || recipient === 'all')) {
            kind = 'assistant_message';
        } else if (roleRaw === 'assistant' && (contentType === 'text' || contentType === 'multimodal_text' || contentType === 'markdown')) {
            const text = extractChatGPTPartsText(msg.content);
            if (text.trim() || hasChatGPTMediaOrAttachments(msg)) kind = 'assistant_message';
            else kind = 'empty_event';
        }

        return {
            kind,
            isHidden: forcedHidden || metaHidden,
            role,
            authorName,
            channel,
            recipient,
            contentType
        };
    }

    function buildChatGPTBlocks(mappingNode, nodeId, cls, assetIndex, extraAssetIds = []) {
        const msg = mappingNode && mappingNode.message;
        if (!msg) return [];
        const content = msg.content || {};
        const meta = msg.metadata || {};
        const blocks = [];
        const seenAssetIds = new Set();
        const pushAssets = (ids) => {
            for (const b of buildAssetBlocks(ids, assetIndex.all, seenAssetIds)) blocks.push(b);
        };

        const refIds = [];
        for (const key of [msg.id, nodeId]) {
            if (!key) continue;
            for (const id of assetIndex.byRef.get(key) || []) if (!refIds.includes(id)) refIds.push(id);
        }

        const rawText = extractChatGPTPartsText(content);

        switch (cls.kind) {
            case 'system_root':
            case 'system_init':
                break;
            case 'user_message':
            case 'assistant_message':
            case 'commentary': {
                let text = rawText;
                if (cls.contentType === 'code' && text.trim()) text = '```' + (content.language || '') + '\n' + text + '\n```';
                if (text.trim()) blocks.push({ type: cls.kind === 'commentary' ? 'commentary' : 'text', text, rawText: text });
                pushAssets(refIds);
                break;
            }
            case 'thinking': {
                if (cls.contentType === 'thoughts' && Array.isArray(content.thoughts)) {
                    const parts = content.thoughts
                        .map((t) => {
                            if (!isObject(t)) return typeof t === 'string' ? t : '';
                            const summary = t.summary ? `**${t.summary}**\n\n` : '';
                            return `${summary}${t.content || ''}`.trim();
                        })
                        .filter(Boolean);
                    if (parts.length) blocks.push({ type: 'thinking', text: parts.join('\n\n---\n\n') });
                } else if (typeof content.content === 'string' && content.content.trim()) {
                    blocks.push({ type: 'thinking', text: content.content });
                } else if (rawText.trim()) {
                    blocks.push({ type: 'thinking', text: rawText });
                }
                break;
            }
            case 'tool_call': {
                let input = '';
                if (typeof content.text === 'string') input = content.text;
                else if (Array.isArray(content.parts) && content.parts.length) input = content.parts.map((p) => typeof p === 'string' ? p : JSON.stringify(p)).join('\n');
                else input = JSON.stringify(content);
                let language = cls.contentType === 'code' ? (content.language || 'text') : 'json';
                if (cls.recipient && cls.recipient.includes('python')) language = 'python';
                blocks.push({ type: 'tool_call', name: cls.recipient || 'tool', input: String(input || ''), language });
                if (cls.recipient === 'canmore.create_textdoc' || cls.recipient === 'update_textdoc' || cls.recipient === 'canmore.update_textdoc') {
                    let docTitle = cls.recipient;
                    let docContent = input;
                    try {
                        const parsed = JSON.parse(input);
                        if (parsed.textdoc && typeof parsed.textdoc === 'object') {
                            docTitle = parsed.textdoc.title || docTitle;
                            docContent = parsed.textdoc.content || parsed.textdoc.text || '';
                        } else if (typeof parsed.content === 'string') docContent = parsed.content;
                    } catch (_) {}
                    blocks.push({ type: 'artifact', artifactId: `${nodeId}_artifact`, title: docTitle, kindLabel: 'Canvas 草稿', content: docContent, language: 'markdown' });
                }
                pushAssets(refIds);
                break;
            }
            case 'tool_result': {
                let text = rawText;
                if (!text && content && typeof content === 'object') {
                    try { text = JSON.stringify(content, null, 2); } catch (_) { text = String(content); }
                }
                const isError = cls.contentType === 'system_error' || meta.error === true || meta.is_error === true;
                blocks.push({
                    type: 'tool_result',
                    name: cls.authorName || cls.recipient || 'tool',
                    text: String(text || '').trim() || (isError ? '工具执行报错（无文本详情）' : ''),
                    isError
                });
                pushAssets(refIds);
                break;
            }
            case 'web_search': {
                const refs = Array.isArray(meta.content_references) ? meta.content_references : [];
                const sources = [];
                const seenUrls = new Set();
                const collectSource = (it) => {
                    if (!isObject(it) || typeof it.url !== 'string' || !/^https?:\/\//.test(it.url)) return;
                    const url = it.url.replace(/([?&])utm_source=chatgpt\.com(&|$)/, (_m, a, b) => b ? a : '');
                    if (seenUrls.has(url)) return;
                    seenUrls.add(url);
                    sources.push({ title: String(it.title || it.url), url, site: it.attribution || it.site || '' });
                };
                for (const ref of refs) {
                    if (isObject(ref)) {
                        (ref.items || []).forEach(collectSource);
                        (ref.fallback_items || []).forEach(collectSource);
                        collectSource(ref);
                    }
                }
                const query = meta.search_query?.query || meta.query || (Array.isArray(content?.query) ? content.query.join(', ') : content?.query) || '';
                blocks.push({ type: 'web_search', query: String(query || ''), sources, text: String(rawText || '').trim(), raw: content });
                break;
            }
            case 'artifact': {
                const canvas = isObject(meta.canvas) ? meta.canvas : null;
                let title = canvas?.title || cls.authorName || 'Canvas Artifact';
                let bodyText = '';
                if (canvas && typeof canvas.content === 'string') bodyText = canvas.content;
                if (!bodyText && rawText) {
                    try {
                        const parsed = JSON.parse(rawText);
                        title = parsed.title || parsed.textdoc?.title || title;
                        bodyText = parsed.text || parsed.content || parsed.textdoc?.content || rawText;
                    } catch (_) { bodyText = rawText; }
                }
                blocks.push({ type: 'artifact', artifactId: msg.id || nodeId, title, kindLabel: 'Canvas', content: bodyText || JSON.stringify(content, null, 2) });
                pushAssets(refIds);
                break;
            }
            case 'empty_event': {
                blocks.push({
                    type: 'empty',
                    metadata: {
                        channel: cls.channel,
                        recipient: cls.recipient,
                        status: msg.status || null,
                        content_type: cls.contentType,
                        finish_details: meta.finish_details || null
                    }
                });
                break;
            }
            default: {
                blocks.push({ type: 'raw', label: cls.contentType || cls.authorName || 'raw message', data: msg });
                pushAssets(refIds);
            }
        }
        return blocks;
    }

    function finalizeConversationFields(conv) {
        const { nodesById } = conv;
        for (const node of nodesById.values()) {
            let pid = node.parentId;
            const guard = new Set();
            let visibleParent = null;
            while (pid && nodesById.has(pid) && !guard.has(pid)) {
                guard.add(pid);
                const parent = nodesById.get(pid);
                if (!parent.isHidden) { visibleParent = parent.id; break; }
                pid = parent.parentId;
            }
            node.visibleParentId = visibleParent;
        }
        conv.rootIds = [];
        conv.structuralRootIds = [];
        for (const node of nodesById.values()) {
            if (!node.parentId || !nodesById.has(node.parentId)) conv.structuralRootIds.push(node.id);
            if (!node.isHidden && node.visibleParentId === null) conv.rootIds.push(node.id);
        }
        if (!conv.defaultActivePathIds || conv.defaultActivePathIds.length === 0) {
            conv.defaultActivePathIds = computeGreedyDefaultPath(conv, null);
        }
        computeProcessAttachments(conv);
        if (!Array.isArray(conv.highlights)) conv.highlights = [];
        return conv;
    }

    // Attach chronological internal process steps to each assistant_message / commentary node.
    function computeProcessAttachments(conv) {
        const claimed = new Set();
        for (const node of conv.nodesById.values()) {
            node.processNodeIds = [];
            node.precedingCommentaryIds = [];
            if (node.isHidden || (node.kind !== 'assistant_message' && node.kind !== 'commentary')) continue;
            const collected = [];
            let pid = node.parentId;
            const guard = new Set();
            while (pid && conv.nodesById.has(pid) && !guard.has(pid)) {
                guard.add(pid);
                const parent = conv.nodesById.get(pid);
                if (parent.kind === 'user_message' || parent.kind === 'assistant_message' || parent.kind === 'commentary') break;
                if (PROCESS_KINDS.has(parent.kind)) { collected.push(parent.id); claimed.add(parent.id); }
                pid = parent.parentId;
            }
            collected.reverse();
            node.processNodeIds = collected;
        }

        for (const node of conv.nodesById.values()) {
            if (node.isHidden || node.kind !== 'assistant_message') continue;
            const commIds = [];
            let pid = node.parentId;
            const guard = new Set();
            while (pid && conv.nodesById.has(pid) && !guard.has(pid)) {
                guard.add(pid);
                const parent = conv.nodesById.get(pid);
                if (parent.kind === 'user_message' || parent.kind === 'assistant_message') break;
                if (!parent.isHidden && parent.kind === 'commentary') commIds.push(parent.id);
                pid = parent.parentId;
            }
            commIds.reverse();
            node.precedingCommentaryIds = commIds;
        }

        // Second pass: orphan process nodes (e.g. trailing canmore Canvas artifact nodes) belong to the preceding AI reply.
        const flatVisible = [];
        const visited = new Set();
        const walk = (id) => {
            if (visited.has(id) || !conv.nodesById.has(id)) return;
            visited.add(id);
            const n = conv.nodesById.get(id);
            if (!n.isHidden) flatVisible.push(n);
            for (const cid of n.childIds || []) walk(cid);
        };
        for (const rid of conv.structuralRootIds || []) walk(rid);

        let lastMsg = null;
        const orderIndex = new Map(flatVisible.map((n, i) => [n.id, i]));
        for (const n of flatVisible) {
            if (!PROCESS_KINDS.has(n.kind)) { lastMsg = n; continue; }
            if (!claimed.has(n.id) && lastMsg && (lastMsg.kind === 'assistant_message' || lastMsg.kind === 'commentary')) {
                lastMsg.processNodeIds.push(n.id);
            }
        }
        for (const node of conv.nodesById.values()) {
            node.processNodeIds.sort((a, b) => (orderIndex.get(a) || 0) - (orderIndex.get(b) || 0));
        }
    }

    function computeGreedyDefaultPath(conv, preferredSet) {
        const path = [];
        const visited = new Set();
        let parentKey = VIRTUAL_ROOT;
        while (!visited.has(parentKey)) {
            visited.add(parentKey);
            const children = getVisibleChildrenForParent(parentKey, conv).filter((n) => !visited.has(n.id));
            if (!children.length) break;
            let next = null;
            if (preferredSet) next = children.find((c) => preferredSet.has(c.id)) || null;
            if (!next) next = children[0];
            path.push(next.id);
            parentKey = next.id;
        }
        return path;
    }

    function getVisibleChildren(nodeId, nodesById, visited = new Set()) {
        if (visited.has(nodeId)) return [];
        visited.add(nodeId);
        const node = nodesById.get(nodeId);
        if (!node) return [];
        const result = [];
        for (const childId of node.childIds || []) {
            const child = nodesById.get(childId);
            if (!child) continue;
            if (child.isHidden) result.push(...getVisibleChildren(childId, nodesById, visited));
            else result.push(child);
        }
        return result;
    }

    function getVisibleChildrenForParent(parentKey, conversation) {
        if (parentKey === VIRTUAL_ROOT) {
            return (conversation.rootIds || []).map((id) => conversation.nodesById.get(id)).filter((n) => n && !n.isHidden);
        }
        return getVisibleChildren(parentKey, conversation.nodesById);
    }

    function initBranchSelection(conversation) {
        const branchSelection = {};
        const path = Array.isArray(conversation.defaultActivePathIds) ? conversation.defaultActivePathIds : [];
        let parentKey = VIRTUAL_ROOT;
        for (const nodeId of path) {
            branchSelection[parentKey] = nodeId;
            parentKey = nodeId;
        }
        return branchSelection;
    }

    function getActivePathIds(conversation, branchSelection = {}) {
        const path = [];
        const visited = new Set();
        let parentKey = VIRTUAL_ROOT;
        while (!visited.has(parentKey)) {
            visited.add(parentKey);
            const children = getVisibleChildrenForParent(parentKey, conversation).filter((n) => !visited.has(n.id));
            if (!children.length) break;
            const remembered = branchSelection[parentKey];
            const chosen = children.find((c) => c.id === remembered) || children[0];
            branchSelection[parentKey] = chosen.id;
            path.push(chosen.id);
            parentKey = chosen.id;
        }
        return path;
    }

    // Find nearest ancestor-or-self level with sibling alternatives for branch < k / N > switcher.
    function getBranchInfo(conv, node, branchSelection) {
        if (!node) return null;
        let curId = node.id;
        const guard = new Set();
        for (let depth = 0; depth < 8 && curId && !guard.has(curId); depth++) {
            guard.add(curId);
            const cur = conv.nodesById.get(curId);
            if (!cur) return null;
            const parentKey = cur.parentId || VIRTUAL_ROOT;
            const sibs = getVisibleChildrenForParent(parentKey, conv);
            if (sibs.length > 1) {
                const idx = sibs.findIndex((s) => s.id === cur.id);
                return { parentKey, siblings: sibs, index: Math.max(0, idx), anchorId: cur.id };
            }
            curId = cur.parentId;
        }
        void branchSelection;
        return null;
    }

    function parseChatGPTNative(rawConv, assets = {}, extraMeta = {}) {
        const rawMapping = isObject(rawConv?.mapping) ? rawConv.mapping : {};
        const nodesById = new Map();
        const localAssets = { ...(assets || {}) };
        const warnings = Array.isArray(extraMeta.warnings) ? [...extraMeta.warnings] : [];
        let convModelSlug = typeof rawConv.default_model_slug === 'string' && rawConv.default_model_slug ? rawConv.default_model_slug : null;

        for (const [nodeId, mappingNode] of Object.entries(rawMapping)) {
            if (!isObject(mappingNode)) continue;
            const cls = classifyChatGPTNode(mappingNode);
            const msg = mappingNode.message;
            const meta = msg?.metadata || {};
            const modelSlug = typeof meta.model_slug === 'string' && meta.model_slug
                ? meta.model_slug
                : (typeof meta.default_model_slug === 'string' && meta.default_model_slug ? meta.default_model_slug : convModelSlug);
            if (!convModelSlug && typeof meta.model_slug === 'string' && meta.model_slug) convModelSlug = meta.model_slug;
            const createTime = msg?.create_time;
            const timestamp = Number.isFinite(createTime) ? safeIsoTimestampFromParts(createTime, 0) : null;
            const createIso = safeIsoTimestampFromParts(msg?.create_time, 0);
            const completedIso = safeIsoTimestampFromParts(msg?.update_time ?? msg?.create_time, 0);
            const isUserNode = cls.role === 'user';
            const isAssistantNode = cls.role === 'assistant';
            nodesById.set(nodeId, {
                id: nodeId,
                nativeId: msg?.id || nodeId,
                candidateId: null,
                parentId: mappingNode.parent && rawMapping[mappingNode.parent] ? mappingNode.parent : null,
                visibleParentId: null,
                childIds: Array.isArray(mappingNode.children) ? mappingNode.children.slice() : [],
                role: cls.role,
                kind: cls.kind,
                isCommentary: cls.kind === 'commentary',
                modelSlug: modelSlug || null,
                authorName: cls.authorName,
                channel: cls.channel,
                recipient: cls.recipient,
                contentType: cls.contentType,
                sentAt: isUserNode ? createIso : null,
                completedAt: isAssistantNode ? completedIso : null,
                timestamp: isUserNode ? createIso : (isAssistantNode ? (completedIso || timestamp) : timestamp),
                isHidden: cls.isHidden,
                rawText: extractChatGPTPartsText(msg?.content),
                fallbackMarkdown: typeof meta.model_dil_v2?.fallbackMarkdown === 'string' ? meta.model_dil_v2.fallbackMarkdown : '',
                metadataRef: meta,
                blocks: [],
                assetIds: [],
                processNodeIds: [],
                rawRef: msg || mappingNode
            });
        }

        const assetIndex = makeAssetIndex(localAssets);
        for (const [nodeId, node] of nodesById) {
            const mappingNode = rawMapping[nodeId];
            node.blocks = buildChatGPTBlocks(mappingNode, nodeId, node, assetIndex);
            const seen = new Set();
            const ids = [];
            for (const b of node.blocks) {
                if (b.assetId && !seen.has(b.assetId)) { seen.add(b.assetId); ids.push(b.assetId); }
            }
            node.assetIds = ids;
        }

        const conv = {
            id: rawConv.conversation_id || rawConv.id || `chatgpt_${Math.random().toString(36).slice(2, 10)}`,
            platform: 'chatgpt',
            mode: 'chat',
            title: extraMeta.title || rawConv.title || 'ChatGPT Conversation',
            modelSlug: convModelSlug || null,
            sourceUrl: extraMeta.sourceUrl || '',
            exportedAt: extraMeta.exportedAt || '',
            sourceFormat: extraMeta.sourceFormat || 'chatgpt-native',
            rootIds: [],
            structuralRootIds: [],
            nodesById,
            defaultActivePathIds: [],
            assets: localAssets,
            warnings,
            rawSource: extraMeta.rawSource !== undefined ? extraMeta.rawSource : rawConv
        };
        finalizeConversationFields(conv);
        for (const node of nodesById.values()) {
            if (node.role !== 'assistant' || node.sentAt) continue;
            let pid = node.parentId;
            const guard = new Set();
            while (pid && nodesById.has(pid) && !guard.has(pid)) {
                guard.add(pid);
                const anc = nodesById.get(pid);
                if (!anc.isHidden && (anc.role === 'user' || anc.kind === 'user_message')) {
                    const aSent = anc.sentAt || anc.timestamp;
                    if (aSent && (!node.completedAt || Date.parse(aSent) < Date.parse(node.completedAt))) node.sentAt = aSent;
                    break;
                }
                pid = anc.parentId;
            }
        }
        conv.conversationId = rawConv.conversation_id || conv.structuralRootIds[0] || conv.id;
        conv.marks = resolveInitialMarks(conv.platform, conv.conversationId, extraMeta.marks || rawConv.marks);

        if (rawConv.current_node && nodesById.has(rawConv.current_node)) {
            const chain = [];
            let cur = rawConv.current_node;
            const guard = new Set();
            while (cur && nodesById.has(cur) && !guard.has(cur)) {
                guard.add(cur);
                chain.push(cur);
                cur = nodesById.get(cur).parentId;
            }
            chain.reverse();
            const visibleChain = chain.filter((id) => !nodesById.get(id).isHidden);
            if (visibleChain.length) conv.defaultActivePathIds = visibleChain;
        }
        if (!conv.defaultActivePathIds.length) conv.defaultActivePathIds = computeGreedyDefaultPath(conv, null);
        return conv;
    }

    // ---------------------------------------------------------------------
    // Gemini extraction
    // ---------------------------------------------------------------------

    function getGeminiUserText(T) {
        const raw = T?.[2]?.[0]?.[0];
        if (typeof raw === 'string') return raw;
        if (Array.isArray(raw)) {
            const first = raw.find((v) => typeof v === 'string');
            if (first !== undefined) return first;
        }
        return '';
    }

    const LH3_FIFE_TAIL_RE = /=(?:s\d+|w\d+|h\d+|c|p|n|k|rj|rw|no|v\d|d)(?:-[a-z0-9_]+)*$/i;

    function toLh3FullResUrl(url) {
        if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) return typeof url === 'string' ? url : '';
        try {
            const u = new URL(url);
            const h = u.hostname.toLowerCase();
            if (h !== 'lh3.google.com' && h !== 'lh3.googleusercontent.com') return url;
            u.pathname = LH3_FIFE_TAIL_RE.test(u.pathname) ? u.pathname.replace(LH3_FIFE_TAIL_RE, '=s0') : `${u.pathname}=s0`;
            return u.toString();
        } catch (_) {
            return url;
        }
    }

    function normalizeGeminiLh3Original(url) {
        return toLh3FullResUrl(url);
    }

    function getGeminiUserAttachmentMeta(T, originBase = 'https://gemini.google.com') {
        const wrapper = T?.[2]?.[0]?.[4];
        const rawAttList =
            Array.isArray(wrapper?.[0]?.[3]) ? wrapper[0][3] :
            Array.isArray(wrapper?.[1]) ? wrapper[1] :
            Array.isArray(wrapper?.[0]) ? wrapper[0] : [];
        const out = [];
        for (const A of rawAttList) {
            if (!Array.isArray(A) || A.length < 3) continue;
            const typeCode = A[1];
            const filename = typeof A[2] === 'string' && A[2].trim() ? A[2].trim() : '';
            const mime = typeof A[11] === 'string' && A[11] ? A[11].split(';')[0].trim() : '';
            let url = '';
            if (typeCode === 1 && typeof A[3] === 'string' && A[3]) {
                url = normalizeGeminiLh3Original(A[3]);
            } else if ((typeCode === 3 || typeCode === 16 || typeof A?.[7]?.[1] === 'string') && typeof A?.[7]?.[1] === 'string') {
                url = A[7][1].startsWith('/') ? `${originBase}${A[7][1]}` : A[7][1];
            } else if (typeof A[3] === 'string' && A[3].startsWith('https://')) {
                url = A[3];
            }
            if (!filename && !url) continue;
            const finalName = filename || 'attachment';
            const isImage = typeCode === 1 || (mime ? mime.toLowerCase().startsWith('image/') : isImageMime('', finalName));
            out.push({
                filename: finalName,
                mime: mime || (isImage ? 'image/png' : 'application/octet-stream'),
                url,
                isImage
            });
        }
        return out;
    }

    function mergeGeminiRawUserMetaBlocks(blocks, rawMetas) {
        for (const meta of rawMetas) {
            const existing = blocks.find((b) => (b.type === 'image' || b.type === 'attachment') &&
                (b.filename === meta.filename || (meta.url && b.remoteUrl === meta.url)));
            if (existing) {
                if (!existing.remoteUrl && meta.url) existing.remoteUrl = meta.url;
                continue;
            }
            blocks.push({
                type: meta.isImage ? 'image' : 'attachment',
                assetId: null,
                filename: meta.filename,
                mimeType: meta.mime,
                size: 0,
                remoteUrl: meta.url,
                status: meta.url ? 'remote_only' : 'metadata_only',
                missingData: true
            });
        }
        return blocks;
    }

    function extractGeminiScheduledTaskMeta(T, cand = null) {
        const cands = cand ? [cand] : getGeminiCandidateList(T);
        let slot96 = null;
        for (const c of cands) {
            const c12 = c && c[12];
            const objs = Array.isArray(c12) ? c12 : (isObject(c12) ? [c12] : []);
            for (const obj of objs) {
                if (isObject(obj) && Array.isArray(obj['96'])) { slot96 = obj['96']; break; }
            }
            if (slot96) break;
        }
        const flagAuto = Boolean(Array.isArray(T?.[13]) && T[13][0] === true);
        const runId = slot96 && typeof slot96[2] === 'string' && slot96[2].trim() !== '' ? slot96[2].trim() : null;
        return {
            taskId: slot96 && (typeof slot96[0] === 'string' || typeof slot96[0] === 'number') ? String(slot96[0]) : '',
            title: slot96 && typeof slot96[1] === 'string' ? slot96[1].trim() : '',
            runId,
            frequency: slot96 && typeof slot96[3] === 'string' ? slot96[3] : '',
            isAutoRun: flagAuto || Boolean(runId)
        };
    }

    function extractGeminiCompletedAtIso(T) {
        const evs = Array.isArray(T?.[3]?.[4]) ? T[3][4] : [];
        let maxUs = 0;
        for (const ev of evs) {
            if (!Array.isArray(ev)) continue;
            const us = typeof ev[17] === 'number' ? ev[17] : Number(ev[17]);
            if (Number.isFinite(us) && us >= 1e15 && us <= 2e16 && us > maxUs) maxUs = us;
        }
        return maxUs > 0 ? new Date(Math.round(maxUs / 1000)).toISOString() : null;
    }

    function isGeminiContinuationTurn(T, hasAssetRecords = false) {
        const schedMeta = extractGeminiScheduledTaskMeta(T);
        const flagToolCont = T?.[2]?.[18] === true || (Array.isArray(T?.[2]?.[16]) && T[2][16][0] === true);
        if (schedMeta.runId || (schedMeta.isAutoRun && !flagToolCont)) return false;
        if (getGeminiUserText(T).trim()) return false;
        if (hasAssetRecords) return false;
        if (getGeminiUserAttachmentMeta(T).length > 0) return false;
        const parentRespId = T?.[1]?.[1];
        const flagAuto = T?.[2]?.[18] === true || (Array.isArray(T?.[2]?.[16]) && T[2][16][0] === true);
        return Boolean((typeof parentRespId === 'string' && parentRespId) || flagAuto);
    }

    function extractGeminiTurnProcess(T, cand = null) {
        const thinkingTexts = [];
        const toolCalls = [];
        const subagents = [];
        const subIndexByKey = new Map();
        const seenToolCalls = new Set();
        const simpleToolByKey = new Map();

        const pushThinking = (s) => {
            const v = String(s || '').trim();
            if (!v) return;
            if (thinkingTexts.some((t) => t === v || t.includes(v))) return;
            thinkingTexts.push(v);
        };
        if (cand) for (const seg of extractGeminiThinking(cand)) pushThinking(seg);

        const evs = Array.isArray(T?.[3]?.[4]) ? T[3][4] : [];
        for (const ev of evs) {
            if (!Array.isArray(ev)) continue;
            const m = Array.isArray(ev[12]) ? ev[12] : null;
            if (m) {
                const s3 = typeof m[3] === 'string' ? m[3].trim() : '';
                if (s3) pushThinking(s3);
                const s9 = typeof m[9] === 'string' ? m[9].trim() : '';
                if (s9) pushThinking(s9);

                if (Array.isArray(m[0])) {
                    for (const a of m[0]) {
                        if (!Array.isArray(a)) continue;
                        const tool = typeof a[4] === 'string' ? a[4] : '';
                        const label = typeof a[0] === 'string' && a[0].trim() ? a[0].trim() : tool;
                        if (!label) continue;
                        const pair = Array.isArray(a[7]) && Array.isArray(a[7][0]) ? a[7][0] : [];
                        const actionKey = String(pair[1] || pair[0] || '');
                        if (actionKey === 'invoke_subagent') continue;
                        const callId = typeof a[9] === 'string' && a[9] ? a[9] : `${actionKey}|${label}`;
                        if (seenToolCalls.has(callId)) continue;
                        seenToolCalls.add(callId);
                        toolCalls.push({ name: tool || label, input: label, key: actionKey });
                    }
                }

                if (Array.isArray(m[10])) {
                    for (const card of m[10]) {
                        if (!Array.isArray(card)) continue;
                        if (typeof card[0] !== 'string' && typeof card[1] !== 'string') continue;
                        const title = String(card[0] || '').trim() || '子智能体任务';
                        const subConvId = typeof card[1] === 'string' ? card[1].trim() : '';
                        const detail = Array.isArray(card[2]) ? card[2] : [];
                        const actions = [];
                        if (Array.isArray(detail[0])) {
                            for (const a of detail[0]) {
                                if (!Array.isArray(a)) continue;
                                const tool = typeof a[4] === 'string' ? a[4] : '';
                                const label = typeof a[0] === 'string' && a[0].trim() ? a[0].trim() : tool;
                                if (!label) continue;
                                const pair = Array.isArray(a[7]) && Array.isArray(a[7][0]) ? a[7][0] : [];
                                actions.push({ label, tool, key: String(pair[1] || pair[0] || '') });
                            }
                        }
                        const taskDesc = typeof detail?.[2]?.[0]?.[2] === 'string' ? detail[2][0][2].trim() : '';
                        const bullets = typeof detail?.[3] === 'string' ? detail[3].split('\n').map((s) => s.trim()).filter(Boolean) : [];
                        const completed = detail[12] === true || detail?.[4]?.[0] === 1;
                        const summary = typeof detail[9] === 'string' ? detail[9].trim() : '';
                        const key = subConvId || title;
                        const entry = { title, subConvId, taskDesc, bullets, actions, summary, completed };
                        if (subIndexByKey.has(key)) subagents[subIndexByKey.get(key)] = entry;
                        else { subIndexByKey.set(key, subagents.length); subagents.push(entry); }
                    }
                }
            }

            if (Array.isArray(ev[1]) && Array.isArray(ev[1][1])) {
                const toolKey = String(ev[1][0] || 'tool');
                const meta = ev[1][1];
                const toolName = typeof meta[2] === 'string' && meta[2].trim() ? meta[2].trim() : toolKey;
                const rawStatus = typeof meta[5] === 'string' ? meta[5].replace(/\{[^}]+\}/g, '').trim() : '';
                const stateCode = ev[1][2];
                const done = stateCode === 4;
                const statusText = rawStatus || (done ? '已完成' : '已调用');
                const prev = simpleToolByKey.get(toolKey);
                if (prev) {
                    if (done || !prev.done) {
                        prev.statusText = statusText;
                        prev.done = done;
                        prev.toolEntry.input = `${toolName}（${statusText}）`;
                    }
                } else {
                    const toolEntry = { name: toolName, input: `${toolName}（${statusText}）`, key: `simple:${toolKey}` };
                    simpleToolByKey.set(toolKey, { toolEntry, statusText, done });
                    toolCalls.push(toolEntry);
                }
            }
        }
        return { thinkingTexts, toolCalls, subagents };
    }

    function cleanGeminiText(text) {
        if (typeof text !== 'string') return '';
        return text
            .replace(/\[cite_start\]/g, '')
            .replace(/\[cite:\s*[\d,\s]+\]/g, '')
            .replace(/https?:\/\/googleusercontent\.com\/image_generation_content\/\d+/g, '')
            .replace(/[ \t]+\n/g, '\n')
            .replace(/\n{3,}/g, '\n\n');
    }

    // ----- Gemini rich components, placeholders, code execution & file tags -----

    const GEM_OPEN_TAG_RE = /^\s*<([A-Z][A-Za-z]*)((?:\s+[A-Za-z_][\w-]*\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>\s*$/;
    const GEM_ATTR_RE = /([A-Za-z_][\w-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
    const GEM_ENTITIES = { quot: '"', apos: "'", '#39': "'", amp: '&', lt: '<', gt: '>' };
    const GEM_IMAGE_TAG_RE = /<Image((?:\s+[A-Za-z_][\w-]*\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*\/?>/g;
    const GEM_IMAGE_LINE_RE = new RegExp(`^\\s*${GEM_IMAGE_TAG_RE.source}\\s*$`);
    const GEM_GENERATED_RE = /(?:^|\/)image_generation_content\/\d+$/;
    const GEM_WEB_TAG_KEY_RE = /(image_agent_tag_\d+|lmdx_image\/\d+)$/;
    const GEM_EL_PLACEHOLDER_LINE_RE = /^[ \t]*(https?:\/\/googleusercontent\.com\/(immersive_entry_chip|deep_research_confirmation_content|card_content|map_content)\/(\d+))[ \t]*$/;
    const GEM_FILE_TAG_LINE_RE = /^[ \t]*(\[file-tag:[^\]\n]+\])[ \t]*$/i;
    const GEM_FILE_TAG_ANY_RE = /^\[file-tag:\s*[^\]\n]+\]$/i;
    const GEM_YT_PLACEHOLDER_LINE_RE = /^[ \t]*(https?:\/\/googleusercontent\.com\/youtube_content\/\d+)[ \t]*$/;

    const GEM_LANG_BY_EXT = {
        md: 'markdown', html: 'html', htm: 'html', css: 'css', js: 'javascript', jsx: 'jsx',
        ts: 'typescript', tsx: 'tsx', py: 'python', json: 'json', svg: 'xml', xml: 'xml', txt: 'text'
    };

    function sanitizeGeminiFileName(name, fallback = 'file') {
        const clean = String(name || '').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/, '').trim();
        return clean || fallback;
    }

    function gemLanguageOf(fileName) {
        const m = /\.([a-z0-9]+)$/i.exec(String(fileName || ''));
        return (m && GEM_LANG_BY_EXT[m[1].toLowerCase()]) || '';
    }

    function gemMimeForLanguage(language, filename) {
        const lang = String(language || '').toLowerCase();
        if (lang === 'html' || /\.html?$/i.test(String(filename || ''))) return 'text/html';
        if (lang === 'markdown' || lang === 'md') return 'text/markdown';
        if (lang === 'json') return 'application/json';
        if (lang === 'css') return 'text/css';
        if (lang === 'javascript') return 'text/javascript';
        return 'text/plain';
    }

    function gemDecodeEntities(s) {
        return String(s || '').replace(/&(quot|apos|#39|amp|lt|gt);/g, (_m, e) => GEM_ENTITIES[e]);
    }

    function gemOpenTag(line) {
        const m = GEM_OPEN_TAG_RE.exec(line);
        if (!m) return null;
        const attrs = {};
        for (const a of m[2].matchAll(GEM_ATTR_RE)) attrs[a[1]] = gemDecodeEntities(a[2] !== undefined ? a[2] : a[3]);
        return { name: m[1], attrs, selfClosing: m[3] === '/' };
    }

    function gemCloseTag(line, name) {
        return new RegExp(`^\\s*</${name}>\\s*$`).test(line);
    }

    function gemFenceOpen(line) {
        const m = /^ {0,3}(`{3,}|~{3,})([^\n]*)$/.exec(line);
        if (!m) return null;
        if (m[1][0] === '`' && m[2].includes('`')) return null;
        return { marker: m[1], info: m[2].trim() };
    }

    function gemFenceCloses(line, marker) {
        const ch = marker[0] === '`' ? '`' : '~';
        return new RegExp(`^ {0,3}${ch === '`' ? '`' : '~'}{${marker.length},}[ \\t]*$`).test(line);
    }

    function parseGeminiCodeExecInfo(info) {
        const s = String(info || '');
        const q = s.indexOf('?');
        if (q < 0) return null;
        const query = s.slice(q + 1);
        const m = /(?:^|&)code_(reference|stdout)(?:&|$)/.exec(query);
        if (!m) return null;
        const idx = /(?:^|&)code_event_index=(\d+)/.exec(query);
        return {
            mode: m[1] === 'stdout' ? 'stdout' : 'reference',
            language: s.slice(0, q).trim() || 'text',
            codeEventIndex: idx ? Number(idx[1]) : null
        };
    }

    function gemOneLine(s) { return String(s || '').replace(/\s+/g, ' ').trim(); }
    function gemHttpUrl(v) { return typeof v === 'string' && /^https?:\/\//i.test(v) ? v : ''; }

    function gemQuoteLines(text) {
        return String(text || '').split('\n').map((l) => (l.trim() ? `> ${l}` : '>')).join('\n');
    }

    function gemTrimBlankLines(lines) {
        let a = 0, b = lines.length;
        while (a < b && !lines[a].trim()) a++;
        while (b > a && !lines[b - 1].trim()) b--;
        return lines.slice(a, b);
    }

    function gemPlainSrc(src) {
        const s = String(src || '').trim();
        const link = /^\[([^\]]*)\]\(([^)\s]+)\)$/.exec(s);
        return link ? link[2] : s;
    }

    function gemInlineText(s) { return gemOneLine(s).replace(/([[\]|])/g, '\\$1'); }

    const GEM_CALLOUT_ICONS = { warning: '▲', caution: '▲', danger: '■', error: '■', tip: '◆', note: '▪', success: '●', info: '○' };

    function gemCallout(attrs, body) {
        const icon = GEM_CALLOUT_ICONS[String(attrs.type || '').toLowerCase()] || '○';
        const title = attrs.title ? ` **${gemOneLine(attrs.title)}**` : '';
        const text = gemTrimBlankLines(body).join('\n');
        return gemQuoteLines(text ? `${icon}${title}\n\n${text}` : `${icon}${title}`);
    }

    function gemElicitations(attrs, items) {
        const labels = items.map((t) => gemOneLine(t.attrs.label || t.attrs.query || '')).filter(Boolean);
        const lines = [];
        if (attrs.message) lines.push(`_${gemOneLine(attrs.message)}_`, '');
        lines.push(...labels.map((l) => `- ${l}`));
        return lines.join('\n').trim();
    }

    function gemChart(attrs, body) {
        const raw = gemTrimBlankLines(body).join('\n');
        const json = /^(`{3,}|~{3,})[^\n]*\n([\s\S]*?)\n\1\s*$/.exec(raw);
        let spec = null;
        try { spec = JSON.parse(json ? json[2] : raw); } catch (_) {}
        const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
        const title = attrs.header_title || (isObj(spec) && (spec.title || (isObj(spec.labels) && spec.labels.title))) || '';
        const kind = attrs.templateName ? ` (${attrs.templateName})` : '';
        const caption = `_Chart${kind}${title ? `: ${gemOneLine(title)}` : ''}_`;
        const data = isObj(spec) && Array.isArray(spec.data) ? spec.data.filter(isObj) : [];
        if (!data.length) return raw ? `${caption}\n\n${raw}` : caption;
        const keys = [...new Set(data.flatMap(Object.keys))].filter((k) => data.some((d) => !isObj(d[k])));
        if (keys.includes('label')) keys.unshift(...keys.splice(keys.indexOf('label'), 1));
        const unit = typeof spec.unit === 'string' ? spec.unit : '';
        const withUnit = (v) => {
            if (typeof v !== 'number' || !unit) return v;
            if (/^\p{Sc}$/u.test(unit)) return `${unit}${v}`;
            return unit === '%' ? `${v}%` : `${v} ${unit}`;
        };
        const cell = (v) => (v == null ? '' : gemOneLine(String(v)).replace(/\|/g, '\\|'));
        return [
            caption, '',
            `| ${keys.map(cell).join(' | ')} |`,
            `|${keys.map(() => '---').join('|')}|`,
            ...data.map((d) => `| ${keys.map((k) => cell(k === 'label' ? d[k] : withUnit(d[k]))).join(' | ')} |`)
        ].join('\n');
    }

    function gemImageMarkdown(attrs, ctx, alone) {
        const src = gemPlainSrc(attrs.src);
        const label = attrs.caption || attrs.alt || '';
        const alt = gemInlineText(attrs.alt || attrs.caption || 'image');
        const withCaption = (md, site, page) => {
            if (!alone || !label) return md;
            const source = site ? (page ? ` — [${gemInlineText(site)}](${page})` : ` — ${gemInlineText(site)}`) : '';
            return `${md}\n\n_${gemInlineText(label)}${source}_`;
        };
        if (GEM_GENERATED_RE.test(src)) return null;
        const tag = GEM_WEB_TAG_KEY_RE.exec(src);
        const web = tag && ctx.images && ctx.images.get(tag[1]);
        if (web) {
            const pic = `![${alt}](${web.url})`;
            return withCaption(web.page ? `[${pic}](${web.page})` : pic, web.site, web.page);
        }
        if (!tag && /^https?:\/\/\S+$/i.test(src)) return withCaption(`![${alt}](${src})`);
        return label ? `_图片：${gemInlineText(label)}_` : '';
    }

    function gemImageAttrs(s) {
        const attrs = {};
        for (const a of String(s || '').matchAll(GEM_ATTR_RE)) attrs[a[1]] = gemDecodeEntities(a[2] !== undefined ? a[2] : a[3]);
        return attrs;
    }

    function gemRenderImages(line, ctx) {
        if (!line.includes('<Image')) return line;
        const alone = GEM_IMAGE_LINE_RE.test(line);
        let dropped = false;
        const out = line.replace(GEM_IMAGE_TAG_RE, (_m, rawAttrs) => {
            const md = gemImageMarkdown(gemImageAttrs(rawAttrs), ctx, alone);
            if (md === null) { dropped = true; return ''; }
            return md;
        });
        return dropped && !out.trim() ? null : out;
    }

    function gemImagesOutsideCode(lines, ctx) {
        const out = [];
        let fence = null;
        for (const line of lines) {
            if (fence) {
                if (gemFenceCloses(line, fence.marker)) fence = null;
                out.push(line);
                continue;
            }
            const fm = gemFenceOpen(line);
            if (fm) { fence = fm; out.push(line); continue; }
            const rendered = gemRenderImages(line, ctx);
            if (rendered !== null) out.push(rendered);
        }
        return out;
    }

    function gemCloseBrackets(s) {
        const open = [];
        let inString = false, escaped = false;
        for (const ch of s) {
            if (inString) {
                if (escaped) escaped = false;
                else if (ch === '\\') escaped = true;
                else if (ch === '"') inString = false;
            } else if (ch === '"') inString = true;
            else if (ch === '{') open.push('}');
            else if (ch === '[') open.push(']');
            else if (ch === '}' || ch === ']') open.pop();
        }
        return inString ? null : s + open.reverse().join('');
    }

    function gemParseCutJson(s) {
        try { return JSON.parse(s); } catch (_) {}
        let end = s.length;
        for (let tries = 0; tries < 200; tries++) {
            end = Math.max(s.lastIndexOf('}', end - 1), s.lastIndexOf(']', end - 1));
            if (end < 0) return undefined;
            const closed = gemCloseBrackets(s.slice(0, end + 1));
            if (closed === null) continue;
            try { return JSON.parse(closed); } catch (_) {}
        }
        return undefined;
    }

    function renderGeminiCardJson(json) {
        const cellText = (v) => (v == null ? '' : gemOneLine(String(v)).replace(/\|/g, '\\|'));
        const joinParts = (...parts) => parts.filter((p) => p && String(p).trim()).join(' ');
        const amount = (o) => (o && typeof o === 'object' ? joinParts(o.chance, o.type) : cellText(o));
        const windText = (o) => (o && typeof o === 'object' ? joinParts(o.speed, o.from_direction) : cellText(o));
        const spec = gemParseCutJson(String(json || ''));
        if (spec === undefined) return String(json || '').trim() ? `_卡片_\n\n\`\`\`\n${String(json).trim()}\n\`\`\`` : '';
        if (!spec || typeof spec !== 'object' || Array.isArray(spec)) return `卡片 JSON：\n\n\`\`\`json\n${JSON.stringify(spec)}\n\`\`\``;
        if (spec.current_conditions || spec.daily_forecasts) {
            const cur = spec.current_conditions || {};
            const now = cur.current_weather_conditions || {};
            const place = cur.forecast_location || (spec.daily_forecasts || {}).forecast_location || '';
            const srcTitle = cur.source_title || 'Google Weather';
            const source = cur.source_url ? `[${srcTitle}](${cur.source_url})` : srcTitle;
            const out = [`**天气${place ? `: ${gemOneLine(place)}` : ''}** — ${source}`];
            const nowParts = [
                [now.temperature, now.condition].filter((p) => p && String(p).trim()).join(', '),
                now.wind && `风速 ${windText(now.wind)}`,
                now.humidity && `湿度 ${now.humidity}`,
                now.precipitation && `降水 ${amount(now.precipitation)}`
            ].filter(Boolean);
            if (nowParts.length) out.push('', `当前：${nowParts.join(' · ')}`);
            const days = ((spec.daily_forecasts || {}).daily_weather_forecasts || []).filter((d) => d && typeof d === 'object');
            if (days.length) {
                out.push('', '| 日期 | 天气 | 最高 | 最低 | 降水 | 风 |', '|---|---|---|---|---|---|');
                for (const d of days) {
                    out.push(`| ${[d.forecast_day, d.day_time_condition, d.high_temperature, d.low_temperature, amount(d.day_time_precipitation), windText(d.wind)].map(cellText).join(' | ')} |`);
                }
            }
            return out.join('\n');
        }
        return `**卡片数据**\n\n\`\`\`json\n${JSON.stringify(spec, null, 2)}\n\`\`\``;
    }

    function gemReadBlock(lines, start, name, spec) {
        const end = spec.end || ((line) => gemCloseTag(line, name));
        const body = [];
        let fence = null;
        for (let i = start + 1; i < lines.length; i++) {
            const line = lines[i];
            if (fence) {
                if (gemFenceCloses(line, fence.marker)) fence = null;
                body.push(line);
                continue;
            }
            const fm = gemFenceOpen(line);
            if (fm) { fence = fm; body.push(line); continue; }
            if (end(line)) return { body, next: i + 1 };
            if (spec.take && !spec.take(line)) return spec.unclosedOk ? { body, next: i } : null;
            body.push(line);
        }
        return spec.unclosedOk ? { body, next: lines.length } : null;
    }

    function gemEntityCardMarkdown(attrs) {
        const title = attrs.title || attrs.entity_id || '地点';
        const placeId = attrs.entity_id || '';
        const url = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(title)}${placeId ? `&query_place_id=${encodeURIComponent(placeId)}` : ''}`;
        return `**地点：${gemOneLine(title)}** — [Google Maps](${url})`;
    }

    function gemCarouselItems(bodyLines, ctx) {
        const items = [];
        const raw = bodyLines.join('\n');
        for (const m of raw.matchAll(GEM_IMAGE_TAG_RE)) {
            const attrs = gemImageAttrs(m[1]);
            const src = gemPlainSrc(attrs.src);
            if (GEM_GENERATED_RE.test(src)) continue;
            const tagMatch = GEM_WEB_TAG_KEY_RE.exec(src);
            const web = tagMatch && ctx.images ? ctx.images.get(tagMatch[1]) : null;
            if (web) {
                items.push({
                    url: web.url,
                    thumbUrl: web.thumbUrl || web.url,
                    page: web.page || '',
                    site: web.site || '',
                    width: web.width || 0,
                    height: web.height || 0,
                    caption: attrs.caption || '',
                    alt: attrs.alt || attrs.caption || 'image'
                });
            } else if (/^https?:\/\/\S+$/i.test(src)) {
                items.push({ url: src, thumbUrl: src, page: '', site: '', width: 0, height: 0, caption: attrs.caption || '', alt: attrs.alt || attrs.caption || 'image' });
            }
        }
        return items;
    }

    function gemTimelineItems(bodyLines, ctx) {
        const items = [];
        for (let i = 0; i < bodyLines.length; i++) {
            const tag = gemOpenTag(bodyLines[i]);
            if (!tag || tag.name !== 'TimelineEvent' || tag.selfClosing) continue;
            const block = gemReadBlock(bodyLines, i, 'TimelineEvent', {});
            if (!block) continue;
            i = block.next - 1;
            const inner = gemImagesOutsideCode(gemTrimBlankLines(block.body), ctx);
            items.push({
                title: gemOneLine(tag.attrs.title || '事件'),
                time: gemOneLine(tag.attrs.time || ''),
                body: inner.join('\n').replace(/\n{3,}/g, '\n\n').trim()
            });
        }
        return items;
    }

    function gemSequenceItems(bodyLines, ctx) {
        const items = [];
        for (let i = 0; i < bodyLines.length; i++) {
            const tag = gemOpenTag(bodyLines[i]);
            if (!tag || tag.name !== 'Step' || tag.selfClosing) continue;
            const block = gemReadBlock(bodyLines, i, 'Step', {});
            if (!block) continue;
            i = block.next - 1;
            const inner = gemImagesOutsideCode(gemTrimBlankLines(block.body), ctx);
            items.push({
                title: gemOneLine(tag.attrs.title || '步骤'),
                subtitle: gemOneLine(tag.attrs.subtitle || ''),
                body: inner.join('\n').replace(/\n{3,}/g, '\n\n').trim()
            });
        }
        return items;
    }

    const GEM_BLOCK_SPECS = {
        Callout: { render: gemCallout },
        TemplateWidget: { render: gemChart },
        ElicitationsGroup: {
            end: (line) => gemCloseTag(line, 'ElicitationsGroup') || /^\s*<ElicitationsGroup>\s*$/.test(line),
            take: (line) => !line.trim() || (gemOpenTag(line) || {}).name === 'Elicitation',
            render: (attrs, body) => gemElicitations(attrs, body.map(gemOpenTag).filter((t) => t && t.name === 'Elicitation')),
            unclosedOk: true
        }
    };

    function renderGeminiComponents(text, ctx = {}) {
        const src = String(text || '');
        if (!/<[A-Z]/.test(src)) return src;
        const lines = src.split('\n');
        const out = [];
        let fence = null;
        const pushOwnParagraph = (chunk) => {
            if (!chunk || !String(chunk).trim()) return;
            if (out.length && out[out.length - 1].trim()) out.push('');
            out.push(chunk);
            if (out.length) out.push('');
        };
        for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            if (fence) {
                if (gemFenceCloses(line, fence.marker)) fence = null;
                out.push(line);
                continue;
            }
            const fm = gemFenceOpen(line);
            if (fm) { fence = fm; out.push(line); continue; }
            const tag = gemOpenTag(line);
            if (tag && tag.selfClosing && tag.name === 'EntityCard') {
                pushOwnParagraph(gemEntityCardMarkdown(tag.attrs));
                continue;
            }
            const spec = tag && !tag.selfClosing && GEM_BLOCK_SPECS[tag.name];
            const block = spec ? gemReadBlock(lines, i, tag.name, spec) : null;
            if (!block) {
                const rendered = gemRenderImages(line, ctx);
                if (rendered !== null) out.push(rendered);
                continue;
            }
            pushOwnParagraph(spec.render(tag.attrs, gemImagesOutsideCode(block.body, ctx), ctx));
            if (out.length && out[out.length - 1] !== '' && block.next < lines.length && lines[block.next].trim()) out.push('');
            i = block.next - 1;
        }
        return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
    }

    function extractGeminiWebImages(root) {
        const images = new Map();
        const dimAt = (arr, idx) => (Array.isArray(arr) && Number.isFinite(arr[idx]) && arr[idx] > 0 ? arr[idx] : 0);
        const visit = (node, depth) => {
            if (depth > 30 || !node || typeof node !== 'object') return;
            if (!Array.isArray(node)) { for (const v of Object.values(node)) visit(v, depth + 1); return; }
            const tagged = node.find((c) => Array.isArray(c) && typeof c[0] === 'string' && /(?:image_agent_tag_\d+|lmdx_image\/\d+)$/.test(c[0]));
            if (tagged) {
                const at = (i, j) => (Array.isArray(node[i]) && Array.isArray(node[i][0]) ? node[i][0][j] : undefined);
                const page = gemHttpUrl(at(1, 0));
                const url = gemHttpUrl(at(0, 0)) || gemHttpUrl(at(3, 0));
                const rawThumb = gemHttpUrl(at(3, 0));
                const thumbUrl = (rawThumb && rawThumb !== page) ? rawThumb : url;
                const m = GEM_WEB_TAG_KEY_RE.exec(tagged[0]);
                if (url && m && !images.has(m[1])) {
                    images.set(m[1], {
                        url,
                        thumbUrl,
                        width: dimAt(node[0], 2),
                        height: dimAt(node[0], 3),
                        page,
                        site: typeof (node[1] || [])[5] === 'string' ? node[1][5] : ''
                    });
                }
                return;
            }
            for (const child of node) visit(child, depth + 1);
        };
        visit(root, 0);
        return images;
    }

    function extractGeminiCodeFileTags(root) {
        const out = new Map();
        const visit = (node, depth) => {
            if (depth > 26 || !node || typeof node !== 'object') return;
            if (Array.isArray(node) && node.length >= 3 && typeof node[0] === 'string' && GEM_FILE_TAG_ANY_RE.test(node[0]) && Array.isArray(node[2])) {
                const tag = node[0];
                if (!out.has(tag)) {
                    const meta = node[2];
                    const filename = typeof meta[2] === 'string' && meta[2] ? meta[2] : '';
                    const urls = Array.isArray(meta[7]) ? meta[7] : [];
                    const ext = /\.([a-z0-9]+)$/i.exec(filename)?.[1]?.toLowerCase();
                    const fallbackMime = ext === 'py' ? 'text/x-python' : ext === 'csv' ? 'text/csv' : ext === 'json' ? 'application/json' : ext === 'html' ? 'text/html' : 'application/octet-stream';
                    out.set(tag, {
                        tag,
                        filename: filename || 'code-generated-file',
                        typeCode: meta[1],
                        mimeType: typeof meta[11] === 'string' && meta[11] ? meta[11] : fallbackMime,
                        downloadUrl: gemHttpUrl(urls[1]),
                        thumbUrl: gemHttpUrl(urls[0])
                    });
                }
                return;
            }
            const children = Array.isArray(node) ? node : Object.values(node);
            for (const child of children) visit(child, depth + 1);
        };
        visit(root, 0);
        return out;
    }

    function extractGeminiYoutubeMap(root) {
        const out = new Map();
        const findVideos = (node, depth) => {
            if (depth > 8 || !Array.isArray(node)) return null;
            if (node.length && node.every((v) => Array.isArray(v) && typeof v[0] === 'string' && typeof v[2] === 'string' && /youtu\.be|youtube\.com/i.test(v[2]))) return node;
            for (const child of node) {
                const hit = findVideos(child, depth + 1);
                if (hit) return hit;
            }
            return null;
        };
        const visit = (node, depth) => {
            if (depth > 20 || !Array.isArray(node)) return;
            if (Array.isArray(node[0]) && typeof node[0][0] === 'string' && /^https?:\/\/googleusercontent\.com\/youtube_content\/\d+$/.test(node[0][0]) && Array.isArray(node[4])) {
                const url = node[0][0];
                if (!out.has(url)) {
                    const label = typeof node[0][2] === 'string' && node[0][2].trim() ? node[0][2].trim() : '';
                    const vids = findVideos(node[4], 0) || [];
                    const lines = [`**YouTube${label ? ` · ${gemOneLine(label)}` : ''}**`, ''];
                    for (const v of vids) {
                        const title = String(v[0] || v[1] || '视频').replace(/[[\]]/g, '');
                        const channel = typeof v[3] === 'string' && v[3] ? ` — ${gemOneLine(v[3])}` : '';
                        lines.push(`- [${title}](${v[2]})${channel}`);
                    }
                    if (vids.length) out.set(url, lines.join('\n'));
                }
                return;
            }
            for (const child of node) visit(child, depth + 1);
        };
        visit(root, 0);
        return out;
    }

    function mapsSearchUrl(query, placeId, latLng) {
        const q = latLng || query || 'Google Maps';
        return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(q)}${placeId ? `&query_place_id=${encodeURIComponent(placeId)}` : ''}`;
    }

    function replaceGeminiMapLinks(text) {
        return String(text || '')
            .replace(/\[([^\]\n]+)\]\(https?:\/\/googleusercontent\.com\/map_location_reference\/\d+\)/g, (_m, label) => `[${label}](${mapsSearchUrl(label)})`);
    }

    function gemMapDocToMarkdown(doc) {
        if (!doc || !Array.isArray(doc[22])) return '';
        let rec = null;
        const visit = (node, depth) => {
            if (rec || depth > 14 || !Array.isArray(node)) return;
            if (Array.isArray(node[11]) && typeof node[11][0] === 'number' && typeof node?.[30]?.[0] === 'string') { rec = node; return; }
            for (const child of node) visit(child, depth + 1);
        };
        visit(doc[22], 0);
        if (!rec) return '';
        const name = rec[30][0].trim();
        const address = typeof rec[8] === 'string' ? rec[8].trim() : '';
        const phone = typeof rec[6] === 'string' ? rec[6].trim() : '';
        const lat = Number(rec[11][0]), lng = Number(rec[11][1]);
        const latLng = Number.isFinite(lat) && Number.isFinite(lng) ? `${lat},${lng}` : '';
        let placeId = '';
        if (typeof rec[1] === 'string' && rec[1].startsWith('ChIJ')) placeId = rec[1];
        else if (typeof rec[0] === 'string' && rec[0].startsWith('places/')) placeId = rec[0].slice(7);
        const hours = typeof rec?.[20]?.[2]?.[0] === 'string' ? rec[20][2][0].trim() : '';
        const lines = [`**地点：${name}**`];
        const bullets = [];
        if (address) bullets.push(`- 地址：${address}`);
        if (phone) bullets.push(`- 电话：${phone}`);
        if (hours) bullets.push(`- 营业时间：${hours}`);
        bullets.push(`- [在 Google Maps 打开](${mapsSearchUrl(name, placeId, latLng)})`);
        return lines.concat('', bullets).join('\n');
    }

    function extractGeminiResearchPlan(candidates, url) {
        let plan = null;
        const visit = (node, depth) => {
            if (plan || depth > 20 || !Array.isArray(node)) return;
            if (typeof node[0] === 'string' && Array.isArray(node[1]) && Array.isArray(node[4]) && node[4][0] === url) { plan = node; return; }
            for (const child of node) visit(child, depth + 1);
        };
        visit(candidates, 0);
        if (!plan) return '';
        const steps = plan[1].filter((s) => Array.isArray(s) && typeof s[1] === 'string').map((s, i) => {
            const details = typeof s[2] === 'string' && s[2].trim() ? `\n${s[2].trim().split('\n').map((l) => `   ${l.trim()}`).join('\n')}` : '';
            return `${i + 1}. ${s[1].trim()}${details}`;
        });
        return [`**研究计划：${plan[0].trim()}**`, ...(steps.length ? ['', ...steps] : [])].join('\n');
    }

    function extractGeminiCardMarkdown(candidates, url) {
        let json = null;
        const visit = (node, depth) => {
            if (json !== null || depth > 20 || !Array.isArray(node)) return;
            if (node[0] === url && typeof node[3] === 'string') { json = node[3]; return; }
            for (const child of node) visit(child, depth + 1);
        };
        visit(candidates, 0);
        return json === null ? '' : renderGeminiCardJson(json);
    }

    function unwrapGeminiCodeFence(raw, fileName, defaultLang = '') {
        const s = String(raw || '').replace(/\r\n?/g, '\n').trim();
        const m = /^(`{3,}|~{3,})([^\n]*)\n([\s\S]*)\n(`{3,}|~{3,})[ \t]*$/.exec(s);
        const fileLang = gemLanguageOf(fileName);
        if (m && m[4][0] === m[1][0] && m[4].length >= m[1].length && !(m[1][0] === '`' && m[2].includes('`'))) {
            const fenceLang = m[2].trim().split(/[\s?]/)[0].toLowerCase();
            return { content: m[3], language: fenceLang || fileLang || defaultLang || 'text' };
        }
        return { content: String(raw || ''), language: fileLang || defaultLang || '' };
    }

    function gemQuizDocMarkdown(doc, title, fileName) {
        const questions = Array.isArray(doc[15]) && Array.isArray(doc[15][0]) && Array.isArray(doc[15][0][0])
            ? doc[15][0][0].filter((q) => Array.isArray(q) && typeof q[0] === 'string') : [];
        if (!questions.length) return null;
        const out = [`# ${title}`];
        questions.forEach((q, i) => {
            out.push('', `### ${i + 1}. ${q[0].trim()}`, '');
            for (const o of Array.isArray(q[1]) ? q[1] : []) {
                if (!Array.isArray(o) || typeof o[0] !== 'string') continue;
                const why = typeof o[2] === 'string' && o[2].trim() ? ` — _${o[2].trim()}_` : '';
                out.push(`- [${o[1] === true ? 'x' : ' '}] ${o[0].trim()}${why}`);
            }
        });
        return { content: `${out.join('\n')}\n`, filename: fileName.replace(/\.json$/i, '.md') };
    }

    // Index-aligned with cand[30]: docsByIndex[N] corresponds to immersive_entry_chip/N.
    function extractGeminiImmersiveDocs(cand, responseId) {
        const rawDocs = Array.isArray(cand?.[30]) ? cand[30] : [];
        const byIndex = rawDocs.map((doc, idx) => {
            if (!Array.isArray(doc)) return null;
            const kind = doc[10];
            const artifactId = typeof doc[0] === 'string' && doc[0] ? doc[0] : `${responseId}_doc_${idx}`;
            let title = typeof doc[2] === 'string' && doc[2].trim() && !/^https?:\/\//i.test(doc[2].trim()) ? doc[2].trim() : '';
            let filename = typeof doc[9] === 'string' && /\.[a-z0-9]+$/i.test(doc[9]) ? sanitizeGeminiFileName(doc[9], '') : '';
            let content = typeof doc[4] === 'string' ? doc[4] : '';
            let kindLabel = 'Artifact', language = 'markdown';

            if (kind === 3 || (typeof kind !== 'number' && typeof doc[0] === 'string' && doc[0].startsWith('im_'))) {
                kindLabel = 'Deep Research 报告'; language = 'markdown';
                const sources = new Map();
                const visitSources = (node, depth) => {
                    if (depth > 12) return;
                    if (node && !Array.isArray(node) && typeof node === 'object') { for (const v of Object.values(node)) visitSources(v, depth + 1); return; }
                    if (!Array.isArray(node)) return;
                    const head = node[0];
                    if (Array.isArray(head) && typeof head[1] === 'string' && /^https?:\/\//.test(head[1]) && Number.isInteger(node[1]) && !sources.has(node[1])) {
                        sources.set(node[1], { url: head[1], title: typeof head[2] === 'string' && head[2] ? head[2] : head[1] });
                    }
                    for (const child of node) visitSources(child, depth + 1);
                };
                if (Array.isArray(doc[5])) for (const part of doc[5]) visitSources(part, 0);
                content = content.replace(/\s?\[cite:\s*([\d,\s]+)\]/g, (_m, nums) => {
                    const refs = nums.split(',').map((n) => parseInt(n, 10)).filter(Number.isInteger);
                    return ` ${refs.map((n) => sources.has(n) ? `[[${n}]](${sources.get(n).url})` : `[${n}]`).join(' ')}`;
                });
                if (sources.size) {
                    const list = [...sources.entries()].sort((a, b) => a[0] - b[0]).map(([n, s]) => `${n}. [${s.title.replace(/[[\]]/g, '')}](${s.url})`);
                    content = `${content.trimEnd()}\n\n## Sources\n\n${list.join('\n')}`;
                }
                const heading = /^#\s+(.+)$/m.exec(content);
                if (!title) title = (heading && heading[1].trim()) || 'Deep Research 报告';
            } else if (kind === 1) {
                kindLabel = 'Canvas 文档'; language = 'markdown';
            } else if (kind === 2) {
                kindLabel = 'Canvas 代码';
                const rawCode = content.trim() ? content : (Array.isArray(doc[14]) && typeof doc[14][0] === 'string' ? doc[14][0] : '');
                const un = unwrapGeminiCodeFence(rawCode, filename, 'text');
                content = un.content; language = un.language;
            } else if (kind === 15) {
                kindLabel = 'Slides'; language = 'html';
                if (Array.isArray(doc[19]) && typeof doc[19][0] === 'string') content = doc[19][0];
            } else if (kind === 4 || (typeof kind !== 'number' && Array.isArray(doc[15]))) {
                kindLabel = 'Quiz'; language = 'markdown';
                if (!title) title = 'Quiz';
                if (!filename) filename = `${sanitizeGeminiFileName(title, 'quiz')}.md`;
                const qz = gemQuizDocMarkdown(doc, title, filename);
                if (!qz) return null;
                content = qz.content; filename = qz.filename;
            } else if (kind === 18) {
                return null; // Map cards render inline at map_content placeholders, never as artifacts.
            } else {
                if (!content.trim()) return null;
                const un = unwrapGeminiCodeFence(content, filename, gemLanguageOf(filename) || 'text');
                content = un.content; language = un.language;
            }

            if (!String(content || '').trim()) return null;
            const ext = language === 'html' ? 'html' : language === 'markdown' ? 'md' : (language || 'txt');
            if (!filename) filename = `${sanitizeGeminiFileName(title, 'artifact').slice(0, 60)}.${ext}`;
            if (!title) title = filename;
            return { type: 'artifact', artifactId: String(artifactId), title, kindLabel, filename, language, content, mime: gemMimeForLanguage(language, filename) };
        });
        return byIndex;
    }

    function extractGeminiArtifacts(cand, responseId) {
        return extractGeminiImmersiveDocs(cand, responseId).filter(Boolean);
    }

    function buildGeminiOrderedBlocks(cand, T, responseId, shared) {
        const ctx = shared || {};
        const rawText = typeof cand?.[1]?.[0] === 'string' ? cand[1][0] : '';
        const docsByIndex = extractGeminiImmersiveDocs(cand, responseId);
        const docsList = docsByIndex.filter(Boolean);
        const fileTags = extractGeminiCodeFileTags(cand);
        const ytMap = extractGeminiYoutubeMap(cand);
        const byRemoteUrl = ctx.assetIdByRemoteUrl || new Map();
        const assetsAll = ctx.assetsAll || {};
        const blocks = [];
        const placedArtIds = new Set();
        const lines = rawText.split('\n');
        let textLines = [];
        let normalFence = null;
        let execFence = null;

        const makeAttachmentFromTag = (tag) => {
            const info = fileTags.get(tag) || fileTags.get(tag.trim());
            if (!info) return null;
            const assetId = (info.downloadUrl && byRemoteUrl.get(info.downloadUrl)) || null;
            const rec = assetId && assetsAll ? assetsAll[assetId] : null;
            return {
                type: 'attachment',
                assetId,
                filename: info.filename,
                mimeType: info.mimeType,
                size: (rec && rec.size) || 0,
                encoding: (rec && rec.encoding) || 'base64',
                remoteUrl: info.downloadUrl,
                status: rec ? (rec.status || 'embedded') : (info.downloadUrl ? 'remote_only' : 'metadata_only'),
                error: rec && rec.error ? rec.error : '',
                failed: Boolean(rec && rec.status === 'failed'),
                codeGenerated: true
            };
        };

        const flushText = () => {
            if (!textLines.length) return;
            const joined = textLines.join('\n').trim();
            textLines = [];
            if (!joined) return;
            const cleaned = replaceGeminiMapLinks(renderGeminiComponents(cleanGeminiText(joined), { images: ctx.webImages }));
            if (cleaned.trim()) {
                const last = blocks[blocks.length - 1];
                if (last && last.type === 'text') last.text = `${last.text}\n\n${cleaned}`;
                else blocks.push({ type: 'text', text: cleaned, rawText: cleaned });
            }
        };

        for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            if (execFence) {
                if (gemFenceCloses(line, execFence.marker)) {
                    const content = execFence.bodyLines.join('\n').replace(/\n+$/, '\n').trimEnd();
                    flushText();
                    if (content.trim()) {
                        blocks.push({
                            type: 'code_exec',
                            mode: execFence.info.mode,
                            language: execFence.info.language,
                            codeEventIndex: execFence.info.codeEventIndex,
                            content
                        });
                    }
                    execFence = null;
                } else execFence.bodyLines.push(line);
                continue;
            }
            if (normalFence) {
                textLines.push(line);
                if (gemFenceCloses(line, normalFence.marker)) normalFence = null;
                continue;
            }
            const fm = gemFenceOpen(line);
            if (fm) {
                const execInfo = parseGeminiCodeExecInfo(fm.info);
                if (execInfo) {
                    flushText();
                    execFence = { marker: fm.marker, info: execInfo, bodyLines: [] };
                } else {
                    normalFence = fm;
                    textLines.push(line);
                }
                continue;
            }

            const elMatch = GEM_EL_PLACEHOLDER_LINE_RE.exec(line);
            if (elMatch) {
                const [, url, kindStr, numStr] = elMatch;
                const chipIndex = Number(numStr);
                if (kindStr === 'immersive_entry_chip') {
                    flushText();
                    const art = docsByIndex[chipIndex];
                    if (art && !placedArtIds.has(art.artifactId)) {
                        placedArtIds.add(art.artifactId);
                        blocks.push(art);
                    }
                } else {
                    let md = '';
                    if (kindStr === 'card_content') md = extractGeminiCardMarkdown(cand, url);
                    else if (kindStr === 'deep_research_confirmation_content') md = extractResearchPlanText(cand, url);
                    else if (kindStr === 'map_content') {
                        const mapDoc = (Array.isArray(cand[30]) && (cand[30].find((d) => Array.isArray(d) && d[2] === url) || cand[30].filter((d) => Array.isArray(d) && d[10] === 18)[chipIndex])) || null;
                        md = gemMapDocToMarkdown(mapDoc);
                    }
                    if (md.trim()) textLines.push('', md, '');
                }
                continue;
            }

            const structTag = gemOpenTag(line);
            if (structTag && !structTag.selfClosing && (structTag.name === 'Carousel' || structTag.name === 'Timeline' || structTag.name === 'Sequence')) {
                const sBlock = gemReadBlock(lines, i, structTag.name, {});
                if (sBlock) {
                    const items = structTag.name === 'Carousel' ? gemCarouselItems(sBlock.body, { images: ctx.webImages })
                        : structTag.name === 'Timeline' ? gemTimelineItems(sBlock.body, { images: ctx.webImages })
                        : gemSequenceItems(sBlock.body, { images: ctx.webImages });
                    if (items.length) {
                        flushText();
                        blocks.push({
                            type: structTag.name === 'Carousel' ? 'carousel' : structTag.name === 'Timeline' ? 'timeline' : 'sequence',
                            items
                        });
                        i = sBlock.next - 1;
                        continue;
                    }
                }
            }

            const ftMatch = GEM_FILE_TAG_LINE_RE.exec(line);
            if (ftMatch) {
                const att = makeAttachmentFromTag(ftMatch[1]);
                if (att) {
                    flushText();
                    blocks.push(att);
                } else textLines.push(line);
                continue;
            }

            const ytMatch = GEM_YT_PLACEHOLDER_LINE_RE.exec(line);
            if (ytMatch) {
                const md = ytMap.get(ytMatch[1]);
                if (md) textLines.push('', md, '');
                continue;
            }

            textLines.push(line);
        }
        if (execFence) {
            // Unclosed execution fence: keep as fenced code text rather than dropping it.
            textLines.push(`\`\`\`${execFence.info.language}`, ...execFence.bodyLines, '```');
        }
        flushText();

        for (const art of docsList) {
            if (!placedArtIds.has(art.artifactId)) {
                placedArtIds.add(art.artifactId);
                blocks.push(art);
            }
        }

        const text = blocks.filter((b) => b.type === 'text').map((b) => b.text).join('\n\n');
        return { blocks, text, rawText };
    }

    function extractResearchPlanText(candidates, url) {
        return extractGeminiResearchPlan(candidates, url);
    }

    function isGeminiTurn(node) {
        return Array.isArray(node) && node.length >= 4 && Array.isArray(node[0]) &&
            typeof node[0][1] === 'string' && node[0][1].length > 0 && Array.isArray(node[2]);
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
            for (const T of getGeminiTurnsFromPageInner(P)) {
                const id = T?.[0]?.[1];
                const key = id ? `id:${id}` : `fallback:${T?.[4]?.[0] || ''}:${getGeminiUserText(T)}:${String(T?.[3]?.[0]?.[0]?.[1]?.[0] || '').slice(0, 120)}`;
                if (seen.has(key)) continue;
                seen.add(key);
                newestFirst.push(T);
            }
        }
        newestFirst.reverse();
        return newestFirst;
    }

    function isGeminiCandidateNode(node) { return Array.isArray(node) && typeof node[0] === 'string' && node[0].startsWith('rc_'); }

    function getGeminiCandidateList(T) {
        let node = T?.[3]?.[0];
        for (let depth = 0; depth < 6 && Array.isArray(node); depth++) {
            if (isGeminiCandidateNode(node)) return [node];
            if (node.some(isGeminiCandidateNode)) return node.filter(isGeminiCandidateNode);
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
                if (str !== bodyText && str.startsWith('**') && (str.match(/\*\*/g) || []).length >= 4 && str.length >= 30) {
                    if (!seen.has(str)) { seen.add(str); segments.push(str); }
                }
            }
            for (const child of node) visit(child, depth + 1);
        };
        visit(cand, 0);
        return segments;
    }

    function isGeminiGeneratedImageLeaf(node) {
        return Array.isArray(node) && node.length >= 12 && node[0] === null && node[1] === 1 &&
            typeof node[2] === 'string' && typeof node[3] === 'string' && /^https:\/\/lh3\.google(?:usercontent)?\.com\//i.test(node[3]) &&
            typeof node[11] === 'string' && node[11].startsWith('image/');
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
                    out.push({ filename: pick[2] || 'generated.png', mime: pick[11] });
                }
                return;
            }
            for (const child of node) visit(child, depth + 1);
        };
        visit(cand, 0);
        return out;
    }



    function normalizeGeminiPages(payload) {
        if (!Array.isArray(payload) || payload.length === 0) return [];
        if (isGeminiTurn(payload[0]?.[0]) || (Array.isArray(payload[0]) && payload[0].length === 0 && payload.length <= 4)) return [payload];
        return payload.filter((p) => Array.isArray(p));
    }

    function parseGeminiArchive(archive) {
        const payload = archive?.raw_snapshot?.payload;
        const pages = normalizeGeminiPages(payload);
        const turns = collectGeminiTurnsFromPages(pages);
        const warnings = Array.isArray(archive?.metadata?.warnings) ? [...archive.metadata.warnings] : [];
        if (!turns.length) warnings.push('未从 Gemini raw_snapshot.payload 中解析到任何轮次');

        const assetsAll = isObject(archive?.assets) ? archive.assets : {};
        const assetIndex = makeAssetIndex(assetsAll);
        const assetIdByRemoteUrl = new Map();
        for (const [aid, rec] of Object.entries(assetsAll)) {
            if (rec && typeof rec.remote_url === 'string' && rec.remote_url && !assetIdByRemoteUrl.has(rec.remote_url)) {
                assetIdByRemoteUrl.set(rec.remote_url, aid);
            }
        }
        const sharedWebImages = new Map();
        for (const T of turns) {
            for (const [k, v] of extractGeminiWebImages(T)) if (!sharedWebImages.has(k)) sharedWebImages.set(k, v);
        }
        const sharedGemCtx = { assetsAll, assetIdByRemoteUrl, webImages: sharedWebImages };
        const nodesById = new Map();
        const turnModels = new Map();
        const turnOrder = [];
        let modelSlug = null;

        const candInfoCache = new Map();
        const getTurnCandInfo = (T, idx) => {
            if (candInfoCache.has(T)) return candInfoCache.get(T);
            const rawRespId = T?.[0]?.[1];
            const responseId = rawRespId || `anon_${idx}`;
            const candidatesRaw = getGeminiCandidateList(T);
            const preferredActiveId = typeof T?.[3]?.[3] === 'string' ? T[3][3] : null;
            const validCandidates = [];
            for (const cand of candidatesRaw) {
                const candidateId = cand[0];
                const ordered = buildGeminiOrderedBlocks(cand, T, responseId, sharedGemCtx);
                const text = ordered.text;
                const rawCandidateText = ordered.rawText;
                const thinkingSegs = extractGeminiThinking(cand);
                const genImages = extractGeminiGeneratedImages(cand);
                const hasNonText = ordered.blocks.some((b) => b.type !== 'text');
                if (!text.trim() && !hasNonText && !thinkingSegs.length && !genImages.length) continue;
                validCandidates.push({ cand, candidateId, text, rawCandidateText, orderedBlocks: ordered.blocks, thinkingSegs, genImages });
            }
            let activeCandidateId = validCandidates[0]?.candidateId || null;
            if (preferredActiveId && validCandidates.some((c) => c.candidateId === preferredActiveId)) activeCandidateId = preferredActiveId;
            const info = { responseId, validCandidates, activeCandidateId };
            candInfoCache.set(T, info);
            return info;
        };

        const makeProcNode = ({ id, responseId, candidateId, kind, authorName, contentType, timestamp, rawText, blocks, rawRef, sources }) => ({
            id, nativeId: responseId, candidateId,
            parentId: null, visibleParentId: null, childIds: [],
            role: 'assistant', kind, isCommentary: false,
            modelSlug: null, authorName: authorName || 'Gemini',
            channel: null, recipient: null, contentType: contentType || 'thoughts',
            timestamp: timestamp || null, isHidden: false,
            rawText: rawText || '', fallbackMarkdown: '', metadataRef: null,
            blocks, assetIds: [], processNodeIds: [], rawRef: rawRef || null,
            ...(Array.isArray(sources) && sources.length ? { sources } : {})
        });

        const groups = [];
        const groupByResponseId = new Map();
        turns.forEach((T, idx) => {
            const info = getTurnCandInfo(T, idx);
            const rawRefs = assetIndex.byRef.get(`user:${info.responseId}`) || [];
            const hasAssetRecords = rawRefs.length > 0;
            if (isGeminiContinuationTurn(T, hasAssetRecords)) {
                const parentRespId = typeof T?.[1]?.[1] === 'string' ? T[1][1] : '';
                const targetGroup = (parentRespId && groupByResponseId.get(parentRespId)) || null;
                if (targetGroup) {
                    targetGroup.allTurns.push({ T, idx, info });
                    targetGroup.contTurns.push(T);
                    groupByResponseId.set(info.responseId, targetGroup);
                    return;
                }
            }
            const group = { allTurns: [{ T, idx, info }], contTurns: [], baseResponseId: info.responseId };
            groups.push(group);
            groupByResponseId.set(info.responseId, group);
        });

        for (const group of groups) {
            const entries = group.allTurns;
            const baseEntry = entries[0];
            const baseTurn = baseEntry.T;
            const baseInfo = baseEntry.info;
            const baseRespId = baseInfo.responseId;
            const baseTimestamp = safeIsoTimestampFromParts(baseTurn?.[4]?.[0], baseTurn?.[4]?.[1]);
            const schedMeta = extractGeminiScheduledTaskMeta(baseTurn);
            let maxCompletedMs = -Infinity;
            for (const e of entries) {
                const iso = extractGeminiCompletedAtIso(e.T);
                if (iso) { const ms = Date.parse(iso); if (ms > maxCompletedMs) maxCompletedMs = ms; }
            }
            const groupCompletedAt = Number.isFinite(maxCompletedMs) ? new Date(maxCompletedMs).toISOString() : null;
            const scheduledTaskField = (schedMeta.isAutoRun || schedMeta.taskId || schedMeta.title || schedMeta.runId) ? schedMeta : null;
            let turnModelSlug = null;
            for (const e of entries) {
                const s = typeof e.T?.[3]?.[31] === 'string' ? e.T[3][31] : '';
                if (s) { turnModelSlug = s; break; }
            }
            if (!modelSlug && turnModelSlug) modelSlug = turnModelSlug;
            const effectiveModel = turnModelSlug || modelSlug;
            const parentResponseId = typeof baseTurn?.[1]?.[1] === 'string' && baseTurn[1][1] ? baseTurn[1][1] : null;
            const parentCandidateId = typeof baseTurn?.[1]?.[2] === 'string' && baseTurn[1][2] ? baseTurn[1][2] : null;

            const userBlocks = [];
            const userText = getGeminiUserText(baseTurn);
            if (userText.trim()) userBlocks.push({ type: 'text', text: userText, rawText: userText });
            const seenUserAssetIds = new Set();
            userBlocks.push(...buildAssetBlocks(assetIndex.byRef.get(`user:${baseRespId}`) || [], assetsAll, seenUserAssetIds));
            mergeGeminiRawUserMetaBlocks(userBlocks, getGeminiUserAttachmentMeta(baseTurn));

            let userNode = null;
            const userNodeId = `user:${baseRespId}`;
            if (userBlocks.length > 0) {
                userNode = {
                    id: userNodeId,
                    nativeId: typeof baseTurn?.[2]?.[4] === 'string' && baseTurn[2][4] ? baseTurn[2][4] : (baseTurn?.[0]?.[1] || null),
                    candidateId: null,
                    parentId: null,
                    visibleParentId: null,
                    childIds: [],
                    role: 'user',
                    kind: 'user_message',
                    isCommentary: false,
                    modelSlug: null,
                    authorName: 'User',
                    channel: null,
                    recipient: null,
                    contentType: 'text',
                    sentAt: baseTimestamp,
                    completedAt: null,
                    timestamp: baseTimestamp,
                    isHidden: false,
                    rawText: userText,
                    fallbackMarkdown: '',
                    metadataRef: null,
                    blocks: userBlocks,
                    assetIds: userBlocks.filter((b) => b.assetId).map((b) => b.assetId),
                    processNodeIds: [],
                    rawRef: { userSide: baseTurn[2] || null, responseId: baseRespId }
                };
                nodesById.set(userNodeId, userNode);
            }

            const modeledCandidates = [];
            const preferredIds = userNode ? [userNode.id] : [];
            const topStartIds = [];

            if (group.contTurns.length === 0) {
                const { validCandidates, activeCandidateId } = baseInfo;
                for (const item of validCandidates) {
                    const { candidateId, text, orderedBlocks } = item;
                    const assistantNodeId = `cand:${baseRespId}:${candidateId}`;

                    const assistantBlocks = orderedBlocks.slice();
                    const seenAssetIds = new Set(assistantBlocks.map((b) => b.assetId).filter(Boolean));
                    assistantBlocks.push(...buildAssetBlocks(assetIndex.byRef.get(`cand:${baseRespId}:${candidateId}`) || [], assetsAll, seenAssetIds));

                    const assistantNode = {
                        id: assistantNodeId, nativeId: baseRespId, candidateId,
                        parentId: null, visibleParentId: null, childIds: [],
                        role: 'assistant', kind: 'assistant_message', isCommentary: false,
                        modelSlug: effectiveModel, authorName: 'Gemini', channel: null, recipient: null,
                        contentType: 'text', sentAt: baseTimestamp, completedAt: groupCompletedAt,
                        timestamp: groupCompletedAt || baseTimestamp, isHidden: false,
                        scheduledTask: scheduledTaskField,
                        rawText: text, rawSourceText: item.rawCandidateText, fallbackMarkdown: '', metadataRef: null,
                        blocks: assistantBlocks,
                        assetIds: assistantBlocks.filter((b) => b.assetId).map((b) => b.assetId),
                        processNodeIds: [], rawRef: item.cand
                    };

                    const chainNodes = [];
                    const tProc = extractGeminiTurnProcess(baseTurn, item.cand);
                    const thinkingTexts = tProc.thinkingTexts;
                    if (thinkingTexts.length) {
                        const procNodeId = `proc:${baseRespId}:${candidateId}`;
                        chainNodes.push(makeProcNode({
                            id: procNodeId, responseId: baseRespId, candidateId, kind: 'thinking',
                            authorName: 'Gemini Thinking', timestamp: baseTimestamp,
                            rawText: thinkingTexts.join('\n\n'),
                            blocks: thinkingTexts.map((t) => ({ type: 'thinking', text: t })), rawRef: item.cand
                        }));
                    }
                    const toolBlocks = tProc.toolCalls.map((c) => ({ type: 'tool_call', name: c.name, input: c.input }));
                    if (toolBlocks.length || tProc.subagents.length) {
                        for (const s of tProc.subagents) toolBlocks.push({ type: 'subagent', ...s });
                        chainNodes.push(makeProcNode({
                            id: `proc:${baseRespId}:${candidateId}:tools`, responseId: baseRespId, candidateId, kind: 'tool_call',
                            authorName: tProc.subagents.length ? '工具与子任务' : '工具调用', contentType: 'tool',
                            timestamp: baseTimestamp, rawText: toolBlocks.map((b) => b.input || b.title || '').join('\n'), blocks: toolBlocks, rawRef: item.cand
                        }));
                    }
                    chainNodes.push(assistantNode);
                    nodesById.set(assistantNodeId, assistantNode);

                    let prevNode = userNode || null;
                    for (const cn of chainNodes) {
                        cn.parentId = prevNode ? prevNode.id : null;
                        cn.modelSlug = cn.modelSlug || effectiveModel;
                        if (prevNode) prevNode.childIds.push(cn.id);
                        nodesById.set(cn.id, cn);
                        prevNode = cn;
                    }
                    const startNodeId = chainNodes[0].id;
                    topStartIds.push(startNodeId);
                    if (candidateId === activeCandidateId) preferredIds.push(...chainNodes.map((n) => n.id));
                    modeledCandidates.push({ candidateId, assistantNodeId, startNodeId });
                }
                const fallbackAssistantNodeId = (modeledCandidates.find((m) => m.candidateId === activeCandidateId) || modeledCandidates[0])?.assistantNodeId || userNode?.id || null;
                const model = { responseId: baseRespId, userNodeId: userNode ? userNode.id : null, topStartIds: userNode ? [userNode.id] : topStartIds, parentResponseId, parentCandidateId, candidates: modeledCandidates, activeCandidateId, fallbackAssistantNodeId, preferredIds };
                turnModels.set(baseRespId, model);
                turnOrder.push(model);
            } else {
                let mainEntry = entries[entries.length - 1];
                for (let i = entries.length - 1; i >= 0; i--) {
                    const vi = entries[i].info.validCandidates;
                    const pick = vi.find((c) => c.candidateId === entries[i].info.activeCandidateId) || vi[0];
                    if (pick && pick.text.trim()) { mainEntry = entries[i]; break; }
                }
                const mainCandItem = mainEntry.info.validCandidates.find((c) => c.candidateId === mainEntry.info.activeCandidateId) || mainEntry.info.validCandidates[0] || null;
                const mainText = mainCandItem ? mainCandItem.text : '';
                const mainCandidateId = mainCandItem ? mainCandItem.candidateId : 'merged';
                const assistantNodeId = `cand:${mainEntry.info.responseId}:${mainCandidateId}`;

                const allThinking = [];
                const allToolBlocks = [];
                const subMap = new Map();
                const subList = [];
                for (const e of entries) {
                    const eCandInfo = e.info;
                    const tCand = eCandInfo.validCandidates.find((c) => c.candidateId === eCandInfo.activeCandidateId) || eCandInfo.validCandidates[0] || null;
                    const proc = extractGeminiTurnProcess(e.T, tCand ? tCand.cand : null);
                    for (const t of proc.thinkingTexts) {
                        if (!allThinking.some((x) => x === t || x.includes(t))) allThinking.push(t);
                    }
                    if (e.T !== mainEntry.T && tCand && tCand.text.trim()) {
                        const transText = `**过渡说明**\n\n${tCand.text.trim()}`;
                        if (!allThinking.includes(transText)) allThinking.push(transText);
                    }
                    for (const tc of proc.toolCalls) allToolBlocks.push({ type: 'tool_call', name: tc.name, input: tc.input });
                    for (const s of proc.subagents) {
                        const key = s.subConvId || s.title;
                        if (subMap.has(key)) subList[subMap.get(key)] = s;
                        else { subMap.set(key, subList.length); subList.push(s); }
                    }
                }

                const assistantBlocks = mainCandItem && Array.isArray(mainCandItem.orderedBlocks) ? mainCandItem.orderedBlocks.slice() : (mainText.trim() ? [{ type: 'text', text: mainText, rawText: mainText }] : []);
                const seenGroupAssets = new Set(assistantBlocks.map((b) => b.assetId).filter(Boolean));
                const seenArtIds = new Set(assistantBlocks.filter((b) => b.type === 'artifact').map((b) => b.artifactId));
                for (const e of entries) {
                    for (const c of e.info.validCandidates) {
                        const moreAssets = buildAssetBlocks(assetIndex.byRef.get(`cand:${e.info.responseId}:${c.candidateId}`) || [], assetsAll, seenGroupAssets);
                        assistantBlocks.push(...moreAssets);
                        for (const art of (c.orderedBlocks || []).filter((b) => b.type === 'artifact')) {
                            if (seenArtIds.has(art.artifactId)) continue;
                            seenArtIds.add(art.artifactId);
                            assistantBlocks.push(art);
                        }
                    }
                }

                const mainTimestamp = safeIsoTimestampFromParts(mainEntry.T?.[4]?.[0], mainEntry.T?.[4]?.[1]) || baseTimestamp;
                const mergedCompletedAt = groupCompletedAt || mainTimestamp;
                const chainNodes = [];
                if (allThinking.length) {
                    chainNodes.push(makeProcNode({
                        id: `proc:${baseRespId}:merged_thinking`, responseId: baseRespId, candidateId: mainCandidateId, kind: 'thinking',
                        authorName: 'Gemini 思考与过渡', timestamp: mainTimestamp, rawText: allThinking.join('\n\n'),
                        blocks: allThinking.map((t) => ({ type: 'thinking', text: t })), rawRef: mainEntry.T
                    }));
                }
                if (allToolBlocks.length) {
                    chainNodes.push(makeProcNode({
                        id: `proc:${baseRespId}:merged_tools`, responseId: baseRespId, candidateId: mainCandidateId, kind: 'tool_call',
                        authorName: '工具调用', contentType: 'tool', timestamp: mainTimestamp,
                        rawText: allToolBlocks.map((b) => b.input).join('\n'), blocks: allToolBlocks, rawRef: mainEntry.T
                    }));
                }
                if (subList.length) {
                    chainNodes.push(makeProcNode({
                        id: `proc:${baseRespId}:merged_subagents`, responseId: baseRespId, candidateId: mainCandidateId, kind: 'tool_result',
                        authorName: '子智能体执行摘要', contentType: 'tool_result', timestamp: mainTimestamp,
                        rawText: subList.map((s) => `${s.title}（${s.subConvId}）`).join('\n'),
                        blocks: subList.map((s) => ({ type: 'subagent', ...s })), rawRef: mainEntry.T
                    }));
                }

                const assistantNode = {
                    id: assistantNodeId, nativeId: mainEntry.info.responseId, candidateId: mainCandidateId,
                    parentId: null, visibleParentId: null, childIds: [],
                    role: 'assistant', kind: 'assistant_message', isCommentary: false,
                    modelSlug: effectiveModel, authorName: 'Gemini', channel: null, recipient: null,
                    contentType: 'text', sentAt: baseTimestamp, completedAt: mergedCompletedAt,
                    timestamp: mergedCompletedAt, scheduledTask: scheduledTaskField, isHidden: false,
                    rawText: mainText, rawSourceText: mainCandItem ? mainCandItem.rawCandidateText : '', fallbackMarkdown: '', metadataRef: null,
                    blocks: assistantBlocks,
                    assetIds: assistantBlocks.filter((b) => b.assetId).map((b) => b.assetId),
                    processNodeIds: [], rawRef: mainCandItem ? mainCandItem.cand : (mainEntry.T ? mainEntry.T[3] : null)
                };
                chainNodes.push(assistantNode);

                let prevNode = userNode || null;
                for (const cn of chainNodes) {
                    cn.parentId = prevNode ? prevNode.id : null;
                    cn.modelSlug = cn.modelSlug || effectiveModel;
                    if (prevNode) prevNode.childIds.push(cn.id);
                    nodesById.set(cn.id, cn);
                    prevNode = cn;
                }
                const firstChainId = chainNodes[0].id;
                const groupTopIds = userNode ? [userNode.id] : [firstChainId];
                preferredIds.push(...chainNodes.map((n) => n.id));

                modeledCandidates.push({ candidateId: mainCandidateId, assistantNodeId, startNodeId: firstChainId });
                const model = {
                    responseId: baseRespId,
                    userNodeId: userNode ? userNode.id : null,
                    topStartIds: groupTopIds,
                    parentResponseId,
                    parentCandidateId,
                    candidates: modeledCandidates,
                    activeCandidateId: mainCandidateId,
                    fallbackAssistantNodeId: assistantNodeId,
                    preferredIds,
                    mergedResponseIds: entries.map((e) => e.info.responseId)
                };
                for (const e of entries) turnModels.set(e.info.responseId, model);
                turnOrder.push(model);
            }
        }

        for (const model of turnOrder) {
            let parentNodeObj = null;
            const parent = model.parentResponseId && model.parentResponseId !== model.responseId ? turnModels.get(model.parentResponseId) : null;
            if (parent && parent !== model) {
                let parentNodeId = null;
                if (model.parentCandidateId) {
                    const matched = parent.candidates.find((c) => c.candidateId === model.parentCandidateId);
                    if (matched) parentNodeId = matched.assistantNodeId;
                }
                if (!parentNodeId) parentNodeId = parent.fallbackAssistantNodeId;
                parentNodeObj = (parentNodeId && nodesById.get(parentNodeId)) || null;
            }

            if (model.userNodeId && nodesById.has(model.userNodeId)) {
                const uNode = nodesById.get(model.userNodeId);
                uNode.parentId = parentNodeObj ? parentNodeObj.id : null;
                if (parentNodeObj && !parentNodeObj.childIds.includes(uNode.id)) parentNodeObj.childIds.push(uNode.id);
            } else {
                for (const sid of model.topStartIds || []) {
                    const sNode = nodesById.get(sid);
                    if (!sNode || (parentNodeObj && parentNodeObj.id === sid)) continue;
                    sNode.parentId = parentNodeObj ? parentNodeObj.id : null;
                    if (parentNodeObj && !parentNodeObj.childIds.includes(sid)) parentNodeObj.childIds.push(sid);
                }
            }
        }

        const conv = {
            id: archive?.metadata?.conversation_id || `gemini_${Math.random().toString(36).slice(2, 10)}`,
            platform: 'gemini',
            mode: archive?.metadata?.mode === 'task' ? 'task' : 'chat',
            title: archive?.metadata?.title || 'Gemini Chat',
            modelSlug,
            sourceUrl: archive?.metadata?.source_url || '',
            exportedAt: archive?.metadata?.exported_at || '',
            sourceFormat: 'conversation-archive-v1',
            rootIds: [],
            structuralRootIds: [],
            nodesById,
            defaultActivePathIds: [],
            assets: assetsAll,
            warnings,
            rawSource: archive
        };
        finalizeConversationFields(conv);
        conv.conversationId = archive?.metadata?.conversation_id || conv.structuralRootIds[0] || conv.id;
        conv.marks = resolveInitialMarks(conv.platform, conv.conversationId, archive?.marks);

        const preferredSet = new Set();
        for (const model of turnOrder) for (const id of model.preferredIds) preferredSet.add(id);
        conv.defaultActivePathIds = computeGreedyDefaultPath(conv, preferredSet);
        computeProcessAttachments(conv);
        if (!Array.isArray(conv.highlights)) conv.highlights = [];
        return conv;
    }

    function parseGeminiTaskArchive(archive) {
        const conv = parseGeminiArchive(archive);
        conv.mode = 'task';
        return conv;
    }

    function detectFormat(input) {
        let data = input;
        if (typeof data === 'string') { try { data = JSON.parse(data); } catch (_) { return 'unknown'; } }
        if (isObject(data) && data.archive_format === 'conversation-archive') return 'conversation-archive-v1';
        if (Array.isArray(data)) {
            if (data.length && data.every((item) => isObject(item) && isObject(item.mapping))) return 'chatgpt-native';
            return 'unknown';
        }
        if (!isObject(data)) return 'unknown';
        if (isObject(data.mapping)) return 'chatgpt-native';
        return 'unknown';
    }

    const HL5_COLOR_NAMES = ['yellow', 'green', 'blue', 'pink', 'purple'];

    function resolveConvHighlights(conv, rawList) {
        if (!Array.isArray(rawList) || !rawList.length) return [];
        const nodes = conv && conv.nodesById ? Array.from(conv.nodesById.values()).filter((n) => n && !n.isHidden) : [];
        const pool = nodes.filter((n) => !PROCESS_KINDS.has(n.kind));
        const candidates = pool.length ? pool : nodes;
        const out = [];
        const usedIds = new Set();
        for (let idx = 0; idx < rawList.length; idx++) {
            const raw = rawList[idx];
            if (!raw || typeof raw !== 'object') continue;
            let hid = String(raw.id || ('hl_' + idx));
            while (usedIds.has(hid)) hid = hid + '_2';
            usedIds.add(hid);
            const color = HL5_COLOR_NAMES.includes(String(raw.color || '').toLowerCase()) ? String(raw.color).toLowerCase() : 'yellow';
            const h = {
                id: hid,
                nodeId: raw.nodeId && conv.nodesById.has(raw.nodeId) ? String(raw.nodeId) : '',
                messageId: raw.messageId != null ? String(raw.messageId) : '',
                responseTurnId: raw.responseTurnId != null ? String(raw.responseTurnId) : '',
                turnIndex: Number.isFinite(Number(raw.turnIndex)) ? Number(raw.turnIndex) : null,
                role: raw.role ? String(raw.role).toLowerCase() : '',
                text: String(raw.text || ''),
                prefix: String(raw.prefix || ''),
                suffix: String(raw.suffix || ''),
                occurrence: Number.isFinite(Number(raw.occurrence)) ? Number(raw.occurrence) : 0,
                color,
                note: typeof raw.note === 'string' ? raw.note : '',
                source: raw.source ? String(raw.source) : 'voyager'
            };
            if (raw.createdAt) h.createdAt = raw.createdAt;
            if (!h.nodeId && h.messageId) {
                const hit = candidates.find((n) => String(n.nativeId || '') === h.messageId || n.id === h.messageId || (n.rawRef && n.rawRef.id === h.messageId));
                if (hit) h.nodeId = hit.id;
            }
            if (!h.nodeId && h.responseTurnId) {
                const rt = h.responseTurnId;
                const matchRt = (n) => String(n.candidateId || '') === rt || String(n.nativeId || '') === rt
                    || String(n.id || '').indexOf(rt) >= 0
                    || (n.rawRef && (String(n.rawRef.responseId || '') === rt || String(n.rawRef.turnId || '') === rt));
                const hit = candidates.find((n) => matchRt(n) && (!h.role || n.role === h.role)) || candidates.find(matchRt);
                if (hit) h.nodeId = hit.id;
            }
            if (!h.nodeId && h.turnIndex !== null && h.turnIndex >= 0) {
                const roleWant = h.role === 'user' ? 'user' : 'assistant';
                const roleMatches = candidates.filter((n) => n.role === roleWant);
                const ti = Math.floor(h.turnIndex);
                const opts = [roleMatches[ti], roleMatches[Math.floor(ti / 2)], candidates[ti]].filter(Boolean);
                const hit = opts.find((n) => !h.text || (n.rawText && n.rawText.includes(h.text))) || opts[0];
                if (hit) h.nodeId = hit.id;
            }
            if (!h.nodeId && h.text) {
                const hit = candidates.find((n) => typeof n.rawText === 'string' && n.rawText.includes(h.text));
                if (hit) h.nodeId = hit.id;
            }
            out.push(h);
        }
        return out;
    }

    const PLATFORM_ADAPTERS = new Map([
        ['chatgpt', {
            platform: 'chatgpt',
            parseArchive(data) {
                const conv = parseChatGPTNative(data.raw_snapshot?.payload || {}, data.assets || {}, {
                    title: data.metadata?.title || 'ChatGPT Conversation',
                    sourceUrl: data.metadata?.source_url || '',
                    exportedAt: data.metadata?.exported_at || '',
                    warnings: Array.isArray(data.metadata?.warnings) ? data.metadata.warnings : [],
                    sourceFormat: 'conversation-archive-v1',
                    rawSource: data,
                    marks: data.marks
                });
                conv.highlights = resolveConvHighlights(conv, data.highlights);
                return [conv];
            }
        }],
        ['gemini', {
            platform: 'gemini',
            parseArchive(data) {
                const conv = data.metadata?.mode === 'task' ? parseGeminiTaskArchive(data) : parseGeminiArchive(data);
                conv.highlights = resolveConvHighlights(conv, data.highlights);
                return [conv];
            }
        }]
    ]);

    function parseArchive(input) {
        let data = input;
        if (typeof input === 'string') {
            try { data = JSON.parse(input); } catch (e) { throw new Error(`JSON 解析失败: ${e.message}`); }
        }
        const format = detectFormat(data);
        const globalWarnings = [];

        if (format === 'conversation-archive-v1') {
            const platform = data.metadata?.platform;
            const adapter = PLATFORM_ADAPTERS.get(platform);
            if (adapter) return { conversations: adapter.parseArchive(data), warnings: globalWarnings };
            throw new Error(`不支持的归档平台: ${platform || '未知'}`);
        }

        if (format === 'chatgpt-native') {
            const list = Array.isArray(data) ? data : [data];
            const conversations = list.map((rawConv) => parseChatGPTNative(rawConv, {}, { rawSource: rawConv }));
            return { conversations, warnings: globalWarnings };
        }

        throw new Error('无法识别的 JSON 格式：支持自有 conversation-archive v1 与 ChatGPT 原生会话 JSON');
    }

    function buildProcessGroups(visiblePathNodes) {
        const groups = [];
        for (const node of visiblePathNodes || []) {
            if (!node || node.isHidden) continue;
            if (PROCESS_KINDS.has(node.kind)) {
                const last = groups[groups.length - 1];
                if (last && last.type === 'process') last.nodes.push(node);
                else groups.push({ type: 'process', key: `procgrp:${node.id}`, nodes: [node] });
            } else groups.push({ type: 'node', node });
        }
        return groups;
    }

    root.ChatArchive.Adapters = {
        VIRTUAL_ROOT,
        PROCESS_KINDS,
        detectFormat,
        PLATFORM_ADAPTERS,
        parseArchive,
        parseChatGPTNative,
        parseGeminiArchive,
        classifyChatGPTNode,
        getVisibleChildren,
        getVisibleChildrenForParent,
        initBranchSelection,
        getActivePathIds,
        getBranchInfo,
        buildProcessGroups,
        parseGeminiTaskArchive,
        collectGeminiTurnsFromPages,
        getGeminiUserAttachmentMeta,
        isGeminiContinuationTurn,
        extractGeminiScheduledTaskMeta,
        extractGeminiTurnProcess,
        extractGeminiThinking,
        extractGeminiGeneratedImages,
        extractGeminiArtifacts,
        extractGeminiImmersiveDocs,
        extractGeminiCodeFileTags,
        extractGeminiWebImages,
        renderGeminiComponents,
        unwrapGeminiCodeFence,
        buildGeminiOrderedBlocks,
        formatBytes,
        isImageMime,
        toLh3FullResUrl,
        normalizeMarks,
        mergeMarks,
        getMarksStorageKey,
        resolveInitialMarks
    };

    if (typeof module !== 'undefined' && module.exports) module.exports = root.ChatArchive.Adapters;
})();

(function () {
    'use strict';

    const root = typeof window !== 'undefined' ? window : globalThis;
    root.ChatArchive = root.ChatArchive || {};

    const LS_KEYS = {
        theme: 'chatArchive.theme',
        density: 'chatArchive.listDensity',
        leftWidth: 'chatArchive.leftWidth',
        infoCollapsed: 'chatArchive.infoCollapsed',
        readingWidth: 'chatArchive.readingWidth',
        readingFullWidth: 'chatArchive.readingFullWidth',
        settings: 'chatArchive.exportSettings.v2',
        artifactNames: 'chatArchive.artifactNames.v1',
        defaultSelectionMode: 'chatArchive.defaultSelectionMode',
        convSelections: 'chatArchive.convSelections.v1',
        viewMode: 'chatArchive.viewMode',
        branchScope: 'chatArchive.branchScope',
        markFilter: 'chatArchive.markFilter',
        libraryFilters: 'chatArchive.libraryFilters.v1'
    };

    const DEFAULT_READING_WIDTH = 960;
    const MIN_READING_WIDTH = 680;

    const SUN_SVG = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41"/></svg>';
    const MOON_SVG = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/></svg>';

    const state = {
        inited: false,
        conversations: [],
        activeConvIndex: 0,
        selectedNodeId: null,
        searchQuery: '',
        density: 'compact',
        defaultSelectionMode: 'all',
        leftWidth: 380,
        viewMode: 'detail',
        infoCollapsed: false,
        readingWidth: DEFAULT_READING_WIDTH,
        readingFullWidth: false,
        activeSessionId: null,
        sessionBridgeConnected: false,
        activeBatchStatus: null,
        activeLibraryConvId: null,
        titleEditing: false,
        openerOrigin: null,
        retryingAssetIds: new Set(),
        settings: {
            commentaryMode: 'omit',
            citationMode: 'links',
            includeThinking: false,
            includeTools: false,
            includeTextAttachments: true,
            includeArtifactContent: true,
            includeTimestamps: false,
            codeWrap: true
        },
        convUi: new Map()
    };

    const chromeBridgeSessionId = (() => {
        try {
            if (typeof chrome === 'undefined' || !chrome.runtime || !chrome.runtime.id) return '';
            if (window.location.protocol !== 'chrome-extension:') return '';
            const m = String(window.location.hash || '').match(/(?:^#|[&#])session=([^&]+)/);
            return m ? decodeURIComponent(m[1]) : '';
        } catch (_) { return ''; }
    })();

    function $(id) { return (typeof document !== 'undefined' && document) ? document.getElementById(id) : null; }

    function lsGet(key) {
        try { return window.localStorage ? window.localStorage.getItem(key) : null; } catch (_) { return null; }
    }
    function lsSet(key, value) {
        try { if (window.localStorage) window.localStorage.setItem(key, value); } catch (_) {}
    }
    function lsGetJson(key, fallback) {
        try { const raw = lsGet(key); if (!raw) return fallback; const v = JSON.parse(raw); return v && typeof v === 'object' && !Array.isArray(v) ? v : fallback; } catch (_) { return fallback; }
    }

    function clampLeftWidth(w) {
        if (!Number.isFinite(w)) return 380;
        const maxW = Math.min(760, Math.max(360, window.innerWidth - 480));
        return Math.min(maxW, Math.max(280, Math.round(w)));
    }

    function Adapters() { return root.ChatArchive.Adapters; }
    function Normalizer() { return root.ChatArchive.ContentNormalizer; }
    function Builder() { return root.ChatArchive.MarkdownBuilder; }
    function LibStoreApi() { return root.ChatArchive.LibraryStore; }

    function loadAllArtifactNames() {
        try {
            const raw = JSON.parse(lsGet(LS_KEYS.artifactNames) || '{}');
            return raw && typeof raw === 'object' ? raw : {};
        } catch (_) { return {}; }
    }

    function loadConvArtifactNames(conv) {
        const all = loadAllArtifactNames();
        const entry = all[conv.id];
        return entry && typeof entry === 'object' ? Object.assign({}, entry) : {};
    }

    function persistConvArtifactNames(conv) {
        const ui = getConvUi(conv);
        const all = loadAllArtifactNames();
        if (Object.keys(ui.artifactNames).length) all[conv.id] = ui.artifactNames;
        else delete all[conv.id];
        lsSet(LS_KEYS.artifactNames, JSON.stringify(all));
    }

    function artifactKeyOf(b) { return String(b.artifactId || b.filename || b.title || 'artifact'); }

    function artifactExtOf(b) {
        const m = /\.([A-Za-z0-9]{1,12})$/.exec(String(b.filename || ''));
        if (m) return `.${m[1]}`;
        if (b.language === 'html') return '.html';
        if (b.language === 'markdown') return '.md';
        return '.txt';
    }

    function computeArtifactNameFor(conv, b) {
        const ui = getConvUi(conv);
        const usedNames = new Set();
        let result = '';
        const all = [];
        if (conv && conv.nodesById) {
            for (const node of conv.nodesById.values()) {
                for (const blk of node.blocks || []) if (blk && blk.type === 'artifact') all.push(blk);
            }
        }
        const targets = all.length ? all : [b];
        for (const blk of targets) {
            const name = Builder().computeArtifactDownloadName({
                rule: 'original',
                convTitle: conv ? conv.title : '',
                title: blk.title,
                origFilename: blk.filename,
                ext: artifactExtOf(blk),
                manualName: ui.artifactNames[artifactKeyOf(blk)] || '',
                usedNames
            });
            usedNames.add(name);
            if (blk === b) result = name;
        }
        if (!result) {
            result = Builder().computeArtifactDownloadName({
                rule: 'original',
                convTitle: conv ? conv.title : '',
                title: b.title,
                origFilename: b.filename,
                ext: artifactExtOf(b),
                manualName: ui.artifactNames[artifactKeyOf(b)] || '',
                usedNames
            });
        }
        return result;
    }

    // ----- Prism local highlighting (never touches sandbox iframe documents) -----
    const PRISM_LANG_ALIASES = {
        html: 'markup', htm: 'markup', xml: 'markup', svg: 'markup', rss: 'markup',
        js: 'javascript', mjs: 'javascript', cjs: 'javascript',
        ts: 'typescript', py: 'python', sh: 'bash', shell: 'bash', zsh: 'bash',
        ps1: 'powershell', pwsh: 'powershell', yml: 'yaml', md: 'markdown', 'c++': 'cpp'
    };
    const PRISM_LANG_SET = new Set([
        'markup', 'css', 'clike', 'javascript', 'typescript', 'jsx', 'tsx', 'python', 'bash', 'powershell',
        'json', 'yaml', 'sql', 'rust', 'go', 'c', 'cpp', 'java', 'diff', 'markdown'
    ]);

    function resolvePrismLang(lang) {
        const raw = String(lang || '').toLowerCase().replace(/^language-/, '').trim();
        const mapped = PRISM_LANG_ALIASES[raw] || raw;
        return PRISM_LANG_SET.has(mapped) ? mapped : '';
    }

    function applyPrismHighlight(pre, codeEl, lang, sourceText) {
        const text = sourceText !== undefined ? String(sourceText) : String(pre.textContent || '');
        const resolved = resolvePrismLang(lang);
        if (!resolved || text.length > 100000) return false;
        const Prism = root.Prism;
        if (!Prism || typeof Prism.highlight !== 'function' || !Prism.languages || !Prism.languages[resolved]) return false;
        try {
            const html = Prism.highlight(text, Prism.languages[resolved], resolved);
            pre.classList.add('prism-code');
            const targetCode = codeEl || pre.querySelector('code');
            if (targetCode) {
                targetCode.innerHTML = html;
                if (!targetCode.classList.contains(`language-${resolved}`)) targetCode.classList.add(`language-${resolved}`);
            } else {
                pre.innerHTML = html;
            }
            return true;
        } catch (_) { return false; }
    }

    function currentConv() { return state.conversations[state.activeConvIndex] || null; }

    function readConvSelectionSnapshots() { return lsGetJson(LS_KEYS.convSelections, {}); }

    function persistSelectionSnapshot(conv) {
        if (!conv) return;
        const ui = getConvUi(conv);
        const all = readConvSelectionSnapshots();
        all[conv.id] = {
            defaultChecked: ui.defaultChecked !== false,
            overrides: Object.assign({}, ui.manualOverrides),
            updatedAt: Date.now()
        };
        const keys = Object.keys(all).sort((a, b) => ((all[b] && all[b].updatedAt) || 0) - ((all[a] && all[a].updatedAt) || 0));
        const trimmed = {};
        for (const k of keys.slice(0, 100)) trimmed[k] = all[k];
        lsSet(LS_KEYS.convSelections, JSON.stringify(trimmed));
    }

    function clearSelectionSnapshot(convId) {
        if (!convId) return;
        const all = readConvSelectionSnapshots();
        if (Object.prototype.hasOwnProperty.call(all, convId)) {
            delete all[convId];
            lsSet(LS_KEYS.convSelections, JSON.stringify(all));
        }
    }

    function getConvUi(conv) {
        if (!conv) return null;
        if (!state.convUi.has(conv.id)) {
            const savedSel = readConvSelectionSnapshots()[conv.id];
            const scopeSaved = lsGet(LS_KEYS.branchScope);
            const mfSaved = lsGet(LS_KEYS.markFilter);
            state.convUi.set(conv.id, {
                branchSelection: Adapters().initBranchSelection(conv),
                scope: scopeSaved === 'all' ? 'all' : 'current',
                detailTab: 'content',
                defaultChecked: savedSel && typeof savedSel.defaultChecked === 'boolean' ? savedSel.defaultChecked : state.defaultSelectionMode !== 'none',
                manualOverrides: seedManualOverrides(conv, savedSel && savedSel.overrides && typeof savedSel.overrides === 'object' ? savedSel.overrides : {}),
                markFilter: ['all', 'starred', 'highlighted', 'completed', 'undeleted'].includes(mfSaved) ? mfSaved : 'all',
                expandedStreamProcess: new Set(),
                artifactNames: loadConvArtifactNames(conv)
            });
        }
        return state.convUi.get(conv.id);
    }

    // ----- Persistent marks (conversation-level + node.id keyed message-level) -----

    const MARK_TYPES = ['starred', 'completed', 'deleted'];
    const MARK_LABELS = { starred: '星标', completed: '完成', deleted: '删除' };

    const STAR_SVG = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2.6 15 8.7 21.6 9.6 16.8 14.3 17.9 20.9 12 17.8 6.1 20.9 7.2 14.3 2.4 9.6 9 8.7"/></svg>';
    const DONE_SVG = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M8 12.3l2.7 2.7L16.2 9"/></svg>';
    const DEL_SVG = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6"/></svg>';
    const CLOCK_SVG = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>';
    const COPY_BTN_ICON_SVG = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';
    const CHEVRON_UP_SVG = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 15l-6-6-6 6"/></svg>';
    const CHEVRON_DOWN_SVG = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"/></svg>';
    const PREVIEW_SVG = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18M7 6.5h.01"/></svg>';
    const CODE_VIEW_SVG = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M8.5 7l-5 5 5 5M15.5 7l5 5-5 5M13.5 5l-3 14"/></svg>';
    const DOWNLOAD_ICON_SVG = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12M7 10l5 5 5-5M4 19h16"/></svg>';
    const MARK_SVGS = { starred: STAR_SVG, completed: DONE_SVG, deleted: DEL_SVG };

    function ensureConvMarks(conv) {
        if (!conv) return null;
        if (!conv.marks || typeof conv.marks !== 'object') {
            conv.marks = { updated_at: new Date(0).toISOString(), conversation: { starred: false, completed: false, deleted: false }, messages: {} };
        }
        if (!conv.marks.conversation) conv.marks.conversation = { starred: false, completed: false, deleted: false };
        if (!conv.marks.messages) conv.marks.messages = {};
        return conv.marks;
    }

    function getMsgMarkFlags(conv, nodeId) {
        const m = ensureConvMarks(conv).messages[nodeId];
        return {
            starred: Boolean(m && m.starred),
            completed: Boolean(m && m.completed),
            deleted: Boolean(m && m.deleted)
        };
    }

    function persistConvMarks(conv) {
        const marks = ensureConvMarks(conv);
        for (const id of Object.keys(marks.messages)) {
            const m = marks.messages[id];
            if (!m || (!m.starred && !m.completed && !m.deleted)) delete marks.messages[id];
        }
        marks.updated_at = new Date().toISOString();
        lsSet(Adapters().getMarksStorageKey(conv), JSON.stringify(marks));
    }

    function seedManualOverrides(conv, baseOverrides) {
        const out = Object.assign({}, baseOverrides || {});
        const marks = ensureConvMarks(conv);
        for (const [id, m] of Object.entries(marks.messages)) {
            if (m && m.deleted) out[id] = false;
        }
        return out;
    }

    function toggleMessageMark(conv, nodeId, type, forceValue) {
        if (!conv || !MARK_TYPES.includes(type) || !nodeId || !conv.nodesById.has(nodeId)) return;
        const marks = ensureConvMarks(conv);
        const cur = Object.assign({ starred: false, completed: false, deleted: false }, marks.messages[nodeId] || {});
        const nextVal = forceValue !== undefined ? Boolean(forceValue) : !cur[type];
        cur[type] = nextVal;
        marks.messages[nodeId] = cur;
        const ui = getConvUi(conv);
        if (type === 'deleted') {
            if (nextVal) ui.manualOverrides[nodeId] = false;
            else delete ui.manualOverrides[nodeId];
        }
        persistConvMarks(conv);
        const pane = $('reading-pane');
        const prevPaneScroll = pane ? pane.scrollTop : 0;
        renderLeftList({ keepListScroll: true });
        renderReadingPane();
        if (pane) pane.scrollTop = prevPaneScroll;
        refreshMarkExportCounts();
        if (typeof scheduleLibrarySync === 'function') scheduleLibrarySync(conv);
    }

    function toggleConversationMark(conv, type, forceValue) {
        if (!conv || !MARK_TYPES.includes(type)) return;
        const marks = ensureConvMarks(conv);
        const nextVal = forceValue !== undefined ? Boolean(forceValue) : !marks.conversation[type];
        marks.conversation[type] = nextVal;
        persistConvMarks(conv);
        renderLeftHeader(conv);
        if (typeof scheduleLibrarySync === 'function') scheduleLibrarySync(conv);
    }

    function buildMarkButtons(conv, node, large) {
        const flags = getMsgMarkFlags(conv, node.id);
        const wrap = document.createElement('span');
        wrap.className = large ? 'detail-mark-group' : 'comf-mark-group';
        for (const type of MARK_TYPES) {
            const b = document.createElement('button');
            b.type = 'button';
            b.className = 'mark-btn' + (large ? ' mark-btn-lg' : '') + (flags[type] ? ' active' : '');
            b.dataset.mark = type;
            b.dataset.markNodeId = node.id;
            b.title = `${MARK_LABELS[type]}标记${type === 'deleted' ? '（默认不导出）' : ''} · 快捷键 ${type === 'starred' ? 'S' : type === 'completed' ? 'C' : 'D'}`;
            b.setAttribute('aria-label', `切换${MARK_LABELS[type]}标记`);
            b.setAttribute('aria-pressed', String(flags[type]));
            b.innerHTML = MARK_SVGS[type];
            b.addEventListener('click', (e) => {
                e.stopPropagation();
                toggleMessageMark(conv, node.id, type);
            });
            wrap.appendChild(b);
        }
        return wrap;
    }

    function buildMarkBadges(conv, nodeId) {
        const flags = getMsgMarkFlags(conv, nodeId);
        if (!flags.starred && !flags.completed && !flags.deleted) return null;
        const wrap = document.createElement('span');
        wrap.className = 'mark-badges';
        if (flags.deleted) {
            const d = document.createElement('span');
            d.className = 'mark-badge mark-badge-del';
            d.title = '已标删除';
            d.innerHTML = DEL_SVG.replace('width="14" height="14"', 'width="12" height="12"');
            wrap.appendChild(d);
        }
        if (flags.starred) {
            const s = document.createElement('span');
            s.className = 'mark-badge mark-badge-star';
            s.title = '已标星标';
            s.innerHTML = STAR_SVG.replace('width="14" height="14"', 'width="12" height="12"');
            wrap.appendChild(s);
        }
        if (flags.completed) {
            const d = document.createElement('span');
            d.className = 'mark-badge mark-badge-done';
            d.title = '已标完成';
            d.innerHTML = DONE_SVG.replace('width="14" height="14"', 'width="12" height="12"');
            wrap.appendChild(d);
        }
        return wrap;
    }

    async function copyNodeText(nodeId) {
        const conv = currentConv();
        if (!conv) return false;
        const node = conv.nodesById.get(nodeId);
        if (!node) return false;
        const text = getCleanedText(conv, node);
        const ok = await copyText(text);
        if (ok) showToast(`已复制本条消息（${text.length} 字符）`);
        else showToast('复制失败，请检查浏览器剪贴板权限');
        return ok;
    }

    // ----- Formatting helpers -----

    function pad2(n) { return n < 10 ? '0' + n : String(n); }

    function formatShortTime(iso) {
        if (!iso) return '';
        const d = new Date(iso);
        if (!Number.isFinite(d.getTime())) return '';
        return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
    }

    function formatFullTime(iso) {
        if (!iso) return '';
        const d = new Date(iso);
        if (!Number.isFinite(d.getTime())) return '';
        return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
    }

    function formatDurationZh(ms) {
        const sec = Math.max(1, Math.round(ms / 1000));
        const h = Math.floor(sec / 3600);
        const m = Math.floor((sec % 3600) / 60);
        const s = sec % 60;
        if (h > 0) return `${h}小时${pad2(m)}分${pad2(s)}秒`;
        if (m > 0) return s ? `${m}分${pad2(s)}秒` : `${m}分`;
        return `${s}秒`;
    }

    function makeScheduledTaskBadge(node) {
        const st = node && node.scheduledTask;
        if (!st || !st.isAutoRun) return null;
        const el = document.createElement('span');
        el.className = 'scheduled-task-badge';
        const title = String(st.title || '').trim();
        const freq = typeof st.frequency === 'string' ? st.frequency.trim() : '';
        el.innerHTML = CLOCK_SVG;
        const txt = document.createElement('span');
        txt.textContent = `${title || '定时任务'}${freq ? ' · ' + freq : ''}`;
        el.appendChild(txt);
        el.title = `定时任务自动触发${st.taskId ? ' · taskId: ' + st.taskId : ''}${st.runId ? ' · runId: ' + st.runId : ''}`;
        return el;
    }

    function appendNodeTimeAndModel(meta, conv, node) {
        const isUser = node.role === 'user' || node.kind === 'user_message';
        const sMs = node.sentAt ? Date.parse(node.sentAt) : NaN;
        const cMs = node.completedAt ? Date.parse(node.completedAt) : NaN;
        let timeText = '';
        let durationMs = 0;
        if (!isUser && Number.isFinite(sMs) && Number.isFinite(cMs) && cMs - sMs >= 1000) {
            const sd = new Date(sMs), cd = new Date(cMs);
            const sameDay = sd.getFullYear() === cd.getFullYear() && sd.getMonth() === cd.getMonth() && sd.getDate() === cd.getDate();
            const endText = sameDay
                ? `${pad2(cd.getHours())}:${pad2(cd.getMinutes())}:${pad2(cd.getSeconds())}`
                : `${pad2(cd.getMonth() + 1)}-${pad2(cd.getDate())} ${pad2(cd.getHours())}:${pad2(cd.getMinutes())}:${pad2(cd.getSeconds())}`;
            timeText = `${formatFullTime(node.sentAt)} → ${endText}`;
            durationMs = cMs - sMs;
        } else {
            timeText = formatFullTime(isUser ? (node.sentAt || node.timestamp) : (node.timestamp || node.sentAt || node.completedAt));
        }
        if (timeText) {
            const el = document.createElement('span');
            el.className = 'detail-time';
            el.textContent = timeText;
            el.title = timeText;
            meta.appendChild(el);
        }
        if (durationMs > 0) {
            const d = document.createElement('span');
            d.className = 'detail-duration-pill';
            d.textContent = `耗时 ${formatDurationZh(durationMs)}`;
            meta.appendChild(d);
        }
        if (!isUser) {
            const mSlug = node.modelSlug || (conv && conv.modelSlug) || '';
            if (mSlug) {
                const m = document.createElement('span');
                m.className = 'detail-model-pill';
                m.textContent = mSlug;
                m.title = mSlug;
                meta.appendChild(m);
            }
        }
    }

    function roleLabel(node, conv = currentConv()) {
        if (node.kind === 'commentary' || node.isCommentary) return '过渡';
        if (node.role === 'user' || node.kind === 'user_message') return 'User';
        if (conv?.platform === 'gemini') return 'Gemini';
        if (conv?.platform === 'chatgpt') return 'GPT';
        const author = node.authorName && String(node.authorName).trim();
        return author && author !== 'assistant' ? author : 'AI';
    }

    function rolePillClass(node) {
        const lbl = roleLabel(node);
        return lbl === '过渡' ? 'role-commentary' : (lbl === 'User' ? 'role-user' : 'role-ai');
    }

    function nodeRawText(node) {
        const blocks = Array.isArray(node.blocks) ? node.blocks : [];
        const fromBlocks = blocks
            .filter((b) => b.type === 'text' || b.type === 'commentary')
            .map((b) => (b.rawText !== undefined ? b.rawText : b.text))
            .filter((s) => typeof s === 'string' && s.trim())
            .join('\n\n');
        return fromBlocks || node.rawText || '';
    }

    function getCleanedText(conv, node) {
        const meta = node.metadataRef || (node.rawRef && node.rawRef.metadata) || null;
        return Normalizer().normalizeMarkdown(nodeRawText(node), {
            metadata: meta,
            citationMode: 'links',
            fallbackMarkdown: node.fallbackMarkdown || ''
        });
    }

    const USER_ICON_SVG = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="8" r="3.5"/><path d="M4.5 20a7.5 7.5 0 0 1 15 0"/></svg>';
    const AI_ICON_SVG = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l1.9 5.4L19.5 10l-5.6 1.9L12 17.5l-1.9-5.6L4.5 10l5.6-1.6z"/><path d="M19 16l.8 2.2L22 19l-2.2.8L19 22l-.8-2.2L16 19l2.2-.8z"/></svg>';
    const TRANS_ICON_SVG = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a8 8 0 0 1-8 8H5l-2 2V12a8 8 0 0 1 8-8h2a8 8 0 0 1 8 8z"/><path d="M8 10h8M8 14h5"/></svg>';

    function roleIconSvg(node) {
        const lbl = roleLabel(node);
        return lbl === '过渡' ? TRANS_ICON_SVG : (lbl === 'User' ? USER_ICON_SVG : AI_ICON_SVG);
    }

    function summaryOf(conv, node) {
        const clean = getCleanedText(conv, node);
        const codeBlocks = [];
        clean.replace(/```[^\n]*\n([\s\S]*?)```/g, (_m, code) => { codeBlocks.push(code); return ' '; });
        let summary;
        if (codeBlocks.length && node.contentType === 'code') {
            const firstLine = codeBlocks.map((c) => c.split('\n').map((l) => l.trim()).find(Boolean)).find(Boolean) || '';
            summary = `代码 · ${firstLine}`;
        } else {
            summary = clean.replace(/```[\s\S]*?```/g, ' [代码] ').replace(/[#>*_`|~\-]+/g, ' ').replace(/\s+/g, ' ').trim();
            if (codeBlocks.length) {
                const firstLine = codeBlocks[0].split('\n').map((l) => l.trim()).find(Boolean) || '';
                summary = `${summary.replace(/\s*\[代码\]/g, '').trim()} [代码: ${firstLine}]`;
            }
        }
        return summary.replace(/(\[代码\]\s*){2,}/g, '[代码] ').replace(/\s+/g, ' ').trim();
    }

    // ----- Selection & checkboxes -----

    function builderOptions(conv) {
        const ui = getConvUi(conv);
        return Object.assign({}, state.settings, {
            scope: ui.scope,
            manualOverrides: ui.manualOverrides,
            defaultChecked: ui.defaultChecked !== false,
            branchSelection: ui.branchSelection
        });
    }

    function isNodeCheckedForConv(conv, node) {
        if (!conv || !node) return false;
        const ui = getConvUi(conv);
        return Builder().isNodeChecked(node, Object.assign({}, state.settings, { manualOverrides: ui.manualOverrides, defaultChecked: ui.defaultChecked !== false }));
    }

    function isChecked(node) {
        return isNodeCheckedForConv(currentConv(), node);
    }

    function setNodeChecked(conv, node, checked) {
        if (!conv || !node) return false;
        getConvUi(conv).manualOverrides[node.id] = Boolean(checked);
        return false;
    }

    function syncDetailCheckDom() {
        const pane = $('reading-pane');
        const cb = pane && pane.querySelector('.detail-check');
        if (cb && currentConv()) {
            const node = state.selectedNodeId ? currentConv().nodesById.get(state.selectedNodeId) : null;
            if (node) cb.checked = isChecked(node);
        }
    }

    function handleNodeCheckboxChange(conv, node, checked) {
        if (!conv || !node) return;
        lastCheckAnchorId = node.id;
        setNodeChecked(conv, node, checked);
        updateCheckedSummary();
        syncDetailCheckDom();
        persistSelectionSnapshot(conv);
    }

    function getBaseLeftItems(conv) {
        const ui = getConvUi(conv);
        return Builder().getCandidateMessageNodes(conv, { scope: ui.scope, branchSelection: ui.branchSelection });
    }

    function getFilteredLeftItems(conv) {
        const base = getBaseLeftItems(conv);
        const filter = getConvUi(conv).markFilter || 'all';
        let marked = base;
        if (filter === 'starred') marked = base.filter((n) => getMsgMarkFlags(conv, n.id).starred);
        else if (filter === 'completed') marked = base.filter((n) => getMsgMarkFlags(conv, n.id).completed);
        else if (filter === 'undeleted') marked = base.filter((n) => !getMsgMarkFlags(conv, n.id).deleted);
        else if (filter === 'highlighted') {
            const hlIds = new Set((Array.isArray(conv.highlights) ? conv.highlights : []).map((h) => h && h.nodeId).filter(Boolean));
            marked = base.filter((n) => hlIds.has(n.id));
        }
        const q = state.searchQuery.trim().toLowerCase();
        if (!q) return { base, filtered: marked };
        const filtered = marked.filter((n) => summaryOf(conv, n).toLowerCase().includes(q) || roleLabel(n, conv).toLowerCase().includes(q) || String(n.modelSlug || conv.modelSlug || '').toLowerCase().includes(q));
        return { base, filtered };
    }

    function scrollLeftRowToCenter(row) {
        const listEl = $('msg-list');
        if (!listEl || !row) return;
        const listRect = listEl.getBoundingClientRect();
        const rowRect = row.getBoundingClientRect();
        if (listEl.clientHeight > 0 && rowRect.height > 0) {
            const targetTop = listEl.scrollTop + (rowRect.top - listRect.top) - (listEl.clientHeight / 2) + (rowRect.height / 2);
            listEl.scrollTop = Math.max(0, Math.round(targetTop));
            return;
        }
        if (typeof row.scrollIntoView === 'function') {
            try { row.scrollIntoView({ block: 'center' }); } catch (_) { row.scrollIntoView(); }
        }
    }

    function scrollSelectedLeftRowToCenter() {
        if (!state.selectedNodeId) return;
        const listEl = $('msg-list');
        if (!listEl) return;
        const row = listEl.querySelector(`.msg-selectable[data-node-id="${cssEscape(state.selectedNodeId)}"]`);
        if (row) scrollLeftRowToCenter(row);
    }

    function prefersReducedMotion() {
        try { return Boolean(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches); } catch (_) { return false; }
    }

    const bodyEntranceAnimMap = new WeakMap();
    function animateDetailBodyEntrance(pane) {
        if (!pane || prefersReducedMotion()) return;
        const body = pane.querySelector('.detail-card .detail-body');
        if (!body || typeof body.animate !== 'function') return;
        const prev = bodyEntranceAnimMap.get(pane);
        if (prev) { try { prev.cancel(); } catch (_) {} }
        bodyEntranceAnimMap.set(pane, body.animate([
            { opacity: 0, transform: 'translateY(4px)' },
            { opacity: 1, transform: 'translateY(0)' }
        ], { duration: 130, easing: 'cubic-bezier(.22, 1, .36, 1)' }));
    }

    function selectNode(nodeId, opts = {}) {
        const changed = state.selectedNodeId !== nodeId;
        state.selectedNodeId = nodeId;
        if (changed) hideToast();
        highlightLeftSelection();
        if (state.viewMode === 'detail') {
            renderReadingPane();
            if (changed) {
                const pane = $('reading-pane');
                if (pane) pane.scrollTop = 0;
                animateDetailBodyEntrance(pane);
            }
        } else {
            updateStreamSelection(opts.scrollRight !== false);
        }
        if (opts.scrollLeft !== false) scrollSelectedLeftRowToCenter();
    }

    function cssEscape(s) {
        if (window.CSS && typeof window.CSS.escape === 'function') return window.CSS.escape(String(s));
        return String(s).replace(/["\\]/g, '\\$&');
    }

    function highlightLeftSelection() {
        const listEl = $('msg-list');
        if (!listEl) return;
        listEl.querySelectorAll('.msg-selectable').forEach((el) => {
            el.classList.toggle('selected', el.dataset.nodeId === state.selectedNodeId);
        });
    }

    function applyBranchIndex(conv, node, info, nextIdx) {
        if (!info || nextIdx === info.index) return;
        const ui = getConvUi(conv);
        const target = info.siblings[nextIdx];
        if (!target) return;
        let offset = 0;
        let cur = node;
        while (cur && cur.id !== info.anchorId && offset < 12) {
            cur = cur.parentId ? conv.nodesById.get(cur.parentId) : null;
            if (cur) offset++;
        }
        ui.branchSelection[info.parentKey] = target.id;
        const newPath = Adapters().getActivePathIds(conv, ui.branchSelection);
        const idxNew = newPath.indexOf(target.id);
        if (idxNew >= 0) {
            const nonProcFrom = (startIdx) => newPath.slice(Math.max(0, startIdx)).map((id) => conv.nodesById.get(id)).find((n) => n && !n.isHidden && !Adapters().PROCESS_KINDS.has(n.kind));
            const chosen = nonProcFrom(idxNew + (offset || 0)) || nonProcFrom(idxNew) || target;
            state.selectedNodeId = chosen.id;
        } else {
            state.selectedNodeId = target.id;
        }
        renderAll({ keepListScroll: true });
    }

    function switchBranchRelative(conv, node, delta, wrapAround = true) {
        const ui = getConvUi(conv);
        const info = Adapters().getBranchInfo(conv, node, ui.branchSelection);
        if (!info || info.siblings.length < 2) return;
        const nextIdx = wrapAround
            ? (info.index + delta + info.siblings.length) % info.siblings.length
            : Math.min(info.siblings.length - 1, Math.max(0, info.index + delta));
        applyBranchIndex(conv, node, info, nextIdx);
    }

    // ----- DOM builders for controls -----

    function makeCheckbox(checked, onChange, labelText, onShiftClick = null) {
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.checked = checked;
        cb.addEventListener('click', (e) => {
            e.stopPropagation();
            if (e.shiftKey && typeof onShiftClick === 'function') {
                e.preventDefault();
                onShiftClick();
            }
        });
        cb.addEventListener('change', (e) => {
            e.stopPropagation();
            onChange(cb.checked);
        });
        void labelText;
        return cb;
    }

    let lastCheckAnchorId = null;

    function makeRowCheckboxWrap(conv, node) {
        const wrap = document.createElement('span');
        wrap.className = 'row-check-hit';
        const cb = makeCheckbox(isChecked(node), (v) => handleNodeCheckboxChange(conv, node, v), '', () => applyShiftRangeToNode(conv, node.id));
        cb.className = 'row-check';
        wrap.appendChild(cb);
        return wrap;
    }

    function applyShiftRangeToNode(conv, nodeId) {
        const listEl = $('msg-list');
        if (!listEl || !conv) return;
        const rows = Array.from(listEl.querySelectorAll('.msg-selectable'));
        const ids = rows.map((r) => r.dataset.nodeId);
        const ci = ids.indexOf(nodeId);
        if (ci < 0) return;
        const curNode = conv.nodesById.get(nodeId);
        const targetChecked = !isNodeCheckedForConv(conv, curNode);
        const ai = lastCheckAnchorId ? ids.indexOf(lastCheckAnchorId) : -1;
        if (ai < 0) {
            setNodeChecked(conv, curNode, targetChecked);
            rows[ci].querySelectorAll('input.row-check').forEach((cb) => { cb.checked = targetChecked; });
            lastCheckAnchorId = nodeId;
        } else {
            const lo = Math.min(ai, ci), hi = Math.max(ai, ci);
            for (let i = lo; i <= hi; i++) {
                const n = conv.nodesById.get(ids[i]);
                if (!n) continue;
                setNodeChecked(conv, n, targetChecked);
                rows[i].querySelectorAll('input.row-check').forEach((cb) => { cb.checked = targetChecked; });
            }
        }
        const syncAllRowDomChecked = () => {
            for (const r of listEl.querySelectorAll('.msg-selectable')) {
                const n = conv.nodesById.get(r.dataset.nodeId);
                if (!n) continue;
                const v = isNodeCheckedForConv(conv, n);
                r.querySelectorAll('input.row-check').forEach((cb) => { cb.checked = v; });
            }
        };
        syncAllRowDomChecked();
        setTimeout(syncAllRowDomChecked, 0);
        updateCheckedSummary();
        syncDetailCheckDom();
        persistSelectionSnapshot(conv);
    }

    const BRANCH_PREV_SVG = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m15 18-6-6 6-6"/></svg>';
    const BRANCH_NEXT_SVG = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 18 6-6-6-6"/></svg>';

    function wheelPerfNow() {
        try { if (typeof performance !== 'undefined' && typeof performance.now === 'function') return performance.now(); } catch (_) {}
        return Date.now();
    }

    function stepWheelBoundary(st, dir, curIdx, count, nowMs) {
        const now = Number.isFinite(nowMs) ? nowMs : wheelPerfNow();
        dir = dir < 0 ? -1 : 1;
        count = Math.max(0, Number(count) || 0);
        if (!st || count <= 0) return { index: curIdx, changed: false };
        st.lockDir = st.lockDir || 0;
        st.lockUntil = st.lockUntil || 0;
        if (count === 1) return { index: 0, changed: false, atBoundary: true };
        if (st.lockDir && dir !== st.lockDir) {
            st.lockDir = 0;
            st.lockUntil = 0;
        }
        const rawNext = curIdx + dir;
        if (rawNext >= 0 && rawNext < count) {
            const entered = rawNext === 0 || rawNext === count - 1;
            if (entered) {
                st.lockDir = dir;
                st.lockUntil = now + 420;
            } else if (st.lockDir && st.lockUntil <= now) {
                st.lockDir = 0;
                st.lockUntil = 0;
            }
            return { index: rawNext, changed: true, enteredBoundary: entered, lockMs: entered ? 420 : 0 };
        }
        const hint = dir > 0
            ? ('已到底部 (#' + (curIdx + 1) + ') · 再向下滚回到 #1')
            : ('已到顶部 (#' + (curIdx + 1) + ') · 再向上滚回到 #' + count);
        if (st.lockDir === dir && now < st.lockUntil) {
            return { index: curIdx, changed: false, absorbed: true, hint, remainingMs: Math.max(0, st.lockUntil - now) };
        }
        const target = dir > 0 ? 0 : count - 1;
        st.lockDir = 0;
        st.lockUntil = 0;
        return { index: target, changed: true, wrapped: true };
    }

    const branchWheelBoundaryState = { lockDir: 0, lockUntil: 0 };

    function wireWheelCycle(containerEl, opts = {}) {
        if (!containerEl || typeof containerEl.addEventListener !== 'function') return null;
        containerEl.__wheelCycleKeys = containerEl.__wheelCycleKeys || {};
        const flagKey = opts.key || 'default';
        if (containerEl.__wheelCycleKeys[flagKey]) return containerEl;
        containerEl.__wheelCycleKeys[flagKey] = true;
        containerEl.dataset.wheelCycle = '1';

        const throttleMs = Number.isFinite(opts.throttleMs) ? opts.throttleMs : 65;
        const wrap = Boolean(opts.wrap);
        let accum = 0;
        let lastSwitchAt = 0;
        let lastEventAt = 0;
        const boundaryState = opts.boundaryState || { lockDir: 0, lockUntil: 0 };

        containerEl.addEventListener('wheel', (e) => {
            if (opts.handleCtrlZoom && (e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                e.stopPropagation();
                opts.handleCtrlZoom(e);
                return;
            }
            if (typeof opts.shouldHandle === 'function' && !opts.shouldHandle(e)) return;
            e.preventDefault();
            e.stopPropagation();

            const now = Date.now();
            if (now - lastEventAt > 250) accum = 0;
            lastEventAt = now;
            const dy = Number(e.deltaY) || 0;
            const dx = Number(e.deltaX) || 0;
            const delta = Math.abs(dx) > Math.abs(dy) ? dx : dy;
            accum += delta;
            if (now - lastSwitchAt < throttleMs) return;
            if (!accum) return;
            const dir = accum < 0 ? -1 : 1;
            accum = 0;
            lastSwitchAt = now;

            if (typeof opts.onStep === 'function') {
                const count = typeof opts.getCount === 'function' ? Math.max(0, opts.getCount()) : 0;
                const curIdx = typeof opts.getIndex === 'function' ? opts.getIndex() : 0;
                if (opts.freeStep) { opts.onStep(dir, curIdx + dir, curIdx, count); return; }
                if (count <= 0) return;
                if (opts.boundaryLoop) {
                    const res = stepWheelBoundary(boundaryState, dir, curIdx, count);
                    if (res.changed) opts.onStep(dir, res.index, curIdx, count);
                    else if (res.hint && typeof opts.onBoundaryHint === 'function') opts.onBoundaryHint(res.hint);
                    else if (res.hint) showToast(res.hint);
                    return;
                }
                let nextIdx = curIdx + dir;
                nextIdx = wrap ? ((nextIdx % count) + count) % count : Math.max(0, Math.min(count - 1, nextIdx));
                if (nextIdx !== curIdx || wrap) opts.onStep(dir, nextIdx, curIdx, count);
                return;
            }

            const buttons = opts.buttons
                ? (typeof opts.buttons === 'function' ? opts.buttons() : opts.buttons).slice()
                : Array.from(containerEl.querySelectorAll(opts.selector || '.seg-btn'));
            if (!buttons.length) return;
            let curIdx = buttons.findIndex((b) => b.classList && b.classList.contains('active'));
            if (curIdx < 0) curIdx = 0;
            const nextIdx = wrap
                ? ((curIdx + dir) % buttons.length + buttons.length) % buttons.length
                : Math.max(0, Math.min(buttons.length - 1, curIdx + dir));
            if (nextIdx !== curIdx) buttons[nextIdx].click();
        }, { passive: false });
        return containerEl;
    }

    let branchPopoverEl = null;
    let branchPopoverTrigger = null;
    let branchPopoverConvId = null;
    let branchPopoverDocBound = false;

    function closeBranchPopover() {
        if (branchPopoverEl) branchPopoverEl.remove();
        branchPopoverEl = null;
        branchPopoverTrigger = null;
        branchPopoverConvId = null;
    }

    function bindBranchPopoverGlobalEvents() {
        if (branchPopoverDocBound || typeof document === 'undefined') return;
        branchPopoverDocBound = true;
        document.addEventListener('pointerdown', (e) => {
            if (!branchPopoverEl) return;
            if (branchPopoverEl.contains(e.target)) return;
            if (branchPopoverTrigger && branchPopoverTrigger.contains && branchPopoverTrigger.contains(e.target)) return;
            closeBranchPopover();
        }, true);
        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && branchPopoverEl) {
                e.stopPropagation();
                closeBranchPopover();
            }
        }, true);
    }

    function branchPreviewNode(conv, sib) {
        const isVisibleMsg = (n) => n && !n.isHidden && !Adapters().PROCESS_KINDS.has(n.kind);
        if (isVisibleMsg(sib)) return sib;
        const queue = [sib];
        const seen = new Set([sib.id]);
        for (let qi = 0; qi < queue.length && qi < 80; qi++) {
            const cur = queue[qi];
            const kids = (cur.childIds || []).map((id) => conv.nodesById.get(id)).filter(Boolean);
            for (const kid of kids) {
                if (seen.has(kid.id)) continue;
                seen.add(kid.id);
                if (isVisibleMsg(kid)) {
                    const txt = summaryOf(conv, kid);
                    if (txt) return kid;
                }
                queue.push(kid);
            }
        }
        return sib;
    }

    function openBranchPopover(conv, info, triggerEl) {
        closeBranchPopover();
        bindBranchPopoverGlobalEvents();
        const pop = document.createElement('div');
        pop.className = 'branch-popover';
        pop.setAttribute('role', 'listbox');
        pop.setAttribute('aria-label', '全部分支目录');
        pop.style.cssText = 'position:fixed;width:320px;max-height:320px;overflow-y:auto;overflow-x:hidden;z-index:1500;';
        pop.addEventListener('wheel', (e) => { e.stopPropagation(); }, { passive: true });
        ['pointerdown', 'mousedown'].forEach((evName) => pop.addEventListener(evName, (e) => e.stopPropagation()));

        let activeItem = null;
        info.siblings.forEach((sib, i) => {
            const item = document.createElement('div');
            item.className = 'branch-popover-item' + (i === info.index ? ' active is-active' : '');
            item.dataset.branchId = sib.id;
            item.setAttribute('role', 'option');
            item.setAttribute('aria-selected', String(i === info.index));
            const head = document.createElement('div');
            head.className = 'branch-pop-item-head';
            const badge = document.createElement('span');
            badge.className = 'branch-pop-item-badge';
            badge.textContent = `分支 ${i + 1}`;
            head.appendChild(badge);
            const summaryNode = branchPreviewNode(conv, sib);
            const metaStr = [
                (sib.timestamp || summaryNode.timestamp) ? formatFullTime(sib.timestamp || summaryNode.timestamp).slice(5, 16) : '',
                sib.modelSlug || summaryNode.modelSlug || conv.modelSlug || ''
            ].filter(Boolean).join(' · ');
            if (metaStr) {
                const metaEl = document.createElement('span');
                metaEl.className = 'branch-pop-item-meta';
                metaEl.textContent = metaStr;
                head.appendChild(metaEl);
            }
            const sumEl = document.createElement('div');
            sumEl.className = 'branch-pop-item-summary';
            const rawSum = summaryOf(conv, summaryNode) || summaryNode.rawText || '';
            const cleanSum = String(rawSum).replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').replace(/[`*_#~]/g, '').replace(/\s+/g, ' ').trim();
            sumEl.textContent = cleanSum ? Array.from(cleanSum).slice(0, 70).join('') : '（无文本摘要）';
            item.appendChild(head);
            item.appendChild(sumEl);
            item.addEventListener('click', (e) => {
                e.preventDefault();
                e.stopPropagation();
                const parentKey = info.parentKey === Adapters().VIRTUAL_ROOT ? null : info.parentKey;
                closeBranchPopover();
                switchBranch(parentKey, sib.id);
            });
            pop.appendChild(item);
            if (i === info.index) activeItem = item;
        });

        document.body.appendChild(pop);
        branchPopoverEl = pop;
        branchPopoverTrigger = triggerEl;
        branchPopoverConvId = conv.id || conv.conversationId || null;
        pop.dataset.convKey = String(branchPopoverConvId || '');
        const rect = triggerEl.getBoundingClientRect();
        const vw = window.innerWidth || 1280;
        const vh = window.innerHeight || 800;
        const measuredH = Math.min(320, pop.getBoundingClientRect().height || 320);
        const left = Math.max(8, Math.min(rect.left, vw - 328));
        const belowTop = rect.bottom + 6;
        const top = (belowTop + measuredH <= vh - 8)
            ? belowTop
            : Math.max(8, rect.top - measuredH - 6);
        pop.style.left = Math.round(left) + 'px';
        pop.style.top = Math.round(top) + 'px';
        pop.dataset.placement = (belowTop + measuredH <= vh - 8) ? 'bottom' : 'top';
        if (activeItem && typeof activeItem.scrollIntoView === 'function') {
            try { activeItem.scrollIntoView({ block: 'nearest' }); } catch (_) {}
        }
    }

    function makeBranchSwitcher(conv, node, variant = 'row') {
        const ui = getConvUi(conv);
        const info = Adapters().getBranchInfo(conv, node, ui.branchSelection);
        if (!info || info.siblings.length < 2) return null;
        const isDetail = variant === 'detail';
        const wrap = document.createElement('span');
        wrap.className = 'row-branch' + (isDetail ? ' is-detail-branch' : '');
        ['pointerdown', 'mousedown', 'click'].forEach((evName) => wrap.addEventListener(evName, (e) => e.stopPropagation()));

        const prev = document.createElement('button');
        prev.type = 'button';
        prev.innerHTML = BRANCH_PREV_SVG;
        prev.title = '上一个分支';
        prev.setAttribute('aria-label', '上一个分支');
        prev.addEventListener('click', (e) => { e.stopPropagation(); switchBranchRelative(conv, node, -1); });

        const label = document.createElement('span');
        label.className = 'branch-index-trigger';
        label.setAttribute('role', 'button');
        label.setAttribute('tabindex', '0');
        label.title = '点击查看全部分支目录（悬停滚轮也可切换）';
        label.textContent = `${info.index + 1} / ${info.siblings.length} ▾`;
        label.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            if (branchPopoverEl && branchPopoverTrigger === label) closeBranchPopover();
            else openBranchPopover(conv, info, label);
        });
        label.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar') {
                e.preventDefault();
                e.stopPropagation();
                if (branchPopoverEl && branchPopoverTrigger === label) closeBranchPopover();
                else openBranchPopover(conv, info, label);
            }
        });

        const next = document.createElement('button');
        next.type = 'button';
        next.innerHTML = BRANCH_NEXT_SVG;
        next.title = '下一个分支';
        next.setAttribute('aria-label', '下一个分支');
        next.addEventListener('click', (e) => { e.stopPropagation(); switchBranchRelative(conv, node, 1); });

        wireWheelCycle(wrap, {
            key: 'branch',
            getCount: () => {
                const fresh = Adapters().getBranchInfo(conv, node, getConvUi(conv).branchSelection);
                return (fresh && fresh.siblings.length) || info.siblings.length;
            },
            getIndex: () => {
                const trig = wrap.querySelector('.branch-index-trigger');
                const m = trig && /(\d+)\s*\/\s*(\d+)/.exec(trig.textContent || '');
                if (m) return Number(m[1]) - 1;
                const fresh = Adapters().getBranchInfo(conv, node, getConvUi(conv).branchSelection);
                return fresh ? fresh.index : info.index;
            },
            boundaryLoop: true,
            boundaryState: branchWheelBoundaryState,
            onStep: (dir, nextIdx) => {
                const liveNode = conv.nodesById.get(state.selectedNodeId) || node;
                const fresh = Adapters().getBranchInfo(conv, liveNode, getConvUi(conv).branchSelection);
                if (fresh) applyBranchIndex(conv, liveNode, fresh, nextIdx);
                const selRow = document.querySelector('#msg-list .msg-selectable.selected');
                if (selRow) scrollLeftRowToCenter(selRow);
            }
        });

        wrap.appendChild(prev);
        wrap.appendChild(label);
        wrap.appendChild(next);
        return wrap;
    }

    // ----- Left list rendering -----

    function renderLeftList(opts = {}) {
        const listEl = $('msg-list');
        const prevScroll = listEl.scrollTop;
        listEl.textContent = '';
        const conv = currentConv();
        if (!conv) {
            if ($('filter-active-row')) $('filter-active-row').hidden = true;
            const hint = document.createElement('div');
            hint.className = 'empty-list-hint';
            hint.textContent = '尚未加载归档。\n点击右上角「打开 .json」或拖入文件。';
            listEl.appendChild(hint);
            return;
        }

        const { filtered } = getFilteredLeftItems(conv);
        const seqMap = new Map(getBaseLeftItems(conv).map((n, i) => [n.id, i + 1]));

        if (!filtered.length) {
            const hint = document.createElement('div');
            hint.className = 'empty-list-hint';
            const ui = getConvUi(conv);
            hint.textContent = state.searchQuery ? '没有匹配搜索条件的消息'
                : (ui.markFilter && ui.markFilter !== 'all') ? '没有符合当前标记筛选的消息'
                : '当前分支暂无可读消息';
            listEl.appendChild(hint);
        }

        for (const node of filtered) {
            const seq = seqMap.get(node.id) || 1;
            if (state.density === 'comfortable') {
                listEl.appendChild(buildComfortableRow(conv, node, seq));
            } else {
                listEl.appendChild(buildCompactRow(conv, node, seq));
            }
        }

        if (!opts.keepListScroll) listEl.scrollTop = 0;
        else listEl.scrollTop = prevScroll;
        highlightLeftSelection();
        updateCheckedSummary();
        const filterRow = $('filter-active-row');
        if (filterRow) {
            const mf = getConvUi(conv).markFilter || 'all';
            const active = Boolean(state.searchQuery.trim()) || mf !== 'all';
            filterRow.hidden = !active;
            if (active) {
                const txt = $('filter-active-text');
                if (txt) txt.textContent = `筛选出 ${filtered.length} / ${getBaseLeftItems(conv).length} 条`;
            }
        }
    }

    function buildCompactRow(conv, node, seq) {
        const marks = getMsgMarkFlags(conv, node.id);
        const row = document.createElement('div');
        row.className = 'msg-row-compact msg-selectable' + (node.id === state.selectedNodeId ? ' selected' : '') + (marks.deleted ? ' is-deleted' : '');
        row.dataset.nodeId = node.id;
        row.setAttribute('role', 'option');
        row.setAttribute('aria-selected', String(node.id === state.selectedNodeId));

        row.appendChild(makeRowCheckboxWrap(conv, node));

        const num = document.createElement('span');
        num.className = 'row-num';
        num.textContent = '#' + seq;
        row.appendChild(num);

        const pill = document.createElement('span');
        pill.className = 'role-pill ' + rolePillClass(node);
        pill.textContent = roleLabel(node, conv);
        row.appendChild(pill);

        const summary = document.createElement('span');
        summary.className = 'row-summary';
        summary.textContent = summaryOf(conv, node) || '（媒体 / 附件消息）';
        const fullT = formatFullTime(node.timestamp);
        summary.title = fullT ? `${summary.textContent}（${fullT}）` : summary.textContent;
        row.appendChild(summary);

        const shortT = formatShortTime(node.timestamp);
        const hlDots = buildRowHighlightDots(conv, node.id);
        if (hlDots) row.appendChild(hlDots);

        const stepCount = getNodeDrawerIds(conv, node).length;
        if (stepCount > 0) {
            const st = document.createElement('span');
            st.className = 'row-steps';
            st.textContent = `${stepCount} 步`;
            st.title = `关联 ${stepCount} 条思考 / 工具步骤`;
            row.appendChild(st);
        }

        const badges = buildMarkBadges(conv, node.id);
        if (badges) row.appendChild(badges);

        const bs = makeBranchSwitcher(conv, node, 'row');
        if (bs) row.appendChild(bs);

        if (shortT) {
            const rt = document.createElement('span');
            rt.className = 'row-time' + (node.scheduledTask?.isAutoRun ? ' is-scheduled' : '');
            if (node.scheduledTask?.isAutoRun) {
                rt.innerHTML = CLOCK_SVG;
                rt.appendChild(document.createTextNode(shortT));
            } else rt.textContent = shortT;
            rt.title = fullT;
            row.appendChild(rt);
        }

        row.addEventListener('click', (e) => {
            if (e.shiftKey) { e.preventDefault(); applyShiftRangeToNode(conv, node.id); return; }
            selectNode(node.id, { scrollLeft: false });
        });
        return row;
    }

    function buildComfortableRow(conv, node, seq) {
        const marks = getMsgMarkFlags(conv, node.id);
        const card = document.createElement('div');
        card.className = 'msg-card-comfortable msg-selectable' + (node.id === state.selectedNodeId ? ' selected' : '') + (marks.deleted ? ' is-deleted' : '');
        card.dataset.nodeId = node.id;
        card.setAttribute('role', 'option');

        const head = document.createElement('div');
        head.className = 'comf-head';
        head.appendChild(makeRowCheckboxWrap(conv, node));

        const pill = document.createElement('span');
        pill.className = 'role-pill ' + rolePillClass(node);
        pill.textContent = roleLabel(node);
        head.appendChild(pill);

        const iconSpan = document.createElement('span');
        iconSpan.className = 'comf-role-icon ' + rolePillClass(node);
        iconSpan.style.background = 'transparent';
        iconSpan.innerHTML = roleIconSvg(node);
        head.appendChild(iconSpan);

        const time = document.createElement('span');
        time.className = 'comf-time';
        time.textContent = `${'#' + seq}${formatShortTime(node.timestamp) ? ' · ' + formatShortTime(node.timestamp) : ''}`;
        head.appendChild(time);

        const spacer = document.createElement('span');
        spacer.className = 'comf-spacer';
        head.appendChild(spacer);

        const steps = getNodeDrawerIds(conv, node).length;
        if (steps > 0) {
            const stepBadge = document.createElement('span');
            stepBadge.className = 'row-steps';
            stepBadge.textContent = `${steps} 步`;
            head.appendChild(stepBadge);
        }

        const comfHlDots = buildRowHighlightDots(conv, node.id);
        if (comfHlDots) head.insertBefore(comfHlDots, spacer.nextSibling);
        head.appendChild(buildMarkButtons(conv, node, false));

        const bs = makeBranchSwitcher(conv, node, 'row');
        if (bs) head.appendChild(bs);
        card.appendChild(head);

        const excerpt = document.createElement('p');
        excerpt.className = 'comf-excerpt';
        excerpt.textContent = summaryOf(conv, node) || '（媒体 / 附件消息）';
        card.appendChild(excerpt);

        card.addEventListener('click', (e) => {
            if (e.shiftKey) { e.preventDefault(); applyShiftRangeToNode(conv, node.id); return; }
            selectNode(node.id, { scrollLeft: false });
        });
        return card;
    }

    function updateCheckedSummary() {
        const conv = currentConv();
        const el = $('checked-summary');
        if (!conv) {
            if (el) el.textContent = '已选 0 / 0 条';
            return;
        }
        const base = getBaseLeftItems(conv);
        const checked = base.filter((n) => isChecked(n)).length;
        if (el) el.textContent = `已选 ${checked} / ${base.length} 条`;
    }

    function renderConvSelectorOptions() {
        const sel = $('conv-selector');
        sel.textContent = '';
        state.conversations.forEach((c, idx) => {
            const opt = document.createElement('option');
            opt.value = String(idx);
            const cm = ensureConvMarks(c).conversation;
            const prefix = `${cm.starred ? '★ ' : ''}${cm.completed ? '✓ ' : ''}${cm.deleted ? '[已删] ' : ''}`;
            opt.textContent = `${prefix}${c.title} (${c.platform === 'gemini' ? 'Gemini' : 'ChatGPT'})`;
            sel.appendChild(opt);
        });
        sel.hidden = state.conversations.length <= 1;
        sel.value = String(state.activeConvIndex);
    }

    function applyInfoCollapsed(collapsed, persist) {
        state.infoCollapsed = Boolean(collapsed);
        const card = $('info-card');
        const body = $('info-card-body');
        const btn = $('btn-toggle-info');
        card.classList.toggle('collapsed', state.infoCollapsed);
        body.hidden = state.infoCollapsed;
        btn.setAttribute('aria-expanded', String(!state.infoCollapsed));
        btn.title = state.infoCollapsed ? '展开信息卡' : '收起信息卡';
        btn.innerHTML = state.infoCollapsed ? CHEVRON_DOWN_SVG : CHEVRON_UP_SVG;
        if (persist) lsSet(LS_KEYS.infoCollapsed, state.infoCollapsed ? '1' : '0');
    }

    function renderLeftHeader(conv) {
        const titleInput = $('conv-title-input');
        const titleText = $('conv-title-text');
        const val = conv ? conv.title : '打开 JSON 开始阅读';
        if (!state.titleEditing) {
            titleInput.value = val;
            titleInput.hidden = true;
            if (titleText) { titleText.hidden = false; titleText.textContent = val || '未命名会话'; }
        }
        $('conv-model').textContent = (conv && conv.modelSlug) || '未知模型';
        const icon = $('conv-platform-icon');
        icon.src = conv && conv.platform === 'gemini' ? 'icons/Gemini.svg' : 'icons/ChatGPT.svg';
        icon.parentElement.style.background = conv && conv.platform === 'gemini' ? 'transparent' : '#efece6';
        icon.alt = conv && conv.platform === 'gemini' ? 'Gemini' : 'ChatGPT';

        const cm = conv ? ensureConvMarks(conv).conversation : { starred: false, completed: false, deleted: false };
        document.querySelectorAll('[data-conv-mark]').forEach((b) => {
            const on = Boolean(cm[b.dataset.convMark]);
            b.classList.toggle('active', on);
            b.setAttribute('aria-pressed', String(on));
        });
        applyInfoCollapsed(state.infoCollapsed, false);
        renderConvSelectorOptions();

        document.querySelectorAll('#branch-scope-toggle .seg-btn').forEach((b) => {
            b.classList.toggle('active', b.dataset.scope === (conv ? getConvUi(conv).scope : 'current'));
        });
        document.querySelectorAll('#density-toggle .seg-btn').forEach((b) => {
            b.classList.toggle('active', b.dataset.density === state.density);
        });
        const markFilter = conv ? (getConvUi(conv).markFilter || 'all') : 'all';
        document.querySelectorAll('#mark-filter-toggle .seg-btn').forEach((b) => {
            b.classList.toggle('active', b.dataset.markFilter === markFilter);
        });
        document.querySelectorAll('#view-mode-toggle .seg-btn').forEach((b) => {
            b.classList.toggle('active', b.dataset.viewMode === state.viewMode);
        });
        refreshMarkExportCounts();
    }

    // ----- Right reading pane -----

    function renderReadingPane() {
        const pane = $('reading-pane');
        pane.textContent = '';
        const conv = currentConv();
        if (!conv) {
            const hint = document.createElement('div');
            hint.className = 'empty-list-hint';
            hint.textContent = '打开任意 conversation-archive 或 ChatGPT 原生 JSON 开始阅读。\n左栏勾选消息，顶部「一键复制 Markdown」或「导出设置与预览」导出。';
            pane.appendChild(hint);
            return;
        }
        const ui = getConvUi(conv);
        const base = getBaseLeftItems(conv);
        if (!base.length) {
            const hint = document.createElement('div');
            hint.className = 'empty-list-hint';
            hint.textContent = '当前范围没有可读消息';
            pane.appendChild(hint);
            return;
        }
        if (!state.selectedNodeId || !conv.nodesById.has(state.selectedNodeId)) {
            state.selectedNodeId = base[0].id;
        }

        if (state.viewMode === 'stream') {
            renderStreamView(pane, conv);
        } else {
            if (streamPrioritizeObserver) { streamPrioritizeObserver.disconnect(); streamPrioritizeObserver = null; }
            pane.appendChild(buildDetailCard(conv, conv.nodesById.get(state.selectedNodeId) || base[0], base));
            requestPrioritizeForContainer(pane);
        }
    }

    const HL5_COLORS = ['yellow', 'green', 'blue', 'pink', 'purple'];
    const HL5_LABELS = { yellow: '黄色', green: '绿色', blue: '蓝色', pink: '粉色', purple: '紫色' };
    const HL_TRASH_SVG = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6M10 11v5M14 11v5"/></svg>';

    function convHighlights(conv) {
        if (!conv) return [];
        if (!Array.isArray(conv.highlights)) conv.highlights = [];
        return conv.highlights;
    }

    function highlightsForNode(conv, nodeId) {
        return convHighlights(conv).filter((h) => h && h.nodeId === nodeId && h.text);
    }

    function isHlSkippedElement(el) {
        if (!el || el.nodeType !== 1) return false;
        return Boolean(el.closest && el.closest('pre, code, .katex, script, style'));
    }

    function unwrapHighlightsInContainer(container) {
        if (!container || !container.querySelectorAll) return;
        const marks = Array.from(container.querySelectorAll('mark.ca-hl'));
        for (const m of marks) {
            if (!m.parentNode) continue;
            while (m.firstChild) m.parentNode.insertBefore(m.firstChild, m);
            m.parentNode.removeChild(m);
        }
        if (typeof container.normalize === 'function') container.normalize();
    }

    function collectHighlightTextNodes(container) {
        const doc = container.ownerDocument || document;
        const win = doc.defaultView || window;
        const showText = (win.NodeFilter && win.NodeFilter.SHOW_TEXT) || 4;
        const walker = doc.createTreeWalker(container, showText, null);
        const entries = [];
        let pos = 0, n;
        while ((n = walker.nextNode())) {
            if (!n.nodeValue) continue;
            const parent = n.parentElement;
            if (isHlSkippedElement(parent)) continue;
            entries.push({ node: n, text: n.nodeValue, start: pos, len: n.nodeValue.length });
            pos += n.nodeValue.length;
        }
        return entries;
    }

    function linearOffsetOfBoundary(entries, node, offset) {
        if (!node) return 0;
        if (node.nodeType === 3) {
            let acc = 0;
            for (const e of entries) {
                if (e.node === node) return acc + Math.max(0, Math.min(offset, e.text.length));
                acc += e.text.length;
            }
        }
        let child = null, totalAtEnd = false;
        if (node.nodeType === 1 || node.nodeType === 11) {
            if (offset < node.childNodes.length) child = node.childNodes[offset];
            else totalAtEnd = true;
        } else child = node;
        let acc = 0;
        for (const e of entries) {
            if (totalAtEnd) {
                const dp = node.compareDocumentPosition(e.node);
                if ((dp & 4) && !(dp & 16)) return acc;
            } else if (child) {
                const dp = child.compareDocumentPosition(e.node);
                if (child === e.node || (dp & 4) || (dp & 16)) return acc;
            }
            acc += e.text.length;
        }
        return acc;
    }

    function findHighlightSpanInText(fullText, h) {
        const needle = String((h && h.text) || '');
        if (!fullText || !needle) return null;
        const positions = [];
        let from = 0;
        while (from <= fullText.length - needle.length) {
            const idx = fullText.indexOf(needle, from);
            if (idx === -1) break;
            positions.push(idx);
            from = idx + Math.max(1, needle.length);
            if (positions.length > 2000) break;
        }
        if (positions.length) {
            const pref = String(h.prefix || '');
            const suff = String(h.suffix || '');
            if (positions.length === 1) {
                const p0 = positions[0];
                return [p0, p0 + needle.length];
            }
            let best = positions[Math.min(positions.length - 1, Math.max(0, Number(h.occurrence) || 0))];
            let bestScore = -1;
            for (let i = 0; i < positions.length; i++) {
                const pos = positions[i];
                let score = 0;
                for (let k = 1; k <= pref.length; k++) {
                    if (fullText.slice(pos - k, pos) === pref.slice(-k)) score++; else break;
                }
                for (let k = 1; k <= suff.length; k++) {
                    if (fullText.slice(pos + needle.length, pos + needle.length + k) === suff.slice(0, k)) score++; else break;
                }
                if (i === Math.min(positions.length - 1, Math.max(0, Number(h.occurrence) || 0))) score += 0.5;
                if (score > bestScore) { bestScore = score; best = pos; }
            }
            return [best, best + needle.length];
        }
        const hayChars = [], hayMap = [];
        let prevSpace = false;
        for (let i = 0; i < fullText.length; i++) {
            const ch = fullText[i];
            if (/\s/.test(ch)) {
                if (prevSpace) continue;
                hayChars.push(' '); hayMap.push(i); prevSpace = true;
            } else { hayChars.push(ch); hayMap.push(i); prevSpace = false; }
        }
        const hay = hayChars.join('');
        const normNeedle = needle.replace(/\s+/g, ' ').trim();
        const at = normNeedle ? hay.indexOf(normNeedle) : -1;
        if (at < 0 || at + normNeedle.length > hayMap.length) return null;
        return [hayMap[at], hayMap[at + normNeedle.length - 1] + 1];
    }

    function applyHighlightsToContainer(container, nodeHighlights) {
        if (!container) return 0;
        unwrapHighlightsInContainer(container);
        const list = (Array.isArray(nodeHighlights) ? nodeHighlights : []).filter((h) => h && h.text);
        if (!list.length) return 0;
        const entries = collectHighlightTextNodes(container);
        if (!entries.length) return 0;
        const fullText = entries.map((e) => e.text).join('');
        const resolved = [];
        for (const h of list) {
            const span = findHighlightSpanInText(fullText, h);
            if (span && span[1] > span[0]) resolved.push({ s: span[0], e: span[1], h });
        }
        resolved.sort((a, b) => a.s - b.s || a.e - b.e);
        const accepted = [];
        let lastEnd = -1;
        for (const r of resolved) {
            if (r.s < lastEnd) continue;
            accepted.push(r);
            lastEnd = r.e;
        }
        if (!accepted.length) return 0;
        const doc = container.ownerDocument || document;
        let applied = 0;
        for (const entry of entries) {
            const cuts = [];
            for (const r of accepted) {
                const ovS = Math.max(entry.start, r.s), ovE = Math.min(entry.start + entry.len, r.e);
                if (ovE > ovS) cuts.push({ ls: ovS - entry.start, le: ovE - entry.start, h: r.h });
            }
            if (!cuts.length) continue;
            cuts.sort((a, b) => b.ls - a.ls || b.le - a.le);
            for (const c of cuts) {
                const mid = entry.node.splitText(c.ls);
                mid.splitText(c.le - c.ls);
                const mark = doc.createElement('mark');
                mark.className = 'ca-hl';
                mark.setAttribute('data-color', HL5_COLORS.includes(c.h.color) ? c.h.color : 'yellow');
                mark.setAttribute('data-hl-id', String(c.h.id || ''));
                if (c.h.note) mark.setAttribute('data-note', String(c.h.note));
                mid.parentNode.insertBefore(mark, mid);
                mark.appendChild(mid);
                applied++;
            }
        }
        return applied;
    }

    function buildRowHighlightDots(conv, nodeId) {
        const list = highlightsForNode(conv, nodeId);
        if (!list.length) return null;
        const wrap = document.createElement('span');
        wrap.className = 'row-hl-dots';
        const seen = new Set();
        for (const h of list) {
            const c = HL5_COLORS.includes(h.color) ? h.color : 'yellow';
            if (seen.has(c)) continue;
            seen.add(c);
            const dot = document.createElement('span');
            dot.className = 'hl-dot hl-dot-' + c;
            dot.dataset.color = c;
            wrap.appendChild(dot);
        }
        wrap.title = '含 ' + list.length + ' 处高亮';
        return wrap;
    }

    let hlUiBuilt = false;
    let pendingSelectionHl = null;
    let activePopoverHlId = null;
    let activePopoverBodyEl = null;
    let hlIdSeq = 0;
    let suppressPopoverBlurSave = false;

    function findBodyElForNode(nodeId) {
        const pane = $('reading-pane');
        if (!pane) return null;
        return pane.querySelector('[data-node-id="' + cssEscape(nodeId) + '"].detail-body, [data-node-id="' + cssEscape(nodeId) + '"].stream-item-body')
            || Array.from(pane.querySelectorAll('.detail-body[data-node-id], .stream-item-body[data-node-id]')).find((el) => el.dataset.nodeId === nodeId) || null;
    }

    function positionFloatingNearRect(el, rect, preferAbove = true) {
        const vw = window.innerWidth || 1200, vh = window.innerHeight || 800;
        const w = el.offsetWidth || 240, h = el.offsetHeight || 40;
        const cx = rect && Number.isFinite(rect.left) && (rect.width || rect.left) ? rect.left + (rect.width || 0) / 2 : Math.min(vw / 2, 480);
        const left = Math.max(10, Math.min(vw - w - 10, cx - w / 2));
        let top = rect && Number.isFinite(rect.top) ? (preferAbove ? rect.top - h - 8 : rect.bottom + 8) : vh / 3;
        if (top < 8) top = rect && rect.bottom ? Math.min(vh - h - 8, rect.bottom + 8) : 8;
        el.style.left = Math.round(left) + 'px';
        el.style.top = Math.round(Math.max(8, top)) + 'px';
    }

    function ensureHlUiBuilt() {
        if (hlUiBuilt) return;
        const bar = $('hl-selection-bar');
        const pop = $('hl-edit-popover');
        if (!bar || !pop) return;
        hlUiBuilt = true;
        bar.textContent = '';
        for (const c of HL5_COLORS) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'hl-dot-btn';
            btn.dataset.hlColor = c;
            btn.title = HL5_LABELS[c] + '高亮';
            btn.setAttribute('aria-label', HL5_LABELS[c] + '高亮');
            const dot = document.createElement('span');
            dot.className = 'hl-dot hl-dot-' + c;
            btn.appendChild(dot);
            btn.addEventListener('mousedown', (e) => { e.preventDefault(); e.stopPropagation(); });
            btn.addEventListener('click', (e) => { e.stopPropagation(); applySelectionHighlight(c); });
            bar.appendChild(btn);
        }
        pop.textContent = '';
        const dotRow = document.createElement('div');
        dotRow.className = 'hl-pop-dots';
        for (const c of HL5_COLORS) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'hl-dot-btn';
            btn.dataset.hlColor = c;
            btn.title = '改为' + HL5_LABELS[c];
            btn.setAttribute('aria-label', '改为' + HL5_LABELS[c]);
            const dot = document.createElement('span');
            dot.className = 'hl-dot hl-dot-' + c;
            btn.appendChild(dot);
            btn.addEventListener('mousedown', (e) => { e.preventDefault(); e.stopPropagation(); });
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                changeActiveHighlight({ color: c });
            });
            dotRow.appendChild(btn);
        }
        pop.appendChild(dotRow);

        const noteInput = document.createElement('input');
        noteInput.type = 'text';
        noteInput.className = 'hl-note-input';
        noteInput.id = 'hl-note-input';
        noteInput.placeholder = '备注（可选）';
        noteInput.setAttribute('aria-label', '高亮备注');
        noteInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                e.stopPropagation();
                saveActiveHighlightNote();
                closeHlEditPopover();
            } else if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                closeHlEditPopover();
            }
        });
        noteInput.addEventListener('change', () => { saveActiveHighlightNote(); });
        noteInput.addEventListener('blur', () => {
            if (suppressPopoverBlurSave) return;
            saveActiveHighlightNote();
        });
        pop.appendChild(noteInput);

        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'hl-delete-btn';
        delBtn.id = 'hl-delete-btn';
        delBtn.title = '删除高亮';
        delBtn.setAttribute('aria-label', '删除高亮');
        delBtn.innerHTML = HL_TRASH_SVG;
        delBtn.addEventListener('mousedown', (e) => e.preventDefault());
        delBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            deleteActiveHighlight();
        });
        pop.appendChild(delBtn);

        for (const evName of ['mousedown', 'click', 'dblclick']) {
            pop.addEventListener(evName, (e) => e.stopPropagation());
        }
    }

    function closeHlSelectionBar() {
        const bar = $('hl-selection-bar');
        if (bar) bar.hidden = true;
        pendingSelectionHl = null;
    }

    function closeHlEditPopover() {
        const pop = $('hl-edit-popover');
        if (pop) pop.hidden = true;
        activePopoverHlId = null;
        activePopoverBodyEl = null;
    }

    function selectionTouchesPre(range) {
        if (typeof range.intersectsNode !== 'function') return false;
        const bodies = document.querySelectorAll('.detail-body pre, .stream-item-body pre');
        for (const pre of bodies) {
            try { if (range.intersectsNode(pre)) return true; } catch (_) {}
        }
        return false;
    }

    function refreshSelectionBar() {
        ensureHlUiBuilt();
        const bar = $('hl-selection-bar');
        if (!bar) return;
        if (!$('lightbox') || !$('lightbox').hidden) { closeHlSelectionBar(); return; }
        const sel = window.getSelection ? window.getSelection() : null;
        if (!sel || sel.rangeCount === 0 || sel.isCollapsed) { closeHlSelectionBar(); return; }
        const text = sel.toString();
        if (!text || !text.trim()) { closeHlSelectionBar(); return; }
        const range = sel.getRangeAt(0);
        const startEl = range.startContainer.nodeType === 3 ? range.startContainer.parentElement : range.startContainer;
        const endEl = range.endContainer.nodeType === 3 ? range.endContainer.parentElement : range.endContainer;
        if (!startEl || !endEl || !startEl.closest || !endEl.closest) { closeHlSelectionBar(); return; }
        const startBody = startEl.closest('.detail-body[data-node-id], .stream-item-body[data-node-id]');
        const endBody = endEl.closest('.detail-body[data-node-id], .stream-item-body[data-node-id]');
        if (!startBody || startBody !== endBody || !startEl.closest('.md-content') || !endEl.closest('.md-content')) {
            closeHlSelectionBar();
            return;
        }
        if (startEl.closest('pre, code, .katex') || endEl.closest('pre, code, .katex') || selectionTouchesPre(range)) {
            closeHlSelectionBar();
            return;
        }
        const entries = collectHighlightTextNodes(startBody);
        const s = linearOffsetOfBoundary(entries, range.startContainer, range.startOffset);
        const e = linearOffsetOfBoundary(entries, range.endContainer, range.endOffset);
        if (!(e > s)) { closeHlSelectionBar(); return; }
        const fullText = entries.map((x) => x.text).join('');
        const sliceText = fullText.slice(s, e);
        if (!sliceText.trim()) { closeHlSelectionBar(); return; }
        pendingSelectionHl = { nodeId: startBody.dataset.nodeId, s, e };
        const rect = typeof range.getBoundingClientRect === 'function' ? range.getBoundingClientRect() : null;
        bar.hidden = false;
        positionFloatingNearRect(bar, rect, true);
    }

    function applySelectionHighlight(color) {
        const conv = currentConv();
        const pend = pendingSelectionHl;
        if (!conv || !pend || !HL5_COLORS.includes(color)) return false;
        const bodyEl = findBodyElForNode(pend.nodeId);
        if (!bodyEl) { closeHlSelectionBar(); return false; }
        const entries = collectHighlightTextNodes(bodyEl);
        const fullText = entries.map((e) => e.text).join('');
        let ms = pend.s, me = pend.e;
        if (!(me > ms) || me > fullText.length) { closeHlSelectionBar(); return false; }

        const existing = highlightsForNode(conv, pend.nodeId);
        let mergedNote = '';
        let mergedId = '';
        const keep = [];
        for (const h of convHighlights(conv)) {
            if (!h || h.nodeId !== pend.nodeId || !h.text) { if (h) keep.push(h); continue; }
            const sp = findHighlightSpanInText(fullText, h);
            if (!sp) { keep.push(h); continue; }
            const overlaps = sp[0] < me && sp[1] > ms;
            const adjacentSame = h.color === color && sp[0] <= me + 1 && sp[1] >= ms - 1;
            if (overlaps || adjacentSame) {
                ms = Math.min(ms, sp[0]);
                me = Math.max(me, sp[1]);
                if (!mergedNote && h.note) mergedNote = h.note;
                if (!mergedId) mergedId = h.id;
            } else keep.push(h);
        }
        const mergedText = fullText.slice(ms, me);
        if (!mergedText.trim()) { closeHlSelectionBar(); return false; }
        let occ = 0, searchFrom = 0;
        while (searchFrom < ms) {
            const hit = fullText.indexOf(mergedText, searchFrom);
            if (hit < 0 || hit >= ms) break;
            occ++; searchFrom = hit + Math.max(1, mergedText.length);
        }
        hlIdSeq++;
        const newHl = {
            id: mergedId || ('hl_' + Date.now().toString(36) + '_' + hlIdSeq),
            nodeId: pend.nodeId,
            text: mergedText,
            prefix: fullText.slice(Math.max(0, ms - 24), ms),
            suffix: fullText.slice(me, me + 24),
            occurrence: occ,
            color,
            note: mergedNote,
            createdAt: new Date().toISOString()
        };
        conv.highlights = keep.concat([newHl]);
        applyHighlightsToContainer(bodyEl, highlightsForNode(conv, pend.nodeId));
        try { if (window.getSelection) window.getSelection().removeAllRanges(); } catch (_) {}
        closeHlSelectionBar();
        renderLeftList({ keepListScroll: true });
        scheduleLibrarySync(conv, 500);
        return true;
    }

    function openHlEditPopover(hlId, markEl) {
        ensureHlUiBuilt();
        const conv = currentConv();
        const pop = $('hl-edit-popover');
        if (!conv || !pop || !hlId) return;
        const h = convHighlights(conv).find((x) => x && x.id === hlId);
        if (!h) return;
        const bodyEl = (markEl && markEl.closest && markEl.closest('.detail-body[data-node-id], .stream-item-body[data-node-id]')) || findBodyElForNode(h.nodeId);
        activePopoverHlId = hlId;
        activePopoverBodyEl = bodyEl;
        pop.querySelectorAll('.hl-dot-btn').forEach((b) => {
            b.classList.toggle('is-current', b.dataset.hlColor === (h.color || 'yellow'));
        });
        const input = pop.querySelector('.hl-note-input');
        if (input) input.value = h.note || '';
        const rect = markEl && typeof markEl.getBoundingClientRect === 'function' ? markEl.getBoundingClientRect() : null;
        pop.hidden = false;
        positionFloatingNearRect(pop, rect, true);
    }

    function changeActiveHighlight(partial) {
        const conv = currentConv();
        const pop = $('hl-edit-popover');
        if (!conv || !activePopoverHlId) return;
        const h = convHighlights(conv).find((x) => x && x.id === activePopoverHlId);
        if (!h) { closeHlEditPopover(); return; }
        if (partial && partial.color && HL5_COLORS.includes(partial.color)) h.color = partial.color;
        const bodyEl = activePopoverBodyEl || findBodyElForNode(h.nodeId);
        if (bodyEl) applyHighlightsToContainer(bodyEl, highlightsForNode(conv, h.nodeId));
        if (pop) pop.querySelectorAll('.hl-dot-btn').forEach((b) => b.classList.toggle('is-current', b.dataset.hlColor === h.color));
        const anchor = bodyEl ? bodyEl.querySelector('mark[data-hl-id="' + cssEscape(h.id) + '"]') : null;
        if (pop && anchor) positionFloatingNearRect(pop, anchor.getBoundingClientRect(), true);
        renderLeftList({ keepListScroll: true });
        scheduleLibrarySync(conv, 600);
    }

    function saveActiveHighlightNote() {
        const conv = currentConv();
        const pop = $('hl-edit-popover');
        if (!conv || !activePopoverHlId || !pop || pop.hidden) return;
        const h = convHighlights(conv).find((x) => x && x.id === activePopoverHlId);
        const input = pop.querySelector('.hl-note-input');
        if (!h || !input) return;
        const nextNote = input.value || '';
        if ((h.note || '') === nextNote) return;
        h.note = nextNote;
        const bodyEl = activePopoverBodyEl || findBodyElForNode(h.nodeId);
        if (bodyEl) {
            bodyEl.querySelectorAll('mark[data-hl-id="' + cssEscape(h.id) + '"]').forEach((m) => {
                if (nextNote) m.setAttribute('data-note', nextNote);
                else m.removeAttribute('data-note');
            });
        }
        scheduleLibrarySync(conv, 600);
    }

    function deleteActiveHighlight() {
        const conv = currentConv();
        if (!conv || !activePopoverHlId) return;
        const h = convHighlights(conv).find((x) => x && x.id === activePopoverHlId);
        conv.highlights = convHighlights(conv).filter((x) => x && x.id !== activePopoverHlId);
        if (h) {
            const bodyEl = activePopoverBodyEl || findBodyElForNode(h.nodeId);
            if (bodyEl) applyHighlightsToContainer(bodyEl, highlightsForNode(conv, h.nodeId));
        }
        closeHlEditPopover();
        renderLeftList({ keepListScroll: true });
        scheduleLibrarySync(conv, 500);
    }

    function setupHighlightInteractions() {
        ensureHlUiBuilt();
        document.addEventListener('mouseup', (e) => {
            if (e && e.button !== undefined && e.button !== 0) return;
            if (e.target && e.target.closest && e.target.closest('#hl-selection-bar, #hl-edit-popover')) return;
            refreshSelectionBar();
        });
        document.addEventListener('keyup', (e) => {
            if (e && (e.key === 'Shift' || e.shiftKey)) refreshSelectionBar();
        });
        document.addEventListener('dblclick', (e) => {
            if (e.target && e.target.closest && e.target.closest('.md-content')) closeHlSelectionBar();
        });
        document.addEventListener('selectionchange', () => {
            const sel = window.getSelection ? window.getSelection() : null;
            if (sel && sel.isCollapsed) closeHlSelectionBar();
        });
        document.addEventListener('click', (e) => {
            const t = e.target;
            if (!t || !t.closest) return;
            const mark = t.closest('mark.ca-hl[data-hl-id]');
            if (mark) {
                openHlEditPopover(mark.getAttribute('data-hl-id'), mark);
                return;
            }
            const pop = $('hl-edit-popover');
            if (pop && !pop.hidden && !t.closest('#hl-edit-popover')) closeHlEditPopover();
            const bar = $('hl-selection-bar');
            if (bar && !bar.hidden && !t.closest('#hl-selection-bar') && !t.closest('.detail-body, .stream-item-body')) closeHlSelectionBar();
        });
        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape') { closeHlEditPopover(); closeHlSelectionBar(); }
        });
    }

    function extractMarkColorsToDataAttr(html) {
        const str = String(html || '');
        if (str.indexOf('<mark') === -1) return str;
        const parseRgb = (raw) => {
            const v = String(raw || '').trim().toLowerCase();
            if (/^#([0-9a-f]{3}|[0-9a-f]{6})$/.test(v)) {
                let hex = v.slice(1);
                if (hex.length === 3) hex = hex.split('').map((c) => c + c).join('');
                return [parseInt(hex.slice(0, 2), 16), parseInt(hex.slice(2, 4), 16), parseInt(hex.slice(4, 6), 16)];
            }
            const m = /rgba?\(([^)]+)\)/.exec(v);
            if (m) {
                const parts = m[1].split(',').map((x) => parseFloat(x.trim()));
                if (parts.length >= 3 && parts.slice(0, 3).every((n) => Number.isFinite(n))) return parts.slice(0, 3);
            }
            const named = { yellow: [234, 179, 8], green: [34, 197, 94], blue: [56, 189, 248], pink: [244, 114, 182], purple: [192, 132, 252] };
            for (const [k, rgb] of Object.entries(named)) if (v === k || v.includes(k)) return rgb;
            return null;
        };
        const nearestColor = (rgb) => {
            if (!rgb) return 'yellow';
            const [r, g, b] = rgb.map((n) => n / 255);
            const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
            let hue = 0;
            if (d > 0) {
                if (max === r) hue = ((g - b) / d) % 6;
                else if (max === g) hue = (b - r) / d + 2;
                else hue = (r - g) / d + 4;
                hue *= 60; if (hue < 0) hue += 360;
            }
            const ref = { yellow: 48, green: 138, blue: 200, pink: 335, purple: 275 };
            let best = 'yellow', bestDist = 999;
            for (const [name, rh] of Object.entries(ref)) {
                let dist = Math.abs(hue - rh);
                if (dist > 180) dist = 360 - dist;
                if (dist < bestDist) { bestDist = dist; best = name; }
            }
            return best;
        };
        return str.replace(/<mark\b([^>]*)>/gi, (_tag, attrs) => {
            const cleanAttrs = attrs
                .replace(/\sdata-color\s*=\s*("[^"]*"|'[^']*')/gi, '')
                .replace(/\sstyle\s*=\s*("[^"]*"|'[^']*')/gi, '');
            const dc = /data-color\s*=\s*["'](yellow|green|blue|pink|purple)["']/i.exec(attrs);
            if (dc) return '<mark data-color="' + dc[1].toLowerCase() + '"' + cleanAttrs + '>';
            const st = /style\s*=\s*["']([^"']*)["']/i.exec(attrs);
            const bg = st ? /background(?:-color)?\s*:\s*([^;]+)/i.exec(st[1]) : null;
            return '<mark data-color="' + (bg ? nearestColor(parseRgb(bg[1])) : 'yellow') + '"' + cleanAttrs + '>';
        });
    }

    function renderNodeBodyForCurrentView(bodyEl, conv, node) {
        if (state.settings.commentaryMode === 'merge' && node && node.kind === 'assistant_message' && Array.isArray(node.precedingCommentaryIds) && node.precedingCommentaryIds.length) {
            const prefixTexts = [];
            const seen = new Set();
            for (const cid of node.precedingCommentaryIds) {
                if (seen.has(cid)) continue;
                seen.add(cid);
                const cn = conv.nodesById.get(cid);
                if (!cn || cn.isHidden) continue;
                const txt = getCleanedText(conv, cn).trim();
                if (txt) prefixTexts.push(txt);
            }
            if (prefixTexts.length) {
                const mdDiv = document.createElement('div');
                mdDiv.className = 'md-content';
                renderMarkdownSafeInto(mdDiv, prefixTexts.join('\n\n'));
                bodyEl.appendChild(mdDiv);
            }
        }
        renderOrderedContentBlocks(bodyEl, conv, node, 'clean');
        bodyEl.dataset.nodeId = node.id;
        applyHighlightsToContainer(bodyEl, highlightsForNode(conv, node.id));
    }

    function buildDetailCard(conv, node, base) {
        const wrap = document.createElement('div');
        wrap.className = 'detail-container';
        const card = document.createElement('div');
        const nodeMarks = getMsgMarkFlags(conv, node.id);
        card.className = 'detail-card' + (nodeMarks.deleted ? ' is-deleted' : '');
        wrap.appendChild(card);
        wrap.appendChild(createReadingHandles());

        const seq = base.findIndex((n) => n.id === node.id) + 1;

        // Header
        const header = document.createElement('div');
        header.className = 'detail-header';
        const meta = document.createElement('div');
        meta.className = 'detail-title-meta';

        const pill = document.createElement('span');
        pill.className = 'role-pill detail-role ' + rolePillClass(node);
        pill.textContent = roleLabel(node, conv);
        meta.appendChild(pill);

        if (seq > 0) {
            const numSpan = document.createElement('span');
            numSpan.className = 'detail-seq';
            numSpan.textContent = '#' + seq;
            meta.appendChild(numSpan);
        }
        const schedBadge = makeScheduledTaskBadge(node);
        if (schedBadge) meta.appendChild(schedBadge);
        appendNodeTimeAndModel(meta, conv, node);
        const bs = makeBranchSwitcher(conv, node, 'detail');
        if (bs) meta.appendChild(bs);
        const procUi = buildNodeProcessToggle(conv, node);
        if (procUi) meta.appendChild(procUi.btn);
        header.appendChild(meta);

        const actions = document.createElement('div');
        actions.className = 'detail-header-actions';

        actions.appendChild(buildMarkButtons(conv, node, true));

        const sep2 = document.createElement('span');
        sep2.className = 'header-sep';
        sep2.setAttribute('aria-hidden', 'true');
        actions.appendChild(sep2);

        actions.appendChild(makeCopyNodeButton(conv, node));

        const checkLabel = document.createElement('label');
        checkLabel.className = 'check-inline';
        const dCb = document.createElement('input');
        dCb.type = 'checkbox';
        dCb.className = 'detail-check';
        dCb.checked = isChecked(node);
        dCb.addEventListener('change', () => handleNodeCheckboxChange(conv, node, dCb.checked));
        checkLabel.appendChild(dCb);
        checkLabel.appendChild(document.createTextNode('纳入导出'));
        actions.appendChild(checkLabel);

        header.appendChild(actions);
        card.appendChild(header);

        if (procUi) card.appendChild(procUi.drawer);

        const body = document.createElement('div');
        body.className = 'detail-body';
        renderNodeBodyForCurrentView(body, conv, node);

        if (getMsgMarkFlags(conv, node.id).deleted) {
            card.classList.add('is-marked-deleted');
            const delWrap = document.createElement('details');
            delWrap.className = 'deleted-content-details';
            const sum = document.createElement('summary');
            sum.textContent = '已标删除 · 默认不导出（点击展开正文）';
            delWrap.appendChild(sum);
            delWrap.appendChild(body);
            card.appendChild(delWrap);
        } else {
            card.appendChild(body);
        }
        return wrap;
    }

    const nodeOrderCache = new WeakMap();
    function getNodeOrderIndex(conv) {
        if (nodeOrderCache.has(conv)) return nodeOrderCache.get(conv);
        const order = new Map();
        const visited = new Set();
        const visit = (id) => {
            if (visited.has(id) || !conv.nodesById.has(id)) return;
            visited.add(id);
            if (!order.has(id)) order.set(id, order.size);
            for (const cid of (conv.nodesById.get(id).childIds || [])) visit(cid);
        };
        for (const rid of (conv.structuralRootIds && conv.structuralRootIds.length ? conv.structuralRootIds : conv.rootIds || [])) visit(rid);
        for (const id of conv.nodesById.keys()) visit(id);
        nodeOrderCache.set(conv, order);
        return order;
    }

    function getNodeDrawerIds(conv, node) {
        if (!conv || !node) return [];
        const ids = [];
        const seen = new Set();
        const push = (id) => {
            if (!id || seen.has(id)) return;
            const n = conv.nodesById.get(id);
            if (!n || n.isHidden) return;
            seen.add(id);
            ids.push(id);
        };
        const mode = state.settings.commentaryMode || 'omit';
        const isFormal = node.kind === 'assistant_message' || (node.role === 'assistant' && node.kind !== 'commentary' && !node.isCommentary);
        if (isFormal && mode !== 'separate' && Array.isArray(node.precedingCommentaryIds)) {
            for (const cid of node.precedingCommentaryIds) {
                const cn = conv.nodesById.get(cid);
                if (!cn || cn.isHidden) continue;
                push(cn.id);
                for (const pid of (cn.processNodeIds || [])) push(pid);
            }
        }
        for (const pid of (node.processNodeIds || [])) push(pid);
        const order = getNodeOrderIndex(conv);
        return ids
            .map((id, i) => ({ id, i, ord: order.has(id) ? order.get(id) : Number.MAX_SAFE_INTEGER }))
            .sort((a, b) => (a.ord - b.ord) || (a.i - b.i))
            .map((x) => x.id);
    }

    const expandedProcessNodeKeys = new Set();
    const PROCESS_CHEVRON_SVG = '<svg class="process-chevron" viewBox="0 0 12 12" width="11" height="11" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.2 2.5L7.7 6l-3.5 3.5"/></svg>';

    function buildNodeProcessToggle(conv, node) {
        const ids = getNodeDrawerIds(conv, node);
        if (!ids.length) return null;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'process-toggle-btn';
        btn.title = '展开 / 收起思考与工具（含归并的过渡短句与工具步骤）';
        btn.setAttribute('aria-expanded', 'false');
        btn.innerHTML = PROCESS_CHEVRON_SVG;
        const labelSpan = document.createElement('span');
        labelSpan.className = 'process-toggle-label';
        labelSpan.textContent = `思考与工具 · ${ids.length} 步`;
        btn.appendChild(labelSpan);

        const drawer = document.createElement('div');
        drawer.className = 'process-drawer';
        drawer.hidden = true;
        const scrollWrap = document.createElement('div');
        scrollWrap.className = 'process-drawer-scroll';
        drawer.appendChild(scrollWrap);

        const drawerKey = `${conv.id || conv.conversationId || conv.title || ''}|${node.id}`;
        let loaded = false;
        let runningAnim = null;
        let animToken = 0;

        const ensureLoaded = () => {
            if (!loaded) {
                loaded = true;
                scrollWrap.appendChild(buildProcessStepsList(conv, ids));
            }
        };
        const syncBtn = (open) => {
            btn.setAttribute('aria-expanded', String(open));
            btn.classList.toggle('active', open);
            labelSpan.textContent = `思考与工具 · ${ids.length} 步`;
        };
        const clearInlineSize = () => {
            drawer.style.height = '';
            drawer.style.opacity = '';
        };
        const setOpenInstant = () => {
            animToken++;
            if (runningAnim) { try { runningAnim.cancel(); } catch (_) {} runningAnim = null; }
            ensureLoaded();
            clearInlineSize();
            drawer.hidden = false;
            syncBtn(true);
            expandedProcessNodeKeys.add(drawerKey);
        };
        const openDrawer = (animate) => {
            if (!drawer.hidden && btn.getAttribute('aria-expanded') === 'true' && !runningAnim) return;
            const tok = ++animToken;
            const startH = drawer.hidden ? 0 : drawer.getBoundingClientRect().height;
            if (runningAnim) { try { runningAnim.cancel(); } catch (_) {} runningAnim = null; }
            ensureLoaded();
            clearInlineSize();
            drawer.hidden = false;
            syncBtn(true);
            expandedProcessNodeKeys.add(drawerKey);
            const targetH = drawer.getBoundingClientRect().height;
            if (!animate || prefersReducedMotion() || typeof drawer.animate !== 'function' || targetH <= 0) return;
            const startOpacity = startH > 0 ? Math.min(1, startH / targetH) : 0;
            const anim = drawer.animate([
                { height: `${startH}px`, opacity: startOpacity },
                { height: `${targetH}px`, opacity: 1 }
            ], { duration: 180, easing: 'cubic-bezier(.22, 1, .36, 1)' });
            runningAnim = anim;
            anim.onfinish = () => { if (tok === animToken) { runningAnim = null; clearInlineSize(); } };
            anim.oncancel = () => { if (tok === animToken) clearInlineSize(); };
        };
        const closeDrawer = (animate) => {
            if (drawer.hidden) return;
            const tok = ++animToken;
            syncBtn(false);
            expandedProcessNodeKeys.delete(drawerKey);
            const curH = drawer.getBoundingClientRect().height;
            if (runningAnim) { try { runningAnim.cancel(); } catch (_) {} runningAnim = null; }
            clearInlineSize();
            if (!animate || prefersReducedMotion() || typeof drawer.animate !== 'function' || curH <= 0) {
                drawer.hidden = true;
                return;
            }
            drawer.style.height = `${curH}px`;
            const anim = drawer.animate([
                { height: `${curH}px`, opacity: 1 },
                { height: '0px', opacity: 0 }
            ], { duration: 160, easing: 'cubic-bezier(.4, 0, .2, 1)' });
            runningAnim = anim;
            anim.onfinish = () => {
                if (tok !== animToken) return;
                runningAnim = null;
                clearInlineSize();
                drawer.hidden = true;
            };
        };

        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            if (btn.getAttribute('aria-expanded') === 'true') closeDrawer(true);
            else openDrawer(true);
        });

        if (expandedProcessNodeKeys.has(drawerKey)) setOpenInstant();
        return { btn, drawer };
    }

    function safeDownloadFileName(name, fallback = 'file.txt') {
        const clean = String(name || '').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/, '').trim();
        return clean || fallback;
    }

    function mimeForLanguage(language, filename) {
        const lang = String(language || '').toLowerCase();
        if (lang === 'html' || /\.html?$/i.test(String(filename || ''))) return 'text/html';
        if (lang === 'markdown' || lang === 'md') return 'text/markdown';
        if (lang === 'json') return 'application/json';
        if (lang === 'css') return 'text/css';
        if (lang === 'javascript') return 'text/javascript';
        return 'text/plain';
    }

    function makeCardIconBtn(title, svg, onClick, cls) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'card-icon-btn' + (cls ? ` ${cls}` : '');
        btn.title = title;
        btn.setAttribute('aria-label', title);
        btn.innerHTML = svg;
        btn.addEventListener('click', (e) => { e.stopPropagation(); onClick(btn); });
        return btn;
    }

    function markCodeWrapTarget(pre) {
        if (!pre) return;
        pre.classList.add('code-wrapable');
        pre.classList.toggle('is-wrapped', Boolean(state.settings.codeWrap));
    }

    function makeCodeWrapButton(clsSuffix) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'code-wrap-btn' + (clsSuffix ? ` ${clsSuffix}` : '');
        const sync = () => {
            const on = Boolean(state.settings.codeWrap);
            btn.classList.toggle('active', on);
            btn.setAttribute('aria-pressed', String(on));
            btn.textContent = '自动换行';
            btn.title = on ? '当前全局自动换行已开启，点击切换全部代码块为横向滚动' : '当前为横向滚动，点击让全部代码块一起自动换行';
        };
        sync();
        btn.addEventListener('click', (e) => {
            e.stopPropagation();
            state.settings.codeWrap = !state.settings.codeWrap;
            persistSettings();
            syncAllCodeWrapDom();
        });
        btn._syncWrapState = sync;
        return btn;
    }

    function syncAllCodeWrapDom() {
        const on = Boolean(state.settings.codeWrap);
        document.querySelectorAll('pre.code-wrapable').forEach((pre) => pre.classList.toggle('is-wrapped', on));
        document.querySelectorAll('button.code-wrap-btn').forEach((btn) => {
            if (btn._syncWrapState) btn._syncWrapState();
            else {
                btn.classList.toggle('active', on);
                btn.setAttribute('aria-pressed', String(on));
            }
        });
    }

    // Lazy srcdoc preview host pair: iframe is created and srcdoc written only when preview is active.
    function createHtmlPreviewPair(content, initialMode) {
        const previewHost = document.createElement('div');
        previewHost.className = 'html-preview-host';
        const frameWrap = document.createElement('div');
        frameWrap.className = 'artifact-preview-frame';
        previewHost.appendChild(frameWrap);

        const sourceHost = document.createElement('div');
        sourceHost.className = 'html-source-host';
        const srcPre = document.createElement('pre');
        srcPre.className = 'raw-original-text';
        srcPre.textContent = content || '';
        applyPrismHighlight(srcPre, srcPre, 'html', content || '');
        markCodeWrapTarget(srcPre);
        sourceHost.appendChild(srcPre);

        let iframe = null;
        let srcdocLoaded = false;
        let mode = 'source';

        const setMode = (nextMode) => {
            mode = nextMode === 'preview' ? 'preview' : 'source';
            if (mode === 'preview') {
                if (!iframe) {
                    iframe = document.createElement('iframe');
                    iframe.className = 'artifact-iframe';
                    iframe.setAttribute('sandbox', 'allow-scripts');
                    iframe.setAttribute('referrerpolicy', 'no-referrer');
                    iframe.referrerPolicy = 'no-referrer';
                    iframe.setAttribute('loading', 'lazy');
                    iframe.loading = 'lazy';
                    frameWrap.appendChild(iframe);
                }
                if (!srcdocLoaded) {
                    iframe.srcdoc = String(content || '');
                    srcdocLoaded = true;
                }
            }
            previewHost.hidden = mode !== 'preview';
            sourceHost.hidden = mode !== 'source';
        };
        setMode(initialMode || 'source');
        return { previewHost, sourceHost, getMode: () => mode, setMode, getIframe: () => iframe };
    }

    function artifactTypeBadge(b) {
        if (b.language === 'html' || /\.html?$/i.test(b.filename || '')) return 'HTML';
        if (b.kindLabel && /文档/.test(b.kindLabel)) return '文档';
        if (b.language === 'markdown') return '文档';
        if (b.kindLabel && /Slides|Quiz/i.test(b.kindLabel)) return 'HTML';
        return 'Canvas';
    }

    function downloadArtifactBlock(conv, b) {
        const targetConv = conv || currentConv();
        const fallbackExt = artifactExtOf(b);
        const chosen = targetConv ? computeArtifactNameFor(targetConv, b) : safeDownloadFileName(b.filename, `${b.title || 'artifact'}${fallbackExt}`);
        downloadBlob(b.content || '', chosen, mimeForLanguage(b.language, chosen));
        showToast(`已下载产物：${chosen}`);
    }

    function buildArtifactCardElement(b, conv) {
        const targetConv = conv || currentConv();
        const box = document.createElement('div');
        box.className = 'step-card media-block artifact-card';
        box.dataset.artifactId = b.artifactId || '';

        const head = document.createElement('div');
        head.className = 'step-header artifact-head';
        const titleWrap = document.createElement('span');
        titleWrap.className = 'artifact-head-text';

        const titleLine = document.createElement('div');
        titleLine.className = 'artifact-title-line';
        const badge = document.createElement('span');
        badge.className = 'artifact-badge';
        badge.textContent = artifactTypeBadge(b);
        const titleSpan = document.createElement('span');
        titleSpan.className = 'artifact-title';
        titleSpan.textContent = b.title || 'Untitled';
        titleLine.appendChild(badge);
        titleLine.appendChild(titleSpan);
        titleWrap.appendChild(titleLine);

        const fnWrap = document.createElement('div');
        fnWrap.className = 'artifact-fn-wrap';
        const renderFnButton = () => {
            const currentName = targetConv ? computeArtifactNameFor(targetConv, b) : safeDownloadFileName(b.filename, `${b.title || 'artifact'}${artifactExtOf(b)}`);
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'artifact-filename';
            btn.textContent = currentName;
            btn.title = '点击修改文件名（仅改本地命名，不改产物内容）';
            btn.dataset.artifactRename = artifactKeyOf(b);
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                startInlineArtifactRename(fnWrap, targetConv, b, renderFnButton);
            });
            fnWrap.replaceChildren(btn);
        };
        renderFnButton();
        titleWrap.appendChild(fnWrap);
        head.appendChild(titleWrap);

        const isHtml = b.language === 'html' || /\.html?$/i.test(b.filename || '');
        const actions = document.createElement('span');
        actions.className = 'card-icon-actions';

        const bodyWrap = document.createElement('div');
        bodyWrap.className = 'artifact-card-body';
        let collapsed = false;
        let collapseBtn = null;
        const toggleCollapse = () => {
            collapsed = !collapsed;
            bodyWrap.hidden = collapsed;
            box.dataset.collapsed = String(collapsed);
            if (collapseBtn) {
                collapseBtn.innerHTML = collapsed ? CHEVRON_DOWN_SVG : CHEVRON_UP_SVG;
                collapseBtn.setAttribute('aria-expanded', String(!collapsed));
            }
        };
        collapseBtn = makeCardIconBtn('收起 / 展开', CHEVRON_UP_SVG, toggleCollapse, 'artifact-collapse-btn');
        collapseBtn.setAttribute('aria-expanded', 'true');
        head.insertBefore(collapseBtn, titleWrap);
        head.addEventListener('click', (e) => {
            if (e.target && e.target.closest && e.target.closest('button, input, a')) return;
            toggleCollapse();
        });

        if (isHtml) {
            const pair = createHtmlPreviewPair(b.content || '', 'preview');
            bodyWrap.appendChild(pair.previewHost);
            bodyWrap.appendChild(pair.sourceHost);
            const syncModeUi = () => {
                const m = pair.getMode();
                box.dataset.previewMode = m;
                pvBtn.innerHTML = m === 'preview' ? CODE_VIEW_SVG : PREVIEW_SVG;
                pvBtn.title = m === 'preview' ? '预览 / 源码（不渲染）切换（当前预览，点击看源码）' : '预览 / 源码（不渲染）切换（当前源码，点击预览）';
                pvBtn.setAttribute('aria-pressed', String(m === 'preview'));
                pvBtn.setAttribute('aria-label', pvBtn.title);
            };
            const pvBtn = makeCardIconBtn('', pair.getMode() === 'preview' ? CODE_VIEW_SVG : PREVIEW_SVG, () => {
                pair.setMode(pair.getMode() === 'preview' ? 'source' : 'preview');
                syncModeUi();
            }, 'artifact-preview-toggle');
            const dlBtn = makeCardIconBtn('按文件名单独下载', DOWNLOAD_ICON_SVG, () => downloadArtifactBlock(targetConv, b), 'artifact-download-btn');
            actions.appendChild(pvBtn);
            actions.appendChild(dlBtn);
            syncModeUi();
        } else {
            const pvHost = document.createElement('div');
            pvHost.className = 'artifact-md-preview md-content';
            renderMarkdownSafeInto(pvHost, b.content || '');
            const srcPre = document.createElement('pre');
            srcPre.className = 'raw-original-text artifact-source-pre';
            srcPre.textContent = b.content || '';
            applyPrismHighlight(srcPre, srcPre, b.language, b.content || '');
            markCodeWrapTarget(srcPre);
            srcPre.hidden = true;
            bodyWrap.appendChild(pvHost);
            bodyWrap.appendChild(srcPre);
            let mode = 'preview';
            box.dataset.previewMode = mode;
            const syncModeUi = () => {
                box.dataset.previewMode = mode;
                pvHost.hidden = mode !== 'preview';
                srcPre.hidden = mode !== 'source';
                pvBtn.innerHTML = mode === 'preview' ? CODE_VIEW_SVG : PREVIEW_SVG;
                pvBtn.title = mode === 'preview' ? '预览 / 源码（不渲染）切换（当前预览）' : '预览 / 源码（不渲染）切换（当前源码）';
                pvBtn.setAttribute('aria-pressed', String(mode === 'preview'));
                pvBtn.setAttribute('aria-label', pvBtn.title);
            };
            const pvBtn = makeCardIconBtn('', CODE_VIEW_SVG, () => {
                mode = mode === 'preview' ? 'source' : 'preview';
                syncModeUi();
            }, 'artifact-preview-toggle');
            const dlBtn = makeCardIconBtn('按文件名单独下载', DOWNLOAD_ICON_SVG, () => downloadArtifactBlock(targetConv, b), 'artifact-download-btn');
            actions.appendChild(pvBtn);
            actions.appendChild(dlBtn);
        }

        box.dataset.collapsed = 'false';
        head.appendChild(actions);
        box.appendChild(head);
        box.appendChild(bodyWrap);
        return box;
    }

    function startInlineArtifactRename(fnWrap, conv, b, onDone) {
        const key = artifactKeyOf(b);
        const input = document.createElement('input');
        input.type = 'text';
        input.className = 'artifact-rename-input';
        input.value = computeArtifactNameFor(conv, b);
        input.setAttribute('aria-label', '编辑产物文件名');
        let settled = false;
        const finish = (commit) => {
            if (settled) return;
            settled = true;
            const val = input.value.trim();
            if (conv) {
                if (commit && val) uiSetArtifactName(conv, key, val);
                else if (commit && !val) { delete getConvUi(conv).artifactNames[key]; persistConvArtifactNames(conv); }
            }
            onDone();
        };
        input.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') { e.preventDefault(); finish(true); }
            else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(false); }
        });
        input.addEventListener('blur', () => finish(true));
        fnWrap.replaceChildren(input);
        input.focus();
        try {
            const dot = input.value.lastIndexOf('.');
            if (dot > 0) input.setSelectionRange(0, dot); else input.select();
        } catch (_) {}
    }

    function uiSetArtifactName(conv, key, val) {
        const ui = getConvUi(conv);
        ui.artifactNames[key] = val;
        persistConvArtifactNames(conv);
    }
    function buildCodeExecCardElement(b) {
        const box = document.createElement('div');
        box.className = 'step-card media-block code-exec-card';
        const head = document.createElement('div');
        head.className = 'step-header code-exec-head';
        const title = document.createElement('span');
        title.className = 'artifact-title';
        const label = b.mode === 'stdout' ? '运行输出 (stdout)' : `代码执行 · ${b.language || 'code'}`;
        title.textContent = b.codeEventIndex ? `${label} #${b.codeEventIndex}` : label;
        head.appendChild(title);

        const actions = document.createElement('span');
        actions.className = 'card-icon-actions';
        const pre = document.createElement('pre');
        pre.className = 'raw-original-text code-exec-pre';
        pre.textContent = b.content || '';
        applyPrismHighlight(pre, pre, b.language, b.content || '');
        markCodeWrapTarget(pre);
        const wrapBtn = makeCodeWrapButton('code-exec-wrap-btn');
        const collapseBtn = makeCardIconBtn('收起 / 展开', CHEVRON_UP_SVG, () => {
            pre.hidden = !pre.hidden;
            const col = pre.hidden;
            box.dataset.collapsed = String(col);
            collapseBtn.innerHTML = col ? CHEVRON_DOWN_SVG : CHEVRON_UP_SVG;
            collapseBtn.setAttribute('aria-expanded', String(!col));
        }, 'code-exec-collapse-btn');
        collapseBtn.setAttribute('aria-expanded', 'true');
        const copyBtn = makeCardIconBtn('复制代码', COPY_BTN_ICON_SVG, () => {
            copyText(b.content || '').then((ok) => showToast(ok ? '已复制代码' : '复制失败'));
        }, 'code-exec-copy-btn');
        actions.appendChild(wrapBtn);
        actions.appendChild(collapseBtn);
        actions.appendChild(copyBtn);
        head.appendChild(actions);
        box.appendChild(head);
        box.appendChild(pre);
        box.dataset.collapsed = 'false';
        return box;
    }

    function makeCopyNodeButton(conv, node) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'btn btn-small btn-copy-node';
        btn.dataset.copyNodeId = node.id;
        btn.title = '复制本条消息 Markdown 文本';
        btn.innerHTML = COPY_BTN_ICON_SVG;
        const label = document.createElement('span');
        label.textContent = '复制本条';
        btn.appendChild(label);
        btn.addEventListener('click', async (e) => {
            e.stopPropagation();
            const ok = await copyNodeText(node.id);
            if (ok) {
                label.textContent = '已复制';
                setTimeout(() => { if (label.isConnected) label.textContent = '复制本条'; }, 1200);
            }
        });
        return btn;
    }

    function looksLikeTextMime(mime, filename) {
        const m = String(mime || '').toLowerCase();
        if (m.startsWith('text/') || /json|xml|javascript|x-sh|csv/.test(m)) return true;
        return /\.(txt|md|markdown|json|jsonl|csv|tsv|py|js|jsx|ts|tsx|mjs|cjs|html|htm|css|scss|less|xml|yaml|yml|toml|ini|cfg|conf|env|sql|sh|bash|zsh|ps1|bat|tex|c|cpp|cc|h|hpp|java|kt|swift|rs|go|rb|php|lua|r|vue|svelte|log)$/i.test(String(filename || ''));
    }

    function isSafeHttpUrl(u) { return /^https?:\/\//i.test(String(u || '')); }

    const retryWatchdogTimers = new Map();

    function clearRetryWatchdog(assetId) {
        const t = retryWatchdogTimers.get(assetId);
        if (t) { clearTimeout(t); retryWatchdogTimers.delete(assetId); }
    }

    function clearAllRetryWatchdogs() {
        for (const t of retryWatchdogTimers.values()) clearTimeout(t);
        retryWatchdogTimers.clear();
    }

    function hasLiveSourceSession() {
        return Boolean(state.activeSessionId && (
            chromeBridgeSessionId ||
            state.sessionBridgeConnected ||
            (window.opener && !window.opener.closed)
        ));
    }

    function sendToSourceSession(payload) {
        const sessionId = (payload && payload.sessionId) || state.activeSessionId || '';
        const body = Object.assign({}, payload, { sessionId });
        if (chromeBridgeSessionId) {
            try {
                chrome.runtime.sendMessage({ type: 'CA_EXT_TO_SOURCE', sessionId, payload: body }).catch(() => {});
                return true;
            } catch (_) { return false; }
        }
        let delivered = false;
        try { window.postMessage(body, window.location.origin); delivered = true; }
        catch (_) { try { window.postMessage(body, '*'); delivered = true; } catch (__) {} }
        if (window.opener && !window.opener.closed) {
            const origin = resolveOpenerTargetOrigin() || '*';
            try { window.opener.postMessage(body, origin); delivered = true; }
            catch (_) { try { window.opener.postMessage(body, '*'); delivered = true; } catch (__) {} }
        }
        return delivered;
    }

    function retryAssetInBackground(assetId) {
        if (!hasLiveSourceSession()) {
            showToast('原采集页不在线：请点「下载/查看原文件」直接下载，或回原采集页重新打开预览');
            return false;
        }
        const sessionId = state.activeSessionId || '';
        state.retryingAssetIds.add(assetId);
        clearRetryWatchdog(assetId);
        retryWatchdogTimers.set(assetId, setTimeout(() => {
            retryWatchdogTimers.delete(assetId);
            if (!state.retryingAssetIds.has(assetId)) return;
            state.retryingAssetIds.delete(assetId);
            const conv = currentConv();
            if (conv) patchAssetSlotsInDom(conv, assetId);
            showToast('原采集页未响应，请确认原标签页未刷新或关闭');
        }, state.sessionBridgeConnected ? 90000 : 25000));
        sendToSourceSession({ type: 'LOOMINARY_RETRY_ASSET', sessionId, assetId });
        showToast('已请求原采集页后台重试内嵌该附件');
        return true;
    }

    const FILE_ICON_SVG = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/></svg>';
    const EXT_LINK_SVG = '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M7 17 17 7M7 7h10v10"/></svg>';
    const RETRY_ICON_SVG = '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.64-6.36L21 8"/><path d="M21 3v5h-5"/></svg>';

    function setChipBtnLabel(btn, text) {
        const lbl = btn.querySelector('.chip-btn-label');
        if (lbl) lbl.textContent = text;
        btn.title = text;
        btn.setAttribute('aria-label', text);
    }

    function makeChipActionBtn(tag, cls, label, svg, onClick) {
        const el = document.createElement(tag);
        if (tag === 'button') el.type = 'button';
        el.className = cls + ' file-chip-btn';
        el.innerHTML = svg;
        const lbl = document.createElement('span');
        lbl.className = 'chip-btn-label';
        lbl.textContent = label;
        el.appendChild(lbl);
        el.title = label;
        el.setAttribute('aria-label', label);
        if (onClick) el.addEventListener('click', (e) => { e.stopPropagation(); onClick(el, e); });
        return el;
    }

    function buildAttachmentCardElement(b, rec, isImageLike) {
        const failedStatus = rec?.status === 'failed' || b.status === 'failed' || (!b.remoteUrl && b.failed) || (!rec?.data && (b.failed || b.error));
        const status = b.status || rec?.status || '';
        const isPendingAsset = status === 'pending' || rec?.status === 'pending';
        const box = document.createElement('div');
        box.className = 'media-block attachment-card file-chip' + (isImageLike ? ' is-image-missing' : '') + (failedStatus ? ' is-failed' : '');
        if (b.assetId) box.dataset.assetId = b.assetId;

        const fullName = b.filename || rec?.filename || 'attachment';
        const iconSpan = document.createElement('span');
        iconSpan.className = 'file-chip-icon';
        iconSpan.innerHTML = FILE_ICON_SVG;
        box.appendChild(iconSpan);

        const nameEl = document.createElement('span');
        nameEl.className = 'attachment-name file-chip-name';
        nameEl.textContent = fullName;
        box.appendChild(nameEl);

        const embedded = Boolean(rec && (rec.data || rec.blob || rec.rawBuffer || rec._decodedText) && rec.status !== 'failed' && !b.failed);
        const rawError = String(b.error || rec?.error || '下载失败');
        const size = b.size || rec?.size || 0;
        const mime = b.mimeType || rec?.mime_type || '';
        const extMatch = /\.([A-Za-z0-9]{1,8})$/.exec(fullName);
        const extTag = extMatch ? extMatch[1].toUpperCase() : (mime && mime.split('/')[1] ? mime.split('/')[1].toUpperCase() : 'FILE');

        const metaEl = document.createElement('span');
        metaEl.className = 'attachment-meta file-chip-meta';
        const actions = document.createElement('span');
        actions.className = 'attachment-actions file-chip-actions';

        if (failedStatus && !embedded) {
            metaEl.classList.add('attachment-meta-failed');
            metaEl.textContent = '未离线内嵌（' + rawError.slice(0, 42) + '）';
            metaEl.title = `具体错误：${rawError}`;
            nameEl.title = `${fullName} · 未离线内嵌（${rawError}）`;
            box.appendChild(metaEl);

            const remote = b.remoteUrl || rec?.remote_url || '';
            if (isSafeHttpUrl(remote)) {
                const a = document.createElement('a');
                a.className = 'attachment-open-orig file-chip-btn';
                a.href = remote;
                a.target = '_blank';
                a.rel = 'noopener noreferrer';
                a.innerHTML = EXT_LINK_SVG;
                const lbl = document.createElement('span');
                lbl.className = 'chip-btn-label';
                lbl.textContent = '下载/查看原文件';
                a.appendChild(lbl);
                a.title = '下载/查看原文件';
                a.setAttribute('aria-label', '下载/查看原文件');
                actions.appendChild(a);
            }
            if (b.assetId) {
                const aid = b.assetId;
                const isRetrying = state.retryingAssetIds.has(aid);
                const retryBtn = makeChipActionBtn('button', 'attachment-retry-btn', isRetrying ? '重试中…' : '重试内嵌', RETRY_ICON_SVG, (btn) => {
                    if (retryAssetInBackground(aid)) {
                        setChipBtnLabel(btn, '重试中…');
                        btn.disabled = true;
                    }
                });
                retryBtn.disabled = isRetrying;
                actions.appendChild(retryBtn);
            }
            box.appendChild(actions);
            return box;
        }

        const shortParts = [extTag];
        if (size) shortParts.push(Adapters().formatBytes(size));
        const detailParts = [];
        if (mime) detailParts.push(mime);
        if (size) detailParts.push(Adapters().formatBytes(size));
        if (isPendingAsset) shortParts.push('下载中');
        else if (embedded) shortParts.push('已内嵌');
        else if (rec?.status === 'skipped' || b.status === 'skipped') shortParts.push('未内嵌');
        else if (b.error || rec?.error) shortParts.push('未内嵌');
        else shortParts.push(b.remoteUrl ? '在线' : '未内嵌');

        if (embedded) detailParts.push('已内嵌');
        else if (isPendingAsset) detailParts.push('下载中');
        else if (b.error || rec?.error) detailParts.push(`未内嵌（${rawError}）`);
        else detailParts.push(b.remoteUrl ? '未内嵌 · 在线' : '未内嵌');

        metaEl.textContent = shortParts.join(' · ');
        metaEl.title = detailParts.join(' · ');
        nameEl.title = `${fullName} — ${detailParts.join(' · ')}`;
        box.appendChild(metaEl);

        if (embedded) {
            actions.appendChild(makeChipActionBtn('button', 'attachment-download-btn', '下载附件', DOWNLOAD_ICON_SVG, () => {
                try {
                    const mimeType = b.mimeType || rec.mime_type || 'application/octet-stream';
                    const blob = ensureRecordBlob(rec, mimeType) || (rec.encoding === 'utf8' || typeof rec.data === 'string'
                        ? new Blob([rec.data || ''], { type: `${mimeType};charset=utf-8` })
                        : null);
                    if (!blob) throw new Error('附件内容尚未就绪');
                    downloadBlob(blob, b.filename || rec.filename || 'attachment', mimeType);
                    showToast(`已下载附件：${b.filename || rec.filename}`);
                } catch (err) { showToast(`附件下载失败：${err.message || err}`); }
            }));
        }

        const isSkippedAsset = rec?.status === 'skipped' || b.status === 'skipped';
        const hasOnlineSource = hasLiveSourceSession();
        if (!isPendingAsset && !embedded && b.assetId && (isSkippedAsset || hasOnlineSource)) {
            const aid = b.assetId;
            const isRetrying = state.retryingAssetIds.has(aid);
            const loadLabel = isRetrying ? '加载中…' : (isImageLike ? '加载图片' : '加载到工作台');
            const loadBtn = makeChipActionBtn('button', 'attachment-retry-btn', loadLabel, DOWNLOAD_ICON_SVG, (btn) => {
                if (retryAssetInBackground(aid)) {
                    setChipBtnLabel(btn, '加载中…');
                    btn.disabled = true;
                }
            });
            loadBtn.disabled = isRetrying;
            actions.appendChild(loadBtn);
        }

        const remoteUrl = b.remoteUrl || rec?.remote_url || '';
        if (isSafeHttpUrl(remoteUrl)) {
            const a = document.createElement('a');
            a.className = 'attachment-open-orig file-chip-btn';
            a.href = remoteUrl;
            a.target = '_blank';
            a.rel = 'noopener noreferrer';
            a.innerHTML = EXT_LINK_SVG;
            const lbl = document.createElement('span');
            lbl.className = 'chip-btn-label';
            lbl.textContent = embedded ? '打开原链接' : '原链接下载/查看';
            a.appendChild(lbl);
            a.title = embedded ? '打开原链接' : '原链接下载/查看';
            a.setAttribute('aria-label', a.title);
            actions.appendChild(a);
        }
        box.appendChild(actions);

        if (embedded && (rec.encoding === 'utf8' || looksLikeTextMime(b.mimeType || rec.mime_type, b.filename))) {
            nameEl.classList.add('is-text-previewable');
            nameEl.setAttribute('role', 'button');
            nameEl.setAttribute('tabindex', '0');
            nameEl.title = `${fullName}（点击展开/收起文本预览） · ${detailParts.join(' · ')}`;
        }
        return box;
    }

    function attachMsgImageClick(img, caption, origUrl, b) {
        img.addEventListener('click', (e) => {
            e.stopPropagation();
            openLightbox(img.src || origUrl, { caption: caption || '', origUrl: origUrl || img.src, assetId: b && b.assetId || '', block: b || null });
        });
    }

    function isCrossSiteGeminiPrivatePendingUrl(remote) {
        try {
            const u = new URL(remote);
            const h = u.hostname.toLowerCase();
            if (h !== 'lh3.google.com' && h !== 'lh3.googleusercontent.com') return false;
            if (!/^(?:\/u\/\d+)?\/(?:rd-)?gg(?:-[a-z0-9]+|mp)?\//i.test(u.pathname)) return false;
            const ownHost = String((typeof location !== 'undefined' && location.hostname) || '').toLowerCase();
            return !(ownHost === 'google.com' || ownHost.endsWith('.google.com'));
        } catch (_) {
            return false;
        }
    }

    function buildPendingImageElement(conv, b, rec) {
        const box = document.createElement('div');
        box.className = 'media-block asset-pending-image';
        if (b.assetId) box.dataset.pendingAsset = b.assetId;
        const remote = b.remoteUrl || rec?.remote_url || b.url || '';
        if (isSafeHttpUrl(remote) && !isCrossSiteGeminiPrivatePendingUrl(remote)) {
            const img = document.createElement('img');
            img.className = 'msg-image';
            img.src = remote;
            img.alt = b.filename || 'image';
            img.setAttribute('referrerpolicy', 'no-referrer');
            img.referrerPolicy = 'no-referrer';
            img.title = `${b.filename || 'image'}（外链预览 · 离线转存中）`;
            attachMsgImageClick(img, b.filename, remote, b);
            img.addEventListener('error', () => { img.classList.add('is-load-failed'); });
            box.appendChild(img);
        }
        const badge = document.createElement('span');
        badge.className = 'asset-pending-badge';
        badge.textContent = '离线转存中…';
        box.appendChild(badge);
        return box;
    }

    function toLh3FullResUrl(url) {
        const A = Adapters();
        if (A && typeof A.toLh3FullResUrl === 'function') return A.toLh3FullResUrl(url);
        return typeof url === 'string' ? url : '';
    }

    function ensureRecordBlob(rec, fallbackMime) {
        if (!rec || typeof rec !== 'object' || rec.encoding === 'utf8') return null;
        const mime = rec.mime_type || rec.mime || fallbackMime || 'application/octet-stream';
        if (rec.blob && typeof rec.blob.size === 'number') return rec.blob;
        if (rec.rawBuffer && (rec.rawBuffer.byteLength > 0 || (rec.rawBuffer.buffer && rec.rawBuffer.byteLength > 0))) {
            try { rec.blob = new Blob([rec.rawBuffer], { type: mime }); } catch (_) {}
        }
        if (!rec.blob && typeof rec.data === 'string' && rec.data && typeof atob === 'function') {
            try { rec.blob = new Blob([base64ToUint8Array(rec.data)], { type: mime }); } catch (_) {}
        }
        if (rec.blob) { try { delete rec.rawBuffer; } catch (_) { rec.rawBuffer = null; } }
        return rec.blob || null;
    }

    function hasAssetBinary(rec) {
        if (!rec || rec.encoding === 'utf8' || rec.status === 'failed') return false;
        if (rec.blob && typeof rec.blob.size === 'number' && rec.blob.size > 0) return true;
        if (rec.rawBuffer && (rec.rawBuffer.byteLength > 0 || (rec.rawBuffer.buffer && rec.rawBuffer.byteLength > 0))) return true;
        return Boolean(typeof rec.data === 'string' && rec.data);
    }

    function getEmbeddedImageSrc(rec, fallbackMime) {
        if (!rec || rec.encoding === 'utf8') return rec && rec.encoding === 'utf8' && typeof rec.data === 'string' ? rec.data : '';
        const mime = rec.mime_type || fallbackMime || 'image/png';
        const blob = ensureRecordBlob(rec, mime);
        const curToken = blob || rec.rawBuffer || rec.data;
        if (rec._blobUrl && rec._blobUrlFor && rec._blobUrlFor === curToken) return rec._blobUrl;
        if (rec._blobUrl) revokeEmbeddedBlobUrl(rec);
        const fallback = typeof rec.data === 'string' && rec.data ? ('data:' + mime + ';base64,' + rec.data) : '';
        if (!blob || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return fallback;
        try {
            const u = URL.createObjectURL(blob);
            if (typeof u !== 'string' || !u) return fallback;
            Object.defineProperty(rec, '_blobUrl', { value: u, writable: true, configurable: true, enumerable: false });
            Object.defineProperty(rec, '_blobUrlFor', { value: curToken || rec.blob, writable: true, configurable: true, enumerable: false });
            return u;
        } catch (_) {
            return fallback;
        }
    }

    function revokeEmbeddedBlobUrl(rec) {
        if (!rec) return;
        try { delete rec._blobUrlFor; } catch (_) { rec._blobUrlFor = null; }
        if (typeof rec._blobUrl !== 'string' || !rec._blobUrl) return;
        const u = rec._blobUrl;
        try { delete rec._blobUrl; } catch (_) { rec._blobUrl = ''; }
        try { if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(u); } catch (_) {}
    }

    function revokeConversationsBlobUrls(convs) {
        for (const c of convs || []) {
            if (!c || !c.assets) continue;
            for (const rec of Object.values(c.assets)) revokeEmbeddedBlobUrl(rec);
        }
    }

    let streamPrioritizeObserver = null;
    let lastPrioritizeKey = '';

    function resolveOpenerTargetOrigin() {
        if (state.openerOrigin) return state.openerOrigin;
        if (document.referrer) { try { return new URL(document.referrer).origin; } catch (_) {} }
        return '';
    }

    function collectPendingImageIdsInContainer(rootEl) {
        const conv = currentConv();
        if (!rootEl || !conv || !rootEl.querySelectorAll) return [];
        const ids = [];
        const seen = new Set();
        const addId = (aid) => {
            if (!aid || seen.has(aid)) return;
            const rec = conv.assets ? conv.assets[aid] : null;
            const b = findBlockForAsset(conv, aid);
            const isImg = (b && b.type === 'image') || (rec && String(rec.mime_type || '').startsWith('image/'));
            const st = rec && rec.status ? rec.status : (b && b.status ? b.status : '');
            if (isImg && st === 'pending') { seen.add(aid); ids.push(aid); }
        };
        if (rootEl.matches && rootEl.matches('[data-asset-slot]')) addId(rootEl.dataset.assetSlot);
        rootEl.querySelectorAll('[data-asset-slot]').forEach((slot) => addId(slot.dataset.assetSlot));
        rootEl.querySelectorAll('.asset-pending-image[data-pending-asset]').forEach((box) => addId(box.dataset.pendingAsset));
        return ids;
    }

    function sendPrioritizeAssetIds(ids) {
        if (!state.activeSessionId || !Array.isArray(ids)) return false;
        const clean = [];
        const seen = new Set();
        for (const id of ids) { const s = String(id || ''); if (s && !seen.has(s)) { seen.add(s); clean.push(s); } }
        if (!clean.length) return false;
        const key = `${state.activeSessionId}:${clean.join(',')}`;
        if (key === lastPrioritizeKey) return false;
        if (!hasLiveSourceSession()) return false;
        if (sendToSourceSession({ type: 'LOOMINARY_PRIORITIZE_ASSETS', sessionId: state.activeSessionId, assetIds: clean })) {
            lastPrioritizeKey = key;
            return true;
        }
        return false;
    }

    function requestPrioritizeForContainer(rootEl) {
        return sendPrioritizeAssetIds(collectPendingImageIdsInContainer(rootEl));
    }

    function setupStreamPrioritizeObserver(streamRoot) {
        if (streamPrioritizeObserver) { streamPrioritizeObserver.disconnect(); streamPrioritizeObserver = null; }
        if (!streamRoot) return;
        const IO = root.IntersectionObserver;
        const items = streamRoot.querySelectorAll('.stream-item');
        if (typeof IO === 'function') {
            streamPrioritizeObserver = new IO((entries) => {
                for (const entry of entries || []) {
                    if (entry && entry.isIntersecting && entry.target) requestPrioritizeForContainer(entry.target);
                }
            }, { root: $('reading-pane') || null, rootMargin: '300px 0px' });
            items.forEach((it) => streamPrioritizeObserver.observe(it));
        } else {
            requestPrioritizeForContainer(streamRoot);
        }
    }

    function buildMediaBlockInner(conv, b) {
        const rec = b.assetId && conv.assets ? conv.assets[b.assetId] : null;
        const status = b.status || rec?.status || '';
        if (b.type === 'image' && (status === 'pending' || rec?.status === 'pending')) {
            return buildPendingImageElement(conv, b, rec);
        }
        if (b.type === 'attachment' && (status === 'pending' || rec?.status === 'pending')) {
            return buildAttachmentCardElement(b, rec, false);
        }
        if (b.type === 'image') {
            if (rec && hasAssetBinary(rec) && !b.failed) {
                const box = document.createElement('div');
                box.className = 'media-block';
                const img = document.createElement('img');
                img.className = 'msg-image';
                img.src = rec.encoding === 'utf8' ? rec.data : getEmbeddedImageSrc(rec, b.mimeType);
                img.alt = b.filename || 'image';
                img.setAttribute('loading', 'lazy');
                img.loading = 'lazy';
                img.setAttribute('referrerpolicy', 'no-referrer');
                img.referrerPolicy = 'no-referrer';
                img.addEventListener('click', (e) => { e.stopPropagation(); openLightbox(img.src, { caption: b.filename || '', origUrl: b.remoteUrl || img.src, assetId: b.assetId || '', block: b }); });
                const cap = document.createElement('div');
                cap.className = 'media-caption';
                cap.textContent = b.filename || 'image';
                box.appendChild(img);
                box.appendChild(cap);
                return box;
            } else if (status !== 'skipped' && rec?.status !== 'skipped' && isSafeHttpUrl(b.remoteUrl || rec?.remote_url) && !isCrossSiteGeminiPrivatePendingUrl(b.remoteUrl || rec?.remote_url)) {
                const remote = b.remoteUrl || rec?.remote_url;
                const box = document.createElement('div');
                box.className = 'media-block media-block-online';
                const img = document.createElement('img');
                img.className = 'msg-image';
                img.src = remote;
                img.alt = b.filename || 'image';
                img.setAttribute('loading', 'lazy');
                img.loading = 'lazy';
                img.setAttribute('referrerpolicy', 'no-referrer');
                img.referrerPolicy = 'no-referrer';
                img.addEventListener('click', (e) => { e.stopPropagation(); openLightbox(img.src, { caption: b.filename || '', origUrl: remote, assetId: b.assetId || '', block: b }); });
                const cap = document.createElement('div');
                cap.className = 'media-caption';
                cap.appendChild(document.createTextNode(`${b.filename || 'image'}（在线原图，未离线内嵌）`));
                if (b.assetId) {
                    const aid = b.assetId;
                    const retryBtn = document.createElement('button');
                    retryBtn.type = 'button';
                    retryBtn.className = 'btn btn-small media-inline-retry-btn';
                    const alreadyRetrying = state.retryingAssetIds.has(aid);
                    retryBtn.textContent = alreadyRetrying ? '重试中…' : '重试离线内嵌';
                    retryBtn.disabled = alreadyRetrying;
                    retryBtn.addEventListener('click', (e) => {
                        e.stopPropagation();
                        if (retryAssetInBackground(aid)) {
                            retryBtn.textContent = '重试中…';
                            retryBtn.disabled = true;
                        }
                    });
                    cap.appendChild(retryBtn);
                }
                img.addEventListener('error', () => {
                    box.textContent = '';
                    box.appendChild(buildAttachmentCardElement(b, rec, true));
                });
                box.appendChild(img);
                box.appendChild(cap);
                return box;
            }
            return buildAttachmentCardElement(b, rec, true);
        }
        return buildAttachmentCardElement(b, rec, false);
    }

    function buildMediaSlotElement(conv, b) {
        const slot = document.createElement('div');
        slot.className = 'media-slot';
        if (b.assetId) slot.dataset.assetSlot = b.assetId;
        slot.appendChild(buildMediaBlockInner(conv, b));
        return slot;
    }

    function findBlockForAsset(conv, assetId) {
        if (!conv || !conv.nodesById) return null;
        for (const node of conv.nodesById.values()) {
            for (const b of node.blocks || []) {
                if (b && b.assetId === assetId) return b;
            }
        }
        return null;
    }

    function patchAssetSlotsInDom(conv, assetId) {
        const pane = $('reading-pane');
        if (!pane || !conv) return;
        const b = findBlockForAsset(conv, assetId);
        const rec = conv.assets ? conv.assets[assetId] : null;
        const fallbackBlock = b || {
            type: rec && Adapters().isImageMime(rec.mime_type, rec.filename) ? 'image' : 'attachment',
            assetId, filename: rec?.filename || 'attachment', mimeType: rec?.mime_type || '', status: rec?.status || ''
        };
        const slots = pane.querySelectorAll(`[data-asset-slot="${cssEscape(assetId)}"]`);
        slots.forEach((slot) => { slot.replaceChildren(buildMediaBlockInner(conv, fallbackBlock)); });
    }

    function renderInlineSafeInto(el, mdText) {
        const doc = el.ownerDocument || document;
        el.textContent = '';
        const text = String(mdText || '');
        if (!text.trim()) return;
        if (typeof root.marked !== 'undefined' && typeof root.DOMPurify !== 'undefined') {
            try {
                const html = extractMarkColorsToDataAttr(root.marked.parseInline(text.replace(/\n+/g, ' '), { gfm: true }));
                el.innerHTML = root.DOMPurify.sanitize(html, {
                    USE_PROFILES: { html: true },
                    ADD_TAGS: ['mark'],
                    ADD_ATTR: ['data-color', 'data-hl-id', 'data-note'],
                    FORBID_TAGS: ['style', 'form', 'input', 'iframe', 'object', 'embed'],
                    FORBID_ATTR: ['style']
                });
                el.querySelectorAll('a').forEach((a) => {
                    const href = a.getAttribute('href') || '';
                    if (!/^https?:/i.test(href)) a.removeAttribute('href');
                    a.setAttribute('target', '_blank');
                    a.setAttribute('rel', 'noopener noreferrer');
                    a.addEventListener('click', (e) => e.stopPropagation());
                });
                return;
            } catch (_) {}
        }
        el.textContent = text;
    }

    function attachThumbFallback(img, thumbUrl, origUrl) {
        let fellBack = false;
        img.addEventListener('error', () => {
            if (fellBack || !origUrl) return;
            fellBack = true;
            img.src = origUrl;
        });
        img.src = thumbUrl || origUrl;
    }

    function buildCarouselBlockElement(b) {
        const box = document.createElement('div');
        box.className = 'media-block gem-carousel';
        const items = Array.isArray(b.items) ? b.items : [];

        const head = document.createElement('div');
        head.className = 'gem-carousel-head';
        const title = document.createElement('span');
        title.className = 'gem-carousel-title';
        title.textContent = `横向轮播 · ${items.length} 张`;
        const nav = document.createElement('span');
        nav.className = 'gem-carousel-nav';
        const prevBtn = document.createElement('button');
        prevBtn.type = 'button';
        prevBtn.className = 'gem-carousel-nav-btn carousel-prev';
        prevBtn.setAttribute('aria-label', '上一组图片');
        prevBtn.textContent = '‹';
        const nextBtn = document.createElement('button');
        nextBtn.type = 'button';
        nextBtn.className = 'gem-carousel-nav-btn carousel-next';
        nextBtn.setAttribute('aria-label', '下一组图片');
        nextBtn.textContent = '›';
        nav.appendChild(prevBtn);
        nav.appendChild(nextBtn);
        head.appendChild(title);
        head.appendChild(nav);
        box.appendChild(head);

        const track = document.createElement('div');
        track.className = 'gem-carousel-track';
        const updateNav = () => {
            const cw = track.clientWidth, sw = track.scrollWidth;
            if (!cw || !sw || sw <= cw + 2) {
                prevBtn.hidden = sw > 0 && sw <= cw + 2;
                nextBtn.hidden = prevBtn.hidden;
                return;
            }
            prevBtn.hidden = track.scrollLeft <= 2;
            nextBtn.hidden = track.scrollLeft + cw >= sw - 4;
        };
        const scrollByPage = (dir) => {
            const step = Math.max(240, (track.clientWidth || 600) * 0.8);
            if (typeof track.scrollBy === 'function') track.scrollBy({ left: dir * step, behavior: 'smooth' });
            else track.scrollLeft += dir * step;
        };
        prevBtn.addEventListener('click', () => scrollByPage(-1));
        nextBtn.addEventListener('click', () => scrollByPage(1));
        track.addEventListener('scroll', updateNav);
        wireWheelCycle(box, {
            key: 'carousel',
            freeStep: true,
            onStep: (dir) => {
                const cw = track.clientWidth || 0, sw = track.scrollWidth || 0;
                if (sw > cw + 2) {
                    if (dir < 0 && track.scrollLeft <= 2) return;
                    if (dir > 0 && track.scrollLeft + cw >= sw - 4) return;
                }
                scrollByPage(dir);
            }
        });

        for (const it of items) {
            const card = document.createElement('div');
            card.className = 'gem-carousel-item';
            const imgBtn = document.createElement('button');
            imgBtn.type = 'button';
            imgBtn.className = 'gem-carousel-img-btn';
            const img = document.createElement('img');
            img.alt = it.alt || it.caption || 'image';
            img.loading = 'lazy';
            img.referrerPolicy = 'no-referrer';
            attachThumbFallback(img, it.thumbUrl, it.url);
            imgBtn.appendChild(img);
            imgBtn.addEventListener('click', () => openLightbox(it.url, { caption: it.caption || it.alt || '', page: it.page || '', origUrl: it.url }));
            card.appendChild(imgBtn);

            const cap = document.createElement('div');
            cap.className = 'gem-carousel-cap';
            const capText = document.createElement('span');
            capText.className = 'gem-carousel-cap-text';
            capText.textContent = it.caption || it.alt || '';
            cap.appendChild(capText);
            if (it.page && isSafeHttpUrl(it.page)) {
                const a = document.createElement('a');
                a.href = it.page;
                a.target = '_blank';
                a.rel = 'noopener noreferrer';
                a.textContent = it.site || '来源';
                a.title = it.site || it.page;
                a.addEventListener('click', (e) => e.stopPropagation());
                cap.appendChild(a);
            }
            card.appendChild(cap);
            track.appendChild(card);
        }
        box.appendChild(track);
        updateNav();
        setTimeout(updateNav, 0);
        return box;
    }

    function buildTimelineBlockElement(b) {
        const box = document.createElement('div');
        box.className = 'media-block gem-timeline';
        for (const it of (b.items || [])) {
            const row = document.createElement('div');
            row.className = 'gem-timeline-item';
            const time = document.createElement('span');
            time.className = 'gem-timeline-time';
            time.textContent = it.time || '时间';
            const rail = document.createElement('div');
            rail.className = 'gem-timeline-rail';
            const bodyWrap = document.createElement('div');
            bodyWrap.className = 'gem-timeline-body-wrap';
            const title = document.createElement('div');
            title.className = 'gem-timeline-title';
            renderInlineSafeInto(title, it.title || '');
            bodyWrap.appendChild(title);
            if (it.body) {
                const body = document.createElement('div');
                body.className = 'gem-timeline-body';
                renderInlineSafeInto(body, it.body);
                bodyWrap.appendChild(body);
            }
            row.appendChild(time);
            row.appendChild(rail);
            row.appendChild(bodyWrap);
            box.appendChild(row);
        }
        return box;
    }

    function buildSequenceBlockElement(b) {
        const box = document.createElement('div');
        box.className = 'media-block gem-sequence';
        (b.items || []).forEach((it, idx) => {
            const row = document.createElement('div');
            row.className = 'gem-seq-item';
            const rail = document.createElement('div');
            rail.className = 'gem-seq-rail';
            const num = document.createElement('span');
            num.className = 'gem-seq-num';
            num.textContent = String(idx + 1);
            rail.appendChild(num);
            const body = document.createElement('div');
            body.className = 'gem-seq-body';
            const title = document.createElement('div');
            title.className = 'gem-seq-title';
            renderInlineSafeInto(title, it.title || '');
            body.appendChild(title);
            if (it.subtitle) {
                const sub = document.createElement('div');
                sub.className = 'gem-seq-subtitle';
                renderInlineSafeInto(sub, it.subtitle);
                body.appendChild(sub);
            }
            if (it.body) {
                const content = document.createElement('div');
                content.className = 'gem-seq-content';
                renderInlineSafeInto(content, it.body);
                body.appendChild(content);
            }
            row.appendChild(rail);
            row.appendChild(body);
            box.appendChild(row);
        });
        return box;
    }

    function renderSingleNonTextBlock(container, conv, b) {
        if (b.type === 'image' || b.type === 'attachment') {
            container.appendChild(buildMediaSlotElement(conv, b));
        } else if (b.type === 'artifact') {
            container.appendChild(buildArtifactCardElement(b, conv));
        } else if (b.type === 'code_exec') {
            container.appendChild(buildCodeExecCardElement(b));
        } else if (b.type === 'carousel') {
            container.appendChild(buildCarouselBlockElement(b));
        } else if (b.type === 'timeline') {
            container.appendChild(buildTimelineBlockElement(b));
        } else if (b.type === 'sequence') {
            container.appendChild(buildSequenceBlockElement(b));
        }
    }

    function decodeEmbeddedTextRecord(rec) {
        if (!rec || typeof rec.data !== 'string') return '';
        return rec.encoding === 'utf8' ? rec.data : new TextDecoder('utf-8').decode(base64ToUint8Array(rec.data));
    }

    function renderOrderedContentBlocks(container, conv, node) {
        const blocks = Array.isArray(node.blocks) ? node.blocks : [];
        const meta = node.metadataRef || (node.rawRef && node.rawRef.metadata) || null;
        const textBuf = [];
        const imageBlocks = [];
        const attachBlocks = [];
        const otherBlocks = [];
        const seenArtIds = new Set();

        for (const b of blocks) {
            if (!b) continue;
            if (b.type === 'text' || b.type === 'commentary') textBuf.push(b);
            else if (b.type === 'image') imageBlocks.push(b);
            else if (b.type === 'attachment') attachBlocks.push(b);
            else if (['artifact', 'code_exec', 'carousel', 'timeline', 'sequence'].includes(b.type)) {
                if (b.type === 'artifact') {
                    if (seenArtIds.has(b.artifactId)) continue;
                    seenArtIds.add(b.artifactId);
                }
                otherBlocks.push(b);
            }
        }

        if (textBuf.length) {
            const rawRun = textBuf.map((b) => (b.rawText !== undefined ? b.rawText : b.text)).filter((s) => typeof s === 'string' && s.trim()).join('\n\n');
            const md = rawRun.trim() ? Normalizer().normalizeMarkdown(rawRun, {
                metadata: meta,
                citationMode: 'links',
                fallbackMarkdown: node.fallbackMarkdown || ''
            }) : '';
            if (md.trim()) {
                const mdDiv = document.createElement('div');
                mdDiv.className = 'md-content';
                renderMarkdownSafeInto(mdDiv, md);
                container.appendChild(mdDiv);
            }
        }

        if (attachBlocks.length) {
            const strip = document.createElement('div');
            strip.className = 'msg-file-strip';
            const previewHost = document.createElement('div');
            previewHost.className = 'file-chip-preview-host attachment-text-preview';
            previewHost.hidden = true;
            previewHost.dataset.openKey = '';

            attachBlocks.forEach((b, idx) => {
                const slot = buildMediaSlotElement(conv, b);
                const nameEl = slot.querySelector('.attachment-name');
                if (nameEl) nameEl.dataset.previewIdx = String(idx);
                strip.appendChild(slot);
            });

            const togglePreview = (nameEl) => {
                if (!nameEl || !strip.contains(nameEl)) return;
                const idx = Number(nameEl.dataset.previewIdx);
                const b = attachBlocks[idx];
                if (!b) return;
                const key = b.assetId || `idx_${idx}`;
                strip.querySelectorAll('.file-chip-name.is-preview-open').forEach((el) => el.classList.remove('is-preview-open'));
                if (!previewHost.hidden && previewHost.dataset.openKey === key) {
                    previewHost.hidden = true;
                    previewHost.textContent = '';
                    previewHost.dataset.openKey = '';
                    return;
                }
                const rec = b.assetId && conv.assets ? conv.assets[b.assetId] : null;
                previewHost.textContent = '';
                const pre = document.createElement('pre');
                pre.className = 'raw-original-text';
                try { pre.textContent = rec && rec.data ? decodeEmbeddedTextRecord(rec) : (b.content || '（暂无内嵌文本内容）'); }
                catch (_) { pre.textContent = '（文本解码失败）'; }
                previewHost.appendChild(pre);
                previewHost.dataset.openKey = key;
                previewHost.hidden = false;
                nameEl.classList.add('is-preview-open');
            };
            strip.addEventListener('click', (e) => {
                const nameEl = e.target && e.target.closest ? e.target.closest('.file-chip-name.is-text-previewable') : null;
                if (nameEl) { e.stopPropagation(); togglePreview(nameEl); }
            });
            strip.addEventListener('keydown', (e) => {
                if (e.key !== 'Enter' && e.key !== ' ' && e.key !== 'Spacebar') return;
                const nameEl = e.target && e.target.closest ? e.target.closest('.file-chip-name.is-text-previewable') : null;
                if (nameEl) { e.preventDefault(); e.stopPropagation(); togglePreview(nameEl); }
            });

            container.appendChild(strip);
            container.appendChild(previewHost);
        }

        if (imageBlocks.length) {
            const gal = document.createElement('div');
            gal.className = 'msg-image-gallery';
            gal.dataset.count = imageBlocks.length === 1 ? '1' : (imageBlocks.length === 2 ? '2' : 'many');
            for (const b of imageBlocks) gal.appendChild(buildMediaSlotElement(conv, b));
            container.appendChild(gal);
        }

        for (const b of otherBlocks) renderSingleNonTextBlock(container, conv, b);

        if (!container.children.length) {
            const md = getCleanedText(conv, node);
            if (md && md.trim()) {
                const mdDiv = document.createElement('div');
                mdDiv.className = 'md-content';
                renderMarkdownSafeInto(mdDiv, md);
                container.appendChild(mdDiv);
            } else {
                const p = document.createElement('p');
                p.className = 'muted-note';
                p.textContent = '该消息无文本正文。';
                container.appendChild(p);
            }
        }
    }

    function blocksSomeSubagent(blocks) {
        return Array.isArray(blocks) && blocks.some((b) => b && b.type === 'subagent');
    }

    function buildSubagentCardElement(b, index) {
        const det = document.createElement('details');
        det.className = 'subagent-card';
        det.open = true;
        const sum = document.createElement('summary');
        sum.className = 'subagent-summary-row';
        const status = document.createElement('span');
        status.className = 'subagent-status' + (b.completed ? ' done' : '');
        status.textContent = b.completed ? '已完成' : '状态未确认';
        sum.appendChild(status);
        const titleSpan = document.createElement('span');
        titleSpan.textContent = `智能体 ${index} · ${b.title || '子任务'}`;
        sum.appendChild(titleSpan);
        det.appendChild(sum);

        const wrap = document.createElement('div');
        wrap.className = 'subagent-body';
        if (b.subConvId) {
            const idRow = document.createElement('div');
            idRow.className = 'subagent-meta-row';
            idRow.textContent = `子会话 ID：${b.subConvId} `;
            const rawId = String(b.subConvId).replace(/^c_/, '');
            if (/^[0-9a-f]{10,}$/i.test(rawId)) {
                const a = document.createElement('a');
                a.href = `https://gemini.google.com/app/${rawId}`;
                a.target = '_blank';
                a.rel = 'noopener noreferrer';
                a.textContent = '打开子会话';
                idRow.appendChild(a);
            }
            wrap.appendChild(idRow);
        }
        if (b.taskDesc) {
            const td = document.createElement('div');
            td.className = 'subagent-task-desc';
            td.textContent = `子任务要求：${b.taskDesc}`;
            wrap.appendChild(td);
        }
        if (Array.isArray(b.bullets) && b.bullets.length) {
            const ul = document.createElement('ul');
            ul.className = 'subagent-bullets';
            for (const line of b.bullets) {
                const li = document.createElement('li');
                li.textContent = line;
                ul.appendChild(li);
            }
            wrap.appendChild(ul);
        }
        if (b.summary) {
            const sm = document.createElement('div');
            sm.className = 'subagent-result-summary';
            sm.textContent = `执行摘要：${b.summary}`;
            wrap.appendChild(sm);
        }
        if (Array.isArray(b.actions) && b.actions.length) {
            const tr = document.createElement('details');
            tr.className = 'subagent-trace';
            const s = document.createElement('summary');
            s.textContent = `搜索与工具轨迹（${b.actions.length} 条）`;
            tr.appendChild(s);
            const ul = document.createElement('ul');
            for (const a of b.actions) {
                const li = document.createElement('li');
                li.textContent = a.tool && a.tool !== a.label ? `${a.tool}：${a.label}` : a.label;
                ul.appendChild(li);
            }
            tr.appendChild(ul);
            wrap.appendChild(tr);
        }
        det.appendChild(wrap);
        return det;
    }

    function buildProcessStepsList(conv, procIds) {
        const list = document.createElement('div');
        list.className = 'process-list';
        if (!procIds.length) {
            const p = document.createElement('div');
            p.className = 'muted-note';
            p.textContent = '这条消息没有关联的内部思考或工具步骤。';
            list.appendChild(p);
            return list;
        }

        procIds.forEach((pid, idx) => {
            const pn = conv.nodesById.get(pid);
            if (!pn) return;
            const card = document.createElement('div');
            card.className = 'step-card step-item';

            const head = document.createElement('div');
            head.className = 'step-header';
            const isComm = pn.kind === 'commentary' || pn.isCommentary;
            const hasSubagentBlocks = blocksSomeSubagent(pn.blocks);
            const kindName = isComm ? '检索前过渡短句'
                : hasSubagentBlocks ? '子智能体执行摘要'
                : pn.kind === 'thinking' ? '思考摘要'
                : pn.kind === 'tool_call' ? (pn.recipient ? `工具调用 · ${pn.recipient}` : '工具调用')
                : pn.kind === 'tool_result' ? `工具返回 · ${pn.authorName || pn.recipient || 'tool'}`
                : pn.kind === 'web_search' ? '搜索 / 浏览'
                : pn.kind === 'artifact' ? 'Canvas / 产物'
                : '内部步骤';
            head.textContent = `${kindName}`;
            const ix = document.createElement('span');
            ix.className = 'step-index';
            ix.textContent = `第 ${idx + 1} 步`;
            head.insertBefore(ix, head.firstChild);
            ix.textContent = `第 ${idx + 1} 步 · `;
            card.appendChild(head);

            const body = document.createElement('div');
            body.className = 'step-body';
            const blocks = pn.blocks || [];
            if (isComm) {
                const mdDiv = document.createElement('div');
                mdDiv.className = 'md-content';
                renderMarkdownSafeInto(mdDiv, getCleanedText(conv, pn) || pn.rawText || '');
                body.appendChild(mdDiv);
            }

            for (const b of blocks) {
                if (b.type === 'thinking') {
                    const mdDiv = document.createElement('div');
                    mdDiv.className = 'md-content';
                    const clean = Normalizer().normalizeMarkdown(b.text || '', { citationMode: 'links' });
                    renderMarkdownSafeInto(mdDiv, clean);
                    body.appendChild(mdDiv);
                } else if (b.type === 'subagent') {
                    body.appendChild(buildSubagentCardElement(b, body.querySelectorAll('.subagent-card').length + 1));
                } else if (b.type === 'tool_call') {
                    const pre = document.createElement('pre');
                    pre.className = 'raw-original-text';
                    const nm = b.name ? String(b.name) : '';
                    const inp = b.input !== undefined && b.input !== null ? String(b.input) : '';
                    pre.textContent = nm && inp && !inp.includes(nm) ? `${nm}：${inp}` : (inp || nm);
                    body.appendChild(pre);
                } else if (b.type === 'tool_result') {
                    const pre = document.createElement('pre');
                    pre.className = 'raw-original-text';
                    pre.textContent = b.text || '';
                    body.appendChild(pre);
                } else if (b.type === 'web_search') {
                    const mdDiv = document.createElement('div');
                    mdDiv.className = 'md-content';
                    const links = (b.sources || []).map((s) => `- [${s.title}](${s.url})`).join('\n');
                    renderMarkdownSafeInto(mdDiv, `${b.query ? '**查询：** ' + b.query + '\n\n' : ''}${links || b.text || '（搜索展示块）'}`);
                    body.appendChild(mdDiv);
                } else if (b.type === 'artifact') {
                    const pre = document.createElement('pre');
                    pre.className = 'raw-original-text';
                    pre.textContent = b.content || '';
                    body.appendChild(pre);
                }
            }
            if (!body.children.length) {
                const p = document.createElement('div');
                p.className = 'muted-note';
                p.textContent = '（无文本负载）';
                body.appendChild(p);
            }
            card.appendChild(body);
            list.appendChild(card);
        });
        return list;
    }

    function renderStreamView(pane, conv) {
        const ui = getConvUi(conv);
        const wrap = document.createElement('div');
        wrap.className = 'stream-container';
        wrap.appendChild(createReadingHandles());
        const pathIds = Adapters().getActivePathIds(conv, ui.branchSelection);
        const nodes = pathIds.map((id) => conv.nodesById.get(id)).filter((n) =>
            n && !n.isHidden && !Adapters().PROCESS_KINDS.has(n.kind) &&
            !(Builder().isFoldedCommentary && Builder().isFoldedCommentary(conv, n, state.settings.commentaryMode))
        );

        nodes.forEach((node, idx) => {
            const marks = getMsgMarkFlags(conv, node.id);
            const art = document.createElement('article');
            art.className = 'stream-item' + (node.id === state.selectedNodeId ? ' selected' : '') + (marks.deleted ? ' is-deleted' : '');
            art.dataset.nodeId = node.id;

            const head = document.createElement('div');
            head.className = 'stream-item-head';
            const meta = document.createElement('div');
            meta.className = 'detail-title-meta';
            const pill = document.createElement('span');
            pill.className = 'role-pill detail-role ' + rolePillClass(node);
            pill.textContent = roleLabel(node, conv);
            meta.appendChild(pill);

            const numSpan = document.createElement('span');
            numSpan.className = 'detail-seq';
            numSpan.textContent = '#' + (idx + 1);
            meta.appendChild(numSpan);

            const schedBadge = makeScheduledTaskBadge(node);
            if (schedBadge) meta.appendChild(schedBadge);
            appendNodeTimeAndModel(meta, conv, node);

            const bs = makeBranchSwitcher(conv, node, 'detail');
            if (bs) meta.appendChild(bs);
            const procUi = buildNodeProcessToggle(conv, node);
            if (procUi) meta.appendChild(procUi.btn);
            head.appendChild(meta);

            const spacer = document.createElement('span');
            spacer.className = 'stream-head-spacer';
            head.appendChild(spacer);

            head.appendChild(buildMarkButtons(conv, node, true));

            const detailBtn = document.createElement('button');
            detailBtn.type = 'button';
            detailBtn.className = 'btn btn-small';
            detailBtn.textContent = '单条详情';
            detailBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                switchViewMode('detail', node.id);
            });

            const actions = document.createElement('span');
            actions.className = 'stream-item-actions';
            actions.appendChild(makeCopyNodeButton(conv, node));
            actions.appendChild(detailBtn);
            head.appendChild(actions);

            const checkLabel = document.createElement('label');
            checkLabel.className = 'check-inline';
            checkLabel.addEventListener('click', (e) => e.stopPropagation());
            const cb = makeCheckbox(isChecked(node), (v) => handleNodeCheckboxChange(conv, node, v));
            cb.className = 'detail-check';
            checkLabel.appendChild(cb);
            checkLabel.appendChild(document.createTextNode('纳入导出'));
            head.appendChild(checkLabel);
            head.addEventListener('click', () => {
                state.selectedNodeId = node.id;
                updateStreamSelection(false);
                highlightLeftSelection();
            });
            art.appendChild(head);

            if (procUi) art.appendChild(procUi.drawer);

            if (getMsgMarkFlags(conv, node.id).deleted) {
                art.classList.add('is-marked-deleted');
                const delWrap = document.createElement('details');
                delWrap.className = 'deleted-content-details';
                const sum = document.createElement('summary');
                sum.textContent = '已标删除 · 默认不导出（点击展开正文）';
                delWrap.appendChild(sum);
                const inner = document.createElement('div');
                inner.className = 'stream-item-body';
                renderNodeBodyForCurrentView(inner, conv, node);
                delWrap.appendChild(inner);
                art.appendChild(delWrap);
            } else {
                const bodyWrap = document.createElement('div');
                bodyWrap.className = 'stream-item-body';
                renderNodeBodyForCurrentView(bodyWrap, conv, node);
                art.appendChild(bodyWrap);
            }
            wrap.appendChild(art);
        });
        pane.appendChild(wrap);
        setupStreamPrioritizeObserver(wrap);
    }

    let streamScrollIgnoreUntil = 0;
    let streamPaneScrollRaf = 0;

    function updateStreamSelection(scrollToSelected) {
        const pane = $('reading-pane');
        pane.querySelectorAll('.stream-item').forEach((el) => {
            el.classList.toggle('selected', el.dataset.nodeId === state.selectedNodeId);
        });
        if (scrollToSelected) {
            streamScrollIgnoreUntil = Date.now() + 450;
            const target = pane.querySelector(`.stream-item[data-node-id="${cssEscape(state.selectedNodeId)}"]`);
            if (target && typeof target.scrollIntoView === 'function') target.scrollIntoView({ block: 'start', behavior: 'smooth' });
        }
    }

    function syncStreamSelectionFromScrollPosition(pane) {
        if (!pane || state.viewMode !== 'stream') return;
        const items = Array.from(pane.querySelectorAll('.stream-item[data-node-id]'));
        if (!items.length) return;
        const paneRect = pane.getBoundingClientRect();
        const lineY = paneRect.top + (paneRect.height || pane.clientHeight || 0) * 0.3;
        let chosen = null;
        for (const el of items) {
            const r = el.getBoundingClientRect();
            if (r.top <= lineY && r.bottom > lineY) { chosen = el; break; }
            if (!chosen && r.bottom > lineY) chosen = el;
        }
        if (!chosen) chosen = items[items.length - 1];
        const id = chosen.dataset.nodeId;
        if (!id || id === state.selectedNodeId) return;
        state.selectedNodeId = id;
        updateStreamSelection(false);
        highlightLeftSelection();
        scrollSelectedLeftRowToCenter();
    }

    let viewSwitchSeq = 0;
    let cancelActiveAnchorAdjust = null;

    function findTopVisibleStreamNodeId(pane) {
        if (!pane) return null;
        const items = pane.querySelectorAll('.stream-item[data-node-id]');
        if (!items.length) return null;
        const paneRect = pane.getBoundingClientRect();
        const threshold = paneRect.top + 64;
        let best = null, bestTop = Infinity, sawNonZero = false;
        for (const el of items) {
            const r = el.getBoundingClientRect();
            if (r.top !== 0 || r.bottom !== 0 || r.height !== 0) sawNonZero = true;
            if (r.bottom > threshold && r.top < bestTop) { bestTop = r.top; best = el.dataset.nodeId; }
        }
        if (!sawNonZero) return state.selectedNodeId || items[0].dataset.nodeId || null;
        return best || state.selectedNodeId || items[0].dataset.nodeId || null;
    }

    function scrollStreamItemToTop(pane, item) {
        if (!pane || !item) return;
        const pRect = pane.getBoundingClientRect();
        const iRect = item.getBoundingClientRect();
        pane.scrollTop = Math.max(0, pane.scrollTop + (iRect.top - pRect.top) - 16);
    }

    function switchViewMode(nextMode, explicitAnchorId) {
        const mode = nextMode === 'stream' ? 'stream' : 'detail';
        lsSet(LS_KEYS.viewMode, mode);
        if (mode === state.viewMode) return;
        const conv = currentConv();
        const pane = $('reading-pane');
        if (!conv || !pane) return;

        let anchorId = explicitAnchorId || null;
        if (!anchorId) {
            if (state.viewMode === 'stream' && mode === 'detail') anchorId = findTopVisibleStreamNodeId(pane) || state.selectedNodeId;
            else anchorId = state.selectedNodeId;
        }
        state.viewMode = mode;
        if (anchorId && conv.nodesById.has(anchorId)) state.selectedNodeId = anchorId;

        renderLeftHeader(conv);
        highlightLeftSelection();
        renderReadingPane();

        if (state.selectedNodeId) scrollSelectedLeftRowToCenter();

        let anchorEl = null;
        if (mode === 'stream') {
            streamScrollIgnoreUntil = Date.now() + 450;
            anchorEl = pane.querySelector(`.stream-item[data-node-id="${cssEscape(state.selectedNodeId)}"]`) || pane.querySelector('.stream-item');
            updateStreamSelection(false);
            if (anchorEl) scrollStreamItemToTop(pane, anchorEl);
        } else {
            pane.scrollTop = 0;
            anchorEl = pane.querySelector('.detail-container') || pane.firstElementChild;
        }

        if (mode === 'stream' && anchorEl) {
            anchorEl.classList.add('anchor-pulse');
            setTimeout(() => { if (anchorEl.classList) anchorEl.classList.remove('anchor-pulse'); }, 950);
        }

        // Short rAF settling corrections for late image/layout sizing; aborted immediately on any user input.
        if (cancelActiveAnchorAdjust) cancelActiveAnchorAdjust();
        const seq = ++viewSwitchSeq;
        const intentEvents = ['wheel', 'touchstart', 'pointerdown', 'keydown'];
        let rafIds = [];
        let stopped = false;
        const removeIntentListeners = () => {
            for (const t of intentEvents) window.removeEventListener(t, onUserIntent, true);
        };
        const stopAdjust = () => {
            if (stopped) return;
            stopped = true;
            removeIntentListeners();
            for (const id of rafIds) {
                if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(id);
            }
            rafIds = [];
            if (cancelActiveAnchorAdjust === stopAdjust) cancelActiveAnchorAdjust = null;
        };
        function onUserIntent() { stopAdjust(); }
        cancelActiveAnchorAdjust = stopAdjust;
        for (const t of intentEvents) window.addEventListener(t, onUserIntent, { capture: true, once: true });

        const streamAnchorId = anchorEl && mode === 'stream' ? anchorEl.dataset.nodeId : null;
        const adjust = () => {
            if (stopped || seq !== viewSwitchSeq) return;
            const curPane = $('reading-pane');
            if (!curPane) { stopAdjust(); return; }
            if (mode === 'stream') {
                const curEl = (streamAnchorId && curPane.querySelector(`.stream-item[data-node-id="${cssEscape(streamAnchorId)}"]`)) || anchorEl;
                if (curEl && curEl.isConnected !== false) scrollStreamItemToTop(curPane, curEl);
            } else curPane.scrollTop = 0;
        };
        if (typeof requestAnimationFrame === 'function') {
            const id1 = requestAnimationFrame(() => {
                adjust();
                const id2 = requestAnimationFrame(() => { adjust(); stopAdjust(); });
                rafIds.push(id2);
            });
            rafIds.push(id1);
        } else {
            stopAdjust();
        }
    }

    // ----- Safe Markdown + Math pipeline -----

    function protectMathSegments(mdText, salt, store) {
        const s = String(mdText || '');
        let out = '', i = 0;

        while (i < s.length) {
            if (s[i] === '\\') {
                out += s.slice(i, i + 2);
                i += 2;
                continue;
            }
            // CommonMark fenced code: anchored at line start (up to 3 leading spaces); backtick fences disallow backtick info.
            if (i === 0 || s[i - 1] === '\n') {
                let lineEnd = s.indexOf('\n', i);
                if (lineEnd === -1) lineEnd = s.length;
                const lineText = s.slice(i, lineEnd);
                const openFence = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(lineText);
                if (openFence && !(openFence[1][0] === '`' && openFence[2].includes('`'))) {
                    const markerChar = openFence[1][0];
                    const minLen = openFence[1].length;
                    let pos = lineEnd < s.length ? lineEnd + 1 : s.length;
                    let closeEnd = s.length;
                    while (pos < s.length) {
                        let nl = s.indexOf('\n', pos);
                        if (nl === -1) nl = s.length;
                        const cl = /^ {0,3}(`+|~+)[ \t]*$/.exec(s.slice(pos, nl));
                        if (cl && cl[1][0] === markerChar && cl[1].length >= minLen) {
                            closeEnd = nl < s.length ? nl + 1 : nl;
                            break;
                        }
                        if (nl >= s.length) break;
                        pos = nl + 1;
                    }
                    out += s.slice(i, closeEnd);
                    i = closeEnd;
                    continue;
                }
            }
            // CommonMark inline code span: exact-length backtick run pairing.
            if (s[i] === '`') {
                let runEnd = i;
                while (runEnd < s.length && s[runEnd] === '`') runEnd++;
                const runLen = runEnd - i;
                let j = runEnd, closeEnd = -1;
                while (j < s.length) {
                    if (s[j] !== '`') { j++; continue; }
                    let k = j;
                    while (k < s.length && s[k] === '`') k++;
                    if (k - j === runLen) { closeEnd = k; break; }
                    j = k;
                }
                if (closeEnd >= 0) {
                    out += s.slice(i, closeEnd);
                    i = closeEnd;
                    continue;
                }
                out += s.slice(i, runEnd);
                i = runEnd;
                continue;
            }
            if (s[i] === '$' && s[i + 1] === '$') {
                let j = i + 2, foundEnd = -1;
                while (j < s.length) {
                    if (s[j] === '\\') { j += 2; continue; }
                    if (s[j] === '$' && s[j + 1] === '$') { foundEnd = j; break; }
                    j++;
                }
                if (foundEnd > i + 2) {
                    const raw = s.slice(i, foundEnd + 2);
                    const idx = store.length;
                    store.push({ display: true, tex: raw.slice(2, -2).trim(), raw });
                    out += `\n\nCAMATH${salt}${idx}X\n\n`;
                    i = foundEnd + 2;
                    continue;
                }
            }
            if (s[i] === '$') {
                const next = s[i + 1];
                if (next && !/[\s$0-9]/.test(next)) {
                    let j = i + 1, foundEnd = -1;
                    while (j < s.length) {
                        if (s[j] === '\\') { j += 2; continue; }
                        if (s[j] === '\n' && s[j + 1] === '\n') break;
                        if (s[j] === '$') {
                            const prev = s[j - 1];
                            if (prev && !/\s/.test(prev)) { foundEnd = j; break; }
                        }
                        j++;
                    }
                    if (foundEnd > i + 1) {
                        const raw = s.slice(i, foundEnd + 1);
                        const idx = store.length;
                        store.push({ display: false, tex: raw.slice(1, -1).trim(), raw });
                        out += `CAMATH${salt}${idx}X`;
                        i = foundEnd + 1;
                        continue;
                    }
                }
            }
            out += s[i];
            i++;
        }
        return out;
    }

    function restoreMathNodes(container, store, salt) {
        const doc = container.ownerDocument || document;
        const re = new RegExp(`CAMATH${salt}(\\d+)X`, 'g');
        const walker = doc.createTreeWalker(container, 4, null);
        const textNodes = [];
        let cur;
        while ((cur = walker.nextNode())) textNodes.push(cur);

        for (const textNode of textNodes) {
            const value = textNode.nodeValue || '';
            if (!value.includes(`CAMATH${salt}`)) continue;
            re.lastIndex = 0;
            const frag = doc.createDocumentFragment();
            let last = 0, m, replacedAny = false;
            while ((m = re.exec(value))) {
                const idx = Number(m[1]);
                if (!Number.isInteger(idx) || idx < 0 || idx >= store.length) continue;
                replacedAny = true;
                if (m.index > last) frag.appendChild(doc.createTextNode(value.slice(last, m.index)));
                const entry = store[idx];
                const span = doc.createElement('span');
                span.className = entry.display ? 'math-display' : 'math-inline';
                span.dataset.tex = entry.raw;
                span.dataset.texInner = String(entry.tex || '').trim();
                span.classList.add('is-tex-copyable');
                span.title = '双击复制 LaTeX 源码（Shift + 双击连带 $ 定界符复制）';
                const katexApi = root.katex;
                let rendered = false;
                if (katexApi && typeof katexApi.renderToString === 'function') {
                    try {
                        span.innerHTML = katexApi.renderToString(entry.tex, {
                            displayMode: entry.display,
                            trust: false,
                            throwOnError: false,
                            strict: 'ignore'
                        });
                        if (span.querySelector('.katex')) rendered = true;
                    } catch (_) { rendered = false; }
                }
                if (rendered) {
                    span.classList.add('katex-mounted');
                } else {
                    span.classList.add('math-source-fallback');
                    span.textContent = entry.raw;
                }
                frag.appendChild(span);
                last = m.index + m[0].length;
            }
            if (!replacedAny) continue;
            if (last < value.length) frag.appendChild(doc.createTextNode(value.slice(last)));
            textNode.parentNode.replaceChild(frag, textNode);
        }
    }

    function looksLikeFullHtmlComponent(codeText) {
        const s = String(codeText || '');
        const lines = s.replace(/\n+$/, '').split('\n').length;
        return /<!\s*doctype\s+html/i.test(s) || /<html[\s>]/i.test(s) || (/<(style|script|svg|canvas)\b/i.test(s) && lines > 15);
    }

    function deriveHtmlDownloadName(codeText) {
        const t = /<title[^>]*>([^<]{1,80})<\/title>/i.exec(String(codeText || ''));
        const base = t ? safeDownloadFileName(t[1].trim(), '') : '';
        return base ? `${base}.html` : 'code-snippet.html';
    }

    function buildCodeBlockBarInto(wrap, pre, codeText, langLabel, opts) {
        const doc = wrap.ownerDocument || document;
        const { withHtmlPreview = false, defaultPreview = false, lineCount = 1, lang = 'code' } = opts || {};
        wrap.classList.add('has-code-bar');
        wrap.dataset.collapsed = 'false';

        const bodyWrap = doc.createElement('div');
        bodyWrap.className = 'code-body';
        let pair = null;
        markCodeWrapTarget(pre);
        const wrapBtn = makeCodeWrapButton('code-bar-wrap-btn');
        if (withHtmlPreview) {
            pair = createHtmlPreviewPair(codeText, defaultPreview ? 'preview' : 'source');
            bodyWrap.appendChild(pair.previewHost);
            bodyWrap.appendChild(pair.sourceHost);
            if (pre.parentNode) pre.parentNode.removeChild(pre);
            wrap.dataset.previewMode = pair.getMode();
        } else {
            bodyWrap.appendChild(pre);
        }

        const bar = doc.createElement('div');
        bar.className = 'code-block-bar';
        const barLeft = doc.createElement('span');
        barLeft.className = 'code-bar-left';
        const labelEl = doc.createElement('span');
        labelEl.className = 'code-bar-label';
        labelEl.textContent = `${langLabel || lang} · ${lineCount} 行`;

        const collapseBtn = makeCardIconBtn('收起 / 展开', CHEVRON_UP_SVG, () => {
            const col = bodyWrap.hidden = !bodyWrap.hidden;
            wrap.dataset.collapsed = String(col);
            collapseBtn.innerHTML = col ? CHEVRON_DOWN_SVG : CHEVRON_UP_SVG;
            collapseBtn.setAttribute('aria-expanded', String(!col));
        }, 'code-collapse-btn');
        collapseBtn.setAttribute('aria-expanded', 'true');
        barLeft.appendChild(collapseBtn);
        barLeft.appendChild(labelEl);
        bar.appendChild(barLeft);
        bar.addEventListener('click', (e) => {
            if (e.target && e.target.closest && e.target.closest('button, input, a')) return;
            const col = bodyWrap.hidden = !bodyWrap.hidden;
            wrap.dataset.collapsed = String(col);
            collapseBtn.innerHTML = col ? CHEVRON_DOWN_SVG : CHEVRON_UP_SVG;
            collapseBtn.setAttribute('aria-expanded', String(!col));
        });

        const actions = doc.createElement('span');
        actions.className = 'card-icon-actions';

        if (withHtmlPreview && pair) {
            const syncPv = () => {
                const m = pair.getMode();
                wrap.dataset.previewMode = m;
                pvBtn.innerHTML = m === 'preview' ? CODE_VIEW_SVG : PREVIEW_SVG;
                pvBtn.title = m === 'preview' ? '预览 / 源码（不渲染）切换（当前预览）' : '预览 / 源码（不渲染）切换（当前源码）';
                pvBtn.setAttribute('aria-label', pvBtn.title);
                pvBtn.setAttribute('aria-pressed', String(m === 'preview'));
            };
            const pvBtn = makeCardIconBtn('', CODE_VIEW_SVG, () => {
                pair.setMode(pair.getMode() === 'preview' ? 'source' : 'preview');
                syncPv();
            }, 'code-preview-toggle');
            actions.appendChild(pvBtn);
            const dlBtn = makeCardIconBtn('下载 HTML', DOWNLOAD_ICON_SVG, () => {
                const fn = deriveHtmlDownloadName(codeText);
                downloadBlob(codeText, fn, 'text/html');
                showToast(`已下载代码：${fn}`);
            }, 'code-download-btn');
            const copyBtn = makeCardIconBtn('复制代码', COPY_BTN_ICON_SVG, () => {
                copyText(codeText).then((ok) => showToast(ok ? '代码已复制' : '复制失败'));
            }, 'code-copy-btn');
            actions.appendChild(wrapBtn);
            actions.appendChild(dlBtn);
            actions.appendChild(copyBtn);
            syncPv();
        } else {
            const copyBtn2 = makeCardIconBtn('复制代码', COPY_BTN_ICON_SVG, () => {
                copyText(pre.textContent || codeText).then((ok) => showToast(ok ? '代码已复制' : '复制失败'));
            }, 'code-copy-btn');
            actions.appendChild(wrapBtn);
            actions.appendChild(copyBtn2);
        }

        bar.appendChild(actions);
        wrap.appendChild(bar);
        wrap.appendChild(bodyWrap);
    }

    function buildMarkdownFenceBlockInto(wrap, pre, codeEl, codeText, lineCount, mdFenceDepth) {
        const doc = wrap.ownerDocument || document;
        const depth = Number.isFinite(mdFenceDepth) ? mdFenceDepth : 0;
        wrap.classList.add('has-code-bar', 'is-md-fence');
        wrap.dataset.collapsed = 'false';

        const bodyWrap = doc.createElement('div');
        bodyWrap.className = 'code-body';

        const previewHost = doc.createElement('div');
        previewHost.className = 'md-fence-preview md-content';
        const sourceHost = doc.createElement('div');
        sourceHost.className = 'md-fence-source-host html-source-host';
        applyPrismHighlight(pre, codeEl, 'markdown', codeText);
        markCodeWrapTarget(pre);
        sourceHost.appendChild(pre);
        bodyWrap.appendChild(previewHost);
        bodyWrap.appendChild(sourceHost);

        let mode = depth >= 1 ? 'source' : 'preview';
        let previewRendered = false;
        const ensurePreviewRendered = () => {
            if (previewRendered) return;
            previewRendered = true;
            renderMarkdownSafeInto(previewHost, codeText, depth + 1);
        };

        const bar = doc.createElement('div');
        bar.className = 'code-block-bar';
        const barLeft = doc.createElement('span');
        barLeft.className = 'code-bar-left';
        const labelEl = doc.createElement('span');
        labelEl.className = 'code-bar-label';
        labelEl.textContent = `markdown · ${lineCount} 行`;

        const collapseBtn = makeCardIconBtn('收起 / 展开', CHEVRON_UP_SVG, () => {
            const col = bodyWrap.hidden = !bodyWrap.hidden;
            wrap.dataset.collapsed = String(col);
            collapseBtn.innerHTML = col ? CHEVRON_DOWN_SVG : CHEVRON_UP_SVG;
            collapseBtn.setAttribute('aria-expanded', String(!col));
        }, 'code-collapse-btn');
        collapseBtn.setAttribute('aria-expanded', 'true');
        barLeft.appendChild(collapseBtn);
        barLeft.appendChild(labelEl);
        bar.appendChild(barLeft);
        bar.addEventListener('click', (e) => {
            if (e.target && e.target.closest && e.target.closest('button, input, a, .md-fence-seg')) return;
            const col = bodyWrap.hidden = !bodyWrap.hidden;
            wrap.dataset.collapsed = String(col);
            collapseBtn.innerHTML = col ? CHEVRON_DOWN_SVG : CHEVRON_UP_SVG;
            collapseBtn.setAttribute('aria-expanded', String(!col));
        });

        const actions = doc.createElement('span');
        actions.className = 'card-icon-actions';
        const seg = doc.createElement('div');
        seg.className = 'seg-group md-fence-seg';
        const segBtns = [];
        for (const m of [{ key: 'preview', label: '渲染' }, { key: 'source', label: '源码' }]) {
            const b = doc.createElement('button');
            b.type = 'button';
            b.className = 'seg-btn';
            b.dataset.mdFenceMode = m.key;
            b.textContent = m.label;
            b.addEventListener('click', (e) => { e.stopPropagation(); setMode(m.key); });
            segBtns.push(b);
            seg.appendChild(b);
        }
        seg.addEventListener('click', (e) => e.stopPropagation());
        wireWheelCycle(seg, {
            key: 'md-fence-mode',
            getCount: () => 2,
            getIndex: () => (mode === 'preview' ? 0 : 1),
            onStep: (dir, nextIdx, curIdx) => { if (nextIdx !== curIdx) setMode(nextIdx === 1 ? 'source' : 'preview'); }
        });
        const wrapBtn = makeCodeWrapButton('code-bar-wrap-btn');
        actions.appendChild(wrapBtn);
        actions.appendChild(seg);
        const copyBtn = makeCardIconBtn('复制 Markdown 源码', COPY_BTN_ICON_SVG, () => {
            copyText(codeText).then(() => showToast('Markdown 源码已复制'));
        }, 'code-copy-btn');
        actions.appendChild(copyBtn);
        bar.appendChild(actions);

        const syncUi = () => {
            wrap.dataset.previewMode = mode;
            wrap.dataset.mdMode = mode;
            previewHost.hidden = mode !== 'preview';
            sourceHost.hidden = mode !== 'source';
            wrapBtn.hidden = mode !== 'source';
            for (const b of segBtns) {
                const on = b.dataset.mdFenceMode === mode;
                b.classList.toggle('active', on);
                b.setAttribute('aria-pressed', String(on));
            }
        };
        function setMode(nextMode) {
            mode = nextMode === 'preview' ? 'preview' : 'source';
            if (mode === 'preview') ensurePreviewRendered();
            syncUi();
        }

        wrap.appendChild(bar);
        wrap.appendChild(bodyWrap);
        if (mode === 'preview') ensurePreviewRendered();
        syncUi();
    }

    function hardenRenderedDom(container, mdFenceDepth = 0) {
        const doc = container.ownerDocument || document;
        const conv = currentConv();
        const webByUrl = new Map();
        if (conv && conv.rawSource && Adapters() && typeof Adapters().extractGeminiWebImages === 'function') {
            if (!conv._webImagesByUrl) {
                const m = new Map();
                for (const item of Adapters().extractGeminiWebImages(conv.rawSource).values()) {
                    if (item && item.url) m.set(item.url, item);
                }
                conv._webImagesByUrl = m;
            }
            conv._webImagesByUrl.forEach((v, k) => webByUrl.set(k, v));
        }
        container.querySelectorAll('a').forEach((a) => {
            const href = a.getAttribute('href');
            let ok = false;
            if (href) {
                try { ok = /^https?:|^mailto:/i.test(new URL(href, location.href).href); } catch (_) { ok = false; }
            }
            if (!ok) a.removeAttribute('href');
            a.setAttribute('target', '_blank');
            a.setAttribute('rel', 'noopener noreferrer');
        });
        container.querySelectorAll('img').forEach((img) => {
            const src = img.getAttribute('src') || '';
            let blobOk = false;
            if (/^blob:/i.test(src)) { try { blobOk = new URL(src).origin === location.origin; } catch (_) { blobOk = false; } }
            const ok = /^https?:\/\//i.test(src) || /^data:image\/(png|jpe?g|gif|webp|avif|bmp|x-icon);base64,/i.test(src) || blobOk;
            if (!ok) { img.replaceWith(doc.createTextNode(img.getAttribute('alt') || '[外部图片已移除]')); return; }
            img.setAttribute('loading', 'lazy');
            img.loading = 'lazy';
            img.setAttribute('referrerpolicy', 'no-referrer');
            img.referrerPolicy = 'no-referrer';
            if (/^https?:\/\//i.test(src)) {
                const web = webByUrl.get(src);
                const origUrl = (web && web.url) || src;
                const thumbUrl = (web && web.thumbUrl) || src;
                img.classList.add('web-image-thumb');
                img.dataset.origUrl = origUrl;
                if (thumbUrl !== src) {
                    let fellBack = false;
                    img.addEventListener('error', () => {
                        if (fellBack) return;
                        fellBack = true;
                        img.src = origUrl;
                    });
                    img.src = thumbUrl;
                }
                img.addEventListener('click', (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    openLightbox(origUrl, { caption: img.getAttribute('alt') || '', page: (web && web.page) || '', origUrl });
                });
            }
        });
        container.querySelectorAll('table').forEach((table) => {
            if (table.parentElement && table.parentElement.classList.contains('table-scroll')) return;
            const wrap = doc.createElement('div');
            wrap.className = 'table-scroll';
            table.parentNode.insertBefore(wrap, table);
            wrap.appendChild(table);
        });
        container.querySelectorAll('pre').forEach((pre) => {
            if (pre.__codeHardened) return;
            pre.__codeHardened = true;
            const codeEl = pre.querySelector('code');
            const langMatch = codeEl && codeEl.className ? /language-([a-zA-Z0-9_+-]+)/.exec(codeEl.className) : null;
            const lang = langMatch ? langMatch[1].toLowerCase() : '';
            const codeText = pre.textContent || '';
            applyPrismHighlight(pre, codeEl, lang, codeText);
            const lineCount = codeText.replace(/\n+$/, '').split('\n').length;
            const isHtmlCode = lang === 'html' || lang === 'htm' || /^\s*<!\s*doctype\s+html/i.test(codeText) || /^\s*<html[\s>]/i.test(codeText);
            const wrap = doc.createElement('div');
            wrap.className = 'code-wrap';
            pre.parentNode.insertBefore(wrap, pre);

            if (lang === 'markdown' || lang === 'md') {
                buildMarkdownFenceBlockInto(wrap, pre, codeEl, codeText, lineCount, mdFenceDepth);
                return;
            }
            if (isHtmlCode) {
                buildCodeBlockBarInto(wrap, pre, codeText, 'HTML', { withHtmlPreview: true, defaultPreview: looksLikeFullHtmlComponent(codeText), lineCount, lang: 'html' });
                return;
            }
            if (lineCount > 12) {
                buildCodeBlockBarInto(wrap, pre, codeText, lang || 'code', { withHtmlPreview: false, lineCount, lang });
                return;
            }

            markCodeWrapTarget(pre);
            wrap.appendChild(pre);
            const btn = doc.createElement('button');
            btn.type = 'button';
            btn.className = 'copy-code-btn';
            btn.textContent = '复制';
            btn.addEventListener('click', () => { copyText(pre.textContent || '').then(() => showToast('代码已复制')); });
            wrap.appendChild(btn);
        });
        container.querySelectorAll('code').forEach((c) => {
            if (c.closest('pre')) return;
            c.title = '双击复制';
            c.classList.add('is-copyable-inline');
        });
    }

    function renderMarkdownSafeInto(container, mdText, mdFenceDepth = 0) {
        container.textContent = '';
        const mathStore = [];
        const salt = Math.random().toString(36).replace(/[^a-z0-9]/g, '').slice(2, 9).toUpperCase().padEnd(6, 'Q');
        const protectedMd = protectMathSegments(mdText, salt, mathStore);

        if (typeof root.marked !== 'undefined' && typeof root.DOMPurify !== 'undefined') {
            try {
                const rawHtml = extractMarkColorsToDataAttr(root.marked.parse(protectedMd, { gfm: true, breaks: false }));
                const cleanHtml = root.DOMPurify.sanitize(rawHtml, {
                    USE_PROFILES: { html: true },
                    ADD_TAGS: ['mark'],
                    ADD_ATTR: ['data-color', 'data-hl-id', 'data-note'],
                    FORBID_TAGS: ['style', 'form', 'input', 'iframe', 'object', 'embed'],
                    FORBID_ATTR: ['style'],
                    ALLOWED_URI_REGEXP: /^(?:https?:|mailto:|blob:|data:image\/(?:png|jpe?g|gif|webp|avif|bmp|x-icon);base64,)/i
                });
                container.innerHTML = cleanHtml;
                restoreMathNodes(container, mathStore, salt);
                hardenRenderedDom(container, mdFenceDepth);
                return;
            } catch (_) {}
        }
        const pre = (container.ownerDocument || document).createElement('pre');
        pre.textContent = String(mdText || '');
        container.appendChild(pre);
    }

    // ----- Modals, toast, clipboard, downloads -----

    let toastTimer = null;
    function showToast(text) {
        const t = $('toast');
        if (!t) return;
        t.textContent = text;
        t.hidden = false;
        if (toastTimer) clearTimeout(toastTimer);
        toastTimer = setTimeout(() => { t.hidden = true; }, 2600);
    }

    function hideToast() {
        const t = $('toast');
        if (toastTimer) { clearTimeout(toastTimer); toastTimer = null; }
        if (t) t.hidden = true;
    }

    async function copyText(text) {
        try {
            if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
                await navigator.clipboard.writeText(text);
                return true;
            }
        } catch (_) {}
        try {
            const ta = document.createElement('textarea');
            ta.value = text;
            ta.style.position = 'fixed';
            ta.style.opacity = '0';
            document.body.appendChild(ta);
            ta.select();
            const ok = document.execCommand && document.execCommand('copy');
            ta.remove();
            return Boolean(ok);
        } catch (_) { return false; }
    }

    function sanitizeFilename(name) {
        return String(name || 'conversation').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 80) || 'conversation';
    }

    function downloadBlob(textOrBlob, filename, mime) {
        const blob = (typeof Blob !== 'undefined' && textOrBlob instanceof Blob)
            ? textOrBlob
            : new Blob([textOrBlob], { type: mime || 'text/plain;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    }

    function base64ToUint8Array(b64) {
        const bin = atob(String(b64 || ''));
        const out = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
        return out;
    }

    async function buildZipBlobFromPlan(plan, baseName) {
        const JSZipCtor = root.JSZip || (typeof globalThis !== 'undefined' ? globalThis.JSZip : null);
        if (!JSZipCtor) throw new Error('ZIP 组件未加载，请刷新页面重试');
        const zip = new JSZipCtor();
        zip.file(`${baseName}.md`, plan.markdown);
        for (const f of plan.attachmentFiles || []) {
            if (f.blob && typeof f.blob.arrayBuffer === 'function') zip.file(f.path, await f.blob.arrayBuffer());
            else if (f.blob && typeof Blob !== 'undefined') zip.file(f.path, f.blob);
            else if (f.rawBuffer) zip.file(f.path, f.rawBuffer);
            else if (f.encoding === 'utf8') zip.file(f.path, f.data || '');
            else zip.file(f.path, f.data || '', { base64: true });
        }
        const zipBytes = await zip.generateAsync({ type: 'uint8array' });
        return new Blob([zipBytes], { type: 'application/zip' });
    }

    async function downloadExportZip() {
        const conv = currentConv();
        if (!conv) { showToast('请先打开归档'); return false; }
        if (!root.JSZip && !(typeof globalThis !== 'undefined' && globalThis.JSZip)) { showToast('ZIP 组件未加载，请刷新页面重试'); return false; }
        const targetNodes = getExportTargetNodes(conv);
        const baseName = sanitizeFilename(conv.title || 'conversation');
        return runWithExportLock('zip:current', async () => {
            return performZipDownload(
                conv, targetNodes,
                (mode) => Builder().buildExportPlan(conv, Object.assign({}, builderOptions(conv), { imageMode: mode })),
                `${baseName}.zip`, baseName, ''
            );
        });
    }

    let lbItems = [];
    let lbIndex = 0;
    let lbZoom = 1;
    let lbPanX = 0;
    let lbPanY = 0;
    let lbDragCleanup = null;
    const hdFullRequested = new Map();

    function hasLiveFullResSession() {
        return hasLiveSourceSession();
    }

    function sendFullResAssetRequest(assetId) {
        if (!assetId || !hasLiveFullResSession()) return false;
        const key = state.activeSessionId + ':' + assetId;
        if (hdFullRequested.has(key)) return true;
        if (sendToSourceSession({ type: 'LOOMINARY_RETRY_ASSET', sessionId: state.activeSessionId, assetId, fullRes: true })) {
            hdFullRequested.set(key, Date.now());
            return true;
        }
        return false;
    }

    function maybeUpgradeLightboxFullRes() {
        const lb = $('lightbox');
        const st = $('lightbox-hd-status');
        const item = lbItems[lbIndex];
        const conv = currentConv();
        const rec = item && item.assetId && conv && conv.assets ? conv.assets[item.assetId] : null;
        if (!lb || lb.hidden || !item || !rec || rec.quality !== 'preview' || !hasLiveFullResSession()) {
            if (st) st.hidden = true;
            return;
        }
        if (st) { st.textContent = '高清加载中'; st.hidden = false; }
        sendFullResAssetRequest(item.assetId);
        const nextItem = lbItems[lbIndex + 1];
        if (nextItem && nextItem.assetId) {
            const nRec = conv.assets[nextItem.assetId];
            if (nRec && nRec.quality === 'preview') sendFullResAssetRequest(nextItem.assetId);
        }
    }

    function refreshLightboxAfterFullRes(assetId, newSrc) {
        for (let i = 0; i < lbItems.length; i++) {
            if (lbItems[i].assetId === assetId) lbItems[i].src = newSrc;
        }
        const cur = lbItems[lbIndex];
        const lb = $('lightbox');
        if (cur && cur.assetId === assetId && lb && !lb.hidden && newSrc) {
            const img = $('lightbox-img');
            if (img) img.src = newSrc;
            const st = $('lightbox-hd-status');
            if (st) st.hidden = true;
            applyLightboxTransform(false);
        }
    }

    function collectLightboxCandidates() {
        const conv = currentConv();
        const out = [];
        const addItem = (src, caption, origUrl, page, assetId = '', block = null, allowDup = false) => {
            if (!src || typeof src !== 'string' || !(isSafeHttpUrl(src) || /^data:image\//i.test(src) || /^blob:/i.test(src))) return;
            if (!allowDup && out.some((it) => it.src === src)) return;
            out.push({ src, caption: caption || '', origUrl: origUrl || src, page: page || '', assetId: assetId || '', block });
        };
        if (conv) {
            const ui = getConvUi(conv);
            const pathIds = Adapters().getActivePathIds(conv, ui.branchSelection);
            for (const id of pathIds) {
                const n = conv.nodesById.get(id);
                if (!n || n.isHidden || Adapters().PROCESS_KINDS.has(n.kind)) continue;
                for (const b of (n.blocks || [])) {
                    if (!b) continue;
                    if (b.type === 'image') {
                        const rec = b.assetId && conv.assets ? conv.assets[b.assetId] : null;
                        const embeddedSrc = rec && ((rec.encoding === 'utf8' && rec.data) || (hasAssetBinary(rec) && !b.failed))
                            ? (rec.encoding === 'utf8' ? rec.data : getEmbeddedImageSrc(rec, b.mimeType))
                            : '';
                        const remote = b.remoteUrl || rec?.remote_url || b.url || '';
                        addItem(embeddedSrc || (isSafeHttpUrl(remote) ? remote : ''), b.filename || '', isSafeHttpUrl(remote) ? remote : '', '', b.assetId || '', b, true);
                    } else if (b.type === 'carousel' && Array.isArray(b.items)) {
                        for (const it of b.items) {
                            if (it && it.url) addItem(it.url, it.caption || it.alt || '', it.url, it.page || '');
                        }
                    }
                }
            }
        }
        return out;
    }

    function applyLightboxTransform(animate = true) {
        const img = $('lightbox-img');
        if (!img) return;
        img.style.transition = animate ? 'transform 0.14s ease' : 'none';
        img.style.transform = `translate(${Math.round(lbPanX * 10) / 10}px, ${Math.round(lbPanY * 10) / 10}px) scale(${lbZoom})`;
        img.style.cursor = lbZoom > 1 ? 'grab' : 'zoom-in';
    }

    function setLightboxZoomAt(targetZoom, clientX, clientY) {
        const nextZoom = Math.min(4, Math.max(1, Math.round(Number(targetZoom) * 100) / 100));
        if (!Number.isFinite(nextZoom)) return;
        if (nextZoom === 1) {
            lbPanX = 0; lbPanY = 0;
        } else {
            const ratio = nextZoom / lbZoom;
            const ox = (Number.isFinite(clientX) ? clientX : window.innerWidth / 2) - window.innerWidth / 2;
            const oy = (Number.isFinite(clientY) ? clientY : window.innerHeight / 2) - window.innerHeight / 2;
            lbPanX = ox - (ox - lbPanX) * ratio;
            lbPanY = oy - (oy - lbPanY) * ratio;
            const limX = window.innerWidth * 0.85, limY = window.innerHeight * 0.85;
            lbPanX = Math.max(-limX, Math.min(limX, lbPanX));
            lbPanY = Math.max(-limY, Math.min(limY, lbPanY));
        }
        lbZoom = nextZoom;
        applyLightboxTransform(true);
    }

    function renderLightboxCurrent() {
        const item = lbItems[lbIndex];
        const img = $('lightbox-img');
        if (!item || !img) return;
        if (lbDragCleanup) { lbDragCleanup(); lbDragCleanup = null; }
        lbZoom = 1; lbPanX = 0; lbPanY = 0;
        const conv = currentConv();
        const curRec = item.assetId && conv && conv.assets ? conv.assets[item.assetId] : null;
        if (curRec && ((curRec.encoding === 'utf8' && curRec.data) || hasAssetBinary(curRec))) {
            const freshSrc = curRec.encoding === 'utf8' ? curRec.data : getEmbeddedImageSrc(curRec, curRec.mime_type);
            if (freshSrc) item.src = freshSrc;
        }
        img.src = item.src;
        img.alt = item.caption || '预览原图';
        applyLightboxTransform(false);
        const cap = $('lightbox-caption');
        if (cap) {
            const name = item.caption || 'image';
            cap.textContent = (lbIndex + 1) + ' / ' + lbItems.length + ' · ' + name;
            cap.title = name;
            cap.hidden = false;
        }
        const prevBtn = $('lightbox-prev'), nextBtn = $('lightbox-next');
        if (prevBtn) prevBtn.disabled = lbIndex <= 0;
        if (nextBtn) nextBtn.disabled = lbIndex >= lbItems.length - 1;
        const origLink = $('lightbox-orig-link');
        if (origLink) {
            let orig = '';
            if (curRec && curRec.quality !== 'full' && isSafeHttpUrl(curRec.full_url || '')) {
                orig = curRec.full_url;
            } else if (curRec && curRec.status !== 'failed' && ((curRec.encoding === 'utf8' && curRec.data) || hasAssetBinary(curRec))) {
                orig = curRec.encoding === 'utf8' ? curRec.data : getEmbeddedImageSrc(curRec, curRec.mime_type);
            } else {
                const remote = isSafeHttpUrl(item.origUrl || '') ? item.origUrl : (item.src || '');
                if (isSafeHttpUrl(remote)) orig = toLh3FullResUrl(remote);
                else if (curRec && isSafeHttpUrl(curRec.full_url || '')) orig = curRec.full_url;
            }
            if (isSafeHttpUrl(orig) || /^data:image\//i.test(orig) || /^blob:/i.test(orig)) {
                origLink.href = orig;
                origLink.hidden = false;
            } else origLink.hidden = true;
        }
        const nearbyIds = [];
        for (const idx of [lbIndex, lbIndex - 1, lbIndex + 1]) {
            const it = lbItems[idx];
            if (it && it.assetId) nearbyIds.push(it.assetId);
        }
        if (nearbyIds.length && conv && conv.assets) {
            sendPrioritizeAssetIds(nearbyIds.filter((aid) => conv.assets[aid] && conv.assets[aid].status === 'pending'));
        }
        maybeUpgradeLightboxFullRes();
        const pageLink = $('lightbox-page-link');
        if (pageLink) {
            if (isSafeHttpUrl(item.page || '')) {
                pageLink.href = item.page;
                pageLink.hidden = false;
            } else pageLink.hidden = true;
        }
    }

    function stepLightbox(delta) {
        if (!lbItems.length) return;
        const next = Math.max(0, Math.min(lbItems.length - 1, lbIndex + delta));
        if (next === lbIndex) return;
        lbIndex = next;
        renderLightboxCurrent();
    }

    function openLightbox(src, opts = {}) {
        const img = $('lightbox-img');
        if (!img || !src) return;
        const candidates = collectLightboxCandidates();
        let idx = opts.block ? candidates.findIndex((it) => it.block === opts.block) : -1;
        if (idx < 0 && opts.assetId) idx = candidates.findIndex((it) => it.assetId && it.assetId === opts.assetId);
        if (idx < 0) idx = candidates.findIndex((it) => it.src === src || (opts.origUrl && (it.src === opts.origUrl || it.origUrl === opts.origUrl)));
        if (idx < 0) {
            candidates.push({ src, caption: opts.caption || '', origUrl: opts.origUrl || src, page: opts.page || '' });
            idx = candidates.length - 1;
        }
        lbItems = candidates;
        lbIndex = idx;
        $('lightbox').hidden = false;
        renderLightboxCurrent();
    }

    function closeLightbox() {
        const lb = $('lightbox');
        if (lb) lb.hidden = true;
        const st = $('lightbox-hd-status');
        if (st) st.hidden = true;
        if (lbDragCleanup) { lbDragCleanup(); lbDragCleanup = null; }
    }

    function buildCurrentExport(extraOpts) {
        const conv = currentConv();
        if (!conv) return { markdown: '', stats: { floors: 0, charCount: 0, skippedFloors: 0 } };
        return Builder().buildMarkdown(conv, Object.assign({}, builderOptions(conv), extraOpts || {}));
    }

    function getExportTargetNodes(conv) {
        if (!conv) return [];
        const opts = builderOptions(conv);
        return Builder().getCandidateMessageNodes(conv, opts).filter((n) => Builder().isNodeChecked(n, opts));
    }

    const exportInFlightLocks = new Set();

    function runWithExportLock(lockKey, fn) {
        if (exportInFlightLocks.has(lockKey)) return Promise.resolve(false);
        exportInFlightLocks.add(lockKey);
        return Promise.resolve()
            .then(fn)
            .catch((err) => { showToast('导出失败：' + (err && err.message ? err.message : String(err))); return false; })
            .finally(() => { exportInFlightLocks.delete(lockKey); });
    }

    function requestSourceAssetsBatch(rawItems, labelPrefix = '正在拉取 ZIP 完整附件') {
        const merged = new Map();
        for (const it of rawItems || []) {
            const id = String((it && it.assetId) || '');
            if (!id) continue;
            const prev = merged.get(id);
            merged.set(id, { assetId: id, fullRes: Boolean((prev && prev.fullRes) || (it && it.fullRes)) });
        }
        const items = Array.from(merged.values());
        if (!items.length) return Promise.resolve({ online: true, total: 0, updated: 0 });
        if (!hasLiveSourceSession()) return Promise.resolve({ online: false, total: items.length, updated: 0 });
        const sessionId = state.activeSessionId;
        const batchId = `batch_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
        const idSet = new Set(items.map((x) => x.assetId));
        const updatedIds = new Set();
        return new Promise((resolve) => {
            let settled = false;
            const bumpStatus = () => {
                state.activeBatchStatus = { text: `${labelPrefix} (${updatedIds.size}/${items.length})…` };
                updateAssetSyncStatus();
            };
            const finish = (online, timedOut = false) => {
                if (settled) return;
                settled = true;
                window.removeEventListener('message', onMsg);
                clearTimeout(timer);
                state.activeBatchStatus = null;
                updateAssetSyncStatus();
                resolve({ online, timedOut, total: items.length, updated: updatedIds.size });
            };
            const onMsg = (event) => {
                const d = event && event.data;
                if (!d || typeof d !== 'object' || d.sessionId !== sessionId) return;
                if (d.type === 'CA_ASSETS_BATCH_DONE' && d.batchId === batchId) { finish(true); return; }
                if (d.type === 'LOOMINARY_ASSET_UPDATE' || d.type === 'LOOMINARY_ASSET_BATCH') {
                    const list = Array.isArray(d.updates) ? d.updates : (d.assetId ? [{ assetId: d.assetId, record: d.record }] : []);
                    for (const u of list) {
                        const aid = String((u && u.assetId) || '');
                        if (aid && idSet.has(aid)) updatedIds.add(aid);
                    }
                    bumpStatus();
                    if (updatedIds.size >= items.length) finish(true);
                }
            };
            window.addEventListener('message', onMsg);
            const timer = setTimeout(() => finish(true, true), 180000);
            bumpStatus();
            sendToSourceSession({ type: 'CA_FETCH_ASSETS_BATCH', sessionId, batchId, items });
        });
    }

    function collectZipBackfillItems(conv, targetNodes) {
        const byId = new Map();
        for (const n of targetNodes || []) {
            for (const b of (n && n.blocks) || []) {
                if (!b || (b.type !== 'image' && b.type !== 'attachment') || !b.assetId || byId.has(b.assetId)) continue;
                const rec = conv.assets ? conv.assets[b.assetId] : null;
                if (b.type === 'image') {
                    if (!rec || rec.status !== 'embedded' || rec.quality !== 'full') byId.set(b.assetId, { assetId: b.assetId, fullRes: true });
                } else {
                    const hasContent = Boolean(rec && (rec.data || rec.blob || rec.rawBuffer || (typeof rec._decodedText === 'string' && rec._decodedText)));
                    if (!rec || rec.status !== 'embedded' || !hasContent) byId.set(b.assetId, { assetId: b.assetId, fullRes: false });
                }
            }
        }
        return Array.from(byId.values());
    }

    function collectMissingImageItems(conv, targetNodes) {
        const seen = new Set();
        const out = [];
        for (const n of targetNodes || []) {
            for (const b of (n && n.blocks) || []) {
                if (!b || b.type !== 'image' || !b.assetId || seen.has(b.assetId)) continue;
                seen.add(b.assetId);
                const rec = conv.assets ? conv.assets[b.assetId] : null;
                if (!rec || rec.status !== 'embedded' || (!rec.data && !rec.blob && !rec.rawBuffer)) {
                    out.push({ assetId: b.assetId, fullRes: false });
                }
            }
        }
        return out;
    }

    async function performMarkdownDownload(conv, targetNodes, embedImages, buildPlanFn, chosen) {
        if (!embedImages) {
            await ensureTextAttachmentsDecoded(conv, targetNodes);
            const plan = buildPlanFn('link');
            if (!plan || !plan.markdown || !plan.markdown.trim()) { showToast('当前没有可导出的内容'); return false; }
            downloadBlob(plan.markdown, chosen, 'text/markdown;charset=utf-8');
            showToast(`已下载纯文本 Markdown（${plan.stats ? plan.stats.floors : 0} 楼，未嵌图）`);
            return true;
        }
        const missingImages = collectMissingImageItems(conv, targetNodes);
        let note = '';
        if (missingImages.length) {
            if (hasLiveSourceSession()) {
                sendToSourceSession({ type: 'LOOMINARY_PRIORITIZE_ASSETS', sessionId: state.activeSessionId, assetIds: missingImages.map((x) => x.assetId) });
                const res = await requestSourceAssetsBatch(missingImages, '正在补拉 Markdown 图片');
                if (res.timedOut) note = '部分图片补拉超时，已回退远程链接';
            } else {
                note = '源页面不在线，未内嵌图片保留远程链接';
            }
        }
        await hydrateInlineBase64ForNodes(conv, targetNodes);
        await ensureTextAttachmentsDecoded(conv, targetNodes);
        const plan = buildPlanFn('inline-data');
        if (!plan || !plan.markdown || !plan.markdown.trim()) { showToast('当前没有可导出的内容'); return false; }
        downloadBlob(plan.markdown, chosen, 'text/markdown;charset=utf-8');
        showToast(`已下载带图 Markdown（${plan.stats ? plan.stats.floors : 0} 楼）${note ? ' · ' + note : ''}`);
        return true;
    }

    async function performZipDownload(conv, targetNodes, buildPlanFn, chosen, innerBase, extraLabel = '') {
        const backfillItems = collectZipBackfillItems(conv, targetNodes);
        let note = '';
        if (backfillItems.length) {
            if (hasLiveSourceSession()) {
                const res = await requestSourceAssetsBatch(backfillItems, '正在拉取 ZIP 完整附件');
                if (res.timedOut) note = '部分附件补拉超时，已按当前内嵌内容打包';
            } else {
                note = `源页面不在线，${backfillItems.length} 项附件未在线补拉，已按当前内嵌内容打包`;
            }
        }
        await ensureTextAttachmentsDecoded(conv, targetNodes);
        const plan = buildPlanFn('relative');
        if (!plan || !plan.markdown || !plan.markdown.trim()) { showToast('当前没有可导出的正文内容'); return false; }
        const blob = await buildZipBlobFromPlan(plan, innerBase);
        downloadBlob(blob, chosen, 'application/zip');
        const embeddedCount = (plan.attachmentFiles || []).length;
        const missing = plan.attachmentMissingCount || 0;
        const baseSummary = `${extraLabel}内嵌附件 ${embeddedCount} 个${missing ? `，${missing} 项保留外链/文件名` : ''}`;
        showToast(`已导出 ZIP（${baseSummary}${note ? '；' + note : ''}）`);
        return true;
    }

    function ensureTextAttachmentsDecoded(conv, targetNodes) {
        if (!conv || !conv.assets || !Array.isArray(targetNodes)) return Promise.resolve();
        const seen = new Set();
        const pendingBlobs = [];
        for (const n of targetNodes) {
            for (const b of (n && n.blocks) || []) {
                if (!b || b.type !== 'attachment' || !b.assetId || seen.has(b.assetId)) continue;
                seen.add(b.assetId);
                const rec = conv.assets[b.assetId];
                if (!rec || rec.status === 'failed' || b.failed) continue;
                if (typeof rec._decodedText === 'string') continue;
                if (typeof rec.data === 'string' && rec.data) continue;
                if (rec.blob && typeof rec.blob.text === 'function' && looksLikeTextMime(b.mimeType || rec.mime_type, b.filename || rec.filename)) {
                    pendingBlobs.push(rec);
                }
            }
        }
        if (!pendingBlobs.length) return Promise.resolve();
        return Promise.all(pendingBlobs.map(async (rec) => {
            try {
                const text = await rec.blob.text();
                Object.defineProperty(rec, '_decodedText', { value: text, writable: true, configurable: true, enumerable: false });
            } catch (_) {}
        })).then(() => undefined);
    }

    async function hydrateInlineBase64ForNodes(conv, targetNodes) {
        if (!conv || !Array.isArray(targetNodes)) return;
        const recs = [];
        const seen = new Set();
        for (const n of targetNodes) {
            for (const b of (n && n.blocks) || []) {
                if (!b || b.type !== 'image' || !b.assetId || seen.has(b.assetId)) continue;
                const rec = conv.assets ? conv.assets[b.assetId] : null;
                if (!rec || rec.status === 'failed' || b.failed || rec.encoding === 'utf8' || rec.data) continue;
                if (rec.blob || rec.rawBuffer) { seen.add(b.assetId); recs.push(rec); }
            }
        }
        for (const rec of recs) {
            try {
                const blob = ensureRecordBlob(rec);
                if (!blob) continue;
                const b64 = await blobToBase64ViaFileReader(blob);
                if (b64) rec.data = b64;
            } catch (_) {}
        }
    }

    function syncExportSettingsControls() {
        document.querySelectorAll('input[name="opt-commentary"]').forEach((r) => { r.checked = r.value === state.settings.commentaryMode; });
        document.querySelectorAll('input[name="opt-citation"]').forEach((r) => { r.checked = r.value === state.settings.citationMode; });
        $('opt-include-thinking').checked = Boolean(state.settings.includeThinking);
        $('opt-include-tools').checked = Boolean(state.settings.includeTools);
        $('opt-include-text-attachments').checked = Boolean(state.settings.includeTextAttachments);
        $('opt-include-artifact').checked = Boolean(state.settings.includeArtifactContent);
        if ($('opt-include-timestamps')) $('opt-include-timestamps').checked = Boolean(state.settings.includeTimestamps);
    }

    function persistSettings() { lsSet(LS_KEYS.settings, JSON.stringify(state.settings)); }

    function openExportModal() {
        if (!currentConv()) { showToast('请先打开一份 .json 归档'); return; }
        syncExportSettingsControls();
        $('export-modal').hidden = false;
    }

    function closeExportModal() { $('export-modal').hidden = true; }

    async function copyMarkdown() {
        const conv = currentConv();
        if (conv) await ensureTextAttachmentsDecoded(conv, getExportTargetNodes(conv));
        const { markdown, stats } = buildCurrentExport({ imageMode: 'link' });
        if (!markdown.trim()) { showToast('当前没有可导出的内容'); return false; }
        await copyText(markdown);
        showToast(`已复制 Markdown（${stats.floors} 楼，${stats.charCount.toLocaleString()} 字符）`);
        return true;
    }

    async function downloadMarkdown(embedImages) {
        const conv = currentConv();
        if (!conv) { showToast('请先打开归档'); return false; }
        const embed = embedImages === true;
        const targetNodes = getExportTargetNodes(conv);
        const chosen = `${sanitizeFilename(conv.title || 'conversation')}.md`;
        return runWithExportLock('md:current', () =>
            performMarkdownDownload(conv, targetNodes, embed, (mode) => buildCurrentExport({ imageMode: mode }), chosen)
        );
    }

    function cleanAssetMetaForJson(rec) {
        const copy = {};
        for (const [k, v] of Object.entries(rec || {})) {
            if (k === 'blob' || k === 'rawBuffer' || k === '_blobUrl' || k === '_blobUrlFor') continue;
            copy[k] = v;
        }
        if (copy.encoding === 'binary' && !copy.data) copy.encoding = 'base64';
        return copy;
    }

    function buildSaveArchiveJsonObject() {
        const conv = currentConv();
        if (!conv) return null;
        const titleInput = $('conv-title-input');
        if (titleInput && titleInput.value.trim()) conv.title = titleInput.value.trim();
        const finalTitle = String(conv.title || '对话').trim() || '对话';
        conv.title = finalTitle;

        let raw;
        const src = conv.rawSource || conv;
        const srcForJson = Object.assign({}, src);
        if (srcForJson.assets) {
            srcForJson.assets = {};
            for (const [aid, rec] of Object.entries((src && src.assets) || {})) {
                const c = cleanAssetMetaForJson(rec);
                if (rec && rec.blob && rec.encoding !== 'utf8') delete c.data;
                srcForJson.assets[aid] = c;
            }
        }
        try { raw = JSON.parse(JSON.stringify(srcForJson)); } catch (_) { raw = Object.assign({}, srcForJson); }
        const outAssets = {};
        for (const [aid, rec] of Object.entries(conv.assets || {})) {
            const c = cleanAssetMetaForJson(rec);
            if (rec && rec.blob && rec.encoding !== 'utf8') delete c.data;
            outAssets[aid] = c;
        }

        const isArchiveV1 = raw && typeof raw === 'object' && (raw.archive_format === 'conversation-archive' || conv.sourceFormat === 'conversation-archive-v1');
        if (isArchiveV1) {
            raw.metadata = Object.assign({}, raw.metadata || {}, { title: finalTitle });
        } else if (raw && typeof raw === 'object') {
            raw.title = finalTitle;
        }
        raw.assets = outAssets;

        const marks = ensureConvMarks(conv);
        const messages = {};
        for (const [id, m] of Object.entries(marks.messages)) {
            if (m && (m.starred || m.completed || m.deleted)) {
                messages[id] = { starred: Boolean(m.starred), completed: Boolean(m.completed), deleted: Boolean(m.deleted) };
            }
        }
        raw.marks = {
            updated_at: marks.updated_at || new Date().toISOString(),
            conversation: {
                starred: Boolean(marks.conversation.starred),
                completed: Boolean(marks.conversation.completed),
                deleted: Boolean(marks.conversation.deleted)
            },
            messages
        };
        raw.highlights = Array.isArray(conv.highlights) ? JSON.parse(JSON.stringify(conv.highlights)) : [];
        return raw;
    }

    function buildSaveArchiveJson() {
        const obj = buildSaveArchiveJsonObject();
        return obj ? JSON.stringify(obj) : null;
    }

    function blobToBase64ViaFileReader(blob) {
        return new Promise((resolve, reject) => {
            try {
                if (typeof FileReader !== 'function') {
                    if (blob && typeof blob.arrayBuffer === 'function') {
                        blob.arrayBuffer().then((ab) => {
                            const u8 = new Uint8Array(ab);
                            let bin = '';
                            const step = 0x8000;
                            for (let i = 0; i < u8.length; i += step) bin += String.fromCharCode.apply(null, u8.subarray(i, i + step));
                            resolve(btoa(bin));
                        }, reject);
                        return;
                    }
                    reject(new Error('FileReader unavailable'));
                    return;
                }
                const fr = new FileReader();
                fr.onload = () => {
                    const res = String(fr.result || '');
                    const comma = res.indexOf(',');
                    resolve(comma >= 0 ? res.slice(comma + 1) : res);
                };
                fr.onerror = () => reject(fr.error || new Error('FileReader failed'));
                fr.readAsDataURL(blob);
            } catch (e) { reject(e); }
        });
    }

    async function buildSaveArchiveJsonAsync() {
        const raw = buildSaveArchiveJsonObject();
        if (!raw) return null;
        const conv = currentConv();
        if (!conv || !conv.assets) return JSON.stringify(raw);
        for (const [aid, rec] of Object.entries(conv.assets)) {
            if (!rec || rec.encoding === 'utf8' || !rec.blob || typeof rec.blob.size !== 'number') continue;
            try {
                const b64 = await blobToBase64ViaFileReader(rec.blob);
                raw.assets[aid] = Object.assign(cleanAssetMetaForJson(rec), { encoding: 'base64', data: b64 });
            } catch (_) {}
        }
        return JSON.stringify(raw);
    }

    function countPendingAssets(conv) {
        if (!conv || !conv.assets) return 0;
        let n = 0;
        for (const rec of Object.values(conv.assets)) if (rec && rec.status === 'pending') n++;
        return n;
    }

    async function downloadCurrentJson() {
        const conv = currentConv();
        if (!conv) { showToast('请先打开归档'); return false; }
        return runWithExportLock('json:current', async () => {
            const pendingCount = countPendingAssets(conv);
            const text = await buildSaveArchiveJsonAsync();
            const chosen = sanitizeFilename(conv.title) + '.json';
            downloadBlob(text, chosen, 'application/json;charset=utf-8');
            if (pendingCount > 0) {
                showToast('已另存 JSON：仍有 ' + pendingCount + ' 项附件在后台下载中，当前保存已保留 remote_url 原链接回退（下完后再另存可含完整内嵌）');
            } else {
                showToast('已另存 JSON（含当前标题与标记）');
            }
            return true;
        });
    }

    async function runDownloadMenuItem(exportKind, format) {
        if (exportKind === 'current') {
            if (format === 'md' || format === 'md-text') return downloadMarkdown(false);
            if (format === 'md-images') return downloadMarkdown(true);
            if (format === 'zip') {
                try { return await downloadExportZip(); } catch (err) { showToast(`导出 ZIP 失败：${err.message || err}`); return false; }
            }
            if (format === 'json') return downloadCurrentJson();
        } else if (['undeleted', 'starred', 'completed'].includes(exportKind)) {
            if (format === 'md') return runMarkExport(exportKind, 'md-text');
            if (format === 'md-text' || format === 'md-images' || format === 'zip' || format === 'copy') return runMarkExport(exportKind, format);
        }
        return false;
    }

    // ----- Lossless direct export by message marks (never touches manualOverrides) -----

    function getMarkedTargetIds(conv, markType) {
        if (!conv || !['undeleted', 'starred', 'completed'].includes(markType)) return [];
        const ui = getConvUi(conv);
        const base = Builder().getCandidateMessageNodes(conv, { scope: ui.scope, branchSelection: ui.branchSelection, commentaryMode: state.settings.commentaryMode });
        return base.filter((n) => {
            const f = getMsgMarkFlags(conv, n.id);
            if (markType === 'undeleted') {
                if (f.deleted) return false;
                if (state.settings.commentaryMode === 'omit' && (n.kind === 'commentary' || n.isCommentary)) return false;
                return true;
            }
            return Boolean(f[markType]) && !f.deleted;
        }).map((n) => n.id);
    }

    function refreshMarkExportCounts() {
        const conv = currentConv();
        const counts = {
            undeleted: getMarkedTargetIds(conv, 'undeleted').length,
            starred: getMarkedTargetIds(conv, 'starred').length,
            completed: getMarkedTargetIds(conv, 'completed').length
        };
        document.querySelectorAll('[data-mark-count]').forEach((el) => {
            el.textContent = `(${counts[el.dataset.markCount] || 0})`;
        });
        if ($('copy-menu-scope-label')) {
            const scopeText = conv && getConvUi(conv).scope === 'all' ? '全部分支' : '当前分支';
            $('copy-menu-scope-label').textContent = `${conv ? `当前范围：${scopeText}` : '未打开会话'} · 不改勾选`;
        }
    }

    function closeDownloadMenu() {
        const menu = $('download-menu'), btn = $('btn-download-menu');
        if (menu) menu.hidden = true;
        if (btn) btn.setAttribute('aria-expanded', 'false');
    }

    function buildMarkedExportPlan(conv, markType, imageMode = 'relative') {
        const ids = getMarkedTargetIds(conv, markType);
        if (!ids.length) return { ids, plan: null };
        const ui = getConvUi(conv);
        const opts = Object.assign({}, builderOptions(conv), {
            scope: ui.scope,
            selectedNodeIds: new Set(ids),
            exactSelectedNodes: true,
            manualOverrides: null,
            imageMode
        });
        const plan = Builder().buildExportPlan(conv, opts);
        return { ids, plan };
    }

    function batchMarkCheckedNodes(type) {
        if (!['starred', 'completed', 'deleted'].includes(type)) return false;
        const conv = currentConv();
        if (!conv) { showToast('请先打开归档'); return false; }
        const nodes = getBaseLeftItems(conv).filter((n) => isChecked(n));
        if (!nodes.length) { showToast('当前没有已勾选的消息'); return false; }
        const ui = getConvUi(conv);
        const marks = ensureConvMarks(conv);
        for (const node of nodes) {
            const cur = Object.assign({ starred: false, completed: false, deleted: false }, marks.messages[node.id] || {});
            cur[type] = true;
            marks.messages[node.id] = cur;
            if (type === 'deleted') ui.manualOverrides[node.id] = false;
        }
        persistConvMarks(conv);
        renderLeftList({ keepListScroll: true });
        renderReadingPane();
        renderLeftHeader(conv);
        refreshMarkExportCounts();
        if (typeof scheduleLibrarySync === 'function') scheduleLibrarySync(conv);
        const label = type === 'starred' ? '星标' : type === 'completed' ? '已完成' : '删除';
        showToast(`已将 ${nodes.length} 条已选消息标为 ${label}`);
        return true;
    }

    async function runMarkExport(markType, mode) {
        const conv = currentConv();
        if (!conv) { showToast('请先打开归档'); return false; }
        const labelMap = { undeleted: '全部未删', starred: '星标', completed: '已完成' };
        const tagMap = { undeleted: '未删', starred: '星标', completed: '已完成' };
        const label = labelMap[markType] || '标记';
        const ids = getMarkedTargetIds(conv, markType);
        if (!ids.length) { showToast(`当前范围内暂无${label}消息`); return false; }

        const targetNodes = ids.map((id) => conv.nodesById.get(id)).filter(Boolean);
        if (mode === 'copy') {
            await ensureTextAttachmentsDecoded(conv, targetNodes);
            const { plan } = buildMarkedExportPlan(conv, markType, 'link');
            if (!plan || !plan.stats.floors || !plan.markdown.trim()) { showToast(`${label}消息正文为空，无可导出内容`); return false; }
            const ok = await copyText(plan.markdown);
            showToast(ok ? `已直导出 ${plan.stats.floors} 条${label}消息 Markdown（未改勾选）` : '复制失败，请检查剪贴板权限');
            return ok;
        }
        if (mode === 'md' || mode === 'md-text' || mode === 'md-images') {
            const embed = mode === 'md-images';
            const base = `${sanitizeFilename(conv.title || 'conversation')}_${tagMap[markType] || label}`;
            return runWithExportLock(`md:mark:${markType}:${embed ? 'rich' : 'plain'}`, () =>
                performMarkdownDownload(conv, targetNodes, embed, (m) => buildMarkedExportPlan(conv, markType, m).plan, `${base}.md`)
            );
        }
        if (mode === 'zip') {
            const base = `${sanitizeFilename(conv.title || 'conversation')}_${tagMap[markType] || label}`;
            return runWithExportLock(`zip:mark:${markType}`, () =>
                performZipDownload(conv, targetNodes, (m) => buildMarkedExportPlan(conv, markType, m).plan, `${base}.zip`, base, `${label}消息 · `)
            );
        }
        return false;
    }

    // ----- Two-stage asset sync status & incremental updates -----

    let assetDoneHideTimer = null;
    let lastAssetProgress = null;
    let streamSyncTimer = null;
    let streamSyncStartMs = 0;
    let streamSyncSessionId = '';
    let streamSyncTotal = 0;
    let lastAssetSyncDoneMsg = null;

    function stopStreamSyncTimer() {
        if (streamSyncTimer) { clearInterval(streamSyncTimer); streamSyncTimer = null; }
        streamSyncSessionId = '';
    }

    function startStreamSyncTimer(sessionId, assetTotal) {
        if (streamSyncTimer && streamSyncSessionId === (sessionId || '')) {
            if (Number(assetTotal) > 0) streamSyncTotal = Number(assetTotal);
            return;
        }
        stopStreamSyncTimer();
        lastAssetSyncDoneMsg = null;
        if (assetDoneHideTimer) { clearTimeout(assetDoneHideTimer); assetDoneHideTimer = null; }
        streamSyncSessionId = sessionId || '';
        streamSyncTotal = Number(assetTotal) || 0;
        streamSyncStartMs = performance.now();
        if (typeof window !== 'undefined') window.__caLastSyncReport = null;
        streamSyncTimer = setInterval(() => updateAssetSyncStatus(), 250);
        updateAssetSyncStatus();
    }

    function updateAssetSyncStatus(doneMsg) {
        const el = $('asset-sync-status');
        if (!el) return;
        el.style.cursor = 'pointer';
        if (state.activeBatchStatus) {
            lastAssetSyncDoneMsg = null;
            if (assetDoneHideTimer) { clearTimeout(assetDoneHideTimer); assetDoneHideTimer = null; }
            el.textContent = state.activeBatchStatus.text;
            el.hidden = false;
            return;
        }
        if (doneMsg) {
            const st = doneMsg.stats || {};
            const failed = Number(st.failed) || 0;
            const ok = Number(st.ok) || 0;
            const total = Number(st.total) || (ok + failed);
            const totalMs = Number.isFinite(Number(st.totalMs)) ? Number(st.totalMs) : (Number(st.assetsMs) || 0);
            const secText = (totalMs / 1000).toFixed(2);
            lastAssetSyncDoneMsg = doneMsg;
            lastAssetProgress = null;
            el.hidden = false;
            el.title = '点击复制实测耗时明细';
            if (assetDoneHideTimer) { clearTimeout(assetDoneHideTimer); assetDoneHideTimer = null; }
            if (failed) {
                el.textContent = `附件同步：成功 ${ok} / 失败 ${failed} · 实测 ${secText} 秒（点击复制明细）`;
            } else {
                el.textContent = `附件已同步 ${ok}/${total} · 实测 ${secText} 秒（点击复制明细）`;
                assetDoneHideTimer = setTimeout(() => {
                    assetDoneHideTimer = null;
                    el.hidden = true;
                    lastAssetSyncDoneMsg = null;
                }, 15000);
            }
            return;
        }
        if (streamSyncTimer) {
            if (assetDoneHideTimer) { clearTimeout(assetDoneHideTimer); assetDoneHideTimer = null; }
            const conv = currentConv();
            const pending = countPendingAssets(conv);
            const total = (lastAssetProgress && lastAssetProgress.total) || streamSyncTotal || 0;
            const done = (lastAssetProgress && typeof lastAssetProgress.done === 'number')
                ? lastAssetProgress.done
                : (total ? Math.max(0, total - pending) : 0);
            const sec = ((performance.now() - streamSyncStartMs) / 1000).toFixed(1);
            el.textContent = total
                ? `附件后台下载 ${done}/${total} · 已用 ${sec} 秒`
                : `附件后台下载中 · 已用 ${sec} 秒`;
            el.hidden = false;
            return;
        }
        if (lastAssetSyncDoneMsg) {
            updateAssetSyncStatus(lastAssetSyncDoneMsg);
            return;
        }
        const conv = currentConv();
        const pending = countPendingAssets(conv);
        const inFlight = Boolean(lastAssetProgress && lastAssetProgress.total > 0 && lastAssetProgress.done < lastAssetProgress.total);
        if (pending > 0 || inFlight) {
            if (assetDoneHideTimer) { clearTimeout(assetDoneHideTimer); assetDoneHideTimer = null; }
            const total = lastAssetProgress && lastAssetProgress.total ? lastAssetProgress.total : null;
            el.textContent = total ? `附件后台下载 ${lastAssetProgress.done || 0}/${total}` : `附件后台下载中（余 ${pending}）`;
            el.hidden = false;
            return;
        }
        // All assets have left pending: summarize briefly (refresh on late retry updates), never stick stale ratios.
        lastAssetProgress = null;
        const records = conv && conv.assets ? Object.values(conv.assets) : [];
        const nonPending = records.filter((r) => r && r.status !== 'pending');
        if (state.activeSessionId && nonPending.length) {
            const failed = nonPending.filter((r) => r.status === 'failed').length;
            const skipped = nonPending.filter((r) => r.status === 'skipped').length;
            const ok = nonPending.length - failed - skipped;
            if (failed) el.textContent = `附件处理完成：已内嵌 ${ok} · 未内嵌 ${failed}`;
            else if (skipped) el.textContent = ok > 0 ? `附件已内嵌 ${ok} 项 · ${skipped} 项按需跳过` : `${skipped} 项附件按需跳过下载`;
            else el.textContent = `附件已全部内嵌（${nonPending.length} 项）`;
            el.hidden = false;
            if (assetDoneHideTimer) clearTimeout(assetDoneHideTimer);
            assetDoneHideTimer = setTimeout(() => { assetDoneHideTimer = null; el.hidden = true; }, 6000);
        } else {
            el.hidden = true;
        }
    }

    function applyAssetUpdates(msg) {
        if (!state.activeSessionId || msg.sessionId !== state.activeSessionId) return false;
        const list = Array.isArray(msg.updates) ? msg.updates : (msg.assetId && msg.record ? [{ assetId: msg.assetId, record: msg.record }] : []);
        if (!list.length) return false;
        if (msg.progress) lastAssetProgress = msg.progress;
        const upgradedIds = [];
        const retryResults = [];
        for (const item of list) {
            const assetId = item && item.assetId;
            const record = item && item.record;
            if (!assetId || !record || typeof record !== 'object') continue;
            if (msg.retry) retryResults.push({ assetId, record });
            ensureRecordBlob(record);
            state.retryingAssetIds.delete(assetId);
            clearRetryWatchdog(assetId);
            const active = currentConv();
            const targets = active ? [active] : state.conversations.filter((c) => c.assets && Object.prototype.hasOwnProperty.call(c.assets, assetId));
            for (const conv of targets) {
                const prevRec = conv.assets[assetId];
                if (prevRec && prevRec !== record) revokeEmbeddedBlobUrl(prevRec);
                conv.assets[assetId] = record;
                if (conv.rawSource && conv.rawSource.assets && conv.rawSource.assets !== conv.assets) conv.rawSource.assets[assetId] = record;
                for (const node of conv.nodesById.values()) {
                    for (const b of node.blocks || []) {
                        if (b && b.assetId === assetId) {
                            b.status = record.status || 'embedded';
                            b.error = record.error || '';
                            b.failed = record.status === 'failed';
                            if (record.size || record.byte_size) b.size = record.size || record.byte_size;
                        }
                    }
                }
                patchAssetSlotsInDom(conv, assetId);
            }
            if (record.quality === 'full') upgradedIds.push(assetId);
        }
        if (assetDoneHideTimer) clearTimeout(assetDoneHideTimer);
        updateAssetSyncStatus();
        if (upgradedIds.length) {
            const conv = currentConv();
            for (const aid of upgradedIds) {
                const r = conv && conv.assets ? conv.assets[aid] : null;
                const u = r ? getEmbeddedImageSrc(r, r.mime_type) : '';
                if (u) refreshLightboxAfterFullRes(aid, u);
            }
        }
        for (const { assetId, record } of retryResults) {
            const okRetry = record.status === 'embedded';
            const msText = Number.isFinite(Number(record.fetch_ms)) ? `实测 ${Math.round(Number(record.fetch_ms))} ms` : '未返回耗时';
            showToast(okRetry
                ? `重试成功：${record.filename || assetId} 已内嵌（${msText}）`
                : `重试失败：${record.filename || assetId}（${msText}）`);
        }
        if (streamAssetSessionActive) scheduleStreamAssetFlush(currentConv());
        else if (typeof scheduleLibrarySync === 'function' && currentConv()) scheduleLibrarySync(currentConv(), 1200);
        return true;
    }

    // ----- Theme & layout -----

    let themeAutoFollowSystem = true;

    function applyTheme(theme, persist = true) {
        const t = theme === 'light' ? 'light' : 'dark';
        document.documentElement.setAttribute('data-theme', t);
        $('btn-theme').innerHTML = t === 'dark' ? SUN_SVG : MOON_SVG;
        if (persist) lsSet(LS_KEYS.theme, t);
    }

    function applyLeftWidth(width) {
        state.leftWidth = clampLeftWidth(width);
        $('left-col').style.width = state.leftWidth + 'px';
    }

    // ----- Reading width (symmetric centered resize + full-width toggle) -----

    function getMaxReadingWidth() {
        const col = document.querySelector('.right-col');
        const avail = col ? col.clientWidth : 0;
        if (!avail) return 1600;
        return Math.max(MIN_READING_WIDTH, Math.round(avail) - 40);
    }

    function computeSymmetricReadingWidth(side, startWidth, deltaX, maxAllowed) {
        const hi = Math.max(MIN_READING_WIDTH, Number(maxAllowed) || 1600);
        const raw = side === 'left' ? startWidth - deltaX * 2 : startWidth + deltaX * 2;
        return Math.round(Math.min(hi, Math.max(MIN_READING_WIDTH, raw)));
    }

    function persistReadingLayout() {
        lsSet(LS_KEYS.readingWidth, String(state.readingWidth));
        lsSet(LS_KEYS.readingFullWidth, state.readingFullWidth ? '1' : '0');
    }

    function applyReadingWidth(persist = false) {
        const col = document.querySelector('.right-col');
        if (!col) return;
        if (state.readingFullWidth) col.style.setProperty('--reading-max-width', '100%');
        else col.style.setProperty('--reading-max-width', Math.max(MIN_READING_WIDTH, state.readingWidth) + 'px');
        const btn = $('btn-reading-width');
        if (btn) {
            btn.classList.toggle('active', Boolean(state.readingFullWidth));
            btn.setAttribute('aria-pressed', String(Boolean(state.readingFullWidth)));
        }
        if (persist) persistReadingLayout();
    }

    function createReadingHandles() {
        const frag = document.createDocumentFragment();
        for (const side of ['left', 'right']) {
            const h = document.createElement('div');
            h.className = 'reading-width-handle';
            h.dataset.handleSide = side;
            h.title = '拖动调整阅读区宽度（左右对称缩放），双击恢复默认 960px';
            frag.appendChild(h);
        }
        return frag;
    }

    // ----- Data loading -----

    function ensureConvSelected(conv) {
        const ui = getConvUi(conv);
        const active = Adapters().getActivePathIds(conv, ui.branchSelection);
        const nonProc = active.map((id) => conv.nodesById.get(id)).filter((n) => n && !n.isHidden && !Adapters().PROCESS_KINDS.has(n.kind));
        state.selectedNodeId = nonProc.length ? nonProc[nonProc.length - 1].id : null;
    }

    function loadArchiveData(input, filename, sessionId = null, libraryConvId = null) {
        try {
            const { conversations } = Adapters().parseArchive(input);
            if (!conversations.length) throw new Error('归档中没有可显示的会话');
            revokeConversationsBlobUrls(state.conversations);
            state.conversations = conversations;
            state.activeConvIndex = 0;
            state.convUi = new Map();
            state.searchQuery = '';
            state.activeSessionId = sessionId || null;
            state.sessionBridgeConnected = false;
            state.activeBatchStatus = null;
            state.activeLibraryConvId = libraryConvId || null;
            state.titleEditing = false;
            state.retryingAssetIds = new Set();
            clearAllRetryWatchdogs();
            lastAssetProgress = null;
            if (assetDoneHideTimer) { clearTimeout(assetDoneHideTimer); assetDoneHideTimer = null; }
            $('msg-search').value = '';
            ensureConvSelected(conversations[0]);
            showWorkbenchView();
            renderAll();
            scrollSelectedLeftRowToCenter();
            updateAssetSyncStatus();
            return true;
        } catch (err) {
            showToast(`导入失败：${err.message || err}`);
            return false;
        }
    }

    async function handleFiles(fileList) {
        const files = Array.from(fileList || []);
        if (!files.length) return;
        const allConvs = [];
        const errors = [];
        for (const f of files) {
            try {
                const txt = await f.text();
                const { conversations } = Adapters().parseArchive(txt);
                for (const c of conversations) allConvs.push(c);
            } catch (e) { errors.push(`${f.name}: ${e.message}`); }
        }
        if (!allConvs.length) { showToast('导入失败：' + (errors[0] || '无有效会话')); return; }
        revokeConversationsBlobUrls(state.conversations);
        state.conversations = allConvs;
        state.activeConvIndex = 0;
        state.convUi = new Map();
        state.activeSessionId = null;
        state.sessionBridgeConnected = false;
        state.activeBatchStatus = null;
        state.retryingAssetIds = new Set();
        clearAllRetryWatchdogs();
        lastAssetProgress = null;
        updateAssetSyncStatus();
        state.searchQuery = '';
        $('msg-search').value = '';
        ensureConvSelected(allConvs[0]);
        showWorkbenchView();
        renderAll();
        showToast(`已导入 ${allConvs.length} 个会话`);
        upsertConversationsBackground(allConvs);
    }

    function showWorkbenchView() {
        const lib = $('library-view');
        const wb = $('workbench-shell');
        if (lib) lib.hidden = true;
        if (wb) wb.hidden = false;
        updateLibraryBackCount();
    }

    // ================= Library view (IndexedDB dual-table) =================
    let libStoreInstance = null;
    let libInitPromise = null;
    let libStorePersistent = false;
    let libMetasCache = [];
    let libStarredOnly = false;
    let libClearArmed = false;
    let libClearTimer = null;
    const libSyncTimers = new Map();
    const libBgTasks = new Set();

    function makeMemoryFallbackStore() {
        const LS = LibStoreApi();
        const metas = new Map();
        const payloads = new Map();
        return {
            async listMeta() { return Array.from(metas.values()).map((m) => JSON.parse(JSON.stringify(m))); },
            async getPayload(id) { return payloads.has(id) ? JSON.parse(JSON.stringify(payloads.get(id))) : null; },
            async upsertConversation(conv, o = {}) {
                const id = LS.metaConvId(conv);
                const prev = metas.get(id) || null;
                const meta = LS.buildConvMeta(conv, prev, { isNewImport: o.isNewImport !== false });
                metas.set(id, meta);
                payloads.set(id, o.payload || LS.serializeConvPayload(conv));
                return meta;
            },
            async updateConvMarks(id, type, forceValue) {
                const meta = metas.get(id);
                if (!meta) throw new Error('记录不存在');
                meta.convMarks[type] = forceValue !== undefined ? Boolean(forceValue) : !meta.convMarks[type];
                metas.set(id, meta);
                const p = payloads.get(id);
                if (p) {
                    if (!p.marks) p.marks = { conversation: {}, messages: {} };
                    if (!p.marks.conversation) p.marks.conversation = {};
                    p.marks.conversation[type] = meta.convMarks[type];
                    payloads.set(id, p);
                }
                return meta;
            },
            async deleteConv(id) { metas.delete(id); payloads.delete(id); return true; },
            async clearAll() { metas.clear(); payloads.clear(); return true; }
        };
    }

    function initLibraryStore() {
        if (libInitPromise) return libInitPromise;
        const LS = LibStoreApi();
        libInitPromise = (async () => {
            if (!LS) throw new Error('library-store.js 未加载');
            try {
                const candidate = LS.createLibraryStore();
                await candidate.open();
                libStoreInstance = candidate;
                libStorePersistent = true;
                if ($('lib-storage-status')) $('lib-storage-status').textContent = 'IndexedDB 已连接 · 本地自动持久化';
            } catch (_) {
                libStoreInstance = makeMemoryFallbackStore();
                libStorePersistent = false;
                if ($('lib-storage-status')) $('lib-storage-status').textContent = 'IndexedDB 不可用 · 当前使用内存临时总库';
            }
            try { libMetasCache = await libStoreInstance.listMeta(); } catch (_) { libMetasCache = []; }
            updateLibraryBackCount();
            if ($('library-view') && !$('library-view').hidden) renderLibraryView();
            return libStoreInstance;
        })();
        return libInitPromise;
    }

    async function getLibStore() {
        if (libStoreInstance) return libStoreInstance;
        return initLibraryStore();
    }

    function updateLibraryBackCount() {
        const el = $('lib-back-count');
        if (el) el.textContent = String(libMetasCache.length);
    }

    async function loadLibraryMetas() {
        const store = await getLibStore();
        try { libMetasCache = await store.listMeta(); } catch (_) {}
        updateLibraryBackCount();
        return libMetasCache;
    }

    function readLibraryFiltersFromDom() {
        const val = (id, d) => ($(id) ? $(id).value : d);
        return {
            keyword: val('lib-filter-keyword', ''),
            platform: val('lib-filter-platform', 'all'),
            timeRange: val('lib-filter-time', 'all'),
            status: val('lib-filter-status', 'all'),
            sortBy: val('lib-filter-sort', 'updatedAt'),
            starredOnly: libStarredOnly
        };
    }

    function formatLibDate(ms) {
        if (!ms) return '未知时间';
        const d = new Date(ms);
        const p = (n) => String(n).padStart(2, '0');
        return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
    }

    function renderLibraryView() {
        if (!$('library-view')) return;
        const LS = LibStoreApi();
        const scrollEl = $('lib-scroll');
        const prevScroll = scrollEl ? scrollEl.scrollTop : 0;
        const filtered = LS ? LS.filterAndSortMetas(libMetasCache, readLibraryFiltersFromDom()) : libMetasCache;

        $('lib-stats-text').textContent = `显示 ${filtered.length} / ${libMetasCache.length} 篇对话`;
        const starredBtn = $('lib-btn-starred');
        if (starredBtn) {
            starredBtn.classList.toggle('active', libStarredOnly);
            starredBtn.setAttribute('aria-pressed', String(libStarredOnly));
        }
        updateLibraryBackCount();

        const grid = $('lib-grid');
        grid.textContent = '';
        const empty = $('lib-empty');
        empty.hidden = filtered.length > 0;
        if (!filtered.length) {
            $('lib-empty-title').textContent = libMetasCache.length
                ? '没有符合当前筛选条件的对话'
                : '总库还是空的';
        }

        for (const m of filtered) {
            const cm = m.convMarks || { starred: false, completed: false, deleted: false };
            const card = document.createElement('article');
            card.className = 'lib-card' + (cm.deleted ? ' is-deleted' : '');
            card.dataset.convId = m.convId;
            card.dataset.platform = m.platform;

            const head = document.createElement('div');
            head.className = 'lib-card-head';
            const pill = document.createElement('span');
            pill.className = 'lib-platform-pill' + (m.platform === 'chatgpt' ? ' chatgpt' : '');
            pill.textContent = m.platform === 'gemini' ? 'Gemini' : m.platform === 'chatgpt' ? 'ChatGPT' : m.platform || '其他';
            const model = document.createElement('span');
            model.className = 'lib-model';
            model.textContent = m.model || '';
            model.title = m.model || '';
            const markGroup = document.createElement('span');
            markGroup.className = 'lib-card-marks';
            for (const t of ['starred', 'completed', 'deleted']) {
                const b = document.createElement('button');
                b.type = 'button';
                b.className = 'lib-mark-btn' + (t === 'deleted' ? ' lib-mark-del' : '') + (cm[t] ? ' active' : '');
                b.dataset.libMark = t;
                b.innerHTML = MARK_SVGS[t];
                b.title = t === 'starred' ? '会话星标（点击切换）' : t === 'completed' ? '会话已完成（点击切换）' : '会话归档删除（点击切换，默认列表隐藏）';
                b.setAttribute('aria-pressed', String(Boolean(cm[t])));
                b.addEventListener('click', (e) => {
                    e.stopPropagation();
                    toggleLibraryCardMark(m.convId, t);
                });
                markGroup.appendChild(b);
            }
            head.appendChild(pill);
            head.appendChild(model);
            head.appendChild(markGroup);
            card.appendChild(head);

            const title = document.createElement('div');
            title.className = 'lib-card-title';
            title.textContent = m.title || '未命名会话';
            title.title = m.title || '';
            card.appendChild(title);

            const metaRow = document.createElement('div');
            metaRow.className = 'lib-card-meta';
            const spanTime = document.createElement('span');
            spanTime.textContent = formatLibDate(m.updatedAt);
            const spanCnt = document.createElement('span');
            spanCnt.textContent = `${m.turnCount || 0} 条消息 · ${m.assetCount || 0} 附件`;
            metaRow.appendChild(spanTime);
            metaRow.appendChild(spanCnt);
            card.appendChild(metaRow);

            const foot = document.createElement('div');
            foot.className = 'lib-card-foot';
            const sc = document.createElement('span');
            sc.className = 'lib-star-count';
            sc.textContent = `★ ${m.starredMsgCount || 0} 条重点消息` + (m.completedMsgCount ? ` · ✓ ${m.completedMsgCount}` : '');
            const openHint = document.createElement('span');
            openHint.textContent = '打开阅读 →';
            foot.appendChild(sc);
            foot.appendChild(openHint);
            card.appendChild(foot);

            card.addEventListener('click', () => { openConversationFromLibrary(m.convId); });
            grid.appendChild(card);
        }
        if (scrollEl) scrollEl.scrollTop = prevScroll;
    }

    async function showLibraryView() {
        await loadLibraryMetas();
        const lib = $('library-view');
        const wb = $('workbench-shell');
        if (wb) wb.hidden = true;
        if (lib) lib.hidden = false;
        renderLibraryView();
    }

    async function toggleLibraryCardMark(convId, type) {
        const cached = libMetasCache.find((m) => m.convId === convId);
        if (cached) {
            const next = !Boolean(cached.convMarks && cached.convMarks[type]);
            cached.convMarks = Object.assign({ starred: false, completed: false, deleted: false }, cached.convMarks || {}, { [type]: next });
            if (!$('library-view').hidden) renderLibraryView();
        }
        const store = await getLibStore();
        try {
            await store.updateConvMarks(convId, type);
            await loadLibraryMetas();
            renderLibraryView();
        } catch (err) { showToast(`更新会话标记失败：${err.message || err}`); }
    }

    async function openConversationFromLibrary(convId) {
        const store = await getLibStore();
        try {
            const payload = await store.getPayload(convId);
            if (!payload) { showToast('该会话正文记录不存在或已被删除'); await loadLibraryMetas(); renderLibraryView(); return false; }
            const meta = libMetasCache.find((m) => m.convId === convId);
            return loadArchiveData(payload, `${meta ? meta.title : convId}.json`, null, convId);
        } catch (err) {
            showToast(`从总库打开失败：${err.message || err}`);
            return false;
        }
    }

    function upsertConversationsBackground(convs) {
        if (!convs || !convs.length) return Promise.resolve();
        const p = (async () => {
            try {
                const store = await getLibStore();
                for (const c of convs) {
                    try { await store.upsertConversation(c, { isNewImport: true }); } catch (_) {}
                }
                await loadLibraryMetas();
                if ($('library-view') && !$('library-view').hidden) renderLibraryView();
            } catch (_) {}
        })();
        libBgTasks.add(p);
        p.finally(() => libBgTasks.delete(p));
        return p;
    }

    async function importLibraryJsonData(data, opts = {}) {
        const LS = LibStoreApi();
        const { conversations, errors } = LS.parseImportData(data, Adapters());
        const store = await getLibStore();
        let imported = 0;
        for (const c of conversations) {
            try {
                await store.upsertConversation(c, { isNewImport: opts.isNewImport !== false });
                imported += 1;
            } catch (err) { errors.push(err.message || String(err)); }
        }
        await loadLibraryMetas();
        if (!$('library-view').hidden) renderLibraryView();
        return { imported, errors };
    }

    function readBlobAs(file, mode) {
        if (mode === 'arrayBuffer' && typeof file.arrayBuffer === 'function') return file.arrayBuffer();
        if (mode === 'text' && typeof file.text === 'function') return file.text();
        return new Promise((resolve, reject) => {
            const r = new FileReader();
            r.onload = () => resolve(r.result);
            r.onerror = () => reject(r.error || new Error('读取文件失败'));
            if (mode === 'arrayBuffer') r.readAsArrayBuffer(file); else r.readAsText(file, 'utf-8');
        });
    }

    async function importLibraryFiles(fileList) {
        const files = Array.from(fileList || []);
        if (!files.length) return { imported: 0, errors: [] };
        const store = await getLibStore();
        const JSZipCtor = root.JSZip;
        let imported = 0;
        const errors = [];
        for (let i = 0; i < files.length; i++) {
            const f = files[i];
            const name = String(f.name || '');
            if ($('lib-storage-status')) $('lib-storage-status').textContent = `正在导入 ${i + 1}/${files.length}：${name}`;
            try {
                if (/\.zip$/i.test(name) || /zip/i.test(f.type || '')) {
                    if (!JSZipCtor) throw new Error('ZIP 组件未加载');
                    const buf = await readBlobAs(f, 'arrayBuffer');
                    const zip = await JSZipCtor.loadAsync(buf);
                    const jsonPaths = Object.keys(zip.files).filter((p) => !zip.files[p].dir && /\.json$/i.test(p) && !/(^|\/)__MACOSX\//.test(p));
                    let zipConvCount = 0;
                    for (const jp of jsonPaths) {
                        try {
                            const text = await zip.files[jp].async('string');
                            const parsed = LibStoreApi().parseImportData(text, Adapters());
                            for (const conv of parsed.conversations) {
                                const payload = LibStoreApi().serializeConvPayload(conv);
                                if (LibStoreApi().attachZipFilesToPayload) await LibStoreApi().attachZipFilesToPayload(zip, payload);
                                await store.upsertConversation(conv, { isNewImport: true, payload });
                                imported += 1;
                                zipConvCount += 1;
                            }
                        } catch (_) {}
                    }
                    if (!jsonPaths.length || zipConvCount === 0) errors.push(`${name}：未找到可导入的对话 JSON`);
                } else if (/\.json$/i.test(name) || !name || /json/.test(f.type || '')) {
                    const text = await readBlobAs(f, 'text');
                    const res = await importLibraryJsonData(text, { isNewImport: true });
                    imported += res.imported;
                    if (!res.imported && res.errors.length) errors.push(`${name}：${res.errors[0]}`);
                } else {
                    continue;
                }
            } catch (err) {
                errors.push(`${name}：${err.message || err}`);
            }
        }
        await loadLibraryMetas();
        if (!$('library-view').hidden) renderLibraryView();
        if ($('lib-storage-status')) {
            $('lib-storage-status').textContent = libStorePersistent ? 'IndexedDB 已连接 · 本地自动持久化' : '当前使用内存临时总库';
        }
        showToast(`已导入 ${imported} 篇对话到总库${errors.length ? `（${errors.length} 项跳过）` : ''}`);
        return { imported, errors };
    }

    let streamAssetSessionActive = false;
    let streamAssetIdleTimer = null;
    let streamAssetDirtyConv = null;

    function scheduleStreamAssetFlush(conv) {
        if (conv) streamAssetDirtyConv = conv;
        if (streamAssetIdleTimer) clearTimeout(streamAssetIdleTimer);
        streamAssetIdleTimer = setTimeout(() => {
            streamAssetIdleTimer = null;
            flushStreamAssetWrites().catch(() => {});
        }, 2500);
    }

    async function flushStreamAssetWrites() {
        if (streamAssetIdleTimer) { clearTimeout(streamAssetIdleTimer); streamAssetIdleTimer = null; }
        const conv = streamAssetDirtyConv || currentConv();
        streamAssetDirtyConv = null;
        if (conv) await syncConvNow(conv);
    }

    function finishStreamAssetSession() {
        streamAssetSessionActive = false;
        flushStreamAssetWrites().catch(() => {});
    }

    function scheduleLibrarySync(conv, delayMs = 700) {
        if (!conv || !LibStoreApi()) return;
        if (libSyncTimers.has(conv)) clearTimeout(libSyncTimers.get(conv));
        const timer = setTimeout(() => {
            libSyncTimers.delete(conv);
            syncConvNow(conv).catch(() => {});
        }, delayMs);
        libSyncTimers.set(conv, timer);
    }

    async function syncConvNow(conv) {
        if (!conv) return;
        try {
            const store = await getLibStore();
            await store.upsertConversation(conv, { isNewImport: false });
            await loadLibraryMetas();
            if (!$('library-view').hidden) renderLibraryView();
        } catch (_) {}
    }

    async function flushLibrarySync() {
        const pendingConvs = Array.from(libSyncTimers.keys());
        for (const t of libSyncTimers.values()) clearTimeout(t);
        libSyncTimers.clear();
        for (const c of pendingConvs) await syncConvNow(c);
        if (libBgTasks.size) await Promise.all(Array.from(libBgTasks));
        return true;
    }

    function selectAllVisibleNodes() {
        const conv = currentConv();
        if (!conv) return;
        state.defaultSelectionMode = 'all';
        lsSet(LS_KEYS.defaultSelectionMode, 'all');
        getConvUi(conv).defaultChecked = true;
        for (const n of getFilteredLeftItems(conv).filtered) setNodeChecked(conv, n, true);
        renderLeftList({ keepListScroll: true });
        updateCheckedSummary();
        syncDetailCheckDom();
        renderReadingPane();
        persistSelectionSnapshot(conv);
    }

    const wheelStepState = { accum: 0, dir: 0, lastTs: 0, lastStepTs: 0 };
    const msgListBoundaryState = { lockDir: 0, lockUntil: 0 };
    const dragState = {
        tracking: false, active: false, conv: null,
        startNodeId: null, startRowEl: null, startIdx: -1, lastSweptIdx: -1,
        targetChecked: true, startX: 0, startY: 0,
        suppressClick: false, autoRaf: 0, autoDir: 0, lastClientX: 0, lastClientY: 0
    };

    function wireListGestures() {
        const listEl = $('msg-list');
        if (!listEl) return;
        const rows = () => Array.from(listEl.querySelectorAll('.msg-selectable'));
        const setRowDomChecked = (rowEl, val) => {
            if (!rowEl || !rowEl.querySelectorAll) return;
            rowEl.querySelectorAll('input.row-check').forEach((cb) => { cb.checked = Boolean(val); });
        };
        const rowIndex = (rowEl) => rows().indexOf(rowEl);

        const applyIndexRange = (fromIdx, toIdx) => {
            const all = rows();
            const conv = dragState.conv;
            if (!conv || !all.length) return;
            const lo = Math.max(0, Math.min(fromIdx, toIdx));
            const hi = Math.min(all.length - 1, Math.max(fromIdx, toIdx));
            for (let i = lo; i <= hi; i++) {
                const node = conv.nodesById.get(all[i].dataset.nodeId);
                if (!node) continue;
                setNodeChecked(conv, node, dragState.targetChecked);
                setRowDomChecked(all[i], dragState.targetChecked);
            }
        };

        const findRowFromEvent = (e) => {
            let r = e.target && e.target.closest ? e.target.closest('.msg-selectable') : null;
            if (r && listEl.contains(r)) return r;
            if (typeof document.elementFromPoint === 'function' && Number.isFinite(e.clientX) && Number.isFinite(e.clientY)) {
                try {
                    const el = document.elementFromPoint(e.clientX, e.clientY);
                    r = el && el.closest ? el.closest('.msg-selectable') : null;
                    if (r && listEl.contains(r)) return r;
                } catch (_) {}
            }
            const all = rows();
            for (const row of all) {
                const b = row.getBoundingClientRect();
                if (b.height > 0 && e.clientY >= b.top && e.clientY <= b.bottom) return row;
            }
            return null;
        };

        const sweepToRow = (rowEl) => {
            if (!rowEl) return;
            const curIdx = rowIndex(rowEl);
            if (curIdx < 0) return;
            const from = dragState.lastSweptIdx >= 0 ? dragState.lastSweptIdx : curIdx;
            applyIndexRange(from, curIdx);
            dragState.lastSweptIdx = curIdx;
            updateCheckedSummary();
        };

        const findRowNearClientY = (y) => {
            const rect = listEl.getBoundingClientRect();
            if (typeof document.elementFromPoint === 'function' && rect.width > 0) {
                try {
                    const x = Math.min(Math.max((rect.left || 0) + 10, dragState.lastClientX), (rect.right || rect.width) - 10);
                    const el = document.elementFromPoint(x, y);
                    const r = el && el.closest ? el.closest('.msg-selectable') : null;
                    if (r && listEl.contains(r)) return r;
                } catch (_) {}
            }
            const all = rows();
            for (const row of all) {
                const b = row.getBoundingClientRect();
                if (b.height > 0 && y >= b.top && y <= b.bottom) return row;
            }
            return all.length ? (dragState.autoDir < 0 ? all[0] : all[all.length - 1]) : null;
        };

        const stopAutoScroll = () => {
            dragState.autoDir = 0;
            if (dragState.autoRaf && typeof window.cancelAnimationFrame === 'function') window.cancelAnimationFrame(dragState.autoRaf);
            dragState.autoRaf = 0;
        };

        const maybeUpdateAutoScroll = (e) => {
            const rect = listEl.getBoundingClientRect();
            if (!rect || (rect.bottom - rect.top) < 10) { stopAutoScroll(); return; }
            const EDGE = 28;
            let dir = 0;
            if (e.clientY - rect.top < EDGE) dir = -1;
            else if (rect.bottom - e.clientY < EDGE) dir = 1;
            dragState.autoDir = dir;
            if (!dir || dragState.autoRaf || typeof window.requestAnimationFrame !== 'function') return;
            const tick = () => {
                if (!dragState.active || !dragState.autoDir) { dragState.autoRaf = 0; return; }
                listEl.scrollTop = Math.max(0, listEl.scrollTop + dragState.autoDir * 14);
                const edgeRow = findRowNearClientY(dragState.lastClientY);
                if (edgeRow) sweepToRow(edgeRow);
                dragState.autoRaf = window.requestAnimationFrame(tick);
            };
            dragState.autoRaf = window.requestAnimationFrame(tick);
        };

        listEl.addEventListener('wheel', (e) => {
            if (state.viewMode !== 'detail') return;
            if (e.deltaY === 0 || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
            e.preventDefault();
            const conv = currentConv();
            if (!conv) return;
            const { filtered } = getFilteredLeftItems(conv);
            if (!filtered.length) return;
            const dir = e.deltaY > 0 ? 1 : -1;
            const absDy = Math.abs(e.deltaY);
            const now = Date.now();
            if (now - wheelStepState.lastTs > 180 || (wheelStepState.dir && wheelStepState.dir !== dir)) wheelStepState.accum = 0;
            wheelStepState.dir = dir;
            wheelStepState.lastTs = now;
            let stepped = false;
            if (absDy >= 50 || (e.deltaMode === 1 && absDy >= 3)) {
                wheelStepState.accum = 0;
                wheelStepState.lastStepTs = now;
                stepped = true;
            } else {
                wheelStepState.accum += absDy;
                if (wheelStepState.accum >= 36 && (now - wheelStepState.lastStepTs >= 45)) {
                    wheelStepState.accum = 0;
                    wheelStepState.lastStepTs = now;
                    stepped = true;
                }
            }
            if (!stepped) return;
            let idx = filtered.findIndex((n) => n.id === state.selectedNodeId);
            if (idx < 0) idx = dir > 0 ? -1 : 0;
            const res = stepWheelBoundary(msgListBoundaryState, dir, idx, filtered.length);
            if (res.changed) selectNode(filtered[res.index].id, { scrollLeft: true });
            else if (res.hint) showToast(res.hint);
        }, { passive: false });

        listEl.addEventListener('pointerdown', (e) => {
            if (e.button !== undefined && e.button !== 0) return;
            if (e.shiftKey || e.ctrlKey || e.metaKey || e.altKey) return;
            const rowEl = e.target && e.target.closest ? e.target.closest('.msg-selectable') : null;
            if (!rowEl || !listEl.contains(rowEl)) return;
            const conv = currentConv();
            if (!conv) return;
            const node = conv.nodesById.get(rowEl.dataset.nodeId);
            if (!node) return;
            const idx = rowIndex(rowEl);
            dragState.conv = conv;
            dragState.startNodeId = node.id;
            dragState.startRowEl = rowEl;
            dragState.startIdx = idx;
            dragState.lastSweptIdx = idx;
            dragState.startX = e.clientX || 0;
            dragState.startY = e.clientY || 0;
            dragState.lastClientX = dragState.startX;
            dragState.lastClientY = dragState.startY;

            if (e.target.closest('.row-check, .row-check-hit')) {
                e.preventDefault();
                e.stopPropagation();
                dragState.targetChecked = !isNodeCheckedForConv(conv, node);
                dragState.active = true;
                dragState.tracking = false;
                dragState.suppressClick = true;
                lastCheckAnchorId = node.id;
                listEl.classList.add('is-drag-selecting');
                setNodeChecked(conv, node, dragState.targetChecked);
                setRowDomChecked(rowEl, dragState.targetChecked);
                updateCheckedSummary();
                syncDetailCheckDom();
                        return;
            }

            if (e.target.closest('button, a, input, select, textarea, .row-branch, .mark-btn')) return;
            dragState.tracking = true;
            dragState.active = false;
            dragState.suppressClick = false;
        });

        window.addEventListener('pointermove', (e) => {
            if (!dragState.tracking && !dragState.active) return;
            dragState.lastClientX = e.clientX || 0;
            dragState.lastClientY = e.clientY || 0;
            if (dragState.tracking && !dragState.active) {
                const curRow = findRowFromEvent(e);
                const crossed = Math.abs(dragState.lastClientY - dragState.startY) > 6 && curRow && curRow !== dragState.startRowEl;
                if (crossed) {
                    const conv = dragState.conv;
                    const startNode = conv && conv.nodesById.get(dragState.startNodeId);
                    if (!conv || !startNode) { dragState.tracking = false; return; }
                    dragState.targetChecked = !isNodeCheckedForConv(conv, startNode);
                    dragState.active = true;
                    dragState.tracking = false;
                    dragState.suppressClick = true;
                    lastCheckAnchorId = dragState.startNodeId;
                    listEl.classList.add('is-drag-selecting');
                    applyIndexRange(dragState.startIdx, rowIndex(curRow));
                    dragState.lastSweptIdx = rowIndex(curRow);
                    updateCheckedSummary();
                    syncDetailCheckDom();
                            }
                return;
            }
            if (dragState.active) {
                e.preventDefault();
                sweepToRow(findRowFromEvent(e));
                maybeUpdateAutoScroll(e);
            }
        });

        const finishDrag = () => {
            if (!dragState.tracking && !dragState.active) return;
            const conv = dragState.conv;
            const wasActive = dragState.active;
            dragState.tracking = false;
            dragState.active = false;
            stopAutoScroll();
            listEl.classList.remove('is-drag-selecting');
            if (wasActive) {
                if (conv) {
                    persistSelectionSnapshot(conv);
                    updateCheckedSummary();
                    syncDetailCheckDom();
                            }
                dragState.suppressClick = true;
                setTimeout(() => { dragState.suppressClick = false; }, 0);
            } else {
                dragState.suppressClick = false;
            }
        };
        window.addEventListener('pointerup', finishDrag);
        window.addEventListener('pointercancel', finishDrag);

        listEl.addEventListener('click', (e) => {
            if (dragState.suppressClick) {
                e.preventDefault();
                e.stopPropagation();
                e.stopImmediatePropagation();
                dragState.suppressClick = false;
            }
        }, true);

        document.addEventListener('keydown', (e) => {
            if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
            if (e.key !== 'a' && e.key !== 'A') return;
            const t = e.target;
            if (t && t.closest && t.closest('input, textarea, select, [contenteditable="true"]')) return;
            let modalOpen = false;
            document.querySelectorAll('.modal-backdrop').forEach((m) => { if (!m.hidden) modalOpen = true; });
            if (modalOpen) return;
            if ($('workbench-shell') && $('workbench-shell').hidden) return;
            const leftCol = $('left-col');
            if (!leftCol) return;
            const inLeft = (t && leftCol.contains(t)) || (document.activeElement && leftCol.contains(document.activeElement));
            if (!inLeft) return;
            e.preventDefault();
            selectAllVisibleNodes();
        });
    }

    function persistLibraryFilters() {
        const data = {
            platform: $('lib-filter-platform') ? $('lib-filter-platform').value : 'all',
            timeRange: $('lib-filter-time') ? $('lib-filter-time').value : 'all',
            status: $('lib-filter-status') ? $('lib-filter-status').value : 'all',
            sortBy: $('lib-filter-sort') ? $('lib-filter-sort').value : 'updatedAt',
            starredOnly: Boolean(libStarredOnly)
        };
        lsSet(LS_KEYS.libraryFilters, JSON.stringify(data));
    }

    function restoreLibraryFilters() {
        const saved = lsGetJson(LS_KEYS.libraryFilters, null);
        if (!saved) return;
        const applySel = (id, val) => {
            const el = $(id);
            if (el && typeof val === 'string' && Array.from(el.options || []).some((o) => o.value === val)) el.value = val;
        };
        applySel('lib-filter-platform', saved.platform);
        applySel('lib-filter-time', saved.timeRange);
        applySel('lib-filter-status', saved.status);
        applySel('lib-filter-sort', saved.sortBy);
        libStarredOnly = Boolean(saved.starredOnly);
        const starredBtn = $('lib-btn-starred');
        if (starredBtn) {
            starredBtn.classList.toggle('active', libStarredOnly);
            starredBtn.setAttribute('aria-pressed', String(libStarredOnly));
        }
    }

    function onClick(id, fn) {
        const el = $(id);
        if (el) el.addEventListener('click', fn);
        return el;
    }

    function onEvent(id, type, fn) {
        const el = $(id);
        if (el) el.addEventListener(type, fn);
        return el;
    }

    function wireLibraryEvents() {
        restoreLibraryFilters();
        onClick('btn-back-library', () => { showLibraryView(); });

        onClick('lib-btn-starred', () => {
            libStarredOnly = !libStarredOnly;
            persistLibraryFilters();
            renderLibraryView();
        });
        onEvent('lib-filter-keyword', 'input', () => renderLibraryView());
        for (const id of ['lib-filter-platform', 'lib-filter-time', 'lib-filter-status', 'lib-filter-sort']) {
            onEvent(id, 'change', () => { persistLibraryFilters(); renderLibraryView(); });
        }
        onClick('lib-btn-reset-filters', () => {
            const kw = $('lib-filter-keyword'), plat = $('lib-filter-platform'), time = $('lib-filter-time'), status = $('lib-filter-status'), sort = $('lib-filter-sort');
            if (kw) kw.value = '';
            if (plat) plat.value = 'all';
            if (time) time.value = 'all';
            if (status) status.value = 'all';
            if (sort) sort.value = 'updatedAt';
            libStarredOnly = false;
            persistLibraryFilters();
            renderLibraryView();
        });

        onClick('lib-btn-import-json', () => { const el = $('lib-input-json'); if (el) el.click(); });
        onClick('lib-empty-import', () => { const el = $('lib-input-json'); if (el) el.click(); });
        onClick('lib-btn-import-zip', () => { const el = $('lib-input-zip'); if (el) el.click(); });
        onClick('lib-btn-import-dir', () => { const el = $('lib-input-dir'); if (el) el.click(); });

        onEvent('lib-input-json', 'change', (e) => { importLibraryFiles(e.target.files); e.target.value = ''; });
        onEvent('lib-input-zip', 'change', (e) => { importLibraryFiles(e.target.files); e.target.value = ''; });
        onEvent('lib-input-dir', 'change', (e) => { importLibraryFiles(e.target.files); e.target.value = ''; });

        onClick('lib-btn-export-index', async () => {
            await loadLibraryMetas();
            downloadBlob(JSON.stringify(libMetasCache, null, 2), `chat-archive-library-index-${new Date().toISOString().slice(0, 10)}.json`, 'application/json;charset=utf-8');
            showToast(`已导出总库索引（${libMetasCache.length} 条元数据记录）`);
        });

        onClick('lib-btn-clear', async (e) => {
            e.stopPropagation();
            const btn = $('lib-btn-clear');
            if (!btn) return;
            if (!libClearArmed) {
                libClearArmed = true;
                btn.textContent = '确认清空总库？';
                btn.classList.add('btn-danger-armed');
                if (libClearTimer) clearTimeout(libClearTimer);
                libClearTimer = setTimeout(() => {
                    libClearArmed = false;
                    btn.textContent = '清空总库';
                    btn.classList.remove('btn-danger-armed');
                }, 4000);
                return;
            }
            if (libClearTimer) clearTimeout(libClearTimer);
            libClearArmed = false;
            btn.textContent = '清空总库';
            btn.classList.remove('btn-danger-armed');
            const store = await getLibStore();
            await store.clearAll();
            await loadLibraryMetas();
            renderLibraryView();
            showToast('已清空总库（IndexedDB 两张表均已清空）');
        });

        const libView = $('library-view');
        if (libView) {
            libView.addEventListener('dragover', (e) => { e.preventDefault(); });
            libView.addEventListener('drop', (e) => {
                e.preventDefault();
                if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length) importLibraryFiles(e.dataTransfer.files);
            });
        }
    }

    function renderAll(opts = {}) {
        const conv = currentConv();
        if (branchPopoverEl && branchPopoverConvId !== (conv && (conv.id || conv.conversationId || null))) closeBranchPopover();
        renderLeftHeader(conv);
        renderLeftList({ keepListScroll: Boolean(opts.keepListScroll) });
        renderReadingPane();
    }

    // ----- Public branch navigation -----

    function switchBranch(parentNodeId, childNodeId) {
        const conv = currentConv();
        if (!conv) return;
        const ui = getConvUi(conv);
        ui.branchSelection[parentNodeId || Adapters().VIRTUAL_ROOT] = childNodeId;
        const newPath = Adapters().getActivePathIds(conv, ui.branchSelection);
        const chosen = conv.nodesById.get(childNodeId);
        if (chosen && !Adapters().PROCESS_KINDS.has(chosen.kind)) state.selectedNodeId = childNodeId;
        else {
            const start = newPath.indexOf(childNodeId);
            const nonProc = newPath.slice(Math.max(0, start)).map((id) => conv.nodesById.get(id)).find((n) => n && !Adapters().PROCESS_KINDS.has(n.kind));
            if (nonProc) state.selectedNodeId = nonProc.id;
        }
        renderAll({ keepListScroll: true });
    }

    function jumpToNode(nodeId) {
        const conv = currentConv();
        if (!conv || !conv.nodesById.has(nodeId)) return;
        const ui = getConvUi(conv);
        const chain = [];
        let cur = conv.nodesById.get(nodeId);
        const guard = new Set();
        while (cur && !guard.has(cur.id)) {
            guard.add(cur.id);
            chain.push(cur);
            cur = cur.parentId ? conv.nodesById.get(cur.parentId) : null;
        }
        chain.reverse();
        for (const n of chain) {
            const pKey = n.parentId || Adapters().VIRTUAL_ROOT;
            ui.branchSelection[pKey] = n.id;
        }
        const target = conv.nodesById.get(nodeId);
        if (target && Adapters().PROCESS_KINDS.has(target.kind)) {
            const owner = chain.slice(chain.indexOf(target) + 1).find((n) => !Adapters().PROCESS_KINDS.has(n.kind));
            state.selectedNodeId = owner ? owner.id : nodeId;
        } else state.selectedNodeId = nodeId;
        renderAll({ keepListScroll: true });
    }

    // ----- Event wiring -----

    function wireEvents() {
        const savedTheme = lsGet(LS_KEYS.theme);
        themeAutoFollowSystem = !savedTheme;
        let systemPrefersLight = false;
        try { systemPrefersLight = Boolean(window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches); } catch (_) {}
        applyTheme(savedTheme || (systemPrefersLight ? 'light' : 'dark'), Boolean(savedTheme));
        try {
            const mqDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)');
            if (mqDark && typeof mqDark.addEventListener === 'function') {
                mqDark.addEventListener('change', (e) => {
                    if (themeAutoFollowSystem) applyTheme(e.matches ? 'dark' : 'light', false);
                });
            }
        } catch (_) {}
        state.density = lsGet(LS_KEYS.density) === 'comfortable' ? 'comfortable' : 'compact';
        state.defaultSelectionMode = lsGet(LS_KEYS.defaultSelectionMode) === 'none' ? 'none' : 'all';
        state.viewMode = lsGet(LS_KEYS.viewMode) === 'stream' ? 'stream' : 'detail';
        state.infoCollapsed = lsGet(LS_KEYS.infoCollapsed) === '1' || lsGet(LS_KEYS.infoCollapsed) === 'true';
        const savedRW = Number(lsGet(LS_KEYS.readingWidth));
        if (Number.isFinite(savedRW) && savedRW >= MIN_READING_WIDTH) state.readingWidth = savedRW;
        state.readingFullWidth = lsGet(LS_KEYS.readingFullWidth) === '1' || lsGet(LS_KEYS.readingFullWidth) === 'true';
        applyLeftWidth(Number(lsGet(LS_KEYS.leftWidth)) || 380);
        applyReadingWidth(false);
        window.addEventListener('resize', () => applyReadingWidth(false));

        try {
            const saved = JSON.parse(lsGet(LS_KEYS.settings) || 'null');
            if (saved && typeof saved === 'object') {
                for (const k of Object.keys(state.settings)) {
                    if (saved[k] !== undefined) state.settings[k] = saved[k];
                }
            }
        } catch (_) {}

        onClick('btn-open-files', () => { const el = $('file-input'); if (el) el.click(); });
        onEvent('file-input', 'change', (e) => {
            handleFiles(e.target.files);
            e.target.value = '';
        });

        onEvent('conv-selector', 'change', (e) => {
            const idx = Number(e.target.value);
            if (!Number.isInteger(idx) || !state.conversations[idx]) return;
            state.activeConvIndex = idx;
            const conv = state.conversations[idx];
            const base = getBaseLeftItems(conv);
            state.selectedNodeId = base.length ? base[base.length - 1].id : null;
            renderAll();
            scrollSelectedLeftRowToCenter();
        });

        onClick('btn-theme', () => {
            const cur = document.documentElement.getAttribute('data-theme');
            themeAutoFollowSystem = false;
            applyTheme(cur === 'dark' ? 'light' : 'dark', true);
        });

        onClick('btn-copy-md', () => { copyMarkdown().catch((err) => showToast('复制失败：' + (err.message || err))); });
        onClick('btn-download-md-text', () => { downloadMarkdown(false); });
        onClick('btn-download-md-images', () => { downloadMarkdown(true); });
        onClick('btn-download-zip', () => { downloadExportZip(); });
        onClick('btn-download-json', () => { downloadCurrentJson(); });
        const assetSyncStatusEl = onClick('asset-sync-status', () => {
            if (!window.__caLastSyncReport) return;
            copyText(JSON.stringify(window.__caLastSyncReport, null, 2)).then((ok) => {
                showToast(ok ? '已复制实测耗时明细到剪贴板' : '复制失败，请检查剪贴板权限');
            });
        });
        if (assetSyncStatusEl) assetSyncStatusEl.style.cursor = 'pointer';
        onClick('btn-download-menu', (e) => {
            e.stopPropagation();
            const menu = $('download-menu');
            if (!menu) return;
            const nextHidden = !menu.hidden;
            menu.hidden = nextHidden;
            const menuBtn = $('btn-download-menu');
            if (menuBtn) menuBtn.setAttribute('aria-expanded', String(!nextHidden));
            if (!nextHidden) refreshMarkExportCounts();
        });
        document.addEventListener('click', (e) => {
            const dSplit = $('download-split');
            if (dSplit && !dSplit.contains(e.target)) closeDownloadMenu();
        });
        document.querySelectorAll('#download-menu [data-mark-action]').forEach((btn) => {
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                const mt = btn.dataset.markType, action = btn.dataset.markAction || 'copy';
                closeDownloadMenu();
                runMarkExport(mt, action);
            });
        });
        document.querySelectorAll('#download-menu [data-batch-mark]').forEach((btn) => {
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                const type = btn.dataset.batchMark;
                closeDownloadMenu();
                batchMarkCheckedNodes(type);
            });
        });
        onClick('btn-open-export', openExportModal);
        wireLibraryEvents();
        wireListGestures();
        onClick('btn-close-export', closeExportModal);
        onEvent('export-modal', 'click', (e) => { if (e.target === $('export-modal')) closeExportModal(); });

        onEvent('lightbox', 'click', (e) => {
            if (e.target === $('lightbox') || (e.target.classList && e.target.classList.contains('lightbox-stage'))) closeLightbox();
        });
        if ($('lightbox-close')) $('lightbox-close').addEventListener('click', () => closeLightbox());
        onClick('lightbox-prev', (e) => { e.stopPropagation(); stepLightbox(-1); });
        onClick('lightbox-next', (e) => { e.stopPropagation(); stepLightbox(1); });
        {
            const lb = $('lightbox');
            const lbImg = $('lightbox-img');
            if (lb) {
                wireWheelCycle(lb, {
                    key: 'lightbox',
                    getIndex: () => lbIndex,
                    getCount: () => lbItems.length,
                    boundaryLoop: true,
                    onStep: (dir, nextIdx) => {
                        lbIndex = nextIdx;
                        renderLightboxCurrent();
                    },
                    handleCtrlZoom: (e) => setLightboxZoomAt(lbZoom * (e.deltaY < 0 ? 1.2 : 1 / 1.2), e.clientX, e.clientY)
                });
            }
            if (lbImg) {
                lbImg.addEventListener('dblclick', (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    if (lbZoom > 1) setLightboxZoomAt(1, 0, 0);
                    else setLightboxZoomAt(2, e.clientX, e.clientY);
                });
                lbImg.addEventListener('pointerdown', (e) => {
                    if (lbZoom <= 1 || e.button !== 0) return;
                    e.preventDefault();
                    e.stopPropagation();
                    const startX = e.clientX, startY = e.clientY;
                    const origPanX = lbPanX, origPanY = lbPanY;
                    lbImg.style.cursor = 'grabbing';
                    const onMove = (ev) => {
                        lbPanX = origPanX + (ev.clientX - startX);
                        lbPanY = origPanY + (ev.clientY - startY);
                        applyLightboxTransform(false);
                    };
                    const onUp = () => {
                        window.removeEventListener('pointermove', onMove, true);
                        window.removeEventListener('pointerup', onUp, true);
                        lbDragCleanup = null;
                        applyLightboxTransform(false);
                    };
                    if (lbDragCleanup) lbDragCleanup();
                    lbDragCleanup = onUp;
                    window.addEventListener('pointermove', onMove, true);
                    window.addEventListener('pointerup', onUp, true);
                });
            }
        }

        for (const segId of ['view-mode-toggle', 'mark-filter-toggle', 'branch-scope-toggle', 'density-toggle']) {
            wireWheelCycle($(segId), { key: 'seg-group' });
        }
        {
            const widthSteps = [760, 920, 1100, 1320, 'full'];
            wireWheelCycle($('btn-reading-width'), {
                key: 'reading-width',
                getCount: () => widthSteps.length,
                getIndex: () => {
                    if (state.readingFullWidth) return widthSteps.length - 1;
                    const exact = widthSteps.indexOf(state.readingWidth);
                    if (exact >= 0) return exact;
                    let best = 0, bestDist = Infinity;
                    widthSteps.slice(0, -1).forEach((w, i) => {
                        const d = Math.abs(state.readingWidth - w);
                        if (d < bestDist) { bestDist = d; best = i; }
                    });
                    return best;
                },
                onStep: (dir, nextIdx) => {
                    const preset = widthSteps[nextIdx];
                    state.readingFullWidth = preset === 'full';
                    if (typeof preset === 'number') state.readingWidth = preset;
                    applyReadingWidth(true);
                    showToast(preset === 'full' ? '阅读宽度：100% 铺满' : `阅读宽度：${preset}px`);
                }
            });
        }
        document.querySelectorAll('#library-view select, #export-modal select, #lib-filter-mark, #lib-sort').forEach((sel) => {
            wireWheelCycle(sel, {
                key: 'select',
                getCount: () => sel.options.length,
                getIndex: () => sel.selectedIndex,
                onStep: (dir, nextIdx) => {
                    const opt = sel.options[nextIdx];
                    if (!opt) return;
                    sel.value = opt.value;
                    sel.selectedIndex = nextIdx;
                    sel.dispatchEvent(new Event('change', { bubbles: true }));
                }
            });
        });

        // Export settings controls
        document.querySelectorAll('input[name="opt-commentary"]').forEach((r) => {
            r.addEventListener('change', () => {
                if (!r.checked) return;
                state.settings.commentaryMode = r.value;
                persistSettings();
                const conv = currentConv();
                if (conv) {
                    const base = getBaseLeftItems(conv);
                    if (base.length && !base.some((n) => n.id === state.selectedNodeId)) state.selectedNodeId = base[0].id;
                }
                renderLeftHeader(conv);
                renderLeftList({ keepListScroll: true });
                renderReadingPane();
            });
        });
        document.querySelectorAll('input[name="opt-citation"]').forEach((r) => {
            r.addEventListener('change', () => {
                if (!r.checked) return;
                state.settings.citationMode = r.value;
                persistSettings();
                renderLeftList({ keepListScroll: true });
                renderReadingPane();
            });
        });
        const toggleMap = [
            ['opt-include-thinking', 'includeThinking'],
            ['opt-include-tools', 'includeTools'],
            ['opt-include-text-attachments', 'includeTextAttachments'],
            ['opt-include-artifact', 'includeArtifactContent'],
            ['opt-include-timestamps', 'includeTimestamps']
        ];
        for (const [id, key] of toggleMap) {
            onEvent(id, 'change', (e) => {
                state.settings[key] = e.target.checked;
                persistSettings();
            });
        }

        onClick('btn-select-all-visible', selectAllVisibleNodes);
        onClick('btn-select-none-visible', () => {
            const conv = currentConv();
            if (!conv) return;
            state.defaultSelectionMode = 'none';
            lsSet(LS_KEYS.defaultSelectionMode, 'none');
            const ui = getConvUi(conv);
            const hasFilter = Boolean(state.searchQuery.trim()) || (ui.markFilter && ui.markFilter !== 'all');
            if (!hasFilter) {
                ui.defaultChecked = false;
                ui.manualOverrides = seedManualOverrides(conv, {});
            } else {
                for (const n of getFilteredLeftItems(conv).filtered) setNodeChecked(conv, n, false);
            }
            renderLeftList({ keepListScroll: true });
            renderReadingPane();
                persistSelectionSnapshot(conv);
        });
        onClick('btn-reset-overrides', () => {
            const conv = currentConv();
            if (!conv) return;
            state.defaultSelectionMode = 'all';
            lsSet(LS_KEYS.defaultSelectionMode, 'all');
            const ui = getConvUi(conv);
            ui.defaultChecked = true;
            ui.manualOverrides = seedManualOverrides(conv, {});
            clearSelectionSnapshot(conv.id);
            renderLeftList({ keepListScroll: true });
            renderReadingPane();
            });

        onEvent('msg-search', 'input', (e) => {
            state.searchQuery = e.target.value || '';
            renderLeftList({ keepListScroll: true });
        });

        onClick('btn-clear-filters', () => {
            const conv = currentConv();
            state.searchQuery = '';
            const input = $('msg-search');
            if (input) input.value = '';
            if (conv) {
                const ui = getConvUi(conv);
                ui.markFilter = 'all';
                lsSet(LS_KEYS.markFilter, 'all');
                renderLeftHeader(conv);
                renderLeftList({ keepListScroll: true });
            }
        });

        onClick('btn-jump-first', () => {
            const conv = currentConv();
            if (!conv) return;
            const { filtered } = getFilteredLeftItems(conv);
            if (filtered.length) selectNode(filtered[0].id);
        });
        onClick('btn-jump-last', () => {
            const conv = currentConv();
            if (!conv) return;
            const { filtered } = getFilteredLeftItems(conv);
            if (filtered.length) selectNode(filtered[filtered.length - 1].id);
        });

        onClick('branch-scope-toggle', (e) => {
            const btn = e.target.closest('[data-scope]');
            if (!btn) return;
            const conv = currentConv();
            if (!conv) return;
            getConvUi(conv).scope = btn.dataset.scope === 'all' ? 'all' : 'current';
            lsSet(LS_KEYS.branchScope, getConvUi(conv).scope);
            renderLeftHeader(conv);
            renderLeftList({ keepListScroll: true });
            updateCheckedSummary();
            });

        onClick('density-toggle', (e) => {
            const btn = e.target.closest('[data-density]');
            if (!btn) return;
            state.density = btn.dataset.density === 'comfortable' ? 'comfortable' : 'compact';
            lsSet(LS_KEYS.density, state.density);
            renderLeftHeader(currentConv());
            renderLeftList({ keepListScroll: true });
        });

        onClick('mark-filter-toggle', (e) => {
            const btn = e.target.closest('[data-mark-filter]');
            if (!btn) return;
            const conv = currentConv();
            if (!conv) return;
            const val = btn.dataset.markFilter;
            getConvUi(conv).markFilter = ['all', 'starred', 'highlighted', 'completed', 'undeleted'].includes(val) ? val : 'all';
            lsSet(LS_KEYS.markFilter, getConvUi(conv).markFilter);
            renderLeftHeader(conv);
            renderLeftList({ keepListScroll: true });
        });

        onClick('btn-toggle-info', (e) => { e.stopPropagation(); applyInfoCollapsed(!state.infoCollapsed, true); });

        document.querySelectorAll('[data-conv-mark]').forEach((btn) => {
            btn.title = `${btn.dataset.convMark === 'starred' ? '会话星标' : btn.dataset.convMark === 'completed' ? '会话完成标记' : '会话删除标记'} · 标记整篇会话（用于总库筛选）`;
            btn.addEventListener('click', (e) => { e.stopPropagation(); toggleConversationMark(currentConv(), btn.dataset.convMark); });
        });

        onClick('view-mode-toggle', (e) => {
            const btn = e.target.closest('[data-view-mode]');
            if (!btn) return;
            switchViewMode(btn.dataset.viewMode === 'stream' ? 'stream' : 'detail');
        });

        onClick('btn-reading-width', () => {
            state.readingFullWidth = !state.readingFullWidth;
            applyReadingWidth(true);
        });

        // Reading width symmetric handles (delegated because detail/stream containers re-render)
        const readingPaneEl = $('reading-pane');
        if (readingPaneEl) {
        readingPaneEl.addEventListener('pointerdown', (e) => {
            const handle = e.target.closest('.reading-width-handle');
            if (!handle || e.button !== 0) return;
            e.preventDefault();
            e.stopPropagation();
            const container = handle.parentElement;
            const startX = e.clientX;
            const side = handle.dataset.handleSide;
            const startWidth = (container && container.getBoundingClientRect().width) || state.readingWidth;
            if (state.readingFullWidth) {
                state.readingWidth = Math.max(MIN_READING_WIDTH, Math.min(getMaxReadingWidth(), Math.round(startWidth)));
                state.readingFullWidth = false;
            }
            handle.classList.add('dragging');
            if (document.body) document.body.style.userSelect = 'none';
            try { handle.setPointerCapture(e.pointerId); } catch (_) {}

            const onMove = (ev) => {
                state.readingWidth = computeSymmetricReadingWidth(side, startWidth, ev.clientX - startX, getMaxReadingWidth());
                applyReadingWidth(false);
            };
            const onUp = () => {
                handle.classList.remove('dragging');
                if (document.body) document.body.style.userSelect = '';
                window.removeEventListener('pointermove', onMove, true);
                window.removeEventListener('pointerup', onUp, true);
                applyReadingWidth(true);
            };
            window.addEventListener('pointermove', onMove, true);
            window.addEventListener('pointerup', onUp, true);
        });
        const copiedFlashTimers = new WeakMap();
        const triggerCopiedFlash = (el) => {
            if (copiedFlashTimers.has(el)) clearTimeout(copiedFlashTimers.get(el));
            el.classList.remove('is-copied-flash');
            void el.offsetWidth;
            el.classList.add('is-copied-flash');
            copiedFlashTimers.set(el, setTimeout(() => { el.classList.remove('is-copied-flash'); copiedFlashTimers.delete(el); }, 450));
        };
        const clearSelectionSafe = () => {
            try { const s = window.getSelection && window.getSelection(); if (s) { if (s.clear) s.clear(); s.removeAllRanges(); } } catch (_) {}
        };
        document.addEventListener('dblclick', (e) => {
            const t = e.target;
            if (!t || typeof t.closest !== 'function') return;
            const mathEl = t.closest('.math-inline, .math-display');
            if (mathEl) {
                e.preventDefault();
                e.stopPropagation();
                const text = e.shiftKey
                    ? String(mathEl.dataset.tex || '')
                    : (mathEl.dataset.texInner !== undefined ? String(mathEl.dataset.texInner) : String(mathEl.dataset.tex || ''));
                clearSelectionSafe();
                triggerCopiedFlash(mathEl);
                copyText(text).then(() => showToast(`已复制 LaTeX：${text.slice(0, 32)}`));
                return;
            }
            const codeEl = t.closest('code');
            if (!codeEl || (codeEl.closest && codeEl.closest('pre'))) return;
            e.preventDefault();
            e.stopPropagation();
            const text = codeEl.textContent || '';
            clearSelectionSafe();
            triggerCopiedFlash(codeEl);
            copyText(text).then(() => showToast(`已复制：${text.slice(0, 32)}`));
        });

        readingPaneEl.addEventListener('dblclick', (e) => {
            const handle = e.target.closest('.reading-width-handle');
            if (!handle) return;
            e.preventDefault();
            e.stopPropagation();
            state.readingWidth = DEFAULT_READING_WIDTH;
            state.readingFullWidth = false;
            applyReadingWidth(true);
        });
        }

        const titleInput = $('conv-title-input');
        const titleText = $('conv-title-text');
        const startTitleEdit = () => {
            const conv = currentConv();
            if (!conv || state.titleEditing || !titleInput || !titleText) return;
            state.titleEditing = true;
            titleInput.value = conv.title || '';
            titleText.hidden = true;
            titleInput.hidden = false;
            try { titleInput.focus(); titleInput.select(); } catch (_) {}
        };
        const finishTitleEdit = (commit) => {
            if (!state.titleEditing || !titleInput || !titleText) return;
            state.titleEditing = false;
            const conv = currentConv();
            const next = titleInput.value.trim();
            if (conv && commit && next) conv.title = next;
            titleInput.hidden = true;
            titleText.hidden = false;
            if (conv) {
                renderLeftHeader(conv);
                if (typeof scheduleLibrarySync === 'function') scheduleLibrarySync(conv);
            } else titleText.textContent = next || titleText.textContent;
        };
        onClick('btn-rename-title', (e) => { e.stopPropagation(); startTitleEdit(); });
        if (titleText) titleText.addEventListener('dblclick', (e) => { e.preventDefault(); e.stopPropagation(); startTitleEdit(); });
        if (titleInput) {
        titleInput.addEventListener('click', (e) => e.stopPropagation());
        titleInput.addEventListener('input', (e) => {
            const conv = currentConv();
            if (!conv) return;
            if (e.target.value.trim()) {
                conv.title = e.target.value.trim();
                if (titleText) titleText.textContent = conv.title;
                renderConvSelectorOptions();
            }
        });
        titleInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); finishTitleEdit(true); }
            else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finishTitleEdit(false); }
        });
        titleInput.addEventListener('change', () => finishTitleEdit(true));
        titleInput.addEventListener('blur', () => finishTitleEdit(true));
        }
        const titleRow = document.querySelector('#info-card .info-title-row');
        if (titleRow) {
            titleRow.title = '点击收起 / 展开信息卡';
            titleRow.addEventListener('click', (e) => {
                if (e.target.closest('input, button')) return;
                applyInfoCollapsed(!state.infoCollapsed, true);
            });
        }

        // Column width drag
        const resizer = $('col-resizer');
        if (resizer) resizer.addEventListener('pointerdown', (e) => {
            if (e.button !== 0) return;
            const leftCol = $('left-col');
            if (!leftCol) return;
            e.preventDefault();
            const startX = e.clientX;
            const startW = leftCol.getBoundingClientRect().width || state.leftWidth;
            resizer.classList.add('dragging');
            try { resizer.setPointerCapture(e.pointerId); } catch (_) {}
            const onMove = (ev) => applyLeftWidth(startW + (ev.clientX - startX));
            const onUp = (ev) => {
                resizer.classList.remove('dragging');
                try { resizer.releasePointerCapture(ev.pointerId); } catch (_) {}
                window.removeEventListener('pointermove', onMove, true);
                window.removeEventListener('pointerup', onUp, true);
                lsSet(LS_KEYS.leftWidth, String(state.leftWidth));
            };
            window.addEventListener('pointermove', onMove, true);
            window.addEventListener('pointerup', onUp, true);
        });

        // Keyboard navigation & mark shortcuts
        document.addEventListener('keydown', (e) => {
            if ($('lightbox') && !$('lightbox').hidden) {
                if (e.key === 'ArrowLeft') { e.preventDefault(); e.stopPropagation(); stepLightbox(-1); return; }
                if (e.key === 'ArrowRight') { e.preventDefault(); e.stopPropagation(); stepLightbox(1); return; }
            }
            if (e.key === 'Escape') {
                if ($('download-menu') && !$('download-menu').hidden) { closeDownloadMenu(); return; }
                if (!$('lightbox').hidden) { closeLightbox(); return; }
                if (!$('export-modal').hidden) { closeExportModal(); return; }
            }
            const isArrow = e.key === 'ArrowUp' || e.key === 'ArrowDown';
            const isMarkKey = !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && ['s', 'c', 'd'].includes(String(e.key).toLowerCase());
            if (!isArrow && !isMarkKey) return;
            const target = e.target;
            if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable)) return;
            if (!$('export-modal').hidden || !$('lightbox').hidden || !$('drop-overlay').hidden) return;
            const conv = currentConv();
            if (!conv) return;

            if (isMarkKey) {
                if (!state.selectedNodeId || !conv.nodesById.has(state.selectedNodeId)) return;
                const map = { s: 'starred', c: 'completed', d: 'deleted' };
                e.preventDefault();
                toggleMessageMark(conv, state.selectedNodeId, map[String(e.key).toLowerCase()]);
                return;
            }
            if (e.ctrlKey || e.metaKey || e.altKey) return;
            e.preventDefault();
            const { filtered } = getFilteredLeftItems(conv);
            if (!filtered.length) return;
            let idx = filtered.findIndex((n) => n.id === state.selectedNodeId);
            if (idx < 0) idx = 0;
            else idx = Math.min(filtered.length - 1, Math.max(0, idx + (e.key === 'ArrowDown' ? 1 : -1)));
            selectNode(filtered[idx].id);
        });

        // Drag & drop files
        let dragDepth = 0;
        window.addEventListener('dragenter', (e) => {
            if (!e.dataTransfer || !Array.from(e.dataTransfer.types || []).includes('Files')) return;
            e.preventDefault();
            dragDepth++;
            $('drop-overlay').hidden = false;
        });
        window.addEventListener('dragover', (e) => { if (e.dataTransfer) e.preventDefault(); });
        window.addEventListener('dragleave', (e) => {
            e.preventDefault();
            dragDepth = Math.max(0, dragDepth - 1);
            if (!dragDepth) $('drop-overlay').hidden = true;
        });
        window.addEventListener('drop', (e) => {
            e.preventDefault();
            dragDepth = 0;
            $('drop-overlay').hidden = true;
            if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length) handleFiles(e.dataTransfer.files);
        });
        setupHighlightInteractions();
        const readingPaneScrollEl = $('reading-pane');
        if (readingPaneScrollEl) {
            readingPaneScrollEl.addEventListener('scroll', () => {
                if (state.viewMode !== 'stream' || streamPaneScrollRaf) return;
                streamPaneScrollRaf = requestAnimationFrame(() => {
                    streamPaneScrollRaf = 0;
                    if (state.viewMode !== 'stream' || Date.now() < streamScrollIgnoreUntil) return;
                    syncStreamSelectionFromScrollPosition(readingPaneScrollEl);
                });
            }, { passive: true });
        }
        window.addEventListener('pagehide', () => { if (streamAssetSessionActive || streamAssetDirtyConv) finishStreamAssetSession(); });
        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'hidden' && (streamAssetSessionActive || streamAssetDirtyConv)) flushStreamAssetWrites().catch(() => {});
        });

        // postMessage handshake & userscript push
        window.addEventListener('message', (event) => {
            const msg = event.data;
            if (!msg || typeof msg !== 'object') return;
            if (msg.type === 'CA_BRIDGE_PING') {
                try { window.postMessage({ type: 'CA_BRIDGE_PONG', sessionId: msg.sessionId || null }, window.location.origin); } catch (_) {}
                return;
            }
            if (msg.type === 'CA_ASSETS_FLUSH_MARKER') {
                sendToSourceSession({ type: 'CA_ASSETS_FLUSH_ACK', sessionId: msg.sessionId || state.activeSessionId, markerId: msg.markerId || '' });
                return;
            }
            if (msg.viaBridge) state.sessionBridgeConnected = true;
            if (msg.type === 'LOOMINARY_HANDSHAKE') {
                if (event.origin) state.openerOrigin = event.origin;
                if (event.source && typeof event.source.postMessage === 'function' && event.origin) {
                    event.source.postMessage({ type: 'LOOMINARY_READY', nonce: msg.nonce }, event.origin);
                }
            } else if (msg.type === 'LOOMINARY_LOAD_DATA' || msg.type === 'LOOMINARY_IMPORT_ARCHIVE') {
                const payload = msg.data || {};
                if (event.origin) state.openerOrigin = event.origin;
                if (payload.theme) { themeAutoFollowSystem = false; applyTheme(payload.theme, true); }
                const content = payload.content !== undefined ? payload.content : msg.content;
                const sessionId = msg.sessionId || payload.sessionId || null;
                const assetsPending = payload.assetsPending !== undefined ? Number(payload.assetsPending) : (msg.assetsPending !== undefined ? Number(msg.assetsPending) : 0);
                const deferred = Boolean(payload.deferredAssets || assetsPending > 0);
                streamAssetSessionActive = deferred && Boolean(sessionId);
                streamAssetDirtyConv = null;
                if (streamAssetIdleTimer) { clearTimeout(streamAssetIdleTimer); streamAssetIdleTimer = null; }
                if (content !== undefined && content !== null) {
                    if (deferred) startStreamSyncTimer(sessionId, payload.assetTotal);
                    else { stopStreamSyncTimer(); lastAssetSyncDoneMsg = null; }
                    const ok = loadArchiveData(content, payload.filename || '', sessionId);
                    if (!ok) stopStreamSyncTimer();
                    if (ok && msg.viaBridge) state.sessionBridgeConnected = true;
                    if (ok && streamAssetSessionActive) streamAssetDirtyConv = currentConv();
                    else if (ok) upsertConversationsBackground(currentConv() ? [currentConv()] : []);
                    if (ok && sessionId && chromeBridgeSessionId) {
                        sendToSourceSession({ type: 'LOOMINARY_DATA_APPLIED', sessionId });
                    } else if (ok && sessionId && event.source && typeof event.source.postMessage === 'function' && event.origin) {
                        try { event.source.postMessage({ type: 'LOOMINARY_DATA_APPLIED', sessionId }, event.origin); } catch (_) {}
                    }
                    if (ok && sessionId) {
                        let renderedSent = false;
                        const emitRendered = () => {
                            if (renderedSent) return;
                            renderedSent = true;
                            if (state.activeSessionId === sessionId) sendToSourceSession({ type: 'CA_DATA_RENDERED', sessionId });
                        };
                        if (typeof requestAnimationFrame === 'function') {
                            requestAnimationFrame(() => requestAnimationFrame(emitRendered));
                        }
                        setTimeout(emitRendered, 400);
                    }
                }
            } else if (msg.type === 'LOOMINARY_ASSET_UPDATE' || msg.type === 'LOOMINARY_ASSET_BATCH') {
                const updMsg = msg.type === 'LOOMINARY_ASSET_BATCH' && !msg.updates ? Object.assign({}, msg, { updates: msg.batch }) : msg;
                applyAssetUpdates(updMsg);
            } else if (msg.type === 'LOOMINARY_ASSETS_DONE') {
                console.info('[ChatArchive] ASSETS_DONE', msg.stats);
                if (state.activeSessionId && msg.sessionId === state.activeSessionId) {
                    stopStreamSyncTimer();
                    window.__caLastSyncReport = msg.stats || null;
                    try { if (typeof console.table === 'function') console.table((msg.stats && msg.stats.perAsset) || []); } catch (_) {}
                    lastAssetProgress = null;
                    updateAssetSyncStatus(msg);
                    finishStreamAssetSession();
                }
            }
        });

        if (chromeBridgeSessionId) {
            try { history.replaceState(history.state || null, '', location.pathname + location.search); } catch (_) {}
            state.sessionBridgeConnected = true;
            const bridgeTypes = new Set([
                'LOOMINARY_LOAD_DATA', 'LOOMINARY_IMPORT_ARCHIVE',
                'LOOMINARY_ASSET_UPDATE', 'LOOMINARY_ASSET_BATCH',
                'LOOMINARY_ASSETS_DONE', 'CA_ASSETS_FLUSH_MARKER'
            ]);
            chrome.runtime.onMessage.addListener((msg) => {
                if (!msg || typeof msg !== 'object' || !bridgeTypes.has(msg.type)) return;
                if (msg.sessionId && msg.sessionId !== chromeBridgeSessionId) return;
                try {
                    window.postMessage(Object.assign({}, msg, { sessionId: chromeBridgeSessionId, viaBridge: true }), window.location.origin);
                } catch (_) {}
            });
            let readyTimer = null;
            const announceReady = () => {
                try {
                    chrome.runtime.sendMessage({ type: 'CA_BRIDGE_READY', sessionId: chromeBridgeSessionId }).then((res) => {
                        if (res && res.ok && readyTimer) { clearInterval(readyTimer); readyTimer = null; }
                    }).catch(() => {});
                } catch (_) {}
            };
            announceReady();
            readyTimer = setInterval(announceReady, 500);
            setTimeout(() => { if (readyTimer) { clearInterval(readyTimer); readyTimer = null; } }, 20000);
        }
    }

    const App = {
        init() {
            if (state.inited) return App;
            state.inited = true;
            const appScript = typeof document !== 'undefined' ? document.querySelector('script[src*="app.js"]') : null;
            const vMatch = appScript && appScript.src ? appScript.src.match(/[?&]v=([^&#]+)/) : null;
            const buildLabel = vMatch ? decodeURIComponent(vMatch[1]) : 'local';
            if ($('topbar-build-tag')) $('topbar-build-tag').textContent = `构建 ${buildLabel}`;
            if ($('build-version-tag')) $('build-version-tag').textContent = `构建版本 ${buildLabel}`;
            wireEvents();
            renderAll();
            showWorkbenchView();
            if ($('library-view') && !state.conversations.length) {
                $('library-view').hidden = false;
                $('workbench-shell').hidden = true;
            }
            if (typeof window !== 'undefined' && window.opener && window.opener !== window) {
                try { window.opener.postMessage({ type: 'LOOMINARY_VIEWER_READY' }, '*'); } catch (_) {}
            }
            initLibraryStore();
            return App;
        },
        loadArchiveData,
        switchBranch,
        jumpToNode,
        selectNode,
        copyMarkdown,
        copyNodeText,
        downloadMarkdown,
        downloadCurrentJson,
        downloadExportZip,
        buildSaveArchiveJson,
        buildSaveArchiveJsonAsync,
        stepWheelBoundary,
        ensureRecordBlob,
        applyHighlightsToContainer,
        unwrapHighlightsInContainer,
        setupHighlightInteractions,
        toggleMessageMark(typeOrNodeId, typeOrMaybeType, forceValue) {
            const conv = currentConv();
            if (!conv) return;
            if (MARK_TYPES.includes(typeOrNodeId)) toggleMessageMark(conv, state.selectedNodeId, typeOrNodeId, typeOrMaybeType);
            else toggleMessageMark(conv, typeOrNodeId, typeOrMaybeType, forceValue);
        },
        toggleConversationMark(type, forceValue) { toggleConversationMark(currentConv(), type, forceValue); },
        computeSymmetricReadingWidth,
        applyReadingWidth,
        openExportModal,
        closeExportModal,
        switchViewMode,
        runMarkExport,
        runDownloadMenuItem,
        openLightbox,
        closeLightbox,
        wireWheelCycle,
        getEmbeddedImageSrc,
        retryAssetInBackground,
        openLibraryView: showLibraryView,
        showWorkbenchView,
        showLibraryView,
        importLibraryJsonData,
        importLibraryFiles,
        openConversationFromLibrary,
        refreshLibrary: async () => { await loadLibraryMetas(); renderLibraryView(); },
        flushLibrarySync,
        renderLibraryView,
        getLibraryMetas() { return libMetasCache.slice(); },
        toggleLibraryCardMark,
        setExportOptions(partial) {
            if (!partial || typeof partial !== 'object') return;
            for (const k of Object.keys(state.settings)) {
                if (partial[k] !== undefined) state.settings[k] = partial[k];
            }
            persistSettings();
            renderAll({ keepListScroll: true });
        },
        _getState() {
            return {
                state,
                currentConv,
                getConvUi,
                getFilteredLeftItems
            };
        }
    };

    root.ChatArchive.App = App;

    if (typeof document !== 'undefined') {
        if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => App.init(), { once: true });
        else App.init();
    }
})();

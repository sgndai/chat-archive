const DNR_RULE_ID = 1001;

const bytesToBase64 = (bytes) => {
    const CHUNK = 0x8000;
    let binary = '';
    for (let i = 0; i < bytes.length; i += CHUNK) {
        binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
    }
    return btoa(binary);
};

const installDnrRule = async () => {
    const extOrigin = `chrome-extension://${chrome.runtime.id}`;
    try {
        await chrome.declarativeNetRequest.updateDynamicRules({
            removeRuleIds: [DNR_RULE_ID],
            addRules: [{
                id: DNR_RULE_ID,
                priority: 1,
                action: {
                    type: 'modifyHeaders',
                    responseHeaders: [
                        { header: 'access-control-allow-origin', operation: 'set', value: extOrigin },
                        { header: 'access-control-allow-credentials', operation: 'set', value: 'true' }
                    ]
                },
                condition: {
                    initiatorDomains: [chrome.runtime.id],
                    resourceTypes: ['xmlhttprequest'],
                    requestDomains: [
                        'googleusercontent.com',
                        'usercontent.google.com',
                        'ggpht.com',
                        'gvt1.com',
                        'lh1.google.com',
                        'lh2.google.com',
                        'lh3.google.com',
                        'lh4.google.com',
                        'lh5.google.com',
                        'lh6.google.com',
                        'lh7.google.com',
                        'usercontent.goog'
                    ]
                }
            }]
        });
    } catch (e) {
        console.error('[ChatArchive SW] DNR install failed:', e);
    }
};

installDnrRule();
chrome.runtime.onInstalled.addListener(installDnrRule);
chrome.runtime.onStartup.addListener(installDnrRule);

chrome.action.onClicked.addListener(() => {
    chrome.tabs.create({ url: chrome.runtime.getURL('viewer/index.html'), active: true }).catch(() => {});
});

// -------------------------------------------------------------------- //
// Asset fetch proxy (CA_EXT_FETCH_ASSET)
// -------------------------------------------------------------------- //

const isHtmlPayload = (bytes, mimeType) => {
    const clean = String(mimeType || '').split(';')[0].trim().toLowerCase();
    let head = '';
    const n = Math.min(bytes.length, 512);
    for (let i = 0; i < n; i++) head += String.fromCharCode(bytes[i]);
    if (head.charCodeAt(0) === 0xfeff) head = head.slice(1);
    const lower = head.trimStart().toLowerCase();
    if (clean === 'text/html' || clean === 'application/xhtml+xml') return true;
    return lower.startsWith('<!doctype html') || lower.startsWith('<html') ||
        lower.startsWith('<head') || lower.startsWith('<body');
};

const isAuthLoginUrl = (rawUrl) => {
    try {
        const u = new URL(String(rawUrl || ''));
        const host = u.hostname.toLowerCase();
        const pathLower = u.pathname.toLowerCase();
        return host === 'accounts.google.com' || host === 'auth.openai.com' || pathLower.includes('servicelogin');
    } catch (_) {
        return false;
    }
};

const fetchAssetOnce = async (url, credentials, hints = {}) => {
    const t0 = Date.now();
    const res = await fetch(url, {
        credentials,
        referrerPolicy: 'no-referrer',
        redirect: 'follow',
        headers: { accept: '*/*' },
        signal: AbortSignal.timeout(30000)
    });
    const status = res.status;
    const finalUrl = res.url || url;
    if (isAuthLoginUrl(finalUrl)) {
        if (res.body && typeof res.body.cancel === 'function') res.body.cancel().catch(() => {});
        return { ok: false, status, error: '跳转到了登录鉴权页面而非资源数据', ms: Date.now() - t0 };
    }
    const mimeType = (res.headers.get('content-type') || '').split(';')[0].trim();
    const disposition = res.headers.get('content-disposition') || '';
    if (!res.ok) return { ok: false, status, error: `HTTP ${status}`, ms: Date.now() - t0 };
    const buf = await res.arrayBuffer();
    const bytes = new Uint8Array(buf);
    if (!bytes.byteLength) return { ok: false, status, error: '返回空内容', ms: Date.now() - t0 };
    if (isHtmlPayload(bytes, mimeType)) {
        let urlName = '';
        try { urlName = decodeURIComponent(new URL(finalUrl).pathname.split('/').pop() || ''); } catch (_) {}
        const fileName = String(hints.filename || urlName || '');
        const mimeHint = String(hints.mimeType || '').toLowerCase();
        const isImage = Boolean(hints.isImage) || mimeHint.startsWith('image/');
        const nameAllowsHtml = /\.(?:html?|xhtml)$/i.test(fileName);
        const cdAllowsHtml = /attachment/i.test(disposition) && /\.html?(?:["'\s;]|$)/i.test(disposition);
        if (isImage || (!nameAllowsHtml && !cdAllowsHtml)) {
            return { ok: false, status, mimeType, error: '返回 HTML 登录页而非资源数据', ms: Date.now() - t0 };
        }
    }
    return {
        ok: true,
        status,
        mimeType,
        size: bytes.byteLength,
        base64: bytesToBase64(bytes),
        finalUrl,
        ms: Date.now() - t0
    };
};

const fetchAssetViaSw = async (url, hints = {}) => {
    if (!/^https?:\/\//i.test(String(url || ''))) return { ok: false, status: 0, error: '无效的下载地址', ms: 0 };
    const t0 = Date.now();
    let last = null;
    for (const credentials of ['include', 'omit']) {
        try {
            const r = await fetchAssetOnce(url, credentials, hints);
            if (r.ok) return r;
            last = r;
        } catch (e) {
            last = { ok: false, status: 0, error: String(e && e.message ? e.message : e), ms: Date.now() - t0 };
        }
    }
    return { ok: false, status: last?.status || 0, error: last?.error || '下载失败', ms: Date.now() - t0 };
};

// -------------------------------------------------------------------- //
// Workbench session routing
// -------------------------------------------------------------------- //

const sessions = new Map();
const META_PREFIX = 'caSessMeta.';

const sessionKey = (sessionId) => `${META_PREFIX}${sessionId}`;

const persistSessionMeta = (sessionId, rec) => {
    if (!chrome.storage?.session) return Promise.resolve();
    return chrome.storage.session.set({
        [sessionKey(sessionId)]: {
            sourceTabId: rec.sourceTabId,
            viewerTabId: rec.viewerTabId,
            viewerReady: Boolean(rec.viewerReady)
        }
    }).catch(() => {});
};

const getSessionRecord = async (sessionId) => {
    if (!sessionId) return null;
    if (sessions.has(sessionId)) return sessions.get(sessionId);
    if (chrome.storage?.session) {
        try {
            const got = await chrome.storage.session.get(sessionKey(sessionId));
            const meta = got && got[sessionKey(sessionId)];
            if (meta && typeof meta.viewerTabId === 'number') {
                const rec = { ...meta, pendingMessages: [] };
                sessions.set(sessionId, rec);
                return rec;
            }
        } catch (_) {}
    }
    return null;
};

const sendToViewerTab = (viewerTabId, payload) =>
    chrome.tabs.sendMessage(viewerTabId, payload).catch(() => {});

chrome.tabs.onRemoved.addListener((tabId) => {
    for (const [sid, rec] of sessions) {
        if (rec.viewerTabId === tabId || rec.sourceTabId === tabId) {
            sessions.delete(sid);
            if (chrome.storage?.session) chrome.storage.session.remove(sessionKey(sid)).catch(() => {});
        }
    }
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || typeof msg !== 'object') return false;

    if (msg.type === 'CA_EXT_FETCH_ASSET') {
        fetchAssetViaSw(String(msg.url || ''), {
            filename: typeof msg.filename === 'string' ? msg.filename : '',
            mimeType: typeof msg.mimeType === 'string' ? msg.mimeType : '',
            isImage: Boolean(msg.isImage)
        })
            .then(sendResponse, (e) => sendResponse({ ok: false, status: 0, error: String(e?.message || e), ms: 0 }));
        return true;
    }

    if (msg.type === 'CA_EXT_OPEN_WORKBENCH') {
        const sessionId = String(msg.sessionId || '').trim();
        const sourceTabId = sender.tab && sender.tab.id;
        if (!sessionId || typeof sourceTabId !== 'number') {
            sendResponse({ ok: false, error: '缺少会话或来源标签页' });
            return false;
        }
        chrome.tabs.create({
            url: chrome.runtime.getURL('viewer/index.html#session=' + encodeURIComponent(sessionId)),
            active: false
        }).then(async (tab) => {
            const rec = {
                sourceTabId,
                viewerTabId: tab.id,
                viewerReady: false,
                pendingMessages: []
            };
            sessions.set(sessionId, rec);
            await persistSessionMeta(sessionId, rec);
            sendResponse({ ok: true, viewerTabId: tab.id });
        }, (e) => sendResponse({ ok: false, error: String(e?.message || e) }));
        return true;
    }

    if (msg.type === 'CA_EXT_ACTIVATE_WORKBENCH') {
        const sessionId = String(msg.sessionId || '').trim();
        (async () => {
            const rec = await getSessionRecord(sessionId);
            const senderTabId = sender.tab && sender.tab.id;
            if (!rec || !senderTabId || rec.sourceTabId !== senderTabId) {
                sendResponse({ ok: true, activated: false });
                return;
            }
            try {
                const sourceTab = await chrome.tabs.get(senderTabId);
                if (!sourceTab || !sourceTab.active) {
                    sendResponse({ ok: true, activated: false });
                    return;
                }
                await chrome.tabs.update(rec.viewerTabId, { active: true });
                sendResponse({ ok: true, activated: true });
            } catch (e) {
                sendResponse({ ok: false, activated: false, error: String(e?.message || e) });
            }
        })();
        return true;
    }

    if (msg.type === 'CA_EXT_TO_VIEWER') {
        const sessionId = String(msg.sessionId || msg.payload?.sessionId || '').trim();
        const payload = msg.payload;
        if (!sessionId || !payload || typeof payload !== 'object') {
            sendResponse({ ok: false, error: '无效的工作台转发消息' });
            return false;
        }
        (async () => {
            const rec = await getSessionRecord(sessionId);
            if (!rec) { sendResponse({ ok: false, error: '工作台会话不存在' }); return; }
            const body = Object.assign({}, payload, {
                sessionId: payload.sessionId || sessionId,
                viaBridge: true
            });
            if (!rec.viewerReady || !Array.isArray(rec.pendingMessages)) {
                if (!rec.pendingMessages) rec.pendingMessages = [];
                if (body.type === 'LOOMINARY_LOAD_DATA') {
                    const existingIdx = rec.pendingMessages.findIndex((m) => m && m.type === 'LOOMINARY_LOAD_DATA');
                    if (existingIdx >= 0) rec.pendingMessages[existingIdx] = body;
                    else rec.pendingMessages.push(body);
                } else {
                    rec.pendingMessages.push(body);
                }
                sendResponse({ ok: true, queued: true });
                return;
            }
            try {
                await sendToViewerTab(rec.viewerTabId, body);
                sendResponse({ ok: true, queued: false });
            } catch (e) {
                sendResponse({ ok: false, error: String(e?.message || e) });
            }
        })();
        return true;
    }

    if (msg.type === 'CA_BRIDGE_READY') {
        const senderTabId = sender.tab && sender.tab.id;
        const sessionId = String(msg.sessionId || '').trim();
        (async () => {
            let sid = sessionId;
            if (!sid && typeof senderTabId === 'number') {
                for (const [k, v] of sessions) { if (v.viewerTabId === senderTabId) { sid = k; break; } }
            }
            const rec = await getSessionRecord(sid);
            if (!rec || (typeof senderTabId === 'number' && rec.viewerTabId !== senderTabId)) {
                sendResponse({ ok: false, error: '未找到匹配的工作台会话' });
                return;
            }
            rec.viewerReady = true;
            await persistSessionMeta(sid, rec);
            const queued = Array.isArray(rec.pendingMessages) ? rec.pendingMessages.splice(0) : [];
            for (const item of queued) {
                chrome.tabs.sendMessage(rec.viewerTabId, item).catch(() => {});
            }
            sendResponse({ ok: true, flushed: queued.length });
        })();
        return true;
    }

    if (msg.type === 'CA_EXT_TO_SOURCE') {
        const payload = msg.payload && typeof msg.payload === 'object' ? msg.payload : null;
        const sessionId = String(msg.sessionId || payload?.sessionId || '').trim();
        if (!payload || !sessionId) {
            sendResponse({ ok: false, error: '无效的来源转发消息' });
            return false;
        }
        (async () => {
            const rec = await getSessionRecord(sessionId);
            if (!rec || typeof rec.sourceTabId !== 'number') {
                sendResponse({ ok: false, error: '来源标签页不存在' });
                return;
            }
            try {
                await chrome.tabs.sendMessage(rec.sourceTabId, payload);
                sendResponse({ ok: true });
            } catch (e) {
                sendResponse({ ok: false, error: String(e?.message || e) });
            }
        })();
        return true;
    }

    return false;
});

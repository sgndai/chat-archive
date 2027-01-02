(function () {
    'use strict';
    if (window.__caChatGptMainHookInstalled) return;
    window.__caChatGptMainHookInstalled = true;
    const rawFetch = window.fetch;
    if (typeof rawFetch !== 'function') return;
    let lastToken = '';
    window.fetch = function (input, init) {
        try {
            const sources = [];
            if (init && init.headers) sources.push(init.headers);
            if (input && typeof input === 'object' && input.headers) sources.push(input.headers);
            for (const headers of sources) {
                let auth = '';
                if (typeof Headers !== 'undefined') {
                    try { auth = new Headers(headers).get('authorization') || ''; } catch (_) {}
                }
                if (!auth && typeof headers === 'object') auth = headers.Authorization || headers.authorization || '';
                if (typeof auth === 'string' && /^Bearer\s+/i.test(auth)) {
                    const token = auth.replace(/^Bearer\s+/i, '').trim();
                    if (token && token.toLowerCase() !== 'dummy' && token !== lastToken) {
                        lastToken = token;
                        window.dispatchEvent(new CustomEvent('__caChatGptAuth', { detail: { token } }));
                    }
                    break;
                }
            }
        } catch (_) {}
        return rawFetch.apply(this, arguments);
    };
})();

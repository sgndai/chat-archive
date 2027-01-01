'use strict';

// Minimal in-memory IndexedDB mock supporting the subset used by library-store.js.
// Deep-clones stored values to emulate structured clone; shared across instances of the same factory.
function createMockIndexedDB() {
    const databases = new Map();

    function clone(v, seen) {
        if (v === null || v === undefined || typeof v !== 'object') return v;
        const tag = Object.prototype.toString.call(v);
        if (tag === '[object Blob]' || (typeof Blob !== 'undefined' && v instanceof Blob)) return v.slice(0, v.size, v.type);
        if (tag === '[object ArrayBuffer]') return v.slice(0);
        if (ArrayBuffer.isView(v)) return new v.constructor(v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength));
        seen = seen instanceof WeakMap ? seen : new WeakMap();
        if (seen.has(v)) return seen.get(v);
        const out = Array.isArray(v) ? [] : {};
        seen.set(v, out);
        for (const k of Object.keys(v)) out[k] = clone(v[k], seen);
        return out;
    }

    function makeDbRecord(name, version) {
        return { name, version, stores: new Map() };
    }

    function makeDbApi(rec) {
        return {
            get objectStoreNames() {
                return { contains: (n) => rec.stores.has(n) };
            },
            createObjectStore(name, opts = {}) {
                const keyPath = opts.keyPath || 'id';
                rec.stores.set(name, { keyPath, rows: new Map() });
                return { name, keyPath };
            },
            close() {},
            transaction(names, mode = 'readonly') {
                const list = Array.isArray(names) ? names : [names];
                const tx = {
                    mode,
                    oncomplete: null,
                    onerror: null,
                    onabort: null,
                    error: null,
                    _pending: 0,
                    _settled: false,
                    _aborted: false,
                    abort() {
                        this._aborted = true;
                        setTimeout(() => {
                            if (!this._settled) {
                                this._settled = true;
                                if (this.onabort) this.onabort();
                            }
                        }, 0);
                    },
                    objectStore(storeName) {
                        const store = rec.stores.get(storeName);
                        if (!store) throw new Error(`Object store not found: ${storeName}`);
                        const schedule = (fn) => {
                            tx._pending += 1;
                            setTimeout(() => {
                                tx._pending -= 1;
                                if (!tx._aborted) fn();
                                setTimeout(maybeComplete, 0);
                            }, 0);
                        };
                        const maybeComplete = () => {
                            if (tx._pending === 0 && !tx._settled) {
                                tx._settled = true;
                                if (tx.oncomplete) tx.oncomplete();
                            }
                        };
                        const wrapReq = (compute) => {
                            const req = { result: undefined, error: null, onsuccess: null, onerror: null };
                            schedule(() => {
                                try {
                                    req.result = compute();
                                    if (req.onsuccess) req.onsuccess({ target: req });
                                } catch (err) {
                                    req.error = err;
                                    if (req.onerror) req.onerror({ preventDefault() {} });
                                }
                            });
                            return req;
                        };
                        return {
                            put(val) {
                                const copy = clone(val);
                                return wrapReq(() => { store.rows.set(copy[store.keyPath], copy); return copy[store.keyPath]; });
                            },
                            get(key) {
                                return wrapReq(() => clone(store.rows.get(key) || undefined));
                            },
                            getAll() {
                                return wrapReq(() => Array.from(store.rows.values()).map(clone));
                            },
                            delete(key) {
                                return wrapReq(() => { store.rows.delete(key); return undefined; });
                            },
                            clear() {
                                return wrapReq(() => { store.rows.clear(); return undefined; });
                            }
                        };
                    }
                };
                return tx;
            }
        };
    }

    return {
        open(name, version = 1) {
            const req = { result: null, error: null, onsuccess: null, onerror: null, onupgradeneeded: null };
            setTimeout(() => {
                let rec = databases.get(name);
                const isNew = !rec;
                if (!rec) {
                    rec = makeDbRecord(name, version);
                    databases.set(name, rec);
                }
                req.result = makeDbApi(rec);
                try {
                    if ((isNew || version > rec.version) && req.onupgradeneeded) {
                        req.onupgradeneeded({ target: req });
                    }
                    rec.version = Math.max(rec.version, version);
                    if (req.onsuccess) req.onsuccess({ target: req });
                } catch (err) {
                    req.error = err;
                    if (req.onerror) req.onerror({ preventDefault() {} });
                }
            }, 0);
            return req;
        },
        _reset() { databases.clear(); },
        _rawDatabases: databases
    };
}

module.exports = { createMockIndexedDB };

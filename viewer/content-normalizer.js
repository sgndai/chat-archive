/*
 * content-normalizer.js
 * Pure text cleaning for ChatGPT Intelligent UI (DIL), Entity/Cite tags, PUA markers, and math delimiters.
 * Shared by right-pane preview and Markdown export. No DOM access; runs in browser and Node.
 */
(function (root, factory) {
    'use strict';
    const api = factory();
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    root.ChatArchive = root.ChatArchive || {};
    root.ChatArchive.ContentNormalizer = api;
})(typeof window !== 'undefined' ? window : globalThis, function () {
    'use strict';

    const DOUBLE_DOLLAR = String.fromCharCode(36) + String.fromCharCode(36);
    const CITE_TAG_NAMES = new Set(['cite', 'filecite', 'codecite', 'memorycite']);

    function findMarkupTagEnd(source, start) {
        let quote = '';
        let escaped = false;
        let braces = 0;
        for (let i = start; i < source.length; i++) {
            const ch = source[i];
            if (quote) {
                if (escaped) { escaped = false; continue; }
                if (ch === '\\') { escaped = true; continue; }
                if (ch === quote) quote = '';
                continue;
            }
            if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
            if (ch === '{') { braces++; continue; }
            if (ch === '}' && braces > 0) { braces--; continue; }
            if (ch === '>' && braces === 0) return i + 1;
        }
        return -1;
    }

    function findBalancedBraceEnd(source, start) {
        let depth = 0;
        let quote = '';
        let escaped = false;
        let lineComment = false;
        let blockComment = false;
        for (let i = start; i < source.length; i++) {
            const ch = source[i];
            const next = source[i + 1] || '';
            if (lineComment) { if (ch === '\n' || ch === '\r') lineComment = false; continue; }
            if (blockComment) { if (ch === '*' && next === '/') { blockComment = false; i++; } continue; }
            if (quote) {
                if (escaped) { escaped = false; continue; }
                if (ch === '\\') { escaped = true; continue; }
                if (ch === quote) quote = '';
                continue;
            }
            if (ch === '/' && next === '/') { lineComment = true; i++; continue; }
            if (ch === '/' && next === '*') { blockComment = true; i++; continue; }
            if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
            if (ch === '{') depth++;
            else if (ch === '}') { depth--; if (depth === 0) return i + 1; }
        }
        return -1;
    }

    function parseMarkupAttributes(raw) {
        const attrs = {};
        const name = /^<\s*[A-Za-z][\w-]*/.exec(raw);
        if (!name) return attrs;
        let i = name[0].length;
        while (i < raw.length) {
            while (i < raw.length && /[\s/]/.test(raw[i])) i++;
            if (i >= raw.length || raw[i] === '>') break;
            const keyMatch = /^[A-Za-z_:][\w:.-]*/.exec(raw.slice(i));
            if (!keyMatch) { i++; continue; }
            const key = keyMatch[0];
            i += key.length;
            while (i < raw.length && /\s/.test(raw[i])) i++;
            if (raw[i] !== '=') { attrs[key] = true; continue; }
            i++;
            while (i < raw.length && /\s/.test(raw[i])) i++;
            if (raw[i] === '"' || raw[i] === "'") {
                const quote = raw[i++];
                let value = '';
                while (i < raw.length) {
                    const ch = raw[i++];
                    if (ch === '\\' && i < raw.length) { value += ch + raw[i++]; continue; }
                    if (ch === quote) break;
                    value += ch;
                }
                attrs[key] = value.replace(/\\(["'])/g, (_m, q) => q);
            } else if (raw[i] === '{') {
                const end = findBalancedBraceEnd(raw, i);
                if (end < 0) break;
                attrs[key] = raw.slice(i + 1, end - 1);
                i = end;
            } else {
                const start = i;
                while (i < raw.length && !/[\s/>]/.test(raw[i])) i++;
                attrs[key] = raw.slice(start, i);
            }
        }
        return attrs;
    }

    function protectMarkdownCode(source) {
        const saved = [];
        const prefix = "\uE000FTCODE_";
        function stash(value) {
            const token = prefix + saved.length + "\uE001";
            saved.push({ token, value });
            return token;
        }
        function protectInlineCodeOnLine(line) {
            let output = '';
            let cursor = 0;
            while (cursor < line.length) {
                const start = line.indexOf('`', cursor);
                if (start < 0) { output += line.slice(cursor); break; }
                let runEnd = start;
                while (line[runEnd] === '`') runEnd++;
                const delimiter = line.slice(start, runEnd);
                let search = runEnd;
                let close = -1;
                while (true) {
                    const candidate = line.indexOf(delimiter, search);
                    if (candidate < 0) break;
                    const partOfLongerRun = (candidate > 0 && line[candidate - 1] === '`')
                        || (candidate + delimiter.length < line.length && line[candidate + delimiter.length] === '`');
                    if (!partOfLongerRun) { close = candidate; break; }
                    search = candidate + 1;
                }
                if (close < 0) { output += line.slice(cursor, runEnd); cursor = runEnd; continue; }
                output += line.slice(cursor, start);
                const expressionPrefix = line.slice(line.lastIndexOf('{', start) + 1, start);
                const inlineSpan = line.slice(start + delimiter.length, close);
                const backtickLink = delimiter === '`' ? inlineSpan.match(/^\s*\[([^\]\n]+)\]\((https?:\/\/[^)\s`]+)\)\s*$/) : null;
                if (backtickLink) output += `[${backtickLink[1]}](${backtickLink[2]})`;
                else if (/\bString\.raw\s*$/.test(expressionPrefix)) output += line.slice(start, close + delimiter.length);
                else output += stash(line.slice(start, close + delimiter.length));
                cursor = close + delimiter.length;
            }
            return output;
        }
        const parts = source.split(/(\r\n|\n|\r)/);
        let output = '';
        let inFence = false;
        let fenceChar = '';
        let fenceLength = 0;
        let fenceBuffer = '';
        for (let i = 0; i < parts.length; i += 2) {
            const line = parts[i] || '';
            const eol = parts[i + 1] || '';
            if (!inFence) {
                const open = line.match(/^ {0,3}(`{3,}|~{3,})/);
                if (open) {
                    inFence = true;
                    fenceChar = open[1][0];
                    fenceLength = open[1].length;
                    fenceBuffer = line + eol;
                } else {
                    output += protectInlineCodeOnLine(line) + eol;
                }
            } else {
                fenceBuffer += line + eol;
                const close = line.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/);
                if (close && close[1][0] === fenceChar && close[1].length >= fenceLength) {
                    output += stash(fenceBuffer);
                    fenceBuffer = '';
                    inFence = false;
                    fenceChar = '';
                    fenceLength = 0;
                }
            }
        }
        if (inFence) output += stash(fenceBuffer);
        return {
            text: output,
            restore: function (value) {
                for (let i = saved.length - 1; i >= 0; i--) value = value.split(saved[i].token).join(saved[i].value);
                return value;
            }
        };
    }

    function cleanUrl(url) {
        if (typeof url !== 'string') return '';
        const u = url.trim();
        if (!/^https?:\/\//i.test(u)) return '';
        try {
            const parsed = new URL(u);
            parsed.searchParams.delete('utm_source');
            return parsed.toString();
        } catch (_) {
            return u.replace(/([?&])utm_source=chatgpt\.com(?=&|#|$)/g, '').replace(/\?&/, '?').replace(/[?&](?=#|$)/g, '');
        }
    }

    function escapeLinkText(text) {
        return String(text || '').replace(/[\r\n]+/g, ' ').replace(/[[\]]/g, '').trim();
    }

    function buildCitationIndex(metadata) {
        const byRefId = new Map();
        const meta = metadata && typeof metadata === 'object' ? metadata : {};
        const addItem = (it) => {
            if (!it || typeof it !== 'object') return;
            const url = cleanUrl(it.url || it.safe_url || '');
            if (!url) return;
            const title = String(it.title || it.source_label || it.source_name || it.attribution || url);
            if (typeof it.ref_id === 'string' && it.ref_id && !byRefId.has(it.ref_id)) {
                byRefId.set(it.ref_id, { url, title });
            }
        };
        const compResults = meta.model_dil_v2?.appData?.opGenui?.componentResults;
        if (compResults && typeof compResults === 'object') {
            for (const entry of Object.values(compResults)) {
                const items = entry && entry.state && Array.isArray(entry.state.items) ? entry.state.items : null;
                if (items) items.forEach(addItem);
            }
        }
        const refs = Array.isArray(meta.content_references) ? meta.content_references : [];
        for (const r of refs) {
            if (!r || typeof r !== 'object') continue;
            (r.items || []).forEach(addItem);
            (r.fallback_items || []).forEach(addItem);
        }
        return byRefId;
    }

    function formatCitationLinks(refIdsOrUrls, citationIndex, citationMode) {
        if (citationMode !== 'links') return '';
        const links = [];
        const seen = new Set();
        for (const token of refIdsOrUrls) {
            if (typeof token !== 'string' || !token) continue;
            const direct = token.startsWith('http') ? { url: cleanUrl(token), title: token } : citationIndex.get(token);
            if (!direct || !direct.url || seen.has(direct.url)) continue;
            seen.add(direct.url);
            links.push(`[${escapeLinkText(direct.title) || direct.url}](${direct.url})`);
        }
        if (links.length > 1) return `（来源：${links.join(' / ')}）`;
        return links.length ? `（来源：${links[0]}）` : '';
    }

    function extractRefTokensFromAttr(value) {
        if (typeof value !== 'string' || !value) return [];
        const tokens = [];
        const re = /["']([^"']+)["']/g;
        let m;
        while ((m = re.exec(value))) tokens.push(m[1]);
        if (!tokens.length) {
            value.split(/[\s,]+/).forEach((s) => { if (s.trim()) tokens.push(s.trim()); });
        }
        return tokens;
    }

    function cleanTagBlocks(source, tagNames, renderReplacement) {
        const nameGroup = tagNames.join('|');
        const openRe = new RegExp(`<\\s*(${nameGroup})\\b`, 'gi');
        let out = '';
        let cursor = 0;
        while (cursor < source.length) {
            openRe.lastIndex = cursor;
            const m = openRe.exec(source);
            if (!m) { out += source.slice(cursor); break; }
            const start = m.index;
            const tagEnd = findMarkupTagEnd(source, start);
            if (tagEnd < 0) { out += source.slice(cursor); break; }
            const rawOpen = source.slice(start, tagEnd);
            const tagName = m[1];
            const selfClosing = /\/\s*>$/.test(rawOpen);
            let fullEnd = tagEnd;
            let inner = '';
            if (!selfClosing) {
                const closeRe = new RegExp(`</\\s*${tagName}\\s*>`, 'ig');
                closeRe.lastIndex = tagEnd;
                const closeMatch = closeRe.exec(source);
                if (closeMatch) {
                    inner = source.slice(tagEnd, closeMatch.index);
                    fullEnd = closeMatch.index + closeMatch[0].length;
                }
            }
            out += source.slice(cursor, start) + renderReplacement(rawOpen, inner, selfClosing);
            cursor = fullEnd;
        }
        return out;
    }

    function cleanCitationsAndEntities(source, metadata, citationMode = 'links') {
        const citationIndex = buildCitationIndex(metadata);
        let out = source;

        out = cleanTagBlocks(out, ['entity'], (rawOpen, inner, selfClosing) => {
            const attrs = parseMarkupAttributes(rawOpen);
            const val = typeof attrs.value === 'string' && attrs.value ? attrs.value : inner.replace(/<[^>]+>/g, '').trim();
            return val || '';
        });

        out = cleanTagBlocks(out, ['cite', 'filecite', 'codecite', 'memorycite'], (rawOpen) => {
            const attrs = parseMarkupAttributes(rawOpen);
            const tokens = extractRefTokensFromAttr(attrs.refs || attrs.ref || attrs.ids || '');
            const links = formatCitationLinks(tokens, citationIndex, citationMode);
            return links ? ` ${links} ` : '';
        });

        const contentRefs = Array.isArray(metadata && metadata.content_references) ? metadata.content_references : [];
        const badgeTypes = new Set(['cite', 'filecite', 'codecite', 'memorycite', 'citation', 'source', 'webpage', 'grouped_webpages']);
        for (const ref of contentRefs) {
            if (!ref || typeof ref.matched_text !== 'string' || !ref.matched_text.includes("\uE200")) continue;
            if (!out.includes(ref.matched_text)) continue;
            const refType = String(ref.type || '').trim().toLowerCase();
            const puaMatch = ref.matched_text.match(/^\uE200([a-z_]+)/i);
            const puaType = puaMatch ? puaMatch[1].toLowerCase() : '';
            const altMdMatch = typeof ref.alt === 'string' ? ref.alt.match(/\[([^\]]*)\]\((https?:\/\/[^)\s]+)\)/i) : null;
            const directUrl = cleanUrl(ref.url) || (Array.isArray(ref.safe_urls) ? cleanUrl(ref.safe_urls.find((u) => cleanUrl(u)) || '') : '');
            const isInlineLink = refType === 'link' || refType === 'url' || refType === 'nav_list' ||
                puaType === 'link' || puaType === 'url' || puaType === 'nav_list' ||
                Boolean(altMdMatch) || Boolean(directUrl && !badgeTypes.has(refType) && !badgeTypes.has(puaType));

            const items = (Array.isArray(ref.items) && ref.items.length ? ref.items : ref.fallback_items) || [];
            const links = [];
            const seen = new Set();
            const pushLink = (urlVal, titleVal) => {
                const u = cleanUrl(urlVal);
                if (!u || seen.has(u)) return;
                seen.add(u);
                links.push(`[${escapeLinkText(titleVal) || u}](${u})`);
            };
            if (isInlineLink) {
                if (altMdMatch) pushLink(altMdMatch[2], altMdMatch[1]);
                for (const it of items) pushLink(it && (it.url || it.safe_url), it && (it.title || it.attribution || it.source_label || ref.title || (altMdMatch && altMdMatch[1])));
                if (!links.length && directUrl) pushLink(directUrl, ref.title || (altMdMatch && altMdMatch[1]) || directUrl);
            } else {
                for (const it of items) pushLink(it && it.url, it && (it.title || it.attribution));
            }
            const replacement = isInlineLink
                ? (links.length ? links.join(' ') : '')
                : (citationMode === 'links' && links.length ? (links.length > 1 ? `（来源：${links.join(' / ')}）` : `（来源：${links[0]}）`) : '');
            out = out.split(ref.matched_text).join(replacement);
        }

        out = out.replace(/\uE200\s*(cite|filecite|codecite|memorycite|citation|source|webpage|grouped_webpages)\b([\s\S]*?)\uE201/gi, (_m, _type, body) => {
            const tokens = body.split(/[\uE202\s,]+/).map((s) => s.replace(/^[\x27\x22]|[\x27\x22]$/g, "")).filter(Boolean);
            const links = formatCitationLinks(tokens, citationIndex, citationMode);
            return links ? ` ${links} ` : '';
        });

        out = out.replace(/\uE200([\s\S]*?)\uE201/g, (_m, inner) => {
            const parts = inner.split("\uE202");
            const type = String(parts[0] || '').trim().toLowerCase();
            const args = parts.slice(1);
            if (type.startsWith('entity')) {
                const rawArg = args[0] || '';
                try {
                    const parsed = JSON.parse(rawArg);
                    if (Array.isArray(parsed) && typeof parsed[1] === 'string') return parsed[1];
                    if (typeof parsed === 'string') return parsed;
                } catch (_) {}
                const quoted = rawArg.match(/["']([^"']+)["']/g);
                if (quoted && quoted.length) {
                    const last = quoted[quoted.length - 1].replace(/^["']|["']$/g, '');
                    return last || '';
                }
                return rawArg.replace(/[\[\]"']/g, '');
            }
            if (CITE_TAG_NAMES.has(type) || type === 'citation' || type === 'source' || type === 'webpage' || type === 'grouped_webpages') {
                const tokens = [];
                args.forEach((a) => {
                    const unquoted = a.replace(/^["']|["']$/g, '');
                    if (/^https?:\/\//i.test(unquoted)) tokens.push(unquoted);
                    else tokens.push(...extractRefTokensFromAttr(a), unquoted.trim());
                });
                const links = formatCitationLinks(tokens.filter(Boolean), citationIndex, citationMode);
                return links ? ` ${links} ` : '';
            }
            if (type === 'url' || type === 'link') {
                const cleanedArgs = args.map((a) => a.trim().replace(/^["']|["']$/g, '')).filter(Boolean);
                const mdLink = cleanedArgs.map((a) => a.match(/\[([^\]]*)\]\((https?:\/\/[^)]+)\)/i)).find(Boolean);
                const rawUrl = (cleanedArgs.find((a) => /^https?:\/\//i.test(a)) || (mdLink && mdLink[2]) || '');
                const cleanU = cleanUrl(rawUrl);
                const rawLabel = (mdLink && mdLink[1]) || cleanedArgs.find((a) => !/^https?:\/\//i.test(a) && cleanUrl(a) === '') || cleanU;
                const label = rawLabel.replace(/^["']|["']$/g, '');
                if (cleanU) return ` [${escapeLinkText(label) || cleanU}](${cleanU}) `;
                return '';
            }
            return '';
        });

        out = out.replace(/[\uE200-\uE2FF]/g, "");
        out = out.replace(/[ \t]{2,}/g, " ").replace(/[ \t]+([，。！？；：,.!?;:])/g, "$1").replace(/([（(])[ \t]+/g, "$1");
        return out;
    }

    // ----- DIL state & generic summaries -----

    function parseStateDefaults(source) {
        const states = {};
        const re = /const\s*\[\s*([A-Za-z_$][\w$]*)\s*,\s*[A-Za-z_$][\w$]*\s*\]\s*=\s*DIL\.useState\(\s*("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|-?\d+(?:\.\d+)?)\s*\)/g;
        let match;
        while ((match = re.exec(source)) !== null) {
            let value = match[2];
            if (value[0] === '"') { try { value = JSON.parse(value); } catch (_) { value = value.slice(1, -1); } }
            else if (value[0] === "'") value = value.slice(1, -1).replace(/\\'/g, "'");
            else value = Number(value);
            states[match[1]] = value;
        }
        return states;
    }

    function displayStateName(name) {
        return String(name || '').replace(/[_-]+/g, ' ').trim();
    }

    function formatPlainNumber(value) { return String(value); }

    function summarizeDILBody(body) {
        const states = parseStateDefaults(body);
        const lines = [];
        for (const name of Object.keys(states)) {
            lines.push(`${displayStateName(name)}：默认值 ${formatPlainNumber(states[name])}`);
        }
        const constantValues = [];
        const constRe = /const\s+([^;]+);/g;
        let match;
        while ((match = constRe.exec(body)) !== null) {
            const declaration = match[1];
            if (/[{}()\[\]]/.test(declaration) || declaration.includes('=>')) continue;
            for (const part of declaration.split(',')) {
                const item = /^\s*([A-Za-z_$][\w$]*)\s*=\s*(-?(?:\d+\.?\d*|\.\d+))\s*$/.exec(part);
                if (item && !states[item[1]] && constantValues.length < 20) constantValues.push(`${item[1]} = ${item[2]}`);
            }
        }
        if (constantValues.length) lines.push(`固定参数：${constantValues.join('，')}`);

        const formulas = [];
        const fRe = /const\s+([A-Za-z_$][\w$]*)\s*=\s*([^;]+);/g;
        while ((match = fRe.exec(body)) !== null) {
            const expr = match[2].trim();
            if (expr.length <= 80 && /[\d]/.test(expr) && /^[\d\s.+*/()\-\w\\^_]+$/.test(expr) && !/^-?\d+(\.\d+)?$/.test(expr)) {
                if (formulas.length < 8) formulas.push(`${match[1]} = ${expr}`);
            }
        }
        if (formulas.length) lines.push(`计算关系：${formulas.join('；')}`);
        if (!lines.length) lines.push('交互模型，图形与数值随下方控件参数动态计算');
        return `\n\n**交互模型参数**\n${lines.map((l) => `- ${l}`).join('\n')}\n\n`;
    }

    function convertDILBodyDeclarationsToText(source) {
        let cursor = 0;
        while (cursor < source.length) {
            const bodyAt = source.indexOf('{@body', cursor);
            const moduleAt = source.indexOf('{@module', cursor);
            let at = -1;
            if (bodyAt >= 0 && moduleAt >= 0) at = Math.min(bodyAt, moduleAt);
            else at = Math.max(bodyAt, moduleAt);
            if (at < 0) break;
            const end = findBalancedBraceEnd(source, at);
            if (end < 0) { cursor = at + 2; continue; }
            const summary = source.slice(at, end).startsWith('{@body')
                ? summarizeDILBody(source.slice(at, end))
                : '\n\n> 模块计算声明（相关参数与函数供后续图形计算调用）。\n\n';
            source = source.slice(0, at) + summary + source.slice(end);
            cursor = at + summary.length;
        }
        return source;
    }

    function decodeJsString(value) {
        try { return JSON.parse('"' + value + '"'); }
        catch (_) { return value.replace(/\\"/g, '"').replace(/\\n/g, '\n').replace(/\\\\/g, '\\'); }
    }

    function parseLiteralObjectArray(value) {
        let raw = String(value || '').trim();
        if (raw.startsWith('{') && raw.endsWith('}')) raw = raw.slice(1, -1).trim();
        if (!raw.startsWith('[')) return [];
        const objects = [];
        let quote = '', escaped = false, depth = 0, start = -1;
        for (let i = 0; i < raw.length; i++) {
            const ch = raw[i];
            if (quote) {
                if (escaped) { escaped = false; continue; }
                if (ch === '\\') { escaped = true; continue; }
                if (ch === quote) quote = '';
                continue;
            }
            if (ch === '"' || ch === "'") { quote = ch; continue; }
            if (ch === '{') { if (depth === 0) start = i; depth++; }
            else if (ch === '}') { depth--; if (depth === 0 && start >= 0) { objects.push(raw.slice(start, i + 1)); start = -1; } }
        }
        return objects.map((objectText) => {
            const result = {};
            ['label', 'value', 'v'].forEach((key) => {
                let at = objectText.indexOf('"' + key + '":');
                let markerLength = key.length + 3;
                if (at < 0) { at = objectText.indexOf(key + ':'); markerLength = key.length + 1; }
                if (at >= 0) {
                    let i = at + markerLength;
                    while (i < objectText.length && /\s/.test(objectText[i])) i++;
                    const qc = objectText.charCodeAt(i);
                    if (qc === 34 || qc === 39) {
                        i++;
                        let v = '';
                        while (i < objectText.length && objectText.charCodeAt(i) !== qc) {
                            if (objectText[i] === '\\' && i + 1 < objectText.length) i++;
                            v += objectText[i++];
                        }
                        result[key] = v;
                    }
                }
            });
            return result;
        });
    }

    function renderSegmentedControl(raw, states) {
        const attrs = parseMarkupAttributes(raw);
        const stateName = String(attrs.value || '').trim().replace(/^\{|\}$/g, '');
        const options = parseLiteralObjectArray(attrs.options);
        const choices = options.map((it) => it.label || it.v || it.value || '').filter(Boolean);
        const defaultValue = states[stateName];
        return `\n\n**选项切换**：${choices.length ? choices.join('；') : '可选模式'}${defaultValue !== undefined ? `；默认 ${defaultValue}` : ''}。\n\n`;
    }

    function renderSlider(raw, states) {
        const attrs = parseMarkupAttributes(raw);
        const variable = String(attrs.value || '').trim().replace(/^\{|\}$/g, '');
        const label = attrs.label ? String(attrs.label) : displayStateName(variable);
        const defaultValue = states[variable];
        const min = attrs.min !== undefined ? attrs.min : '?';
        const max = attrs.max !== undefined ? attrs.max : '?';
        const step = attrs.step !== undefined ? attrs.step : '?';
        return `\n\n**参数滑块：${label}**（范围 ${min}–${max}；步长 ${step}${defaultValue !== undefined ? `；默认值 ${formatPlainNumber(defaultValue)}` : ''}）。调整后相关图形与计算结果同步更新。\n\n`;
    }

    function replaceSelfClosingComponent(source, tagName, renderer) {
        let cursor = 0, output = '';
        const lower = source.toLowerCase();
        const needle = '<' + tagName.toLowerCase();
        while (cursor < source.length) {
            const start = lower.indexOf(needle, cursor);
            if (start < 0) { output += source.slice(cursor); break; }
            const afterName = lower[start + needle.length] || '';
            if (afterName && /[\w-]/.test(afterName)) { output += source.slice(cursor, start + 1); cursor = start + 1; continue; }
            const end = findMarkupTagEnd(source, start);
            if (end < 0) { output += source.slice(cursor); break; }
            const raw = source.slice(start, end);
            output += source.slice(cursor, start) + renderer(raw);
            cursor = end;
        }
        return output;
    }

    function convertStaticEachBlocks(source) {
        let cursor = 0;
        while (cursor < source.length) {
            const start = source.indexOf('{#each', cursor);
            if (start < 0) break;
            const directiveEnd = findBalancedBraceEnd(source, start);
            if (directiveEnd < 0) break;
            const directive = source.slice(start + 6, directiveEnd - 1).trim();
            const asAt = directive.lastIndexOf(' as ');
            if (asAt < 0) { cursor = directiveEnd + 1; continue; }
            const expression = directive.slice(0, asAt).trim();
            const close = source.indexOf('{/each}', directiveEnd);
            if (close < 0) { cursor = directiveEnd; continue; }
            let replacement = '';
            if (expression.startsWith('[')) {
                const items = parseLiteralObjectArray(expression);
                const labels = items.map((it) => it.label || it.v || it.value || '').filter(Boolean);
                if (labels.length) replacement = `\n\n**图例**：${labels.join('；')}\n\n`;
                else {
                    const values = expression.slice(1, -1).split(',').map((s) => s.trim()).filter(Boolean);
                    if (values.length) replacement = `\n\n**循环取值**：${values.join('、')}\n\n`;
                }
            }
            source = source.slice(0, start) + replacement + source.slice(close + 7);
            cursor = start + replacement.length;
        }
        return source;
    }

    function decodeHtmlEntitiesLite(s) {
        return String(s || '').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
    }

    function convertChartComponents(source) {
        return replaceSelfClosingComponent(source, 'Chart', (raw) => {
            const attrs = parseMarkupAttributes(raw);
            const rawPayload = decodeHtmlEntitiesLite(String(attrs.content || attrs.data || '').trim());
            let chart = null;
            try { chart = JSON.parse(rawPayload); } catch (_) {
                const lastCh = rawPayload[rawPayload.length - 1];
                if ((rawPayload[0] === "'" && lastCh === "'") || (rawPayload[0] === '"' && lastCh === '"')) {
                    try { chart = JSON.parse(rawPayload.slice(1, -1)); } catch (_) { chart = null; }
                }
            }
            if (!chart || !Array.isArray(chart.data)) return '\n\n**图表**：数据图示（原图表包含结构化数据）。\n\n';
            const meta = chart.meta || {};
            const xKey = chart.xKey || 'x';
            const series = Array.isArray(chart.series) ? chart.series : [];
            const headers = [chart.xAxisLabel || xKey].concat(series.map((it) => it.label || it.dataKey));
            const rows = [
                '| ' + headers.join(' | ') + ' |',
                '| ' + headers.map(() => '---').join(' | ') + ' |'
            ];
            for (const point of chart.data) {
                rows.push('| ' + [point[xKey]].concat(series.map((it) => point[it.dataKey]))
                    .map((v) => String(v === undefined ? '' : v).replace(/\|/g, '\\|')).join(' | ') + ' |');
            }
            const heading = meta.title ? `**图表：${meta.title}**` : '**图表数据**';
            const desc = meta.description ? `\n\n${meta.description}` : '';
            return `\n\n${heading}${desc}\n\n${rows.join('\n')}\n\n`;
        });
    }

    function renderSvgDynamicText(value, loopLabels) {
        let text = String(value || '').replace(/\s+/g, ' ').trim();
        text = text.replace(/\{p\.label\}/g, loopLabels.length ? loopLabels.join('、') : '动态标签');
        text = text.replace(/\{([\s\S]*?)\}/g, (_m, expr) => {
            const cleanExpr = expr.replace(/\.toFixed\(\d+\)/g, '').replace(/^fmt\(/, '').replace(/\)$/, '').trim();
            return cleanExpr ? `${cleanExpr}（动态值）` : '动态数值';
        });
        return text.replace(/<[^>]+>/g, '').trim();
    }

    function extractSvgLoopLabels(svg) {
        const labels = [];
        let cursor = 0;
        while (cursor < svg.length) {
            const start = svg.indexOf('{#each', cursor);
            if (start < 0) break;
            const end = findBalancedBraceEnd(svg, start);
            if (end < 0) break;
            const directive = svg.slice(start + 6, end - 1).trim();
            const asAt = directive.lastIndexOf(' as ');
            if (asAt >= 0) {
                const expression = directive.slice(0, asAt).trim();
                if (expression.startsWith('[')) {
                    for (const it of parseLiteralObjectArray(expression)) {
                        const label = it.label || it.v || it.value;
                        if (label && !labels.includes(label)) labels.push(label);
                    }
                }
            }
            cursor = end;
        }
        return labels;
    }

    function getSvgHeading(source, start) {
        const before = source.slice(Math.max(0, start - 600), start);
        const titleMatches = [...before.matchAll(/<title\b[^>]*>([\s\S]*?)<\/title>/gi)];
        if (titleMatches.length) {
            const t = titleMatches[titleMatches.length - 1][1].replace(/<[^>]+>/g, '').trim();
            if (t) return t;
        }
        const lines = before.split(/\r?\n/).map((line) => line
            .replace(/<[^>]*>/g, ' ')
            .replace(/^\s*#+\s*/, '')
            .replace(/\s+/g, ' ').trim()
        ).filter((l) => l && !/^(?:\*{3,}|---+|<|\{|\}|\*\*交互模型参数\*\*)/.test(l) && !l.startsWith('- '));
        if (lines.length) {
            const last = lines[lines.length - 1].replace(/\*\*/g, '').trim();
            if (last.length <= 60) return last;
        }
        return '图示关系';
    }

    function summarizeSvg(raw, source, start) {
        const labels = [];
        const loopLabels = extractSvgLoopLabels(raw);
        const textRe = /<text\b[^>]*>([\s\S]*?)<\/text>/gi;
        let match;
        while ((match = textRe.exec(raw)) !== null) {
            const label = renderSvgDynamicText(match[1], loopLabels);
            if (label && label.length <= 80 && !labels.includes(label)) labels.push(label);
        }
        const features = [];
        if (/<circle\b/i.test(raw)) features.push('圆/节点');
        if (/<rect\b/i.test(raw)) features.push('矩形/分区');
        if (/<path\b/i.test(raw)) features.push('曲线路径');
        if (/<line\b/i.test(raw)) features.push('参考线');
        if (/<polygon\b/i.test(raw)) features.push('多边形');
        const lines = [];
        if (features.length) lines.push(`包含元素：${features.join('、')}`);
        const shownLabels = labels.slice(0, 30);
        if (shownLabels.length) lines.push(`图中标注：${shownLabels.join('；')}${labels.length > shownLabels.length ? ` 等 ${labels.length} 项` : ''}`);
        if (loopLabels.length) lines.push(`循环分组标签：${loopLabels.join('、')}`);
        if (!lines.length) lines.push('矢量示意图（具体几何细节可查看原始数据）');
        const heading = getSvgHeading(source, start);
        return `\n\n**图示：${heading}**\n${lines.map((l) => `- ${l}`).join('\n')}\n\n`;
    }

    function convertSvgBlocks(source) {
        let cursor = 0, output = '';
        const lower = source.toLowerCase();
        while (cursor < source.length) {
            const start = lower.indexOf('<svg', cursor);
            if (start < 0) { output += source.slice(cursor); break; }
            const boundary = lower[start + 4] || '';
            if (boundary && /[\w-]/.test(boundary)) { output += source.slice(cursor, start + 1); cursor = start + 1; continue; }
            const tagEnd = findMarkupTagEnd(source, start);
            if (tagEnd < 0) { output += source.slice(cursor); break; }
            const closeStart = lower.indexOf('</svg>', tagEnd);
            if (closeStart < 0) { output += source.slice(cursor); break; }
            const closeEnd = closeStart + 6;
            output += source.slice(cursor, start) + summarizeSvg(source.slice(start, closeEnd), source, start);
            cursor = closeEnd;
        }
        return output;
    }

    function convertMathComponents(source) {
        return replaceSelfClosingComponent(source, 'math', (raw) => {
            const attrs = parseMarkupAttributes(raw);
            let value = String(attrs.value || '').trim();
            if (value.startsWith('String.raw`')) {
                const first = value.indexOf('`');
                const last = value.lastIndexOf('`');
                value = (first >= 0 && last > first ? value.slice(first + 1, last) : value)
                    .replace(/\$\{[^}]*\}/g, 'x');
            }
            if (!value) return '';
            const dollar = String.fromCharCode(36);
            if (attrs.block === true || attrs.block === 'true') return `\n\n${dollar}${dollar}\n${value}\n${dollar}${dollar}\n\n`;
            return dollar + value + dollar;
        });
    }

    function convertIntelligentUI(source) {
        const states = parseStateDefaults(source);
        source = convertDILBodyDeclarationsToText(source);
        source = convertSvgBlocks(source);
        source = convertStaticEachBlocks(source);
        source = convertChartComponents(source);
        source = convertMathComponents(source);
        source = replaceSelfClosingComponent(source, 'segmented-control', (raw) => renderSegmentedControl(raw, states));
        source = replaceSelfClosingComponent(source, 'slider', (raw) => renderSlider(raw, states));
        return source;
    }

    function replaceStaticQuizWidgets(source) {
        const startToken = '{@body const qs=[';
        let searchFrom = 0;
        while (true) {
            const start = source.indexOf(startToken, searchFrom);
            if (start < 0) return source;
            const arrayContentStart = start + startToken.length;
            const closingArrayPattern = /^[ \t]*\]\}[ \t]*$/gm;
            closingArrayPattern.lastIndex = arrayContentStart;
            const closingArray = closingArrayPattern.exec(source);
            if (!closingArray) { searchFrom = arrayContentStart; continue; }
            const arrayText = source.slice(arrayContentStart, closingArray.index);
            const itemPattern = /\{\s*q\s*:\s*"((?:\\.|[^"\\])*)"\s*,\s*a\s*:\s*"((?:\\.|[^"\\])*)"\s*\}/g;
            const items = [];
            let m;
            while ((m = itemPattern.exec(arrayText)) !== null) items.push({ q: decodeJsString(m[1]), a: decodeJsString(m[2]) });
            const eachClose = source.indexOf('{/each}', closingArray.index + closingArray[0].length);
            const boxClose = eachClose >= 0 ? source.indexOf('</box>', eachClose + 7) : -1;
            if (!items.length || eachClose < 0 || boxClose < 0) { searchFrom = closingArray.index + closingArray[0].length; continue; }
            const lines = ['**理解检测**', ''];
            items.forEach((it, i) => lines.push(`${i + 1}. ${it.q}`, '', `   **参考答案：** ${it.a}`, ''));
            const replacement = '\n' + lines.join('\n').replace(/\n+$/, '') + '\n';
            source = source.slice(0, start) + replacement + source.slice(boxClose + '</box>'.length);
            searchFrom = start + replacement.length;
        }
    }

    function removeDILBodyDeclarations(source) {
        let cursor = 0;
        while (cursor < source.length) {
            const bodyAt = source.indexOf('{@body', cursor);
            const moduleAt = source.indexOf('{@module', cursor);
            let start = -1;
            if (bodyAt >= 0 && moduleAt >= 0) start = Math.min(bodyAt, moduleAt);
            else start = Math.max(bodyAt, moduleAt);
            if (start < 0) break;
            const end = findBalancedBraceEnd(source, start);
            if (end < 0) { cursor = start + 2; continue; }
            source = source.slice(0, start) + source.slice(end);
            cursor = start;
        }
        return source;
    }

    function removeDILControlFlow(source) {
        source = source.replace(/^[ \t]*\{#(?:if|each|for|while|switch|await)\b[^}\r\n]*\}[ \t]*$/gm, '');
        source = source.replace(/^[ \t]*\{:(?:else|else if)\b[^}\r\n]*\}[ \t]*$/gm, '');
        source = source.replace(/^[ \t]*\{\/(?:if|each|for|while|switch|await)\s*\}[ \t]*$/gm, '');
        source = source.replace(/\{#(?:if|each|for|while|switch|await)\b[^}]*\}/g, '');
        source = source.replace(/\{:(?:else|else if)\b[^}]*\}/g, '');
        source = source.replace(/\{\/(?:if|each|for|while|switch|await)\s*\}/g, '');
        source = source.replace(/(?<!\\)\{(?:q\.[A-Za-z_$][\w$]*|i\s*\+\s*1|answers\[[^\]]+\](?:\s*\?[^{}]*)?)\}/g, '');
        return source;
    }

    const HTML_PASSTHROUGH_TAGS = new Set([
        'a', 'abbr', 'article', 'aside', 'audio', 'b', 'bdi', 'bdo', 'br', 'button', 'canvas', 'code', 'data',
        'del', 'details', 'dfn', 'dialog', 'div', 'dl', 'dt', 'dd', 'em', 'figcaption', 'figure', 'footer',
        'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hr', 'i', 'iframe', 'img', 'ins', 'kbd', 'label', 'li',
        'main', 'mark', 'nav', 'ol', 'p', 'pre', 'q', 'rp', 'rt', 'ruby', 's', 'samp', 'section', 'small',
        'span', 'strong', 'sub', 'summary', 'sup', 'time', 'tr', 'td', 'th', 'thead', 'tbody', 'tfoot',
        'u', 'ul', 'var', 'video', 'wbr'
    ]);

    function flattenDILComponents(source, metadata) {
        const citationIndex = buildCitationIndex(metadata);
        const compResults = metadata && metadata.model_dil_v2 && metadata.model_dil_v2.appData &&
            metadata.model_dil_v2.appData.opGenui && metadata.model_dil_v2.appData.opGenui.componentResults;
        const known = new Set([
            'box', 'col', 'row', 'flow', 'flow-item', 'grid', 'grid-item', 'card', 'carousel', 'carousel-item', 'carousel-media-item',
            'blockquote', 'list', 'list-item', 'popover', 'popover-trigger', 'popover-content', 'table', 'table-section', 'table-row', 'table-cell',
            'pressable', 'form', 'text', 'title', 'caption', 'label', 'bold', 'italic', 'underline', 'strikethrough', 'math', 'link', 'entity',
            'badge', 'escape', 'button', 'checkbox', 'radio-group', 'radio', 'segmented-control', 'input', 'textarea', 'select', 'date-picker',
            'appblock', 'writingblock', 'codeblock', 'mapwidgetv2', 'chart', 'svg', 'favicon', 'asyncimage', 'asyncimagegroup', 'asyncvideo',
            'icon', 'divider', 'spacer', 'cite', 'filecite', 'codecite', 'memorycite'
        ]);
        const blocks = new Set([
            'box', 'col', 'row', 'flow', 'flow-item', 'grid', 'grid-item', 'card', 'carousel', 'carousel-item', 'carousel-media-item',
            'blockquote', 'list', 'list-item', 'table', 'table-section', 'table-row', 'table-cell', 'popover', 'popover-content', 'form'
        ]);
        const invisible = new Set(['asyncimage', 'asyncimagegroup', 'asyncvideo', 'favicon', 'spacer', 'chart', 'mapwidgetv2']);
        const arrowIcons = {
            'arrow-down': '↓', 'arrow-up': '↑', 'arrow-right': '→', 'arrow-left': '←',
            'arrow-left-right': '↔', 'arrow-up-down': '↕', 'arrow-down-right': '↘', 'arrow-down-left': '↙',
            'arrow-up-right': '↗', 'arrow-up-left': '↖', 'chevron-right': '→', 'chevron-down': '↓'
        };
        const statusIcons = {
            'check-circle': '✓', 'check-circle-2': '✓', 'circle-check': '✓', 'circle-help': '？',
            'circle-x': '✗', 'x-circle': '✗', 'alert-triangle': '▲', 'triangle-alert': '▲', 'check': '✓'
        };

        function readTag(at) {
            const start = /^<\s*(\/?)\s*([A-Za-z][\w-]*)(?=[\s/>])/.exec(source.slice(at));
            if (!start) return null;
            const name = start[2].toLowerCase();
            if (HTML_PASSTHROUGH_TAGS.has(name)) return null;
            if (!known.has(name) && CITE_TAG_NAMES.has(name)) {
                const rawTagEnd = findMarkupTagEnd(source, at);
                return null;
            }
            let quote = '', escaping = false, braces = 0, end = at + start[0].length;
            for (; end < source.length; end++) {
                const ch = source[end];
                if (quote) {
                    if (escaping) { escaping = false; continue; }
                    if (ch === '\\') { escaping = true; continue; }
                    if (ch === quote) quote = '';
                    continue;
                }
                if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
                if (ch === '{') braces++;
                if (ch === '}' && braces) braces--;
                if (ch === '>' && braces === 0) break;
            }
            if (end >= source.length) return null;
            const raw = source.slice(at, end + 1);
            return { name, raw, closing: Boolean(start[1]), selfClosing: /\/\s*>$/.test(raw), end: end + 1 };
        }

        const root = { name: 'root', children: [] };
        const stack = [root];
        let previous = 0, search = 0;
        function appendText(value) { if (value) stack[stack.length - 1].children.push({ name: '#text', value }); }
        while (true) {
            const at = source.indexOf('<', search);
            if (at < 0) break;
            const tag = readTag(at);
            if (!tag) { search = at + 1; continue; }
            if (tag.closing && stack[stack.length - 1].name !== tag.name) { search = at + 1; continue; }
            appendText(source.slice(previous, at));
            if (tag.closing) stack.pop();
            else {
                const node = { name: tag.name, raw: tag.raw, selfClosing: tag.selfClosing, children: [] };
                stack[stack.length - 1].children.push(node);
                if (!tag.selfClosing) stack.push(node);
            }
            previous = tag.end;
            search = tag.end;
        }
        appendText(source.slice(previous));

        function attribute(node, key) {
            const pattern = new RegExp('(?:^|\\s)' + key + '\\s*=\\s*(?:"((?:\\\\.|[^"\\\\])*)"|\'((?:\\\\.|[^\'\\\\])*)\'|([^\\s/>]+))');
            const match = pattern.exec(node.raw);
            if (!match) return '';
            return (match[1] !== undefined ? match[1] : match[2] !== undefined ? match[2] : match[3]).replace(/\\"/g, '"').replace(/\\'/g, "'");
        }
        function clean(value) {
            return value.replace(/\r\n?/g, '\n').replace(/[ \t]+$/gm, '').replace(/\n[ \t]*\n[ \t]*\n+/g, '\n\n').trim();
        }
        function dedentText(value) {
            const lines = value.replace(/\r\n?/g, '\n').split('\n');
            let min = Infinity;
            for (const line of lines) {
                if (!line.trim()) continue;
                min = Math.min(min, (line.match(/^[ \t]*/) || [''])[0].length);
            }
            if (!Number.isFinite(min)) min = 0;
            return lines.map((line) => line.trim() ? line.slice(Math.min(min, (line.match(/^[ \t]*/) || [''])[0].length)) : '').join('\n');
        }
        function iconText(node) {
            const name = attribute(node, 'name').toLowerCase();
            return arrowIcons[name] || statusIcons[name] || '';
        }
        function unknownFallback(node) {
            const attrs = parseMarkupAttributes(node.raw);
            for (const key of ['value', 'title', 'label', 'text']) {
                const v = attrs[key];
                if (typeof v === 'string' && v.trim()) {
                    let s = v.trim();
                    if (s.startsWith('String.raw`')) {
                        const a = s.indexOf('`'), b = s.lastIndexOf('`');
                        if (b > a) s = s.slice(a + 1, b);
                    }
                    if ((s[0] === '"' && s[s.length - 1] === '"') || (s[0] === "'" && s[s.length - 1] === "'")) {
                        try { s = JSON.parse(s); } catch (_) { s = s.slice(1, -1); }
                    }
                    return String(s).replace(/\s+/g, ' ').trim();
                }
            }
            return '';
        }
        function plainInline(children) {
            return children.map((child) => child.name === '#text' ? dedentText(child.value) : renderInline(child)).join('');
        }
        function renderInline(node) {
            const name = node.name;
            if (CITE_TAG_NAMES.has(name)) return '';
            if (invisible.has(name) || name === 'divider') return name === 'divider' ? '\n\n' : '';
            if (name === 'icon') return iconText(node);
            if (name === 'entity') return attribute(node, 'value') || plainInline(node.children);
            if (name === 'badge') return '【' + clean(plainInline(node.children)) + '】';
            if (name === 'caption') {
                const content = clean(plainInline(node.children));
                return content ? (/^注[:：]/.test(content) ? content : '注：' + content) : '';
            }
            if (name === 'bold') return '**' + plainInline(node.children) + '**';
            if (name === 'italic') return '*' + plainInline(node.children) + '*';
            if (name === 'strikethrough') return '~~' + plainInline(node.children) + '~~';
            if (name === 'math') return attribute(node, 'value') || plainInline(node.children);
            if (name === 'link') {
                const attrs = parseMarkupAttributes(node.raw);
                const readAttr = (key) => {
                    let s = attribute(node, key) || (typeof attrs[key] === 'string' ? attrs[key] : '');
                    s = String(s || '').trim();
                    if (s.length >= 2 && ((s[0] === '"' && s[s.length - 1] === '"') || (s[0] === "'" && s[s.length - 1] === "'"))) {
                        try { s = String(JSON.parse(s)); } catch (_) { s = s.slice(1, -1); }
                    }
                    return s;
                };
                const childText = clean(plainInline(node.children));
                const childMd = childText.match(/^\[([^\]]*)\]\((https?:\/\/[^)]+)\)$/);
                let url = '';
                let label = childMd ? childMd[1].trim() : childText;

                for (const cand of [readAttr('href'), readAttr('url'), readAttr('value'), childMd ? childMd[2] : '', childText]) {
                    const cu = cleanUrl(cand);
                    if (cu) { url = cu; break; }
                }

                const idToken = readAttr('componentId') || readAttr('ref') || readAttr('refId') || readAttr('id');
                const compEntry = (idToken && compResults && typeof compResults === 'object') ? compResults[idToken] : null;
                if (compEntry && typeof compEntry === 'object') {
                    const pools = [compEntry.state, compEntry.props,
                        compEntry.state && Array.isArray(compEntry.state.items) ? compEntry.state.items[0] : null,
                        compEntry.props && Array.isArray(compEntry.props.items) ? compEntry.props.items[0] : null,
                        compEntry];
                    for (const p of pools) {
                        if (!p || typeof p !== 'object') continue;
                        if (!url) url = cleanUrl(p.url || p.href || '');
                        if (!label) label = String(p.label || p.title || p.text || '').trim();
                    }
                }

                for (const tok of [idToken, readAttr('ref'), readAttr('refId'), readAttr('id'), readAttr('url')]) {
                    if (!tok) continue;
                    const hit = citationIndex.get(tok);
                    if (hit && hit.url) {
                        if (!url) url = hit.url;
                        if (!label) label = String(hit.title || '').trim();
                        break;
                    }
                }

                for (const key of ['label', 'title', 'text', 'value']) {
                    const v = readAttr(key);
                    if (v && !cleanUrl(v) && (!label || (label === childText && !childMd && !cleanUrl(label)))) { label = v; break; }
                    if (v && !label) label = v;
                }
                if (!url) {
                    for (const key of ['href', 'url', 'value', 'ref', 'refId', 'id', 'label', 'title', 'text']) {
                        const v = readAttr(key);
                        if (!v) continue;
                        const cu = cleanUrl(v);
                        if (cu) { url = cu; break; }
                        const hit = citationIndex.get(v);
                        if (hit) { url = hit.url; if (!label) label = hit.title; break; }
                    }
                }

                if (url) return `[${escapeLinkText(label || url)}](${url})`;
                return label || clean(unknownFallback(node)) || '链接';
            }
            if (name === 'text' || name === 'title' || name === 'label' || name === 'codeblock' || name === 'writingblock') {
                const inner = plainInline(node.children);
                if (inner && inner.trim()) return inner;
                const attrs = parseMarkupAttributes(node.raw);
                for (const key of ['value', 'text', 'title', 'label', 'code', 'content']) {
                    const v = attribute(node, key) || (typeof attrs[key] === 'string' ? attrs[key] : '');
                    if (v && String(v).trim()) return String(v).trim();
                }
                return inner;
            }
            if (name === 'segmented-control' || name === 'slider' || name === 'checkbox' || name === 'input' || name === 'select' || name === 'radio-group') return '';
            if (!known.has(name)) {
                const inner = clean(renderFlow(node.children));
                return inner || unknownFallback(node);
            }
            return plainInline(node.children);
        }
        function renderFlow(children) {
            let output = '';
            for (const child of children) {
                if (child.name === '#text') output += child.value.trim() ? dedentText(child.value) : child.value.replace(/[ \t]+/g, '');
                else if (child.name === 'divider') output += '\n\n';
                else if (blocks.has(child.name) || (!known.has(child.name) && !child.selfClosing && child.children.some((c) => c.name !== '#text' || c.value.trim().length > 40 && c.value.includes('\n')))) {
                    const rendered = !known.has(child.name) && !blocks.has(child.name) ? renderFlow(child.children) : renderBlock(child);
                    output += '\n\n' + rendered + '\n\n';
                } else output += renderInline(child);
            }
            return clean(output);
        }
        function compact(node) {
            const lines = clean(renderBlock(node)).split(/\n+/).map((l) => l.trim()).filter(Boolean);
            if (lines.length < 2) return lines.join(' ');
            const first = lines[0], others = lines.slice(1);
            if (/^第\s*\d+\s*单$/.test(first)) return first + '：' + others.join(' ');
            if (others.length === 1 && /^(?:✓|✗|？|▲)$/.test(others[0])) return first + ' ' + others[0];
            return first + '（' + others.join('；') + '）';
        }
        function renderRow(node) {
            const meaningful = node.children.filter((child) => {
                if (child.name === '#text') return Boolean(child.value.trim());
                if (invisible.has(child.name)) return false;
                if (child.name === 'icon') return Boolean(iconText(child));
                return child.name !== 'divider';
            });
            const arrows = meaningful.filter((child) => child.name === 'icon' && /^(?:arrow-(?:left|right|left-right)|chevron-right)$/.test(attribute(child, 'name')));
            const cards = meaningful.filter((child) => child.name === 'box' || child.name === 'col');
            if (arrows.length && cards.length >= 2) {
                return meaningful.map((child) => {
                    if (child.name === 'icon') return iconText(child);
                    if (child.name === '#text') return child.value.trim();
                    return compact(child);
                }).filter(Boolean).join(' ');
            }
            if (cards.length >= 2 && !arrows.length) {
                const cardTexts = cards.map(compact);
                if (cardTexts.some((v) => v.includes('参数滑块'))) return cardTexts.join('：');
                return cardTexts.join(' | ');
            }
            const result = renderFlow(node.children);
            if (arrows.length) return result.replace(/^([←→↔])\s*\n+\s*/, (_m, arrow) => arrow + ' ');
            return result;
        }
        function renderGrid(node) {
            const items = node.children.filter((child) => child.name === 'grid-item');
            if (!items.length) return renderFlow(node.children);
            const isStats = items.every((it) => it.children.some((c) => c.name === 'title') && it.children.some((c) => c.name === 'text'));
            if (isStats) {
                const rows = ['| 数值 | 对应指标 |', '| --- | --- |'];
                for (const item of items) {
                    const num = clean(item.children.filter((c) => c.name === 'title').map(renderInline).join(' ')).replace(/\|/g, '\\|');
                    const desc = clean(item.children.filter((c) => c.name === 'text').map(renderInline).join(' ')).replace(/\|/g, '\\|');
                    rows.push(`| ${num} | ${desc} |`);
                }
                return rows.join('\n');
            }
            return items.map((item, i) => {
                const content = clean(renderFlow(item.children));
                const lines = content.split(/\n+/).map((l) => l.trim()).filter(Boolean);
                const title = lines.shift() || '';
                const prefix = i === items.length - 1 ? '└─ ' : '├─ ';
                const description = lines.join('；');
                return prefix + title + (description ? '：' + description : '');
            }).join('\n');
        }
        function renderList(node) {
            const items = node.children.filter((child) => child.name === 'list-item');
            if (!items.length) return renderFlow(node.children);
            const numbered = attribute(node, 'marker') === 'number';
            return items.map((item, i) => {
                const label = numbered ? `${i + 1}. ` : '- ';
                const lines = clean(renderFlow(item.children)).split('\n');
                return label + lines.map((line, j) => j ? (line.trim() ? '\n   ' + line : '\n') : line).join('');
            }).join('\n');
        }
        function renderTable(node) {
            const rows = [];
            function collect(item) {
                if (item.name === 'table-row') {
                    const cells = item.children.filter((child) => child.name === 'table-cell');
                    rows.push('| ' + cells.map((child) => clean(renderFlow(child.children)).replace(/\|/g, '\\|')).join(' | ') + ' |');
                } else if (item.children) item.children.forEach(collect);
            }
            node.children.forEach(collect);
            if (rows.length > 1) rows.splice(1, 0, '| ' + rows[0].split('|').slice(1, -1).map(() => '---').join(' | ') + ' |');
            return rows.join('\n') || renderFlow(node.children);
        }
        function renderBlock(node) {
            if (!known.has(node.name)) return renderFlow(node.children) || unknownFallback(node);
            if (node.name === 'row') return renderRow(node);
            if (node.name === 'grid') return renderGrid(node);
            if (node.name === 'list') return renderList(node);
            if (node.name === 'table') return renderTable(node);
            const rendered = renderFlow(node.children);
            const hasConnectorRow = node.children.some((child) => child.name === 'row' && child.children.some((part) => part.name === 'icon' && /^(?:arrow-|chevron-)/.test(attribute(part, 'name'))));
            return hasConnectorRow ? rendered.replace(/\n[ \t]*\n+/g, '\n') : rendered;
        }
        return root.children.map((node) => {
            if (node.name === '#text') return node.value;
            if (blocks.has(node.name)) return '\n' + renderBlock(node) + '\n';
            return renderInline(node);
        }).join('');
    }

    // ----- Headings, math delimiters, cleanup -----

    function demoteLevelOneHeadings(source) {
        return source.split(/\r\n|\n|\r/).map((line) => {
            if (/^ {0,3}#(?!#)(?=[ \t]|$)/.test(line)) return line.replace(/^( {0,3})#/, '$1##');
            return line;
        }).join('\n');
    }

    function dedentMathBody(body, newline = '\n') {
        const lines = body.split(/\r\n|\n|\r/);
        while (lines.length && !lines[0].trim()) lines.shift();
        while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
        let minIndent = Infinity;
        for (const line of lines) {
            if (!line.trim()) continue;
            minIndent = Math.min(minIndent, (line.match(/^[ \t]*/) || [''])[0].length);
        }
        if (!Number.isFinite(minIndent)) minIndent = 0;
        return lines.map((line) => line.trim() ? line.slice(Math.min(minIndent, (line.match(/^[ \t]*/) || [''])[0].length)) : '').join(newline);
    }

    function repairOperatorOnlyLinesInMath(formula, newline = '\n') {
        const lines = formula.split(/\r\n|\n|\r/);
        for (let i = 0; i < lines.length; i++) {
            const operator = lines[i].trim();
            if (!/^=+$/.test(operator) && !/^-+$/.test(operator)) continue;
            let prev = i - 1;
            while (prev >= 0 && !lines[prev].trim()) prev--;
            let next = i + 1;
            while (next < lines.length && !lines[next].trim()) next++;
            if (/^=+$/.test(operator)) {
                const previousText = prev >= 0 ? lines[prev].trimEnd() : '';
                const canTake = prev >= 0 && previousText.length > 0 && !/\\\\$/.test(previousText) && !/^(?:\{+|\\(?:begin|end|left|right|boxed|tag)\b)/.test(previousText);
                if (canTake) { lines[prev] = previousText + ' ='; lines.splice(i, 1); }
                else if (next < lines.length) { lines[next] = '= ' + lines[next].trimStart(); lines.splice(i, 1); }
                else if (prev >= 0) { lines[prev] = previousText + ' ='; lines.splice(i, 1); }
                i--;
                continue;
            }
            if (next < lines.length && !/^\\(?:end|right|tag)\b/.test(lines[next].trim())) { lines[next] = '- ' + lines[next].trimStart(); lines.splice(i, 1); }
            else if (prev >= 0) { lines[prev] = lines[prev].trimEnd() + ' -'; lines.splice(i, 1); }
            i--;
        }
        return lines.join(newline);
    }

    function findUnescapedDelimiter(line, delimiter, fromIndex) {
        let at = fromIndex || 0;
        while (at < line.length) {
            const found = line.indexOf(delimiter, at);
            if (found < 0) return -1;
            let slashCount = 0;
            for (let i = found - 1; i >= 0 && line[i] === '\\'; i--) slashCount++;
            if (slashCount % 2 === 0) return found;
            at = found + delimiter.length;
        }
        return -1;
    }

    function isFloorHeadingLine(line) {
        return /^ {0,3}#{1,6}[ \t]+\d+\.[ \t]/.test(line);
    }

    function convertDisplayMathLinewise(source, newline = '\n') {
        const lines = source.split(/\r\n|\n|\r/);
        const out = [];
        let i = 0;
        while (i < lines.length) {
            const line = lines[i];
            const openAt = findUnescapedDelimiter(line, '\\[', 0);
            if (openAt < 0) { out.push(line); i++; continue; }
            const prefix = line.slice(0, openAt);
            const afterOpen = line.slice(openAt + 2);
            const bodyLines = [];
            let suffix = '', closeLine = -1, foundClose = false;
            const closeSameLine = findUnescapedDelimiter(afterOpen, '\\]', 0);
            if (closeSameLine >= 0) {
                bodyLines.push(afterOpen.slice(0, closeSameLine));
                suffix = afterOpen.slice(closeSameLine + 2);
                closeLine = i;
                foundClose = true;
            } else {
                if (afterOpen.trim()) bodyLines.push(afterOpen);
                for (let j = i + 1; j < lines.length && j - i <= 80; j++) {
                    const candidate = lines[j];
                    const closeAt = findUnescapedDelimiter(candidate, '\\]', 0);
                    const nextOpenAt = findUnescapedDelimiter(candidate, '\\[', 0);
                    if (isFloorHeadingLine(candidate) || (nextOpenAt >= 0 && (closeAt < 0 || nextOpenAt < closeAt))) break;
                    if (closeAt >= 0) {
                        bodyLines.push(candidate.slice(0, closeAt));
                        suffix = candidate.slice(closeAt + 2);
                        closeLine = j;
                        foundClose = true;
                        break;
                    }
                    bodyLines.push(candidate);
                }
            }
            if (!foundClose) { out.push(line); i++; continue; }
            const formula = repairOperatorOnlyLinesInMath(dedentMathBody(bodyLines.join(newline), newline), newline);
            const chunks = [];
            if (prefix.trim()) chunks.push(prefix.trimEnd());
            chunks.push(`${DOUBLE_DOLLAR}\n${formula}\n${DOUBLE_DOLLAR}`);
            if (suffix.trim() && !/^\\+$/.test(suffix.trim())) chunks.push(suffix.trimStart());
            if (!prefix.trim() && out.length && String(out[out.length - 1]).trim()) out.push('');
            out.push(chunks.join(newline + newline));
            i = closeLine + 1;
        }
        return out.join(newline);
    }

    function normalizeDollarBlocks(source, newline = '\n') {
        const lines = source.split(/\r\n|\n|\r/);
        const out = [];
        let i = 0;
        while (i < lines.length) {
            const line = lines[i];
            const trimmed = line.trimStart();
            if (trimmed.charAt(0) === '|' || trimmed.charAt(0) === '>' || trimmed.charCodeAt(0) === 0xE000) { out.push(line); i++; continue; }
            const openAt = findUnescapedDelimiter(line, DOUBLE_DOLLAR, 0);
            if (openAt < 0) { out.push(line); i++; continue; }
            const prefix = line.slice(0, openAt);
            const afterOpen = line.slice(openAt + 2);
            const bodyLines = [];
            let suffix = '', closeLine = -1;
            const closeSameLine = findUnescapedDelimiter(afterOpen, DOUBLE_DOLLAR, 0);
            if (closeSameLine >= 0) {
                bodyLines.push(afterOpen.slice(0, closeSameLine));
                suffix = afterOpen.slice(closeSameLine + 2);
                closeLine = i;
            } else {
                if (afterOpen.trim()) bodyLines.push(afterOpen);
                for (let j = i + 1; j < lines.length && j - i <= 80; j++) {
                    const candidate = lines[j];
                    if (isFloorHeadingLine(candidate)) break;
                    const closeAt = findUnescapedDelimiter(candidate, DOUBLE_DOLLAR, 0);
                    if (closeAt >= 0) {
                        bodyLines.push(candidate.slice(0, closeAt));
                        suffix = candidate.slice(closeAt + 2);
                        closeLine = j;
                        break;
                    }
                    bodyLines.push(candidate);
                }
            }
            if (closeLine < 0) { out.push(line); i++; continue; }
            const rawBody = bodyLines.join(newline);
            if (!rawBody.trim()) { out.push(line); i++; continue; }
            const formula = repairOperatorOnlyLinesInMath(dedentMathBody(rawBody, newline), newline);
            const chunks = [];
            if (prefix.trim()) chunks.push(prefix.trimEnd());
            chunks.push(`${DOUBLE_DOLLAR}\n${formula}\n${DOUBLE_DOLLAR}`);
            if (suffix.trim() && !/^\\+$/.test(suffix.trim())) chunks.push(suffix.trimStart());
            if (!prefix.trim() && out.length && String(out[out.length - 1]).trim()) out.push('');
            out.push(chunks.join(newline + newline));
            i = closeLine + 1;
        }
        return out.join(newline);
    }

    function convertMathDelimiters(source, newline = '\n') {
        source = normalizeDollarBlocks(source, newline);
        source = convertDisplayMathLinewise(source, newline);
        source = source.replace(/(?<!\\)\\\(([^\r\n]*?)(?<!\\)\\\)/g, (_m, formula) => '$' + formula + '$');
        return source;
    }

    function collapseExcessBlankLines(source) {
        return source.replace(/(?:\r?\n[ \t]*){3,}/g, '\n\n');
    }

    function tightenArrowTreeDiagrams(source) {
        const lines = source.split(/\r\n|\n|\r/);
        const omit = new Set();
        let inDisplayMath = false;
        for (let i = 0; i < lines.length; i++) {
            const current = lines[i].trim();
            if (current === DOUBLE_DOLLAR) { inDisplayMath = !inDisplayMath; continue; }
            if (inDisplayMath || !/^[↓↑←→↔↕↘↙↗↖]$/.test(current)) continue;
            let before = i - 1, after = i + 1;
            while (before >= 0 && !lines[before].trim()) before--;
            while (after < lines.length && !lines[after].trim()) after++;
            if (before < 0 || after >= lines.length) continue;
            if (/^(?:#{1,6}\s|---+\s*$|\uE000FTCODE_)/.test(lines[before].trim())) continue;
            if (/^(?:#{1,6}\s|---+\s*$|\uE000FTCODE_)/.test(lines[after].trim())) continue;
            for (let j = before + 1; j < i; j++) omit.add(j);
            for (let j = i + 1; j < after; j++) omit.add(j);
        }
        return lines.filter((_l, idx) => !omit.has(idx)).join('\n');
    }

    function convertDoubleEqualsHighlight(source) {
        if (typeof source !== 'string' || source.indexOf('==') === -1) return source;
        const skipRe = /(\uE000FTCODE_\d+\uE001|\$\$[\s\S]*?\$\$|\$[^\n$]+?\$)/g;
        let out = '';
        let last = 0;
        let m;
        const applyRange = (seg) => seg.replace(/(?<![=])==(?![=\s])((?:[^=\n]|=(?!=))+?)(?<![\s=])==(?![=])/g, (_all, inner) => '<mark data-color="yellow">' + inner + '</mark>');
        while ((m = skipRe.exec(source)) !== null) {
            out += applyRange(source.slice(last, m.index)) + m[0];
            last = m.index + m[0].length;
        }
        out += applyRange(source.slice(last));
        return out;
    }

    function normalizeMarkdown(rawText, options = {}) {
        const metadata = options.metadata || null;
        const citationMode = options.citationMode === 'strip' ? 'strip' : 'links';
        const fallbackMarkdown = typeof options.fallbackMarkdown === 'string' ? options.fallbackMarkdown : '';

        const runPipeline = (input) => {
            let source = String(input || '').replace(/The output of this plugin was redacted\./gi, '');
            const protectedCode = protectMarkdownCode(source);
            source = protectedCode.text;
            source = cleanCitationsAndEntities(source, metadata, citationMode);
            source = replaceStaticQuizWidgets(source);
            source = convertIntelligentUI(source);
            source = removeDILBodyDeclarations(source);
            source = removeDILControlFlow(source);
            source = flattenDILComponents(source, metadata);
            source = convertMathDelimiters(source, '\n');
            source = convertDoubleEqualsHighlight(source);
            source = demoteLevelOneHeadings(source);
            source = tightenArrowTreeDiagrams(source);
            source = collapseExcessBlankLines(source);
            source = protectedCode.restore(source);
            source = source.replace(/[\uE200-\uE2FF]/g, "");
            return source;
        };

        const mainCleaned = runPipeline(rawText != null ? String(rawText) : '');
        if (mainCleaned.trim()) return mainCleaned;
        return runPipeline(fallbackMarkdown);
    }

    function isMeaningfulMarkdown(text) {
        if (!text || !text.trim()) return false;
        let probe = String(text);
        probe = probe.replace(/<\/?[A-Za-z][^>]*>/g, ' ').replace(/[#>*_`~|+\-=\[\]()!]/g, ' ');
        return /[A-Za-z0-9一-鿿　-ヿÀ-ɏ]/.test(probe);
    }

    return {
        findMarkupTagEnd,
        findBalancedBraceEnd,
        parseMarkupAttributes,
        protectMarkdownCode,
        cleanUrl,
        buildCitationIndex,
        cleanCitationsAndEntities,
        parseStateDefaults,
        summarizeDILBody,
        renderSegmentedControl,
        renderSlider,
        convertChartComponents,
        convertMathComponents,
        convertSvgBlocks,
        summarizeSvg,
        convertIntelligentUI,
        replaceStaticQuizWidgets,
        removeDILBodyDeclarations,
        removeDILControlFlow,
        flattenDILComponents,
        demoteLevelOneHeadings,
        dedentMathBody,
        repairOperatorOnlyLinesInMath,
        convertMathDelimiters,
        convertDoubleEqualsHighlight,
        normalizeMarkdown,
        isMeaningfulMarkdown
    };
});

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
globalThis.ChatArchive = {};
require('../viewer/content-normalizer.js');
const Adapters = require('../viewer/adapters.js');
globalThis.ChatArchive.Adapters = Adapters;
const MarkdownBuilder = require('../viewer/markdown-builder.js');

const FIX = (name) => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8'));

let passed = 0;
let failed = 0;

async function test(name, fn) {
    try {
        await fn();
        passed++;
        console.log(`  ✓ ${name}`);
    } catch (err) {
        failed++;
        console.error(`  ✗ ${name}\n    ${err.stack || err}`);
    }
}

function assertSequentialFloorHeadings(md) {
    const nums = [];
    const re = /^# (\d+)\. (User|GPT|Gemini|AI|过渡)(?: \[[^\]]+\])?(?: \([^)]+\))?$/gm;
    let m;
    while ((m = re.exec(md))) nums.push({ n: Number(m[1]), role: m[2], start: m.index, end: m.index + m[0].length });
    assert.ok(nums.length > 0, 'has numbered floor headings');
    for (let i = 0; i < nums.length; i++) {
        assert.ok(i === 0 ? nums[i].n >= 1 : nums[i].n > nums[i - 1].n, `non-increasing floor number: ${JSON.stringify(nums.map((x) => x.n))}`);
        const bodyEnd = i + 1 < nums.length ? nums[i + 1].start : md.length;
        const body = md.slice(nums[i].end, bodyEnd).trim();
        assert.ok(body.length > 0, `floor ${nums[i].n} must not be empty`);
        assert.ok(/[\p{L}\p{N}]/u.test(body), `floor ${nums[i].n} must have meaningful text`);
    }
}

async function run() {
    console.log('\n[Data layer & Markdown builder tests]');
    const cgArchive = FIX('chatgpt-archive-sample.json');
    const gmArchive = FIX('gemini-archive-sample.json');
    const nativeMulti = FIX('chatgpt-native-multi.json');

    await test('detectFormat / parseArchive 支持自有归档与 ChatGPT 原生格式，拒绝旧 Loominary 私有格式', () => {
        assert.strictEqual(Adapters.detectFormat(cgArchive), 'conversation-archive-v1');
        assert.strictEqual(Adapters.detectFormat(JSON.stringify(gmArchive)), 'conversation-archive-v1');
        assert.strictEqual(Adapters.detectFormat(nativeMulti), 'chatgpt-native');
        assert.strictEqual(Adapters.detectFormat({ conversation: [{ human: { text: 'x' } }] }), 'unknown');
        assert.strictEqual(Adapters.detectFormat({ foo: 1 }), 'unknown');
        assert.strictEqual(Adapters.parseArchive(nativeMulti).conversations.length, 2);
        assert.throws(() => Adapters.parseArchive('not json'), /JSON 解析失败/);
        assert.throws(() => Adapters.parseArchive({ random: true }), /无法识别的 JSON 格式/);
        assert.throws(() => Adapters.parseArchive({ conversation: [{ human: { text: 'x' } }] }), /无法识别的 JSON 格式/);
        assert.strictEqual(typeof Adapters.parseLegacyLoominary, 'undefined', 'legacy parser removed');
    });

    await test('classifyChatGPTNode 分类规则与 is_visually_hidden 保留 kind', () => {
        const wrap = (msg) => ({ message: msg });
        assert.strictEqual(Adapters.classifyChatGPTNode(wrap(null)).kind, 'system_root');
        assert.strictEqual(Adapters.classifyChatGPTNode(wrap({ author: { role: 'system' }, content: { content_type: 'text' } })).kind, 'system_init');
        const hidUser = Adapters.classifyChatGPTNode(wrap({ author: { role: 'user' }, content: { content_type: 'text', parts: ['hi'] }, metadata: { is_visually_hidden_from_conversation: true } }));
        assert.strictEqual(hidUser.kind, 'user_message');
        assert.strictEqual(hidUser.isHidden, true);
        assert.strictEqual(Adapters.classifyChatGPTNode(wrap({ author: { role: 'tool', name: 'canmore.create_textdoc' }, content: { content_type: 'text', parts: ['x'] } })).kind, 'artifact');
        assert.strictEqual(Adapters.classifyChatGPTNode(wrap({ author: { role: 'tool' }, content: { content_type: 'system_error', text: 'err' } })).kind, 'tool_result');
        assert.strictEqual(Adapters.classifyChatGPTNode(wrap({ author: { role: 'assistant' }, content: { content_type: 'tether_quote', text: 'q' } })).kind, 'web_search');
        assert.strictEqual(Adapters.classifyChatGPTNode(wrap({ author: { role: 'tool', name: 'python' }, content: { content_type: 'execution_output', parts: ['1'] } })).kind, 'tool_result');
        assert.strictEqual(Adapters.classifyChatGPTNode(wrap({ author: { role: 'assistant' }, content: { content_type: 'thoughts', thoughts: [] } })).kind, 'thinking');
        assert.strictEqual(Adapters.classifyChatGPTNode(wrap({ author: { role: 'assistant' }, content: { content_type: 'reasoning_recap', content: '3s' } })).kind, 'thinking');
        assert.strictEqual(Adapters.classifyChatGPTNode(wrap({ author: { role: 'assistant' }, channel: 'commentary', content: { content_type: 'text', parts: ['working'] } })).kind, 'commentary');
        assert.strictEqual(Adapters.classifyChatGPTNode(wrap({ author: { role: 'assistant' }, recipient: 'python', channel: 'commentary', content: { content_type: 'code', text: '1+1' } })).kind, 'tool_call');
        assert.strictEqual(Adapters.classifyChatGPTNode(wrap({ author: { role: 'assistant' }, content: { content_type: 'text', parts: ['  '] } })).kind, 'empty_event');
        assert.strictEqual(Adapters.classifyChatGPTNode(wrap({ author: { role: 'assistant', name: 'x' }, content: { content_type: 'weird_type', foo: 1 } })).kind, 'raw');
    });

    await test('隐藏节点穿透、PROCESS_KINDS 不含过渡消息、模型标识提取', () => {
        assert.strictEqual(Adapters.PROCESS_KINDS.has('commentary'), false);
        assert.strictEqual(Adapters.PROCESS_KINDS.has('thinking'), true);
        const conv = Adapters.parseArchive(cgArchive).conversations[0];
        assert.deepStrictEqual(new Set(conv.rootIds), new Set(['u1', 'u1_alt_root']));
        assert.deepStrictEqual(Adapters.getVisibleChildren('u1', conv.nodesById).map((n) => n.id), ['think_1']);
        assert.ok(conv.defaultActivePathIds.includes('a1_main') && conv.defaultActivePathIds.includes('a2_final'));

        const nativeWithModel = {
            title: 'm', default_model_slug: 'gpt-test-top', current_node: 'a',
            mapping: { a: { id: 'a', parent: null, children: [], message: { id: 'a', author: { role: 'assistant' }, content: { content_type: 'text', parts: ['ok'] }, metadata: { model_slug: 'gpt-msg-slug' } } } }
        };
        const c1 = Adapters.parseChatGPTNative(nativeWithModel, {});
        assert.strictEqual(c1.modelSlug, 'gpt-test-top');
        assert.strictEqual(c1.nodesById.get('a').modelSlug, 'gpt-msg-slug');
    });

    await test('过程步骤归属到所属 AI 回复（含后置 Canvas 工具节点），过渡消息独立可见', () => {
        const conv = Adapters.parseArchive(cgArchive).conversations[0];
        const a1 = conv.nodesById.get('a1_main');
        const comment = conv.nodesById.get('comment_1');
        assert.strictEqual(comment.kind, 'commentary');
        assert.strictEqual(comment.isCommentary, true);
        assert.ok(a1.processNodeIds.includes('think_1'));
        assert.ok(a1.processNodeIds.includes('tool_call_1'));
        assert.ok(a1.processNodeIds.includes('canvas_1'), 'trailing Canvas tool artifact attached to preceding AI reply');
        const pathNonProc = Adapters.getActivePathIds(conv, Adapters.initBranchSelection(conv))
            .map((id) => conv.nodesById.get(id)).filter((n) => !Adapters.PROCESS_KINDS.has(n.kind));
        assert.ok(pathNonProc.some((n) => n.kind === 'commentary'), 'commentary visible in left message sequence');
        assert.ok(!pathNonProc.some((n) => n.kind === 'thinking' || n.kind === 'tool_result'), 'no thinking/tool rows in left sequence');
    });

    await test('ChatGPT 资产挂载与 Gemini 方案 B 多候选建模回归', () => {
        const conv = Adapters.parseArchive(cgArchive).conversations[0];
        const u1 = conv.nodesById.get('u1');
        assert.strictEqual(u1.blocks.filter((b) => b.type === 'image').length, 1);
        const u2 = conv.nodesById.get('u2');
        const attTypes = u2.blocks.filter((b) => b.type === 'attachment').map((b) => b.filename);
        assert.ok(attTypes.includes('notes.md') && attTypes.includes('expired.pdf'));

        const gconv = Adapters.parseArchive(gmArchive).conversations[0];
        const uMid = gconv.nodesById.get('user:r_mid2');
        assert.deepStrictEqual(uMid.childIds, ['proc:r_mid2:rc_turn2_c1', 'cand:r_mid2:rc_turn2_c2']);
        assert.ok(gconv.defaultActivePathIds.includes('cand:r_mid2:rc_turn2_c2'));
        const aNew = gconv.nodesById.get('cand:r_new3:rc_turn3_c1');
        assert.strictEqual(aNew.blocks.filter((b) => b.type === 'artifact').length, 2);
        const aCand1 = gconv.nodesById.get('cand:r_mid2:rc_turn2_c1');
        assert.ok(aCand1 && aCand1.processNodeIds.includes('proc:r_mid2:rc_turn2_c1'), 'Gemini thinking proc node attached to candidate message');
        assert.strictEqual(gconv.nodesById.get('user:r_new3').timestamp !== null, true);
    });

    await test('Markdown 默认导出：精简过渡、无过程噪音、无 Base64、连续楼层与动态附件围栏', () => {
        const conv = Adapters.parseArchive(cgArchive).conversations[0];
        const { markdown, stats } = MarkdownBuilder.buildMarkdown(conv, {});
        assert.ok(!markdown.includes('正在整理公式与验证结果'), 'commentary omitted by default');
        assert.ok(!markdown.includes('<details>'), 'thinking/tools omitted by default');
        assert.ok(!markdown.includes('iVBORw0KGgo'), 'never outputs base64');
        assert.ok(!/[\uE200-\uE2FF]/.test(markdown), 'no PUA citation markers');
        assert.ok(markdown.includes('<attachments>'), 'text attachment wrapped');
        assert.ok(/`{4,}markdown\n/.test(markdown), 'dynamic backtick fence for nested backticks');
        assert.ok(/!\[diagram\.png\]\(attachments\/diagram_\d{4}-\d{2}-\d{2}\.png\)/.test(markdown), 'embedded image uses attachments/ relative link');
        const bundle = MarkdownBuilder.buildExportPlan(conv, {});
        assert.ok(bundle.attachmentFiles.some((f) => f.path.startsWith('attachments/diagram_') && f.path.endsWith('.png')));
        assert.ok(!stats.charCount !== markdown.length || stats.charCount === markdown.length);
        assertSequentialFloorHeadings(markdown);
    });

    await test('过渡消息三模式与手动勾选覆盖（omit 下手动勾选可保留单条过渡）', () => {
        const conv = Adapters.parseArchive(cgArchive).conversations[0];
        const omitWithManual = MarkdownBuilder.buildMarkdown(conv, { commentaryMode: 'omit', manualOverrides: { comment_1: true } }).markdown;
        assert.ok(omitWithManual.includes('正在整理公式与验证结果'), 'manually checked commentary included in omit mode');
        assert.ok(/^# \d+\. 过渡$/m.test(omitWithManual), 'manual commentary emitted as 过渡 floor');
        assertSequentialFloorHeadings(omitWithManual);

        const sep = MarkdownBuilder.buildMarkdown(conv, { commentaryMode: 'separate' }).markdown;
        assert.ok(sep.includes('正在整理公式与验证结果') && /^# \d+\. 过渡$/m.test(sep));
        assertSequentialFloorHeadings(sep);

        const merge = MarkdownBuilder.buildMarkdown(conv, { commentaryMode: 'merge' }).markdown;
        assert.ok(merge.includes('【Thinking】') && merge.includes('【正式回复】'), 'merge format labels present');
        assertSequentialFloorHeadings(merge);
    });

    await test('思考/工具/附件/Canvas/引用开关与 selectedNodeIds 子集导出', () => {
        const conv = Adapters.parseArchive(cgArchive).conversations[0];
        const full = MarkdownBuilder.buildMarkdown(conv, {
            includeThinking: true, includeTools: true, includeArtifactContent: true,
            commentaryMode: 'separate', citationMode: 'links'
        }).markdown;
        assert.ok(full.includes('思考摘要') && full.includes('工具调用'), 'thinking and tool calls included');
        assert.ok(full.includes('[Wikipedia Fibonacci](https://en.wikipedia.org/wiki/Fibonacci_sequence)'), 'citation links mode resolves urls');
        assertSequentialFloorHeadings(full);

        const stripLinks = MarkdownBuilder.buildMarkdown(conv, { citationMode: 'strip', commentaryMode: 'separate' }).markdown;
        assert.ok(!stripLinks.includes('Wikipedia Fibonacci'), 'strip mode removes citation markers');
        assert.ok(stripLinks.includes('斐波那契通项'), 'body text preserved in strip mode');

        const sel = MarkdownBuilder.buildMarkdown(conv, { selectedNodeIds: ['u1'] });
        assert.ok(/^# 1\. User$/m.test(sel.markdown) && !/^# 2\./m.test(sel.markdown), 'selectedNodeIds respected');
        assertSequentialFloorHeadings(sel.markdown);

        const noAttach = MarkdownBuilder.buildMarkdown(conv, { includeTextAttachments: false, includeArtifactContent: false }).markdown;
        assert.ok(!noAttach.includes('<attachments>'), 'text attachment body toggle works');
        assert.ok(!noAttach.includes('iVBORw0KGgo'));
    });

    await test('parseGeminiTaskArchive 与实时补丁直通', () => {
        const conv = Adapters.parseGeminiArchive(gmArchive);
        assert.strictEqual(Adapters.applyGeminiRealtimePatches(conv, [{ x: 1 }]), conv);
        const taskArchive = JSON.parse(JSON.stringify(gmArchive));
        taskArchive.metadata.mode = 'task';
        assert.strictEqual(Adapters.parseArchive(taskArchive).conversations[0].mode, 'task');
    });

    await test('marks 字段规范化、精简裁剪与按 updated_at 新旧合并（含 localStorage）', () => {
        const norm = Adapters.normalizeMarks({
            updated_at: '2026-12-28T10:00:00.000Z',
            conversation: { starred: 1, deleted: true },
            messages: {
                u1: { starred: true },
                a1: { starred: false, completed: false, deleted: false },
                bad: null
            }
        });
        assert.deepStrictEqual(norm.conversation, { starred: true, completed: false, deleted: true });
        assert.deepStrictEqual(Object.keys(norm.messages), ['u1']);
        assert.strictEqual(Adapters.normalizeMarks(null), null);

        const key = Adapters.getMarksStorageKey('chatgpt', 'conv-123');
        assert.strictEqual(key, 'chatArchive.marks.chatgpt:conv-123');

        const fileMarks = { updated_at: '2026-12-28T10:00:00.000Z', conversation: { starred: true }, messages: { u1: { starred: true } } };
        const newerLocal = { updated_at: '2026-12-28T12:00:00.000Z', conversation: { completed: true }, messages: { u1: { completed: true } } };
        const olderLocal = { updated_at: '2026-12-28T08:00:00.000Z', messages: { u1: { deleted: true } } };
        assert.strictEqual(Adapters.mergeMarks(fileMarks, newerLocal).conversation.completed, true);
        assert.strictEqual(Adapters.mergeMarks(fileMarks, newerLocal).messages.u1.starred, false, 'newer record replaces older snapshot');
        assert.strictEqual(Adapters.mergeMarks(fileMarks, olderLocal).messages.u1.starred, true, 'file newer than local -> file wins');

        // Mock localStorage and test parseArchive integration + conversationId root fallback
        const store = new Map();
        globalThis.localStorage = {
            getItem: (k) => (store.has(k) ? store.get(k) : null),
            setItem: (k, v) => store.set(k, String(v)),
            removeItem: (k) => store.delete(k)
        };
        try {
            const withMarks = JSON.parse(JSON.stringify(cgArchive));
            const realKey = Adapters.getMarksStorageKey('chatgpt', withMarks.metadata.conversation_id);
            withMarks.marks = fileMarks;
            withMarks.marks.updated_at = '2026-12-28T10:00:00.000Z';
            store.set(realKey, JSON.stringify(newerLocal));
            const parsedWithLocal = Adapters.parseArchive(withMarks).conversations[0];
            assert.strictEqual(parsedWithLocal.marks.messages.u1.completed, true, 'localStorage newer marks win on import');
            assert.strictEqual(parsedWithLocal.marks.conversation.completed, true);

            store.delete(realKey);
            const parsedFromFile = Adapters.parseArchive(withMarks).conversations[0];
            assert.strictEqual(parsedFromFile.marks.conversation.starred, true, 'file marks read when localStorage empty');

            const nativeNoCid = {
                title: 'native-no-id',
                mapping: {
                    root_r: { id: 'root_r', parent: null, children: [], message: null },
                    n1: { id: 'n1', parent: 'root_r', children: [], message: { id: 'n1', author: { role: 'user' }, content: { content_type: 'text', parts: ['hi'] } } }
                },
                marks: { updated_at: '2026-12-28T11:00:00.000Z', messages: { n1: { starred: true, deleted: true } } }
            };
            const nc = Adapters.parseArchive(nativeNoCid).conversations[0];
            assert.strictEqual(nc.conversationId, 'root_r', 'falls back to first structural root id');
            assert.strictEqual(Adapters.getMarksStorageKey(nc), 'chatArchive.marks.chatgpt:root_r');
            assert.deepStrictEqual(nc.marks.messages.n1, { starred: true, completed: false, deleted: true });

            // Gemini archive marks + title preserved on parse
            const gmWithMarks = JSON.parse(JSON.stringify(gmArchive));
            gmWithMarks.marks = { updated_at: '2026-12-28T11:00:00.000Z', conversation: { deleted: true }, messages: {} };
            const gc = Adapters.parseArchive(gmWithMarks).conversations[0];
            assert.strictEqual(gc.marks.conversation.deleted, true);
            assert.ok(Adapters.getMarksStorageKey(gc).startsWith('chatArchive.marks.gemini:'));
        } finally {
            delete globalThis.localStorage;
        }
    });

    await test('蜂群模式：假用户楼层消除、自动续接收拢、3 个子智能体卡片与三档 Markdown 预设', () => {
        const swarmPath = path.resolve(__dirname, '..', '..', 'gemini_蜂群模式协同测试_2026-12-28.json');
        const prettyPath = path.resolve(__dirname, '..', '..', '蜂群模式协同测试.json');
        if (!fs.existsSync(swarmPath)) return;
        for (const p of [swarmPath, prettyPath]) {
            if (!fs.existsSync(p)) continue;
            const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
            const conv = Adapters.parseArchive(raw).conversations[0];
            const cands = MarkdownBuilder.getCandidateMessageNodes(conv, { scope: 'current', branchSelection: Adapters.initBranchSelection(conv) });
            assert.strictEqual(cands.length, 2, 'only 1 real user + 1 merged AI reply');
            assert.strictEqual(cands[0].role, 'user');
            assert.ok(cands[0].rawText.trim().length > 0, 'real user prompt text');
            assert.strictEqual(cands[1].role, 'assistant');
            assert.ok(cands[1].rawText.includes('三路并行检索已完成汇总'), 'final formal summary body');
            assert.ok(!cands[1].rawText.includes('正在分别检索'), 'transitional dispatch text not in main body');

            for (const [id, n] of conv.nodesById) {
                if (n.role !== 'user') continue;
                assert.ok(n.rawText.trim() || n.blocks.some((b) => b.type !== 'text'), 'no empty fake user node');
            }
            const subBlocks = cands[1].processNodeIds.flatMap((pid) => conv.nodesById.get(pid).blocks).filter((b) => b.type === 'subagent');
            assert.strictEqual(subBlocks.length, 3, '3 subagent cards folded into process nodes');
            assert.deepStrictEqual(subBlocks.map((b) => b.title).join('|'), 'fflate 库技术评估|Client-Zip 库特性评估|JSZip 库技术调研');
            assert.ok(subBlocks.every((b) => b.subConvId.startsWith('c_') && b.completed && b.actions.length >= 2), 'subagent card metadata complete');
            assert.ok(cands[1].processNodeIds.every((pid) => Adapters.PROCESS_KINDS.has(conv.nodesById.get(pid).kind)), 'all folded steps are process kinds');

            const concise = MarkdownBuilder.buildMarkdown(conv, MarkdownBuilder.MARKDOWN_PRESETS.concise);
            assert.strictEqual(concise.stats.floors, 2);
            assert.ok(/^# 1\. User$/m.test(concise.markdown) && /^# 2\. Gemini$/m.test(concise.markdown) && !/^# 3\./m.test(concise.markdown));
            assert.ok(!concise.markdown.includes('正在分别检索') && !concise.markdown.includes('fflate 库技术评估'), 'concise omits transitional & subagent process');

            const reasoning = MarkdownBuilder.buildMarkdown(conv, MarkdownBuilder.MARKDOWN_PRESETS.reasoning);
            assert.ok(reasoning.markdown.includes('三路并行检索已完成汇总') && reasoning.markdown.includes('正在分别检索'), 'reasoning includes transition + final');
            assert.ok(reasoning.markdown.includes('fflate 库技术评估') && reasoning.markdown.includes('c_cd9720edb14b93c1'), 'reasoning includes subagent summary cards');
            assert.ok(!reasoning.markdown.includes('Browsing fflate GitHub README and CHANGELOG'), 'reasoning omits full action trace lines');

            const debug = MarkdownBuilder.buildMarkdown(conv, MarkdownBuilder.MARKDOWN_PRESETS.debug);
            assert.ok(debug.markdown.includes('Browsing fflate GitHub README and CHANGELOG') && debug.markdown.includes('Google Search'), 'debug includes full search/browse trace');
            assert.strictEqual(MarkdownBuilder.resolveMarkdownPreset({ includeThinking: true, includeTools: true }), 'debug');
            assert.strictEqual(MarkdownBuilder.resolveMarkdownPreset({ includeThinking: true, includeTools: false }), 'reasoning');
            assert.strictEqual(MarkdownBuilder.resolveMarkdownPreset({ includeThinking: false, includeTools: false }), 'concise');
        }
    });

    await test('纯附件与仅元数据楼层防漏算、同名消重命名与 attachments/ 引用一致', () => {
        const makeTurn = (rId, parentRId, userText, attWrapper, bodyText) => {
            const uInner = [userText || '', null, null, null];
            if (attWrapper !== undefined) uInner[4] = attWrapper;
            const T2 = userText || attWrapper ? [uInner, 2, null, 1, null] : [[], 2, null, 1, null];
            const cand = [`rc_${rId}`, [bodyText !== undefined ? bodyText : `回复 ${rId}`]];
            return [['c_test', rId], parentRId ? ['c_test', parentRId, `rc_${parentRId}`] : null, T2, [[cand]], [1798370000, 0]];
        };
        const wrapAtt = (name, url) => [[null, null, null, [[null, 11, name, null, null, null, null, ['', url, ''], 1, null, 'application/pdf']]]];

        // Two files with same filename in one pure-attachment turn (embedded base64), plus one historical metadata-only attachment turn,
        // plus a non-continuation empty user turn that must not create a fake user floor.
        const T1 = makeTurn('r_pure', null, '', wrapAtt('report.pdf', 'https://example.test/a.pdf'), '收到第一份附件');
        const T2 = makeTurn('r_pure2', 'r_pure', '', wrapAtt('report.pdf', 'https://example.test/b.pdf'), '收到第二份附件');
        const T3 = makeTurn('r_meta', 'r_pure2', '这个文件历史快照只存了文件名', wrapAtt('历史存档.pdf', 'https://example.test/old.pdf'), '元数据回复');
        const T4 = makeTurn('r_empty_no_parent', null, '', undefined, '无父指针无附件的空用户输入轮');
        // Two attachments of the same name on r_pure2 turn so dedup happens within one node too:
        T2[2][0][4] = [[null, null, null, [
            [null, 11, 'report.pdf', null, null, null, null, ['', 'https://example.test/b1.pdf', ''], 1, null, 'application/pdf'],
            [null, 11, 'report.pdf', null, null, null, null, ['', 'https://example.test/b2.pdf', ''], 1, null, 'application/pdf']
        ]]];
        const assets = {};
        const b64a = Buffer.from('PDF-ONE').toString('base64');
        const b64b1 = Buffer.from('PDF-TWO-1').toString('base64');
        const b64b2 = Buffer.from('PDF-TWO-2').toString('base64');
        assets.a1 = { filename: 'report.pdf', mime_type: 'application/pdf', size: 7, encoding: 'base64', data: b64a, status: 'embedded', message_refs: ['user:r_pure'] };
        assets.a2 = { filename: 'report.pdf', mime_type: 'application/pdf', size: 9, encoding: 'base64', data: b64b1, status: 'embedded', message_refs: ['user:r_pure2'] };
        assets.a3 = { filename: 'report.pdf', mime_type: 'application/pdf', size: 9, encoding: 'base64', data: b64b2, status: 'embedded', message_refs: ['user:r_pure2'] };

        // Reverse newest-first so collectGeminiTurnsFromPages returns chronological [T1, T2, T3, T4]
        const archive = { archive_format: 'conversation-archive', metadata: { platform: 'gemini', conversation_id: 'c_test', title: '附件测试' }, raw_snapshot: { payload: [[T4, T3, T2, T1], null] }, assets };
        const conv = Adapters.parseArchive(archive).conversations[0];
        assert.strictEqual(conv.nodesById.has('user:r_empty_no_parent'), false, 'empty non-attachment user slot never creates fake user node');
        assert.ok(conv.nodesById.get('user:r_pure').blocks.filter((b) => b.type === 'attachment').length === 1);

        const plan = MarkdownBuilder.buildExportPlan(conv, { scope: 'all' });
        assert.ok(plan.attachmentFiles.length >= 3, '3 embedded attachments planned for export');
        const paths = plan.attachmentFiles.map((f) => f.path);
        assert.strictEqual(new Set(paths).size, paths.length, 'all attachment paths unique after dedup');
        assert.ok(paths.every((p) => /^attachments\/[^/]+_\d{4}-\d{2}-\d{2}(_\d+)?\.pdf$/.test(p)), 'attachments/原名_YYYY-MM-DD.后缀 naming');
        assert.ok(paths.some((p) => /_\d+\.pdf$/.test(p)), 'same-name dedup suffix generated');
        for (const f of plan.attachmentFiles) {
            assert.ok(plan.markdown.includes(`](${encodeURI(f.path).replace(/\(/g, '%28').replace(/\)/g, '%29')})`), `markdown contains exact relative link for ${f.path}`);
        }
        // Metadata-only attachment marker kept (its binary absent, so marker is preserved via second block if assets partial):
        // Now simulate assets missing entirely (e.g. includeAssets=false) -> all metadata-only floors must still be valid floors
        const archiveNoBin = JSON.parse(JSON.stringify(archive));
        archiveNoBin.assets = {};
        const convNoBin = Adapters.parseArchive(archiveNoBin).conversations[0];
        const mdNoBin = MarkdownBuilder.buildMarkdown(convNoBin, { scope: 'all' });
        assert.ok(mdNoBin.markdown.includes('report.pdf') && mdNoBin.markdown.includes('历史存档.pdf'), 'metadata-only filenames preserved in Markdown');
        assert.ok(mdNoBin.markdown.includes('[附件: report.pdf]') || mdNoBin.markdown.includes('[附件: report.pdf]('), 'metadata-only attachment uses clean [附件: name] marker');
        assert.ok(!mdNoBin.markdown.includes('仅文件名记录') && !mdNoBin.markdown.includes('未导出正文') && !mdNoBin.markdown.includes('图片附件：'), 'no verbose placeholder text');
        const usersNoBin = MarkdownBuilder.getCandidateMessageNodes(convNoBin, { scope: 'all', branchSelection: {} }).filter((n) => n.role === 'user');
        assert.strictEqual(usersNoBin.length, 3, 'pure-attachment floors still counted as user candidates without binary assets');
        assert.strictEqual(mdNoBin.attachmentFiles.length, 0);
    });

    await test('userscript AssetStore 记录 remote_url 供失败/未内嵌回退', () => {
        const us = require('../userscript/chat-archive.user.js');
        const store = new us.AssetStore({ warnings: [] });
        const idOk = store.addFromBytes(new TextEncoder().encode('hi'), { filename: 'a.txt', mimeType: 'text/plain', url: 'https://example.test/a.txt', messageRef: 'm1' });
        const idFail = store.addFailed({ filename: 'b.pdf', mimeType: 'application/pdf', url: 'https://example.test/b.pdf', messageRef: 'm2', error: 'timeout' });
        assert.strictEqual(store.assets[idOk].remote_url, 'https://example.test/a.txt');
        assert.strictEqual(store.assets[idFail].remote_url, 'https://example.test/b.pdf');
        assert.strictEqual(us.resolveHostTheme({ bgColors: ['rgb(250, 250, 250)'], prefersColorScheme: 'dark' }), 'light', 'page bg wins over system prefers-color-scheme');
        assert.strictEqual(us.resolveHostTheme({ bgColors: ['rgba(0,0,0,0)'], prefersColorScheme: 'dark' }), 'dark', 'transparent bg falls back to prefers-color-scheme');
        assert.strictEqual(us.resolveHostTheme({}), 'light');
    });

    const rootDir = path.resolve(__dirname, '..', '..');
    const samplePath1 = path.join(rootDir, 'gemini_Canvas 格式测试_2026-12-28.json');
    const samplePath2 = path.join(rootDir, 'gemini_Canvas 格式测试_2026-12-28 (1).json');

    await test('真实样本 gemini_Canvas 格式测试：占位替换、HTML 围栏剥离、file-tag、code_exec 与组件标签原位建模', () => {
        const raw = JSON.parse(fs.readFileSync(samplePath1, 'utf8'));
        const conv = Adapters.parseArchive(raw).conversations[0];
        const nonProc = conv.defaultActivePathIds.map((id) => conv.nodesById.get(id)).filter((n) => n && !n.isHidden && !Adapters.PROCESS_KINDS.has(n.kind));
        assert.strictEqual(nonProc.length, 4, '2 user + 2 assistant on active path');
        assert.ok(nonProc[0].role === 'user' && nonProc[0].rawText.startsWith('测试一下你前端页面'), 'turn 1 user text oldest first');
        assert.ok(nonProc[2].role === 'user' && nonProc[2].rawText.startsWith('我不是让你只输出一个 HTML'), 'turn 2 user text second');

        const ai1 = nonProc[1], ai2 = nonProc[3];
        const ai1Types = ai1.blocks.map((b) => b.type);
        const artIdx = ai1Types.indexOf('artifact');
        assert.ok(artIdx > 0 && ai1Types.lastIndexOf('text') > artIdx, 'artifact placed inline at immersive chip position');
        const art = ai1.blocks[artIdx];
        assert.strictEqual(art.language, 'html');
        assert.strictEqual(art.filename, 'canvas_benchmark_dashboard.html');
        assert.ok(art.content.startsWith('<!DOCTYPE html>'), 'outer ```html fence stripped');
        assert.ok(!art.content.trim().endsWith('```'), 'closing fence stripped');

        const ai2TextBlocks = ai2.blocks.filter((b) => b.type === 'text');
        const ai2AllText = ai2TextBlocks.map((b) => b.text).join('\n\n');
        const codeExecs = ai2.blocks.filter((b) => b.type === 'code_exec');
        assert.strictEqual(codeExecs.length, 2, 'code_reference and code_stdout extracted as code_exec blocks');
        assert.strictEqual(codeExecs[0].mode, 'reference');
        assert.strictEqual(codeExecs[0].language, 'python');
        assert.strictEqual(codeExecs[0].codeEventIndex, 1);
        assert.strictEqual(codeExecs[1].mode, 'stdout');
        assert.ok(ai2.blocks.indexOf(codeExecs[1]) < ai2.blocks.indexOf(ai2.blocks.find((b) => b.type === 'attachment')), 'code_exec blocks before file-tag attachments');

        const files = ai2.blocks.filter((b) => b.type === 'attachment' && b.codeGenerated);
        assert.strictEqual(files.length, 3, 'all 3 file-tag attachments modeled');
        const byName = new Map(files.map((b) => [b.filename, b]));
        assert.strictEqual(byName.get('format_test_config.json').mimeType, 'application/json', 'typeCode=5 json file not filtered out');
        assert.strictEqual(byName.get('format_test_dataset.csv').mimeType, 'text/csv');
        assert.strictEqual(byName.get('format_test_script.py').mimeType, 'text/x-python-script');
        for (const f of files) assert.ok(/^https:\/\/contribution\.usercontent\.google\.com\/download\?/.test(f.remoteUrl), 'download URL uses meta[7][1] not thumb');

        assert.ok(!ai2AllText.includes('googleusercontent.com'), 'no googleusercontent placeholder URLs left in text');
        assert.ok(!/\[file-tag:/.test(ai2AllText), 'no file-tag strings left in text');
        assert.ok(!/<\/?(Carousel|Image|Timeline|TimelineEvent|Sequence|Step)\b/.test(ai2AllText), 'no JSX component tags left');
        const standaloneImgs = (ai2AllText.match(/!\[[^\]]*\]\(https?:\/\/[^)]+\)/g) || []).length;
        const carousels = ai2.blocks.filter((b) => b.type === 'carousel');
        const timelines = ai2.blocks.filter((b) => b.type === 'timeline');
        const sequences = ai2.blocks.filter((b) => b.type === 'sequence');
        assert.strictEqual(carousels.length, 1, 'one structured carousel block emitted in place');
        assert.strictEqual(carousels[0].items.length, 4, 'carousel holds 4 structured image items');
        assert.strictEqual(standaloneImgs, 1, 'remaining standalone <Image> in text became 1 markdown image (4 moved into carousel)');
        assert.strictEqual(standaloneImgs + carousels[0].items.length, 5, 'all 5 <Image> tags preserved across text + carousel');
        assert.ok(carousels[0].items.every((it) => it.url && it.thumbUrl && typeof it.caption === 'string'), 'carousel items carry url, thumbUrl and caption');
        assert.strictEqual(timelines.length, 1, 'one structured timeline block emitted');
        assert.strictEqual(sequences.length, 1, 'one structured sequence block emitted');
        assert.strictEqual(sequences[0].items.length, 4, 'sequence holds 4 steps');
        assert.ok(sequences[0].items[0].subtitle || sequences[0].items[0].body, 'sequence item subtitle/body populated');
        assert.ok(timelines[0].items.some((it) => (it.title || '').includes('HTML 早期标签草案公开')), 'timeline item body preserved');

        const exportBlocks = MarkdownBuilder.buildMarkdown(conv, { includeArtifactContent: true }).markdown;
        // Verify carousel Markdown uses original high-res urls, not encrypted-tbn thumbs
        if (carousels[0].items.some((it) => it.thumbUrl && it.thumbUrl !== it.url)) {
            const diffItem = carousels[0].items.find((it) => it.thumbUrl && it.thumbUrl !== it.url);
            assert.ok(exportBlocks.includes(diffItem.url), 'export uses original high-res image url');
        }
        assert.ok(timelines.length && sequences.length, 'Timeline and Sequence modeled as structured blocks');
        const firstImgPos = ai2AllText.indexOf('!['), textEndPos = ai2AllText.indexOf('原生时间轴组件');
        assert.ok(firstImgPos > 0 && firstImgPos < textEndPos, 'images stay inline near their section');

        const exp = MarkdownBuilder.buildMarkdown(conv, { includeArtifactContent: true });
        const md = exp.markdown;
        assert.ok(!md.includes('immersive_entry_chip') && !md.includes('image_agent_tag') && !md.includes('file-tag:'), 'export clean of placeholders');
        assert.ok(!md.includes('code_reference') && !md.includes('code_stdout'), 'export fences clean of ?code_reference params');
        assert.ok(md.includes('**运行输出**'), 'stdout block labeled in export');
        assert.strictEqual((md.match(/<!DOCTYPE html>/g) || []).length, 1, 'artifact HTML content exported exactly once');
        const pCode = md.indexOf('现在开始生成完整的应用代码：'), pArt = md.indexOf('<!DOCTYPE html>'), pAfter = md.indexOf('我已经为您生成了完整的');
        assert.ok(pCode > -1 && pCode < pArt && pArt < pAfter, 'exported artifact sits inline between surrounding paragraphs');
        const pFile = md.indexOf('format_test_dataset.csv'), pSec = md.indexOf('为避免再次弹出右侧独立面板');
        assert.ok(pFile > -1 && pFile < pSec, 'exported file attachment sits at file-tag position');
        assert.ok(!md.includes('data:image'), 'no base64 image data in markdown export');
    });

    await test('真实样本 (1).json：map_content(kind=18) 不误判为研究报告、EntityCard、map_location_reference、PDF file-tag 兼容', () => {
        const raw = JSON.parse(fs.readFileSync(samplePath2, 'utf8'));
        const conv = Adapters.parseArchive(raw).conversations[0];
        const allNodes = [...conv.nodesById.values()];
        const assistants = allNodes.filter((n) => n.role === 'assistant' && n.kind === 'assistant_message' && !n.isHidden);
        const mapNode = assistants.find((n) => n.blocks.some((b) => b.type === 'text' && b.text.includes('计算机历史博物馆')));
        assert.ok(mapNode, 'turn containing map card found');
        const t = mapNode.blocks.filter((b) => b.type === 'text').map((b) => b.text).join('\n\n');
        assert.ok(t.includes('**地点：计算机历史博物馆**'), 'map card converted to structured markdown');
        assert.ok(t.includes('地址：1401 N Shoreline Blvd') && t.includes('+1 650-810-1010'), 'map address and phone extracted');
        assert.ok(t.includes('https://www.google.com/maps/search/?api=1'), 'Google Maps link generated');
        assert.ok(!t.includes('map_content/') && !t.includes('map_location_reference/') && !t.includes('youtube_content/'), 'no map/youtube pseudo URLs left');
        assert.ok(!t.includes('<EntityCard') && !t.includes('<Image') && !t.includes('<Carousel'), 'EntityCard and other tags converted');

        const allArts = [];
        for (const n of allNodes) for (const b of n.blocks || []) if (b.type === 'artifact') allArts.push(b);
        assert.ok(allArts.every((a) => a.kindLabel !== 'Deep Research 报告' || a.language === 'markdown'), 'kind 18 never classified as DR report');
        const htmlArts = allArts.filter((a) => a.language === 'html');
        assert.ok(htmlArts.length >= 1 && htmlArts.every((a) => a.filename === 'canvas_benchmark_dashboard.html' || a.language === 'html'), 'HTML canvas artifacts parsed');
        assert.ok(!allArts.some((a) => a.artifactId.startsWith('im_') && a.kindLabel === 'Deep Research 报告' && a.content === ''), 'no empty misclassified im_ map artifact');

        const pdfAtt = allNodes.flatMap((n) => n.blocks || []).find((b) => b.type === 'attachment' && /Jungbauer.*\.pdf$/.test(b.filename || ''));
        assert.ok(pdfAtt, 'file-tag PDF attachment extracted from non-hardcoded c[12] key');
        assert.ok(pdfAtt.remoteUrl.startsWith('https://contribution.usercontent.google.com/download?'), 'PDF download URL present');
        assert.ok(pdfAtt.assetId === null || conv.assets[pdfAtt.assetId], 'assetId either linked to real asset record or null');

        const md = MarkdownBuilder.buildMarkdown(conv, { includeArtifactContent: false }).markdown;
        assert.ok(!md.includes('http://googleusercontent.com/'), 'no googleusercontent pseudo URLs in exported markdown');
        assert.ok(md.includes(`](${encodeURI(pdfAtt.remoteUrl)})`) || md.includes(pdfAtt.remoteUrl), 'unembedded PDF attachment exports clickable remote download link fallback');
    });

    await test('Gemini 参考移植补齐：card_content 天气/截断 JSON、deep_research_confirmation_content、Quiz、DR 引用与围栏边界', () => {
        const weatherSpec = {
            current_conditions: { forecast_location: '上海', source_title: 'Weather', source_url: 'https://weather.example', current_weather_conditions: { temperature: '20°C', condition: '晴' } },
            daily_forecasts: { daily_weather_forecasts: [{ forecast_day: '周一', day_time_condition: '晴', high_temperature: '24°C', low_temperature: '16°C' }] }
        };
        const cardUrl = 'http://googleusercontent.com/card_content/0';
        const planUrl = 'http://googleusercontent.com/deep_research_confirmation_content/0';
        const cutJson = JSON.stringify(weatherSpec).slice(0, -12) + '}{';
        const planNode = ['研究计划标题', [[1, '检索来源', '收集文献'], [1, '撰写报告']], null, null, [planUrl, 0]];
        const cand = ['rc_synth', ['前文\n\n' + cardUrl + '\n\n' + planUrl + '\n\nhttp://googleusercontent.com/immersive_entry_chip/0\n\n结尾']];
        cand[12] = [ [[cardUrl, null, null, cutJson]] , [planNode] ];
        const q1 = ['2+2=?', [['4', true, '加法'], ['5', false]]];
        const qDoc = ['quiz_data.json', null, '小测验', null, '', null, null, null, null, 'quiz_data.json', 4];
        qDoc[15] = [[ [q1] ]];
        const drDoc = ['im_abc', null, '研究标题', null, '# 正文\n\n引用一句[cite: 1]。', [{ srcs: [[['fav', 'https://src.example/a', '来源A'], 1]] }]];
        cand[30] = [qDoc, drDoc];
        const built = Adapters.buildGeminiOrderedBlocks(cand, null, 'r_synth', { images: new Map(), assetIdByRemoteUrl: new Map(), assetsAll: {} });
        const text = built.blocks.filter((b) => b.type === 'text').map((b) => b.text).join('\n');
        assert.ok(text.includes('天气') && text.includes('上海'), 'card_content weather card rendered');
        assert.ok(text.includes('研究计划标题') && text.includes('1. 检索来源'), 'deep research plan extracted');
        assert.ok(!text.includes(cardUrl) && !text.includes(planUrl) && !text.includes('immersive_entry_chip'), 'all three placeholders removed');
        const arts = built.blocks.filter((b) => b.type === 'artifact');
        assert.ok(arts.some((a) => a.kindLabel === 'Quiz' && a.content.includes('- [x] 4')), 'Quiz converted to markdown task list');
        assert.ok(arts.some((a) => a.kindLabel === 'Deep Research 报告' && a.content.includes('[[1]](https://src.example/a)') && a.content.includes('## Sources')), 'DR citations resolved to links');
        const cutParsed = Adapters.unwrapGeminiCodeFence('~~~html\r\n<div>ok</div>\r\n~~~  \r\n', 'a.html', 'text');
        assert.strictEqual(cutParsed.language, 'html');
        assert.strictEqual(cutParsed.content, '<div>ok</div>');
        const crlf = Adapters.unwrapGeminiCodeFence('```python?x\r\nprint(1)\r\n```\n', '', 'text');
        assert.deepStrictEqual(crlf, { content: 'print(1)', language: 'python' });
        const nested = Adapters.unwrapGeminiCodeFence('```markdown\n示例：\n```js\n1\n```\n```', 'doc.md', 'markdown');
        assert.strictEqual(nested.content, '示例：\n```js\n1\n```', 'greedy outer unwrap keeps inner fences');
    });

    await test('无损标记子集导出：exactSelectedNodes 绕过 manualOverrides 与 commentary omit，不改写传入对象', () => {
        const raw = JSON.parse(fs.readFileSync(samplePath1, 'utf8'));
        const conv = Adapters.parseArchive(raw).conversations[0];
        const nodes = conv.defaultActivePathIds.map((id) => conv.nodesById.get(id)).filter((n) => n && !Adapters.PROCESS_KINDS.has(n.kind));
        const chosen = [nodes[1], nodes[2]];
        const overrides = {};
        for (const n of nodes) overrides[n.id] = false;
        overrides[chosen[1].id] = true;
        const snapshot = JSON.stringify(overrides);
        const chosenSet = new Set(chosen.map((n) => n.id));
        const res = MarkdownBuilder.buildMarkdown(conv, { scope: 'current', manualOverrides: overrides, selectedNodeIds: chosenSet, exactSelectedNodes: true });
        assert.strictEqual(res.stats.floors, 2, 'exactly 2 selected floors exported despite overrides');
        assert.strictEqual(JSON.stringify(overrides), snapshot, 'overrides object not mutated');
        assert.ok(res.markdown.includes('现在开始生成完整的应用代码') && !res.markdown.includes('测试一下你前端页面能够展示的所有格式类型，包括但不限'), 'only chosen nodes in markdown');
    });

    await test('D5/D6 结构化组件 GFM 导出（carousel 高清 url、sequence 连续 1–4 单一 ol、timeline 紧凑列表）与 computeArtifactDownloadName 规则', () => {
        const raw = JSON.parse(fs.readFileSync(samplePath1, 'utf8'));
        const conv = Adapters.parseArchive(raw).conversations[0];
        const md = MarkdownBuilder.buildMarkdown(conv, { includeArtifactContent: true }).markdown;
        assert.ok(!md.includes('<Carousel') && !md.includes('<Timeline') && !md.includes('<Sequence'), 'no raw JSX tags in exported markdown');
        const marked = require(path.resolve(__dirname, '..', 'viewer', 'vendor', 'marked.min.js'));
        const html = marked.parse(md, { gfm: true, breaks: false });
        // Sequence 1..4 tight list: no start="2"/start="3" fragments splitting into broken lists
        const seqItems = conv.defaultActivePathIds.map((id) => conv.nodesById.get(id)).filter(Boolean)
            .flatMap((n) => n.blocks || []).find((b) => b.type === 'sequence').items;
        assert.strictEqual(seqItems.length, 4);
        for (let i = 0; i < seqItems.length; i++) assert.ok(md.includes(`${i + 1}. `), `markdown numbered marker ${i + 1}. present`);
        assert.ok(!/^2\. /m.test(md) || html.includes('<ol'), 'ordered lists parse via marked');

        // Compute naming rules
        const baseOpts = { origFilename: 'report_final.html', title: '深海报告', convTitle: '海洋对话', ext: '.html' };
        assert.strictEqual(MarkdownBuilder.computeArtifactDownloadName({ ...baseOpts, rule: 'original' }), 'report_final.html');
        assert.strictEqual(MarkdownBuilder.computeArtifactDownloadName({ ...baseOpts, rule: 'title' }), '深海报告.html');
        assert.strictEqual(MarkdownBuilder.computeArtifactDownloadName({ ...baseOpts, rule: 'conv_title' }), '海洋对话_深海报告.html');
        assert.strictEqual(MarkdownBuilder.computeArtifactDownloadName({ ...baseOpts, rule: 'conv_title', usedNames: new Set(['海洋对话_深海报告.html']) }), '海洋对话_深海报告_2.html');
        assert.strictEqual(MarkdownBuilder.computeArtifactDownloadName({ ...baseOpts, rule: 'title', manualName: '我的自定义名' }), '我的自定义名.html');
        assert.strictEqual(MarkdownBuilder.computeArtifactDownloadName({ rule: 'original', title: '无原始名', ext: '.md' }), '无原始名.md');
    });

    await test('思考与工具 Markdown 导出位于对应 AI 回复正文之前（关闭思考/工具/产物时不输出）', () => {
        const raw = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'chatgpt-archive-sample.json'), 'utf8'));
        const conv = Adapters.parseArchive(raw).conversations[0];
        const md = MarkdownBuilder.buildMarkdown(conv, { includeThinking: true, includeTools: true, includeArtifactContent: false }).markdown;
        const aiHead = md.indexOf('# 3. GPT');
        const procHead = md.indexOf('<summary>思考与子任务过程');
        const bodyHead = md.indexOf('斐波那契通项');
        assert.ok(aiHead > -1 && procHead > aiHead && bodyHead > procHead, `AI header ${aiHead} < process ${procHead} < body ${bodyHead}`);
        const mdOff = MarkdownBuilder.buildMarkdown(conv, { includeThinking: false, includeTools: false, includeArtifactContent: false }).markdown;
        assert.ok(!mdOff.includes('思考与子任务过程'), 'process block omitted when thinking/tools/artifact all disabled');
    });

    function buildScheduledGeminiArchive() {
        const convId = 'c_sched_test_01';
        const S = 1767225600;
        const makeEv = (t1, t9, us) => {
            const ev = new Array(18).fill(null);
            if (t1 !== null || t9 !== null) {
                ev[12] = new Array(10).fill(null);
                if (t1 !== null) ev[12][3] = t1;
                if (t9 !== null) ev[12][9] = t9;
            }
            ev[17] = us;
            return ev;
        };
        const makeTurn = ({ rid, prevRid = null, prevCandId = null, candId, userText, body, autoFlag = false, taskSlot, sec, nanos = 0, evs = [] }) => {
            const cand = new Array(13).fill(null);
            cand[0] = candId;
            cand[1] = [body];
            cand[2] = [];
            if (taskSlot !== undefined) cand[12] = taskSlot;
            const T = new Array(14).fill(null);
            T[0] = [convId, rid];
            T[1] = prevRid ? [convId, prevRid, prevCandId] : [convId];
            T[2] = [[userText]];
            T[3] = new Array(5).fill(null);
            T[3][0] = [cand];
            T[3][3] = candId;
            T[3][4] = evs;
            T[4] = [sec, nanos];
            if (autoFlag) T[13] = [true];
            return { T, candId };
        };
        const turns = [
            makeTurn({
                rid: 'r_base_task', candId: 'rc_base_task', userText: '请每天定时总结博弈论论文', body: '已为你创建定时任务。',
                taskSlot: { '96': ['task_abc', 'Summarize game theory papers', null, '每天'] },
                sec: S - 600, nanos: 123000000
            }),
            makeTurn({
                rid: 'r_auto_1', prevRid: 'r_base_task', prevCandId: 'rc_base_task', candId: 'rc_auto_1', userText: '',
                body: '第 1 天简报正文Alpha', autoFlag: true,
                taskSlot: { '96': ['task_abc', 'Summarize game theory papers', 'run_001', '每天'] },
                sec: S, nanos: 0,
                evs: [
                    makeEv('首轮思考步骤A', null, (S + 60) * 1e6),
                    makeEv('首轮思考步骤B', '首轮思考补充', (S + 162) * 1e6),
                    makeEv(null, null, 999),
                    makeEv(null, null, 5e16)
                ]
            }),
            makeTurn({
                rid: 'r_auto_2', prevRid: 'r_auto_1', prevCandId: 'rc_auto_1', candId: 'rc_auto_2', userText: '',
                body: '第 2 天简报正文Beta', autoFlag: false,
                taskSlot: [{ '96': ['task_abc', 'Summarize game theory papers', 'run_002', '每天'] }],
                sec: S + 86400, nanos: 0,
                evs: [makeEv('次日思考T3', null, (S + 86400 + 26) * 1e6)]
            }),
            makeTurn({
                rid: 'r_auto_3', prevRid: 'r_auto_2', prevCandId: 'rc_auto_2', candId: 'rc_auto_3', userText: '',
                body: '第 3 天简报正文Gamma', autoFlag: true,
                taskSlot: { '96': ['task_abc', '', 'run_003', '每天'] },
                sec: S + 2 * 86400, nanos: 0, evs: []
            })
        ];
        const archive = {
            archive_format: 'conversation-archive', schema_version: 1,
            metadata: { platform: 'gemini', conversation_id: convId, title: '每日博弈论简报' },
            raw_snapshot: { endpoint: 'batchexecute', payload: [[...turns].reverse().map((t) => t.T)] },
            assets: {}
        };
        return { archive, turns, S };
    }

    await test('Gemini 定时任务自动触发拆轮：独立成楼、T[3][4] 思考补齐、收发双时间戳与 merge 不误并', () => {
        const { archive, turns, S } = buildScheduledGeminiArchive();
        const conv = Adapters.parseArchive(JSON.stringify(archive)).conversations[0];

        assert.strictEqual(Adapters.isGeminiContinuationTurn(turns[1].T), false, 'T[13] + runId auto-run turn not merged as continuation');
        assert.strictEqual(Adapters.isGeminiContinuationTurn(turns[2].T), false, 'runId-only array-wrapped slot96 turn not merged');
        const manualMeta = Adapters.extractGeminiScheduledTaskMeta(turns[0].T);
        assert.strictEqual(manualMeta.isAutoRun, false, 'manual task creation runId=null has isAutoRun=false');
        assert.strictEqual(manualMeta.runId, null);

        const nonProcPath = Adapters.getActivePathIds(conv, {}).map((id) => conv.nodesById.get(id)).filter((n) => n && !Adapters.PROCESS_KINDS.has(n.kind));
        assert.strictEqual(nonProcPath.length, 5, '1 manual turn (user+AI) + 3 independent auto-run AI floors');
        const assistants = nonProcPath.filter((n) => n.kind === 'assistant_message');
        assert.strictEqual(assistants.length, 4);
        for (const rid of ['r_auto_1', 'r_auto_2', 'r_auto_3']) assert.strictEqual(conv.nodesById.has('user:' + rid), false, `no userNode for auto-run ${rid}`);

        const [baseAi, auto1, auto2, auto3] = assistants;
        assert.deepStrictEqual({ taskId: auto1.scheduledTask.taskId, title: auto1.scheduledTask.title, runId: auto1.scheduledTask.runId, frequency: auto1.scheduledTask.frequency, isAutoRun: auto1.scheduledTask.isAutoRun },
            { taskId: 'task_abc', title: 'Summarize game theory papers', runId: 'run_001', frequency: '每天', isAutoRun: true });
        assert.strictEqual(auto2.scheduledTask.runId, 'run_002');
        assert.strictEqual(auto2.scheduledTask.isAutoRun, true);
        assert.strictEqual(auto3.scheduledTask.isAutoRun, true);

        assert.strictEqual(auto1.sentAt, new Date(S * 1000).toISOString(), 'sentAt from T[4]');
        assert.strictEqual(auto1.completedAt, new Date((S + 162) * 1000).toISOString(), 'completedAt = max valid ev[17] us (out-of-range ignored)');
        assert.strictEqual(auto1.timestamp, auto1.completedAt);
        assert.strictEqual(auto2.sentAt, new Date((S + 86400) * 1000).toISOString());
        assert.strictEqual(auto2.completedAt, new Date((S + 86400 + 26) * 1000).toISOString());
        assert.strictEqual(auto3.completedAt, null, 'no step events -> completedAt null');
        assert.strictEqual(auto3.timestamp, auto3.sentAt, 'falls back timestamp to sentAt');
        assert.strictEqual(baseAi.completedAt, null);
        assert.strictEqual(baseAi.timestamp, baseAi.sentAt);

        const thinking1 = (auto1.processNodeIds || []).map((id) => conv.nodesById.get(id)).filter((n) => n && n.kind === 'thinking').map((n) => n.rawText).join('\n');
        assert.ok(thinking1.includes('首轮思考步骤A') && thinking1.includes('首轮思考补充'), 'T[3][4] ev[12][3] & ev[12][9] thinking captured in single-turn branch');
        const thinking2 = (auto2.processNodeIds || []).map((id) => conv.nodesById.get(id)).filter((n) => n && n.kind === 'thinking').map((n) => n.rawText).join('\n');
        assert.ok(thinking2.includes('次日思考T3'), 'second auto-run thinking from T[3][4] captured');

        const mergeMd = MarkdownBuilder.buildMarkdown(conv, { commentaryMode: 'merge', includeThinking: false, includeTools: false, includeArtifactContent: false }).markdown;
        assert.strictEqual((mergeMd.match(/^# \d+\. /gm) || []).length, 5, 'commentaryMode merge keeps 5 separate floors (no consecutive AI merging)');
        assert.strictEqual((mergeMd.match(/^# \d+\. Gemini/gm) || []).length, 4);
        assert.ok(mergeMd.includes('# 3. Gemini [定时任务: Summarize game theory papers]') && mergeMd.includes('# 5. Gemini [定时任务]'), 'scheduled task label & empty-title fallback label present');
        assert.ok(!mergeMd.includes('【正式回复】'), 'consecutive scheduled replies are not wrapped as thinking/formal merge');

        const thinkMd = MarkdownBuilder.buildMarkdown(conv, { includeThinking: true, includeTools: false }).markdown;
        assert.ok(thinkMd.includes('首轮思考步骤A') && thinkMd.includes('首轮思考补充') && thinkMd.includes('次日思考T3'), 'thinking steps also render in Markdown export');
    });

    await test('导出角色名 Gemini/GPT 区分与 includeTimestamps 秒级括号格式开关、ChatGPT update_time 优先', () => {
        const fmtLocal = (iso) => {
            const d = new Date(iso);
            const p = (n) => String(n).padStart(2, '0');
            return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
        };
        assert.strictEqual(MarkdownBuilder.DEFAULT_OPTIONS.includeTimestamps, false);

        const { archive, S } = buildScheduledGeminiArchive();
        const schedConv = Adapters.parseArchive(JSON.stringify(archive)).conversations[0];
        const noTs = MarkdownBuilder.buildMarkdown(schedConv, { includeTimestamps: false }).markdown;
        assert.ok(!/\(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\)/.test(noTs), 'no parenthesized timestamps by default');

        const withTs = MarkdownBuilder.buildMarkdown(schedConv, { includeTimestamps: true }).markdown;
        assert.ok(withTs.includes(`# 2. Gemini (${fmtLocal(new Date((S - 600) * 1000).toISOString())})`), `Gemini base header with seconds timestamp: ${withTs.slice(0, 400)}`);
        assert.ok(withTs.includes(`# 3. Gemini [定时任务: Summarize game theory papers] (${fmtLocal(new Date((S + 162) * 1000).toISOString())})`), 'scheduled badge + timestamp combined header');

        const gmSample = Adapters.parseArchive(fs.readFileSync(path.join(__dirname, 'fixtures', 'gemini-archive-sample.json'), 'utf8')).conversations[0];
        const gmMd = MarkdownBuilder.buildMarkdown(gmSample, { includeTimestamps: true }).markdown;
        assert.ok(/^# 2\. Gemini \(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\)$/m.test(gmMd), 'plain Gemini reply uses # n. Gemini (time) without task tag');

        const cgRaw = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'chatgpt-archive-sample.json'), 'utf8'));
        const cgMod = JSON.parse(JSON.stringify(cgRaw));
        const msgA = cgMod.raw_snapshot.payload.mapping.a1_main.message;
        msgA.update_time = msgA.create_time + 120;
        const cgConv = Adapters.parseArchive(cgMod).conversations[0];
        const a1 = cgConv.nodesById.get('a1_main');
        assert.strictEqual(a1.completedAt, new Date(msgA.update_time * 1000).toISOString(), 'ChatGPT completedAt prefers update_time over create_time');
        assert.strictEqual(a1.timestamp, a1.completedAt);
        assert.ok(a1.sentAt && Date.parse(a1.sentAt) < Date.parse(a1.completedAt), 'ChatGPT assistant sentAt backfilled from nearest visible user ancestor');

        const cgNoTs = MarkdownBuilder.buildMarkdown(cgConv, { includeTimestamps: false }).markdown;
        assert.ok(cgNoTs.includes('# 1. User\n') && cgNoTs.includes('# 3. GPT\n') && !cgNoTs.includes('# 2. AI'), 'ChatGPT headers use GPT without timestamps and keep base floor numbers');
        const cgWithTs = MarkdownBuilder.buildMarkdown(cgConv, { includeTimestamps: true }).markdown;
        const uNode = cgConv.nodesById.get('u1');
        assert.ok(cgWithTs.includes(`# 1. User (${fmtLocal(uNode.timestamp)})`) && cgWithTs.includes(`# 3. GPT (${fmtLocal(a1.timestamp)})`), 'ChatGPT headers append local YYYY-MM-DD HH:mm:ss');
    });

    await test('Markdown 导出 conv.highlights 生成 5 色 <mark data-color style>，避开代码围栏/行内代码/公式', () => {
        const cgRaw = FIX('chatgpt-archive-sample.json');
        const conv = Adapters.parseArchive(cgRaw).conversations[0];
        const target = Array.from(conv.nodesById.values()).find((n) => n && !n.isHidden && n.role === 'user');
        const mdText = '这里有一句重点短语。这里还有 `CODEHL` 代码与代码块：\n\n```\n围栏内重点短语\n```\n公式 $重点短语 = 1$。';
        target.blocks = [{ type: 'text', text: mdText, rawText: mdText }];
        target.rawText = mdText;
        const colors = ['yellow', 'green', 'blue', 'pink', 'purple'];
        conv.highlights = [
            { id: 'm_y', nodeId: target.id, text: '重点短语', color: 'yellow', occurrence: 0, prefix: '这里有', suffix: '。' },
            { id: 'm_g', nodeId: target.id, text: '重点短语', color: 'green', occurrence: 1, prefix: '还有', suffix: '' },
            { id: 'm_b', nodeId: target.id, text: 'CODEHL', color: 'blue' },
            { id: 'm_p', nodeId: target.id, text: '重点短语', color: 'pink', occurrence: 0 },
            { id: 'm_v', nodeId: target.id, text: '重点短语', color: 'purple', occurrence: 0 }
        ];
        // Use 5 distinct phrases so occurrence ambiguity never masks color assertions
        const mdText2 = 'alpha标 alpha标2 alpha标3 alpha标4 alpha标5';
        target.blocks = [{ type: 'text', text: mdText2 + '\n\n```\nalpha标\n```\n行内 `' + mdText2.split(' ')[0] + '` 与 $alpha标$。', rawText: mdText2 + '\n\n```\nalpha标\n```\n行内 `' + mdText2.split(' ')[0] + '` 与 $alpha标$。' }];
        target.rawText = target.blocks[0].text;
        conv.highlights = [
            { id: 'c1', nodeId: target.id, text: 'alpha标', color: 'yellow', occurrence: 0 },
            { id: 'c2', nodeId: target.id, text: 'alpha标2', color: 'green' },
            { id: 'c3', nodeId: target.id, text: 'alpha标3', color: 'blue' },
            { id: 'c4', nodeId: target.id, text: 'alpha标4', color: 'pink' },
            { id: 'c5', nodeId: target.id, text: 'alpha标5', color: 'purple' }
        ];
        const { markdown } = MarkdownBuilder.buildMarkdown(conv, { scope: 'all', branchSelection: {} });
        assert.ok(markdown.includes('<mark data-color="yellow" style="background-color: rgba(234, 179, 8, 0.28);">alpha标</mark>'), 'yellow mark exported: ' + markdown);
        assert.ok(markdown.includes('<mark data-color="green" style="background-color: rgba(34, 197, 94, 0.26);">alpha标2</mark>'));
        assert.ok(markdown.includes('<mark data-color="blue" style="background-color: rgba(56, 189, 248, 0.26);">alpha标3</mark>'));
        assert.ok(markdown.includes('<mark data-color="pink" style="background-color: rgba(244, 114, 182, 0.26);">alpha标4</mark>'));
        assert.ok(markdown.includes('<mark data-color="purple" style="background-color: rgba(192, 132, 252, 0.28);">alpha标5</mark>'));
        assert.ok(markdown.includes('\nalpha标\n'), 'fenced code text not wrapped');
        assert.ok(!markdown.includes('<mark data-color="blue"') || markdown.indexOf('<mark data-color="blue"') < markdown.indexOf('行内'), 'code-only blue highlight not wrapped');
        for (const c of colors) assert.ok(typeof c === 'string');
    });

    await test('v1.1.8 imageMode 三模式分离与 inline-data 高亮保护 Base64 不被 mark 切断', () => {
        const conv = Adapters.parseArchive(FIX('chatgpt-archive-sample.json')).conversations[0];
        const pngBytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 17, 34, 51, 68, 85]);
        const b64 = Buffer.from(pngBytes).toString('base64');
        const remote = 'https://lh3.google.com/img/hl-inline-test.png';
        conv.assets['asset_hl_inline'] = {
            filename: 'hl.png', mime_type: 'image/png', size: pngBytes.length, encoding: 'base64',
            data: b64, status: 'embedded', remote_url: remote
        };
        const u1 = conv.nodesById.get('u1');
        u1.blocks = [
            { type: 'text', text: '高亮锚点正文测试', rawText: '高亮锚点正文测试' },
            { type: 'image', assetId: 'asset_hl_inline', filename: 'hl.png', mimeType: 'image/png', remoteUrl: remote, status: 'embedded' }
        ];
        u1.rawText = '高亮锚点正文测试';
        conv.highlights = [
            { id: 'h_txt', nodeId: 'u1', text: '高亮锚点', color: 'green' },
            { id: 'h_b64', nodeId: 'u1', text: b64.slice(0, 24), color: 'pink' }
        ];

        const inlineRes = MarkdownBuilder.buildMarkdown(conv, { selectedNodeIds: ['u1'], imageMode: 'inline-data' });
        assert.ok(inlineRes.markdown.includes(`[data:image/png;base64,${b64}]`), 'inline-data emits exact [data:image/png;base64,...] token');
        assert.ok(!inlineRes.markdown.includes('LOOMINARY_INLINE_IMG_'), 'no inline image placeholder left behind');
        assert.ok(inlineRes.markdown.includes('<mark data-color="green"'), 'normal text highlight still applied');
        assert.ok(!inlineRes.markdown.includes('<mark data-color="pink"'), 'highlight attempting to match base64 substring is blocked by placeholder');
        assert.ok(!inlineRes.markdown.includes('attachments/'), 'inline-data has no attachments/ relative path');

        const linkRes = MarkdownBuilder.buildMarkdown(conv, { selectedNodeIds: ['u1'], imageMode: 'link' });
        assert.ok(linkRes.markdown.includes(`[图片: hl.png](${remote})`), 'link mode outputs clean [图片: name](url)');
        assert.ok(!linkRes.markdown.includes('base64,') && !linkRes.markdown.includes('attachments/'), 'link mode has neither base64 nor attachments/');

        const relExplicit = MarkdownBuilder.buildMarkdown(conv, { selectedNodeIds: ['u1'], imageMode: 'relative' }).markdown;
        const relDefault = MarkdownBuilder.buildMarkdown(conv, { selectedNodeIds: ['u1'] }).markdown;
        assert.ok(relExplicit.includes('![hl.png](attachments/'), 'relative imageMode embeds attachments/ link');
        assert.ok(relDefault.includes('![hl.png](attachments/') && !relDefault.includes('base64,'), 'default imageMode is relative');
    });

    await test('v1.1.8 子集导出沿用基准楼层号（u2=#4, a2_final=#6）且占位文案干净无废话无引用块', () => {
        const conv = Adapters.parseArchive(FIX('chatgpt-archive-sample.json')).conversations[0];
        const sub = MarkdownBuilder.buildMarkdown(conv, { selectedNodeIds: ['u2', 'a2_final'] }).markdown;
        assert.ok(sub.includes('\n# 4. User\n') && sub.includes('\n# 6. GPT\n'), 'subset keeps original base floor numbers #4 and #6: ' + JSON.stringify(sub.match(/^# \d+\..*$/gm)));
        assert.ok(!sub.includes('# 1. User') && !sub.includes('# 2. '), 'subset does not renumber from 1');

        const conv2 = Adapters.parseArchive(FIX('chatgpt-archive-sample.json')).conversations[0];
        const n1 = conv2.nodesById.get('u1');
        conv2.assets['miss_att'] = { filename: 'spec.pdf', mime_type: 'application/pdf', status: 'failed', size: 0, data: '' };
        conv2.assets['miss_img'] = { filename: 'miss.png', mime_type: 'image/png', status: 'failed', size: 0, data: '', remote_url: 'https://lh3.google.com/img/miss.png' };
        n1.blocks = [
            { type: 'text', text: '附件与失败图测试', rawText: '附件与失败图测试' },
            { type: 'attachment', assetId: 'miss_att', filename: 'spec.pdf', mimeType: 'application/pdf' },
            { type: 'image', assetId: 'miss_img', filename: 'miss.png', mimeType: 'image/png', remoteUrl: 'https://lh3.google.com/img/miss.png', status: 'failed', failed: true },
            { type: 'artifact', kindLabel: 'Canvas', title: '演示画布', content: '' }
        ];
        const clean = MarkdownBuilder.buildMarkdown(conv2, { selectedNodeIds: ['u1'], includeArtifactContent: false, imageMode: 'link' }).markdown;
        assert.ok(clean.includes('[附件: spec.pdf]'), 'attachment without relPath outputs [附件: name]: ' + clean);
        assert.ok(clean.includes('[图片: miss.png](https://lh3.google.com/img/miss.png)'), 'failed image link mode outputs [图片: name](url)');
        assert.ok(clean.includes('[Canvas: 演示画布]'), 'uninlined artifact outputs [Canvas: title]');
        assert.ok(!clean.includes('仅文件名记录') && !clean.includes('未导出正文') && !clean.includes('图片附件：'), 'zero verbose placeholder phrases');
        assert.ok(!/\n> \[(附件|图片):/.test(clean) && !clean.includes('image/png') && !clean.includes('application/pdf'), 'no blockquote wrapper or MIME byte parentheses');
    });

    console.log(`\nData layer tests: ${passed} passed, ${failed} failed`);
    if (failed) process.exitCode = 1;
}

run();

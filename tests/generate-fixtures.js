'use strict';

const fs = require('fs');
const path = require('path');

const OUT_DIR = path.join(__dirname, 'fixtures');
fs.mkdirSync(OUT_DIR, { recursive: true });

// 1x1 transparent PNG bytes
const TINY_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const TINY_JPG_B64 = '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////2wBDAf//////////////////////////////////////////////////////////////////////////////////////wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAb/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIQAxAAAAGf/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABBQJ//8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAwEBPwF//8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAgEBPwF//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQAGPwJ//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPyF//9oADAMBAAIAAwAAABAf/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAwEBPxB//8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAgEBPxB//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxB//9k=';
const PUA_START = '\uE200';
const PUA_SEP = '\uE202';
const PUA_END = '\uE201';

function cgNode(id, parent, message, extra = {}) {
    return { id, message: message || null, parent: parent || null, children: [], ...extra };
}

function buildChatGPTArchive() {
    const nodes = {};
    const add = (id, parent, msg, extra) => {
        const n = cgNode(id, parent, msg, extra);
        nodes[id] = n;
        if (parent && nodes[parent]) nodes[parent].children.push(id);
        return n;
    };

    const sysRoot = add('sys_root', null, null);
    const sysInit = add('sys_init', 'sys_root', {
        id: 'm_sys', author: { role: 'system', name: null }, create_time: 1735000000,
        content: { content_type: 'text', parts: ['system prompt secret'] }
    });

    const u1 = add('u1', 'sys_init', {
        id: 'm_u1', author: { role: 'user', name: null }, create_time: 1735000010,
        content: { content_type: 'multimodal_text', parts: ['请帮我分析斐波那契数列：$F_n = F_{n-1} + F_{n-2}$，并输出表格。\n\nXSS测试：<img src=x onerror="window.__xssTriggered=1">', {
            content_type: 'image_asset_pointer', asset_pointer: 'sediment://file_aaa111', width: 1, height: 1
        }] },
        metadata: { attachments: [{ id: 'file_aaa111', name: 'diagram.png', mime_type: 'image/png', size: 68 }] }
    });

    // Root-level alternative branch (first-turn edit)
    add('u1_alt_root', 'sys_init', {
        id: 'm_u1_alt', author: { role: 'user', name: null }, create_time: 1735000005,
        content: { content_type: 'text', parts: ['这是首轮提问修改后的另一条顶层分支（仅一句话测试）。'] }
    });

    // Hidden visually node between u1 and thinking node to test pass-through
    const hiddenTool = add('hidden_bridge', 'u1', {
        id: 'm_hid', author: { role: 'assistant', name: null }, create_time: 1735000011,
        content: { content_type: 'text', parts: ['hidden internal'] },
        metadata: { is_visually_hidden_from_conversation: true }
    });

    const think1 = add('think_1', 'hidden_bridge', {
        id: 'm_th1', author: { role: 'assistant', name: null }, create_time: 1735000012,
        content: { content_type: 'thoughts', thoughts: [
            { summary: '拆解问题', content: '用户要斐波那契公式与 Python 代码，需要注意 LaTeX 下划线不被 Markdown 吞掉。' },
            { summary: '准备代码', content: '写一个迭代版本避免递归指数复杂度，并给出复杂度证明。' }
        ] }
    });
    const recap = add('recap_1', 'think_1', {
        id: 'm_rc1', author: { role: 'assistant', name: null }, create_time: 1735000013,
        content: { content_type: 'reasoning_recap', content: '推理耗时 4 秒 · 已验证数学推导' }
    });
    const tcall = add('tool_call_1', 'recap_1', {
        id: 'm_tc1', author: { role: 'assistant', name: null }, recipient: 'python', channel: 'commentary', create_time: 1735000014,
        content: { content_type: 'code', text: 'print([1, 1, 2, 3, 5])' }
    });
    const tresult = add('tool_result_1', 'tool_call_1', {
        id: 'm_tr1', author: { role: 'tool', name: 'python' }, create_time: 1735000015,
        content: { content_type: 'execution_output', parts: ['[1, 1, 2, 3, 5]'] }
    });
    const search = add('search_1', 'tool_result_1', {
        id: 'm_ws1', author: { role: 'assistant', name: null }, create_time: 1735000016,
        content: { content_type: 'tether_browsing_display', parts: ['Binet formula reference'] },
        metadata: { search_query: { query: 'Fibonacci Binet formula' }, content_references: [
            { items: [{ title: 'Fibonacci Wiki', url: 'https://en.wikipedia.org/wiki/Fibonacci_sequence?utm_source=chatgpt.com', attribution: 'Wikipedia' }] }
        ] }
    });
    const comment = add('comment_1', 'search_1', {
        id: 'm_cm1', author: { role: 'assistant', name: null }, channel: 'commentary', recipient: 'all', create_time: 1735000017,
        content: { content_type: 'text', parts: ['正在整理公式与验证结果…'] }
    });

    const citeMarker = `${PUA_START}cite${PUA_SEP}turn0view0${PUA_END}`;
    const mainBody = [
        '斐波那契通项（比内公式）为：',
        '',
        '$$F_n = \\frac{\\varphi^n - \\psi^n}{\\sqrt{5}}, \\quad \\varphi_{i} = \\frac{1+\\sqrt{5}}{2}$$',
        '',
        `其中 $\\varphi$ 与 $\\psi$ 满足 $\\varphi\\psi = -1$ ${citeMarker}，验证矩阵 `,
        '',
        '| n | F(n) |',
        '| --- | --- |',
        '| 1 | 1 |',
        '| 2 | 1 |',
        '| 3 | 2 |',
        '',
        '```python',
        'def fib(n):',
        '    a, b = 0, 1',
        '    for _ in range(n):',
        '        a, b = b, a + b',
        '    return a',
        '```',
        '',
        '结果文件：[下载 fib.csv](sandbox:/mnt/data/fib.csv)'
    ].join('\n');

    const a1Main = add('a1_main', 'comment_1', {
        id: 'm_a1', author: { role: 'assistant', name: null }, create_time: 1735000018,
        content: { content_type: 'text', parts: [mainBody] },
        metadata: {
            content_references: [{
                matched_text: citeMarker,
                items: [{ title: 'Wikipedia Fibonacci', url: 'https://en.wikipedia.org/wiki/Fibonacci_sequence' }]
            }]
        }
    });

    // Regenerated sibling branch attached at same visible parent (comment_1) to test nested fork
    add('a1_alt', 'comment_1', {
        id: 'm_a1_alt', author: { role: 'assistant', name: null }, create_time: 1735000019,
        content: { content_type: 'text', parts: ['这是重新生成的简短回复分支。'] }
    });

    // Empty assistant event on main path -> must not create empty ## AI floor
    const emptyEv = add('empty_ev_1', 'a1_main', {
        id: 'm_ee1', author: { role: 'assistant', name: null }, status: 'finished_successfully', create_time: 1735000020,
        content: { content_type: 'text', parts: [''] },
        metadata: { finish_details: { type: 'stop' } }
    });

    const canvasNode = add('canvas_1', 'empty_ev_1', {
        id: 'm_cv1', author: { role: 'tool', name: 'canmore.create_textdoc' }, create_time: 1735000021,
        content: { content_type: 'text', parts: [JSON.stringify({ title: '斐波那契笔记', textdoc: { title: '斐波那契笔记', content: '# Canvas 标题\n\nCanvas 文档正文 **加粗**。' } })] },
        metadata: { canvas: { title: '斐波那契笔记', content: '# Canvas 标题\n\nCanvas 文档正文 **加粗**。' } }
    });

    const u2 = add('u2', 'canvas_1', {
        id: 'm_u2', author: { role: 'user', name: null }, create_time: 1735000022,
        content: { content_type: 'text', parts: ['把上面的推导再压缩成三句话，并附上上传的 notes.md。'] },
        metadata: { attachments: [{ id: 'file_notes1', name: 'notes.md', mime_type: 'text/markdown' }] }
    });
    // Attach expired pdf ref to u2 as well
    nodes['u2'].message.metadata.attachments.push({ id: 'file_exp1', name: 'expired.pdf', mime_type: 'application/pdf' });

    add('a2_unknown_raw', 'u2', {
        id: 'm_raw1', author: { role: 'assistant', name: 'weird_plugin' }, create_time: 1735000023,
        content: { content_type: 'alien_payload_v9', custom_blob: { nested: [1, 2, 3] } }
    });

    add('a2_final', 'a2_unknown_raw', {
        id: 'm_a2f', author: { role: 'assistant', name: null }, create_time: 1735000024,
        content: { content_type: 'text', parts: ['1. 相邻两项相加得下一项。\n2. 比值趋于黄金分割 $\\varphi$。\n3. 迭代法时间复杂度 $O(n)$。'] }
    });

    sysRoot.children = ['sys_init'];
    sysInit.children = ['u1', 'u1_alt_root'];
    hiddenTool.children = ['think_1'];
    void think1; void recap; void tcall; void tresult; void search; void comment; void canvasNode; void u2;

    const archive = {
        archive_format: 'conversation-archive',
        schema_version: '1.0',
        metadata: {
            platform: 'chatgpt',
            mode: 'chat',
            conversation_id: 'conv-test-001',
            title: '合成 ChatGPT 斐波那契多分支测试',
            source_url: 'https://chatgpt.com/c/conv-test-001',
            exported_at: '2026-12-28T08:00:00.000Z',
            warnings: ['附件下载失败: expired.pdf (HTTP 403)']
        },
        raw_snapshot: { endpoint: 'chatgpt-backend-api', pages_fetched: 1, payload: { title: '合成 ChatGPT 斐波那契多分支测试', current_node: 'a2_final', conversation_id: 'conv-test-001', mapping: nodes } },
        realtime_patches: [],
        assets: {
            asset_0001: {
                filename: 'diagram.png', mime_type: 'image/png', size: 68, encoding: 'base64', data: TINY_PNG_B64,
                origin: 'user_upload', status: 'embedded', error: null, message_refs: ['m_u1']
            },
            asset_0002: {
                filename: 'notes.md', mime_type: 'text/markdown', size: 96, encoding: 'utf8',
                data: '# 笔记标题\n\n内含代码围栏测试：\n```js\nconsole.log("hello ```");\n```\n公式 $x_i^2$ 保留。',
                origin: 'user_upload', status: 'embedded', error: null, message_refs: ['m_u2']
            },
            asset_0003: {
                filename: 'expired.pdf', mime_type: 'application/pdf', size: 0, encoding: 'base64', data: '',
                origin: 'user_upload', status: 'failed', error: 'HTTP 403', message_refs: ['m_u2']
            }
        }
    };
    return archive;
}

function makeTurn({ convId, respId, prevRespId = null, prevCandId = null, userText, userOpaque, candidates, activeCandId, sec, nanos = 123000000 }) {
    return [
        [convId, respId],
        [convId, prevRespId, prevCandId],
        [[userText], null, null, null, userOpaque || null],
        [candidates, null, null, activeCandId],
        [sec, nanos]
    ];
}

function buildGeminiArchive() {
    const convId = 'c_0123456789abcdef';
    // Candidate builder: cand[1][0] body; thinking placed at cand[2]; generated image leaf in cand[4]; cand[30] docs
    const imgLeaf = (name) => [null, 1, name, `https://lh3.googleusercontent.com/ggmp/AAABCD${name}=w800-h600`, null, null, null, null, null, null, null, 'image/png'];
    const thinkText1 = '**分析问题**\n\n需要先拆解用户的真实目标。\n\n**约束检查**\n\n并检查约束条件与边界情况，保证输出准确可靠。';
    const thinkText2 = '**验证思路**\n\n接着复核中间推导步骤。\n\n**来源检查**\n\n与引用来源，排除遗漏并整理最终回答的结构。';

    const cand1_turn2 = ['rc_turn2_c1', ['第二轮默认候选回答：$E = mc^2$，其中 $m_{0}$ 是静质量。'], [ [thinkText1], [thinkText2], [thinkText1] ]];
    const cand2_turn2 = ['rc_turn2_c2', ['第二轮重新生成的候选 B 回复（备用分支）。']];

    const T_old = makeTurn({
        convId, respId: 'r_old1', prevRespId: null, prevCandId: null,
        userText: '你好 Gemini，先讲个一句话结论。',
        userOpaque: 'u_opaque_1',
        candidates: [['rc_old_c1', ['一句话结论：斐波那契数列相邻比收敛于黄金分割。']]],
        activeCandId: 'rc_old_c1',
        sec: 1735000100
    });

    const userAttWrapper = [[null, null, null, [
        [0, 1, 'upload.png', 'https://lh3.googleusercontent.com/a/ACg8oc123=w200-h200', null, null, null, null, null, null, null, 'image/png'],
        [0, 3, 'spec.md', '', null, null, null, [null, '/download/spec.md?token=abc'], null, null, null, 'text/markdown']
    ]]];
    const T_mid = makeTurn({
        convId, respId: 'r_mid2', prevRespId: 'r_old1', prevCandId: 'rc_old_c1',
        userText: '请结合我上传的图片与 spec.md 展开讲第二步。',
        userOpaque: 'u_opaque_2',
        candidates: [cand1_turn2, cand2_turn2],
        activeCandId: 'rc_turn2_c2',
        sec: 1735000200
    });
    // Attach user attachment container at T[2][0][4]
    T_mid[2][0][4] = userAttWrapper;

    const canvasDoc = ['im_canvas001', null, '黄金分割研究报告', null, '# 黄金分割研究报告\n\n这是 Canvas 正文，引用 [[1]](https://example.com/src1)。\n\n代码片段：`x_i` 与 `y_j` 不应变形。', null, null, null, null, 'golden.md', 1];
    const codeDoc = ['im_code002', null, 'fib.js', null, '```javascript\nconst ratio = (1 + Math.sqrt(5)) / 2;\n```', null, null, null, null, 'fib.js', 2];
    const cand1_turn3 = [
        'rc_turn3_c1',
        [`第二轮续答正文含公式 $$\\int_0^1 x_i^2 dx$$ 与行内 $\\alpha_1 + \\beta_2$。详见 [官网](https://example.com/a_b_c)。[cite_start][cite: 1, 2]`],
        [[thinkText1]],
        null,
        [imgLeaf('GenPicA')]
    ];
    cand1_turn3[30] = [canvasDoc, codeDoc];
    const cand2_turn3 = ['rc_turn3_c2', ['第三轮候选 B：纯文本短答。']];

    const T_new = makeTurn({
        convId, respId: 'r_new3', prevRespId: 'r_mid2', prevCandId: 'rc_missing_cand', // tests fallback to parent default active candidate!
        userText: '第三步请给出研究报告和生成配图。',
        userOpaque: 'u_opaque_3',
        candidates: [cand1_turn3, cand2_turn3],
        activeCandId: 'rc_turn3_c1',
        sec: 1735000300,
        nanos: 500000000
    });

    // Newest-first pages: page1 has T_new and T_mid (plus duplicate T_mid from overlapping cursor), page2 has T_mid duplicate and T_old.
    // Also simulate nested DFS case inside a wrapper on page 2: P2[0] flat [T_mid, T_old]
    const P1 = [[T_new, T_mid, T_mid], 'CURSOR_PAGE_2_TOKEN', null, []];
    const P2 = [[T_mid, T_old], null, null, []];

    // Also add a turn wrapped one extra array layer inside P3? Keep P1/P2 clean spec shape; DFS fallback tested separately in unit test.

    const tinyPngBytes = Buffer.from(TINY_PNG_B64, 'base64');
    const assets = {
        asset_0001: {
            filename: 'upload.png', mime_type: 'image/png', size: tinyPngBytes.length, encoding: 'base64', data: TINY_PNG_B64,
            origin: 'user_upload', status: 'embedded', error: null, message_refs: ['user:r_mid2']
        },
        asset_0002: {
            filename: 'spec.md', mime_type: 'text/markdown', size: 38, encoding: 'utf8', data: '# Spec 文档\n\n参数 alpha_beta_gamma = 42',
            origin: 'user_upload', status: 'embedded', error: null, message_refs: ['user:r_mid2']
        },
        asset_0003: {
            filename: 'GenPicA.png', mime_type: 'image/png', size: tinyPngBytes.length, encoding: 'base64', data: TINY_PNG_B64,
            origin: 'assistant_generated', status: 'embedded', error: null, message_refs: ['cand:r_new3:rc_turn3_c1']
        }
    };

    return {
        archive: {
            archive_format: 'conversation-archive',
            schema_version: '1.0',
            metadata: {
                platform: 'gemini',
                mode: 'chat',
                conversation_id: convId,
                title: '合成 Gemini 多候选与分页测试',
                source_url: 'https://gemini.google.com/u/1/app/0123456789abcdef',
                exported_at: '2026-12-28T09:00:00.000Z',
                warnings: []
            },
            raw_snapshot: { endpoint: 'gemini-batchexecute-hNvQHb', pages_fetched: 2, payload: [P1, P2] },
            realtime_patches: [],
            assets
        },
        rawPages: [P1, P2]
    };
}

function buildChatGPTNativeWithLoominaryImages() {
    const mk = (convId, title, extraMapping = {}) => ({
        conversation_id: convId,
        title,
        current_node: 'a1',
        mapping: {
            root: { id: 'root', message: null, parent: null, children: ['u1'] },
            u1: {
                id: 'u1', parent: 'root', children: ['a1'],
                message: { id: 'msg_u1', author: { role: 'user', name: null }, create_time: 1735001000, content: { content_type: 'text', parts: ['第一轮提问'] } },
                loominary_images: {
                    user: [{ type: 'image', format: 'image/png', size: 68, data: TINY_PNG_B64 }],
                    assistant_generated: [{ type: 'image', format: 'image/png', size: 68, data: TINY_PNG_B64 }]
                }
            },
            a1: {
                id: 'a1', parent: 'u1', children: [],
                message: { id: 'msg_a1', author: { role: 'assistant', name: null }, create_time: 1735001010, content: { content_type: 'text', parts: ['第一轮回复（应承接挂在前序 user 节点上的生成图）'] } }
            },
            ...extraMapping
        }
    });
    return [
        mk('native_1', '官方导出会话 1（含 loominary_images）'),
        mk('native_2', '官方导出会话 2', {
            u2_extra: {
                id: 'u2_extra', parent: 'a1', children: [],
                message: { id: 'msg_u2x', author: { role: 'user', name: null }, create_time: 1735001020, content: { content_type: 'text', parts: ['第二轮'] } }
            }
        })
    ];
}

function buildLegacyLoominary() {
    const versioned = {
        title: '旧版 Gemini 多版本测试',
        platform: 'gemini',
        exportedAt: '2026-12-20T10:00:00.000Z',
        conversation: [
            {
                turnIndex: 0,
                human: { versions: [
                    { version: 0, type: 'normal', text: '最初的提问 V0' },
                    { version: 1, type: 'edit', text: '修改后的提问 V1（含图片）', images: [{ type: 'image', format: 'image/png', size: 68, data: TINY_PNG_B64 }] }
                ] },
                assistant: { versions: [
                    { version: 0, type: 'normal', userVersion: 0, text: '针对 V0 的回答' },
                    { version: 1, type: 'retry', userVersion: 0, text: '针对 V0 的重试回答（默认承接）', thinking: '**旧版思考**\n\n旧版思考正文保留' },
                    { version: 2, type: 'retry', userVersion: 1, text: '针对 V1 的回答' }
                ] }
            },
            {
                turnIndex: 1,
                human: { versions: [{ version: 0, type: 'normal', text: '第二轮提问' }] },
                assistant: { versions: [
                    { version: 0, type: 'normal', userVersion: 0, text: '第二轮回答', canvas: { title: '旧 Canvas', content: '旧版 canvas 正文' } }
                ] }
            }
        ]
    };
    const pairs = {
        title: '旧版普通轮次测试',
        platform: 'gemini',
        exportedAt: '2026-12-21T10:00:00.000Z',
        conversation: [
            { human: { text: '普通轮次提问 1' }, assistant: { text: '普通轮次回复 1', thinking: '简单思考' } },
            { human: '字符串形式提问 2', assistant: '字符串形式回复 2' }
        ]
    };
    return { versioned, pairs };
}

// batchexecute envelope fixture with Chinese multi-line strings & brackets in strings
function buildBatchexecuteSample(geminiPages) {
    const innerStr = JSON.stringify(geminiPages[0]);
    // Multi-line pretty JSON block: line-by-line JSON.parse fails, bracket-balance scanner must succeed.
    const multiLineBlock = JSON.stringify([
        ['citation-keep', ['含中文与括号 [x](https://example.com) 的文本\n第二行 "引号" \\ 反斜杠', 42]],
        ['wrb.fr', 'hNvQHb', innerStr, null, 'generic'],
        ['di', 12345]
    ], null, 2);
    const singleLineDecoy = JSON.stringify([['wrb.fr', 'otherRpc', '{"x":1}']]);
    const text = `)]}'\n\n${multiLineBlock.length}\n${multiLineBlock}\n15\n${singleLineDecoy}\n`;
    return { text, expectedInnerFirstTurnCount: geminiPages[0][0].length };
}

const chatgptArchive = buildChatGPTArchive();
const gemini = buildGeminiArchive();
const nativeMulti = buildChatGPTNativeWithLoominaryImages();
const legacy = buildLegacyLoominary();
const envelope = buildBatchexecuteSample(gemini.rawPages);

const files = {
    'chatgpt-archive-sample.json': chatgptArchive,
    'gemini-archive-sample.json': gemini.archive,
    'chatgpt-native-multi.json': nativeMulti,
    'loominary-versioned.json': legacy.versioned,
    'loominary-pairs.json': legacy.pairs
};

for (const [name, data] of Object.entries(files)) {
    fs.writeFileSync(path.join(OUT_DIR, name), JSON.stringify(data, null, 2), 'utf8');
}
fs.writeFileSync(path.join(OUT_DIR, 'gemini-batchexecute-sample.txt'), envelope.text, 'utf8');
console.log('Generated fixtures:', Object.keys(files).join(', '), '+ gemini-batchexecute-sample.txt');

'use strict';

const assert = require('assert');
const CN = require('../viewer/content-normalizer.js');

let passed = 0, failed = 0;
function test(name, fn) {
    try { fn(); passed++; console.log(`  ✓ ${name}`); }
    catch (e) { failed++; console.error(`  ✗ ${name}\n    ${e.stack || e}`); }
}

console.log('\n[ContentNormalizer tests]');

test('protectMarkdownCode 保护代码块与行内代码（含 String.raw）', () => {
    const src = '普通 <Entity value="外面"/>\n\n`代码内 <Entity value="里面"/> 和 \\[x\\]`\n\n```html\n<div><Entity value="块内"/></div>\n```\n\n`String.raw`{a\\n}b` 测试';
    const pc = CN.protectMarkdownCode(src);
    assert.ok(!pc.text.includes('value="里面"'), 'inline code stashed');
    assert.ok(!pc.text.includes('块内'), 'fenced code stashed');
    const restored = pc.restore(pc.text);
    assert.strictEqual(restored, src, 'restore is lossless');

    const cleaned = CN.normalizeMarkdown('代码 `<Entity value="内部"/>` 与正文 <Entity value="外部"/>');
    assert.ok(cleaned.includes('`<Entity value="内部"/>`'), 'code tag untouched');
    assert.ok(cleaned.includes('与正文 外部'), 'outside entity replaced');
});

test('findMarkupTagEnd 与 findBalancedBraceEnd 处理嵌套引号和花括号', () => {
    const src = '<Cite refs={["a", "b{]}", "c"]} label="x > y"/>';
    const end = CN.findMarkupTagEnd(src, 0);
    assert.strictEqual(end, src.length, 'tag end found past braces and quoted >');
    const braceSample = 'refs={["}", "{"]}';
    const braceEnd = CN.findBalancedBraceEnd(braceSample, braceSample.indexOf('{'));
    assert.strictEqual(braceEnd, braceSample.length);
});

test('Entity 标签与 PUA entity 均还原为纯实体名（网望茫）', () => {
    assert.strictEqual(CN.normalizeMarkdown('《<Entity value="网望茫" category="song" disambig="曹雅雯演唱"/>》'), '《网望茫》');
    assert.strictEqual(CN.normalizeMarkdown('<Entity value="外部名">内部文字</Entity>'), '外部名');
    assert.strictEqual(CN.normalizeMarkdown('歌名 \uE200entity\uE202["song","网望茫","disambig"]\uE201 很好听'), '歌名 网望茫 很好听');
});

test('Cite / FileCite / CodeCite / MemoryCite 与 PUA cite 清理无残渣', () => {
    const sample = '前文 <Cite refs={["turn1","turn2"]}/> 中段 <FileCite refs={["f1"]}/> 后段 <CodeCite/> <MemoryCite value="m"/> 结束\uE200cite\uE202turn3\uE201完';
    const stripped = CN.normalizeMarkdown(sample);
    assert.strictEqual(stripped, '前文 中段 后段 结束完');
    assert.ok(!/<\s*\/?\s*(cite|entity)/i.test(stripped) && !/refs\s*=|turn\d+/.test(stripped), 'zero broken tag/ref residue');
});

test('引用解析为 Markdown 来源链接（componentResults ref_id + 去 utm_source）', () => {
    const metadata = {
        model_dil_v2: {
            appData: {
                opGenui: {
                    componentResults: {
                        k1: { componentName: 'Cite', state: { items: [
                            { ref_id: 'turn1', url: 'https://a.example/post?utm_source=chatgpt.com', title: '来源甲', source_label: '甲站' },
                            { ref_id: 'turn2', url: 'https://b.example/x?a=1&utm_source=chatgpt.com', title: '来源乙' }
                        ] } }
                    }
                }
            }
        }
    };
    const out = CN.normalizeMarkdown('观点 <Cite refs={["turn1","turn2","missing"]}/>。另见\uE200cite\uE202turn1\uE201', { metadata, citationMode: 'links' });
    assert.ok(out.includes('[来源甲](https://a.example/post)'), 'clean url without utm_source');
    assert.ok(out.includes('[来源乙](https://b.example/x?a=1)'), 'preserve other query params');
    assert.ok(!out.includes('utm_source'), 'no utm_source in links');
    assert.ok(!out.includes('missing') && !/<Cite/.test(out));
});

test('summarizeDILBody 通用提取 useState 默认值与常量，无硬编码经济学词', () => {
    const body = '{@body const [temperature, setTemp] = DIL.useState(0.7); const [enabled, setEnabled] = DIL.useState("on"); const learningRate = 0.01; const steps = 500; const loss = learningRate * steps;}';
    const s = CN.normalizeMarkdown(body);
    assert.ok(s.includes('temperature') && s.includes('0.7'), 'state default surfaced');
    assert.ok(s.includes('learningRate') && s.includes('0.01'), 'numeric constant surfaced');
    assert.ok(s.includes('500'), 'numeric constant steps surfaced');
    for (const banned of ['消费者', '市场结构', '圆环', '渠道份额', '零售']) {
        assert.ok(!s.includes(banned), `must not contain hardcoded term: ${banned}`);
    }
});

test('summarizeSvg 通用提取 <text> 标注与图形元素，无经济学特判', () => {
    const svg1 = '<svg><text>碳排放趋势</text><text>2024 年</text><circle cx="10" cy="10" r="4"/><path d="M0 0 L20 20"/></svg>';
    const s1 = CN.normalizeMarkdown(svg1);
    assert.ok(s1.includes('碳排放趋势') && s1.includes('2024 年'), 'svg text labels extracted');
    assert.ok(s1.includes('圆/节点') || s1.includes('包含元素'), 'shape features listed generically');

    // Strings that used to trigger hardcoded economics branches must now just use real labels
    const svg2 = '<svg><text>消费者圆环 A B</text><rect width="5" height="5"/></svg>';
    const s2 = CN.normalizeMarkdown(svg2);
    assert.ok(s2.includes('消费者圆环 A B') && s2.includes('矩形/分区'));
    assert.ok(!s2.includes('A=0、中点=1/4') && !s2.includes('x_b'), 'no fabricated hardcoded explanation');
});

test('Chart / list / table / badge / math DIL 组件转换为可读 Markdown', () => {
    const chart = '<Chart content={\'{"xKey":"month","xAxisLabel":"月份","series":[{"dataKey":"sales","label":"销量"}],"data":[{"month":"1月","sales":120},{"month":"2月","sales":150}]}\'}/>';
    const t = CN.normalizeMarkdown(chart);
    assert.ok(t.includes('| 月份 | 销量 |') && t.includes('| 1月 | 120 |'), 'chart to markdown table');

    const dil = '<box><bold>重点</bold><badge>新</badge><list marker="number"><list-item>第一项</list-item><list-item>第二项</list-item></list><table><table-row><table-cell>列A</table-cell><table-cell>列B</table-cell></table-row><table-row><table-cell>1</table-cell><table-cell>2</table-cell></table-row></table><math value="E=mc^2"/></box>';
    const d = CN.normalizeMarkdown(dil);
    assert.ok(d.includes('**重点**') && d.includes('【新】'), 'bold and badge flattened');
    assert.ok(d.includes('1. 第一项') && d.includes('2. 第二项'), 'numbered list rendered');
    assert.ok(d.includes('| 列A | 列B |') && d.includes('| --- | --- |'), 'table rendered');
    assert.ok(d.includes('$E=mc^2$'), 'math component rendered');
});

test('未知组件保底：成对标签保留子内容，自闭合标签提取可读属性', () => {
    const src = '<BrandNewWidget value="数值可读"/><FutureCard title="未来卡片"/> <AnotherTag label="标签文本"/> <UnknownPanel><bold>内部加粗</bold>和普通文字</UnknownPanel>';
    const out = CN.normalizeMarkdown(src);
    assert.ok(out.includes('数值可读'), 'self-closing value extracted');
    assert.ok(out.includes('未来卡片'), 'self-closing title extracted');
    assert.ok(out.includes('标签文本'), 'self-closing label extracted');
    assert.ok(out.includes('**内部加粗**') && out.includes('和普通文字'), 'paired children preserved');
    assert.ok(!/<\/?(BrandNewWidget|FutureCard|AnotherTag|UnknownPanel)/i.test(out), 'unknown tags themselves stripped');
});

test('DIL 优先级：DIL 结构转换 vs 官方 fallbackMarkdown', () => {
    const raw = 'DIL 原文 <Entity value="实体甲"/>';
    const fb = '官方回退文本 \\uE200';
    const dilOut = CN.normalizeMarkdown(raw, { dilPriority: 'dil', fallbackMarkdown: '官方回退文本' });
    assert.ok(dilOut.includes('DIL 原文 实体甲') && !dilOut.includes('官方回退文本'));
    const fbOut = CN.normalizeMarkdown(raw, { dilPriority: 'fallback', fallbackMarkdown: '官方回退文本 \\uE200entity\\uE202["x","回退实体"]\\uE201' });
    assert.ok(fbOut.includes('官方回退文本') && fbOut.includes('回退实体') && !fbOut.includes('DIL 原文'));
    void fb;
});

test('数学分隔符转换、防跨轮/跨公式吞并、代码内不动、正文 H1 降级', () => {
    const src = '# 章节标题\n\n行内 \\(a*b_c\\) 与代码 `\\(keep\\)`\n\n\\[\n  x = 1\n  = 2\n\\]\n\n# 1. User\n\n\\[未闭合公式\n普通段落不应被吞';
    const out = CN.normalizeMarkdown(src);
    assert.ok(out.startsWith('## 章节标题'), 'H1 demoted to H2');
    assert.ok(out.includes('$a*b_c$'), 'inline math converted');
    assert.ok(out.includes('`\\(keep\\)`'), 'math inside code untouched');
    assert.ok(out.includes('$$\nx = 1\n= 2\n$$'), 'display math converted');
    assert.ok(out.includes('# 1. User'), 'heading preserved');
    assert.ok(out.includes('普通段落不应被吞'), 'unclosed math does not swallow following text');

    const codeFence = CN.normalizeMarkdown('```python\n# 不是标题\n\\(x\\)\n```');
    assert.ok(codeFence.includes('# 不是标题') && codeFence.includes('\\(x\\)'), 'fenced code lines not demoted or math-converted');
});

test('isMeaningfulMarkdown 拒绝纯标点/空壳', () => {
    assert.strictEqual(CN.isMeaningfulMarkdown('   ---  \n *** '), false);
    assert.strictEqual(CN.isMeaningfulMarkdown('<div></div>'), false);
    assert.strictEqual(CN.isMeaningfulMarkdown('有内容'), true);
});

test('围栏代码块之外单反引号误包链接还原为标准 Markdown 链接，代码块内原样保留', () => {
    const src = '参考这里：`[示例文档](https://example.com/docs?a=1)` 结束\n\n```markdown\n`[代码内不动](https://example.com/code)`\n```';
    const out = CN.normalizeMarkdown(src);
    assert.ok(out.includes('[示例文档](https://example.com/docs?a=1)') && !out.includes('`[示例文档]'), 'backtick-wrapped link unwrapped outside code');
    assert.ok(out.includes('`[代码内不动](https://example.com/code)`'), 'fenced code content untouched');
});

test('==高亮文本== 转 <mark data-color="yellow">，不误伤代码/公式/===/a == b', () => {
        const out = CN.normalizeMarkdown('正文 ==高亮文字== 与 ==第二处== 结尾');
        assert.ok(out.includes('<mark data-color="yellow">高亮文字</mark>'), 'first highlight converted: ' + out);
        assert.ok(out.includes('<mark data-color="yellow">第二处</mark>'), 'second highlight converted');
        assert.ok(!out.includes('==高亮文字=='), 'no leftover == delimiters');

        assert.strictEqual(CN.normalizeMarkdown('变量 a == b 比较'), '变量 a == b 比较');
        assert.strictEqual(CN.normalizeMarkdown('判断 a === b 恒等'), '判断 a === b 恒等');
        assert.strictEqual(CN.normalizeMarkdown('a==b 紧贴等号无闭合'), 'a==b 紧贴等号无闭合');
        const codeIn = '`==代码内高亮==` 与正文 ==外部高亮==';
        const codeOut = CN.normalizeMarkdown(codeIn);
        assert.ok(codeOut.includes('`==代码内高亮==`'), 'inline code == untouched: ' + codeOut);
        assert.ok(codeOut.includes('<mark data-color="yellow">外部高亮</mark>'));

        const fenceIn = '```js\nconst s = "==围栏内==";\n```\n\n正文 ==围栏外==';
        const fenceOut = CN.normalizeMarkdown(fenceIn);
        assert.ok(fenceOut.includes('"==围栏内=="'), 'fenced code untouched: ' + fenceOut);
        assert.ok(fenceOut.includes('<mark data-color="yellow">围栏外</mark>'));

        const mathOut = CN.normalizeMarkdown('公式 $a == b$ 与正文 ==数学外==');
        assert.ok(mathOut.includes('$a == b$'), 'math formula == untouched: ' + mathOut);
        assert.ok(mathOut.includes('<mark data-color="yellow">数学外</mark>'));
        assert.ok(!/<mark[^>]*><mark/.test(out), 'no nested mark');
    });

    console.log(`\nContentNormalizer tests: ${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;

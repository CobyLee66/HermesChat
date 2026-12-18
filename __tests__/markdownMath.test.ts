/** TeX 公式在 web（markdown-it 15）与原生（库内嵌 10）上的解析/渲染契约。 */

import MarkdownIt from 'markdown-it';
import NativeMarkdownIt from 'react-native-markdown-display/node_modules/markdown-it';

import {installMathParser, renderMathSvg} from '../src/utils/markdownMath';
import {injectSrcMapRule} from '../src/utils/mdSourceMap';

const PORTFOLIO_VARIANCE = String.raw`$$
\sigma_p^2
=w_s^2\sigma_s^2+w_b^2\sigma_b^2
+2w_sw_b\rho_{s,b}\sigma_s\sigma_b
$$`;

function webMarkdown() {
  const md = new MarkdownIt();
  installMathParser(md);
  injectSrcMapRule(md);
  return md;
}

describe('markdownMath 公式解析与 SVG 渲染', () => {
  it('用户报告的组合方差公式渲染为独立 SVG，不再落入普通段落', () => {
    const md = webMarkdown();
    const tokens = md.parse(PORTFOLIO_VARIANCE, {});
    expect(tokens).toHaveLength(1);
    expect(tokens[0].type).toBe('math_block');
    expect(tokens[0].map).toEqual([0, 5]);
    expect(tokens[0].content).toContain(String.raw`\rho_{s,b}`);

    const html = md.render(PORTFOLIO_VARIANCE);
    expect(html).toContain('class="hm-md-math hm-md-math-block"');
    expect(html).toContain('<svg');
    expect(html).toContain('viewBox=');
    expect(html).toContain('data-md-map="0:5"');
    expect(html).not.toContain('<p>$$');
  });

  it('行内 $...$、$$...$$ 与反斜杠定界符均生效', () => {
    const md = webMarkdown();
    const inline = md.render('收益率 $r=\\mu$ 与风险有关。');
    expect(inline).toContain('hm-md-math-inline');
    expect(md.renderInline('$$\\sigma^2$$')).toContain('hm-md-math-block');
    expect(md.render('\\[\\frac{1}{2}\\]')).toContain('hm-md-math-block');
    expect(md.renderInline('\\(\\alpha+\\beta\\)')).toContain(
      'hm-md-math-inline',
    );
  });

  it('金额、转义美元和代码保持原样', () => {
    const md = webMarkdown();
    const currency = md.render('价格从 $5,000 调到 $10,000，另付 \\$20。');
    expect(currency).not.toContain('hm-md-math');
    expect(currency).toContain('$5,000');

    const code = md.render('`$x+y$`\n\n```tex\n$$x+y$$\n```');
    expect(code).not.toContain('hm-md-math');
    expect(code).toContain('<code>$x+y$</code>');
    expect(code).toContain('$$x+y$$');
  });

  it('react-native-markdown-display 内嵌 markdown-it 10 产出同一组 token', () => {
    const md = new NativeMarkdownIt({typographer: true});
    installMathParser(md);
    const types = md
      .parse(`${PORTFOLIO_VARIANCE}\n\n行内 $E=mc^2$。`, {})
      .map((token: {type: string}) => token.type);
    expect(types).toEqual([
      'math_block',
      'paragraph_open',
      'inline',
      'paragraph_close',
    ]);
    const inline = md
      .parse('行内 $E=mc^2$。', {})
      .find((token: {type: string}) => token.type === 'inline')!;
    expect(
      inline.children?.some(
        (token: {type: string}) => token.type === 'math_inline',
      ),
    ).toBe(true);
  });

  it('禁用 HTML/交互扩展，公式不能注入 javascript 链接', () => {
    const html = webMarkdown().render(
      String.raw`$$\href{javascript:alert(1)}{x}$$`,
    );
    expect(html).not.toContain('href="javascript:');
    expect(html).not.toContain('<a ');
  });

  it('SVG 带有效尺寸；非法 TeX 不会抛异常导致整气泡崩溃', () => {
    const svg = renderMathSvg(String.raw`\frac{1}{2}`, true);
    expect(svg).toContain('<svg');
    expect(svg).toMatch(/viewBox="[^"]+"/);
    expect(() =>
      renderMathSvg(String.raw`\notARealCommand{x}`, false),
    ).not.toThrow();
  });
});

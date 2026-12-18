/**
 * Markdown 数学公式：$...$ / $$...$$ 与 \(...\) / \[...\]。
 *
 * 两端共用 markdown-it-texmath 的 token 解析与 MathJax 的 TeX→SVG 转换：
 * - web 把 SVG 直接放进 markdown-it 的 HTML；
 * - 原生端消费 math_* token，用 react-native-svg 显示同一个 SVG。
 * 全程离线，不依赖 CDN，也不启用 MathJax 的 HTML/交互扩展，避免模型文本
 * 经 \href / \class 等扩展向渲染结果注入链接、样式或任意属性。
 */

import type MarkdownIt from 'markdown-it';
import texmath from 'markdown-it-texmath';
import {mathjax} from 'mathjax-full/js/mathjax.js';
import {TeX} from 'mathjax-full/js/input/tex.js';
import {SVG} from 'mathjax-full/js/output/svg.js';
import {liteAdaptor} from 'mathjax-full/js/adaptors/liteAdaptor.js';
import {RegisterHTMLHandler} from 'mathjax-full/js/handlers/html.js';
import {AllPackages} from 'mathjax-full/js/input/tex/AllPackages.js';

type MarkdownItInstance = InstanceType<typeof MarkdownIt>;

const adaptor = liteAdaptor();
RegisterHTMLHandler(adaptor);

// HTML 扩展可生成 \href / \class / \style；action 扩展包含交互行为。
// 数学排版不需要它们，禁用后再把 SVG 交给 dangerouslySetInnerHTML。
const mathPackages = AllPackages.filter(
  name => name !== 'html' && name !== 'action',
);
const mathDocument = mathjax.document('', {
  InputJax: new TeX({packages: mathPackages}),
  OutputJax: new SVG({fontCache: 'local'}),
});

/** 同一条流式消息会反复重渲染；缓存最近公式，避免重复生成大量 path。 */
const svgCache = new Map<string, string | null>();
const SVG_CACHE_MAX = 200;

/** TeX 转独立 SVG；解析失败返回 null，由调用方降级显示原始公式。 */
export function renderMathSvg(
  tex: string,
  displayMode: boolean,
): string | null {
  const key = `${displayMode ? 'block' : 'inline'}\0${tex}`;
  const cached = svgCache.get(key);
  if (cached !== undefined) {
    return cached;
  }
  let svg: string | null = null;
  try {
    const container = mathDocument.convert(tex, {display: displayMode});
    const html = adaptor.outerHTML(container) as string;
    const start = html.indexOf('<svg');
    const end = html.lastIndexOf('</svg>');
    if (start >= 0 && end > start) {
      svg = html.slice(start, end + '</svg>'.length);
    }
  } catch {
    // 不合法或超复杂 TeX 不应让整条消息进入 ErrorBoundary。
  }
  svgCache.set(key, svg);
  if (svgCache.size > SVG_CACHE_MAX) {
    const oldest = svgCache.keys().next().value;
    if (oldest !== undefined) {
      svgCache.delete(oldest);
    }
  }
  return svg;
}

/** 给 markdown-it 10（原生库内嵌版）和 15（web）安装同一套公式规则。 */
export function installMathParser(md: MarkdownItInstance): void {
  md.use(texmath, {
    delimiters: ['dollars', 'brackets'],
    // renderer 在下方覆盖，不会调用这个占位 engine；提供它可避免 require('katex')。
    engine: {renderToString: () => ''},
  });

  const render = (
    tex: string,
    displayMode: boolean,
    equationNumber?: string,
    map?: number[],
  ): string => {
    const svg = renderMathSvg(tex, displayMode);
    const escapedTex = md.utils.escapeHtml(tex);
    if (!svg) {
      return escapedTex;
    }
    const tag = displayMode ? 'div' : 'span';
    const sourceMap = map ? ` data-md-map="${map[0]}:${map[1]}"` : '';
    const modeClass = displayMode
      ? 'hm-md-math hm-md-math-block'
      : 'hm-md-math hm-md-math-inline';
    const source = displayMode ? `$$${tex}$$` : `$${tex}$`;
    const number = equationNumber
      ? `<span class="hm-md-math-eqno">(${md.utils.escapeHtml(
          equationNumber,
        )})</span>`
      : '';
    // 外层提供无障碍名称；视觉隐藏源码让「复制渲染后纯文本」仍能拿到公式。
    return `<${tag} class="${modeClass}" role="img" aria-label="${escapedTex}"${sourceMap}>${svg.replace(
      '<svg ',
      '<svg aria-hidden="true" ',
    )}<span class="hm-md-math-source" aria-hidden="true">${md.utils.escapeHtml(
      source,
    )}</span>${number}</${tag}>`;
  };

  md.renderer.rules.math_inline = (tokens, index) =>
    render(tokens[index].content, false);
  md.renderer.rules.math_inline_double = (tokens, index) =>
    render(tokens[index].content, true);
  md.renderer.rules.math_block = (tokens, index) =>
    render(
      tokens[index].content,
      true,
      undefined,
      tokens[index].map ?? undefined,
    );
  md.renderer.rules.math_block_eqno = (tokens, index) =>
    render(
      tokens[index].content,
      true,
      tokens[index].info,
      tokens[index].map ?? undefined,
    );
}

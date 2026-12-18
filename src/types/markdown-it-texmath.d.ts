declare module 'markdown-it-texmath' {
  import type MarkdownIt from 'markdown-it';

  interface TexmathOptions {
    delimiters?: string | string[];
    /** 本项目的 renderer 直接生成 SVG；该对象仅阻止插件额外加载 KaTeX。 */
    engine?: {
      renderToString: (tex: string, options: {displayMode?: boolean}) => string;
    };
  }

  const texmath: (md: MarkdownIt, options?: TexmathOptions) => void;
  export = texmath;
}

declare module 'react-native-markdown-display/node_modules/markdown-it' {
  import MarkdownIt from 'markdown-it';
  export = MarkdownIt;
}

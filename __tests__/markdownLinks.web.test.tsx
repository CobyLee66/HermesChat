import React from 'react';
import {act, create} from 'react-test-renderer';

import {MarkdownText} from '../src/components/MarkdownText.web';

describe('MarkdownText web 外部链接', () => {
  it('Markdown 与自动识别 URL 都在新标签打开并隔离 opener', () => {
    let tree!: ReturnType<typeof create>;
    act(() => {
      tree = create(
        <MarkdownText text="[项目](https://example.com/docs)\n\nhttps://example.com/plain" />,
      );
    });

    const html = tree.root.findByType('div').props.dangerouslySetInnerHTML
      .__html as string;
    expect(html).toContain('href="https://example.com/docs"');
    expect(html).toContain('href="https://example.com/plain"');
    expect(html.match(/target="_blank"/g)).toHaveLength(2);
    expect(html.match(/rel="noopener noreferrer"/g)).toHaveLength(2);

    act(() => tree.unmount());
  });
});

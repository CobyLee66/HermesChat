/** 原生 MathFormula：共享 MathJax SVG → react-native-svg 的尺寸与降级契约。 */

import React from 'react';
import {act, create, type ReactTestRenderer} from 'react-test-renderer';

import {MathFormula} from '../src/components/MathFormula';

jest.mock('react-native-svg', () => ({
  SvgXml: 'SvgXml',
}));

describe('MathFormula 原生 SVG 视图', () => {
  it('把组合方差公式转成有尺寸的 SvgXml，并保留 TeX 无障碍名称', () => {
    const tex = String.raw`\sigma_p^2=w_s^2\sigma_s^2+w_b^2\sigma_b^2`;
    let tree!: ReactTestRenderer;
    act(() => {
      tree = create(<MathFormula tex={tex} display />);
    });
    const svg = tree.root.findByType(
      'SvgXml' as unknown as React.ComponentType,
    );
    expect(svg.props.xml).toContain('<svg');
    expect(svg.props.width).toBeGreaterThan(100);
    expect(svg.props.height).toBeGreaterThan(10);
    expect(svg.props.accessibilityLabel).toBe(tex);
  });

  it('compact 公式随推理卡正文缩小', () => {
    let normal!: ReactTestRenderer;
    let compact!: ReactTestRenderer;
    act(() => {
      normal = create(<MathFormula tex="x^2" display={false} />);
      compact = create(<MathFormula tex="x^2" display={false} compact />);
    });
    const type = 'SvgXml' as unknown as React.ComponentType;
    expect(compact.root.findByType(type).props.height).toBeLessThan(
      normal.root.findByType(type).props.height,
    );
  });
});

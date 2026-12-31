import type { ModelOptionsResult } from '../src/rpc/types';
import {
  nearestReasoningLevel,
  supportedReasoningLevels,
} from '../src/utils/modelOptions';

function options(
  capabilities: ModelOptionsResult['providers'][number]['capabilities'],
): ModelOptionsResult {
  return {
    providers: [
      {
        slug: 'custom:demo',
        name: 'Demo',
        models: ['m1'],
        capabilities,
      },
    ],
    model: 'm1',
    provider: 'custom:demo',
  };
}

describe('模型支持的思考等级', () => {
  it('未提供 capabilities 或未声明 levels 时保留完整阶梯', () => {
    expect(
      supportedReasoningLevels(options(undefined), 'custom:demo', 'm1'),
    ).toEqual([
      'none',
      'minimal',
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
      'ultra',
    ]);
    expect(
      supportedReasoningLevels(
        options({ m1: { reasoning: true, reasoning_efforts: [] } }),
        'custom:demo',
        'm1',
      ),
    ).toHaveLength(8);
  });

  it('只展示显式声明的等级，并保留客户端尚未内置的新协议等级', () => {
    expect(
      supportedReasoningLevels(
        options({
          m1: {
            reasoning: true,
            reasoning_efforts: ['high', 'none', 'low', 'persistent'],
          },
        }),
        'custom:demo',
        'm1',
      ),
    ).toEqual(['none', 'low', 'high', 'persistent']);
  });

  it('支持关闭思考时尊重 can_disable_reasoning=false', () => {
    expect(
      supportedReasoningLevels(
        options({
          m1: {
            reasoning: true,
            can_disable_reasoning: false,
            reasoning_efforts: ['none', 'low', 'high'],
          },
        }),
        'custom:demo',
        'm1',
      ),
    ).toEqual(['low', 'high']);
  });

  it('reasoning=false 时只提供关闭状态', () => {
    expect(
      supportedReasoningLevels(
        options({
          m1: { reasoning: false, reasoning_efforts: ['low', 'high'] },
        }),
        'custom:demo',
        'm1',
      ),
    ).toEqual(['none']);
  });

  it('provider 可通过 slug、显示名或 alias 匹配', () => {
    const data = options({
      m1: { reasoning: true, reasoning_efforts: ['low'] },
    });
    data.providers[0].aliases = ['custom'];
    expect(supportedReasoningLevels(data, 'custom', 'm1')).toEqual(['low']);
    expect(supportedReasoningLevels(data, 'Demo', 'm1')).toEqual(['low']);
  });
});

describe('换模型后的思考等级归一', () => {
  it('原等级仍受支持时保持不变', () => {
    expect(nearestReasoningLevel('high', ['low', 'high'])).toBe('high');
  });

  it('不支持时选择距离最近的等级，同距取较低档', () => {
    expect(nearestReasoningLevel('medium', ['none', 'low', 'high'])).toBe(
      'low',
    );
    expect(nearestReasoningLevel('ultra', ['none', 'low', 'high'])).toBe(
      'high',
    );
  });

  it('未知当前值优先 medium，再回退首个可选项', () => {
    expect(nearestReasoningLevel('', ['low', 'medium', 'high'])).toBe('medium');
    expect(nearestReasoningLevel('', ['none', 'low'])).toBe('none');
  });
});

/**
 * ModelPicker：
 * 1. 加载守卫（流式期间弹窗失灵/崩溃修复）：
 *    - 打开弹窗只加载一次：父级在流式期间高频重渲染会不断产生新内联 load
 *      引用，组件必须只在 visible 置 true 时触发加载（此前 useEffect 依赖
 *      [visible, load]，每个 delta 重发 model.options + config.get 两个 RPC，
 *      model.options 服务端为秒级长任务，风暴下必超时 → 弹窗卡死）；
 *    - 关闭再打开重新加载；
 *    - 代次守卫：旧请求在关闭/重载后才 resolve 不得覆写最新状态。
 * 2. 两步确认（2026-10-18）：点模型/思考等级只改本地选择，不发回调、不关窗；
 *    点「确定」才按实际改动项各回调一次并关窗；取消/无改动点确定不写配置。
 */

import React from 'react';
import {StyleSheet} from 'react-native';
import {act, create, type ReactTestRenderer} from 'react-test-renderer';

import {ModelPicker, type ModelPickerData} from '../src/components/ModelPicker';
import {Colors} from '../src/components/theme';
import {useModelPreferencesStore} from '../src/store/modelPreferences';

beforeEach(() => {
  act(() => {
    useModelPreferencesStore.setState({favorites: [], defaultsByProfile: {}});
  });
});

const DATA: ModelPickerData = {
  models: {
    providers: [
      {slug: 'anthropic', name: 'Anthropic', is_current: true, models: ['m1', 'm2']},
    ],
    model: 'm1',
    provider: 'anthropic',
  },
  reasoning: 'medium',
};

function render(visible: boolean, load: () => Promise<ModelPickerData>) {
  let tree!: ReactTestRenderer;
  act(() => {
    tree = create(
      <ModelPicker
        profile="main"
        visible={visible}
        onClose={() => {}}
        load={load}
        onPick={() => {}}
        onPickReasoning={() => {}}
      />,
    );
  });
  return tree;
}

/** 让 pending 的 load promise 链走完（then/catch/finally 均在微任务里）。 */
async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('ModelPicker 加载守卫', () => {
  it('打开弹窗只加载一次，resolve 后渲染模型行', async () => {
    const load = jest.fn(() => Promise.resolve(DATA));
    const tree = render(true, load);
    expect(load).toHaveBeenCalledTimes(1);
    await flush();
    const texts = JSON.stringify(tree.toJSON());
    expect(texts).toContain('m1');
    expect(texts).toContain('Anthropic');
  });

  it('流式模拟：visible 期间反复以新内联 load 引用 rerender，不重新加载', async () => {
    const load = jest.fn(() => Promise.resolve(DATA));
    const tree = render(true, load);
    await flush();
    // 父级每 delta 重渲染 → 每次渲染都是新箭头函数（修复前每个都重触发加载）
    for (let i = 0; i < 5; i++) {
      act(() => {
        tree.update(
          <ModelPicker
        profile="main"
            visible={true}
            onClose={() => {}}
            load={() => Promise.resolve(DATA)}
            onPick={() => {}}
            onPickReasoning={() => {}}
          />,
        );
      });
    }
    await flush();
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('关闭再打开重新加载', async () => {
    const load = jest.fn(() => Promise.resolve(DATA));
    const tree = render(true, load);
    await flush();
    expect(load).toHaveBeenCalledTimes(1);
    act(() => {
      tree.update(
        <ModelPicker
        profile="main"
          visible={false}
          onClose={() => {}}
          load={load}
          onPick={() => {}}
          onPickReasoning={() => {}}
        />,
      );
    });
    act(() => {
      tree.update(
        <ModelPicker
        profile="main"
          visible={true}
          onClose={() => {}}
          load={load}
          onPick={() => {}}
          onPickReasoning={() => {}}
        />,
      );
    });
    await flush();
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('代次守卫：旧请求在关闭后才 resolve，不覆写重开后的新数据', async () => {
    let resolveStale!: (d: ModelPickerData) => void;
    const staleLoad = jest.fn(
      () => new Promise<ModelPickerData>(res => (resolveStale = res)),
    );
    const tree = render(true, staleLoad);
    // 未 resolve 时关闭弹窗（本次加载作废）
    act(() => {
      tree.update(
        <ModelPicker
        profile="main"
          visible={false}
          onClose={() => {}}
          load={staleLoad}
          onPick={() => {}}
          onPickReasoning={() => {}}
        />,
      );
    });
    // 重开：新 load 返回不同模型列表
    const fresh: ModelPickerData = {
      models: {
        providers: [
          {slug: 'openai', name: 'OpenAI', is_current: true, models: ['fresh-m']},
        ],
        model: 'fresh-m',
        provider: 'openai',
      },
      reasoning: 'high',
    };
    const freshLoad = jest.fn(() => Promise.resolve(fresh));
    act(() => {
      tree.update(
        <ModelPicker
        profile="main"
          visible={true}
          onClose={() => {}}
          load={freshLoad}
          onPick={() => {}}
          onPickReasoning={() => {}}
        />,
      );
    });
    await flush();
    // 旧请求此刻才 resolve —— 不得把过期数据盖回去
    const stale: ModelPickerData = {
      models: {
        providers: [
          {slug: 'old', name: 'Old', is_current: true, models: ['stale-m']},
        ],
        model: 'stale-m',
        provider: 'old',
      },
      reasoning: 'low',
    };
    act(() => {
      resolveStale(stale);
    });
    await flush();
    const texts = JSON.stringify(tree.toJSON());
    expect(texts).toContain('fresh-m');
    expect(texts).not.toContain('stale-m');
  });
});

// ─── 两步确认 ────────────────────────────────────────────────────

function renderInteractive(
  load: () => Promise<ModelPickerData> = jest.fn(() => Promise.resolve(DATA)),
) {
  const onClose = jest.fn();
  const onPick = jest.fn();
  const onPickReasoning = jest.fn();
  let tree!: ReactTestRenderer;
  act(() => {
    tree = create(
      <ModelPicker
        profile="main"
        visible
        onClose={onClose}
        load={load}
        onPick={onPick}
        onPickReasoning={onPickReasoning}
      />,
    );
  });
  return {tree, load, onClose, onPick, onPickReasoning};
}

function show(
  handles: ReturnType<typeof renderInteractive>,
  visible: boolean,
  load: () => Promise<ModelPickerData> = handles.load,
) {
  act(() => {
    handles.tree.update(
      <ModelPicker
        profile="main"
        visible={visible}
        onClose={handles.onClose}
        load={load}
        onPick={handles.onPick}
        onPickReasoning={handles.onPickReasoning}
      />,
    );
  });
}

/** 按 testID 取带 onPress 的按压节点（TouchableOpacity 组合节点）。 */
function pressable(tree: ReactTestRenderer, testID: string) {
  const matches = tree.root.findAll(
    n => n.props?.testID === testID && typeof n.props?.onPress === 'function',
  );
  expect(matches.length).toBeGreaterThan(0);
  return matches[0];
}

function press(tree: ReactTestRenderer, testID: string) {
  const node = pressable(tree, testID);
  act(() => node.props.onPress());
}

describe('ModelPicker 两步确认（确定才生效）', () => {
  it('点选模型只改选择：不发回调、不关窗、不立即写配置', async () => {
    const h = renderInteractive();
    await flush();
    press(h.tree, 'model-row-anthropic/m2');
    expect(h.onPick).not.toHaveBeenCalled();
    expect(h.onPickReasoning).not.toHaveBeenCalled();
    expect(h.onClose).not.toHaveBeenCalled();
  });

  it('点选思考等级只改选择：不发回调、不关窗', async () => {
    const h = renderInteractive();
    await flush();
    press(h.tree, 'reasoning-chip-high');
    expect(h.onPickReasoning).not.toHaveBeenCalled();
    expect(h.onClose).not.toHaveBeenCalled();
  });

  it('只改模型时确定：只下发模型、取消项不下发', async () => {
    const h = renderInteractive();
    await flush();
    press(h.tree, 'model-row-anthropic/m2');
    press(h.tree, 'model-picker-confirm');
    expect(h.onPick).toHaveBeenCalledTimes(1);
    expect(h.onPick).toHaveBeenCalledWith('m2', 'anthropic');
    expect(h.onPickReasoning).not.toHaveBeenCalled();
    expect(h.onClose).toHaveBeenCalledTimes(1);
  });

  it('同时改模型与思考等级：确定时各下发一次', async () => {
    const h = renderInteractive();
    await flush();
    press(h.tree, 'model-row-anthropic/m2');
    press(h.tree, 'reasoning-chip-high');
    press(h.tree, 'model-picker-confirm');
    expect(h.onPick).toHaveBeenCalledWith('m2', 'anthropic');
    expect(h.onPickReasoning).toHaveBeenCalledWith('high');
    expect(h.onClose).toHaveBeenCalledTimes(1);
  });

  it('无改动点确定：只关窗，不发任何写配置回调', async () => {
    const h = renderInteractive();
    await flush();
    press(h.tree, 'model-picker-confirm');
    expect(h.onPick).not.toHaveBeenCalled();
    expect(h.onPickReasoning).not.toHaveBeenCalled();
    expect(h.onClose).toHaveBeenCalledTimes(1);
  });

  it('点取消：不应用选择、只关窗', async () => {
    const h = renderInteractive();
    await flush();
    press(h.tree, 'model-row-anthropic/m2');
    press(h.tree, 'model-picker-cancel');
    expect(h.onPick).not.toHaveBeenCalled();
    expect(h.onPickReasoning).not.toHaveBeenCalled();
    expect(h.onClose).toHaveBeenCalledTimes(1);
  });

  it('关闭再打开：选择重置为服务端当前值，点确定不再下发', async () => {
    const load = jest.fn(() => Promise.resolve(DATA));
    const h = renderInteractive(load);
    await flush();
    press(h.tree, 'model-row-anthropic/m2');
    press(h.tree, 'model-picker-cancel');
    show(h, false);
    show(h, true, load);
    await flush();
    expect(load).toHaveBeenCalledTimes(2);
    press(h.tree, 'model-picker-confirm');
    expect(h.onPick).not.toHaveBeenCalled();
    expect(h.onPickReasoning).not.toHaveBeenCalled();
    expect(h.onClose).toHaveBeenCalledTimes(2); // 取消 1 + 确定 1
  });

  it('连点确定只应用一次', async () => {
    const h = renderInteractive();
    await flush();
    press(h.tree, 'model-row-anthropic/m2');
    press(h.tree, 'model-picker-confirm');
    press(h.tree, 'model-picker-confirm');
    expect(h.onPick).toHaveBeenCalledTimes(1);
    expect(h.onClose).toHaveBeenCalledTimes(1);
  });

  it('加载中确认按钮禁用，点了也不下发', () => {
    const load = jest.fn(() => new Promise<ModelPickerData>(() => {}));
    const h = renderInteractive(load);
    // jest 直接调 onPress 会绕过 disabled，故断言 prop
    expect(pressable(h.tree, 'model-picker-confirm').props.disabled).toBe(true);
    expect(pressable(h.tree, 'model-set-default').props.disabled).toBe(true);
    press(h.tree, 'model-picker-confirm');
    expect(h.onPick).not.toHaveBeenCalled();
    expect(h.onClose).not.toHaveBeenCalled();
  });
});


describe('ModelPicker 收藏、默认设置与模型能力', () => {
  const capabilityData: ModelPickerData = {
    models: {
      providers: [
        {
          slug: 'anthropic',
          name: 'Anthropic',
          is_current: true,
          models: ['m1', 'm2'],
          capabilities: {
            m2: {reasoning: true, reasoning_efforts: ['none', 'low', 'high']},
          },
        },
      ],
      model: 'm1',
      provider: 'anthropic',
    },
    reasoning: 'medium',
  };

  function count(tree: ReactTestRenderer, testID: string): number {
    return tree.root.findAll(
      node => node.props?.testID === testID && typeof node.props?.onPress === 'function',
    ).length;
  }

  it('思考等级固定在模型 ScrollView 外，默认设置位于 footer 而非列表顶部', async () => {
    const h = renderInteractive();
    await flush();
    const panel = h.tree.root.findAll(node => node.props?.testID === 'model-reasoning-panel')[0];
    const scroll = h.tree.root.findAll(node => node.props?.testID === 'model-options-scroll')[0];
    let current = panel;
    let nested = false;
    while (current.parent) {
      current = current.parent;
      if (current === scroll) {
        nested = true;
        break;
      }
    }
    expect(nested).toBe(false);

    const setDefault = pressable(h.tree, 'model-set-default');
    current = setDefault;
    nested = false;
    while (current.parent) {
      current = current.parent;
      if (current === scroll) {
        nested = true;
        break;
      }
    }
    expect(nested).toBe(false);
    expect(
      h.tree.root.findAll(node => node.props?.testID === 'model-default-summary').length,
    ).toBeGreaterThan(0);
  });

  it('星标收藏立即生成置顶分组，取消置顶收藏不发模型切换回调', async () => {
    const h = renderInteractive();
    await flush();
    press(h.tree, 'model-favorite-anthropic/m2');
    expect(useModelPreferencesStore.getState().favorites).toEqual([
      {provider: 'anthropic', model: 'm2'},
    ]);
    expect(count(h.tree, 'favorite-model-row-anthropic/m2')).toBeGreaterThan(0);
    expect(h.onPick).not.toHaveBeenCalled();
    expect(h.onClose).not.toHaveBeenCalled();

    press(h.tree, 'favorite-model-favorite-anthropic/m2');
    expect(useModelPreferencesStore.getState().favorites).toEqual([]);
    expect(count(h.tree, 'favorite-model-row-anthropic/m2')).toBe(0);
  });

  it('所选模型只显示声明的思考等级', async () => {
    const h = renderInteractive(() => Promise.resolve(capabilityData));
    await flush();
    expect(count(h.tree, 'reasoning-chip-medium')).toBeGreaterThan(0);
    expect(count(h.tree, 'reasoning-chip-ultra')).toBeGreaterThan(0);

    press(h.tree, 'model-row-anthropic/m2');
    expect(count(h.tree, 'reasoning-chip-medium')).toBe(0);
    expect(count(h.tree, 'reasoning-chip-ultra')).toBe(0);
    expect(count(h.tree, 'reasoning-chip-low')).toBeGreaterThan(0);
    expect(count(h.tree, 'reasoning-chip-high')).toBeGreaterThan(0);
  });

  it('新模型不支持当前等级时自动选最近档，确定提交有效组合', async () => {
    const limited = {
      ...capabilityData,
      models: {
        ...capabilityData.models,
        providers: [
          {
            ...capabilityData.models.providers[0],
            capabilities: {m2: {reasoning: true, reasoning_efforts: ['none', 'low']}},
          },
        ],
      },
    };
    const h = renderInteractive(() => Promise.resolve(limited));
    await flush();
    press(h.tree, 'model-row-anthropic/m2');
    press(h.tree, 'model-picker-confirm');
    expect(h.onPick).toHaveBeenCalledWith('m2', 'anthropic');
    expect(h.onPickReasoning).toHaveBeenCalledWith('low');
  });

  it('设为 profile 默认只写本地偏好，不应用当前会话、不关窗', async () => {
    const h = renderInteractive();
    await flush();
    press(h.tree, 'model-row-anthropic/m2');
    press(h.tree, 'reasoning-chip-high');
    press(h.tree, 'model-set-default');
    expect(useModelPreferencesStore.getState().defaultsByProfile.main).toEqual({
      provider: 'anthropic',
      model: 'm2',
      reasoning: 'high',
    });
    expect(h.onPick).not.toHaveBeenCalled();
    expect(h.onPickReasoning).not.toHaveBeenCalled();
    expect(h.onClose).not.toHaveBeenCalled();
    expect(JSON.stringify(h.tree.toJSON())).toContain('默认：m2 · high');
    const defaultFooter = h.tree.root.findAll(
      node => node.props?.testID === 'model-default-footer',
    )[0];
    expect(
      defaultFooter.props.children.map(
        (child: {props?: {testID?: string}}) => child.props?.testID,
      ),
    ).toEqual(['model-default-actions', 'model-default-summary']);
    const defaultActions = h.tree.root.findAll(
      node => node.props?.testID === 'model-default-actions',
    )[0];
    expect(
      defaultActions.props.children.map(
        (child: {props?: {testID?: string}}) => child.props?.testID,
      ),
    ).toEqual(['model-set-default', 'model-clear-default']);
    expect(JSON.stringify(h.tree.toJSON())).toContain('跟随 Profile 默认');
    const clearDefaultButton = pressable(h.tree, 'model-clear-default');
    expect(StyleSheet.flatten(clearDefaultButton.props.style)).toMatchObject({
      backgroundColor: Colors.card,
      borderColor: Colors.accent,
    });
    expect(
      StyleSheet.flatten(clearDefaultButton.props.children.props.style).color,
    ).toBe(Colors.accentDark);

    press(h.tree, 'model-clear-default');
    expect(useModelPreferencesStore.getState().defaultsByProfile.main).toBeUndefined();
    expect(count(h.tree, 'model-clear-default')).toBe(0);
    expect(JSON.stringify(h.tree.toJSON())).toContain('默认：跟随 Hermes profile 配置');
  });
});

import React from 'react';
import {TouchableOpacity} from 'react-native';
import {act, create, type ReactTestRenderer} from 'react-test-renderer';

import {ChatHeaderTitle} from '../src/components/ChatHeaderTitle';
import {_resetChatAggregators, useChatStore} from '../src/store/chat';

function press(tree: ReactTestRenderer, testID: string) {
  const node = tree.root
    .findAllByType(TouchableOpacity)
    .find(n => n.props.testID === testID);
  if (!node) {
    throw new Error(`找不到头部按钮：${testID}`);
  }
  act(() => node.props.onPress());
}

beforeEach(() => {
  _resetChatAggregators();
  useChatStore.setState({bySession: {}});
  useChatStore.getState().attach('live1', {
    messages: [],
    info: {
      model: 'model-x',
      reasoning_effort: 'high',
      usage: {context_used: 1200, context_max: 2000},
    },
    profile: 'main',
    storedSessionId: 'stored1',
    title: '当前标题',
  });
});

afterEach(() => {
  _resetChatAggregators();
  useChatStore.setState({bySession: {}});
});

it('标题和模型副标题分别触发重命名与模型切换', () => {
  const onPressTitle = jest.fn();
  const onPressModel = jest.fn();
  let tree!: ReactTestRenderer;
  act(() => {
    tree = create(
      <ChatHeaderTitle
        sessionId="live1"
        title="路由种子"
        onPressTitle={onPressTitle}
        onPressModel={onPressModel}
      />,
    );
  });

  expect(JSON.stringify(tree.toJSON())).toContain('当前标题');
  expect(JSON.stringify(tree.toJSON())).toContain('model-x · 1.2k/2k · high');
  press(tree, 'chat-header-title');
  press(tree, 'chat-header-model');
  expect(onPressTitle).toHaveBeenCalledTimes(1);
  expect(onPressModel).toHaveBeenCalledTimes(1);
  act(() => tree.unmount());
});

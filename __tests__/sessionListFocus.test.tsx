import React from 'react';
import {act, create, type ReactTestRenderer} from 'react-test-renderer';

import {SessionListScreen} from '../src/screens/SessionListScreen';
import {useSessionsStore} from '../src/store/sessions';

const mockFocusEffect = jest.fn();
const mockRefresh = jest.fn(async () => {});

jest.mock('@react-navigation/native', () => ({
  useFocusEffect: (callback: () => void) => mockFocusEffect(callback),
  useNavigation: () => ({navigate: jest.fn(), setOptions: jest.fn()}),
  useRoute: () => ({params: {profile: 'work'}}),
}));

jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({bottom: 0}),
}));

jest.mock('../src/panels/SessionListPanel', () => ({
  SessionListPanel: () => null,
  useProfileNickname: () => '工作助理',
}));

describe('SessionListScreen 重新聚焦刷新', () => {
  let tree: ReactTestRenderer | undefined;

  beforeEach(() => {
    mockFocusEffect.mockClear();
    mockRefresh.mockClear();
    useSessionsStore.setState({refresh: mockRefresh});
  });

  afterEach(() => {
    if (tree) {
      act(() => tree?.unmount());
    }
    tree = undefined;
  });

  it('返回会话列表时强制拉取权威列表，覆盖其他端新建会话', () => {
    act(() => {
      tree = create(<SessionListScreen />);
    });
    expect(mockFocusEffect).toHaveBeenCalledTimes(1);
    const onFocus = mockFocusEffect.mock.calls[0][0] as () => void;
    act(() => onFocus());
    expect(mockRefresh).toHaveBeenCalledWith('work', true);
  });
});

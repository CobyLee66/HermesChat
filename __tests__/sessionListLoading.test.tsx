import React from 'react';
import {ActivityIndicator, FlatList} from 'react-native';
import {act, create, type ReactTestRenderer} from 'react-test-renderer';

import {SessionListPanel} from '../src/panels/SessionListPanel';
import {useConnectionStore} from '../src/store/connection';
import {useProfilesStore} from '../src/store/profiles';
import {useSessionsStore} from '../src/store/sessions';

describe('会话列表加载指示器', () => {
  const originalRefresh = useSessionsStore.getState().refresh;
  let tree: ReactTestRenderer | undefined;

  beforeEach(() => {
    useSessionsStore.setState({
      byProfile: {main: []},
      loading: true,
      error: null,
      stale: false,
      refresh: jest.fn(async () => {}),
    });
    useConnectionStore.setState({state: 'disconnected'});
    useProfilesStore.setState({list: []});
  });

  afterEach(() => {
    if (tree) {
      act(() => tree?.unmount());
    }
    tree = undefined;
    useSessionsStore.setState({refresh: originalRefresh, loading: false});
  });

  it('保留下拉刷新指示器，不重复渲染空态蓝色转圈', () => {
    act(() => {
      tree = create(<SessionListPanel profile="main" onOpenSession={() => {}} />);
    });
    const list = tree!.root.findByType(FlatList);
    expect(list.props.refreshing).toBe(true);
    expect(list.props.ListEmptyComponent).toBeUndefined();
    expect(tree!.root.findAllByType(ActivityIndicator)).toHaveLength(0);
    expect(useSessionsStore.getState().refresh).toHaveBeenCalledWith('main', true);
  });
});

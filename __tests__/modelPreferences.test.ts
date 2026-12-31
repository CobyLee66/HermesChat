import AsyncStorage from '@react-native-async-storage/async-storage';

import {
  MODEL_PREFERENCES_STORAGE_KEY,
  emptyModelPreferences,
  parseModelPreferences,
  serializeModelPreferences,
  useModelPreferencesStore,
} from '../src/store/modelPreferences';

describe('模型偏好持久化', () => {
  beforeEach(async () => {
    await AsyncStorage.clear();
    useModelPreferencesStore.setState(emptyModelPreferences());
  });

  it('收藏按手动收藏顺序保存并去重，临时消失的模型不清空偏好', async () => {
    const store = useModelPreferencesStore.getState();
    store.toggleFavorite('openai', 'm1');
    store.toggleFavorite('anthropic', 'm2');
    expect(useModelPreferencesStore.getState().favorites).toEqual([
      { provider: 'openai', model: 'm1' },
      { provider: 'anthropic', model: 'm2' },
    ]);

    const raw = await AsyncStorage.getItem(MODEL_PREFERENCES_STORAGE_KEY);
    expect(parseModelPreferences(raw).favorites).toHaveLength(2);

    useModelPreferencesStore.getState().toggleFavorite('openai', 'm1');
    expect(useModelPreferencesStore.getState().favorites).toEqual([
      { provider: 'anthropic', model: 'm2' },
    ]);
  });

  it('各 profile 的默认模型与思考等级独立保存和清除', async () => {
    const store = useModelPreferencesStore.getState();
    store.setDefault('main', {
      provider: 'openai',
      model: 'm1',
      reasoning: 'high',
    });
    store.setDefault('work', {
      provider: 'anthropic',
      model: 'm2',
      reasoning: 'low',
    });

    const raw = await AsyncStorage.getItem(MODEL_PREFERENCES_STORAGE_KEY);
    const restored = parseModelPreferences(raw);
    expect(restored.defaultsByProfile.main).toEqual({
      provider: 'openai',
      model: 'm1',
      reasoning: 'high',
    });
    expect(restored.defaultsByProfile.work.reasoning).toBe('low');

    useModelPreferencesStore.getState().clearDefault('main');
    expect(
      useModelPreferencesStore.getState().defaultsByProfile.main,
    ).toBeUndefined();
    expect(
      useModelPreferencesStore.getState().defaultsByProfile.work,
    ).toBeDefined();
  });

  it('从存储恢复收藏与默认值', async () => {
    await AsyncStorage.setItem(
      MODEL_PREFERENCES_STORAGE_KEY,
      serializeModelPreferences({
        favorites: [{ provider: 'openai', model: 'm1' }],
        defaultsByProfile: {
          main: { provider: 'openai', model: 'm1', reasoning: 'medium' },
        },
      }),
    );
    await useModelPreferencesStore.getState().loadPersisted();
    expect(useModelPreferencesStore.getState().favorites).toHaveLength(1);
    expect(
      useModelPreferencesStore.getState().defaultsByProfile.main.reasoning,
    ).toBe('medium');
  });

  it('坏值逐项丢弃，损坏 JSON 回退空偏好', () => {
    const parsed = parseModelPreferences(
      JSON.stringify({
        favorites: [
          { provider: 'openai', model: 'm1' },
          { provider: 'openai', model: 'm1' },
          { provider: '', model: 'bad' },
          null,
        ],
        defaultsByProfile: {
          good: { provider: 'openai', model: 'm1', reasoning: 'high' },
          missingLevel: { provider: 'openai', model: 'm1' },
          bad: null,
        },
      }),
    );
    expect(parsed.favorites).toEqual([{ provider: 'openai', model: 'm1' }]);
    expect(Object.keys(parsed.defaultsByProfile)).toEqual(['good']);
    expect(parseModelPreferences('{bad json')).toEqual(emptyModelPreferences());
  });
});

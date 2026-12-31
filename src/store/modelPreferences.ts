import AsyncStorage from '@react-native-async-storage/async-storage';
import { create } from 'zustand';

import {
  modelIdentityKey,
  sameModelIdentity,
  type ModelIdentity,
  type ProfileModelDefault,
} from '../utils/modelOptions';

export const MODEL_PREFERENCES_STORAGE_KEY = 'hermes.modelPreferences.v1';

export interface ModelPreferencesData {
  favorites: ModelIdentity[];
  defaultsByProfile: Record<string, ProfileModelDefault>;
}

interface ModelPreferencesStore extends ModelPreferencesData {
  loadPersisted(): Promise<void>;
  toggleFavorite(provider: string, model: string): void;
  setDefault(profile: string, selection: ProfileModelDefault): void;
  clearDefault(profile: string): void;
}

export function emptyModelPreferences(): ModelPreferencesData {
  return { favorites: [], defaultsByProfile: {} };
}

function identityFrom(value: unknown): ModelIdentity | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  const row = value as Record<string, unknown>;
  return typeof row.provider === 'string' &&
    row.provider.length > 0 &&
    typeof row.model === 'string' &&
    row.model.length > 0
    ? { provider: row.provider, model: row.model }
    : null;
}

export function parseModelPreferences(
  raw: string | null,
): ModelPreferencesData {
  if (!raw) {
    return emptyModelPreferences();
  }
  try {
    const value = JSON.parse(raw) as unknown;
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return emptyModelPreferences();
    }
    const record = value as Record<string, unknown>;
    const favorites: ModelIdentity[] = [];
    const seen = new Set<string>();
    if (Array.isArray(record.favorites)) {
      for (const entry of record.favorites) {
        const identity = identityFrom(entry);
        if (!identity) {
          continue;
        }
        const key = modelIdentityKey(identity.provider, identity.model);
        if (!seen.has(key)) {
          seen.add(key);
          favorites.push(identity);
        }
      }
    }
    const defaultsByProfile: Record<string, ProfileModelDefault> = {};
    if (
      record.defaultsByProfile &&
      typeof record.defaultsByProfile === 'object' &&
      !Array.isArray(record.defaultsByProfile)
    ) {
      for (const [profile, entry] of Object.entries(
        record.defaultsByProfile as Record<string, unknown>,
      )) {
        const identity = identityFrom(entry);
        const reasoning = (entry as Record<string, unknown>)?.reasoning;
        if (
          profile &&
          identity &&
          typeof reasoning === 'string' &&
          reasoning.length > 0
        ) {
          defaultsByProfile[profile] = { ...identity, reasoning };
        }
      }
    }
    return { favorites, defaultsByProfile };
  } catch {
    return emptyModelPreferences();
  }
}

export function serializeModelPreferences(data: ModelPreferencesData): string {
  return JSON.stringify(data);
}

function persist(data: ModelPreferencesData): void {
  AsyncStorage.setItem(
    MODEL_PREFERENCES_STORAGE_KEY,
    serializeModelPreferences(data),
  ).catch(() => {});
}

export const useModelPreferencesStore = create<ModelPreferencesStore>(
  (set, get) => ({
    ...emptyModelPreferences(),

    async loadPersisted() {
      try {
        const raw = await AsyncStorage.getItem(MODEL_PREFERENCES_STORAGE_KEY);
        set(parseModelPreferences(raw));
      } catch {
        // 本地偏好不可读时使用空配置，不阻断连接与会话创建。
      }
    },

    toggleFavorite(provider, model) {
      const identity = { provider, model };
      const exists = get().favorites.some(row =>
        sameModelIdentity(row, identity),
      );
      const favorites = exists
        ? get().favorites.filter(row => !sameModelIdentity(row, identity))
        : [...get().favorites, identity];
      set({ favorites });
      persist({ favorites, defaultsByProfile: get().defaultsByProfile });
    },

    setDefault(profile, selection) {
      const defaultsByProfile = {
        ...get().defaultsByProfile,
        [profile]: selection,
      };
      set({ defaultsByProfile });
      persist({ favorites: get().favorites, defaultsByProfile });
    },

    clearDefault(profile) {
      if (!get().defaultsByProfile[profile]) {
        return;
      }
      const defaultsByProfile = { ...get().defaultsByProfile };
      delete defaultsByProfile[profile];
      set({ defaultsByProfile });
      persist({ favorites: get().favorites, defaultsByProfile });
    },
  }),
);

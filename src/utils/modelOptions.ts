import { REASONING_LEVELS } from '../rpc/slash';
import type { ModelOptionsResult, ModelProviderRow } from '../rpc/types';

export interface ModelIdentity {
  model: string;
  provider: string;
}

export interface ProfileModelDefault extends ModelIdentity {
  reasoning: string;
}

export function modelIdentityKey(provider: string, model: string): string {
  return `${provider}::${model}`;
}

export function sameModelIdentity(a: ModelIdentity, b: ModelIdentity): boolean {
  return a.provider === b.provider && a.model === b.model;
}

function providerMatches(row: ModelProviderRow, provider: string): boolean {
  const expected = provider.toLowerCase();
  return [row.slug, row.name, ...(row.aliases ?? [])].some(
    value => typeof value === 'string' && value.toLowerCase() === expected,
  );
}

/**
 * capabilities 未声明等级时沿用完整阶梯；一旦服务端明确给出列表，只展示
 * 该模型接受的值。新协议等级原样保留，避免旧客户端词典把新能力过滤掉。
 */
export function supportedReasoningLevels(
  options: ModelOptionsResult,
  provider: string,
  model: string,
): string[] {
  const row = options.providers.find(p => providerMatches(p, provider));
  const capabilities = row?.capabilities?.[model];
  if (!capabilities) {
    return [...REASONING_LEVELS];
  }
  if (capabilities.reasoning === false) {
    return ['none'];
  }

  const declared = Array.isArray(capabilities.reasoning_efforts)
    ? capabilities.reasoning_efforts.filter(
        (level): level is string =>
          typeof level === 'string' && level.length > 0,
      )
    : [];
  let levels =
    declared.length > 0
      ? [
          ...REASONING_LEVELS.filter(level => declared.includes(level)),
          ...declared.filter(
            level => !(REASONING_LEVELS as readonly string[]).includes(level),
          ),
        ]
      : [...REASONING_LEVELS];
  if (capabilities.can_disable_reasoning === false) {
    levels = levels.filter(level => level !== 'none');
  }
  return levels.length > 0 ? levels : ['none'];
}

/** 换模型后保留原等级；不支持时选距离最近的一档。 */
export function nearestReasoningLevel(
  current: string,
  levels: readonly string[],
): string {
  if (levels.includes(current)) {
    return current;
  }
  if (levels.includes('medium')) {
    const currentIndex = (REASONING_LEVELS as readonly string[]).indexOf(
      current,
    );
    if (currentIndex < 0) {
      return 'medium';
    }
  }
  const currentIndex = (REASONING_LEVELS as readonly string[]).indexOf(current);
  if (currentIndex < 0 || levels.length === 0) {
    return levels[0] ?? current;
  }
  return levels.reduce((nearest, level) => {
    const levelIndex = (REASONING_LEVELS as readonly string[]).indexOf(level);
    const nearestIndex = (REASONING_LEVELS as readonly string[]).indexOf(
      nearest,
    );
    if (levelIndex < 0) {
      return nearest;
    }
    if (nearestIndex < 0) {
      return level;
    }
    return Math.abs(levelIndex - currentIndex) <
      Math.abs(nearestIndex - currentIndex)
      ? level
      : nearest;
  }, levels[0]);
}

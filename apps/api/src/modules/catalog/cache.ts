/**
 * Search result cache (Redis). Keys include a catalog version number; any change to prices, stock or
 * product status bumps the version, so cached results can never show stock or prices older than the
 * last change (INC-2 "stale stock" fix). Product detail pages and checkout never use this cache: they
 * always read live stock and prices. If Redis is unavailable the cache is simply skipped.
 */
import { env, redisEnabled } from '../../config/env.js';
import { getRedis } from '../../lib/redis.js';
import { logger } from '../../lib/logger.js';

let localVersion = 0;
const VERSION_KEY = 'catalog:version';
const usable = () => redisEnabled && env.SEARCH_CACHE_SECONDS > 0 && ['ready', 'connect', 'connecting'].includes(getRedis().status);

export async function bumpCatalogVersion() {
  localVersion++;
  if (!usable()) return;
  try {
    await getRedis().incr(VERSION_KEY);
  } catch (err) {
    logger.warn({ err: (err as Error).message }, 'could not bump catalog version');
  }
}

async function version(): Promise<string> {
  if (!usable()) return `l${localVersion}`;
  return (await getRedis().get(VERSION_KEY)) ?? '0';
}

/** Returns the cached value for `key` at the current catalog version, or computes and stores it. */
export async function cached<T>(key: string, compute: () => Promise<T>): Promise<{ value: T; hit: boolean }> {
  if (!usable()) return { value: await compute(), hit: false };
  try {
    const fullKey = `search:v${await version()}:${key}`;
    const hit = await getRedis().get(fullKey);
    if (hit) return { value: JSON.parse(hit) as T, hit: true };
    const value = await compute();
    await getRedis().set(fullKey, JSON.stringify(value), 'EX', env.SEARCH_CACHE_SECONDS);
    return { value, hit: false };
  } catch (err) {
    logger.warn({ err: (err as Error).message }, 'search cache unavailable');
    return { value: await compute(), hit: false };
  }
}

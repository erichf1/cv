import { normalizeBaseUrl } from '../../utils/aiBaseUrl';

export function normalizeTrustedProxyUrl(value: string | undefined, upstream: string): string | undefined {
  if (!value?.trim()) return undefined;
  try {
    const url = new URL(value);
    const isLoopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopback)) return undefined;
    if (url.username || url.password || url.search || url.hash || url.hostname === upstream) return undefined;
    return normalizeBaseUrl(url.origin + url.pathname);
  } catch {
    return undefined;
  }
}

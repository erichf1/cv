import { normalizeBaseUrl } from '../../utils/aiBaseUrl';

export const TRUSTED_PROXY_TOKEN_HEADER = 'X-CV-Proxy-Token';

export interface TrustedProxy {
  baseUrl: string;
  token?: string;
}

export function getTrustedProxyHeaders(
  baseUrl: string,
  proxy: TrustedProxy | undefined,
  providerHeaders: Record<string, string>,
): Record<string, string> {
  if (proxy?.baseUrl !== baseUrl || !proxy.token) return providerHeaders;
  const headers: Record<string, string> = { ...providerHeaders, [TRUSTED_PROXY_TOKEN_HEADER]: proxy.token };
  delete headers['User-Agent'];
  return headers;
}

export async function isTrustedProxyAuthFailure(response: Response): Promise<boolean> {
  const data = await response.json().catch(() => null);
  return data?.error?.code === 'proxy_auth_failed';
}

export function redactTrustedProxyToken(text: string, proxy?: TrustedProxy): string {
  return proxy?.token ? text.replaceAll(proxy.token, '***') : text;
}

export function normalizeTrustedProxyUrl(value: string | undefined, upstream: string): string | undefined {
  if (!value?.trim()) return undefined;
  try {
    const url = new URL(value);
    const isLoopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopback)) return undefined;
    if (url.username || url.password || url.href.includes('?') || url.href.includes('#') ||
        url.hostname.replace(/\.$/, '') === upstream) return undefined;
    return normalizeBaseUrl(url.origin + url.pathname);
  } catch {
    return undefined;
  }
}

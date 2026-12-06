import { assertPublicUrl, BlockedUrlError } from '@newsroom/contracts/security/url-guard';
import { isIP } from 'node:net';

import { AdapterError } from './http.js';
import { DEFAULT_ADAPTER_SCRIPT, runJsonCommand } from './spawn.js';

function normalizeHost(value) {
  return String(value || '').trim().toLowerCase().replace(/\.$/, '');
}

/**
 * Build the set of hosts exempt from the public-address check. Only plain
 * hostnames are kept: IP literals and wildcard or empty entries are dropped,
 * so the allowlist can never open an address such as 169.254.169.254.
 */
export function parseAllowedHosts(value) {
  const entries = Array.isArray(value) ? value : String(value || '').split(',');
  const hosts = new Set();
  for (const entry of entries) {
    const host = normalizeHost(entry);
    if (!host || isIP(host) || !/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/.test(host)) continue;
    hosts.add(host);
  }
  return hosts;
}

/**
 * True only for an http(s) URL whose host exactly matches the allowlist.
 */
function isAllowlisted(target, allowedHosts) {
  if (!allowedHosts.size) return false;
  let parsed;
  try {
    parsed = new URL(target);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  if (parsed.username || parsed.password) return false;
  return allowedHosts.has(normalizeHost(parsed.hostname));
}

/**
 * ArticleExtractorPort backed by trafilatura (local Python). The CLI fetches
 * the URL and returns main text plus metadata, which the core validates
 * before drafting.
 */
export class TrafilaturaArticleExtractor {
  constructor({
    pythonBin = 'python3',
    scriptPath = DEFAULT_ADAPTER_SCRIPT,
    timeoutMs = 60_000,
    runCommand = runJsonCommand,
    resolver = null,
    allowedHosts = [],
  } = {}) {
    this.pythonBin = pythonBin;
    this.scriptPath = scriptPath;
    this.timeoutMs = Math.max(1, Number(timeoutMs) || 60_000);
    this.runCommand = runCommand;
    this.resolver = resolver;
    // Hosts exempt from the SSRF guard, for offline test fixtures only.
    // Empty by default; set through ARTICLE_EXTRACT_ALLOWED_HOSTS.
    this.allowedHosts = parseAllowedHosts(allowedHosts);
  }

  async extract({ url = '' } = {}) {
    const target = String(url || '').trim();
    if (!target) throw new AdapterError('extract_url_missing', 'Article URL is required', { statusCode: 400 });
    if (!isAllowlisted(target, this.allowedHosts)) {
      try {
        await assertPublicUrl(target, this.resolver ? { resolver: this.resolver } : undefined);
      } catch (error) {
        if (error instanceof BlockedUrlError) {
          throw new AdapterError('extract_url_blocked', 'Article URL is not a public http(s) destination', { statusCode: 400 });
        }
        throw error;
      }
    }
    const article = await this.runCommand({
      pythonBin: this.pythonBin,
      scriptPath: this.scriptPath,
      args: ['extract', target],
      timeoutMs: this.timeoutMs,
    });
    if (!article || !article.main_content) {
      throw new AdapterError('trafilatura_empty_content', 'trafilatura returned no article body');
    }
    return { article, data: article, url: target, extractor: 'trafilatura' };
  }
}

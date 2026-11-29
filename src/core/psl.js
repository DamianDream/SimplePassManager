/**
 * Public Suffix List & Registrable Domain (eTLD+1) Utilities
 * Powered by tldts for bulletproof domain and sub-domain isolation.
 * Prevents phishing by distinguishing between true domains and deceptive prefixes.
 */

import { getDomain } from 'tldts';
import { isLocalOrPrivateHost } from './domain.js';

/**
 * Returns the effective top-level domain plus one (eTLD+1), aka registrable domain.
 * E.g., 'gist.github.com' -> 'github.com'
 * E.g., 'amazon.co.uk' -> 'amazon.co.uk'
 * E.g., 'github.phish-login.io' -> 'phish-login.io'
 * E.g., 'evil.vercel.app' -> 'evil.vercel.app' (private suffixes are respected)
 * For localhost, 127.0.0.1, or private IPs -> returns the clean host (e.g. '192.168.0.104' or 'localhost').
 */
export function getRegistrableDomain(hostOrUrl) {
  if (!hostOrUrl || typeof hostOrUrl !== 'string') return '';
  // URL parser (not string splitting) so userinfo like https://github.com:x@evil.com resolves to evil.com
  const raw = hostOrUrl.trim().toLowerCase();
  let clean = '';
  try {
    clean = new URL(/^[a-z][a-z0-9+.-]*:\/\//.test(raw) ? raw : `http://${raw}`).hostname.replace(/^www\./, '');
  } catch (_) {
    return '';
  }

  if (!clean) return '';

  if (isLocalOrPrivateHost(clean)) {
    return clean;
  }

  // Private suffixes (github.io, vercel.app, ...) isolate tenants of shared hosting from each other
  const domain = getDomain(clean, { allowPrivateDomains: true });
  return domain ? domain.toLowerCase() : clean;
}

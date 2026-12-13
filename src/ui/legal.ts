import { ft } from '../fight/strings';

/**
 * Links to the three policy pages in public/ (Terms, Privacy, Refunds). They open in a new tab so
 * the game keeps running. Used by the title card, the shop and the bottom of the Settings tab.
 */
export function legalLinks(cls = 'legal-links'): string {
  const a = (href: string, key: 'terms' | 'privacy' | 'refunds') =>
    `<a href="${href}" target="_blank" rel="noopener">${ft(key)}</a>`;
  return `<p class="${cls}">${a('terms.html', 'terms')} · ${a('privacy.html', 'privacy')} · ${a('refunds.html', 'refunds')}</p>`;
}

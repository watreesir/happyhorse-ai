import Script from 'next/script';

/**
 * Self-hosted Plausible (plausible.disney-sora.ai).
 *
 * Loaded once from the root layout, and only on the production domain:
 * - server side: skipped outside `next build`/`next start` and on Vercel
 *   preview/development deployments;
 * - client side: the loader only runs when the hostname is the production
 *   domain, so *.vercel.app URLs of a production deployment are not counted.
 */
// The site is served on www (apex redirects); both count as production.
export const PLAUSIBLE_PRODUCTION_HOSTNAMES = [
  'happyhorse-ai.app',
  'www.happyhorse-ai.app',
];
export const PLAUSIBLE_SCRIPT_SRC =
  'https://plausible.disney-sora.ai/js/pa-Wfap76pf4mor742VSbwSX.js';

export function isPlausibleEnabledOnServer() {
  if (process.env.NODE_ENV !== 'production') return false;
  const vercelEnv = process.env.VERCEL_ENV;
  if (vercelEnv && vercelEnv !== 'production') return false;
  return true;
}

export function PlausibleAnalytics() {
  if (!isPlausibleEnabledOnServer()) return null;

  const hostnames = JSON.stringify(PLAUSIBLE_PRODUCTION_HOSTNAMES);
  const src = JSON.stringify(PLAUSIBLE_SCRIPT_SRC);

  return (
    <Script
      id="plausible-analytics"
      strategy="afterInteractive"
      dangerouslySetInnerHTML={{
        __html: `(function(){
  if (${hostnames}.indexOf(window.location.hostname) === -1) return;
  if (document.querySelector('script[data-plausible-loader]')) return;
  var s = document.createElement('script');
  s.async = true;
  s.src = ${src};
  s.setAttribute('data-plausible-loader', '');
  document.head.appendChild(s);
  window.plausible=window.plausible||function(){(plausible.q=plausible.q||[]).push(arguments)},plausible.init=plausible.init||function(i){plausible.o=i||{}};
  plausible.init();
})();`,
      }}
    />
  );
}

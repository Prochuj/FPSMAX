// Visit stats in PostHog (EU), without cookies or browser storage. Needs "Cookieless tracking"
// switched on in the PostHog project, which drops these events otherwise.
if (/^fpsmax-app\.(web\.app|firebaseapp\.com)$/.test(location.hostname)) {
  const s = document.createElement('script');
  s.src = 'https://eu-assets.i.posthog.com/static/array.js';
  s.crossOrigin = 'anonymous';
  s.onload = () => {
    // the project token is public by design: it can only send events
    window.posthog.init('phc_DTFWIUuzJuYmCPfyLvuZTMitES8Fe9yb7VWF7LZGcei', {
      api_host: 'https://eu.i.posthog.com',
      defaults: '2026-08-30',
      cookieless_mode: 'always',
      // the project is shared with another app that has these switched on
      disable_session_recording: true,
      disable_surveys: true,
      capture_exceptions: false,
      capture_heatmaps: false,
      advanced_disable_flags: true,
    });
  };
  document.head.append(s);

  document.querySelectorAll('a[download]').forEach(a => a.addEventListener('click', () => {
    window.posthog?.capture?.('fpsmax_download_clicked', { placement: a.closest('footer') ? 'footer' : 'hero' });
  }));
}

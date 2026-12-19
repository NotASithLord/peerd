// @ts-check
import { afterStaticShellPaint, startVaultShell } from '../sidepanel/vault-shell.js';

document.documentElement.dataset.peerdBootModule = 'evaluated';
// why: Set before the shell paints, so a new tab never flashes the old colors.
if (new URLSearchParams(location.search).get('shell') === 'browser') document.documentElement.dataset.shell = 'browser';
afterStaticShellPaint(() => {
  startVaultShell({
    portName: 'home',
    allowLocked: true,
    // Discover, Library, and New tab open without unlocking; onboarding or
    // in-place unlock prompts mount inside home.js when needed.
    appSelector: '.home-shell, .options-gate',
    loadApplication: async () => {
      const app = await import('./home.js');
      return app.startHome;
    },
  });
});

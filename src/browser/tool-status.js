import { repoSlug } from '../github/repo.js';
import { repoSecuritySettingsUrl } from './selectors.js';

// Stay in the authenticated page's origin. Never follow a redirect or
// navigate a borrowed tab to inspect the CodeQL status link.
export async function toolStatus(session, repo) {
  if ((await session.commander.getUrl()) !== repoSecuritySettingsUrl(repo)) {
    return [];
  }
  return session.commander.evaluate({
    args: [repoSlug(repo)],
    fn: async (slug) => {
      const links = new Set();
      const results = [];
      for (const anchor of document.querySelectorAll('a[href]')) {
        const url = new globalThis.URL(
          anchor.getAttribute('href'),
          'https://github.com'
        );
        if (
          url.origin === 'https://github.com' &&
          url.pathname.startsWith(`/${slug}/security/code-scanning/`) &&
          /tool[-_]status|tools\/codeql/i.test(url.pathname)
        ) {
          url.hash = '';
          links.add(url.href);
        }
      }
      for (const url of links) {
        const response = await fetch(url, {
          redirect: 'error',
          mode: 'same-origin',
        });
        if (!response.ok) {
          continue;
        }
        const page = new globalThis.DOMParser().parseFromString(
          await response.text(),
          'text/html'
        );
        parseLinks(page, url);
      }
      function workflowName(path) {
        return path && !path.includes('/') ? `.github/workflows/${path}` : path;
      }
      function parseLinks(page, url) {
        for (const anchor of page.querySelectorAll('a[href]')) {
          const link = new globalThis.URL(anchor.getAttribute('href'), url);
          if (
            link.origin !== 'https://github.com' ||
            !link.pathname.startsWith(`/${slug}/`)
          ) {
            continue;
          }
          const href = link.pathname;
          const path =
            href.match(/\.github\/workflows\/[\w.-]+\.ya?ml/)?.[0] ??
            anchor.textContent.trim().match(/^[\w.-]+\.ya?ml$/)?.[0];
          const runId = Number(href.match(/\/actions\/runs\/(\d+)/)?.[1]);
          if (!path && !runId) {
            continue;
          }
          const text =
            anchor.closest('tr,li,.Box-row')?.textContent ??
            page.body.textContent;
          results.push({
            url,
            workflow: workflowName(path),
            runId: Number.isSafeInteger(runId) ? runId : undefined,
            status: /workflow runs failing/i.test(text)
              ? 'Workflow runs failing'
              : 'unknown',
          });
        }
      }
      return results;
    },
  });
}

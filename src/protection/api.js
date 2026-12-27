import { setTimeout as sleep } from 'node:timers/promises';
import { CliError, EXIT_CODES } from '../exit-codes.js';
import { redactLine } from '../github/discovery.js';
import { confirmUntil, VERIFICATION_TIMEOUT_MS } from '../verification.js';
import { bounded } from './deadline.js';
import { repoPath } from '../github/rest.js';

export class ProtectionApiError extends CliError {
  constructor(response, path) {
    const { detail, limited } = responseDetails(response);
    const org = path.startsWith('/orgs/');
    const permission = org
      ? 'Organization rulesets need org admin access and admin:org scope. A 404 can hide missing permissions; run gh auth refresh -s admin:org or inspect organization Settings > Rules with your browser session.'
      : 'Repository rulesets and branch protection need repository Administration write permission (repository admin; repo scope for private repositories).';
    const capability =
      !limited &&
      org &&
      [403, 422].includes(response.status) &&
      /upgrade|GitHub Team|\bplan\b/i.test(detail);
    const scopeFailure =
      !limited && !capability && [401, 403, 404].includes(response.status);
    const hint = limited
      ? 'Rate limited. Wait for the GitHub rate limit to reset.'
      : capability
        ? 'Organization rulesets require a plan upgrade. Select --per-repository explicitly for local rulesets.'
        : scopeFailure
          ? permission
          : '';
    super(
      `GitHub HTTP ${response.status} for ${path}: ${detail}. ${hint}`,
      scopeFailure ? EXIT_CODES.AUTH : EXIT_CODES.FAILURE
    );
    this.status = response.status;
    if (capability) {
      this.capability = 'organization-rulesets';
    }
    this.unavailable =
      [403, 404].includes(response.status) ||
      (response.status === 422 &&
        /upgrade|plan|not available|not supported|not enabled/i.test(detail));
    if (limited) {
      this.rateLimited = true;
      this.unavailable = false;
    }
  }
}

export class ProtectionApi {
  constructor({
    rest,
    log,
    signal,
    verificationTimeout = VERIFICATION_TIMEOUT_MS,
    requestTimeout = VERIFICATION_TIMEOUT_MS,
  }) {
    if (!Number.isFinite(verificationTimeout) || verificationTimeout < 0) {
      throw new CliError(
        'Verification timeout must be a finite nonnegative duration.',
        EXIT_CODES.USAGE
      );
    }
    this.signal = signal;
    this.verificationTimeout = verificationTimeout;
    this.requestTimeout = requestTimeout;
    if (!Number.isFinite(requestTimeout) || requestTimeout <= 0) {
      throw new CliError(
        'Request timeout must be positive and finite.',
        EXIT_CODES.USAGE
      );
    }
    this.rest = rest;
    this.log = log;
  }

  verify(read, accept, description) {
    const timeout = this.verificationTimeout;
    // Zero means a single immediate read, still bounded if the adapter stalls.
    return bounded(this.signal, timeout || 50, description, (signal) =>
      confirmUntil({
        read: () => read(signal),
        accept,
        timeout,
        description,
        sleep: (ms) => sleep(ms, undefined, { signal }),
      })
    );
  }

  // One deadline covers all pages and details of a reconciliation.
  reconcile(read) {
    return bounded(
      this.signal,
      this.requestTimeout,
      'mutation reconciliation',
      (signal) => read(new ProtectionApi({ ...this, signal }))
    );
  }

  async send(path, options = {}, allowNotFound = false) {
    if (!this.rest?.hasToken) {
      throw new CliError(
        'Branch protection requires an API token. Sign in with gh auth login or pass --token.',
        EXIT_CODES.AUTH
      );
    }
    this.log?.debug(`${options.method ?? 'GET'} ${path}`);
    const response = await bounded(
      options.signal ?? this.signal,
      this.requestTimeout,
      path,
      (signal) => this.rest.send(path, { ...options, signal })
    ).catch((error) => {
      if (error instanceof CliError) {
        throw error;
      }
      // Arbitrary adapter errors can contain credentials or whole requests.
      throw new CliError(`GitHub transport failed for ${path}.`);
    });
    if (allowNotFound && response.status === 404) {
      return null;
    }
    if (!response.ok) {
      throw new ProtectionApiError(response, path);
    }
    return response.body;
  }

  async graphql(query, variables) {
    const result = await this.send('/graphql', {
      method: 'POST',
      body: { query, variables },
    });
    if (result?.errors?.length || !result?.data) {
      const denied = result?.errors?.some((error) =>
        ['FORBIDDEN', 'UNAUTHORIZED', 'NOT_FOUND'].includes(error.type)
      );
      throw new CliError(
        `GitHub GraphQL: ${redactLine(result?.errors?.[0]?.message ?? 'missing data')}`,
        denied ? EXIT_CODES.AUTH : EXIT_CODES.FAILURE
      );
    }
    return result.data;
  }

  async pages(path, signal) {
    const result = [];
    const seen = new Set();
    const fullPages = new Set();
    const repositories = new Set();
    for (let page = 1; ; page++) {
      const batch = await this.send(
        `${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`,
        { signal }
      );
      if (!Array.isArray(batch)) {
        throw new CliError(`Unexpected GitHub list response for ${path}.`);
      }
      if (batch.length >= 100) {
        const key = JSON.stringify(batch);
        if (fullPages.has(key)) {
          throw new CliError(`Repeated page in GitHub list for ${path}.`);
        }
        fullPages.add(key);
      }
      for (const item of batch) {
        if (item.full_name) {
          const name = item.full_name.toLowerCase();
          if (repositories.has(name)) {
            throw new CliError(
              `Duplicate repository in GitHub list for ${path}.`
            );
          }
          repositories.add(name);
        }
        const key = item.id ?? item.full_name ?? item.name;
        if (key !== undefined && seen.has(key)) {
          throw new CliError(`Duplicate identity in GitHub list for ${path}.`);
        }
        seen.add(key);
      }
      result.push(...batch);
      if (batch.length < 100) {
        return result;
      }
    }
  }

  base(scope) {
    return scope.org
      ? `/orgs/${encodeURIComponent(scope.org)}/rulesets`
      : `${repoPath(scope.repo)}/rulesets`;
  }

  async rulesets(scope) {
    const base = this.base(scope);
    const summaries = await this.pages(
      `${base}${scope.org ? '' : '?includes_parents=true'}`
    );
    const details = [];
    for (const summary of summaries) {
      if (!Number.isSafeInteger(summary.id)) {
        throw new CliError('Missing ruleset identity.');
      }
      const rule = await this.send(
        `${base}/${summary.id}${scope.org ? '' : '?includes_parents=true'}`
      );
      if (
        rule?.id !== summary.id ||
        rule.name !== summary.name ||
        rule.source !== summary.source ||
        rule.source_type !== summary.source_type
      ) {
        throw new CliError('Inconsistent GitHub ruleset detail.');
      }
      details.push(rule);
    }
    return details;
  }

  async repositories(target) {
    if (target.repo) {
      return [await this.send(repoPath(target.repo))];
    }
    if (target.org) {
      return this.pages(
        `/orgs/${encodeURIComponent(target.org)}/repos?type=all`
      );
    }
    const publicRepos = await this.pages(
      `/users/${encodeURIComponent(target.user)}/repos?type=owner`
    );
    // GitHub's users/{user}/repos endpoint lists only public repositories.
    const identity = await this.send('/user');
    if (identity.login.toLowerCase() !== target.user.toLowerCase()) {
      return publicRepos;
    }
    const owned = await this.pages(
      '/user/repos?affiliation=owner&visibility=all'
    );
    return [
      ...new Map(
        [...publicRepos, ...owned].map((repo) => [repo.full_name, repo])
      ).values(),
    ];
  }

  branches(repo) {
    return this.pages(`${repoPath(repo)}/branches`);
  }
}

function responseDetails(response) {
  const detail = redactLine(
    String(response.body?.message ?? 'Request failed')
  ).slice(0, 500);
  const limited =
    response.status === 429 ||
    (response.status === 403 &&
      (response.remaining === '0' ||
        response.retryAfter ||
        /rate limit|abuse/i.test(detail)));
  return { detail, limited };
}

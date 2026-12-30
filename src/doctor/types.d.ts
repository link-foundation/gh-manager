import type {
  BranchRulesFinding,
  PagesStatus,
  Repository,
  RulesetDriftPlan,
  RulesetDriftResult,
  ScopedRulesetDocument,
  SecurityResult,
  WorkflowStep,
} from '../index.d.ts';

export interface DoctorSecretStep extends Pick<
  WorkflowStep,
  'name' | 'number' | 'conclusion'
> {
  condition?: string;
}
export interface DoctorSecretRun {
  runId: number;
  runUrl: string;
  runAttempt?: number;
  sha: string;
  commitUrl: string;
  branch: string;
  event?: string;
  job: string;
  jobId: number;
  jobUrl: string;
  jobCondition?: string;
  pushBranches?: string[];
  guard: DoctorSecretStep;
  inventory?: DoctorSecretStep;
  audit?: DoctorSecretStep;
  signal?: 'missing-secret' | 'rejected';
  logLine?: number;
  coverage:
    | 'configuration-failed'
    | 'authentication-failed'
    | 'inventory-only'
    | 'audit-passed'
    | 'audit-failed'
    | 'unknown';
}

export interface DoctorSecretCheck {
  workflow: string;
  line: number;
  name: string;
  jobKey: string;
  defaultRun: DoctorSecretRun;
  pullRequest?: DoctorSecretRun & { pullNumber: number };
  tip: { sha: string; commitUrl: string; checkRuns: number | null } | null;
  current?:
    | 'missing'
    | 'inaccessible'
    | 'present-but-unavailable'
    | 'present-but-rejected';
  scopes?: Partial<
    Record<
      'environment' | 'repository' | 'inherited' | 'organization',
      'missing' | 'inaccessible' | 'present'
    >
  >;
}

export interface DoctorEvidence {
  kind: 'file' | 'log';
  file?: string;
  runId?: number;
  runUrl?: string;
  jobId?: number;
  job?: string;
  jobAttempt?: number | null;
  sha?: string | null;
  source?: 'job-log';
  line: number;
  text: string;
}
export interface DoctorFinding {
  setting: string;
  context?: string;
  current: string;
  required: string;
  evidence: DoctorEvidence[];
  fixable: boolean;
  resolved: boolean;
  reason?: string;
  error?: string;
  result?: SecurityResult | PagesStatus;
}
export interface DoctorRepository {
  repository: string;
  actionsSecrets?: DoctorSecretCheck[];
  findings: Array<DoctorFinding | BranchRulesFinding>;
  /** Present when the scan was given a reviewed ruleset (`policy`). */
  branchRules?: Pick<
    RulesetDriftPlan,
    | 'branch'
    | 'headSha'
    | 'action'
    | 'ruleset'
    | 'checks'
    | 'changes'
    | 'warnings'
    | 'fallback'
  > & { readBack?: RulesetDriftResult['readBack'] };
  errors: Array<Record<string, unknown>>;
  reruns: Array<{
    runId: number;
    status: 'requested' | 'skipped';
    reason?: string;
    runUrl?: string;
    jobId?: number;
    job?: string;
    runAttempt?: number;
  }>;
}
export interface DoctorReport {
  repositories: DoctorRepository[];
  dryRun: boolean;
  fix: boolean;
  unresolvedFindings: number;
  scanErrors: number;
  /** Total unresolved findings plus scan errors. */
  remaining: number;
  exitCode: number;
}
export interface Doctor {
  scan(
    target: { repo?: Repository | string; org?: string; user?: string },
    options?: {
      actionsSecrets?: boolean;
      fix?: boolean;
      dryRun?: boolean;
      rerun?: boolean;
      includeArchived?: boolean;
      includeForks?: boolean;
      /** Reviewed scoped ruleset to compare with each repository's branch. */
      policy?: ScopedRulesetDocument;
      branch?: string;
      rulesetId?: number;
      confirm?: (
        plan: Array<DoctorFinding & { repository: string }>
      ) => boolean | Promise<boolean>;
    }
  ): Promise<DoctorReport>;
}

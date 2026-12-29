import type {
  Repository,
  WorkflowStep,
  JobDiscovery,
  GitHubServiceOptions,
} from '../index.js';

/** The caller supplies honest verification evidence; dry runs cannot authorize CI. */
export interface RepairChange {
  kind: 'setting' | 'workflow';
  changed: boolean;
  verified: boolean;
  dryRun?: boolean;
}
export interface RepairVerificationInput {
  progress?: boolean;
  repo: Repository | string;
  workflow: string;
  runId: number;
  jobIds: number[];
  changes: RepairChange[];
  /** Required when workflow code changed. The ref must resolve to this new full SHA. */
  revision?: { ref: string; sha: string };
  /** Monitor a run the caller started after verification, e.g. by merging workflow code. */
  newRunId?: number;
  /** New-revision job names if the workflow renamed affected jobs. */
  jobNames?: string[];
  requiredPermissions?: {
    job: string;
    permission: string;
    level: 'read' | 'write' | 'none';
  }[];
  inputs?: Record<string, string>;
  /** Finite wall-clock budget for polling, milliseconds; default 600000. */
  timeout?: number;
  interval?: number;
  dryRun?: boolean;
}
export interface RepairJobEvidence {
  id: number;
  name: string;
  status: string;
  conclusion: string | null;
  url?: string;
  steps?: WorkflowStep[];
  runAttempt?: number | null;
  sha?: string | null;
  discovery?: JobDiscovery;
  runnerId?: number | null;
  runnerName?: string | null;
  startedAt?: string | null;
  completedAt?: string | null;
}
export interface RunReference {
  repo: string;
  workflow: string;
  runId: number;
  sha?: string;
  previousAttempt: number;
  jobNames: string[];
}
export interface RepairVerificationResult {
  progress?: JobProgress[];
  runStatus?: string | null;
  createdAt?: string | null;
  startedAt?: string | null;
  updatedAt?: string | null;
  acquisition?: 'unavailable' | 'no-jobs-yet' | 'runner-active' | 'jobs-listed';
  resume?: RunReference;
  operation?: 'monitor' | 'dispatch' | 'rerun-affected-jobs';
  repository: string;
  workflow: string;
  status:
    | 'success'
    | 'failure'
    | 'timeout'
    | 'verification-failed'
    | 'infrastructure-unavailable'
    | 'prerequisite'
    | 'skipped'
    | 'dry-run';
  success: boolean;
  reason?: string;
  nextAction?: string;
  runId?: number | null;
  runAttempt?: number | null;
  sha?: string | null;
  conclusion?: string | null;
  runUrl?: string | null;
  jobs?: RepairJobEvidence[];
  prerequisites?: {
    file: string;
    job: string;
    permission: string;
    required: string;
    reason: string;
  }[];
  attempts?: Omit<RepairVerificationResult, 'repository' | 'workflow'>[];
}
export declare function createRepairVerifier(
  options: GitHubServiceOptions & {
    sleep?: (ms: number) => Promise<void> | void;
  }
): {
  monitor(
    reference: RunReference,
    options?: { timeout?: number; interval?: number }
  ): Promise<RepairVerificationResult>;
  verify(input: RepairVerificationInput): Promise<RepairVerificationResult>;
};

export type EvidenceStatus = 'available' | 'ambiguous' | 'unavailable';
export interface JobSnapshot {
  status: EvidenceStatus;
  steps?: WorkflowStep[];
  jobId?: number;
  jobName?: string;
  conclusion?: string | null;
  runId?: number;
  attempt?: number;
  sha?: string;
  workflowPath?: string;
  caller?: string;
  event?: string;
  branch?: string;
  referencedWorkflows?: { path: string; sha: string; ref?: string }[] | null;
  workflow?: {
    status: EvidenceStatus;
    chain?: { callerJob: string; path: string; sha: string }[];
  };
  annotations?: {
    status: 'available' | 'possibly-truncated' | 'unavailable';
    checkRunId?: number;
    failures?: { path: string; line: number; title: string; message: string }[];
  };
}
export interface JobProgress {
  name: string;
  status: EvidenceStatus;
  before: JobSnapshot;
  after: JobSnapshot;
  recoveredSteps?: WorkflowStep[];
  remainingFailures?: WorkflowStep[];
  newFailures?: WorkflowStep[];
  unresolved?: WorkflowStep[];
}

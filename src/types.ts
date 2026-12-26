export interface ProjectFile {
  id: string;
  path: string;
  content: string;
  updatedAt: number;
}

export type LanguageId = 'java' | 'kotlin' | 'xml' | 'css' | 'text';

export type ThemeMode = 'dark' | 'light';

export type SaveStatus = 'saved' | 'saving' | 'error';

export interface SkippedFileEntry {
  name: string;
  path: string;
  reason: string;
}

export interface ImportSkippedReport {
  source: string;
  importedAt: number;
  entries: SkippedFileEntry[];
}

export interface ParsedZipResult {
  files: Array<{ path: string; content: string }>;
  skipped: SkippedFileEntry[];
}

export interface GitHubConnection {
  token: string;
  username: string;
  connectedAt: number;
}

export interface GitHubRepo {
  id: number;
  owner: string;
  name: string;
  fullName: string;
  defaultBranch: string;
  isPrivate: boolean;
}

export interface GitHubBranch {
  name: string;
  commitSha: string;
}

export interface GitHubLinkedRepo {
  owner: string;
  repo: string;
  branch: string;
  commitSha: string;
}

export interface GitHubImportResult {
  repo: GitHubLinkedRepo;
  files: Array<{ path: string; content: string }>;
  skipped: SkippedFileEntry[];
  truncated: boolean;
}

export interface GitHubImportProgress {
  done: number;
  total: number;
  phase: 'tree' | 'downloading' | 'retrying' | 'rate-limit';
  message: string;
}

export interface GitHubPushFileChange {
  path: string;
  content: string;
  status: 'added' | 'modified';
}

export type GitHubPushPreview =
  | {
      status: 'diverged';
      remoteHeadSha: string;
    }
  | {
      status: 'ready';
      baseCommitSha: string;
      baseTreeSha: string;
      added: GitHubPushFileChange[];
      modified: GitHubPushFileChange[];
      missingRemote: string[];
      truncated: boolean;
    };

export interface GitHubPushResult {
  repo: GitHubLinkedRepo;
  commitSha: string;
  filesPushed: number;
  filesDeleted: number;
}

export type GradleWrapperStatus = 'complete' | 'partial' | 'missing';

export interface AndroidProjectCheck {
  isAndroidGradleProject: boolean;
  hasSettingsGradle: boolean;
  hasRootBuildGradle: boolean;
  hasModuleBuildGradle: boolean;
  hasAndroidManifest: boolean;
  wrapperStatus: GradleWrapperStatus;
  hasGradlew: boolean;
  hasWrapperJar: boolean;
  hasWrapperProps: boolean;
  detectedGradleVersion: string | null;
  missingItems: string[];
  notes: string[];
}

export interface ExistingWorkflowInfo {
  path: string;
  name: string | null;
  buildsApk: boolean;
  hasWorkflowDispatch: boolean;
  uploadsArtifact: boolean;
}

export interface AndroidWorkflowInspection {
  baseCommitSha: string;
  baseTreeSha: string;
  truncated: boolean;
  project: AndroidProjectCheck;
  workflows: ExistingWorkflowInfo[];
  apkWorkflows: ExistingWorkflowInfo[];
  proposedPath: string;
  proposedContent: string;
  proposedUsesWrapper: boolean;
  proposedGradleVersion: string | null;
}

export interface WorkflowCommitResult {
  repo: GitHubLinkedRepo;
  commitSha: string;
  path: string;
  content: string;
}

export type WorkflowRunPhase = 'starting' | 'queued' | 'running' | 'success' | 'failed';

export interface WorkflowRunInfo {
  id: number;
  workflowPath: string;
  status: string | null;
  conclusion: string | null;
  phase: WorkflowRunPhase;
  htmlUrl: string | null;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface WorkflowFailureDetails {
  jobName: string | null;
  failedSteps: string[];
  errorLines: string[];
  logUnavailableReason: string | null;
}


export interface ProjectFile {
  id: string;
  path: string;
  content: string;
  updatedAt: number;
}

export type LanguageId = 'java' | 'kotlin' | 'xml' | 'css' | 'text';

export type ThemeMode = 'dark' | 'light';

export type SaveStatus = 'saved' | 'saving' | 'error';

export interface ParsedZipResult {
  files: Array<{ path: string; content: string }>;
  skipped: string[];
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
  skipped: string[];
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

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

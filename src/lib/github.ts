import type {
  AndroidProjectCheck,
  AndroidWorkflowInspection,
  ExistingWorkflowInfo,
  GitHubBranch,
  GitHubImportProgress,
  GitHubImportResult,
  GitHubLinkedRepo,
  GitHubPushFileChange,
  GitHubPushPreview,
  GitHubPushResult,
  GitHubRepo,
  GradleWrapperStatus,
  ProjectFile,
  SkippedFileEntry,
  WorkflowCommitResult,
  WorkflowFailureDetails,
  WorkflowRunInfo,
  WorkflowRunPhase,
} from '../types.ts';
import { normalizePath } from './language.ts';

const GITHUB_API_BASE = 'https://api.github.com';
const GITHUB_API_VERSION = '2022-11-28';
const MAX_FILE_BYTES = 1_000_000;
const BLOB_FETCH_CONCURRENCY = 6;
const MAX_DOWNLOAD_RETRIES = 3;
const RETRY_BASE_DELAY_MS = 800;

const BINARY_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico', '.avif', '.tiff', '.psd',
  '.mp3', '.wav', '.ogg', '.m4a', '.flac', '.mp4', '.mov', '.avi', '.mkv', '.webm',
  '.zip', '.tar', '.gz', '.bz2', '.7z', '.rar', '.jar', '.war', '.ear', '.apk', '.aab',
  '.class', '.dex', '.so', '.dll', '.exe', '.dylib', '.bin', '.o', '.a',
  '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx',
  '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.keystore', '.jks', '.p12', '.pfx', '.sqlite', '.db',
]);

export interface GitHubUser {
  login: string;
}

interface GitTreeEntry {
  path?: string;
  mode?: string;
  type?: string;
  sha?: string;
  size?: number;
}

export class ImportCancelledError extends Error {
  constructor() {
    super('Import cancelled. Your existing files were not changed.');
    this.name = 'ImportCancelledError';
  }
}

class GitHubApiError extends Error {
  status: number;
  retryable: boolean;
  rateLimitWaitMs: number | null;
  constructor(
    status: number,
    message: string,
    options?: { retryable?: boolean; rateLimitWaitMs?: number | null }
  ) {
    super(message);
    this.status = status;
    this.retryable = options?.retryable ?? false;
    this.rateLimitWaitMs = options?.rateLimitWaitMs ?? null;
  }
}

function isAbortError(err: unknown): boolean {
  return err instanceof DOMException && err.name === 'AbortError';
}

function parseRetryAfterMs(response: Response): number | null {
  const retryAfter = response.headers.get('Retry-After');
  if (retryAfter) {
    const trimmed = retryAfter.trim();
    if (/^\d+$/.test(trimmed)) {
      return Math.max(1000, Number(trimmed) * 1000 + 500);
    }
    const parsedDate = Date.parse(trimmed);
    if (!Number.isNaN(parsedDate)) {
      return Math.max(1000, parsedDate - Date.now() + 500);
    }
  }
  return null;
}

async function detectRateLimitWaitMs(response: Response): Promise<number | null> {
  const retryAfterMs = parseRetryAfterMs(response);
  if (retryAfterMs !== null) {
    return retryAfterMs;
  }

  const remaining = response.headers.get('X-RateLimit-Remaining');
  if (response.status === 429 || remaining === '0') {
    const reset = response.headers.get('X-RateLimit-Reset');
    if (reset && /^\d+$/.test(reset.trim())) {
      return Math.max(1000, Number(reset.trim()) * 1000 - Date.now() + 500);
    }
    return response.status === 429 ? 15_000 : 60_000;
  }

  if (response.status === 403) {
    try {
      const cloned = response.clone();
      const body = (await cloned.json()) as { message?: unknown };
      if (
        typeof body.message === 'string' &&
        /rate limit|abuse detection/i.test(body.message)
      ) {
        return 60_000;
      }
    } catch {
      // Ignore non-JSON error body
    }
  }

  return null;
}

function formatWaitDuration(ms: number): string {
  const totalSeconds = Math.max(1, Math.ceil(ms / 1000));
  if (totalSeconds < 60) {
    return `${totalSeconds}s`;
  }
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new ImportCancelledError());
  }
  return new Promise<void>((resolve, reject) => {
    const timer = window.setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      window.clearTimeout(timer);
      reject(new ImportCancelledError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function waitWithCountdown(
  waitMs: number,
  signal: AbortSignal | undefined,
  onTick: (remainingMs: number) => void
): Promise<void> {
  const targetTime = Date.now() + waitMs;
  while (true) {
    if (signal?.aborted) {
      throw new ImportCancelledError();
    }
    const remaining = targetTime - Date.now();
    if (remaining <= 0) {
      return;
    }
    onTick(remaining);
    await sleepWithAbort(Math.min(1000, remaining), signal);
  }
}

async function githubRequestJson<T>(
  rawToken: string,
  method: 'GET' | 'POST' | 'PATCH',
  apiPath: string,
  body?: unknown,
  signal?: AbortSignal
): Promise<T> {
  const token = rawToken.trim();
  if (!token) {
    throw new Error('GitHub token is missing. Connect in Settings first.');
  }

  if (signal?.aborted) {
    throw new ImportCancelledError();
  }

  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': GITHUB_API_VERSION,
  };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }

  let response: Response;
  try {
    response = await fetch(`${GITHUB_API_BASE}${apiPath}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal,
    });
  } catch (err) {
    if (signal?.aborted || isAbortError(err)) {
      throw new ImportCancelledError();
    }
    throw new GitHubApiError(
      0,
      'Could not reach GitHub. Check your internet connection.',
      { retryable: true }
    );
  }

  if (response.status === 401) {
    throw new GitHubApiError(
      401,
      'Token was rejected by GitHub. Check that it is correct and has not expired.'
    );
  }

  if (response.status === 403 || response.status === 429) {
    const rateLimitWaitMs = await detectRateLimitWaitMs(response);
    if (rateLimitWaitMs !== null) {
      throw new GitHubApiError(
        response.status,
        `GitHub rate limit reached. Try again in ${formatWaitDuration(rateLimitWaitMs)}.`,
        { retryable: true, rateLimitWaitMs }
      );
    }
    throw new GitHubApiError(
      response.status,
      'Access denied by GitHub. Check the token permissions (Contents: Read and write) or rate limit.'
    );
  }

  if (response.status === 404) {
    throw new GitHubApiError(
      404,
      'Repository or branch was not found, or your token cannot access it.'
    );
  }

  if (response.status === 409) {
    throw new GitHubApiError(409, 'This repository or branch appears to be empty.');
  }

  if (!response.ok) {
    const isTransient =
      response.status === 408 ||
      response.status === 500 ||
      response.status === 502 ||
      response.status === 503 ||
      response.status === 504;
    throw new GitHubApiError(
      response.status,
      `GitHub request failed (status ${response.status}).`,
      { retryable: isTransient }
    );
  }

  if (response.status === 204 || response.status === 205) {
    return undefined as T;
  }

  try {
    return (await response.json()) as T;
  } catch {
    throw new GitHubApiError(
      response.status,
      'Received an unexpected response from GitHub.',
      { retryable: true }
    );
  }
}

function githubGetJson<T>(
  rawToken: string,
  apiPath: string,
  signal?: AbortSignal
): Promise<T> {
  return githubRequestJson<T>(rawToken, 'GET', apiPath, undefined, signal);
}

function encodeRefPath(branch: string): string {
  return branch.split('/').map(encodeURIComponent).join('/');
}

export async function fetchAuthenticatedUser(rawToken: string): Promise<GitHubUser> {
  const token = rawToken.trim();
  if (!token) {
    throw new Error('Enter a GitHub fine-grained personal access token.');
  }

  const data = await githubGetJson<{ login?: unknown }>(token, '/user');

  if (typeof data.login !== 'string' || !data.login.trim()) {
    throw new Error('GitHub did not return a username for this token.');
  }

  return { login: data.login.trim() };
}

export async function fetchRepositories(rawToken: string): Promise<GitHubRepo[]> {
  const data = await githubGetJson<unknown>(
    rawToken,
    '/user/repos?per_page=100&sort=updated&affiliation=owner,collaborator,organization_member'
  );

  if (!Array.isArray(data)) {
    throw new Error('Received an unexpected repository list from GitHub.');
  }

  const repos: GitHubRepo[] = [];
  for (const item of data) {
    if (typeof item !== 'object' || item === null) continue;
    const raw = item as {
      id?: unknown;
      name?: unknown;
      full_name?: unknown;
      default_branch?: unknown;
      private?: unknown;
      owner?: { login?: unknown };
    };
    if (
      typeof raw.id !== 'number' ||
      typeof raw.name !== 'string' ||
      typeof raw.owner?.login !== 'string'
    ) {
      continue;
    }
    repos.push({
      id: raw.id,
      owner: raw.owner.login,
      name: raw.name,
      fullName:
        typeof raw.full_name === 'string' ? raw.full_name : `${raw.owner.login}/${raw.name}`,
      defaultBranch: typeof raw.default_branch === 'string' ? raw.default_branch : 'main',
      isPrivate: raw.private === true,
    });
  }

  return repos;
}

export async function fetchBranches(
  rawToken: string,
  owner: string,
  repo: string
): Promise<GitHubBranch[]> {
  const safeOwner = encodeURIComponent(owner);
  const safeRepo = encodeURIComponent(repo);

  const data = await githubGetJson<unknown>(
    rawToken,
    `/repos/${safeOwner}/${safeRepo}/branches?per_page=100`
  );

  if (!Array.isArray(data)) {
    throw new Error('Received an unexpected branch list from GitHub.');
  }

  const branches: GitHubBranch[] = [];
  for (const item of data) {
    if (typeof item !== 'object' || item === null) continue;
    const raw = item as { name?: unknown; commit?: { sha?: unknown } };
    if (typeof raw.name !== 'string' || typeof raw.commit?.sha !== 'string') {
      continue;
    }
    branches.push({
      name: raw.name,
      commitSha: raw.commit.sha,
    });
  }

  return branches;
}

function isSafeRelativePath(path: string): boolean {
  if (!path || path.endsWith('/')) return false;
  const parts = path.split('/');
  if (parts.some((part) => part === '' || part === '.' || part === '..')) {
    return false;
  }
  return true;
}

function hasBinaryExtension(path: string): boolean {
  const lastDot = path.lastIndexOf('.');
  if (lastDot === -1) return false;
  const ext = path.slice(lastDot).toLowerCase();
  return BINARY_EXTENSIONS.has(ext);
}

function decodeBase64ToBytes(base64: string): Uint8Array {
  const cleaned = base64.replace(/\s+/g, '');
  const binary = atob(cleaned);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function encodeUtf8ToBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

async function computeGitBlobSha(content: string): Promise<string> {
  if (typeof crypto === 'undefined' || !crypto.subtle) {
    throw new Error('Secure browser crypto API (HTTPS) is required to compare files safely.');
  }

  const contentBytes = new TextEncoder().encode(content);
  const headerBytes = new TextEncoder().encode(`blob ${contentBytes.length}\0`);
  const combined = new Uint8Array(headerBytes.length + contentBytes.length);
  combined.set(headerBytes, 0);
  combined.set(contentBytes, headerBytes.length);

  const hashBuffer = await crypto.subtle.digest('SHA-1', combined);
  const hashBytes = new Uint8Array(hashBuffer);
  let hex = '';
  for (let i = 0; i < hashBytes.length; i++) {
    hex += hashBytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

function isLikelyBinary(bytes: Uint8Array): boolean {
  const sampleSize = Math.min(bytes.length, 4096);
  let suspicious = 0;

  for (let i = 0; i < sampleSize; i++) {
    const b = bytes[i];
    if (b === 0) return true;
    if (b < 7 || (b > 13 && b < 32)) {
      suspicious++;
    }
  }

  return sampleSize > 0 && suspicious / sampleSize > 0.1;
}

export async function fetchRepositoryTextFiles(
  rawToken: string,
  owner: string,
  repo: string,
  branch: string,
  commitSha: string,
  onProgress?: (progress: GitHubImportProgress) => void,
  signal?: AbortSignal
): Promise<GitHubImportResult> {
  const safeOwner = encodeURIComponent(owner);
  const safeRepo = encodeURIComponent(repo);

  let rateLimitUntil = 0;

  const waitForRateLimitIfNeeded = async (done: number, total: number) => {
    while (rateLimitUntil > Date.now()) {
      const waitMs = rateLimitUntil - Date.now();
      await waitWithCountdown(waitMs, signal, (remainingMs) => {
        onProgress?.({
          done,
          total,
          phase: 'rate-limit',
          message: `GitHub rate limit reached. Waiting ${formatWaitDuration(remainingMs)} before continuing...`,
        });
      });
    }
  };

  const getWithRetries = async <T,>(
    apiPath: string,
    label: string,
    getDone: () => number,
    total: number
  ): Promise<T> => {
    for (let attempt = 0; attempt <= MAX_DOWNLOAD_RETRIES; attempt++) {
      if (signal?.aborted) {
        throw new ImportCancelledError();
      }

      await waitForRateLimitIfNeeded(getDone(), total);

      try {
        return await githubGetJson<T>(rawToken, apiPath, signal);
      } catch (err) {
        if (err instanceof ImportCancelledError || signal?.aborted || isAbortError(err)) {
          throw new ImportCancelledError();
        }

        const isApiError = err instanceof GitHubApiError;
        const canRetry = isApiError && err.retryable && attempt < MAX_DOWNLOAD_RETRIES;
        if (!canRetry) {
          const detail = err instanceof Error ? err.message : 'Download failed.';
          throw new Error(
            label
              ? `Failed to download ${label} after ${attempt + 1} ${attempt === 0 ? 'attempt' : 'attempts'}: ${detail}`
              : detail
          );
        }

        if (err.rateLimitWaitMs !== null) {
          const resumeAt = Date.now() + err.rateLimitWaitMs;
          if (resumeAt > rateLimitUntil) {
            rateLimitUntil = resumeAt;
          }
          await waitWithCountdown(
            Math.max(1000, rateLimitUntil - Date.now()),
            signal,
            (remainingMs) => {
              onProgress?.({
                done: getDone(),
                total,
                phase: 'rate-limit',
                message: `GitHub rate limit reached. Waiting ${formatWaitDuration(remainingMs)} before retrying ${label} (retry ${attempt + 1} of ${MAX_DOWNLOAD_RETRIES})...`,
              });
            }
          );
        } else {
          const delayMs = RETRY_BASE_DELAY_MS * Math.pow(2, attempt);
          onProgress?.({
            done: getDone(),
            total,
            phase: 'retrying',
            message: `Retrying ${label} (retry ${attempt + 1} of ${MAX_DOWNLOAD_RETRIES})...`,
          });
          await sleepWithAbort(delayMs, signal);
        }
      }
    }

    throw new Error(`Failed to download ${label}.`);
  };

  onProgress?.({
    done: 0,
    total: 0,
    phase: 'tree',
    message: 'Reading repository file list...',
  });

  const treeResponse = await getWithRetries<{ tree?: unknown; truncated?: unknown }>(
    `/repos/${safeOwner}/${safeRepo}/git/trees/${encodeURIComponent(commitSha)}?recursive=1`,
    'repository file list',
    () => 0,
    0
  );

  const rawEntries = Array.isArray(treeResponse.tree)
    ? (treeResponse.tree as GitTreeEntry[])
    : [];
  const truncated = treeResponse.truncated === true;

  const makeSkipped = (rawPath: string, reason: string): SkippedFileEntry => {
    const parts = rawPath.split('/');
    const name = parts[parts.length - 1] || rawPath;
    return { name, path: rawPath, reason };
  };

  const skipped: SkippedFileEntry[] = [];
  const candidates: Array<{ path: string; sha: string }> = [];
  const seenLower = new Set<string>();

  for (const entry of rawEntries) {
    if (entry.type !== 'blob') continue;
    if (typeof entry.path !== 'string' || typeof entry.sha !== 'string') continue;

    const cleanPath = normalizePath(entry.path);
    if (!isSafeRelativePath(cleanPath)) {
      skipped.push(makeSkipped(entry.path, 'Invalid or unsafe path'));
      continue;
    }

    if (hasBinaryExtension(cleanPath)) {
      skipped.push(makeSkipped(cleanPath, 'Binary file (unsupported extension)'));
      continue;
    }

    if (typeof entry.size === 'number' && entry.size > MAX_FILE_BYTES) {
      const sizeMb = (entry.size / 1_000_000).toFixed(2);
      skipped.push(makeSkipped(cleanPath, `Over 1 MB (${sizeMb} MB)`));
      continue;
    }

    const lower = cleanPath.toLowerCase();
    if (seenLower.has(lower)) {
      skipped.push(makeSkipped(cleanPath, 'Duplicate path (case-insensitive)'));
      continue;
    }
    seenLower.add(lower);

    candidates.push({ path: cleanPath, sha: entry.sha });
  }

  const decoder = new TextDecoder('utf-8', { fatal: false });
  const files: Array<{ path: string; content: string }> = [];
  let completed = 0;

  onProgress?.({
    done: 0,
    total: candidates.length,
    phase: 'downloading',
    message: `Downloading text files (0 / ${candidates.length})...`,
  });

  for (let i = 0; i < candidates.length; i += BLOB_FETCH_CONCURRENCY) {
    if (signal?.aborted) {
      throw new ImportCancelledError();
    }

    const batch = candidates.slice(i, i + BLOB_FETCH_CONCURRENCY);
    const results = await Promise.all(
      batch.map(async (item): Promise<{
        skipped: SkippedFileEntry | null;
        file: { path: string; content: string } | null;
      }> => {
        const blob = await getWithRetries<{ content?: unknown; encoding?: unknown }>(
          `/repos/${safeOwner}/${safeRepo}/git/blobs/${encodeURIComponent(item.sha)}`,
          item.path,
          () => completed,
          candidates.length
        );

        if (blob.encoding !== 'base64' || typeof blob.content !== 'string') {
          return {
            skipped: makeSkipped(item.path, 'Download failed (unexpected encoding)'),
            file: null,
          };
        }

        const bytes = decodeBase64ToBytes(blob.content);
        if (isLikelyBinary(bytes)) {
          return {
            skipped: makeSkipped(item.path, 'Binary file (detected binary content)'),
            file: null,
          };
        }

        return {
          skipped: null,
          file: { path: item.path, content: decoder.decode(bytes) },
        };
      })
    );

    for (const res of results) {
      completed++;
      if (res.skipped !== null) {
        skipped.push(res.skipped);
      } else if (res.file !== null) {
        files.push(res.file);
      }
    }

    onProgress?.({
      done: completed,
      total: candidates.length,
      phase: 'downloading',
      message: `Downloading text files (${completed} / ${candidates.length})...`,
    });
  }

  return {
    repo: { owner, repo, branch, commitSha },
    files,
    skipped,
    truncated,
  };
}

export async function fetchBranchHeadSha(
  rawToken: string,
  owner: string,
  repo: string,
  branch: string
): Promise<string> {
  const safeOwner = encodeURIComponent(owner);
  const safeRepo = encodeURIComponent(repo);
  const refPath = encodeRefPath(branch);

  const data = await githubGetJson<{ object?: { sha?: unknown } }>(
    rawToken,
    `/repos/${safeOwner}/${safeRepo}/git/ref/heads/${refPath}`
  );

  const sha = data.object?.sha;
  if (typeof sha !== 'string' || !sha) {
    throw new Error('Could not read the current commit for this branch.');
  }

  return sha;
}

export async function prepareGitHubPush(
  rawToken: string,
  linkedRepo: GitHubLinkedRepo,
  localFiles: ProjectFile[]
): Promise<GitHubPushPreview> {
  const { owner, repo, branch, commitSha } = linkedRepo;
  const safeOwner = encodeURIComponent(owner);
  const safeRepo = encodeURIComponent(repo);

  const remoteHeadSha = await fetchBranchHeadSha(rawToken, owner, repo, branch);
  if (remoteHeadSha !== commitSha) {
    return { status: 'diverged', remoteHeadSha };
  }

  const commitData = await githubGetJson<{ tree?: { sha?: unknown } }>(
    rawToken,
    `/repos/${safeOwner}/${safeRepo}/git/commits/${encodeURIComponent(commitSha)}`
  );

  const baseTreeSha = commitData.tree?.sha;
  if (typeof baseTreeSha !== 'string' || !baseTreeSha) {
    throw new Error('Could not read the repository tree for this branch.');
  }

  const treeResponse = await githubGetJson<{ tree?: unknown; truncated?: unknown }>(
    rawToken,
    `/repos/${safeOwner}/${safeRepo}/git/trees/${encodeURIComponent(baseTreeSha)}?recursive=1`
  );

  const rawEntries = Array.isArray(treeResponse.tree)
    ? (treeResponse.tree as GitTreeEntry[])
    : [];
  const truncated = treeResponse.truncated === true;

  const remoteBlobs = new Map<string, { sha: string; size?: number }>();
  for (const entry of rawEntries) {
    if (entry.type !== 'blob') continue;
    if (typeof entry.path !== 'string' || typeof entry.sha !== 'string') continue;
    const cleanPath = normalizePath(entry.path);
    if (!isSafeRelativePath(cleanPath)) continue;
    remoteBlobs.set(cleanPath, { sha: entry.sha, size: entry.size });
  }

  const added: GitHubPushFileChange[] = [];
  const modified: GitHubPushFileChange[] = [];
  const localPathSet = new Set<string>();

  for (const file of localFiles) {
    const cleanPath = normalizePath(file.path);
    if (!isSafeRelativePath(cleanPath)) continue;
    localPathSet.add(cleanPath);

    const remote = remoteBlobs.get(cleanPath);
    if (!remote) {
      added.push({ path: cleanPath, content: file.content, status: 'added' });
      continue;
    }

    const localSha = await computeGitBlobSha(file.content);
    if (localSha !== remote.sha) {
      modified.push({ path: cleanPath, content: file.content, status: 'modified' });
    }
  }

  const missingRemote: string[] = [];
  for (const [remotePath, meta] of remoteBlobs.entries()) {
    if (localPathSet.has(remotePath)) continue;
    // Never offer to delete binary or oversized files that Part B skipped on import.
    if (hasBinaryExtension(remotePath)) continue;
    if (typeof meta.size === 'number' && meta.size > MAX_FILE_BYTES) continue;
    missingRemote.push(remotePath);
  }

  missingRemote.sort((a, b) =>
    a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' })
  );

  return {
    status: 'ready',
    baseCommitSha: commitSha,
    baseTreeSha,
    added,
    modified,
    missingRemote,
    truncated,
  };
}

export async function commitAndPushChanges(
  rawToken: string,
  linkedRepo: GitHubLinkedRepo,
  preview: Extract<GitHubPushPreview, { status: 'ready' }>,
  rawCommitMessage: string,
  confirmedDeletePaths: string[],
  onProgress?: (label: string) => void
): Promise<GitHubPushResult> {
  const message = rawCommitMessage.trim();
  if (!message) {
    throw new Error('Enter a commit message.');
  }

  const { owner, repo, branch } = linkedRepo;
  const safeOwner = encodeURIComponent(owner);
  const safeRepo = encodeURIComponent(repo);
  const refPath = encodeRefPath(branch);

  const filesToWrite = [...preview.added, ...preview.modified];
  const deleteSet = new Set(confirmedDeletePaths);
  const filesToDelete = preview.missingRemote.filter((path) => deleteSet.has(path));

  if (filesToWrite.length === 0 && filesToDelete.length === 0) {
    throw new Error('There are no changes to commit.');
  }

  // Re-check remote branch head right before creating the commit and never force-push.
  onProgress?.('Checking remote branch...');
  const latestHeadSha = await fetchBranchHeadSha(rawToken, owner, repo, branch);
  if (latestHeadSha !== preview.baseCommitSha) {
    throw new Error(
      'The remote branch has changed on GitHub. Push stopped to avoid overwriting remote work (force-push is disabled). Import from GitHub again to sync.'
    );
  }

  const treeEntries: Array<{
    path: string;
    mode: '100644';
    type: 'blob';
    sha: string | null;
  }> = [];

  for (let i = 0; i < filesToWrite.length; i += BLOB_FETCH_CONCURRENCY) {
    const batch = filesToWrite.slice(i, i + BLOB_FETCH_CONCURRENCY);
    onProgress?.(
      `Uploading changes (${Math.min(i + batch.length, filesToWrite.length)} / ${filesToWrite.length})...`
    );

    const createdBlobs = await Promise.all(
      batch.map(async (file) => {
        const res = await githubRequestJson<{ sha?: unknown }>(
          rawToken,
          'POST',
          `/repos/${safeOwner}/${safeRepo}/git/blobs`,
          {
            content: encodeUtf8ToBase64(file.content),
            encoding: 'base64',
          }
        );

        if (typeof res.sha !== 'string' || !res.sha) {
          throw new Error(`GitHub did not return a blob ID for ${file.path}.`);
        }

        return { path: file.path, sha: res.sha };
      })
    );

    for (const blob of createdBlobs) {
      treeEntries.push({
        path: blob.path,
        mode: '100644',
        type: 'blob',
        sha: blob.sha,
      });
    }
  }

  for (const path of filesToDelete) {
    treeEntries.push({
      path,
      mode: '100644',
      type: 'blob',
      sha: null,
    });
  }

  onProgress?.('Creating commit...');
  const newTree = await githubRequestJson<{ sha?: unknown }>(
    rawToken,
    'POST',
    `/repos/${safeOwner}/${safeRepo}/git/trees`,
    {
      base_tree: preview.baseTreeSha,
      tree: treeEntries,
    }
  );

  if (typeof newTree.sha !== 'string' || !newTree.sha) {
    throw new Error('GitHub did not return a tree ID for this commit.');
  }

  const newCommit = await githubRequestJson<{ sha?: unknown }>(
    rawToken,
    'POST',
    `/repos/${safeOwner}/${safeRepo}/git/commits`,
    {
      message,
      tree: newTree.sha,
      parents: [preview.baseCommitSha],
    }
  );

  if (typeof newCommit.sha !== 'string' || !newCommit.sha) {
    throw new Error('GitHub did not return a commit ID.');
  }

  onProgress?.('Pushing to branch...');
  try {
    await githubRequestJson<unknown>(
      rawToken,
      'PATCH',
      `/repos/${safeOwner}/${safeRepo}/git/refs/heads/${refPath}`,
      {
        sha: newCommit.sha,
        force: false,
      }
    );
  } catch (err) {
    if (err instanceof GitHubApiError && err.status === 422) {
      throw new Error(
        'The remote branch changed while pushing. Push stopped to avoid overwriting remote work (force-push is disabled). Import from GitHub again to sync.'
      );
    }
    throw err;
  }

  return {
    repo: { owner, repo, branch, commitSha: newCommit.sha },
    commitSha: newCommit.sha,
    filesPushed: filesToWrite.length,
    filesDeleted: filesToDelete.length,
  };
}

const DEFAULT_FALLBACK_GRADLE_VERSION = '8.9';
const MAX_WORKFLOW_FILES_TO_SCAN = 20;

function stripYamlComments(yaml: string): string {
  return yaml
    .split(/\r?\n/)
    .map((line) => (/^\s*#/.test(line) ? '' : line))
    .join('\n');
}

function parseWorkflowName(yaml: string): string | null {
  const match = yaml.match(/^\s*name:\s*['"]?([^'"\r\n#]+?)['"]?\s*(?:#.*)?$/m);
  return match ? match[1].trim() || null : null;
}

function analyzeWorkflowYaml(path: string, rawYaml: string): ExistingWorkflowInfo {
  const cleaned = stripYamlComments(rawYaml);
  const buildsApk =
    /\bassemble(?:debug|release|[a-z0-9_]*debug|[a-z0-9_]*release)\b/i.test(cleaned) ||
    /\.apk\b/i.test(cleaned) ||
    /(?:gradlew|gradle)\s+[^\r\n]*\bassemble\b/i.test(cleaned);
  const hasWorkflowDispatch = /^\s*workflow_dispatch\s*:/m.test(cleaned);
  const uploadsArtifact = /actions\/upload-artifact\b/i.test(cleaned);

  return {
    path,
    name: parseWorkflowName(rawYaml),
    buildsApk,
    hasWorkflowDispatch,
    uploadsArtifact,
  };
}

function parseGradleVersionFromProps(propsText: string): string | null {
  const match = propsText.match(
    /distributionUrl\s*=[^\r\n]*gradle-([0-9]+\.[0-9]+(?:\.[0-9]+)?)-(?:bin|all)\.zip/i
  );
  if (!match) return null;
  const version = match[1];
  return /^\d+\.\d+(?:\.\d+)?$/.test(version) ? version : null;
}

function buildProposedApkWorkflowYaml(
  usesWrapper: boolean,
  gradleVersion: string | null
): string {
  const versionToUse = gradleVersion ?? DEFAULT_FALLBACK_GRADLE_VERSION;
  const commonHeader = `name: Build Debug APK

on:
  workflow_dispatch:

permissions:
  contents: read

jobs:
  build-debug-apk:
    runs-on: ubuntu-latest

    steps:
      - name: Check out repository
        uses: actions/checkout@v4

      - name: Set up Java 17
        uses: actions/setup-java@v5
        with:
          distribution: temurin
          java-version: "17"`;

  const gradleSteps = usesWrapper
    ? `
      - name: Set up Gradle
        uses: gradle/actions/setup-gradle@v4

      - name: Grant execute permission for gradlew
        run: chmod +x ./gradlew

      - name: Build debug APK
        run: ./gradlew assembleDebug --no-daemon`
    : `
      - name: Set up Gradle
        uses: gradle/actions/setup-gradle@v4
        with:
          gradle-version: "${versionToUse}"

      - name: Build debug APK
        run: gradle assembleDebug --no-daemon`;

  const uploadStep = `
      - name: Upload debug APK
        uses: actions/upload-artifact@v4
        with:
          name: debug-apk
          path: "**/build/outputs/apk/debug/*.apk"
          if-no-files-found: error
`;

  return `${commonHeader}\n${gradleSteps}\n${uploadStep}`;
}

function pickWorkflowPath(existingPathsLower: Set<string>): string {
  const base = '.github/workflows/build-debug-apk.yml';
  if (!existingPathsLower.has(base)) return base;
  for (let i = 2; i <= 20; i++) {
    const candidate = `.github/workflows/build-debug-apk-${i}.yml`;
    if (!existingPathsLower.has(candidate)) return candidate;
  }
  return `.github/workflows/build-debug-apk-${Date.now()}.yml`;
}

async function fetchBlobText(
  rawToken: string,
  safeOwner: string,
  safeRepo: string,
  sha: string
): Promise<string | null> {
  const blob = await githubGetJson<{ content?: unknown; encoding?: unknown }>(
    rawToken,
    `/repos/${safeOwner}/${safeRepo}/git/blobs/${encodeURIComponent(sha)}`
  );
  if (blob.encoding !== 'base64' || typeof blob.content !== 'string') {
    return null;
  }
  const bytes = decodeBase64ToBytes(blob.content);
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
}

const MAX_GRADLEW_BYTES = 64_000;

function validateGradleWrapperScript(scriptText: string): {
  valid: boolean;
  reason: string | null;
} {
  if (!scriptText || scriptText.trim().length === 0) {
    return { valid: false, reason: 'gradlew is empty' };
  }
  if (scriptText.includes('\0')) {
    return { valid: false, reason: 'gradlew appears to be binary or corrupted' };
  }

  const firstLine = scriptText.split(/\r?\n/, 1)[0] ?? '';
  if (
    !/^#!\s*(?:\/(?:usr\/)?bin\/(?:sh|bash)|\/usr\/bin\/env\s+(?:sh|bash))(?:\s|$)/.test(
      firstLine
    )
  ) {
    return {
      valid: false,
      reason:
        'gradlew does not start with a standard shell shebang (#!/bin/sh or #!/usr/bin/env sh)',
    };
  }

  const codeLines = scriptText
    .split(/\r?\n/)
    .filter((line) => !/^\s*#/.test(line))
    .join('\n');

  const referencesWrapperJar = /(?:gradle\/wrapper\/)?gradle-wrapper\.jar\b/i.test(
    codeLines
  );
  if (!referencesWrapperJar) {
    return {
      valid: false,
      reason: 'gradlew does not reference gradle-wrapper.jar',
    };
  }

  const invokesJavaCmd =
    /\bJAVACMD\b/.test(codeLines) &&
    /\b(?:exec\s+[^\r\n]*\$[{"]?JAVACMD|\bjava\b)/i.test(codeLines);
  const launchesWrapperViaJava =
    (invokesJavaCmd &&
      (/\borg\.gradle\.wrapper\.GradleWrapperMain\b/.test(codeLines) ||
        /-jar\b/.test(codeLines))) ||
    /\bjava\b[^\r\n]*(?:org\.gradle\.wrapper\.GradleWrapperMain|gradle-wrapper\.jar)/i.test(
      codeLines
    );

  if (!launchesWrapperViaJava) {
    return {
      valid: false,
      reason: 'gradlew does not start gradle-wrapper.jar through Java',
    };
  }

  return { valid: true, reason: null };
}

export async function inspectAndroidWorkflows(
  rawToken: string,
  linkedRepo: GitHubLinkedRepo
): Promise<AndroidWorkflowInspection> {
  const { owner, repo, branch } = linkedRepo;
  const safeOwner = encodeURIComponent(owner);
  const safeRepo = encodeURIComponent(repo);

  const headCommitSha = await fetchBranchHeadSha(rawToken, owner, repo, branch);

  const commitData = await githubGetJson<{ tree?: { sha?: unknown } }>(
    rawToken,
    `/repos/${safeOwner}/${safeRepo}/git/commits/${encodeURIComponent(headCommitSha)}`
  );
  const baseTreeSha = commitData.tree?.sha;
  if (typeof baseTreeSha !== 'string' || !baseTreeSha) {
    throw new Error('Could not read the repository tree for this branch.');
  }

  const treeResponse = await githubGetJson<{ tree?: unknown; truncated?: unknown }>(
    rawToken,
    `/repos/${safeOwner}/${safeRepo}/git/trees/${encodeURIComponent(baseTreeSha)}?recursive=1`
  );

  const rawEntries = Array.isArray(treeResponse.tree)
    ? (treeResponse.tree as GitTreeEntry[])
    : [];
  const truncated = treeResponse.truncated === true;

  const blobsByLower = new Map<string, { path: string; sha: string; size?: number }>();
  const workflowEntries: Array<{ path: string; sha: string }> = [];
  let hasModuleBuildGradle = false;
  let hasAndroidManifest = false;

  for (const entry of rawEntries) {
    if (entry.type !== 'blob') continue;
    if (typeof entry.path !== 'string' || typeof entry.sha !== 'string') continue;

    const cleanPath = normalizePath(entry.path);
    if (!isSafeRelativePath(cleanPath)) continue;

    const lower = cleanPath.toLowerCase();
    blobsByLower.set(lower, { path: cleanPath, sha: entry.sha, size: entry.size });

    if (
      /^\.github\/workflows\/[^/]+\.(?:ya?ml)$/i.test(cleanPath) &&
      workflowEntries.length < MAX_WORKFLOW_FILES_TO_SCAN
    ) {
      workflowEntries.push({ path: cleanPath, sha: entry.sha });
    }

    if (/^[^/]+\/build\.gradle(?:\.kts)?$/i.test(cleanPath)) {
      hasModuleBuildGradle = true;
    }

    if (/(?:^|\/)androidmanifest\.xml$/i.test(cleanPath)) {
      hasAndroidManifest = true;
    }
  }

  const hasSettingsGradle =
    blobsByLower.has('settings.gradle') || blobsByLower.has('settings.gradle.kts');
  const hasRootBuildGradle =
    blobsByLower.has('build.gradle') || blobsByLower.has('build.gradle.kts');

  const gradlewBlob = blobsByLower.get('gradlew');
  const hasGradlew = Boolean(gradlewBlob);
  const hasWrapperJar = blobsByLower.has('gradle/wrapper/gradle-wrapper.jar');
  const wrapperPropsBlob = blobsByLower.get('gradle/wrapper/gradle-wrapper.properties');
  const hasWrapperProps = Boolean(wrapperPropsBlob);

  let wrapperStatus: GradleWrapperStatus = 'missing';
  if (hasGradlew && hasWrapperJar && hasWrapperProps) {
    wrapperStatus = 'complete';
  } else if (hasGradlew || hasWrapperJar || hasWrapperProps) {
    wrapperStatus = 'partial';
  }

  let detectedGradleVersion: string | null = null;
  if (wrapperPropsBlob && (wrapperPropsBlob.size ?? 0) <= 64_000) {
    try {
      const propsText = await fetchBlobText(
        rawToken,
        safeOwner,
        safeRepo,
        wrapperPropsBlob.sha
      );
      if (propsText) {
        detectedGradleVersion = parseGradleVersionFromProps(propsText);
      }
    } catch {
      // Optional detail; fallback version will be used with a clear note
    }
  }

  const hasGradleFiles = hasSettingsGradle || hasRootBuildGradle || hasModuleBuildGradle;
  const isAndroidGradleProject = hasGradleFiles && hasAndroidManifest;

  const missingItems: string[] = [];
  const notes: string[] = [];

  if (!hasGradleFiles) {
    missingItems.push('Gradle project files (settings.gradle / build.gradle) at the repository root');
  } else {
    if (!hasSettingsGradle) {
      missingItems.push('settings.gradle or settings.gradle.kts at the repository root');
    }
    if (!hasRootBuildGradle && !hasModuleBuildGradle) {
      missingItems.push('build.gradle or build.gradle.kts');
    }
  }

  if (!hasAndroidManifest) {
    missingItems.push('AndroidManifest.xml');
  }

  let isValidWrapperScript = false;
  let invalidWrapperReason: string | null = null;
  if (wrapperStatus === 'complete' && gradlewBlob) {
    if ((gradlewBlob.size ?? 0) > MAX_GRADLEW_BYTES) {
      invalidWrapperReason =
        'gradlew is unusually large and does not look like a standard wrapper script';
    } else {
      try {
        const gradlewText = await fetchBlobText(
          rawToken,
          safeOwner,
          safeRepo,
          gradlewBlob.sha
        );
        if (gradlewText === null) {
          invalidWrapperReason =
            'could not read gradlew to verify it is a standard wrapper script';
        } else {
          const check = validateGradleWrapperScript(gradlewText);
          isValidWrapperScript = check.valid;
          invalidWrapperReason = check.reason;
        }
      } catch {
        invalidWrapperReason =
          'could not read gradlew to verify it is a standard wrapper script';
      }
    }
  }

  if (wrapperStatus === 'complete') {
    if (isValidWrapperScript) {
      notes.push(
        detectedGradleVersion
          ? `Gradle wrapper found (Gradle ${detectedGradleVersion}). The workflow uses ./gradlew assembleDebug.`
          : 'Gradle wrapper found. The workflow uses ./gradlew assembleDebug.'
      );
    } else {
      const versionToUse = detectedGradleVersion ?? DEFAULT_FALLBACK_GRADLE_VERSION;
      const reasonText =
        invalidWrapperReason ??
        'gradlew is not a valid standard wrapper script that starts gradle-wrapper.jar through Java';
      missingItems.push(
        `Invalid Gradle wrapper script: ${reasonText}. Using gradle/actions/setup-gradle with Gradle ${versionToUse} and running "gradle assembleDebug --no-daemon" instead of ./gradlew.`
      );
      notes.push(
        detectedGradleVersion
          ? `Using gradle/actions/setup-gradle with Gradle ${detectedGradleVersion} (from gradle-wrapper.properties) instead of ./gradlew because ${reasonText}.`
          : `Using gradle/actions/setup-gradle with Gradle ${DEFAULT_FALLBACK_GRADLE_VERSION} instead of ./gradlew because ${reasonText}. Change gradle-version if your project needs a different version.`
      );
    }
  } else if (wrapperStatus === 'partial') {
    const missingWrapperParts: string[] = [];
    if (!hasGradlew) missingWrapperParts.push('gradlew');
    if (!hasWrapperJar) missingWrapperParts.push('gradle/wrapper/gradle-wrapper.jar');
    if (!hasWrapperProps) missingWrapperParts.push('gradle/wrapper/gradle-wrapper.properties');
    missingItems.push(`Incomplete Gradle wrapper (missing: ${missingWrapperParts.join(', ')})`);
    notes.push(
      detectedGradleVersion
        ? `Using gradle/actions/setup-gradle with Gradle ${detectedGradleVersion} because the wrapper is incomplete.`
        : `Using gradle/actions/setup-gradle with Gradle ${DEFAULT_FALLBACK_GRADLE_VERSION} because the wrapper is incomplete. Change gradle-version if your project needs a different version.`
    );
  } else {
    notes.push(
      `No Gradle wrapper found (gradlew, gradle/wrapper/gradle-wrapper.jar, gradle/wrapper/gradle-wrapper.properties). The proposed workflow installs Gradle ${DEFAULT_FALLBACK_GRADLE_VERSION} via gradle/actions/setup-gradle. Adjust gradle-version if your Android Gradle Plugin requires another version.`
    );
  }

  if (truncated) {
    notes.push('This repository is very large, so GitHub only returned part of the file tree.');
  }

  const workflows: ExistingWorkflowInfo[] = [];
  for (const wf of workflowEntries) {
    try {
      const yaml = await fetchBlobText(rawToken, safeOwner, safeRepo, wf.sha);
      if (yaml !== null) {
        workflows.push(analyzeWorkflowYaml(wf.path, yaml));
      }
    } catch {
      workflows.push({
        path: wf.path,
        name: null,
        buildsApk: false,
        hasWorkflowDispatch: false,
        uploadsArtifact: false,
      });
    }
  }

  workflows.sort((a, b) =>
    a.path.localeCompare(b.path, undefined, { numeric: true, sensitivity: 'base' })
  );

  const apkWorkflows = workflows.filter((w) => w.buildsApk);
  const existingWorkflowPathsLower = new Set(workflows.map((w) => w.path.toLowerCase()));
  const proposedUsesWrapper = wrapperStatus === 'complete' && isValidWrapperScript;
  const proposedGradleVersion = proposedUsesWrapper
    ? detectedGradleVersion
    : (detectedGradleVersion ?? DEFAULT_FALLBACK_GRADLE_VERSION);
  const proposedPath = pickWorkflowPath(existingWorkflowPathsLower);
  const proposedContent = buildProposedApkWorkflowYaml(
    proposedUsesWrapper,
    proposedGradleVersion
  );

  const project: AndroidProjectCheck = {
    isAndroidGradleProject,
    hasSettingsGradle,
    hasRootBuildGradle,
    hasModuleBuildGradle,
    hasAndroidManifest,
    wrapperStatus,
    hasGradlew,
    hasWrapperJar,
    hasWrapperProps,
    detectedGradleVersion,
    missingItems,
    notes,
  };

  return {
    baseCommitSha: headCommitSha,
    baseTreeSha,
    truncated,
    project,
    workflows,
    apkWorkflows,
    proposedPath,
    proposedContent,
    proposedUsesWrapper,
    proposedGradleVersion,
  };
}

export async function commitWorkflowFile(
  rawToken: string,
  linkedRepo: GitHubLinkedRepo,
  baseCommitSha: string,
  baseTreeSha: string,
  workflowPath: string,
  content: string,
  commitMessage: string
): Promise<WorkflowCommitResult> {
  const { owner, repo, branch } = linkedRepo;
  const safeOwner = encodeURIComponent(owner);
  const safeRepo = encodeURIComponent(repo);
  const refPath = encodeRefPath(branch);
  const cleanPath = normalizePath(workflowPath);

  if (!/^\.github\/workflows\/[^/]+\.(?:ya?ml)$/i.test(cleanPath)) {
    throw new Error('Workflow file path must be inside .github/workflows/.');
  }

  const latestHeadSha = await fetchBranchHeadSha(rawToken, owner, repo, branch);
  if (latestHeadSha !== baseCommitSha) {
    throw new Error(
      'The remote branch has changed on GitHub. Commit stopped to avoid overwriting remote work (force-push is disabled). Check again to sync.'
    );
  }

  const wrapPermissionError = (err: unknown): Error => {
    if (
      err instanceof GitHubApiError &&
      err.status === 403 &&
      err.rateLimitWaitMs === null
    ) {
      return new Error(
        'GitHub denied writing to .github/workflows/. On your fine-grained token, enable both "Contents: Read and write" and "Workflows: Read and write", then try again.'
      );
    }
    return err instanceof Error ? err : new Error('Could not commit workflow file.');
  };

  let createdBlob: { sha?: unknown };
  try {
    createdBlob = await githubRequestJson<{ sha?: unknown }>(
      rawToken,
      'POST',
      `/repos/${safeOwner}/${safeRepo}/git/blobs`,
      {
        content: encodeUtf8ToBase64(content),
        encoding: 'base64',
      }
    );
  } catch (err) {
    throw wrapPermissionError(err);
  }

  if (typeof createdBlob.sha !== 'string' || !createdBlob.sha) {
    throw new Error('GitHub did not return a blob ID for the workflow file.');
  }

  let newTree: { sha?: unknown };
  try {
    newTree = await githubRequestJson<{ sha?: unknown }>(
      rawToken,
      'POST',
      `/repos/${safeOwner}/${safeRepo}/git/trees`,
      {
        base_tree: baseTreeSha,
        tree: [
          {
            path: cleanPath,
            mode: '100644',
            type: 'blob',
            sha: createdBlob.sha,
          },
        ],
      }
    );
  } catch (err) {
    throw wrapPermissionError(err);
  }

  if (typeof newTree.sha !== 'string' || !newTree.sha) {
    throw new Error('GitHub did not return a tree ID for this commit.');
  }

  let newCommit: { sha?: unknown };
  try {
    newCommit = await githubRequestJson<{ sha?: unknown }>(
      rawToken,
      'POST',
      `/repos/${safeOwner}/${safeRepo}/git/commits`,
      {
        message: commitMessage.trim() || 'Add GitHub Actions workflow to build debug APK',
        tree: newTree.sha,
        parents: [baseCommitSha],
      }
    );
  } catch (err) {
    throw wrapPermissionError(err);
  }

  if (typeof newCommit.sha !== 'string' || !newCommit.sha) {
    throw new Error('GitHub did not return a commit ID.');
  }

  try {
    await githubRequestJson<unknown>(
      rawToken,
      'PATCH',
      `/repos/${safeOwner}/${safeRepo}/git/refs/heads/${refPath}`,
      {
        sha: newCommit.sha,
        force: false,
      }
    );
  } catch (err) {
    if (err instanceof GitHubApiError && err.status === 422) {
      throw new Error(
        'The remote branch changed while committing. Commit stopped to avoid overwriting remote work (force-push is disabled). Check again to sync.'
      );
    }
    throw wrapPermissionError(err);
  }

  return {
    repo: { owner, repo, branch, commitSha: newCommit.sha },
    commitSha: newCommit.sha,
    path: cleanPath,
    content,
  };
}

function getWorkflowFileName(workflowPath: string): string {
  const parts = normalizePath(workflowPath).split('/');
  return parts[parts.length - 1] ?? workflowPath;
}

function mapWorkflowRunPhase(
  status: string | null,
  conclusion: string | null
): WorkflowRunPhase {
  if (status === 'completed') {
    return conclusion === 'success' ? 'success' : 'failed';
  }
  if (status === 'in_progress') {
    return 'running';
  }
  return 'queued';
}

interface RawWorkflowRun {
  id?: unknown;
  status?: unknown;
  conclusion?: unknown;
  html_url?: unknown;
  created_at?: unknown;
  updated_at?: unknown;
}

function redactToken(text: string, token: string): string {
  if (!token) return text;
  return text.split(token).join('[redacted]');
}

function formatDispatchError(
  details: {
    status: string;
    message: string;
    acceptedPermissions: string;
    owner: string;
    repo: string;
    branch: string;
    workflowFile: string;
  },
  token: string
): string {
  const lines = [
    `HTTP status: ${details.status}`,
    `GitHub message: ${details.message}`,
    `X-Accepted-GitHub-Permissions: ${details.acceptedPermissions}`,
    `Repo: ${details.owner}/${details.repo}`,
    `Branch: ${details.branch}`,
    `Workflow file: ${details.workflowFile}`,
  ];
  return redactToken(lines.join('\n'), token);
}

export async function triggerWorkflowDispatch(
  rawToken: string,
  linkedRepo: GitHubLinkedRepo,
  workflowPath: string
): Promise<void> {
  const token = rawToken.trim();
  const { owner, repo, branch } = linkedRepo;
  const workflowFileName = getWorkflowFileName(workflowPath);
  const workflowLabel =
    workflowPath === workflowFileName
      ? workflowFileName
      : `${workflowFileName} (${workflowPath})`;

  if (!token) {
    throw new Error(
      formatDispatchError(
        {
          status: 'none (token missing)',
          message: 'GitHub token is missing. Connect in Settings first.',
          acceptedPermissions: '(not available)',
          owner,
          repo,
          branch,
          workflowFile: workflowLabel,
        },
        ''
      )
    );
  }

  const safeOwner = encodeURIComponent(owner);
  const safeRepo = encodeURIComponent(repo);
  const workflowFile = encodeURIComponent(workflowFileName);

  let response: Response;
  try {
    response = await fetch(
      `${GITHUB_API_BASE}/repos/${safeOwner}/${safeRepo}/actions/workflows/${workflowFile}/dispatches`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': GITHUB_API_VERSION,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ ref: branch }),
      }
    );
  } catch {
    throw new Error(
      formatDispatchError(
        {
          status: 'none (network error)',
          message: 'Could not reach GitHub. Check your internet connection.',
          acceptedPermissions: '(not readable)',
          owner,
          repo,
          branch,
          workflowFile: workflowLabel,
        },
        token
      )
    );
  }

  if (!response.ok) {
    let exactMessage = '(no message in response)';
    try {
      const text = await response.text();
      if (text.trim()) {
        try {
          const parsed = JSON.parse(text) as { message?: unknown };
          if (typeof parsed.message === 'string' && parsed.message.length > 0) {
            exactMessage = parsed.message;
          }
        } catch {
          exactMessage = '(response was not JSON)';
        }
      }
    } catch {
      exactMessage = '(could not read response body)';
    }

    const headerValue = response.headers.get('X-Accepted-GitHub-Permissions');
    const acceptedPermissions =
      headerValue !== null && headerValue.trim().length > 0
        ? headerValue
        : '(not readable)';

    throw new Error(
      formatDispatchError(
        {
          status: String(response.status),
          message: exactMessage,
          acceptedPermissions,
          owner,
          repo,
          branch,
          workflowFile: workflowLabel,
        },
        token
      )
    );
  }
}

export async function fetchWorkflowRunIds(
  rawToken: string,
  linkedRepo: GitHubLinkedRepo,
  workflowPath: string
): Promise<Set<number>> {
  const { owner, repo, branch } = linkedRepo;
  const safeOwner = encodeURIComponent(owner);
  const safeRepo = encodeURIComponent(repo);
  const workflowFile = encodeURIComponent(getWorkflowFileName(workflowPath));
  const safeBranch = encodeURIComponent(branch);

  try {
    const data = await githubGetJson<{ workflow_runs?: unknown }>(
      rawToken,
      `/repos/${safeOwner}/${safeRepo}/actions/workflows/${workflowFile}/runs?branch=${safeBranch}&event=workflow_dispatch&per_page=10`
    );
    const ids = new Set<number>();
    if (Array.isArray(data.workflow_runs)) {
      for (const item of data.workflow_runs) {
        const raw = item as RawWorkflowRun;
        if (typeof raw.id === 'number') {
          ids.add(raw.id);
        }
      }
    }
    return ids;
  } catch {
    return new Set<number>();
  }
}

export async function fetchNewWorkflowRun(
  rawToken: string,
  linkedRepo: GitHubLinkedRepo,
  workflowPath: string,
  existingRunIds: Set<number>,
  dispatchedAtMs: number,
  trackedRunId?: number | null
): Promise<WorkflowRunInfo | null> {
  const { owner, repo, branch } = linkedRepo;
  const safeOwner = encodeURIComponent(owner);
  const safeRepo = encodeURIComponent(repo);
  const workflowFile = encodeURIComponent(getWorkflowFileName(workflowPath));
  const safeBranch = encodeURIComponent(branch);

  let data: { workflow_runs?: unknown };
  try {
    data = await githubGetJson<{ workflow_runs?: unknown }>(
      rawToken,
      `/repos/${safeOwner}/${safeRepo}/actions/workflows/${workflowFile}/runs?branch=${safeBranch}&event=workflow_dispatch&per_page=10`
    );
  } catch (err) {
    if (
      err instanceof GitHubApiError &&
      err.status === 403 &&
      err.rateLimitWaitMs === null
    ) {
      throw new Error(
        'GitHub denied reading workflow runs. On your fine-grained token, enable "Actions: Read and write", then try again.'
      );
    }
    throw err instanceof Error ? err : new Error('Could not check workflow status.');
  }

  if (!Array.isArray(data.workflow_runs)) {
    return null;
  }

  let matched: RawWorkflowRun | null = null;
  for (const item of data.workflow_runs) {
    if (typeof item !== 'object' || item === null) continue;
    const raw = item as RawWorkflowRun;
    if (typeof raw.id !== 'number') continue;

    if (typeof trackedRunId === 'number') {
      if (raw.id === trackedRunId) {
        matched = raw;
        break;
      }
      continue;
    }

    if (existingRunIds.has(raw.id)) {
      continue;
    }

    if (typeof raw.created_at === 'string') {
      const createdMs = Date.parse(raw.created_at);
      if (!Number.isNaN(createdMs) && createdMs < dispatchedAtMs - 30_000) {
        continue;
      }
    }

    matched = raw;
    break;
  }

  if (!matched || typeof matched.id !== 'number') {
    return null;
  }

  const status = typeof matched.status === 'string' ? matched.status : null;
  const conclusion = typeof matched.conclusion === 'string' ? matched.conclusion : null;

  return {
    id: matched.id,
    workflowPath,
    status,
    conclusion,
    phase: mapWorkflowRunPhase(status, conclusion),
    htmlUrl: typeof matched.html_url === 'string' ? matched.html_url : null,
    createdAt: typeof matched.created_at === 'string' ? matched.created_at : null,
    updatedAt: typeof matched.updated_at === 'string' ? matched.updated_at : null,
  };
}

export function isSafeGitHubRunUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    if (
      parsed.protocol === 'https:' &&
      (parsed.hostname === 'github.com' || parsed.hostname.endsWith('.github.com'))
    ) {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

const ANSI_ESCAPE_REGEX = /\u001b\[[0-9;]*[A-Za-z]/g;
const LOG_TIMESTAMP_REGEX = /^\d{4}-\d{2}-\d{2}T[\d:.]+Z\s?/;
const MAX_ERROR_LINES = 25;
const FALLBACK_TAIL_LINES = 15;

function cleanLogLine(line: string): string {
  return line.replace(ANSI_ESCAPE_REGEX, '').replace(LOG_TIMESTAMP_REGEX, '').trimEnd();
}

function isErrorLogLine(line: string): boolean {
  if (!line.trim()) return false;
  if (/^##\[(?:group|endgroup|command|debug)\]/i.test(line)) return false;
  if (/^##\[error\]/i.test(line)) return true;
  if (/^FAILURE:\s*Build failed/i.test(line)) return true;
  if (/^>\s*Task\s+.*FAILED$/i.test(line)) return true;
  if (/^\*\s*What went wrong:/i.test(line)) return true;
  if (/^e:\s+/i.test(line)) return true;
  if (
    /\b(?:error|exception|fatal|failed|cannot find symbol|unresolved reference|could not resolve|could not find|permission denied|no such file)\b/i.test(
      line
    )
  ) {
    if (/^##\[warning\]/i.test(line)) return false;
    return true;
  }
  return false;
}

function extractErrorLinesFromLog(rawLog: string): string[] {
  const cleanedLines = rawLog
    .split(/\r?\n/)
    .map(cleanLogLine)
    .filter((line) => line.trim().length > 0 && !/^##\[(?:group|endgroup)\]/i.test(line));

  const picked: string[] = [];
  const pushUnique = (line: string) => {
    const formatted = line.replace(/^##\[error\]\s*/i, 'ERROR: ').trim();
    if (!formatted) return;
    if (picked[picked.length - 1] !== formatted) {
      picked.push(formatted);
    }
  };

  for (let i = 0; i < cleanedLines.length; i++) {
    const line = cleanedLines[i];
    if (/^\*\s*What went wrong:/i.test(line)) {
      pushUnique(line);
      for (let j = i + 1; j <= i + 4 && j < cleanedLines.length; j++) {
        const next = cleanedLines[j];
        if (/^\*\s*Try:/i.test(next)) break;
        pushUnique(next);
      }
      continue;
    }

    if (isErrorLogLine(line)) {
      pushUnique(line);
    }
  }

  if (picked.length > 0) {
    return picked.slice(-MAX_ERROR_LINES);
  }

  return cleanedLines.slice(-FALLBACK_TAIL_LINES).map((line) => line.trim());
}

interface RawWorkflowJobStep {
  name?: unknown;
  conclusion?: unknown;
}

interface RawWorkflowJob {
  id?: unknown;
  name?: unknown;
  conclusion?: unknown;
  steps?: unknown;
}

export async function fetchFailedRunLogDetails(
  rawToken: string,
  linkedRepo: GitHubLinkedRepo,
  runId: number
): Promise<WorkflowFailureDetails> {
  const token = rawToken.trim();
  const safeOwner = encodeURIComponent(linkedRepo.owner);
  const safeRepo = encodeURIComponent(linkedRepo.repo);

  let jobs: RawWorkflowJob[] = [];
  try {
    const data = await githubGetJson<{ jobs?: unknown }>(
      token,
      `/repos/${safeOwner}/${safeRepo}/actions/runs/${runId}/jobs?per_page=30`
    );
    if (Array.isArray(data.jobs)) {
      jobs = data.jobs.filter(
        (item): item is RawWorkflowJob => typeof item === 'object' && item !== null
      );
    }
  } catch {
    return {
      jobName: null,
      failedSteps: [],
      errorLines: [],
      logUnavailableReason:
        'Could not load job details from GitHub. Open the run page to inspect the full log.',
    };
  }

  const failedJob =
    jobs.find((j) => j.conclusion === 'failure' || j.conclusion === 'timed_out') ??
    jobs.find((j) => j.conclusion !== null && j.conclusion !== 'success' && j.conclusion !== 'skipped') ??
    jobs[0];

  if (!failedJob || typeof failedJob.id !== 'number') {
    return {
      jobName: null,
      failedSteps: [],
      errorLines: [],
      logUnavailableReason:
        'No job logs were available for this run. Open the run page on GitHub for details.',
    };
  }

  const jobName = typeof failedJob.name === 'string' ? failedJob.name : null;
  const failedSteps: string[] = [];
  if (Array.isArray(failedJob.steps)) {
    for (const stepItem of failedJob.steps) {
      if (typeof stepItem !== 'object' || stepItem === null) continue;
      const step = stepItem as RawWorkflowJobStep;
      if (
        typeof step.name === 'string' &&
        (step.conclusion === 'failure' ||
          step.conclusion === 'timed_out' ||
          step.conclusion === 'cancelled')
      ) {
        failedSteps.push(step.name);
      }
    }
  }

  try {
    const response = await fetch(
      `${GITHUB_API_BASE}/repos/${safeOwner}/${safeRepo}/actions/jobs/${failedJob.id}/logs`,
      {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': GITHUB_API_VERSION,
        },
      }
    );

    if (!response.ok) {
      return {
        jobName,
        failedSteps,
        errorLines: [],
        logUnavailableReason: `Could not download the job log (status ${response.status}). Open the run page on GitHub to view the log.`,
      };
    }

    const logText = await response.text();
    const errorLines = extractErrorLinesFromLog(logText);
    if (errorLines.length === 0) {
      return {
        jobName,
        failedSteps,
        errorLines: [],
        logUnavailableReason:
          'The job log was empty. Open the run page on GitHub to inspect the details.',
      };
    }

    return {
      jobName,
      failedSteps,
      errorLines,
      logUnavailableReason: null,
    };
  } catch {
    return {
      jobName,
      failedSteps,
      errorLines: [],
      logUnavailableReason:
        'This browser could not fetch the job log directly from GitHub (often blocked by cross-origin restrictions). Open the run page on GitHub to see the full error log.',
    };
  }
}

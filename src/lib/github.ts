import type {
  GitHubBranch,
  GitHubImportProgress,
  GitHubImportResult,
  GitHubLinkedRepo,
  GitHubPushFileChange,
  GitHubPushPreview,
  GitHubPushResult,
  GitHubRepo,
  ProjectFile,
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

  const skipped: string[] = [];
  const candidates: Array<{ path: string; sha: string }> = [];
  const seenLower = new Set<string>();

  for (const entry of rawEntries) {
    if (entry.type !== 'blob') continue;
    if (typeof entry.path !== 'string' || typeof entry.sha !== 'string') continue;

    const cleanPath = normalizePath(entry.path);
    if (!isSafeRelativePath(cleanPath)) {
      skipped.push(entry.path);
      continue;
    }

    if (hasBinaryExtension(cleanPath)) {
      skipped.push(cleanPath);
      continue;
    }

    if (typeof entry.size === 'number' && entry.size > MAX_FILE_BYTES) {
      skipped.push(cleanPath);
      continue;
    }

    const lower = cleanPath.toLowerCase();
    if (seenLower.has(lower)) {
      skipped.push(cleanPath);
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
      batch.map(async (item) => {
        const blob = await getWithRetries<{ content?: unknown; encoding?: unknown }>(
          `/repos/${safeOwner}/${safeRepo}/git/blobs/${encodeURIComponent(item.sha)}`,
          item.path,
          () => completed,
          candidates.length
        );

        if (blob.encoding !== 'base64' || typeof blob.content !== 'string') {
          return { skipped: item.path as string | null, file: null };
        }

        const bytes = decodeBase64ToBytes(blob.content);
        if (isLikelyBinary(bytes)) {
          return { skipped: item.path, file: null };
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

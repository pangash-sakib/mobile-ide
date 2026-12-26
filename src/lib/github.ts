import type { GitHubBranch, GitHubImportResult, GitHubRepo } from '../types.ts';
import { normalizePath } from './language.ts';

const GITHUB_API_BASE = 'https://api.github.com';
const GITHUB_API_VERSION = '2022-11-28';
const MAX_FILE_BYTES = 1_000_000;
const BLOB_FETCH_CONCURRENCY = 6;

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

async function githubGetJson<T>(rawToken: string, apiPath: string): Promise<T> {
  const token = rawToken.trim();
  if (!token) {
    throw new Error('GitHub token is missing. Connect in Settings first.');
  }

  let response: Response;
  try {
    response = await fetch(`${GITHUB_API_BASE}${apiPath}`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': GITHUB_API_VERSION,
      },
    });
  } catch {
    throw new Error('Could not reach GitHub. Check your internet connection.');
  }

  if (response.status === 401) {
    throw new Error('Token was rejected by GitHub. Check that it is correct and has not expired.');
  }

  if (response.status === 403) {
    throw new Error('Access denied by GitHub. Check the token permissions or rate limit.');
  }

  if (response.status === 404) {
    throw new Error('Repository or branch was not found, or your token cannot access it.');
  }

  if (response.status === 409) {
    throw new Error('This repository or branch appears to be empty.');
  }

  if (!response.ok) {
    throw new Error(`GitHub request failed (status ${response.status}).`);
  }

  try {
    return (await response.json()) as T;
  } catch {
    throw new Error('Received an unexpected response from GitHub.');
  }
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
  onProgress?: (done: number, total: number) => void
): Promise<GitHubImportResult> {
  const safeOwner = encodeURIComponent(owner);
  const safeRepo = encodeURIComponent(repo);

  const treeResponse = await githubGetJson<{ tree?: unknown; truncated?: unknown }>(
    rawToken,
    `/repos/${safeOwner}/${safeRepo}/git/trees/${encodeURIComponent(commitSha)}?recursive=1`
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

  onProgress?.(0, candidates.length);

  for (let i = 0; i < candidates.length; i += BLOB_FETCH_CONCURRENCY) {
    const batch = candidates.slice(i, i + BLOB_FETCH_CONCURRENCY);
    const results = await Promise.all(
      batch.map(async (item) => {
        const blob = await githubGetJson<{ content?: unknown; encoding?: unknown }>(
          rawToken,
          `/repos/${safeOwner}/${safeRepo}/git/blobs/${encodeURIComponent(item.sha)}`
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

    onProgress?.(completed, candidates.length);
  }

  return {
    repo: { owner, repo, branch, commitSha },
    files,
    skipped,
    truncated,
  };
}

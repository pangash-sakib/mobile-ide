const GITHUB_API_BASE = 'https://api.github.com';
const GITHUB_API_VERSION = '2022-11-28';

export interface GitHubUser {
  login: string;
}

export async function fetchAuthenticatedUser(rawToken: string): Promise<GitHubUser> {
  const token = rawToken.trim();
  if (!token) {
    throw new Error('Enter a GitHub fine-grained personal access token.');
  }

  let response: Response;
  try {
    response = await fetch(`${GITHUB_API_BASE}/user`, {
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

  if (!response.ok) {
    throw new Error(`GitHub request failed (status ${response.status}).`);
  }

  let data: unknown;
  try {
    data = await response.json();
  } catch {
    throw new Error('Received an unexpected response from GitHub.');
  }

  const login =
    typeof data === 'object' && data !== null && 'login' in data
      ? (data as { login: unknown }).login
      : null;

  if (typeof login !== 'string' || !login.trim()) {
    throw new Error('GitHub did not return a username for this token.');
  }

  return { login: login.trim() };
}

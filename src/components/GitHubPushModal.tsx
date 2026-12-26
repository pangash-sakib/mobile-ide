import { AlertCircle, FolderGit2, GitCommitHorizontal } from 'lucide-react';
import type { FormEvent } from 'react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { commitAndPushChanges, prepareGitHubPush } from '../lib/github.ts';
import type {
  GitHubLinkedRepo,
  GitHubPushPreview,
  GitHubPushResult,
  ProjectFile,
} from '../types.ts';
import { Modal } from './Modal.tsx';

interface GitHubPushModalProps {
  token: string;
  linkedRepo: GitHubLinkedRepo | null;
  getLatestFiles: () => Promise<ProjectFile[]>;
  onClose: () => void;
  onOpenImport: () => void;
  onPushed: (result: GitHubPushResult) => Promise<void>;
}

export function GitHubPushModal({
  token,
  linkedRepo,
  getLatestFiles,
  onClose,
  onOpenImport,
  onPushed,
}: GitHubPushModalProps) {
  const [loading, setLoading] = useState(Boolean(linkedRepo));
  const [preview, setPreview] = useState<GitHubPushPreview | null>(null);
  const [commitMessage, setCommitMessage] = useState('');
  const [confirmDeletes, setConfirmDeletes] = useState(false);
  const [isPushing, setIsPushing] = useState(false);
  const [progressLabel, setProgressLabel] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!linkedRepo) {
      setLoading(false);
      setPreview(null);
      return;
    }

    let cancelled = false;
    const repo = linkedRepo;

    async function loadPreview() {
      setLoading(true);
      setError(null);
      setPreview(null);
      setConfirmDeletes(false);

      try {
        const latestFiles = await getLatestFiles();
        if (cancelled) return;
        const result = await prepareGitHubPush(token, repo, latestFiles);
        if (cancelled) return;
        setPreview(result);
      } catch (err) {
        if (cancelled) return;
        setError(
          err instanceof Error ? err.message : 'Could not compare local files with GitHub.'
        );
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    }

    void loadPreview();
    return () => {
      cancelled = true;
    };
  }, [token, linkedRepo, getLatestFiles]);

  const changedCount = useMemo(() => {
    if (!preview || preview.status !== 'ready') return 0;
    const deleteCount = confirmDeletes ? preview.missingRemote.length : 0;
    return preview.added.length + preview.modified.length + deleteCount;
  }, [preview, confirmDeletes]);

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!linkedRepo || !preview || preview.status !== 'ready') return;

    const trimmed = commitMessage.trim();
    if (!trimmed) {
      setError('Enter a commit message.');
      return;
    }

    if (changedCount === 0) {
      setError('There are no selected changes to commit.');
      return;
    }

    setError(null);
    setIsPushing(true);
    setProgressLabel('Checking remote branch...');

    try {
      const deletePaths = confirmDeletes ? preview.missingRemote : [];
      const result = await commitAndPushChanges(
        token,
        linkedRepo,
        preview,
        trimmed,
        deletePaths,
        (label) => {
          if (mountedRef.current) {
            setProgressLabel(label);
          }
        }
      );

      if (!mountedRef.current) return;
      await onPushed(result);
    } catch (err) {
      if (!mountedRef.current) return;
      setError(err instanceof Error ? err.message : 'Could not push changes to GitHub.');
    } finally {
      if (mountedRef.current) {
        setIsPushing(false);
        setProgressLabel(null);
      }
    }
  };

  if (!linkedRepo) {
    return (
      <Modal title="Commit and push" onClose={onClose}>
        <div className="space-y-4">
          <p className="text-sm leading-relaxed text-slate-600 dark:text-[#c9d1d9]">
            Import a repository and branch from GitHub first so Pocket IDE knows which branch to compare and push to.
          </p>
          <div className="flex flex-col gap-2 sm:flex-row sm:justify-end">
            <button
              type="button"
              onClick={onClose}
              className="min-h-[44px] rounded-lg border border-slate-200 px-4 py-2 text-sm font-medium text-slate-700 transition-colors hover:bg-slate-100 dark:border-[#2b323b] dark:text-[#c9d1d9] dark:hover:bg-[#1c2128]"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={onOpenImport}
              className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-blue-700"
            >
              <FolderGit2 className="h-4 w-4" />
              Import from GitHub
            </button>
          </div>
        </div>
      </Modal>
    );
  }

  return (
    <Modal title="Commit and push" onClose={onClose}>
      <div className="space-y-4">
        <div className="space-y-1 rounded-lg border border-slate-200 bg-slate-50 p-3 text-sm dark:border-[#2b323b] dark:bg-[#0e1116]">
          <div className="flex items-center gap-2 font-semibold text-slate-900 dark:text-[#e6edf3]">
            <FolderGit2 className="h-4 w-4 shrink-0 text-blue-600 dark:text-blue-400" />
            <span className="font-code truncate">
              {linkedRepo.owner}/{linkedRepo.repo}
            </span>
          </div>
          <p className="text-xs text-slate-500 dark:text-[#8b949e]">
            Branch:{' '}
            <span className="font-code text-slate-700 dark:text-[#c9d1d9]">
              {linkedRepo.branch}
            </span>
          </p>
        </div>

        {loading && (
          <p className="py-4 text-center text-sm text-slate-500 dark:text-[#8b949e]">
            Comparing local files with GitHub...
          </p>
        )}

        {!loading && preview?.status === 'diverged' && (
          <div className="space-y-4">
            <div className="flex items-start gap-2.5 rounded-lg border border-amber-300 bg-amber-50 p-3.5 text-sm leading-relaxed text-amber-900 dark:border-amber-900/70 dark:bg-amber-950/40 dark:text-amber-200">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
              <p>
                This branch has changed on GitHub since you imported it. Pushing was stopped to avoid overwriting remote work (force-push is disabled). Import from GitHub again to sync with the latest version.
              </p>
            </div>
            <div className="flex flex-col gap-2 sm:flex-row sm:justify-end">
              <button
                type="button"
                onClick={onClose}
                className="min-h-[44px] rounded-lg border border-slate-200 px-4 py-2 text-sm font-medium text-slate-700 transition-colors hover:bg-slate-100 dark:border-[#2b323b] dark:text-[#c9d1d9] dark:hover:bg-[#1c2128]"
              >
                Close
              </button>
              <button
                type="button"
                onClick={onOpenImport}
                className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-blue-700"
              >
                <FolderGit2 className="h-4 w-4" />
                Import from GitHub
              </button>
            </div>
          </div>
        )}

        {!loading && preview?.status === 'ready' && (
          <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
            <div className="space-y-2">
              <div className="flex items-baseline justify-between gap-2 text-xs text-slate-500 dark:text-[#8b949e]">
                <span className="font-semibold text-slate-700 dark:text-[#c9d1d9]">
                  Changed files
                </span>
                <span className="tabular-nums">
                  {preview.added.length} added · {preview.modified.length} modified
                  {preview.missingRemote.length > 0
                    ? ` · ${preview.missingRemote.length} missing locally`
                    : ''}
                </span>
              </div>

              {preview.added.length === 0 &&
              preview.modified.length === 0 &&
              preview.missingRemote.length === 0 ? (
                <p className="rounded-lg border border-slate-200 px-3 py-3 text-sm text-slate-500 dark:border-[#2b323b] dark:text-[#8b949e]">
                  No changes to push. Your local files match GitHub.
                </p>
              ) : (
                <ul className="max-h-44 space-y-1 overflow-y-auto rounded-lg border border-slate-200 p-2 dark:border-[#2b323b]">
                  {preview.added.map((file) => (
                    <li
                      key={`add-${file.path}`}
                      className="flex items-center gap-2 px-1.5 py-1 text-xs"
                    >
                      <span className="font-code w-4 shrink-0 font-semibold text-emerald-700 dark:text-emerald-400">
                        A
                      </span>
                      <span className="font-code min-w-0 flex-1 truncate text-slate-800 dark:text-[#e6edf3]">
                        {file.path}
                      </span>
                    </li>
                  ))}
                  {preview.modified.map((file) => (
                    <li
                      key={`mod-${file.path}`}
                      className="flex items-center gap-2 px-1.5 py-1 text-xs"
                    >
                      <span className="font-code w-4 shrink-0 font-semibold text-amber-700 dark:text-amber-400">
                        M
                      </span>
                      <span className="font-code min-w-0 flex-1 truncate text-slate-800 dark:text-[#e6edf3]">
                        {file.path}
                      </span>
                    </li>
                  ))}
                  {preview.missingRemote.map((path) => (
                    <li
                      key={`del-${path}`}
                      className="flex items-center gap-2 px-1.5 py-1 text-xs"
                    >
                      <span className="font-code w-4 shrink-0 font-semibold text-red-700 dark:text-red-400">
                        D
                      </span>
                      <span
                        className={`font-code min-w-0 flex-1 truncate ${
                          confirmDeletes
                            ? 'text-red-700 line-through dark:text-red-300'
                            : 'text-slate-500 dark:text-[#8b949e]'
                        }`}
                      >
                        {path}
                      </span>
                    </li>
                  ))}
                </ul>
              )}

              {preview.truncated && (
                <p className="flex items-start gap-2 text-xs text-amber-700 dark:text-amber-300">
                  <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  This repository is very large, so GitHub only returned part of the file tree.
                </p>
              )}

              {preview.missingRemote.length > 0 && (
                <label className="flex min-h-[44px] cursor-pointer items-start gap-2.5 rounded-lg border border-slate-200 p-3 text-xs leading-relaxed text-slate-700 dark:border-[#2b323b] dark:text-[#c9d1d9]">
                  <input
                    type="checkbox"
                    checked={confirmDeletes}
                    disabled={isPushing}
                    onChange={(e) => setConfirmDeletes(e.target.checked)}
                    className="mt-0.5 h-4 w-4 shrink-0 accent-red-600"
                  />
                  <span>
                    Delete these{' '}
                    <strong className="tabular-nums">{preview.missingRemote.length}</strong>{' '}
                    remote {preview.missingRemote.length === 1 ? 'file' : 'files'} on GitHub.
                    Leave unchecked to keep them untouched on GitHub.
                  </span>
                </label>
              )}
            </div>

            <div className="space-y-1.5">
              <label
                htmlFor="github-commit-message"
                className="block text-sm font-medium text-slate-700 dark:text-[#c9d1d9]"
              >
                Commit message
              </label>
              <input
                id="github-commit-message"
                type="text"
                value={commitMessage}
                disabled={isPushing}
                onChange={(e) => {
                  setCommitMessage(e.target.value);
                  setError(null);
                }}
                placeholder="Describe your changes"
                className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2.5 text-base text-slate-900 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none disabled:opacity-50 dark:border-[#30363d] dark:bg-[#0e1116] dark:text-[#e6edf3] dark:placeholder:text-[#6b7684]"
              />
            </div>

            {isPushing && progressLabel && (
              <p className="text-xs text-slate-500 dark:text-[#8b949e]">{progressLabel}</p>
            )}

            {error && (
              <p className="text-xs font-medium text-red-600 dark:text-red-400" role="alert">
                {error}
              </p>
            )}

            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={onClose}
                disabled={isPushing}
                className="min-h-[44px] rounded-lg border border-slate-200 px-4 py-2 text-sm font-medium text-slate-700 transition-colors hover:bg-slate-100 disabled:opacity-50 dark:border-[#2b323b] dark:text-[#c9d1d9] dark:hover:bg-[#1c2128]"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={isPushing || changedCount === 0}
                className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-blue-700 disabled:opacity-50 whitespace-nowrap"
              >
                <GitCommitHorizontal className="h-4 w-4 shrink-0" />
                {isPushing ? 'Pushing...' : 'Commit & push'}
              </button>
            </div>
          </form>
        )}

        {!loading && !preview && error && (
          <div className="space-y-4">
            <p className="text-xs font-medium text-red-600 dark:text-red-400" role="alert">
              {error}
            </p>
            <div className="flex justify-end">
              <button
                type="button"
                onClick={onClose}
                className="min-h-[44px] rounded-lg border border-slate-200 px-4 py-2 text-sm font-medium text-slate-700 transition-colors hover:bg-slate-100 dark:border-[#2b323b] dark:text-[#c9d1d9] dark:hover:bg-[#1c2128]"
              >
                Close
              </button>
            </div>
          </div>
        )}
      </div>
    </Modal>
  );
}

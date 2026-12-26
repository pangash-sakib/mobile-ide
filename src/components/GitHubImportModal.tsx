import { AlertCircle, ArrowLeft, FolderGit2 } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  fetchBranches,
  fetchRepositories,
  fetchRepositoryTextFiles,
  ImportCancelledError,
} from '../lib/github.ts';
import type {
  GitHubBranch,
  GitHubImportProgress,
  GitHubImportResult,
  GitHubLinkedRepo,
  GitHubRepo,
} from '../types.ts';
import { Modal } from './Modal.tsx';

interface GitHubImportModalProps {
  token: string;
  lastRepo: GitHubLinkedRepo | null;
  existingPaths: string[];
  hasLocalFiles: boolean;
  onClose: () => void;
  onMerge: (result: GitHubImportResult, overwriteMatches: boolean) => Promise<void>;
  onReplaceAll: (result: GitHubImportResult) => Promise<void>;
}

const SKIPPED_PREVIEW_PAGE = 50;

export function GitHubImportModal({
  token,
  lastRepo,
  existingPaths,
  hasLocalFiles,
  onClose,
  onMerge,
  onReplaceAll,
}: GitHubImportModalProps) {
  const [repos, setRepos] = useState<GitHubRepo[]>([]);
  const [branches, setBranches] = useState<GitHubBranch[]>([]);
  const [selectedRepoKey, setSelectedRepoKey] = useState('');
  const [selectedBranchName, setSelectedBranchName] = useState('');

  const [loadingRepos, setLoadingRepos] = useState(true);
  const [loadingBranches, setLoadingBranches] = useState(false);
  const [loadingFiles, setLoadingFiles] = useState(false);
  const [applying, setApplying] = useState(false);
  const [progress, setProgress] = useState<GitHubImportProgress | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loadedResult, setLoadedResult] = useState<GitHubImportResult | null>(null);
  const [showSkippedList, setShowSkippedList] = useState(false);
  const [skippedLimit, setSkippedLimit] = useState(SKIPPED_PREVIEW_PAGE);

  const mountedRef = useRef(true);
  const abortControllerRef = useRef<AbortController | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortControllerRef.current?.abort();
      abortControllerRef.current = null;
    };
  }, []);

  // Load repositories when modal opens
  useEffect(() => {
    let cancelled = false;

    async function load() {
      setLoadingRepos(true);
      setError(null);
      try {
        const list = await fetchRepositories(token);
        if (cancelled) return;
        setRepos(list);

        if (list.length > 0) {
          const lastKey = lastRepo ? `${lastRepo.owner}/${lastRepo.repo}`.toLowerCase() : '';
          const matched = list.find((r) => r.fullName.toLowerCase() === lastKey);
          setSelectedRepoKey((matched ?? list[0]).fullName);
        }
      } catch (err) {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : 'Could not load repositories.');
      } finally {
        if (!cancelled) {
          setLoadingRepos(false);
        }
      }
    }

    void load();
    return () => {
      cancelled = true;
    };
  }, [token, lastRepo]);

  const selectedRepo = useMemo(
    () => repos.find((r) => r.fullName === selectedRepoKey) ?? null,
    [repos, selectedRepoKey]
  );

  // Load branches when selected repository changes
  useEffect(() => {
    if (!selectedRepo) {
      setBranches([]);
      setSelectedBranchName('');
      return;
    }

    let cancelled = false;
    const repo = selectedRepo;

    async function loadBranches() {
      setLoadingBranches(true);
      setError(null);
      try {
        const list = await fetchBranches(token, repo.owner, repo.name);
        if (cancelled) return;
        setBranches(list);

        if (list.length > 0) {
          const isSameLastRepo =
            lastRepo &&
            lastRepo.owner.toLowerCase() === repo.owner.toLowerCase() &&
            lastRepo.repo.toLowerCase() === repo.name.toLowerCase();
          const preferred = isSameLastRepo
            ? list.find((b) => b.name === lastRepo.branch)
            : list.find((b) => b.name === repo.defaultBranch);
          setSelectedBranchName((preferred ?? list[0]).name);
        } else {
          setSelectedBranchName('');
        }
      } catch (err) {
        if (cancelled) return;
        setBranches([]);
        setSelectedBranchName('');
        setError(err instanceof Error ? err.message : 'Could not load branches.');
      } finally {
        if (!cancelled) {
          setLoadingBranches(false);
        }
      }
    }

    void loadBranches();
    return () => {
      cancelled = true;
    };
  }, [token, selectedRepo, lastRepo]);

  const selectedBranch = useMemo(
    () => branches.find((b) => b.name === selectedBranchName) ?? null,
    [branches, selectedBranchName]
  );

  const conflictCount = useMemo(() => {
    if (!loadedResult) return 0;
    const existingSet = new Set(existingPaths.map((p) => p.toLowerCase()));
    return loadedResult.files.filter((f) => existingSet.has(f.path.toLowerCase())).length;
  }, [loadedResult, existingPaths]);

  const handleCancelDownload = () => {
    abortControllerRef.current?.abort();
  };

  const handleClose = () => {
    if (loadingFiles) {
      abortControllerRef.current?.abort();
    }
    onClose();
  };

  const handleLoadFiles = async () => {
    if (!selectedRepo || !selectedBranch) return;

    abortControllerRef.current?.abort();
    const controller = new AbortController();
    abortControllerRef.current = controller;

    setLoadingFiles(true);
    setError(null);
    setProgress({
      done: 0,
      total: 0,
      phase: 'tree',
      message: 'Reading repository file list...',
    });

    try {
      const result = await fetchRepositoryTextFiles(
        token,
        selectedRepo.owner,
        selectedRepo.name,
        selectedBranch.name,
        selectedBranch.commitSha,
        (nextProgress) => {
          if (mountedRef.current) {
            setProgress(nextProgress);
          }
        },
        controller.signal
      );

      if (!mountedRef.current) return;

      if (result.files.length === 0) {
        setError('No readable text files were found in this branch.');
        return;
      }

      setShowSkippedList(false);
      setSkippedLimit(SKIPPED_PREVIEW_PAGE);
      setLoadedResult(result);
    } catch (err) {
      if (!mountedRef.current) return;
      if (err instanceof ImportCancelledError) {
        setError(err.message);
      } else {
        setError(err instanceof Error ? err.message : 'Could not load files from GitHub.');
      }
    } finally {
      if (abortControllerRef.current === controller) {
        abortControllerRef.current = null;
      }
      if (mountedRef.current) {
        setLoadingFiles(false);
        setProgress(null);
      }
    }
  };

  const handleApplyMerge = async (overwriteMatches: boolean) => {
    if (!loadedResult) return;
    setApplying(true);
    setError(null);
    try {
      await onMerge(loadedResult, overwriteMatches);
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : 'Could not import files.');
      }
    } finally {
      if (mountedRef.current) {
        setApplying(false);
      }
    }
  };

  const handleApplyReplace = async () => {
    if (!loadedResult) return;
    setApplying(true);
    setError(null);
    try {
      await onReplaceAll(loadedResult);
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : 'Could not replace local files.');
      }
    } finally {
      if (mountedRef.current) {
        setApplying(false);
      }
    }
  };

  const progressFraction =
    progress && progress.total > 0 ? Math.min(1, progress.done / progress.total) : 0;

  return (
    <Modal title="Import from GitHub" onClose={handleClose}>
      {loadedResult ? (
        <div className="space-y-4">
          <div className="space-y-2 rounded-lg border border-slate-200 bg-slate-50 p-3.5 text-sm dark:border-[#2b323b] dark:bg-[#0e1116]">
            <div className="flex items-center gap-2 font-semibold text-slate-900 dark:text-[#e6edf3]">
              <FolderGit2 className="h-4 w-4 shrink-0 text-blue-600 dark:text-blue-400" />
              <span className="font-code truncate">
                {loadedResult.repo.owner}/{loadedResult.repo.repo}
              </span>
            </div>
            <p className="text-xs text-slate-500 dark:text-[#8b949e]">
              Branch: <span className="font-code text-slate-700 dark:text-[#c9d1d9]">{loadedResult.repo.branch}</span>
            </p>
          </div>

          <div className="space-y-2 text-sm leading-relaxed text-slate-600 dark:text-[#c9d1d9]">
            <p>
              Loaded{' '}
              <strong className="text-slate-900 dark:text-[#e6edf3] tabular-nums">
                {loadedResult.files.length}
              </strong>{' '}
              text {loadedResult.files.length === 1 ? 'file' : 'files'} from GitHub.
            </p>
            {conflictCount > 0 && (
              <p>
                <strong className="text-slate-900 dark:text-[#e6edf3] tabular-nums">
                  {conflictCount}
                </strong>{' '}
                {conflictCount === 1 ? 'file matches' : 'files match'} an existing local filename.
              </p>
            )}
            {loadedResult.skipped.length > 0 && (
              <div className="space-y-2 rounded-lg border border-amber-200 bg-amber-50/70 p-2.5 text-xs dark:border-amber-900/60 dark:bg-amber-950/30">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-amber-900 dark:text-amber-200">
                    Skipped{' '}
                    <strong className="tabular-nums">{loadedResult.skipped.length}</strong>{' '}
                    {loadedResult.skipped.length === 1 ? 'file' : 'files'}.
                  </span>
                  <button
                    type="button"
                    onClick={() => setShowSkippedList((prev) => !prev)}
                    className="min-h-[32px] rounded-md px-2 font-semibold text-amber-900 underline underline-offset-2 hover:bg-amber-100 dark:text-amber-200 dark:hover:bg-amber-950/70"
                  >
                    {showSkippedList ? 'Hide details' : 'View details'}
                  </button>
                </div>

                {showSkippedList && (
                  <div className="space-y-1.5">
                    <ul className="max-h-40 space-y-1.5 overflow-y-auto pr-0.5">
                      {loadedResult.skipped.slice(0, skippedLimit).map((entry, idx) => (
                        <li
                          key={`${entry.path}-${entry.reason}-${idx}`}
                          className="rounded-md border border-amber-200/80 bg-white p-2 dark:border-amber-900/50 dark:bg-[#0e1116]"
                        >
                          <div className="flex items-start justify-between gap-2">
                            <span className="font-code min-w-0 flex-1 break-all font-semibold text-slate-900 dark:text-[#e6edf3]">
                              {entry.name}
                            </span>
                            <span className="shrink-0 text-right text-amber-700 dark:text-amber-300">
                              {entry.reason}
                            </span>
                          </div>
                          <p className="font-code mt-0.5 break-all text-[11px] text-slate-500 dark:text-[#8b949e]">
                            {entry.path}
                          </p>
                        </li>
                      ))}
                    </ul>
                    {loadedResult.skipped.length > skippedLimit && (
                      <button
                        type="button"
                        onClick={() =>
                          setSkippedLimit((prev) => prev + SKIPPED_PREVIEW_PAGE)
                        }
                        className="min-h-[36px] w-full rounded-md border border-amber-300 bg-white px-2 py-1 font-medium text-amber-900 hover:bg-amber-100 dark:border-amber-900/60 dark:bg-[#161b22] dark:text-amber-200"
                      >
                        Show more ({loadedResult.skipped.length - skippedLimit} left)
                      </button>
                    )}
                  </div>
                )}
              </div>
            )}
            {loadedResult.truncated && (
              <p className="flex items-start gap-2 text-xs text-amber-700 dark:text-amber-300">
                <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                This repository is very large, so GitHub only returned part of the file tree.
              </p>
            )}
            {hasLocalFiles && (
              <p className="text-xs text-slate-500 dark:text-[#8b949e]">
                Choose how to import. Replacing local files will delete your current saved files in this browser.
              </p>
            )}
          </div>

          {error && (
            <p className="text-xs font-medium text-red-600 dark:text-red-400" role="alert">
              {error}
            </p>
          )}

          <div className="flex flex-col gap-2">
            {hasLocalFiles ? (
              <>
                {conflictCount > 0 ? (
                  <>
                    <button
                      type="button"
                      disabled={applying}
                      onClick={() => void handleApplyMerge(false)}
                      className="min-h-[44px] w-full rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-blue-700 disabled:opacity-50"
                    >
                      Add new files only (keep existing)
                    </button>
                    <button
                      type="button"
                      disabled={applying}
                      onClick={() => void handleApplyMerge(true)}
                      className="min-h-[44px] w-full rounded-lg border border-slate-300 px-4 py-2 text-sm font-semibold text-slate-800 transition-colors hover:bg-slate-100 disabled:opacity-50 dark:border-[#30363d] dark:text-[#e6edf3] dark:hover:bg-[#1c2128]"
                    >
                      Add and overwrite matching files
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    disabled={applying}
                    onClick={() => void handleApplyMerge(false)}
                    className="min-h-[44px] w-full rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-blue-700 disabled:opacity-50"
                  >
                    Add files to project
                  </button>
                )}

                <button
                  type="button"
                  disabled={applying}
                  onClick={() => void handleApplyReplace()}
                  className="min-h-[44px] w-full rounded-lg border border-red-300 px-4 py-2 text-sm font-semibold text-red-700 transition-colors hover:bg-red-50 disabled:opacity-50 dark:border-red-900/70 dark:text-red-300 dark:hover:bg-red-950/50"
                >
                  {applying ? 'Importing...' : 'Replace all local files'}
                </button>
              </>
            ) : (
              <button
                type="button"
                disabled={applying}
                onClick={() => void handleApplyReplace()}
                className="min-h-[44px] w-full rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-blue-700 disabled:opacity-50"
              >
                {applying ? 'Importing...' : 'Import files'}
              </button>
            )}

            <div className="grid grid-cols-2 gap-2 pt-1">
              <button
                type="button"
                disabled={applying}
                onClick={() => {
                  setLoadedResult(null);
                  setError(null);
                }}
                className="inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-lg px-3 py-2 text-sm font-medium text-slate-600 transition-colors hover:bg-slate-100 disabled:opacity-50 dark:text-[#8b949e] dark:hover:bg-[#1c2128]"
              >
                <ArrowLeft className="h-4 w-4" />
                Back
              </button>
              <button
                type="button"
                disabled={applying}
                onClick={onClose}
                className="min-h-[44px] rounded-lg px-3 py-2 text-sm font-medium text-slate-600 transition-colors hover:bg-slate-100 disabled:opacity-50 dark:text-[#8b949e] dark:hover:bg-[#1c2128]"
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      ) : (
        <div className="space-y-4">
          {loadingRepos ? (
            <p className="py-4 text-center text-sm text-slate-500 dark:text-[#8b949e]">
              Loading repositories...
            </p>
          ) : repos.length === 0 && !error ? (
            <p className="text-sm leading-relaxed text-slate-600 dark:text-[#c9d1d9]">
              No repositories found for this token. Check that your fine-grained token has access to at least one repository with Contents (Read) and Metadata (Read-only).
            </p>
          ) : (
            <>
              <div className="space-y-1.5">
                <label
                  htmlFor="github-repo-select"
                  className="block text-sm font-medium text-slate-700 dark:text-[#c9d1d9]"
                >
                  Repository
                </label>
                <select
                  id="github-repo-select"
                  value={selectedRepoKey}
                  disabled={loadingFiles || repos.length === 0}
                  onChange={(e) => {
                    setSelectedRepoKey(e.target.value);
                    setError(null);
                  }}
                  className="font-code min-h-[44px] w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-base text-slate-900 focus:border-blue-500 focus:outline-none disabled:opacity-50 dark:border-[#30363d] dark:bg-[#0e1116] dark:text-[#e6edf3]"
                >
                  {repos.map((repo) => (
                    <option key={repo.id} value={repo.fullName}>
                      {repo.fullName}
                      {repo.isPrivate ? ' (private)' : ''}
                    </option>
                  ))}
                </select>
              </div>

              <div className="space-y-1.5">
                <label
                  htmlFor="github-branch-select"
                  className="block text-sm font-medium text-slate-700 dark:text-[#c9d1d9]"
                >
                  Branch
                </label>
                <select
                  id="github-branch-select"
                  value={selectedBranchName}
                  disabled={loadingBranches || loadingFiles || branches.length === 0}
                  onChange={(e) => {
                    setSelectedBranchName(e.target.value);
                    setError(null);
                  }}
                  className="font-code min-h-[44px] w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-base text-slate-900 focus:border-blue-500 focus:outline-none disabled:opacity-50 dark:border-[#30363d] dark:bg-[#0e1116] dark:text-[#e6edf3]"
                >
                  {loadingBranches ? (
                    <option value="">Loading branches...</option>
                  ) : branches.length === 0 ? (
                    <option value="">No branches available</option>
                  ) : (
                    branches.map((branch) => (
                      <option key={branch.name} value={branch.name}>
                        {branch.name}
                      </option>
                    ))
                  )}
                </select>
              </div>
            </>
          )}

          {loadingFiles && progress && (
            <div className="space-y-2 rounded-lg border border-slate-200 bg-slate-50 p-3 dark:border-[#2b323b] dark:bg-[#0e1116]">
              <div className="flex items-center justify-between gap-2 text-xs text-slate-600 dark:text-[#c9d1d9]">
                <span className="min-w-0 flex-1">{progress.message}</span>
                {progress.total > 0 && (
                  <span className="shrink-0 font-medium tabular-nums">
                    {Math.round(progressFraction * 100)}%
                  </span>
                )}
              </div>
              {progress.total > 0 && (
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-200 dark:bg-[#2b323b]">
                  <div
                    className={`h-full w-full origin-left transition-transform duration-150 ${
                      progress.phase === 'rate-limit'
                        ? 'bg-amber-500'
                        : 'bg-blue-600 dark:bg-blue-500'
                    }`}
                    style={{ transform: `scaleX(${progressFraction})` }}
                  />
                </div>
              )}
              <p className="text-[11px] text-slate-500 dark:text-[#8b949e]">
                Your existing local files stay untouched until the entire import finishes and you confirm.
              </p>
            </div>
          )}

          {error && (
            <p className="text-xs font-medium text-red-600 dark:text-red-400" role="alert">
              {error}
            </p>
          )}

          <div className="flex justify-end gap-2">
            {loadingFiles ? (
              <button
                type="button"
                onClick={handleCancelDownload}
                className="min-h-[44px] rounded-lg border border-slate-300 px-4 py-2 text-sm font-semibold text-slate-800 transition-colors hover:bg-slate-100 dark:border-[#30363d] dark:text-[#e6edf3] dark:hover:bg-[#1c2128]"
              >
                Cancel import
              </button>
            ) : (
              <>
                <button
                  type="button"
                  onClick={handleClose}
                  className="min-h-[44px] rounded-lg border border-slate-200 px-4 py-2 text-sm font-medium text-slate-700 transition-colors hover:bg-slate-100 dark:border-[#2b323b] dark:text-[#c9d1d9] dark:hover:bg-[#1c2128]"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={() => void handleLoadFiles()}
                  disabled={
                    loadingRepos ||
                    loadingBranches ||
                    !selectedRepo ||
                    !selectedBranch
                  }
                  className="min-h-[44px] rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-blue-700 disabled:opacity-50"
                >
                  Load files
                </button>
              </>
            )}
          </div>
        </div>
      )}
    </Modal>
  );
}

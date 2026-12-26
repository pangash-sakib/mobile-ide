import {
  AlertCircle,
  CheckCircle2,
  Clock,
  ExternalLink,
  FolderGit2,
  Loader2,
  Play,
  RefreshCw,
  XCircle,
} from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  commitWorkflowFile,
  fetchFailedRunLogDetails,
  fetchNewWorkflowRun,
  fetchWorkflowRunIds,
  inspectAndroidWorkflows,
  isSafeGitHubRunUrl,
  triggerWorkflowDispatch,
} from '../lib/github.ts';
import type {
  AndroidWorkflowInspection,
  GitHubLinkedRepo,
  WorkflowCommitResult,
  WorkflowFailureDetails,
  WorkflowRunInfo,
  WorkflowRunPhase,
} from '../types.ts';
import { Modal } from './Modal.tsx';

const POLL_INTERVAL_MS = 5000;
const MAX_WAIT_FOR_RUN_MS = 90_000;
const MAX_CONSECUTIVE_POLL_ERRORS = 3;

interface ActiveBuildState {
  workflowPath: string;
  phase: WorkflowRunPhase;
  run: WorkflowRunInfo | null;
  message: string;
  error: string | null;
  loadingFailureDetails?: boolean;
  failureDetails?: WorkflowFailureDetails | null;
}

interface AndroidWorkflowModalProps {
  token: string;
  linkedRepo: GitHubLinkedRepo | null;
  onClose: () => void;
  onOpenImport: () => void;
  onCommitted: (result: WorkflowCommitResult) => Promise<void>;
}

export function AndroidWorkflowModal({
  token,
  linkedRepo,
  onClose,
  onOpenImport,
  onCommitted,
}: AndroidWorkflowModalProps) {
  const [loading, setLoading] = useState(Boolean(linkedRepo));
  const [inspection, setInspection] = useState<AndroidWorkflowInspection | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [committing, setCommitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [buildState, setBuildState] = useState<ActiveBuildState | null>(null);

  const mountedRef = useRef(true);
  const pollTimerRef = useRef<number | null>(null);
  const pollSessionRef = useRef(0);

  const stopPolling = useCallback(() => {
    pollSessionRef.current += 1;
    if (pollTimerRef.current !== null) {
      window.clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      stopPolling();
    };
  }, [stopPolling]);

  const runInspection = useCallback(async () => {
    stopPolling();
    if (!linkedRepo) {
      setLoading(false);
      setInspection(null);
      setBuildState(null);
      return;
    }

    setLoading(true);
    setError(null);
    setConfirmed(false);
    setInspection(null);
    setBuildState(null);

    try {
      const result = await inspectAndroidWorkflows(token, linkedRepo);
      if (!mountedRef.current) return;
      setInspection(result);
    } catch (err) {
      if (!mountedRef.current) return;
      setError(
        err instanceof Error
          ? err.message
          : 'Could not check workflows on GitHub.'
      );
    } finally {
      if (mountedRef.current) {
        setLoading(false);
      }
    }
  }, [token, linkedRepo, stopPolling]);

  useEffect(() => {
    void runInspection();
  }, [runInspection]);

  const handleStartBuild = useCallback(
    async (workflowPath: string) => {
      if (!linkedRepo) return;
      stopPolling();
      const sessionId = pollSessionRef.current;

      setBuildState({
        workflowPath,
        phase: 'starting',
        run: null,
        message: `Starting build on ${linkedRepo.branch}...`,
        error: null,
      });

      const previousRunIds = await fetchWorkflowRunIds(
        token,
        linkedRepo,
        workflowPath
      );
      if (!mountedRef.current || pollSessionRef.current !== sessionId) return;

      const dispatchedAtMs = Date.now();

      try {
        await triggerWorkflowDispatch(token, linkedRepo, workflowPath);
      } catch (err) {
        if (!mountedRef.current || pollSessionRef.current !== sessionId) return;
        setBuildState({
          workflowPath,
          phase: 'failed',
          run: null,
          message: 'Could not start build.',
          error:
            err instanceof Error
              ? err.message
              : 'Could not start the workflow.',
        });
        return;
      }

      if (!mountedRef.current || pollSessionRef.current !== sessionId) return;

      setBuildState({
        workflowPath,
        phase: 'queued',
        run: null,
        message: 'Waiting for GitHub Actions to queue the run...',
        error: null,
      });

      let trackedRunId: number | null = null;
      let consecutiveErrors = 0;

      const pollOnce = async () => {
        if (!mountedRef.current || pollSessionRef.current !== sessionId) return;

        try {
          const run = await fetchNewWorkflowRun(
            token,
            linkedRepo,
            workflowPath,
            previousRunIds,
            dispatchedAtMs,
            trackedRunId
          );
          if (!mountedRef.current || pollSessionRef.current !== sessionId) return;
          consecutiveErrors = 0;

          if (!run) {
            if (Date.now() - dispatchedAtMs > MAX_WAIT_FOR_RUN_MS) {
              setBuildState({
                workflowPath,
                phase: 'failed',
                run: null,
                message: 'Build run did not appear in time.',
                error:
                  'GitHub accepted the build request, but the run has not shown up yet. Check the Actions tab on GitHub.',
              });
              return;
            }
            pollTimerRef.current = window.setTimeout(
              () => void pollOnce(),
              POLL_INTERVAL_MS
            );
            return;
          }

          trackedRunId = run.id;

          if (run.phase === 'queued') {
            setBuildState({
              workflowPath,
              phase: 'queued',
              run,
              message: `Run #${run.id} is queued on GitHub Actions...`,
              error: null,
            });
          } else if (run.phase === 'running') {
            setBuildState({
              workflowPath,
              phase: 'running',
              run,
              message: `Run #${run.id} is building the APK...`,
              error: null,
            });
          } else if (run.phase === 'success') {
            setBuildState({
              workflowPath,
              phase: 'success',
              run,
              message: `Run #${run.id} finished successfully.`,
              error: null,
            });
            return;
          } else {
            const detail =
              run.conclusion && run.conclusion !== 'failure'
                ? ` (${run.conclusion.replace(/_/g, ' ')})`
                : '';
            setBuildState({
              workflowPath,
              phase: 'failed',
              run,
              message: `Run #${run.id} failed${detail}.`,
              error: null,
              loadingFailureDetails: true,
              failureDetails: null,
            });

            const failureDetails = await fetchFailedRunLogDetails(
              token,
              linkedRepo,
              run.id
            );
            if (!mountedRef.current || pollSessionRef.current !== sessionId) return;

            setBuildState({
              workflowPath,
              phase: 'failed',
              run,
              message: `Run #${run.id} failed${detail}.`,
              error: null,
              loadingFailureDetails: false,
              failureDetails,
            });
            return;
          }
        } catch (err) {
          if (!mountedRef.current || pollSessionRef.current !== sessionId) return;
          consecutiveErrors += 1;
          if (consecutiveErrors >= MAX_CONSECUTIVE_POLL_ERRORS) {
            setBuildState({
              workflowPath,
              phase: 'failed',
              run: null,
              message: 'Stopped checking build status.',
              error:
                err instanceof Error
                  ? err.message
                  : 'Could not read workflow run status.',
            });
            return;
          }
        }

        pollTimerRef.current = window.setTimeout(
          () => void pollOnce(),
          POLL_INTERVAL_MS
        );
      };

      pollTimerRef.current = window.setTimeout(() => void pollOnce(), 2500);
    },
    [linkedRepo, stopPolling, token]
  );

  const isBuildActive =
    buildState !== null &&
    (buildState.phase === 'starting' ||
      buildState.phase === 'queued' ||
      buildState.phase === 'running');

  const handleCommit = async () => {
    if (!linkedRepo || !inspection || !confirmed) return;

    setCommitting(true);
    setError(null);

    try {
      const message = inspection.proposedUsesWrapper
        ? 'Add GitHub Actions workflow to build debug APK'
        : `Add GitHub Actions workflow to build debug APK (Gradle ${inspection.proposedGradleVersion ?? '8.9'})`;
      const result = await commitWorkflowFile(
        token,
        linkedRepo,
        inspection.baseCommitSha,
        inspection.baseTreeSha,
        inspection.proposedPath,
        inspection.proposedContent,
        message
      );
      if (!mountedRef.current) return;
      await onCommitted(result);
    } catch (err) {
      if (!mountedRef.current) return;
      setError(
        err instanceof Error ? err.message : 'Could not commit workflow file.'
      );
    } finally {
      if (mountedRef.current) {
        setCommitting(false);
      }
    }
  };

  if (!linkedRepo) {
    return (
      <Modal title="APK build workflow" onClose={onClose}>
        <div className="space-y-4">
          <p className="text-sm leading-relaxed text-slate-600 dark:text-[#c9d1d9]">
            Import an Android Gradle project from GitHub first so Pocket IDE can check its workflows and Gradle setup.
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
    <Modal title="APK build workflow" onClose={onClose}>
      <div className="max-h-[75vh] space-y-4 overflow-y-auto pr-0.5">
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
            Checking project structure and existing workflows...
          </p>
        )}

        {!loading && inspection && !inspection.project.isAndroidGradleProject && (
          <div className="space-y-3">
            <div className="flex items-start gap-2.5 rounded-lg border border-amber-300 bg-amber-50 p-3.5 text-sm leading-relaxed text-amber-900 dark:border-amber-900/70 dark:bg-amber-950/40 dark:text-amber-200">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
              <div className="space-y-2">
                <p>
                  This branch does not look like a complete Android Gradle project at the repository root, so no workflow was created.
                </p>
                {inspection.project.missingItems.length > 0 && (
                  <ul className="list-disc space-y-1 pl-4 text-xs">
                    {inspection.project.missingItems.map((item) => (
                      <li key={item}>{item}</li>
                    ))}
                  </ul>
                )}
              </div>
            </div>

            {inspection.workflows.length > 0 && (
              <div className="space-y-1.5 text-xs text-slate-600 dark:text-[#c9d1d9]">
                <p className="font-semibold">Existing workflows found:</p>
                <ul className="space-y-1 rounded-lg border border-slate-200 p-2 dark:border-[#2b323b]">
                  {inspection.workflows.map((wf) => (
                    <li key={wf.path} className="font-code truncate">
                      {wf.path}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => void runInspection()}
                className="inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-lg border border-slate-200 px-3.5 py-2 text-sm font-medium text-slate-700 transition-colors hover:bg-slate-100 dark:border-[#2b323b] dark:text-[#c9d1d9] dark:hover:bg-[#1c2128]"
              >
                <RefreshCw className="h-4 w-4" />
                Check again
              </button>
              <button
                type="button"
                onClick={onClose}
                className="min-h-[44px] rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-blue-700"
              >
                Close
              </button>
            </div>
          </div>
        )}

        {!loading &&
          inspection &&
          inspection.project.isAndroidGradleProject &&
          inspection.apkWorkflows.length > 0 && (
            <div className="space-y-3">
              <div className="flex items-start gap-2.5 rounded-lg border border-emerald-300 bg-emerald-50 p-3.5 text-sm leading-relaxed text-emerald-900 dark:border-emerald-900/70 dark:bg-emerald-950/40 dark:text-emerald-200">
                <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" />
                <div className="space-y-1">
                  <p className="font-semibold">
                    APK build workflow already exists
                  </p>
                  <p className="text-xs">
                    Nothing was changed or proposed because this branch already has a workflow that builds an APK.
                  </p>
                </div>
              </div>

              <ul className="space-y-2">
                {inspection.apkWorkflows.map((wf) => (
                  <li
                    key={wf.path}
                    className="space-y-2.5 rounded-lg border border-slate-200 p-3 text-xs dark:border-[#2b323b]"
                  >
                    <div className="space-y-1">
                      <p className="font-code font-semibold text-slate-900 dark:text-[#e6edf3]">
                        {wf.path}
                      </p>
                      {wf.name && (
                        <p className="text-slate-600 dark:text-[#c9d1d9]">{wf.name}</p>
                      )}
                      <p className="text-slate-500 dark:text-[#8b949e]">
                        {wf.hasWorkflowDispatch
                          ? 'Supports manual trigger'
                          : 'No workflow_dispatch trigger yet'}
                        {' · '}
                        {wf.uploadsArtifact
                          ? 'Uploads artifact'
                          : 'No upload-artifact step detected'}
                      </p>
                    </div>

                    <button
                      type="button"
                      disabled={!wf.hasWorkflowDispatch || isBuildActive}
                      onClick={() => void handleStartBuild(wf.path)}
                      className="inline-flex min-h-[44px] w-full items-center justify-center gap-2 rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-blue-700 disabled:opacity-50 whitespace-nowrap"
                    >
                      {isBuildActive && buildState?.workflowPath === wf.path ? (
                        <Loader2 className="h-4 w-4 animate-spin shrink-0" />
                      ) : (
                        <Play className="h-4 w-4 shrink-0" />
                      )}
                      {isBuildActive && buildState?.workflowPath === wf.path
                        ? buildState.phase === 'running'
                          ? 'Building...'
                          : 'Queued...'
                        : 'Build'}
                    </button>

                    {!wf.hasWorkflowDispatch && (
                      <p className="text-[11px] text-amber-700 dark:text-amber-300">
                        Add workflow_dispatch: to this workflow on GitHub to start builds from here.
                      </p>
                    )}
                  </li>
                ))}
              </ul>

              {buildState && (() => {
                const safeRunUrl = isSafeGitHubRunUrl(buildState.run?.htmlUrl);
                return (
                  <div
                    role="status"
                    className={`space-y-2 rounded-lg border p-3 text-xs leading-relaxed ${
                      buildState.phase === 'success'
                        ? 'border-emerald-300 bg-emerald-50 text-emerald-900 dark:border-emerald-900/70 dark:bg-emerald-950/40 dark:text-emerald-200'
                        : buildState.phase === 'failed'
                          ? 'border-red-300 bg-red-50 text-red-900 dark:border-red-900/70 dark:bg-red-950/40 dark:text-red-200'
                          : buildState.phase === 'running'
                            ? 'border-blue-300 bg-blue-50 text-blue-900 dark:border-blue-900/70 dark:bg-blue-950/40 dark:text-blue-200'
                            : 'border-amber-300 bg-amber-50 text-amber-900 dark:border-amber-900/70 dark:bg-amber-950/40 dark:text-amber-200'
                    }`}
                  >
                    <div className="flex items-center gap-2 font-semibold">
                      {buildState.phase === 'success' && (
                        <CheckCircle2 className="h-4 w-4 shrink-0" />
                      )}
                      {buildState.phase === 'failed' && (
                        <XCircle className="h-4 w-4 shrink-0" />
                      )}
                      {buildState.phase === 'running' && (
                        <Loader2 className="h-4 w-4 animate-spin shrink-0" />
                      )}
                      {(buildState.phase === 'starting' ||
                        buildState.phase === 'queued') && (
                        <Clock className="h-4 w-4 shrink-0" />
                      )}
                      <span>
                        {buildState.phase === 'success'
                          ? 'Success'
                          : buildState.phase === 'failed'
                            ? 'Failed'
                            : buildState.phase === 'running'
                              ? 'Running'
                              : 'Queued'}
                      </span>
                    </div>
                    <p>{buildState.message}</p>
                    {buildState.error && (
                      <p className="whitespace-pre-wrap break-words font-medium">
                        {buildState.error}
                      </p>
                    )}

                    {buildState.phase === 'failed' && buildState.loadingFailureDetails && (
                      <p className="flex items-center gap-1.5 text-[11px] opacity-85">
                        <Loader2 className="h-3.5 w-3.5 animate-spin shrink-0" />
                        Loading error lines from job log...
                      </p>
                    )}

                    {buildState.phase === 'failed' && buildState.failureDetails && (
                      <div className="space-y-1.5">
                        {(buildState.failureDetails.jobName ||
                          buildState.failureDetails.failedSteps.length > 0) && (
                          <p className="text-[11px]">
                            {buildState.failureDetails.jobName && (
                              <>
                                Job:{' '}
                                <span className="font-code font-semibold">
                                  {buildState.failureDetails.jobName}
                                </span>
                              </>
                            )}
                            {buildState.failureDetails.jobName &&
                              buildState.failureDetails.failedSteps.length > 0 &&
                              ' · '}
                            {buildState.failureDetails.failedSteps.length > 0 && (
                              <>
                                Failed step:{' '}
                                <span className="font-code font-semibold">
                                  {buildState.failureDetails.failedSteps.join(', ')}
                                </span>
                              </>
                            )}
                          </p>
                        )}

                        {buildState.failureDetails.errorLines.length > 0 ? (
                          <pre className="font-code max-h-48 overflow-auto rounded-md border border-red-200 bg-white p-2.5 text-[11px] leading-relaxed text-red-950 dark:border-red-900/60 dark:bg-[#0e1116] dark:text-red-200">
                            <code>{buildState.failureDetails.errorLines.join('\n')}</code>
                          </pre>
                        ) : (
                          buildState.failureDetails.logUnavailableReason && (
                            <p className="text-[11px] opacity-90">
                              {buildState.failureDetails.logUnavailableReason}
                            </p>
                          )
                        )}
                      </div>
                    )}

                    {buildState.phase === 'success' && safeRunUrl && (
                      <a
                        href={safeRunUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex min-h-[44px] w-full items-center justify-center gap-2 rounded-lg bg-emerald-600 px-3.5 py-2 text-xs font-semibold text-white transition-colors hover:bg-emerald-700 whitespace-nowrap"
                      >
                        <ExternalLink className="h-4 w-4 shrink-0" />
                        Open run page to download APK
                      </a>
                    )}

                    {buildState.phase === 'failed' && safeRunUrl && (
                      <a
                        href={safeRunUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex min-h-[44px] w-full items-center justify-center gap-2 rounded-lg border border-red-300 bg-white px-3.5 py-2 text-xs font-semibold text-red-800 transition-colors hover:bg-red-100 dark:border-red-900/70 dark:bg-[#161b22] dark:text-red-200 dark:hover:bg-red-950/60 whitespace-nowrap"
                      >
                        <ExternalLink className="h-4 w-4 shrink-0" />
                        Open run on GitHub
                      </a>
                    )}

                    {isBuildActive && (
                      <p className="text-[11px] opacity-80">
                        Checking status every 5 seconds while this dialog stays open.
                      </p>
                    )}
                  </div>
                );
              })()}

              <p className="text-[11px] leading-relaxed text-slate-500 dark:text-[#8b949e]">
                Starting a build and reading its status requires Actions (Read and write) permission on your fine-grained GitHub token.
              </p>

              {inspection.project.missingItems.length > 0 && (
                <div className="space-y-1 rounded-lg border border-amber-300 bg-amber-50 p-3 text-xs text-amber-900 dark:border-amber-900/70 dark:bg-amber-950/40 dark:text-amber-200">
                  <p className="font-semibold">Project notes:</p>
                  <ul className="list-disc space-y-0.5 pl-4">
                    {inspection.project.missingItems.map((item) => (
                      <li key={item}>{item}</li>
                    ))}
                  </ul>
                </div>
              )}

              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  disabled={isBuildActive}
                  onClick={() => void runInspection()}
                  className="inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-lg border border-slate-200 px-3.5 py-2 text-sm font-medium text-slate-700 transition-colors hover:bg-slate-100 disabled:opacity-50 dark:border-[#2b323b] dark:text-[#c9d1d9] dark:hover:bg-[#1c2128]"
                >
                  <RefreshCw className="h-4 w-4" />
                  Check again
                </button>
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

        {!loading &&
          inspection &&
          inspection.project.isAndroidGradleProject &&
          inspection.apkWorkflows.length === 0 && (
            <div className="space-y-3">
              <div className="space-y-1.5 text-xs leading-relaxed text-slate-600 dark:text-[#c9d1d9]">
                <p>
                  {inspection.workflows.length === 0
                    ? 'No GitHub Actions workflows were found on this branch.'
                    : `Found ${inspection.workflows.length} existing ${inspection.workflows.length === 1 ? 'workflow' : 'workflows'}, but none appear to build an APK:`}
                </p>
                {inspection.workflows.length > 0 && (
                  <ul className="space-y-0.5 rounded-lg border border-slate-200 px-2.5 py-2 dark:border-[#2b323b]">
                    {inspection.workflows.map((wf) => (
                      <li key={wf.path} className="font-code truncate">
                        {wf.path}
                      </li>
                    ))}
                  </ul>
                )}
              </div>

              {inspection.project.missingItems.length > 0 && (
                <div className="flex items-start gap-2 rounded-lg border border-amber-300 bg-amber-50 p-3 text-xs leading-relaxed text-amber-900 dark:border-amber-900/70 dark:bg-amber-950/40 dark:text-amber-200">
                  <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <div className="space-y-1">
                    <p className="font-semibold">Missing or incomplete items:</p>
                    <ul className="list-disc space-y-0.5 pl-4">
                      {inspection.project.missingItems.map((item) => (
                        <li key={item}>{item}</li>
                      ))}
                    </ul>
                  </div>
                </div>
              )}

              {inspection.project.notes.map((note) => (
                <p
                  key={note}
                  className="text-xs leading-relaxed text-slate-500 dark:text-[#8b949e]"
                >
                  {note}
                </p>
              ))}

              <div className="space-y-1.5">
                <p className="text-xs font-semibold text-slate-700 dark:text-[#c9d1d9]">
                  Proposed file:{' '}
                  <span className="font-code font-normal text-slate-900 dark:text-[#e6edf3]">
                    {inspection.proposedPath}
                  </span>
                </p>
                <pre className="font-code max-h-56 overflow-auto rounded-lg border border-slate-200 bg-slate-50 p-3 text-[11px] leading-relaxed text-slate-800 dark:border-[#2b323b] dark:bg-[#0e1116] dark:text-[#e6edf3]">
                  <code>{inspection.proposedContent}</code>
                </pre>
              </div>

              <label className="flex min-h-[44px] cursor-pointer items-start gap-2.5 rounded-lg border border-slate-200 p-3 text-xs leading-relaxed text-slate-700 dark:border-[#2b323b] dark:text-[#c9d1d9]">
                <input
                  type="checkbox"
                  checked={confirmed}
                  disabled={committing}
                  onChange={(e) => setConfirmed(e.target.checked)}
                  className="mt-0.5 h-4 w-4 shrink-0 accent-blue-600"
                />
                <span>
                  I reviewed this workflow and confirm committing{' '}
                  <span className="font-code font-semibold text-slate-900 dark:text-[#e6edf3]">
                    {inspection.proposedPath}
                  </span>{' '}
                  to{' '}
                  <span className="font-code text-slate-900 dark:text-[#e6edf3]">
                    {linkedRepo.owner}/{linkedRepo.repo} ({linkedRepo.branch})
                  </span>
                  .
                </span>
              </label>

              <p className="text-[11px] leading-relaxed text-slate-500 dark:text-[#8b949e]">
                Your fine-grained GitHub token needs both Contents (Read and write) and Workflows (Read and write) permissions to commit a workflow file.
              </p>

              {error && (
                <p
                  className="text-xs font-medium text-red-600 dark:text-red-400"
                  role="alert"
                >
                  {error}
                </p>
              )}

              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={onClose}
                  disabled={committing}
                  className="min-h-[44px] rounded-lg border border-slate-200 px-4 py-2 text-sm font-medium text-slate-700 transition-colors hover:bg-slate-100 disabled:opacity-50 dark:border-[#2b323b] dark:text-[#c9d1d9] dark:hover:bg-[#1c2128]"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={() => void handleCommit()}
                  disabled={!confirmed || committing}
                  className="min-h-[44px] rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-blue-700 disabled:opacity-50 whitespace-nowrap"
                >
                  {committing ? 'Committing...' : 'Commit workflow'}
                </button>
              </div>
            </div>
          )}

        {!loading && !inspection && error && (
          <div className="space-y-4">
            <p
              className="text-xs font-medium text-red-600 dark:text-red-400"
              role="alert"
            >
              {error}
            </p>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => void runInspection()}
                className="inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-lg border border-slate-200 px-3.5 py-2 text-sm font-medium text-slate-700 transition-colors hover:bg-slate-100 dark:border-[#2b323b] dark:text-[#c9d1d9] dark:hover:bg-[#1c2128]"
              >
                <RefreshCw className="h-4 w-4" />
                Try again
              </button>
              <button
                type="button"
                onClick={onClose}
                className="min-h-[44px] rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-blue-700"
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

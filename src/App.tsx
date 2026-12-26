import {
  AlertCircle,
  Check,
  FilePlus,
  FolderOpen,
  Moon,
  Settings,
  Sun,
  Upload,
  X,
} from 'lucide-react';
import type { ChangeEvent, FormEvent } from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AndroidWorkflowModal } from './components/AndroidWorkflowModal.tsx';
import { CodeEditor } from './components/CodeEditor.tsx';
import { FileDrawer } from './components/FileDrawer.tsx';
import { GitHubImportModal } from './components/GitHubImportModal.tsx';
import { GitHubPushModal } from './components/GitHubPushModal.tsx';
import { Modal } from './components/Modal.tsx';
import { SettingsModal } from './components/SettingsModal.tsx';
import { SkippedFilesModal } from './components/SkippedFilesModal.tsx';
import {
  detectLanguage,
  getLanguageLabel,
  sortFiles,
  validateFilePath,
} from './lib/language.ts';
import {
  deleteFileById,
  deleteMeta,
  getMeta,
  loadInitialFiles,
  makeFile,
  META_KEYS,
  putFile,
  putFilesBulk,
  replaceAllFiles,
  requestPersistentStorage,
  setMeta,
} from './lib/storage.ts';
import { exportProjectAsZip, parseZipFile } from './lib/zip.ts';
import type {
  GitHubConnection,
  GitHubImportResult,
  GitHubLinkedRepo,
  GitHubPushResult,
  ImportSkippedReport,
  ParsedZipResult,
  ProjectFile,
  SaveStatus,
  ThemeMode,
  WorkflowCommitResult,
} from './types.ts';

type ActiveModal =
  | { type: 'create' }
  | { type: 'rename'; file: ProjectFile }
  | { type: 'delete'; file: ProjectFile }
  | { type: 'import'; zipName: string; parsed: ParsedZipResult }
  | { type: 'settings' }
  | { type: 'github-import' }
  | { type: 'github-push' }
  | { type: 'android-workflow' }
  | { type: 'skipped-files' }
  | null;

interface Notice {
  kind: 'info' | 'error';
  message: string;
  showSkippedAction?: boolean;
}

const AUTOSAVE_DELAY_MS = 400;

export default function App() {
  const [files, setFiles] = useState<ProjectFile[]>([]);
  const [activeFileId, setActiveFileId] = useState<string | null>(null);
  const [theme, setTheme] = useState<ThemeMode>('dark');
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveStatus, setSaveStatus] = useState<SaveStatus>('saved');
  const [isZipBusy, setIsZipBusy] = useState(false);
  const [modal, setModal] = useState<ActiveModal>(null);
  const [pathInput, setPathInput] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [githubConnection, setGithubConnection] = useState<GitHubConnection | null>(null);
  const [githubRepo, setGithubRepo] = useState<GitHubLinkedRepo | null>(null);
  const [lastSkippedReport, setLastSkippedReport] = useState<ImportSkippedReport | null>(null);
  const [showZipSkipped, setShowZipSkipped] = useState(false);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const pathInputRef = useRef<HTMLInputElement | null>(null);
  const saveTimerRef = useRef<number | null>(null);
  const pendingSavesRef = useRef<Map<string, ProjectFile>>(new Map());
  const filesRef = useRef<ProjectFile[]>([]);
  const filesByIdRef = useRef<Map<string, ProjectFile>>(new Map());
  const noticeTimerRef = useRef<number | null>(null);

  const syncFilesState = useCallback((next: ProjectFile[]) => {
    const nextMap = new Map<string, ProjectFile>();
    for (const file of next) {
      nextMap.set(file.id, file);
    }
    filesRef.current = next;
    filesByIdRef.current = nextMap;
    setFiles(next);
  }, []);

  const getCurrentFilesList = useCallback((): ProjectFile[] => {
    return filesRef.current.map((file) => filesByIdRef.current.get(file.id) ?? file);
  }, []);

  const showNotice = useCallback(
    (kind: 'info' | 'error', message: string, options?: { showSkippedAction?: boolean }) => {
      setNotice({ kind, message, showSkippedAction: options?.showSkippedAction });
      if (noticeTimerRef.current !== null) {
        window.clearTimeout(noticeTimerRef.current);
      }
      noticeTimerRef.current = window.setTimeout(() => {
        setNotice(null);
      }, 4500);
    },
    []
  );

  const flushPendingSaves = useCallback(async () => {
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }

    const entries = Array.from(pendingSavesRef.current.values());
    if (entries.length === 0) return;

    pendingSavesRef.current.clear();

    try {
      await putFilesBulk(entries);
      setSaveStatus(pendingSavesRef.current.size > 0 ? 'saving' : 'saved');
    } catch {
      setSaveStatus('error');
      showNotice('error', 'Could not save changes to browser storage.');
    }
  }, [showNotice]);

  // Apply Tailwind .dark class on <html>
  useEffect(() => {
    document.documentElement.classList.toggle('dark', theme === 'dark');
  }, [theme]);

  // Initial load from IndexedDB
  useEffect(() => {
    let cancelled = false;

    async function init() {
      try {
        const [loadedFiles, savedActiveId, savedTheme, savedGitHub, savedGitHubRepo] =
          await Promise.all([
            loadInitialFiles(),
            getMeta<string>(META_KEYS.ACTIVE_FILE_ID),
            getMeta<ThemeMode>(META_KEYS.THEME),
            getMeta<GitHubConnection>(META_KEYS.GITHUB_CONNECTION),
            getMeta<GitHubLinkedRepo>(META_KEYS.GITHUB_REPO),
          ]);

        if (cancelled) return;

        syncFilesState(loadedFiles);
        void requestPersistentStorage();
        if (savedTheme === 'light' || savedTheme === 'dark') {
          setTheme(savedTheme);
        }
        if (
          savedGitHub &&
          typeof savedGitHub.token === 'string' &&
          typeof savedGitHub.username === 'string'
        ) {
          setGithubConnection(savedGitHub);
        }
        if (
          savedGitHubRepo &&
          typeof savedGitHubRepo.owner === 'string' &&
          typeof savedGitHubRepo.repo === 'string' &&
          typeof savedGitHubRepo.branch === 'string' &&
          typeof savedGitHubRepo.commitSha === 'string'
        ) {
          setGithubRepo(savedGitHubRepo);
        }

        const matchedActive = loadedFiles.find((f) => f.id === savedActiveId);
        const nextActiveId = matchedActive?.id ?? loadedFiles[0]?.id ?? null;
        setActiveFileId(nextActiveId);
      } catch (err) {
        if (cancelled) return;
        const message =
          err instanceof Error ? err.message : 'Unable to open browser storage.';
        setLoadError(message);
      } finally {
        if (!cancelled) {
          setIsLoading(false);
        }
      }
    }

    void init();
    return () => {
      cancelled = true;
    };
  }, [syncFilesState]);

  // Flush unsaved edits before tab hides or page closes
  useEffect(() => {
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        void flushPendingSaves();
      }
    };
    const handleBeforeUnload = () => {
      void flushPendingSaves();
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('beforeunload', handleBeforeUnload);
    };
  }, [flushPendingSaves]);

  // Clean up timers on unmount
  useEffect(() => {
    return () => {
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
      }
      if (noticeTimerRef.current !== null) {
        window.clearTimeout(noticeTimerRef.current);
      }
    };
  }, []);

  // Focus text input when create/rename modal opens
  useEffect(() => {
    if (modal?.type === 'create' || modal?.type === 'rename') {
      const id = window.setTimeout(() => {
        pathInputRef.current?.focus();
        pathInputRef.current?.select();
      }, 40);
      return () => window.clearTimeout(id);
    }
  }, [modal]);

  const activeFile = useMemo(() => {
    if (!activeFileId) return null;
    return filesByIdRef.current.get(activeFileId) ?? files.find((f) => f.id === activeFileId) ?? null;
  }, [files, activeFileId]);

  const activeFileContent = activeFileId
    ? (filesByIdRef.current.get(activeFileId)?.content ?? activeFile?.content ?? '')
    : '';

  const activeLanguage = useMemo(
    () => (activeFile ? detectLanguage(activeFile.path) : 'text'),
    [activeFile]
  );

  const existingFilePaths = useMemo(() => files.map((f) => f.path), [files]);

  const handleCloseDrawer = useCallback(() => {
    setDrawerOpen(false);
  }, []);

  const persistActiveFileId = useCallback((id: string | null) => {
    setActiveFileId(id);
    void setMeta(META_KEYS.ACTIVE_FILE_ID, id ?? '').catch(() => {
      // Non-critical UI preference
    });
  }, []);

  const handleToggleTheme = useCallback(() => {
    setTheme((prev) => {
      const next: ThemeMode = prev === 'dark' ? 'light' : 'dark';
      void setMeta(META_KEYS.THEME, next).catch(() => {
        // Non-critical UI preference
      });
      return next;
    });
  }, []);

  const handleGitHubConnect = useCallback(
    async (connection: GitHubConnection) => {
      await setMeta(META_KEYS.GITHUB_CONNECTION, connection);
      setGithubConnection(connection);
      showNotice('info', `Connected to GitHub as @${connection.username}.`);
    },
    [showNotice]
  );

  const handleGitHubDisconnect = useCallback(async () => {
    await Promise.all([
      deleteMeta(META_KEYS.GITHUB_CONNECTION),
      deleteMeta(META_KEYS.GITHUB_REPO),
    ]);
    setGithubConnection(null);
    setGithubRepo(null);
    showNotice('info', 'Disconnected from GitHub.');
  }, [showNotice]);

  const handleRequestImportGitHub = useCallback(() => {
    setDrawerOpen(false);
    if (!githubConnection) {
      setModal({ type: 'settings' });
      return;
    }
    setModal({ type: 'github-import' });
  }, [githubConnection]);

  const handleRequestPushGitHub = useCallback(() => {
    setDrawerOpen(false);
    if (!githubConnection) {
      setModal({ type: 'settings' });
      return;
    }
    setModal({ type: 'github-push' });
  }, [githubConnection]);

  const handleRequestAndroidWorkflow = useCallback(() => {
    setDrawerOpen(false);
    if (!githubConnection) {
      setModal({ type: 'settings' });
      return;
    }
    setModal({ type: 'android-workflow' });
  }, [githubConnection]);

  const handleRequestViewSkipped = useCallback(() => {
    setDrawerOpen(false);
    setModal({ type: 'skipped-files' });
  }, []);

  const getLatestFiles = useCallback(async () => {
    await flushPendingSaves();
    return getCurrentFilesList();
  }, [flushPendingSaves, getCurrentFilesList]);

  const handleGitHubPushed = useCallback(
    async (result: GitHubPushResult) => {
      await setMeta(META_KEYS.GITHUB_REPO, result.repo);
      setGithubRepo(result.repo);
      setModal(null);

      const parts: string[] = [];
      if (result.filesPushed > 0) {
        parts.push(
          `${result.filesPushed} ${result.filesPushed === 1 ? 'file' : 'files'} pushed`
        );
      }
      if (result.filesDeleted > 0) {
        parts.push(
          `${result.filesDeleted} ${result.filesDeleted === 1 ? 'file' : 'files'} deleted`
        );
      }
      const shortSha = result.commitSha.slice(0, 7);
      showNotice(
        'info',
        `Pushed ${shortSha} to ${result.repo.owner}/${result.repo.repo} (${result.repo.branch}): ${parts.join(', ')}.`
      );
    },
    [showNotice]
  );

  const handleWorkflowCommitted = useCallback(
    async (result: WorkflowCommitResult) => {
      await flushPendingSaves();
      await setMeta(META_KEYS.GITHUB_REPO, result.repo);
      setGithubRepo(result.repo);

      const current = getCurrentFilesList();
      const existsLocally = current.some(
        (f) => f.path.toLowerCase() === result.path.toLowerCase()
      );
      if (!existsLocally) {
        const created = makeFile(result.path, result.content);
        await putFile(created);
        syncFilesState(sortFiles([...current, created]));
      }

      setModal(null);
      const shortSha = result.commitSha.slice(0, 7);
      showNotice(
        'info',
        `Committed ${result.path} (${shortSha}) to ${result.repo.owner}/${result.repo.repo} (${result.repo.branch}).`
      );
    },
    [flushPendingSaves, getCurrentFilesList, showNotice, syncFilesState]
  );

  const handleGitHubImportMerge = useCallback(
    async (result: GitHubImportResult, overwriteMatches: boolean) => {
      await flushPendingSaves();

      const current = getCurrentFilesList();
      const byLowerPath = new Map(current.map((f) => [f.path.toLowerCase(), f]));
      const nextMap = new Map(current.map((f) => [f.id, f]));
      const toSave: ProjectFile[] = [];
      let addedCount = 0;
      let updatedCount = 0;
      let skippedConflicts = 0;

      for (const incoming of result.files) {
        const existing = byLowerPath.get(incoming.path.toLowerCase());
        if (existing) {
          if (overwriteMatches) {
            const updated: ProjectFile = {
              ...existing,
              path: incoming.path,
              content: incoming.content,
              updatedAt: Date.now(),
            };
            nextMap.set(updated.id, updated);
            toSave.push(updated);
            updatedCount++;
          } else {
            skippedConflicts++;
          }
        } else {
          const created = makeFile(incoming.path, incoming.content);
          nextMap.set(created.id, created);
          toSave.push(created);
          addedCount++;
        }
      }

      await putFilesBulk(toSave);
      await setMeta(META_KEYS.GITHUB_REPO, result.repo);
      void requestPersistentStorage();

      const sorted = sortFiles(Array.from(nextMap.values()));
      syncFilesState(sorted);
      setGithubRepo(result.repo);
      if (!activeFileId && sorted.length > 0) {
        persistActiveFileId(sorted[0].id);
      }
      setModal(null);
      setSaveStatus('saved');

      const hasSkipped = result.skipped.length > 0;
      setLastSkippedReport(
        hasSkipped
          ? {
              source: `GitHub: ${result.repo.owner}/${result.repo.repo} (${result.repo.branch})`,
              importedAt: Date.now(),
              entries: result.skipped,
            }
          : null
      );

      const parts: string[] = [];
      if (addedCount > 0) parts.push(`added ${addedCount}`);
      if (updatedCount > 0) parts.push(`updated ${updatedCount}`);
      if (skippedConflicts > 0) parts.push(`kept ${skippedConflicts} existing`);
      if (hasSkipped) {
        parts.push(`${result.skipped.length} skipped`);
      }
      showNotice(
        'info',
        parts.length > 0
          ? `Imported from ${result.repo.owner}/${result.repo.repo}: ${parts.join(', ')}.`
          : 'No new files were imported from GitHub.',
        { showSkippedAction: hasSkipped }
      );
    },
    [activeFileId, flushPendingSaves, getCurrentFilesList, persistActiveFileId, showNotice, syncFilesState]
  );

  const handleGitHubImportReplaceAll = useCallback(
    async (result: GitHubImportResult) => {
      await flushPendingSaves();
      pendingSavesRef.current.clear();

      const fresh = sortFiles(
        result.files.map((item) => makeFile(item.path, item.content))
      );
      await replaceAllFiles(fresh);
      await setMeta(META_KEYS.GITHUB_REPO, result.repo);
      void requestPersistentStorage();

      syncFilesState(fresh);
      setGithubRepo(result.repo);
      persistActiveFileId(fresh[0]?.id ?? null);
      setModal(null);
      setSaveStatus('saved');

      const hasSkipped = result.skipped.length > 0;
      setLastSkippedReport(
        hasSkipped
          ? {
              source: `GitHub: ${result.repo.owner}/${result.repo.repo} (${result.repo.branch})`,
              importedAt: Date.now(),
              entries: result.skipped,
            }
          : null
      );

      showNotice(
        'info',
        `Replaced local project with ${fresh.length} ${fresh.length === 1 ? 'file' : 'files'} from ${result.repo.owner}/${result.repo.repo} (${result.repo.branch})${hasSkipped ? ` (${result.skipped.length} skipped)` : ''}.`,
        { showSkippedAction: hasSkipped }
      );
    },
    [flushPendingSaves, persistActiveFileId, showNotice, syncFilesState]
  );

  const handleOpenFile = useCallback(
    (id: string) => {
      void flushPendingSaves();
      persistActiveFileId(id);
      setDrawerOpen(false);
    },
    [flushPendingSaves, persistActiveFileId]
  );

  const handleEditorChange = useCallback(
    (fileId: string, nextContent: string) => {
      const target = filesByIdRef.current.get(fileId);
      if (!target || target.content === nextContent) return;

      const updated: ProjectFile = {
        ...target,
        content: nextContent,
        updatedAt: Date.now(),
      };

      filesByIdRef.current.set(fileId, updated);
      pendingSavesRef.current.set(fileId, updated);
      setSaveStatus((prev) => (prev === 'saving' ? prev : 'saving'));

      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
      }
      saveTimerRef.current = window.setTimeout(() => {
        void flushPendingSaves();
      }, AUTOSAVE_DELAY_MS);
    },
    [flushPendingSaves]
  );

  const openCreateModal = useCallback(() => {
    setPathInput('');
    setFormError(null);
    setModal({ type: 'create' });
    setDrawerOpen(false);
  }, []);

  const openRenameModal = useCallback((file: ProjectFile) => {
    setPathInput(file.path);
    setFormError(null);
    setModal({ type: 'rename', file });
  }, []);

  const openDeleteModal = useCallback((file: ProjectFile) => {
    setModal({ type: 'delete', file });
  }, []);

  const handleCreateSubmit = useCallback(
    async (event: FormEvent) => {
      event.preventDefault();
      const existingPaths = filesRef.current.map((f) => f.path);
      const { path, error } = validateFilePath(pathInput, existingPaths);
      if (error) {
        setFormError(error);
        return;
      }

      await flushPendingSaves();
      const created = makeFile(path, '');

      try {
        await putFile(created);
        syncFilesState(sortFiles([...getCurrentFilesList(), created]));
        persistActiveFileId(created.id);
        setModal(null);
        setSaveStatus('saved');
      } catch {
        setFormError('Could not save the new file.');
      }
    },
    [flushPendingSaves, getCurrentFilesList, pathInput, persistActiveFileId, syncFilesState]
  );

  const handleRenameSubmit = useCallback(
    async (event: FormEvent) => {
      event.preventDefault();
      if (modal?.type !== 'rename') return;

      const target = modal.file;
      const existingPaths = filesRef.current.map((f) => f.path);
      const { path, error } = validateFilePath(pathInput, existingPaths, target.path);
      if (error) {
        setFormError(error);
        return;
      }

      await flushPendingSaves();
      const latest = filesByIdRef.current.get(target.id) ?? target;
      const renamed: ProjectFile = {
        ...latest,
        path,
        updatedAt: Date.now(),
      };

      try {
        await putFile(renamed);
        syncFilesState(
          sortFiles(getCurrentFilesList().map((f) => (f.id === renamed.id ? renamed : f)))
        );
        setModal(null);
        setSaveStatus('saved');
      } catch {
        setFormError('Could not rename this file.');
      }
    },
    [flushPendingSaves, getCurrentFilesList, modal, pathInput, syncFilesState]
  );

  const handleConfirmDelete = useCallback(async () => {
    if (modal?.type !== 'delete') return;

    const target = modal.file;
    await flushPendingSaves();
    pendingSavesRef.current.delete(target.id);

    try {
      await deleteFileById(target.id);
      const remaining = getCurrentFilesList().filter((f) => f.id !== target.id);
      syncFilesState(remaining);
      if (activeFileId === target.id) {
        persistActiveFileId(remaining[0]?.id ?? null);
      }
      setModal(null);
      setSaveStatus('saved');
      showNotice('info', `Deleted ${target.path}.`);
    } catch {
      showNotice('error', 'Could not delete the file.');
    }
  }, [activeFileId, flushPendingSaves, getCurrentFilesList, modal, persistActiveFileId, showNotice, syncFilesState]);

  const handleRequestImportZip = useCallback(() => {
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
      fileInputRef.current.click();
    }
  }, []);

  const handleZipFileSelected = useCallback(
    async (event: ChangeEvent<HTMLInputElement>) => {
      const selected = event.target.files?.[0];
      if (!selected) return;

      setIsZipBusy(true);
      try {
        const parsed = await parseZipFile(selected);
        if (parsed.files.length === 0) {
          const hasSkipped = parsed.skipped.length > 0;
          if (hasSkipped) {
            setLastSkippedReport({
              source: `ZIP: ${selected.name}`,
              importedAt: Date.now(),
              entries: parsed.skipped,
            });
          }
          showNotice(
            'error',
            'No readable text files were found in that ZIP.',
            { showSkippedAction: hasSkipped }
          );
          return;
        }
        setShowZipSkipped(false);
        setDrawerOpen(false);
        setModal({ type: 'import', zipName: selected.name, parsed });
      } catch {
        showNotice('error', 'Could not read that file. Make sure it is a valid ZIP.');
      } finally {
        setIsZipBusy(false);
      }
    },
    [showNotice]
  );

  const handleImportMerge = useCallback(
    async (overwriteMatches: boolean) => {
      if (modal?.type !== 'import') return;

      setIsZipBusy(true);
      await flushPendingSaves();

      try {
        const current = getCurrentFilesList();
        const byLowerPath = new Map(current.map((f) => [f.path.toLowerCase(), f]));
        const nextMap = new Map(current.map((f) => [f.id, f]));
        const toSave: ProjectFile[] = [];
        let addedCount = 0;
        let updatedCount = 0;
        let skippedConflicts = 0;

        for (const incoming of modal.parsed.files) {
          const existing = byLowerPath.get(incoming.path.toLowerCase());
          if (existing) {
            if (overwriteMatches) {
              const updated: ProjectFile = {
                ...existing,
                path: incoming.path,
                content: incoming.content,
                updatedAt: Date.now(),
              };
              nextMap.set(updated.id, updated);
              toSave.push(updated);
              updatedCount++;
            } else {
              skippedConflicts++;
            }
          } else {
            const created = makeFile(incoming.path, incoming.content);
            nextMap.set(created.id, created);
            toSave.push(created);
            addedCount++;
          }
        }

        await putFilesBulk(toSave);
        const sorted = sortFiles(Array.from(nextMap.values()));
        syncFilesState(sorted);
        if (!activeFileId && sorted.length > 0) {
          persistActiveFileId(sorted[0].id);
        }
        setModal(null);
        setSaveStatus('saved');

        const hasSkipped = modal.parsed.skipped.length > 0;
        setLastSkippedReport(
          hasSkipped
            ? {
                source: `ZIP: ${modal.zipName}`,
                importedAt: Date.now(),
                entries: modal.parsed.skipped,
              }
            : null
        );

        const parts: string[] = [];
        if (addedCount > 0) parts.push(`added ${addedCount}`);
        if (updatedCount > 0) parts.push(`updated ${updatedCount}`);
        if (skippedConflicts > 0) parts.push(`kept ${skippedConflicts} existing`);
        if (hasSkipped) parts.push(`${modal.parsed.skipped.length} skipped`);
        showNotice(
          'info',
          parts.length > 0 ? `ZIP imported: ${parts.join(', ')}.` : 'No new files were imported.',
          { showSkippedAction: hasSkipped }
        );
      } catch {
        showNotice('error', 'Failed to import files into browser storage.');
      } finally {
        setIsZipBusy(false);
      }
    },
    [activeFileId, flushPendingSaves, getCurrentFilesList, modal, persistActiveFileId, showNotice, syncFilesState]
  );

  const handleImportReplaceAll = useCallback(async () => {
    if (modal?.type !== 'import') return;

    setIsZipBusy(true);
    await flushPendingSaves();
    pendingSavesRef.current.clear();

    try {
      const fresh = sortFiles(
        modal.parsed.files.map((item) => makeFile(item.path, item.content))
      );
      await replaceAllFiles(fresh);
      syncFilesState(fresh);
      persistActiveFileId(fresh[0]?.id ?? null);
      setModal(null);
      setSaveStatus('saved');

      const hasSkipped = modal.parsed.skipped.length > 0;
      setLastSkippedReport(
        hasSkipped
          ? {
              source: `ZIP: ${modal.zipName}`,
              importedAt: Date.now(),
              entries: modal.parsed.skipped,
            }
          : null
      );

      showNotice(
        'info',
        `${fresh.length === 1 ? 'Project replaced with 1 file.' : `Project replaced with ${fresh.length} files.`}${hasSkipped ? ` (${modal.parsed.skipped.length} skipped)` : ''}`,
        { showSkippedAction: hasSkipped }
      );
    } catch {
      showNotice('error', 'Failed to replace project files.');
    } finally {
      setIsZipBusy(false);
    }
  }, [flushPendingSaves, modal, persistActiveFileId, showNotice, syncFilesState]);

  const handleExportZip = useCallback(async () => {
    if (filesRef.current.length === 0) return;

    setIsZipBusy(true);
    try {
      await flushPendingSaves();
      await exportProjectAsZip(getCurrentFilesList(), 'pocket-ide-project.zip');
      showNotice('info', 'Exported pocket-ide-project.zip.');
    } catch {
      showNotice('error', 'Could not create the ZIP file.');
    } finally {
      setIsZipBusy(false);
    }
  }, [flushPendingSaves, getCurrentFilesList, showNotice]);

  const importConflictCount = useMemo(() => {
    if (modal?.type !== 'import') return 0;
    const existingSet = new Set(files.map((f) => f.path.toLowerCase()));
    return modal.parsed.files.filter((f) => existingSet.has(f.path.toLowerCase())).length;
  }, [files, modal]);

  if (isLoading) {
    return (
      <div className="flex h-full items-center justify-center bg-slate-50 text-sm text-slate-600 dark:bg-[#0e1116] dark:text-[#8b949e]">
        Loading project...
      </div>
    );
  }

  if (loadError) {
    return (
      <div className="flex h-full items-center justify-center bg-slate-50 p-6 text-slate-900 dark:bg-[#0e1116] dark:text-[#e6edf3]">
        <div className="max-w-sm space-y-3 text-center">
          <AlertCircle className="mx-auto h-7 w-7 text-red-500" />
          <h1 className="text-base font-semibold">Storage unavailable</h1>
          <p className="text-sm text-slate-600 dark:text-[#8b949e]">{loadError}</p>
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-full w-full flex-col bg-slate-50 text-slate-900 dark:bg-[#0e1116] dark:text-[#e6edf3]">
      <input
        ref={fileInputRef}
        type="file"
        accept=".zip,application/zip,application/x-zip-compressed"
        className="hidden"
        onChange={handleZipFileSelected}
      />

      <div className="flex min-h-0 flex-1 overflow-hidden">
        <FileDrawer
          files={files}
          activeFileId={activeFileId}
          isOpen={drawerOpen}
          onClose={handleCloseDrawer}
          onOpenFile={handleOpenFile}
          onRequestCreate={openCreateModal}
          onRequestRename={openRenameModal}
          onRequestDelete={openDeleteModal}
          onRequestImportZip={handleRequestImportZip}
          onExportZip={handleExportZip}
          onRequestImportGitHub={handleRequestImportGitHub}
          onRequestPushGitHub={handleRequestPushGitHub}
          onRequestAndroidWorkflow={handleRequestAndroidWorkflow}
          skippedCount={lastSkippedReport?.entries.length ?? 0}
          onRequestViewSkipped={handleRequestViewSkipped}
          isGitHubConnected={Boolean(githubConnection)}
          isBusy={isZipBusy}
        />

        <div className="flex min-w-0 flex-1 flex-col">
          {/* Compact 56px mobile header */}
          <header className="shrink-0 border-b border-slate-200 bg-white dark:border-[#2b323b] dark:bg-[#161b22] pt-safe">
            <div className="flex h-14 items-center justify-between gap-2 px-2 sm:px-3">
            <div className="flex min-w-0 flex-1 items-center gap-1.5">
              <button
                type="button"
                onClick={() => setDrawerOpen(true)}
                className="inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-lg text-slate-700 transition-colors hover:bg-slate-100 dark:text-[#e6edf3] dark:hover:bg-[#1c2128] lg:hidden"
                aria-label="Open file list"
              >
                <FolderOpen className="h-5 w-5" />
              </button>

              <div className="min-w-0 flex-1 pl-1">
                <h1 className="font-code truncate text-sm font-semibold leading-tight">
                  {activeFile ? activeFile.path : 'Pocket IDE'}
                </h1>
                {activeFile && (
                  <div className="flex items-center gap-1.5 text-[11px] leading-tight text-slate-500 dark:text-[#8b949e]">
                    <span className="whitespace-nowrap shrink-0">
                      {getLanguageLabel(activeLanguage)}
                    </span>
                    <span aria-hidden="true">·</span>
                    <span className="inline-flex items-center gap-1 whitespace-nowrap shrink-0">
                      {saveStatus === 'saved' && (
                        <>
                          <Check className="h-3 w-3 text-emerald-600 dark:text-emerald-400" />
                          Saved
                        </>
                      )}
                      {saveStatus === 'saving' && 'Saving...'}
                      {saveStatus === 'error' && (
                        <>
                          <AlertCircle className="h-3 w-3 text-red-600 dark:text-red-400" />
                          Save failed
                        </>
                      )}
                    </span>
                  </div>
                )}
              </div>
            </div>

            <div className="flex shrink-0 items-center">
              <button
                type="button"
                onClick={() => setModal({ type: 'settings' })}
                className="inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-lg text-slate-700 transition-colors hover:bg-slate-100 dark:text-[#e6edf3] dark:hover:bg-[#1c2128]"
                aria-label="GitHub settings"
                title={githubConnection ? `GitHub (@${githubConnection.username})` : 'GitHub settings'}
              >
                <Settings className="h-5 w-5" />
              </button>

              <button
                type="button"
                onClick={handleToggleTheme}
                className="inline-flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-lg text-slate-700 transition-colors hover:bg-slate-100 dark:text-[#e6edf3] dark:hover:bg-[#1c2128]"
                aria-label={theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'}
                title={theme === 'dark' ? 'Light mode' : 'Dark mode'}
              >
                {theme === 'dark' ? <Sun className="h-5 w-5" /> : <Moon className="h-5 w-5" />}
              </button>
            </div>
            </div>
          </header>

          {notice && (
            <div
              role="status"
              className={`flex shrink-0 items-center justify-between gap-3 border-b px-4 py-2 text-xs ${
                notice.kind === 'error'
                  ? 'border-red-200 bg-red-50 text-red-800 dark:border-red-900/60 dark:bg-red-950/50 dark:text-red-200'
                  : 'border-slate-200 bg-slate-100 text-slate-800 dark:border-[#2b323b] dark:bg-[#1c2128] dark:text-[#e6edf3]'
              }`}
            >
              <span className="min-w-0 flex-1">{notice.message}</span>
              {notice.showSkippedAction && lastSkippedReport && lastSkippedReport.entries.length > 0 && (
                <button
                  type="button"
                  onClick={() => setModal({ type: 'skipped-files' })}
                  className="min-h-[32px] shrink-0 rounded-md border border-current/25 px-2.5 text-xs font-semibold hover:bg-black/5 dark:hover:bg-white/10 whitespace-nowrap"
                >
                  View skipped
                </button>
              )}
              <button
                type="button"
                onClick={() => setNotice(null)}
                className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md opacity-75 hover:opacity-100"
                aria-label="Dismiss message"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          )}

          <main className="relative min-h-0 flex-1 overflow-hidden bg-white dark:bg-[#0e1116]">
            {activeFile ? (
              <CodeEditor
                fileId={activeFile.id}
                content={activeFileContent}
                language={activeLanguage}
                theme={theme}
                onChange={handleEditorChange}
              />
            ) : (
              <div className="flex h-full flex-col items-center justify-center gap-4 px-6 text-center">
                <div className="space-y-1">
                  <h2 className="text-base font-semibold">No files open</h2>
                  <p className="text-sm text-slate-500 dark:text-[#8b949e]">
                    Create a new file or import a ZIP project to start editing.
                  </p>
                </div>
                <div className="flex flex-wrap items-center justify-center gap-2">
                  <button
                    type="button"
                    onClick={openCreateModal}
                    className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-blue-700 whitespace-nowrap"
                  >
                    <FilePlus className="h-4 w-4" />
                    New file
                  </button>
                  <button
                    type="button"
                    onClick={handleRequestImportZip}
                    className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-lg border border-slate-200 bg-white px-4 py-2 text-sm font-semibold text-slate-700 transition-colors hover:bg-slate-100 dark:border-[#2b323b] dark:bg-[#161b22] dark:text-[#e6edf3] dark:hover:bg-[#1c2128] whitespace-nowrap"
                  >
                    <Upload className="h-4 w-4" />
                    Import ZIP
                  </button>
                </div>
              </div>
            )}
          </main>
        </div>
      </div>

      {/* Create file modal */}
      {modal?.type === 'create' && (
        <Modal title="New file" onClose={() => setModal(null)}>
          <form onSubmit={handleCreateSubmit} className="space-y-4">
            <div className="space-y-1.5">
              <label
                htmlFor="new-file-path"
                className="block text-sm font-medium text-slate-700 dark:text-[#c9d1d9]"
              >
                File name
              </label>
              <input
                ref={pathInputRef}
                id="new-file-path"
                type="text"
                value={pathInput}
                onChange={(e) => {
                  setPathInput(e.target.value);
                  setFormError(null);
                }}
                placeholder="Example: Main.kt or app/styles.css"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                className="font-code w-full rounded-lg border border-slate-300 bg-white px-3 py-2.5 text-base text-slate-900 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none dark:border-[#30363d] dark:bg-[#0e1116] dark:text-[#e6edf3] dark:placeholder:text-[#6b7684]"
              />
              <p className="text-xs text-slate-500 dark:text-[#8b949e]">
                Syntax highlighting supports .java, .kt, .xml, and .css.
              </p>
              {formError && (
                <p className="text-xs font-medium text-red-600 dark:text-red-400">{formError}</p>
              )}
            </div>

            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setModal(null)}
                className="min-h-[44px] rounded-lg border border-slate-200 px-4 py-2 text-sm font-medium text-slate-700 transition-colors hover:bg-slate-100 dark:border-[#2b323b] dark:text-[#c9d1d9] dark:hover:bg-[#1c2128]"
              >
                Cancel
              </button>
              <button
                type="submit"
                className="min-h-[44px] rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-blue-700"
              >
                Create
              </button>
            </div>
          </form>
        </Modal>
      )}

      {/* Rename file modal */}
      {modal?.type === 'rename' && (
        <Modal title="Rename file" onClose={() => setModal(null)}>
          <form onSubmit={handleRenameSubmit} className="space-y-4">
            <div className="space-y-1.5">
              <label
                htmlFor="rename-file-path"
                className="block text-sm font-medium text-slate-700 dark:text-[#c9d1d9]"
              >
                New file name
              </label>
              <input
                ref={pathInputRef}
                id="rename-file-path"
                type="text"
                value={pathInput}
                onChange={(e) => {
                  setPathInput(e.target.value);
                  setFormError(null);
                }}
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                className="font-code w-full rounded-lg border border-slate-300 bg-white px-3 py-2.5 text-base text-slate-900 focus:border-blue-500 focus:outline-none dark:border-[#30363d] dark:bg-[#0e1116] dark:text-[#e6edf3]"
              />
              {formError && (
                <p className="text-xs font-medium text-red-600 dark:text-red-400">{formError}</p>
              )}
            </div>

            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setModal(null)}
                className="min-h-[44px] rounded-lg border border-slate-200 px-4 py-2 text-sm font-medium text-slate-700 transition-colors hover:bg-slate-100 dark:border-[#2b323b] dark:text-[#c9d1d9] dark:hover:bg-[#1c2128]"
              >
                Cancel
              </button>
              <button
                type="submit"
                className="min-h-[44px] rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-blue-700"
              >
                Rename
              </button>
            </div>
          </form>
        </Modal>
      )}

      {/* Delete confirmation modal */}
      {modal?.type === 'delete' && (
        <Modal title="Delete file" onClose={() => setModal(null)}>
          <div className="space-y-4">
            <p className="text-sm leading-relaxed text-slate-600 dark:text-[#c9d1d9]">
              Delete <span className="font-code font-semibold text-slate-900 dark:text-[#e6edf3]">{modal.file.path}</span>? This removes it from your browser storage and cannot be undone.
            </p>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setModal(null)}
                className="min-h-[44px] rounded-lg border border-slate-200 px-4 py-2 text-sm font-medium text-slate-700 transition-colors hover:bg-slate-100 dark:border-[#2b323b] dark:text-[#c9d1d9] dark:hover:bg-[#1c2128]"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleConfirmDelete}
                className="min-h-[44px] rounded-lg bg-red-600 px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-red-700"
              >
                Delete
              </button>
            </div>
          </div>
        </Modal>
      )}

      {/* ZIP import confirmation modal (never overwrites saved files without asking) */}
      {modal?.type === 'import' && (
        <Modal title="Import ZIP project" onClose={() => setModal(null)}>
          <div className="space-y-4">
            <div className="space-y-2 text-sm leading-relaxed text-slate-600 dark:text-[#c9d1d9]">
              <p>
                Found <strong className="text-slate-900 dark:text-[#e6edf3] tabular-nums">{modal.parsed.files.length}</strong>{' '}
                {modal.parsed.files.length === 1 ? 'file' : 'files'} in{' '}
                <span className="font-code text-slate-900 dark:text-[#e6edf3]">{modal.zipName}</span>.
              </p>
              {importConflictCount > 0 && (
                <p>
                  <strong className="text-slate-900 dark:text-[#e6edf3] tabular-nums">{importConflictCount}</strong>{' '}
                  {importConflictCount === 1 ? 'file matches' : 'files match'} an existing filename.
                </p>
              )}
              {modal.parsed.skipped.length > 0 && (
                <div className="space-y-2 rounded-lg border border-amber-200 bg-amber-50/70 p-2.5 text-xs dark:border-amber-900/60 dark:bg-amber-950/30">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-amber-900 dark:text-amber-200">
                      Skipped{' '}
                      <strong className="tabular-nums">{modal.parsed.skipped.length}</strong>{' '}
                      {modal.parsed.skipped.length === 1 ? 'file' : 'files'}.
                    </span>
                    <button
                      type="button"
                      onClick={() => setShowZipSkipped((prev) => !prev)}
                      className="min-h-[32px] rounded-md px-2 font-semibold text-amber-900 underline underline-offset-2 hover:bg-amber-100 dark:text-amber-200 dark:hover:bg-amber-950/70"
                    >
                      {showZipSkipped ? 'Hide details' : 'View details'}
                    </button>
                  </div>

                  {showZipSkipped && (
                    <ul className="max-h-40 space-y-1.5 overflow-y-auto pr-0.5">
                      {modal.parsed.skipped.map((entry, idx) => (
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
                  )}
                </div>
              )}
            </div>

            <div className="flex flex-col gap-2">
              {importConflictCount > 0 ? (
                <>
                  <button
                    type="button"
                    disabled={isZipBusy}
                    onClick={() => handleImportMerge(false)}
                    className="min-h-[44px] w-full rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-blue-700 disabled:opacity-50"
                  >
                    Add new files only (keep existing)
                  </button>
                  <button
                    type="button"
                    disabled={isZipBusy}
                    onClick={() => handleImportMerge(true)}
                    className="min-h-[44px] w-full rounded-lg border border-slate-300 px-4 py-2 text-sm font-semibold text-slate-800 transition-colors hover:bg-slate-100 disabled:opacity-50 dark:border-[#30363d] dark:text-[#e6edf3] dark:hover:bg-[#1c2128]"
                  >
                    Add and overwrite matching files
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  disabled={isZipBusy}
                  onClick={() => handleImportMerge(false)}
                  className="min-h-[44px] w-full rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-blue-700 disabled:opacity-50"
                >
                  Add files to project
                </button>
              )}

              {files.length > 0 && (
                <button
                  type="button"
                  disabled={isZipBusy}
                  onClick={handleImportReplaceAll}
                  className="min-h-[44px] w-full rounded-lg border border-red-300 px-4 py-2 text-sm font-semibold text-red-700 transition-colors hover:bg-red-50 disabled:opacity-50 dark:border-red-900/70 dark:text-red-300 dark:hover:bg-red-950/50"
                >
                  Replace entire project
                </button>
              )}

              <button
                type="button"
                onClick={() => setModal(null)}
                className="min-h-[44px] w-full rounded-lg px-4 py-2 text-sm font-medium text-slate-600 transition-colors hover:bg-slate-100 dark:text-[#8b949e] dark:hover:bg-[#1c2128]"
              >
                Cancel
              </button>
            </div>
          </div>
        </Modal>
      )}

      {/* GitHub settings modal (Task 2 Part A) */}
      {modal?.type === 'settings' && (
        <SettingsModal
          connection={githubConnection}
          onClose={() => setModal(null)}
          onConnect={handleGitHubConnect}
          onDisconnect={handleGitHubDisconnect}
        />
      )}

      {/* GitHub import modal (Task 2 Part B) */}
      {modal?.type === 'github-import' && githubConnection && (
        <GitHubImportModal
          token={githubConnection.token}
          lastRepo={githubRepo}
          existingPaths={existingFilePaths}
          hasLocalFiles={files.length > 0}
          onClose={() => setModal(null)}
          onMerge={handleGitHubImportMerge}
          onReplaceAll={handleGitHubImportReplaceAll}
        />
      )}

      {/* GitHub commit & push modal (Task 2 Part C) */}
      {modal?.type === 'github-push' && githubConnection && (
        <GitHubPushModal
          token={githubConnection.token}
          linkedRepo={githubRepo}
          getLatestFiles={getLatestFiles}
          onClose={() => setModal(null)}
          onOpenImport={() => setModal({ type: 'github-import' })}
          onPushed={handleGitHubPushed}
        />
      )}

      {/* Android APK workflow modal (Task 3 Part A-C) */}
      {modal?.type === 'android-workflow' && githubConnection && (
        <AndroidWorkflowModal
          token={githubConnection.token}
          linkedRepo={githubRepo}
          onClose={() => setModal(null)}
          onOpenImport={() => setModal({ type: 'github-import' })}
          onCommitted={handleWorkflowCommitted}
        />
      )}

      {/* Persistent skipped files viewer modal */}
      {modal?.type === 'skipped-files' && lastSkippedReport && (
        <SkippedFilesModal
          report={lastSkippedReport}
          onClose={() => setModal(null)}
        />
      )}
    </div>
  );
}

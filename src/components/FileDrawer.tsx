import {
  AlertCircle,
  ChevronDown,
  ChevronRight,
  Download,
  FilePlus,
  Folder,
  FolderGit2,
  FolderOpen,
  GitCommitHorizontal,
  Package,
  Pencil,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { detectLanguage, getLanguageShortTag } from '../lib/language.ts';
import type { ProjectFile } from '../types.ts';

interface FileDrawerProps {
  files: ProjectFile[];
  activeFileId: string | null;
  isOpen: boolean;
  onClose: () => void;
  onOpenFile: (id: string) => void;
  onRequestCreate: () => void;
  onRequestRename: (file: ProjectFile) => void;
  onRequestDelete: (file: ProjectFile) => void;
  onRequestImportZip: () => void;
  onExportZip: () => void;
  onRequestImportGitHub: () => void;
  onRequestPushGitHub: () => void;
  onRequestAndroidWorkflow: () => void;
  skippedCount: number;
  onRequestViewSkipped: () => void;
  isGitHubConnected: boolean;
  isBusy: boolean;
}

interface FolderNode {
  name: string;
  path: string;
  folders: Map<string, FolderNode>;
  sortedFolders: FolderNode[];
  files: ProjectFile[];
  fileCount: number;
}

type TreeRow =
  | {
      kind: 'folder';
      key: string;
      depth: number;
      folder: FolderNode;
      isExpanded: boolean;
    }
  | {
      kind: 'file';
      key: string;
      depth: number;
      name: string;
      file: ProjectFile;
    };

const ROW_HEIGHT = 48;
const ROW_GAP = 2;
const ROW_STRIDE = ROW_HEIGHT + ROW_GAP;
const OVERSCAN = 8;
const FALLBACK_VIEWPORT_HEIGHT = 560;
const MAX_INDENT_DEPTH = 6;
const INDENT_STEP_PX = 14;

function compareNames(a: string, b: string): number {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
}

function getBaseName(path: string): string {
  const idx = path.lastIndexOf('/');
  return idx === -1 ? path : path.slice(idx + 1);
}

function getAncestorFolders(path: string): string[] {
  const parts = path.split('/');
  if (parts.length <= 1) return [];
  const ancestors: string[] = [];
  let current = '';
  for (let i = 0; i < parts.length - 1; i++) {
    current = current ? `${current}/${parts[i]}` : parts[i];
    ancestors.push(current);
  }
  return ancestors;
}

function finalizeFolderNode(node: FolderNode, allFolderPaths: string[]): number {
  const sortedFolders = Array.from(node.folders.values()).sort((a, b) =>
    compareNames(a.name, b.name)
  );
  node.sortedFolders = sortedFolders;

  let count = node.files.length;
  for (const child of sortedFolders) {
    allFolderPaths.push(child.path);
    count += finalizeFolderNode(child, allFolderPaths);
  }
  node.fileCount = count;

  node.files.sort((a, b) => compareNames(getBaseName(a.path), getBaseName(b.path)));
  return count;
}

function buildFolderTree(files: ProjectFile[]): {
  root: FolderNode;
  allFolderPaths: string[];
} {
  const root: FolderNode = {
    name: '',
    path: '',
    folders: new Map(),
    sortedFolders: [],
    files: [],
    fileCount: 0,
  };

  for (const file of files) {
    const parts = file.path.split('/');
    let current = root;
    let currentPath = '';

    for (let i = 0; i < parts.length - 1; i++) {
      const seg = parts[i];
      currentPath = currentPath ? `${currentPath}/${seg}` : seg;
      let next = current.folders.get(seg);
      if (!next) {
        next = {
          name: seg,
          path: currentPath,
          folders: new Map(),
          sortedFolders: [],
          files: [],
          fileCount: 0,
        };
        current.folders.set(seg, next);
      }
      current = next;
    }

    current.files.push(file);
  }

  const allFolderPaths: string[] = [];
  finalizeFolderNode(root, allFolderPaths);
  return { root, allFolderPaths };
}

function flattenVisibleTree(
  root: FolderNode,
  expandedFolders: Set<string>
): TreeRow[] {
  const rows: TreeRow[] = [];

  const visit = (node: FolderNode, depth: number) => {
    for (const folder of node.sortedFolders) {
      const isExpanded = expandedFolders.has(folder.path);
      rows.push({
        kind: 'folder',
        key: `dir:${folder.path}`,
        depth,
        folder,
        isExpanded,
      });
      if (isExpanded) {
        visit(folder, depth + 1);
      }
    }

    for (const file of node.files) {
      rows.push({
        kind: 'file',
        key: `file:${file.id}`,
        depth,
        name: getBaseName(file.path),
        file,
      });
    }
  };

  visit(root, 0);
  return rows;
}

function VirtualFileTree({
  rows,
  activeFileId,
  onToggleFolder,
  onOpenFile,
  onRequestRename,
  onRequestDelete,
}: {
  rows: TreeRow[];
  activeFileId: string | null;
  onToggleFolder: (folderPath: string) => void;
  onOpenFile: (id: string) => void;
  onRequestRename: (file: ProjectFile) => void;
  onRequestDelete: (file: ProjectFile) => void;
}) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const rafRef = useRef<number | null>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(FALLBACK_VIEWPORT_HEIGHT);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;

    const measure = () => {
      const h = el.clientHeight;
      if (h > 0) {
        setViewportHeight(h);
      }
    };

    measure();

    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    return () => {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
      }
    };
  }, []);

  const handleScroll = useCallback(() => {
    if (rafRef.current !== null) return;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = null;
      if (scrollRef.current) {
        setScrollTop(scrollRef.current.scrollTop);
      }
    });
  }, []);

  const totalCount = rows.length;
  const totalHeight = totalCount * ROW_STRIDE;
  const maxScrollTop = Math.max(0, totalHeight - viewportHeight);
  const clampedScrollTop = Math.min(scrollTop, maxScrollTop);
  const startIndex = Math.max(0, Math.floor(clampedScrollTop / ROW_STRIDE) - OVERSCAN);
  const visibleCount = Math.ceil(viewportHeight / ROW_STRIDE) + OVERSCAN * 2;
  const endIndex = Math.min(totalCount, startIndex + visibleCount);
  const offsetY = startIndex * ROW_STRIDE;

  return (
    <div
      ref={scrollRef}
      onScroll={handleScroll}
      className="min-h-0 flex-1 overflow-y-auto px-2 py-1"
    >
      {totalCount === 0 ? (
        <div className="px-3 py-8 text-center text-sm text-slate-500 dark:text-[#8b949e]">
          No files in this project.
        </div>
      ) : (
        <div className="relative w-full" style={{ height: `${totalHeight}px` }}>
          <ul
            className="absolute left-0 right-0 top-0"
            role="list"
            style={{ transform: `translateY(${offsetY}px)` }}
          >
            {rows.slice(startIndex, endIndex).map((row) => {
              const indentPx = Math.min(row.depth, MAX_INDENT_DEPTH) * INDENT_STEP_PX;

              if (row.kind === 'folder') {
                return (
                  <li
                    key={row.key}
                    style={{ height: `${ROW_HEIGHT}px`, marginBottom: `${ROW_GAP}px` }}
                  >
                    <button
                      type="button"
                      onClick={() => onToggleFolder(row.folder.path)}
                      aria-expanded={row.isExpanded}
                      title={row.folder.path}
                      style={{ paddingLeft: `${8 + indentPx}px` }}
                      className="flex h-full w-full items-center gap-2 rounded-lg pr-3 text-left text-slate-700 transition-colors hover:bg-slate-100 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-blue-500 dark:text-[#c9d1d9] dark:hover:bg-[#1c2128]"
                    >
                      {row.isExpanded ? (
                        <ChevronDown className="h-4 w-4 shrink-0 text-slate-400 dark:text-[#6b7684]" />
                      ) : (
                        <ChevronRight className="h-4 w-4 shrink-0 text-slate-400 dark:text-[#6b7684]" />
                      )}
                      {row.isExpanded ? (
                        <FolderOpen className="h-4 w-4 shrink-0 text-blue-600 dark:text-blue-400" />
                      ) : (
                        <Folder className="h-4 w-4 shrink-0 text-slate-500 dark:text-[#8b949e]" />
                      )}
                      <span className="font-code min-w-0 flex-1 truncate text-[13px] font-semibold">
                        {row.folder.name}
                      </span>
                      <span className="shrink-0 text-[11px] text-slate-400 tabular-nums dark:text-[#6b7684]">
                        {row.folder.fileCount}
                      </span>
                    </button>
                  </li>
                );
              }

              const { file, name } = row;
              const isActive = file.id === activeFileId;
              const langTag = getLanguageShortTag(detectLanguage(file.path));

              return (
                <li
                  key={row.key}
                  style={{ height: `${ROW_HEIGHT}px`, marginBottom: `${ROW_GAP}px` }}
                  className={`flex items-center rounded-lg transition-colors ${
                    isActive
                      ? 'bg-blue-50 text-blue-700 dark:bg-[#1f2a3a] dark:text-[#e6edf3]'
                      : 'text-slate-700 hover:bg-slate-100 dark:text-[#c9d1d9] dark:hover:bg-[#1c2128]'
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => onOpenFile(file.id)}
                    style={{ paddingLeft: `${12 + indentPx}px` }}
                    className="flex h-full min-w-0 flex-1 items-center gap-2 pr-1 text-left focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-blue-500 rounded-l-lg"
                    title={file.path}
                  >
                    <span
                      className={`font-code w-8 shrink-0 text-[10px] font-medium tracking-tight ${
                        isActive
                          ? 'text-blue-600 dark:text-blue-400'
                          : 'text-slate-400 dark:text-[#6b7684]'
                      }`}
                    >
                      {langTag}
                    </span>
                    <span className="font-code min-w-0 flex-1 truncate text-[13px] font-medium">
                      {name}
                    </span>
                  </button>

                  <div className="flex shrink-0 items-center pr-0.5">
                    <button
                      type="button"
                      onClick={() => onRequestRename(file)}
                      className="inline-flex min-h-[44px] min-w-[40px] items-center justify-center rounded-lg text-slate-500 transition-colors hover:bg-slate-200/70 hover:text-slate-900 dark:text-[#8b949e] dark:hover:bg-[#2b323b] dark:hover:text-[#e6edf3] focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-blue-500"
                      aria-label={`Rename ${file.path}`}
                      title="Rename"
                    >
                      <Pencil className="h-4 w-4" />
                    </button>
                    <button
                      type="button"
                      onClick={() => onRequestDelete(file)}
                      className="inline-flex min-h-[44px] min-w-[40px] items-center justify-center rounded-lg text-slate-500 transition-colors hover:bg-red-100 hover:text-red-700 dark:text-[#8b949e] dark:hover:bg-red-950/60 dark:hover:text-red-300 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-red-500"
                      aria-label={`Delete ${file.path}`}
                      title="Delete"
                    >
                      <Trash2 className="h-4 w-4" />
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </div>
  );
}

export const FileDrawer = memo(function FileDrawer({
  files,
  activeFileId,
  isOpen,
  onClose,
  onOpenFile,
  onRequestCreate,
  onRequestRename,
  onRequestDelete,
  onRequestImportZip,
  onExportZip,
  onRequestImportGitHub,
  onRequestPushGitHub,
  onRequestAndroidWorkflow,
  skippedCount,
  onRequestViewSkipped,
  isGitHubConnected,
  isBusy,
}: FileDrawerProps) {
  const [expandedFolders, setExpandedFolders] = useState<Set<string>>(() => new Set());
  const prevActiveIdRef = useRef<string | null>(null);

  const tree = useMemo(() => buildFolderTree(files), [files]);

  // Expand parent folders once when switching to a file inside a folder.
  useEffect(() => {
    if (!activeFileId || prevActiveIdRef.current === activeFileId) return;
    prevActiveIdRef.current = activeFileId;

    const active = files.find((f) => f.id === activeFileId);
    if (!active) return;

    const ancestors = getAncestorFolders(active.path);
    if (ancestors.length === 0) return;

    setExpandedFolders((prev) => {
      let changed = false;
      for (const dir of ancestors) {
        if (!prev.has(dir)) {
          changed = true;
          break;
        }
      }
      if (!changed) return prev;
      const next = new Set(prev);
      for (const dir of ancestors) {
        next.add(dir);
      }
      return next;
    });
  }, [activeFileId, files]);

  const rows = useMemo(
    () => flattenVisibleTree(tree.root, expandedFolders),
    [tree.root, expandedFolders]
  );

  const handleToggleFolder = useCallback((folderPath: string) => {
    setExpandedFolders((prev) => {
      const next = new Set(prev);
      if (next.has(folderPath)) {
        next.delete(folderPath);
      } else {
        next.add(folderPath);
      }
      return next;
    });
  }, []);

  const handleCollapseAll = useCallback(() => {
    setExpandedFolders(new Set());
  }, []);

  const handleExpandAll = useCallback(() => {
    setExpandedFolders(new Set(tree.allFolderPaths));
  }, [tree.allFolderPaths]);

  const hasFolders = tree.allFolderPaths.length > 0;
  const anyExpanded = expandedFolders.size > 0;
  const fileCountLabel = files.length === 1 ? '1 file' : `${files.length} files`;

  const renderPanelContent = () => (
    <div className="flex h-full flex-col bg-white text-slate-900 dark:bg-[#161b22] dark:text-[#e6edf3]">
      <div className="flex h-14 shrink-0 items-center justify-between border-b border-slate-200 px-4 dark:border-[#2b323b]">
        <div className="flex min-w-0 items-baseline gap-2">
          <h2 className="text-sm font-semibold tracking-tight whitespace-nowrap shrink-0">
            Files
          </h2>
          <span className="text-xs text-slate-500 tabular-nums dark:text-[#8b949e] whitespace-nowrap shrink-0">
            {fileCountLabel}
          </span>
        </div>

        <div className="flex items-center gap-1">
          {hasFolders && (
            <button
              type="button"
              onClick={anyExpanded ? handleCollapseAll : handleExpandAll}
              className="inline-flex min-h-[36px] items-center justify-center rounded-md px-2 text-xs font-medium text-slate-600 transition-colors hover:bg-slate-100 hover:text-slate-900 dark:text-[#8b949e] dark:hover:bg-[#1c2128] dark:hover:text-[#e6edf3] whitespace-nowrap"
            >
              {anyExpanded ? 'Collapse' : 'Expand'}
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-lg text-slate-600 transition-colors hover:bg-slate-100 hover:text-slate-900 dark:text-[#8b949e] dark:hover:bg-[#1c2128] dark:hover:text-[#e6edf3] lg:hidden"
            aria-label="Close file list"
          >
            <X className="h-5 w-5" />
          </button>
        </div>
      </div>

      <div className="shrink-0 p-3 pb-2">
        <button
          type="button"
          onClick={onRequestCreate}
          className="flex min-h-[44px] w-full items-center justify-center gap-2 rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-blue-700 active:scale-[0.99] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-500 whitespace-nowrap"
        >
          <FilePlus className="h-4 w-4 shrink-0" />
          New file
        </button>
      </div>

      <VirtualFileTree
        rows={rows}
        activeFileId={activeFileId}
        onToggleFolder={handleToggleFolder}
        onOpenFile={onOpenFile}
        onRequestRename={onRequestRename}
        onRequestDelete={onRequestDelete}
      />

      <div className="shrink-0 space-y-2 border-t border-slate-200 p-3 pb-safe dark:border-[#2b323b]">
        {skippedCount > 0 && (
          <button
            type="button"
            onClick={onRequestViewSkipped}
            className="flex min-h-[44px] w-full items-center justify-center gap-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs font-semibold text-amber-900 transition-colors hover:bg-amber-100 dark:border-amber-900/70 dark:bg-amber-950/40 dark:text-amber-200 dark:hover:bg-amber-950/70 whitespace-nowrap"
          >
            <AlertCircle className="h-4 w-4 shrink-0" />
            Skipped files ({skippedCount})
          </button>
        )}

        {isGitHubConnected ? (
          <div className="space-y-2">
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={onRequestImportGitHub}
                disabled={isBusy}
                className="flex min-h-[44px] items-center justify-center gap-1.5 rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-2 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-100 disabled:opacity-50 dark:border-[#2b323b] dark:bg-[#1c2128] dark:text-[#e6edf3] dark:hover:bg-[#262c36] whitespace-nowrap"
              >
                <FolderGit2 className="h-4 w-4 shrink-0" />
                Import GitHub
              </button>
              <button
                type="button"
                onClick={onRequestPushGitHub}
                disabled={isBusy}
                className="flex min-h-[44px] items-center justify-center gap-1.5 rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-2 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-100 disabled:opacity-50 dark:border-[#2b323b] dark:bg-[#1c2128] dark:text-[#e6edf3] dark:hover:bg-[#262c36] whitespace-nowrap"
              >
                <GitCommitHorizontal className="h-4 w-4 shrink-0" />
                Push changes
              </button>
            </div>
            <button
              type="button"
              onClick={onRequestAndroidWorkflow}
              disabled={isBusy}
              className="flex min-h-[44px] w-full items-center justify-center gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-100 disabled:opacity-50 dark:border-[#2b323b] dark:bg-[#1c2128] dark:text-[#e6edf3] dark:hover:bg-[#262c36] whitespace-nowrap"
            >
              <Package className="h-4 w-4 shrink-0" />
              Build APK
            </button>
          </div>
        ) : (
          <button
            type="button"
            onClick={onRequestImportGitHub}
            disabled={isBusy}
            className="flex min-h-[44px] w-full items-center justify-center gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-100 disabled:opacity-50 dark:border-[#2b323b] dark:bg-[#1c2128] dark:text-[#e6edf3] dark:hover:bg-[#262c36] whitespace-nowrap"
          >
            <FolderGit2 className="h-4 w-4 shrink-0" />
            Connect GitHub
          </button>
        )}
        <div className="grid grid-cols-2 gap-2">
          <button
            type="button"
            onClick={onRequestImportZip}
            disabled={isBusy}
            className="flex min-h-[44px] items-center justify-center gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-100 disabled:opacity-50 dark:border-[#2b323b] dark:bg-[#1c2128] dark:text-[#e6edf3] dark:hover:bg-[#262c36] whitespace-nowrap"
          >
            <Upload className="h-4 w-4 shrink-0" />
            Import ZIP
          </button>
          <button
            type="button"
            onClick={onExportZip}
            disabled={isBusy || files.length === 0}
            className="flex min-h-[44px] items-center justify-center gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-100 disabled:opacity-50 dark:border-[#2b323b] dark:bg-[#1c2128] dark:text-[#e6edf3] dark:hover:bg-[#262c36] whitespace-nowrap"
          >
            <Download className="h-4 w-4 shrink-0" />
            Export ZIP
          </button>
        </div>
      </div>
    </div>
  );

  return (
    <>
      {/* Desktop persistent sidebar */}
      <aside className="hidden h-full w-72 shrink-0 border-r border-slate-200 dark:border-[#2b323b] lg:block">
        {renderPanelContent()}
      </aside>

      {/* Mobile slide-over drawer */}
      <div
        className={`fixed inset-0 z-40 lg:hidden ${
          isOpen ? 'pointer-events-auto' : 'pointer-events-none'
        }`}
        aria-hidden={!isOpen}
      >
        <div
          onClick={onClose}
          className={`absolute inset-0 bg-black/55 backdrop-blur-[1px] transition-opacity duration-200 ${
            isOpen ? 'opacity-100' : 'opacity-0'
          }`}
        />
        <aside
          className={`absolute inset-y-0 left-0 w-[84vw] max-w-[320px] border-r border-slate-200 shadow-2xl transition-transform duration-200 ease-out dark:border-[#2b323b] pt-safe ${
            isOpen ? 'translate-x-0' : '-translate-x-full'
          }`}
        >
          {isOpen && renderPanelContent()}
        </aside>
      </div>
    </>
  );
});

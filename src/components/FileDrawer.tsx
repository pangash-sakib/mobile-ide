import {
  Download,
  FilePlus,
  FolderGit2,
  GitCommitHorizontal,
  Package,
  Pencil,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { memo, useCallback, useEffect, useRef, useState } from 'react';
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
  isGitHubConnected: boolean;
  isBusy: boolean;
}

const ROW_HEIGHT = 48;
const ROW_GAP = 2;
const ROW_STRIDE = ROW_HEIGHT + ROW_GAP;
const OVERSCAN = 8;
const FALLBACK_VIEWPORT_HEIGHT = 560;

function VirtualFileList({
  files,
  activeFileId,
  onOpenFile,
  onRequestRename,
  onRequestDelete,
}: {
  files: ProjectFile[];
  activeFileId: string | null;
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

  const totalCount = files.length;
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
            {files.slice(startIndex, endIndex).map((file) => {
              const isActive = file.id === activeFileId;
              const langTag = getLanguageShortTag(detectLanguage(file.path));
              return (
                <li
                  key={file.id}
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
                    className="flex h-full min-w-0 flex-1 items-center gap-2.5 pl-3 pr-1 text-left focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-blue-500 rounded-l-lg"
                    title={file.path}
                  >
                    <span
                      className={`font-code w-9 shrink-0 text-[11px] font-medium tracking-tight ${
                        isActive
                          ? 'text-blue-600 dark:text-blue-400'
                          : 'text-slate-400 dark:text-[#6b7684]'
                      }`}
                    >
                      {langTag}
                    </span>
                    <span className="font-code min-w-0 flex-1 truncate text-[13px] font-medium">
                      {file.path}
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
  isGitHubConnected,
  isBusy,
}: FileDrawerProps) {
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

        <button
          type="button"
          onClick={onClose}
          className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-lg text-slate-600 transition-colors hover:bg-slate-100 hover:text-slate-900 dark:text-[#8b949e] dark:hover:bg-[#1c2128] dark:hover:text-[#e6edf3] lg:hidden"
          aria-label="Close file list"
        >
          <X className="h-5 w-5" />
        </button>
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

      <VirtualFileList
        files={files}
        activeFileId={activeFileId}
        onOpenFile={onOpenFile}
        onRequestRename={onRequestRename}
        onRequestDelete={onRequestDelete}
      />

      <div className="shrink-0 space-y-2 border-t border-slate-200 p-3 pb-safe dark:border-[#2b323b]">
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
              APK workflow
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

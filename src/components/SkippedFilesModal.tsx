import { useMemo, useState } from 'react';
import type { ImportSkippedReport } from '../types.ts';
import { Modal } from './Modal.tsx';

interface SkippedFilesModalProps {
  report: ImportSkippedReport;
  onClose: () => void;
}

const PAGE_SIZE = 100;

function summarizeReasonKey(reason: string): string {
  if (reason.startsWith('Over 1 MB')) return 'Over 1 MB';
  return reason;
}

export function SkippedFilesModal({ report, onClose }: SkippedFilesModalProps) {
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);

  const reasonSummary = useMemo(() => {
    const counts = new Map<string, number>();
    for (const entry of report.entries) {
      const key = summarizeReasonKey(entry.reason);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return Array.from(counts.entries()).sort((a, b) => b[1] - a[1]);
  }, [report.entries]);

  const total = report.entries.length;
  const shownEntries = report.entries.slice(0, visibleCount);
  const remaining = Math.max(0, total - shownEntries.length);

  return (
    <Modal title={`Skipped files (${total})`} onClose={onClose}>
      <div className="space-y-3">
        <div className="space-y-1.5 rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs dark:border-[#2b323b] dark:bg-[#0e1116]">
          <p className="font-medium text-slate-800 dark:text-[#e6edf3]">
            {report.source}
          </p>
          {reasonSummary.length > 0 && (
            <p className="text-slate-500 dark:text-[#8b949e]">
              {reasonSummary.map(([reason, count]) => `${count} ${reason}`).join(' · ')}
            </p>
          )}
        </div>

        <ul
          role="list"
          className="max-h-[55vh] space-y-2 overflow-y-auto pr-0.5"
        >
          {shownEntries.map((entry, index) => (
            <li
              key={`${entry.path}-${entry.reason}-${index}`}
              className="space-y-1 rounded-lg border border-slate-200 p-2.5 text-xs dark:border-[#2b323b]"
            >
              <div className="flex items-start justify-between gap-2">
                <span className="font-code min-w-0 flex-1 break-all font-semibold text-slate-900 dark:text-[#e6edf3]">
                  {entry.name}
                </span>
                <span className="shrink-0 text-right font-medium text-amber-700 dark:text-amber-300">
                  {entry.reason}
                </span>
              </div>
              <p className="font-code break-all text-[11px] leading-snug text-slate-500 dark:text-[#8b949e]">
                {entry.path}
              </p>
            </li>
          ))}
        </ul>

        {remaining > 0 && (
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => setVisibleCount((prev) => prev + PAGE_SIZE)}
              className="min-h-[44px] flex-1 rounded-lg border border-slate-200 px-3 py-2 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-100 dark:border-[#2b323b] dark:text-[#c9d1d9] dark:hover:bg-[#1c2128]"
            >
              Show {Math.min(PAGE_SIZE, remaining)} more ({remaining} left)
            </button>
            <button
              type="button"
              onClick={() => setVisibleCount(total)}
              className="min-h-[44px] rounded-lg border border-slate-200 px-3 py-2 text-xs font-medium text-slate-600 transition-colors hover:bg-slate-100 dark:border-[#2b323b] dark:text-[#8b949e] dark:hover:bg-[#1c2128]"
            >
              Show all
            </button>
          </div>
        )}

        <div className="flex justify-end pt-1">
          <button
            type="button"
            onClick={onClose}
            className="min-h-[44px] rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-blue-700"
          >
            Close
          </button>
        </div>
      </div>
    </Modal>
  );
}

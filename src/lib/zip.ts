import JSZip from 'jszip';
import type { ParsedZipResult, ProjectFile, SkippedFileEntry } from '../types.ts';
import { normalizePath } from './language.ts';

function makeSkippedEntry(rawPath: string, reason: string): SkippedFileEntry {
  const parts = rawPath.split('/');
  const name = parts[parts.length - 1] || rawPath;
  return { name, path: rawPath, reason };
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

function isSafeRelativePath(path: string): boolean {
  if (!path || path.endsWith('/')) return false;
  const parts = path.split('/');
  if (parts.some((part) => part === '' || part === '.' || part === '..')) {
    return false;
  }
  return true;
}

function shouldIgnoreEntry(path: string): boolean {
  if (path.startsWith('__MACOSX/')) return true;
  const filename = path.split('/').pop() ?? '';
  if (filename === '.DS_Store' || filename === 'Thumbs.db') return true;
  return false;
}

function stripSingleRootFolder(
  entries: Array<{ path: string; content: string }>
): Array<{ path: string; content: string }> {
  if (entries.length === 0) return entries;
  const firstSegments = entries.map((e) => {
    const idx = e.path.indexOf('/');
    return idx === -1 ? null : e.path.slice(0, idx);
  });

  const common = firstSegments[0];
  if (!common || !firstSegments.every((seg) => seg === common)) {
    return entries;
  }

  const prefix = `${common}/`;
  return entries.map((e) => ({
    path: e.path.slice(prefix.length),
    content: e.content,
  }));
}

export async function exportProjectAsZip(
  files: ProjectFile[],
  zipFileName = 'pocket-ide-project.zip'
): Promise<void> {
  const zip = new JSZip();

  for (const file of files) {
    const cleanPath = normalizePath(file.path);
    if (!isSafeRelativePath(cleanPath)) continue;
    zip.file(cleanPath, file.content);
  }

  const blob = await zip.generateAsync({ type: 'blob' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = zipFileName;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function parseZipFile(file: File): Promise<ParsedZipResult> {
  const buffer = await file.arrayBuffer();
  const zip = await JSZip.loadAsync(buffer);

  const collected: Array<{ path: string; content: string }> = [];
  const skipped: SkippedFileEntry[] = [];

  const decoder = new TextDecoder('utf-8', { fatal: false });
  const entries = Object.values(zip.files);

  for (const entry of entries) {
    if (entry.dir) continue;

    const cleanPath = normalizePath(entry.name);
    if (shouldIgnoreEntry(cleanPath)) continue;

    if (!isSafeRelativePath(cleanPath)) {
      skipped.push(makeSkippedEntry(entry.name, 'Invalid or unsafe path'));
      continue;
    }

    const bytes = await entry.async('uint8array');
    if (isLikelyBinary(bytes)) {
      skipped.push(makeSkippedEntry(cleanPath, 'Binary file'));
      continue;
    }

    collected.push({
      path: cleanPath,
      content: decoder.decode(bytes),
    });
  }

  const normalizedEntries = stripSingleRootFolder(collected);
  const seen = new Set<string>();
  const uniqueEntries: Array<{ path: string; content: string }> = [];

  for (const item of normalizedEntries) {
    const key = item.path.toLowerCase();
    if (seen.has(key)) {
      skipped.push(makeSkippedEntry(item.path, 'Duplicate path (case-insensitive)'));
      continue;
    }
    seen.add(key);
    uniqueEntries.push(item);
  }

  return { files: uniqueEntries, skipped };
}

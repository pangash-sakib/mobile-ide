import { css } from '@codemirror/lang-css';
import { java } from '@codemirror/lang-java';
import { xml } from '@codemirror/lang-xml';
import { StreamLanguage } from '@codemirror/language';
import { kotlin } from '@codemirror/legacy-modes/mode/clike';
import type { Extension } from '@codemirror/state';
import type { LanguageId } from '../types.ts';

const kotlinLanguage = StreamLanguage.define(kotlin);

export function detectLanguage(filePath: string): LanguageId {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.java')) return 'java';
  if (lower.endsWith('.kt') || lower.endsWith('.kts')) return 'kotlin';
  if (lower.endsWith('.xml')) return 'xml';
  if (lower.endsWith('.css')) return 'css';
  return 'text';
}

export function getLanguageLabel(language: LanguageId): string {
  switch (language) {
    case 'java':
      return 'Java';
    case 'kotlin':
      return 'Kotlin';
    case 'xml':
      return 'XML';
    case 'css':
      return 'CSS';
    default:
      return 'Plain text';
  }
}

export function getLanguageShortTag(language: LanguageId): string {
  switch (language) {
    case 'java':
      return 'JAVA';
    case 'kotlin':
      return 'KT';
    case 'xml':
      return 'XML';
    case 'css':
      return 'CSS';
    default:
      return 'TXT';
  }
}

export function getLanguageExtension(language: LanguageId): Extension {
  switch (language) {
    case 'java':
      return java();
    case 'kotlin':
      return kotlinLanguage;
    case 'xml':
      return xml();
    case 'css':
      return css();
    default:
      return [];
  }
}

export function normalizePath(raw: string): string {
  return raw
    .trim()
    .replace(/\\/g, '/')
    .replace(/\/+/g, '/')
    .replace(/^\.\//, '')
    .replace(/^\/+/, '');
}

export function validateFilePath(
  raw: string,
  existingPaths: string[],
  currentPath?: string
): { path: string; error: string | null } {
  const normalized = normalizePath(raw);

  if (!normalized) {
    return { path: normalized, error: 'Enter a file name.' };
  }

  if (normalized.endsWith('/')) {
    return { path: normalized, error: 'File name cannot end with a slash.' };
  }

  if (/[\x00-\x1f\x7f<>:"|?*]/.test(normalized)) {
    return { path: normalized, error: 'Contains invalid characters.' };
  }

  const segments = normalized.split('/');
  if (segments.some((seg) => seg === '' || seg === '.' || seg === '..')) {
    return { path: normalized, error: 'Invalid folder path.' };
  }

  const conflict = existingPaths.some(
    (p) => p !== currentPath && p.toLowerCase() === normalized.toLowerCase()
  );
  if (conflict) {
    return { path: normalized, error: 'A file with this name already exists.' };
  }

  return { path: normalized, error: null };
}

export function sortFiles<T extends { path: string }>(files: T[]): T[] {
  return [...files].sort((a, b) =>
    a.path.localeCompare(b.path, undefined, { numeric: true, sensitivity: 'base' })
  );
}

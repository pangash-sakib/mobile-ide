import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import {
  bracketMatching,
  defaultHighlightStyle,
  foldGutter,
  foldKeymap,
  indentOnInput,
  syntaxHighlighting,
} from '@codemirror/language';
import { Compartment, EditorState } from '@codemirror/state';
import { oneDark } from '@codemirror/theme-one-dark';
import {
  drawSelection,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  lineNumbers,
} from '@codemirror/view';
import { useEffect, useRef } from 'react';
import { getLanguageExtension } from '../lib/language.ts';
import type { LanguageId, ThemeMode } from '../types.ts';

interface CodeEditorProps {
  fileId: string;
  content: string;
  language: LanguageId;
  theme: ThemeMode;
  onChange: (fileId: string, nextContent: string) => void;
}

const darkSurfaceTheme = EditorView.theme(
  {
    '&': {
      backgroundColor: '#0e1116',
      color: '#e6edf3',
    },
    '.cm-content': {
      caretColor: '#60a5fa',
      padding: '12px 0 40vh 0',
    },
    '.cm-cursor, .cm-dropCursor': {
      borderLeftColor: '#60a5fa',
    },
    '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection': {
      backgroundColor: 'rgba(59, 130, 246, 0.28)',
    },
    '.cm-gutters': {
      backgroundColor: '#0e1116',
      color: '#6b7684',
      borderRight: '1px solid #21262d',
    },
    '.cm-activeLine': {
      backgroundColor: 'rgba(255, 255, 255, 0.035)',
    },
    '.cm-activeLineGutter': {
      backgroundColor: 'rgba(255, 255, 255, 0.045)',
      color: '#e6edf3',
    },
    '.cm-lineNumbers .cm-gutterElement': {
      padding: '0 10px 0 12px',
      minWidth: '38px',
    },
    '.cm-foldGutter .cm-gutterElement': {
      padding: '0 4px',
    },
  },
  { dark: true }
);

const lightSurfaceTheme = EditorView.theme(
  {
    '&': {
      backgroundColor: '#ffffff',
      color: '#0f172a',
    },
    '.cm-content': {
      caretColor: '#2563eb',
      padding: '12px 0 40vh 0',
    },
    '.cm-cursor, .cm-dropCursor': {
      borderLeftColor: '#2563eb',
    },
    '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection': {
      backgroundColor: 'rgba(37, 99, 235, 0.16)',
    },
    '.cm-gutters': {
      backgroundColor: '#f8fafc',
      color: '#64748b',
      borderRight: '1px solid #e2e8f0',
    },
    '.cm-activeLine': {
      backgroundColor: 'rgba(15, 23, 42, 0.03)',
    },
    '.cm-activeLineGutter': {
      backgroundColor: 'rgba(15, 23, 42, 0.05)',
      color: '#0f172a',
    },
    '.cm-lineNumbers .cm-gutterElement': {
      padding: '0 10px 0 12px',
      minWidth: '38px',
    },
    '.cm-foldGutter .cm-gutterElement': {
      padding: '0 4px',
    },
  },
  { dark: false }
);

function getThemeExtension(theme: ThemeMode) {
  return theme === 'dark'
    ? [oneDark, darkSurfaceTheme]
    : [lightSurfaceTheme, syntaxHighlighting(defaultHighlightStyle, { fallback: true })];
}

export function CodeEditor({ fileId, content, language, theme, onChange }: CodeEditorProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const langCompartmentRef = useRef(new Compartment());
  const themeCompartmentRef = useRef(new Compartment());
  const activeFileIdRef = useRef(fileId);
  const onChangeRef = useRef(onChange);
  const suppressChangeRef = useRef(false);

  onChangeRef.current = onChange;

  const buildExtensions = (nextLang: LanguageId, nextTheme: ThemeMode) => [
    lineNumbers(),
    highlightActiveLineGutter(),
    highlightSpecialChars(),
    history(),
    foldGutter(),
    drawSelection(),
    indentOnInput(),
    bracketMatching(),
    highlightActiveLine(),
    keymap.of([...defaultKeymap, ...historyKeymap, ...foldKeymap, indentWithTab]),
    langCompartmentRef.current.of(getLanguageExtension(nextLang)),
    themeCompartmentRef.current.of(getThemeExtension(nextTheme)),
    EditorView.updateListener.of((update) => {
      if (update.docChanged && !suppressChangeRef.current) {
        onChangeRef.current(activeFileIdRef.current, update.state.doc.toString());
      }
    }),
    EditorView.contentAttributes.of({
      autocapitalize: 'off',
      autocorrect: 'off',
      spellcheck: 'false',
    }),
  ];

  // Create editor once on mount
  useEffect(() => {
    if (!hostRef.current) return;

    const initialState = EditorState.create({
      doc: content,
      extensions: buildExtensions(language, theme),
    });

    const view = new EditorView({
      state: initialState,
      parent: hostRef.current,
    });

    viewRef.current = view;
    activeFileIdRef.current = fileId;

    return () => {
      view.destroy();
      viewRef.current = null;
    };
    // Intentionally initialize once; subsequent prop updates are handled below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Reset editor state cleanly when switching to a different file
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    if (activeFileIdRef.current === fileId) return;

    activeFileIdRef.current = fileId;
    suppressChangeRef.current = true;
    try {
      view.setState(
        EditorState.create({
          doc: content,
          extensions: buildExtensions(language, theme),
        })
      );
    } finally {
      suppressChangeRef.current = false;
    }
    // Only reset when fileId changes; same-file edits stay driven by CodeMirror.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fileId]);

  // Sync external document replacements for the same file (e.g., ZIP overwrite)
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    if (activeFileIdRef.current !== fileId) return;

    const currentDoc = view.state.doc.toString();
    if (currentDoc === content) return;

    suppressChangeRef.current = true;
    try {
      view.dispatch({
        changes: { from: 0, to: currentDoc.length, insert: content },
      });
    } finally {
      suppressChangeRef.current = false;
    }
  }, [fileId, content]);

  // Reconfigure language if the active file is renamed to another extension
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: langCompartmentRef.current.reconfigure(getLanguageExtension(language)),
    });
  }, [language]);

  // Reconfigure theme without losing cursor or undo history
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: themeCompartmentRef.current.reconfigure(getThemeExtension(theme)),
    });
  }, [theme]);

  return <div ref={hostRef} className="cm-host" aria-label="Code editor" />;
}

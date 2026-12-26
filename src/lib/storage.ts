import type { ProjectFile } from '../types.ts';
import { sortFiles } from './language.ts';

// Do not rename or change schema version without a migration (see PROTECTED.md).
const DB_NAME = 'pocket-ide-db';
const DB_VERSION = 1;
const FILES_STORE = 'files';
const META_STORE = 'meta';

export const META_KEYS = {
  INITIALIZED: 'initialized',
  ACTIVE_FILE_ID: 'activeFileId',
  THEME: 'theme',
  GITHUB_CONNECTION: 'githubConnection',
  GITHUB_REPO: 'githubRepo',
} as const;

let dbPromise: Promise<IDBDatabase> | null = null;

function createId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `file-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export function makeFile(path: string, content: string): ProjectFile {
  return {
    id: createId(),
    path,
    content,
    updatedAt: Date.now(),
  };
}

const STARTER_FILES: Array<{ path: string; content: string }> = [
  {
    path: 'MainActivity.kt',
    content: `package com.example.pocketide

import android.os.Bundle
import androidx.appcompat.app.AppCompatActivity

class MainActivity : AppCompatActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)
    }

    fun greet(name: String): String {
        return "Hello, \$name"
    }
}
`,
  },
  {
    path: 'Helper.java',
    content: `package com.example.pocketide;

public class Helper {
    public static String formatTitle(String title) {
        if (title == null || title.trim().isEmpty()) {
            return "Untitled";
        }
        return title.trim();
    }
}
`,
  },
  {
    path: 'activity_main.xml',
    content: `<?xml version="1.0" encoding="utf-8"?>
<LinearLayout xmlns:android="http://schemas.android.com/apk/res/android"
    android:layout_width="match_parent"
    android:layout_height="match_parent"
    android:orientation="vertical"
    android:padding="20dp">

    <TextView
        android:id="@+id/title"
        android:layout_width="wrap_content"
        android:layout_height="wrap_content"
        android:text="Pocket IDE"
        android:textSize="22sp" />
</LinearLayout>
`,
  },
  {
    path: 'styles.css',
    content: `:root {
  --surface: #161b22;
  --text: #e6edf3;
  --accent: #3b82f6;
}

body {
  margin: 0;
  background-color: var(--surface);
  color: var(--text);
  font-family: sans-serif;
}
`,
  },
];

function openDatabase(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;

  dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB is not available in this browser.'));
      return;
    }

    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(FILES_STORE)) {
        const filesStore = db.createObjectStore(FILES_STORE, { keyPath: 'id' });
        filesStore.createIndex('by-path', 'path', { unique: true });
      }
      if (!db.objectStoreNames.contains(META_STORE)) {
        db.createObjectStore(META_STORE, { keyPath: 'key' });
      }
    };

    request.onsuccess = () => {
      const db = request.result;
      db.onclose = () => {
        dbPromise = null;
      };
      resolve(db);
    };

    request.onerror = () => {
      dbPromise = null;
      reject(request.error ?? new Error('Failed to open local storage database.'));
    };
  });

  return dbPromise;
}

function waitForTransaction(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('Database transaction failed.'));
    tx.onabort = () => reject(tx.error ?? new Error('Database transaction aborted.'));
  });
}

export async function getAllFiles(): Promise<ProjectFile[]> {
  const db = await openDatabase();
  const tx = db.transaction(FILES_STORE, 'readonly');
  const store = tx.objectStore(FILES_STORE);

  const files = await new Promise<ProjectFile[]>((resolve, reject) => {
    const req = store.getAll();
    req.onsuccess = () => resolve((req.result as ProjectFile[]) ?? []);
    req.onerror = () => reject(req.error ?? new Error('Failed to read files.'));
  });

  return sortFiles(files);
}

export async function putFile(file: ProjectFile): Promise<void> {
  const db = await openDatabase();
  const tx = db.transaction(FILES_STORE, 'readwrite');
  tx.objectStore(FILES_STORE).put(file);
  await waitForTransaction(tx);
}

export async function putFilesBulk(files: ProjectFile[]): Promise<void> {
  if (files.length === 0) return;
  const db = await openDatabase();
  const tx = db.transaction(FILES_STORE, 'readwrite');
  const store = tx.objectStore(FILES_STORE);
  for (const file of files) {
    store.put(file);
  }
  await waitForTransaction(tx);
}

export async function deleteFileById(id: string): Promise<void> {
  const db = await openDatabase();
  const tx = db.transaction(FILES_STORE, 'readwrite');
  tx.objectStore(FILES_STORE).delete(id);
  await waitForTransaction(tx);
}

export async function replaceAllFiles(files: ProjectFile[]): Promise<void> {
  const db = await openDatabase();
  const tx = db.transaction(FILES_STORE, 'readwrite');
  const store = tx.objectStore(FILES_STORE);
  store.clear();
  for (const file of files) {
    store.put(file);
  }
  await waitForTransaction(tx);
}

export async function getMeta<T>(key: string): Promise<T | undefined> {
  const db = await openDatabase();
  const tx = db.transaction(META_STORE, 'readonly');
  const store = tx.objectStore(META_STORE);

  return new Promise<T | undefined>((resolve, reject) => {
    const req = store.get(key);
    req.onsuccess = () => {
      const record = req.result as { key: string; value: T } | undefined;
      resolve(record?.value);
    };
    req.onerror = () => reject(req.error ?? new Error('Failed to read preference.'));
  });
}

export async function setMeta<T>(key: string, value: T): Promise<void> {
  const db = await openDatabase();
  const tx = db.transaction(META_STORE, 'readwrite');
  tx.objectStore(META_STORE).put({ key, value });
  await waitForTransaction(tx);
}

export async function deleteMeta(key: string): Promise<void> {
  const db = await openDatabase();
  const tx = db.transaction(META_STORE, 'readwrite');
  tx.objectStore(META_STORE).delete(key);
  await waitForTransaction(tx);
}

export async function loadInitialFiles(): Promise<ProjectFile[]> {
  const existing = await getAllFiles();
  const initialized = await getMeta<boolean>(META_KEYS.INITIALIZED);

  if (!initialized && existing.length === 0) {
    const seeded = STARTER_FILES.map((item) => makeFile(item.path, item.content));
    await putFilesBulk(seeded);
    await setMeta(META_KEYS.INITIALIZED, true);
    return sortFiles(seeded);
  }

  if (!initialized) {
    await setMeta(META_KEYS.INITIALIZED, true);
  }

  return existing;
}

export async function requestPersistentStorage(): Promise<boolean> {
  if (
    typeof navigator === 'undefined' ||
    !navigator.storage ||
    typeof navigator.storage.persist !== 'function'
  ) {
    return false;
  }

  try {
    const alreadyPersisted =
      typeof navigator.storage.persisted === 'function'
        ? await navigator.storage.persisted()
        : false;
    if (alreadyPersisted) return true;
    return await navigator.storage.persist();
  } catch {
    return false;
  }
}

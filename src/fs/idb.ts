/**
 * A tiny promise wrapper over one IndexedDB object store.
 *
 * Map roots are persisted as live `FileSystemDirectoryHandle` objects, which
 * only IndexedDB (not localStorage) can structured-clone.  The store keeps a
 * single record per root plus one pointer record for the default root.
 */

const DB_NAME = "map-engine.fs.v1";
const STORE = "roots";

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE)) request.result.createObjectStore(STORE, { keyPath: "rootId" });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("无法打开本地目录存储"));
  });
}

function tx<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return open().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const request = run(db.transaction(STORE, mode).objectStore(STORE));
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error ?? new Error("本地目录存储访问失败"));
      }),
  );
}

export interface StoredRoot {
  rootId: string;
  name: string;
  handle: FileSystemDirectoryHandle;
  addedAt: number;
  isDefault?: boolean;
}

export function putRoot(root: StoredRoot): Promise<unknown> {
  return tx("readwrite", (store) => store.put(root));
}

export function deleteRoot(rootId: string): Promise<unknown> {
  return tx("readwrite", (store) => store.delete(rootId));
}

export function getRoot(rootId: string): Promise<StoredRoot | undefined> {
  return tx<StoredRoot | undefined>("readonly", (store) => store.get(rootId) as IDBRequest<StoredRoot | undefined>);
}

export function listStoredRoots(): Promise<StoredRoot[]> {
  return tx<StoredRoot[]>("readonly", (store) => store.getAll() as IDBRequest<StoredRoot[]>);
}

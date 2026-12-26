import { musicChanges, orderMusic } from './library-model.js';

const DATABASE = 'dousic-favorites-v1';
const STORE = 'libraries';
export const emptyLibrary = () => ({ label: '', items: [], folders: [] });

function openDb() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export async function readLibrary(key) {
  const db = await openDb();
  try {
    return await new Promise((resolve, reject) => {
      const request = db.transaction(STORE).objectStore(STORE).get(key);
      request.onsuccess = () => resolve(request.result ?? emptyLibrary());
      request.onerror = () => reject(request.error);
    });
  } finally { db.close(); }
}

export function updateLibrary(key, update) {
  return updateLibraryGroup([key], ([library]) => {
    const result = update(library);
    return { libraries: [result.library], result };
  });
}

export async function updateLibraryGroup(keys, update) {
  const db = await openDb();
  try {
    return await new Promise((resolve, reject) => {
      const transaction = db.transaction(STORE, 'readwrite');
      const store = transaction.objectStore(STORE);
      let result;
      let failure;
      const previous = new Array(keys.length);
      let pending = keys.length;
      for (const [index, key] of keys.entries()) {
        const request = store.get(key);
        request.onsuccess = () => {
          previous[index] = request.result ?? emptyLibrary();
          if (--pending !== 0) return;
          try {
            const data = update(previous);
            result = data.result;
            for (const [slot, target] of keys.entries()) store.put(data.libraries[slot], target);
          } catch (error) {
            failure = error;
            transaction.abort();
          }
        };
      }
      transaction.oncomplete = () => resolve(result);
      transaction.onabort = () => reject(failure ?? transaction.error ?? new Error('本地存储操作已中断。'));
    });
  } finally { db.close(); }
}

// Keep the v1 database and the two legacy values intact. Overlay changed tracks
// in insertion order using a disjoint key range. No upgrade or bulk migration.
const musicKeys = ['music', 'music-cards'];
const revisionKey = 'music-revision-v2';
const orderKey = 'music-order-v3';
const trackRange = () => IDBKeyRange.bound(['music-track'], ['music-track', []], false, true);
let snapshot;

function loadSnapshot(store, revision, ready) {
  if (snapshot && snapshot.revision === revision) return ready(snapshot);
  const legacy = musicKeys.map(key => store.get(key));
  const order = store.get(orderKey);
  const deltas = store.getAll(trackRange());
  deltas.onsuccess = () => {
    const indexes = legacy.map(request => new Map((request.result?.items ?? []).map(item => [item.id, item])));
    const slots = new Map();
    for (const item of deltas.result) {
      const index = item.identity === 'visible-card' ? 1 : 0;
      indexes[index].set(item.id, item);
      slots.set(item.id, slots.size);
    }
    ready({ revision, indexes, slots, order: order.result ?? [] });
  };
}

async function musicTransaction(rows, { clear = false, order = null } = {}) {
  const db = await openDb();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, rows || clear || order ? 'readwrite' : 'readonly');
      const store = tx.objectStore(STORE);
      let state, batches, failure, revision;
      const version = store.get(revisionKey);
      version.onsuccess = () => {
        revision = version.result ?? 0;
        if (clear) {
          for (const key of musicKeys) store.delete(key);
          store.delete(trackRange());
          store.delete(orderKey);
          store.put(revision + 1, revisionKey);
          return;
        }
        loadSnapshot(store, revision, current => {
          state = current;
          if (order) {
            if (state.order.length !== order.length || order.some((id, i) => id !== state.order[i])) {
              store.put(order, orderKey);
              store.put(++revision, revisionKey);
            }
            return;
          }
          if (!rows) return;
          try {
            const buckets = [[], []];
            for (const item of rows) buckets[item?.identity === 'visible-card' ? 1 : 0].push(item);
            batches = buckets.map((items, i) => musicChanges(state.indexes[i], items));
            let next = state.slots.size;
            for (const { changes } of batches) {
              for (const [id, item] of changes) store.put(item, ['music-track', state.slots.get(id) ?? next++]);
            }
            if (batches.some(batch => batch.changes.size)) store.put(++revision, revisionKey);
          } catch (error) {
            failure = error;
            tx.abort();
          }
        });
      };
      tx.onabort = () => reject(failure ?? tx.error ?? new Error('音乐存储操作已中断。'));
      tx.oncomplete = () => {
        if (clear) { snapshot = null; resolve(); return; }
        let added = 0, changed = 0;
        batches?.forEach(({ changes, added: count }, i) => {
          added += count;
          changed += changes.size;
          for (const [id, item] of changes) {
            if (!state.slots.has(id)) state.slots.set(id, state.slots.size);
            state.indexes[i].set(id, item);
          }
        });
        const reordered = order && revision !== state.revision;
        if (reordered) state.order = order;
        if (changed || reordered || !state.library) {
          state.library = { label: '收藏音乐', folders: [], items: orderMusic([...state.indexes[0].values(), ...state.indexes[1].values()], state.order) };
        }
        state.revision = revision;
        snapshot = state;
        resolve({ added, changed, reordered, library: state.library });
      };
    });
  } finally { db.close(); }
}

export const readMusicLibrary = async () => (await musicTransaction()).library;
export const saveMusicBatch = rows => musicTransaction(rows);
export const clearMusicLibrary = () => musicTransaction(null, { clear: true });
export const saveMusicOrder = ids => musicTransaction(null, { order: [...ids] });

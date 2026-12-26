// Videos waiting to upload, files included. They stay in this browser, so a reload does not lose them.
const database = () => new Promise((resolve, reject) => {
  const open = indexedDB.open('dropline', 1);
  open.onupgradeneeded = () => open.result.createObjectStore('waiting', { keyPath: 'id' });
  open.onsuccess = () => resolve(open.result);
  open.onerror = () => reject(open.error);
});
let ready;

async function run(mode, action) {
  const db = await (ready ??= database());
  return new Promise((resolve, reject) => {
    const change = db.transaction('waiting', mode);
    const request = action(change.objectStore('waiting'));
    change.oncomplete = () => resolve(request?.result);
    change.onabort = () => reject(change.error);
  });
}

export const loadWaiting = async () => (await run('readonly', (store) => store.getAll())).sort((a, b) => a.at - b.at);
// Saves all of them or none.
export const saveWaiting = (...items) => run('readwrite', (store) => { for (const item of items) store.put(item); });
export const removeWaiting = (id) => run('readwrite', (store) => store.delete(id));

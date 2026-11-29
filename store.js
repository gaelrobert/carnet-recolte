/* All data stays on the phone, in IndexedDB. A photo and its thumbnail are saved together or not at all.
   Trees have a store of their own, apart from 'photos': Pomologue reads 'photos' directly on some phones,
   and a tree must never pass for an apple. A tree's own picture is kept in 'images' and 'thumbs' under the
   tree's id, like an apple photo under its id. */
const NAME = 'carnet-recolte';
const VERSION = 3;
let database;

function open() {
  if (!database) {
    database = new Promise((resolve, reject) => {
      const request = indexedDB.open(NAME, VERSION);
      request.onupgradeneeded = (event) => {
        const db = request.result;
        if (event.oldVersion < 1) {
          db.createObjectStore('varieties', { keyPath: 'id' });
          db.createObjectStore('photos', { keyPath: 'id' }).createIndex('varietyId', 'varietyId');
          db.createObjectStore('images');
          db.createObjectStore('thumbs');
        }
        if (event.oldVersion < 2) {
          // Descriptions computed on the phone, one per photo, tagged with the model that made them.
          db.createObjectStore('features', { keyPath: 'id' }).createIndex('tag', 'tag');
        }
        if (event.oldVersion < 3) {
          // Added beside the existing stores; no photo is read or changed by this upgrade.
          db.createObjectStore('trees', { keyPath: 'id' }).createIndex('varietyId', 'varietyId');
        }
      };
      request.onsuccess = () => {
        const db = request.result;
        // Another tab with a newer version of the app needs this connection closed.
        db.onversionchange = () => { db.close(); database = null; };
        resolve(db);
      };
      request.onerror = () => reject(request.error);
    });
  }
  return database;
}

async function transaction(stores, mode, work) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(stores, mode);
    let result;
    tx.oncomplete = () => resolve(result);
    tx.onabort = () => reject(tx.error);
    tx.onerror = () => reject(tx.error);
    work(tx, (value) => { result = value; });
  });
}

const read = (store, method, ...args) => transaction([store], 'readonly', (tx, done) => {
  const request = tx.objectStore(store)[method](...args);
  request.onsuccess = () => done(request.result);
});

export function newId() {
  if (crypto.randomUUID) return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function nameKey(name) {
  return name.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

export const listVarieties = () => read('varieties', 'getAll');
export const getVariety = (id) => read('varieties', 'get', id);
export const listPhotos = () => read('photos', 'getAll');
export const getPhoto = (id) => read('photos', 'get', id);
export const photosOf = (varietyId) => transaction(['photos'], 'readonly', (tx, done) => {
  const request = tx.objectStore('photos').index('varietyId').getAll(varietyId);
  request.onsuccess = () => done(request.result);
});
export const getImage = (id) => read('images', 'get', id);
export const getThumb = (id) => read('thumbs', 'get', id);

export async function addVarieties(names) {
  const existing = new Set((await listVarieties()).map((variety) => nameKey(variety.name)));
  const fresh = [];
  let repeated = 0;
  for (const raw of names) {
    const name = raw.trim().replace(/\s+/g, ' ');
    const key = nameKey(name);
    if (!key) continue;
    if (existing.has(key)) { repeated += 1; continue; }
    existing.add(key);
    fresh.push({ id: newId(), name, createdAt: new Date().toISOString(), newAppleAfter: null });
  }
  await transaction(['varieties'], 'readwrite', (tx) => {
    fresh.forEach((variety) => tx.objectStore('varieties').put(variety));
  });
  return { added: fresh.length, repeated };
}

export const putVariety = (variety) => transaction(['varieties'], 'readwrite', (tx) => {
  tx.objectStore('varieties').put(variety);
});

export const deleteVariety = (id) => transaction(['varieties', 'photos', 'images', 'thumbs', 'features', 'trees'], 'readwrite', (tx) => {
  tx.objectStore('varieties').delete(id);
  const keys = tx.objectStore('photos').index('varietyId').getAllKeys(id);
  keys.onsuccess = () => {
    for (const key of keys.result) {
      tx.objectStore('photos').delete(key);
      tx.objectStore('images').delete(key);
      tx.objectStore('thumbs').delete(key);
      tx.objectStore('features').delete(key);
    }
  };
  const trees = tx.objectStore('trees').index('varietyId').getAllKeys(id);
  trees.onsuccess = () => {
    for (const key of trees.result) {
      tx.objectStore('trees').delete(key);
      tx.objectStore('images').delete(key);
      tx.objectStore('thumbs').delete(key);
    }
  };
});

export const addPhoto = (record, image, thumb) => transaction(['photos', 'images', 'thumbs'], 'readwrite', (tx) => {
  tx.objectStore('photos').put(record);
  tx.objectStore('images').put(image, record.id);
  tx.objectStore('thumbs').put(thumb, record.id);
});

export const deletePhoto = (id) => transaction(['photos', 'images', 'thumbs', 'features'], 'readwrite', (tx) => {
  tx.objectStore('photos').delete(id);
  tx.objectStore('images').delete(id);
  tx.objectStore('thumbs').delete(id);
  tx.objectStore('features').delete(id);
});

export const listFeatures = () => read('features', 'getAll');

/* Skipped if the photo was deleted while it was being described. */
export const putFeature = (record) => transaction(['photos', 'features'], 'readwrite', (tx) => {
  const exists = tx.objectStore('photos').count(record.id);
  exists.onsuccess = () => {
    if (exists.result) tx.objectStore('features').put(record);
  };
});

/* Photos with no description from the current model, oldest first. */
export const photosWithoutFeature = (tag) => transaction(['photos', 'features'], 'readonly', (tx, done) => {
  const photos = tx.objectStore('photos').getAll();
  const described = tx.objectStore('features').index('tag').getAllKeys(tag);
  described.onsuccess = () => { // requests finish in order, so the photo list is already there
    const known = new Set(described.result);
    done(photos.result.filter((photo) => !known.has(photo.id)).sort((a, b) => a.takenAt.localeCompare(b.takenAt)));
  };
});

export const putPhoto = (record) => transaction(['photos'], 'readwrite', (tx) => {
  tx.objectStore('photos').put(record);
});

/* Apple photos and tree pictures alike: each id is looked up in both stores. */
export const markExported = (ids, when) => transaction(['photos', 'trees'], 'readwrite', (tx) => {
  for (const name of ['photos', 'trees']) {
    const records = tx.objectStore(name);
    for (const id of ids) {
      const request = records.get(id);
      request.onsuccess = () => {
        if (request.result) records.put({ ...request.result, exportedAt: when });
      };
    }
  }
});

/* Trees. `photo` holds the details of the tree's picture, or null when it has none yet. */

export const listTrees = () => read('trees', 'getAll');
export const getTree = (id) => read('trees', 'get', id);
export const treesOf = (varietyId) => transaction(['trees'], 'readonly', (tx, done) => {
  const request = tx.objectStore('trees').index('varietyId').getAll(varietyId);
  request.onsuccess = () => done(request.result);
});

export const putTree = (tree) => transaction(['trees'], 'readwrite', (tx) => {
  tx.objectStore('trees').put(tree);
});

/* Saves the tree with its new picture, or neither. */
export const putTreeWithPicture = (tree, image, thumb) => transaction(['trees', 'images', 'thumbs'], 'readwrite', (tx) => {
  tx.objectStore('trees').put(tree);
  tx.objectStore('images').put(image, tree.id);
  tx.objectStore('thumbs').put(thumb, tree.id);
});

/* The variety's apple photos with no tree yet are said to come from this one. */
export const placeUnplaced = (varietyId, treeId) => transaction(['photos'], 'readwrite', (tx) => {
  const photos = tx.objectStore('photos');
  const request = photos.index('varietyId').getAll(varietyId);
  request.onsuccess = () => {
    for (const photo of request.result) {
      if (!photo.treeId) photos.put({ ...photo, treeId });
    }
  };
});

/* Removes the tree and its picture. Its apple photos are kept, with no tree. */
export const deleteTree = (tree) => transaction(['trees', 'images', 'thumbs', 'photos', 'varieties'], 'readwrite', (tx) => {
  tx.objectStore('trees').delete(tree.id);
  tx.objectStore('images').delete(tree.id);
  tx.objectStore('thumbs').delete(tree.id);
  const photos = tx.objectStore('photos');
  const request = photos.index('varietyId').getAll(tree.varietyId);
  request.onsuccess = () => {
    for (const photo of request.result) {
      if (photo.treeId === tree.id) photos.put({ ...photo, treeId: null });
    }
  };
  const varieties = tx.objectStore('varieties');
  const variety = varieties.get(tree.varietyId);
  variety.onsuccess = () => {
    if (variety.result?.currentTreeId === tree.id) varieties.put({ ...variety.result, currentTreeId: null });
  };
});

'use strict';

const library = (() => {
  const maxBytes = 100 * 1024 * 1024;
  const collections = {flights: 'フライト', other: 'その他のKML'};
  const folders = new Map();
  let database, worker, nextRequest = 0;
  const pending = new Map();

  function transaction(mode, operation) {
    database ||= new Promise((resolve, reject) => {
      const request = indexedDB.open('gps-map-route-atlas', 1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore('routes', {keyPath: 'summary.id'});
        request.result.createObjectStore('summaries', {keyPath: 'id'});
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    }).catch(error => {
      database = null;
      throw error;
    });
    return database.then(db => new Promise((resolve, reject) => {
      const tx = db.transaction(['routes', 'summaries'], mode);
      const request = operation(tx.objectStore('routes'), tx.objectStore('summaries'));
      tx.oncomplete = () => resolve(request.result);
      tx.onabort = () => reject(tx.error || request.error);
    }));
  }

  function parse(buffer, name) {
    if (!worker) {
      worker = new Worker('./parser-worker.js');
      worker.onmessage = ({data: {id, error, route}}) => {
        const request = pending.get(id);
        pending.delete(id);
        if (error) request.reject(new Error(error));
        else request.resolve(route);
      };
      worker.onerror = () => {
        for (const request of pending.values()) request.reject(new Error('KML パーサーを起動できませんでした。'));
        pending.clear();
        worker.terminate();
        worker = null;
      };
    }
    return new Promise((resolve, reject) => {
      const id = ++nextRequest;
      pending.set(id, {resolve, reject});
      worker.postMessage({id, buffer, name}, [buffer]);
    });
  }

  async function read(file, collection, folderPath) {
    if (file.size > maxBytes) throw new Error('1ファイルのサイズは100 MiB以下にしてください。');
    const buffer = await file.arrayBuffer();
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', buffer));
    const revision = Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join('');
    const id = folderPath ? `folder:${collection}:${folderPath}` : `import:${collection}:${revision}`;
    if (!folderPath) {
      const existing = await get(id);
      if (existing) return {summary: {...existing.summary, duplicate: true}};
    }
    const route = await parse(buffer, file.name);
    Object.assign(route.summary, {
      id, revision, collection, source: folderPath ? 'folder' : 'import', source_path: folderPath
    });
    return {...route, file};
  }

  async function importFile(file, collection) {
    const route = await read(file, collection);
    if (!route.summary.duplicate) await transaction('readwrite', (store, summaries) => {
      summaries.put(route.summary);
      return store.put(route);
    });
    return route.summary;
  }

  async function* files(handle, prefix = '') {
    for await (const entry of handle.values()) {
      const path = prefix + entry.name;
      if (entry.kind === 'directory') yield* files(entry, path + '/');
      else if (/\.(kml|kmz)$/i.test(entry.name)) yield [path, entry];
    }
  }

  async function scan(collection) {
    const folder = folders.get(collection);
    if (!folder) return;
    const records = new Map();
    const errors = [];
    try {
      for await (const [path, handle] of files(folder.handle)) {
        const previous = folder.records.get(path);
        try {
          const file = await handle.getFile();
          if (previous?.file.lastModified === file.lastModified && previous.file.size === file.size) {
            records.set(path, previous);
          } else {
            records.set(path, await read(file, collection, path));
          }
        } catch (error) {
          errors.push(`${path}: ${error.message}`);
          if (previous) records.set(path, previous);
        }
      }
      folder.records = records;
      folder.errors = errors;
      folder.lastScan = Date.now() / 1000;
    } catch (error) {
      folder.errors = [error.message];
    }
  }

  function setFolder(collection, handle) {
    folders.set(collection, {handle, records: new Map(), errors: [], lastScan: null});
  }

  function folderState() {
    return {
      enabled: true, scan_interval: 5,
      collections: Object.entries(collections).map(([id, label]) => {
        const folder = folders.get(id);
        return {id, label, path: folder?.handle.name || '', count: folder?.records.size || 0,
          errors: folder?.errors || [], last_scan: folder?.lastScan};
      }),
    };
  }

  async function list() {
    const saved = await transaction('readonly', (_, summaries) => summaries.getAll());
    const linked = Array.from(folders.values()).flatMap(folder =>
      Array.from(folder.records.values(), route => route.summary));
    return [...saved, ...linked];
  }

  async function get(id) {
    if (!id.startsWith('folder:')) return transaction('readonly', store => store.get(id));
    const [, collection, ...path] = id.split(':');
    return folders.get(collection)?.records.get(path.join(':'));
  }

  return {importFile, setFolder, scan, folderState, list, get,
    remove: id => transaction('readwrite', (store, summaries) => {
      summaries.delete(id);
      return store.delete(id);
    })};
})();

function routeGeojson(route) {
  const features = [];
  for (const [type, items] of [['LineString', route.lines], ['Point', route.points]]) {
    for (const item of items) features.push({
      type: 'Feature',
      geometry: {type, coordinates: item.coordinates},
      properties: {...item.properties, source: route.summary.filename, altitudeMode: item.altitudeMode, ...item.style},
    });
  }
  return new Blob([JSON.stringify({type: 'FeatureCollection', features})], {type: 'application/geo+json'});
}

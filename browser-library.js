'use strict';

const library = (() => {
  const maxBytes = 100 * 1024 * 1024;
  const defaults = new Map();
  let folder, database, worker, nextRequest = 0;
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

  async function read(file, source, path) {
    if (file.size > maxBytes) throw new Error('1ファイルのサイズは100 MiB以下にしてください。');
    const buffer = await file.arrayBuffer();
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', buffer));
    const revision = Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join('');
    const id = `${source}:${path ?? revision}`;
    if (source === 'import') {
      // Existing imports keep their IDs and display preferences.
      const existing = await transaction('readonly', (_, summaries) =>
        summaries.getAll()).then(items => items.find(item => item.revision === revision));
      if (existing) return {summary: {...existing, duplicate: true}};
    }
    const route = await parse(buffer, file.name);
    Object.assign(route.summary, {
      id, revision, source, source_path: path
    });
    return {...route, file};
  }

  async function importFile(file) {
    const route = await read(file, 'import');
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

  async function scan() {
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
            records.set(path, await read(file, 'folder', path));
          }
        } catch (error) {
          errors.push(`${path}: ${error.message}`);
          if (previous) records.set(path, previous);
        }
      }
      folder.records = records;
      folder.errors = errors;
    } catch (error) {
      folder.errors = [error.message];
    }
  }

  function setFolder(handle) {
    folder = {handle, records: new Map(), errors: []};
  }

  function folderState() {
    return {path: folder?.handle.name || '', count: folder?.records.size || 0,
      errors: folder?.errors || [], scanInterval: 5};
  }

  async function loadDefaults() {
    const manifest = await fetch('./default-routes/manifest.json', {cache: 'no-cache'});
    if (!manifest.ok) throw new Error(`経路一覧 (HTTP ${manifest.status})`);
    const paths = await manifest.json();
    const errors = [];
    for (const path of paths) {
      try {
        const parts = path.split('/');
        if (parts.some(part => !part || part === '.' || part === '..') || !/\.(kml|kmz)$/i.test(path)) {
          throw new Error('経路ファイル名が不正です。');
        }
        const url = './default-routes/' + parts.map(encodeURIComponent).join('/');
        const response = await fetch(url, {cache: 'no-cache'});
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        if (Number(response.headers.get('content-length')) > maxBytes) {
          throw new Error('1ファイルのサイズは100 MiB以下にしてください。');
        }
        const file = new File([await response.blob()], parts.at(-1));
        defaults.set(path, await read(file, 'default', path));
      } catch (error) {
        errors.push(`${path}: ${error.message}`);
      }
    }
    return errors;
  }

  async function list() {
    const saved = await transaction('readonly', (_, summaries) => summaries.getAll());
    const published = Array.from(defaults.values(), route => route.summary);
    const linked = folder ? Array.from(folder.records.values(), route => route.summary) : [];
    return [...published, ...saved, ...linked];
  }

  async function get(id) {
    if (id.startsWith('default:')) return defaults.get(id.slice('default:'.length));
    if (id.startsWith('folder:')) return folder?.records.get(id.slice('folder:'.length));
    return transaction('readonly', store => store.get(id));
  }

  return {importFile, setFolder, scan, folderState, loadDefaults, list, get,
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

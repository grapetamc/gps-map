/* Route Atlas — vanilla JS, CesiumJS 1.121, all KML handling stays local. */
'use strict';
const $ = id => document.getElementById(id);
const fmt = n => Number(n).toLocaleString('ja-JP', {maximumFractionDigits: 0});
const routes = new Map();
let viewer, selected = null, importing = false, renderVersion = 0, booting = true;
let showPoints = false, useAltitude = false, lineWidth = 1, toastTimer;
let replay = {points: [], routeId: null, running: false, fraction: 0, last: 0};
let replayEntity, frameId = null, imageryVersion = 0;
let syncing = false, choosingFolder = false;
let downloadUrls = [];
const routeProfile = createRouteProfile({
  canvas: $('profileCanvas'), caption: $('profileFilename'), cursor: $('profileCursor'),
  reading: $('profileReading'), empty: $('profileEmpty'), method: $('profileMethod'),
});
let basemapChoice, ionToken = '', reliefEnabled = true, mode3d = true;
let reliefVersion = 0, terrainActive = false, buildings, ellipsoidTerrain;
const ionTokenKey = 'gps-map-cesium-ion-token';
const yieldFrame = () => new Promise(resolve => requestAnimationFrame(resolve));

function toast(message, duration = 5000) {
  $('toast').textContent = message; $('toast').hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => $('toast').hidden = true, duration);
}
function dateLabel(seconds, full = false) {
  if (seconds == null) return '時刻情報なし';
  const iso = new Date(seconds * 1000).toISOString();
  return full ? iso.slice(0, 19).replace('T', ' ') + ' UTC' : iso.slice(11, 19);
}
function prefs() {
  try { return JSON.parse(localStorage.getItem('gps-map-route-atlas-prefs') || '{}'); }
  catch { return {}; }
}
function savePrefs() {
  if (booting) return;
  const files = {...prefs().files};
  for (const [id, r] of routes) files[id] = {visible: r.visible, override: r.override};
  try { localStorage.setItem('gps-map-route-atlas-prefs', JSON.stringify({files, showPoints, useAltitude, lineWidth, basemapChoice, reliefEnabled})); }
  catch { /* The database remains persistent even if browser storage is disabled. */ }
}
function position(c, groundHeight = 0) {
  return Cesium.Cartesian3.fromDegrees(c[0], c[1], (useAltitude ? c[2] : groundHeight) + 5);
}
function lineColor(r, style) {
  return Cesium.Color.fromCssColorString(r.override || style.color).withAlpha(style.opacity);
}
function dropGraphics(r) {
  if (r.graphics) viewer.scene.primitives.remove(r.graphics);
  r.graphics = null; r.pointGraphics = null;
}
async function drawRoute(r) {
  const version = (r.version || 0) + 1; r.version = version;
  const graphics = new Cesium.PrimitiveCollection();
  const instances = [];
  const drape = terrainActive && !useAltitude && Cesium.GroundPolylinePrimitive.isSupported(viewer.scene);
  // Primitive batching avoids a heavyweight Cesium Entity for every KML item.
  for (let i = 0; i < r.data.lines.length; i++) {
    const line = r.data.lines[i];
    const coords = line.coordinates.filter((c, j, a) => !j || c[0] !== a[j - 1][0] ||
      c[1] !== a[j - 1][1] || (useAltitude && c[2] !== a[j - 1][2]));
    if (coords.length < 2) continue;
    const options = {positions: coords.map(c => position(c)),
      width: Math.max(1, line.style.width * lineWidth), arcType: Cesium.ArcType.GEODESIC};
    const geometry = drape ? new Cesium.GroundPolylineGeometry(options) : new Cesium.PolylineGeometry({
      ...options, vertexFormat: Cesium.PolylineColorAppearance.VERTEX_FORMAT});
    instances.push(new Cesium.GeometryInstance({
      geometry,
      attributes: {color: Cesium.ColorGeometryInstanceAttribute.fromColor(lineColor(r, line.style))},
      id: {routeId: r.summary.id, kind: 'line', index: i}
    }));
    if (i && i % 1500 === 0) {
      await yieldFrame();
      if (r.version !== version || !routes.has(r.summary.id)) { graphics.destroy(); return; }
    }
  }
  if (instances.length) {
    const options = {geometryInstances: instances, appearance: new Cesium.PolylineColorAppearance({translucent: true})};
    graphics.add(drape
      ? new Cesium.GroundPolylinePrimitive({...options, classificationType: Cesium.ClassificationType.TERRAIN})
      : new Cesium.Primitive(options));
  }
  // Keep the old route visible until its replacement has been prepared.
  if (r.version !== version || !routes.has(r.summary.id)) { graphics.destroy(); return; }
  dropGraphics(r); r.graphics = viewer.scene.primitives.add(graphics); r.graphics.show = r.visible;
  if (showPoints) await drawPoints(r);
  viewer.scene.requestRender();
}
async function drawPoints(r) {
  if (r.pointGraphics || !r.graphics || !showPoints) return;
  const owner = r.graphics;
  let heights;
  if (terrainActive && !useAltitude && r.data.points.length) {
    const provider = viewer.terrainProvider;
    if (r.pointHeights?.provider !== provider) {
      const positions = r.data.points.map(({coordinates: c}) => Cesium.Cartographic.fromDegrees(c[0], c[1]));
      try {
        await Cesium.sampleTerrainMostDetailed(provider, positions);
        if (r.graphics !== owner || viewer.terrainProvider !== provider) return;
        r.pointHeights = {provider, values: positions.map(p => p.height)};
      } catch {
        if (r.graphics !== owner || !showPoints) return;
        heights = positions.map(p => viewer.scene.globe.getHeight(p));
      }
    }
    heights ||= r.pointHeights?.values;
  }
  if (r.graphics !== owner || !showPoints || r.pointGraphics) return;
  const points = new Cesium.PointPrimitiveCollection();
  for (let i = 0; i < r.data.points.length; i++) {
    const p = r.data.points[i];
    points.add({position: position(p.coordinates, heights?.[i]), pixelSize: 4,
      color: Cesium.Color.fromCssColorString(r.override || r.summary.color),
      outlineColor: Cesium.Color.WHITE.withAlpha(.75), outlineWidth: 1,
      scaleByDistance: new Cesium.NearFarScalar(1e4, 1.5, 2e7, .5),
      id: {routeId: r.summary.id, kind: 'point', index: i}});
    if (i && i % 2000 === 0) {
      await yieldFrame();
      if (r.graphics !== owner || !showPoints) { points.destroy(); return; }
    }
  }
  if (r.graphics !== owner || !showPoints) { points.destroy(); return; }
  r.pointGraphics = owner.add(points);
  viewer.scene.requestRender();
}
async function redraw() {
  const current = ++renderVersion;
  for (const r of routes.values()) {
    if (current !== renderVersion) return;
    await drawRoute(r);
  }
  if (replay.points.length) updateReplay(replay.fraction);
  viewer.scene.requestRender();
}
function updateTotals() {
  const all = [...routes.values()];
  $('fileCount').textContent = fmt(all.length);
  $('itemCount').textContent = fmt(all.reduce((n, r) => n + r.summary.placemarks, 0));
  $('distanceCount').textContent = fmt(all.reduce((n, r) => n + r.summary.distance_km, 0));
  $('empty').hidden = all.length > 0;
}
function renderList() {
  const query = $('search').value.trim().toLowerCase();
  $('routeList').replaceChildren();
  for (const [id, r] of routes) {
    const s = r.summary;
    if (query && !`${s.name} ${s.filename} ${s.source_path || ''}`.toLowerCase().includes(query)) continue;
    const card = document.createElement('div');
    card.className = 'route-card' + (id === selected ? ' selected' : '') + (!r.visible ? ' route-hidden' : '');
    const checkbox = document.createElement('input'); checkbox.type = 'checkbox'; checkbox.checked = r.visible;
    checkbox.setAttribute('aria-label', `${s.name}を表示`);
    checkbox.onchange = () => {
      r.visible = checkbox.checked; if (r.graphics) r.graphics.show = r.visible;
      if (!r.visible && replay.routeId === id) closeReplay();
      viewer.scene.requestRender(); savePrefs(); renderList();
    };
    const body = document.createElement('div'); body.className = 'route-body';
    const open = document.createElement('button'); open.className = 'route-open'; open.title = s.source_path || s.filename;
    const name = document.createElement('span'); name.className = 'route-name'; name.textContent = s.source === 'folder' ? (s.source_path || s.filename) : s.name;
    const filename = document.createElement('span'); filename.className = 'route-filename'; filename.textContent = s.source === 'folder' ? s.name : s.filename;
    open.append(name, filename); open.onclick = () => selectRoute(id, true);
    const meta = document.createElement('div'); meta.className = 'route-meta';
    const swatch = document.createElement('span'); swatch.className = 'route-swatch'; swatch.style.background = r.override || s.color;
    const info = document.createElement('span'); info.textContent = `${fmt(s.distance_km)} km · ${fmt(s.placemarks)}件`;
    meta.append(swatch, info); body.append(open, meta);
    const remove = document.createElement('button'); remove.className = 'route-remove'; remove.textContent = '×';
    remove.title = '保存データを削除'; remove.setAttribute('aria-label', `${s.name}を削除`);
    remove.onclick = () => deleteRoute(id);
    card.append(checkbox, body);
    if (s.source === 'import') card.append(remove);
    $('routeList').append(card);
  }
  if (routes.size && !$('routeList').childElementCount) {
    const noMatch = document.createElement('p'); noMatch.className = 'settings-note'; noMatch.textContent = '一致する経路がありません。';
    $('routeList').append(noMatch);
  }
  updateTotals();
}
function sphereFor(list) {
  const positions = [];
  for (const r of list) {
    const sequences = r.data.lines.length ? r.data.lines : r.data.points.map(p => ({coordinates: [p.coordinates], altitudeMode: p.altitudeMode}));
    for (const item of sequences) {
      // Include all line vertices, including extrema between their endpoints.
      for (const c of item.coordinates) positions.push(position(c));
    }
  }
  if (!positions.length) return null;
  const sphere = Cesium.BoundingSphere.fromPoints(positions);
  sphere.radius = Math.max(sphere.radius, 2000);
  return sphere;
}
function fit(list) {
  const sphere = sphereFor(list);
  if (!sphere) return toast('表示中の経路がありません。');
  viewer.camera.flyToBoundingSphere(sphere, {duration: 1.2,
    offset: new Cesium.HeadingPitchRange(0, -Math.PI / 2, sphere.radius * 2.8)});
}
function selectRoute(id, fly = false) {
  const r = routes.get(id); if (!r) return;
  selected = id; const s = r.summary;
  $('selection').hidden = false;
  $('selectedName').textContent = s.name; $('selectedFilename').textContent = s.source_path || s.filename;
  $('selectedDistance').textContent = fmt(s.distance_km) + ' km';
  $('selectedFeatures').textContent = fmt(s.line_count) + ' / ' + fmt(s.point_count);
  $('selectedDates').textContent = s.start == null ? '位置点の時刻情報なし' : dateLabel(s.start, true) + ' 〜\n' + dateLabel(s.end, true);
  $('selectedDates').style.whiteSpace = 'pre-line';
  for (const url of downloadUrls) URL.revokeObjectURL(url);
  downloadUrls = [URL.createObjectURL(r.data.file), URL.createObjectURL(routeGeojson(r.data))];
  $('downloadKml').href = downloadUrls[0];
  $('downloadKml').download = s.filename;
  $('downloadGeojson').href = downloadUrls[1];
  $('downloadGeojson').download = s.filename.replace(/\.(kml|kmz)$/i, '') + '.geojson';
  $('uniformColor').checked = !!r.override; $('routeColor').value = r.override || s.color;
  $('warnings').textContent = s.warnings.join('\n'); $('warnings').hidden = !s.warnings.length;
  setupReplay(r); renderList();
  if (fly) fit([r]);
  document.body.classList.remove('sidebar-open');
}
async function deleteRoute(id) {
  const r = routes.get(id); if (!r) return;
  if (!confirm(`「${r.summary.name}」をこのアプリの保存データから削除しますか？\n元のKMLファイルは削除されません。`)) return;
  try {
    await library.remove(id);
    r.version = (r.version || 0) + 1; dropGraphics(r); routes.delete(id);
    if (selected === id) { selected = null; $('selection').hidden = true; $('inspect').hidden = true; }
    if (replay.routeId === id) closeReplay();
    renderList(); savePrefs(); viewer.scene.requestRender(); toast('保存データを削除しました。');
  } catch (error) { toast(error.message); }
}
async function loadRoute(summary) {
  const existing = routes.get(summary.id);
  if (existing && existing.summary.revision === summary.revision) return existing;
  const data = await library.get(summary.id);
  if (!data) throw new Error('経路データが見つかりません。');
  summary = data.summary;
  const p = prefs().files?.[summary.id];
  const r = existing || {visible: p?.visible ?? true, override: p?.override || null};
  r.summary = summary; r.data = data; r.pointHeights = null;
  routes.set(summary.id, r); renderList();
  await drawRoute(r); return r;
}
function renderFolder(folder) {
  $('folderPanel').hidden = false;
  $('chooseFolder').hidden = typeof window.showDirectoryPicker !== 'function';
  $('refreshFolder').hidden = !folder.path;
  $('folderStatus').textContent = folder.path
    ? `${folder.path} · ${folder.count}ファイル · ${folder.scanInterval}秒ごとに確認`
    : 'フォルダー未選択';
  $('folderErrors').hidden = !folder.errors.length;
  $('folderErrors').textContent = folder.errors.length ? '読み込めないファイルがあります。更新前のデータが残る場合があります。\n' + folder.errors.join('\n') : '';
}
async function syncLibrary(manual = false) {
  if (syncing || importing || booting || choosingFolder) return;
  syncing = true; $('refreshFolder').disabled = true;
  try {
    await library.scan();
    const summaries = await library.list();
    renderFolder(library.folderState());
    const present = new Set(summaries.map(s => s.id));
    let changed = 0;
    for (const [id, r] of routes) {
      if (present.has(id)) continue;
      r.version = (r.version || 0) + 1; dropGraphics(r); routes.delete(id); changed++;
      if (selected === id) { selected = null; $('selection').hidden = true; }
      if (replay.routeId === id) closeReplay();
      $('inspect').hidden = true;
    }
    for (const summary of summaries) {
      const old = routes.get(summary.id);
      if (old && old.summary.revision === summary.revision) continue;
      try {
        await loadRoute(summary); changed++;
        if (selected === summary.id) { selectRoute(summary.id); $('inspect').hidden = true; }
      } catch (error) { toast(`${summary.filename}: ${error.message}`); }
    }
    renderList(); savePrefs(); viewer.scene.requestRender();
    if (manual) toast(changed ? 'フォルダーの変更を反映しました。' : '同期しました。ファイルの変更はありません。');
  } catch (error) {
    $('folderStatus').textContent = '経路の保存データを読み込めません。';
    if (manual) toast(error.message);
  } finally { syncing = false; $('refreshFolder').disabled = false; }
}
async function importFiles(files) {
  if (booting || importing || syncing || choosingFolder) return toast('現在の読み込み・同期が終わるまでお待ちください。');
  const accepted = [...files].filter(f => /\.(kml|kmz)$/i.test(f.name));
  if (!accepted.length) return toast('KMLまたはKMZファイルを選択してください。');
  importing = true; $('importLabel').classList.add('busy'); $('fileInput').disabled = true;
  $('progress').hidden = false;
  const loaded = [], errors = []; let duplicates = 0;
  try {
    for (let i = 0; i < accepted.length; i++) {
      const file = accepted[i]; $('progress').textContent = `${i + 1} / ${accepted.length} を読み込み中 — ${file.name}`;
      try {
        const summary = await library.importFile(file);
        if (summary.duplicate) duplicates++;
        loaded.push(await loadRoute(summary));
        if (summary.warnings.length) errors.push(`${file.name}: ${summary.warnings.join(' ')}`);
      } catch (error) { errors.push(`${file.name}: ${error.message}`); }
      await yieldFrame();
    }
    if (loaded.length) {
      const last = loaded[loaded.length - 1];
      if (!last.visible) { last.visible = true; if (last.graphics) last.graphics.show = true; }
      selectRoute(last.summary.id); fit(loaded.filter(r => r.visible)); savePrefs();
    }
    toast(`${loaded.length - duplicates}ファイルを追加${duplicates ? `、${duplicates}ファイルは登録済み` : ''}。${errors.length ? '\n' + errors.join('\n') : ''}`, errors.length ? 14000 : 5000);
  } finally {
    importing = false; $('fileInput').value = ''; $('fileInput').disabled = false;

    $('importLabel').classList.remove('busy'); $('progress').hidden = true;
  }
}

function pauseReplay() {
  replay.running = false; $('play').textContent = '▶';
  if (frameId != null) cancelAnimationFrame(frameId);
  frameId = null;
}
function closeReplay() {
  pauseReplay(); replay.points = []; replay.routeId = null; $('timeline').hidden = true;
  if (replayEntity) replayEntity.show = false;
  viewer?.scene.requestRender();
}
function setupReplay(r) {
  closeReplay();
  const timed = timedRoutePoints(r.data.points);
  if (timed.length < 2 || !r.visible) return;
  replay = {points: timed, routeId: r.summary.id, running: false, fraction: 0, last: 0};
  $('timeline').hidden = false; $('replayRoute').textContent = r.summary.name;
  $('startTime').textContent = dateLabel(timed[0].time, true);
  $('endTime').textContent = dateLabel(timed[timed.length - 1].time, true);
  updateReplay(0);
}
function updateReplay(fraction) {
  if (!replay.points.length) return;
  replay.fraction = Math.max(0, Math.min(1, fraction));
  const ps = replay.points, t = ps[0].time + replay.fraction * (ps[ps.length - 1].time - ps[0].time);
  let lo = 0, hi = ps.length - 1;
  while (lo + 1 < hi) { const mid = (lo + hi) >> 1; if (ps[mid].time <= t) lo = mid; else hi = mid; }
  const a = ps[lo], b = ps[hi], ratio = Math.max(0, Math.min(1, (t - a.time) / (b.time - a.time)));
  // Interpolate along the ellipsoid instead of taking a chord through the globe.
  let lon, lat;
  const ca = Cesium.Cartographic.fromDegrees(a.coordinates[0], a.coordinates[1]);
  const cb = Cesium.Cartographic.fromDegrees(b.coordinates[0], b.coordinates[1]);
  const delta = Cesium.Cartesian3.distance(Cesium.Cartesian3.fromRadians(ca.longitude, ca.latitude), Cesium.Cartesian3.fromRadians(cb.longitude, cb.latitude));
  if (delta > .01) {
    const geo = new Cesium.EllipsoidGeodesic(ca, cb).interpolateUsingFraction(ratio);
    lon = Cesium.Math.toDegrees(geo.longitude); lat = Cesium.Math.toDegrees(geo.latitude);
  } else { lon = a.coordinates[0]; lat = a.coordinates[1]; }
  const altitude = a.coordinates[2] + (b.coordinates[2] - a.coordinates[2]) * ratio;
  const pos = position([lon, lat, altitude]);
  const heightReference = terrainActive && !useAltitude
    ? Cesium.HeightReference.RELATIVE_TO_TERRAIN : Cesium.HeightReference.NONE;
  if (!replayEntity) replayEntity = viewer.entities.add({position: pos, point: {pixelSize: 11, color: Cesium.Color.fromCssColorString('#b4f0cf'), outlineColor: Cesium.Color.WHITE, outlineWidth: 2,
    disableDepthTestDistance: Number.POSITIVE_INFINITY}});
  replayEntity.position = pos; replayEntity.point.heightReference = heightReference; replayEntity.show = true;
  $('currentTime').textContent = dateLabel(t, true);
  $('replayMetric').textContent = `${fmt(altitude)} m · ${(replay.fraction * 100).toFixed(0)}%`;
  $('scrub').value = String(Math.round(replay.fraction * 1000));
  viewer.scene.requestRender();
}
function animateReplay(now) {
  if (!replay.running) return;
  const delta = replay.last ? Math.min(now - replay.last, 250) : 0; replay.last = now;
  updateReplay(replay.fraction + delta / 60000);
  if (replay.fraction >= 1) pauseReplay(); else frameId = requestAnimationFrame(animateReplay);
}
function inspect(picked) {
  const id = picked?.id; if (!id?.routeId) return;
  const r = routes.get(id.routeId); if (!r) return;
  const item = id.kind === 'line' ? r.data.lines[id.index] : r.data.points[id.index];
  if (!item) return;
  $('inspect').hidden = false; $('inspectName').textContent = item.properties.name;
  $('inspectSource').textContent = r.summary.name + (item.properties.folder ? ' · ' + item.properties.folder : '');
  const p = item.properties;
  let info = p.description || '';
  if (p.when) info += '\n' + p.when;
  if (id.kind === 'point') info += `\n緯度 ${item.coordinates[1].toFixed(6)} / 経度 ${item.coordinates[0].toFixed(6)}\n高度 ${fmt(item.coordinates[2])} m (KML)`;
  if (p.attributes) info += '\n' + Object.entries(p.attributes).map(([k, v]) => `${k}: ${v}`).join('\n');
  $('inspectText').textContent = info.trim() || '追加情報はありません。';
  routeProfile.show(r, item.time);
  $('inspect').scrollTop = 0;
}
function applyTerrain(provider) {
  const active = !!provider;
  viewer.terrainProvider = provider || ellipsoidTerrain;
  viewer.scene.globe.depthTestAgainstTerrain = active;
  if (terrainActive !== active) {
    terrainActive = active;
    redraw();
  }
  viewer.scene.requestRender();
}

async function updateRelief() {
  const version = ++reliefVersion;
  const status = $('reliefStatus');
  $('showRelief').disabled = !ionToken;
  $('showRelief').checked = Boolean(ionToken) && reliefEnabled;
  $('removeIonToken').hidden = !ionToken;
  if (buildings) {
    viewer.scene.primitives.remove(buildings);
    buildings = null;
  }
  applyTerrain();
  Cesium.Ion.defaultAccessToken = ionToken;

  if (!ionToken) {
    status.textContent = '地形と建物の表示には Cesium ion のトークンが必要です。';
    return;
  }
  if (!reliefEnabled || !mode3d || $('basemap').value !== 'satellite') {
    status.textContent = '地形と建物は、衛星画像の3Dモードで表示できます。';
    return;
  }
  status.textContent = '地形と建物を読み込んでいます…';
  const [terrain, models] = await Promise.allSettled([
    Cesium.createWorldTerrainAsync(),
    Cesium.createOsmBuildingsAsync(),
  ]);
  if (version !== reliefVersion) {
    if (models.status === 'fulfilled') models.value.destroy();
    return;
  }
  if (terrain.status === 'fulfilled') applyTerrain(terrain.value);
  if (models.status === 'fulfilled') buildings = viewer.scene.primitives.add(models.value);
  viewer.scene.requestRender();

  if (terrain.status === 'fulfilled' && models.status === 'fulfilled') {
    status.textContent = '地形と3D建物を表示しています。';
  } else {
    const failed = [terrain.status === 'rejected' && '地形', models.status === 'rejected' && '3D建物']
      .filter(Boolean).join('・');
    status.textContent = `${failed}を読み込めません。トークンの権限と通信状況を確認してください。`;
  }
}

function bindReliefSettings() {
  try { ionToken = localStorage.getItem(ionTokenKey) || ''; }
  catch { /* A token can still be used for the current page. */ }
  reliefEnabled = prefs().reliefEnabled !== false;
  $('showRelief').onchange = event => {
    reliefEnabled = event.target.checked;
    savePrefs();
    updateRelief();
  };
  $('ionSettings').onsubmit = event => {
    event.preventDefault();
    const input = $('ionToken');
    const token = input.value.trim();
    if (!token) return;
    ionToken = token;
    input.value = '';
    reliefEnabled = $('showRelief').checked = true;
    try { localStorage.setItem(ionTokenKey, ionToken); }
    catch { toast('トークンを保存できませんでした。このページを開いている間は使用できます。'); }
    savePrefs();
    updateRelief();
  };
  $('removeIonToken').onclick = () => {
    ionToken = '';
    $('ionToken').value = '';
    try { localStorage.removeItem(ionTokenKey); }
    catch { toast('保存したトークンを削除できませんでした。'); }
    updateRelief();
  };
}

async function setBasemap(type) {
  const version = ++imageryVersion;
  let provider;
  try {
    if (type === 'offline') {
      provider = new Cesium.UrlTemplateImageryProvider({
        url: 'vendor/cesium/Assets/Textures/NaturalEarthII/{z}/{x}/{reverseY}.jpg',
        tilingScheme: new Cesium.GeographicTilingScheme(), maximumLevel: 2});
    } else if (type === 'streets') {
      provider = new Cesium.UrlTemplateImageryProvider({url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
        maximumLevel: 19, credit: '© OpenStreetMap contributors'});
    } else {
      provider = new Cesium.UrlTemplateImageryProvider({url: 'https://services.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
        maximumLevel: 19,
        credit: 'Tiles © Esri — Source: Esri, Maxar, Earthstar Geographics, and the GIS User Community'});
    }
    if (version !== imageryVersion) return;
    viewer.imageryLayers.removeAll(); viewer.imageryLayers.addImageryProvider(provider);
    let reported = false;
    provider.errorEvent.addEventListener(() => {
      if (!reported) { reported = true; toast('背景地図を取得できません。「オフライン地球」へ切り替えると経路は引き続き表示できます。', 10000); }
    });
    $('mapLabel').textContent = $('basemap').selectedOptions[0].textContent;
    viewer.scene.requestRender(); savePrefs();
  } catch (error) { toast('背景地図の初期化に失敗: ' + error.message); }
}
function bindEvents() {
  $('fileInput').onchange = e => importFiles(e.target.files);
  $('search').oninput = renderList;
  $('refreshFolder').onclick = () => syncLibrary(true);
  $('chooseFolder').onclick = async () => {
    if (booting || importing || syncing || choosingFolder) return;
    choosingFolder = true;
    try {
      const handle = await window.showDirectoryPicker({mode: 'read', id: 'route-folder'});
      library.setFolder(handle);
    } catch (error) {
      if (error.name !== 'AbortError') toast(error.message);
      return;
    } finally {
      choosingFolder = false;
    }
    await syncLibrary(true);
    const visible = [...routes.values()].filter(r => r.visible);
    if (visible.length) fit(visible);
  };
  const setAllVisible = visible => {
    for (const r of routes.values()) { r.visible = visible; if (r.graphics) r.graphics.show = visible; }
    if (!visible) closeReplay();
    savePrefs(); renderList(); viewer.scene.requestRender();
  };
  $('showAll').onclick = () => setAllVisible(true);
  $('hideAll').onclick = () => setAllVisible(false);
  $('fitAll').onclick = () => fit([...routes.values()].filter(r => r.visible));
  $('fitSelected').onclick = () => { if (routes.has(selected)) fit([routes.get(selected)]); };
  $('closeSelection').onclick = () => { selected = null; $('selection').hidden = true; closeReplay(); renderList(); };
  $('closeInspect').onclick = () => $('inspect').hidden = true;
  $('closeReplay').onclick = closeReplay;
  $('showPoints').onchange = async e => {
    showPoints = e.target.checked; savePrefs();
    for (const r of routes.values()) {
      if (showPoints) await drawPoints(r);
      if (r.pointGraphics) r.pointGraphics.show = showPoints;
    }
    viewer.scene.requestRender();
  };
  $('useAltitude').onchange = e => { useAltitude = e.target.checked; savePrefs(); redraw(); };
  $('lineWidth').oninput = e => { lineWidth = Number(e.target.value); $('widthValue').textContent = lineWidth.toFixed(2).replace(/0$/, '') + '×'; };
  $('lineWidth').onchange = () => { savePrefs(); redraw(); };
  const changeColor = async () => {
    const r = routes.get(selected); if (!r) return;
    r.override = $('uniformColor').checked ? $('routeColor').value : null;
    savePrefs(); renderList(); await drawRoute(r);
  };
  $('uniformColor').onchange = changeColor;
  $('routeColor').onchange = () => { $('uniformColor').checked = true; changeColor(); };
  $('basemap').onchange = e => {
    basemapChoice = e.target.value;
    savePrefs();
    setBasemap(basemapChoice);
    updateRelief();
  };
  function setMode(is3d) {
    if (mode3d === is3d) return;
    mode3d = is3d;
    if (is3d) viewer.scene.morphTo3D(1); else viewer.scene.morphTo2D(1);
    $('mode3d').classList.toggle('active', is3d); $('mode2d').classList.toggle('active', !is3d);
    $('mode3d').setAttribute('aria-pressed', String(is3d)); $('mode2d').setAttribute('aria-pressed', String(!is3d));
    updateRelief();
  }
  $('mode3d').onclick = () => setMode(true); $('mode2d').onclick = () => setMode(false);
  $('zoomIn').onclick = () => { viewer.camera.zoomIn(Math.max(viewer.camera.positionCartographic.height / 3, 100)); viewer.scene.requestRender(); };
  $('zoomOut').onclick = () => { viewer.camera.zoomOut(Math.max(viewer.camera.positionCartographic.height / 2, 100)); viewer.scene.requestRender(); };
  $('north').onclick = () => {
    if (viewer.scene.mode !== Cesium.SceneMode.SCENE3D) return;
    const ray = viewer.camera.getPickRay(new Cesium.Cartesian2(viewer.canvas.clientWidth / 2, viewer.canvas.clientHeight / 2));
    const point = viewer.scene.globe.pick(ray, viewer.scene);
    if (point) viewer.camera.flyToBoundingSphere(new Cesium.BoundingSphere(point, 0), {duration: .7,
      offset: new Cesium.HeadingPitchRange(0, -Math.PI / 2, Math.max(viewer.camera.positionCartographic.height, 100))});
  };
  $('fullscreen').onclick = async () => {
    try { if (document.fullscreenElement) await document.exitFullscreen(); else await document.documentElement.requestFullscreen(); }
    catch { toast('このブラウザーでは全画面表示を使用できません。'); }
  };
  $('sidebarToggle').onclick = () => document.body.classList.toggle('sidebar-open');
  $('play').onclick = () => {
    if (replay.running) return pauseReplay();
    if (!replay.points.length) return;
    if (replay.fraction >= 1) updateReplay(0);
    replay.running = true; replay.last = 0; $('play').textContent = 'Ⅱ'; frameId = requestAnimationFrame(animateReplay);
  };
  $('scrub').oninput = e => { pauseReplay(); updateReplay(Number(e.target.value) / 1000); };
  let dragCounter = 0;
  window.addEventListener('dragenter', e => { if (e.dataTransfer?.types.includes('Files')) { e.preventDefault(); dragCounter++; $('dropzone').hidden = false; } });
  window.addEventListener('dragover', e => { e.preventDefault(); });
  window.addEventListener('dragleave', e => { if (e.dataTransfer?.types.includes('Files')) { dragCounter = Math.max(0, dragCounter - 1); if (!dragCounter) $('dropzone').hidden = true; } });
  window.addEventListener('drop', e => { e.preventDefault(); dragCounter = 0; $('dropzone').hidden = true; if (e.dataTransfer?.files.length) importFiles(e.dataTransfer.files); });
  window.addEventListener('blur', () => { dragCounter = 0; $('dropzone').hidden = true; });
  document.addEventListener('visibilitychange', () => { if (document.hidden) pauseReplay(); });
}
async function main() {
  try {
    if (!window.Cesium) throw new Error('同梱のCesiumライブラリが見つかりません。ZIPをすべて展開してから起動してください。');
    Cesium.Ion.defaultAccessToken = '';
    ellipsoidTerrain = new Cesium.EllipsoidTerrainProvider();
    viewer = new Cesium.Viewer('globe', {baseLayer: false, baseLayerPicker: false, geocoder: false,
      animation: false, timeline: false, homeButton: false, navigationHelpButton: false,
      sceneModePicker: false, fullscreenButton: false, infoBox: false, selectionIndicator: false,
      requestRenderMode: true, maximumRenderTimeChange: Infinity, terrainProvider: ellipsoidTerrain});
    viewer.scene.globe.baseColor = Cesium.Color.fromCssColorString('#173047');
    viewer.scene.globe.enableLighting = false;
    viewer.scene.backgroundColor = Cesium.Color.fromCssColorString('#050c16');
    viewer.scene.screenSpaceCameraController.minimumZoomDistance = 100;
    viewer.scene.screenSpaceCameraController.maximumZoomDistance = 45000000;
    viewer.resolutionScale = Math.min(window.devicePixelRatio || 1, 1.5);
    viewer.camera.setView({destination: Cesium.Cartesian3.fromDegrees(119, 21, 6000000)});
    viewer.screenSpaceEventHandler.setInputAction(e => inspect(viewer.scene.pick(e.position)), Cesium.ScreenSpaceEventType.LEFT_CLICK);
    // Prevent a picked primitive ID from being interpreted as an Entity on double click.
    viewer.screenSpaceEventHandler.removeInputAction(Cesium.ScreenSpaceEventType.LEFT_DOUBLE_CLICK);
    const p = prefs(); useAltitude = !!p.useAltitude;
    showPoints = !!p.showPoints;
    lineWidth = Number.isFinite(p.lineWidth) ? Math.max(.5, Math.min(3, p.lineWidth)) : 1;
    $('showPoints').checked = showPoints; $('useAltitude').checked = useAltitude;
    $('lineWidth').value = String(lineWidth); $('widthValue').textContent = lineWidth.toFixed(1) + '×';
    if (['satellite', 'streets', 'offline'].includes(p.basemapChoice)) {
      $('basemap').value = basemapChoice = p.basemapChoice;
    }
    bindEvents();
    bindReliefSettings();
    renderFolder(library.folderState()); await setBasemap($('basemap').value);
    updateRelief();
    $('progress').hidden = false;
    $('progress').textContent = '公開経路を読み込んでいます…';
    let defaultErrors = [];
    try { defaultErrors = await library.loadDefaults(); }
    catch (error) { defaultErrors.push(error.message); }
    const summaries = await library.list();
    $('progress').hidden = !summaries.length;
    for (let i = 0; i < summaries.length; i++) {
      $('progress').textContent = `保存した経路を表示中 ${i + 1} / ${summaries.length}`;
      try { await loadRoute(summaries[i]); }
      catch (error) { toast(`${summaries[i].filename}: ${error.message}`); }
    }
    $('progress').hidden = true; booting = false; renderList();
    if (defaultErrors.length) toast('公開経路の読み込みに失敗しました。\n' + defaultErrors.join('\n'), 12000);
    setInterval(() => { if (!document.hidden) syncLibrary(); }, 5000);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) syncLibrary(); });
    if (routes.size) {
      const visible = [...routes.values()].filter(r => r.visible);
      if (visible.length) fit(visible);
      if (routes.size === 1) selectRoute(routes.keys().next().value);
    }
  } catch (error) {
    $('fatal').hidden = false; $('fatalText').textContent = error.message;
    console.error(error);
  }
}
main();

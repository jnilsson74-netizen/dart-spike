'use strict';
// Dart Spike: mäter om iPhone-Safari räcker för autoscoring och samlar testbilder.

const $ = s => document.querySelector(s);
const video = $('#video');
const overlay = $('#overlay');
const octx = overlay.getContext('2d');
const work = document.createElement('canvas');
const wctx = work.getContext('2d', { willReadFrequently: true });
const diffCv = $('#diffview');
const dctx = diffCv.getContext('2d');

const ORDER = [20, 1, 18, 4, 13, 6, 10, 15, 2, 17, 3, 19, 7, 16, 8, 11, 14, 9, 12, 5];
const CALIB_SRC = [[0, -170], [170, 0], [0, 170], [-170, 0]]; // mm, y nedåt: 20, 6, 3, 11
const CALIB_NAMES = ['20', '6', '3', '11'];

const S = {
  stream: null, track: null, caps: null, constraintLog: [],
  calib: { pts: [], H: null, Hinv: null }, mode: 'idle', taps: [],
  prev: null, ref: null, stableSince: 0, changeSince: 0, lastRefUpdate: 0,
  state: '–', eventCount: 0, events: [], auto: false, shotCount: 0, shotSeq: 0,
  noise: null, noiseResults: [], roi: null, aw: 240, zipFile: null, ticks: [],
  set: { pix: 25, motion: 0.004, event: 0.0015, big: 0.05, settle: 600 },
};

const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
$('#modePill').textContent = standalone ? 'Hemskärm' : 'Safari';

function log(msg) {
  const el = $('#log');
  el.textContent = new Date().toLocaleTimeString('sv-SE') + '  ' + msg + '\n' + el.textContent;
}

// ---------- Kamera ----------
async function startCamera(deviceId) {
  stopCamera();
  const [w, h] = $('#res').value.split('x').map(Number);
  const c = { audio: false, video: { width: { ideal: w }, height: { ideal: h }, frameRate: { ideal: 30 } } };
  if (deviceId) c.video.deviceId = { exact: deviceId };
  else c.video.facingMode = { ideal: 'environment' };
  try {
    S.stream = await navigator.mediaDevices.getUserMedia(c);
  } catch (e) {
    $('#camInfo').textContent = 'Kameran gick inte att starta: ' + e.name + ' – ' + e.message;
    log('getUserMedia fel: ' + e.name + ' ' + e.message);
    return;
  }
  S.track = S.stream.getVideoTracks()[0];
  video.srcObject = S.stream;
  try { await video.play(); } catch (e) { /* autoplay med muted brukar gå */ }
  S.caps = S.track.getCapabilities ? S.track.getCapabilities() : null;
  S.prev = S.ref = null;
  await listCameras(S.track.getSettings().deviceId);
  renderCaps();
  buildLocks();
  requestWake();
  startLoop();
  log('Kamera startad: ' + (S.track.label || 'okänd'));
}

function stopCamera() {
  if (S.stream) S.stream.getTracks().forEach(t => t.stop());
  S.stream = S.track = null;
}

async function listCameras(activeId) {
  const devs = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'videoinput');
  const sel = $('#cam');
  sel.innerHTML = '';
  devs.forEach((d, i) => {
    const o = document.createElement('option');
    o.value = d.deviceId;
    o.textContent = d.label || ('Kamera ' + (i + 1));
    if (d.deviceId === activeId) o.selected = true;
    sel.appendChild(o);
  });
}

function renderCaps() {
  if (!S.track) return;
  const st = S.track.getSettings();
  $('#camInfo').textContent = `${S.track.label || 'Kamera'} · ${video.videoWidth || st.width}×${video.videoHeight || st.height} · ${st.frameRate ? Math.round(st.frameRate) + ' fps' : ''}`;
  $('#caps').textContent = 'SETTINGS\n' + JSON.stringify(st, null, 1) + '\n\nCAPABILITIES\n' + (S.caps ? JSON.stringify(S.caps, null, 1) : 'getCapabilities() saknas');
}

function buildLocks() {
  const box = $('#locks');
  box.innerHTML = '';
  const caps = S.caps || {};
  for (const k of ['exposureMode', 'focusMode', 'whiteBalanceMode']) {
    const row = document.createElement('div');
    row.className = 'lockrow';
    const lab = document.createElement('span');
    lab.textContent = k;
    row.appendChild(lab);
    const vals = Array.isArray(caps[k]) ? caps[k] : [];
    if (!vals.length) {
      const n = document.createElement('span');
      n.textContent = 'stöds inte';
      n.className = 'bad';
      row.appendChild(n);
    }
    vals.forEach(v => {
      const b = document.createElement('button');
      b.textContent = v;
      b.onclick = () => tryConstraint(k, v);
      row.appendChild(b);
    });
    box.appendChild(row);
  }
  for (const k of ['zoom', 'exposureCompensation', 'focusDistance', 'colorTemperature', 'iso', 'exposureTime']) {
    const r = caps[k];
    if (!r || typeof r.min !== 'number') continue;
    const lab = document.createElement('label');
    lab.className = 'sl';
    const cur = S.track.getSettings()[k];
    lab.innerHTML = `${k}<output>${cur ?? '–'}</output>`;
    const inp = document.createElement('input');
    inp.type = 'range'; inp.min = r.min; inp.max = r.max; inp.step = r.step || (r.max - r.min) / 100;
    inp.value = cur ?? r.min;
    inp.onchange = () => tryConstraint(k, Number(inp.value)).then(() => { lab.querySelector('output').textContent = S.track.getSettings()[k]; });
    lab.appendChild(inp);
    box.appendChild(lab);
  }
}

async function tryConstraint(k, v) {
  let result;
  try {
    await S.track.applyConstraints({ advanced: [{ [k]: v }] });
    const got = S.track.getSettings()[k];
    result = got === v ? 'ok' : 'ignorerad (fick ' + got + ')';
  } catch (e) {
    result = 'fel: ' + e.name;
  }
  S.constraintLog.push({ k, v, result });
  log(`${k} = ${v} → ${result}`);
  renderCaps();
}

let wake = null;
async function requestWake() {
  try { if ('wakeLock' in navigator) wake = await navigator.wakeLock.request('screen'); } catch (e) { /* valfritt */ }
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && S.stream) requestWake(); });

// ---------- Homografi ----------
function solve(A, b) {
  const n = b.length;
  const M = A.map((r, i) => [...r, b[i]]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    [M[c], M[p]] = [M[p], M[c]];
    const d = M[c][c];
    if (Math.abs(d) < 1e-12) throw new Error('singulär');
    for (let k = c; k <= n; k++) M[c][k] /= d;
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = M[r][c];
      if (f) for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k];
    }
  }
  return M.map(r => r[n]);
}
function homography(src, dst) {
  const A = [], b = [];
  for (let i = 0; i < 4; i++) {
    const [x, y] = src[i], [u, v] = dst[i];
    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]); b.push(u);
    A.push([0, 0, 0, x, y, 1, -v * x, -v * y]); b.push(v);
  }
  return [...solve(A, b), 1];
}
function applyH(H, x, y) {
  const w = H[6] * x + H[7] * y + H[8];
  return [(H[0] * x + H[1] * y + H[2]) / w, (H[3] * x + H[4] * y + H[5]) / w];
}
function inv3(m) {
  const [a, b, c, d, e, f, g, h, i] = m;
  const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g;
  const det = a * A + b * B + c * C;
  return [A / det, -(b * i - c * h) / det, (b * f - c * e) / det,
    B / det, (a * i - c * g) / det, -(a * f - c * d) / det,
    C / det, -(a * h - b * g) / det, (a * e - b * d) / det];
}
function boardPt(r, degCW) { const t = degCW * Math.PI / 180; return [r * Math.sin(t), -r * Math.cos(t)]; }
function score(x, y) {
  const r = Math.hypot(x, y);
  if (r <= 6.35) return { label: 'D-BULL', pts: 50 };
  if (r <= 15.9) return { label: 'BULL', pts: 25 };
  if (r > 170) return { label: 'MISS', pts: 0 };
  const a = ((Math.atan2(x, -y) * 180 / Math.PI) + 360 + 9) % 360;
  const n = ORDER[Math.floor(a / 18)];
  if (r >= 99 && r <= 107) return { label: 'T' + n, pts: 3 * n };
  if (r >= 162) return { label: 'D' + n, pts: 2 * n };
  return { label: 'S' + n, pts: n };
}

// ---------- Overlay ----------
function sizeOverlay() {
  if (!video.videoWidth) return;
  overlay.width = video.videoWidth;
  overlay.height = video.videoHeight;
}
function drawOverlay() {
  const W = overlay.width, H = overlay.height;
  octx.clearRect(0, 0, W, H);
  const lw = Math.max(1, W / 500);
  octx.lineWidth = lw;
  if (S.calib.H) {
    const Hm = S.calib.H;
    octx.strokeStyle = 'rgba(232,176,74,.9)';
    for (const r of [6.35, 15.9, 99, 107, 162, 170]) {
      octx.beginPath();
      for (let d = 0; d <= 360; d += 4) {
        const [u, v] = applyH(Hm, ...boardPt(r, d));
        d === 0 ? octx.moveTo(u, v) : octx.lineTo(u, v);
      }
      octx.stroke();
    }
    for (let k = 0; k < 20; k++) {
      const [u1, v1] = applyH(Hm, ...boardPt(15.9, 9 + k * 18));
      const [u2, v2] = applyH(Hm, ...boardPt(170, 9 + k * 18));
      octx.beginPath(); octx.moveTo(u1, v1); octx.lineTo(u2, v2); octx.stroke();
    }
    octx.fillStyle = 'rgba(232,176,74,1)';
    octx.font = `600 ${Math.round(W / 45)}px system-ui`;
    octx.textAlign = 'center'; octx.textBaseline = 'middle';
    for (let k = 0; k < 20; k++) {
      const [u, v] = applyH(Hm, ...boardPt(190, k * 18));
      octx.fillText(String(ORDER[k]), u, v);
    }
  }
  if (S.roi) {
    const s = overlay.width / S.aw;
    octx.setLineDash([lw * 4, lw * 4]);
    octx.strokeStyle = 'rgba(255,255,255,.35)';
    octx.strokeRect(S.roi.x0 * s, S.roi.y0 * s, (S.roi.x1 - S.roi.x0) * s, (S.roi.y1 - S.roi.y0) * s);
    octx.setLineDash([]);
  }
  const rad = W / 120;
  S.calib.pts.forEach((p, i) => {
    octx.fillStyle = '#5cc28a';
    octx.beginPath(); octx.arc(p[0], p[1], rad, 0, Math.PI * 2); octx.fill();
    octx.fillStyle = '#fff';
    octx.font = `600 ${Math.round(W / 40)}px system-ui`;
    octx.fillText(CALIB_NAMES[i], p[0] + rad * 2.5, p[1]);
  });
  S.taps.forEach(t => {
    octx.fillStyle = '#ef6a5a';
    octx.beginPath(); octx.arc(t.u, t.v, rad * 0.8, 0, Math.PI * 2); octx.fill();
    octx.fillStyle = '#fff';
    octx.font = `600 ${Math.round(W / 45)}px system-ui`;
    octx.fillText(t.label, t.u, t.v - rad * 2.5);
  });
}
function computeROI() {
  if (!S.calib.H || !video.videoWidth) { S.roi = null; return; }
  const s = S.aw / video.videoWidth;
  const ah = Math.round(S.aw * video.videoHeight / video.videoWidth);
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (let d = 0; d < 360; d += 10) {
    const [u, v] = applyH(S.calib.H, ...boardPt(230, d)); // marginal för flights som sticker ut
    x0 = Math.min(x0, u); y0 = Math.min(y0, v); x1 = Math.max(x1, u); y1 = Math.max(y1, v);
  }
  S.roi = {
    x0: Math.max(0, Math.floor(x0 * s)), y0: Math.max(0, Math.floor(y0 * s)),
    x1: Math.min(S.aw, Math.ceil(x1 * s)), y1: Math.min(ah, Math.ceil(y1 * s)),
  };
  if (S.roi.x1 - S.roi.x0 < 10 || S.roi.y1 - S.roi.y0 < 10) S.roi = null;
}

overlay.addEventListener('pointerdown', e => {
  if (!video.videoWidth) return;
  const r = overlay.getBoundingClientRect();
  const u = (e.clientX - r.left) * overlay.width / r.width;
  const v = (e.clientY - r.top) * overlay.height / r.height;
  if (S.mode === 'calib') {
    S.calib.pts.push([u, v]);
    if (S.calib.pts.length === 4) {
      try {
        S.calib.H = homography(CALIB_SRC, S.calib.pts);
        S.calib.Hinv = inv3(S.calib.H);
        $('#calibInfo').textContent = 'Kalibrerad. Stämmer ringarna med tavlan? Annars: kalibrera igen.';
        $('#btnTap').disabled = false;
        computeROI();
        S.prev = S.ref = null;
      } catch (err) {
        $('#calibInfo').textContent = 'Punkterna gick inte att använda. Försök igen.';
        S.calib.pts = [];
      }
      S.mode = 'idle';
      $('#btnCalib').classList.remove('on');
    } else {
      $('#calibInfo').textContent = 'Tryck nu på ' + CALIB_NAMES[S.calib.pts.length] + '.';
    }
    drawOverlay();
  } else if (S.mode === 'tap' && S.calib.Hinv) {
    const [x, y] = applyH(S.calib.Hinv, u, v);
    const sc = score(x, y);
    S.taps.push({ u, v, label: sc.label });
    if (S.taps.length > 6) S.taps.shift();
    $('#tapOut').textContent = sc.label + ' = ' + sc.pts;
    drawOverlay();
  }
});

// ---------- Analys ----------
let lastTick = 0;
function startLoop() {
  if (S.running) return;
  S.running = true;
  requestAnimationFrame(tick);
}
function tick(now) {
  requestAnimationFrame(tick);
  if (now - lastTick < 100 || !video.videoWidth || !S.stream) return;
  lastTick = now;
  analyse(now);
}

function analyse(now) {
  const vw = video.videoWidth, vh = video.videoHeight;
  const aw = S.aw, ah = Math.round(aw * vh / vw);
  if (work.width !== aw || work.height !== ah || overlay.width !== vw || overlay.height !== vh) {
    work.width = diffCv.width = aw;
    work.height = diffCv.height = ah;
    S.prev = S.ref = null;
    sizeOverlay(); computeROI(); drawOverlay(); renderCaps();
  }
  wctx.drawImage(video, 0, 0, aw, ah);
  const d = wctx.getImageData(0, 0, aw, ah).data;
  const n = aw * ah;
  const cur = new Uint8Array(n);
  const img = dctx.createImageData(aw, ah);
  const o = img.data;
  let sum = 0;
  for (let i = 0, j = 0; i < n; i++, j += 4) {
    const g = (d[j] * 77 + d[j + 1] * 150 + d[j + 2] * 29) >> 8;
    cur[i] = g; sum += g;
    o[j] = o[j + 1] = o[j + 2] = g >> 1; o[j + 3] = 255;
  }
  const bright = sum / n;
  S.ticks.push(now); if (S.ticks.length > 20) S.ticks.shift();
  if (!S.prev) { S.prev = cur; S.ref = cur; S.stableSince = now; S.lastRefUpdate = now; S.changeSince = 0; return; }

  const roi = S.roi || { x0: 0, y0: 0, x1: aw, y1: ah };
  const T = S.set.pix;
  let mc = 0, cc = 0, tot = 0;
  for (let y = roi.y0; y < roi.y1; y++) {
    for (let x = roi.x0; x < roi.x1; x++) {
      const i = y * aw + x;
      tot++;
      if (Math.abs(cur[i] - S.prev[i]) > T) mc++;
      if (Math.abs(cur[i] - S.ref[i]) > T) {
        cc++;
        const j = i * 4; o[j] = 255; o[j + 1] = 70; o[j + 2] = 50;
      }
    }
  }
  dctx.putImageData(img, 0, 0);
  const motion = mc / tot, change = cc / tot;
  S.prev = cur;

  if (motion > S.set.motion) { S.stableSince = now; S.state = 'rörelse'; }
  const stableFor = now - S.stableSince;
  if (change > S.set.event) { if (!S.changeSince) S.changeSince = now; } else S.changeSince = 0;

  if (stableFor >= S.set.settle) {
    if (S.changeSince && now - S.changeSince >= S.set.settle) {
      onEvent(change);
      S.ref = cur; S.lastRefUpdate = now; S.changeSince = 0;
    } else {
      S.state = 'stilla';
      if (!S.changeSince && now - S.lastRefUpdate > 5000) { S.ref = cur; S.lastRefUpdate = now; }
    }
  } else if (S.state !== 'rörelse') S.state = 'lugnar sig';
  else if (motion <= S.set.motion) S.state = 'lugnar sig';

  if (S.noise) noiseSample(motion, change, bright, now);
  $('#stState').textContent = S.state;
  $('#stMotion').textContent = (motion * 100).toFixed(2) + '%';
  $('#stChange').textContent = (change * 100).toFixed(2) + '%';
  $('#stBright').textContent = bright.toFixed(0);
}

async function onEvent(change) {
  S.eventCount++;
  const kind = change > S.set.big ? 'stor' : 'pil';
  S.events.push({ t: Date.now(), change: +change.toFixed(5), kind });
  $('#stEvents').textContent = S.eventCount;
  log(`Händelse #${S.eventCount}: ${kind}, ${(change * 100).toFixed(2)} % ändrat`);
  if (S.auto) await saveShot(kind, change);
}

// ---------- Bilder (IndexedDB) ----------
let dbp = null;
function openDb() {
  if (!dbp) dbp = new Promise((res, rej) => {
    const r = indexedDB.open('dartspike', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('shots', { keyPath: 'id' });
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  return dbp;
}
async function store(mode, fn) {
  const db = await openDb();
  return new Promise((res, rej) => {
    const tx = db.transaction('shots', mode);
    const req = fn(tx.objectStore('shots'));
    tx.oncomplete = () => res(req ? req.result : undefined);
    tx.onerror = () => rej(tx.error);
  });
}
function grabFull() {
  return new Promise(res => {
    const c = document.createElement('canvas');
    c.width = video.videoWidth; c.height = video.videoHeight;
    c.getContext('2d').drawImage(video, 0, 0);
    c.toBlob(b => res(b), 'image/jpeg', 0.92);
  });
}
async function saveShot(kind, change) {
  if (!video.videoWidth) return;
  const blob = await grabFull();
  S.shotSeq++;
  const place = ($('#place').value || 'placering').replace(/[^\w\-åäöÅÄÖ]+/g, '_');
  const rec = {
    id: `${place}/${String(Date.now())}_${String(S.shotSeq).padStart(4, '0')}_${kind}`,
    place, kind, change: change == null ? null : +change.toFixed(5), t: Date.now(),
    w: video.videoWidth, h: video.videoHeight, blob,
    calib: S.calib.pts.length === 4 ? S.calib.pts.map(p => p.map(v => +v.toFixed(1))) : null,
  };
  try { await store('readwrite', st => st.put(rec)); }
  catch (e) { log('Kunde inte spara bild: ' + e.name); return; }
  refreshCount();
}
async function refreshCount() {
  try { S.shotCount = await store('readonly', st => st.count()); } catch (e) { /* tom */ }
  $('#stShots').textContent = S.shotCount;
}

// ---------- Brustest ----------
function startNoise() {
  if (!S.stream) { log('Starta kameran först.'); return; }
  S.noise = { t0: performance.now(), motion: [], change: [], bright: [], ev0: S.eventCount };
  $('#btnNoise').disabled = true;
}
function pct(a, p) { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(p * s.length))] || 0; }
function noiseSample(m, c, b, now) {
  const N = S.noise;
  N.motion.push(m); N.change.push(c); N.bright.push(b);
  const el = (now - N.t0) / 1000;
  $('#noisePhase').textContent = el < 15 ? `Stå still ${Math.ceil(15 - el)} s` : el < 30 ? `Gå förbi ${Math.ceil(30 - el)} s` : '';
  if (el >= 30) {
    const fps = N.motion.length / el;
    const r = {
      när: new Date().toLocaleString('sv-SE'),
      läge: standalone ? 'hemskärm' : 'safari',
      analysfps: +fps.toFixed(1),
      rörelse_p50: +(pct(N.motion, .5) * 100).toFixed(3),
      rörelse_p95: +(pct(N.motion, .95) * 100).toFixed(3),
      ändring_max: +(Math.max(...N.change) * 100).toFixed(3),
      ljus_min: +Math.min(...N.bright).toFixed(1),
      ljus_max: +Math.max(...N.bright).toFixed(1),
      falska_händelser: S.eventCount - N.ev0,
      låsningar: S.constraintLog.filter(x => x.result === 'ok').map(x => `${x.k}=${x.v}`),
    };
    S.noiseResults.push(r);
    S.noise = null;
    $('#btnNoise').disabled = false;
    $('#noisePhase').innerHTML = r.falska_händelser === 0 ? '<span class="ok">0 falska händelser</span>' : `<span class="bad">${r.falska_händelser} falska händelser</span>`;
    $('#noiseOut').textContent = S.noiseResults.map(x => JSON.stringify(x)).join('\n');
  }
}

// ---------- Rapport och export ----------
function report() {
  return {
    spike: 'dart-spike v1',
    när: new Date().toISOString(),
    ua: navigator.userAgent,
    läge: standalone ? 'hemskärm' : 'safari',
    kamera: S.track ? S.track.label : null,
    upplösning: video.videoWidth ? `${video.videoWidth}x${video.videoHeight}` : null,
    settings: S.track ? S.track.getSettings() : null,
    capabilities: S.caps,
    låsförsök: S.constraintLog,
    brustest: S.noiseResults,
    kalibrerad: !!S.calib.H,
    händelser: S.eventCount,
    händelselista: S.events.slice(-100),
    sparade_bilder: S.shotCount,
    analys: S.set,
  };
}

async function makeZip() {
  if (typeof JSZip === 'undefined') { $('#exportInfo').textContent = 'Zip-biblioteket laddades inte. Kontrollera nätet och ladda om.'; return; }
  $('#exportInfo').textContent = 'Packar…';
  let shots = [];
  try { shots = await store('readonly', st => st.getAll()); } catch (e) { /* tom */ }
  const zip = new JSZip();
  const meta = shots.map(({ blob, ...m }) => m);
  for (const s of shots) zip.file(s.id + '.jpg', s.blob, { binary: true });
  zip.file('meta.json', JSON.stringify({ rapport: report(), bilder: meta }, null, 1));
  const blob = await zip.generateAsync({ type: 'blob', compression: 'STORE' });
  const name = `dart-spike-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}.zip`;
  S.zipFile = new File([blob], name, { type: 'application/zip' });
  $('#btnShare').disabled = false;
  $('#exportInfo').textContent = `${name}: ${shots.length} bilder, ${(blob.size / 1e6).toFixed(1)} MB. Tryck Dela / AirDrop.`;
}

async function shareZip() {
  if (!S.zipFile) return;
  try {
    if (navigator.canShare && navigator.canShare({ files: [S.zipFile] })) {
      await navigator.share({ files: [S.zipFile], title: S.zipFile.name });
      return;
    }
  } catch (e) {
    if (e.name === 'AbortError') return;
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(S.zipFile);
  a.download = S.zipFile.name;
  document.body.appendChild(a); a.click(); a.remove();
}

let clearArmed = false;
async function clearShots() {
  if (!clearArmed) {
    clearArmed = true;
    $('#btnClear').textContent = 'Tryck igen för att radera alla';
    setTimeout(() => { clearArmed = false; $('#btnClear').textContent = 'Radera bilder'; }, 4000);
    return;
  }
  clearArmed = false;
  $('#btnClear').textContent = 'Radera bilder';
  try { await store('readwrite', st => st.clear()); } catch (e) { /* tom */ }
  S.zipFile = null; $('#btnShare').disabled = true;
  refreshCount();
  $('#exportInfo').textContent = 'Alla bilder raderade.';
}

async function copyReport() {
  const txt = JSON.stringify(report(), null, 1);
  const pre = $('#reportOut');
  pre.hidden = false; pre.textContent = txt;
  try {
    await navigator.clipboard.writeText(txt);
    $('#exportInfo').textContent = 'Rapporten är kopierad. Klistra in den till Claude.';
  } catch (e) {
    const r = document.createRange(); r.selectNodeContents(pre);
    const sel = getSelection(); sel.removeAllRanges(); sel.addRange(r);
    $('#exportInfo').textContent = 'Kunde inte kopiera automatiskt. Texten är markerad nedan: välj Kopiera.';
  }
}

// ---------- Knappar ----------
$('#btnStart').onclick = () => startCamera($('#cam').value || undefined);
$('#cam').onchange = () => { if (S.stream) startCamera($('#cam').value || undefined); };
$('#res').onchange = () => { if (S.stream) startCamera($('#cam').value || undefined); };
$('#btnNoise').onclick = startNoise;
$('#btnCalib').onclick = () => {
  S.mode = 'calib'; S.calib = { pts: [], H: null, Hinv: null }; S.taps = []; S.roi = null;
  $('#btnCalib').classList.add('on'); $('#btnTap').classList.remove('on'); $('#btnTap').disabled = true;
  $('#calibInfo').textContent = 'Tryck nu på 20.';
  drawOverlay();
};
$('#btnTap').onclick = () => {
  S.mode = S.mode === 'tap' ? 'idle' : 'tap';
  $('#btnTap').classList.toggle('on', S.mode === 'tap');
  if (S.mode !== 'tap') { S.taps = []; $('#tapOut').textContent = ''; drawOverlay(); }
};
$('#btnAuto').onclick = async () => {
  S.auto = !S.auto;
  $('#btnAuto').textContent = 'Autofångst: ' + (S.auto ? 'på' : 'av');
  $('#btnAuto').classList.toggle('on', S.auto);
  if (S.auto) await saveShot('start', null);
};
$('#btnSnap').onclick = () => saveShot('manuell', null);
$('#btnZip').onclick = makeZip;
$('#btnShare').onclick = shareZip;
$('#btnClear').onclick = clearShots;
$('#btnReport').onclick = copyReport;

function bindSlider(id, out, key, toVal, fmt) {
  const el = $(id);
  el.oninput = () => { S.set[key] = toVal(Number(el.value)); $(out).textContent = fmt(Number(el.value)); };
}
bindSlider('#sPix', '#oPix', 'pix', v => v, v => v);
bindSlider('#sEvt', '#oEvt', 'event', v => v / 100, v => v.toFixed(2));
bindSlider('#sSet', '#oSet', 'settle', v => v, v => v);

video.addEventListener('resize', () => { sizeOverlay(); computeROI(); drawOverlay(); renderCaps(); });
refreshCount();

if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});

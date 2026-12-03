// Frames straight from the session videos on S3: MP4 sample tables (parsed here), byte ranges and WebCodecs.
// Video frame i = the i-th frame in presentation order, as cv2/npc_mvr count them (frame times index i).
window.qcv = (() => {
  const NO_TIME = -2147483648;

  // ---------------------------------------------------------------- fetch
  async function range(url, start, end) { // end inclusive
    for (let attempt = 0; ; attempt++) {
      try {
        const res = await fetch(url, { headers: { Range: `bytes=${start}-${end}` } });
        if (res.status !== 206 && res.status !== 200) {
          let why = res.statusText;
          try { const j = await res.json(); if (j.error) why = j.error; } catch { }
          const err = new Error(`${res.status} ${why}`);
          if (res.status === 403 || res.status === 404) attempt = 99; // no point retrying
          throw err;
        }
        const buf = new Uint8Array(await res.arrayBuffer());
        // a server that ignores Range returns everything: keep only what was asked for
        return res.status === 200 ? buf.subarray(start, end + 1) : buf;
      } catch (e) {
        if (attempt >= 2) throw e;
        await new Promise(r => setTimeout(r, 400 * (attempt + 1)));
      }
    }
  }

  // ---------------------------------------------------------------- private videos through the local proxy (scripts/proxy.py)
  let proxy = null, proxyIdentity = '';
  /** Pings the proxy; remembers it when it answers. Returns { ok, identity, error }. */
  async function checkProxy(base) {
    base = (base || '').replace(/\/+$/, '');
    if (!base) { proxy = null; return { ok: false, error: 'no proxy set' }; }
    try {
      const res = await fetch(base + '/ping', { cache: 'no-store', signal: AbortSignal.timeout(2000) });
      const j = await res.json();
      if (!j.ok) throw new Error(j.error || 'not ok');
      proxy = base; proxyIdentity = j.identity || '';
      return { ok: true, identity: proxyIdentity, error: null };
    } catch (e) {
      proxy = null;
      return { ok: false, identity: null, error: String(e.message || e) };
    }
  }
  /** Where to read a camera's video: its public URL, else the raw S3 object through the proxy, else null. */
  function urlOf(c) {
    if (c.url) return c.url;
    const m = proxy && /^s3:\/\/([^/]+)\/(.+)$/.exec(c.raw || '');
    return m ? `${proxy}/s3/${m[1]}/${m[2].split('/').map(encodeURIComponent).join('/')}` : null;
  }

  // ---------------------------------------------------------------- mp4 boxes
  const u32 = (b, o) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
  const u64 = (b, o) => u32(b, o) * 4294967296 + u32(b, o + 4);
  const type = (b, o) => String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);

  function* boxes(b, start, end) {
    let o = start;
    while (o + 8 <= end) {
      let size = u32(b, o), head = 8;
      const t = type(b, o + 4);
      if (size === 1) { size = u64(b, o + 8); head = 16; } else if (size === 0) size = end - o;
      if (size < head) return;
      yield { type: t, start: o, body: o + head, end: Math.min(o + size, end) };
      o += size;
    }
  }
  const child = (b, box, t) => { for (const c of boxes(b, box.body, box.end)) if (c.type === t) return c; return null; };
  const path = (b, box, ...ts) => { for (const t of ts) { if (!box) return null; box = child(b, box, t); } return box; };

  // walks the top-level boxes with small range requests until moov, then fetches it whole
  async function fetchMoov(url) {
    let o = 0;
    for (let i = 0; i < 64; i++) {
      const h = await range(url, o, o + 15);
      if (h.length < 8) break;
      let size = u32(h, 0);
      const t = type(h, 4);
      if (size === 1) size = u64(h, 8);
      if (t === 'moov') return await range(url, o, o + size - 1);
      if (size === 0) break; // runs to the end of the file: nothing after it
      o += size;
    }
    throw new Error('no moov box in ' + url);
  }

  function parseMoov(b) {
    const moov = { type: 'moov', start: 0, body: 8, end: b.length };
    for (const trak of boxes(b, moov.body, moov.end)) {
      if (trak.type !== 'trak') continue;
      const mdia = child(b, trak, 'mdia');
      const hdlr = child(b, mdia, 'hdlr');
      if (!hdlr || type(b, hdlr.body + 8) !== 'vide') continue;
      const stbl = path(b, mdia, 'minf', 'stbl');
      const stsd = child(b, stbl, 'stsd');
      const entry = [...boxes(b, stsd.body + 8, stsd.end)][0];
      if (!entry || !/^(avc1|avc3)$/.test(entry.type)) throw new Error('unsupported video codec ' + (entry && entry.type));
      const width = (b[entry.body + 24] << 8) | b[entry.body + 25], height = (b[entry.body + 26] << 8) | b[entry.body + 27];
      const avcC = [...boxes(b, entry.body + 78, entry.end)].find(x => x.type === 'avcC');
      const description = b.slice(avcC.body, avcC.end);
      const hex = x => x.toString(16).padStart(2, '0');
      const codec = `avc1.${hex(description[1])}${hex(description[2])}${hex(description[3])}`;

      // sizes
      const stsz = child(b, stbl, 'stsz');
      const fixed = u32(b, stsz.body + 4), n = u32(b, stsz.body + 8);
      const size = new Uint32Array(n);
      for (let i = 0; i < n; i++) size[i] = fixed || u32(b, stsz.body + 12 + 4 * i);
      // chunk offsets
      const stco = child(b, stbl, 'stco'), co64 = child(b, stbl, 'co64');
      const chunkCount = u32(b, (stco || co64).body + 4);
      const chunkOffset = new Float64Array(chunkCount);
      for (let i = 0; i < chunkCount; i++) chunkOffset[i] = stco ? u32(b, stco.body + 8 + 4 * i) : u64(b, co64.body + 8 + 8 * i);
      // samples per chunk -> per-sample offsets
      const stsc = child(b, stbl, 'stsc'), scN = u32(b, stsc.body + 4);
      const offset = new Float64Array(n);
      let s = 0;
      for (let e = 0; e < scN; e++) {
        const first = u32(b, stsc.body + 8 + 12 * e) - 1, per = u32(b, stsc.body + 12 + 12 * e);
        const next = e + 1 < scN ? u32(b, stsc.body + 8 + 12 * (e + 1)) - 1 : chunkCount;
        for (let c = first; c < next && s < n; c++) {
          let o = chunkOffset[c];
          for (let k = 0; k < per && s < n; k++) { offset[s] = o; o += size[s]; s++; }
        }
      }
      // keyframes
      const stss = child(b, stbl, 'stss');
      const key = new Uint8Array(n);
      if (stss) { const kn = u32(b, stss.body + 4); for (let i = 0; i < kn; i++) key[u32(b, stss.body + 8 + 4 * i) - 1] = 1; }
      else key.fill(1);
      // presentation order (B-frames: composition offsets)
      const stts = child(b, stbl, 'stts'), ctts = child(b, stbl, 'ctts');
      let display = null; // display[p] = decode index of the p-th presented frame (null: same order)
      if (ctts) {
        const pts = new Float64Array(n);
        let t = 0, i = 0;
        const sttsN = u32(b, stts.body + 4);
        for (let e = 0; e < sttsN; e++) {
          const count = u32(b, stts.body + 8 + 8 * e), delta = u32(b, stts.body + 12 + 8 * e);
          for (let k = 0; k < count && i < n; k++, i++) { pts[i] = t; t += delta; }
        }
        const version = b[ctts.body], cN = u32(b, ctts.body + 4);
        i = 0;
        let reordered = false;
        for (let e = 0; e < cN; e++) {
          const count = u32(b, ctts.body + 8 + 8 * e);
          let off = u32(b, ctts.body + 12 + 8 * e);
          if (version === 1 && off > 0x7fffffff) off -= 4294967296;
          for (let k = 0; k < count && i < n; k++, i++) pts[i] += off;
        }
        for (let k = 1; k < n; k++) if (pts[k] < pts[k - 1]) { reordered = true; break; }
        if (reordered) {
          display = new Uint32Array(n);
          for (let k = 0; k < n; k++) display[k] = k;
          display.sort((x, y) => pts[x] - pts[y]);
        }
      }
      return { codec, description, width, height, n, size, offset, key, display };
    }
    throw new Error('no video track');
  }

  // ---------------------------------------------------------------- videos
  const videos = new Map(); // url -> Promise<video>
  function video(url) {
    if (!videos.has(url)) {
      const p = (async () => {
        const t = parseMoov(await fetchMoov(url));
        if (t.display) { t.decodeIndex = t.display; t.presentIndex = new Uint32Array(t.n); for (let p = 0; p < t.n; p++) t.presentIndex[t.display[p]] = p; }
        t.url = url;
        t.queue = Promise.resolve();
        t.frames = new Map(); // presentation index -> ImageBitmap (LRU)
        return t;
      })();
      p.catch(() => videos.delete(url));
      videos.set(url, p);
      while (videos.size > 6) videos.delete(videos.keys().next().value);
    }
    return videos.get(url);
  }

  const decodeOf = (v, p) => v.decodeIndex ? v.decodeIndex[p] : p;
  const presentOf = (v, d) => v.presentIndex ? v.presentIndex[d] : d;

  function remember(v, p, bmp) {
    const old = v.frames.get(p);
    if (old) { v.frames.delete(p); if (old !== bmp) old.close(); }
    v.frames.set(p, bmp);
    while (v.frames.size > 160) { const [k, b] = v.frames.entries().next().value; v.frames.delete(k); b.close(); }
  }

  /** ImageBitmaps of presentation frames lo..hi (clamped), decoding from the keyframe before them. One decode at a time per video. */
  function frames(v, lo, hi) {
    lo = Math.max(0, lo); hi = Math.min(v.n - 1, hi);
    const job = v.queue.then(() => decodeRange(v, lo, hi));
    v.queue = job.catch(() => { });
    return job;
  }

  async function decodeRange(v, lo, hi) {
    const want = [];
    for (let p = lo; p <= hi; p++) if (!v.frames.has(p)) want.push(p);
    if (want.length) {
      let dmin = Infinity, dmax = -1;
      for (const p of want) { const d = decodeOf(v, p); if (d < dmin) dmin = d; if (d > dmax) dmax = d; }
      let start = dmin;
      while (start > 0 && !v.key[start]) start--;
      // with B-frames, frames after dmax in decode order can be needed to output dmax: decode to the next keyframe's predecessor if reordered
      let stop = dmax;
      if (v.display) { stop = Math.min(v.n - 1, dmax + 8); }
      let bstart = Infinity, bend = 0;
      for (let d = start; d <= stop; d++) { bstart = Math.min(bstart, v.offset[d]); bend = Math.max(bend, v.offset[d] + v.size[d]); }
      const bytes = await range(v.url, bstart, bend - 1);
      const wanted = new Set(want);
      await new Promise((resolve, reject) => {
        const pending = [];
        const decoder = new VideoDecoder({
          output: frame => {
            const p = frame.timestamp;
            if (wanted.has(p)) pending.push(createImageBitmap(frame).then(b => remember(v, p, b)).finally(() => frame.close()));
            else frame.close();
          },
          error: reject,
        });
        decoder.configure({ codec: v.codec, description: v.description, codedWidth: v.width, codedHeight: v.height, optimizeForLatency: true, hardwareAcceleration: 'no-preference' });
        for (let d = start; d <= stop; d++) {
          const o = v.offset[d] - bstart;
          decoder.decode(new EncodedVideoChunk({ type: v.key[d] ? 'key' : 'delta', timestamp: presentOf(v, d), data: bytes.subarray(o, o + v.size[d]) }));
        }
        decoder.flush().then(() => Promise.all(pending)).then(() => { decoder.close(); resolve(); }, e => { try { decoder.close(); } catch { } reject(e); });
      });
    }
    const out = [];
    for (let p = lo; p <= hi; p++) out.push(v.frames.get(p) || null);
    return out;
  }

  // ---------------------------------------------------------------- sessions
  const sessions = new Map(); // base url -> Promise<session>
  function decodeTimes(buf) {
    const i32 = new Int32Array(buf);
    const t = new Float64Array(i32.length);
    let nValid = 0;
    for (let i = 0; i < i32.length; i++) { if (i32[i] === NO_TIME) t[i] = NaN; else { t[i] = i32[i] / 1e5; nValid++; } }
    const idx = new Uint32Array(nValid), vt = new Float64Array(nValid);
    for (let i = 0, k = 0; i < t.length; i++) if (!Number.isNaN(t[i])) { idx[k] = i; vt[k] = t[i]; k++; }
    return { t, idx, vt };
  }

  /** Loads a session's index.json and frame times. Returns the index (for .NET). */
  async function open(base) {
    if (!sessions.has(base)) {
      const p = (async () => {
        const res = await fetch(base + 'index.json', { cache: 'no-cache' });
        if (!res.ok) throw new Error(`index.json: ${res.status} ${res.statusText}`);
        const index = await res.json();
        const entries = Object.entries(index.cameras || {});
        const loaded = await Promise.all(entries.map(async ([name, c]) => {
          const r = await fetch(base + c.times, { cache: 'no-cache' });
          if (!r.ok) throw new Error(`${c.times}: ${r.status}`);
          const cam = { ...c, ...decodeTimes(await r.arrayBuffer()) };
          cam.gaps = gaps(cam);
          c.gaps = cam.gaps.length;
          c.missing = cam.gaps.reduce((a, g) => a + g[2], 0);
          return cam;
        }));
        const cams = {}; // in index order (face, behavior)
        entries.forEach(([name], i) => { cams[name] = loaded[i]; });
        return { base, index, cams };
      })();
      p.catch(() => sessions.delete(base));
      sessions.set(base, p);
      while (sessions.size > 4) sessions.delete(sessions.keys().next().value);
    }
    return (await sessions.get(base)).index;
  }

  /** Time intervals with missing frames: intervals > 1.5 x the median between synced frames. */
  function gaps(c) {
    const vt = c.vt, out = [];
    if (vt.length < 3) return out;
    const sample = [];
    for (let i = 1; i < vt.length; i += Math.max(1, Math.floor(vt.length / 5000))) sample.push(vt[i] - vt[i - 1]);
    sample.sort((a, b) => a - b);
    const med = sample[sample.length >> 1];
    c.period = med;
    for (let i = 1; i < vt.length; i++) {
      const dt = vt[i] - vt[i - 1];
      if (dt > 1.5 * med || c.idx[i] - c.idx[i - 1] > 1) out.push([vt[i - 1], vt[i], Math.max(Math.round(dt / med) - 1, c.idx[i] - c.idx[i - 1] - 1)]);
    }
    return out;
  }

  /** Index of the synced frame closest to time t (as np.nanargmin(abs(frame_times - t))). */
  function closest(c, t) {
    const vt = c.vt;
    if (!vt.length) return -1;
    let lo = 0, hi = vt.length - 1;
    while (lo < hi) { const m = (lo + hi) >> 1; if (vt[m] < t) lo = m + 1; else hi = m; }
    if (lo > 0 && Math.abs(vt[lo - 1] - t) <= Math.abs(vt[lo] - t)) lo--;
    return c.idx[lo];
  }

  // ---------------------------------------------------------------- the lick view
  let showToken = 0;

  /**
   * Draws, for each camera, frames [lick frame - k, lick frame + k] and a strip of frame times around the lick, into #container.
   * spec: { base, t, k, crop, licks: [nearby lick times], trial: {...} | null }
   * Returns per camera { frame, dtMs } for the caption.
   */
  async function show(containerId, spec) {
    const token = ++showToken;
    const s = await sessions.get(spec.base);
    const el = document.getElementById(containerId);
    if (!s || !el || token !== showToken) return null;
    el.replaceChildren();
    const info = {};
    const jobs = [];
    for (const [name, c] of Object.entries(s.cams)) {
      const center = closest(c, spec.t);
      info[name] = { frame: center, dtMs: center >= 0 ? (c.t[center] - spec.t) * 1000 : null };
      const row = document.createElement('div');
      row.className = 'cam';
      const label = document.createElement('div');
      label.className = 'cam-name';
      label.textContent = name;
      row.append(label);
      const strip = document.createElement('div');
      strip.className = 'frames';
      row.append(strip);
      el.append(row);
      const cells = [];
      const [cx, cy, cw, ch] = spec.crop && c.crop ? c.crop : [0, 0, c.width, c.height];
      for (let j = -spec.k; j <= spec.k; j++) {
        const i = center + j;
        const cell = document.createElement('figure');
        cell.className = 'frame' + (j === 0 ? ' lick' : '') + (j === -1 ? ' before' : '');
        const cv = document.createElement('canvas');
        cv.width = cw; cv.height = ch;
        const cap = document.createElement('figcaption');
        const ft = i >= 0 && i < c.t.length ? c.t[i] : NaN;
        const dt = Math.round((ft - spec.t) * 10000) / 10;
        cap.innerHTML = `<b>${j > 0 ? '+' : ''}${j}</b> <span>${Number.isNaN(dt) ? 'no sync time' : (dt > 0 ? '+' : dt < 0 ? '−' : '±') + Math.abs(dt).toFixed(1) + ' ms'}</span> <i>#${i}</i>`;
        cell.title = `frame ${i}` + (Number.isNaN(ft) ? ' (no time on sync)' : ` at ${ft.toFixed(4)} s, ${dt.toFixed(1)} ms from the lick`);
        cell.append(cv, cap);
        strip.append(cell);
        cells.push({ i, cv });
      }
      const tl = document.createElement('canvas');
      tl.className = 'ticks';
      row.append(tl);
      drawTicks(tl, c, center, spec);
      if (center < 0) { label.textContent += ' · no synced frames'; continue; }
      const url = urlOf(c);
      if (!url) {
        for (const { cv } of cells) blank(cv, 'private video: start the proxy');
        continue;
      }
      jobs.push((async () => {
        try {
          const v = await video(url);
          if (v.n !== c.t.length) label.title = `video has ${v.n} frames, frame times ${c.t.length}`;
          const bmps = await frames(v, center - spec.k, center + spec.k);
          if (token !== showToken) return;
          for (const { i, cv } of cells) {
            const b = bmps[i - (center - spec.k)];
            if (!b || i < 0 || i >= v.n) { blank(cv, 'no frame'); continue; }
            const g = cv.getContext('2d');
            g.drawImage(b, cx, cy, cw, ch, 0, 0, cw, ch);
          }
        } catch (e) {
          console.error(e);
          for (const { cv } of cells) blank(cv, String(e.message || e).slice(0, 60));
        }
      })());
    }
    await Promise.all(jobs);
    return info;
  }

  function blank(cv, text) {
    const g = cv.getContext('2d');
    g.fillStyle = '#333'; g.fillRect(0, 0, cv.width, cv.height);
    g.fillStyle = '#bbb'; g.font = `${Math.max(10, cv.width / 14)}px system-ui`; g.textAlign = 'center';
    g.fillText(text, cv.width / 2, cv.height / 2);
  }

  /** Frame times (ticks) vs the lick (red), over the frames shown plus a margin. */
  function drawTicks(cv, c, center, spec) {
    const dpr = window.devicePixelRatio || 1, w = cv.clientWidth || 600, h = 26;
    cv.width = w * dpr; cv.height = h * dpr;
    const g = cv.getContext('2d');
    g.scale(dpr, dpr);
    const period = c.period || 1 / 60;
    const half = (spec.k + 0.5) * period;
    const t0 = spec.t - half, t1 = spec.t + half;
    const x = t => (t - t0) / (t1 - t0) * w;
    g.strokeStyle = '#d0d4da'; g.beginPath(); g.moveTo(0, h - 6.5); g.lineTo(w, h - 6.5); g.stroke();
    // ms scale
    g.fillStyle = '#8a93a0'; g.font = '10px system-ui'; g.textAlign = 'center';
    const step = (t1 - t0) > 0.2 ? 50 : (t1 - t0) > 0.08 ? 20 : 10;
    for (let ms = Math.ceil((t0 - spec.t) * 1000 / step) * step; ms <= (t1 - spec.t) * 1000; ms += step) {
      const xx = x(spec.t + ms / 1000);
      g.fillRect(xx, h - 6, 1, 3);
      if (ms !== 0) g.fillText((ms > 0 ? '+' : '') + ms, xx, h - 9);
    }
    if (center >= 0) {
      for (let i = Math.max(0, center - spec.k - 1); i <= Math.min(c.t.length - 1, center + spec.k + 1); i++) {
        const ft = c.t[i];
        if (Number.isNaN(ft)) continue;
        const shown = Math.abs(i - center) <= spec.k;
        g.fillStyle = shown ? (i === center ? '#1d4ed8' : '#3b82f6') : '#b6c6e6';
        g.fillRect(x(ft) - 1.5, 2, 3, h - 10);
      }
    }
    for (const lt of spec.licks || []) {
      if (lt < t0 || lt > t1) continue;
      g.fillStyle = lt === spec.t ? '#dc2626' : '#f3a5a5';
      g.fillRect(x(lt) - 1.5, 0, 3, h - 6);
    }
  }

  /** Warms the frame cache for upcoming licks (a few, in order, after the current view). */
  async function preload(base, times, k) {
    const s = await sessions.get(base);
    if (!s) return;
    for (const t of times) {
      for (const c of Object.values(s.cams)) {
        const url = urlOf(c);
        if (!url) continue;
        const center = closest(c, t);
        if (center < 0) continue;
        try { const v = await video(url); await frames(v, center - k, center + k); } catch { }
      }
    }
  }

  // ---------------------------------------------------------------- session timeline
  let tlRef = null, tlState = null;

  /**
   * The whole session: epochs, task blocks, video frames per camera (gaps marked), licks (responses taller,
   * rated ones coloured), the current lick. data: { base, current: t, verdicts: Int8Array-like per lick (0 none, 1 pass, 2 fail),
   * inFilter: 0/1 per lick }.
   */
  async function timeline(canvasId, data, ref) {
    tlRef = ref || tlRef;
    const s = await sessions.get(data.base);
    const cv = document.getElementById(canvasId);
    if (!s || !cv) return;
    tlState = { cv, s, data };
    drawTimeline();
    if (!cv.dataset.wired) {
      cv.dataset.wired = '1';
      cv.addEventListener('click', e => {
        if (!tlState || !tlRef) return;
        const r = cv.getBoundingClientRect();
        const t = tlState.t0 + (e.clientX - r.left) / r.width * (tlState.t1 - tlState.t0);
        tlRef.invokeMethodAsync('OnTimelineClick', t, (e.clientY - r.top) / r.height);
      });
      cv.addEventListener('mousemove', e => {
        if (!tlState) return;
        const r = cv.getBoundingClientRect();
        const t = tlState.t0 + (e.clientX - r.left) / r.width * (tlState.t1 - tlState.t0);
        cv.title = `${t.toFixed(1)} s · click: nearest lick`;
      });
      new ResizeObserver(() => tlState && tlState.cv === cv && drawTimeline()).observe(cv);
    }
  }

  function drawTimeline() {
    const { cv, s, data } = tlState;
    const { index, cams } = s;
    const dpr = window.devicePixelRatio || 1, w = cv.clientWidth || 800;
    const camNames = Object.keys(cams);
    const rowH = 9, lickH = 30;
    const h = 14 + 10 + camNames.length * (rowH + 3) + lickH + 14;
    cv.style.height = h + 'px';
    cv.width = w * dpr; cv.height = h * dpr;
    const g = cv.getContext('2d');
    g.scale(dpr, dpr);
    g.clearRect(0, 0, w, h);
    let t0 = Infinity, t1 = -Infinity;
    for (const e of index.epochs || []) { if (e.start != null) t0 = Math.min(t0, e.start); if (e.stop != null) t1 = Math.max(t1, e.stop); }
    for (const c of Object.values(cams)) if (c.vt.length) { t0 = Math.min(t0, c.vt[0]); t1 = Math.max(t1, c.vt[c.vt.length - 1]); }
    const lt = index.licks.t;
    if (lt.length) { t0 = Math.min(t0, lt[0]); t1 = Math.max(t1, lt[lt.length - 1]); }
    if (!isFinite(t0)) { t0 = 0; t1 = 1; }
    const pad = (t1 - t0) * 0.005; t0 -= pad; t1 += pad;
    tlState.t0 = t0; tlState.t1 = t1;
    const x = t => (t - t0) / (t1 - t0) * w;
    let y = 0;
    // epochs
    g.font = '10px system-ui'; g.textBaseline = 'middle';
    for (const e of index.epochs || []) {
      const a = x(e.start), b = x(e.stop);
      g.fillStyle = /DynamicRouting/.test(e.name) ? '#e0e7ff' : '#eef0f3';
      g.fillRect(a, y, Math.max(1, b - a - 1), 13);
      g.fillStyle = '#475569';
      g.save(); g.beginPath(); g.rect(a, y, b - a - 2, 13); g.clip();
      g.fillText(e.name, a + 3, y + 7); g.restore();
    }
    y += 14;
    // task blocks by rewarded modality
    const tr = index.trials;
    if (tr && tr.start && tr.start.length) {
      let i = 0;
      while (i < tr.start.length) {
        let j = i;
        while (j + 1 < tr.start.length && tr.block[j + 1] === tr.block[i]) j++;
        const ctx = String(tr.context[i] || '');
        g.fillStyle = /aud/i.test(ctx) ? '#fde68a' : /vis/i.test(ctx) ? '#bae6fd' : '#e5e7eb';
        const a = x(tr.start[i]), b = x(tr.stop[j] ?? tr.start[j]);
        g.fillRect(a, y, Math.max(1, b - a), 8);
        g.fillStyle = '#334155';
        if (b - a > 34) g.fillText(`${ctx || '?'} ${tr.block[i]}`, a + 3, y + 4.5);
        i = j + 1;
      }
    }
    y += 10;
    // video frames
    for (const name of camNames) {
      const c = cams[name];
      if (c.vt.length) {
        g.fillStyle = urlOf(c) ? '#94a3b8' : '#cbd5e1';
        g.fillRect(x(c.vt[0]), y, Math.max(1, x(c.vt[c.vt.length - 1]) - x(c.vt[0])), rowH);
        g.fillStyle = '#dc2626';
        for (const [a, b] of c.gaps) g.fillRect(x(a), y - 1, Math.max(1.5, x(b) - x(a)), rowH + 2);
      }
      g.fillStyle = '#fff'; g.font = '9px system-ui';
      g.fillText(name + (c.url ? '' : urlOf(c) ? ' (private: via proxy)' : ' (private video)') + (c.gaps.length ? ` · ${c.gaps.length} gap${c.gaps.length > 1 ? 's' : ''}` : ''), x(c.vt[0] ?? t0) + 3, y + rowH / 2 + 0.5);
      y += rowH + 3;
    }
    // licks
    const base = y + lickH;
    const v = data.verdicts || [], f = data.inFilter || [];
    const resp = index.licks.response_trial;
    for (let pass = 0; pass < 2; pass++) {
      for (let i = 0; i < lt.length; i++) {
        const rated = v[i] === 1 || v[i] === 2;
        if ((pass === 1) !== rated) continue; // rated ones on top
        const isResp = resp[i] >= 0;
        const hh = rated ? lickH : isResp ? lickH * 0.7 : lickH * 0.35;
        g.fillStyle = v[i] === 1 ? '#16a34a' : v[i] === 2 ? '#dc2626' : f[i] ? (isResp ? '#475569' : '#94a3b8') : '#dde1e6';
        g.fillRect(x(lt[i]) - (rated ? 1 : 0.5), base - hh, rated ? 2.5 : 1, hh);
      }
    }
    if (data.current != null) {
      const cx = x(data.current);
      g.fillStyle = '#2563eb';
      g.fillRect(cx - 1, 14, 2, base - 14);
      g.beginPath(); g.moveTo(cx - 6, base + 10); g.lineTo(cx + 6, base + 10); g.lineTo(cx, base + 1); g.fill();
    }
    // time axis
    g.fillStyle = '#8a93a0'; g.font = '10px system-ui'; g.textAlign = 'center'; g.textBaseline = 'alphabetic';
    const span = t1 - t0, step = span > 4000 ? 1000 : span > 1500 ? 500 : span > 600 ? 200 : 100;
    for (let t = Math.ceil(t0 / step) * step; t <= t1; t += step) g.fillText(t + ' s', x(t), h - 1);
    g.textAlign = 'left';
  }

  return { open, show, preload, timeline, checkProxy, closest: async (base, cam, t) => { const s = await sessions.get(base); return s && s.cams[cam] ? closest(s.cams[cam], t) : -1; } };
})();

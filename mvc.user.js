// ==UserScript==
// @name         Moises Visual Metronome
// @namespace    dansec.red
// @version      1.3.0
// @match        https://studio.moises.ai/*
// @match        https://studio1.moises.ai/*
// @run-at       document-start
// @grant        none
// ==/UserScript==

(function() {
'use strict';

// ── LEGACY IFRAME SIDE (studio1.moises.ai) ─────────────────
// The old player. Moises now plays audio in the top page (see ENGINE HOOK
// below); this only matters if they still serve the old one somewhere.
if (location.hostname === 'studio1.moises.ai') {
  const OrigAC = window.AudioContext || window.webkitAudioContext;
  let busy = false, prevUrl = null;

  const origConnect = AudioNode.prototype.connect;
  AudioNode.prototype.connect = function(dest, ...rest) {
    if (dest instanceof AudioDestinationNode && this instanceof AudioWorkletNode) {
      this.port.addEventListener('message', ev => {
        if (!ev.data?.status) return;
        const s = ev.data.status;

        window.parent.postMessage({
          type:'mvc-tick', posMs:s.positionMs||0,
          on:!!s.isPlaying, rate:s.playbackRate||1
        }, 'https://studio.moises.ai');

        if (!busy && s.readyToPlay && s.channels) {
          const m = s.channels.find(c => c.id==='metronome');
          if (m?.url && m.url !== prevUrl) {
            prevUrl = m.url; busy = true;
            doAnalysis(m.url, OrigAC).finally(() => { busy = false; });
          }
        }
      });
    }
    return origConnect.call(this, dest, ...rest);
  };

  async function doAnalysis(url, AC) {
    post('status', 'analysing…');
    try {
      const bytes = await (await fetch(url)).arrayBuffer();
      const ctx   = new AC();
      const abuf  = await ctx.decodeAudioData(bytes);
      ctx.close();
      const raw   = pickPeaks(abuf);
      const clean = dedupe(raw);
      const bpm   = medBpm(clean);
      post('beats', { beats:clean, bpm });
    } catch(e) { post('status', 'analysis failed'); }
  }

  function pickPeaks(abuf) {
    const ch  = abuf.getChannelData(0);
    const sr  = abuf.sampleRate;
    const hop = Math.round(sr / 1000);   // 1ms per hop
    const n   = Math.floor(ch.length / hop);
    const GAP = 150;                      // 150ms min between beats

    const amp = new Float32Array(n);
    let mx = 0;
    for (let i=0; i<n; i++) {
      let p=0;
      for (let j=i*hop, e=Math.min(j+hop,ch.length); j<e; j++) {
        const v = ch[j]<0 ? -ch[j] : ch[j];
        if (v>p) p=v;
      }
      amp[i]=p; if(p>mx) mx=p;
    }

    const thr=mx*0.30, fall=mx*0.04;
    const out=[]; let lastI=-GAP, below=true;

    for (let i=0; i<n; i++) {
      if (below && amp[i]>=thr && i-lastI>=GAP) {
        // Find true peak within next 15ms
        let pi=i, pv=amp[i];
        for (let k=i+1; k<Math.min(i+15,n); k++) {
          if (amp[k]>pv) { pv=amp[k]; pi=k; }
          else if (amp[k]<pv*0.4) break;
        }
        out.push(pi*hop/sr*1000);  // ms, actual audio timestamp
        lastI=pi; below=false;
      } else if (!below && amp[i]<fall) { below=true; }
    }
    return out;
  }

  function dedupe(raw) {
    if (raw.length<3) return raw;
    const iois = raw.slice(1).map((t,i)=>t-raw[i]).sort((a,b)=>a-b);
    const min  = iois[iois.length>>1] * 0.55;
    const out  = [raw[0]];
    for (let i=1; i<raw.length; i++)
      if (raw[i]-out[out.length-1] >= min) out.push(raw[i]);
    return out;
  }

  function medBpm(beats) {
    if (beats.length<2) return null;
    const iois = beats.slice(1).map((t,i)=>t-beats[i]).sort((a,b)=>a-b);
    return Math.round(60000 / iois[iois.length>>1]);
  }

  const post = (t,d) => window.parent.postMessage(
    t==='status' ? {type:'mvc-status',msg:d} : {type:'mvc-beats',...d},
    'https://studio.moises.ai'
  );
  return;
}

// ── PARENT SIDE (studio.moises.ai) ─────────────────────────
if (location.hostname !== 'studio.moises.ai') return;

let beats=null, beatNums=null, sigTop=0, detBpm=null, manBpm=120, manMode=false;
let bpb=4, shift=0, taps=[], fsMode=false;
let lastBI=-1, beatTimer=null;
// Playback state (updated on each tick)
let posMs=0, wallMs=0, rate=1, playing=false, tickAt=0;

// Bluetooth latency compensation
// Saved in the browser, as Moises reloads the page for every song.
const BT_KEY = 'mvc-bt-offset';
let btOffset = loadBt(), calTaps = [], calLast = 0, calDone = false;
const CAL_MIN = 6, CAL_MAX = 14;   // taps: done at MIN if steady, give up at MAX
const CAL_SPREAD = 40;             // ms, how uneven "steady" tapping may be

function loadBt() {
  try {
    const v = parseInt(localStorage.getItem(BT_KEY), 10);
    return Number.isFinite(v) ? Math.max(-500, Math.min(1000, v)) : 0;
  } catch(e) { return 0; }
}
function saveBt() {
  try { localStorage.setItem(BT_KEY, btOffset); } catch(e) {}
}

// ── ENGINE HOOK ────────────────────────────────────────────
// The player's AudioWorklet ("overtone-session") runs in this page.
//   worklet → page  {type:'status', position, time, isPlaying, ...}  ~60Hz
//   page → worklet  {type:'state', json}  patches holding the beat map,
//                   metronome offset and playback rate
// Installed at document-start, before the app creates the node.
let onTick = null, onGrid = null, lastGrid = null;   // handlers set by init()

const hooked = new WeakSet();
const origConnect = AudioNode.prototype.connect;
AudioNode.prototype.connect = function(...args) {
  if (this instanceof AudioWorkletNode && !hooked.has(this)) {
    hooked.add(this);
    try { hookEngine(this); } catch(e) { console.warn('[mvc] hook failed', e); }
  }
  return origConnect.apply(this, args);
};

function hookEngine(node) {
  const ctx = node.context, port = node.port;
  let map = null, top = 0, offset = 0, engRate = 1, gridKey = '', lastPos = -1;

  const origPost = port.postMessage;
  port.postMessage = function(msg, ...rest) {
    if (msg?.type === 'state' && typeof msg.json === 'string') {
      try { readState(JSON.parse(msg.json)); }
      catch(e) { console.warn('[mvc] state not understood', e); }
    }
    return origPost.call(this, msg, ...rest);
  };

  // Patches are partial: only touch what each one carries.
  function readState(st) {
    if (st.rate > 0) engRate = st.rate;
    if (Array.isArray(st.beats?.map)) {
      map = st.beats.map;                       // [[seconds, beatInBar], ...]
      top = st.beats.timeSignature?.[0] || 0;
    }
    if (Number.isFinite(st.metronome?.offset)) offset = st.metronome.offset;
    if (!map) return;
    const key = JSON.stringify([map, top, offset]);
    if (key === gridKey) return;
    gridKey = key;
    lastGrid = {
      beats: map.map(b => (b[0] + offset) * 1000),
      nums:  map.map(b => b[1]),
      top,
    };
    onGrid?.(lastGrid);
  }

  port.addEventListener('message', ev => {
    const s = ev.data;
    if (s?.type !== 'status' || !Number.isFinite(s.position)) return;
    // The position holds still while a count-in plays: not running yet.
    const waiting = s.countIn?.active && s.position === lastPos;
    lastPos = s.position;
    onTick?.({
      posMs: s.position * 1000,
      // Wall-clock moment this position is actually heard
      wallMs: performance.now() + (s.time - heardTime(ctx)) * 1000,
      on: !!s.isPlaying && !waiting,
      rate: engRate,
    });
  });
}

// Context time now leaving the speakers (same calculation as the player's).
function heardTime(ctx) {
  const now = ctx.currentTime, out = ctx.outputLatency || 0;
  const ts = ctx.getOutputTimestamp?.();
  if (ts?.contextTime > 0 && ts.contextTime <= now) {
    const since = Math.max(0, (performance.now() - ts.performanceTime) / 1000);
    return Math.min(now - out, ts.contextTime + since);
  }
  return now - (ctx.baseLatency || 0) - out;
}

const S = document.createElement('style');
S.textContent = `
  #mvc-bar {
    position:fixed;bottom:0;left:0;right:0;height:52px;
    pointer-events:none;z-index:2147483647;opacity:0;will-change:opacity;
  }
  #mvc-bar.c1 {
    background:linear-gradient(to top,
      rgba(0,255,200,.97) 0%,rgba(0,210,255,.82) 45%,transparent 100%);
    filter:drop-shadow(0 -10px 30px rgba(0,255,200,.65));
  }
  #mvc-bar.cx {
    background:linear-gradient(to top,
      rgba(255,60,172,.92) 0%,rgba(160,60,200,.68) 45%,transparent 100%);
    filter:drop-shadow(0 -8px 22px rgba(255,60,172,.52));
  }
  #mvc-fs {
    position:fixed;inset:0;pointer-events:none;
    z-index:2147483644;opacity:0;will-change:opacity;display:none;
  }
  #mvc-fs.active { display:block; }
  #mvc-fs.c1 { background:rgba(0,255,200,.52); }
  #mvc-fs.cx { background:rgba(180,50,200,.44); }
  @keyframes mvc-out { from{opacity:1} to{opacity:0} }
  #mvc-bar.go, #mvc-fs.go { animation:mvc-out 520ms ease-out forwards; }

  #mvc-w {
    position:fixed;bottom:96px;right:28px;
    background:rgba(3,3,11,.96);border:1px solid rgba(0,255,200,.18);
    border-radius:12px;padding:13px 16px;z-index:2147483646;
    font-family:'JetBrains Mono',monospace;font-size:11px;color:#00ffc8;
    cursor:move;user-select:none;min-width:186px;
    box-shadow:0 8px 40px rgba(0,0,0,.65);
  }
  #mvc-w button {
    background:rgba(0,255,200,.06);border:1px solid rgba(0,255,200,.18);
    color:#00ffc8;cursor:pointer;border-radius:5px;
    font-family:inherit;transition:background .1s;
    touch-action:manipulation;
  }
  #mvc-w button:hover  { background:rgba(0,255,200,.18); }
  #mvc-w button:active { background:rgba(0,255,200,.28); }
  #mvc-w button.lit    { background:rgba(0,255,200,.22);border-color:rgba(0,255,200,.45); }
  .mr { display:flex;align-items:center;gap:7px;margin-bottom:9px; }
  .lb { opacity:.3;font-size:9px;letter-spacing:1.1px;text-transform:uppercase; }
  #mvc-bpm { font-size:28px;font-weight:700;min-width:52px;text-align:center;color:#00ffe0; }
  #mvc-bpm.m { color:#ff3cac; }
  #mvc-dots { display:flex;gap:5px;margin-bottom:9px;flex-wrap:wrap; }
  .md {
    width:9px;height:9px;border-radius:50%;
    background:rgba(0,255,200,.07);border:1px solid rgba(0,255,200,.15);
    transition:background .05s,box-shadow .05s;
  }
  .md.d1 { background:#00ffe0;box-shadow:0 0 10px rgba(0,255,210,.8); }
  .md.dx { background:#ff3cac;box-shadow:0 0 7px rgba(255,60,172,.65); }
  #mvc-led {
    width:7px;height:7px;border-radius:50%;background:#111;
    transition:background .15s,box-shadow .15s;flex-shrink:0;
  }
  #mvc-led.on { background:#00ffc8;box-shadow:0 0 6px rgba(0,255,200,.6); }
  #mvc-sub { opacity:.25;font-size:9px;margin-top:4px; }

  /* ── Bluetooth panel ── */
  #mvc-bt-panel {
    display:none;
    border-top:1px solid rgba(0,255,200,.1);
    margin-top:10px;padding-top:10px;
  }
  #mvc-bt-panel.open { display:block; }
  #mvc-bt-badge { font-size:9px;opacity:.55;margin-left:3px; }
  #mvc-bt-badge.on { opacity:1;color:#00ffe0; }
  #mvc-bt-ms { font-size:16px;font-weight:700;min-width:58px;text-align:center;color:#00ffe0; }
  #mvc-bt-hint { text-align:center;opacity:.28;font-size:9px;margin-top:3px; }
  @keyframes mvc-cal-pulse { 0%,100%{opacity:1} 50%{opacity:.35} }
  #mvc-bt-cal.cal-active {
    background:rgba(255,60,172,.18);border-color:rgba(255,60,172,.5);
    color:#ff3cac;animation:mvc-cal-pulse 700ms ease-in-out infinite;
  }
`;

const barEl = document.createElement('div'); barEl.id='mvc-bar';
const fsEl  = document.createElement('div'); fsEl.id='mvc-fs';
const wEl   = document.createElement('div'); wEl.id='mvc-w';
wEl.innerHTML = `
  <div class="mr" style="margin-bottom:11px">
    <div id="mvc-led"></div>
    <span class="lb">Visual Metronome</span>
    <span id="mvc-inf" style="margin-left:auto;opacity:.28;font-size:9px">waiting…</span>
  </div>
  <div class="mr">
    <button id="mvc-dn" style="width:26px;height:26px;font-size:19px;line-height:1">−</button>
    <span id="mvc-bpm">-</span>
    <button id="mvc-up" style="width:26px;height:26px;font-size:19px;line-height:1">+</button>
    <span class="lb">bpm</span>
  </div>
  <div id="mvc-dots"></div>
  <div class="mr">
    <span class="lb">bar</span>
    <button id="mvc-bd" style="width:20px;height:20px">−</button>
    <span id="mvc-bpb" style="min-width:14px;text-align:center">4</span>
    <button id="mvc-bu" style="width:20px;height:20px">+</button>
    <button id="mvc-sh" style="height:22px;padding:0 7px;font-size:9px;margin-left:4px">SHIFT</button>
    <button id="mvc-tp" style="flex:1;height:22px;font-size:9px;margin-left:2px">TAP</button>
  </div>
  <div class="mr" style="margin-bottom:5px">
    <button id="mvc-fsb" style="flex:1;height:28px;font-size:9px;letter-spacing:.8px">FULLSCREEN</button>
  </div>
  <!-- Bluetooth toggle -->
  <div class="mr" style="margin-bottom:0">
    <button id="mvc-bt-toggle" style="flex:1;height:28px;font-size:9px;letter-spacing:.8px;display:flex;align-items:center;justify-content:center;gap:5px">
      <svg width="9" height="13" viewBox="0 0 9 13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><line x1="4.5" y1="0.5" x2="4.5" y2="12.5"/><polyline points="4.5,0.5 8,3.5 4.5,6.5"/><polyline points="4.5,6.5 8,9.5 4.5,12.5"/></svg>
      BT OFFSET <span id="mvc-bt-badge">+0ms</span>
    </button>
  </div>
  <!-- Bluetooth panel (collapsed by default) -->
  <div id="mvc-bt-panel">
    <div class="mr" style="margin-bottom:8px">
      <span class="lb" style="opacity:.4">Bluetooth Latency</span>
    </div>
    <div class="mr">
      <button id="mvc-bt-dn" style="width:24px;height:24px;font-size:16px">−</button>
      <span id="mvc-bt-ms">+0 ms</span>
      <button id="mvc-bt-up" style="width:24px;height:24px;font-size:16px">+</button>
      <button id="mvc-bt-rst" style="height:24px;padding:0 9px;font-size:9px;margin-left:2px">RST</button>
    </div>
    <div class="mr" style="margin-bottom:3px">
      <button id="mvc-bt-cal" style="flex:1;height:30px;font-size:9px;letter-spacing:.8px">TAP TO CALIBRATE</button>
    </div>
    <div id="mvc-bt-hint">tap along with the beat you hear</div>
  </div>
  <div id="mvc-sub">load a track to sync</div>
`;

function init() {
  document.head.appendChild(S);
  document.body.appendChild(barEl);
  document.body.appendChild(fsEl);
  document.body.appendChild(wEl);

  const bpmEl = document.getElementById('mvc-bpm');
  const infEl = document.getElementById('mvc-inf');
  const subEl = document.getElementById('mvc-sub');
  const bpbEl = document.getElementById('mvc-bpb');
  const dtsEl = document.getElementById('mvc-dots');
  const ledEl = document.getElementById('mvc-led');
  const fsBt  = document.getElementById('mvc-fsb');

  const showBpm = () => {
    bpmEl.textContent = manMode ? manBpm : (detBpm ?? '-');
    bpmEl.classList.toggle('m', manMode);
  };

  const buildDots = () => {
    dtsEl.innerHTML = '';
    for (let i=0; i<bpb; i++) {
      const d=document.createElement('div'); d.className='md';
      dtsEl.appendChild(d);
    }
  };
  buildDots();

  document.getElementById('mvc-dn').onclick = () => {
    if (!manMode) manBpm = detBpm ?? manBpm;
    manMode=true; manBpm=Math.max(20,manBpm-1);
    subEl.textContent='manual bpm'; showBpm(); restart();
  };
  document.getElementById('mvc-up').onclick = () => {
    if (!manMode) manBpm = detBpm ?? manBpm;
    manMode=true; manBpm=Math.min(320,manBpm+1);
    subEl.textContent='manual bpm'; showBpm(); restart();
  };
  document.getElementById('mvc-bd').onclick = () => {
    bpb=Math.max(1,bpb-1); bpbEl.textContent=bpb; buildDots(); restart();
  };
  document.getElementById('mvc-bu').onclick = () => {
    bpb=Math.min(16,bpb+1); bpbEl.textContent=bpb; buildDots(); restart();
  };
  document.getElementById('mvc-sh').onclick  = () => { shift=(shift+1)%bpb; restart(); };
  document.getElementById('mvc-tp').onclick  = () => {
    const now=Date.now();
    taps=taps.filter(t=>now-t<3500); taps.push(now);
    if (taps.length>=2) {
      const avg=taps.slice(1).map((t,i)=>t-taps[i]).reduce((a,b)=>a+b)/(taps.length-1);
      manBpm=Math.max(20,Math.min(320,Math.round(60000/avg)));
      manMode=true; subEl.textContent='tap bpm'; showBpm(); restart();
    }
  };
  fsBt.onclick = () => {
    fsMode=!fsMode;
    fsEl.classList.toggle('active',fsMode);
    fsBt.classList.toggle('lit',fsMode);
    fsBt.textContent = fsMode ? 'FULLSCREEN ✦' : 'FULLSCREEN';
  };

  // Bluetooth
  const btPanel  = document.getElementById('mvc-bt-panel');
  const btBadge  = document.getElementById('mvc-bt-badge');
  const btMsEl   = document.getElementById('mvc-bt-ms');
  const btHint   = document.getElementById('mvc-bt-hint');
  const btCalBt  = document.getElementById('mvc-bt-cal');
  const btToggle = document.getElementById('mvc-bt-toggle');

  const showBt = () => {
    const sign = btOffset >= 0 ? '+' : '';
    btMsEl.textContent  = `${sign}${btOffset} ms`;
    btBadge.textContent = `${sign}${btOffset}ms`;
    btBadge.classList.toggle('on', btOffset !== 0);
  };
  const setBt = ms => {
    btOffset = Math.max(-500, Math.min(1000, Math.round(ms)));
    saveBt(); showBt(); restart();
  };
  showBt();

  btToggle.onclick = () => {
    btPanel.classList.toggle('open');
    btToggle.classList.toggle('lit', btPanel.classList.contains('open'));
  };
  document.getElementById('mvc-bt-dn').onclick = () => setBt(btOffset - 5);
  document.getElementById('mvc-bt-up').onclick = () => setBt(btOffset + 5);
  document.getElementById('mvc-bt-rst').onclick = () => {
    calEnd('tap along with the beat you hear'); calDone = false; setBt(0);
  };

  // Calibration: tap along with the beat as heard. Each tap is compared with
  // the song's beat times, so every tap counts, early or late.
  function calEnd(msg) {
    calTaps = [];
    btCalBt.classList.remove('cal-active');
    btCalBt.textContent = 'TAP TO CALIBRATE';
    btHint.textContent = msg;
  }

  // Where a tap falls between two beats: phase 0-1, and the beat gap in ms
  function tapPhase(wall) {
    const pos = posMs + (wall - wallMs) * rate;
    let start = 0, gap = 60000 / manBpm;
    if (!manMode && beats?.length > 1) {
      let i = beats.findIndex(b => b > pos);
      i = i < 0 ? beats.length-2 : Math.max(0, i-1);
      i = Math.min(i, beats.length-2);
      start = beats[i]; gap = beats[i+1] - beats[i];
    }
    const ph = (pos - start) / gap;
    return { ph: ph - Math.floor(ph), gap: gap / rate };
  }

  // Average delay of the taps. Phases wrap round, so average them as angles;
  // then drop the taps furthest out and average again.
  function calResult() {
    const gap = calTaps.map(t=>t.gap).sort((x,y)=>x-y)[calTaps.length>>1];
    const mean = l => Math.atan2(
      l.reduce((n,t)=>n+Math.sin(t.ph*2*Math.PI),0),
      l.reduce((n,t)=>n+Math.cos(t.ph*2*Math.PI),0)) / (2*Math.PI);
    const off = (t,m) => { const d = t.ph - m; return (d - Math.round(d)) * gap; };
    const m0   = mean(calTaps);
    const kept = [...calTaps].sort((x,y)=>Math.abs(off(x,m0))-Math.abs(off(y,m0)))
                             .slice(0, Math.ceil(calTaps.length*.75));
    const m = mean(kept);
    const spread = Math.sqrt(kept.reduce((n,t)=>n+off(t,m)**2,0) / kept.length);
    // A tap can't tell which beat it was for. Sound arrives late, not early,
    // so read it as a delay, allowing 60ms for tapping ahead of the beat.
    let ms = m * gap;
    while (ms < -60) ms += gap;
    while (ms >= gap-60) ms -= gap;
    return { ms, spread };
  }

  // pointerdown, not click: touch screens fire click late and drop some taps
  btCalBt.addEventListener('pointerdown', e => {
    const now = e.timeStamp, since = now - calLast;
    if (since < 120) return;                        // finger bounce
    calLast = now;
    if (calDone && since < 1500) return;            // still tapping after it finished
    calDone = false;
    if (!playing) { calEnd('press play first'); return; }
    if (since > 3000) calTaps = [];                 // stopped part way: start over

    calTaps.push(tapPhase(now));
    btCalBt.classList.add('cal-active');
    btCalBt.textContent = 'KEEP TAPPING…';
    btHint.textContent = `tap ${calTaps.length} / ${CAL_MIN}`;
    if (calTaps.length < CAL_MIN) return;

    const { ms, spread } = calResult();
    if (spread <= CAL_SPREAD) {
      calDone = true; setBt(ms);
      calEnd(`set to ${btOffset>=0?'+':''}${btOffset}ms · saved`);
    } else if (calTaps.length >= CAL_MAX) {
      calDone = true;
      calEnd('taps too uneven, try again');
    } else {
      btHint.textContent = 'nearly there, keep tapping';
    }
  });

  // Drag
  let drag=false, ox=0, oy=0;
  wEl.addEventListener('mousedown', e => {
    if (e.target.tagName==='BUTTON') return;
    drag=true; const r=wEl.getBoundingClientRect();
    ox=e.clientX-r.left; oy=e.clientY-r.top;
  });
  document.addEventListener('mousemove', e => {
    if (!drag) return;
    wEl.style.left=(e.clientX-ox)+'px'; wEl.style.top=(e.clientY-oy)+'px';
    wEl.style.right='auto'; wEl.style.bottom='auto';
  });
  document.addEventListener('mouseup', ()=>{ drag=false; });

  // Flash
  const dotT={};
  function doFlash(b1) {
    const cls = b1?'c1':'cx';
    barEl.classList.remove('c1','cx','go'); void barEl.offsetWidth;
    barEl.classList.add(cls,'go');
    if (fsMode) {
      fsEl.classList.remove('c1','cx','go'); void fsEl.offsetWidth;
      fsEl.classList.add(cls,'go');
    }
  }
  // Position in the bar, 0 = beat 1. Uses the song's own beat numbers unless
  // the bar size was changed by hand.
  function barPos(idx) {
    const n = bpb===sigTop ? beatNums?.[idx+shift] : null;
    return n ? Math.min(n,bpb)-1 : (idx+shift)%bpb;
  }
  function dotOn(idx, b1) {
    dtsEl.querySelectorAll('.md').forEach(d=>d.classList.remove('d1','dx'));
    const d=dtsEl.children[idx%bpb];
    if (!d) return;
    d.classList.add(b1?'d1':'dx');
    clearTimeout(dotT[idx]);
    dotT[idx]=setTimeout(()=>d.classList.remove('d1','dx'),480);
  }

  // ── Predictive scheduler ──────────────────────────────────
  // Eliminates polling jitter by computing exact wall-clock delay
  // to next beat and firing with setTimeout.

  function estPos() {
    return posMs + (performance.now() - wallMs) * rate;
  }

  // Position being heard now, Bluetooth delay included
  function heardPos() {
    return estPos() - btOffset * rate;
  }

  // The player can be torn down (leaving the song) without reporting a pause.
  function alive() {
    if (playing && performance.now() - tickAt > 1000) {
      playing = false; ledEl.classList.remove('on');
    }
    return playing;
  }

  function scheduleNext() {
    clearTimeout(beatTimer);
    if (!playing) return;
    if (!beats && !manMode) return;

    const np = heardPos();

    if (!manMode && beats?.length) {
      const idx = lastBI + 1;
      if (idx >= beats.length) return;
      const delay = Math.max(0, (beats[idx] - np) / rate);
      beatTimer = setTimeout(() => {
        if (!alive()) return;
        const bp = barPos(idx), b1 = bp === 0;
        doFlash(b1); dotOn(bp, b1); lastBI = idx;
        scheduleNext();
      }, delay);
    } else {
      // Manual / fallback BPM mode
      const bpm  = detBpm && !manMode ? detBpm : manBpm;
      const bInt = 60000 / bpm;
      const next = (Math.floor((np + 5) / bInt) + 1) * bInt;  // +5: timers can fire early
      const nb   = Math.round(next / bInt);
      const delay = Math.max(0, (next - np) / rate);
      beatTimer = setTimeout(() => {
        if (!alive()) return;
        const b1 = (nb + shift) % bpb === 0;
        doFlash(b1); dotOn(nb % bpb, b1); lastBI = nb;
        scheduleNext();
      }, delay);
    }
  }

  function restart() {
    clearTimeout(beatTimer);
    const np = heardPos();
    if (beats?.length) {
      let lo=-1;
      for (let i=beats.length-1; i>=0; i--) {
        if (beats[i]<=np) { lo=i; break; }
      }
      lastBI = lo;
    } else {
      const bpm  = detBpm && !manMode ? detBpm : manBpm;
      lastBI = Math.floor(np / (60000/bpm)) - 1;
    }
    if (playing) scheduleNext();
  }

  onGrid = g => {
    beats = g.beats.length ? g.beats : null;
    beatNums = g.nums; sigTop = g.top;
    detBpm = beats ? gridBpm(beats) : null;
    manMode = false; shift = 0;
    if (detBpm) manBpm = detBpm;
    if (sigTop) { bpb = Math.min(16, sigTop); bpbEl.textContent = bpb; buildDots(); }
    showBpm();
    infEl.textContent = beats ? `${beats.length} beats` : 'no beats';
    subEl.textContent = detBpm ? `${detBpm} bpm · +/− to override` : 'set bpm with +/− or TAP';
    restart();
  };

  onTick = t => {
    const wasPlaying = playing, oldRate = rate;
    const oldEst     = estPos();      // estimated pos BEFORE updating state

    posMs=t.posMs; wallMs=t.wallMs; rate=t.rate; playing=t.on;
    tickAt=performance.now();
    ledEl.classList.toggle('on', playing);

    if (!playing) { clearTimeout(beatTimer); return; }

    const seeked = Math.abs(estPos() - oldEst) > 150;
    if (!wasPlaying || seeked || rate !== oldRate) {
      restart();                      // start fresh or recover from seek
    }
    // else: let the running setTimeout fire naturally -- no jitter
  };

  if (lastGrid) onGrid(lastGrid);     // beats that arrived before the widget

  // Legacy player: the same data, posted from the iframe
  window.addEventListener('message', e => {
    if (e.origin !== 'https://studio1.moises.ai') return;
    const d = e.data; if (!d) return;
    if (d.type==='mvc-status') infEl.textContent = d.msg;
    if (d.type==='mvc-beats')  onGrid({ beats:d.beats, nums:null, top:0 });
    if (d.type==='mvc-tick')
      onTick({ posMs:d.posMs, wallMs:performance.now(), on:d.on, rate:d.rate||1 });
  });
}

// Typical tempo: the average over the middle half of the beat gaps, as beat
// times are rounded too coarsely for a plain median to land on the right BPM.
function gridBpm(b) {
  const gaps = b.slice(1).map((t,i)=>t-b[i]).filter(g=>g>0).sort((x,y)=>x-y);
  const mid  = gaps.slice(gaps.length>>2, Math.ceil(gaps.length*.75));
  if (!mid.length) return null;
  return Math.round(60000 * mid.length / mid.reduce((x,y)=>x+y));
}

if (document.readyState==='loading') document.addEventListener('DOMContentLoaded', init);
else init();

})();
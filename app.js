'use strict';
const {FS, NCH, SCALE, FULL_SCALE_UV, BlinkBand, BlinkCounter, learnProfile, judgeCues, GapFiller, PacketParser, median} = Octo;
const $ = id => document.getElementById(id);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const now = () => performance.now();
const EEG_SVC = '4fafc201-1fb5-459e-8fcc-c5c9c331914b', EEG_CHR = 'beb5483e-36e1-4688-b7f5-ea07361b26a8';
const CAR_SVC = '7b1d0001-5a3e-4c62-9f0b-2c6a51e0ca12', CAR_CHR = '7b1d0002-5a3e-4c62-9f0b-2c6a51e0ca12';
const ARROW = {FORWARD: '↑', RIGHT: '→', LEFT: '←'}, WORD = {FORWARD: 'Forward', RIGHT: 'Right', LEFT: 'Left'};
const OP = {STOP: 0, FORWARD: 1, RIGHT: 2, LEFT: 3, ALIVE: 9};

// ---------- storage: this phone only ----------
const store = {
  get(k, d) { try { return JSON.parse(localStorage.getItem('blinkcar.' + k)) ?? d; } catch (_) { return d; } },
  set(k, v) { try { localStorage.setItem('blinkcar.' + k, JSON.stringify(v)); } catch (_) {} },
};
const DEFAULTS = {hi: 50, single: 0, dur: 600, pow: 60};
let cfg = Object.assign({}, DEFAULTS, store.get('settings', {}));
let profile = null;                                   // set by calibration; deliberately not reused after a reload

function notice(t) { $('notice').textContent = t || ''; $('notice').hidden = !t; }

// ---------- incoming signal ----------
let band, det = null, lastDataAt = 0, longestGap = 0, streaming = false, demo = null;
let rec = null;                                       // {Y, raw, ctr, mark, fill} while calibrating or practising
let marker = 0, onCommand = null;
const TR = FS * 5;                                    // 5 s of trace
const trace = Array.from({length: NCH}, () => new Float32Array(TR)), proj = new Float32Array(TR), dots = [];
let tIdx = 0;
const railed = new Array(NCH).fill(0);
const parser = new PacketParser(onSample);

function resetStream() { parser.reset(); band = new BlinkBand(); det = profile ? new BlinkCounter(profile, rules()) : null; longestGap = 0; lastDataAt = 0; trace.forEach(t => t.fill(0)); proj.fill(0); dots.length = 0; filler = new GapFiller(feed); }
function rules() { return {hi_frac: cfg.hi / 100, lo_frac: Math.min(0.25, cfg.hi / 100 * 0.6), single_min_frac: cfg.single / 100}; }
let filler = new GapFiller(feed);
function onSample(v, ctr, gap) {
  filler.push(Array.from(v), ctr, gap);
  if (gap >= 60 && det) { det.reset(); det.lockUntil = det.n + FS / 2; }           // too long a gap to trust a blink count across it
}
function feed(v, ctr, filled) {
  const y = band.step(v, new Float64Array(NCH));
  for (let c = 0; c < NCH; c++) { trace[c][tIdx % TR] = y[c]; if (Math.abs(v[c]) > 0.95 * FULL_SCALE_UV) railed[c]++; }
  if (rec) { rec.Y.push(y); rec.raw.push(v); rec.ctr.push(ctr); rec.mark.push(marker); rec.fill.push(filled ? 1 : 0); }
  if (det) {
    const ev = det.step(y);
    proj[tIdx % TR] = det.x / det.amp;
    if (ev) onEvent(ev);
  }
  tIdx++;
}
function onNotify(e) {
  const dv = e.target.value, t = now();
  if (lastDataAt) longestGap = Math.max(longestGap, t - lastDataAt);
  lastDataAt = t;
  parser.push(new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength));
}

function onEvent(ev) {
  if (ev.type === 'blink') { dots.push(tIdx); $('blinkCount').textContent = `${ev.count} blink${ev.count > 1 ? 's' : ''}…`; return; }
  $('blinkCount').textContent = '';
  if (onCommand) onCommand(ev);
  if (cueRunning) return;
  if (ev.type === 'command') {
    const moved = $('arm').checked ? sendMove(ev.command, 'blink') : false;
    showCommand(ev.command, moved ? WORD[ev.command] : `${WORD[ev.command]} (${ev.blinks} blink${ev.blinks > 1 ? 's' : ''})`);
  } else if (ev.type === 'soft') showText('Blink too soft for forward');
  else showText(`${ev.blinks} blinks, ignored`);
}
let cmdTimer;
function showCommand(c, text) { $('cmd').className = 'hit'; $('arrow').textContent = ARROW[c]; $('cmdText').textContent = text; clearTimeout(cmdTimer); cmdTimer = setTimeout(idleText, 1500); }
function showText(t, cls) { $('cmd').className = cls || 'idle'; $('arrow').textContent = cls === 'stopped' ? '■' : '·'; $('cmdText').textContent = t; clearTimeout(cmdTimer); cmdTimer = setTimeout(idleText, 2000); }
function idleText() { $('cmd').className = 'idle'; $('arrow').textContent = '·'; $('cmdText').textContent = !streaming ? 'Connect the Octopus to start' : !det ? 'Calibrate to see your commands' : $('arm').checked ? 'Blink to drive' : 'Blink to test. The car stays still.'; }

// ---------- Bluetooth ----------
function btProblem() {
  if (navigator.bluetooth) return null;
  return 'This browser can\'t use Bluetooth. On an iPhone, open this page in the Bluefy app.';
}
function keepAwake(on) {
  try { if (navigator.bluetooth && navigator.bluetooth.setScreenDimEnabled) navigator.bluetooth.setScreenDimEnabled(!on); } catch (_) {}
  try { if (on && navigator.wakeLock) navigator.wakeLock.request('screen').catch(() => {}); } catch (_) {}
}
async function openLink(dev, svc, chr, tries) {
  for (let i = 1; ; i++) {
    try {
      if (!dev.gatt.connected) await dev.gatt.connect();
      await sleep(400);
      return await (await dev.gatt.getPrimaryService(svc)).getCharacteristic(chr);
    } catch (err) {
      try { dev.gatt.disconnect(); } catch (_) {}
      if (i >= tries) throw err;
      await sleep(700 * i);
    }
  }
}
function pickFailed(err, what) {
  if (err && (err.name === 'NotFoundError' || /cancel/i.test(err.message || ''))) return;
  notice(`Couldn't connect to the ${what} (${(err && err.message) || err}). Check it is on and not connected to your PC, then try again.`);
}

let eeg = null, eegChr = null, eegWanted = false, eegBusy = false;
function setStreaming(on) {
  streaming = on; $('btnEeg').textContent = on ? 'Disconnect Octopus' : 'Connect Octopus';
  $('btnCal').disabled = !on; refresh(); idleText();
}
async function startEeg() {
  eegBusy = true;
  try {
    chip('chipEeg', 'wait', 'Connecting…');
    if (eegChr) eegChr.removeEventListener('characteristicvaluechanged', onNotify);
    eegChr = await openLink(eeg, EEG_SVC, EEG_CHR, 4);
    resetStream();
    eegChr.addEventListener('characteristicvaluechanged', onNotify);
    await eegChr.startNotifications();
    keepAwake(true); setStreaming(true);
  } finally { eegBusy = false; refresh(); }
}
function eegGone() {
  disarm('Octopus disconnected'); cancelCue(); setStreaming(false);
  if (eegWanted && !eegBusy) startEeg().catch(e => { eegWanted = false; pickFailed(e, 'Octopus'); });
}
$('btnEeg').onclick = async () => {
  if (streaming || eegWanted) { stopDemo(); eegWanted = false; if (eeg && eeg.gatt.connected) eeg.gatt.disconnect(); disarm(); cancelCue(); setStreaming(false); return; }
  notice(btProblem()); if (btProblem()) return;
  try {
    const d = await navigator.bluetooth.requestDevice({filters: [{namePrefix: 'Octopus'}, {namePrefix: 'Octopos'}, {services: [EEG_SVC]}], optionalServices: [EEG_SVC]});
    if (d !== eeg) { eeg = d; eeg.addEventListener('gattserverdisconnected', eegGone); }
    eegWanted = true; await startEeg();
  } catch (err) { eegWanted = false; refresh(); pickFailed(err, 'Octopus'); }
};

// ---------- car link ----------
// Command: 4 bytes [op, power %, time in ms low byte, high byte]. The car stops by itself after the time is up,
// when the link drops, or when it hears nothing for 1.2 s.
let car = null, carChr = null, carBusy = false, carWanted = false, busyUntil = 0, wq = {move: null, stop: false, run: false}, lastWrite = 0, fails = 0;
async function startCar() {
  carBusy = true;
  try { chip('chipCar', 'wait', 'Connecting…'); carChr = await openLink(car, CAR_SVC, CAR_CHR, 4); fails = 0; wq.stop = true; pump(); keepAwake(true); }
  finally { carBusy = false; refresh(); }
}
function carGone() {
  carChr = null; disarm('Car disconnected'); refresh();
  if (carWanted && !carBusy) startCar().catch(e => { carWanted = false; refresh(); pickFailed(e, 'car'); });
}
$('btnCar').onclick = async () => {
  if (carWanted) { carWanted = false; disarm(); wq.move = null; try { if (carChr) await write([OP.STOP, 0, 0, 0]); } catch (_) {} car.gatt.disconnect(); carChr = null; refresh(); return; }
  notice(btProblem()); if (btProblem()) return;
  try {
    const d = await navigator.bluetooth.requestDevice({filters: [{namePrefix: 'BlinkCar'}, {services: [CAR_SVC]}], optionalServices: [CAR_SVC]});
    if (d !== car) { car = d; car.addEventListener('gattserverdisconnected', carGone); }
    carWanted = true; await startCar();
  } catch (err) { carWanted = false; refresh(); pickFailed(err, 'car'); }
};
function write(b) { const u = Uint8Array.from(b); lastWrite = now(); return carChr.writeValueWithResponse ? carChr.writeValueWithResponse(u) : carChr.writeValue(u); }
async function pump() {                               // one write at a time; stop always goes first
  if (wq.run) return; wq.run = true;
  while (carChr && (wq.stop || wq.move || now() - lastWrite > 350)) {
    const stop = wq.stop, mv = stop ? null : wq.move;
    if (mv) wq.move = null;
    try {
      await write(stop ? [OP.STOP, 0, 0, 0] : mv || [OP.ALIVE, 0, 0, 0]);
      if (stop) wq.stop = false; fails = 0;
    } catch (err) {
      if (mv) notice('The car did not get that move.');
      if (++fails === 3) { disarm(); notice('The car stopped answering. Blink control is off.'); }
      await sleep(40);
    }
  }
  wq.run = false;
}
setInterval(() => { if (carChr) pump(); }, 200);
function sendMove(cmd) {
  if (!carChr || now() < busyUntil || wq.stop) return false;
  busyUntil = now() + cfg.dur + 300;
  wq.move = [OP[cmd], cfg.pow, cfg.dur & 255, cfg.dur >> 8]; pump(); return true;
}
function stopCar() { wq.move = null; wq.stop = !!carChr; pump(); }
function disarm(why) { const was = $('arm').checked; $('arm').checked = false; if (was) { stopCar(); if (why) notice(why + '. Blink control is off.'); } refresh(); }
$('stop').onclick = () => { $('arm').checked = false; stopCar(); refresh(); showText('Stopped. Blink control is off.', 'stopped'); };
$('arm').onchange = () => { if ($('arm').checked) { notice(''); if (det) det.reset(); scrollTo(0, 0); } else stopCar(); refresh(); idleText(); };
document.querySelectorAll('[data-m]').forEach(b => b.onclick = () => { if (sendMove(b.dataset.m)) showCommand(b.dataset.m, WORD[b.dataset.m] + ' (test)'); });
document.addEventListener('visibilitychange', () => { if (document.hidden) { disarm('You left the app'); stopCar(); cancelCue(); } else if (streaming) keepAwake(true); });

// ---------- status ----------
function chip(id, cls, text) { $(id).className = 'chip ' + (cls || ''); $(id).querySelector('span').textContent = text; }
function refresh() {
  if (!eegBusy) chip('chipEeg', streaming ? 'on' : '', streaming ? (demo ? 'Simulated' : 'Octopus on') : 'Octopus off');
  if (!carBusy) { chip('chipCar', carChr ? 'on' : '', carChr ? 'Car on' : 'Car off'); $('btnCar').textContent = carWanted ? 'Disconnect car' : 'Connect car'; }
  const ready = streaming && det && carChr;
  $('arm').disabled = !ready; $('btnPractice').disabled = !(streaming && det);
  $('armInfo').textContent = $('arm').checked ? 'On. Your blinks move the car.' : ready ? 'Off. The car ignores your blinks.' : 'Needs ' + [!streaming && 'the Octopus', !det && 'a calibration', !carChr && 'the car'].filter(Boolean).join(', ').replace(/, ([^,]*)$/, ' and $1');
  document.querySelectorAll('[data-m]').forEach(b => b.disabled = !carChr);
}
let rT = now(), rN = 0, stalled = false;
setInterval(() => {
  const t = now(), r = Math.max(0, parser.got - rN) / ((t - rT) / 1000); rT = t; rN = parser.got;
  $('chipRate').querySelector('span').textContent = `${Math.round(streaming ? r : 0)} / 250 per second`;
  if (!streaming) return;
  const tot = parser.got + parser.lost;
  $('sRate').textContent = `${Math.round(r)} of 250`;
  $('sLost').textContent = tot ? `${parser.lost} (${(100 * parser.lost / tot).toFixed(2)}%)` : '–';
  $('sGap').textContent = `${Math.round(longestGap)} ms`;
}, 1000);
setInterval(() => {
  const s = streaming && now() - lastDataAt > 700;
  if (s && !stalled) { if (det) det.reset(); disarm('The signal paused'); showText('No signal from the Octopus'); }
  stalled = s;
}, 200);

// ---------- live drawing ----------
const cv = $('trace'), g = cv.getContext('2d');
function draw() {
  requestAnimationFrame(draw);
  const W = cv.clientWidth, H = cv.clientHeight, d = window.devicePixelRatio || 1;
  if (cv.width !== Math.round(W * d)) { cv.width = Math.round(W * d); cv.height = Math.round(H * d); }
  g.setTransform(d, 0, 0, d, 0, 0); g.clearRect(0, 0, W, H);
  const n = Math.min(tIdx, TR), s0 = tIdx - n, X = i => (TR - tIdx + i) / TR * W;
  $('traceCap').textContent = det ? 'Your blink signal. Dashed line: strength needed.' : 'Live signal, all 16 channels';
  if (det) {
    const Y = v => H - 8 - (Math.max(-0.4, Math.min(1.6, v)) + 0.4) / 2 * (H - 16);
    g.strokeStyle = '#a3b1bc'; g.setLineDash([5, 5]); g.lineWidth = 1; g.beginPath(); g.moveTo(0, Y(cfg.hi / 100)); g.lineTo(W, Y(cfg.hi / 100)); g.stroke(); g.setLineDash([]);
    g.strokeStyle = '#ffc247'; g.lineWidth = 2; g.beginPath();
    for (let i = s0; i < tIdx; i += 3) g.lineTo(X(i), Y(proj[i % TR]));
    g.stroke();
    while (dots.length && dots[0] < tIdx - TR) dots.shift();
    g.fillStyle = '#eef3f6'; for (const k of dots) { g.beginPath(); g.arc(X(k), 8, 4, 0, 7); g.fill(); }
  } else {
    let m = 20; for (let c = 0; c < NCH; c++) for (let i = Math.max(s0, tIdx - TR + 1); i < tIdx; i += 10) m = Math.max(m, Math.abs(trace[c][i % TR]));
    const row = H / NCH; g.lineWidth = 1; g.strokeStyle = '#8fb7d6';
    for (let c = 0; c < NCH; c++) { g.beginPath(); for (let i = s0; i < tIdx; i += 5) g.lineTo(X(i), row * (c + .5) - trace[c][i % TR] / m * row * 1.5); g.stroke(); }
  }
}
requestAnimationFrame(draw);

// ---------- cues ----------
let cueRunning = false, cueStop = false, audio = null;
// iPhones mute web page sounds when the phone is on silent. Asking for "playback" and keeping a silent
// <audio> element running makes the beeps count as media, which plays anyway. Must be called from a tap.
let hush = null;
function silentWav() {
  const n = 4000, v = new DataView(new ArrayBuffer(44 + n * 2)), str = (o, t) => [...t].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  str(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); str(8, 'WAVEfmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, 8000, true); v.setUint32(28, 16000, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); str(36, 'data'); v.setUint32(40, n * 2, true);
  return URL.createObjectURL(new Blob([v.buffer], {type: 'audio/wav'}));
}
function soundOn() {
  try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch (_) {}
  try { if (!hush) { hush = new Audio(silentWav()); hush.loop = true; hush.setAttribute('playsinline', ''); } const p = hush.play(); if (p) p.catch(() => {}); } catch (_) {}
  try { audio = audio || new (window.AudioContext || window.webkitAudioContext)(); return audio.resume().catch(() => {}); } catch (_) { return Promise.resolve(); }
}
function soundOff() { try { if (hush) hush.pause(); } catch (_) {} }
function beep(f = 880, len = 0.15) {
  try {
    if (audio.state !== 'running') audio.resume();
    const o = audio.createOscillator(), a = audio.createGain(), t = audio.currentTime;
    o.frequency.value = f; a.gain.setValueAtTime(0.6, t); a.gain.setValueAtTime(0.6, t + len - 0.02); a.gain.linearRampToValueAtTime(0, t + len);
    o.connect(a); a.connect(audio.destination); o.start(t); o.stop(t + len);
  } catch (_) {}
}
class Cancelled extends Error {}
function cancelCue() { if (cueRunning) cueStop = true; }
$('cueCancel').onclick = cancelCue;
async function cue(code, sec, title, sub, step, go) {
  $('cueScreen').className = go ? 'go' : ''; $('cueTitle').textContent = title; $('cueSub').textContent = sub || ''; $('cueStep').textContent = step || '';
  marker = code; const at = rec.Y.length; if (go) beep();
  const end = now() + sec * 1000; while (now() < end) { if (cueStop) throw new Cancelled(); await sleep(Math.min(50, Math.max(1, end - now()))); }
  return at;
}
async function runCues(fn) {
  if (cueRunning) return;
  disarm(); stopCar(); notice('');
  soundOn();
  cueRunning = true; cueStop = false; rec = {Y: [], raw: [], ctr: [], mark: [], fill: []}; $('cueScreen').hidden = false;
  try { await fn(); }
  catch (e) { if (!(e instanceof Cancelled)) notice(e.message); else notice(streaming ? 'Cancelled.' : 'Stopped because the Octopus disconnected.'); }
  finally { if (rec.Y.length) { sessions.push(rec); $('btnSave').hidden = false; } rec = null; marker = 0; cueRunning = false; onCommand = null; $('cueScreen').hidden = true; soundOff(); refresh(); idleText(); }
}
const sessions = [];

$('btnCal').onclick = () => runCues(async () => {
  const oldDet = det, lost0 = parser.lost, got0 = parser.got; det = null; railed.fill(0);
  try {
    await cue(51, 4, 'Get comfortable', 'Look at the phone and relax your face.');
    const nat0 = await cue(50, 20, 'Look around', 'Blink as you normally would. This shows the app which blinks to ignore.');
    const nat1 = rec.Y.length, cues = [], NEED = 6, MAX = 16;
    const deadNow = () => railed.map((n, c) => n > 0.05 * rec.Y.length ? c : -1).filter(c => c >= 0);
    const SAY = {good: 'Good blink', none: 'No clear blink seen', moving: 'Too much movement', odd: 'Different from the others'};
    const TIP = {good: '', none: 'Press the board closer to your skin.', moving: 'Hold still.', odd: 'Keep each blink the same.'};
    let j = {status: [], good: []}, got = 0;
    while (got < NEED || j.status[j.status.length - 1] !== 'good') {
      const last4 = j.status.slice(-4);
      if (cues.length >= MAX || (last4.length === 4 && last4.every(s => s === 'none'))) break;
      await cue(51, 1.5, 'Get ready', 'One firm blink on the beep', `${got} of ${NEED} good blinks`);
      cues.push(await cue(52, 2.5, 'Blink once', '', `${got} of ${NEED} good blinks`, true));
      j = judgeCues(rec.Y, cues, deadNow()); got = j.good.length;
      const s = cues.length === 1 && j.status[0] === 'odd' ? 'good' : j.status[j.status.length - 1];
      await cue(51, 2.5 + Math.random(), SAY[s], TIP[s], `${got} of ${NEED} good blinks`);
    }
    const dead = deadNow(), n = {none: 0, moving: 0, odd: 0, good: 0}; j.status.forEach(s => n[s]++);
    if (got < NEED) throw new Error(`Calibration needs ${NEED} good blinks and got ${got} of ${cues.length}. ` + (n.none >= Math.max(n.moving, n.odd) ? 'Most had no clear signal. Tighten the headband so all the pins touch, just above your eyebrows, then try again.' : n.moving >= n.odd ? 'The board was moving. Settle the headband first, then try again without touching it.' : 'The blinks looked different from each other. Try again with the same firm blink each time.'));
    const good = j.good, p = learnProfile(rec.Y, good, dead);
    // replay the recording: how many cues and natural blinks would this calibration see?
    const test = new BlinkCounter(p, rules()); let seen = 0, natural = 0, natPeak = 0, lateEnd = nat1 + FS;
    const inCue = n => good.some(a => n >= a && n < a + 4 * FS);
    rec.Y.forEach((y, n) => { const e = test.step(y); if (n > nat0 + FS && n < nat1) natPeak = Math.max(natPeak, test.x / p.blink_amp); if (!e || e.type !== 'command') return; if (inCue(n)) { if (e.blinks === 1) seen++; } else if (n > nat0 && n < lateEnd) natural++; });
    if (seen < 0.7 * good.length) throw new Error(`The app could count only ${seen} of your ${good.length} good blinks. Try again with quick, firm blinks.`);
    profile = {weights: p.weights, blink_amp: p.blink_amp}; det = new BlinkCounter(profile, rules());
    const lostPct = 100 * (parser.lost - lost0) / Math.max(1, parser.got - got0 + parser.lost - lost0);
    $('calInfo').textContent = `Calibrated: ${seen} of ${good.length} good blinks recognized. Natural blinks in 20 seconds that would have moved the car: ${natural}.` + (dead.length ? ` Left out channel ${dead.map(c => c + 1).join(', ')} (no contact).` : '') + (lostPct > 2 ? ` ${lostPct.toFixed(1)}% of readings were lost, so results may be off.` : '');
    const sug = Math.ceil(natPeak * 1.1 * 20) * 5;
    $('singleHint').textContent = natural && sug <= 80 ? `Your natural blinks reached ${Math.round(natPeak * 100)}% of a firm blink. Try ${sug}% here to ignore them.` : natural ? `Your natural blinks reached ${Math.round(natPeak * 100)}% of a firm blink, so forward will sometimes set itself off.` : 'Makes a single blink count only when it is firm.';
  } finally { if (!det) det = oldDet; }
});

$('btnPractice').onclick = () => runCues(async () => {
  const kinds = [1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3]; for (let i = 11; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [kinds[i], kinds[j]] = [kinds[j], kinds[i]]; }
  const out = {1: [], 2: [], 3: []}, name = {1: 'Blink once', 2: 'Blink twice', 3: 'Blink 3 times'}, code = {1: 62, 2: 65, 3: 66};
  det.reset(); let extra = 0, got = null, open = false;
  onCommand = ev => { if (ev.type === 'soft') return; if (open && got === null) { got = ev.blinks; $('cueSub').textContent = ev.type === 'command' ? `Saw ${ev.blinks}: ${WORD[ev.command].toLowerCase()}` : `Saw ${ev.blinks}`; } else if (ev.type === 'command') extra++; };
  await cue(51, 3, 'Practice', 'Firm, quick blinks on each beep. The car won\'t move.');
  for (let i = 0; i < 12; i++) {
    const k = kinds[i], st = `${i + 1} of 12`;
    await cue(51, 1.5, 'Get ready', name[k] + ' on the beep', st);
    got = null; open = true; await cue(code[k], 4, name[k], '', st, true); open = false;
    out[k].push(got); await cue(51, 1.5, 'Relax', '', st);
  }
  const ok = [1, 2, 3].reduce((s, k) => s + out[k].filter(x => x === k).length, 0);
  $('practiceOut').innerHTML = `<table><tr><th>You did</th><th>Right</th><th>What the app saw</th></tr>` + [1, 2, 3].map(k => `<tr><td>${k} blink${k > 1 ? 's' : ''}</td><td>${out[k].filter(x => x === k).length} of 4</td><td>${out[k].map(x => x === null ? 'none' : x).join(', ')}</td></tr>`).join('') + `</table><p>${ok} of 12 right${extra ? `, plus ${extra} extra move${extra > 1 ? 's' : ''} between cues` : ''}.</p>`;
});

// ---------- save recording (same columns as the PC app, so blink_counter.py can read it) ----------
$('btnSave').onclick = async () => {
  const rows = ['t_ms,counter,' + Array.from({length: NCH}, (_, c) => `ch${c + 1}_uV`).join(',') + ',marker,filled']; let n = 0;
  for (const s of sessions) for (let i = 0; i < s.raw.length; i++) rows.push((n++ * 4) + ',' + s.ctr[i] + ',' + Array.from(s.raw[i], x => x.toFixed(2)).join(',') + ',' + s.mark[i] + ',' + s.fill[i]);
  const file = new File([rows.join('\n')], `octopus16_phone_${new Date().toISOString().replace(/[:.]/g, '-')}.csv`, {type: 'text/csv'});
  try { if (navigator.canShare && navigator.canShare({files: [file]})) { await navigator.share({files: [file]}); return; } } catch (e) { if (e.name === 'AbortError') return; }
  const a = document.createElement('a'); a.href = URL.createObjectURL(file); a.download = file.name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 30000);
};

// ---------- settings ----------
function showCfg() {
  $('setHi').value = cfg.hi; $('setSingle').value = cfg.single; $('setDur').value = cfg.dur; $('setPow').value = cfg.pow;
  $('oHi').textContent = cfg.hi + '%'; $('oSingle').textContent = cfg.single > cfg.hi ? cfg.single + '%' : 'off'; $('oDur').textContent = (cfg.dur / 1000).toFixed(1) + ' s'; $('oPow').textContent = cfg.pow + '%';
  if (det) Object.assign(det.r, rules());
}
for (const [id, k] of [['setHi', 'hi'], ['setSingle', 'single'], ['setDur', 'dur'], ['setPow', 'pow']]) $(id).oninput = () => { cfg[k] = +$(id).value; store.set('settings', cfg); showCfg(); };
$('btnSound').onclick = async () => { await soundOn(); beep(); setTimeout(() => { if (!cueRunning) soundOff(); }, 600); };
$('btnReset').onclick = () => { cfg = Object.assign({}, DEFAULTS); store.set('settings', cfg); showCfg(); };

// ---------- simulated board: goes through the same packet parser ----------
const SIM_W = [.07, .1, -.09, -.19, -.15, -.05, .16, .6, .17, -.17, -.6, -.18, .02, -.07, -.1, -.22];
function simBlink(count, size = 1) { if (demo) for (let i = 0; i < count; i++) demo.q.push({at: demo.n + 20 + i * 110, a: 3200 * size * (0.9 + Math.random() * 0.2)}); }
function startDemo() {
  notice(''); resetStream(); demo = {n: 0, t: now(), q: [], w: new Array(NCH).fill(0)};
  demo.timer = setInterval(() => {
    const due = Math.floor((now() - demo.t) / 4), pkts = []; if (due - demo.n > 500) { demo.t = now() - demo.n * 4; return; }
    while (demo.n < due) {
      const k = demo.n++, p = new Uint8Array(51); p[0] = 0xA0; p[1] = k & 255; p[50] = 0xC0;
      if (demo.skip > 0) { demo.skip--; continue; } if (Math.random() < 0.003) demo.skip = 1 + Math.floor(Math.random() * 10);   // like the real link
      const hum = 2500 * Math.sin(2 * Math.PI * 60 * k / FS);
      let b = 0; for (const s of demo.q) { const u = (k - s.at) / 80; if (u > 0 && u < 1) b += s.a * Math.sin(Math.PI * u) ** 2; }
      for (let c = 0; c < NCH; c++) { demo.w[c] = demo.w[c] * .995 + (Math.random() - .5) * 8; const r = Math.round((15000 + c * 400 + demo.w[c] + (Math.random() - .5) * 20 + hum * (c % 5 - 2) / 2 + b * SIM_W[c]) / SCALE) & 0xFFFFFF; p[2 + c * 3] = r >> 16; p[3 + c * 3] = (r >> 8) & 255; p[4 + c * 3] = r & 255; }
      pkts.push(...p);
    }
    demo.q = demo.q.filter(s => demo.n - s.at < 100);
    if (pkts.length) onNotify({target: {value: new DataView(Uint8Array.from(pkts).buffer)}});
  }, 20);
  lastDataAt = now(); $('demoPad').hidden = false; $('btnDemo').hidden = true; setStreaming(true);
}
function stopDemo() { if (!demo) return; clearInterval(demo.timer); demo = null; profile = null; det = null; $('demoPad').hidden = true; $('btnDemo').hidden = false; $('calInfo').textContent = 'Calibrate each time you put the board on. It takes 1 to 2 minutes.'; }
$('btnDemo').onclick = () => { if (!streaming && !eegWanted) startDemo(); };
document.querySelectorAll('[data-b]').forEach(b => b.onclick = () => simBlink(+b.dataset.b));
// In the simulation, cues blink by themselves so calibration and practice can be tried.
new MutationObserver(() => { if (demo && cueRunning && $('cueScreen').className === 'go') { const k = {52: 1, 62: 1, 65: 2, 66: 3}; setTimeout(() => simBlink(k[marker] || 0), 250); } }).observe($('cueScreen'), {attributes: true, attributeFilter: ['class']});

showCfg(); refresh(); idleText(); notice(btProblem());

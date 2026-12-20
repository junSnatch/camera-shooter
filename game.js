(() => {
'use strict';

/* ================= 設定 ================= */
const WEAPONS = {
  handgun: { name: 'ハンドガン',   dmg: 25, mag: 12, cooldown: 300,  maxZoom: 2, wide: false },
  rifle:   { name: 'ライフル',     dmg: 40, mag: 5,  cooldown: 1100, maxZoom: 4, wide: false },
  shotgun: { name: 'ショットガン', dmg: 60, mag: 2,  cooldown: 700,  maxZoom: 2, wide: true  },
};
const MAX_LIFE = 100;
const RELOAD_MS = 2000;
const ATTACK_MIN_MS = 4000;      // 敵の反撃の間隔（最短）
const ATTACK_MAX_MS = 8000;      // 敵の反撃の間隔（最長）
const ATTACK_HIT_RATE = 0.7;     // 反撃が当たる確率
const ATTACK_DAMAGES = [10, 15, 20];
const DETECT_MIN_SCORE = 0.5;    // 人として扱う信頼度
const WIDE_RATIO = 0.13;         // ショットガンの当たり判定半径（画面の短辺に対する割合）

/* ================= 要素 ================= */
const $ = (id) => document.getElementById(id);
const video = $('cam'), canvas = $('fx'), ctx = canvas.getContext('2d');
const crosshair = $('crosshair'), floats = $('floats');
const el = {
  lifeNow: $('lifeNow'), lifeFill: $('lifeFill'), score: $('score'), scoreNow: $('scoreNow'),
  status: $('status'), hitMsg: $('hitMsg'), damageEdge: $('damageEdge'), muzzle: $('muzzle'),
  ammo: $('ammo'), ammoText: $('ammoText'), ammoNow: $('ammoNow'), ammoMax: $('ammoMax'), reloadFill: $('reloadFill'),
  fire: $('fire'), startScreen: $('startScreen'), startBtn: $('startBtn'), startError: $('startError'),
  demoBtn: $('demoBtn'), overScreen: $('overScreen'), finalScore: $('finalScore'), retryBtn: $('retryBtn'),
};
const weaponBtns = [...document.querySelectorAll('.wbtn')];
const zoomBtns = [...document.querySelectorAll('.zbtn')];

/* ================= 状態 ================= */
const S = {
  running: false, life: MAX_LIFE, total: 0,
  weapon: 'handgun', ammo: {}, reloadUntil: {}, lastShot: 0,
  zoom: 1, people: [], demo: false, nextAttack: 0,
  model: null, detecting: false,
};
let W = 0, H = 0, dpr = 1;

const rand = (a, b) => a + Math.random() * (b - a);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
const vibrate = (p) => { try { navigator.vibrate && navigator.vibrate(p); } catch (_) {} };

function resize() {
  dpr = Math.min(window.devicePixelRatio || 1, 2);
  W = window.innerWidth; H = window.innerHeight;
  canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
  canvas.style.width = W + 'px'; canvas.style.height = H + 'px';
  crosshair.style.setProperty('--wide', Math.round(Math.min(W, H) * WIDE_RATIO * 2) + 'px');
}
window.addEventListener('resize', resize);
resize();

/* ================= 効果音（WebAudio で生成） ================= */
let ac = null;
function initAudio() {
  try {
    ac = ac || new (window.AudioContext || window.webkitAudioContext)();
    if (ac.state === 'suspended') ac.resume();
  } catch (_) { ac = null; }
}
function noise(dur, vol, freq) {
  if (!ac) return;
  const len = Math.floor(ac.sampleRate * dur);
  const buf = ac.createBuffer(1, len, ac.sampleRate);
  const d = buf.getChannelData(0);
  for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, 2.2);
  const src = ac.createBufferSource(); src.buffer = buf;
  const f = ac.createBiquadFilter(); f.type = 'lowpass'; f.frequency.value = freq;
  const g = ac.createGain(); g.gain.value = vol;
  src.connect(f).connect(g).connect(ac.destination);
  src.start();
}
function tone(freq, dur, vol, type = 'square', toFreq = freq) {
  if (!ac) return;
  const o = ac.createOscillator(), g = ac.createGain(), t = ac.currentTime;
  o.type = type;
  o.frequency.setValueAtTime(freq, t);
  o.frequency.exponentialRampToValueAtTime(Math.max(1, toFreq), t + dur);
  g.gain.setValueAtTime(vol, t);
  g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  o.connect(g).connect(ac.destination);
  o.start(t); o.stop(t + dur);
}
const sfx = {
  shot(w) {
    if (w === 'handgun') noise(0.14, 0.6, 3200);
    else if (w === 'rifle') { noise(0.4, 0.8, 1800); tone(160, 0.2, 0.25, 'sawtooth', 50); }
    else { noise(0.5, 1.0, 1100); tone(110, 0.25, 0.3, 'sawtooth', 40); }
  },
  hit() { tone(1100, 0.07, 0.12, 'square', 1500); },
  hurt() { tone(220, 0.35, 0.35, 'sawtooth', 60); },
  empty() { tone(900, 0.04, 0.08, 'square', 700); },
  reload() { tone(500, 0.05, 0.1); setTimeout(() => tone(700, 0.06, 0.1), 120); },
};

/* ================= カメラ・AIモデル ================= */
async function startCamera() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    const e = new Error('nosupport'); e.name = 'NoSupport'; throw e;
  }
  const stream = await navigator.mediaDevices.getUserMedia({
    video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
    audio: false,
  });
  video.srcObject = stream;
  await video.play();
}
function cameraErrorText(e) {
  if (e.name === 'NoSupport') return 'このブラウザではカメラが使えません。HTTPS（https://〜）のページで開いてください。';
  if (e.name === 'NotAllowedError' || e.name === 'SecurityError') return 'カメラの使用が許可されませんでした。ブラウザの設定でカメラを許可してから、もう一度お試しください。';
  if (e.name === 'NotFoundError' || e.name === 'OverconstrainedError') return 'カメラが見つかりませんでした。';
  if (e.name === 'NotReadableError') return 'カメラを開けませんでした。ほかのアプリがカメラを使っていないか確認してください。';
  return 'カメラを起動できませんでした（' + (e.name || e.message) + '）。';
}

async function loadModel() {
  if (S.model) return;
  if (typeof cocoSsd === 'undefined') throw new Error('cocoSsd not loaded');
  S.model = await cocoSsd.load({ base: 'lite_mobilenet_v2' });
}

// 動画の座標（object-fit: cover）→ 画面の座標（ズーム前）
function videoBoxToBase(b) {
  const vw = video.videoWidth, vh = video.videoHeight;
  const s = Math.max(W / vw, H / vh);
  const ox = (W - vw * s) / 2, oy = (H - vh * s) / 2;
  return { x: b[0] * s + ox, y: b[1] * s + oy, w: b[2] * s, h: b[3] * s };
}
// ズーム前の座標 → 画面に見えている座標（画面中央を基準に拡大）
function toScreen(b) {
  const z = S.zoom;
  return { x: (b.x - W / 2) * z + W / 2, y: (b.y - H / 2) * z + H / 2, w: b.w * z, h: b.h * z };
}

async function detectLoop() {
  if (S.detecting) return;
  S.detecting = true;
  while (S.detecting) {
    if (S.model && !S.demo && video.readyState >= 2 && video.videoWidth) {
      try {
        const preds = await S.model.detect(video, 10, DETECT_MIN_SCORE);
        S.people = preds
          .filter((p) => p.class === 'person')
          .map((p) => ({ box: videoBoxToBase(p.bbox), score: p.score }));
      } catch (err) { console.warn(err); }
    }
    await new Promise((r) => requestAnimationFrame(r));
  }
}

/* ================= デモ（カメラなし） ================= */
function updateDemo(now) {
  const t = now / 1000;
  const h = H * 0.72, w = h * 0.38;
  const cx = W / 2 + Math.sin(t * 0.6) * W * 0.28 + Math.sin(t * 1.7) * W * 0.04;
  const y = H * 0.2 + Math.sin(t * 1.1) * H * 0.03;
  S.people = [{ box: { x: cx - w / 2, y, w, h }, score: 0.88 + Math.sin(t * 3) * 0.06 }];
}
function drawDemoScene() {
  const z = S.zoom;
  ctx.save();
  ctx.translate(W / 2, H / 2); ctx.scale(z, z); ctx.translate(-W / 2, -H / 2);
  ctx.fillStyle = '#5c636b'; ctx.fillRect(-W, -H, W * 3, H * 1.62 + H);
  ctx.fillStyle = '#3d4146'; ctx.fillRect(-W, H * 0.62, W * 3, H * 2);
  ctx.fillStyle = '#7d8892'; ctx.strokeStyle = '#4a5056'; ctx.lineWidth = 4;
  [[0.06, 0.12, 0.16, 0.34], [0.76, 0.1, 0.14, 0.3]].forEach(([x, y, w, h]) => {
    ctx.fillRect(x * W, y * H, w * W, h * H); ctx.strokeRect(x * W, y * H, w * W, h * H);
  });
  const b = S.people[0].box;
  ctx.fillStyle = '#25282c';
  const cx = b.x + b.w / 2;
  ctx.beginPath(); ctx.arc(cx, b.y + b.h * 0.1, b.w * 0.22, 0, Math.PI * 2); ctx.fill();
  roundRect(b.x + b.w * 0.08, b.y + b.h * 0.21, b.w * 0.84, b.h * 0.46, b.w * 0.2); ctx.fill();
  ctx.fillRect(b.x + b.w * 0.2, b.y + b.h * 0.64, b.w * 0.25, b.h * 0.36);
  ctx.fillRect(b.x + b.w * 0.55, b.y + b.h * 0.64, b.w * 0.25, b.h * 0.36);
  ctx.restore();
}
function roundRect(x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y); ctx.lineTo(x + w - r, y); ctx.quadraticCurveTo(x + w, y, x + w, y + r);
  ctx.lineTo(x + w, y + h); ctx.lineTo(x, y + h); ctx.lineTo(x, y + r); ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

/* ================= 当たり判定・描画 ================= */
function hitRadius() { return WEAPONS[S.weapon].wide ? Math.min(W, H) * WIDE_RATIO : 0; }
function isOnTarget(b) {
  const cx = W / 2, cy = H / 2, r = hitRadius();
  const nx = clamp(cx, b.x, b.x + b.w), ny = clamp(cy, b.y, b.y + b.h);
  return Math.hypot(cx - nx, cy - ny) <= r;
}
function drawBox(b, score, locked) {
  ctx.lineWidth = locked ? 4 : 3;
  ctx.strokeStyle = '#ff3b30';
  if (locked) { ctx.fillStyle = 'rgba(255,59,48,0.12)'; ctx.fillRect(b.x, b.y, b.w, b.h); }
  ctx.strokeRect(b.x, b.y, b.w, b.h);
  const label = 'プレイヤー検出 ' + Math.round(score * 100) + '%';
  ctx.font = '600 14px -apple-system, "Hiragino Sans", "Noto Sans JP", sans-serif';
  const tw = ctx.measureText(label).width + 12, th = 22;
  let ly = b.y - th; if (ly < 0) ly = Math.max(0, b.y);
  const lx = clamp(b.x - 1.5, 0, W - tw);
  ctx.fillStyle = '#ff3b30'; ctx.fillRect(lx, ly, tw, th);
  ctx.fillStyle = '#fff'; ctx.textBaseline = 'middle'; ctx.fillText(label, lx + 6, ly + th / 2 + 1);
}

/* ================= ゲーム処理 ================= */
function fire() {
  if (!S.running) return;
  initAudio();
  const k = S.weapon, w = WEAPONS[k], now = performance.now();
  el.fire.classList.add('down'); setTimeout(() => el.fire.classList.remove('down'), 90);
  if (S.reloadUntil[k]) { sfx.empty(); return; }
  if (now - S.lastShot < w.cooldown) return;
  S.lastShot = now;
  S.ammo[k]--;
  sfx.shot(k);
  vibrate(25);
  restartAnim(crosshair, 'kick');
  restartAnim(el.muzzle, 'flash');

  let best = null;
  for (const p of S.people) {
    const b = toScreen(p.box);
    if (isOnTarget(b) && (!best || p.score > best.score)) best = { score: p.score, b };
  }
  if (best) {
    S.total += w.dmg;
    // 当たった場所：照準の位置（ショットガンは枠の中の照準に近い点）
    const hx = clamp(W / 2, best.b.x, best.b.x + best.b.w);
    const hy = clamp(H / 2, best.b.y, best.b.y + best.b.h);
    spawnFloat('-' + w.dmg, hx + rand(-18, 18), hy + rand(-14, 6), w.dmg >= 40 ? 'big' : '');
    sfx.hit();
    el.scoreNow.textContent = S.total.toLocaleString();
    restartAnim(el.score, 'bump');
  } else {
    spawnFloat('MISS', W / 2 + rand(-10, 10), H / 2 - 40, 'miss');
  }
  if (S.ammo[k] <= 0) startReload(k, now);
}

function startReload(k, now) {
  S.reloadUntil[k] = now + RELOAD_MS;
  sfx.reload();
}
function updateReload(now) {
  for (const k of Object.keys(S.reloadUntil)) {
    if (now >= S.reloadUntil[k]) {
      delete S.reloadUntil[k];
      S.ammo[k] = WEAPONS[k].mag;
      if (k === S.weapon) sfx.reload();
    }
  }
}

function updateAttack(now) {
  if (!S.nextAttack) { S.nextAttack = now + rand(ATTACK_MIN_MS, ATTACK_MAX_MS); return; }
  if (now < S.nextAttack) return;
  S.nextAttack = now + rand(ATTACK_MIN_MS, ATTACK_MAX_MS);
  if (Math.random() > ATTACK_HIT_RATE) { showHitMsg('敵の攻撃をかわした！', true); return; }
  takeDamage(pick(ATTACK_DAMAGES));
}
function takeDamage(d) {
  S.life = Math.max(0, S.life - d);
  updateLife();
  restartAnim(el.damageEdge, 'flash');
  showHitMsg('被弾！ -' + d, false);
  vibrate([160, 60, 160]);
  sfx.hurt();
  if (S.life <= 0) gameOver();
}

function gameOver() {
  S.running = false;
  vibrate(500);
  el.finalScore.textContent = S.total.toLocaleString();
  setTimeout(() => el.overScreen.classList.remove('hidden'), 700);
}

function resetGame() {
  S.life = MAX_LIFE; S.total = 0; S.lastShot = 0; S.nextAttack = 0;
  S.reloadUntil = {};
  for (const k of Object.keys(WEAPONS)) S.ammo[k] = WEAPONS[k].mag;
  setWeapon('handgun'); setZoom(1);
  updateLife();
  el.scoreNow.textContent = '0';
  floats.innerHTML = '';
}
function beginGame() {
  resetGame();
  el.overScreen.classList.add('hidden');
  el.startScreen.classList.add('hidden');
  S.running = true;
}

/* ================= UI ================= */
function restartAnim(node, cls) {
  node.classList.remove(cls); void node.offsetWidth; node.classList.add(cls);
}
function spawnFloat(text, x, y, cls) {
  const d = document.createElement('div');
  d.className = 'float ' + (cls || '');
  d.textContent = text;
  d.style.left = x + 'px'; d.style.top = y + 'px';
  floats.appendChild(d);
  setTimeout(() => d.remove(), 950);
}
function showHitMsg(text, dodge) {
  el.hitMsg.textContent = text;
  el.hitMsg.classList.toggle('dodge', dodge);
  restartAnim(el.hitMsg, 'show');
}
function setStatus(text) {
  el.status.textContent = text;
  el.status.classList.toggle('hidden', !text);
}
function updateLife() {
  el.lifeNow.textContent = S.life;
  el.lifeFill.style.width = (S.life / MAX_LIFE * 100) + '%';
  el.lifeFill.style.backgroundColor = S.life > 60 ? '#30d158' : S.life > 30 ? '#ff9f0a' : '#ff3b30';
}
function updateAmmoUI(now) {
  const k = S.weapon, until = S.reloadUntil[k];
  if (until) {
    el.ammoText.textContent = 'リロード中…';
    el.reloadFill.style.width = (clamp(1 - (until - now) / RELOAD_MS, 0, 1) * 100) + '%';
  } else if (el.ammoText.firstChild && el.ammoText.textContent.startsWith('リロード')) {
    el.ammoText.innerHTML = '弾 <b id="ammoNow"></b> / <span id="ammoMax"></span>';
    el.ammoNow = $('ammoNow'); el.ammoMax = $('ammoMax');
  }
  if (!until) {
    el.ammoNow.textContent = S.ammo[k];
    el.ammoMax.textContent = WEAPONS[k].mag;
  }
  el.ammo.classList.toggle('reloading', !!until);
  el.ammo.classList.toggle('empty', !!until);
  el.fire.classList.toggle('wait', !!until || now - S.lastShot < WEAPONS[k].cooldown);
}
function setWeapon(k) {
  S.weapon = k;
  weaponBtns.forEach((b) => b.classList.toggle('on', b.dataset.w === k));
  crosshair.classList.toggle('wide', WEAPONS[k].wide);
  if (S.zoom > WEAPONS[k].maxZoom) setZoom(WEAPONS[k].maxZoom);
  zoomBtns.forEach((b) => b.classList.toggle('off', +b.dataset.z > WEAPONS[k].maxZoom));
}
function setZoom(z) {
  if (z > WEAPONS[S.weapon].maxZoom) {
    showHitMsg('x' + z + ' はライフル専用', true);
    return;
  }
  S.zoom = z;
  video.style.transform = 'scale(' + z + ')';
  zoomBtns.forEach((b) => b.classList.toggle('on', +b.dataset.z === z));
}

/* ================= メインループ ================= */
function frame(now) {
  requestAnimationFrame(frame);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);
  if (S.demo) { updateDemo(now); drawDemoScene(); }
  let locked = false;
  for (const p of S.people) {
    const b = toScreen(p.box);
    const on = isOnTarget(b);
    if (on) locked = true;
    drawBox(b, p.score, on);
  }
  crosshair.classList.toggle('lock', locked);
  if (S.running) {
    updateReload(now);
    updateAttack(now);
  }
  updateAmmoUI(now);
}

/* ================= 入力 ================= */
function tryFullscreenLandscape() {
  const de = document.documentElement;
  const req = de.requestFullscreen || de.webkitRequestFullscreen;
  if (!req) return;
  try {
    Promise.resolve(req.call(de))
      .then(() => screen.orientation && screen.orientation.lock && screen.orientation.lock('landscape'))
      .catch(() => {});
  } catch (_) {}
}

el.fire.addEventListener('pointerdown', (e) => { e.preventDefault(); fire(); });
weaponBtns.forEach((b) => b.addEventListener('pointerdown', (e) => { e.preventDefault(); setWeapon(b.dataset.w); }));
zoomBtns.forEach((b) => b.addEventListener('pointerdown', (e) => { e.preventDefault(); setZoom(+b.dataset.z); }));
document.addEventListener('contextmenu', (e) => e.preventDefault());
document.addEventListener('keydown', (e) => {   // PCで試すとき用
  if (e.code === 'Space') { e.preventDefault(); fire(); }
  if (e.key === '1') setWeapon('handgun');
  if (e.key === '2') setWeapon('rifle');
  if (e.key === '3') setWeapon('shotgun');
  if (e.key === 'z') { const zs = [1, 2, 4]; setZoom(zs[(zs.indexOf(S.zoom) + 1) % 3] > WEAPONS[S.weapon].maxZoom ? 1 : zs[(zs.indexOf(S.zoom) + 1) % 3]); }
});

el.startBtn.addEventListener('click', async () => {
  el.startBtn.disabled = true;
  el.startError.textContent = '';
  initAudio();
  tryFullscreenLandscape();
  try {
    await startCamera();
  } catch (e) {
    el.startError.textContent = cameraErrorText(e);
    el.demoBtn.hidden = false;
    el.startBtn.disabled = false;
    return;
  }
  S.demo = false;
  video.hidden = false;
  el.startScreen.classList.add('hidden');
  resetGame();
  setStatus('AIモデルを読み込み中…');
  try {
    await loadModel();
  } catch (e) {
    console.error(e);
    setStatus('AIモデルを読み込めませんでした。通信環境を確認してページを再読み込みしてください。');
    return;
  }
  setStatus('');
  detectLoop();
  beginGame();
});

el.demoBtn.addEventListener('click', () => {
  S.demo = true;
  video.hidden = true;
  initAudio();
  tryFullscreenLandscape();
  beginGame();
});

el.retryBtn.addEventListener('click', () => { initAudio(); beginGame(); });

resetGame();
requestAnimationFrame(frame);
})();

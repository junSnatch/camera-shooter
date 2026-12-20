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
const ATTACK_MIN_MS = 4000;      // ひとりモード：敵の反撃の間隔（最短）
const ATTACK_MAX_MS = 8000;      // ひとりモード：敵の反撃の間隔（最長）
const ATTACK_HIT_RATE = 0.7;     // ひとりモード：反撃が当たる確率
const ATTACK_DAMAGES = [10, 15, 20];
const DETECT_MIN_SCORE = 0.5;    // 人として扱う信頼度
const WIDE_RATIO = 0.13;         // ショットガンの当たり判定半径（画面の短辺に対する割合）
const PEER_PREFIX = 'camshoot-v1-'; // 対戦の部屋ID（PeerJS）の頭につける文字

/* ================= 要素 ================= */
const $ = (id) => document.getElementById(id);
const video = $('cam'), canvas = $('fx'), ctx = canvas.getContext('2d');
const crosshair = $('crosshair'), floats = $('floats');
const el = {
  lifeNow: $('lifeNow'), lifeFill: $('lifeFill'), score: $('score'), scoreNow: $('scoreNow'),
  opp: $('opp'), oppNow: $('oppNow'), oppFill: $('oppFill'),
  status: $('status'), hitMsg: $('hitMsg'), damageEdge: $('damageEdge'), muzzle: $('muzzle'),
  ammo: $('ammo'), ammoText: $('ammoText'), ammoNow: $('ammoNow'), ammoMax: $('ammoMax'), reloadFill: $('reloadFill'),
  fire: $('fire'), countdown: $('countdown'),
  startScreen: $('startScreen'), soloBtn: $('soloBtn'), versusBtn: $('versusBtn'),
  startError: $('startError'), demoBtn: $('demoBtn'),
  lobbyScreen: $('lobbyScreen'), lobbyChoose: $('lobbyChoose'), lobbyWait: $('lobbyWait'),
  hostBtn: $('hostBtn'), joinBtn: $('joinBtn'), roomCode: $('roomCode'), errLog: $('errLog'),
  lobbyMsg: $('lobbyMsg'), lobbyBack: $('lobbyBack'),
  overScreen: $('overScreen'), overTitle: $('overTitle'), finalScore: $('finalScore'),
  retryBtn: $('retryBtn'), overMsg: $('overMsg'), menuBtn: $('menuBtn'),
};
const weaponBtns = [...document.querySelectorAll('.wbtn')];
const zoomBtns = [...document.querySelectorAll('.zbtn')];

/* ================= 状態 ================= */
const S = {
  mode: 'solo',            // 'solo' | 'versus'
  running: false, life: MAX_LIFE, total: 0, oppLife: MAX_LIFE,
  weapon: 'handgun', ammo: {}, reloadUntil: {}, lastShot: 0,
  zoom: 1, people: [], demo: false, camReady: false, nextAttack: 0,
  model: null, modelPromise: null, detecting: false,
};
// 対戦の通信の状態
const N = {
  peer: null, conn: null, isHost: false,
  localReady: false, remoteReady: false, wantRematch: false, remoteRematch: false,
};
let W = 0, H = 0, dpr = 1;
let pendingAction = null;     // カメラが使えずデモを選んだあとに続ける処理
let countdownTimers = [];

const rand = (a, b) => a + Math.random() * (b - a);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
const vibrate = (p) => { try { navigator.vibrate && navigator.vibrate(p); } catch (_) {} };
const show = (node, on) => node.classList.toggle('hidden', !on);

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
    buildAudioGraph();
  } catch (_) { ac = null; }
}

/* 銃声用の音の通り道：
   各レイヤー → 歪み（パンチを出す）→ コンプレッサー → スピーカー
                └→ 残響（屋外っぽい反響）→ コンプレッサー */
let noiseBuf = null, dryBus = null, verbBus = null;
function buildAudioGraph() {
  if (!ac || dryBus) return;
  const sr = ac.sampleRate;
  const comp = ac.createDynamicsCompressor();
  comp.threshold.value = -12; comp.knee.value = 6; comp.ratio.value = 10;
  comp.attack.value = 0.001; comp.release.value = 0.12;
  comp.connect(ac.destination);

  // 歪み
  const shaper = ac.createWaveShaper();
  const n = 1024, curve = new Float32Array(n), k = 4;
  for (let i = 0; i < n; i++) { const x = i * 2 / n - 1; curve[i] = (1 + k) * x / (1 + k * Math.abs(x)); }
  shaper.curve = curve;
  dryBus = ac.createGain(); dryBus.gain.value = 0.9;
  dryBus.connect(shaper).connect(comp);

  // 残響（減衰するノイズで作ったインパルス応答）
  const conv = ac.createConvolver();
  const irLen = Math.floor(sr * 1.8), pre = Math.floor(sr * 0.015);
  const ir = ac.createBuffer(2, irLen, sr);
  for (let ch = 0; ch < 2; ch++) {
    const d = ir.getChannelData(ch);
    for (let i = pre; i < irLen; i++) {
      const t = (i - pre) / (irLen - pre);
      d[i] = (Math.random() * 2 - 1) * Math.pow(1 - t, 3.5) * 0.6;
    }
  }
  conv.buffer = ir;
  const verbOut = ac.createGain(); verbOut.gain.value = 0.45;
  const verbLp = ac.createBiquadFilter(); verbLp.type = 'lowpass'; verbLp.frequency.value = 2600;
  verbBus = ac.createGain();
  verbBus.connect(verbLp).connect(conv).connect(verbOut).connect(comp);

  // 使い回すホワイトノイズ（2秒）
  noiseBuf = ac.createBuffer(1, sr * 2, sr);
  const nd = noiseBuf.getChannelData(0);
  for (let i = 0; i < nd.length; i++) nd[i] = Math.random() * 2 - 1;
}
function route(node, send) {
  node.connect(dryBus);
  if (send > 0) { const s = ac.createGain(); s.gain.value = send; node.connect(s).connect(verbBus); }
}
// フィルターをかけたノイズの短い破裂
function burst(t, { dur, vol, type = 'lowpass', freq, q = 0.7, attack = 0.0015, send = 0.4 }) {
  const src = ac.createBufferSource(); src.buffer = noiseBuf;
  const f = ac.createBiquadFilter(); f.type = type; f.frequency.value = freq; f.Q.value = q;
  const g = ac.createGain();
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(vol, t + attack);
  g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  src.connect(f).connect(g);
  route(g, send);
  src.start(t, Math.random() * 1.5, dur + 0.05);
}
// 胸に響く低音（音程が急降下するサイン波）
function thump(t, { f0, f1, dur, vol, send = 0.3 }) {
  const o = ac.createOscillator(), g = ac.createGain();
  o.type = 'sine';
  o.frequency.setValueAtTime(f0, t);
  o.frequency.exponentialRampToValueAtTime(f1, t + dur * 0.7);
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(vol, t + 0.003);
  g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  o.connect(g);
  route(g, send);
  o.start(t); o.stop(t + dur + 0.05);
}
// 金属の小さな作動音（カチャ）
function click(t, freq, vol, dur = 0.025) {
  burst(t, { dur, vol, type: 'bandpass', freq, q: 5, attack: 0.001, send: 0.08 });
  burst(t + 0.008, { dur: dur * 0.8, vol: vol * 0.6, type: 'bandpass', freq: freq * 1.7, q: 8, attack: 0.001, send: 0.05 });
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
  // 銃声 = 鋭い破裂音 + 発射音の本体 + 低音の衝撃 + 残響 + 作動音
  shot(w) {
    if (!dryBus) return;
    const t = ac.currentTime + 0.005;
    if (w === 'handgun') {
      burst(t, { dur: 0.03, vol: 1.3, type: 'highpass', freq: 2800, send: 0.3 });
      burst(t, { dur: 0.13, vol: 1.1, freq: 2600, q: 1, send: 0.6 });
      thump(t, { f0: 190, f1: 55, dur: 0.13, vol: 1.0 });
      click(t + 0.045, 3800, 0.25);              // スライドが戻る音
    } else if (w === 'rifle') {
      burst(t, { dur: 0.045, vol: 1.5, type: 'highpass', freq: 3200, send: 0.4 });
      burst(t, { dur: 0.38, vol: 1.3, freq: 1700, q: 1, send: 1.0 });
      thump(t, { f0: 140, f1: 35, dur: 0.3, vol: 1.3, send: 0.5 });
      click(t + 0.55, 2400, 0.4, 0.035);          // ボルトを引く
      click(t + 0.72, 1900, 0.45, 0.04);          // ボルトを戻す
    } else {
      burst(t, { dur: 0.06, vol: 1.4, type: 'highpass', freq: 2000, send: 0.4 });
      burst(t, { dur: 0.5, vol: 1.6, freq: 1000, q: 0.8, send: 1.2 });
      thump(t, { f0: 100, f1: 30, dur: 0.38, vol: 1.5, send: 0.6 });
      click(t + 0.34, 1400, 0.5, 0.05);           // ポンプを引く
      click(t + 0.5, 2100, 0.5, 0.045);           // ポンプを戻す
    }
  },
  hit() { tone(1100, 0.07, 0.12, 'square', 1500); },
  // 撃たれた = 少し遠くの銃声 + 体に当たる鈍い音
  hurt() {
    if (!dryBus) return;
    const t = ac.currentTime + 0.005;
    burst(t, { dur: 0.25, vol: 0.6, freq: 900, send: 1.4 });
    thump(t + 0.06, { f0: 110, f1: 40, dur: 0.25, vol: 1.3, send: 0.2 });
    burst(t + 0.06, { dur: 0.08, vol: 0.7, freq: 500, send: 0.1 });
  },
  empty() { if (dryBus) click(ac.currentTime + 0.005, 3000, 0.35, 0.02); },   // 弾切れのカチッ
  reload() {
    if (!dryBus) return;
    const t = ac.currentTime + 0.005;
    click(t, 1600, 0.4, 0.04);                    // マガジンを外す
    click(t + 0.16, 2200, 0.45, 0.035);           // 差し込む
  },
  beep(hi) { tone(hi ? 1320 : 660, hi ? 0.35 : 0.12, 0.15, 'square'); },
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

// カメラを使えるようにする。使えないときは false（デモボタンを出す）
async function prepareCamera() {
  if (S.camReady || S.demo) return true;
  try {
    await startCamera();
    S.camReady = true;
    video.hidden = false;
    return true;
  } catch (e) {
    el.startError.textContent = cameraErrorText(e);
    el.demoBtn.hidden = false;
    return false;
  }
}

// AIモデルを読み込む（1回だけ）
function ensureModel() {
  if (S.demo) return Promise.resolve();
  if (!S.modelPromise) {
    setStatus('AIモデルを読み込み中…');
    S.modelPromise = (async () => {
      if (typeof cocoSsd === 'undefined') throw new Error('cocoSsd not loaded');
      S.model = await cocoSsd.load({ base: 'lite_mobilenet_v2' });
      setStatus('');
      detectLoop();
    })().catch((e) => {
      console.error(e);
      S.modelPromise = null;
      setStatus('AIモデルを読み込めませんでした。通信環境を確認してページを再読み込みしてください。');
      throw e;
    });
  }
  return S.modelPromise;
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
    if (S.mode === 'versus') send({ t: 'hit', dmg: w.dmg });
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

// ひとりモードだけ：ランダムな敵の反撃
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
  showHitMsg('撃たれた！ -' + d, false);
  vibrate([160, 60, 160]);
  sfx.hurt();
  if (S.mode === 'versus') send({ t: 'life', life: S.life });
  if (S.life <= 0) {
    if (S.mode === 'versus') { send({ t: 'dead' }); endVersus(false); }
    else gameOver();
  }
}

function gameOver() {
  S.running = false;
  vibrate(500);
  el.overTitle.textContent = 'GAME OVER';
  el.overTitle.className = 'over';
  el.retryBtn.textContent = 'リトライ';
  el.overMsg.textContent = '';
  el.finalScore.textContent = S.total.toLocaleString();
  setTimeout(() => show(el.overScreen, true), 700);
}

function endVersus(win) {
  S.running = false;
  vibrate(win ? [80, 60, 80, 60, 200] : 500);
  el.overTitle.textContent = win ? 'YOU WIN!' : 'YOU LOSE';
  el.overTitle.className = win ? 'win' : 'over';
  el.retryBtn.textContent = '再戦する';
  el.retryBtn.disabled = false;
  el.overMsg.textContent = '';
  el.finalScore.textContent = S.total.toLocaleString();
  N.wantRematch = false;
  setTimeout(() => show(el.overScreen, true), 700);
}

function resetGame() {
  S.life = MAX_LIFE; S.total = 0; S.oppLife = MAX_LIFE; S.lastShot = 0; S.nextAttack = 0;
  S.reloadUntil = {};
  for (const k of Object.keys(WEAPONS)) S.ammo[k] = WEAPONS[k].mag;
  setWeapon('handgun'); setZoom(1);
  updateLife(); updateOpp();
  el.scoreNow.textContent = '0';
  floats.innerHTML = '';
}
function hideScreens() {
  show(el.startScreen, false); show(el.lobbyScreen, false); show(el.overScreen, false);
}
function beginSolo() {
  S.mode = 'solo';
  show(el.opp, false);
  resetGame();
  hideScreens();
  S.running = true;
}
function backToMenu(message) {
  S.running = false;
  S.mode = 'solo';
  cancelCountdown();
  closeNet();
  show(el.opp, false);
  hideScreens();
  show(el.startScreen, true);
  el.startError.textContent = message || '';
}

/* ================= 対戦：通信（PeerJS） ================= */
function send(msg) {
  if (N.conn && N.conn.open) {
    try { N.conn.send(msg); } catch (e) { console.warn(e); }
  }
}
function closeNet() {
  const { conn, peer } = N;
  stopHeartbeat();
  if (conn && conn.open) { try { conn.send({ t: 'bye' }); } catch (_) {} }
  N.conn = null; N.peer = null;
  N.localReady = N.remoteReady = N.wantRematch = N.remoteRematch = false;
  try { conn && conn.close(); } catch (_) {}
  try { peer && peer.destroy(); } catch (_) {}
}
function lobbyMsg(t) { el.lobbyMsg.textContent = t; }

function showLobby() {
  closeNet();
  hideScreens();
  show(el.lobbyScreen, true);
  show(el.lobbyChoose, true);
  show(el.lobbyWait, false);
  lobbyMsg('');
  joinCode = '';
  renderCode();
}

function netErrorText(e) {
  const map = {
    'peer-unavailable': '部屋が見つかりません。部屋番号を確かめてください。',
    'network': '通信できませんでした。電波の状態を確かめてください。',
    'server-error': '接続用のサーバーにつながりませんでした。少し待ってからやり直してください。',
    'socket-error': '接続用のサーバーにつながりませんでした。少し待ってからやり直してください。',
    'browser-incompatible': 'このブラウザは対戦に対応していません。',
  };
  return map[e.type] || '接続でエラーが起きました（' + (e.type || e.message) + '）。';
}
function onPeerError(peer, e) {
  if (N.peer !== peer) return;
  console.warn('peer error', e.type, e);
  // つながったあとのサーバー側のエラーは対戦に影響しないので無視する
  if (N.conn && N.conn.open) return;
  lobbyMsg(netErrorText(e));
  show(el.lobbyChoose, true);
  show(el.lobbyWait, false);
}

function hostRoom(retry = 0) {
  if (typeof Peer === 'undefined') { lobbyMsg('通信ライブラリを読み込めませんでした。ページを再読み込みしてください。'); return; }
  closeNet();
  const code = String(Math.floor(1000 + Math.random() * 9000));
  N.isHost = true;
  lobbyMsg('部屋を準備中…');
  show(el.lobbyChoose, false);
  const peer = new Peer(PEER_PREFIX + code);
  N.peer = peer;
  peer.on('open', () => {
    if (N.peer !== peer) return;
    el.roomCode.textContent = code;
    show(el.lobbyWait, true);
    lobbyMsg('相手がこの番号で参加するのを待っています…');
  });
  peer.on('connection', (c) => {
    if (N.peer !== peer) return;
    if (N.conn) { c.on('open', () => c.close()); return; }   // 1対1なので2人目以降は断る
    setupConn(c);
  });
  peer.on('error', (e) => {
    if (N.peer === peer && e.type === 'unavailable-id' && retry < 5) { hostRoom(retry + 1); return; }
    onPeerError(peer, e);
  });
}

function joinRoom() {
  if (typeof Peer === 'undefined') { lobbyMsg('通信ライブラリを読み込めませんでした。ページを再読み込みしてください。'); return; }
  const code = joinCode;
  if (code.length !== 4) { lobbyMsg('4桁の部屋番号を入れてください。'); return; }
  closeNet();
  N.isHost = false;
  lobbyMsg('接続中…');
  show(el.lobbyChoose, false);
  const peer = new Peer();
  N.peer = peer;
  peer.on('open', () => {
    if (N.peer !== peer) return;
    setupConn(peer.connect(PEER_PREFIX + code, { reliable: true }));
  });
  peer.on('error', (e) => onPeerError(peer, e));
}

// 相手が急にいなくなっても気づけるように、定期的に合図を送り合う
const PING_MS = 1500, TIMEOUT_MS = 7000;
let heartbeatTimer = null;
function startHeartbeat(c) {
  stopHeartbeat();
  N.lastSeen = Date.now();
  heartbeatTimer = setInterval(() => {
    if (N.conn !== c) { stopHeartbeat(); return; }
    send({ t: 'ping' });
    if (Date.now() - N.lastSeen > TIMEOUT_MS) backToMenu('相手との接続が切れました。');
  }, PING_MS);
}
function stopHeartbeat() {
  if (heartbeatTimer) clearInterval(heartbeatTimer);
  heartbeatTimer = null;
}
window.addEventListener('pagehide', () => { send({ t: 'bye' }); });

function setupConn(c) {
  N.conn = c;
  c.on('open', () => {
    if (N.conn !== c) return;
    startHeartbeat(c);
    S.mode = 'versus';
    N.localReady = N.remoteReady = false;
    lobbyMsg('つながりました！ 準備中…');
    ensureModel().then(() => {
      if (N.conn !== c) return;
      N.localReady = true;
      send({ t: 'ready' });
      maybeStart();
    }).catch(() => lobbyMsg('AIモデルを読み込めませんでした。ページを再読み込みしてください。'));
  });
  c.on('data', (d) => { if (N.conn === c) { N.lastSeen = Date.now(); onData(d); } });
  c.on('close', () => { if (N.conn === c) backToMenu('相手との接続が切れました。'); });
  c.on('error', (e) => console.warn('conn error', e));
}

function onData(d) {
  if (!d || typeof d !== 'object') return;
  switch (d.t) {
    case 'bye':
      backToMenu('相手が対戦をやめました。');
      break;
    case 'ready':
      N.remoteReady = true;
      if (!N.localReady) lobbyMsg('相手の準備ができました。こちらの準備中…');
      maybeStart();
      break;
    case 'start':
      startCountdown();
      break;
    case 'hit':
      if (S.running && S.mode === 'versus') takeDamage(clamp(Number(d.dmg) || 0, 0, 100));
      break;
    case 'life':
      S.oppLife = clamp(Number(d.life) || 0, 0, MAX_LIFE);
      updateOpp();
      restartAnim(el.opp, 'bump');
      break;
    case 'dead':
      if (S.running) { S.oppLife = 0; updateOpp(); endVersus(true); }
      break;
    case 'rematch':
      N.remoteRematch = true;
      if (!N.wantRematch) el.overMsg.textContent = '相手が再戦したがっています';
      maybeRematch();
      break;
  }
}

// 部屋を作った側が、両方の準備ができたら開始の合図を送る
function maybeStart() {
  if (N.isHost && N.localReady && N.remoteReady) {
    send({ t: 'start' });
    startCountdown();
  }
}
function requestRematch() {
  N.wantRematch = true;
  el.retryBtn.disabled = true;
  el.overMsg.textContent = '相手を待っています…';
  send({ t: 'rematch' });
  maybeRematch();
}
function maybeRematch() {
  if (N.isHost && N.wantRematch && N.remoteRematch) {
    send({ t: 'start' });
    startCountdown();
  }
}

function cancelCountdown() {
  countdownTimers.forEach(clearTimeout);
  countdownTimers = [];
  show(el.countdown, false);
}
function startCountdown() {
  cancelCountdown();
  N.wantRematch = N.remoteRematch = false;
  el.retryBtn.disabled = false;
  S.mode = 'versus';
  S.running = false;
  resetGame();
  hideScreens();
  show(el.opp, true);
  show(el.countdown, true);
  const steps = ['3', '2', '1', 'START!'];
  steps.forEach((s, i) => {
    countdownTimers.push(setTimeout(() => {
      el.countdown.innerHTML = '';
      const span = document.createElement('span');
      span.textContent = s;
      el.countdown.appendChild(span);
      restartAnim(el.countdown, 'tick');
      sfx.beep(i === 3);
      if (i === 3) S.running = true;
    }, i * 1000));
  });
  countdownTimers.push(setTimeout(() => show(el.countdown, false), 3700));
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
  show(el.status, !!text);
}
function updateLife() {
  el.lifeNow.textContent = S.life;
  el.lifeFill.style.width = (S.life / MAX_LIFE * 100) + '%';
  el.lifeFill.style.backgroundColor = S.life > 60 ? '#30d158' : S.life > 30 ? '#ff9f0a' : '#ff3b30';
}
function updateOpp() {
  el.oppNow.textContent = S.oppLife;
  el.oppFill.style.width = (S.oppLife / MAX_LIFE * 100) + '%';
}
function updateAmmoUI(now) {
  const k = S.weapon, until = S.reloadUntil[k];
  if (until) {
    el.ammoText.textContent = 'リロード中…';
    el.reloadFill.style.width = (clamp(1 - (until - now) / RELOAD_MS, 0, 1) * 100) + '%';
  } else if (el.ammoText.textContent.startsWith('リロード')) {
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
    if (S.mode === 'solo') updateAttack(now);
  }
  updateAmmoUI(now);
}

/* ================= 入力 ================= */
function tryFullscreenLandscape() {
  const de = document.documentElement;
  const req = de.requestFullscreen || de.webkitRequestFullscreen;
  if (!req || document.fullscreenElement) return;
  try {
    Promise.resolve(req.call(de))
      .then(() => screen.orientation && screen.orientation.lock && screen.orientation.lock('landscape'))
      .catch(() => {});
  } catch (_) {}
}

// ボタンのタップを確実に拾う（iPhone で click が届かないことがあるので touchend でも受ける）
function onTap(node, fn) {
  let lastTouch = 0, sx = 0, sy = 0;
  node.addEventListener('touchstart', (e) => {
    const t = e.changedTouches[0]; sx = t.clientX; sy = t.clientY;
  }, { passive: true });
  node.addEventListener('touchend', (e) => {
    const t = e.changedTouches[0];
    if (Math.hypot(t.clientX - sx, t.clientY - sy) > 12) return;   // スクロールしたときは押したことにしない
    lastTouch = Date.now();
    e.preventDefault();
    if (!node.disabled) fn(e);
  }, { passive: false });
  node.addEventListener('click', (e) => {
    if (Date.now() - lastTouch < 700) return;   // touchend で処理済み
    fn(e);
  });
}

// URL の最後に #debug をつけると、タップした場所にある要素を左下に表示する（原因調べ用）
if (location.hash === '#debug') {
  const report = (x, y, kind) => {
    const t = document.elementFromPoint(x, y);
    const name = t ? t.tagName.toLowerCase() + (t.id ? '#' + t.id : '') + (t.className && typeof t.className === 'string' ? '.' + t.className.trim().replace(/\s+/g, '.') : '') : 'なし';
    el.errLog.textContent = (kind + ' ' + Math.round(x) + ',' + Math.round(y) + ' → ' + name + '\n' + el.errLog.textContent).slice(0, 600);
    show(el.errLog, true);
  };
  document.addEventListener('touchstart', (e) => { const t = e.changedTouches[0]; report(t.clientX, t.clientY, 'touch'); }, { capture: true, passive: true });
  document.addEventListener('click', (e) => report(e.clientX, e.clientY, 'click'), true);
}

el.fire.addEventListener('pointerdown', (e) => { e.preventDefault(); fire(); });
weaponBtns.forEach((b) => b.addEventListener('pointerdown', (e) => { e.preventDefault(); setWeapon(b.dataset.w); }));
zoomBtns.forEach((b) => b.addEventListener('pointerdown', (e) => { e.preventDefault(); setZoom(+b.dataset.z); }));
document.addEventListener('contextmenu', (e) => e.preventDefault());
document.addEventListener('keydown', (e) => {   // PCで試すとき用
  if (!el.lobbyScreen.classList.contains('hidden')) {
    if (/^\d$/.test(e.key)) pressKey(e.key);
    else if (e.key === 'Backspace') pressKey('del');
    else if (e.key === 'Enter') joinRoom();
    return;
  }
  if (e.code === 'Space') { e.preventDefault(); fire(); }
  if (e.key === '1') setWeapon('handgun');
  if (e.key === '2') setWeapon('rifle');
  if (e.key === '3') setWeapon('shotgun');
  if (e.key === 'z') {
    const zs = [1, 2, 4], next = zs[(zs.indexOf(S.zoom) + 1) % zs.length];
    setZoom(next > WEAPONS[S.weapon].maxZoom ? 1 : next);
  }
});

async function goSolo() {
  pendingAction = goSolo;
  initAudio(); tryFullscreenLandscape();
  el.startError.textContent = '';
  if (!(await prepareCamera())) return;
  hideScreens();
  resetGame();
  try { await ensureModel(); } catch (_) { return; }
  beginSolo();
}
async function goVersus() {
  pendingAction = goVersus;
  initAudio(); tryFullscreenLandscape();
  el.startError.textContent = '';
  if (!(await prepareCamera())) return;
  ensureModel().catch(() => {});   // 部屋の準備をしている間に読み込んでおく
  showLobby();
}

onTap(el.soloBtn, goSolo);
onTap(el.versusBtn, goVersus);
onTap(el.demoBtn, () => {
  S.demo = true;
  video.hidden = true;
  el.demoBtn.hidden = true;
  el.startError.textContent = '';
  if (pendingAction) pendingAction();
});
onTap(el.hostBtn, () => hostRoom());
onTap(el.joinBtn, joinRoom);

// 部屋番号は画面の数字ボタンで入れる（iPhoneの横向きでもキーボードが要らないように）
let joinCode = '';
const codeCells = [...document.querySelectorAll('#codeDisplay span')];
function renderCode() {
  codeCells.forEach((c, i) => {
    c.textContent = joinCode[i] || '';
    c.classList.toggle('next', i === joinCode.length);
  });
}
function pressKey(k) {
  if (k === 'del') joinCode = joinCode.slice(0, -1);
  else if (joinCode.length < 4) joinCode += k;
  renderCode();
}
document.querySelectorAll('#keypad .key[data-k]').forEach((b) => {
  onTap(b, () => pressKey(b.dataset.k));
});
renderCode();

// 思わぬエラーが起きたら画面の左下に出す（スマホで原因を調べるため）
function logError(text) {
  el.errLog.textContent = ('エラー: ' + text + '\n' + el.errLog.textContent).slice(0, 600);
  show(el.errLog, true);
}
window.addEventListener('error', (e) => logError(e.message + (e.filename ? ' (' + e.filename.split('/').pop() + ':' + e.lineno + ')' : '')));
window.addEventListener('unhandledrejection', (e) => logError(String(e.reason && (e.reason.message || e.reason))));
onTap(el.errLog, () => show(el.errLog, false));
onTap(el.lobbyBack, () => backToMenu(''));
onTap(el.retryBtn, () => {
  initAudio();
  if (S.mode === 'versus') requestRematch();
  else beginSolo();
});
onTap(el.menuBtn, () => backToMenu(''));

resetGame();
requestAnimationFrame(frame);
})();

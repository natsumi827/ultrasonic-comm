// 実験: 同期方法の比較（node sync-compare.js）
// 3つの方法で「データの開始位置」を推定し、正しく見つけられた割合を比べる。
//   ① チャープ（このシステム）：17.5→19.7kHz、120ms の音との正規化相互相関
//   ② トーン：19.0kHz の単一周波数、120ms の音との正規化相互相関
//   ③ 音量判定：5ms ごとの音の大きさが、雑音の大きさの4倍を超えた位置
// 伝搬路（部屋）の条件:
//   残響   ：2〜80ms に散らばった反射音
//   打ち消し：直接音と 0.5ms 遅れの反射音（強さ0.9）が重なり、19.0kHz で約20dB打ち消し合う（2kHzおきに谷ができる）
//   物音   ：一瞬の大きな音（全帯域）をランダムに入れる
// 正解の位置から 1ms 以内に見つけられたら「成功」とする。
'use strict';
const D = require('./js/dsp.js');
const fs = 48000;
const C = D.CONFIG;

function gauss() {
  let u = 0, v = 0;
  while (!u) u = Math.random();
  while (!v) v = Math.random();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}
function ramp(x, n) {
  for (let i = 0; i < n; i++) { const w = 0.5 * (1 - Math.cos(Math.PI * i / n)); x[i] *= w; x[x.length - 1 - i] *= w; }
  return x;
}
function chirp(dur) { return D.makeChirp(fs, { ...C, chirpDur: dur }); }
function tone(dur, f) {
  const n = Math.round(dur * fs), x = new Float32Array(n);
  for (let i = 0; i < n; i++) x[i] = Math.sin(2 * Math.PI * f * i / fs);
  return ramp(x, Math.round(C.chirpRamp * fs));
}

// 伝搬路
function reverb(x) {
  const y = Float32Array.from(x);
  for (let k = 0; k < 25; k++) {
    const delay = 0.002 + Math.random() * 0.078;
    const g = 0.9 * Math.exp(-delay / 0.03) * (Math.random() < 0.5 ? -1 : 1);
    const d = Math.round(delay * fs);
    for (let i = d; i < x.length; i++) y[i] += g * x[i - d];
  }
  return y;
}
function notch(x) {
  // 直接音＋0.5ms（24サンプル）遅れの反射音（強さ0.9）。
  // 遅れ d で打ち消し合うのは f×d/fs が「整数＋0.5」の周波数なので、17.0kHz と 19.0kHz で約20dB打ち消し合う
  // （実機の5mの失敗で、19.0kHz だけが −15dB 落ちていたのと同じ状況）
  const d = 24;
  const y = Float32Array.from(x);
  for (let i = d; i < x.length; i++) y[i] += 0.9 * x[i - d];
  return y;
}

// 受信側（3方法）
const H = D.designBandpass(fs);
function bpf(x) { return new D.FIRFilter(H).process(x); }
const delayFIR = (H.length - 1) / 2; // FIR の遅れ（63サンプル）

// useThreshold=true：本システムと同じく、相関の最大値が0.25以上のときだけ同期とする
// useThreshold=false：しきい値なしで、相関が最大の位置をそのまま使う（位置の決めやすさだけを見る）
function detectByTemplate(y, tpl, useThreshold) {
  const r = D.normalizedXcorr(y, tpl);
  let best = -1, at = -1;
  for (let i = 0; i < r.length; i++) if (r[i] > best) { best = r[i]; at = i; }
  return (!useThreshold || best >= C.detectThreshold) ? at - delayFIR : null;
}
function detectByEnergy(y) {
  const w = Math.round(0.005 * fs);
  const frames = [];
  for (let i = 0; i + w <= y.length; i += w) { let e = 0; for (let k = 0; k < w; k++) e += y[i + k] * y[i + k]; frames.push(e / w); }
  const noise = frames.slice(0, 20).reduce((a, b) => a + b, 0) / 20 + 1e-20; // 最初の100msを雑音とみなす
  for (let j = 20; j < frames.length; j++) if (frames[j] > 4 * noise) return j * w - delayFIR;
  return null;
}

// 1回の試行
function trial(method, opt) {
  const dur = opt.dur ?? C.chirpDur;
  const tpl = method === 'tone' ? tone(dur, 19000) : chirp(dur);
  const lead = Math.round((0.2 + Math.random() * 0.3) * fs);
  const n = lead + tpl.length + Math.round(0.5 * fs);
  let x = new Float32Array(n);
  x.set(tpl, lead);
  if (opt.reverb) x = reverb(x);
  if (opt.notch) x = notch(x);
  // 雑音（信号の平均電力を基準に SNR を決める）
  let ps = 0; for (const v of tpl) ps += v * v; ps /= tpl.length;
  const sigma = Math.sqrt(ps / Math.pow(10, opt.snr / 10));
  for (let i = 0; i < n; i++) x[i] += sigma * gauss();
  if (opt.clicks) {
    for (let k = 0; k < 3; k++) { // 一瞬の物音（2ms、信号の30倍の大きさ）
      const at = Math.round(Math.random() * (n - 0.002 * fs));
      for (let i = 0; i < 0.002 * fs; i++) x[at + i] += 30 * Math.sqrt(ps) * gauss() * Math.exp(-i / (0.0005 * fs));
    }
  }
  const y = bpf(x);
  const est = method === 'energy' ? detectByEnergy(y) : detectByTemplate(y, tpl, opt.threshold !== false);
  if (est === null) return { ok: false, found: false };
  const errMs = Math.abs(est - lead) / fs * 1000;
  return { ok: errMs <= 1, found: true, errMs };
}

function run(method, opt, T) {
  let ok = 0, found = 0;
  for (let t = 0; t < T; t++) { const r = trial(method, opt); if (r.ok) ok++; if (r.found) found++; }
  return { ok, found };
}

const T = Number(process.argv[2] || 50);
const conds = [
  ['雑音のみ SNR 0dB', { snr: 0 }],
  ['雑音のみ SNR -15dB', { snr: -15 }],
  ['残響 SNR 10dB', { snr: 10, reverb: true }],
  ['打ち消し(19.0kHz) SNR 0dB', { snr: 0, notch: true }],
  ['物音 SNR 10dB', { snr: 10, clicks: true }],
  ['残響+打ち消し+物音 SNR 0dB', { snr: 0, reverb: true, notch: true, clicks: true }],
];
console.log(`\n【比較1】同期方法の比較（${T}回中、正解から1ms以内で見つけた回数）`);
console.log('条件'.padEnd(26) + 'チャープ  トーン  音量判定');
for (const [name, opt] of conds) {
  const c = run('chirp', opt, T), t = run('tone', opt, T), e = run('energy', opt, T);
  console.log(name.padEnd(26) + `${String(c.ok).padStart(5)}  ${String(t.ok).padStart(6)}  ${String(e.ok).padStart(8)}`);
}

console.log(`\n【比較2】チャープの長さ（残響あり、${T}回中の成功数）`);
const snrs = [-15, -20, -25, -30];
for (const th of [true, false]) {
  console.log(th ? '\n(a) 本システムと同じ：しきい値0.25あり' : '\n(b) しきい値なし：相関が最大の位置を使う');
  console.log('長さ'.padEnd(8) + snrs.map(s => `${s}dB`.padStart(8)).join(''));
  for (const dur of [0.03, 0.06, 0.12, 0.24]) {
    const row = snrs.map(snr => String(run('chirp', { snr, reverb: true, dur, threshold: th }, T).ok).padStart(8));
    const bt = Math.round((C.chirpF1 - C.chirpF0) * dur);
    console.log(`${dur * 1000}ms`.padEnd(8) + row.join('') + `   (BT=${bt}, 処理利得 約${(10 * Math.log10(bt)).toFixed(0)}dB)`);
  }
}

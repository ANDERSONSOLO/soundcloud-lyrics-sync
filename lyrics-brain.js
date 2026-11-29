/* SoundCloud Lyrics Sync — lyrics-brain v2.1
 *
 * Компактная обучаемая MLP: 17 -> 32 -> 16 -> 1.
 * 1089 обучаемых параметров. Сеть корректирует эвристический рейтинг Genius,
 * но не заменяет проверки совпадения текста и метаданных.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.SCLyricsBrain = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const N_INPUT = 17;
  const H1 = 32;
  const H2 = 16;
  const PARAMS = N_INPUT * H1 + H1 + H1 * H2 + H2 + H2 + 1;
  const MAX_DELTA = 0.4;
  const K = 8;
  const CENTER = 0.6;
  const VERSION = 2;

  function mulberry32(seed) {
    let a = seed >>> 0;
    return function () {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  const sigmoid = (z) => 1 / (1 + Math.exp(-Math.max(-30, Math.min(30, z))));
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

  function matrix(rows, cols, rand, scale) {
    return Array.from({ length: rows }, () =>
      Array.from({ length: cols }, () => (rand() * 2 - 1) * scale)
    );
  }
  function fresh() {
    const rand = mulberry32(20261129);
    return {
      version: VERSION, nInput: N_INPUT, h1: H1, h2: H2, params: PARAMS,
      W1: matrix(H1, N_INPUT, rand, Math.sqrt(2 / N_INPUT)),
      b1: new Array(H1).fill(0),
      W2: matrix(H2, H1, rand, Math.sqrt(2 / H1)),
      b2: new Array(H2).fill(0),
      W3: new Array(H2).fill(0),
      b3: 0,
      steps: 0,
      examples: 0,
    };
  }
  function valid(s) {
    const arr = (v, rows, cols) =>
      Array.isArray(v) && v.length === rows &&
      v.every((r) => Array.isArray(r) && r.length === cols && r.every(Number.isFinite));
    return !!s && s.version === VERSION && s.nInput === N_INPUT &&
      s.h1 === H1 && s.h2 === H2 && s.params === PARAMS &&
      arr(s.W1, H1, N_INPUT) && arr(s.W2, H2, H1) &&
      Array.isArray(s.b1) && s.b1.length === H1 && s.b1.every(Number.isFinite) &&
      Array.isArray(s.b2) && s.b2.length === H2 && s.b2.every(Number.isFinite) &&
      Array.isArray(s.W3) && s.W3.length === H2 && s.W3.every(Number.isFinite) &&
      [s.b3, s.steps, s.examples].every(Number.isFinite);
  }

  function createBrain(saved) {
    // Старый формат v1 автоматически заменяется новой архитектурой.
    const state = valid(saved) ? JSON.parse(JSON.stringify(saved)) : fresh();

    function forward(x) {
      const a1 = new Array(H1);
      for (let j = 0; j < H1; j++) {
        let v = state.b1[j];
        for (let i = 0; i < N_INPUT; i++) v += state.W1[j][i] * (Number(x[i]) || 0);
        a1[j] = Math.tanh(v);
      }
      const a2 = new Array(H2);
      for (let j = 0; j < H2; j++) {
        let v = state.b2[j];
        for (let i = 0; i < H1; i++) v += state.W2[j][i] * a1[i];
        a2[j] = Math.tanh(v);
      }
      let z = state.b3;
      for (let j = 0; j < H2; j++) z += state.W3[j] * a2[j];
      return { a1, a2, t: Math.tanh(z) };
    }

    function delta(x) {
      if (!Array.isArray(x) || x.length !== N_INPUT) return 0;
      return MAX_DELTA * forward(x).t;
    }

    function train(samples, options) {
      const opts = Object.assign({ epochs: 10, lr: 0.012, l2: 0.0012, clip: 1.5 }, options || {});
      const data = (samples || []).filter((s) =>
        s && Array.isArray(s.x) && s.x.length === N_INPUT &&
        s.x.every((v) => Number.isFinite(v)) &&
        Number.isFinite(s.h) && (s.y === 0 || s.y === 1)
      );
      if (!data.length) return 0;
      opts.epochs = Math.max(1, Math.min(30, Math.floor(Number(opts.epochs) || 10)));
      opts.lr = clamp(Number(opts.lr) || 0.012, 0.0001, 0.05);
      opts.l2 = clamp(Number(opts.l2) || 0.0012, 0, 0.02);
      opts.clip = clamp(Number(opts.clip) || 1.5, 0.1, 5);

      const rand = mulberry32(state.steps + 7919);
      let loss = 0;
      for (let epoch = 0; epoch < opts.epochs; epoch++) {
        const order = data.map((_, i) => i);
        for (let i = order.length - 1; i > 0; i--) {
          const j = Math.floor(rand() * (i + 1));
          [order[i], order[j]] = [order[j], order[i]];
        }
        loss = 0;

        for (const index of order) {
          const sample = data[index];
          const weight = clamp(Number.isFinite(sample.w) ? sample.w : 1, 0.1, 3);
          const { a1, a2, t } = forward(sample.x);
          const p = sigmoid(K * (sample.h + MAX_DELTA * t - CENTER));
          loss += -weight * (sample.y ? Math.log(p + 1e-9) : Math.log(1 - p + 1e-9));

          let dz = weight * K * (p - sample.y) * MAX_DELTA * (1 - t * t);
          dz = clamp(dz, -opts.clip, opts.clip);

          const dW3 = new Array(H2);
          const dA2 = new Array(H2);
          for (let j = 0; j < H2; j++) {
            dW3[j] = dz * a2[j] + opts.l2 * state.W3[j];
            dA2[j] = dz * state.W3[j] * (1 - a2[j] * a2[j]);
          }
          for (let j = 0; j < H2; j++) state.W3[j] -= opts.lr * dW3[j];
          state.b3 -= opts.lr * dz;

          const dA1 = new Array(H1);
          for (let j = 0; j < H1; j++) {
            let v = 0;
            for (let k = 0; k < H2; k++) v += dA2[k] * state.W2[k][j];
            dA1[j] = v * (1 - a1[j] * a1[j]);
          }
          for (let k = 0; k < H2; k++) {
            for (let j = 0; j < H1; j++) {
              state.W2[k][j] -= opts.lr * (dA2[k] * a1[j] + opts.l2 * state.W2[k][j]);
            }
            state.b2[k] -= opts.lr * dA2[k];
          }
          for (let j = 0; j < H1; j++) {
            for (let i = 0; i < N_INPUT; i++) {
              state.W1[j][i] -= opts.lr * (dA1[j] * (sample.x[i] || 0) + opts.l2 * state.W1[j][i]);
            }
            state.b1[j] -= opts.lr * dA1[j];
          }
        }
        state.steps++;
      }
      // Повреждённые веса не должны попадать в chrome.storage и ломать следующие поиски.
      const finite = [...state.W1.flat(), ...state.b1, ...state.W2.flat(), ...state.b2, ...state.W3, state.b3].every(Number.isFinite);
      if (!finite) throw new Error('lyrics brain produced non-finite weights');
      return loss / data.length;
    }

    return {
      delta, train,
      noteExamples(n) { state.examples += Math.max(0, Number(n) || 0); },
      toJSON() { return JSON.parse(JSON.stringify(state)); },
      stats() { return { steps: state.steps, examples: state.examples, params: PARAMS, architecture: `${N_INPUT}-${H1}-${H2}-1` }; }
    };
  }

  return { createBrain, N_INPUT, N_HIDDEN: H1, HIDDEN_2: H2, PARAMS, MAX_DELTA, K, CENTER };
});

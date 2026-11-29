const test = require('node:test');
const assert = require('node:assert/strict');
const brainLib = require('../lyrics-brain');
const resolver = require('../title-resolver');

test('v1.3 keeps the 17-32-16-1 brain and reports the exact parameter count', () => {
  const brain = brainLib.createBrain();
  const stats = brain.stats();
  assert.equal(stats.architecture, '17-32-16-1');
  assert.equal(stats.params, 1121);
});

test('v1.3 training stays finite and produces a bounded correction', () => {
  const brain = brainLib.createBrain();
  const x = Array.from({ length: brainLib.N_INPUT }, (_, i) => (i % 3) / 2);
  brain.train([
    { x, h: 0.72, y: 1, w: 1.5 },
    { x: x.map(v => 1 - v), h: 0.25, y: 0, w: 1 }
  ], { epochs: 5 });
  const state = brain.toJSON();
  assert.ok(Number.isFinite(state.b3));
  assert.ok(brain.delta(x) >= -brainLib.MAX_DELTA && brain.delta(x) <= brainLib.MAX_DELTA);
});

test('search query expansion includes transliterated title for Cyrillic tracks', () => {
  const analysis = resolver.analyzeTrack({ title: 'Грибы - Копы', artist: 'unknown uploader' });
  const queries = resolver.buildQueries(analysis, 10).map(x => x.toLowerCase());
  assert.ok(queries.some(q => q.includes('griby') || q.includes('gribi')));
});

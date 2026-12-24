// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import { AutoLevel, softLimitCurve } from '../lib/level.js';

test('no gain before any speech is heard', () => {
  assert.equal(new AutoLevel().gainDb, null);
});

test('a quiet iPhone is turned up to the target', () => {
  const a = new AutoLevel();
  for (let i = 0; i < 50; i++) a.hear(-48);
  assert.ok(Math.abs(a.gainDb - 24) < 0.5, `gain ${a.gainDb}`);
});

test('a loud phone is left alone, and gain has a ceiling', () => {
  const loud = new AutoLevel();
  loud.hear(-12);
  assert.equal(loud.gainDb, 0);
  const faint = new AutoLevel();
  faint.hear(-90);
  assert.equal(faint.gainDb, 36);
});

test('gain comes down quickly for loud speech and goes up slowly for soft speech', () => {
  const a = new AutoLevel();
  for (let i = 0; i < 50; i++) a.hear(-48);
  const before = a.gainDb;
  for (let i = 0; i < 10; i++) a.hear(-30); // about half a second of someone close
  assert.ok(before - a.gainDb > 12, `fell only ${before - a.gainDb}`);
  const mid = a.gainDb;
  for (let i = 0; i < 16; i++) a.hear(-48); // a second of softer speech
  assert.ok(a.gainDb - mid < 2, `rose ${a.gainDb - mid}`);
  for (let i = 0; i < 16 * 30; i++) a.hear(-48); // half a minute of it
  assert.ok(a.gainDb - mid > 12, `rose only ${a.gainDb - mid}`);
});

test('word endings and breaths close to the room noise do not move the volume', () => {
  const a = new AutoLevel();
  for (let i = 0; i < 50; i++) a.hear(-48, -73);
  const g = a.gainDb;
  for (let i = 0; i < 200; i++) a.hear(-62, -73);
  assert.equal(a.gainDb, g);
});

test('the limiter leaves normal sound alone and never reaches full scale', () => {
  const c = softLimitCurve(2001);
  assert.ok(Math.abs(c[1250] - 0.25) < 1e-6); // x = 0.25
  assert.ok(Math.abs(c[500] + 0.5) < 1e-6); // x = -0.5
  assert.ok(c[2000] < 0.96 && c[2000] > 0.85);
  for (let i = 1; i < c.length; i++) assert.ok(c[i] >= c[i - 1]);
});

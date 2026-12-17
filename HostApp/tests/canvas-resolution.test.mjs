import test from "node:test";
import assert from "node:assert/strict";
import { renderScale } from "../js/canvas-resolution.js";

test("canvas resolution respects fractional display scaling", () => {
  assert.equal(renderScale(901, 451, 1.25, 4_000_000), 1.25);
  assert.equal(renderScale(460, 120, 2.5, 1_500_000), 2.5);
  assert.equal(renderScale(0, 0, 2, 4_000_000), 1);
});

test("oversized views and unusual display scaling do not exceed backing-store budget", () => {
  const budget = 4_000_000, width = 3000, height = 2000;
  const ratio = renderScale(width, height, 3, budget);
  assert.ok(Math.floor(width * ratio) * Math.floor(height * ratio) <= budget);
  assert.equal(renderScale(640, 400, Infinity, budget), 1);
  assert.equal(renderScale(640, 400, 5, budget), 3);
});

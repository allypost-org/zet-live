import assert from "node:assert/strict";
import { test } from "node:test";
import { createIconCache } from "@/map/vehicle-overlay/icon-cache";

/** A 10 x 10 icon uses 400 bytes. */
const icon = (name: string) => ({ name, width: 10, height: 10 });

void test("a frame draws a limited number of new icons unless the caller has none", () => {
  const cache = createIconCache<ReturnType<typeof icon>>({ maxBytes: 10_000, maxNewPerFrame: 2 });
  cache.beginFrame();
  assert(cache.get("a", () => icon("a"), false));
  assert(cache.get("b", () => icon("b"), false));
  assert.equal(
    cache.get("c", () => icon("c"), false),
    undefined,
  );
  assert(cache.deferred());
  assert.equal(cache.get("d", () => icon("d"), true)?.name, "d");

  cache.beginFrame();
  assert.equal(cache.deferred(), false);
  assert.equal(cache.get("c", () => icon("c"), false)?.name, "c");
});

void test("the limit drops the least recently used icon, but not one used in this frame", () => {
  const cache = createIconCache<ReturnType<typeof icon>>({ maxBytes: 800, maxNewPerFrame: 10 });
  cache.beginFrame();
  cache.get("a", () => icon("a"), true);
  cache.get("b", () => icon("b"), true);
  cache.get("c", () => icon("c"), true);
  // All three are in use in this frame, so the cache stays above the limit.
  assert.deepEqual(cache.stats(), { icons: 3, bytes: 1200 });

  cache.beginFrame();
  cache.get("a", () => icon("a"), true);
  cache.get("d", () => icon("d"), true);
  // b and c were not used in this frame, so they make room for d.
  assert.deepEqual(cache.stats(), { icons: 2, bytes: 800 });
  let drawn = false;
  cache.get("b", () => ((drawn = true), icon("b")), true);
  assert(drawn, "b should have been dropped as the least recently used icon");
});

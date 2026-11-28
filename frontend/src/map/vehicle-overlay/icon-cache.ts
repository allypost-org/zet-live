type Sized = { width: number; height: number };

type Entry<Image> = { image: Image; bytes: number; usedInFrame: number };

type Options = {
  /** Memory limit for the cached pixels, in bytes (4 bytes for each pixel). */
  maxBytes: number;
  /** Most new icons to draw in one frame, unless the caller has no icon to show. */
  maxNewPerFrame: number;
};

/**
 * Keeps drawn icons by key and drops the least recently used ones above `maxBytes`.
 * It never drops an icon used in the current frame, so one frame can go above the limit.
 */
export function createIconCache<Image extends Sized>({ maxBytes, maxNewPerFrame }: Options) {
  // Map keeps insertion order. A hit moves the entry to the end, so the first entry
  // is the least recently used.
  const entries = new Map<string, Entry<Image>>();
  let bytes = 0;
  let frame = 0;
  let drawnInFrame = 0;
  let deferred = false;

  function evict() {
    for (const [key, entry] of entries) {
      if (bytes <= maxBytes || entry.usedInFrame === frame) return;
      entries.delete(key);
      bytes -= entry.bytes;
    }
  }

  return {
    beginFrame() {
      frame++;
      drawnInFrame = 0;
      deferred = false;
    },
    /**
     * Returns the icon for `key`, and draws it with `draw` if necessary. Returns
     * undefined if the frame has drawn `maxNewPerFrame` icons and `required` is false.
     */
    get(key: string, draw: () => Image, required: boolean): Image | undefined {
      const cached = entries.get(key);
      if (cached) {
        entries.delete(key);
        entries.set(key, cached);
        cached.usedInFrame = frame;
        return cached.image;
      }
      if (!required && drawnInFrame >= maxNewPerFrame) {
        deferred = true;
        return undefined;
      }
      const image = draw();
      drawnInFrame++;
      const entry = { image, bytes: image.width * image.height * 4, usedInFrame: frame };
      entries.set(key, entry);
      bytes += entry.bytes;
      evict();
      return image;
    },
    /** True if the current frame skipped an icon because of `maxNewPerFrame`. */
    deferred: () => deferred,
    clear() {
      entries.clear();
      bytes = 0;
    },
    stats: () => ({ icons: entries.size, bytes }),
  };
}

export type IconCache<Image extends Sized> = ReturnType<typeof createIconCache<Image>>;

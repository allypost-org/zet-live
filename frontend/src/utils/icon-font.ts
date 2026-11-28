import { useEffect, useState } from "react";

const ICON_FONT_FAMILY = "IosevkAllyP";
const ICON_FONT_WEIGHT = 800;
/** After this time, icons draw with the fallback font. */
const LOAD_TIMEOUT_MS = 5000;

/** The CSS font of the labels on vehicle and station icons. `size` is in pixels. */
export function iconFont(size: number): string {
  return `${ICON_FONT_WEIGHT} ${size}px ${ICON_FONT_FAMILY}, sans-serif`;
}

let ready = false;
let loading: Promise<void> | undefined;

/**
 * Canvas text does not wait for a web font. It draws with the fallback font until the
 * face loads, and the icon caches keep that image. No page text uses this weight, so
 * only this call makes the browser load it before the first icon draws.
 */
function loadIconFont(): Promise<void> {
  loading ??= Promise.race([
    document.fonts.load(iconFont(14), "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ").then(
      () => undefined,
      (error: unknown) => {
        console.warn("Icon font did not load", error);
      },
    ),
    new Promise<void>((resolve) => setTimeout(resolve, LOAD_TIMEOUT_MS)),
  ]).then(() => {
    ready = true;
  });
  return loading;
}

/** True when icons can draw their labels: the icon font loaded or the load timed out. */
export function useIconFontReady(): boolean {
  const [isReady, setIsReady] = useState(ready);
  useEffect(() => {
    if (isReady) return;
    let cancelled = false;
    void loadIconFont().then(() => {
      if (!cancelled) setIsReady(true);
    });
    return () => {
      cancelled = true;
    };
  }, [isReady]);
  return isReady;
}

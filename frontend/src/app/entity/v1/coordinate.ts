/** A `[lng, lat]` position. */
export type LngLat = [number, number];

type Position = { longitude: number; latitude: number };

/** Protobuf floats can hold NaN, infinity, and positions that are not on Earth. */
export function hasValidPosition({ longitude, latitude }: Position): boolean {
  return Math.abs(longitude) <= 180 && Math.abs(latitude) <= 90;
}

export function toLngLat({ longitude, latitude }: Position): LngLat {
  return [longitude, latitude];
}

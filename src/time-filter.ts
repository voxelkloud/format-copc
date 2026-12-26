// The per-point half of a GPS-time window, in a module of its own because the
// decode worker runs it and should not pull the fetch code in with it.

/** What the reader hands the decoder when a window is in force. */
export interface TimeFilter {
  /** Byte offset of the float64 GPS time inside one record. */
  readonly gpsAt: number;
  readonly window: readonly [number, number];
}

/**
 * Keep only the records whose GPS time is inside `window`, in place.
 *
 * On the raw LAS records, before any attribute is decoded, so it is exact (a
 * float64 compare, not the normalised float32 lane) and costs one pass. The
 * laszip field mask has to include GPS time for the bytes to be there.
 * Returns how many records were kept; they are at the front of `records`.
 */
export function filterRecordsByTime(
  records: Uint8Array,
  count: number,
  stride: number,
  gpsAt: number,
  window: readonly [number, number],
): number {
  const view = new DataView(records.buffer, records.byteOffset, records.byteLength);
  let kept = 0;
  for (let i = 0; i < count; i++) {
    const at = i * stride;
    const t = view.getFloat64(at + gpsAt, true);
    if (t >= window[0] && t <= window[1]) {
      if (kept !== i) records.copyWithin(kept * stride, at, at + stride);
      kept++;
    }
  }
  return kept;
}

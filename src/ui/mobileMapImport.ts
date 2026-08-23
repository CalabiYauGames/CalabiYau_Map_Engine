import type { MapSource } from "../api/contracts";

/**
 * Import selected maps one at a time and stop at the first declined/failed one.
 * Mobile maps can be hundreds of megabytes; parallel `arrayBuffer()` calls would
 * turn convenient multi-select into an avoidable memory spike.
 *
 * Returns the number that completed, so callers can release every unclaimed
 * session File from that index onward.
 */
export async function importMobileMapSourcesSequentially(
  sources: readonly MapSource[],
  importOne: (source: MapSource) => Promise<boolean>,
): Promise<number> {
  let completed = 0;
  for (const source of sources) {
    if (!await importOne(source)) break;
    completed += 1;
  }
  return completed;
}

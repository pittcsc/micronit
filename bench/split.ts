import { createHash } from "node:crypto";

/**
 * A fixed 30% of the Martian pull requests is held out. Thresholds, prompts
 * and hypotheses are chosen on the other 70%; the held-out part is used only
 * for the final measurement of a configuration that is already chosen.
 */
export function isHeldOut(url: string): boolean {
  return createHash("sha256").update(url).digest()[0]! % 10 < 3;
}

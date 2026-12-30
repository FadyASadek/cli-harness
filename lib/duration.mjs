const MAX_TIMER_MS = 2_147_483_647;
const DURATION_RE = /^(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m(?!s))?(?:(\d+)s)?(?:(\d+)ms)?$/;

// Boundary cases: non-string, empty, zero ("0s"/"0ms"), bare digits, whitespace/negatives,
// compound units (d/h/m/s/ms), exact MAX_TIMER_MS (24d20h31m23s647ms), overflow (+1ms, huge BigInt).
export function parseDuration(raw) {
  if (typeof raw !== "string") return null;
  const match = DURATION_RE.exec(raw);
  if (!match || (!match[1] && !match[2] && !match[3] && !match[4] && !match[5])) {
    return null;
  }

  const totalMs =
    BigInt(match[1] || 0) * 86_400_000n +
    BigInt(match[2] || 0) * 3_600_000n +
    BigInt(match[3] || 0) * 60_000n +
    BigInt(match[4] || 0) * 1_000n +
    BigInt(match[5] || 0);

  if (totalMs <= 0n || totalMs > BigInt(MAX_TIMER_MS)) return null;
  return Number(totalMs);
}

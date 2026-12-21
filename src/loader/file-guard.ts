export const MAX_CONFIG_BYTES = 256 * 1024;
export const MAX_SECRET_BYTES = 4 * 1024;

/**
 * Return a message when a file's mode bits allow group or world writes.
 * Windows has no POSIX mode bits that match this rule, so the check is skipped there.
 */
export function modeViolation(mode: number, platform: NodeJS.Platform): string | null {
  if (platform === "win32") return null;
  if ((mode & 0o022) !== 0) {
    return "file must not be group- or world-writable (chmod 600 or 640)";
  }
  return null;
}

/**
 * A secret file needs a stricter check than a config file. Other local users
 * must not read it either, so world-readable bits are refused too.
 */
export function secretModeViolation(mode: number, platform: NodeJS.Platform): string | null {
  const violation = modeViolation(mode, platform);
  if (violation !== null) return violation;
  if (platform === "win32") return null;
  if ((mode & 0o004) !== 0) {
    return "secret file must not be world-readable (chmod 600 or 640)";
  }
  return null;
}

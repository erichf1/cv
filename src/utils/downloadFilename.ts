const MAX_FILENAME_BYTES = 240;
const encoder = new TextEncoder();
const segmenter = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null;
const reservedDevice = /^(?:CON|AUX|NUL|PRN|COM[1-9¹²³]|LPT[1-9¹²³])$/i;

function stripTrailingDotsAndSpaces(stem: string): string {
  return stem.replace(/[. ]+$/, '');
}

function isReservedDevice(stem: string): boolean {
  return reservedDevice.test(stem.split('.', 1)[0].trimEnd());
}

function truncateStem(stem: string, budget: number): string {
  if (encoder.encode(stem).length <= budget) return stem;

  let result = '';
  let bytes = 0;
  for (const part of segmenter?.segment(stem) ?? stem) {
    const segment = typeof part === 'string' ? part : part.segment;
    bytes += encoder.encode(segment).length;
    if (bytes > budget) break;
    result += segment;
  }
  return stripTrailingDotsAndSpaces(result);
}

function formatStem(value: string, budget: number): string {
  // eslint-disable-next-line no-control-regex
  let stem = stripTrailingDotsAndSpaces(value.normalize('NFC').replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g, '_'));
  stem = stem.replace(/[\uD800-\uDFFF]/gu, '\uFFFD');
  stem = truncateStem(isReservedDevice(stem) ? `_${stem}` : stem, budget);
  return isReservedDevice(stem) ? `_${truncateStem(stem, budget - 1)}` : stem;
}

/** Format a display name with a fixed, filesystem-safe suffix and optional prefix. */
export function formatDownloadFilename(stem: string, suffix: string, fallbackStem: string, prefix = ''): string {
  const budget = MAX_FILENAME_BYTES - encoder.encode(prefix + suffix).length;
  const safeStem = formatStem(stem, budget) || formatStem(fallbackStem, budget) || truncateStem('download', budget);
  return `${prefix}${safeStem}${suffix}`;
}

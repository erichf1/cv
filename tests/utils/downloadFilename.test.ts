import { describe, expect, it, vi } from 'vitest';
import { formatDownloadFilename } from '../../src/utils/downloadFilename';

describe('formatDownloadFilename', () => {
  it('replaces forbidden characters and controls and strips trailing dots and spaces', () => {
    expect(formatDownloadFilename('Mixed<>:"/\\|?*\u0000\u001f\u007f . ', '.json', 'file')).toBe(
      'Mixed____________.json',
    );
    expect(formatDownloadFilename(' ... ', '.json', 'fallback')).toBe('fallback.json');
  });

  it('guards device names before extensions and after truncation', () => {
    for (const stem of ['CON', 'aux', 'NUL.txt', 'PRN .notes', 'COM9', 'LPT³.Notes', 'COM²']) {
      expect(formatDownloadFilename(stem, '.json', 'file')).toBe(`_${stem}.json`);
    }
    expect(formatDownloadFilename(`CON${' '.repeat(232)}Z`, '.json', 'file')).toBe('_CON.json');
    expect(formatDownloadFilename('COM0', '.json', 'file')).toBe('COM0.json');
  });

  it('keeps ZWJ emoji intact and subtracts the entire suffix from the byte budget', () => {
    const emoji = '👩‍🎨';
    const stem = '字'.repeat(75);
    const suffix = '_2.json';
    const filename = formatDownloadFilename(stem + emoji.repeat(2), suffix, 'file');
    expect(filename).toBe(stem + suffix);
    expect(Buffer.byteLength(filename)).toBeLessThanOrEqual(240);
  });

  it('uses whole code points when grapheme segmentation is unavailable', async () => {
    vi.stubGlobal('Intl', Object.create(Intl, { Segmenter: { value: undefined } }));
    vi.resetModules();
    try {
      const { formatDownloadFilename } = await import('../../src/utils/downloadFilename');
      expect(formatDownloadFilename('🍀'.repeat(60), '.json', 'file')).toBe(`${'🍀'.repeat(58)}.json`);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

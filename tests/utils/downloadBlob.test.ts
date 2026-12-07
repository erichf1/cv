// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { downloadBlob } from '../../src/utils/downloadBlob';

const url = 'blob:https://example.test/download';
const createObjectURL = vi.fn(() => url);
const revokeObjectURL = vi.fn();

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL, revokeObjectURL }));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('downloadBlob', () => {
  it('clicks an attached anchor with a literal Unicode filename and revokes the URL after one second', () => {
    const blob = new Blob(['data'], { type: 'application/json' });
    const filename = '한字 Café 👩‍🎨.json';
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      expect(this.isConnected).toBe(true);
      expect(this.download).toBe(filename);
      expect(this.href).toBe(url);
    });

    downloadBlob(blob, filename);
    expect(createObjectURL).toHaveBeenCalledExactlyOnceWith(blob);
    expect(click).toHaveBeenCalledOnce();
    expect(document.querySelector('a[download]')).toBeNull();
    vi.advanceTimersByTime(999);
    expect(revokeObjectURL).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(revokeObjectURL).toHaveBeenCalledExactlyOnceWith(url);
  });

  it('removes the anchor and schedules cleanup when clicking throws', () => {
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {
      throw new Error('Click failed');
    });

    expect(() => downloadBlob(new Blob(), '한.json')).toThrow('Click failed');
    expect(document.querySelector('a[download]')).toBeNull();
    vi.advanceTimersByTime(1000);
    expect(revokeObjectURL).toHaveBeenCalledExactlyOnceWith(url);
  });
});

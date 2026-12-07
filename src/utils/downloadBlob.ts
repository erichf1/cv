export function downloadBlob(blob: Blob, filename: string): void {
  if (typeof document === 'undefined') return;

  const anchor = document.createElement('a');
  const url = URL.createObjectURL(blob);
  try {
    anchor.href = url;
    anchor.download = filename;
    document.body.appendChild(anchor);
    anchor.click();
  } finally {
    anchor.remove();
    // The browser may still be reading the Blob after click returns.
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

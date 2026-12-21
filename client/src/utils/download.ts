/**
 * Triggers a client-side Blob download compatible with desktop browsers,
 * mobile browsers (including iOS Safari), and HTTPS deployments such as Render.
 * Attaching the anchor to the DOM and deferring revokeObjectURL avoids
 * cancelled downloads on mobile WebKit/Chrome.
 */
export function triggerBlobDownload(filename: string, blob: Blob): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.rel = 'noopener';
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  window.setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 1000);
}

/**
 * Triggers a UTF-8 client-side text file download.
 */
export function triggerFileDownload(filename: string, content: string, mimeType: string): void {
  triggerBlobDownload(filename, new Blob([content], { type: mimeType }));
}

export function triggerTextDownload(filename: string, content: string): void {
  triggerFileDownload(filename, content, 'text/plain;charset=utf-8');
}

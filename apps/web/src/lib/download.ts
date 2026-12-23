export function triggerBlobDownload(filename: string, mime: string, content: string) {
  const url = URL.createObjectURL(new Blob([content], { type: mime }));
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  // Safari and some Firefox setups read the blob after click() returns, so revoking now can cancel the download.
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

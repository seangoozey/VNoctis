import api from '../hooks/useApi.js';

/**
 * Normalize a relative file path (forward slashes, no leading slashes).
 */
export function normalizeRelativePath(path) {
  return String(path || '').replace(/\\/g, '/').replace(/^\/+/, '').replace(/^\.\//, '');
}

/**
 * Read all files from drag-and-drop DataTransferItemList using webkitGetAsEntry
 * so nested directory structure is preserved. Falls back to DataTransfer.files.
 */
export async function collectDataTransferFiles(dataTransfer) {
  const items = Array.from(dataTransfer?.items || []).filter(i => i.kind === 'file');
  if (!items.length || typeof items[0].webkitGetAsEntry !== 'function') {
    return Array.from(dataTransfer?.files || []).map(file => ({ file, fullPath: file.webkitRelativePath || file.name }));
  }

  const readEntry = (entry) => new Promise((resolve) => {
    if (!entry) return resolve([]);
    if (entry.isFile) {
      entry.file(
        (file) => resolve([{ file, fullPath: normalizeRelativePath(entry.fullPath || file.name) }]),
        () => resolve([])
      );
    } else if (entry.isDirectory) {
      const reader = entry.createReader();
      const all = [];
      const readBatch = () => {
        reader.readEntries(async (entries) => {
          if (!entries.length) {
            const groups = await Promise.all(all);
            return resolve(groups.flat());
          }
          all.push(...entries.map(readEntry));
          readBatch();
        }, () => resolve(Promise.all(all).then(g => g.flat())));
      };
      readBatch();
    } else resolve([]);
  });

  const nested = await Promise.all(items.map(item => readEntry(item.webkitGetAsEntry())));
  const flat = nested.flat();
  if (!flat.length && dataTransfer.files?.length) {
    return Array.from(dataTransfer.files).map(file => ({ file, fullPath: file.webkitRelativePath || file.name }));
  }
  return flat;
}

/**
 * Convert raw `{ file, fullPath }` pairs (or FileList from webkitdirectory input)
 * into `{ rootName, entries: [{ file, relPath }], totalBytes }`.
 */
export function buildFolderSelection(source) {
  const raw = Array.isArray(source)
    ? source.map(item => ('file' in item && 'fullPath' in item ? item : { file: item, fullPath: item.webkitRelativePath || item.name }))
    : Array.from(source || []).map(file => ({ file, fullPath: file.webkitRelativePath || file.name }));

  const cleaned = raw
    .map(({ file, fullPath }) => ({ file, relPath: normalizeRelativePath(fullPath) }))
    .filter(({ relPath }) => relPath && !relPath.split('/').some(s => s === '..' || s === ''));

  // Strip a common single wrapper root if every path starts with the same segment
  // followed by a slash (e.g. dragged folder "MyGame/...").
  let rootName = '';
  const firstSegs = new Set(cleaned.map(({ relPath }) => relPath.split('/')[0]));
  if (firstSegs.size === 1 && cleaned.every(({ relPath }) => relPath.split('/').length > 1)) {
    rootName = [...firstSegs][0];
  } else {
    rootName = cleaned[0]?.relPath.split('/')[0] || '';
  }

  const totalBytes = cleaned.reduce((sum, { file }) => sum + (file?.size || 0), 0);
  return { rootName, entries: cleaned.map(({ file, relPath }) => ({ file, relPath })), totalBytes };
}

/**
 * Upload prepared folder entries in small sequential batches to the admin folder
 * staging endpoint, then queue server-side finalization.
 */
export async function uploadFolderToServer({ entries, rootName, uploadId, onProgress, signal, batchSize = 20 }) {
  const totalFiles = entries.length;
  const totalBytes = entries.reduce((sum, e) => sum + (e.file?.size || 0), 0);
  let sentFiles = 0, bytesDone = 0;

  for (let i = 0; i < entries.length; i += batchSize) {
    const batch = entries.slice(i, i + batchSize);
    const form = new FormData();
    for (const entry of batch) {
      // encodeURIComponent protects '/' from multipart filename basename stripping.
      form.append('files', entry.file, encodeURIComponent(entry.relPath));
    }
    await api.upload(`/library/import-folder/${uploadId}`, form, { signal });
    sentFiles += batch.length;
    bytesDone += batch.reduce((sum, e) => sum + (e.file?.size || 0), 0);
    onProgress?.({
      sentFiles, totalFiles, bytesDone, totalBytes,
      progress: totalFiles ? Math.min(100, Math.round((sentFiles / totalFiles) * 100)) : 0,
    });
  }

  const result = await api.post(`/library/import-folder/${uploadId}/complete`, { rootName });
  return result;
}

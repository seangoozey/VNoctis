import { useState, useEffect, useRef, useCallback } from 'react';
import { Link } from 'react-router-dom';
import api from '../hooks/useApi';
import ImportDialog from './ImportDialog';
import ImportFileDropzone from './ImportFileDropzone';
import { uploadGameArchive } from '../utils/resumableImport';
import { buildFolderSelection, collectDataTransferFiles, uploadFolderToServer } from '../utils/folderUpload';
import { stageLabels } from '../utils/jobLog';

/**
 * Format bytes into a human-readable string (e.g., "1.23 GB").
 * @param {number} bytes
 * @returns {string}
 */
function formatFileSize(bytes) {
  if (bytes === 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(1024));
  const value = bytes / Math.pow(1024, i);
  return `${value.toFixed(i > 1 ? 2 : 0)} ${units[i]}`;
}

/**
 * Import Game modal — supports two import methods:
 *   1. File Upload: drag-and-drop or file picker for a local .ZIP
 *   2. From URL: paste a remote URL and the server downloads + extracts it
 *
 * @param {{
 *   open: boolean,
 *   onClose: () => void,
 *   onImported: () => void,
 * }} props
 */
export default function ImportGameModal({ open, onClose, onImported, resumeUploadId = null }) {
  const [tab, setTab] = useState('file'); // 'file' | 'url'
  const [file, setFile] = useState(null);
  const [folderSel, setFolderSel] = useState(null);
  const [folderProgressLabel, setFolderProgressLabel] = useState('');
  const [url, setUrl] = useState('');
  const [phase, setPhase] = useState('idle'); // idle | uploading | paused | downloading | extracting | success | error
  const [progress, setProgress] = useState(0);
  const [downloadedBytes, setDownloadedBytes] = useState(0);
  const [totalBytes, setTotalBytes] = useState(0);
  const [errorMsg, setErrorMsg] = useState('');
  const [resultFolder, setResultFolder] = useState('');
  const [jobId, setJobId] = useState(null);
  const [jobStage, setJobStage] = useState('queued');
  const [uploadId, setUploadId] = useState(null);
  const [uploadMetrics, setUploadMetrics] = useState(null);
  const [diagnostics, setDiagnostics] = useState([]);
  const [pendingUploads, setPendingUploads] = useState([]);
  const [resumeTarget, setResumeTarget] = useState(null);
  const [selectedResumeId, setSelectedResumeId] = useState(null);
  const [pendingBusy, setPendingBusy] = useState(null);
  const [maxUploadBytes, setMaxUploadBytes] = useState(null);
  const [clock, setClock] = useState(Date.now());
  const uploadAbortRef = useRef(null);
  const generationRef = useRef(0);
  const openRef = useRef(open);
  openRef.current = open;
  const abortRef = useRef(null);
  const fileInputRef = useRef(null);
  const importedRef = useRef(onImported);
  importedRef.current = onImported;

  // Reset state when modal opens
  useEffect(() => {
    if (open) {
      setFile(null);
      setFolderSel(null);
      setFolderProgressLabel('');
      setUrl('');
      setPhase('idle');
      setProgress(0);
      setDownloadedBytes(0);
      setTotalBytes(0);
      setErrorMsg('');
      setResultFolder('');
      setTab('file');
      setJobId(null);
      setJobStage('queued'); setUploadId(null); setUploadMetrics(null); setDiagnostics([]); setResumeTarget(null); setSelectedResumeId(resumeUploadId); setPendingUploads([]);
    }
  }, [open]);

  useEffect(() => {
    if (!open) { uploadAbortRef.current?.abort(); return; }
    let active = true;
    api.get('/library/import-uploads').then(items => { if (active) setPendingUploads(items); }).catch(() => {});
    api.get('/library/import-uploads/limits').then(limits => { if (active) setMaxUploadBytes(limits.maxBytes); }).catch(() => {});
    if (resumeUploadId) api.get(`/library/import-uploads/${resumeUploadId}`).then(upload => {
      if (active) { setResumeTarget(upload); setTab('file'); }
    }).catch(error => { if (active) { setSelectedResumeId(null); setErrorMsg(error.message); } });
    return () => { active = false; };
  }, [open, resumeUploadId]);
  useEffect(() => () => { generationRef.current++; uploadAbortRef.current?.abort(); abortRef.current?.abort(); }, []);
  useEffect(() => {
    if (phase !== 'uploading') return;
    const timer = setInterval(() => setClock(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [phase]);
  const closeImport = useCallback(() => { generationRef.current++; uploadAbortRef.current?.abort(); onClose(); }, [onClose]);
  const downloadDiagnostics = () => {
    const blob = new Blob([JSON.stringify({ file: file ? { name: file.name, size: file.size, lastModified: file.lastModified } : null,
      uploadId: uploadId || resumeTarget?.uploadId, jobId, error: errorMsg, metrics: uploadMetrics, events: diagnostics }, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob), anchor = document.createElement('a');
    anchor.href = url; anchor.download = 'vnoctis-import-diagnostics.json'; anchor.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  const discardPending = async upload => {
    setPendingBusy(upload.uploadId); setErrorMsg('');
    try { await api.delete(`/library/import-uploads/${upload.uploadId}`); setPendingUploads(items => items.filter(item => item.uploadId !== upload.uploadId)); if (resumeTarget?.uploadId === upload.uploadId) { setResumeTarget(null); setSelectedResumeId(null); } }
    catch (error) { setErrorMsg(error.message); }
    finally { setPendingBusy(null); }
  };

  const isProcessing = phase === 'uploading' || phase === 'downloading' || phase === 'extracting';
  const isSuccess = phase === 'success';
  const isError = phase === 'error';
  const isIdle = phase === 'idle';

  useEffect(() => {
    if (!open || !jobId) return;
    let active = true, timer;
    const controller = new AbortController();
    async function poll() {
      try {
        const job = await api.get(`/jobs/${jobId}`, { signal: controller.signal });
        if (!active) return;
        setJobStage(job.stage);
        if (job.status === 'done') {
          setPhase('success'); setResultFolder(job.result?.folderName || ''); importedRef.current(); return;
        }
        if (['failed', 'cancelled'].includes(job.status)) {
          setPhase('error'); setErrorMsg(job.error || 'Import cancelled.'); return;
        }
        setPhase(job.stage === 'downloading' ? 'downloading' : 'extracting');
        setDownloadedBytes(job.bytesDone); setTotalBytes(job.bytesTotal);
        setProgress(job.bytesTotal ? Math.round(job.bytesDone / job.bytesTotal * 100) : -1);
        setErrorMsg('');
      } catch (error) {
        if (!active) return;
        setErrorMsg('Connection interrupted. Processing continues on the server; reconnecting…');
      }
      if (active) timer = setTimeout(poll, 1500);
    }
    poll();
    return () => { active = false; clearTimeout(timer); controller.abort(); };
  }, [open, jobId]);

  // ── File selection handlers ────────────────────────
  const handleFileSelect = useCallback((selectedFile) => {
    if (!selectedFile) return;
    const name = selectedFile.name.toLowerCase();
    const accepted = name.endsWith('.zip') || name.endsWith('.tar.bz2') || name.endsWith('.rar');
    if (!accepted) {
      setErrorMsg('Please select a .zip, .tar.bz2, or .rar file');
      return;
    }
    setFile(selectedFile);
    setErrorMsg('');
  }, []);

  const handleRemoveFile = useCallback(() => {
    setFile(null);
    setErrorMsg('');
    if (fileInputRef.current) fileInputRef.current.value = '';
  }, []);

  // Uploads remain resumable when this window/tab closes; only extraction is server-driven.
  const handleFileUpload = useCallback(async () => {
    if (!file || isProcessing) return;
    const generation = ++generationRef.current;
    const controller = new AbortController(); uploadAbortRef.current = controller;
    setPhase('uploading'); setProgress(0); setErrorMsg(''); setUploadMetrics(null); setClock(Date.now());
    try {
      const result = await uploadGameArchive(file, { signal: controller.signal, resumeId: selectedResumeId,
        onProgress: metrics => {
          if (generation !== generationRef.current || !openRef.current) return;
          setUploadMetrics(previous => ({ ...previous, ...metrics }));
          if (metrics.uploadId) setUploadId(metrics.uploadId);
          setProgress(Number((Math.min(file.size, metrics.sentBytes || 0) / file.size * 100).toFixed(1)));
        },
        onDiagnostic: entry => { if (generation === generationRef.current) setDiagnostics(events => [...events.slice(-29), entry]); },
      });
      if (generation !== generationRef.current || !openRef.current) return;
      setJobId(result.jobId); setJobStage(result.stage || 'verifying'); setPhase('extracting');
    } catch (error) {
      if (generation !== generationRef.current || !openRef.current) return;
      if (controller.signal.aborted) { setPhase('paused'); setErrorMsg('Upload paused. Confirmed bytes are retained for 24 hours after the last successful chunk.'); }
      else { setPhase(error.uploadId ? 'paused' : 'error'); setErrorMsg(error.message); if (error.uploadId) setUploadId(error.uploadId); }
    } finally { if (uploadAbortRef.current === controller) uploadAbortRef.current = null; }
  }, [file, isProcessing, selectedResumeId]);

  // ── Unpacked folder handlers ───────────────────────
  const folderInputRef = useRef(null);

  const handleFolderList = useCallback((raw) => {
    const sel = buildFolderSelection(raw);
    if (!sel.entries.length) { setErrorMsg('No files found in that folder.'); return; }
    setFolderSel(sel);
    setFolderProgressLabel('');
    setErrorMsg('');
  }, []);

  const handleFolderDrop = useCallback(async (e) => {
    e.preventDefault();
    e.stopPropagation();
    try {
      const items = await collectDataTransferFiles(e.dataTransfer);
      const sel = buildFolderSelection(items);
      if (!sel.entries.length) { setErrorMsg('Drop an unpacked game folder containing files.'); return; }
      setFolderSel(sel);
      setFolderProgressLabel('');
      setErrorMsg('');
    } catch (err) {
      setErrorMsg(err.message || 'Could not read dropped folder.');
    }
  }, []);

  const handleFolderUpload = useCallback(async () => {
    if (!folderSel || isProcessing) return;
    const generation = ++generationRef.current;
    const controller = new AbortController(); uploadAbortRef.current = controller;
    const token = crypto.randomUUID();
    setPhase('uploading'); setProgress(0); setErrorMsg('');
    setFolderProgressLabel(`0 of ${folderSel.entries.length} files uploaded`);
    try {
      const result = await uploadFolderToServer({
        entries: folderSel.entries,
        rootName: folderSel.rootName,
        uploadId: token,
        signal: controller.signal,
        onProgress: (p) => {
          if (generation !== generationRef.current || !openRef.current) return;
          setProgress(p.progress);
          setFolderProgressLabel(`${p.sentFiles} of ${p.totalFiles} files uploaded`);
        },
      });
      if (generation !== generationRef.current || !openRef.current) return;
      setJobId(result.jobId); setJobStage('inspecting'); setPhase('extracting');
    } catch (error) {
      if (generation !== generationRef.current || !openRef.current) return;
      setPhase(error.name === 'AbortError' ? 'idle' : 'error');
      setErrorMsg(controller.signal.aborted ? '' : (error.message || 'Folder upload failed.'));
      api.delete(`/library/import-folder/${token}`).catch(() => {});
    } finally {
      if (uploadAbortRef.current === controller) uploadAbortRef.current = null;
    }
  }, [folderSel, isProcessing]);

  // ── URL Download handler ───────────────────────────
  const handleUrlDownload = useCallback(async () => {
    if (!url.trim() || isProcessing) return;

    // Basic URL validation
    try {
      const parsed = new URL(url.trim());
      if (!['http:', 'https:'].includes(parsed.protocol)) {
        setErrorMsg('Only http:// and https:// URLs are supported.');
        return;
      }
    } catch {
      setErrorMsg('Please enter a valid URL.');
      return;
    }

    setPhase('downloading');
    setProgress(0);
    setDownloadedBytes(0);
    setTotalBytes(0);
    setErrorMsg('');

    const abortController = new AbortController();
    abortRef.current = abortController;

    try {
      // Attach auth token for protected endpoint
      const importHeaders = { 'Content-Type': 'application/json' };
      const importToken = localStorage.getItem('vnm-token');
      if (importToken) {
        importHeaders['Authorization'] = `Bearer ${importToken}`;
      }

      const response = await fetch('/api/v1/library/import-url', {
        method: 'POST',
        headers: importHeaders,
        body: JSON.stringify({ url: url.trim() }),
        signal: abortController.signal,
      });

      const result = await response.json();
      if (!response.ok) throw new Error(result.message || 'Import request failed.');
      if (!result.jobId) throw new Error('Missing import job. Check Jobs before trying again.');
      setJobId(result.jobId); setJobStage('queued'); setPhase('extracting');
    } catch (err) {
      if (err.name === 'AbortError') {
        setPhase('idle');
        setProgress(0);
      } else {
        setPhase('error');
        setErrorMsg(err.message || 'Network error during download.');
      }
    } finally {
      abortRef.current = null;
    }
  }, [url, isProcessing, onImported]);

  const handleCancel = useCallback(async () => {
    if (phase === 'uploading') { uploadAbortRef.current?.abort(); return; }
    if (jobId) {
      try { await api.post('/jobs/' + jobId + '/cancel'); setJobId(null); setPhase('idle'); }
      catch (error) { setErrorMsg(error.message); }
      return;
    }
    abortRef.current?.abort(); setPhase('idle'); setProgress(0);
  }, [jobId, phase]);
  const handleRetry = useCallback(async () => {
    if (jobId) {
      try { const result = await api.post(`/jobs/${jobId}/retry`); setJobId(result.jobId); setPhase('extracting'); setErrorMsg(''); }
      catch (error) { setErrorMsg(error.message); }
    } else if (file && tab === 'file') handleFileUpload();
    else { setPhase('idle'); setProgress(0); setErrorMsg(''); }
  }, [jobId, file, tab, handleFileUpload]);

  if (!open) return null;

  // Determine which upload action to trigger
  const handleUploadAction = tab === 'file' ? handleFileUpload : tab === 'folder' ? handleFolderUpload : handleUrlDownload;
  const canSubmit = tab === 'file' ? !!file && (!selectedResumeId || !!resumeTarget) : tab === 'folder' ? !!folderSel?.entries?.length : !!url.trim();

  return (
    <ImportDialog title="Import Game" subtitle="Upload an archive, an unpacked folder, or import from URL" onClose={closeImport} busy={isProcessing && !jobId && phase !== 'uploading'}>
        {/* Tab switcher — only visible in idle state */}
        {isIdle && (
          <div className="flex border-b border-gray-200 dark:border-gray-800 mx-6">
            <button
              onClick={() => { setTab('file'); setErrorMsg(''); }}
              className={`flex-1 py-3 text-sm font-medium text-center transition-colors border-b-2 ${
                tab === 'file'
                  ? 'border-emerald-500 text-emerald-600 dark:text-emerald-400'
                  : 'border-transparent text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-300'
              }`}
            >
              <span className="flex items-center justify-center gap-2">
                <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M3 16.5v2.25A2.25 2.25 0 0 0 5.25 21h13.5A2.25 2.25 0 0 0 21 18.75V16.5m-13.5-9L12 3m0 0 4.5 4.5M12 3v13.5" />
                </svg>
                Archive File
              </span>
            </button>
            <button
              onClick={() => { setTab('folder'); setErrorMsg(''); }}
              className={`flex-1 py-3 text-sm font-medium text-center transition-colors border-b-2 ${
                tab === 'folder'
                  ? 'border-emerald-500 text-emerald-600 dark:text-emerald-400'
                  : 'border-transparent text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-300'
              }`}
            >
              <span className="flex items-center justify-center gap-2" data-testid="import-folder-tab">
                <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M2.25 12.75V12A2.25 2.25 0 0 1 4.5 9.75h15A2.25 2.25 0 0 1 21.75 12v.75m-8.69-6.44-2.12-2.12a1.5 1.5 0 0 0-1.061-.44H4.5A2.25 2.25 0 0 0 2.25 6v12a2.25 2.25 0 0 0 2.25 2.25h15A2.25 2.25 0 0 0 21.75 18V9a2.25 2.25 0 0 0-2.25-2.25h-5.379a1.5 1.5 0 0 1-1.06-.44Z" />
                </svg>
                Unpacked Folder
              </span>
            </button>
            <button
              onClick={() => { setTab('url'); setErrorMsg(''); }}
              className={`flex-1 py-3 text-sm font-medium text-center transition-colors border-b-2 ${
                tab === 'url'
                  ? 'border-emerald-500 text-emerald-600 dark:text-emerald-400'
                  : 'border-transparent text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-300'
              }`}
            >
              <span className="flex items-center justify-center gap-2">
                <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M13.19 8.688a4.5 4.5 0 0 1 1.242 7.244l-4.5 4.5a4.5 4.5 0 0 1-6.364-6.364l1.757-1.757m9.86-2.03a4.5 4.5 0 0 0-1.242-7.244l-4.5-4.5a4.5 4.5 0 0 0-6.364 6.364l1.757 1.757" />
                </svg>
                From URL
              </span>
            </button>
          </div>
        )}

        {/* Body */}
        <div className="px-6 py-5">
          {/* ── Idle: File Tab — file picker ── */}
          {isIdle && tab === 'file' && resumeTarget && <div className="mb-4 rounded-lg border border-emerald-200 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/30 p-3 text-sm text-gray-700 dark:text-gray-300"><p className="font-medium break-all">Resume {resumeTarget.name}</p><p className="mt-1">{formatFileSize(resumeTarget.offset)} of {formatFileSize(resumeTarget.size)} confirmed. Reselect the same archive name and size to continue.</p><button className="mt-2 underline text-emerald-700 dark:text-emerald-400" onClick={() => { setResumeTarget(null); setSelectedResumeId(null); }}>Choose a different upload</button></div>}
          {isIdle && tab === 'file' && pendingUploads.length > 0 && <details className="mb-4 rounded-lg border border-gray-200 dark:border-gray-700 p-3 text-sm"><summary className="cursor-pointer font-medium text-gray-700 dark:text-gray-300">Unfinished uploads ({pendingUploads.length})</summary><ul className="mt-3 space-y-3">{pendingUploads.map(upload => <li key={upload.uploadId} className="space-y-2"><p className="break-all text-gray-700 dark:text-gray-300">{upload.name}</p><p className="text-xs text-gray-500 dark:text-gray-400">{formatFileSize(upload.offset)} of {formatFileSize(upload.size)} confirmed</p><div className="flex gap-3"><button disabled={Boolean(pendingBusy)} onClick={() => { setResumeTarget(upload); setSelectedResumeId(upload.uploadId); setFile(null); setErrorMsg(''); }} className="text-emerald-700 dark:text-emerald-400 underline">Resume</button><button disabled={Boolean(pendingBusy)} onClick={() => discardPending(upload)} className="text-red-600 dark:text-red-400">Discard upload</button></div></li>)}</ul></details>}

          {isIdle && tab === 'file' && !file && (
            <ImportFileDropzone accept=".zip,.tar.bz2,.rar" hint={`Resumable .zip, .tar.bz2 and .rar uploads${maxUploadBytes ? ' — up to ' + formatFileSize(maxUploadBytes) : ''}`} onSelect={handleFileSelect} inputRef={fileInputRef} />
          )}

          {/* ── Idle: File Tab — file selected ── */}
          {isIdle && tab === 'file' && file && (
            <div className="flex items-center gap-3 p-4 bg-gray-50 dark:bg-gray-800/50 rounded-xl border border-gray-200 dark:border-gray-700">
              <div className="w-10 h-10 rounded-lg bg-blue-500/10 dark:bg-blue-500/20 flex items-center justify-center flex-shrink-0">
                <svg className="w-5 h-5 text-blue-600 dark:text-blue-400" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M20.25 7.5l-.625 10.632a2.25 2.25 0 01-2.247 2.118H6.622a2.25 2.25 0 01-2.247-2.118L3.75 7.5M10 11.25h4M3.375 7.5h17.25c.621 0 1.125-.504 1.125-1.125v-1.5c0-.621-.504-1.125-1.125-1.125H3.375c-.621 0-1.125.504-1.125 1.125v1.5c0 .621.504 1.125 1.125 1.125z" />
                </svg>
              </div>
              <div className="flex-1 min-w-0">
                <p className="text-sm font-medium text-gray-900 dark:text-white truncate">{file.name}</p>
                <p className="text-xs text-gray-500 dark:text-gray-400">{formatFileSize(file.size)}</p>
              </div>
              <button
                onClick={handleRemoveFile}
                className="w-8 h-8 flex items-center justify-center rounded-lg hover:bg-gray-200 dark:hover:bg-gray-700 text-gray-400 hover:text-red-500 dark:hover:text-red-400 transition-colors"
                aria-label="Remove file"
              >
                <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M6 18 18 6M6 6l12 12" />
                </svg>
              </button>
            </div>
          )}

          {/* ── Idle: Folder Tab ── */}
          {isIdle && tab === 'folder' && (
            <div className="space-y-4" data-testid="import-folder-panel">
              <input
                ref={folderInputRef}
                type="file"
                multiple
                {...{ webkitdirectory: '', directory: '' }}
                className="hidden"
                data-testid="import-folder-input"
                onChange={(e) => { if (e.target.files?.length) handleFolderList(e.target.files); e.target.value = ''; }}
              />
              {!folderSel ? (
                <div
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={handleFolderDrop}
                  onClick={() => folderInputRef.current?.click()}
                  role="button"
                  tabIndex={0}
                  onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') folderInputRef.current?.click(); }}
                  className="cursor-pointer rounded-xl border-2 border-dashed border-gray-300 dark:border-gray-600 hover:border-emerald-500 dark:hover:border-emerald-500 p-8 text-center transition-colors"
                >
                  <p className="text-sm font-semibold text-gray-800 dark:text-gray-100 m-0">Drop an unpacked Ren'Py folder here, or click to browse</p>
                  <p className="mt-2 mb-0 text-xs text-gray-500 dark:text-gray-400">Select a game folder containing game/ (with .rpy, .rpyc or .rpa files). Uploads without zipping first; existing folders are never overwritten.</p>
                </div>
              ) : (
                <div className="p-4 bg-gray-50 dark:bg-gray-800/50 rounded-xl border border-gray-200 dark:border-gray-700 space-y-2">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <p className="text-sm font-semibold text-gray-900 dark:text-white break-all m-0">{folderSel.rootName}</p>
                      <p className="text-xs text-gray-500 dark:text-gray-400 mt-1 mb-0">{folderSel.entries.length.toLocaleString()} files · {formatFileSize(folderSel.totalBytes)}</p>
                    </div>
                    <button type="button" onClick={() => { setFolderSel(null); setErrorMsg(''); }} className="text-xs text-red-600 dark:text-red-400 hover:underline">Remove</button>
                  </div>
                  <p className="text-[11px] text-gray-500 dark:text-gray-400 m-0">Finalization extracts .rpa archives and registers the game into the library under the same pipeline as archive imports.</p>
                </div>
              )}
            </div>
          )}

          {/* ── Idle: URL Tab ── */}
          {isIdle && tab === 'url' && (
            <div className="space-y-3">
              <div>
                <label htmlFor="import-url" className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1.5">
                  Remote Archive URL
                </label>
                <input
                  id="import-url"
                  type="url"
                  value={url}
                  onChange={(e) => { setUrl(e.target.value); setErrorMsg(''); }}
                  onKeyDown={(e) => { if (e.key === 'Enter' && url.trim()) handleUrlDownload(); }}
                  placeholder="https://example.com/game.zip"
                  className="w-full px-4 py-2.5 bg-gray-50 dark:bg-gray-800 border border-gray-300 dark:border-gray-600 rounded-lg text-sm text-gray-900 dark:text-white placeholder-gray-400 dark:placeholder-gray-500 focus:ring-2 focus:ring-emerald-500 focus:border-emerald-500 outline-none transition-colors"
                />
              </div>
              <p className="text-xs text-gray-400 dark:text-gray-500">
                The server will download and extract the archive. Supports .zip, .tar.bz2, and .rar.
              </p>
            </div>
          )}

          {(phase === 'uploading' || phase === 'paused') && <div className="space-y-4">
            <div className="p-4 bg-gray-50 dark:bg-gray-800/50 rounded-xl border border-gray-200 dark:border-gray-700 space-y-2">
              <p className="font-medium text-gray-900 dark:text-white break-all">{file?.name || (folderSel ? folderSel.rootName : resumeTarget?.name)}</p>
              <p role="status" className="text-sm text-gray-700 dark:text-gray-300">{tab === 'folder' ? (folderProgressLabel || 'Uploading folder…') : phase === 'paused' ? 'Upload paused' : ({ connecting: 'Connecting to upload service…', uploading: 'Uploading archive…', retrying: 'Connection interrupted — retrying…', confirming: 'Confirming completed upload…', accepted: 'Upload accepted' }[uploadMetrics?.stage] || 'Preparing upload…')}</p>

                <p className="text-xs text-gray-500 dark:text-gray-400">Sent: {formatFileSize(uploadMetrics?.sentBytes || 0)} of {formatFileSize(file?.size || resumeTarget?.size || 0)}</p>
                <p className="text-xs text-gray-500 dark:text-gray-400">Server confirmed: {formatFileSize(uploadMetrics?.confirmedBytes || 0)} · {formatFileSize(uploadMetrics?.bytesPerSecond || 0)}/s · Elapsed {Math.floor((uploadMetrics?.elapsedMs || 0) / 1000)}s</p>
                {uploadMetrics?.lastNetworkProgressAt && phase === 'uploading' && <p className="text-xs text-gray-500 dark:text-gray-400">Last transfer progress {Math.max(0, Math.floor((clock - uploadMetrics.lastNetworkProgressAt) / 1000))}s ago</p>}
              {uploadMetrics?.stage === 'retrying' && <p className="text-xs text-amber-700 dark:text-amber-300">{uploadMetrics.message}</p>}
              {uploadId && <p className="text-xs text-gray-500 dark:text-gray-400 break-all">Upload ID: {uploadId}</p>}
            </div>
            <ProgressBar progress={progress} color="blue" label="Upload progress" />
            <p className="text-xs text-gray-500 dark:text-gray-400">Keep this tab open while uploading. Pause or close to retain confirmed bytes, then reselect this archive to resume. Verification and extraction continue on the server after acceptance.</p>
            {errorMsg && <p role="alert" className="text-sm text-red-600 dark:text-red-400">{errorMsg}</p>}
          </div>}

          {/* ── Downloading (URL) ── */}
          {phase === 'downloading' && (
            <div className="space-y-4">
              <div className="flex items-center gap-3 p-4 bg-gray-50 dark:bg-gray-800/50 rounded-xl border border-gray-200 dark:border-gray-700">
                <div className="w-10 h-10 rounded-lg bg-blue-500/10 dark:bg-blue-500/20 flex items-center justify-center flex-shrink-0">
                  <svg className="w-5 h-5 text-blue-600 dark:text-blue-400 animate-pulse" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" d="M3 16.5v2.25A2.25 2.25 0 0 0 5.25 21h13.5A2.25 2.25 0 0 0 21 18.75V16.5M7.5 14.25 12 18.75m0 0 4.5-4.5M12 18.75V3" />
                  </svg>
                </div>
                <div className="flex-1 min-w-0">
                  <p className="text-sm font-medium text-gray-900 dark:text-white truncate">
                    Downloading from URL…
                  </p>
                  <p className="text-xs text-gray-500 dark:text-gray-400">
                    {totalBytes > 0
                      ? `${formatFileSize(downloadedBytes)} of ${formatFileSize(totalBytes)}`
                      : downloadedBytes > 0
                        ? `${formatFileSize(downloadedBytes)} downloaded`
                        : 'Starting download…'
                    }
                  </p>
                </div>
              </div>
              <ProgressBar
                progress={progress >= 0 ? progress : -1}
                color="blue"
                label="Downloading"
              />
            </div>
          )}

          {/* ── Extracting ── */}
          {phase === 'extracting' && (
            <div className="space-y-4">
              <div className="flex items-center gap-3 p-4 bg-gray-50 dark:bg-gray-800/50 rounded-xl border border-gray-200 dark:border-gray-700">
                <div className="w-10 h-10 rounded-lg bg-amber-500/10 dark:bg-amber-500/20 flex items-center justify-center flex-shrink-0">
                  <svg className="w-5 h-5 text-amber-600 dark:text-amber-400 animate-spin" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" d="M16.023 9.348h4.992v-.001M2.985 19.644v-4.992m0 0h4.992m-4.992 0 3.181 3.183a8.25 8.25 0 0 0 13.803-3.7M4.031 9.865a8.25 8.25 0 0 1 13.803-3.7l3.181 3.182" />
                  </svg>
                </div>
                <div className="flex-1 min-w-0">
                  <p className="text-sm font-medium text-gray-900 dark:text-white">
                    {stageLabels[jobStage] || 'Processing import'}
                  </p>
                  <p className="text-xs text-gray-500 dark:text-gray-400">
                    {jobId ? 'You can close this window and follow progress in Jobs.' : 'Waiting for upload confirmation…'}
                  </p>
                </div>
              </div>
              <ProgressBar progress={-1} color="amber" label={stageLabels[jobStage] || "Processing import"} />
            </div>
          )}

          {/* ── Success ── */}
          {isSuccess && (
            <div className="flex flex-col items-center justify-center py-8 text-center">
              <div className="w-16 h-16 rounded-full bg-emerald-100 dark:bg-emerald-500/20 flex items-center justify-center mb-4">
                <svg className="w-8 h-8 text-emerald-600 dark:text-emerald-400" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M9 12.75 11.25 15 15 9.75M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z" />
                </svg>
              </div>
              <h3 className="text-lg font-semibold text-gray-900 dark:text-white mb-1">Game Imported!</h3>
              {resultFolder && (
                <p className="text-sm text-gray-500 dark:text-gray-400">
                  Extracted to <code className="text-emerald-600 dark:text-emerald-400 bg-gray-100 dark:bg-gray-800 px-1.5 py-0.5 rounded text-xs">/games/{resultFolder}</code>
                </p>
              )}
              <p className="text-xs text-gray-400 dark:text-gray-500 mt-2">
                Library scan has been triggered automatically.
              </p>
            </div>
          )}

          {/* ── Error ── */}
          {isError && (
            <div className="flex flex-col items-center justify-center py-8 text-center">
              <div className="w-16 h-16 rounded-full bg-red-100 dark:bg-red-500/20 flex items-center justify-center mb-4">
                <svg className="w-8 h-8 text-red-600 dark:text-red-400" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v3.75m9-.75a9 9 0 1 1-18 0 9 9 0 0 1 18 0Zm-9 3.75h.008v.008H12v-.008Z" />
                </svg>
              </div>
              <h3 className="text-lg font-semibold text-gray-900 dark:text-white mb-1">Import Failed</h3>
              <p className="text-sm text-red-500 dark:text-red-400 max-w-sm">{errorMsg}</p>
            </div>
          )}

          {/* ── Inline error (validation) ── */}
          {(isIdle || isProcessing) && errorMsg && (
            <p className="mt-3 text-sm text-red-500 dark:text-red-400 text-center">{errorMsg}</p>
          )}
        </div>

        {/* Footer / Action Buttons */}
        <div className="flex flex-wrap items-center justify-end gap-3 px-6 py-4 border-t border-gray-200 dark:border-gray-800">
          {(jobId || uploadId) && <Link to={`/build-log/${jobId || uploadId}`} onClick={closeImport} className="text-sm text-emerald-600 dark:text-emerald-400">{phase === 'uploading' ? 'Pause & view log' : 'View log'}</Link>}
          {jobId && isProcessing && <button onClick={closeImport} className="px-3 py-2 text-sm text-gray-700 dark:text-gray-300">Continue in background</button>}
          {isIdle && (
            <>
              <button
                onClick={onClose}
                className="px-4 py-2 text-sm font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-800 rounded-lg transition-colors"
              >
                Cancel
              </button>
              <button
                onClick={handleUploadAction}
                disabled={!canSubmit}
                className="px-5 py-2 text-sm font-semibold text-white bg-emerald-600 hover:bg-emerald-500 disabled:bg-gray-300 dark:disabled:bg-gray-700 disabled:text-gray-500 dark:disabled:text-gray-500 disabled:cursor-not-allowed rounded-lg transition-colors duration-200 flex items-center gap-2"
              >
                {tab === 'file' || tab === 'folder' ? (
                  <>
                    <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor">
                      <path strokeLinecap="round" strokeLinejoin="round" d="M3 16.5v2.25A2.25 2.25 0 0 0 5.25 21h13.5A2.25 2.25 0 0 0 21 18.75V16.5m-13.5-9L12 3m0 0 4.5 4.5M12 3v13.5" />
                    </svg>
                    {tab === 'folder' ? 'Upload & Import Folder' : 'Upload & Import'}
                  </>
                ) : (
                  <>
                    <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" strokeWidth={2} stroke="currentColor">
                      <path strokeLinecap="round" strokeLinejoin="round" d="M3 16.5v2.25A2.25 2.25 0 0 0 5.25 21h13.5A2.25 2.25 0 0 0 21 18.75V16.5M7.5 14.25 12 18.75m0 0 4.5-4.5M12 18.75V3" />
                    </svg>
                    Download & Import
                  </>
                )}
              </button>
            </>
          )}

          {phase === 'uploading' && <button onClick={closeImport} className="px-3 py-2 text-sm text-gray-700 dark:text-gray-300">Pause & close</button>}
          {phase === 'paused' && <><button onClick={() => { setPhase('idle'); setFile(null); setErrorMsg(''); }} className="px-3 py-2 text-sm text-gray-700 dark:text-gray-300">Choose file</button><button onClick={handleFileUpload} disabled={!file} className="px-5 py-2 text-sm font-semibold text-white bg-emerald-600 hover:bg-emerald-500 rounded-lg">Resume upload</button></>}
          {(phase === 'paused' || isError || diagnostics.length > 0) && <button onClick={downloadDiagnostics} className="px-3 py-2 text-sm text-gray-700 dark:text-gray-300">Download diagnostics</button>}
          {isProcessing && (
            <button
              onClick={handleCancel}
              className="px-4 py-2 text-sm font-medium text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-500/10 rounded-lg transition-colors"
            >
              {phase === 'uploading' ? 'Pause' : 'Cancel'}
            </button>
          )}

          {isSuccess && (
            <button
              onClick={() => { onImported(); onClose(); }}
              className="px-5 py-2 text-sm font-semibold text-white bg-emerald-600 hover:bg-emerald-500 rounded-lg transition-colors duration-200"
            >
              Done
            </button>
          )}

          {isError && (
            <>
              <button
                onClick={onClose}
                className="px-4 py-2 text-sm font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-800 rounded-lg transition-colors"
              >
                Close
              </button>
              <button
                onClick={handleRetry}
                className="px-5 py-2 text-sm font-semibold text-white bg-blue-600 hover:bg-blue-500 rounded-lg transition-colors duration-200"
              >
                Try Again
              </button>
            </>
          )}
        </div>

      {/* Shimmer animation for indeterminate progress bar */}
      <style>{`
        @keyframes shimmer {
          0% { transform: translateX(-100%); }
          100% { transform: translateX(400%); }
        }
      `}</style>
    </ImportDialog>
  );
}

/**
 * Reusable progress bar component — determinate or indeterminate.
 *
 * @param {{ progress: number, color: 'blue'|'amber', label: string }} props
 *   progress: 0-100 for determinate, -1 for indeterminate shimmer
 */
function ProgressBar({ progress, color, label }) {
  const isDeterminate = progress >= 0;
  const gradientClass =
    color === 'amber'
      ? 'from-transparent via-amber-500 to-transparent'
      : 'from-transparent via-blue-500 to-transparent';
  const barClass =
    color === 'amber'
      ? 'bg-gradient-to-r from-amber-500 to-amber-600'
      : 'bg-gradient-to-r from-blue-500 to-blue-600';

  return (
    <div className="space-y-2">
      <div className="w-full h-2.5 bg-gray-200 dark:bg-gray-700 rounded-full overflow-hidden">
        {isDeterminate ? (
          <div
            className={`h-full ${barClass} rounded-full transition-all duration-300 ease-out`}
            style={{ width: `${progress}%` }}
          />
        ) : (
          <div className="h-full w-full rounded-full overflow-hidden relative">
            <div
              className={`absolute h-full w-1/3 bg-gradient-to-r ${gradientClass} rounded-full`}
              style={{ animation: 'shimmer 1.5s ease-in-out infinite' }}
            />
          </div>
        )}
      </div>
      <div className="flex justify-between text-xs text-gray-400 dark:text-gray-500">
        <span>{label}</span>
        <span>{isDeterminate ? `${progress}%` : 'Please wait…'}</span>
      </div>
    </div>
  );
}

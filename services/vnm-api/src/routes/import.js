import { createWriteStream } from 'node:fs';
import { mkdir, rm, stat, open } from 'node:fs/promises';
import { join, basename, dirname, resolve, sep } from 'node:path';
import { Transform } from 'node:stream';
import { getImportUploads, IMPORT_CHUNK_BYTES } from '../services/importUploads.js';
import { randomUUID } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { archiveType, registerImportJobs } from '../services/importJobs.js';

export default async function importRoutes(app) {
  const games = process.env.GAMES_PATH || '/games';
  const maxBytes = (Number(process.env.MAX_IMPORT_SIZE_MB) || 24576) * 1024 * 1024;
  registerImportJobs(app, games, maxBytes);
  const uploads = getImportUploads(app);
  app.addHook('preHandler', async (request, reply) => {
    if (request.user?.role !== 'admin') return reply.code(request.user ? 403 : 401).send({ message: 'Admin access required.' });
  });
  app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer', bodyLimit: IMPORT_CHUNK_BYTES }, (request, body, done) => done(null, body));
  app.addHook('onError', async (request, reply, error) => {
    if (request.params?.id && request.user?.userId && request.url.includes('/import-uploads/')) await uploads.recordFailure(request.params.id, request.user.userId, error, request.id);
  });
  const cleanupTimer = setInterval(() => uploads.cleanup().catch(error => app.log.warn({ error: error.message }, 'Upload cleanup failed')), 5 * 60 * 1000);
  cleanupTimer.unref();
  app.addHook('onClose', async () => { clearInterval(cleanupTimer); await uploads.stop(); });
  app.get('/library/import-uploads/limits', async () => uploads.limits());
  app.get('/library/import-uploads', async request => uploads.list(request.user.userId));
  app.post('/library/import-uploads', async (request, reply) => {
    const result = await uploads.create(request.user.userId, request.body);
    reply.header('X-Upload-Id', result.uploadId);
    return reply.code(201).send(result);
  });
  app.get('/library/import-uploads/:id', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    return uploads.get(request.params.id, request.user.userId);
  });
  app.put('/library/import-uploads/:id/chunk', { bodyLimit: IMPORT_CHUNK_BYTES }, async (request, reply) => {
    reply.header('X-Upload-Id', request.params.id);
    return uploads.chunk(request.params.id, request.user.userId, Number(request.query.offset), request.body, request.headers['x-chunk-sha256'], request.id);
  });
  app.post('/library/import-uploads/:id/complete', async (request, reply) => reply.code(202).send(await uploads.complete(request.params.id, request.user.userId)));
  app.delete('/library/import-uploads/:id', async (request, reply) => {
    if (!await uploads.cancel(request.params.id, request.user.userId)) return reply.code(409).send({ message: 'Upload already handed to the importer. Use Jobs to cancel processing.' });
    return { cancelled: true };
  });
  app.post('/library/import', { bodyLimit: maxBytes }, async (request, reply) => {
    const data = await request.file({ limits: { fileSize: maxBytes } });
    if (!data) return reply.code(400).send({ message: 'Select a game archive.' });
    const name = basename(data.filename || 'import.zip'), suffix = archiveType(name);
    if (!suffix) { data.file.resume(); return reply.code(400).send({ message: 'Select a .zip, .tar.bz2, or .rar archive.' }); }
    const id = randomUUID(), directory = app.jobRunner.directory(id), archive = join(directory, `archive${suffix}`);
    let accepted = false;
    try {
      await mkdir(directory, { recursive: true });
      let received = 0, lastReport = 0;
      const progress = new Transform({ transform(chunk, encoding, callback) {
        received += chunk.length;
        if (Date.now() - lastReport > 10000) { lastReport = Date.now(); request.log.info({ uploadId: id, receivedBytes: received }, 'Legacy import receiving bytes'); }
        callback(null, chunk);
      } });
      request.log.info({ uploadId: id, maxBytes }, 'Legacy import upload started');
      await pipeline(data.file, progress, createWriteStream(archive));
      if (data.file.truncated) throw Object.assign(new Error('Upload exceeds the import size limit.'), { statusCode: 413 });
      if (!(await stat(archive)).size) throw Object.assign(new Error('The uploaded archive is empty.'), { statusCode: 400 });
      const uploaded = await open(archive, 'r+');
      try { await uploaded.sync(); } finally { await uploaded.close(); }
      await app.jobRunner.create({ id, kind: 'import', ownerId: request.user?.userId, title: name, input: { name, archive } });
      accepted = true; app.jobRunner.wake();
      return reply.code(202).send({ jobId: id, status: 'queued', message: 'Upload accepted. Processing continues in the background.' });
    } finally {
      if (!accepted) await rm(directory, { recursive: true, force: true });
    }
  });
  app.post('/library/import-url', async (request, reply) => {
    const value = request.body?.url;
    let url;
    try { url = new URL(value); if (!['http:', 'https:'].includes(url.protocol)) throw new Error(); }
    catch { return reply.code(400).send({ message: 'Enter a valid HTTP or HTTPS download URL.' }); }
    let name = basename(url.pathname) || 'download.zip';
    if (!archiveType(name)) name += '.zip';
    const job = await app.jobRunner.create({ kind: 'import', ownerId: request.user?.userId, title: name, input: { name, url: url.href } });
    app.jobRunner.wake();
    return reply.code(202).send({ jobId: job.id, status: 'queued' });
  });

  // ── Unpacked folder upload (admin) ──────────────────────────────────────
  // Client uploads file batches to staging under /games/.vnm-staging/folder-<id>.
  // Each part's filename is encodeURIComponent(relativePath) so busboy's basename
  // sanitization cannot strip directory structure; we decode and validate segments.
  const uuidRe = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
  const stagingFor = uploadId => join(games, '.vnm-staging', `folder-${uploadId}`);

  function safeRelativePath(raw) {
    if (typeof raw !== 'string' || !raw || raw.length > 1024 || raw.includes('\0')) return null;
    const norm = raw.replace(/\\/g, '/');
    if (norm.startsWith('/') || /^[a-zA-Z]:/.test(norm)) return null;
    const segs = norm.split('/');
    if (segs.some(s => !s || s === '.' || s === '..' || s.length > 255)) return null;
    return segs.join('/');
  }

  app.post('/library/import-folder/:uploadId', { bodyLimit: maxBytes }, async (request, reply) => {
    const { uploadId } = request.params;
    if (!uuidRe.test(uploadId)) return reply.code(400).send({ message: 'Invalid folder upload ID.' });
    if (typeof request.isMultipart !== 'function' || !request.isMultipart()) return reply.code(406).send({ message: 'Multipart form data required.' });
    const staging = stagingFor(uploadId);
    const rootResolved = resolve(staging) + sep;
    let filesWritten = 0, bytesWritten = 0;
    try {
      for await (const part of request.parts({ limits: { fileSize: maxBytes, files: 5000, fields: 50, parts: 5200 } })) {
        if (part.type !== 'file') continue;
        let decoded;
        try { decoded = decodeURIComponent(part.filename || ''); }
        catch { throw Object.assign(new Error('Invalid file path encoding.'), { statusCode: 400 }); }
        const rel = safeRelativePath(decoded);
        if (!rel) { part.file.resume(); throw Object.assign(new Error(`Unsafe relative file path: ${String(part.filename).slice(0, 120)}`), { statusCode: 400 }); }
        const dest = resolve(staging, rel);
        if (!dest.startsWith(rootResolved)) { part.file.resume(); throw Object.assign(new Error('File path escapes staging directory.'), { statusCode: 400 }); }
        await mkdir(dirname(dest), { recursive: true });
        const counter = new Transform({ transform(chunk, _enc, cb) {
          bytesWritten += chunk.length;
          if (bytesWritten > maxBytes) return cb(Object.assign(new Error('Folder upload exceeds the size limit.'), { statusCode: 413 }));
          cb(null, chunk);
        } });
        await pipeline(part.file, counter, createWriteStream(dest));
        if (part.file.truncated) throw Object.assign(new Error('A file in the folder exceeds the upload size limit.'), { statusCode: 413 });
        filesWritten++;
      }
      return { ok: true, filesWritten, bytesWritten };
    } catch (err) {
      // Never leave a half-written folder staging set that could be finalized.
      await rm(staging, { recursive: true, force: true }).catch(() => {});
      throw err;
    }
  });

  app.post('/library/import-folder/:uploadId/complete', async (request, reply) => {
    const { uploadId } = request.params;
    if (!uuidRe.test(uploadId)) return reply.code(400).send({ message: 'Invalid folder upload ID.' });
    const rawName = typeof request.body?.rootName === 'string' ? request.body.rootName : '';
    const folder = rawName.replace(/\.\./g, '').replace(/[/\\:*?"<>|\x00-\x1f]/g, '').trim().replace(/^\.+/, '');
    if (!folder || folder.startsWith('.vnm-')) return reply.code(400).send({ message: 'A valid root folder name is required.' });
    const staging = stagingFor(uploadId);
    if (!(await stat(staging).then(s => s.isDirectory()).catch(() => false))) {
      return reply.code(404).send({ message: 'No staged files found for this folder upload. Upload the files first.' });
    }
    const target = join(games, folder);
    if (await stat(target).then(() => true, () => false)) {
      await rm(staging, { recursive: true, force: true }).catch(() => {});
      return reply.code(409).send({ code: 'FOLDER_EXISTS', message: `A folder named "${folder}" already exists in the games library.` });
    }
    try {
      const job = await app.jobRunner.create({ kind: 'import', ownerId: request.user.userId, title: folder,
        input: { name: folder, folderStaging: staging, folderTargetName: folder } });
      app.jobRunner.wake();
      return reply.code(202).send({ jobId: job.id, status: 'queued' });
    } catch (err) {
      await rm(staging, { recursive: true, force: true }).catch(() => {});
      throw err;
    }
  });

  app.delete('/library/import-folder/:uploadId', async (request, reply) => {
    const { uploadId } = request.params;
    if (!uuidRe.test(uploadId)) return reply.code(400).send({ message: 'Invalid folder upload ID.' });
    await rm(stagingFor(uploadId), { recursive: true, force: true });
    return { ok: true };
  });
}

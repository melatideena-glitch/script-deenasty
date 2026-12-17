const ALLOWED_MODELS = {
  'gemini-3.1-flash-lite': true,
  'gemini-3-flash': true,
  'gemini-2.5-flash': true,
  'gemini-2.5-flash-lite': true,
  'gemini-3.1-pro': true,
  'gemma-4-31b-it': true
};

const GEMINI_HOST = 'https://generativelanguage.googleapis.com';

function extractJson(rawText) {
  const cleaned = String(rawText || '')
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  try {
    return JSON.parse(cleaned);
  } catch (e) {
    const match = cleaned.match(/\{[\s\S]*\}/);
    if (!match) {
      throw new Error('Format hasil dari AI tidak terbaca sebagai JSON. Coba klik generate lagi.');
    }
    return JSON.parse(match[0]);
  }
}

function sleep(ms) {
  return new Promise(function (resolve) {
    setTimeout(resolve, ms);
  });
}

async function waitForFileActive(apiKey, fileName) {
  for (let i = 0; i < 20; i++) {
    const checkUrl = GEMINI_HOST + '/v1beta/' + fileName + '?key=' + encodeURIComponent(apiKey);
    const res = await fetch(checkUrl, { method: 'GET' });
    const data = await res.json();

    if (!res.ok) {
      throw new Error((data && data.error && data.error.message) || 'Gagal mengecek status video di Google.');
    }

    if (data.state === 'ACTIVE') {
      return data;
    }
    if (data.state === 'FAILED') {
      throw new Error('Google gagal memproses file video ini. Coba format MP4 standar.');
    }

    await sleep(1500);
  }
  throw new Error('Pemrosesan video terlalu lama (timeout). Coba video dengan durasi/ukuran lebih kecil.');
}

function readRawBody(req) {
  return new Promise(function (resolve, reject) {
    if (Buffer.isBuffer(req.body)) {
      resolve(req.body);
      return;
    }
    if (typeof req.body === 'string') {
      resolve(Buffer.from(req.body));
      return;
    }

    const chunks = [];
    req.on('data', function (chunk) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    req.on('end', function () {
      resolve(Buffer.concat(chunks));
    });
    req.on('error', function (err) {
      reject(err);
    });
  });
}

async function handler(req, res) {
  try {
    if (req.method !== 'POST') {
      return res.status(405).json({ error: 'Method not allowed' });
    }

    const apiKey = String((process.env && process.env.GEMINI_API_KEY) || '').trim();
    if (!apiKey) {
      return res.status(500).json({ error: 'GEMINI_API_KEY belum diatur di Environment Variables Vercel.' });
    }

    const mode = String((req.headers && req.headers['x-upload-mode']) || '').trim();

    if (mode === 'upload_chunk') {
      const uploadUrl = decodeURIComponent(String((req.headers && req.headers['x-session-upload-url']) || ''));
      const offset = String((req.headers && req.headers['x-chunk-offset']) || '0');
      const command = String((req.headers && req.headers['x-chunk-command']) || 'upload, finalize');
      const mimeType = String((req.headers && req.headers['x-file-mime']) || 'video/mp4');

      if (!uploadUrl || !/^https:\/\//i.test(uploadUrl)) {
        return res.status(400).json({ error: 'Session upload URL tidak valid atau kosong.' });
      }

      const rawBuffer = await readRawBody(req);
      if (!rawBuffer || rawBuffer.length === 0) {
        return res.status(400).json({ error: 'Potongan data video (chunk) kosong (0 byte).' });
      }

      const upRes = await fetch(uploadUrl, {
        method: 'POST',
        headers: {
          'Content-Type': mimeType,
          'Content-Length': String(rawBuffer.length),
          'X-Goog-Upload-Offset': offset,
          'X-Goog-Upload-Command': command
        },
        body: rawBuffer
      });

      const upText = await upRes.text();
      let upJson = null;
      try {
        upJson = JSON.parse(upText);
      } catch (e) {
        upJson = null;
      }

      if (!upRes.ok) {
        const googleErr = (upJson && upJson.error && upJson.error.message) || upText.slice(0, 220) || 'Bad Request';
        return res.status(upRes.status || 400).json({
          error: 'Gagal upload chunk video (' + upRes.status + '): ' + googleErr
        });
      }

      return res.status(200).json(upJson || { ok: true });
    }

    const rawJsonBuf = await readRawBody(req);
    let body = {};
    try {
      body = JSON.parse(rawJsonBuf.toString('utf8') || '{}');
    } catch (e) {
      body = req.body && typeof req.body === 'object' ? req.body : {};
    }

    const action = body.action || 'generate';

    if (action === 'init_upload') {
      const mimeType = String(body.mimeType || 'video/mp4').trim();
      const fileSize = Number(body.fileSize) || 0;
      const displayName = String(body.displayName || 'uploaded-video.mp4').trim();

      if (!fileSize) {
        return res.status(400).json({ error: 'Ukuran file video tidak valid.' });
      }

      const initUrl = GEMINI_HOST + '/upload/v1beta/files?key=' + encodeURIComponent(apiKey);
      const initRes = await fetch(initUrl, {
        method: 'POST',
        headers: {
          'X-Goog-Upload-Protocol': 'resumable',
          'X-Goog-Upload-Command': 'start',
          'X-Goog-Upload-Header-Content-Length': String(fileSize),
          'X-Goog-Upload-Header-Content-Type': mimeType,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          file: { display_name: displayName }
        })
      });

      const googleUploadUrl = initRes.headers.get('x-goog-upload-url');
      if (!initRes.ok || !googleUploadUrl) {
        const errText = await initRes.text();
        return res.status(initRes.status || 500).json({
          error: 'Gagal memulai sesi upload video ke Gemini: ' + errText.slice(0, 180)
        });
      }

      return res.status(200).json({ uploadUrl: googleUploadUrl });
    }

    const fileUri = String(body.fileUri || '').trim();
    const fileName = String(body.fileName || '').trim();
    const mimeType = String(body.mimeType || 'video/mp4').trim();
    const selectedModel = ALLOWED_MODELS[body.model] ? body.model : 'gemini-3.1-flash-lite';
    const targetDuration = Number(body.duration) || 30;
    const scriptStyle = String(body.style || 'Dokumenter & Fakta Menarik').trim();
    const extraInstruction = String(body.extraInstruction || '').trim();

    if (!fileUri) {
      return res.status(400).json({ error: 'File video belum diunggah.' });
    }

    if (fileName) {
      await waitForFileActive(apiKey, fileName);
    }

    const sceneCount = Math.max(2, Math.min(10, Math.round(targetDuration / 7.5)));
    const secPerScene = Math.round(targetDuration / sceneCount);

    const promptText = [
      'Kamu adalah produser dan penulis naskah video pendek vertikal (YouTube Shorts, Reels, TikTok) profesional.',
      '',
      'Tugas utamamu:',
      '1. Tonton dan dengarkan seluruh isi video yang dilampirkan secara teliti (baik visual, teks di layar, maupun audio/percakapan di dalamnya

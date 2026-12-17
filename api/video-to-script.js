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

module.exports = async function handler(req, res) {
  try {
    if (req.method !== 'POST') {
      return res.status(405).json({ error: 'Method not allowed' });
    }

    const apiKey = String((process.env && process.env.GEMINI_API_KEY) || '').trim();
    if (!apiKey) {
      return res.status(500).json({ error: 'GEMINI_API_KEY belum diatur di Environment Variables Vercel.' });
    }

    const mode = String((req.headers && req.headers['x-upload-mode']) || '').trim();

    // Mode upload biner per chunk dari browser ke server lalu ke Gemini File API
    if (mode === 'upload_chunk') {
      const uploadUrl = decodeURIComponent(String((req.headers && req.headers['x-session-upload-url']) || ''));
      const offset = String((req.headers && req.headers['x-chunk-offset']) || '0');
      const command = String((req.headers && req.headers['x-chunk-command']) || 'upload, finalize');

      if (!uploadUrl) {
        return res.status(400).json({ error: 'Session upload URL tidak ditemukan.' });
      }

      const rawBuffer = await readRawBody(req);
      const upRes = await fetch(uploadUrl, {
        method: 'POST',
        headers: {
          'Content-Length': String(rawBuffer.length),
          'X-Goog-Upload-Offset': offset,
          'X-Goog-Upload-Command': command
        },
        body: rawBuffer
      });

      const upText = await upRes.text();
      let upJson = {};
      try {
        upJson = JSON.parse(upText);
      } catch (e) {
        upJson = {};
      }

      if (!upRes.ok) {
        return res.status(upRes.status || 500).json({
          error: (upJson && upJson.error && upJson.error.message) || ('Gagal upload chunk video (' + upRes.status + ')')
        });
      }

      return res.status(200).json(upJson);
    }

    let body = req.body || {};
    if (typeof body === 'string') {
      try {
        body = JSON.parse(body);
      } catch (e) {
        body = {};
      }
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
          error: 'Gagal memulai sesi upload video ke Gemini: ' + errText.slice(0, 160)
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
      '1. Tonton dan dengarkan seluruh isi video yang dilampirkan secara teliti (baik visual, teks di layar, maupun audio/percakapan di dalamnya).',
      '2. Rangkum apa isi/kejadian utama di dalam video tersebut secara akurat dalam Bahasa Indonesia (2-3 kalimat).',
      '3. Ubah isi video tersebut menjadi naskah voiceover/narasi video short dengan ketentuan:',
      '   - Target total durasi video short: SEKITAR ' + targetDuration + ' DETIK.',
      '   - Bagi naskah menjadi TEPAT ' + sceneCount + ' adegan (masing-masing berdurasi sekitar ' + secPerScene + ' detik, sekitar 14-20 kata Bahasa Indonesia per adegan agar pas dibacakan natural).',
      '   - Gaya naskah WAJIB mengikuti gaya: "' + scriptStyle + '".',
      extraInstruction ? ('   - Catatan tambahan dari pengguna: "' + extraInstruction + '".') : '',
      '   - Adegan 1 harus berupa HOOK pembuka yang kuat dalam 3 detik pertama agar penonton tidak scroll.',
      '   - Adegan terakhir harus berupa penutup yang ngena atau pancingan komentar.',
      '4. Untuk setiap adegan, berikan juga saran visual / cuplikan mana dari video asli yang cocok ditampilkan pada detik tersebut.',
      '5. Buatkan judul, deskripsi, dan hashtag yang TERPISAH untuk YouTube Shorts dan Facebook Reels.',
      '',
      'Kembalikan jawaban HANYA dalam format JSON murni (tanpa markdown ```json) dengan struktur persis seperti ini:',
      '{',
      '  "videoSummary": "Ringkasan akurat kejadian/isi video yang diunggah",',
      '  "recommendedHook": "Kalimat hook utama paling menarik",',
      '  "estimatedDuration": "' + targetDuration + ' Detik (' + sceneCount + ' Adegan)",',
      '  "styleUsed": ' + JSON.stringify(scriptStyle) + ',',
      '  "youtube": {',
      '    "title": "Judul SEO menarik untuk YouTube Shorts",',
      '    "description": "Deskripsi YouTube Shorts",',
      '    "hashtags": ["#Shorts", "#hashtag2", "#hashtag3"]',
      '  },',
      '  "facebook": {',
      '    "title": "Judul / Caption pembuka untuk Facebook Reels",',
      '    "description": "Deskripsi Facebook Reels",',
      '    "hashtags": ["#Reels", "#hashtag2", "#hashtag3"]',
      '  },',
      '  "scenes": [',
      '    {',
      '      "sceneNumber": 1,',
      '      "timeRange": "00:00 - 00:0' + secPerScene + '",',
      '      "narration": "Naskah narasi Bahasa Indonesia yang dibacakan pada bagian ini",',
      '      "visualCue": "Saran potongan visual dari video asli / teks layar singkat"',
      '    }',
      '  ]',
      '}'
    ].filter(Boolean).join('\n');

    const genUrl = GEMINI_HOST + '/v1beta/models/' + selectedModel + ':generateContent?key=' + encodeURIComponent(apiKey);
    const genRes = await fetch(genUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [
          {
            parts: [
              {
                file_data: {
                  mime_type: mimeType,
                  file_uri: fileUri
                }
              },
              {
                text: promptText
              }
            ]
          }
        ],
        generationConfig: {
          temperature: 0.75
        }
      })
    });

    const rawBody = await genRes.text();
    let data;
    try {
      data = JSON.parse(rawBody);
    } catch (e) {
      return res.status(genRes.status || 500).json({
        error: 'Respons bukan JSON dari Gemini API: ' + rawBody.slice(0, 140)
      });
    }

    if (!genRes.ok) {
      const baseMsg = (data && data.error && data.error.message) || 'Gagal menganalisis video dengan Gemini API';
      return res.status(genRes.status).json({ error: baseMsg });
    }

    let resParts = [];
    if (data && data.candidates && data.candidates[0] && data.candidates[0].content && Array.isArray(data.candidates[0].content.parts)) {
      resParts = data.candidates[0].content.parts;
    }
    const rawText = resParts.map(function (p) { return (p && p.text) || ''; }).join('').trim();
    if (!rawText) {
      return res.status(500).json({ error: 'Respons kosong dari Gemini API.' });
    }

    const parsed = extractJson(rawText);

    return res.status(200).json({
      videoSummary: parsed.videoSummary || '',
      recommendedHook: parsed.recommendedHook || '',
      estimatedDuration: parsed.estimatedDuration || (targetDuration + ' Detik'),
      styleUsed: parsed.styleUsed || scriptStyle,
      youtube: parsed.youtube || { title: '', description: '', hashtags: [] },
      facebook: parsed.facebook || { title: '', description: '', hashtags: [] },
      scenes: Array.isArray(parsed.scenes) ? parsed.scenes : [],
      usedModel: selectedModel
    });
  } catch (err) {
    return res.status(500).json({ error: (err && err.message) || 'Terjadi kesalahan server.' });
  }
};

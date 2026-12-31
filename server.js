// وسيط جيمناي لمساعد الطلاب — علبة أدواتي
// Node بدون أي مكتبات خارجية. المفتاح يبقى هنا على الخادم فقط (متغير بيئة)،
// ولا يصل أبداً إلى متصفح الزائر.
'use strict';

const http = require('node:http');

const PORT = Number(process.env.PORT) || 3000;
const MODEL = (process.env.GEMINI_MODEL || 'gemini-flash-latest').trim();
const API_KEY = (process.env.GEMINI_API_KEY || '').trim();

// حدود الحماية (قابلة للتعديل من متغيرات البيئة)
const RATE_LIMIT_MAX = Number(process.env.RATE_LIMIT_MAX) || 20; // طلب لكل IP
const RATE_LIMIT_WINDOW_MS = Number(process.env.RATE_LIMIT_WINDOW_MS) || 10 * 60 * 1000; // خلال 10 دقائق
const MAX_BODY_BYTES = 32 * 1024;
const MAX_MESSAGES = 20;
const MAX_MESSAGE_CHARS = 4000;
const MAX_TOTAL_CHARS = 12000;
const UPSTREAM_TIMEOUT_MS = Number(process.env.UPSTREAM_TIMEOUT_MS) || 30000; // مهلة كل محاولة
const UPSTREAM_MAX_ATTEMPTS = 3;
const sleep = ms => new Promise(r => setTimeout(r, ms));

const SYSTEM_PROMPT =
  'أنت مساعد دراسي ودود للطلاب العرب. جاوب بالعربية البسيطة الواضحة، ' +
  'اشرح خطوة بخطوة وبأمثلة قصيرة من الحياة اليومية، وشجّع الطالب. ' +
  'ساعد الطالب يفهم ويحل بنفسه بدل إعطاء الجواب جاهزاً فقط عندما يكون واجباً. ' +
  'إذا ما عرفت الجواب أو كان السؤال خارج الدراسة، قل ذلك بصراحة ووجّهه بلطف. ' +
  'خلي إجاباتك مختصرة ومنظمة، واستخدم عناوين أو نقاط عند الحاجة.';

// المواقع المسموح لها باستخدام الوسيط فقط
function isAllowedOrigin(origin) {
  if (!origin) return false;
  let url;
  try { url = new URL(origin); } catch { return false; }
  if (url.hostname === 'olbatadawati.duckdns.org') return true;
  if (url.hostname === 'localhost' || url.hostname === '127.0.0.1') return true;
  return false;
}

function corsHeaders(origin) {
  if (!isAllowedOrigin(origin)) return {};
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin',
  };
}

function sendJson(res, status, obj, origin) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...corsHeaders(origin),
  });
  res.end(body);
}

// حدّ المعدل لكل IP (ذاكرة مؤقتة — يكفي لخدمة صغيرة)
const hits = new Map(); // ip -> [timestamps]
function rateLimited(ip) {
  const now = Date.now();
  const arr = (hits.get(ip) || []).filter(t => now - t < RATE_LIMIT_WINDOW_MS);
  if (arr.length >= RATE_LIMIT_MAX) {
    hits.set(ip, arr);
    return true;
  }
  arr.push(now);
  hits.set(ip, arr);
  if (hits.size > 5000) { // تنظيف بسيط حتى لا تكبر الذاكرة
    for (const [k, v] of hits) {
      if (!v.length || now - v[v.length - 1] >= RATE_LIMIT_WINDOW_MS) hits.delete(k);
    }
  }
  return false;
}

function clientIp(req) {
  // خلف بروكسي Render يأتي IP الحقيقي في x-forwarded-for
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.trim()) return fwd.split(',')[0].trim();
  return req.socket.remoteAddress || 'unknown';
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('too-large'), { code: 'TOO_LARGE' }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

// تحويل رسائل الواجهة {role, content} إلى صيغة Gemini، مع تجاهل أي system
// يرسله الزائر (نستخدم تعليماتنا الثابتة أعلاه دائماً).
function toGeminiContents(messages) {
  const contents = [];
  let total = 0;
  for (const m of messages) {
    if (!m || typeof m.content !== 'string') continue;
    const text = m.content.trim();
    if (!text) continue;
    if (text.length > MAX_MESSAGE_CHARS) return { error: 'رسالتك طويلة كثيراً، قصّرها شوي وجرّب مرة ثانية.' };
    total += text.length;
    if (total > MAX_TOTAL_CHARS) return { error: 'المحادثة صارت طويلة كثيراً، ابدأ محادثة جديدة.' };
    if (m.role === 'user') contents.push({ role: 'user', parts: [{ text }] });
    else if (m.role === 'assistant' || m.role === 'model') contents.push({ role: 'model', parts: [{ text }] });
    // system أو أي دور آخر: نتجاهله
  }
  // Gemini يطلب أن تبدأ المحادثة برسالة مستخدم
  while (contents.length && contents[0].role !== 'user') contents.shift();
  if (!contents.length || contents[contents.length - 1].role !== 'user') {
    return { error: 'اكتب سؤالك أولاً.' };
  }
  return { contents: contents.slice(-MAX_MESSAGES) };
}

async function askGemini(contents) {
  const url = 'https://generativelanguage.googleapis.com/v1beta/models/' +
    encodeURIComponent(MODEL) + ':generateContent';
  const body = JSON.stringify({
    systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
    contents,
    generationConfig: { temperature: 0.7, maxOutputTokens: 800 },
  });
  let lastError = { error: 'المساعد مشغول حالياً، جرّب بعد شوي.', status: 502 };

  for (let attempt = 1; attempt <= UPSTREAM_MAX_ATTEMPTS; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
    try {
      const res = await fetch(url, {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'Content-Type': 'application/json',
          // المفتاح في ترويسة، لا في الرابط، حتى لا يظهر في السجلات
          'x-goog-api-key': API_KEY,
        },
        body,
      });
      if (!res.ok) {
        // لا نمرّر نص خطأ جوجل للزائر (قد يحتوي تفاصيل حساب)
        globalThis.__lastUpstreamStatus = res.status;
        console.error(`Gemini upstream error, status: ${res.status}, attempt: ${attempt}/${UPSTREAM_MAX_ATTEMPTS}`);
        await res.text().catch(() => '');
        lastError = { error: 'المساعد مشغول حالياً، جرّب بعد شوي.', status: 502 };
        const retryable = res.status === 429 || res.status >= 500;
        if (!retryable || attempt === UPSTREAM_MAX_ATTEMPTS) return lastError;
        const retryAfter = Number(res.headers.get('retry-after'));
        const backoff = Number.isFinite(retryAfter) && retryAfter > 0
          ? Math.min(retryAfter * 1000, 10000)
          : 800 * 2 ** (attempt - 1);
        await sleep(backoff);
        continue;
      }
      const data = await res.json();
      const parts = data?.candidates?.[0]?.content?.parts || [];
      const reply = parts.map(part => part.text || '').join('').trim();
      if (!reply) return { error: 'ما قدرت أجاوب على هالسؤال، جرّب صياغة ثانية.', status: 502 };
      return { reply };
    } catch (err) {
      // أخطاء الشبكة والمهلة مؤقتة غالباً، فنعيد المحاولة قبل إظهار خطأ للزائر
      console.error(`Gemini request failed: ${err.name}, attempt: ${attempt}/${UPSTREAM_MAX_ATTEMPTS}`);
      lastError = { error: 'تعذّر الاتصال بالمساعد، جرّب مرة ثانية.', status: 502 };
      if (attempt === UPSTREAM_MAX_ATTEMPTS) return lastError;
      await sleep(800 * 2 ** (attempt - 1));
    } finally {
      clearTimeout(timer);
    }
  }
  return lastError;
}

const server = http.createServer(async (req, res) => {
  const origin = req.headers.origin;
  const path = (req.url || '/').split('?')[0];

  if (path === '/health' && req.method === 'GET') {
    return sendJson(res, 200, { ok: true, model: MODEL, keyConfigured: Boolean(API_KEY), lastUpstreamStatus: globalThis.__lastUpstreamStatus||null }, origin);
  }

  if (path === '/' && req.method === 'GET') {
    return sendJson(res, 200, { ok: true, service: 'gemini-proxy', health: '/health' }, origin);
  }

  if (path !== '/chat') {
    return sendJson(res, 404, { error: 'غير موجود.' }, origin);
  }

  // CORS: فقط موقع علبة أدواتي والتطوير المحلي
  if (origin && !isAllowedOrigin(origin)) {
    return sendJson(res, 403, { error: 'غير مسموح من هذا الموقع.' }, null);
  }
  if (req.method === 'OPTIONS') {
    res.writeHead(204, corsHeaders(origin));
    return res.end();
  }
  if (req.method !== 'POST') {
    return sendJson(res, 405, { error: 'استخدم POST.' }, origin);
  }

  if (rateLimited(clientIp(req))) {
    return sendJson(res, 429, { error: 'أسئلة كثيرة بوقت قصير، استنى شوي وجرّب مرة ثانية.' }, origin);
  }

  let payload;
  try {
    const raw = await readBody(req);
    payload = JSON.parse(raw || '{}');
  } catch (err) {
    if (err.code === 'TOO_LARGE') {
      return sendJson(res, 413, { error: 'الطلب كبير كثيراً.' }, origin);
    }
    return sendJson(res, 400, { error: 'طلب غير صالح.' }, origin);
  }

  // نقبل {messages:[...]} أساساً، و{message:"..."} اختصاراً
  let messages = Array.isArray(payload.messages) ? payload.messages : null;
  if (!messages && typeof payload.message === 'string') {
    messages = [{ role: 'user', content: payload.message }];
  }
  if (!messages) {
    return sendJson(res, 400, { error: 'أرسل messages.' }, origin);
  }

  const { contents, error } = toGeminiContents(messages);
  if (error) return sendJson(res, 400, { error }, origin);

  if (!API_KEY) {
    return sendJson(res, 503, { error: 'المساعد غير مهيأ بعد على الخادم.' }, origin);
  }

  const result = await askGemini(contents);
  if (result.error) return sendJson(res, result.status || 502, { error: result.error }, origin);
  return sendJson(res, 200, { reply: result.reply }, origin);
});

server.listen(PORT, () => {
  console.log(`gemini-proxy listening on ${PORT}, model=${MODEL}, keyConfigured=${Boolean(API_KEY)}`);
});

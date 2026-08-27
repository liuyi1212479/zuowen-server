/**
 * 作文智能批改 H5 —— 后端转发服务
 * -------------------------------------------------
 * 作用：前端浏览器无法直接跨域调用腾讯云/百度 OCR 与大模型 API，
 *       本服务代为转发并加上 CORS 响应头，前端即可直接访问。
 *
 * 启动：
 *   cd server
 *   npm install
 *   按需配置环境变量（可用 .env 或直接 export）
 *   npm start            # 默认端口 3000
 *
 * OCR 通道自动选择（无需手动指定）：
 *   1) 配置了 BAIDU_API_KEY/BAIDU_SECRET_KEY     → 百度手写 OCR（云端，秒级，最准）
 *   2) 否则配置了 TENCENT_SECRET_ID/SECRET_KEY   → 腾讯云手写 OCR（云端，秒级，最准）
 *   3) 都没配置                                  → 服务端 Tesseract（免密钥兜底，
 *       首次自动下载中文语言包到 server/tessdata 缓存，之后本地识别；速度远快于浏览器端）
 *
 * 环境变量：
 *   PORT                    服务端口（默认 3000）
 *   BAIDU_API_KEY           百度 OCR API Key（可选）
 *   BAIDU_SECRET_KEY        百度 OCR Secret Key（可选）
 *   TENCENT_SECRET_ID       腾讯云 SecretId（可选）
 *   TENCENT_SECRET_KEY      腾讯云 SecretKey（可选）
 *   TENCENT_REGION          腾讯云地域（默认 ap-guangzhou）
 *   LLM_URL                 大模型接口（OpenAI 兼容 /chat/completions）
 *   LLM_API_KEY             大模型 API Key
 *   LLM_MODEL               模型名（默认 deepseek-chat）
 *
 * 前端约定：
 *   POST /api/ocr      body { imageBase64 }        → { blocks:[{text,x,y,w,h}], unrecognized:[{x,y,w,h}] }
 *        识别置信度低的文字区域会放入 unrecognized（前端以红色虚线框提示人工复核）
 *   POST /api/review   body { text, blocks }       → { score, summary, annotations }
 */
'use strict';
const express = require('express');
const cors = require('cors');
const fetch = require('node-fetch');
const path = require('path');

const app = express();
app.use(cors());                       // 允许所有来源跨域（开发用；生产请按需收紧）
app.use(express.json({ limit: '25mb' }));

// 安全过滤：不暴露 server 源码 / node_modules / 语言包等敏感路径
app.use((req, res, next) => {
  if (/^\/(server|node_modules|\.git|tessdata)/.test(req.path)) return res.status(404).end();
  next();
});
// 托管前端页面（index.html 位于 server 上级目录）：
// 手机直接访问 http://IP:3000 即可打开页面，且页面与 /api 接口同源，天然无跨域问题。
app.use(express.static(path.join(__dirname, '..'), { index: 'index.html' }));

const PORT = process.env.PORT || 3000;
const CFG = {
  baiduKey: process.env.BAIDU_API_KEY || '',
  baiduSecret: process.env.BAIDU_SECRET_KEY || '',
  tencentId: process.env.TENCENT_SECRET_ID || '',
  tencentKey: process.env.TENCENT_SECRET_KEY || '',
  tencentRegion: process.env.TENCENT_REGION || 'ap-guangzhou',
  llmUrl: process.env.LLM_URL || 'https://api.deepseek.com/v1/chat/completions',
  llmKey: process.env.LLM_API_KEY || '',
  llmModel: process.env.LLM_MODEL || 'deepseek-chat'
};

/* ================= 通用工具 ================= */
function fail(res, msg, code = 500) {
  console.error('[ERR]', msg);
  res.status(code).json({ error: String(msg) });
}
/** 从 dataURL 提取原始 base64 */
function extractBase64(dataUrl) {
  const m = /^data:image\/[^;]+;base64,(.+)$/.exec(dataUrl || '');
  return m ? m[1] : dataUrl;
}

/* ================= OCR：百度手写识别 ================= */
async function getBaiduToken() {
  const url = 'https://aip.baidubce.com/oauth/2.0/token?grant_type=client_credentials'
    + '&client_id=' + CFG.baiduKey + '&client_secret=' + CFG.baiduSecret;
  const r = await fetch(url);
  const d = await r.json();
  if (!d.access_token) throw new Error('百度 token 获取失败：' + JSON.stringify(d).slice(0, 300));
  return d.access_token;
}
async function ocrBaidu(imageB64) {
  const token = await getBaiduToken();
  const body = new URLSearchParams();
  body.append('image', imageB64);
  body.append('detect_direction', 'true');
  body.append('probability', 'true');   // 开启置信度，用于标记未识别区域
  const r = await fetch('https://aip.baidubce.com/rest/2.0/ocr/v1/handwriting?access_token=' + token, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: body.toString()
  });
  const d = await r.json();
  if (d.error_code) throw new Error('百度 OCR 错误 [' + d.error_code + '] ' + d.error_msg);
  const blocks = [], unrecognized = [];
  (d.words_result || []).forEach(w => {
    const rect = { x: w.location.left, y: w.location.top, w: w.location.width, h: w.location.height };
    const conf = w.probability && w.probability.average != null ? w.probability.average : 1;
    if (!w.words || conf < 0.5) { unrecognized.push(rect); return; }   // 低置信度 → 人工复核
    blocks.push({ text: w.words, ...rect });
  });
  return { blocks, unrecognized };
}

/* ================= OCR：腾讯云手写识别 ================= */
const crypto = require('crypto');
function sha256hex(s) { return crypto.createHash('sha256').update(s, 'utf8').digest('hex'); }
function hmac(key, s) { return crypto.createHmac('sha256', key).update(s, 'utf8').digest(); }
async function ocrTencent(imageB64) {
  const host = 'ocr.tencentcloudapi.com';
  const service = 'ocr';
  const action = 'HandwritingOCR';
  const version = '2018-11-19';
  const algorithm = 'TC3-HMAC-SHA256';
  const now = new Date();
  const date = now.toISOString().slice(0, 10);
  const ts = Math.floor(now.getTime() / 1000);

  const payload = JSON.stringify({ ImageBase64: imageB64 });
  const contentType = 'application/json; charset=utf-8';
  const canonicalRequest = [
    'POST', '/', '',
    'content-type:' + contentType + '\nhost:' + host + '\n',
    'content-type;host',
    sha256hex(payload)
  ].join('\n');
  const credentialScope = date + '/' + service + '/tc3_request';
  const stringToSign = [
    algorithm, String(ts), credentialScope, sha256hex(canonicalRequest)
  ].join('\n');
  const kDate = hmac('TC3' + CFG.tencentKey, date);
  const kService = hmac(kDate, service);
  const kSigning = hmac(kService, 'tc3_request');
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex');
  const authorization = algorithm + ' Credential=' + CFG.tencentId + '/' + credentialScope
    + ', SignedHeaders=content-type;host, Signature=' + signature;

  const r = await fetch('https://' + host, {
    method: 'POST',
    headers: {
      'Content-Type': contentType,
      'Host': host,
      'X-TC-Action': action,
      'X-TC-Version': version,
      'X-TC-Timestamp': String(ts),
      'X-TC-Region': CFG.tencentRegion,
      'Authorization': authorization
    },
    body: payload
  });
  const d = await r.json();
  if (d.Response && d.Response.Error) throw new Error('腾讯云 OCR 错误：' + d.Response.Error.Message);
  const dets = (d.Response && d.Response.TextDetections) || [];
  const blocks = [], unrecognized = [];
  dets.forEach(it => {
    const pts = it.Polygon || [];
    const xs = pts.map(p => p.X), ys = pts.map(p => p.Y);
    const x = Math.min(...xs), y = Math.min(...ys);
    const w = Math.max(...xs) - x, h = Math.max(...ys) - y;
    const rect = { x: Math.round(x), y: Math.round(y), w: Math.round(w), h: Math.round(h) };
    const conf = it.Confidence != null ? it.Confidence : 100;   // 0-100
    if (!it.DetectedText || conf < 50) { unrecognized.push(rect); return; }   // 低置信度 → 人工复核
    blocks.push({ text: it.DetectedText, ...rect });
  });
  return { blocks, unrecognized };
}

/* ================= OCR：服务端 Tesseract（免密钥兜底） ================= */
const { createWorker } = require('tesseract.js');
let tessWorker = null, tessReady = null;

/** 懒加载 Tesseract worker；语言包缓存到 server/tessdata，仅首次下载 */
function getTessWorker() {
  if (tessWorker) return Promise.resolve(tessWorker);
  if (tessReady) return tessReady;
  console.log('🔄 未配置云端 OCR 密钥，使用服务端 Tesseract（首次需下载中文语言包约15MB）…');
  tessReady = createWorker('chi_sim', 1, {
    langPath: 'https://cdn.jsdelivr.net/npm/@tesseract.js-data/chi_sim@1.0.0/4.0.0',  // 国内较快
    cachePath: path.join(__dirname, 'tessdata'),     // 语言包缓存到本地，二次启动秒级
    logger: m => { if (m.status === 'recognizing text') console.log('   识别进度 ' + Math.round(m.progress * 100) + '%'); }
  }).then(w => { tessWorker = w; console.log('✅ Tesseract 就绪'); return w; })
    .catch(e => { tessReady = null; throw new Error('服务端 Tesseract 初始化失败：' + e.message); });
  return tessReady;
}

/** 将相邻同行词块合并成行块 */
function mergeLines(words, gapRatio = 3) {
  if (!words.length) return words;
  const sorted = [...words].sort((a, b) => a.y - b.y || a.x - b.x);
  const lines = [];
  let cur = [sorted[0]];
  for (let i = 1; i < sorted.length; i++) {
    const p = sorted[i], last = cur[cur.length - 1];
    const sameLine = Math.abs(p.y - last.y) < Math.max(last.h * 0.6, p.h * 0.6);
    const closeGap = p.x - (last.x + last.w) < last.w * gapRatio;
    if (sameLine && closeGap) cur.push(p);
    else { lines.push(cur); cur = [p]; }
  }
  lines.push(cur);
  return lines.map(ws => {
    const x = Math.min(...ws.map(w => w.x)), y = Math.min(...ws.map(w => w.y));
    const x2 = Math.max(...ws.map(w => w.x + w.w)), y2 = Math.max(...ws.map(w => w.y + w.h));
    return { text: ws.map(w => w.text).join(''), x, y, w: x2 - x, h: y2 - y };
  });
}

async function ocrTesseract(imageB64) {
  const worker = await getTessWorker();
  const buf = Buffer.from(imageB64, 'base64');
  const { data } = await worker.recognize(buf);
  const blocks = [], unrecognized = [];
  (data.words || []).forEach(w => {
    const t = (w.text || '').trim();
    const rect = { x: Math.round(w.bbox.x0), y: Math.round(w.bbox.y0),
                   w: Math.round(w.bbox.x1 - w.bbox.x0), h: Math.round(w.bbox.y1 - w.bbox.y0) };
    if (!t || (w.confidence != null && w.confidence < 50)) { unrecognized.push(rect); return; }
    blocks.push({ text: t, ...rect });
  });
  return { blocks: mergeLines(blocks), unrecognized: mergeLines(unrecognized.map(r => ({ text: '', ...r }))) };
}

/* ================= OCR 通道自动选择 ================= */
async function runOcr(imageB64) {
  if (CFG.baiduKey && CFG.baiduSecret) return await ocrBaidu(imageB64);
  if (CFG.tencentId && CFG.tencentKey) return await ocrTencent(imageB64);
  return await ocrTesseract(imageB64);
}

/* ================= LLM 批改 ================= */
const LLM_PROMPT = `你是一位经验丰富的小学语文老师。下面是一篇小学生的作文（OCR识别，可能有少量错字）。请按小学生写作标准批改：
1) 找出错别字(typo)、病句(sentence)、精彩好句(good)、可改进建议(suggest)；
2) annotations 中 text 必须与作文原文完全一致；
3) 严格输出 JSON，不要输出其它内容：
{"score": 0到100整数, "summary": "100字左右总评", "annotations": [{"type":"typo|sentence|good|suggest","text":"原文片段","comment":"具体批语"}]}

作文原文：
{text}`;

async function runReview(text) {
  if (!CFG.llmKey) throw new Error('服务端未配置 LLM_API_KEY');
  const r = await fetch(CFG.llmUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + CFG.llmKey },
    body: JSON.stringify({
      model: CFG.llmModel,
      temperature: 0.4,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: '你是严格的JSON输出器，只输出合法JSON。' },
        { role: 'user', content: LLM_PROMPT.replace('{text}', String(text || '').slice(0, 3000)) }
      ]
    })
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('LLM HTTP ' + r.status + ' ' + JSON.stringify(d).slice(0, 200));
  const content = d.choices && d.choices[0] && d.choices[0].message && d.choices[0].message.content;
  if (!content) throw new Error('LLM 返回为空');
  const m = content.match(/\{[\s\S]*\}/);
  return JSON.parse(m ? m[0] : content);
}

/* ================= 路由（含请求日志，便于排查） ================= */
const stamp = () => new Date().toLocaleTimeString();
app.get('/', (req, res) => res.json({ ok: true, name: 'zuowen-h5-server', tips: 'POST /api/ocr, POST /api/review' }));

app.post('/api/ocr', async (req, res) => {
  const t0 = Date.now();
  const hasImg = !!(req.body && req.body.imageBase64);
  console.log(`[${stamp()}] ➜ POST /api/ocr 收到请求（${hasImg ? '含图片数据' : '缺少图片数据'}），来源: ${req.ip || req.socket.remoteAddress}`);
  try {
    const b64 = extractBase64(req.body && req.body.imageBase64);
    if (!b64) return fail(res, '缺少 imageBase64');
    const result = await runOcr(b64);   // { blocks, unrecognized }
    console.log(`[${stamp()}] ✓ /api/ocr 完成：blocks=${result.blocks.length}, unrecognized=${result.unrecognized.length}, 耗时 ${Date.now() - t0}ms`);
    res.json(result);
  } catch (e) {
    console.log(`[${stamp()}] ✗ /api/ocr 失败：${e.message || e}（耗时 ${Date.now() - t0}ms）`);
    fail(res, e.message || e);
  }
});

app.post('/api/review', async (req, res) => {
  const t0 = Date.now();
  const hasText = !!(req.body && req.body.text);
  console.log(`[${stamp()}] ➜ POST /api/review 收到请求（${hasText ? '含作文文本' : '缺少 text'}），来源: ${req.ip || req.socket.remoteAddress}`);
  try {
    const { text } = req.body || {};
    if (!text) return fail(res, '缺少 text');
    const result = await runReview(text);
    console.log(`[${stamp()}] ✓ /api/review 完成：annotations=${(result.annotations || []).length}, score=${result.score}, 耗时 ${Date.now() - t0}ms`);
    res.json(result);
  } catch (e) {
    console.log(`[${stamp()}] ✗ /api/review 失败：${e.message || e}（耗时 ${Date.now() - t0}ms）`);
    fail(res, e.message || e);
  }
});

app.listen(PORT, () => {
  const ocrName = (CFG.baiduKey && CFG.baiduSecret) ? '百度手写OCR（云端）'
    : (CFG.tencentId && CFG.tencentKey) ? '腾讯云手写OCR（云端）'
    : '服务端 Tesseract（免密钥，首次启动会自动下载语言包）';
  console.log('✅ 作文批改后端已启动: http://0.0.0.0:' + PORT);
  console.log('   OCR 通道:', ocrName);
  console.log('   LLM:', CFG.llmKey ? '已配置 (' + CFG.llmModel + ')' : '未配置（批改接口 /api/review 将报错，请设置 LLM_API_KEY）');
  console.log('   如需手机访问，请确保手机与电脑同一网络，并放行防火墙端口。');
});

import express from 'express';
import { fileURLToPath } from 'node:url';
import type { ErrorRequestHandler } from 'express';
import { HttpError, registerIdentity, requireUser } from './identity.ts';
import { registerHistory } from './history.ts';
import { startExperimentSync } from './experiment-sync.ts';
const app = express();
const PORT = Number(process.env.PORT) || 3001;
const SVM_API_URL = (process.env.SVM_API_URL || (process.env.SVM_API_HOST ? `http://${process.env.SVM_API_HOST}` : 'http://127.0.0.1:8000')).replace(/\/$/, '');

app.use(express.json());

registerIdentity(app);
registerHistory(app);

const AVAILABLE_KERNELS = ['rbf', 'linear', 'poly', 'sigmoid'];
const upstreamSecret = process.env.IRIS_ML_SECRET || '';

function upstreamHeaders() {
  if (upstreamSecret.length < 32) throw new HttpError(503, 'Kết nối dịch vụ mô hình chưa được cấu hình.');
  return { 'Content-Type': 'application/json', 'X-Iris-ML-Key': upstreamSecret };
}

function roundTo(num: number, decimals: number): number {
  const factor = Math.pow(10, decimals);
  return Math.round(num * factor) / factor;
}

function randRange(min: number, max: number): number {
  return Math.random() * (max - min) + min;
}

// ── API Endpoints ─────────────────────────────────────────────────────────────
app.get('/health', async (req, res) => {
  // Luôn trả 200 để Render health check không restart service Node khi Python đang ngủ.
  // Trường python_api cho frontend biết Python SVM API có thật sự sẵn sàng hay không.
  let pythonApi: 'online' | 'offline' = 'offline';
  try {
    const r = await fetch(`${SVM_API_URL}/health`, { signal: AbortSignal.timeout(3000) });
    if (r.ok) pythonApi = 'online';
  } catch (_) {}
  res.json({
    status: 'healthy',
    python_api: pythonApi,
    available_kernels: AVAILABLE_KERNELS,
    total_models: AVAILABLE_KERNELS.length,
  });
});

app.get('/metrics', requireUser, async (req, res) => {
  try {
    // Metrics được đọc từ Python service vì mỗi dịch vụ Render có filesystem riêng.
    const response = await fetch(`${SVM_API_URL}/metrics`, { headers: upstreamHeaders(), signal: AbortSignal.timeout(15000) });
    const body = await response.text();
    if (!response.ok) return res.status(response.status).send(body);
    const data = JSON.parse(body || '{}');
    const kernel = req.query.kernel as string | undefined;
    if (kernel) {
      const selected = data[kernel.toLowerCase()];
      if (!selected) return res.status(404).json({ error: 'Không tìm thấy metrics cho kernel.' });
      return res.json(selected);
    }
    return res.json({
      active_models: AVAILABLE_KERNELS,
      summary: data,
      default: data['linear'] || {
        name: 'SVM (Linear - Tuyến tính)',
        accuracy: 1.0,
        precision: 1.0,
        recall: 1.0,
        f1_score: 1.0,
      },
    });
  } catch (error) {
    console.error('[server.ts] FastAPI /metrics error:', error);
    return res.status(503).json({ error: 'Không thể đọc metrics từ Python API.' });
  }
});

app.post('/train', requireUser, async (req, res) => {
  try {
    const response = await fetch(`${SVM_API_URL}/train`, {
      method: 'POST',
      headers: upstreamHeaders(),
      signal: AbortSignal.timeout(45000),
      body: JSON.stringify(req.body || {}),
    });
    const body = await response.text();
    if (!response.ok) console.log('[proxy /train] upstream', SVM_API_URL, 'status', response.status, 'body:', body.slice(0, 200));
    const contentType = response.headers.get('content-type');
    if (contentType) res.setHeader('Content-Type', contentType);
    return res.status(response.status).send(body);
  } catch (error) {
    console.error('[server.ts] FastAPI /train error:', error);
    return res.status(503).json({
      error: 'FastAPI backend không khả dụng',
      message: 'Không thể kết nối tới Python SVM API để huấn luyện mô hình.'
    });
  }
});

app.post('/train-all', requireUser, async (req, res) => {
  try {
    const response = await fetch(`${SVM_API_URL}/train-all`, {
      method: 'POST',
      headers: upstreamHeaders(),
      signal: AbortSignal.timeout(45000),
      body: JSON.stringify(req.body || {}),
    });
    const body = await response.text();
    const contentType = response.headers.get('content-type');
    if (contentType) res.setHeader('Content-Type', contentType);
    return res.status(response.status).send(body);
  } catch (error) {
    console.error('[server.ts] FastAPI /train-all error:', error);
    return res.status(503).json({
      error: 'FastAPI backend không khả dụng',
      message: 'Không thể kết nối tới Python SVM API để huấn luyện 4 kernel.'
    });
  }
});

app.post(['/predict', '/guest/predict'], (req, res, next) => {
  if (req.path !== '/guest/predict') return requireUser(req, res, next);
  const fields = ['sepal_length', 'sepal_width', 'petal_length', 'petal_width'];
  if (!fields.every(key => typeof req.body?.[key] === 'number' && req.body[key] > 0 && req.body[key] <= 20)
      || !['linear','rbf','poly','sigmoid'].includes(req.body.kernel)) {
    return res.status(422).json({error: 'Thông số mẫu Iris không hợp lệ.'});
  }
  req.body = Object.fromEntries([...fields, 'kernel'].map(key => [key, req.body[key]]));
  next();
}, async (req, res) => {
  try {
    const response = await fetch(`${SVM_API_URL}/predict`, {
      method: 'POST',
      headers: upstreamHeaders(),
      signal: AbortSignal.timeout(45000),
      body: JSON.stringify(req.body || {}),
    });

    const body = await response.text();
    if (!response.ok) console.log('[proxy /predict] upstream', SVM_API_URL, 'status', response.status, 'body:', body.slice(0, 200));
    const contentType = response.headers.get('content-type');
    if (contentType) res.setHeader('Content-Type', contentType);
    return res.status(response.status).send(body);
  } catch (error) {
    console.error('[server.ts] FastAPI /predict error:', error);
    return res.status(503).json({
      error: 'FastAPI backend không khả dụng',
      message: 'Không thể kết nối tới Python SVM API.'
    });
  }
});

app.post('/predict-batch', requireUser, async (req, res) => {
  try {
    const response = await fetch(`${SVM_API_URL}/predict-batch`, {
      method: 'POST',
      headers: upstreamHeaders(),
      signal: AbortSignal.timeout(45000),
      body: JSON.stringify(req.body || {}),
    });

    const body = await response.text();
    const contentType = response.headers.get('content-type');
    if (contentType) res.setHeader('Content-Type', contentType);
    return res.status(response.status).send(body);
  } catch (error) {
    console.error('[server.ts] FastAPI /predict-batch error:', error);
    return res.status(503).json({
      error: 'FastAPI backend không khả dụng',
      message: 'Không thể kết nối tới Python SVM API.'
    });
  }
});

app.get('/random-sample', requireUser, async (req, res) => {
  const mode = Math.random();
  let pl: number;
  let pw: number;
  let sl: number;
  let sw: number;
  let difficulty: string;

  if (mode < 0.4) {
    const isVersiVirgi = Math.random() < 0.5;
    if (isVersiVirgi) {
      pl = roundTo(randRange(4.5, 5.3), 1);
      pw = roundTo(randRange(1.4, 1.8), 1);
      sl = roundTo(randRange(5.6, 6.8), 1);
      sw = roundTo(randRange(2.5, 3.2), 1);
      difficulty = 'Khó 🔥 (Vùng ranh giới Versicolor - Virginica)';
    } else {
      pl = roundTo(randRange(2.0, 2.8), 1);
      pw = roundTo(randRange(0.6, 0.9), 1);
      sl = roundTo(randRange(4.8, 5.6), 1);
      sw = roundTo(randRange(2.8, 3.8), 1);
      difficulty = 'Thử thách ⚡ (Vùng chuyển tiếp Setosa)';
    }
  } else if (mode < 0.7) {
    pl = roundTo(randRange(1.0, 6.9), 1);
    pw = roundTo(randRange(0.1, 2.5), 1);
    sl = roundTo(randRange(4.3, 7.9), 1);
    sw = roundTo(randRange(2.0, 4.4), 1);
    difficulty = 'Khắp bảng 🎲 (Tọa độ tự do)';
  } else {
    pl = roundTo(randRange(1.2, 6.7), 1);
    pw = roundTo(randRange(0.2, 2.4), 1);
    sl = roundTo(randRange(4.5, 7.7), 1);
    sw = roundTo(randRange(2.2, 4.2), 1);
    difficulty = 'Tiêu chuẩn 🎯';
  }

  try {
    const response = await fetch(`${SVM_API_URL}/predict`, {
      method: 'POST',
      headers: upstreamHeaders(),
      signal: AbortSignal.timeout(45000),
      body: JSON.stringify({
        sepal_length: sl,
        sepal_width: sw,
        petal_length: pl,
        petal_width: pw,
        kernel: 'linear'
      })
    });
    if (!response.ok) throw new Error(`FastAPI status ${response.status}`);
    const prediction = await response.json();

    return res.json({
      sepal_length: sl,
      sepal_width: sw,
      petal_length: pl,
      petal_width: pw,
      class_id: prediction.class_id,
      true_class: prediction.prediction,
      difficulty
    });
  } catch (error) {
    console.error('[server.ts] random-sample prediction error:', error);
    return res.status(503).json({ error: 'FastAPI backend không khả dụng' });
  }
});


const frontendDist = fileURLToPath(new URL('../../frontend/dist/', import.meta.url));
const callbackPage = fileURLToPath(new URL('../../frontend/public/auth/callback.html', import.meta.url));
const callbackScript = fileURLToPath(new URL('../../frontend/public/auth/callback.js', import.meta.url));

app.get('/auth/callback', (_req, res) => {
  res.set('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'; base-uri 'none'");
  res.sendFile(callbackPage);
});
app.get('/auth/callback.js', (_req, res) => res.sendFile(callbackScript));
app.use(express.static(frontendDist));

const handleError: ErrorRequestHandler = (error, req, res, next) => {
  if (res.headersSent) return next(error);
  const status = error instanceof HttpError ? error.status : (error.status === 400 ? 400 : 503);
  const message = error instanceof HttpError ? error.message : 'Yêu cầu Iris tạm thời không xử lý được.';
  if (status >= 500) console.error('Iris request failed:', req.path, error.name);
  res.status(status).json({ error: message });
};

app.use(handleError);

export const server = app.listen(PORT, '0.0.0.0', () => {
  console.log(`Node API running at http://0.0.0.0:${PORT}`);
  startExperimentSync();
});

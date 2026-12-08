import { randomUUID } from 'node:crypto';
import type { Express, Request } from 'express';
import { database, getUser, HttpError, requireAdmin, requireUser, route } from './identity.ts';
import { scheduleExperimentSync } from './experiment-sync.ts';

const kernels = new Set(['linear', 'rbf', 'poly', 'sigmoid']);
const species = new Set(['setosa', 'versicolor', 'virginica']);
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function ownerFilter(req: Request, ownOnly = false): Record<string, string> {
  const user = getUser(req);
  return ownOnly || user.role !== 'ADMIN' ? { user_id: 'eq.' + user.id } : {};
}

function requestBody(req: Request) {
  if (!req.is('application/json') || !req.body || typeof req.body !== 'object'
      || Array.isArray(req.body)) throw new HttpError(400, 'Dữ liệu lịch sử không hợp lệ.');
  return req.body;
}

function number(value: unknown, min = 0, max = 1e9) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw new HttpError(400, 'Giá trị số ngoài phạm vi cho phép.');
  }
  return value;
}

function text(value: unknown, max: number) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) {
    throw new HttpError(400, 'Giá trị văn bản không hợp lệ.');
  }
  return value.trim();
}

function historyId(value: string) {
  if (!uuid.test(value)) throw new HttpError(400, 'Mã lịch sử không hợp lệ.');
  return value;
}

function query(table: string, filters: Record<string, string>) {
  const params = new URLSearchParams(filters);
  return table + '?' + params.toString();
}

async function listRecords(table: string, filters: Record<string, string>) {
  const records = [];
  const pageSize = 500;
  let cursor: Record<string, string> = {};
  // Timestamp and ID form a stable cursor when somebody adds a row during a read.
  for (;;) {
    const page = await database(query(table, {
      ...filters, ...cursor, order: 'created_at.desc,id.desc', limit: String(pageSize),
    }));
    records.push(...page);
    if (page.length < pageSize) return records;
    const last = page.at(-1);
    const { created_at: date, id } = last;
    const value = '"' + id.replace(/[\\"]/g, '\\$&') + '"';
    cursor = { or: '(created_at.lt.' + date + ',and(created_at.eq.' + date + ',id.lt.' + value + '))' };
  }
}

async function insert(table: string, payload: object) {
  const rows = await database(table, {
    method: 'POST',
    headers: { Prefer: 'return=representation' },
    body: JSON.stringify({ id: randomUUID(), ...payload }),
  });
  return rows[0];
}

function remove(table: string, filters: Record<string, string>) {
  return database(query(table, filters), { method: 'DELETE' });
}

export function registerHistory(app: Express) {
  app.use('/api/history', requireUser);

  app.get('/api/history', route(async (req, res) => {
    const filter = ownerFilter(req);
    const admin = getUser(req).role === 'ADMIN';
    const [predictions, experiments, users] = await Promise.all([
      listRecords('prediction_history', filter),
      listRecords('experiment_history', filter),
      admin
        ? listRecords('app_users', { select: 'id,name,role,created_at' })
        : [],
    ]);
    res.json({ predictions, experiments, users });
  }));

  app.post('/api/history/predictions', route(async (req, res) => {
    const body = requestBody(req);
    if (!species.has(body.prediction)) throw new HttpError(400, 'Loài hoa không hợp lệ.');
    const row = await insert('prediction_history', {
      user_id: getUser(req).id,
      sepal_length: number(body.sepal_length), sepal_width: number(body.sepal_width),
      petal_length: number(body.petal_length), petal_width: number(body.petal_width),
      prediction: body.prediction, method: text(body.method, 80),
    });
    res.status(201).json(row);
  }));

  app.post('/api/history/experiments', route(async (req, res) => {
    const body = requestBody(req);
    if (!kernels.has(body.kernel) || !Array.isArray(body.features)
        || body.features.length === 0 || body.features.length > 4) {
      throw new HttpError(400, 'Cấu hình thí nghiệm không hợp lệ.');
    }
    const inputs = body.feature_indices || {};
    const row = await insert('experiment_history', {
      user_id: getUser(req).id,
      name: 'PYTHON-SVM - ' + body.kernel.toUpperCase(), kernel: body.kernel,
      c_param: number(body.c_param), gamma_param: body.gamma_param === null ? null : number(body.gamma_param),
      degree: Math.trunc(number(body.degree, 1, 20)), features: body.features.map((feature) => text(feature, 80)),
      feature_indices: { sl: number(inputs.sl), sw: number(inputs.sw), pl: number(inputs.pl), pw: number(inputs.pw) },
      accuracy: number(body.accuracy, 0, 100), train_accuracy: number(body.accuracy, 0, 100),
      precision: number(body.precision, 0, 100), recall: number(body.recall, 0, 100),
      f1_score: number(body.f1_score, 0, 100), support_vector_count: Math.trunc(number(body.support_vector_count)),
      execution_time_ms: number(body.execution_time_ms),
    });
    scheduleExperimentSync();
    res.status(201).json(row);
  }));

  for (const [resource, table] of [
    ['predictions', 'prediction_history'], ['experiments', 'experiment_history'],
  ]) {
    const path = '/api/history/' + resource;
    app.delete(path, route(async (req, res) => {
      await remove(table, ownerFilter(req, true));
      if (resource === 'experiments') scheduleExperimentSync();
      res.sendStatus(204);
    }));
    app.delete(path + '/:id', route(async (req, res) => {
      await remove(table, { ...ownerFilter(req), id: 'eq.' + historyId(req.params.id) });
      if (resource === 'experiments') scheduleExperimentSync();
      res.sendStatus(204);
    }));
  }

  app.delete('/api/history/admin/experiments', requireAdmin, route(async (_req, res) => {
    await remove('experiment_history', { id: 'not.is.null' });
    scheduleExperimentSync();
    res.sendStatus(204);
  }));
}

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { recordApiResponse, getApiIssues, normalizeEndpoint, __resetApiHealthForTests, MIN_HITS, WINDOW_MS, ACTIVE_MS } from '../src/lib/apiHealth.js';

const res = (status, headers = {}) => ({
  status,
  headers: { get: (k) => headers[k.toLowerCase()] ?? null },
  clone: () => ({ text: async () => '{"blocked_by":"PolicyAgent"}' }),
});
const T0 = Date.parse('2026-12-05T12:00:00Z');

beforeEach(() => __resetApiHealthForTests());

test('normalizeEndpoint: ids de ML/TN pasan a :id y se saca la query y el store de TN', () => {
  assert.equal(normalizeEndpoint('https://api.mercadolibre.com/items/MLA123/variations/456?x=1'), '/items/:id/variations/:id');
  assert.equal(normalizeEndpoint('https://api.mercadolibre.com/items?ids=MLA1,MLA2'), '/items');
  assert.equal(normalizeEndpoint('https://api.mercadolibre.com/user-products/MLAU2908014071'), '/user-products/:id');
  assert.equal(normalizeEndpoint('https://api.tiendanube.com/v1/123456/products/99/variants'), '/products/:id/variants');
});

test(`un endpoint con ${MIN_HITS} rechazos 403 en una hora aparece como problema`, () => {
  for (let i = 0; i < MIN_HITS - 1; i++) recordApiResponse('ml', 'https://api.mercadolibre.com/items?ids=MLA1', 'GET', res(403), T0 + i);
  assert.equal(getApiIssues(T0 + 10).length, 0, 'con menos no avisa');
  recordApiResponse('ml', 'https://api.mercadolibre.com/items?ids=MLA9', 'GET', res(403), T0 + 20);
  const [issue] = getApiIssues(T0 + 30);
  assert.equal(issue.channel, 'ml');
  assert.equal(issue.endpoint, '/items');
  assert.equal(issue.status, 403);
  assert.equal(issue.recentHits, MIN_HITS);
});

test('404, 401, 429 y 2xx no cuentan', () => {
  for (const s of [200, 401, 404, 429, 500]) {
    for (let i = 0; i < MIN_HITS; i++) recordApiResponse('ml', 'https://api.mercadolibre.com/items/MLA1', 'GET', res(s), T0 + i);
  }
  assert.deepEqual(getApiIssues(T0 + 100), []);
});

test('un encabezado Deprecation cuenta aunque la respuesta sea 200', () => {
  for (let i = 0; i < MIN_HITS; i++) recordApiResponse('tn', 'https://api.tiendanube.com/v1/1/products', 'GET', res(200, { deprecation: 'true' }), T0 + i);
  const [issue] = getApiIssues(T0 + 10);
  assert.equal(issue.channel, 'tn');
  assert.equal(issue.deprecation, 'true');
});

test('rechazos espaciados más de una hora no disparan', () => {
  for (let i = 0; i < MIN_HITS; i++) recordApiResponse('ml', 'https://api.mercadolibre.com/items/MLA1', 'GET', res(403), T0 + i * WINDOW_MS);
  assert.deepEqual(getApiIssues(T0 + MIN_HITS * WINDOW_MS), []);
});

test('un problema disparado se sigue viendo hasta 24 h sin rechazos nuevos', () => {
  for (let i = 0; i < MIN_HITS; i++) recordApiResponse('ml', 'https://api.mercadolibre.com/items', 'GET', res(403), T0 + i);
  assert.equal(getApiIssues(T0 + 2 * WINDOW_MS).length, 1, 'pasada la hora sigue visible');
  assert.equal(getApiIssues(T0 + ACTIVE_MS + 10).length, 0, 'a las 24 h desaparece');
});

test('guarda una muestra del cuerpo sin consumir la respuesta original', async () => {
  for (let i = 0; i < MIN_HITS; i++) recordApiResponse('ml', 'https://api.mercadolibre.com/items', 'GET', res(403), T0 + i);
  await new Promise((r) => setImmediate(r));
  assert.match(getApiIssues(T0 + 10)[0].sample, /PolicyAgent/);
});

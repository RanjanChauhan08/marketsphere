import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Router } from 'express';
import swaggerUi from 'swagger-ui-express';
import { parse } from 'yaml';

/** openapi.yaml sits next to src/ and dist/, so the same relative path works in both. */
export const OPENAPI_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'openapi.yaml');
export const openApiDocument = parse(readFileSync(OPENAPI_PATH, 'utf8')) as Record<string, unknown>;

export const docsRoutes = Router();
docsRoutes.get('/api/v1/openapi.json', (_req, res) => {
  res.json(openApiDocument);
});
docsRoutes.use('/api/docs', swaggerUi.serve, swaggerUi.setup(openApiDocument, { customSiteTitle: 'MarketSphere API' }));

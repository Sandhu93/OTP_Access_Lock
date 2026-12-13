/** Request handling: CORS, routing and error mapping. index.ts supplies the dependencies. */
import type {Deps} from './deps.ts';
import {ApiError, json} from './http.ts';
import {Router} from './router.ts';
import {registerAdminRoutes} from './routes/admin.ts';
import {registerBrokerRoutes} from './routes/broker.ts';
import {registerMobileRoutes} from './routes/mobile.ts';

const router = new Router();
router.on('GET', '/healthz', async () => json(200, {status: 'ok', service: 'access-lock-api'}));
registerMobileRoutes(router);
registerAdminRoutes(router);
registerBrokerRoutes(router);

const ALLOWED_HEADERS = 'Authorization, Content-Type, X-Tenant-ID, X-Device-ID';

export async function handleRequest(request: Request, deps: Deps): Promise<Response> {
  const url = new URL(request.url);
  const origin = request.headers.get('origin');
  const corsOrigin = origin && deps.config.allowedOrigins.includes(origin) ? origin : null;

  if (request.method === 'OPTIONS') {
    const methods = router.allowedMethods(url.pathname);
    if (!corsOrigin || methods.length === 0) return new Response(null, {status: 403});
    return new Response(null, {
      status: 204,
      headers: {
        'Access-Control-Allow-Origin': corsOrigin,
        'Access-Control-Allow-Methods': methods.join(', '),
        'Access-Control-Allow-Headers': ALLOWED_HEADERS,
        'Access-Control-Max-Age': '600',
        Vary: 'Origin',
      },
    });
  }

  const response = await route(request, url, deps);
  if (corsOrigin) {
    const headers = new Headers(response.headers);
    headers.set('Access-Control-Allow-Origin', corsOrigin);
    headers.append('Vary', 'Origin');
    return new Response(response.body, {status: response.status, headers});
  }
  return response;
}

async function route(request: Request, url: URL, deps: Deps): Promise<Response> {
  const matched = router.match(request.method, url.pathname);
  if (matched === null) return json(404, {detail: 'Not found.'});
  if (matched === 405) return json(405, {detail: `Method "${request.method}" not allowed.`});
  try {
    return await matched.handler(request, deps, matched.params, url);
  } catch (error) {
    if (error instanceof ApiError) return error.toResponse();
    // Never echo internal errors (they can contain SQL or connection details) to clients.
    console.error(JSON.stringify({
      event: 'request.failed', method: request.method, path: url.pathname,
      error: error instanceof Error ? `${error.name}: ${error.message}`.slice(0, 300) : 'unknown',
    }));
    return json(500, {detail: 'The request could not be completed. Try again.', error_code: 'internal_error'});
  }
}

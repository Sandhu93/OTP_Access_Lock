/** A small path router: exact segments plus `:name` parameters. Trailing slashes are ignored, as
 * the dashboard calls the Django-style `/admin/lockers/` paths. */
import type {Deps} from './deps.ts';

export type Handler = (request: Request, deps: Deps, params: Record<string, string>, url: URL) => Promise<Response>;

interface Route {
  method: string;
  segments: string[];
  handler: Handler;
}

export class Router {
  private readonly routes: Route[] = [];

  on(method: string, path: string, handler: Handler): this {
    this.routes.push({method, segments: split(path), handler});
    return this;
  }

  /** Returns the handler and parameters, `405` if the path exists for another method, or null. */
  match(method: string, pathname: string): {handler: Handler; params: Record<string, string>} | 405 | null {
    const segments = split(pathname);
    let pathMatched = false;
    for (const route of this.routes) {
      const params = matchSegments(route.segments, segments);
      if (!params) continue;
      if (route.method === method) return {handler: route.handler, params};
      pathMatched = true;
    }
    return pathMatched ? 405 : null;
  }

  allowedMethods(pathname: string): string[] {
    const segments = split(pathname);
    return this.routes.filter(route => matchSegments(route.segments, segments)).map(route => route.method);
  }
}

function split(path: string): string[] {
  return path.split('/').filter(Boolean);
}

function matchSegments(pattern: string[], actual: string[]): Record<string, string> | null {
  if (pattern.length !== actual.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < pattern.length; i += 1) {
    const expected = pattern[i] as string;
    const value = actual[i] as string;
    if (expected.startsWith(':')) {
      params[expected.slice(1)] = decodeURIComponent(value);
    } else if (expected !== value) {
      return null;
    }
  }
  return params;
}

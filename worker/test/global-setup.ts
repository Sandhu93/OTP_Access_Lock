/** Starts the throwaway Postgres (supabase/tests/serve_test_db.py) for the whole test run. */
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {fileURLToPath} from 'node:url';
import {createInterface} from 'node:readline';
import type {TestProject} from 'vitest/node';

export interface TestDb {
  admin_url: string;
  template: string;
  api_password: string;
}

declare module 'vitest' {
  interface ProvidedContext {
    testDb: TestDb;
  }
}

export default async function setup(project: TestProject) {
  const python = process.env.ACCESS_LOCK_TEST_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
  const cwd = fileURLToPath(new URL('../../supabase/tests/', import.meta.url).href);
  const child = spawn(python, ['serve_test_db.py'], {cwd, stdio: ['pipe', 'pipe', 'inherit']});
  const lines = createInterface({input: child.stdout});
  const ready = new Promise<TestDb>((resolve, reject) => {
    lines.once('line', line => {
      try {
        resolve(JSON.parse(line) as TestDb);
      } catch (error) {
        reject(error);
      }
    });
    child.once('exit', code => reject(new Error(`serve_test_db.py exited early (code ${code}); install supabase/tests/requirements.txt or set ACCESS_LOCK_TEST_PYTHON`)));
    child.once('error', reject);
  });
  project.provide('testDb', await ready);
  return async () => {
    child.stdin.end();
    const exited = once(child, 'exit');
    const timer = setTimeout(() => child.kill(), 15_000);
    await exited;
    clearTimeout(timer);
  };
}

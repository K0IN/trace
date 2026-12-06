import { handleCheckout, handleWebhook } from './api/http';
import { runWorker } from './jobs/retry';

export function main(env: Record<string, string>) {
  const router = createRouter();
  router.post('/checkout', handleCheckout);
  router.post('/webhook', handleWebhook);
  if (env.WORKER === '1') {
    runWorker([], true);
  }
}

declare function createRouter(): { post(path: string, h: (req: any) => unknown): void };

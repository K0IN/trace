import { processOrder } from '../orders/service';
import { Order } from '../payments/charge';

const MAX_RETRIES = 3;

export function retryFailed(queue: Order[]) {
  for (const job of queue) {
    if (job.attempts < MAX_RETRIES) {
      processOrder(job, { dryRun: false, express: false });
    }
  }
}

export function runWorker(queue: Order[], enabled: boolean) {
  if (!enabled) {
    return;
  }
  retryFailed(queue);
}

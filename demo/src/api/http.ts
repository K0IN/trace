import { processOrder } from '../orders/service';
import { Order } from '../payments/charge';

interface Request {
  method: string;
  user?: string;
  body: Order;
  event?: string;
}

export function handleCheckout(req: Request) {
  if (!req.user) {
    return 401;
  }
  if (req.method === 'POST') {
    return processOrder(req.body, { dryRun: false, express: true }) ? 200 : 402;
  }
  return 405;
}

export function handleWebhook(req: Request) {
  switch (req.event) {
    case 'payment.retry':
      processOrder(req.body, { dryRun: false, express: false });
      break;
    case 'order.preview':
      processOrder(req.body, { dryRun: true, express: false });
      break;
  }
}

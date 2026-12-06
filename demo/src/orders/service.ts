import { chargeCard, Order } from '../payments/charge';

export interface Options {
  dryRun: boolean;
  express: boolean;
}

export function processOrder(order: Order, opts: Options): boolean {
  if (order.total <= 0) {
    return false;
  }
  if (!opts.dryRun) {
    const fee = opts.express ? 5 : 0;
    return chargeCard(order, order.total + fee);
  }
  return true;
}

export function refundOrder(order: Order): boolean {
  return chargeCard(order, -order.total);
}

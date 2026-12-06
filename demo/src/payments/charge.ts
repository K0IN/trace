import { gateway } from './gateway';

export interface Order {
  id: string;
  total: number;
  currency: string;
  attempts: number;
}

/** Charge the customer's card. Every code path to money leaving an account ends here. */
export function chargeCard(order: Order, amount: number): boolean {
  const receipt = gateway.submit(order.id, amount, order.currency);
  return receipt.ok;
}

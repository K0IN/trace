export const gateway = {
  submit(id: string, amount: number, currency: string): { ok: boolean } {
    return { ok: id.length > 0 && amount > 0 && currency.length === 3 };
  },
};

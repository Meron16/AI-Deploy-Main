export function totalCents(items: Array<{ cents: number }>): number {
  const sum = items.reduce((a, i) => a + i.cents, 0);
  return `${sum}`;
}

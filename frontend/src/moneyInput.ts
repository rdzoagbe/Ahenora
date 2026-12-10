/**
 * A money amount as typed: digits and one decimal separator (a dot or a
 * French comma), at most two decimals. Pocket money went through
 * cleanNumber, which dropped the separator, so "5.50" was saved as 550 a week.
 */
export function cleanMoney(value: string) {
  let s = value.replace(/[^0-9.,]/g, '');
  // Both kinds pasted ("1,234.50" or "1.234,50"): the last one is the decimal
  // point, the others are thousands separators.
  if (s.includes('.') && s.includes(',')) {
    const last = Math.max(s.lastIndexOf('.'), s.lastIndexOf(','));
    s = s.slice(0, last).replace(/[.,]/g, '') + '.' + s.slice(last + 1);
  }
  const at = s.search(/[.,]/);
  if (at < 0) return s;
  return s.slice(0, at + 1) + s.slice(at + 1).replace(/[.,]/g, '').slice(0, 2);
}

/** The amount a cleanMoney string stands for, or NaN when it is not one. */
export function moneyValue(value: string) {
  const s = (value || '').replace(',', '.');
  if (!/^(\d+(\.\d{0,2})?|\.\d{1,2})$/.test(s)) return NaN;
  return Math.round(parseFloat(s) * 100) / 100;
}

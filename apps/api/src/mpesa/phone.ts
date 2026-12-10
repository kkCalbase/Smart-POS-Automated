
export function normalizeKenyanPhone(input: string): string | null {
  let d = input.replace(/[\s\-().]/g, "");
  if (d.startsWith("+")) d = d.slice(1);
  if (!/^\d+$/.test(d)) return null;
  if (d.length === 10 && d.startsWith("0")) d = `254${d.slice(1)}`;
  else if (d.length === 9) d = `254${d}`;
  return /^254[17]\d{8}$/.test(d) ? d : null;
}

/** 254712345678 -> "0712 *** 678": enough to recognise, not enough to copy. */
export function maskPhone(phone: string): string {
  const local = `0${phone.slice(3)}`;
  return `${local.slice(0, 4)} *** ${local.slice(-3)}`;
}
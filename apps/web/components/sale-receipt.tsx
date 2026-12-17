"use client";

import { formatMoney } from "@kyapta/money";
import type { BusinessSettings, PaymentMethod, Sale } from "@/lib/api";
import { formatQty } from "@/lib/quantity";

export const METHOD_LABEL: Record<PaymentMethod, string> = { CASH: "Cash", MPESA: "M-Pesa", CARD: "Card", ACCOUNT: "On account" };
const TAX_LABEL: Record<string, string> = { STANDARD: "VAT 16%", ZERO_RATED: "Zero-rated", EXEMPT: "Exempt", NON_VAT: "" };
const money = (c: number) => formatMoney(c).replace("KES ", "");

/**
 * A real till receipt, drawn from the saved sale. Everything printed here comes
 * from the server's record, never from the till's own arithmetic. Wrapped in
 * .print-area so that printing the page prints only the receipt (80 mm paper).
 */
export function SaleReceipt({ sale, settings }: { sale: Sale; settings: BusinessSettings | null }) {
  const vatByCategory = new Map<string, { net: number; tax: number }>();
  for (const l of sale.lines) {
    const b = vatByCategory.get(l.taxCategory) ?? { net: 0, tax: 0 };
    vatByCategory.set(l.taxCategory, { net: b.net + l.netCents, tax: b.tax + l.taxCents });
  }

  return (
    <div className="receipt print-area" aria-label={`Receipt ${sale.number}`}>
      <div className="receipt-center">
        <strong>{settings?.name ?? ""}</strong>
        {settings?.address && <div>{settings.address}</div>}
        {settings?.phone && <div>Tel: {settings.phone}</div>}
        {settings?.kraPin && <div>KRA PIN: {settings.kraPin}</div>}
        <div>{sale.branchName}</div>
      </div>
      <div className="receipt-rule" />
      {sale.status === "VOIDED" && <div className="receipt-center receipt-void">*** VOIDED ***</div>}
      <div className="receipt-row"><span>Receipt</span><span>{sale.number}</span></div>
      <div className="receipt-row"><span>Date</span><span>{new Date(sale.createdAt).toLocaleString("en-KE", { dateStyle: "medium", timeStyle: "short" })}</span></div>
      <div className="receipt-row"><span>Served by</span><span>{sale.cashier}</span></div>
      <div className="receipt-rule" />

      {sale.lines.map((l, i) => (
        <div key={i}>
          <div>{l.name}</div>
          <div className="receipt-row muted">
            <span>{formatQty(l.qtyMilli, l.unit)} × {money(l.unitPriceCents)}{sale.vatRegistered && TAX_LABEL[l.taxCategory] ? ` · ${TAX_LABEL[l.taxCategory]}` : ""}</span>
            <span>{money(Math.round((l.qtyMilli * l.unitPriceCents) / 1000))}</span>
          </div>
        </div>
      ))}
      <div className="receipt-rule" />

      {sale.discountCents > 0 && (
        <>
          <div className="receipt-row"><span>Subtotal</span><span>{money(sale.grossCents)}</span></div>
          <div className="receipt-row"><span>Discount</span><span>−{money(sale.discountCents)}</span></div>
        </>
      )}
      {sale.vatRegistered && (
        <>
          <div className="receipt-row"><span>Net</span><span>{money(sale.netCents)}</span></div>
          {[...vatByCategory].filter(([, b]) => b.tax > 0).map(([cat, b]) => (
            <div key={cat} className="receipt-row"><span>{TAX_LABEL[cat]}</span><span>{money(b.tax)}</span></div>
          ))}
        </>
      )}
      <div className="receipt-row receipt-total"><span>TOTAL KES</span><span>{money(sale.totalCents)}</span></div>
      {sale.roundingCents !== 0 && (
        <>
          <div className="receipt-row muted"><span>{sale.payments.every((p) => p.method === "MPESA") ? "M-Pesa rounding" : "Cash rounding"}</span><span>{sale.roundingCents > 0 ? "+" : "−"}{money(Math.abs(sale.roundingCents))}</span></div>
          <div className="receipt-row receipt-total"><span>TO PAY</span><span>{money(sale.amountDueCents)}</span></div>
        </>
      )}
      <div className="receipt-rule" />
      {sale.payments.map((p, i) => (
        <div key={i} className="receipt-row">
          <span>{METHOD_LABEL[p.method]}{p.reference ? ` ${p.reference}` : ""}</span><span>{money(p.amountCents)}</span>
        </div>
      ))}
      {sale.changeCents > 0 && <div className="receipt-row receipt-total"><span>CHANGE</span><span>{money(sale.changeCents)}</span></div>}
      {sale.customer && (
        <>
          <div className="receipt-rule" />
          <div className="receipt-row"><span>Customer</span><span>{sale.customer.name}</span></div>
          {sale.customer.balanceAfterCents !== null && (
            <>
              <div className="receipt-row receipt-total"><span>OWES NOW</span><span>{money(sale.customer.balanceAfterCents)}</span></div>
              {/* a sale on account is signed for, as in the credit book */}
              <div className="receipt-sign">Customer&apos;s signature</div>
            </>
          )}
        </>
      )}
      <div className="receipt-rule" />
      {sale.status === "VOIDED" && <div className="receipt-center muted">Voided: {sale.voidReason}</div>}
      {sale.vatRegistered && <div className="receipt-center muted">eTIMS control number and QR print here</div>}
      <div className="receipt-center">{settings?.receiptFooter || "Thank you!"}</div>
    </div>
  );
}
"use client";

import { formatMoney } from "@kyapta/money";
import type { BusinessSettings, Refund } from "@/lib/api";
import { formatQty } from "@/lib/quantity";
import { METHOD_LABEL } from "./sale-receipt";

const money = (c: number) => formatMoney(c).replace("KES ", "");

/** The printed credit note: what came back, against which receipt, and the money returned. */
export function CreditNote({ refund, settings }: { refund: Refund; settings: BusinessSettings | null }) {
  return (
    <div className="receipt print-area" aria-label={`Credit note ${refund.number}`}>
      <div className="receipt-center">
        <strong>{settings?.name ?? ""}</strong>
        {settings?.kraPin && <div>KRA PIN: {settings.kraPin}</div>}
        <div>{refund.branchName}</div>
        <div><strong>CREDIT NOTE</strong></div>
      </div>
      <div className="receipt-rule" />
      <div className="receipt-row"><span>Credit note</span><span>{refund.number}</span></div>
      <div className="receipt-row"><span>Original receipt</span><span>{refund.saleNumber}</span></div>
      <div className="receipt-row"><span>Date</span><span>{new Date(refund.createdAt).toLocaleString("en-KE", { dateStyle: "medium", timeStyle: "short" })}</span></div>
      <div className="receipt-row"><span>Refunded by</span><span>{refund.refundedBy}</span></div>
      <div className="receipt-rule" />
      {refund.lines.map((l, i) => (
        <div key={i} className="receipt-row">
          <span>{l.name} × {formatQty(l.qtyMilli, l.unit)}</span><span>{money(l.totalCents)}</span>
        </div>
      ))}
      <div className="receipt-rule" />
      {refund.vatRegistered && refund.taxCents > 0 && <div className="receipt-row"><span>VAT refunded</span><span>{money(refund.taxCents)}</span></div>}
      <div className="receipt-row receipt-total"><span>REFUND KES</span><span>{money(refund.totalCents)}</span></div>
      {refund.roundingCents !== 0 && (
        <div className="receipt-row"><span>Paid back (cash, rounded)</span><span>{money(refund.amountCents)}</span></div>
      )}
      <div className="receipt-row"><span>By</span><span>{METHOD_LABEL[refund.method]}{refund.reference ? ` ${refund.reference}` : ""}</span></div>
      <div className="receipt-rule" />
      <div className="muted small">Reason: {refund.reason}</div>
      {!refund.restock && <div className="muted small">Goods not returned to stock</div>}
    </div>
  );
}
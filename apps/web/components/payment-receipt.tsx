"use client";

import { formatMoney } from "@kyapta/money";
import type { BusinessSettings, CustomerPayment } from "@/lib/api";

const money = (c: number) => formatMoney(c).replace("KES ", "");
const METHOD = { CASH: "Cash", MPESA: "M-Pesa", CARD: "Card" } as const;

/** The receipt a customer takes home when they pay off their account. Prints on 80 mm paper. */
export function PaymentReceipt({ payment, settings }: { payment: CustomerPayment; settings: BusinessSettings | null }) {
  return (
    <div className="receipt print-area" aria-label={`Payment ${payment.number}`}>
      <div className="receipt-center">
        <strong>{settings?.name ?? ""}</strong>
        {settings?.phone && <div>Tel: {settings.phone}</div>}
        <div>{payment.branchName}</div>
      </div>
      <div className="receipt-rule" />
      <div className="receipt-center"><strong>PAYMENT RECEIVED</strong></div>
      <div className="receipt-row"><span>Receipt</span><span>{payment.number}</span></div>
      <div className="receipt-row"><span>Date</span><span>{new Date(payment.createdAt).toLocaleString("en-KE", { dateStyle: "medium", timeStyle: "short" })}</span></div>
      <div className="receipt-row"><span>From</span><span>{payment.customerName}</span></div>
      <div className="receipt-row"><span>Received by</span><span>{payment.receivedBy}</span></div>
      <div className="receipt-rule" />
      <div className="receipt-row receipt-total"><span>PAID KES</span><span>{money(payment.amountCents)}</span></div>
      <div className="receipt-row"><span>{METHOD[payment.method]}{payment.reference ? ` ${payment.reference}` : ""}</span><span>{money(payment.amountCents)}</span></div>
      <div className="receipt-rule" />
      <div className="receipt-row receipt-total">
        <span>{payment.balanceAfterCents > 0 ? "STILL OWES" : payment.balanceAfterCents < 0 ? "IN CREDIT" : "OWES"}</span>
        <span>{money(Math.abs(payment.balanceAfterCents))}</span>
      </div>
      {payment.balanceAfterCents === 0 && <div className="receipt-center">Account cleared. Thank you!</div>}
      {payment.note && <div className="receipt-center muted">{payment.note}</div>}
      <div className="receipt-rule" />
      <div className="receipt-center">{settings?.receiptFooter || "Thank you!"}</div>
    </div>
  );
}
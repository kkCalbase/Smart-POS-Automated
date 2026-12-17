"use client";

import { useEffect, useRef, useState } from "react";
import { formatMoney } from "@kyapta/money";
import { api, displayPhone, type Customer, type CustomerList } from "@/lib/api";
import { NewCustomer } from "./customer-bits";
export function CustomerPicker({ customer, onChange, canAdd, canGiveCredit, disabled }: {
  customer: Customer | null;
  onChange: (c: Customer | null) => void;
  canAdd: boolean;
  canGiveCredit: boolean;
  disabled?: boolean;
}) {
  const [term, setTerm] = useState("");
  const [results, setResults] = useState<Customer[] | null>(null);
  const [adding, setAdding] = useState(false);
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (term.trim().length < 2) { setResults(null); return; }
    const t = setTimeout(() => {
      api<CustomerList>(`/customers?search=${encodeURIComponent(term.trim())}`).then((r) => setResults(r.customers.slice(0, 8))).catch(() => setResults([]));
    }, 200);
    return () => clearTimeout(t);
  }, [term]);

  // close the list when the cashier clicks elsewhere
  useEffect(() => {
    const close = (e: MouseEvent) => { if (box.current && !box.current.contains(e.target as Node)) setResults(null); };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, []);

  function pick(c: Customer) {
    onChange(c);
    setTerm("");
    setResults(null);
    setAdding(false);
  }

  if (customer) {
    return (
      <div className="customer-chip" aria-label={`Customer ${customer.name}`}>
        <div>
          <strong>{customer.name}</strong> <span className="muted small">{displayPhone(customer.phone)}</span>
          <div className="small">
            {customer.balanceCents > 0 ? <>Owes {formatMoney(customer.balanceCents)}</> : <span className="muted">Owes nothing</span>}
            {customer.creditLimitCents > 0
              ? <span className="muted"> · can take {formatMoney(customer.availableCents)} on account</span>
              : <span className="muted"> · no credit</span>}
          </div>
        </div>
        <button type="button" className="secondary small" disabled={disabled} onClick={() => onChange(null)} aria-label="Remove customer">✕</button>
      </div>
    );
  }

  if (adding) {
    return (
      <div className="customer-chip" style={{ display: "block" }}>
        <NewCustomer compact canGiveCredit={canGiveCredit} initialName={term} onCancel={() => setAdding(false)} onCreated={pick} />
      </div>
    );
  }

  return (
    <div className="customer-pick" ref={box}>
      <input value={term} onChange={(e) => setTerm(e.target.value)} placeholder="Customer (optional): name or phone"
        aria-label="Find a customer" disabled={disabled} autoComplete="off" />
      {results && (
        <div className="results" role="listbox">
          {results.map((c) => (
            <button key={c.id} type="button" role="option" aria-selected={false} onClick={() => pick(c)}>
              <span><strong>{c.name}</strong> <span className="muted small">{displayPhone(c.phone)}</span>
                {!c.isActive && <span className="muted small"> · closed</span>}</span>
              <span className="small">{c.balanceCents > 0 ? `owes ${formatMoney(c.balanceCents)}` : ""}</span>
            </button>
          ))}
          {results.length === 0 && <div className="muted small" style={{ padding: "9px 12px" }}>No customer called &ldquo;{term}&rdquo;</div>}
          {canAdd && (
            <button type="button" onClick={() => setAdding(true)}><span>+ Add &ldquo;{term.trim()}&rdquo; as a new customer</span></button>
          )}
        </div>
      )}
    </div>
  );
}
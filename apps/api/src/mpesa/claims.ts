import { BadRequestException, ConflictException, NotFoundException } from "@nestjs/common";
import { and, eq, sql } from "drizzle-orm";
import { mpesaRequests, salePayments, type Tx } from "@kyapta/db";

/**
 * Used by the till when a sale is paid by an M-Pesa prompt. Locks the request so two
 * sales can never take the same payment (the unique index on sale_payments is the
 * final guard), and checks it was paid, at this branch, for exactly this amount.
 * Returns the M-Pesa code if Safaricom has sent it yet.
 */
export async function claimPromptPayment(
  tx: Tx,
  p: { requestId: string; branchId: string; amountCents: number },
): Promise<string | null> {
  const [r] = await tx.select().from(mpesaRequests).where(eq(mpesaRequests.id, p.requestId)).for("update");
  if (!r) throw new NotFoundException("M-Pesa payment not found");
  if (r.branchId !== p.branchId) throw new BadRequestException("This M-Pesa payment was made at another branch");
  if (r.status === "PENDING") throw new BadRequestException("The customer has not paid yet");
  if (r.status === "FAILED") throw new BadRequestException("This M-Pesa request did not go through");
  if (r.amountCents !== p.amountCents) {
    throw new BadRequestException({
      message: `This M-Pesa payment was for KES ${(r.amountCents / 100).toFixed(2)}, not KES ${(p.amountCents / 100).toFixed(2)}`,
      issues: [{ path: "payments", message: "The amount does not match the M-Pesa payment" }],
    });
  }
  const [used] = await tx.select({ id: salePayments.id }).from(salePayments).where(eq(salePayments.mpesaRequestId, r.id));
  if (used) throw new ConflictException("This M-Pesa payment is already on another sale");
  return r.receiptNumber;
}

/**
 * A code typed in by hand must not be one that already came in through a prompt:
 * that money is either on a sale already, or waiting in "Paid, not on a sale yet".
 */
export async function refuseCodeFromPrompt(tx: Tx, reference: string): Promise<void> {
  const [r] = await tx.select({
    id: mpesaRequests.id,
    used: sql<boolean>`exists (select 1 from sale_payments p where p.mpesa_request_id = mpesa_requests.id)`,
  }).from(mpesaRequests).where(and(eq(mpesaRequests.receiptNumber, reference)));
  if (!r) return;
  throw new ConflictException({
    message: r.used
      ? "This M-Pesa code has already been used on another sale"
      : "This M-Pesa code came in from a payment prompt. Pick it under \"Paid by M-Pesa, not on a sale yet\" instead.",
    issues: [{ path: "payments", message: "Check the M-Pesa code on the customer's message" }],
  });
}
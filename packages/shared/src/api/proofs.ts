import { z } from "zod";
import { BindingRef } from "../proofs/types";

/** What `GET /applications/:id/proof-binding` returns, for the borrower who owns the application: the two references a source proof must carry. */
export const ProofBinding = z.strictObject({
  applicationRef: BindingRef,
  applicantRef: BindingRef,
});
export type ProofBinding = z.infer<typeof ProofBinding>;

import { z } from "zod";
import { rupiah } from "../money";

/** OJK collectibility: 1 lancar, 2 dalam perhatian khusus, 3 kurang lancar, 4 diragukan, 5 macet. */
export const Collectibility = z.literal([1, 2, 3, 4, 5]);
export type Collectibility = z.infer<typeof Collectibility>;

export const IdebFacility = z.object({
  lender: z.string(),
  type: z.string(),
  outstanding: rupiah,
  collectibility: Collectibility,
  daysPastDue: z.number().int().nonnegative(),
});
export type IdebFacility = z.infer<typeof IdebFacility>;

/** Synthetic credit bureau (iDeb) report. Never read by `features/` or `ics/`. */
export const IdebReport = z.object({
  facilities: z.array(IdebFacility),
});
export type IdebReport = z.infer<typeof IdebReport>;

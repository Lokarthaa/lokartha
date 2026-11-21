-- credit_scores, credit_reviews and source_proofs are written once and never
-- changed: no code path updates them, so the application role loses the
-- UPDATE that 0001 granted. SELECT and INSERT stay.
REVOKE UPDATE ON credit_scores, credit_reviews, source_proofs FROM lokartha_app;

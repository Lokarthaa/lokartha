-- Roles, grants and the audit_log append-only guard. Hand-written; runs after
-- the generated schema migration.
--
-- Both roles are NOLOGIN here so the migration stays portable and carries no
-- credentials. On a real Postgres deployment, give the application role a
-- login separately (outside migrations, with the password from the secret
-- store), for example:
--   ALTER ROLE lokartha_app LOGIN PASSWORD '...';
-- lokartha_ics is only ever entered via SET LOCAL ROLE (see withIcsRole), or
-- through a dedicated login created the same way.
--
-- Production logins: the application login must be a non-owner, non-superuser
-- member of lokartha_app (so the grants below and the audit_log guard apply to
-- it), and also a member of lokartha_ics when DATABASE_URL_ICS is empty,
-- because the scorer then runs on the same connection. The ICS login
-- (DATABASE_URL_ICS), when there is one, must be a member of lokartha_ics only.
-- Never connect the API as the table owner or a superuser; run migrations
-- with the owner login (DATABASE_URL_MIGRATE).
--
-- Any table added by a later migration has no grants for either role until
-- that migration grants them explicitly. lokartha_ics must never be granted
-- anything beyond the two tables below.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'lokartha_ics') THEN
    CREATE ROLE lokartha_ics NOLOGIN;
  END IF;
EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL;
END
$$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'lokartha_app') THEN
    CREATE ROLE lokartha_app NOLOGIN;
  END IF;
EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL;
END
$$;
--> statement-breakpoint
-- Let a non-superuser migrating user switch into both roles. Superusers can
-- already SET ROLE to anything, so nothing is granted (and nothing can race
-- when several databases migrate in parallel).
DO $$
DECLARE
  r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['lokartha_ics', 'lokartha_app'] LOOP
    IF NOT pg_has_role(current_user, r, 'SET') THEN
      EXECUTE format('GRANT %I TO %I', r, current_user);
    END IF;
  END LOOP;
EXCEPTION
  WHEN insufficient_privilege OR unique_violation OR duplicate_object THEN NULL;
END
$$;
--> statement-breakpoint
-- Functions are executable by PUBLIC by default; stop future ones created by
-- the migrating role from being (a per-schema default cannot revoke that grant).
ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM lokartha_ics;
--> statement-breakpoint
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM lokartha_app;
--> statement-breakpoint
GRANT USAGE ON SCHEMA public TO lokartha_ics, lokartha_app;
--> statement-breakpoint
-- ICS role: the only tables the scoring service may touch.
GRANT SELECT ON ics_inputs TO lokartha_ics;
--> statement-breakpoint
GRANT SELECT, INSERT ON credit_scores TO lokartha_ics;
--> statement-breakpoint
-- Application role: everything except audit_log mutation. No DELETE is
-- granted: nothing in the schema is hard-deleted (consents use revoked_at).
GRANT SELECT, INSERT, UPDATE ON
  users, koperasi, koperasi_members, borrowers, kyc_documents, consents,
  applications, source_proofs, source_data, account_fingerprints,
  extracted_features, ics_inputs, credit_scores, credit_observations,
  ideb_reports, credit_reviews
TO lokartha_app;
--> statement-breakpoint
GRANT SELECT, INSERT ON audit_log TO lokartha_app;
--> statement-breakpoint
-- audit_log is append-only for everyone, including superusers and the table
-- owner: a row trigger rejects UPDATE and DELETE. (TRUNCATE does not fire row
-- triggers; the application role has no TRUNCATE privilege.)
CREATE OR REPLACE FUNCTION audit_log_reject_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit_log is append-only' USING ERRCODE = 'insufficient_privilege';
END
$$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS audit_log_append_only ON audit_log;
--> statement-breakpoint
CREATE TRIGGER audit_log_append_only
  BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION audit_log_reject_mutation();

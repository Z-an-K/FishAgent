CREATE SCHEMA IF NOT EXISTS sourcing;

CREATE TABLE IF NOT EXISTS sourcing.candidates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  admin_id uuid NOT NULL,
  account_id uuid NOT NULL REFERENCES accounts.accounts(id) ON DELETE CASCADE,
  keyword text NOT NULL CHECK (length(btrim(keyword)) BETWEEN 1 AND 200),
  source_identity text NOT NULL,
  snapshot_json jsonb NOT NULL,
  workflow_status text NOT NULL DEFAULT 'discovered'
    CHECK (workflow_status IN ('discovered', 'rejected', 'draft_created', 'publishing', 'publish_unknown', 'published')),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  active_publish_request_id text,
  active_publish_lease_expires_at timestamptz,
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  reviewed_at timestamptz,
  draft_product_id uuid REFERENCES products.products(id) ON DELETE SET NULL,
  published_product_id uuid REFERENCES products.products(id) ON DELETE SET NULL,
  published_item_id text,
  last_publish_failure_code text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (admin_id, account_id, source_identity)
);

CREATE INDEX IF NOT EXISTS sourcing_candidates_account_status_seen_idx
  ON sourcing.candidates (admin_id, account_id, workflow_status, last_seen_at DESC, id);

CREATE INDEX IF NOT EXISTS sourcing_candidates_products_idx
  ON sourcing.candidates (draft_product_id, published_product_id)
  WHERE draft_product_id IS NOT NULL OR published_product_id IS NOT NULL;

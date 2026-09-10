-- Stamped like `tinbase db diff -f appraiser_licenses` (YYYYMMDDHHMMSS_name).
-- tinbase schema-diff does not emit materialized views, so this body is
-- appended. Rebuilds appraiser_clusters / appraisers only. Does not touch
-- asc_licenses_raw, appraiser_match_decision, or appraiser_license_clusters.

DROP VIEW IF EXISTS public.appraisers;
DROP MATERIALIZED VIEW IF EXISTS public.appraiser_clusters;

CREATE MATERIALIZED VIEW public.appraiser_clusters AS
WITH grouped AS (
  SELECT
    year,
    MIN(first_name)  AS first_name,
    MIN(middle_name) AS middle_name,
    MIN(last_name)   AS last_name,
    cluster_key      AS match_key,
    CASE WHEN bool_or(arbitrated)
         THEN 'ai_arbitrated'::public.match_method
         ELSE 'name_middle_geo'::public.match_method END AS match_method,
    bool_or(same_state_split)       AS same_state_split,
    CASE
      WHEN bool_or(arbitrated)                                          THEN 'high'
      WHEN bool_or(same_state_split)                                    THEN 'low'
      WHEN MIN(middle_sig) = '?'
        OR MIN(home_state_sig) = '?'
        OR MIN(suffix_sig) = '?'                                        THEN 'low'
      WHEN MAX(middle_variants) <= 1
       AND MAX(home_state_variants) <= 1
       AND MAX(suffix_variants) <= 1                                    THEN 'high'
      ELSE 'medium'
    END::public.identity_confidence AS identity_confidence,
    array_agg(DISTINCT match_key)   AS member_keys,
    COUNT(*)                        AS license_count,
    COALESCE(
      jsonb_agg(
        jsonb_build_object(
          'state', licensing_state,
          'number', license_number,
          'type', certification_type,
          'expires', expiration_date
        )
        ORDER BY licensing_state, certification_type::text, license_number
      ),
      '[]'::jsonb
    ) AS licenses,
    COUNT(DISTINCT licensing_state) AS state_count,
    COUNT(DISTINCT licensing_state || ':' || license_key) AS state_identity_count,
    COALESCE(
      string_to_array(
        string_agg(DISTINCT company_name, chr(31)) FILTER (WHERE company_name IS NOT NULL),
        chr(31)),
      ARRAY[]::text[])              AS companies,
    COALESCE(
      string_to_array(
        string_agg(DISTINCT phone_number, chr(31)) FILTER (WHERE phone_number IS NOT NULL),
        chr(31)),
      ARRAY[]::text[])              AS phone_numbers,
    CASE
      WHEN COUNT(DISTINCT licensing_state) >= 10 THEN 'national'
      WHEN COUNT(DISTINCT licensing_state) >= 3  THEN 'regional'
      ELSE 'local'
    END::public.market_coverage     AS market_coverage,
    MIN(effective_date)             AS earliest_license_date,
    MAX(expiration_date)            AS latest_expiration_date,
    (array_agg(street_address ORDER BY (address_state IS DISTINCT FROM licensing_state),
                                       effective_date DESC NULLS LAST, id))[1] AS street_address,
    (array_agg(city_name      ORDER BY (address_state IS DISTINCT FROM licensing_state),
                                       effective_date DESC NULLS LAST, id))[1] AS city,
    (array_agg(address_state  ORDER BY (address_state IS DISTINCT FROM licensing_state),
                                       effective_date DESC NULLS LAST, id))[1] AS state,
    (array_agg(zip_code       ORDER BY (address_state IS DISTINCT FROM licensing_state),
                                       effective_date DESC NULLS LAST, id))[1] AS zip_code,
    (array_agg(county_name    ORDER BY (address_state IS DISTINCT FROM licensing_state),
                                       effective_date DESC NULLS LAST, id))[1] AS county
  FROM public.appraiser_license_clusters
  GROUP BY year, cluster_key
)
SELECT
  grouped.*,
  public.format_us_address(street_address, city, state, zip_code) AS full_address
FROM grouped;

CREATE UNIQUE INDEX appraiser_clusters_year_match_key_idx
  ON public.appraiser_clusters (year, match_key);

CREATE VIEW public.appraisers AS SELECT * FROM public.appraiser_clusters;

GRANT SELECT ON public.appraiser_clusters, public.appraisers TO anon, authenticated;
GRANT ALL PRIVILEGES ON public.appraiser_clusters, public.appraisers TO service_role;

-- pgTAP: appraisers.licenses
-- Loaded into an ephemeral test backend after supabase/migrations.
-- The Node runner issues plan(), each statement below, then finish().

INSERT INTO dataset_load (id, dataset, year, source, version, row_count, location_filter)
VALUES ('00000000-0000-4000-8000-000000000001', 'asc', 2025, 't', 't', 0, 'all');

INSERT INTO asc_licenses_raw (
  load_id, year, licensing_state, license_number, certification_type, status,
  first_name_raw, last_name_raw, first_name, last_name, expiration_date
) VALUES
  ('00000000-0000-4000-8000-000000000001',
    2025, 'TX', '1', 'Certified General', 'Active', 'Jane', 'Doe', 'Jane', 'Doe', '2027-06-30'),
  ('00000000-0000-4000-8000-000000000001',
    2025, 'FL', '2', 'Certified General', 'Active', 'Jane', 'Doe', 'Jane', 'Doe', NULL);

INSERT INTO asc_licenses_raw (
  load_id, year, licensing_state, license_number, certification_type, status,
  first_name_raw, last_name_raw, first_name, last_name
) VALUES
  ('00000000-0000-4000-8000-000000000001',
    2025, 'OH', '100', 'Licensed', 'Active', 'Pat', 'Lee', 'Pat', 'Lee'),
  ('00000000-0000-4000-8000-000000000001',
    2025, 'OH', '100', 'Certified Residential', 'Active', 'Pat', 'Lee', 'Pat', 'Lee');

SELECT public.refresh_appraisers();

SELECT has_column('public', 'appraisers', 'licenses', 'appraisers has licenses');

SELECT col_type_is('public', 'appraisers', 'licenses', 'jsonb', 'appraisers.licenses is jsonb');

SELECT is(
  (SELECT licenses FROM appraisers WHERE match_key = 'jane|doe||||'),
  '[
     {"state":"FL","number":"2","type":"Certified General","expires":null},
     {"state":"TX","number":"1","type":"Certified General","expires":"2027-06-30"}
   ]'::jsonb,
  'two-state cluster lists each license with state, number, type, expires'
);

SELECT is(
  (SELECT jsonb_array_length(licenses) FROM appraisers WHERE match_key = 'jane|doe||||'),
  (SELECT license_count::integer FROM appraisers WHERE match_key = 'jane|doe||||'),
  'licenses array length matches license_count'
);

SELECT is(
  (SELECT licenses FROM appraisers WHERE match_key = 'pat|lee||||'),
  '[
     {"state":"OH","number":"100","type":"Certified Residential","expires":null},
     {"state":"OH","number":"100","type":"Licensed","expires":null}
   ]'::jsonb,
  'same-state upgrade is two license objects, not one number'
);

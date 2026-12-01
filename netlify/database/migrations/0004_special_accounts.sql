WITH account_names(position, name) AS (
  VALUES (1, 'AH-Chip'), (2, 'Couleur'), (3, 'Fuxenkasse'), (4, 'Vermietung'), (5, 'Vorstand')
), numbered AS (
  SELECT COALESCE(MAX(substring(person->>'id' from '^person-([0-9]+)$')::int), 0) AS last_id
  FROM tresen_test_journal
  CROSS JOIN LATERAL jsonb_array_elements(data->'people') AS person
), updated AS (
  SELECT jsonb_agg(
    CASE WHEN EXISTS (
      SELECT 1 FROM account_names WHERE lower(name) IN (lower(person->>'name'), lower(person->>'beerName'))
    ) THEN person || '{"status":"Sonstige"}'::jsonb ELSE person END
    ORDER BY ordinal
  ) AS people
  FROM tresen_test_journal
  CROSS JOIN LATERAL jsonb_array_elements(data->'people') WITH ORDINALITY AS accounts(person, ordinal)
), added AS (
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'id', 'person-' || (numbered.last_id + position),
    'name', name, 'beerName', name, 'status', 'Sonstige',
    'nfcId', 'PENDING-' || gen_random_uuid()
  ) ORDER BY position), '[]'::jsonb) AS people
  FROM account_names CROSS JOIN numbered CROSS JOIN updated
  WHERE NOT EXISTS (
    SELECT 1 FROM jsonb_array_elements(updated.people) AS person
    WHERE lower(account_names.name) IN (lower(person->>'name'), lower(person->>'beerName'))
  )
)
UPDATE tresen_test_journal
SET data = data || jsonb_build_object(
  'people', updated.people || added.people,
  'revision', (data->>'revision')::int + 1
)
FROM updated, added
WHERE id = 1;

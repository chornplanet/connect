ALTER TABLE drama_trailers ADD COLUMN foundation_id TEXT;

-- Map the verified 2026 foundation catalog by immutable trailer slug.
-- Other trailers have no foundation mapping.
WITH foundation(drama_trailer_id, foundation_id) AS (
  VALUES
    ('the-missing-sky', 'DF2026-001'),
    ('classroom-behind-the-screen', 'DF2026-002'),
    ('one-vote-for-tomorrow', 'DF2026-003'),
    ('factory-at-a-crossroads', 'DF2026-004'),
    ('the-last-tank', 'DF2026-005'),
    ('ticket-home', 'DF2026-006'),
    ('songkran-homecoming', 'DF2026-007'),
    ('small-shop-new-market', 'DF2026-008'),
    ('the-technicians-certificate', 'DF2026-009'),
    ('fruit-with-a-trace', 'DF2026-010'),
    ('when-work-changes', 'DF2026-011'),
    ('the-orchards-first-camera', 'DF2026-012'),
    ('voices-of-heritage', 'DF2026-013'),
    ('holiday-for-others', 'DF2026-014'),
    ('the-empty-notebook', 'DF2026-015'),
    ('dinner-for-everyone', 'DF2026-016'),
    ('before-the-water', 'DF2026-017'),
    ('the-city-that-stopped', 'DF2026-018'),
    ('the-harvest-bridge', 'DF2026-019'),
    ('the-unbalanced-ledger', 'DF2026-020'),
    ('a-factory-of-opportunity', 'DF2026-021'),
    ('teacher-for-a-new-age', 'DF2026-022'),
    ('the-river-we-loved', 'DF2026-023'),
    ('the-room-with-a-light', 'DF2026-024')
)
UPDATE drama_trailers AS trailer
SET foundation_id = foundation.foundation_id
FROM foundation
WHERE trailer.drama_trailer_id = foundation.drama_trailer_id;

CREATE UNIQUE INDEX idx_drama_trailers_foundation_id
ON drama_trailers (foundation_id)
WHERE foundation_id IS NOT NULL;

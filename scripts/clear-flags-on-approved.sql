-- One-time cleanup: clear the review flag on loads that are already Approved for Settlement
-- or already Accepted (review_decision = 'accepted', which the UI labels "Approved").
-- Those loads are accepted as-is, whatever is missing (Kammy, 12/14/2026).
--
-- BACK UP THE DATABASE FIRST. In the Render shell, for example:
--   sqlite3 /var/data/dt1.db ".backup '/var/data/dt1-before-clear-approved-flags-$(date +%Y%m%d-%H%M%S).db'"
-- Then run this file by hand, only after the deploy is approved:
--   sqlite3 -header -column /var/data/dt1.db < scripts/clear-flags-on-approved.sql
--
-- Only the review columns change (review_status, review_notes, missing_info_note).
-- No load, ticket, pay, or status data is changed or removed. Loads that are not
-- Approved for Settlement and not Accepted (plain draft, submitted) are not touched.

-- Before: approved or accepted loads that still carry a review flag or flag reasons.
SELECT COUNT(*) AS approved_flagged_before
FROM loads
WHERE (status = 'approved' OR review_decision = 'accepted')
  AND (
    IFNULL(review_status, '') IN ('needs_review', 'flagged_missing_info')
    OR TRIM(IFNULL(missing_info_note, '')) != ''
    OR (IFNULL(review_status, '') != 'cleared' AND TRIM(IFNULL(review_notes, '')) != '')
  );

UPDATE loads
SET review_status = 'cleared',
    review_notes = NULL,
    missing_info_note = NULL
WHERE (status = 'approved' OR review_decision = 'accepted')
  AND (
    IFNULL(review_status, '') IN ('needs_review', 'flagged_missing_info')
    OR TRIM(IFNULL(missing_info_note, '')) != ''
    OR (IFNULL(review_status, '') != 'cleared' AND TRIM(IFNULL(review_notes, '')) != '')
  );

SELECT changes() AS rows_cleared;

-- After: should be 0.
SELECT COUNT(*) AS approved_flagged_after
FROM loads
WHERE (status = 'approved' OR review_decision = 'accepted')
  AND (
    IFNULL(review_status, '') IN ('needs_review', 'flagged_missing_info')
    OR TRIM(IFNULL(missing_info_note, '')) != ''
    OR (IFNULL(review_status, '') != 'cleared' AND TRIM(IFNULL(review_notes, '')) != '')
  );

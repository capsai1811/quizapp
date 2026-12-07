-- Code judged on Submit: how many times it was sent, and what the student's page noticed (paste tried,
-- left the page). Those two are told by the browser, so they are only shown to faculty, never acted on.
ALTER TABLE coding_solves
  ADD COLUMN tries SMALLINT UNSIGNED NOT NULL DEFAULT 0,
  ADD COLUMN pastes SMALLINT UNSIGNED NOT NULL DEFAULT 0,
  ADD COLUMN away SMALLINT UNSIGNED NOT NULL DEFAULT 0;

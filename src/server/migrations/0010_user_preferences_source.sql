-- 0010_user_preferences_source: record which OpenCode front end reported the theme.
--
-- The terminal and desktop apps share theme names but not colours. Null means unknown.
--
-- This file is immutable once merged to main. Fix forward with a new numbered migration.

ALTER TABLE user_preferences ADD COLUMN source text CHECK (source IN ('tui', 'gui'));

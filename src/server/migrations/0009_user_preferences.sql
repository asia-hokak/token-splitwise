-- 0009_user_preferences: store each user's display theme and mode.
--
-- The theme is any well-formed id, not one from a list, so new client themes need no migration.
--
-- This file is immutable once merged to main. Fix forward with a new numbered migration.

CREATE TABLE user_preferences (
    user_id    uuid PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
    theme      text CHECK (theme ~ '^[a-z0-9][a-z0-9-]{0,31}$'),
    mode       text CHECK (mode IN ('light', 'dark')),
    updated_at timestamptz NOT NULL
);

-- 0022_username_credentials_auth.sql
-- Adds plain-text username and auth_type support to public.profiles for username + password staff/judge accounts.

ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS username citext,
  ADD COLUMN IF NOT EXISTS auth_type text NOT NULL DEFAULT 'google';

UPDATE public.profiles
SET auth_type = 'google'
WHERE auth_type IS NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'profiles_username_key'
      AND conrelid = 'public.profiles'::regclass
  ) THEN
    ALTER TABLE public.profiles
      ADD CONSTRAINT profiles_username_key UNIQUE (username);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'chk_profiles_auth_type'
      AND conrelid = 'public.profiles'::regclass
  ) THEN
    ALTER TABLE public.profiles
      ADD CONSTRAINT chk_profiles_auth_type CHECK (auth_type IN ('google', 'username'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'chk_profiles_username_format'
      AND conrelid = 'public.profiles'::regclass
  ) THEN
    ALTER TABLE public.profiles
      ADD CONSTRAINT chk_profiles_username_format CHECK (
        username IS NULL OR username::text ~ '^[a-z0-9._-]{3,32}$'
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'chk_profiles_username_required_for_username_auth'
      AND conrelid = 'public.profiles'::regclass
  ) THEN
    ALTER TABLE public.profiles
      ADD CONSTRAINT chk_profiles_username_required_for_username_auth CHECK (
        auth_type <> 'username' OR username IS NOT NULL
      );
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_profiles_auth_type ON public.profiles (auth_type);

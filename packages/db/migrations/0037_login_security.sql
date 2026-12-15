-- Owner login security (apps/control/src/login-security.ts): the login mode and its factors. No row means mode 'password' (the
-- behaviour before this migration), so existing owners and their sessions keep signing in unchanged.
-- Secrets are never stored in the clear: the TOTP secret is AES-256-GCM sealed with a key derived from <home>/private/login-secrets-key,
-- the login token and the trusted-device secrets are stored as SHA-256 digests (salted), backup codes as keyed HMAC digests.
-- Passkeys store only the credential's PUBLIC key (SPKI DER, base64url).
CREATE TABLE auth_login_security (
 user_id text NOT NULL PRIMARY KEY REFERENCES auth_user(id) ON DELETE CASCADE,
 mode text NOT NULL DEFAULT 'password' CHECK(mode IN ('password','password+2fa','passkey-only','token','token+2fa')),
 totp_secret text CHECK(totp_secret IS NULL OR (length(totp_secret) BETWEEN 20 AND 400 AND totp_secret GLOB 'v1.*')),
 totp_confirmed_at timestamptz,
 totp_last_step integer NOT NULL DEFAULT 0 CHECK(totp_last_step>=0),
 token_salt text CHECK(token_salt IS NULL OR length(token_salt) BETWEEN 16 AND 64),
 token_hash text CHECK(token_hash IS NULL OR (length(token_hash)=64 AND token_hash NOT GLOB '*[^a-f0-9]*')),
 token_created_at timestamptz,
 passkey_user_handle text CHECK(passkey_user_handle IS NULL OR length(passkey_user_handle) BETWEEN 16 AND 128),
 updated_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 CHECK((token_hash IS NULL) = (token_salt IS NULL)),
 CHECK(mode NOT IN ('token','token+2fa') OR token_hash IS NOT NULL),
 CHECK(totp_confirmed_at IS NULL OR totp_secret IS NOT NULL)
);
CREATE TABLE auth_backup_codes (
 id uuid NOT NULL PRIMARY KEY,
 user_id text NOT NULL REFERENCES auth_user(id) ON DELETE CASCADE,
 code_hash text NOT NULL UNIQUE CHECK(length(code_hash)=64 AND code_hash NOT GLOB '*[^a-f0-9]*'),
 used_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX auth_backup_codes_user ON auth_backup_codes(user_id);
CREATE TABLE auth_passkeys (
 id uuid NOT NULL PRIMARY KEY,
 user_id text NOT NULL REFERENCES auth_user(id) ON DELETE CASCADE,
 credential_id text NOT NULL UNIQUE CHECK(length(credential_id) BETWEEN 16 AND 1400),
 public_key text NOT NULL CHECK(length(public_key) BETWEEN 40 AND 2000),
 alg integer NOT NULL CHECK(alg IN (-7,-257)),
 sign_count integer NOT NULL DEFAULT 0 CHECK(sign_count>=0),
 name text NOT NULL CHECK(length(name) BETWEEN 1 AND 80),
 transports jsonb NOT NULL DEFAULT '[]',
 user_verified boolean NOT NULL DEFAULT false,
 confirmed_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 last_used_at timestamptz
);
CREATE INDEX auth_passkeys_user ON auth_passkeys(user_id);
CREATE TABLE auth_trusted_devices (
 id uuid NOT NULL PRIMARY KEY,
 user_id text NOT NULL REFERENCES auth_user(id) ON DELETE CASCADE,
 secret_hash text NOT NULL CHECK(length(secret_hash)=64 AND secret_hash NOT GLOB '*[^a-f0-9]*'),
 label text NOT NULL CHECK(length(label) BETWEEN 1 AND 200),
 created_at timestamptz NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 expires_at timestamptz NOT NULL,
 last_used_at timestamptz
);
CREATE INDEX auth_trusted_devices_user ON auth_trusted_devices(user_id);

import { sql } from 'drizzle-orm';
import { sqliteTable, text, integer, unique, customType, type AnySQLiteColumn } from 'drizzle-orm/sqlite-core';

// Better Auth model mapping only. The SQL migrations (packages/db/migrations) own the
// schema: constraints, triggers, indexes and every non-auth table live there.
// Property names match Better Auth's installed models; physical columns are snake_case.
// Declared types match the migrations so the facade decodes by declared type; each
// column also accepts the raw stored form (ISO text, 0/1, JSON text).
const timestamptz = customType<{ data: Date; driverData: string | Date }>({
  dataType: () => 'timestamptz',
  toDriver: value => value.toISOString(),
  fromDriver: value => value instanceof Date ? value : new Date(value),
});
const boolean = customType<{ data: boolean; driverData: number | boolean }>({
  dataType: () => 'boolean',
  toDriver: value => value ? 1 : 0,
  fromDriver: value => value === true || value === 1,
});
// Better Auth serialises string[] and json fields itself for SQLite providers; already encoded text passes through.
const textArray = customType<{ data: string[] | string; driverData: string | string[] }>({
  dataType: () => 'text[]',
  toDriver: value => typeof value === 'string' ? value : JSON.stringify(value),
  fromDriver: value => typeof value === 'string' ? JSON.parse(value) as string[] : value,
});
const jsonb = customType<{ data: unknown; driverData: unknown }>({
  dataType: () => 'jsonb',
  toDriver: value => typeof value === 'string' ? value : JSON.stringify(value),
  fromDriver: value => typeof value === 'string' ? JSON.parse(value) : value,
});
const now = sql`(strftime('%Y-%m-%dT%H:%M:%fZ','now'))`;

export const authUser = sqliteTable('auth_user', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  email: text('email').unique(),
  username: text('username').unique(),
  displayUsername: text('display_username'),
  emailVerified: boolean('email_verified').notNull().default(false),
  image: text('image'),
  createdAt: timestamptz('created_at').notNull().default(now),
  updatedAt: timestamptz('updated_at').notNull().default(now),
});

export const authSession = sqliteTable('auth_session', {
  id: text('id').primaryKey(),
  expiresAt: timestamptz('expires_at').notNull(),
  token: text('token').notNull().unique(),
  createdAt: timestamptz('created_at').notNull().default(now),
  updatedAt: timestamptz('updated_at').notNull().default(now),
  ipAddress: text('ip_address'),
  userAgent: text('user_agent'),
  userId: text('user_id').notNull().references((): AnySQLiteColumn => authUser.id, { onDelete: 'cascade' }),
});

export const authAccount = sqliteTable('auth_account', {
  id: text('id').primaryKey(),
  accountId: text('account_id').notNull(),
  providerId: text('provider_id').notNull(),
  userId: text('user_id').notNull().references((): AnySQLiteColumn => authUser.id, { onDelete: 'cascade' }),
  accessToken: text('access_token'),
  refreshToken: text('refresh_token'),
  idToken: text('id_token'),
  accessTokenExpiresAt: timestamptz('access_token_expires_at'),
  refreshTokenExpiresAt: timestamptz('refresh_token_expires_at'),
  scope: text('scope'),
  password: text('password'),
  createdAt: timestamptz('created_at').notNull().default(now),
  updatedAt: timestamptz('updated_at').notNull().default(now),
}, (t) => [
  unique('auth_account_u0').on(t.providerId, t.accountId),
]);

export const authVerification = sqliteTable('auth_verification', {
  id: text('id').primaryKey(),
  identifier: text('identifier').notNull(),
  value: text('value').notNull(),
  expiresAt: timestamptz('expires_at').notNull(),
  createdAt: timestamptz('created_at').notNull().default(now),
  updatedAt: timestamptz('updated_at').notNull().default(now),
});

export const authJwks = sqliteTable('auth_jwks', {
  id: text('id').primaryKey(),
  publicKey: text('public_key').notNull(),
  privateKey: text('private_key').notNull(),
  createdAt: timestamptz('created_at').notNull(),
  expiresAt: timestamptz('expires_at'),
  alg: text('alg'),
  crv: text('crv'),
});

export const authOauthClient = sqliteTable('auth_oauth_client', {
  id: text('id').primaryKey(),
  clientId: text('client_id').notNull().unique(),
  clientSecret: text('client_secret'),
  clientDiscoveryId: text('client_discovery_id'),
  disabled: boolean('disabled').default(false),
  skipConsent: boolean('skip_consent'),
  enableEndSession: boolean('enable_end_session'),
  subjectType: text('subject_type'),
  scopes: textArray('scopes'),
  clientCredentialsScopes: textArray('client_credentials_scopes').default(sql`'[]'`),
  userId: text('user_id').references((): AnySQLiteColumn => authUser.id),
  createdAt: timestamptz('created_at'),
  updatedAt: timestamptz('updated_at'),
  name: text('name'),
  uri: text('uri'),
  icon: text('icon'),
  contacts: textArray('contacts'),
  tos: text('tos'),
  policy: text('policy'),
  softwareId: text('software_id'),
  softwareVersion: text('software_version'),
  softwareStatement: text('software_statement'),
  redirectUris: textArray('redirect_uris').notNull(),
  postLogoutRedirectUris: textArray('post_logout_redirect_uris'),
  backchannelLogoutUri: text('backchannel_logout_uri'),
  backchannelLogoutSessionRequired: boolean('backchannel_logout_session_required'),
  tokenEndpointAuthMethod: text('token_endpoint_auth_method'),
  applicationType: text('application_type'),
  jwks: text('jwks'),
  jwksUri: text('jwks_uri'),
  grantTypes: textArray('grant_types'),
  responseTypes: textArray('response_types'),
  requirePKCE: boolean('require_pkce'),
  dpopBoundAccessTokens: boolean('dpop_bound_access_tokens').default(false),
  referenceId: text('reference_id'),
  metadata: jsonb('metadata'),
});

export const authOauthResource = sqliteTable('auth_oauth_resource', {
  id: text('id').primaryKey(),
  identifier: text('identifier').notNull().unique(),
  name: text('name').notNull(),
  accessTokenTtl: integer('access_token_ttl'),
  refreshTokenTtl: integer('refresh_token_ttl'),
  signingAlgorithm: text('signing_algorithm'),
  signingKeyId: text('signing_key_id'),
  allowedScopes: textArray('allowed_scopes'),
  customClaims: jsonb('custom_claims'),
  dpopBoundAccessTokensRequired: boolean('dpop_bound_access_tokens_required').default(false),
  disabled: boolean('disabled').default(false),
  createdAt: timestamptz('created_at'),
  updatedAt: timestamptz('updated_at'),
  policyVersion: integer('policy_version').default(1),
  metadata: jsonb('metadata'),
});

export const authOauthClientResource = sqliteTable('auth_oauth_client_resource', {
  id: text('id').primaryKey(),
  clientId: text('client_id').notNull().references((): AnySQLiteColumn => authOauthClient.clientId, { onDelete: 'cascade' }),
  resourceId: text('resource_id').notNull().references((): AnySQLiteColumn => authOauthResource.identifier, { onDelete: 'cascade' }),
  metadata: jsonb('metadata'),
  createdAt: timestamptz('created_at'),
}, (t) => [
  unique('auth_oauth_client_resource_u0').on(t.clientId, t.resourceId),
]);

export const authOauthRefreshToken = sqliteTable('auth_oauth_refresh_token', {
  id: text('id').primaryKey(),
  token: text('token').notNull().unique(),
  clientId: text('client_id').notNull().references((): AnySQLiteColumn => authOauthClient.clientId),
  sessionId: text('session_id').references((): AnySQLiteColumn => authSession.id, { onDelete: 'set null' }),
  userId: text('user_id').notNull().references((): AnySQLiteColumn => authUser.id),
  referenceId: text('reference_id'),
  authorizationCodeId: text('authorization_code_id'),
  resources: textArray('resources'),
  requestedUserInfoClaims: textArray('requested_user_info_claims'),
  expiresAt: timestamptz('expires_at').notNull(),
  createdAt: timestamptz('created_at').notNull(),
  revoked: timestamptz('revoked'),
  rotatedAt: timestamptz('rotated_at'),
  rotationReplayResponse: text('rotation_replay_response'),
  rotationReplayExpiresAt: timestamptz('rotation_replay_expires_at'),
  authTime: timestamptz('auth_time'),
  confirmation: jsonb('confirmation'),
  scopes: textArray('scopes').notNull(),
});

export const authOauthAccessToken = sqliteTable('auth_oauth_access_token', {
  id: text('id').primaryKey(),
  token: text('token').notNull().unique(),
  clientId: text('client_id').notNull().references((): AnySQLiteColumn => authOauthClient.clientId),
  sessionId: text('session_id').references((): AnySQLiteColumn => authSession.id, { onDelete: 'set null' }),
  userId: text('user_id').references((): AnySQLiteColumn => authUser.id),
  referenceId: text('reference_id'),
  authorizationCodeId: text('authorization_code_id'),
  resources: textArray('resources'),
  requestedUserInfoClaims: textArray('requested_user_info_claims'),
  refreshId: text('refresh_id').references((): AnySQLiteColumn => authOauthRefreshToken.id),
  expiresAt: timestamptz('expires_at').notNull(),
  createdAt: timestamptz('created_at').notNull(),
  revoked: timestamptz('revoked'),
  confirmation: jsonb('confirmation'),
  scopes: textArray('scopes').notNull(),
});

export const authOauthConsent = sqliteTable('auth_oauth_consent', {
  id: text('id').primaryKey(),
  clientId: text('client_id').notNull().references((): AnySQLiteColumn => authOauthClient.clientId),
  userId: text('user_id').references((): AnySQLiteColumn => authUser.id),
  referenceId: text('reference_id'),
  resources: textArray('resources'),
  requestedUserInfoClaims: textArray('requested_user_info_claims'),
  scopes: textArray('scopes').notNull(),
  createdAt: timestamptz('created_at').notNull(),
  updatedAt: timestamptz('updated_at').notNull(),
});

export const authOauthClientAssertion = sqliteTable('auth_oauth_client_assertion', {
  id: text('id').primaryKey(),
  expiresAt: timestamptz('expires_at').notNull(),
});

export const authSchema = {
  user: authUser,
  session: authSession,
  account: authAccount,
  verification: authVerification,
  jwks: authJwks,
  oauthClient: authOauthClient,
  oauthResource: authOauthResource,
  oauthClientResource: authOauthClientResource,
  oauthRefreshToken: authOauthRefreshToken,
  oauthAccessToken: authOauthAccessToken,
  oauthConsent: authOauthConsent,
  oauthClientAssertion: authOauthClientAssertion,
};

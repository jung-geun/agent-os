-- The tool permission mode a main session chose for itself (packages/contracts/src/permission-mode.ts); NULL follows the owner's
-- default (agent.permissionMode). Sub-sessions leave it NULL: sub-agents follow their parent conversation's mode.
ALTER TABLE native_sessions ADD COLUMN permission_mode text CHECK(permission_mode IS NULL OR permission_mode IN ('auto','manual','acceptEdits','plan'));

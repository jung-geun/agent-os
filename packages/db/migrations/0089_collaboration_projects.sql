-- aos:compat breaking
-- Share invalidation triggers change existing tables; use drain-and-restart.
CREATE TABLE collaboration_project_members (
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  member_id text NOT NULL REFERENCES collaboration_members(user_id) ON DELETE CASCADE,
  role text NOT NULL CHECK(role IN ('viewer')),
  PRIMARY KEY(project_id,member_id)
);
CREATE INDEX collaboration_project_members_member ON collaboration_project_members(member_id);

CREATE TABLE collaboration_project_shares (
  session_id text PRIMARY KEY REFERENCES native_sessions(id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE
);
CREATE INDEX collaboration_project_shares_project ON collaboration_project_shares(project_id);

-- Moving a conversation never carries its share to another project or restores an old one.
CREATE TRIGGER collaboration_project_share_move AFTER UPDATE OF project_id,parent_session_id ON native_sessions
WHEN OLD.project_id IS NOT NEW.project_id OR OLD.parent_session_id IS NOT NEW.parent_session_id
BEGIN
  DELETE FROM collaboration_project_shares WHERE session_id=NEW.id;
END;

-- Workspace conversations use project_sessions rather than native_sessions.project_id.
CREATE TRIGGER collaboration_project_share_workspace_link AFTER INSERT ON project_sessions
WHEN EXISTS (SELECT 1 FROM collaboration_project_shares WHERE session_id=NEW.session_id AND project_id<>NEW.project_id)
BEGIN
  DELETE FROM collaboration_project_shares WHERE session_id=NEW.session_id;
END;
CREATE TRIGGER collaboration_project_share_workspace_move AFTER UPDATE OF project_id,session_id ON project_sessions
WHEN OLD.project_id IS NOT NEW.project_id OR OLD.session_id IS NOT NEW.session_id
BEGIN
  DELETE FROM collaboration_project_shares WHERE session_id=OLD.session_id OR (session_id=NEW.session_id AND project_id<>NEW.project_id);
END;
CREATE TRIGGER collaboration_project_share_workspace_unlink AFTER DELETE ON project_sessions
BEGIN
  DELETE FROM collaboration_project_shares WHERE session_id=OLD.session_id;
END;

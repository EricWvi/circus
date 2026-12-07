CREATE TABLE issue_counters (
    project_id  TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
    last_number INTEGER NOT NULL DEFAULT 0,
    last_change INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID, STRICT;

CREATE TABLE issues (
    project_id   TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    number       INTEGER NOT NULL CHECK (number BETWEEN 1 AND 10000),
    title        TEXT NOT NULL,
    body         TEXT NOT NULL,
    folded_title TEXT NOT NULL,
    folded_body  TEXT NOT NULL,
    type         INTEGER NOT NULL CHECK (type BETWEEN 1 AND 3),
    priority     INTEGER NOT NULL CHECK (priority BETWEEN 1 AND 4),
    parent       INTEGER,
    author_id    TEXT NOT NULL,
    author_name  TEXT NOT NULL,
    created_at   INTEGER NOT NULL,
    updated_at   INTEGER NOT NULL,
    closed_at    INTEGER NOT NULL DEFAULT 0,
    title_change INTEGER NOT NULL,
    body_change  INTEGER NOT NULL,
    state_change INTEGER NOT NULL,
    PRIMARY KEY (project_id, number),
    FOREIGN KEY (project_id, parent) REFERENCES issues(project_id, number) DEFERRABLE INITIALLY DEFERRED
) WITHOUT ROWID, STRICT;

CREATE INDEX issues_by_parent ON issues (project_id, parent, number, closed_at) WHERE parent IS NOT NULL;
CREATE INDEX issues_by_update ON issues (project_id, updated_at DESC, number DESC);
CREATE INDEX issues_by_state_update ON issues (project_id, (closed_at = 0), updated_at DESC, number DESC);
CREATE INDEX issues_open_by_author ON issues (project_id, author_id, number) WHERE closed_at = 0;

CREATE TABLE issue_dependencies (
    project_id TEXT NOT NULL,
    number     INTEGER NOT NULL,
    dependency INTEGER NOT NULL,
    PRIMARY KEY (project_id, number, dependency),
    FOREIGN KEY (project_id, number) REFERENCES issues(project_id, number) ON DELETE CASCADE,
    FOREIGN KEY (project_id, dependency) REFERENCES issues(project_id, number) DEFERRABLE INITIALLY DEFERRED
) WITHOUT ROWID, STRICT;

CREATE INDEX issue_dependencies_by_target ON issue_dependencies (project_id, dependency, number);

CREATE TABLE issue_comments (
    project_id  TEXT NOT NULL,
    number      INTEGER NOT NULL,
    sequence    INTEGER NOT NULL,
    id          TEXT NOT NULL,
    author_id   TEXT NOT NULL,
    author_name TEXT NOT NULL,
    body        TEXT NOT NULL,
    folded_body TEXT NOT NULL,
    created_at  INTEGER NOT NULL,
    PRIMARY KEY (project_id, number, sequence),
    UNIQUE (project_id, number, id),
    FOREIGN KEY (project_id, number) REFERENCES issues(project_id, number) ON DELETE CASCADE
) WITHOUT ROWID, STRICT;

CREATE INDEX issue_comments_by_project_sequence ON issue_comments (project_id, sequence DESC);
CREATE INDEX issue_comments_by_author ON issue_comments (project_id, number, author_id, sequence DESC);

CREATE TABLE issue_participants (
    project_id TEXT NOT NULL,
    number     INTEGER NOT NULL,
    session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
    joined_at  INTEGER NOT NULL,
    sequence   INTEGER NOT NULL,
    PRIMARY KEY (project_id, number, session_id),
    FOREIGN KEY (project_id, number) REFERENCES issues(project_id, number) ON DELETE CASCADE
) WITHOUT ROWID, STRICT;

CREATE INDEX issue_participants_by_registration ON issue_participants (project_id, number, sequence);
CREATE INDEX issue_participants_by_session ON issue_participants (session_id, project_id, number);

CREATE TABLE issue_brief_marks (
    session_id TEXT PRIMARY KEY REFERENCES sessions(session_id) ON DELETE CASCADE,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    sequence   INTEGER NOT NULL
) WITHOUT ROWID, STRICT;

CREATE INDEX issue_brief_marks_by_project ON issue_brief_marks (project_id);

CREATE INDEX sessions_project_agent_name ON sessions (project_id, name)
    WHERE parent_session_id IS NOT NULL AND deleting = 0;

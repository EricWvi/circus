-- In-flight PUTs keep their upload active until they finish or the hard
-- deadline is reached. The control plane clears these rows on startup
-- because requests from a previous process cannot still be running.
CREATE TABLE library_upload_requests (
    request_id TEXT PRIMARY KEY,
    upload_id TEXT NOT NULL REFERENCES library_uploads(id) ON DELETE CASCADE
) STRICT;

CREATE INDEX library_upload_requests_by_upload ON library_upload_requests (upload_id);

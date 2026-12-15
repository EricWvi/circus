-- Async questions remain independently answerable. Only synchronous
-- questions replace one another within a session.
DROP INDEX session_approvals_pending_question;
CREATE UNIQUE INDEX session_approvals_pending_question ON session_approvals (session_id)
    WHERE state = 'pending' AND kind = 'question' AND tool <> 'request_user_input_async';

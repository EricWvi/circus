-- The submitted values remain available for client_msg_id retries.
ALTER TABLE session_inputs ADD COLUMN pending_model TEXT;
ALTER TABLE session_inputs ADD COLUMN pending_effort TEXT;

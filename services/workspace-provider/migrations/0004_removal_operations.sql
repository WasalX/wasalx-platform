-- Closing a workspace deletes each of its external resources for good.
ALTER TABLE workspace_provider.operations
DROP CONSTRAINT IF EXISTS operations_action_check;
ALTER TABLE workspace_provider.operations
ADD CONSTRAINT operations_action_check
CHECK (action IN (
    'identity', 'database', 'search', 'storage', 'verify', 'suspend', 'resume',
    'remove_identity',
    'remove_database',
    'remove_search',
    'remove_storage',
    'remove_secrets'
));

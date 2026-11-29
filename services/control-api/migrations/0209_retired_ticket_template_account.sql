CREATE FUNCTION app.lock_meta_ticket_template_account_status(connection_value uuid,provider_account text)
RETURNS TABLE(id uuid,retired boolean) LANGUAGE sql SET search_path=pg_catalog,public,app,pg_temp SET row_security=on AS $$
 SELECT account.id,account.state='RETIRED'
 FROM public.provider_sessions session
 JOIN public.meta_messaging_accounts account ON account.tenant_id=session.tenant_id
  AND account.provider_account_id=session.provider_state_data->>'wabaId'
 WHERE session.tenant_id=app.current_tenant_id() AND session.connection_id=connection_value
  AND session.ownership_state='ACTIVE' AND session.state='WORKING' AND account.provider_account_id=provider_account
 FOR SHARE OF account;
$$;
REVOKE ALL ON FUNCTION app.lock_meta_ticket_template_account_status(uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.lock_meta_ticket_template_account_status(uuid,text) TO wasalx_app,wasalx_meta_transition_executor;

-- Keep the dispatch lock's UUID contract for already deployed callers.
CREATE OR REPLACE FUNCTION app.lock_meta_ticket_template_account(connection_value uuid,provider_account text)
RETURNS uuid LANGUAGE sql SET search_path=pg_catalog,public,app,pg_temp SET row_security=on AS $$
 SELECT account.id FROM app.lock_meta_ticket_template_account_status(connection_value,provider_account) account
 WHERE NOT account.retired;
$$;

-- Both admission points require the account for the current active session.
CREATE FUNCTION app.lock_meta_ticket_template_account(connection_value uuid,provider_account text)
RETURNS uuid LANGUAGE sql SET search_path=pg_catalog,public,app,pg_temp SET row_security=on AS $$
 SELECT account.id
 FROM public.provider_sessions session
 JOIN public.meta_messaging_accounts account ON account.tenant_id=session.tenant_id
  AND account.provider_account_id=session.provider_state_data->>'wabaId'
 WHERE session.tenant_id=app.current_tenant_id() AND session.connection_id=connection_value
  AND session.ownership_state='ACTIVE' AND session.state='WORKING' AND account.provider_account_id=provider_account
 FOR SHARE OF account;
$$;
REVOKE ALL ON FUNCTION app.lock_meta_ticket_template_account(uuid,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.lock_meta_ticket_template_account(uuid,text) TO wasalx_app,wasalx_meta_transition_executor;

CREATE OR REPLACE FUNCTION app.lock_meta_ticket_template_safety(delivery_value uuid,lease_value uuid,provider_account text)
 RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,app,pg_temp SET row_security=on AS $$
DECLARE account_value uuid;revision_value bigint;
BEGIN
 SELECT app.lock_meta_ticket_template_account(delivery.connection_id,provider_account) INTO STRICT account_value
 FROM public.delivery_outbox delivery
 WHERE delivery.tenant_id=app.current_tenant_id() AND delivery.id=delivery_value AND delivery.lease_id=lease_value
  AND delivery.state='SENDING' AND delivery.lease_expires_at>clock_timestamp() AND delivery.content_redacted_at IS NULL
  AND NOT app.delivery_has_active_privacy_target(delivery.id)
  AND delivery.direct_origin='HUMAN' AND delivery.delivery_origin='TICKET' AND delivery.zammad_article_id IS NULL
  AND app.is_ticket_template(delivery.bot_content);
 IF account_value IS NULL THEN RETURN NULL; END IF;
 INSERT INTO public.meta_template_account_safety(tenant_id,account_id)
 VALUES(app.current_tenant_id(),account_value) ON CONFLICT DO NOTHING;
 SELECT revision INTO STRICT revision_value FROM public.meta_template_account_safety
  WHERE tenant_id=app.current_tenant_id() AND account_id=account_value FOR SHARE;
 RETURN revision_value::text;
EXCEPTION WHEN no_data_found OR too_many_rows THEN RETURN NULL;
END $$;

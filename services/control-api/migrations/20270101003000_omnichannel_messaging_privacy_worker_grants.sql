-- Grant the connector worker least-privilege read/delete access required to run
-- privacy discovery, export, retention, and deletion on omnichannel messaging
-- tables. Row-level security, privacy target authorization, and legal-hold
-- triggers from 0288/0289 continue to enforce every mutation boundary.

GRANT SELECT,DELETE ON public.messaging_channel_types,
  public.messaging_provider_adapters TO wasalx_connector_worker;

GRANT DELETE ON public.messaging_connections,
  public.messaging_connection_revisions,
  public.messaging_webhook_routes,
  public.messaging_conversations,
  public.messaging_participant_addresses,
  public.messaging_messages,
  public.messaging_receipts TO wasalx_connector_worker;

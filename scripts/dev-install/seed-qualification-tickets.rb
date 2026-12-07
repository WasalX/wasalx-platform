# frozen_string_literal: true

require 'base64'
require 'json'

input = JSON.parse(Base64.strict_decode64(ARGV.fetch(0)))
admission = input.fetch('admission')
tenant_id = input.fetch('tenantId')
instance_id = admission.fetch('instanceId')
same_instance = admission.fetch('activated') == true &&
                tenant_id == ENV.fetch('WASALX_TENANT_ID') &&
                instance_id == ENV.fetch('WASALX_ZAMMAD_INSTANCE_ID')
raise 'Foreign qualification instance' unless same_instance

identity = Wasalx::ServiceIdentity
receipt = identity.receipt
automation_bound = receipt && %w[BOUND COMPLETE].include?(receipt['phase']) &&
                   receipt['tenant_id'] == tenant_id && receipt['instance_id'] == instance_id
raise 'Qualification automation must be bound' unless automation_bound

owner = identity.owner!(receipt)
membership = WasalxMembership.find_by!(portal_user_id: input.fetch('ownerId'))
same_owner = owner.email.to_s.end_with?('@example.test') && membership.user_id == owner.id &&
             owner.id.to_s == admission.fetch('nativeOwnerId') &&
             membership.revision == admission.fetch('ownerRevision')
raise 'Qualification owner binding changed' unless same_owner

group = Group.find(input.fetch('groupId'))
machine = User.find(receipt.fetch('automation_native_user_id'))
token = Token.find(receipt.fetch('runtime_token_id'))
team_access = group.active? && owner.group_ids_access('read').include?(group.id) &&
              machine.group_ids_access('create').include?(group.id) &&
              identity.token_allowed?(machine, token, 'runtime')
raise 'Qualification team needs owner and automation access' unless team_access

email = 'qualification-inbox@example.test'
connection = input.fetch('connectionId')
tickets = UserInfo.with_user_id(owner.id) do
  Transaction.execute(disable: %w[Transaction::Trigger Transaction::TimeBasedTrigger Transaction::Notification]) do
    # The ticket lookup is authoritative even after a lost process or a failed control-plane commit.
    Ticket.connection.execute("SELECT pg_advisory_xact_lock(hashtext('wasalx:qualification-inbox:v1'))")
    customer_role = Role.find_by!(name: 'Customer')
    customer = User.find_or_initialize_by(login: email)
    if customer.new_record?
      customer.update!(email: email, firstname: 'Synthetic', lastname: 'Qualification Customer',
                       active: true, roles: [customer_role], created_by_id: owner.id, updated_by_id: owner.id)
    end
    same_customer = customer.email == email && customer.active? && customer.role_ids == [customer_role.id] &&
                    customer.firstname == 'Synthetic' && customer.lastname == 'Qualification Customer'
    raise 'Qualification customer identity conflict' unless same_customer

    note = Ticket::Article::Type.find_by!(name: 'note')
    state = Ticket::State.find_by!(name: 'open')
    customer_sender = Ticket::Article::Sender.find_by!(name: 'Customer')
    agent_sender = Ticket::Article::Sender.find_by!(name: 'Agent')

    input.fetch('threads').map do |thread|
      reference = thread.fetch('reference')
      ticket = Ticket.find_or_initialize_by(wasalx_connection_id: connection, wasalx_reference: reference)
      if ticket.new_record?
        ticket.update!(title: thread.fetch('title'), group: group, customer: customer, state: state,
                       wasalx_group_id: thread.fetch('externalGroup'), wasalx_provider: 'WAHA',
                       created_by_id: owner.id, updated_by_id: owner.id)
      end
      same_ticket = ticket.group_id == group.id && ticket.customer_id == customer.id &&
                    ticket.wasalx_group_id == thread.fetch('externalGroup')
      raise 'Qualification ticket identity conflict' unless same_ticket

      queue = TicketPolicy::ReadScope.new(owner).resolve
      raise 'Qualification ticket is outside the operator queue' unless queue.exists?(ticket.id)

      messages = [[thread.fetch('question'), customer_sender, false]]
      messages.concat(thread.fetch('replies').map { |reply| [reply.fetch('body'), agent_sender, true] })
      article_ids = messages.map do |body, sender, internal|
        # Native notes provide history without dispatching WhatsApp or email messages.
        attributes = { ticket: ticket, type: note, sender: sender, internal: internal, body: body }
        article = Ticket::Article.find_or_create_by!(attributes) do |row|
          row.content_type = 'text/plain'
          row.created_by_id = sender == customer_sender ? customer.id : owner.id
          row.updated_by_id = row.created_by_id
        end
        article.id.to_s
      end
      { reference: reference, id: ticket.id.to_s, number: ticket.number.to_s, articleIds: article_ids.drop(1) }
    end
  end
end
puts JSON.generate(groupId: group.id.to_s, tickets: tickets)

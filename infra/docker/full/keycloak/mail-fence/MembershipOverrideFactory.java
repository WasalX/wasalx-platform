package org.wasalx.keycloak;

import jakarta.persistence.LockModeType;
import org.keycloak.Config;
import org.keycloak.connections.jpa.JpaConnectionProvider;
import org.keycloak.events.Event;
import org.keycloak.events.EventListenerProvider;
import org.keycloak.events.EventListenerProviderFactory;
import org.keycloak.events.admin.AdminEvent;
import org.keycloak.events.admin.OperationType;
import org.keycloak.events.admin.ResourceType;
import org.keycloak.models.KeycloakSession;
import org.keycloak.models.KeycloakSessionFactory;
import org.keycloak.models.cache.UserCache;
import org.keycloak.models.jpa.entities.UserEntity;
import org.keycloak.storage.UserStoragePrivateUtil;
import org.keycloak.util.JsonSerialization;

/**
 * An administrator can explicitly disable an already disabled user. That write is authoritative
 * even when Keycloak detects no enabled-state change.
 */
public final class MembershipOverrideFactory implements EventListenerProviderFactory {
  static final String ID = "wasalx-membership-override";

  public boolean isGlobal() {
    return true;
  }

  public String getId() {
    return ID;
  }

  public void init(Config.Scope config) {}

  public void postInit(KeycloakSessionFactory factory) {}

  public void close() {}

  public EventListenerProvider create(KeycloakSession session) {
    return new EventListenerProvider() {
      public void close() {}

      public void onEvent(Event event) {}

      public void onEvent(AdminEvent event, boolean includeRepresentation) {
        if (event.getError() != null
            || event.getOperationType() != OperationType.UPDATE
            || event.getResourceType() != ResourceType.USER
            || event.getResourcePath() == null
            || !event.getResourcePath().matches("users/[^/]+/?")) return;
        try {
          var body = JsonSerialization.mapper.readTree(event.getRepresentation());
          if (!body.hasNonNull("enabled")
              && !body.path("attributes").has(MembershipFactory.RECEIPT)
              && !body.path("attributes").has(MembershipFactory.REVISION)) return;
          var id = event.getResourcePath().split("/")[1];
          var em = session.getProvider(JpaConnectionProvider.class).getEntityManager();
          em.flush();
          var row = em.find(UserEntity.class, id, LockModeType.PESSIMISTIC_WRITE);
          if (row == null || !event.getRealmId().equals(row.getRealmId())) return;
          var realm = session.getContext().getRealm();
          if (!realm.getId().equals(row.getRealmId())) throw new IllegalStateException();
          // Only touch tracked users. Read after the lock, outside the admin's
          // potentially stale collection of user attributes.
          if (em.createQuery(
                  "select a.id from UserAttributeEntity a where a.user.id=:id and a.name in"
                      + " (:names)",
                  String.class)
              .setParameter("id", id)
              .setParameter(
                  "names", java.util.List.of(MembershipFactory.REVISION, MembershipFactory.RECEIPT))
              .setMaxResults(1)
              .getResultList()
              .isEmpty()) return;
          // A parallel restore may have committed after the admin read. Flush
          // even a redundant disable, and invalidate ownership in this transaction.
          if (body.path("enabled").isBoolean() && !body.get("enabled").booleanValue())
            em.createQuery("update UserEntity u set u.enabled=false where u.id=:id")
                .setParameter("id", id)
                .executeUpdate();
          em.createNamedQuery("deleteUserAttributesByNameAndUser")
              .setParameter("userId", id)
              .setParameter("name", MembershipFactory.RECEIPT)
              .executeUpdate();
          var user = UserStoragePrivateUtil.userLocalStorage(session).getUserById(realm, id);
          session.getProvider(UserCache.class).evict(realm, user);
        } catch (Exception failure) {
          // Keycloak catches listener exceptions. Never commit a partial override.
          session.getTransactionManager().setRollbackOnly();
          throw new IllegalStateException("Membership override could not be recorded");
        }
      }
    };
  }
}

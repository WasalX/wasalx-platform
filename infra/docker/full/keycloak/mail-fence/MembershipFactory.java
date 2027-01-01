package org.wasalx.keycloak;

import jakarta.persistence.LockModeType;
import jakarta.ws.rs.*;
import jakarta.ws.rs.ext.Provider;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.HexFormat;
import java.util.Map;
import java.util.UUID;
import org.keycloak.Config;
import org.keycloak.connections.jpa.JpaConnectionProvider;
import org.keycloak.events.EventListenerProvider;
import org.keycloak.models.KeycloakSession;
import org.keycloak.models.KeycloakSessionFactory;
import org.keycloak.models.RealmModel;
import org.keycloak.models.cache.UserCache;
import org.keycloak.models.jpa.entities.UserEntity;
import org.keycloak.services.resources.admin.AdminEventBuilder;
import org.keycloak.services.resources.admin.ext.AdminRealmResourceProvider;
import org.keycloak.services.resources.admin.ext.AdminRealmResourceProviderFactory;
import org.keycloak.services.resources.admin.fgap.AdminPermissionEvaluator;
import org.keycloak.storage.UserStoragePrivateUtil;

/** A conditional transition. A normal Keycloak PUT cannot compare ownership under lock. */
public final class MembershipFactory implements AdminRealmResourceProviderFactory {
  static final String PROVISIONER = "wasalx-account-provisioner";
  static final String REVISION = "wasalx.membership.revision";
  static final String RECEIPT = "wasalx.membership.disable";

  public String getId() {
    return "wasalx-membership";
  }

  public void init(Config.Scope config) {}

  public void postInit(KeycloakSessionFactory factory) {}

  public void close() {}

  public AdminRealmResourceProvider create(KeycloakSession session) {
    return new AdminRealmResourceProvider() {
      public Object getResource(
          KeycloakSession session,
          RealmModel realm,
          AdminPermissionEvaluator auth,
          AdminEventBuilder event) {
        var caller = auth.adminAuth();
        auth.users().requireManage();
        if (!realm.getId().equals(caller.getRealm().getId())
            || !PROVISIONER.equals(caller.getClient().getClientId())
            || !caller.getClient().getId().equals(caller.getUser().getServiceAccountClientLink()))
          throw new ForbiddenException();
        if (session.getProvider(EventListenerProvider.class, MembershipOverrideFactory.ID) == null)
          throw new ServiceUnavailableException();
        return new Resource(session);
      }

      public void close() {}
    };
  }

  public record Intent(String revision, UUID authority, Boolean active) {
    String marker() {
      return revision + ":" + active;
    }
  }

  record Transition(String state, boolean enabled, String proof) {}

  // Only a digest leaves the request. Bind the proof to the user and generation
  // so copying an attribute from another account or lifecycle cannot authorize it.
  static String receipt(UUID authority, String subject, long revision) {
    try {
      var input = authority + ":" + subject + ":" + revision;
      return HexFormat.of()
          .formatHex(
              MessageDigest.getInstance("SHA-256").digest(input.getBytes(StandardCharsets.UTF_8)));
    } catch (NoSuchAlgorithmException impossible) {
      throw new IllegalStateException(impossible);
    }
  }

  static Transition decide(
      String subject, boolean enabled, String marker, String proof, Intent intent) {
    if (!marker.matches("[1-9][0-9]{0,17}:(true|false)") && !marker.isEmpty())
      throw new ClientErrorException(409);
    long previous = marker.isEmpty() ? 0 : Long.parseLong(marker.substring(0, marker.indexOf(':')));
    long revision = Long.parseLong(intent.revision());
    if (revision < previous || (revision == previous && !intent.marker().equals(marker)))
      throw new ClientErrorException(409);
    boolean owned =
        marker.endsWith(":false")
            && !enabled
            && receipt(intent.authority(), subject, previous).equals(proof);
    if (intent.active()) {
      if (enabled) return new Transition("ACTIVE", true, null);
      if (owned && revision > previous) return new Transition("RESTORED", true, null);
    } else if (enabled || owned) {
      return new Transition("DISABLED", false, receipt(intent.authority(), subject, revision));
    }
    return new Transition("UNOWNED", false, null);
  }

  @Provider
  public static final class Resource {
    private final KeycloakSession session;

    // Quarkus also discovers @Provider constructors. Only the session is a CDI bean.
    Resource(KeycloakSession session) {
      this.session = session;
    }

    @PUT
    @Path("{subject}")
    @Consumes("application/json")
    @Produces("application/json")
    public Map<String, String> reconcile(@PathParam("subject") String subject, Intent intent) {
      if (intent == null
          || intent.active() == null
          || intent.authority() == null
          || intent.revision() == null
          || !intent.revision().matches("[1-9][0-9]{0,17}")) throw new BadRequestException();
      var realm = session.getContext().getRealm();
      var em = session.getProvider(JpaConnectionProvider.class).getEntityManager();
      var row = em.find(UserEntity.class, subject, LockModeType.PESSIMISTIC_WRITE);
      if (row == null || !realm.getId().equals(row.getRealmId()))
        return Map.of("revision", intent.revision(), "state", "MISSING");
      if (row.getFederationLink() != null || row.getServiceAccountClientLink() != null)
        throw new ForbiddenException();

      // Read the local store, never a pre-lock cache entry.
      var user = UserStoragePrivateUtil.userLocalStorage(session).getUserById(realm, subject);
      var versions = user.getAttributeStream(REVISION).toList();
      var proofs = user.getAttributeStream(RECEIPT).toList();
      if (versions.size() > 1) throw new ClientErrorException(409);
      var result =
          decide(
              subject,
              row.isEnabled(),
              versions.isEmpty() ? "" : versions.get(0),
              proofs.size() == 1 ? proofs.get(0) : null,
              intent);
      user.setEnabled(result.enabled());
      user.setSingleAttribute(REVISION, intent.marker());
      if (result.proof() == null) user.removeAttribute(RECEIPT);
      else user.setSingleAttribute(RECEIPT, result.proof());
      session.getProvider(UserCache.class).evict(realm, user);
      return Map.of("revision", intent.revision(), "state", result.state());
    }
  }
}

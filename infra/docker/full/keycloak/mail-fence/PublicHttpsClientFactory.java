package org.wasalx.keycloak;

import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.URI;
import java.net.UnknownHostException;
import java.util.Arrays;
import java.util.Locale;
import java.util.Set;
import java.util.stream.Collectors;
import java.util.stream.Stream;
import org.apache.http.HttpHost;
import org.apache.http.conn.DnsResolver;
import org.apache.http.impl.conn.SystemDefaultDnsResolver;
import org.apache.http.impl.execchain.ClientExecChain;
import org.keycloak.connections.httpclient.DefaultHttpClientFactory;
import org.keycloak.connections.httpclient.HttpClientBuilder;

/**
 * Keeps Keycloak's HTTPS calls on the public internet. Workspaces choose the addresses of their own
 * sign-in provider. WasalX checks them when they are saved, but their DNS can change afterwards.
 * Plain HTTP stays open for logout calls to internal services, because a workspace can only save
 * HTTPS addresses.
 */
public final class PublicHttpsClientFactory extends DefaultHttpClientFactory {
  private static final String PORTAL = "WASALX_PORTAL_PUBLIC_ORIGIN";
  private static final String PRIVATE_HOSTS = "WASALX_KEYCLOAK_PRIVATE_HTTPS_HOSTS";

  /** Takes the place of Keycloak's own factory, which has the same ID and order 0. */
  @Override
  public int order() {
    return 1;
  }

  @Override
  protected HttpClientBuilder newHttpClientBuilder() {
    return builder(
        SystemDefaultDnsResolver.INSTANCE,
        privateHosts(System.getenv(PORTAL), System.getenv(PRIVATE_HOSTS)));
  }

  static HttpClientBuilder builder(DnsResolver dns, Set<String> privateHosts) {
    // A request connects on its own thread, so this tells the resolver which route it serves.
    var direct = new ThreadLocal<HttpHost>();
    var client =
        new org.apache.http.impl.client.HttpClientBuilder() {
          @Override
          protected ClientExecChain decorateMainExec(ClientExecChain next) {
            return (route, request, context, execution) -> {
              // Through a proxy, the proxy looks up the name and decides what it may reach.
              if (route.isSecure() && route.getProxyHost() == null)
                direct.set(route.getTargetHost());
              try {
                return next.execute(route, request, context, execution);
              } finally {
                direct.remove();
              }
            };
          }
        };
    client.setDnsResolver(
        host -> {
          InetAddress[] addresses = dns.resolve(host);
          if (direct.get() != null
              && !privateHosts.contains(host.toLowerCase(Locale.ROOT))
              && !Arrays.stream(addresses).allMatch(PublicHttpsClientFactory::isPublic))
            throw new UnknownHostException(host + " did not resolve to public addresses");
          return addresses;
        });
    return new HttpClientBuilder(client);
  }

  /** The portal and any other listed hosts, which sign-out calls may reach at a private address. */
  static Set<String> privateHosts(String portalOrigin, String others) {
    String portal = portalOrigin == null ? null : URI.create(portalOrigin.strip()).getHost();
    return Stream.concat(
            Stream.ofNullable(portal), Arrays.stream((others == null ? "" : others).split(",")))
        .map(host -> host.strip().toLowerCase(Locale.ROOT))
        .filter(host -> !host.isEmpty())
        .collect(Collectors.toUnmodifiableSet());
  }

  /** The same ranges as packages/core/src/public-address.ts. */
  static boolean isPublic(InetAddress address) {
    byte[] bytes = address.getAddress();
    int a = bytes[0] & 0xff;
    int b = bytes[1] & 0xff;
    int c = bytes[2] & 0xff;
    int d = bytes[3] & 0xff;
    if (address instanceof Inet4Address)
      return !(a == 0
          || a == 10
          || a == 127
          || a >= 224
          || (a == 100 && b >= 64 && b <= 127)
          || (a == 169 && b == 254)
          || (a == 172 && b >= 16 && b <= 31)
          || (a == 192 && (b == 168 || b == 0 || (b == 88 && c == 99)))
          || (a == 198 && (b == 18 || b == 19 || (b == 51 && c == 100)))
          || (a == 203 && b == 0 && c == 113));
    int first = a << 8 | b;
    int second = c << 8 | d;
    return first >= 0x2000
        && first <= 0x3fff
        && !(first == 0x2001 && (second <= 0x01ff || second == 0x0db8))
        && first != 0x2002
        && !(first == 0x3fff && second <= 0x0fff);
  }
}

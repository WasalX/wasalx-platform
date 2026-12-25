package org.wasalx.keycloak;

import com.sun.net.httpserver.HttpServer;
import java.io.IOException;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.UnknownHostException;
import java.util.List;
import java.util.Set;
import java.util.concurrent.atomic.AtomicInteger;
import org.apache.http.client.methods.HttpGet;
import org.apache.http.conn.DnsResolver;

final class PublicHttpsClientTest {
  private static final InetAddress LOOPBACK = InetAddress.getLoopbackAddress();

  public static void main(String[] args) throws Exception {
    testAddresses();
    testCalls();
  }

  private static void testAddresses() throws Exception {
    for (String address :
        List.of(
            "0.0.0.0",
            "10.0.0.1",
            "127.0.0.1",
            "169.254.169.254",
            "172.16.0.1",
            "172.31.255.255",
            "192.0.0.192",
            "192.168.1.1",
            "198.18.0.1",
            "224.0.0.1",
            "255.255.255.255",
            "::",
            "::1",
            "::ffff:127.0.0.1",
            "::ffff:a9fe:a9fe",
            "64:ff9b::a9fe:a9fe",
            "2002:7f00:1::",
            "fc00::1",
            "fd00:ec2::254",
            "fe80::1",
            "ff02::1"))
      check(!PublicHttpsClientFactory.isPublic(InetAddress.getByName(address)), address);
    // Carrier-grade NAT. GitHub blocks pushes that contain such an address as text.
    check(
        !PublicHttpsClientFactory.isPublic(InetAddress.getByAddress(new byte[] {100, 64, 0, 1})),
        "carrier-grade NAT");
    for (String address : List.of("1.1.1.1", "172.32.0.1", "2606:4700::1111"))
      check(PublicHttpsClientFactory.isPublic(InetAddress.getByName(address)), address);
    check(
        PublicHttpsClientFactory.privateHosts(
                "https://Portal.example.test:8445", " Desk.example.test, ,b.example.test")
            .equals(Set.of("portal.example.test", "desk.example.test", "b.example.test")),
        "private hosts");
    check(PublicHttpsClientFactory.privateHosts(null, null).isEmpty(), "no private hosts");
  }

  private static void testCalls() throws Exception {
    var requests = new AtomicInteger();
    var server = HttpServer.create(new InetSocketAddress(LOOPBACK, 0), 0);
    server.createContext(
        "/",
        exchange -> {
          requests.incrementAndGet();
          exchange.sendResponseHeaders(204, -1);
          exchange.close();
        });
    server.start();
    // Counts the connections that a refused HTTPS call would make.
    try (var secure = new ServerSocket(0, 0, LOOPBACK)) {
      secure.setSoTimeout(500);
      DnsResolver moved = host -> new InetAddress[] {InetAddress.getByName("1.1.1.1"), LOOPBACK};
      DnsResolver internal = host -> new InetAddress[] {LOOPBACK};
      String https = "https://identity.example.test:" + secure.getLocalPort() + "/token";
      for (DnsResolver dns : List.of(moved, internal))
        try (var client = PublicHttpsClientFactory.builder(dns, Set.of()).build()) {
          client.execute(new HttpGet(https)).close();
          throw new AssertionError("a private address was accepted");
        } catch (UnknownHostException expected) {
          check(expected.getMessage().contains("public addresses"), "refusal reason");
        }
      try {
        secure.accept().close();
        throw new AssertionError("a refused call still connected");
      } catch (java.net.SocketTimeoutException expected) {
        // Nothing connected.
      }
      try (var client = PublicHttpsClientFactory.builder(internal, Set.of()).build();
          var response =
              client.execute(
                  new HttpGet("http://portal:" + server.getAddress().getPort() + "/logout"))) {
        check(response.getStatusLine().getStatusCode() == 204, "internal logout");
      }
      check(requests.get() == 1, "internal logout reached the service");
      // An address the installation names itself is reached, and fails only on the missing TLS.
      var accepted = new Thread(() -> closeFirst(secure));
      accepted.start();
      try (var client =
          PublicHttpsClientFactory.builder(internal, Set.of("identity.example.test")).build()) {
        client.execute(new HttpGet(https)).close();
        throw new AssertionError("the plain socket spoke TLS");
      } catch (UnknownHostException refused) {
        throw new AssertionError("an allowed private host was refused");
      } catch (IOException expected) {
        // The socket closed during the TLS handshake.
      }
      accepted.join();
    } finally {
      server.stop(0);
    }
  }

  private static void closeFirst(ServerSocket server) {
    try {
      server.accept().close();
    } catch (IOException error) {
      throw new AssertionError("the allowed call did not connect", error);
    }
  }

  private static void check(boolean condition, String message) {
    if (!condition) throw new AssertionError(message);
  }
}

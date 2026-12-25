import { lookup } from "node:dns/promises";
import { request } from "node:https";
import { isPublicAddress } from "@wasalx/core/public-address";

const TIMEOUT_MS = 5_000;
const MAXIMUM_BYTES = 64 * 1024;

/** The first address of a public host. Rejects when any of its addresses is private. */
export async function publicAddress(hostname: string) {
  const addresses = await lookup(hostname, { all: true, verbatim: true });
  if (
    !addresses.length ||
    addresses.some(({ address }) => !isPublicAddress(address))
  )
    throw new Error("The host did not resolve to public addresses");
  return addresses[0]!;
}

/** Reads a JSON document from a customer-supplied HTTPS address without redirects or private hosts. */
export async function publicJson(url: URL): Promise<unknown> {
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  const address = await publicAddress(url.hostname);
  return new Promise((resolve, reject) => {
    const call = request(
      url,
      {
        headers: { accept: "application/json" },
        signal,
        family: address.family,
        // Connect to the address that was checked, not to a second answer.
        lookup: (_host, options, callback) =>
          options.all
            ? callback(null, [address])
            : callback(null, address.address, address.family),
      },
      (response) => {
        const chunks: Buffer[] = [];
        let size = 0;
        response.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAXIMUM_BYTES)
            response.destroy(new Error("The response is too large"));
          else chunks.push(chunk);
        });
        response.on("error", reject);
        response.on("end", () => {
          if (response.statusCode !== 200)
            return reject(new Error("The address did not answer"));
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
          } catch (error) {
            reject(error);
          }
        });
      },
    );
    call.on("error", reject);
    call.end();
  });
}

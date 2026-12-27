import { readFile } from "node:fs/promises";

// The Customers screen: its controller first, then the parts it renders.
export const customersFiles = [
  "app/ClientRouting.tsx",
  "app/customers/ConnectedDataServices.tsx",
  "app/customers/CustomerEditor.tsx",
  "app/customers/CustomerList.tsx",
  "app/customers/CustomerTest.tsx",
  "app/customers/PublishBar.tsx",
  "app/customers/SourceList.tsx",
  "app/customers/shared.tsx",
];

export async function readCustomersSource() {
  return (
    await Promise.all(
      customersFiles.map((path) =>
        readFile(new URL(`../../${path}`, import.meta.url), "utf8"),
      ),
    )
  ).join("\n");
}

export function decodeCsv(bytes: ArrayBuffer | Uint8Array, fatal = false) {
  // Keep the API's leading BOM as part of the downloaded CSV.
  return new TextDecoder("utf-8", { ignoreBOM: true, fatal }).decode(bytes);
}

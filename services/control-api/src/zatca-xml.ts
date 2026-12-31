import { createHash, verify, X509Certificate } from "node:crypto";

type XmlAttribute = { name: string; value: string; namespace: string };
export type XmlNode = {
  name: string;
  prefix: string;
  localName: string;
  namespace: string;
  attributes: XmlAttribute[];
  namespaces: Map<string, string>;
  children: XmlNode[];
  text: string;
  parent: XmlNode | null;
};

const entity = (value: string) => {
  const named: Record<string, string> = {
    amp: "&",
    lt: "<",
    gt: ">",
    quot: '"',
    apos: "'",
  };
  return value.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/giu, (_, name: string) => {
    if (name in named) return named[name]!;
    if (name.startsWith("#x"))
      return String.fromCodePoint(Number.parseInt(name.slice(2), 16));
    if (name.startsWith("#"))
      return String.fromCodePoint(Number.parseInt(name.slice(1), 10));
    throw new Error(`Unknown XML entity ${name}`);
  });
};

const splitName = (name: string) => {
  const at = name.indexOf(":");
  return at < 0
    ? { prefix: "", localName: name }
    : { prefix: name.slice(0, at), localName: name.slice(at + 1) };
};

function parseAttributes(source: string) {
  const attributes: XmlAttribute[] = [];
  const pattern =
    /([A-Za-z_][\w.-]*(?::[A-Za-z_][\w.-]*)?)\s*=\s*(["'])([\s\S]*?)\2/gu;
  let offset = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(source))) {
    if (source.slice(offset, match.index).trim())
      throw new Error("Malformed XML attribute list");
    const name = match[1]!;
    attributes.push({ name, value: entity(match[3]!), namespace: "" });
    offset = pattern.lastIndex;
  }
  if (source.slice(offset).trim())
    throw new Error("Malformed XML attribute list");
  return attributes;
}

export function parseZatcaXml(xml: string): XmlNode {
  const document: XmlNode = {
    name: "#document",
    prefix: "",
    localName: "#document",
    namespace: "",
    attributes: [],
    namespaces: new Map(),
    children: [],
    text: "",
    parent: null,
  };
  const stack: XmlNode[] = [document];
  const token =
    /<!--[\s\S]*?-->|<!DOCTYPE[\s\S]*?>|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>|<\/[A-Za-z_][\w.-]*(?::[A-Za-z_][\w.-]*)?\s*>|<[A-Za-z_][\w.-]*(?::[A-Za-z_][\w.-]*)?(?:\s+[\s\S]*?)?\s*\/?>|[^<]+/gu;
  let offset = 0;
  let match: RegExpExecArray | null;
  while ((match = token.exec(xml))) {
    if (match.index !== offset) throw new Error("Malformed XML markup");
    offset = token.lastIndex;
    const value = match[0]!;
    const parent = stack[stack.length - 1]!;
    if (value.startsWith("<!--") || value.startsWith("<?")) continue;
    if (value.startsWith("<!DOCTYPE"))
      throw new Error("XML DTD is not allowed");
    if (value.startsWith("<![CDATA[")) {
      parent.text += value.slice(9, -3);
      continue;
    }
    if (value.startsWith("</")) {
      const name = /<\/([^\s>]+)\s*>/u.exec(value)![1]!;
      if (stack.length === 1 || stack.at(-1)!.name !== name)
        throw new Error("XML closing tag does not match");
      stack.pop();
      continue;
    }
    if (!value.startsWith("<")) {
      parent.text += entity(value);
      continue;
    }
    const selfClosing = /\/\s*>$/u.test(value);
    const inner = value.slice(1, selfClosing ? -2 : -1).trim();
    const nameMatch = /^([^\s/>]+)/u.exec(inner);
    if (!nameMatch) throw new Error("XML element name is missing");
    const name = nameMatch[1]!;
    const { prefix, localName } = splitName(name);
    const inherited = new Map(parent.namespaces);
    const raw = parseAttributes(inner.slice(name.length));
    const attrs: XmlAttribute[] = [];
    for (const attr of raw) {
      if (attr.name === "xmlns") inherited.set("", attr.value);
      else if (attr.name.startsWith("xmlns:"))
        inherited.set(attr.name.slice(6), attr.value);
      else {
        const part = splitName(attr.name);
        attrs.push({
          ...attr,
          namespace: part.prefix ? (inherited.get(part.prefix) ?? "") : "",
        });
      }
    }
    const node: XmlNode = {
      name,
      prefix,
      localName,
      namespace: inherited.get(prefix) ?? "",
      attributes: attrs,
      namespaces: inherited,
      children: [],
      text: "",
      parent,
    };
    parent.children.push(node);
    if (!selfClosing) stack.push(node);
  }
  if (
    offset !== xml.length ||
    stack.length !== 1 ||
    document.children.length !== 1
  )
    throw new Error("Malformed XML document");
  return document.children[0]!;
}

const attribute = (node: XmlNode, name: string) =>
  node.attributes.find((item) => item.name === name)?.value ?? null;
export const child = (node: XmlNode, prefix: string, localName: string) =>
  node.children.find(
    (item) => item.prefix === prefix && item.localName === localName,
  ) ?? null;
export const children = (node: XmlNode, prefix: string, localName: string) =>
  node.children.filter(
    (item) => item.prefix === prefix && item.localName === localName,
  );
export const textContent = (node: XmlNode): string =>
  node.text + node.children.map(textContent).join("");
export const xmlAttribute = attribute;

const escapeText = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("\r", "&#xD;");
const escapeAttribute = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll('"', "&quot;")
    .replaceAll("\t", "&#x9;")
    .replaceAll("\n", "&#xA;")
    .replaceAll("\r", "&#xD;");

export type XmlCanonicalizationFilter = (node: XmlNode) => boolean;
export function canonicalizeXml(
  root: XmlNode,
  filter: XmlCanonicalizationFilter = () => true,
): string {
  const write = (node: XmlNode, rendered: Map<string, string>): string => {
    if (!filter(node)) return "";
    const next = new Map(rendered);
    const namespaces = [...node.namespaces.entries()]
      .filter(([prefix]) => prefix !== "xml")
      .sort(([a], [b]) => a.localeCompare(b));
    const declarations = namespaces.filter(
      ([prefix, uri]) => next.get(prefix) !== uri,
    );
    for (const [prefix, uri] of declarations) next.set(prefix, uri);
    const attrs = [...node.attributes].sort(
      (a, b) =>
        a.namespace.localeCompare(b.namespace) || a.name.localeCompare(b.name),
    );
    const declarationText = declarations
      .map(
        ([prefix, uri]) =>
          ` xmlns${prefix ? `:${prefix}` : ""}="${escapeAttribute(uri)}"`,
      )
      .join("");
    const attributeText = attrs
      .map((item) => ` ${item.name}="${escapeAttribute(item.value)}"`)
      .join("");
    return `<${node.name}${declarationText}${attributeText}>${escapeText(node.text)}${node.children.map((childNode) => write(childNode, next)).join("")}</${node.name}>`;
  };
  return write(root, new Map());
}

export const sha256Base64 = (value: string | Buffer) =>
  createHash("sha256").update(value).digest("base64");

export function decodeBase64(value: string, label: string): Buffer {
  if (
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(
      value,
    )
  )
    throw new Error(`${label} is not valid base64`);
  return Buffer.from(value, "base64");
}

export function verifyXmlSignature(
  root: XmlNode,
  expectedHash: string,
  qrSignature: Buffer,
  qrPublicKey: Buffer,
) {
  const all = (node: XmlNode): XmlNode[] => [
    node,
    ...node.children.flatMap(all),
  ];
  const extension = children(root, "ext", "UBLExtensions");
  if (extension.length !== 1)
    throw new Error("ZATCA UBL must contain exactly one UBLExtensions element");
  const signature = all(extension[0]!).filter(
    (item) => item.prefix === "ds" && item.localName === "Signature",
  );
  if (signature.length !== 1) throw new Error("ZATCA XML signature is missing");
  const signedInfo = child(signature[0]!, "ds", "SignedInfo");
  const signatureValue = child(signature[0]!, "ds", "SignatureValue");
  const keyInfo = child(signature[0]!, "ds", "KeyInfo");
  if (!signedInfo || !signatureValue || !keyInfo)
    throw new Error("ZATCA XML signature is incomplete");
  if (
    xmlAttribute(
      child(signedInfo, "ds", "CanonicalizationMethod")!,
      "Algorithm",
    ) !== "http://www.w3.org/2006/12/xml-c14n11"
  )
    throw new Error("Unsupported XML canonicalization method");
  if (
    xmlAttribute(child(signedInfo, "ds", "SignatureMethod")!, "Algorithm") !==
    "http://www.w3.org/2001/04/xmldsig-more#ecdsa-sha256"
  )
    throw new Error("Unsupported XML signature method");
  const references = children(signedInfo, "ds", "Reference");
  if (references.length !== 2)
    throw new Error("ZATCA SignedInfo must contain exactly two references");
  const invoiceReference = references.find(
    (item) => xmlAttribute(item, "URI") === "",
  );
  const propertiesReference = references.find(
    (item) => xmlAttribute(item, "URI") === "#xadesSignedProperties",
  );
  if (
    !invoiceReference ||
    !propertiesReference ||
    xmlAttribute(invoiceReference, "Id") !== "invoiceSignedData" ||
    xmlAttribute(propertiesReference, "Type") !==
      "http://www.w3.org/2000/09/xmldsig#SignatureProperties"
  )
    throw new Error("ZATCA SignedInfo references are malformed");
  const invoiceTransforms = child(invoiceReference, "ds", "Transforms");
  const transformAlgorithms = invoiceTransforms
    ? children(invoiceTransforms, "ds", "Transform").map((item) =>
        xmlAttribute(item, "Algorithm"),
      )
    : [];
  const expectedTransforms = [
    "http://www.w3.org/TR/1999/REC-xpath-19991116",
    "http://www.w3.org/TR/1999/REC-xpath-19991116",
    "http://www.w3.org/TR/1999/REC-xpath-19991116",
    "http://www.w3.org/2006/12/xml-c14n11",
  ];
  if (
    transformAlgorithms.length !== expectedTransforms.length ||
    transformAlgorithms.some(
      (value, index) => value !== expectedTransforms[index],
    )
  )
    throw new Error("ZATCA invoice reference transforms are malformed");
  const xpath = invoiceTransforms
    ? children(invoiceTransforms, "ds", "Transform")
        .slice(0, 3)
        .map((item) => textContent(child(item, "ds", "XPath") ?? item))
    : [];
  if (
    xpath.join("|") !==
    "not(//ancestor-or-self::ext:UBLExtensions)|not(//ancestor-or-self::cac:Signature)|not(//ancestor-or-self::cac:AdditionalDocumentReference[cbc:ID='QR'])"
  )
    throw new Error("ZATCA invoice reference XPath transforms are malformed");
  const digestMethod = (reference: XmlNode) =>
    xmlAttribute(child(reference, "ds", "DigestMethod")!, "Algorithm");
  const digestValue = (reference: XmlNode) =>
    textContent(child(reference, "ds", "DigestValue") ?? reference);
  if (
    digestMethod(invoiceReference) !==
      "http://www.w3.org/2001/04/xmlenc#sha256" ||
    digestMethod(propertiesReference) !==
      "http://www.w3.org/2001/04/xmlenc#sha256"
  )
    throw new Error("ZATCA digest method is unsupported");
  const invoiceDigest = canonicalizeXml(root, (node) => {
    if (node.prefix === "ext" && node.localName === "UBLExtensions")
      return false;
    if (node.prefix === "cac" && node.localName === "Signature") return false;
    if (
      node.prefix === "cac" &&
      node.localName === "AdditionalDocumentReference" &&
      textContent(child(node, "cbc", "ID") ?? node) === "QR"
    )
      return false;
    return true;
  });
  if (
    sha256Base64(invoiceDigest) !== digestValue(invoiceReference) ||
    digestValue(invoiceReference) !== expectedHash
  )
    throw new Error("ZATCA invoice reference digest is invalid");
  const properties = all(root).find(
    (item) => item.prefix === "xades" && item.localName === "SignedProperties",
  );
  if (
    !properties ||
    xmlAttribute(propertiesReference, "URI") !==
      `#${xmlAttribute(properties, "Id")}`
  )
    throw new Error("ZATCA SignedProperties reference is invalid");
  if (
    sha256Base64(canonicalizeXml(properties)) !==
    digestValue(propertiesReference)
  )
    throw new Error("ZATCA SignedProperties digest is invalid");
  const certificateNode = child(
    child(keyInfo, "ds", "X509Data") ?? keyInfo,
    "ds",
    "X509Certificate",
  );
  if (!certificateNode) throw new Error("ZATCA signing certificate is missing");
  const certificate = new X509Certificate(
    decodeBase64(textContent(certificateNode), "X509 certificate"),
  );
  if (
    !certificate.publicKey
      .export({ type: "spki", format: "der" })
      .equals(qrPublicKey)
  )
    throw new Error("ZATCA QR public key does not match the certificate");
  const signatureBytes = decodeBase64(
    textContent(signatureValue),
    "SignatureValue",
  );
  if (!signatureBytes.equals(qrSignature))
    throw new Error("ZATCA QR signature does not match the XML signature");
  if (
    !verify(
      "sha256",
      Buffer.from(canonicalizeXml(signedInfo)),
      certificate.publicKey,
      signatureBytes,
    )
  )
    throw new Error("ZATCA XML signature is invalid");
  return { certificate, signature, signedInfo, properties };
}

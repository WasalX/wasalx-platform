import { fileURLToPath } from "node:url";
import bidiFactory from "bidi-js";
import PDFDocument from "pdfkit";
import { encode } from "uqr";
import { billingAddressLines, type BillingParty } from "@wasalx/core/billing";
import {
  decimal,
  lastDay,
  saudiTime,
  taxQrContent,
  type IssuedDocument,
} from "./billing-document.js";

const font = (weight: string) =>
  fileURLToPath(
    new URL(`../assets/fonts/NotoSansArabic-${weight}.ttf`, import.meta.url),
  );
const FONTS = { regular: font("Regular"), bold: font("SemiBold") };
// The package exports the function itself, while its types describe a default export.
// Asking for a feature list, even an empty one, makes the font engine shape a stretch as a whole. Without
// it, it shapes word by word and leaves Arabic words in reading order from the left.
const WHOLE = { features: [], lineBreak: false };
const bidi = (bidiFactory as unknown as typeof bidiFactory.default)();
const PAGE = { width: 595.28, height: 841.89, margin: 40 };
const WIDTH = PAGE.width - 2 * PAGE.margin;
const RIGHT = PAGE.width - PAGE.margin;
const INK = "#1b1f24",
  MUTED = "#5b6470",
  RULE = "#d5d9de";

type Pdf = InstanceType<typeof PDFDocument>;
type Align = "left" | "right" | "center";
type Style = { size?: number; bold?: boolean; color?: string; align?: Align };
type Pair = readonly [arabic: string, english: string];

/** The stretches of one line in the order they are drawn, left to right. */
function visualRuns(line: string) {
  const levels = bidi.getEmbeddingLevels(line);
  const mirrored = bidi.getMirroredCharactersMap(line, levels.levels);
  // The indices in visual order, regrouped wherever the reading direction changes.
  const order = bidi.getReorderedIndices(line, levels);
  const runs: { rtl: boolean; level: number; indices: number[] }[] = [];
  for (const index of order) {
    const level = levels.levels[index] ?? 0;
    const last = runs.at(-1);
    if (last && last.level === level) last.indices.push(index);
    else runs.push({ rtl: level % 2 === 1, level, indices: [index] });
  }
  return runs.map(({ indices, rtl }) => {
    const text = [...indices]
      .sort((a, b) => a - b)
      .map((index) => mirrored.get(index) ?? line[index])
      .join("");
    // The font engine reverses Arabic letters itself, but not a stretch of only spaces and marks.
    return rtl && !/\p{Script=Arabic}/u.test(text)
      ? [...text].reverse().join("")
      : text;
  });
}

function writer(pdf: Pdf) {
  const use = ({ bold, color = INK, size = 9 }: Style) =>
    pdf
      .font(bold ? "bold" : "regular")
      .fontSize(size)
      .fillColor(color);
  const measure = (text: string) =>
    visualRuns(text).reduce(
      (sum, run) => sum + pdf.widthOfString(run, WHOLE),
      0,
    );
  function wrap(text: string, width: number) {
    const lines: string[] = [];
    for (const paragraph of text.split("\n")) {
      let line = "";
      for (const word of paragraph.split(" ")) {
        const longer = line ? `${line} ${word}` : word;
        if (measure(longer) <= width) {
          line = longer;
          continue;
        }
        if (line) lines.push(line);
        line = "";
        // A word wider than the column is broken between characters.
        for (const character of word) {
          if (line && measure(line + character) > width) {
            lines.push(line);
            line = "";
          }
          line += character;
        }
      }
      lines.push(line);
    }
    return lines;
  }
  /** Writes wrapped text and returns the position below it. */
  return (text: string, x: number, y: number, width: number, style: Style) => {
    use(style);
    const height = (style.size ?? 9) * 1.65;
    for (const line of wrap(text, width)) {
      const free = width - measure(line);
      let at =
        x +
        (style.align === "right"
          ? free
          : style.align === "center"
            ? free / 2
            : 0);
      for (const run of visualRuns(line)) {
        pdf.text(run, at, y, WHOLE);
        at += pdf.widthOfString(run, WHOLE);
      }
      y += height;
    }
    return y;
  };
}

const TITLES: Record<IssuedDocument["kind"], { tax: Pair; plain: Pair }> = {
  invoice: {
    tax: ["فاتورة ضريبية", "Tax Invoice"],
    plain: ["فاتورة", "Invoice"],
  },
  "credit-note": {
    tax: ["إشعار دائن ضريبي", "Tax Credit Note"],
    plain: ["إشعار دائن", "Credit Note"],
  },
};

/** One document in Arabic with English beside it. Arabic is the binding text of a Saudi tax invoice. */
export async function billingPdf(
  document: IssuedDocument,
  /** The file that ZATCA cleared, which then travels inside the PDF, and its QR code. */
  cleared: { xml: string; qr: string } | null = null,
): Promise<Buffer> {
  const { invoice, kind, number } = document;
  const title = TITLES[kind][document.tax ? "tax" : "plain"];
  const pdf = new PDFDocument({
    size: "A4",
    margin: 0,
    lang: "ar",
    ...(cleared && {
      pdfVersion: "1.7" as const,
      subset: "PDF/A-3b" as const,
    }),
    info: {
      Title: `${title[1]} ${number}`,
      Author: invoice.seller.name,
      CreationDate: document.issuedAt,
      ModDate: document.issuedAt,
    },
  });
  const chunks: Buffer[] = [];
  const finished = new Promise<Buffer>((resolve, reject) => {
    pdf.on("data", (chunk: Buffer) => chunks.push(chunk));
    pdf.on("end", () => resolve(Buffer.concat(chunks)));
    pdf.on("error", reject);
  });
  pdf.registerFont("regular", FONTS.regular);
  pdf.registerFont("bold", FONTS.bold);
  if (cleared)
    pdf.file(Buffer.from(cleared.xml, "utf8"), {
      name: `${number}.xml`,
      type: "text/xml",
      // Missing from the package's types.
      ...{ relationship: "Alternative" },
      creationDate: document.issuedAt,
      modifiedDate: document.issuedAt,
    });
  const write = writer(pdf);
  const left = PAGE.margin;
  const rule = (y: number) =>
    pdf
      .moveTo(left, y)
      .lineTo(RIGHT, y)
      .lineWidth(0.7)
      .strokeColor(RULE)
      .stroke();

  // Title, with the QR code on the other side.
  let y: number = PAGE.margin;
  write(title[0], left, y, WIDTH, { size: 20, bold: true, align: "right" });
  write(title[1], left, y + 34, WIDTH, {
    size: 13,
    color: MUTED,
    align: "right",
  });
  if (document.tax) {
    const qr = encode(cleared?.qr ?? taxQrContent(document), {
      border: 0,
      ecc: "M",
    });
    const cell = 92 / qr.size;
    pdf.fillColor("#000000");
    qr.data.forEach((row, rowIndex) =>
      row.forEach((dark, column) => {
        if (dark)
          pdf.rect(left + column * cell, y + rowIndex * cell, cell, cell);
      }),
    );
    pdf.fill();
  }
  y += 108;

  /** Arabic label on the right, English on the left, the value between them. */
  const fact = ([arabic, english]: Pair, value: string, bold = false) => {
    const side = WIDTH * 0.3;
    const end = Math.max(
      write(english, left, y, side, { color: MUTED, bold }),
      write(value, left + side, y, WIDTH - 2 * side, {
        align: "center",
        bold,
      }),
      write(arabic, RIGHT - side, y, side, {
        color: MUTED,
        align: "right",
        bold,
      }),
    );
    y = end + 3;
  };
  const issued = saudiTime(document.issuedAt);
  rule(y - 6);
  fact(["الرقم", "Number"], number, true);
  fact(["تاريخ الإصدار", "Issue date"], `${issued.date} ${issued.time}`);
  if (kind === "credit-note") {
    fact(["رقم الفاتورة الأصلية", "Original invoice"], invoice.number);
    fact(["سبب الإشعار", "Reason"], invoice.creditNote?.reason ?? "");
  } else {
    fact(
      ["تاريخ الاستحقاق", "Due date"],
      saudiTime(new Date(invoice.dueAt)).date,
    );
  }
  fact(
    ["فترة التوريد", "Supply period"],
    `${saudiTime(new Date(invoice.periodStart)).date} / ${lastDay(invoice)}`,
  );
  rule(y + 2);
  y += 12;

  // Buyer on the right, where Arabic reading starts, and the seller on the left.
  const column = WIDTH / 2 - 10;
  const party = ([arabic, english]: Pair, details: BillingParty, x: number) => {
    let at = write(`${arabic} · ${english}`, x, y, column, {
      color: MUTED,
      align: "right",
    });
    at = write(details.name || "-", x, at, column, {
      bold: true,
      size: 10.5,
      align: "right",
    });
    for (const line of billingAddressLines(details.address, "ar"))
      at = write(line, x, at, column, { align: "right" });
    for (const [label, value] of [
      ["الرقم الضريبي VAT", details.taxNumber],
      ["رقم السجل CR", details.registrationNumber],
    ] as const)
      if (value)
        at = write(`${label}: ${value}`, x, at, column, { align: "right" });
    return at;
  };
  y = Math.max(
    party(["المشتري", "Buyer"], invoice.buyer, RIGHT - column),
    party(["البائع", "Seller"], invoice.seller, left),
  );
  y += 14;

  // One line: the plan for its period. Columns run from the right.
  const rate = `${invoice.taxBasisPoints / 100}%`;
  const columns: [share: number, heading: Pair, value: string][] = [
    [
      0.32,
      ["الوصف", "Description"],
      `${invoice.planNameAr}\n${invoice.planNameEn}`,
    ],
    [0.1, ["الكمية", "Quantity"], "1"],
    [0.16, ["سعر الوحدة", "Unit price"], decimal(invoice.subtotalMinor)],
    [0.1, ["الضريبة", "VAT rate"], rate],
    [0.15, ["مبلغ الضريبة", "VAT amount"], decimal(invoice.taxMinor)],
    [0.17, ["الإجمالي", "Total"], decimal(invoice.totalMinor)],
  ];
  const cells = (text: (index: number) => string, style: Style) => {
    let x = RIGHT;
    return Math.max(
      ...columns.map(([share], index) => {
        x -= share * WIDTH;
        return write(text(index), x + 3, y, share * WIDTH - 6, {
          ...style,
          align: index === 0 ? "right" : "center",
        });
      }),
    );
  };
  rule(y - 5);
  y = cells((index) => columns[index]![1].join("\n"), {
    color: MUTED,
    size: 8,
  });
  rule(y + 1);
  y += 7;
  y = cells((index) => columns[index]![2], {});
  rule(y + 2);
  y += 12;

  const money = (minor: number, currency: string = invoice.currency) =>
    `${decimal(minor)} ${currency}`;
  fact(
    ["الإجمالي غير شامل الضريبة", "Total excluding VAT"],
    money(invoice.subtotalMinor),
  );
  fact(
    [`ضريبة القيمة المضافة (${rate})`, `VAT (${rate})`],
    money(invoice.taxMinor),
  );
  if (invoice.taxReason) {
    fact(["سبب عدم فرض الضريبة", ""], invoice.taxReason.ar);
    fact(["", "Why no VAT is charged"], invoice.taxReason.en);
  }
  fact(
    ["الإجمالي شامل الضريبة", "Total including VAT"],
    money(invoice.totalMinor),
    true,
  );
  if (document.tax && invoice.currency !== "SAR") {
    fact(
      ["سعر الصرف", "Exchange rate"],
      `1 ${invoice.currency} = ${invoice.sarRate} SAR`,
    );
    fact(
      ["ضريبة القيمة المضافة بالريال", "VAT in riyals"],
      money(document.taxSarMinor, "SAR"),
    );
    fact(
      ["الإجمالي شامل الضريبة بالريال", "Total in riyals"],
      money(document.totalSarMinor, "SAR"),
    );
  }
  if (kind === "invoice" && invoice.creditNote)
    fact(
      ["أُلغيت بالإشعار الدائن", "Cancelled by credit note"],
      invoice.creditNote.number,
    );
  pdf.end();
  return finished;
}

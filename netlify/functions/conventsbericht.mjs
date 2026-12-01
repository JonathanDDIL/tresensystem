import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import PDFDocument from "pdfkit";
import { balanceAt, drinks, ensureInventory, getPool } from "./tresen.mjs";
import { monthOf } from "../lib/monthly-invoice.mjs";

const dateFormat = new Intl.DateTimeFormat("de-DE", {
  timeZone: "Europe/Berlin", day: "2-digit", month: "2-digit", year: "numeric",
});
const currency = new Intl.NumberFormat("de-DE", { style: "currency", currency: "EUR" });
const money = (cents) => currency.format(cents / 100);
const accountNames = ["AH-Chip", "Couleur", "Fuxenkasse", "Vermietung", "Vorstand"];
const key = (name) => name.toLocaleLowerCase("de");

export function reportValues(data, now) {
  const month = monthOf(now);
  const stock = ensureInventory({ ...data }).inventory.stock;
  const values = new Map(drinks.map(({ name, valueCents }) => [key(name), valueCents]));
  const knownBottleValue = stock.length && stock.every(({ name, bottles }) =>
    Number.isInteger(bottles) && (bottles === 0 || Number.isInteger(values.get(key(name)))));
  const bottles = knownBottleValue
    ? money(stock.reduce((sum, item) => sum + item.bottles * (values.get(key(item.name)) ?? 0), 0))
    : "-";
  const accounts = accountNames.map((name) => {
    const person = data.people.find((person) => [person.name, person.beerName]
      .some((label) => label && key(label) === key(name)));
    return [name, person ? money(balanceAt(data, person.id, month)) : "-"];
  });
  return { accounts, bottles, stock: stock.map(({ name, bottles }) => [name, bottles ?? "-"]) };
}

export function createConventReport(data, now = new Date()) {
  const { accounts, bottles, stock } = reportValues(data, now);
  const crest = readFileSync(resolve("netlify/lib/crest.jpg"));
  const doc = new PDFDocument({
    size: "A4", margin: 0, autoFirstPage: false, info: { Title: "Bierwartsbericht zum Convent" },
  });
  const chunks = [];
  const pdf = new Promise((resolvePdf, reject) => {
    doc.on("data", (chunk) => chunks.push(chunk));
    doc.on("end", () => resolvePdf(Buffer.concat(chunks)));
    doc.on("error", reject);
  });
  const left = 57;
  const right = 304;
  const column = 234;
  function text(value, x, y, width, size = 10, bold = false, align = "left") {
    doc.font(bold ? "Helvetica-Bold" : "Helvetica").fontSize(size).fillColor("#111111")
      .text(String(value), x, y, { width, align, lineBreak: false, ellipsis: true });
  }
  function line(x, y, width, red = true) {
    doc.strokeColor(red ? "#ff0000" : "#d4d4d4").lineWidth(red ? 0.8 : 0.45)
      .moveTo(x, y).lineTo(x + width, y).stroke();
  }
  function page(continued = false) {
    doc.addPage();
    doc.image(crest, 69, 120, { fit: [457, 590], align: "center", valign: "center" });
    text("Bierwartsbericht zum Convent" + (continued ? " (Fortsetzung)" : ""), left, 52, 481, 18, true);
    line(left, 78, 481);
    text("Stand: " + dateFormat.format(now), left, 89, 481);
  }
  function section(title, rows, x, y, width = column) {
    text(title + ":", x, y, width, 11, true);
    line(x, y + 15, width);
    y += 22;
    for (const [label, value] of rows) {
      const bold = label === "Gesamt" || label === "Schwundwert";
      if (bold) line(x, y - 3, width, false);
      text(label + ":", x, y, width - 72, 10, bold);
      text(value, x + width - 69, y, 65, 10, bold, "right");
      y += 18;
    }
    return y + 14;
  }
  page();
  const placeholder = "xxx,xx €";
  let leftY = section("Bierkasse in €", [
    ["Konto", placeholder], ["Kasse", placeholder], ["Gesamt", placeholder],
  ], left, 125);
  leftY = section("Warenwert in €", [["Fässer", "-"], ["Flaschen", bottles], ["Gesamt", "-"]], left, leftY);
  leftY = section("Offene Rechnungen in €", [["ggü. Mayer", placeholder], ["ggü. VDSt", placeholder]], left, leftY);
  leftY = section("Chipstände in €", accounts, left, leftY);

  const firstStockPage = stock.slice(0, 20);
  let rightY = section("Bestand", [["Landskron (Fässer)", "-"], ...firstStockPage], right, 125);
  rightY = section("Schwund seit letztem Convent", [
    ["Fassbier in Gläsern (0,3 l)", "-"], ["Flaschen", "-"], ["Schwundwert", "-"],
  ], right, rightY);
  const notesY = Math.max(leftY, rightY);
  text("Anmerkungen:", left, notesY, 481, 11, true);
  line(left, notesY + 15, 481, false);
  text("Keine Anmerkungen erfasst.", left, notesY + 23, 481);
  text("Ein Strich kennzeichnet fehlende Daten.", left, notesY + 45, 481, 9);
  for (let offset = firstStockPage.length; offset < stock.length; offset += 34) {
    page(true);
    section("Bestand (Fortsetzung)", stock.slice(offset, offset + 34), left, 125, 481);
  }
  doc.end();
  return pdf;
}

export default async function handler(request) {
  if (request.method !== "GET") return new Response(null, { status: 405 });
  try {
    const { rows: [{ data }] } = await getPool().query("SELECT data FROM tresen_test_journal WHERE id = 1");
    return new Response(await createConventReport(data), { headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": 'attachment; filename="Bierwartsbericht_Convent.pdf"',
      "Cache-Control": "no-store",
    } });
  } catch (error) {
    console.error("Convent report PDF failed", error.code || error.name);
    return new Response("Bierwartsbericht konnte nicht erstellt werden.", { status: 503 });
  }
}

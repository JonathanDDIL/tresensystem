import { randomUUID, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { getConnectionString } from "@netlify/database";
import pg from "pg";

let pool;
const journal = "SELECT data FROM tresen_test_journal WHERE id = 1";
const monthFormat = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Europe/Berlin",
  year: "numeric",
  month: "2-digit",
});

class RequestError extends Error {}

function json(body, status = 200) {
  return Response.json(body, {
    status,
    headers: { "Cache-Control": "no-store" },
  });
}

export function getPool() {
  if (!pool) {
    pool = new pg.Pool({
      connectionString: process.env.TRESEN_TEST_DATABASE_URL || getConnectionString(),
      max: 2,
      connectionTimeoutMillis: 5000,
    });
    pool.on("error", (error) => {
      console.error("Tresen idle database connection failed", error.code || error.name);
    });
  }
  return pool;
}

function requireInput(valid, message) {
  if (!valid) throw new RequestError(message);
}

function requireUniqueBeerName(data, beerName, exceptId) {
  requireInput(!data.people.some((person) =>
    person.id !== exceptId &&
    (person.beerName || person.name).toLocaleLowerCase("de") === beerName.toLocaleLowerCase("de")),
    "Dieser Biername ist bereits vergeben.");
}

function passwordHash(password, salt) {
  return scryptSync(password, salt, 32);
}

function verifyPerson(person, password) {
  requireInput(person && typeof password === "string" && password.length <= 128,
    "Falsches Passwort.");
  const fallback = person.name.trim().split(/\s+/)[0].toLocaleLowerCase("de");
  const salt = person.passwordSalt || person.id;
  const expected = person.passwordDigest
    ? Buffer.from(person.passwordDigest, "hex") : passwordHash(fallback, salt);
  requireInput(timingSafeEqual(expected, passwordHash(password, salt)), "Falsches Passwort.");
}

const personStatuses = ["Fux", "Bursch", "AH", "Sonstige"];
export const drinks = Array.from({ length: 9 }, (_, i) => ({
  id: `drink-${i + 1}`,
  name: `Getränk ${i + 1}`,
  priceCents: 100,
  valueCents: null,
}));

function publicState(data) {
  return {
    ...ensureInventory(data),
    drinks,
    people: data.people.map(({ passwordSalt, passwordDigest, nfcId, ...person }) => person),
    transactions: data.transactions.map(({ nfcId, ...entry }) => entry),
  };
}

function createPerson(data, input) {
  requireInput(personStatuses.includes(input.status), "Bitte einen gültigen Status auswählen.");
  const beerName = typeof input.beerName === "string" ? input.beerName.trim() : "";
  const name = typeof input.name === "string" ? input.name.trim() : "";
  const nfcId = typeof input.nfcId === "string" ? input.nfcId.trim() : "";
  requireInput(beerName && beerName.length <= 80 && name && name.length <= 80 && nfcId && nfcId.length <= 120,
    "Bitte gültigen Biernamen, Vor- und Nachnamen und NFC-Kennung eingeben.");
  requireUniqueBeerName(data, beerName);
  requireInput(!data.people.some((person) => person.nfcId === nfcId),
    "Diese NFC-Kennung ist bereits vergeben.");
  const number = Math.max(...data.people.map((person) =>
    Number(person.id.slice("person-".length)))) + 1;
  requireInput(typeof input.password === "string" && input.password.trim() && input.password.length <= 128,
    "Bitte ein Passwort eingeben.");
  const passwordSalt = randomBytes(16).toString("hex");
  const passwordDigest = passwordHash(input.password, passwordSalt).toString("hex");
  data.people.push({ passwordSalt, passwordDigest, id: "person-" + String(number).padStart(2, "0"), beerName, name, nfcId, status: input.status });
}

export function balanceAt(data, personId, month) {
  const belongs = (entry) => entry.personId === personId && entry.month === month;
  const purchases = data.transactions.filter(belongs).reduce((sum, entry) => sum + entry.totalCents, 0);
  const corrections = data.adjustments.filter(belongs).reduce((sum, entry) => sum + entry.amountCents, 0);
  return corrections - purchases;
}

function setBalance(data, person, input, month, createdAt) {
  requireInput(Number.isSafeInteger(input.targetCents), "Ungültiger Eurobetrag.");
  const amountCents = input.targetCents - balanceAt(data, person.id, month);
  requireInput(Number.isSafeInteger(amountCents), "Ungültiger Eurobetrag.");
  if (amountCents !== 0) {
    data.adjustments.push({
      id: randomUUID(), personId: person.id, amountCents, month, createdAt,
      reason: "Guthaben durch Bierwart festgelegt",
    });
  }
}

const inventoryDrinks = [
  "DFK", "Vita Zitrone", "Vita Cola", "Vita Pur", "Radler", "Jever Fun", "Erdinger alkoholfrei",
];
const inventoryDateFormat = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Europe/Berlin", year: "numeric", month: "2-digit", day: "2-digit",
});
const inventoryKey = (name) => name.toLocaleLowerCase("de");

export function ensureInventory(data) {
  data.inventory ??= {
    stock: inventoryDrinks.map((name) => ({ name, bottles: null })),
    counts: [],
  };
  return data;
}

function recordStockChange(data, input, now) {
  const delivery = input.action === "record-delivery";
  const date = input.date;
  const validDate = typeof date === "string" && /^[1-9][0-9]{3}-[0-9]{2}-[0-9]{2}$/.test(date)
    ? new Date(date + "T00:00:00Z") : null;
  requireInput(validDate && Number.isFinite(validDate.getTime()) &&
    validDate.toISOString().slice(0, 10) === date && date <= inventoryDateFormat.format(now),
    "Bitte ein gültiges Datum bis heute auswählen.");
  requireInput(Array.isArray(input.items) && input.items.length <= 250,
    "Ungültige Getränkeliste.");
  const names = new Set();
  const stock = input.items.map((entry) => {
    const name = typeof entry?.name === "string" ? entry.name.trim() : "";
    requireInput(name && name.length <= 80 && !names.has(inventoryKey(name)),
      "Bitte eindeutige Getränkenamen eingeben.");
    requireInput(Number.isSafeInteger(entry.bottles) && entry.bottles >= 0,
      "Bitte für jedes Getränk eine ganze Flaschenzahl ab 0 eingeben.");
    names.add(inventoryKey(name));
    return { name, bottles: entry.bottles };
  });
  if (delivery) {
    requireInput(typeof input.id === "string" && /^[0-9a-f-]{36}$/i.test(input.id),
      "Ungültige Lieferkennung.");
    const deliveries = data.inventory.deliveries ??= [];
    const previous = deliveries.find(({ id }) => id === input.id);
    if (previous) {
      requireInput(previous.date === date && previous.items.length === stock.length &&
        previous.items.every((item, index) => item.name === stock[index].name &&
          item.bottles === stock[index].bottles), "Lieferkennung bereits vergeben.");
      return { duplicate: true };
    }
    requireInput(stock.some(({ bottles }) => bottles > 0), "Bitte mindestens eine gelieferte Flasche eintragen.");
    const current = new Map(data.inventory.stock.map((item) => [inventoryKey(item.name), item]));
    for (const { name, bottles } of stock) {
      const key = inventoryKey(name);
      const existing = current.get(key);
      if (existing && bottles === 0) continue;
      const total = (existing?.bottles ?? 0) + bottles;
      requireInput(Number.isSafeInteger(total), "Der Flaschenbestand ist zu groß.");
      current.set(key, { name: existing?.name ?? name, bottles: total });
    }
    data.inventory.stock = [...current.values()];
    deliveries.push({ id: input.id, date, recordedAt: now.toISOString(), items: stock });
    return {};
  }

  requireInput(data.inventory.stock.every(({ name }) => names.has(inventoryKey(name))),
    "Die Getränkeliste wurde geändert. Bitte die Inventur erneut öffnen.");
  data.inventory.stock = stock;
  data.inventory.counts.push({ date, recordedAt: now.toISOString(), items: stock });
  return {};
}

const breakageProducts = [
  { id: "wappenglas", name: "Wappenglas", price: 500 },
  { id: "flaschenpfand", name: "Flaschenpfand", price: 100 },
  { id: "glasmuell", name: "Glasmüll", price: 50 },
];

function bookBreakage(data, input, person, month, createdAt) {
  requireInput(typeof input.id === "string" && /^[0-9a-f-]{36}$/i.test(input.id) &&
    Array.isArray(input.quantities) && input.quantities.length === breakageProducts.length &&
    input.quantities.every((quantity) => Number.isInteger(quantity) && quantity >= 0 && quantity <= 99) &&
    input.quantities.some((quantity) => quantity > 0), "Ungültige Trümmern-Buchung.");
  const prior = data.transactions.filter((entry) => entry.breakageId === input.id);
  if (prior.length) {
    requireInput(prior[0].personId === person.id && breakageProducts.every(({ id }, i) =>
      (prior.find((entry) => entry.productId === id)?.quantity ?? 0) === input.quantities[i]),
      "Buchungskennung bereits vergeben.");
    return { duplicate: true };
  }
  requireInput(month === input.month, "Der Monat hat gewechselt. Bitte die Beträge erneut prüfen.");
  let balance = balanceAt(data, person.id, month);
  for (const [index, product] of breakageProducts.entries()) {
    const quantity = input.quantities[index];
    if (!quantity) continue;
    const totalCents = quantity * product.price;
    balance -= totalCents;
    requireInput(Number.isSafeInteger(balance), "Ungültiger Kontostand.");
    data.transactions.push({
      id: randomUUID(), breakageId: input.id, personId: person.id,
      personName: person.name, beerName: person.beerName, productId: product.id,
      productName: product.name, quantity, unitPriceCents: product.price,
      totalCents, balanceAfterCents: balance, month, createdAt,
    });
  }
  return {};
}

function applyChange(data, input) {
  requireInput(input && typeof input === "object", "Ungültige Anfrage.");
  if (input.action === "record-inventory" || input.action === "record-delivery") {
    return recordStockChange(ensureInventory(data), input, new Date());
  }
  if (input.action === "create-person") {
    createPerson(data, input);
    return {};
  }

  const person = data.people.find(({ id }) => id === input.personId);
  requireInput(person, "Person nicht gefunden.");
  const now = new Date();
  const month = monthFormat.format(now);
  const createdAt = now.toISOString();
  if (input.action === "book-breakage") return bookBreakage(data, input, person, month, createdAt);
  if (input.action === "topup") {
    const approver = data.people.find(({ nfcId }) => nfcId === input.chip);
    requireInput(approver && approver.id !== person.id, "Bitte den Chip einer anderen Person verwenden.");
    verifyPerson(approver, input.password);
    requireInput(typeof input.id === "string" && /^[0-9a-f-]{36}$/i.test(input.id) &&
      Number.isSafeInteger(input.amountCents) && input.amountCents > 0, "Ungültiger Aufladebetrag.");
    const previous = data.adjustments.find(({ id }) => id === input.id);
    if (previous) {
      requireInput(previous.kind === "topup" && previous.personId === person.id &&
        previous.amountCents === input.amountCents && previous.approvedBy === approver.id,
        "Aufladung konnte nicht zugeordnet werden.");
      return { duplicate: true };
    }
    const balanceAfterCents = balanceAt(data, person.id, month) + input.amountCents;
    requireInput(Number.isSafeInteger(balanceAfterCents), "Ungültiger Kontostand.");
    data.adjustments.push({
      id: input.id, kind: "topup", personId: person.id, amountCents: input.amountCents,
      approvedBy: approver.id, balanceAfterCents, month, createdAt,
    });
    return {};
  }

  if (input.action === "set-balance") {
    setBalance(data, person, input, month, createdAt);
    return {};
  }

  if (input.action === "edit-person") {
    requireInput(input.beerName !== undefined || input.targetCents !== undefined || input.nfcId !== undefined || input.status !== undefined,
      "Keine Änderungen angegeben.");
    if (input.status !== undefined) {
      requireInput(personStatuses.includes(input.status), "Bitte einen gültigen Status auswählen.");
      person.status = input.status;
    }
    if (input.beerName !== undefined) {
      const beerName = typeof input.beerName === "string" ? input.beerName.trim() : "";
      requireInput(beerName && beerName.length <= 80, "Bitte einen gültigen Biernamen eingeben.");
      requireUniqueBeerName(data, beerName, person.id);
      person.beerName = beerName;
    }
    if (input.nfcId !== undefined) {
      const nfcId = typeof input.nfcId === "string" ? input.nfcId.trim() : "";
      requireInput(nfcId && nfcId.length <= 120, "Bitte eine gültige NFC-Kennung eingeben.");
      requireInput(!data.people.some((other) => other.id !== person.id && other.nfcId === nfcId),
        "Diese NFC-Kennung ist bereits vergeben.");
      person.nfcId = nfcId;
    }
    if (input.targetCents !== undefined) setBalance(data, person, input, month, createdAt);
    return {};
  }

  requireInput(input.action === "book", "Unbekannte Aktion.");
  const { id, productId, quantity } = input;
  requireInput(typeof id === "string" && /^[0-9a-f-]{36}$/i.test(id),
    "Ungültige Buchungskennung.");
  const previous = data.transactions.find((entry) => entry.id === id);
  if (previous) {
    requireInput(previous.personId === person.id && previous.productId === productId &&
      previous.quantity === quantity, "Buchungskennung bereits vergeben.");
    return { transaction: previous, duplicate: true };
  }
  requireInput(month === input.month, "Der Monat hat gewechselt. Bitte die Beträge erneut prüfen.");
  const drink = drinks.find(({ id }) => id === productId);
  requireInput(drink, "Getränk nicht gefunden.");
  requireInput(Number.isInteger(quantity) && quantity >= 1 && quantity <= 99,
    "Die Anzahl muss zwischen 1 und 99 liegen.");

  const unitPriceCents = drink.priceCents;
  const transaction = {
    id, personId: person.id, personName: person.name, beerName: person.beerName, nfcId: person.nfcId,
    productId, productName: drink.name, quantity,
    unitPriceCents, totalCents: quantity * unitPriceCents, createdAt, month,
  };
  data.transactions.push(transaction);
  transaction.balanceAfterCents = balanceAt(data, person.id, month);
  return { transaction };
}

async function write(input) {
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    // Änderungen lesen und schreiben denselben Journalstand unter einer Zeilensperre.
    const { rows: [{ data }] } = await client.query(journal + " FOR UPDATE");
    const { transaction, duplicate } = applyChange(data, input);
    if (!duplicate) {
      data.revision += 1;
      await client.query("UPDATE tresen_test_journal SET data = $1 WHERE id = 1", [data]);
    }
    await client.query("COMMIT");
    return json({ state: publicState(data), transaction });
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export default async function handler(request) {
  try {
    if (request.method === "GET") {
      const { rows: [{ data }] } = await getPool().query(journal);
      return json({ state: publicState(data) });
    }
    if (request.method !== "POST") return json({ error: "Methode nicht erlaubt." }, 405);
    const input = await request.json().catch(() => null);
    if (input?.action === "verify-person" || input?.action === "identify-chip") {
      const { rows: [{ data }] } = await getPool().query(journal);
      if (input.action === "verify-person") {
        verifyPerson(data.people.find(({ id }) => id === input.personId), input.password);
        return json({ state: publicState(data) });
      }
      const person = data.people.find(({ nfcId }) => nfcId === input.chip);
      requireInput(person && person.id !== input.personId, "Bitte den Chip einer anderen Person verwenden.");
      return json({ state: publicState(data), personId: person.id });
    }
    return await write(input);
  } catch (error) {
    if (error instanceof RequestError) return json({ error: error.message }, 400);
    console.error("Tresen database request failed", error.code || error.name);
    return json({ error: "Die Datenbank ist gerade nicht erreichbar." }, 503);
  }
}

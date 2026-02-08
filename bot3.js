/**
 * DAFTAR BOT (MVP) — Node.js + Telegraf + JSON files
 * Single-file, Uzbek UI
 *
 * FIXED:
 * 1) Mijoz topilmasa — avtomatik yaratiladi (so‘ramaydi).
 * 2) 📒 Mijozlar ro‘yxati — har bir mijoz uchun inline tugmalar:
 *    - 💳 Qarz qo‘shish
 *    - 💰 Qarz so‘ndirish
 * 3) 📊 Umumiy — faqat outstanding (to‘lanmagan) bo‘yicha:
 *    - Jami qoldiq
 *    - TOP qarzdorlar (balance > 0)
 *
 * Ishlash:
 * 1) npm i telegraf dotenv
 * 2) .env -> BOT_TOKEN=xxxx
 * 3) node bot.js
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

require("dotenv").config();

const { Telegraf, Markup } = require("telegraf");

// -------------------- CONFIG --------------------
const BOT_TOKEN = process.env.BOT_TOKEN;
if (!BOT_TOKEN) {
    console.error("❌ BOT_TOKEN topilmadi. Avval .env ga qo‘ying: BOT_TOKEN=...");
    process.exit(1);
}

const DATA_DIR = path.join(__dirname, "data");
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

// -------------------- HELPERS: JSON STORAGE --------------------
function filePathForUser(userId) {
    return path.join(DATA_DIR, `${userId}.json`);
}

function safeReadJson(filePath, fallback) {
    try {
        if (!fs.existsSync(filePath)) return fallback;
        const raw = fs.readFileSync(filePath, "utf8");
        return raw ? JSON.parse(raw) : fallback;
    } catch {
        return fallback;
    }
}

function safeWriteJson(filePath, data) {
    const tmp = `${filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
    fs.renameSync(tmp, filePath);
}

function loadStore(userId) {
    const fp = filePathForUser(userId);
    const empty = { customers: [], transactions: [] };
    const store = safeReadJson(fp, empty);
    if (!fs.existsSync(fp)) safeWriteJson(fp, store);
    return store;
}

function saveStore(userId, store) {
    safeWriteJson(filePathForUser(userId), store);
}

function uid() {
    return crypto.randomBytes(8).toString("hex");
}

function nowIso() {
    return new Date().toISOString();
}

function normalizePhone(p) {
    if (!p) return "";
    return String(p).replace(/[^\d+]/g, "");
}

function formatSum(amount) {
    const n = Number(amount) || 0;
    return n.toString().replace(/\B(?=(\d{3})+(?!\d))/g, " ") + " so'm";
}

function isPositiveInt(x) {
    const n = Number(x);
    return Number.isFinite(n) && n > 0 && Number.isInteger(n);
}

function ensureStore(ctx) {
    return loadStore(ctx.from.id);
}

function saveStoreCtx(ctx, store) {
    saveStore(ctx.from.id, store);
}

// -------------------- DOMAIN --------------------
function customerBalance(store, customerId) {
    let debt = 0;
    let paid = 0;
    for (const t of store.transactions) {
        if (t.customerId !== customerId) continue;
        if (t.type === "DEBT") debt += t.amount;
        if (t.type === "PAYMENT") paid += t.amount;
    }
    return { totalDebt: debt, totalPaid: paid, balance: debt - paid };
}

function lastActivityForCustomer(store, customerId) {
    const tx = store.transactions
        .filter((t) => t.customerId === customerId)
        .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))[0];
    return tx ? tx.createdAt : null;
}

/**
 * Outstanding summary: faqat to‘lanmagan (balance>0) bo‘yicha jamlaymiz
 */
function outstandingSummary(store) {
    let totalOutstanding = 0;
    const perCustomer = store.customers.map((c) => {
        const b = customerBalance(store, c.id);
        return { customer: c, balance: b.balance, totalDebt: b.totalDebt, totalPaid: b.totalPaid };
    });

    for (const x of perCustomer) {
        if (x.balance > 0) totalOutstanding += x.balance;
    }

    const topDebtors = perCustomer
        .filter((x) => x.balance > 0)
        .sort((a, b) => b.balance - a.balance)
        .slice(0, 5);

    return { totalOutstanding, topDebtors };
}

// -------------------- SEARCH / UPSERT CUSTOMER --------------------
function findCustomersByQuery(store, query) {
    const q = (query || "").toLowerCase().trim();
    if (!q) return [];
    return store.customers.filter((c) => {
        const name = (c.name || "").toLowerCase();
        const phone = (c.phone || "").toLowerCase();
        return name.includes(q) || phone.includes(q);
    });
}

function upsertCustomer(store, nameOrPhone) {
    // Siz “name or phone” kiritasiz. Bot qidiradi:
    // - agar raqam bo‘lsa: telefon bo‘yicha
    // - bo‘lmasa: ism bo‘yicha (exact match, keyin contains)
    const raw = (nameOrPhone || "").trim();
    const phone = normalizePhone(raw);

    // 1) telefon bo‘yicha
    if (phone && phone.length >= 7) {
        const found = store.customers.find((c) => normalizePhone(c.phone) === phone);
        if (found) return { customer: found, created: false };
        // topilmasa — avtomatik yangi
        const newCust = { id: uid(), name: raw, phone: phone, note: "", createdAt: nowIso() };
        store.customers.push(newCust);
        return { customer: newCust, created: true };
    }

    // 2) ism bo‘yicha exact
    const exact = store.customers.find((c) => (c.name || "").trim().toLowerCase() === raw.toLowerCase());
    if (exact) return { customer: exact, created: false };

    // 3) ism bo‘yicha contains (agar bor bo‘lsa eng birinchi)
    const contains = store.customers.find((c) => (c.name || "").toLowerCase().includes(raw.toLowerCase()));
    if (contains) return { customer: contains, created: false };

    // 4) topilmasa — avtomatik yangi
    const newCust = { id: uid(), name: raw || "Noma'lum", phone: "", note: "", createdAt: nowIso() };
    store.customers.push(newCust);
    return { customer: newCust, created: true };
}

// -------------------- BOT UI --------------------
const bot = new Telegraf(BOT_TOKEN);

const MAIN_MENU = Markup.keyboard(
    [
        ["💳 Qarz yozish", "💰 To‘lov yozish"],
        ["📒 Mijozlar ro‘yxati", "🔎 Qidirish"],
        ["📊 Umumiy", "ℹ️ Yordam"],
    ],
    { columns: 2 }
).resize();

function backMenuKeyboard() {
    return Markup.keyboard([["⬅️ Menyu"]], { columns: 1 }).resize();
}

function inlineCustomerActions(customerId) {
    return Markup.inlineKeyboard([
        [Markup.button.callback("💳 Qarz qo‘shish", `act_debt:${customerId}`)],
        [Markup.button.callback("💰 Qarz so‘ndirish", `act_pay:${customerId}`)],
    ]);
}

function inlineCustomerPick(customers, actionPrefix) {
    const rows = [];
    const slice = customers.slice(0, 10);
    for (const c of slice) {
        const title = `${c.name}${c.phone ? " — " + c.phone : ""}`;
        rows.push([Markup.button.callback(title, `${actionPrefix}:${c.id}`)]);
    }
    rows.push([Markup.button.callback("⬅️ Bekor qilish", "cancel")]);
    return Markup.inlineKeyboard(rows);
}

// -------------------- SIMPLE STATE --------------------
const state = new Map();
function getKey(ctx) {
    return `${ctx.chat?.id}:${ctx.from?.id}`;
}
function setState(ctx, s) {
    state.set(getKey(ctx), s);
}
function getState(ctx) {
    return state.get(getKey(ctx));
}
function clearState(ctx) {
    state.delete(getKey(ctx));
}

// -------------------- START & HELP --------------------
bot.start(async (ctx) => {
    ensureStore(ctx);
    clearState(ctx);
    await ctx.reply(
        "Assalomu alaykum! 👋\n\nBu bot “Daftar” — mijozlar qarzi va to‘lovlarini tez yozib borish uchun.\n\nMenyudan boshlang:",
        MAIN_MENU
    );
});

bot.hears("⬅️ Menyu", async (ctx) => {
    clearState(ctx);
    await ctx.reply("Menyu 👇", MAIN_MENU);
});

bot.hears("ℹ️ Yordam", async (ctx) => {
    await ctx.reply(
        "📌 Qisqa qo‘llanma:\n\n" +
        "💳 Qarz yozish — ism/telefon kiriting (topilmasa avtomatik yaratiladi) va qarz yozasiz.\n" +
        "💰 To‘lov yozish — mijoz tanlab, to‘lov summasini yozasiz.\n" +
        "📒 Mijozlar ro‘yxati — har bir mijoz ostida tugmalar bor.\n" +
        "🔎 Qidirish — ism/telefon bilan profil/history ko‘rasiz.\n" +
        "📊 Umumiy — faqat to‘lanmagan (outstanding) jami qoldiq.\n\n" +
        "💡 Summa faqat raqam (masalan: 120000).",
        MAIN_MENU
    );
});

// -------------------- 1) ADD DEBT FLOW (AUTO UPSERT CUSTOMER) --------------------
bot.hears("💳 Qarz yozish", async (ctx) => {
    clearState(ctx);
    setState(ctx, { step: "DEBT_CUSTOMER_INPUT", data: {} });
    await ctx.reply("Mijoz ismi yoki telefonini kiriting (masalan: Ali yoki 99890...):", backMenuKeyboard());
});

bot.on("text", async (ctx, next) => {
    const s = getState(ctx);
    if (!s) return next();

    const text = (ctx.message.text || "").trim();
    if (text === "⬅️ Menyu") return next();

    // --- DEBT: customer input -> upsert automatically ---
    if (s.step === "DEBT_CUSTOMER_INPUT") {
        const store = ensureStore(ctx);
        const { customer, created } = upsertCustomer(store, text);
        saveStoreCtx(ctx, store);

        const b = customerBalance(store, customer.id);

        s.step = "DEBT_AMOUNT";
        s.data.customerId = customer.id;
        setState(ctx, s);

        await ctx.reply(
            `${created ? "✅ Yangi mijoz avtomatik qo‘shildi." : "✅ Mijoz topildi."}\n\n` +
            `👤 ${customer.name}\n` +
            `📞 ${customer.phone || "telefon yo‘q"}\n` +
            `📌 Hozirgi qoldiq: ${formatSum(b.balance)}\n\n` +
            `Qarz summasini kiriting (masalan: 120000):`,
            backMenuKeyboard()
        );
        return;
    }

    if (s.step === "DEBT_AMOUNT") {
        if (!isPositiveInt(text)) {
            await ctx.reply("Summani faqat butun raqamda kiriting (masalan: 120000):");
            return;
        }
        s.data.amount = Number(text);
        s.step = "DEBT_NOTE";
        setState(ctx, s);
        await ctx.reply("Qarz izohi (ixtiyoriy). Masalan: 'non + sut'\nIzoh yo‘q bo‘lsa: - deb yuboring", backMenuKeyboard());
        return;
    }

    if (s.step === "DEBT_NOTE") {
        const note = text === "-" ? "" : text;

        const store = ensureStore(ctx);
        const cust = store.customers.find((c) => c.id === s.data.customerId);
        if (!cust) {
            clearState(ctx);
            await ctx.reply("Mijoz topilmadi. Qaytadan urinib ko‘ring.", MAIN_MENU);
            return;
        }

        store.transactions.push({
            id: uid(),
            customerId: cust.id,
            type: "DEBT",
            amount: s.data.amount,
            note,
            createdAt: nowIso(),
        });
        saveStoreCtx(ctx, store);

        const { balance } = customerBalance(store, cust.id);
        clearState(ctx);

        await ctx.reply(
            `✅ Qarz saqlandi!\n\n👤 ${cust.name}\n➕ ${formatSum(s.data.amount)}\n📌 Yangi qoldiq: ${formatSum(balance)}`,
            MAIN_MENU
        );
        return;
    }

    // -------------------- PAYMENT FLOW (by choosing customer) --------------------
    if (s.step === "PAY_AMOUNT") {
        if (!isPositiveInt(text)) {
            await ctx.reply("To‘lov summasini faqat butun raqamda kiriting (masalan: 100000):");
            return;
        }
        s.data.amount = Number(text);
        s.step = "PAY_NOTE";
        setState(ctx, s);
        await ctx.reply("To‘lov izohi (ixtiyoriy). Masalan: 'naqd'\nIzoh yo‘q bo‘lsa: - deb yuboring", backMenuKeyboard());
        return;
    }

    if (s.step === "PAY_NOTE") {
        const note = text === "-" ? "" : text;

        const store = ensureStore(ctx);
        const cust = store.customers.find((c) => c.id === s.data.customerId);
        if (!cust) {
            clearState(ctx);
            await ctx.reply("Mijoz topilmadi. Qaytadan urinib ko‘ring.", MAIN_MENU);
            return;
        }

        store.transactions.push({
            id: uid(),
            customerId: cust.id,
            type: "PAYMENT",
            amount: s.data.amount,
            note,
            createdAt: nowIso(),
        });

        saveStoreCtx(ctx, store);
        const { balance } = customerBalance(store, cust.id);

        clearState(ctx);
        await ctx.reply(
            `✅ To‘lov saqlandi!\n\n👤 ${cust.name}\n➖ ${formatSum(s.data.amount)}\n📌 Yangi qoldiq: ${formatSum(balance)}`,
            MAIN_MENU
        );
        return;
    }

    // -------------------- SEARCH FLOW --------------------
    if (s.step === "SEARCH_QUERY") {
        const store = ensureStore(ctx);
        const results = findCustomersByQuery(store, text).slice(0, 10);
        if (results.length === 0) {
            await ctx.reply("Hech narsa topilmadi. Boshqa ism/telefon kiriting:", backMenuKeyboard());
            return;
        }
        await ctx.reply("Topilgan mijozlar (tanlang):", inlineCustomerPick(results, "view_cust"));
        return;
    }

    return next();
});

// -------------------- 2) PAYMENTS: choose customer --------------------
bot.hears("💰 To‘lov yozish", async (ctx) => {
    clearState(ctx);
    const store = ensureStore(ctx);
    if (store.customers.length === 0) {
        await ctx.reply("Hali mijoz yo‘q. Avval 💳 Qarz yozish orqali mijoz yarating.", MAIN_MENU);
        return;
    }

    // recent activity first
    const sorted = [...store.customers].sort((a, b) => {
        const la = lastActivityForCustomer(store, a.id) || a.createdAt;
        const lb = lastActivityForCustomer(store, b.id) || b.createdAt;
        return new Date(lb) - new Date(la);
    });

    await ctx.reply("Qaysi mijozdan to‘lov oldik? (tanlang):", inlineCustomerPick(sorted, "pick_pay"));
});

bot.action("cancel", async (ctx) => {
    await ctx.answerCbQuery();
    clearState(ctx);
    try {
        await ctx.editMessageText("Bekor qilindi ✅");
    } catch { }
    await ctx.reply("Menyu 👇", MAIN_MENU);
});

bot.action(/^pick_pay:(.+)$/, async (ctx) => {
    await ctx.answerCbQuery();
    const customerId = ctx.match[1];

    const store = ensureStore(ctx);
    const cust = store.customers.find((c) => c.id === customerId);
    if (!cust) {
        await ctx.editMessageText("Mijoz topilmadi.");
        await ctx.reply("Menyu 👇", MAIN_MENU);
        return;
    }

    const { balance } = customerBalance(store, cust.id);

    clearState(ctx);
    setState(ctx, { step: "PAY_AMOUNT", data: { customerId } });

    await ctx.editMessageText(`✅ Tanlandi: ${cust.name}\n📌 Hozirgi qoldiq: ${formatSum(balance)}`);
    await ctx.reply("To‘lov summasini kiriting (masalan: 100000):", backMenuKeyboard());
});

// -------------------- 3) CUSTOMER LIST: each customer + inline actions --------------------
bot.hears("📒 Mijozlar ro‘yxati", async (ctx) => {
    clearState(ctx);
    const store = ensureStore(ctx);
    if (store.customers.length === 0) {
        await ctx.reply("Hali mijoz yo‘q. 💳 Qarz yozishdan boshlang.", MAIN_MENU);
        return;
    }

    // balans bo‘yicha sort (katta qarzdor tepada)
    const list = store.customers
        .map((c) => ({ c, b: customerBalance(store, c.id) }))
        .sort((x, y) => y.b.balance - x.b.balance)
        .slice(0, 30);

    await ctx.reply("📒 Mijozlar (TOP 30): Har bir mijoz ostida tugmalar bor 👇", MAIN_MENU);

    for (const { c, b } of list) {
        const last = lastActivityForCustomer(store, c.id);
        const msg =
            `👤 ${c.name}\n` +
            `📞 ${c.phone || "telefon yo‘q"}\n` +
            `📌 Qoldiq: ${formatSum(b.balance)}\n` +
            `🕒 Oxirgi aktiv: ${last || "yo‘q"}`;

        await ctx.reply(msg, inlineCustomerActions(c.id));
    }
});

// Inline actions from customer list
bot.action(/^act_debt:(.+)$/, async (ctx) => {
    await ctx.answerCbQuery();
    const customerId = ctx.match[1];

    const store = ensureStore(ctx);
    const cust = store.customers.find((c) => c.id === customerId);
    if (!cust) {
        await ctx.reply("Mijoz topilmadi.", MAIN_MENU);
        return;
    }

    const b = customerBalance(store, cust.id);

    clearState(ctx);
    setState(ctx, { step: "DEBT_AMOUNT", data: { customerId } });

    await ctx.reply(
        `💳 Qarz qo‘shish\n\n👤 ${cust.name}\n📌 Hozirgi qoldiq: ${formatSum(b.balance)}\n\nSummani kiriting:`,
        backMenuKeyboard()
    );
});

bot.action(/^act_pay:(.+)$/, async (ctx) => {
    await ctx.answerCbQuery();
    const customerId = ctx.match[1];

    const store = ensureStore(ctx);
    const cust = store.customers.find((c) => c.id === customerId);
    if (!cust) {
        await ctx.reply("Mijoz topilmadi.", MAIN_MENU);
        return;
    }

    const b = customerBalance(store, cust.id);

    clearState(ctx);
    setState(ctx, { step: "PAY_AMOUNT", data: { customerId } });

    await ctx.reply(
        `💰 Qarz so‘ndirish (to‘lov)\n\n👤 ${cust.name}\n📌 Hozirgi qoldiq: ${formatSum(b.balance)}\n\nTo‘lov summasini kiriting:`,
        backMenuKeyboard()
    );
});

// -------------------- 4) SEARCH --------------------
bot.hears("🔎 Qidirish", async (ctx) => {
    clearState(ctx);
    setState(ctx, { step: "SEARCH_QUERY", data: {} });
    await ctx.reply("Qidirish uchun ism yoki telefon kiriting:", backMenuKeyboard());
});

bot.action(/^view_cust:(.+)$/, async (ctx) => {
    await ctx.answerCbQuery();
    const customerId = ctx.match[1];

    const store = ensureStore(ctx);
    const cust = store.customers.find((c) => c.id === customerId);
    if (!cust) {
        await ctx.editMessageText("Mijoz topilmadi.");
        await ctx.reply("Menyu 👇", MAIN_MENU);
        return;
    }

    const b = customerBalance(store, cust.id);
    const last = lastActivityForCustomer(store, cust.id);

    const history = store.transactions
        .filter((t) => t.customerId === cust.id)
        .sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt))
        .slice(-15);

    let msg =
        `👤 Mijoz profili\n\n` +
        `Ism: ${cust.name}\n` +
        `Telefon: ${cust.phone || "yo‘q"}\n\n` +
        `📌 Qoldiq: ${formatSum(b.balance)}\n` +
        `🕒 Oxirgi aktiv: ${last || "yo‘q"}\n\n`;

    if (history.length) {
        msg += "📜 Oxirgi tranzaksiyalar:\n";
        for (const t of history) {
            const sign = t.type === "DEBT" ? "➕" : "➖";
            msg += `${sign} ${formatSum(t.amount)} — ${t.note || "izoh yo‘q"} (${t.createdAt})\n`;
        }
    } else {
        msg += "📜 Tranzaksiya yo‘q.";
    }

    await ctx.editMessageText(msg);
    await ctx.reply("Menyu 👇", MAIN_MENU);
});

// -------------------- 5) SUMMARY (OUTSTANDING ONLY) --------------------
bot.hears("📊 Umumiy", async (ctx) => {
    clearState(ctx);
    const store = ensureStore(ctx);
    const s = outstandingSummary(store);

    let msg = "📊 Umumiy (faqat to‘lanmagan qoldiq):\n\n";
    msg += `📌 Jami qoldiq: ${formatSum(s.totalOutstanding)}\n`;

    if (s.topDebtors.length) {
        msg += "\n🏆 TOP qarzdorlar:\n";
        for (const x of s.topDebtors) {
            msg += `• ${x.customer.name}: ${formatSum(x.balance)}\n`;
        }
    } else {
        msg += "\n✅ Hozircha qarzdor yo‘q.";
    }

    await ctx.reply(msg, MAIN_MENU);
});

// -------------------- ERROR HANDLING --------------------
bot.catch((err) => {
    console.error("BOT ERROR:", err);
});

// -------------------- LAUNCH --------------------
bot.launch().then(() => console.log("✅ Daftar bot ishga tushdi"));
process.once("SIGINT", () => bot.stop("SIGINT"));
process.once("SIGTERM", () => bot.stop("SIGTERM"));
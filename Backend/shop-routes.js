// Y2Z Editing Shop — MongoDB Express Routes
// Collections: shop_sellers, shop_products, shop_wallets, shop_purchases, shop_transactions

const crypto = require("crypto");

function safeStr(v, max = 300) {
  return String(v ?? "").trim().slice(0, max);
}

function safeUrl(v) {
  const s = safeStr(v, 1000);
  if (!s) return "";
  return /^https?:\/\//i.test(s) ? s : "";
}

function registerShopRoutes(app, deps) {
  const { getMongoDatabase, OWNER_ID, resolveUserRecord } = deps;

  const isOwnerReq = (req) => Boolean(req.userId && String(req.userId) === String(OWNER_ID));

  async function cols() {
    const db = await getMongoDatabase();
    return {
      sellers: db.collection("shop_sellers"),
      products: db.collection("shop_products"),
      wallets: db.collection("shop_wallets"),
      purchases: db.collection("shop_purchases"),
      transactions: db.collection("shop_transactions")
    };
  }

  async function ensureOwnerSeed(c) {
    const existing = await c.sellers.findOne({ _id: String(OWNER_ID) });
    if (!existing) {
      await c.sellers.updateOne(
        { _id: String(OWNER_ID) },
        {
          $setOnInsert: {
            _id: String(OWNER_ID),
            id: String(OWNER_ID),
            shopName: "YeYintZ AEP",
            handle: "@yeyintz.aep",
            avatar: "./assets/yeyintz-icon.png",
            software: "After Effects",
            sampleUrl: "https://www.tiktok.com/@yeyintz.aep",
            bio: "Official Y2Z Creator Shop.",
            status: "approved",
            sales: 0,
            rating: 5.0,
            revenue: 0,
            createdAt: Date.now()
          }
        },
        { upsert: true }
      );
    }
  }

  async function getBalance(c, userId) {
    const doc = await c.wallets.findOne({ _id: String(userId) });
    return Number(doc?.balance || 0);
  }

  // Strip protected downloadUrl for public catalog responses
  function toPublicProduct(doc) {
    if (!doc) return null;
    const { _id, downloadUrl, ...rest } = doc;
    return { ...rest, id: String(rest.id || _id) };
  }

  function toSellerPublic(doc) {
    if (!doc) return null;
    const { _id, ...rest } = doc;
    return { ...rest, id: String(rest.id || _id) };
  }

  // ── PUBLIC: Resolve short TikTok links (vt.tiktok.com / vm.tiktok.com) to numeric videoId ──
  app.get("/api/shop/resolve-video", async (req, res) => {
    const raw = safeStr(req.query.url, 500);
    if (!raw || !/^https?:\/\//i.test(raw)) {
      return res.status(400).json({ ok: false, error: "Invalid video URL." });
    }
    try {
      const parsed = new URL(raw);
      const allowedHosts = new Set(["vt.tiktok.com", "vm.tiktok.com", "www.tiktok.com", "tiktok.com", "m.tiktok.com"]);
      if (!allowedHosts.has(parsed.hostname.toLowerCase())) {
        return res.status(400).json({ ok: false, error: "Only TikTok URLs can be resolved here." });
      }
      // Fast path: already contains ID
      const direct = raw.match(/\/(?:video|player\/v1)\/(\d{10,25})/);
      if (direct) {
        return res.json({ ok: true, platform: "tiktok", videoId: direct[1], finalUrl: raw });
      }
      const upstream = await fetch(raw, {
        method: "GET",
        redirect: "follow",
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
        },
        signal: AbortSignal.timeout(7000)
      });
      const finalUrl = String(upstream.url || raw);
      let m = finalUrl.match(/\/(?:video|player\/v1)\/(\d{10,25})/);
      if (!m) {
        const html = await upstream.text().catch(() => "");
        m = html.match(/\/(?:video|player\/v1)\/(\d{10,25})/) || html.match(/"itemId"\s*:\s*"(\d{10,25})"/);
      }
      if (!m) {
        return res.status(404).json({ ok: false, error: "Could not extract TikTok video ID from this link." });
      }
      return res.json({ ok: true, platform: "tiktok", videoId: m[1], finalUrl });
    } catch (err) {
      console.warn("Resolve video error:", err.message);
      return res.status(502).json({ ok: false, error: "Could not resolve short TikTok link." });
    }
  });

  // ── PUBLIC: Catalog + Leaderboard ──
  app.get("/api/shop/catalog", async (_req, res) => {
    try {
      const c = await cols();
      await ensureOwnerSeed(c);
      const [productsRaw, sellersRaw] = await Promise.all([
        c.products.find({}).sort({ createdAt: -1 }).toArray(),
        c.sellers.find({ status: "approved" }).sort({ sales: -1 }).toArray()
      ]);
      const products = productsRaw.map(toPublicProduct);
      const sellers = sellersRaw.map(toSellerPublic);
      const totalSales = products.reduce((sum, p) => sum + Number(p.sales || 0), 0);
      return res.json({
        ok: true,
        stats: {
          products: products.length,
          sellers: sellers.length,
          sales: totalSales
        },
        products,
        sellers
      });
    } catch (err) {
      console.error("Shop catalog error:", err.message);
      return res.status(500).json({ ok: false, error: "Could not load shop catalog." });
    }
  });

  // ── AUTH: User Shop State (Wallet, Seller, Purchases with Download Links, Admin Queue) ──
  app.get("/api/shop/me", async (req, res) => {
    if (!req.userId) return res.status(401).json({ ok: false, error: "Login required." });
    try {
      const c = await cols();
      await ensureOwnerSeed(c);
      const uid = String(req.userId);
      const [balance, sellerDoc, purchases, transactions] = await Promise.all([
        getBalance(c, uid),
        c.sellers.findOne({ _id: uid }),
        c.purchases.find({ userId: uid }).sort({ boughtAt: -1 }).toArray(),
        c.transactions.find({ userId: uid }).sort({ createdAt: -1 }).limit(100).toArray()
      ]);

      let admin = null;
      if (isOwnerReq(req)) {
        const [pendingSellers, pendingTxs] = await Promise.all([
          c.sellers.find({ status: "pending" }).sort({ createdAt: -1 }).toArray(),
          c.transactions.find({ status: "pending" }).sort({ createdAt: -1 }).toArray()
        ]);
        admin = {
          pendingSellers: pendingSellers.map(toSellerPublic),
          pendingTxs: pendingTxs.map(({ _id, ...t }) => ({ ...t, id: String(t.id || _id) }))
        };
      }

      const myListings = sellerDoc?.status === "approved"
        ? (await c.products.find({ sellerId: uid }).sort({ createdAt: -1 }).toArray()).map(({ _id, ...p }) => ({ ...p, id: String(p.id || _id) }))
        : [];

      return res.json({
        ok: true,
        isAdmin: isOwnerReq(req),
        balance,
        seller: sellerDoc ? toSellerPublic(sellerDoc) : null,
        myListings,
        purchases: purchases.map(({ _id, ...p }) => ({ ...p, id: String(p.id || _id) })),
        transactions: transactions.map(({ _id, ...t }) => ({ ...t, id: String(t.id || _id) })),
        admin
      });
    } catch (err) {
      console.error("Shop /me error:", err.message);
      return res.status(500).json({ ok: false, error: "Could not load your shop profile." });
    }
  });

  // ── AUTH: Seller Application (Buyer -> Pending -> Admin Approves) ──
  app.post("/api/shop/seller/apply", async (req, res) => {
    if (!req.userId) return res.status(401).json({ ok: false, error: "Login required." });
    try {
      const c = await cols();
      const uid = String(req.userId);
      const existing = await c.sellers.findOne({ _id: uid });
      if (existing && existing.status === "approved") {
        return res.status(400).json({ ok: false, error: "You are already an approved seller." });
      }
      if (existing && existing.status === "pending") {
        return res.status(400).json({ ok: false, error: "Your seller application is already pending." });
      }
      const shopName = safeStr(req.body?.shopName, 60);
      let handle = safeStr(req.body?.handle, 40);
      const software = safeStr(req.body?.software, 40) || "After Effects";
      const sampleUrl = safeUrl(req.body?.sampleUrl);
      const bio = safeStr(req.body?.bio, 300);

      if (!shopName || !handle || !sampleUrl) {
        return res.status(400).json({ ok: false, error: "Shop name, TikTok handle, and valid sample URL are required." });
      }
      if (!handle.startsWith("@")) handle = `@${handle}`;

      const userRec = typeof resolveUserRecord === "function" ? resolveUserRecord(uid) : null;
      const doc = {
        _id: uid,
        id: uid,
        shopName,
        handle,
        avatar: safeUrl(userRec?.photo_url || req.body?.avatar) || "./assets/user-profile-fallback.jpg",
        software,
        sampleUrl,
        bio,
        status: "pending",
        sales: Number(existing?.sales || 0),
        rating: Number(existing?.rating || 5.0),
        revenue: Number(existing?.revenue || 0),
        createdAt: Date.now()
      };
      await c.sellers.replaceOne({ _id: uid }, doc, { upsert: true });
      return res.json({ ok: true, seller: toSellerPublic(doc) });
    } catch (err) {
      console.error("Seller apply error:", err.message);
      return res.status(500).json({ ok: false, error: "Could not submit seller application." });
    }
  });

  // ── AUTH (Approved Seller Only): Publish Product ──
  app.post("/api/shop/products", async (req, res) => {
    if (!req.userId) return res.status(401).json({ ok: false, error: "Login required." });
    try {
      const c = await cols();
      const uid = String(req.userId);
      const seller = await c.sellers.findOne({ _id: uid });
      if (!seller || seller.status !== "approved") {
        return res.status(403).json({ ok: false, error: "Only Admin-approved sellers can publish products." });
      }
      const title = safeStr(req.body?.title, 90);
      const price = Math.max(0, Math.round(Number(req.body?.price || 0)));
      const software = safeStr(req.body?.software, 40) || "After Effects";
      const type = ["XML", "ZIP", "Preset Link"].includes(req.body?.type) ? req.body.type : "Preset Link";
      const tiktokUrl = safeUrl(req.body?.tiktokUrl);
      const downloadUrl = safeUrl(req.body?.downloadUrl);
      const fileName = safeStr(req.body?.fileName, 120);
      const description = safeStr(req.body?.description, 320);

      if (!title || !tiktokUrl || !downloadUrl) {
        return res.status(400).json({ ok: false, error: "Title, valid TikTok preview URL, and download link are required." });
      }

      const id = `p_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;
      const doc = {
        _id: id,
        id,
        title,
        price,
        software,
        type,
        sellerId: uid,
        sellerHandle: seller.handle,
        tiktokUrl,
        downloadUrl,
        fileName,
        description,
        sales: 0,
        createdAt: Date.now()
      };
      await c.products.insertOne(doc);
      return res.json({ ok: true, product: toPublicProduct(doc) });
    } catch (err) {
      console.error("Add product error:", err.message);
      return res.status(500).json({ ok: false, error: "Could not publish product." });
    }
  });

  // ── AUTH (Seller Own / Admin): Edit Product ──
  app.put("/api/shop/products/:id", async (req, res) => {
    if (!req.userId) return res.status(401).json({ ok: false, error: "Login required." });
    try {
      const c = await cols();
      const pid = safeStr(req.params.id, 80);
      const prod = await c.products.findOne({ _id: pid });
      if (!prod) return res.status(404).json({ ok: false, error: "Product not found." });
      if (String(prod.sellerId) !== String(req.userId) && !isOwnerReq(req)) {
        return res.status(403).json({ ok: false, error: "Not authorized to edit this product." });
      }
      const title = safeStr(req.body?.title, 90);
      const price = Math.max(0, Math.round(Number(req.body?.price ?? prod.price ?? 0)));
      const software = safeStr(req.body?.software, 40) || prod.software || "After Effects";
      const type = ["XML", "ZIP", "Preset Link"].includes(req.body?.type) ? req.body.type : (prod.type || "Preset Link");
      const tiktokUrl = safeUrl(req.body?.tiktokUrl) || prod.tiktokUrl;
      const downloadUrl = safeUrl(req.body?.downloadUrl) || prod.downloadUrl;
      const fileName = req.body?.fileName !== undefined ? safeStr(req.body.fileName, 120) : (prod.fileName || "");
      const description = safeStr(req.body?.description, 320);

      if (!title || !tiktokUrl) {
        return res.status(400).json({ ok: false, error: "Title and valid TikTok/YouTube preview URL are required." });
      }
      const updates = { title, price, software, type, tiktokUrl, downloadUrl, fileName, description, updatedAt: Date.now() };
      await c.products.updateOne({ _id: pid }, { $set: updates });
      const updatedDoc = { ...prod, ...updates };
      return res.json({ ok: true, product: toPublicProduct(updatedDoc) });
    } catch (err) {
      console.error("Edit product error:", err.message);
      return res.status(500).json({ ok: false, error: "Could not update product." });
    }
  });

  // ── AUTH (Seller Own / Admin): Delete Product ──
  app.delete("/api/shop/products/:id", async (req, res) => {
    if (!req.userId) return res.status(401).json({ ok: false, error: "Login required." });
    try {
      const c = await cols();
      const pid = safeStr(req.params.id, 80);
      const prod = await c.products.findOne({ _id: pid });
      if (!prod) return res.status(404).json({ ok: false, error: "Product not found." });
      if (String(prod.sellerId) !== String(req.userId) && !isOwnerReq(req)) {
        return res.status(403).json({ ok: false, error: "Not authorized to delete this product." });
      }
      await c.products.deleteOne({ _id: pid });
      return res.json({ ok: true });
    } catch (err) {
      console.error("Delete product error:", err.message);
      return res.status(500).json({ ok: false, error: "Could not delete product." });
    }
  });

  // ── AUTH: Buy Product (Atomic Wallet Deduct + Seller Credit + Unlock Download) ──
  app.post("/api/shop/buy", async (req, res) => {
    if (!req.userId) return res.status(401).json({ ok: false, error: "Login required." });
    try {
      const c = await cols();
      const uid = String(req.userId);
      const pid = safeStr(req.body?.productId, 80);
      const prod = await c.products.findOne({ _id: pid });
      if (!prod) return res.status(404).json({ ok: false, error: "Product not found." });
      if (String(prod.sellerId) === uid) {
        return res.status(400).json({ ok: false, error: "You cannot buy your own product." });
      }
      const already = await c.purchases.findOne({ userId: uid, productId: pid });
      if (already) return res.json({ ok: true, alreadyOwned: true, purchase: already });

      const price = Math.max(0, Math.round(Number(prod.price || 0)));
      if (price > 0) {
        const debit = await c.wallets.findOneAndUpdate(
          { _id: uid, balance: { $gte: price } },
          { $inc: { balance: -price } },
          { returnDocument: "after" }
        );
        const debitDoc = debit?.value || debit;
        if (!debitDoc || typeof debitDoc.balance !== "number") {
          return res.status(400).json({ ok: false, error: "Insufficient wallet balance. Please deposit MMK first." });
        }
        // Credit seller wallet
        await c.wallets.updateOne(
          { _id: String(prod.sellerId) },
          { $inc: { balance: price } },
          { upsert: true }
        );
      }

      await Promise.all([
        c.products.updateOne({ _id: pid }, { $inc: { sales: 1 } }),
        c.sellers.updateOne({ _id: String(prod.sellerId) }, { $inc: { sales: 1, revenue: price } })
      ]);

      const purchaseDoc = {
        _id: `pur_${uid}_${pid}`,
        userId: uid,
        productId: pid,
        title: prod.title,
        software: prod.software,
        type: prod.type,
        price,
        downloadUrl: prod.downloadUrl,
        fileName: prod.fileName || "",
        boughtAt: Date.now()
      };
      await c.purchases.insertOne(purchaseDoc);

      const userRec = typeof resolveUserRecord === "function" ? resolveUserRecord(uid) : null;
      const buyerHandle = userRec?.username ? `@${String(userRec.username).replace(/^@/, "")}` : uid;
      const txId = `tx_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;
      await c.transactions.insertOne({
        _id: txId,
        id: txId,
        userId: uid,
        userHandle: buyerHandle,
        kind: "purchase",
        method: "Wallet",
        amount: price,
        note: prod.title,
        status: "approved",
        createdAt: Date.now()
      });

      const newBalance = await getBalance(c, uid);
      return res.json({ ok: true, balance: newBalance, purchase: purchaseDoc });
    } catch (err) {
      console.error("Buy product error:", err.message);
      return res.status(500).json({ ok: false, error: "Purchase failed. Please try again." });
    }
  });

  // ── AUTH: Deposit Request (Pending Admin Approval) ──
  app.post("/api/shop/wallet/deposit", async (req, res) => {
    if (!req.userId) return res.status(401).json({ ok: false, error: "Login required." });
    try {
      const c = await cols();
      const uid = String(req.userId);
      const amount = Math.round(Number(req.body?.amount || 0));
      const method = ["KBZPay", "WavePay", "AYAPay"].includes(req.body?.method) ? req.body.method : "KBZPay";
      const txRef = safeStr(req.body?.txId, 80);
      const note = safeStr(req.body?.note, 160);
      if (amount < 1000 || !txRef) {
        return res.status(400).json({ ok: false, error: "Minimum deposit is 1,000 MMK and Transaction ID is required." });
      }
      const userRec = typeof resolveUserRecord === "function" ? resolveUserRecord(uid) : null;
      const id = `tx_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;
      const doc = {
        _id: id,
        id,
        userId: uid,
        userHandle: userRec?.username ? `@${String(userRec.username).replace(/^@/, "")}` : uid,
        kind: "deposit",
        method,
        amount,
        txId: txRef,
        note,
        status: "pending",
        createdAt: Date.now()
      };
      await c.transactions.insertOne(doc);
      return res.json({ ok: true, transaction: doc });
    } catch (err) {
      console.error("Deposit error:", err.message);
      return res.status(500).json({ ok: false, error: "Could not submit deposit request." });
    }
  });

  // ── AUTH: Withdraw Request (Atomically Reserves Balance) ──
  app.post("/api/shop/wallet/withdraw", async (req, res) => {
    if (!req.userId) return res.status(401).json({ ok: false, error: "Login required." });
    try {
      const c = await cols();
      const uid = String(req.userId);
      const amount = Math.round(Number(req.body?.amount || 0));
      const method = ["KBZPay", "WavePay", "AYAPay"].includes(req.body?.method) ? req.body.method : "KBZPay";
      const phone = safeStr(req.body?.phone, 32);
      const accountName = safeStr(req.body?.accountName, 80);
      if (amount < 5000 || !phone || !accountName) {
        return res.status(400).json({ ok: false, error: "Minimum withdrawal is 5,000 MMK with phone & account name." });
      }
      const debit = await c.wallets.findOneAndUpdate(
        { _id: uid, balance: { $gte: amount } },
        { $inc: { balance: -amount } },
        { returnDocument: "after" }
      );
      const debitDoc = debit?.value || debit;
      if (!debitDoc || typeof debitDoc.balance !== "number") {
        return res.status(400).json({ ok: false, error: "Insufficient wallet balance." });
      }
      const userRec = typeof resolveUserRecord === "function" ? resolveUserRecord(uid) : null;
      const id = `tx_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;
      const doc = {
        _id: id,
        id,
        userId: uid,
        userHandle: userRec?.username ? `@${String(userRec.username).replace(/^@/, "")}` : uid,
        kind: "withdraw",
        method,
        amount,
        phone,
        accountName,
        status: "pending",
        createdAt: Date.now()
      };
      await c.transactions.insertOne(doc);
      return res.json({ ok: true, balance: debitDoc.balance, transaction: doc });
    } catch (err) {
      console.error("Withdraw error:", err.message);
      return res.status(500).json({ ok: false, error: "Could not submit withdrawal request." });
    }
  });

  // ── ADMIN ONLY: Approve / Reject Seller Application ──
  app.post("/api/shop/admin/seller/:id", async (req, res) => {
    if (!isOwnerReq(req)) return res.status(403).json({ ok: false, error: "Admin access required." });
    try {
      const c = await cols();
      const targetId = safeStr(req.params.id, 80);
      const action = req.body?.action === "approve" ? "approved" : "rejected";
      const updated = await c.sellers.findOneAndUpdate(
        { _id: targetId },
        { $set: { status: action } },
        { returnDocument: "after" }
      );
      const doc = updated?.value || updated;
      if (!doc || !doc._id) return res.status(404).json({ ok: false, error: "Seller application not found." });
      return res.json({ ok: true, seller: toSellerPublic(doc) });
    } catch (err) {
      console.error("Admin seller error:", err.message);
      return res.status(500).json({ ok: false, error: "Could not update seller status." });
    }
  });

  // ── ADMIN ONLY: Approve / Reject Deposit or Withdraw ──
  app.post("/api/shop/admin/tx/:id", async (req, res) => {
    if (!isOwnerReq(req)) return res.status(403).json({ ok: false, error: "Admin access required." });
    try {
      const c = await cols();
      const txId = safeStr(req.params.id, 80);
      const action = req.body?.action === "approve" ? "approved" : "rejected";
      const updated = await c.transactions.findOneAndUpdate(
        { _id: txId, status: "pending" },
        { $set: { status: action } },
        { returnDocument: "after" }
      );
      const tx = updated?.value || updated;
      if (!tx || !tx._id) return res.status(404).json({ ok: false, error: "Pending transaction not found." });

      if (action === "approved" && tx.kind === "deposit") {
        await c.wallets.updateOne(
          { _id: String(tx.userId) },
          { $inc: { balance: Math.round(Number(tx.amount || 0)) } },
          { upsert: true }
        );
      } else if (action === "rejected" && tx.kind === "withdraw") {
        await c.wallets.updateOne(
          { _id: String(tx.userId) },
          { $inc: { balance: Math.round(Number(tx.amount || 0)) } },
          { upsert: true }
        );
      }
      return res.json({ ok: true, transaction: { ...tx, id: String(tx.id || tx._id) } });
    } catch (err) {
      console.error("Admin tx error:", err.message);
      return res.status(500).json({ ok: false, error: "Could not update transaction." });
    }
  });
}

module.exports = { registerShopRoutes };

(function () {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const cfg = window.APP_CONFIG || {};
  const LOCALE = "fr-FR";

  if (cfg.shopName) document.title = cfg.shopName + " — Commandes";

  if (!cfg.supabaseUrl || !cfg.supabaseAnonKey || !window.supabase) {
    $("setupView").hidden = false;
    return;
  }
  // Accepte une adresse collée avec des parties en trop (ex. ".../rest/v1/") — garde seulement https://xxxx.supabase.co
  let baseUrl = String(cfg.supabaseUrl).trim();
  try { baseUrl = new URL(baseUrl).origin; } catch (e) { /* laisser tel quel */ }
  const sb = window.supabase.createClient(baseUrl, String(cfg.supabaseAnonKey).trim());

  const S = {
    user: null, role: "employee", name: "", staff: {},
    today: todayStr(), day: todayStr(),
    orders: [], menu: [], currency: "",
    cart: [], filter: "all", menuDraft: null, channel: null,
    editing: null   // { id, num, paidCents } while an existing order is being changed
  };
  const isOwner = () => S.role === "owner";
  // Amount already paid on an order (works before and after the paid_cents column exists)
  const paidOf = (o) => (typeof o.paid_cents === "number" ? o.paid_cents : (o.paid ? o.total_cents || 0 : 0));

  /* ---------- outils ---------- */
  function todayStr() {
    const d = new Date();
    return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
  }
  function shiftDay(str, n) {
    const [y, m, d] = str.split("-").map(Number);
    const dt = new Date(y, m - 1, d + n);
    return dt.getFullYear() + "-" + String(dt.getMonth() + 1).padStart(2, "0") + "-" + String(dt.getDate()).padStart(2, "0");
  }
  function niceDay(str) {
    const [y, m, d] = str.split("-").map(Number);
    const s = new Date(y, m - 1, d).toLocaleDateString(LOCALE, { weekday: "long", day: "numeric", month: "long", year: "numeric" });
    return s.charAt(0).toUpperCase() + s.slice(1);
  }
  function toCents(v) {
    const s = String(v).replace(/\s/g, "").replace(",", ".");
    if (!/^\d+(\.\d{0,2})?$/.test(s)) return null;
    return Math.round(parseFloat(s) * 100);
  }
  const numFmt = new Intl.NumberFormat(LOCALE, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  function money(c) {
    const s = numFmt.format((c || 0) / 100);
    return S.currency ? s + " " + S.currency : s;
  }
  function plural(n, one, many) { return n + " " + (n <= 1 ? one : many); }
  function timeOf(ts) { return ts ? new Date(ts).toLocaleTimeString(LOCALE, { hour: "2-digit", minute: "2-digit" }) : ""; }
  function el(tag, attrs, ...kids) {
    const e = document.createElement(tag);
    if (attrs) for (const k in attrs) {
      if (k === "class") e.className = attrs[k];
      else if (k === "text") e.textContent = attrs[k];
      else if (k.startsWith("on")) e.addEventListener(k.slice(2), attrs[k]);
      else e.setAttribute(k, attrs[k]);
    }
    for (const kid of kids) if (kid != null) e.append(kid);
    return e;
  }
  let toastT;
  function toast(msg) {
    const t = $("toast"); t.textContent = msg; t.hidden = false;
    clearTimeout(toastT); toastT = setTimeout(() => { t.hidden = true; }, 2200);
  }
  function setStatus(msg, err) {
    const s = $("status"); s.textContent = msg || ""; s.hidden = !msg; s.classList.toggle("err", !!err);
  }
  function failed(error, what) {
    console.error(error);
    setStatus("Impossible de " + what + ". Vérifiez la connexion internet et réessayez." + (error && error.message ? " (" + error.message + ")" : ""), true);
  }

  /* ---------- connexion / déconnexion ---------- */
  $("loginForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    $("loginBtn").disabled = true; $("loginStatus").textContent = "Connexion…"; $("loginStatus").classList.remove("err");
    const { error } = await sb.auth.signInWithPassword({ email: $("email").value.trim(), password: $("password").value });
    $("loginBtn").disabled = false;
    if (error) {
      const m = (error.message || "").toLowerCase();
      let msg;
      if (m.includes("invalid login")) msg = "E-mail ou mot de passe incorrect.";
      else if (m.includes("not confirmed")) msg = "Ce compte n'est pas encore confirmé. Demandez au responsable de le confirmer dans Supabase.";
      else if (m.includes("fetch") || m.includes("network")) msg = "Impossible de joindre la base de données. Vérifiez la connexion internet.";
      else if (m.includes("api key") || m.includes("apikey")) msg = "La clé dans config.js n'est pas acceptée. Collez à nouveau la clé « anon public ».";
      else msg = "Connexion impossible : " + error.message;
      $("loginStatus").textContent = msg; $("loginStatus").classList.add("err");
    } else { $("loginStatus").textContent = ""; $("password").value = ""; }
  });
  $("signOut").addEventListener("click", () => sb.auth.signOut());

  let started = false;
  sb.auth.onAuthStateChange((_event, session) => {
    const user = session ? session.user : null;
    if (user && (!S.user || S.user.id !== user.id)) { S.user = user; setTimeout(start, 0); }
    else if (!user) stop();
  });

  function stop() {
    S.user = null; started = false;
    if (S.channel) { sb.removeChannel(S.channel); S.channel = null; }
    S.orders = []; S.cart = []; S.staff = {};
    $("appView").hidden = true; $("loginView").hidden = false;
  }

  async function start() {
    if (started) return; started = true;
    $("loginView").hidden = true; $("appView").hidden = false;
    setStatus("Chargement…");
    const { data: prof, error } = await sb.from("profiles").select("name, role").eq("id", S.user.id).maybeSingle();
    if (error) { failed(error, "charger votre profil"); return; }
    S.role = prof ? prof.role : "employee";
    S.name = (prof && prof.name) || S.user.email;
    $("whoName").textContent = S.name;
    $("whoRole").textContent = isOwner() ? "Gérant·e" : "Employé·e";
    $("roleLabel").textContent = isOwner() ? "Espace gérant" : "Comptoir";
    document.querySelectorAll(".owner-only").forEach((n) => { n.hidden = !isOwner(); });
    setView("orders");
    S.today = todayStr(); S.day = S.today; $("dayPick").value = S.day;

    if (isOwner()) {
      const { data: staff } = await sb.from("profiles").select("id, name");
      S.staff = {}; (staff || []).forEach((p) => { S.staff[p.id] = p.name; });
    }
    await Promise.all([loadMenu(), loadOrders()]);
    setStatus("");
    renderAll();
    subscribe();
  }

  /* ---------- données ---------- */
  async function loadMenu() {
    const [m, s] = await Promise.all([
      sb.from("menu_items").select("id, name, price_cents, sort").order("sort").order("name"),
      sb.from("settings").select("currency").eq("id", 1).maybeSingle()
    ]);
    if (m.error) { failed(m.error, "charger le menu"); return; }
    S.menu = m.data || [];
    S.currency = (s.data && s.data.currency) || "";
    if (document.activeElement !== $("currency")) $("currency").value = S.currency;
    if (!$("menuPanel").open) S.menuDraft = null;
  }
  let loadSeq = 0;
  async function loadOrders() {
    const seq = ++loadSeq, day = S.day;
    const { data, error } = await sb.from("orders").select("*").eq("day", day).order("created_at", { ascending: false });
    if (seq !== loadSeq) return;
    if (error) { failed(error, "charger les commandes"); return; }
    S.orders = data || [];
    if (S.editing) {
      const cur = S.orders.find((o) => o.id === S.editing.id);
      if (cur) { S.editing.paidCents = paidOf(cur); renderCart(); }
      else { S.editing = null; S.cart = []; $("orderNote").value = ""; renderCart(); toast("La commande en cours de modification n'est plus affichée"); }
    }
  }
  let reloadT;
  function subscribe() {
    if (S.channel) sb.removeChannel(S.channel);
    S.channel = sb.channel("shop")
      .on("postgres_changes", { event: "*", schema: "public", table: "orders" }, () => {
        clearTimeout(reloadT); reloadT = setTimeout(async () => { await loadOrders(); renderOrders(); renderSummary(); }, 300);
      })
      .on("postgres_changes", { event: "*", schema: "public", table: "menu_items" }, async () => { await loadMenu(); renderAll(); })
      .on("postgres_changes", { event: "*", schema: "public", table: "settings" }, async () => { await loadMenu(); renderAll(); })
      .on("postgres_changes", { event: "*", schema: "public", table: "orders" }, () => { if (S.view === "month") refreshMonthSoon(); })
      .on("postgres_changes", { event: "*", schema: "public", table: "expenses" }, () => { if (S.view === "month") refreshMonthSoon(); })
      .subscribe();
  }
  // Passe au jour suivant à minuit, et se met à jour quand l'onglet revient au premier plan.
  setInterval(() => {
    const t = todayStr();
    if (t !== S.today && S.user) { const wasToday = S.day === S.today; S.today = t; if (wasToday || !isOwner()) goDay(t); }
  }, 60000);
  document.addEventListener("visibilitychange", async () => {
    if (document.visibilityState === "visible" && S.user && started) { await Promise.all([loadMenu(), loadOrders()]); renderAll(); }
  });

  /* ---------- nouvelle commande ---------- */
  function addToCart(name, cents) {
    const line = S.cart.find((l) => l.name === name && l.cents === cents);
    if (line) line.qty++; else S.cart.push({ name, cents, qty: 1 });
    renderCart();
  }
  const cartTotal = () => S.cart.reduce((a, l) => a + l.cents * l.qty, 0);

  function renderMenu() {
    const g = $("menuGrid"); g.replaceChildren();
    if (!S.menu.length) {
      g.append(el("p", { class: "empty", text: isOwner()
        ? "Pas encore de menu. Ajoutez vos boissons et leurs prix dans « Menu & prix » en bas de page, ou saisissez un article ici."
        : "Pas encore de menu. Demandez au gérant de l'ajouter, ou saisissez les articles ici." }));
      return;
    }
    for (const it of S.menu) {
      g.append(el("button", { class: "menu-btn", type: "button", onclick: () => addToCart(it.name, it.price_cents) },
        el("b", { text: it.name }), el("span", { class: "num", text: money(it.price_cents) })));
    }
  }
  function renderCart() {
    const c = $("cart"); c.replaceChildren();
    if (!S.cart.length) c.append(el("p", { class: "empty", text: "Touchez un article du menu pour commencer la commande." }));
    else {
      S.cart.forEach((l, i) => {
        // En modification, le prix unitaire de chaque ligne est modifiable
        let nameCell = el("span", { class: "name", text: l.name });
        if (S.editing) {
          const inp = el("input", { class: "field num price-edit", id: "linePrice-" + i, inputmode: "decimal",
            "aria-label": "Prix unitaire : " + l.name });
          inp.value = numFmt.format(l.cents / 100).replace(/\s/g, "");
          inp.addEventListener("change", () => {
            const v = toCents(inp.value);
            if (v === null) { toast("Prix invalide, par ex. 148,5"); inp.value = numFmt.format(l.cents / 100).replace(/\s/g, ""); return; }
            l.cents = v; renderCart();
            const again = $("linePrice-" + i); if (again) again.blur();
          });
          inp.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); inp.dispatchEvent(new Event("change")); } });
          nameCell = el("span", { class: "name" }, document.createTextNode(l.name),
            el("label", { class: "price-line", for: "linePrice-" + i }, el("small", { text: "Prix unitaire" }), inp));
        }
        c.append(el("div", { class: "cart-line" },
          nameCell,
          el("span", { class: "qty" },
            el("button", { type: "button", "aria-label": "Un de moins : " + l.name, text: "−", onclick: () => { l.qty--; if (l.qty <= 0) S.cart.splice(i, 1); renderCart(); } }),
            el("span", { class: "num", text: String(l.qty) }),
            el("button", { type: "button", "aria-label": "Un de plus : " + l.name, text: "+", onclick: () => { l.qty++; renderCart(); } })),
          el("span", { class: "num", text: money(l.cents * l.qty) })));
      });
      c.append(el("div", { class: "cart-total" }, el("span", { text: "Total" }), el("span", { class: "num", text: money(cartTotal()) })));
    }

    const ed = S.editing;
    $("newOrderH").closest(".panel").classList.toggle("editing", !!ed);
    $("newOrderH").textContent = ed ? "Modifier la commande n°" + ed.num : "Nouvelle commande";
    $("submitOrder").textContent = ed ? "Enregistrer les modifications" : "Enregistrer la commande";
    $("cancelEdit").hidden = !ed;
    $("nextNum").hidden = !!ed;
    $("submitRow").classList.toggle("single", !ed);
    const info = $("editInfo");
    if (ed && ed.paidCents > 0) {
      const diff = cartTotal() - ed.paidCents;
      info.textContent = "Déjà payé : " + money(ed.paidCents) + " · " +
        (diff > 0 ? "Reste à payer : " + money(diff) : diff < 0 ? "À rendre au client : " + money(-diff) : "Rien à payer en plus");
      info.hidden = false;
    } else info.hidden = true;
    const owes = ed ? cartTotal() - ed.paidCents > 0 : true;
    $("paidNowLabel").textContent = ed ? (ed.paidCents > 0 ? "Encaisser le reste maintenant" : "Payé maintenant") : "Payé maintenant";
    $("paidNow").closest(".check").hidden = !owes;
    $("submitOrder").disabled = !S.cart.length || submitting;
  }

  function startEdit(o) {
    S.editing = { id: o.id, num: o.num, paidCents: paidOf(o) };
    S.cart = (o.items || []).map((it) => ({ name: it.name, cents: it.cents, qty: it.qty }));
    $("orderNote").value = o.note || "";
    $("paidNow").checked = false;
    renderCart(); renderOrders();
    $("newOrderH").closest(".panel").scrollIntoView({ behavior: "smooth", block: "start" });
  }
  function cancelEdit() {
    S.editing = null; S.cart = [];
    $("orderNote").value = ""; $("paidNow").checked = false;
    renderCart(); renderOrders();
  }
  $("cancelEdit").addEventListener("click", cancelEdit);
  $("customForm").addEventListener("submit", (e) => {
    e.preventDefault();
    const name = $("customName").value.trim();
    const cents = toCents($("customPrice").value);
    if (!name) { toast("Saisissez le nom de l'article"); return; }
    if (cents === null) { toast("Saisissez un prix, par ex. 3,50"); return; }
    addToCart(name, cents);
    $("customName").value = ""; $("customPrice").value = "";
  });

  let submitting = false;
  $("submitOrder").addEventListener("click", async () => {
    if (!S.cart.length || submitting) return;
    submitting = true; renderCart();
    const paid = $("paidNow").checked && !$("paidNow").closest(".check").hidden;

    if (S.editing) {
      const ed = S.editing;
      const { data: row, error } = await sb.from("orders")
        .update({ items: S.cart.map((l) => ({ name: l.name, qty: l.qty, cents: l.cents })), note: $("orderNote").value.trim().slice(0, 80) })
        .eq("id", ed.id).select("num, paid").maybeSingle();
      let err = error || (!row ? { message: "commande introuvable" } : null);
      if (!err && paid && !row.paid) {
        const r2 = await sb.from("orders").update({ paid: true }).eq("id", ed.id);
        err = r2.error;
      }
      submitting = false;
      if (err) { failed(err, "modifier la commande"); renderCart(); return; }
      S.editing = null; S.cart = []; $("orderNote").value = ""; $("paidNow").checked = false;
      renderCart(); setStatus("");
      toast("Commande n°" + ed.num + " modifiée" + (paid ? " et encaissée" : ""));
      await loadOrders(); renderOrders(); renderSummary();
      return;
    }

    const { data, error } = await sb.from("orders").insert({
      day: todayStr(),
      items: S.cart.map((l) => ({ name: l.name, qty: l.qty, cents: l.cents })),
      note: $("orderNote").value.trim().slice(0, 80),
      paid
    }).select("num").single();
    submitting = false;
    if (error) { failed(error, "enregistrer la commande"); renderCart(); return; }
    S.cart = []; $("orderNote").value = ""; $("paidNow").checked = false;
    renderCart(); setStatus("");
    toast("Commande n°" + data.num + " enregistrée" + (paid ? " (payée)" : ""));
    if (S.day === todayStr()) { await loadOrders(); renderOrders(); renderSummary(); }
  });

  /* ---------- liste des commandes ---------- */
  async function setPaid(o, paid) {
    const { error } = await sb.from("orders").update({ paid }).eq("id", o.id);
    if (error) { failed(error, "modifier la commande"); return; }
    toast("Commande n°" + o.num + (paid ? " marquée payée" : " marquée impayée"));
    await loadOrders(); renderOrders(); renderSummary();
  }
  function deleteButton(o) {
    let armed = false, t;
    const b = el("button", { class: "btn small ghost danger", type: "button", text: "Supprimer" });
    b.addEventListener("click", async () => {
      if (!armed) {
        armed = true; b.textContent = "Confirmer la suppression"; b.classList.add("armed");
        t = setTimeout(() => { armed = false; b.textContent = "Supprimer"; b.classList.remove("armed"); }, 4000);
        return;
      }
      clearTimeout(t);
      const { error } = await sb.from("orders").delete().eq("id", o.id);
      if (error) { failed(error, "supprimer la commande"); return; }
      toast("Commande n°" + o.num + " supprimée");
      await loadOrders(); renderOrders(); renderSummary();
    });
    return b;
  }
  function renderOrders() {
    $("ordersH").textContent = S.day === todayStr() ? "Commandes du jour" : "Commandes du " + niceDay(S.day).toLowerCase();
    const box = $("orders"); box.replaceChildren();
    const list = S.orders.filter((o) => S.filter === "all" || (S.filter === "paid" ? o.paid : !o.paid));
    if (!list.length) {
      const which = S.filter === "paid" ? "payée" : "impayée";
      box.append(el("p", { class: "empty", text: S.orders.length
        ? "Aucune commande " + which + " pour ce jour."
        : "Aucune commande enregistrée pour ce jour. Les commandes apparaissent ici, les plus récentes en premier." }));
      return;
    }
    for (const o of list) {
      const ul = el("ul");
      for (const it of o.items || []) ul.append(el("li", null, el("span", { text: it.qty + " × " + it.name }), el("span", { class: "num", text: money(it.cents * it.qty) })));
      const paidC = paidOf(o), rest = (o.total_cents || 0) - paidC;
      const partial = !o.paid && paidC > 0;
      const editingThis = S.editing && S.editing.id === o.id;
      const editBtn = el("button", { class: "btn small", type: "button", text: editingThis ? "En cours…" : "Modifier", onclick: () => startEdit(o) });
      editBtn.disabled = !!editingThis;
      const actions = el("div", { class: "actions" },
        editBtn,
        o.paid
          ? el("button", { class: "btn small ghost", type: "button", text: "Marquer impayée", onclick: () => setPaid(o, false) })
          : el("button", { class: "btn small terra", type: "button", text: partial ? "Encaisser le reste" : "Marquer payée", onclick: () => setPaid(o, true) }));
      if (isOwner()) actions.append(deleteButton(o));
      const meta = [timeOf(o.created_at), o.note, o.updated_at ? "modifiée " + timeOf(o.updated_at) : "",
        isOwner() && o.created_by ? "par " + (S.staff[o.created_by] || "ancien employé") : ""].filter(Boolean).join(" · ");
      const pillText = o.paid ? "PAYÉE " + timeOf(o.paid_at) : partial ? "RESTE " + money(rest) : "IMPAYÉE";
      box.append(el("article", { class: "ticket " + (o.paid ? "paid" : "unpaid") + (editingThis ? " editing-now" : "") },
        el("div", { class: "ticket-head" },
          el("span", { class: "id", text: "n°" + o.num }),
          el("span", { class: "meta", text: meta }),
          el("span", { class: "pill " + (o.paid ? "paid" : "unpaid"), text: pillText })),
        ul,
        partial ? el("span", { class: "paid-part", text: "Déjà payé : " + money(paidC) + " · reste " + money(rest) }) : null,
        el("div", { class: "ticket-foot" }, el("span", { class: "total-amt num", text: money(o.total_cents) }), actions)));
    }
  }

  /* ---------- gérant : résumé + clôture ---------- */
  function renderSummary() {
    const next = S.orders.reduce((m, o) => Math.max(m, o.num || 0), 0) + 1;
    $("nextNum").textContent = S.day === todayStr() ? "Commande n°" + next : "";
    $("pastDayNote").hidden = S.day === todayStr();
    if (!isOwner()) return;

    let paid = 0, due = 0, nPaid = 0, nDue = 0, items = 0;
    const byItem = new Map(), byStaff = new Map();
    for (const o of S.orders) {
      const t = o.total_cents || 0, pc = Math.min(paidOf(o), t);
      paid += pc; due += t - pc;
      if (o.paid) nPaid++; else nDue++;
      const who = o.created_by ? (S.staff[o.created_by] || "ancien employé") : "inconnu";
      const s = byStaff.get(who) || { n: 0, cents: 0 }; s.n++; s.cents += t; byStaff.set(who, s);
      for (const it of o.items || []) {
        items += it.qty;
        const r = byItem.get(it.name) || { qty: 0, cents: 0 };
        r.qty += it.qty; r.cents += it.qty * it.cents; byItem.set(it.name, r);
      }
    }
    $("sumPaid").textContent = money(paid);
    $("sumDue").textContent = money(due);
    $("sumAll").textContent = money(paid + due);
    $("sumCount").textContent = String(S.orders.length);
    $("sumPaidN").textContent = plural(nPaid, "commande payée", "commandes payées");
    $("sumDueN").textContent = plural(nDue, "commande impayée", "commandes impayées");
    $("sumItems").textContent = plural(items, "article", "articles");

    const tb = $("itemsBody"); tb.replaceChildren();
    const rows = [...byItem.entries()].sort((a, b) => b[1].qty - a[1].qty);
    if (!rows.length) tb.append(el("tr", null, el("td", { colspan: "3", class: "empty", text: "Rien de vendu ce jour-là." })));
    for (const [name, r] of rows) tb.append(el("tr", null, el("td", { text: name }), el("td", { class: "r num", text: String(r.qty) }), el("td", { class: "r num", text: money(r.cents) })));
    $("itemsQty").textContent = String(items);
    $("itemsRev").textContent = money(paid + due);
    $("closePaid").textContent = money(paid);
    $("closeDue").textContent = money(due);
    $("closeAll").textContent = money(paid + due);
    $("closeDate").textContent = niceDay(S.day);
    const w = $("closeWarn");
    w.hidden = !nDue;
    w.textContent = nDue ? (nDue === 1 ? "1 commande est encore impayée" : nDue + " commandes sont encore impayées") + " (" + money(due) + ")." : "";

    const sb2 = $("byStaff"); sb2.replaceChildren();
    for (const [who, s] of byStaff) sb2.append(el("tr", null, el("td", { text: who }), el("td", { class: "r num", text: String(s.n) }), el("td", { class: "r num", text: money(s.cents) })));
    $("byStaffWrap").hidden = !byStaff.size;
  }

  /* ---------- gérant : menu ---------- */
  function renderMenuEditor() {
    if (!isOwner()) return;
    if (!S.menuDraft) S.menuDraft = S.menu.map((m) => ({ id: m.id, name: m.name, price: numFmt.format(m.price_cents / 100).replace(/\s/g, "") }));
    const box = $("menuEdit"); box.replaceChildren();
    if (!S.menuDraft.length) box.append(el("p", { class: "empty", text: "Aucun article. Ajoutez-en un, indiquez son prix, puis enregistrez." }));
    S.menuDraft.forEach((r, i) => {
      const n = el("input", { class: "field", id: "mn-" + i, placeholder: "Nom de l'article", "aria-label": "Nom de l'article", maxlength: "60" });
      n.value = r.name; n.addEventListener("input", () => { r.name = n.value; });
      const p = el("input", { class: "field num", id: "mp-" + i, placeholder: "0,00", inputmode: "decimal", "aria-label": "Prix" });
      p.value = r.price; p.addEventListener("input", () => { r.price = p.value; });
      box.append(el("div", { class: "menu-row" }, n, p,
        el("button", { class: "btn small ghost danger", type: "button", text: "Retirer", onclick: () => { S.menuDraft.splice(i, 1); renderMenuEditor(); } })));
    });
  }
  $("addMenuRow").addEventListener("click", () => {
    S.menuDraft.push({ id: null, name: "", price: "" }); renderMenuEditor();
    const last = $("mn-" + (S.menuDraft.length - 1)); if (last) last.focus();
  });
  $("menuPanel").addEventListener("toggle", () => { if (!$("menuPanel").open) { S.menuDraft = null; renderMenuEditor(); } });
  $("saveMenu").addEventListener("click", async () => {
    const keep = [], add = [];
    let sort = 0;
    for (const r of S.menuDraft) {
      const name = r.name.trim();
      if (!name) continue;
      const cents = toCents(r.price);
      if (cents === null) { $("menuStatus").textContent = "« " + name + " » a besoin d'un prix, par ex. 3,50."; return; }
      const row = { name: name.slice(0, 60), price_cents: cents, sort: sort++ };
      if (r.id != null) keep.push(Object.assign({ id: r.id }, row)); else add.push(row);
    }
    const keptIds = new Set(keep.map((r) => r.id));
    const removed = S.menu.filter((m) => !keptIds.has(m.id)).map((m) => m.id);
    $("saveMenu").disabled = true; $("menuStatus").textContent = "Enregistrement…";
    const steps = [];
    if (removed.length) steps.push(sb.from("menu_items").delete().in("id", removed));
    if (keep.length) steps.push(sb.from("menu_items").upsert(keep));
    if (add.length) steps.push(sb.from("menu_items").insert(add));
    steps.push(sb.from("settings").update({ currency: $("currency").value.trim().slice(0, 6) }).eq("id", 1));
    const results = await Promise.all(steps);
    $("saveMenu").disabled = false;
    const bad = results.find((r) => r.error);
    if (bad) { $("menuStatus").textContent = ""; failed(bad.error, "enregistrer le menu"); return; }
    $("menuStatus").textContent = "Enregistré.";
    toast("Menu enregistré");
    S.menuDraft = null;
    await loadMenu(); renderAll();
  });

  /* ---------- gérant : navigation par jour + filtres ---------- */
  async function goDay(d) {
    if (!d) return;
    S.day = d; $("dayPick").value = d;
    S.orders = []; renderOrders(); renderSummary();
    await loadOrders(); renderOrders(); renderSummary();
  }
  $("dayPick").addEventListener("change", (e) => goDay(e.target.value));
  $("prevDay").addEventListener("click", () => goDay(shiftDay(S.day, -1)));
  $("nextDay").addEventListener("click", () => goDay(shiftDay(S.day, 1)));
  $("todayBtn").addEventListener("click", () => goDay(todayStr()));
  document.querySelectorAll(".tabs button").forEach((b) => b.addEventListener("click", () => {
    S.filter = b.dataset.f;
    document.querySelectorAll(".tabs button").forEach((x) => x.setAttribute("aria-pressed", String(x === b)));
    renderOrders();
  }));

  /* ---------- gérant : bilan du mois et dépenses ---------- */
  // Catégories du cahier Excel de Tartuccino (les plus utilisées d'abord)
  const CATS = ["CONSOMMABLE", "SALAIRE", "OUVRIER", "MATERIEL", "MATERIEL PETIT", "LOYER", "FACTURE",
    "DECO", "COMPTABLE", "CNSS", "ONAS", "ACCESSOIR", "PHARMACIE", "DIVERS"];
  const INVOICE = ["", "OUI", "NON", "EN ATTENTE"];
  S.view = "orders"; S.month = todayStr().slice(0, 7); S.monthDays = []; S.expenses = []; S.monthLoaded = false;

  const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
  function monthRange(m) {
    const [y, mo] = m.split("-").map(Number);
    const last = new Date(y, mo, 0).getDate();
    return { from: m + "-01", to: m + "-" + String(last).padStart(2, "0"), last };
  }
  function shiftMonth(m, n) {
    const [y, mo] = m.split("-").map(Number);
    const d = new Date(y, mo - 1 + n, 1);
    return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0");
  }
  function niceMonth(m) {
    const [y, mo] = m.split("-").map(Number);
    return cap(new Date(y, mo - 1, 1).toLocaleDateString(LOCALE, { month: "long", year: "numeric" }));
  }
  function shortDay(str) {
    const [y, m, d] = str.split("-").map(Number);
    return cap(new Date(y, m - 1, d).toLocaleDateString(LOCALE, { weekday: "short", day: "numeric" }));
  }

  function setView(v) {
    S.view = isOwner() ? v : "orders";
    $("ordersView").hidden = S.view !== "orders";
    $("monthView").hidden = S.view !== "month";
    $("dayNav").hidden = !isOwner() || S.view !== "orders";
    document.querySelectorAll("#viewNav button").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.view === S.view)));
    if (S.view === "month") openMonth(S.month);
  }
  document.querySelectorAll("#viewNav button").forEach((b) => b.addEventListener("click", () => setView(b.dataset.view)));

  async function loadMonth() {
    const m = S.month, { from, to } = monthRange(m);
    const [r, e] = await Promise.all([
      sb.rpc("month_report", { p_from: from, p_to: to }),
      sb.from("expenses").select("*").gte("day", from).lte("day", to)
        .order("day", { ascending: false }).order("created_at", { ascending: false }).limit(1000)
    ]);
    if (m !== S.month) return;
    const err = r.error || e.error;
    if (err) {
      console.error(err);
      S.monthDays = []; S.expenses = [];
      setStatus("Impossible de charger le bilan du mois. Si c'est la première fois, exécutez la dernière version de supabase-setup.sql dans Supabase. (" + (err.message || "") + ")", true);
      return;
    }
    S.monthDays = r.data || []; S.expenses = e.data || [];
    S.monthLoaded = true;
    setStatus("");
    const ms = await sb.rpc("months_report");
    if (ms.error) { console.error(ms.error); S.months = null; } else S.months = ms.data || [];
  }

  // Résumé des mois : une ligne par mois, du plus ancien au plus récent, avec le cumul
  function renderMonths() {
    const tb = $("monthsBody"); tb.replaceChildren();
    if (S.months == null) {
      tb.append(el("tr", null, el("td", { colspan: "7", class: "empty", text: S.monthLoaded
        ? "Résumé indisponible : exécutez la dernière version de supabase-setup.sql dans Supabase."
        : "Chargement…" })));
      return;
    }
    const rows = S.months.map((m) => {
      const income = Number(m.paid_cents) || 0, exp = Number(m.expense_cents) || 0;
      return { m: m.month, orders: Number(m.orders) || 0, income, exp, net: income - exp };
    });
    const maxAbs = Math.max(1, ...rows.map((r) => Math.abs(r.net)));
    let cum = 0, tot = { orders: 0, income: 0, exp: 0 };
    if (!rows.length) tb.append(el("tr", null, el("td", { colspan: "7", class: "empty", text: "Aucune donnée pour l'instant." })));
    for (const r of rows) {
      cum += r.net; tot.orders += r.orders; tot.income += r.income; tot.exp += r.exp;
      const bar = el("div", { class: "mbar", title: (r.net > 0 ? "+" : "") + money(r.net) });
      const fill = el("span", { class: r.net < 0 ? "neg" : "pos" });
      fill.style.width = (Math.abs(r.net) / maxAbs * 50) + "%";
      bar.append(fill);
      const tr = el("tr", { class: r.m === S.month ? "current" : "", tabindex: "0", title: "Ouvrir " + niceMonth(r.m) },
        el("td", { text: niceMonth(r.m) }),
        el("td", { class: "r num", text: r.orders ? String(r.orders) : "—" }),
        el("td", { class: "r num", text: money(r.income) }),
        el("td", { class: "r num", text: money(r.exp) }),
        el("td", { class: "r num" + (r.net < 0 ? " neg" : ""), text: (r.net > 0 ? "+" : "") + money(r.net) }),
        el("td", null, bar),
        el("td", { class: "r num" + (cum < 0 ? " neg" : ""), text: (cum > 0 ? "+" : "") + money(cum) }));
      const open = () => { openMonth(r.m); $("monthView").scrollIntoView({ behavior: "smooth", block: "start" }); };
      tr.addEventListener("click", open);
      tr.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); open(); } });
      tb.append(tr);
    }
    const net = tot.income - tot.exp;
    $("yOrders").textContent = String(tot.orders);
    $("yIncome").textContent = money(tot.income);
    $("yExp").textContent = money(tot.exp);
    $("yNet").textContent = (net > 0 ? "+" : "") + money(net);
    $("yNet").classList.toggle("neg", net < 0);
  }
  async function openMonth(m) {
    S.month = m; $("monthPick").value = m;
    const { from, to } = monthRange(m), t = todayStr();
    const cur = $("expDay").value;
    if (!cur || cur < from || cur > to) $("expDay").value = (t >= from && t <= to) ? t : from;
    S.monthDays = []; S.expenses = []; renderMonth();
    await loadMonth(); renderMonth();
  }
  let monthT;
  function refreshMonthSoon() {
    clearTimeout(monthT);
    monthT = setTimeout(async () => { await loadMonth(); renderMonth(); }, 400);
  }
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && S.user && S.view === "month") refreshMonthSoon();
  });

  function monthTotals() {
    let income = 0, billed = 0, orders = 0, exp = 0;
    for (const d of S.monthDays) { income += Number(d.paid_cents) || 0; billed += Number(d.total_cents) || 0; orders += Number(d.orders) || 0; }
    for (const x of S.expenses) exp += x.amount_cents;
    return { income, billed, unpaid: Math.max(0, billed - income), orders, exp, net: income - exp };
  }

  function renderMonth() {
    if (!isOwner()) return;
    const T = monthTotals();
    $("monthTitle").textContent = "Bilan — " + niceMonth(S.month);
    $("mIncome").textContent = money(T.income);
    $("mIncomeN").textContent = "sur " + money(T.billed) + " facturé";
    $("mExp").textContent = money(T.exp);
    $("mExpN").textContent = plural(S.expenses.length, "dépense", "dépenses");
    $("mNet").textContent = (T.net > 0 ? "+" : "") + money(T.net);
    $("mNetBox").className = T.net < 0 ? "net-neg" : "net-pos";
    $("mOrders").textContent = String(T.orders);
    $("mUnpaid").textContent = T.unpaid ? money(T.unpaid) + " encore impayé" : "tout est encaissé";
    $("mIncome2").textContent = money(T.income);
    $("mExp2").textContent = money(T.exp);
    $("mNet2").textContent = (T.net > 0 ? "+" : "") + money(T.net);
    $("mNet2").classList.toggle("neg", T.net < 0);
    const uw = $("mUnpaidWarn");
    uw.hidden = !T.unpaid;
    uw.textContent = T.unpaid ? money(T.unpaid) + " de commandes de ce mois restent impayées. Elles ne comptent pas dans les recettes tant qu'elles ne sont pas encaissées." : "";

    // Dépenses du mois
    const list = $("expList"); list.replaceChildren();
    $("expCount").textContent = S.expenses.length ? plural(S.expenses.length, "ligne", "lignes") : "";
    if (!S.expenses.length) {
      list.append(el("p", { class: "empty", text: S.monthLoaded
        ? "Aucune dépense enregistrée pour ce mois. Ajoutez la première avec le formulaire ci-dessus : achats, salaires, loyer, factures…"
        : "Chargement…" }));
    }
    for (const x of S.expenses) {
      const tags = el("span", { class: "tags" });
      if (x.invoice) tags.append(el("span", { class: "tag" + (x.invoice === "OUI" ? " ok" : x.invoice === "NON" ? "" : " wait"), text: "Facture : " + x.invoice.toLowerCase() }));
      const acc = el("button", { class: "tag tag-btn" + (x.accountant ? " ok" : ""), type: "button",
        title: x.accountant ? "Envoyé au comptable — cliquer pour annuler" : "Pas encore envoyé au comptable — cliquer pour marquer envoyé",
        text: x.accountant ? "Comptable ✓" : "Comptable : non" });
      acc.addEventListener("click", () => toggleAccountant(x, acc));
      tags.append(acc);
      list.append(el("div", { class: "exp-row" },
        el("span", { class: "what" }, document.createTextNode(x.label), el("small", { text: shortDay(x.day) + " · " + x.category }), tags),
        el("span", { class: "amt num", text: money(x.amount_cents) }),
        deleteExpenseButton(x)));
    }
    // Catégories : celles du cahier + celles déjà utilisées ce mois-ci
    const sel = $("expCat"), keep = sel.value;
    const all = [...CATS, ...S.expenses.map((x) => x.category).filter((c) => c && !CATS.includes(c))];
    const uniq = [...new Set(all)];
    if (sel.options.length !== uniq.length) { sel.replaceChildren(...uniq.map((c) => el("option", { value: c, text: c }))); sel.value = uniq.includes(keep) ? keep : CATS[0]; }

    // Par catégorie
    const byCat = new Map();
    for (const x of S.expenses) byCat.set(x.category, (byCat.get(x.category) || 0) + x.amount_cents);
    const cats = [...byCat.entries()].sort((a, b) => b[1] - a[1]);
    const max = cats.length ? cats[0][1] : 0;
    const bars = $("catBars"); bars.replaceChildren();
    if (!cats.length) bars.append(el("p", { class: "empty", text: "Les dépenses apparaîtront ici, regroupées par catégorie." }));
    for (const [cat, c] of cats) {
      const fill = el("div", { class: "fill" }); fill.style.width = Math.max(2, Math.round(c / max * 100)) + "%";
      const pct = T.exp ? Math.round(c / T.exp * 100) : 0;
      bars.append(el("div", { class: "cat-bar" },
        el("div", { class: "top" }, el("span", { text: cat }), el("span", { class: "num", text: money(c) + " · " + pct + " %" })),
        el("div", { class: "track" }, fill)));
    }

    // Jour par jour : tous les jours du mois, du 1er au dernier
    const days = new Map();
    const get = (d) => days.get(d) || (days.set(d, { orders: 0, income: 0, exp: 0 }), days.get(d));
    for (const d of S.monthDays) { const r = get(d.day); r.orders = Number(d.orders) || 0; r.income = Number(d.paid_cents) || 0; }
    for (const x of S.expenses) get(x.day).exp += x.amount_cents;
    const tb = $("daysBody"); tb.replaceChildren();
    const t = todayStr(), { last } = monthRange(S.month);
    for (let n = 1; n <= last; n++) {
      const k = S.month + "-" + String(n).padStart(2, "0");
      const r = days.get(k), dow = new Date(Number(S.month.slice(0, 4)), Number(S.month.slice(5, 7)) - 1, n).getDay();
      const cls = [k === t ? "today" : "", !r ? "empty-day" : "", dow === 0 || dow === 6 ? "weekend" : ""].filter(Boolean).join(" ");
      if (!r) {
        tb.append(el("tr", { class: cls }, el("td", { text: shortDay(k) }),
          el("td", { class: "r", text: "—" }), el("td", { class: "r", text: "—" }), el("td", { class: "r", text: "—" }), el("td", { class: "r", text: "—" })));
        continue;
      }
      const net = r.income - r.exp;
      tb.append(el("tr", { class: cls },
        el("td", { text: shortDay(k) }),
        el("td", { class: "r num", text: r.orders ? String(r.orders) : "—" }),
        el("td", { class: "r num", text: r.income ? money(r.income) : "—" }),
        el("td", { class: "r num", text: r.exp ? money(r.exp) : "—" }),
        el("td", { class: "r num" + (net < 0 ? " neg" : ""), text: (net > 0 ? "+" : "") + money(net) })));
    }
    renderMonths();
    $("dOrders").textContent = String(T.orders);
    $("dIncome").textContent = money(T.income);
    $("dExp").textContent = money(T.exp);
    $("dNet").textContent = (T.net > 0 ? "+" : "") + money(T.net);
    $("dNet").classList.toggle("neg", T.net < 0);
  }

  async function toggleAccountant(x, btn) {
    btn.disabled = true;
    const { error } = await sb.from("expenses").update({ accountant: !x.accountant }).eq("id", x.id);
    if (error) { btn.disabled = false; failed(error, "modifier la dépense"); return; }
    toast(!x.accountant ? "Marquée envoyée au comptable" : "Marquée non envoyée au comptable");
    await loadMonth(); renderMonth();
  }

  function deleteExpenseButton(x) {
    let armed = false, t;
    const b = el("button", { class: "btn small ghost danger", type: "button", text: "Supprimer", "aria-label": "Supprimer la dépense " + x.label });
    b.addEventListener("click", async () => {
      if (!armed) {
        armed = true; b.textContent = "Confirmer"; b.classList.add("armed");
        t = setTimeout(() => { armed = false; b.textContent = "Supprimer"; b.classList.remove("armed"); }, 4000);
        return;
      }
      clearTimeout(t);
      const { error } = await sb.from("expenses").delete().eq("id", x.id);
      if (error) { failed(error, "supprimer la dépense"); return; }
      toast("Dépense supprimée");
      await loadMonth(); renderMonth();
    });
    return b;
  }

  // Formulaire d'ajout
  $("expCat").replaceChildren(...CATS.map((c) => el("option", { value: c, text: c })));
  $("expCat").value = CATS[0];
  $("expInvoice").replaceChildren(...INVOICE.map((v) => el("option", { value: v, text: v ? v.charAt(0) + v.slice(1).toLowerCase() : "—" })));
  let expSaving = false;
  $("expForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (expSaving) return;
    const day = $("expDay").value, label = $("expLabel").value.trim(), cents = toCents($("expAmount").value);
    if (!day) { toast("Choisissez la date"); return; }
    if (!label) { toast("Indiquez le libellé de la dépense"); return; }
    if (!cents) { toast("Saisissez un montant, par ex. 1500 ou 1500,50"); return; }
    expSaving = true; $("expSubmit").disabled = true;
    const { error } = await sb.from("expenses").insert({ day, label: label.slice(0, 80), category: $("expCat").value, amount_cents: cents,
      invoice: $("expInvoice").value, accountant: $("expAccountant").checked });
    expSaving = false; $("expSubmit").disabled = false;
    if (error) { failed(error, "enregistrer la dépense"); return; }
    $("expLabel").value = ""; $("expAmount").value = ""; $("expInvoice").value = ""; $("expAccountant").checked = false; $("expLabel").focus();
    toast("Dépense ajoutée : " + money(cents));
    if (day.slice(0, 7) !== S.month) await openMonth(day.slice(0, 7));
    else { await loadMonth(); renderMonth(); }
  });

  // Navigation par mois
  $("monthPick").addEventListener("change", (e) => { if (/^\d{4}-\d{2}$/.test(e.target.value)) openMonth(e.target.value); });
  $("prevMonth").addEventListener("click", () => openMonth(shiftMonth(S.month, -1)));
  $("nextMonth").addEventListener("click", () => openMonth(shiftMonth(S.month, 1)));
  $("thisMonth").addEventListener("click", () => openMonth(todayStr().slice(0, 7)));

  // Export CSV (s'ouvre dans Excel / LibreOffice ; séparateur « ; » pour les réglages français)
  $("exportCsv").addEventListener("click", () => {
    const n = (c) => ((c || 0) / 100).toFixed(2).replace(".", ",");
    const q = (s) => '"' + String(s).replace(/"/g, '""') + '"';
    const T = monthTotals();
    const lines = [
      [q("Bilan " + niceMonth(S.month))].join(";"),
      "",
      ["Recettes encaissées", n(T.income)].map(q).join(";"),
      ["Dépenses", n(T.exp)].map(q).join(";"),
      ["Résultat", n(T.net)].map(q).join(";"),
      ["Impayés", n(T.unpaid)].map(q).join(";"),
      "",
      ["Jour", "Commandes", "Recettes", "Facturé"].map(q).join(";"),
      ...S.monthDays.map((d) => [d.day, d.orders, n(Number(d.paid_cents)), n(Number(d.total_cents))].map(q).join(";")),
      "",
      ["Date", "Libellé", "Catégorie", "Montant", "Facture", "Envoyé comptable"].map(q).join(";"),
      ...S.expenses.slice().reverse().map((x) => [x.day, x.label, x.category, n(x.amount_cents), x.invoice || "", x.accountant ? "OUI" : "NON"].map(q).join(";"))
    ];
    const blob = new Blob(["﻿" + lines.join("\r\n")], { type: "text/csv;charset=utf-8" });
    const a = el("a", { href: URL.createObjectURL(blob), download: "tartuccino-bilan-" + S.month + ".csv" });
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  });

  function renderAll() { renderMenu(); renderCart(); renderOrders(); renderSummary(); renderMenuEditor(); }

  // Premier affichage : écran de connexion sauf si une session est déjà enregistrée.
  sb.auth.getSession().then(({ data }) => { if (!data.session) $("loginView").hidden = false; });
})();

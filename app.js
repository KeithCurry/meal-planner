const sb = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY);
const $ = (id) => document.getElementById(id);

if (window.pdfjsLib) {
  pdfjsLib.GlobalWorkerOptions.workerSrc =
    "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js";
}

// ---------- state ----------
let user = null;
let currentTab = "recipes";
let recipes = [];
let activePlan = null;   // newest row in meal_plans
let planMeals = [];      // [{ id, recipe_id, recipes }] for activePlan
let groceryRows = [];
let planHistory = [];        // plans with meals, newest first: [{ id, created_at, confirmed_at, meals }]
let lastHadAt = new Map(); // recipe id -> Date of the newest confirmed plan it was in

// ---------- helpers ----------
function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

let toastTimer;
function toast(msg) {
  const t = $("toast");
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 3200);
}

// New features need new database columns. If one is missing, say which update to run.
const MIGRATION_FOR = { quantity: "001_grocery_quantity.sql" };
function dbError(error) {
  const m = error.message.match(/'(\w+)' column|column "?(?:\w+\.)?(\w+)"? does not exist/);
  const col = m && (m[1] || m[2]);
  if (col) {
    toast(`This needs a one-time database update: run migrations/${MIGRATION_FOR[col] || "002_cooking_and_planning.sql"} in Supabase.`);
  } else {
    toast(error.message);
  }
}

const DAY = 86400000;
function ago(date) {
  const days = Math.floor((Date.now() - date.getTime()) / DAY);
  if (days < 1) return "today";
  if (days < 7) return days === 1 ? "yesterday" : `${days} days ago`;
  const weeks = Math.floor(days / 7);
  return weeks === 1 ? "1 week ago" : `${weeks} weeks ago`;
}

const FRACTIONS = { "½": "1/2", "¼": "1/4", "¾": "3/4", "⅓": "1/3", "⅔": "2/3", "⅛": "1/8" };
function normalizeFractions(s) {
  return s.replace(/(\d)([½¼¾⅓⅔⅛])/g, "$1 $2").replace(/[½¼¾⅓⅔⅛]/g, (c) => FRACTIONS[c]);
}
function parseQty(str) {
  if (!str) return null;
  str = str.trim();
  const mixed = str.match(/^(\d+)\s+(\d+)\/(\d+)$/);
  if (mixed) return +mixed[1] + mixed[2] / mixed[3];
  const frac = str.match(/^(\d+)\/(\d+)$/);
  if (frac) return frac[1] / frac[2];
  const n = parseFloat(str);
  return Number.isNaN(n) ? null : n;
}
function fmt(n) {
  return Number.isInteger(n) ? String(n) : String(Math.round(n * 100) / 100);
}
function splitIngredient(line) {
  const m = line.match(/^(\d+\s+\d+\/\d+|\d+\/\d+|\d*\.?\d+)?\s*(.*)$/);
  return { qty: parseQty(m?.[1]), rest: (m?.[2] || line).trim() };
}

// ---------- ingredient parsing ----------
// Ingredient names are compared loosely: quantities and units are stripped,
// and a trailing "s" is dropped so "onions" and "onion" match.
const UNIT_MAP = {
  cup: "cup", cups: "cup",
  tbsp: "tbsp", tbsps: "tbsp", tablespoon: "tbsp", tablespoons: "tbsp",
  tsp: "tsp", tsps: "tsp", teaspoon: "tsp", teaspoons: "tsp",
  lb: "lb", lbs: "lb", pound: "lb", pounds: "lb",
  oz: "oz", ounce: "oz", ounces: "oz",
  g: "g", gram: "g", grams: "g", kg: "kg", ml: "ml", l: "l", liter: "l", liters: "l",
  pinch: "pinch", dash: "dash",
  can: "can", cans: "can",
  package: "package", packages: "package", pkg: "package",
  bunch: "bunch", bunches: "bunch",
  slice: "slice", slices: "slice",
  piece: "piece", pieces: "piece",
  clove: "clove", cloves: "clove",
  bag: "bag", bags: "bag", box: "box", boxes: "box", jar: "jar", jars: "jar",
  bottle: "bottle", bottles: "bottle", pack: "pack", packs: "pack",
  roll: "roll", rolls: "roll", carton: "carton", cartons: "carton",
  // Whole items with no unit ("1 chicken", "1 medium onion") share the "" unit
  whole: "", medium: "", large: "", small: "",
};
// Units that convert to a shared base, so 2 tbsp + 1/4 cup can be added up
const UNIT_FAMILY = {
  tsp: ["volume", 1], tbsp: ["volume", 3], cup: ["volume", 48], ml: ["volume", 0.2029], l: ["volume", 202.9],
  g: ["mass", 1], kg: ["mass", 1000], oz: ["mass", 28.35], lb: ["mass", 453.6],
};
const PLURAL_UNITS = new Set(["can", "package", "bunch", "slice", "piece", "clove",
  "bag", "box", "jar", "bottle", "pack", "roll", "carton"]);
const PLURAL_SPELLING = { bunch: "bunches", box: "boxes" };
// Items bought whole (a chicken, a can). Partly used leftovers here are the waste that matters.
const WHOLE_UNITS = new Set(["", "can", "package", "bunch", "slice", "piece",
  "bag", "box", "jar", "bottle", "pack", "carton"]);

function cleanName(text) {
  return text.toLowerCase()
    .split(",")[0]
    .replace(/\b(to taste|as needed|for serving|for garnish|optional)\b/g, " ")
    .replace(/\bof\b/g, " ")
    .replace(/[^a-z\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/s$/, "");
}

// "1/2 rotisserie chicken" -> { qty: 0.5, unit: "", key: "rotisserie chicken", name: "rotisserie chicken" }
function parseIngredient(line) {
  const { qty, rest } = splitIngredient(normalizeFractions(line));
  const words = rest.replace(/\(.*?\)/g, " ").trim().split(/\s+/).filter(Boolean);
  let unit = "";
  const first = (words[0] || "").toLowerCase();
  if (Object.prototype.hasOwnProperty.call(UNIT_MAP, first)) {
    unit = UNIT_MAP[first];
    words.shift();
  }
  return { key: cleanName(words.join(" ")), name: words.join(" ").split(",")[0].trim(), unit, qty };
}

function recipeKeys(r) {
  return new Set((r.ingredients || []).map((l) => parseIngredient(l).key).filter(Boolean));
}

// ---------- amounts ----------
// An amount is kept as { dim, value, unit }. Volumes and weights are stored in a base
// unit (tsp, g) so different units add up; anything else only adds to the same unit.
function measure(qty, unit) {
  if (qty === null || qty === undefined) return null;
  const fam = UNIT_FAMILY[unit];
  return fam ? { dim: fam[0], value: qty * fam[1], unit } : { dim: `unit:${unit}`, value: qty, unit };
}
function formatQty(qty, unit) {
  const u = unit && PLURAL_UNITS.has(unit) && qty > 1 ? PLURAL_SPELLING[unit] || `${unit}s` : unit;
  return [fmt(qty), u].filter(Boolean).join(" ");
}
function amountText({ dim, value, unit }) {
  if (dim === "volume") {
    if (value >= 12) return `${fmt(value / 48)} ${value > 48 ? "cups" : "cup"}`;
    if (value >= 3) return `${fmt(value / 3)} tbsp`;
    return `${fmt(value)} tsp`;
  }
  if (dim === "mass") return value >= 227 ? `${fmt(value / 453.6)} lb` : `${fmt(value / 28.35)} oz`;
  return formatQty(value, unit);
}
// "1.5 lb" -> measure. A placeholder word is added so the unit isn't read as the item name.
function parseAmount(text) {
  if (!text || !/\d/.test(text)) return null;
  const p = parseIngredient(`${text} x`);
  return measure(p.qty, p.unit);
}

// Groups the same ingredient across recipe lines: 3/4 lb + 3/4 lb ground beef -> 1.5 lb
function groupIngredients(lines) {
  const groups = new Map();
  lines.forEach((line) => {
    const { key, name, unit, qty } = parseIngredient(line);
    if (!key) return;
    const fam = UNIT_FAMILY[unit];
    const dim = fam ? fam[0] : `unit:${unit}`;
    const groupKey = `${key}|${dim}`;
    if (!groups.has(groupKey)) groups.set(groupKey, { key, name, amount: null });
    const m = measure(qty, unit);
    if (!m) return;
    const g = groups.get(groupKey);
    if (g.amount) g.amount.value += m.value;
    else g.amount = m;
  });
  // "salt to taste" adds nothing when another line already says "1 tsp salt"
  const measured = new Set([...groups.values()].filter((g) => g.amount).map((g) => g.key));
  return [...groups.values()].filter((g) => g.amount || !measured.has(g.key));
}

// Grocery rows for a set of recipes: [{ name: "ground beef", quantity: "1.5 lb" }]
function combineIngredients(recipeList) {
  return groupIngredients(recipeList.flatMap((r) => r.ingredients || []))
    .map((g) => ({ name: g.name, quantity: g.amount ? amountText(g.amount) : "" }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

// "1 can (15 oz) black beans, drained" -> { name: "black beans", quantity: "1 can" }
function splitLine(line) {
  const p = parseIngredient(line);
  if (p.qty === null || !p.name) return { name: line.trim(), quantity: "" };
  return { name: p.name, quantity: formatQty(p.qty, p.unit) };
}

// Rows saved before quantities had their own column keep everything in the name ("1 can beans")
function itemParts(g) {
  if (g.quantity !== null && g.quantity !== undefined) return { name: g.name, quantity: g.quantity };
  return splitLine(g.name);
}

// ---------- servings ----------
const NICE_FRACTIONS = [[0, ""], [1 / 8, "1/8"], [1 / 4, "1/4"], [1 / 3, "1/3"], [3 / 8, "3/8"], [1 / 2, "1/2"],
  [5 / 8, "5/8"], [2 / 3, "2/3"], [3 / 4, "3/4"], [7 / 8, "7/8"], [1, ""]];
// 1.5 -> "1 1/2", 0.333 -> "1/3"; amounts that aren't near a kitchen fraction show as decimals
function niceQty(n) {
  let whole = Math.floor(n);
  const rest = n - whole;
  let best = NICE_FRACTIONS.reduce((a, b) => (Math.abs(b[0] - rest) < Math.abs(a[0] - rest) ? b : a));
  if (Math.abs(best[0] - rest) > 0.04) return fmt(Math.round(n * 100) / 100);
  if (best[0] === 1) { whole += 1; best = NICE_FRACTIONS[0]; }
  if (!whole) return best[1] || "0";
  return best[1] ? `${whole} ${best[1]}` : String(whole);
}
// "1 1/2 cups flour" x2 -> "3 cups flour". Lines without a leading amount, or with a range
// like "2-3 cloves", stay as written.
function scaleLine(line, factor) {
  if (factor === 1) return line;
  const m = normalizeFractions(line).match(/^(\d+\s+\d+\/\d+|\d+\/\d+|\d*\.?\d+)(\s*)(.*)$/);
  if (!m || /^(-|–|to\s)/.test(m[3])) return line;
  const qty = parseQty(m[1]);
  if (!qty) return line;
  const scaled = qty * factor;
  let rest = m[3];
  const word = (rest.match(/^[A-Za-z]+/) || [])[0];
  const unit = word && UNIT_MAP[word.toLowerCase()];
  if (unit && PLURAL_UNITS.has(unit)) {
    rest = (scaled > 1 ? PLURAL_SPELLING[unit] || `${unit}s` : unit) + rest.slice(word.length);
  }
  return `${niceQty(scaled)}${m[2] || " "}${rest}`;
}
function scaledRecipe(r, servings) {
  if (!servings || !r.servings || servings === r.servings) return r;
  const f = servings / r.servings;
  return { ...r, ingredients: (r.ingredients || []).map((l) => scaleLine(l, f)) };
}
// A dinner in the plan can be set to more or fewer servings than its recipe
const mealServings = (m) => m.servings || m.recipes.servings;
const mealRecipe = (m) => scaledRecipe(m.recipes, m.servings);

// ---------- auth & startup ----------
async function init() {
  $("login-form").onsubmit = async (e) => {
    e.preventDefault();
    const { error } = await sb.auth.signInWithPassword({
      email: $("login-email").value.trim(),
      password: $("login-password").value,
    });
    $("login-msg").textContent = error ? "Email or password didn't match." : "";
    if (error) $("login-password").value = "";
  };
  $("logout").onclick = () => sb.auth.signOut();
  document.querySelectorAll("nav button[data-tab]").forEach((b) =>
    (b.onclick = () => showTab(b.dataset.tab)));

  $("recipe-form").onsubmit = saveRecipe;
  $("r-pdf").onchange = (e) => e.target.files[0] && importPdf(e.target.files[0]);
  $("grocery-form").onsubmit = addManualItem;
  $("item-form").onsubmit = saveItem;
  $("i-delete").onclick = () => {
    $("item-dialog").close();
    deleteItem($("item-form").dataset.id);
  };
  $("r-cancel").onclick = () => { resetRecipeForm(); showTab("recipes"); };
  $("d-edit").onclick = () => { const id = card?.recipe.id; $("recipe-dialog").close(); editRecipe(id); };
  $("serv-minus").onclick = () => changeServings(-1);
  $("serv-plus").onclick = () => changeServings(1);
  $("d-rating").onclick = (e) => { const b = e.target.closest("[data-star]"); if (b) setRating(+b.dataset.star); };
  $("d-steps").onclick = (e) => { const li = e.target.closest("li[data-step]"); if (li) toggleStep(+li.dataset.step); };
  $("d-steps").onkeydown = (e) => {
    const li = e.target.closest("li[data-step]");
    if (li && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); toggleStep(+li.dataset.step); }
  };
  $("steps-reset").onclick = resetSteps;
  $("search").oninput = renderRecipes;
  $("tag-filter").onchange = renderRecipes;
  $("time-filter").onchange = renderRecipes;
  $("rating-filter").onchange = renderRecipes;
  $("fav-only").onchange = renderRecipes;
  $("dialog-close").onclick = () => $("recipe-dialog").close();
  $("recipe-dialog").addEventListener("close", () => { releaseWakeLock(); flushServings(); card = null; });
  $("wake-btn").onclick = toggleWakeLock;
  $("item-close").onclick = () => $("item-dialog").close();

  const { data } = await sb.auth.getSession();
  setUser(data.session?.user ?? null);
  sb.auth.onAuthStateChange((_event, session) => setUser(session?.user ?? null));
}

function setUser(u) {
  user = u;
  $("login-view").hidden = !!u;
  $("app-view").hidden = !u;
  $("nav").hidden = !u;
  if (u) {
    showTab(currentTab);
    loadAll();
  }
}

function showTab(name) {
  closeSwap();
  currentTab = name;
  document.querySelectorAll(".tab").forEach((t) => (t.hidden = t.id !== `tab-${name}`));
  document.querySelectorAll("nav button[data-tab]").forEach((b) =>
    b.classList.toggle("active", b.dataset.tab === name));
}

function renderAll() {
  renderRecipes();
  renderPlanner();
  renderGrocery();
  renderHistory();
}

// ---------- loading ----------
async function loadAll() {
  await Promise.all([loadRecipes(), loadPlan(), loadGrocery(), loadHistory()]);
  renderAll();
}

async function loadRecipes() {
  const { data, error } = await sb.from("recipes").select("*").order("title");
  if (error) return toast(error.message);
  recipes = data || [];
}

async function loadPlan() {
  const { data, error } = await sb.from("meal_plans")
    .select("*").order("created_at", { ascending: false }).limit(1);
  if (error) return toast(error.message);
  activePlan = data?.[0] ?? null;
  planMeals = [];
  if (activePlan) {
    const { data: rows, error: err2 } = await sb.from("plan_meals")
      .select("*, recipes(*)")
      .eq("plan_id", activePlan.id)
      .order("position");
    if (err2) return toast(err2.message);
    planMeals = (rows || []).filter((m) => m.recipes);
  }
}

async function loadGrocery() {
  const { data, error } = await sb.from("grocery_items").select("*").order("created_at");
  if (error) return toast(error.message);
  groceryRows = data || [];
}

// Past plans (about two years) with their dinners, for the History tab and the plan generator
async function loadHistory() {
  const { data, error } = await sb.from("meal_plans")
    .select("id, created_at, confirmed_at, plan_meals(recipe_id, position, recipes(id, title))")
    .order("created_at", { ascending: false })
    .limit(104);
  if (error) return toast(error.message);
  planHistory = (data || [])
    .map((p) => ({
      ...p,
      meals: (p.plan_meals || []).filter((m) => m.recipes).sort((a, b) => a.position - b.position),
    }))
    .filter((p) => p.meals.length);

  lastHadAt = new Map();
  planHistory.filter((p) => p.confirmed_at).forEach((p) => {
    const when = new Date(p.confirmed_at);
    p.meals.forEach((m) => {
      const prev = lastHadAt.get(m.recipe_id);
      if (!prev || when > prev) lastHadAt.set(m.recipe_id, when);
    });
  });
}

async function refreshPlan() {
  await Promise.all([loadPlan(), loadGrocery(), loadHistory()]);
  renderAll();
}

// ---------- recipes ----------
function timeMatches(r, filter) {
  if (!filter) return true;
  if (!r.minutes) return false;
  return filter === "over30" ? r.minutes > 30 : r.minutes <= +filter;
}

function renderRecipes() {
  const tagSel = $("tag-filter");
  const tags = [...new Set(recipes.flatMap((r) => r.tags))].sort();
  const current = tagSel.value;
  tagSel.innerHTML = `<option value="">All tags</option>` +
    tags.map((t) => `<option value="${esc(t)}">${esc(t)}</option>`).join("");
  tagSel.value = current;

  const q = $("search").value.trim().toLowerCase();
  const tag = tagSel.value;
  const time = $("time-filter").value;
  const rating = $("rating-filter").value;
  const favOnly = $("fav-only").checked;
  const list = recipes.filter((r) => {
    const hay = (r.title + " " + r.ingredients.join(" ")).toLowerCase();
    return (!q || hay.includes(q)) && (!tag || r.tags.includes(tag)) &&
      (!favOnly || r.is_favorite) && timeMatches(r, time) &&
      (!rating || (rating === "none" ? !r.rating : (r.rating || 0) >= +rating));
  });

  $("recipe-list").innerHTML = list.length
    ? list.map((r) => {
        const inPlan = planMeals.some((m) => m.recipe_id === r.id);
        let planAction = "";
        if (activePlan) {
          planAction = inPlan
            ? `<span class="pill">In this week's plan</span>`
            : `<button class="primary" data-action="add-meal" data-id="${r.id}">Add to plan</button>`;
        }
        const last = lastHadAt.get(r.id);
        const meta = [
          r.minutes ? `${r.minutes} min` : null,
          `serves ${r.servings}`,
          last ? `last had ${ago(last)}` : null,
        ].filter(Boolean).join(" · ");
        const stars = r.rating ? `<div class="stars-mini" title="Your rating: ${r.rating} of 5">${starText(r.rating)}</div>` : "";
        return `
        <article class="card recipe">
          <div class="card-head"><h3>${esc(r.title)}</h3><button class="heart ${r.is_favorite ? "on" : ""}" data-action="toggle-fav" data-id="${r.id}" aria-label="${r.is_favorite ? "Remove from favorites" : "Add to favorites"}" title="${r.is_favorite ? "Remove from favorites" : "Add to favorites"}">${r.is_favorite ? "♥" : "♡"}</button></div>
          ${stars}
          <div class="meta">${meta}</div>
          <div>${r.tags.map((t) => `<span class="tag">${esc(t)}</span>`).join("")}</div>
          ${r.description ? `<p class="desc">${esc(r.description)}</p>` : ""}
          <div class="actions">
            <button data-action="open" data-id="${r.id}">View meal</button>
            ${planAction}
            <button class="ghost" data-action="edit-recipe" data-id="${r.id}">Edit</button>
            <button class="ghost danger" data-action="delete-recipe" data-id="${r.id}">Delete</button>
          </div>
        </article>`;
      }).join("")
    : `<p class="muted empty">No recipes match. Try a different search, or add one under "+ Add recipe".</p>`;
}

// Turns the saved steps text into a list of individual steps.
// Uses line breaks first; if the text is one block, splits at sentence ends.
function splitSteps(text) {
  if (!text) return [];
  let parts = text.split(/\n+/).map((s) => s.trim()).filter(Boolean);
  if (parts.length < 2) {
    parts = (parts[0] || "").split(/(?<=[.!?])\s+(?=[A-Z])/);
  }
  return parts
    .map((s) => s.replace(/^\d{1,2}[.)]\s+/, "").trim())
    .filter(Boolean);
}

// ---------- cooking from the weekly plan ----------
// Keeps the phone screen from dimming while cooking. The browser drops the lock when
// the page is hidden, so it's taken again when you come back to the page.
let wakeLock = null;
let wakeWanted = false;
async function toggleWakeLock() {
  if (wakeWanted) return releaseWakeLock();
  wakeWanted = true;
  await takeWakeLock();
}
async function takeWakeLock() {
  try {
    wakeLock = await navigator.wakeLock.request("screen");
    wakeLock.addEventListener("release", () => { wakeLock = null; });
  } catch (err) {
    wakeWanted = false;
    toast("Couldn't keep the screen on. Try again, or check the phone isn't in low-power mode.");
  }
  showWakeState();
}
function releaseWakeLock() {
  wakeWanted = false;
  wakeLock?.release().catch(() => {});
  wakeLock = null;
  showWakeState();
}
function showWakeState() {
  const btn = $("wake-btn");
  btn.setAttribute("aria-pressed", String(wakeWanted));
  btn.classList.toggle("on", wakeWanted);
  btn.querySelector(".wake-label").textContent = wakeWanted ? "Screen will stay on" : "Keep screen on";
}
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && wakeWanted && !wakeLock && $("recipe-dialog").open) takeWakeLock();
});

// The open recipe card: { recipe, mealId (when opened from the Weekly plan), servings, fromPlan, done }
let card = null;

const starText = (n) => "★".repeat(n) + "☆".repeat(5 - n);

// fromPlan: opened from the Weekly plan, where the card is used to cook from.
// That adds Keep screen on, tap-a-step-when-done, and servings saved to the plan.
function openRecipe(id, fromPlan = false, mealId = null) {
  const r = recipes.find((x) => x.id === id);
  if (!r) return;
  releaseWakeLock();
  const meal = mealId ? planMeals.find((m) => m.id === mealId) : null;
  card = { recipe: r, mealId: meal ? meal.id : null, fromPlan, servings: meal ? mealServings(meal) : r.servings, done: fromPlan ? loadDone(r.id) : new Set() };
  $("wake-btn").hidden = !(fromPlan && "wakeLock" in navigator);
  $("d-title").textContent = r.title;
  $("d-meta").textContent = r.minutes ? `Cook time about ${r.minutes} min` : "";
  $("d-meta").hidden = !r.minutes;
  renderRating();
  renderServings();
  renderSteps();
  $("recipe-dialog").showModal();
}

function renderRating() {
  const n = card.recipe.rating || 0;
  $("d-rating").innerHTML = [1, 2, 3, 4, 5].map((i) =>
    `<button type="button" class="star ${i <= n ? "on" : ""}" data-star="${i}" aria-label="Rate ${i} of 5" aria-pressed="${i <= n}">${i <= n ? "★" : "☆"}</button>`).join("") +
    `<span class="muted rating-note">${n ? "Your rating" : "Tap to rate"}</span>`;
}

// Tapping the current rating again clears it
async function setRating(n) {
  const r = card?.recipe;
  if (!r) return;
  const next = r.rating === n ? null : n;
  const { error } = await sb.from("recipes").update({ rating: next }).eq("id", r.id);
  if (error) return dbError(error);
  r.rating = next;
  renderRating();
  renderRecipes();
}

function renderServings() {
  const r = card.recipe;
  $("serv-count").textContent = card.servings;
  $("serv-minus").disabled = card.servings <= 1;
  const changed = card.servings !== r.servings;
  $("serv-note").textContent = card.mealId
    ? (changed ? `Recipe makes ${r.servings}. Saved for this week's plan.` : "")
    : (changed ? `Recipe makes ${r.servings}. Just for this view.` : "");
  const ings = scaledRecipe(r, card.servings).ingredients || [];
  $("d-ingredients").innerHTML = ings.length
    ? ings.map((i) => `<li>${esc(i)}</li>`).join("")
    : `<li class="muted">No ingredients saved.</li>`;
}

// Servings set on a Weekly plan card are saved to the plan (and the grocery list) a moment
// after the last tap, so tapping + three times makes one change.
let servingsTimer = null;
let servingsChain = Promise.resolve();
function changeServings(delta) {
  if (!card) return;
  card.servings = Math.min(99, Math.max(1, card.servings + delta));
  renderServings();
  if (!card.mealId) return;
  clearTimeout(servingsTimer);
  const { mealId, servings } = card;
  servingsTimer = setTimeout(() => queueServings(mealId, servings), 700);
}
function flushServings() {
  if (!servingsTimer || !card?.mealId) return;
  clearTimeout(servingsTimer);
  queueServings(card.mealId, card.servings);
}
function queueServings(mealId, servings) {
  servingsTimer = null;
  servingsChain = servingsChain.then(() => saveMealServings(mealId, servings));
}
async function saveMealServings(mealId, servings) {
  const meal = planMeals.find((m) => m.id === mealId);
  if (!meal || mealServings(meal) === servings) return;
  const before = mealRecipe(meal);
  const value = servings === meal.recipes.servings ? null : servings;
  const { error } = await sb.from("plan_meals").update({ servings: value }).eq("id", mealId);
  if (error) return dbError(error);
  meal.servings = value;
  if (activePlan?.confirmed_at) {
    await replaceInGrocery(before, mealRecipe(meal), keysOf(planMeals.map(mealRecipe)));
    toast(`${meal.recipes.title} set to ${servings} servings. Grocery list updated.`);
  }
  await refreshPlan();
}

// Steps tapped as done are remembered on this device until the end of the day
const today = () => new Date().toLocaleDateString("en-CA");
function loadDone(recipeId) {
  try {
    const v = JSON.parse(localStorage.getItem(`steps-done:${recipeId}`) || "null");
    if (v && v.day === today()) return new Set(v.done);
  } catch (e) { /* ignore */ }
  return new Set();
}
function saveDone() {
  try {
    localStorage.setItem(`steps-done:${card.recipe.id}`, JSON.stringify({ day: today(), done: [...card.done] }));
  } catch (e) { /* ignore */ }
}
function renderSteps() {
  const steps = splitSteps(card.recipe.steps);
  const tappable = card.fromPlan && steps.length;
  $("d-steps").innerHTML = steps.length
    ? steps.map((s, i) => tappable
        ? `<li data-step="${i}" class="step ${card.done.has(i) ? "done" : ""}" tabindex="0" role="button" aria-pressed="${card.done.has(i)}">${esc(s)}</li>`
        : `<li>${esc(s)}</li>`).join("")
    : `<li class="muted">No steps saved for this recipe.</li>`;
  $("steps-hint").hidden = !tappable;
  $("steps-reset").hidden = !card.done.size;
}
function toggleStep(i) {
  if (!card?.fromPlan) return;
  if (card.done.has(i)) card.done.delete(i); else card.done.add(i);
  saveDone();
  renderSteps();
  $("d-steps").querySelector(`[data-step="${i}"]`)?.focus({ preventScroll: true });
}
function resetSteps() {
  if (!card) return;
  card.done.clear();
  saveDone();
  renderSteps();
}

// Editing reuses the Add recipe form
let editingId = null;
function editRecipe(id) {
  const r = recipes.find((x) => x.id === id);
  if (!r) return;
  editingId = id;
  $("r-title").value = r.title;
  $("r-desc").value = r.description || "";
  $("r-minutes").value = r.minutes ?? "";
  $("r-servings").value = r.servings || 4;
  $("r-tags").value = (r.tags || []).join(", ");
  $("r-ingredients").value = (r.ingredients || []).join("\n");
  $("r-steps").value = r.steps || "";
  $("pdf-status").textContent = "";
  showEditMode(true);
  showTab("add");
  window.scrollTo(0, 0);
}
function showEditMode(on) {
  $("form-title").textContent = on ? "Edit recipe" : "Add a recipe";
  $("r-save").textContent = on ? "Save changes" : "Save recipe";
  $("r-cancel").hidden = !on;
}
function resetRecipeForm() {
  $("recipe-form").reset();
  $("r-servings").value = 4;
  $("pdf-status").textContent = "";
  editingId = null;
  showEditMode(false);
}

async function saveRecipe(e) {
  e.preventDefault();
  const split = (s) => s.split(/[,\n]/).map((x) => x.trim()).filter(Boolean);
  const row = {
    title: $("r-title").value.trim(),
    description: $("r-desc").value.trim() || null,
    minutes: parseInt($("r-minutes").value) || null,
    servings: parseInt($("r-servings").value) || 4,
    tags: split($("r-tags").value),
    ingredients: $("r-ingredients").value.split("\n").map((x) => x.trim()).filter(Boolean),
    steps: $("r-steps").value.trim() || null,
  };
  if (editingId) return updateRecipe(editingId, row);
  const { error } = await sb.from("recipes").insert(row);
  if (error) return toast(error.message);
  resetRecipeForm();
  await loadAll();
  showTab("recipes");
  toast("Recipe saved");
}

// If the recipe is in this week's confirmed plan, the grocery list swaps the old ingredients for the new
async function updateRecipe(id, row) {
  const old = recipes.find((r) => r.id === id);
  const { error } = await sb.from("recipes").update(row).eq("id", id);
  if (error) return dbError(error);
  let groceryNote = "";
  const meals = activePlan?.confirmed_at ? planMeals.filter((m) => m.recipe_id === id) : [];
  const changed = old && (old.servings !== row.servings ||
    JSON.stringify(old.ingredients || []) !== JSON.stringify(row.ingredients));
  if (meals.length && changed) {
    const updated = { ...old, ...row };
    const keep = keysOf([...planMeals.filter((m) => m.recipe_id !== id).map((m) => m.recipes), updated]);
    for (const meal of meals) {
      await replaceInGrocery(mealRecipe(meal), scaledRecipe(updated, meal.servings), keep);
      await loadGrocery();
    }
    groceryNote = " Grocery list updated.";
  }
  resetRecipeForm();
  await loadAll();
  showTab("recipes");
  toast(`Recipe updated.${groceryNote}`);
}

async function deleteRecipe(id) {
  if (!confirm("Delete this recipe? It will also be removed from any plans it's in.")) return;
  const { error } = await sb.from("recipes").delete().eq("id", id);
  if (error) return toast(error.message);
  await loadAll();
  toast("Recipe deleted");
}

// ---------- PDF import (text is read in the browser; the PDF itself is not stored) ----------
async function readPdfLines(file) {
  const pdf = await pdfjsLib.getDocument({ data: await file.arrayBuffer() }).promise;
  const lines = [];
  for (let p = 1; p <= pdf.numPages; p++) {
    const page = await pdf.getPage(p);
    const content = await page.getTextContent();
    const rows = new Map();
    content.items.forEach((item) => {
      if (!item.str.trim()) return;
      const y = Math.round(item.transform[5]);
      if (!rows.has(y)) rows.set(y, []);
      rows.get(y).push({ x: item.transform[4], s: item.str });
    });
    [...rows.keys()].sort((a, b) => b - a).forEach((y) => {
      const text = rows.get(y).sort((a, b) => a.x - b.x).map((t) => t.s)
        .join(" ").replace(/\s+/g, " ").trim();
      if (text) lines.push(text);
    });
  }
  return lines;
}

function parseRecipeLines(lines) {
  const metaIdx = lines.findIndex((l) => /\d+\s*minutes?\s*\|\s*\d+\s*servings?/i.test(l));
  const meta = metaIdx >= 0
    ? lines[metaIdx].match(/(\d+)\s*minutes?\s*\|\s*(\d+)\s*servings?/i)
    : null;
  const titleLines = metaIdx > 0 ? lines.slice(0, metaIdx) : lines.slice(0, 1);
  const title = titleLines.join(" ").replace(/\s+/g, " ").trim();

  const ingStart = lines.findIndex((l) => /^Ingredients$/i.test(l));
  const cookStart = lines.findIndex((l) => /^Cookware$/i.test(l));
  const instStart = lines.findIndex((l) => /^Instructions$/i.test(l));
  const ingEnd = cookStart > ingStart ? cookStart : instStart;
  const ingredients = ingStart >= 0 && ingEnd > ingStart
    ? lines.slice(ingStart + 1, ingEnd).map(normalizeFractions)
    : [];

  // Numbered step lines ("3 Melt butter...") start a step; lines starting lowercase continue the last one
  const steps = [];
  if (instStart >= 0) {
    lines.slice(instStart + 1).forEach((l) => {
      if (/^\d{1,2} [A-Z]/.test(l)) steps.push(l.replace(/^\d{1,2} /, ""));
      else if (/^[a-z(]/.test(l) && steps.length) steps[steps.length - 1] += " " + l;
    });
  }

  return {
    title,
    minutes: meta ? +meta[1] : null,
    servings: meta ? +meta[2] : null,
    ingredients,
    steps,
  };
}

async function importPdf(file) {
  $("pdf-status").textContent = "Reading PDF...";
  try {
    const parsed = parseRecipeLines(await readPdfLines(file));
    $("r-title").value = parsed.title;
    $("r-minutes").value = parsed.minutes ?? "";
    $("r-servings").value = parsed.servings ?? 4;
    $("r-ingredients").value = parsed.ingredients.join("\n");
    $("r-steps").value = parsed.steps.map((s, i) => `${i + 1}. ${s}`).join("\n");
    $("pdf-status").textContent =
      `Filled in from ${file.name}. Check it over, add tags, then save. The PDF itself is not stored.`;
  } catch (err) {
    $("pdf-status").textContent = "Couldn't read that PDF: " + err.message;
  }
}

// ---------- weekly plan ----------
function renderPlanner() {
  const el = $("planner");
  if (!activePlan) {
    el.innerHTML = `
      <div class="card empty">
        <h2>No plan yet</h2>
        <p class="muted">Start a plan, add this week's dinners, then confirm it to build your grocery list.</p>
        ${genCard()}
        <button class="primary" data-action="new-plan">Start this week's plan</button>
      </div>`;
    return;
  }

  const confirmed = !!activePlan.confirmed_at;
  const mealRow = (m) => `
        <li>
          <div class="meal-name">
            <button class="link" data-action="open" data-from="plan" data-meal="${m.id}" data-id="${m.recipes.id}">${esc(m.recipes.title)}</button>
            ${m.servings ? `<span class="muted serves-note">serves ${m.servings}</span>` : ""}
          </div>
          <div class="meal-tools">
            <select class="day-pick" data-action="set-day" data-id="${m.id}" aria-label="Day for ${esc(m.recipes.title)}">
              <option value="">No day</option>
              ${DAYS.map((d, i) => `<option value="${i}" ${m.day === i ? "selected" : ""}>${d.slice(0, 3)}</option>`).join("")}
            </select>
            <button class="swap-btn" data-action="swap-open" data-id="${m.id}" aria-haspopup="listbox">Swap ▾</button>
            <button class="ghost danger" data-action="remove-meal" data-id="${m.id}">Remove</button>
          </div>
        </li>`;
  // Dinners with a day are listed Monday to Sunday; the rest follow under "No day yet"
  const hasDays = planMeals.some((m) => m.day !== null && m.day !== undefined);
  let rows = "";
  if (hasDays) {
    DAYS.forEach((d, i) => {
      const onDay = planMeals.filter((m) => m.day === i);
      if (onDay.length) rows += `<li class="day-head">${d}</li>` + onDay.map(mealRow).join("");
    });
    const unset = planMeals.filter((m) => m.day === null || m.day === undefined);
    if (unset.length) rows += `<li class="day-head">No day yet</li>` + unset.map(mealRow).join("");
  } else {
    rows = planMeals.map(mealRow).join("");
  }
  const list = planMeals.length
    ? `<ul class="meal-list">${rows}</ul>
       ${hasDays ? "" : `<p class="muted hint-left">Pick a day for each dinner to list them in order.</p>`}`
    : `<p class="muted">No dinners added yet.</p>`;

  const options = recipes
    .filter((r) => !planMeals.some((m) => m.recipe_id === r.id))
    .map((r) => `<option value="${r.id}">${esc(r.title)}</option>`).join("");

  const picker = `
    <div class="picker">
      <select id="plan-pick"><option value="">Choose a dinner...</option>${options}</select>
      <button class="primary" data-action="add-meal-from-picker">Add</button>
    </div>`;

  el.innerHTML = `
    <div class="card">
      <h2>${confirmed ? "Meals this week" : "Building this week's plan"}</h2>
      ${confirmed
        ? `<p class="muted">Confirmed ${new Date(activePlan.confirmed_at).toLocaleDateString()}. You can still swap, add or remove dinners. The grocery list updates to match.</p>`
        : genCard()}
      ${list}
      ${picker}
      ${confirmed
        ? `<button class="primary" data-action="new-plan">Start next week's plan</button>`
        : `<button class="primary big" data-action="confirm-plan" ${planMeals.length ? "" : "disabled"}>
            I'm done building this week's plan
          </button>`}
    </div>`;
}

const DAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];

async function setDay(mealId, value) {
  const meal = planMeals.find((m) => m.id === mealId);
  if (!meal) return;
  const day = value === "" ? null : +value;
  const { error } = await sb.from("plan_meals").update({ day }).eq("id", mealId);
  if (error) { dbError(error); return renderPlanner(); }
  meal.day = day;
  renderPlanner();
}

// ---------- favorites ----------
async function toggleFavorite(id) {
  const r = recipes.find((x) => x.id === id);
  if (!r) return;
  const next = !r.is_favorite;
  const { error } = await sb.from("recipes").update({ is_favorite: next }).eq("id", id);
  if (error) return toast(error.message);
  r.is_favorite = next;
  renderRecipes();
}

// ---------- plan generator ----------
// Ingredients almost every recipe uses. They say nothing about whether two dinners
// share a shopping trip, so they don't count toward the "shared ingredients" score.
const STAPLES = new Set([
  "salt", "kosher salt", "sea salt", "pepper", "black pepper", "salt and pepper",
  "water", "olive oil", "extra virgin olive oil", "vegetable oil", "canola oil", "oil", "cooking spray",
  "butter", "unsalted butter", "sugar", "flour", "all purpose flour",
  "garlic", "garlic clove", "minced garlic", "garlic powder", "onion powder",
]);

const RECENT_PLANS = 4;

// Recipes in the last few confirmed plans are skipped unless there aren't enough others.
// Each pick is then scored on:
//  - freshness: recipes never made, or not made for longest, score highest
//  - shared ingredients with what's already chosen (staples like salt and oil don't count)
//  - leftovers: buying whole items (a chicken, a can) that would be left partly unused
//    is penalized, and recipes that finish off a partial amount are rewarded
//  - tags not yet in the plan, for variety
//  - a good dose of randomness, so "Generate" gives a different plan each time
function suggestPlan(count) {
  const confirmedPlans = planHistory.filter((p) => p.confirmed_at);
  const recentIds = new Set(confirmedPlans.slice(0, RECENT_PLANS).flatMap((p) => p.meals.map((m) => m.recipe_id)));
  const now = Date.now();
  const freshness = (id) => {
    const last = lastHadAt.get(id);
    if (!last) return 3;
    const weeks = (now - last.getTime()) / (7 * DAY);
    return Math.min(weeks, 12) / 4;
  };

  const pool = recipes.map((r) => {
    const items = (r.ingredients || []).map(parseIngredient).filter((i) => i.key);
    return {
      r,
      items,
      keys: new Set(items.map((i) => i.key).filter((k) => !STAPLES.has(k))),
      recent: recentIds.has(r.id),
      fresh: freshness(r.id),
    };
  });
  const totals = new Map();    // "key|unit" -> amount already in the plan
  const sharedKeys = new Set();
  const tagCounts = new Map();
  const chosen = [];

  const leftover = (t) => Math.ceil(t - 1e-6) - t;
  const wasteChange = (c) => c.items.reduce((sum, { key, unit, qty }) => {
    if (qty === null || !WHOLE_UNITS.has(unit)) return sum;
    const before = totals.get(`${key}|${unit}`) || 0;
    return sum + leftover(before + qty) - leftover(before);
  }, 0);
  const score = (c) => {
    const overlap = Math.min([...c.keys].filter((k) => sharedKeys.has(k)).length, 3);
    const newTags = c.r.tags.filter((t) => !tagCounts.has(t)).length;
    return c.fresh + overlap - wasteChange(c) * 2 + Math.min(newTags, 2) * 0.5 + Math.random() * 3;
  };

  const best = (allowRecent) => {
    let top = null;
    let topScore = -Infinity;
    for (const c of pool) {
      if (chosen.includes(c) || (c.recent && !allowRecent)) continue;
      const s = score(c);
      if (s > topScore) { topScore = s; top = c; }
    }
    return top;
  };

  while (chosen.length < count) {
    const pick = best(false) || best(true);
    if (!pick) break;
    chosen.push(pick);
    pick.items.forEach(({ key, unit, qty }) => {
      if (!STAPLES.has(key)) sharedKeys.add(key);
      if (qty !== null) totals.set(`${key}|${unit}`, (totals.get(`${key}|${unit}`) || 0) + qty);
    });
    pick.r.tags.forEach((t) => tagCounts.set(t, (tagCounts.get(t) || 0) + 1));
  }
  return {
    picks: chosen.map((c) => c.r),
    usedRecent: chosen.some((c) => c.recent),
  };
}

function genCard() {
  return `
    <div class="generator">
      <label>Dinners this week
        <input type="number" id="gen-count" min="1" max="${Math.max(recipes.length, 1)}" value="5">
      </label>
      <button class="primary" data-action="generate-plan">Generate a plan</button>
    </div>`;
}

async function ensureDraftPlan() {
  if (activePlan && !activePlan.confirmed_at) return activePlan.id;
  const { data, error } = await sb.from("meal_plans").insert({}).select("id").single();
  if (error) { toast(error.message); return null; }
  await clearChecked();
  return data.id;
}

// A new week starts with an empty "Checked off" section
async function clearChecked() {
  const ids = groceryRows.filter((g) => g.checked_at).map((g) => g.id);
  if (!ids.length) return;
  const { error } = await sb.from("grocery_items").delete().in("id", ids);
  if (error) toast(error.message);
}

async function generatePlan() {
  if (!recipes.length) return toast("Add some recipes first");
  const requested = parseInt($("gen-count")?.value) || 5;
  const count = Math.min(Math.max(requested, 1), recipes.length);
  const hasDraftMeals = activePlan && !activePlan.confirmed_at && planMeals.length;
  if (hasDraftMeals && !confirm("Replace the dinners in this week's draft with a new suggestion?")) return;

  const planId = await ensureDraftPlan();
  if (!planId) return;
  await loadHistory();
  const { picks, usedRecent } = suggestPlan(count);

  const { error: delErr } = await sb.from("plan_meals").delete().eq("plan_id", planId);
  if (delErr) return toast(delErr.message);
  const { error } = await sb.from("plan_meals").insert(
    picks.map((r, i) => ({ plan_id: planId, recipe_id: r.id, position: i })));
  if (error) return toast(error.message);

  await refreshPlan();
  toast(usedRecent
    ? `Not enough new recipes, so a repeat from the last ${RECENT_PLANS} plans was included. Swap any you don't like.`
    : `Suggested ${picks.length} dinners you haven't had lately. Swap any you don't like, then confirm.`);
}

// Adds (sign 1) or takes away (sign -1) one recipe's ingredients on the grocery list, so
// changing a confirmed plan keeps the list in step. Amounts edited by hand are adjusted, not replaced.
// keepKeys: ingredients other dinners in the plan still use, so items with no amount stay.
function adjustGrocery(recipe, sign, keepKeys = new Set()) {
  return adjustGroups(groupIngredients(recipe.ingredients || []), sign, keepKeys);
}

// Changing a dinner (servings, or its recipe was edited) only touches what actually changed,
// so items already checked off stay checked off
async function replaceInGrocery(before, after, keepKeys) {
  const slot = (g) => `${g.key}|${g.amount ? g.amount.dim : "-"}`;
  const was = new Map(groupIngredients(before.ingredients || []).map((g) => [slot(g), g]));
  const now = new Map(groupIngredients(after.ingredients || []).map((g) => [slot(g), g]));
  const more = [], less = [];
  for (const [k, g] of now) {
    const old = was.get(k);
    if (!old) more.push(g);
    else if (g.amount && g.amount.value - old.amount.value > 1e-6) more.push({ ...g, amount: { ...g.amount, value: g.amount.value - old.amount.value } });
    else if (g.amount && old.amount.value - g.amount.value > 1e-6) less.push({ ...g, amount: { ...g.amount, value: old.amount.value - g.amount.value } });
  }
  for (const [k, g] of was) if (!now.has(k)) less.push(g);
  const ok = await adjustGroups(less, -1, keepKeys);
  await loadGrocery();
  return ok && adjustGroups(more, 1);
}

async function adjustGroups(groups, sign, keepKeys = new Set()) {
  const rows = visibleGrocery().filter((g) => !g.checked_at).map((g) => {
    const parts = itemParts(g);
    return { g, parts, key: cleanName(parts.name), amount: parseAmount(parts.quantity) };
  });
  const jobs = [];
  const save = (row) => jobs.push(sb.from("grocery_items")
    .update({ name: row.parts.name, quantity: amountText(row.amount) }).eq("id", row.g.id));
  const drop = (row) => jobs.push(sb.from("grocery_items").delete().eq("id", row.g.id));

  for (const ing of groups) {
    const same = rows.filter((r) => r.key === ing.key);
    const match = ing.amount
      ? same.find((r) => r.amount && r.amount.dim === ing.amount.dim)
      : sign > 0 ? same[0] : same.find((r) => !r.amount);
    // An item already listed without an amount takes this one, rather than appearing twice
    const blank = sign > 0 && ing.amount && !match ? same.find((r) => !r.amount) : null;

    if (sign > 0) {
      if (match && ing.amount) {
        match.amount.value += ing.amount.value;
        save(match);
      } else if (blank) {
        blank.amount = { ...ing.amount };
        save(blank);
      } else if (!match) {
        jobs.push(sb.from("grocery_items").insert({
          plan_id: activePlan.id,
          name: ing.name,
          quantity: ing.amount ? amountText(ing.amount) : "",
        }));
      }
    } else if (match) {
      if (ing.amount) {
        match.amount.value -= ing.amount.value;
        if (match.amount.value > 1e-6) save(match);
        else if (keepKeys.has(ing.key)) {
          // Another dinner still needs some ("salt to taste"), so keep the item without an amount
          jobs.push(sb.from("grocery_items").update({ name: match.parts.name, quantity: "" }).eq("id", match.g.id));
        } else drop(match);
      } else if (!keepKeys.has(ing.key)) {
        drop(match);
      }
    }
  }
  const results = await Promise.all(jobs);
  const failed = results.find((r) => r.error);
  if (failed) { dbError(failed.error); return false; }
  return true;
}

const keysOf = (recipeList) => new Set(recipeList.flatMap((r) => [...recipeKeys(r)]));

async function swapMeal(planMealId, recipeId) {
  closeSwap();
  const meal = planMeals.find((m) => m.id === planMealId);
  const next = recipes.find((r) => r.id === recipeId);
  if (!meal || !next) return;
  // A swapped-in dinner starts at its own recipe's servings
  const change = meal.servings ? { recipe_id: recipeId, servings: null } : { recipe_id: recipeId };
  const { error } = await sb.from("plan_meals").update(change).eq("id", planMealId);
  if (error) return dbError(error);
  if (activePlan.confirmed_at) {
    const others = planMeals.filter((m) => m.id !== planMealId).map((m) => m.recipes);
    await adjustGrocery(mealRecipe(meal), -1, keysOf([...others, next]));
    await loadGrocery();
    await adjustGrocery(next, 1);
    toast(`Swapped in ${next.title}. Grocery list updated.`);
  }
  await refreshPlan();
}

async function addMeal(recipeId) {
  if (!activePlan) return;
  const recipe = recipes.find((r) => r.id === recipeId);
  const { error } = await sb.from("plan_meals").insert({
    plan_id: activePlan.id,
    recipe_id: recipeId,
    position: planMeals.length,
  });
  if (error) return toast(error.message);
  if (activePlan.confirmed_at && recipe) {
    await adjustGrocery(recipe, 1);
    toast("Added to this week's plan. Grocery list updated.");
  } else {
    toast("Added to this week's plan");
  }
  await refreshPlan();
}

async function removeMeal(id) {
  const meal = planMeals.find((m) => m.id === id);
  const { error } = await sb.from("plan_meals").delete().eq("id", id);
  if (error) return toast(error.message);
  if (activePlan.confirmed_at && meal) {
    const others = planMeals.filter((m) => m.id !== id).map((m) => m.recipes);
    await adjustGrocery(mealRecipe(meal), -1, keysOf(others));
    toast(`Removed ${meal.recipes.title}. Grocery list updated.`);
  }
  await refreshPlan();
}

async function newPlan() {
  const { error } = await sb.from("meal_plans").insert({});
  if (error) return toast(error.message);
  await clearChecked();
  await refreshPlan();
  toast("New plan started");
}

async function confirmPlan() {
  if (!activePlan || !planMeals.length) return;
  const ok = confirm(
    "Confirm this week's plan? The ingredients will be added to the grocery list. " +
    "You can still change the dinners afterward and the list will follow."
  );
  if (!ok) return;

  const items = combineIngredients(planMeals.map(mealRecipe));
  if (items.length) {
    const rows = items.map((i) => ({ plan_id: activePlan.id, name: i.name, quantity: i.quantity }));
    const { error } = await sb.from("grocery_items").insert(rows);
    if (error) return dbError(error);
  }
  const { error } = await sb.from("meal_plans")
    .update({ confirmed_at: new Date().toISOString() })
    .eq("id", activePlan.id);
  if (error) return toast(error.message);

  await refreshPlan();
  toast("Plan confirmed. Grocery list updated.");
}

// ---------- swap menu with recipe preview ----------
// A native <select> can't report which option the pointer is over, so the swap
// list is a small custom menu. Hovering (or tabbing to) a recipe previews it.
// On touch screens, the first tap previews and the "Swap to this" button confirms.
let swapState = null; // { planMealId, previewId }
const touchOnly = () => window.matchMedia("(hover: none)").matches;

function swapCandidates(currentRecipeId) {
  const inPlan = new Set(planMeals.map((m) => m.recipe_id));
  const otherKeys = keysOf(planMeals.filter((m) => m.recipe_id !== currentRecipeId).map((m) => m.recipes));
  return recipes
    .filter((r) => !inPlan.has(r.id))
    .map((r) => ({ r, score: [...recipeKeys(r)].filter((k) => otherKeys.has(k) && !STAPLES.has(k)).length }))
    .sort((a, b) => b.score - a.score || a.r.title.localeCompare(b.r.title))
    .map(({ r }) => r);
}

function openSwap(btn, planMealId) {
  const reopening = swapState?.planMealId === planMealId;
  closeSwap();
  if (reopening) return; // second click on the same button closes it
  const meal = planMeals.find((m) => m.id === planMealId);
  if (!meal) return;
  swapState = { planMealId, previewId: null };

  const opts = swapCandidates(meal.recipe_id);
  const pop = document.createElement("div");
  pop.id = "swap-pop";
  pop.className = "swap-pop";
  pop.innerHTML = `
    <div class="swap-list">
      <input id="swap-search" placeholder="Search recipes" autocomplete="off">
      <div class="swap-options" role="listbox" aria-label="Swap ${esc(meal.recipes.title)} for">
        ${opts.length ? opts.map((r) => `
          <button class="swap-opt" role="option" data-action="swap-pick" data-id="${r.id}">
            <span>${esc(r.title)}</span>
            ${r.minutes ? `<span class="muted">${r.minutes} min</span>` : ""}
          </button>`).join("") : `<p class="muted">Every recipe is already in the plan.</p>`}
      </div>
    </div>
    <div class="swap-preview" id="swap-preview">
      <p class="muted preview-hint">${touchOnly() ? "Tap a recipe to preview it." : "Point at a recipe to preview it here."}</p>
    </div>`;
  document.body.appendChild(pop);
  btn.setAttribute("aria-expanded", "true");

  if (window.innerWidth > 720) {
    const rect = btn.getBoundingClientRect();
    const width = pop.offsetWidth;
    const left = Math.max(8, Math.min(rect.right - width, window.innerWidth - width - 8));
    pop.style.left = `${left + window.scrollX}px`;
    pop.style.top = `${rect.bottom + window.scrollY + 6}px`;
  }

  $("swap-search").oninput = (e) => {
    const q = e.target.value.trim().toLowerCase();
    pop.querySelectorAll(".swap-opt").forEach((o) => {
      o.hidden = q && !o.textContent.toLowerCase().includes(q);
    });
  };
  if (!touchOnly()) $("swap-search").focus();
}

function closeSwap() {
  $("swap-pop")?.remove();
  document.querySelectorAll("[data-action='swap-open'][aria-expanded]").forEach((b) => b.removeAttribute("aria-expanded"));
  swapState = null;
}

function previewSwap(id) {
  if (!swapState || swapState.previewId === id) return;
  const r = recipes.find((x) => x.id === id);
  if (!r) return;
  swapState.previewId = id;
  document.querySelectorAll(".swap-opt").forEach((o) => o.classList.toggle("on", o.dataset.id === id));

  const last = lastHadAt.get(r.id);
  const meta = [
    r.minutes ? `${r.minutes} min` : null,
    `serves ${r.servings}`,
    last ? `last had ${ago(last)}` : "not had yet",
    r.rating ? `${starText(r.rating)}` : null,
  ].filter(Boolean).join(" · ");
  const ings = r.ingredients || [];
  const steps = splitSteps(r.steps);
  $("swap-preview").innerHTML = `
    <div class="preview-head">
      <h3>${esc(r.title)}</h3>
      <button class="primary" data-action="swap-pick" data-id="${r.id}" data-confirm="1">Swap to this</button>
    </div>
    <p class="muted">${meta}</p>
    <div>${(r.tags || []).map((t) => `<span class="tag">${esc(t)}</span>`).join("")}</div>
    ${r.description ? `<p class="desc">${esc(r.description)}</p>` : ""}
    <h4>Ingredients</h4>
    <ul>${ings.length ? ings.map((i) => `<li>${esc(i)}</li>`).join("") : `<li class="muted">No ingredients saved.</li>`}</ul>
    <h4>Steps</h4>
    <ol>${steps.length ? steps.map((s) => `<li>${esc(s)}</li>`).join("") : `<li class="muted">No steps saved.</li>`}</ol>`;
}

function pickSwap(el) {
  if (!swapState) return;
  const id = el.dataset.id;
  // On touch screens a tap on the list only previews; the button in the preview confirms
  if (touchOnly() && !el.dataset.confirm) return previewSwap(id);
  swapMeal(swapState.planMealId, id);
}

// ---------- history ----------
function renderHistory() {
  const el = $("history");
  const weeks = planHistory.filter((p) => p.confirmed_at || (activePlan && p.id === activePlan.id));
  if (!weeks.length) {
    el.innerHTML = `<p class="muted empty">No weeks yet. Once you confirm a plan, its dinners show up here.</p>`;
    return;
  }
  const known = new Set(recipes.map((r) => r.id));
  el.innerHTML = weeks.map((p) => {
    const date = new Date(p.confirmed_at || p.created_at);
    const label = date.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
    const isCurrent = activePlan && p.id === activePlan.id;
    return `
      <div class="card week">
        <div class="week-head">
          <h3>Week of ${esc(label)}</h3>
          <span class="muted">${ago(date)}</span>
          ${isCurrent ? `<span class="pill">Current plan</span>` : ""}
          ${p.confirmed_at ? "" : `<span class="pill quiet">Not confirmed yet</span>`}
        </div>
        <ul class="week-meals">
          ${p.meals.map((m) => known.has(m.recipe_id)
            ? `<li><button class="link" data-action="open" data-id="${m.recipe_id}">${esc(m.recipes.title)}</button></li>`
            : `<li>${esc(m.recipes.title)}</li>`).join("")}
        </ul>
      </div>`;
  }).join("");
}

// ---------- grocery list ----------
function visibleGrocery() {
  return groceryRows.filter((g) => g.plan_id === null || (activePlan && g.plan_id === activePlan.id));
}

// Store sections. Rules are checked top to bottom, so the first match wins.
// Matching is by keyword on the item's name, so anything unmatched lands in "Other".
const CATEGORY_ORDER = [
  "Produce", "Meat, fish & tofu", "Dairy & eggs", "Bakery", "Pantry & canned",
  "Spices & seasonings", "Frozen", "Other",
];
const CATEGORY_RULES = [
  ["Frozen", /\bfrozen\b/],
  ["Produce", /\b(bell peppers?|jalape?nos?|green beans?|snap peas?)\b/],
  ["Spices & seasonings", /\b(salt|pepper|peppercorns?|cumin|paprika|oregano|cinnamon|nutmeg|powder|dried|seasonings?|spices?|flakes?|cayenne|thyme|rosemary|bay leaves?|vanilla|extract|curry|sage)\b/],
  ["Pantry & canned", /\b(rice|pasta|spaghetti|penne|noodles?|quinoa|oats?|flour|sugar|oil|vinegar|sauces?|broth|stock|cans?|beans?|lentils?|chickpeas?|soup|honey|syrup|cereal|peanut butter|jam|jelly|salsa|paste|coconut milk|breadcrumbs?|panko|nuts?|almonds?|walnuts?|crackers?|mustard|ketchup|mayo|mayonnaise|couscous|stuffing)\b/],
  ["Meat, fish & tofu", /\b(chicken|beef|pork|turkey|sausages?|bacon|ham|steaks?|ground|fish|salmon|shrimp|tuna|cod|tilapia|lamb|meat|rotisserie|prosciutto|pepperoni|chorizo|tofu)\b/],
  ["Dairy & eggs", /\b(milk|cheese|butter|cream|yogh?urt|eggs?|sour cream|mozzarella|parmesan|cheddar|feta|ricotta|half and half)\b/],
  ["Bakery", /\b(bread|buns?|rolls?|tortillas?|pitas?|naan|bagels?|wraps?|baguettes?)\b/],
  ["Produce", /\b(onions?|garlic|tomato(es)?|potato(es)?|carrots?|celery|lettuce|spinach|kale|broccoli|cabbage|zucchini|squash|cucumbers?|mushrooms?|corn|peas?|cilantro|parsley|basil|mint|scallions?|ginger|avocados?|lemons?|limes?|apples?|bananas?|berry|berries|oranges?|grapes?|fruits?|vegetables?|greens|asparagus|eggplants?|radish|leeks?|shallots?|chives?|dill|herbs?|strawberr(y|ies)|blueberr(y|ies)|raspberr(y|ies)|mangos?|pineapples?|peach(es)?|pears?|cauliflower|sweet potato(es)?|yams?|beets?|brussels sprouts|peppers?|chil(i|e)s?)\b/],
];

function categoryOf(text) {
  const n = text.toLowerCase();
  const hit = CATEGORY_RULES.find(([, re]) => re.test(n));
  return hit ? hit[0] : "Other";
}
// Sorted by name; a quantity in cans still puts "1 can tomatoes" in Pantry & canned
const itemCategory = (g) => {
  if (g.category) return g.category;
  const { name, quantity } = itemParts(g);
  const byName = categoryOf(name);
  return /\bcans?\b/.test(quantity) && byName !== "Frozen" ? "Pantry & canned" : byName;
};

function renderGrocery() {
  const all = visibleGrocery();
  const items = all.filter((g) => !g.checked_at);
  const checked = all.filter((g) => g.checked_at).sort((a, b) => a.checked_at.localeCompare(b.checked_at));
  const row = (g) => {
    const { name, quantity } = itemParts(g);
    const current = itemCategory(g);
    return `
    <div class="item">
      <input type="checkbox" data-action="check-item" data-id="${g.id}" aria-label="Check off ${esc(name)}">
      <button class="item-name" data-action="item-info" data-id="${g.id}" title="Edit">
        <span class="item-title">${esc(name)}</span>
        ${quantity ? `<span class="item-qty">${esc(quantity)}</span>` : ""}
      </button>
      <select class="cat-pick" data-action="set-category" data-id="${g.id}" aria-label="Section">
        ${CATEGORY_ORDER.map((c) => `<option ${c === current ? "selected" : ""}>${c}</option>`).join("")}
      </select>
    </div>`;
  };

  let html = "";
  if (activePlan && !activePlan.confirmed_at) {
    html += `<p class="muted">Confirm this week's plan to add its ingredients here.</p>`;
  }
  const groups = new Map(CATEGORY_ORDER.map((c) => [c, []]));
  items.forEach((g) => (groups.get(itemCategory(g)) || groups.get("Other")).push(g));
  CATEGORY_ORDER.forEach((cat) => {
    const list = groups.get(cat);
    list.sort((a, b) => itemParts(a).name.localeCompare(itemParts(b).name));
    if (list.length) {
      html += `<div class="card"><p class="group-title">${esc(cat)}</p>${list.map(row).join("")}</div>`;
    }
  });
  if (!items.length) {
    html += checked.length
      ? `<p class="muted empty">Everything's checked off.</p>`
      : `<p class="muted empty">Nothing on the list yet.</p>`;
  }
  if (checked.length) {
    html += `<div class="card checked-card"><p class="group-title">Checked off (${checked.length})</p>
      ${checked.map((g) => {
        const { name, quantity } = itemParts(g);
        return `
        <div class="item checked">
          <input type="checkbox" checked data-action="check-item" data-id="${g.id}" aria-label="Put ${esc(name)} back on the list">
          <button class="item-name" data-action="item-info" data-id="${g.id}" title="Edit">
            <span class="item-title">${esc(name)}</span>
            ${quantity ? `<span class="item-qty">${esc(quantity)}</span>` : ""}
          </button>
        </div>`;
      }).join("")}
      <p class="muted small">Untick to put an item back. This section clears when you start a new weekly plan.</p>
    </div>`;
  }
  if (all.length) {
    html += `<p class="muted hint">Tap an item to change its name or quantity, or to remove it.</p>`;
  }
  $("grocery-list").innerHTML = html;
}

async function addManualItem(e) {
  e.preventDefault();
  let name = $("g-new").value.trim();
  let quantity = $("g-qty").value.trim();
  if (!name) return;
  // "1 can beans" typed in the item box is split into "beans" and "1 can"
  if (!quantity && /^\d[\d\/. ]*\s/.test(name)) ({ name, quantity } = splitLine(name));
  const { error } = await sb.from("grocery_items").insert({ name, quantity });
  if (error) return dbError(error);
  $("g-new").value = "";
  $("g-qty").value = "";
  $("g-new").focus();
  await loadGrocery();
  renderGrocery();
}

// Opens the edit box for an item, with which of this week's dinners use it
function showItemInfo(id) {
  const item = groceryRows.find((g) => g.id === id);
  if (!item) return;
  const { name, quantity } = itemParts(item);
  $("item-form").dataset.id = id;
  $("i-name").value = name;
  $("i-qty").value = quantity;

  const key = cleanName(name);
  const uses = key
    ? planMeals
        .map((m) => ({
          title: m.recipes.title,
          lines: (m.recipes.ingredients || []).filter((l) => parseIngredient(l).key === key),
        }))
        .filter((u) => u.lines.length)
    : [];
  $("i-list").innerHTML = uses.length
    ? uses.map((u) => `
        <li>
          <strong>${esc(u.title)}</strong><br>
          <span class="muted">${u.lines.map((l) => esc(l)).join("; ")}</span>
        </li>`).join("")
    : `<li class="muted">Not used in this week's dinners. It was added by hand or came from an older plan.</li>`;
  $("item-dialog").showModal();
}

async function saveItem(e) {
  e.preventDefault();
  const id = $("item-form").dataset.id;
  const name = $("i-name").value.trim();
  if (!name) return;
  const { error } = await sb.from("grocery_items")
    .update({ name, quantity: $("i-qty").value.trim() }).eq("id", id);
  if (error) return dbError(error);
  $("item-dialog").close();
  await loadGrocery();
  renderGrocery();
  toast("Item updated");
}

// Moves an item to a different store section (saved for the whole household)
async function setCategory(id, category) {
  const { error } = await sb.from("grocery_items").update({ category }).eq("id", id);
  if (error) return toast(error.message);
  await loadGrocery();
  renderGrocery();
}

// Checking an item moves it to the "Checked off" section; unchecking moves it back.
// The list updates straight away, and goes back if the save fails.
async function checkItem(id, on) {
  const item = groceryRows.find((g) => g.id === id);
  if (!item) return;
  const before = item.checked_at;
  item.checked_at = on ? new Date().toISOString() : null;
  renderGrocery();
  const { error } = await sb.from("grocery_items").update({ checked_at: item.checked_at }).eq("id", id);
  if (error) {
    item.checked_at = before;
    renderGrocery();
    dbError(error);
  }
}

async function deleteItem(id) {
  const { error } = await sb.from("grocery_items").delete().eq("id", id);
  if (error) return toast(error.message);
  await loadGrocery();
  renderGrocery();
}

// ---------- event delegation ----------
document.addEventListener("click", async (e) => {
  if (swapState && !e.target.closest("#swap-pop, [data-action='swap-open']")) closeSwap();
  const el = e.target.closest("[data-action]");
  if (!el) return;
  const id = el.dataset.id;
  switch (el.dataset.action) {
    case "open": return openRecipe(id, el.dataset.from === "plan", el.dataset.meal || null);
    case "edit-recipe": return editRecipe(id);
    case "add-meal": return addMeal(id);
    case "add-meal-from-picker": {
      const pick = $("plan-pick")?.value;
      if (pick) addMeal(pick);
      else toast("Choose a dinner first");
      return;
    }
    case "remove-meal": return removeMeal(id);
    case "swap-open": return openSwap(el, id);
    case "swap-pick": return pickSwap(el);
    case "new-plan": return newPlan();
    case "confirm-plan": return confirmPlan();
    case "delete-recipe": return deleteRecipe(id);
    case "toggle-fav": return toggleFavorite(id);
    case "generate-plan": return generatePlan();
    case "item-info": return showItemInfo(id);
  }
});

// Swap menu previews follow the mouse and the keyboard
const previewFrom = (e) => {
  if (touchOnly()) return;
  const opt = e.target.closest?.(".swap-opt");
  if (opt) previewSwap(opt.dataset.id);
};
document.addEventListener("mouseover", previewFrom);
document.addEventListener("focusin", previewFrom);
document.addEventListener("keydown", (e) => {
  if (!swapState) return;
  if (e.key === "Escape") return closeSwap();
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    const opts = [...document.querySelectorAll(".swap-opt:not([hidden])")];
    if (!opts.length) return;
    e.preventDefault();
    const i = opts.indexOf(document.activeElement);
    const next = e.key === "ArrowDown" ? Math.min(i + 1, opts.length - 1) : Math.max(i - 1, 0);
    opts[next].focus();
  }
});
window.addEventListener("resize", () => swapState && closeSwap());

document.addEventListener("change", (e) => {
  const el = e.target.closest("[data-action='check-item']");
  if (el) checkItem(el.dataset.id, el.checked);

  if (e.target.matches?.("[data-action='set-day']")) {
    setDay(e.target.dataset.id, e.target.value);
  }

  if (e.target.matches?.("[data-action='set-category']")) {
    setCategory(e.target.dataset.id, e.target.value);
  }
});

// Reload shared data when the app comes back into view (e.g. switching from another device's changes)
let lastRefresh = 0;
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState !== "visible" || !user) return;
  if (Date.now() - lastRefresh < 3000) return; // avoid repeat reloads when flicking between apps
  lastRefresh = Date.now();
  loadAll();
});

init();

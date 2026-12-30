import { createClient } from "@supabase/supabase-js";
import { Viewer } from "@photo-sphere-viewer/core";
import { MarkersPlugin } from "@photo-sphere-viewer/markers-plugin";
import * as exifr from "exifr";

const cfg = window.SITE360 || {};
const $ = (s, el = document) => el.querySelector(s);
const app = $("#app"), nav = $("#nav");
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const BUCKET = "panos", MAX_W = 5760, THUMB_W = 800;

function toast(msg, ms = 3000) {
  const t = $("#toast"); t.textContent = msg; t.classList.remove("hidden");
  clearTimeout(toast._t); toast._t = setTimeout(() => t.classList.add("hidden"), ms);
}

if (!cfg.url || !cfg.anonKey) {
  app.innerHTML = `<div class="center"><div class="card"><h2>Almost ready</h2><p class="muted">Add the Supabase Project URL and anon key to <b>config.js</b>.</p></div></div>`;
  throw new Error("Site360: config.js is empty");
}

const sb = createClient(cfg.url, cfg.anonKey);
let me = null;            // { id, email, role }
let share = null;          // secret token when the page was opened with a view-only share link
const canEdit = () => !share && me && (me.role === "editor" || me.role === "owner");
const shareUrl = t => `${location.origin}${location.pathname}#/share/${t}`;

// ---------- signed URL cache ----------
const urlCache = new Map();
async function signed(paths) {
  const now = Date.now(), need = paths.filter(p => p && !(urlCache.get(p)?.exp > now + 60000));
  if (need.length) {
    const { data, error } = await sb.storage.from(BUCKET).createSignedUrls(need, 3600);
    if (error) throw error;
    data.forEach(d => d.signedUrl && urlCache.set(d.path, { url: d.signedUrl, exp: now + 3600000 }));
  }
  return Object.fromEntries(paths.map(p => [p, urlCache.get(p)?.url]));
}

// ---------- auth ----------
async function loadMe() {
  const { data: { session } } = await sb.auth.getSession();
  if (!session) { me = null; return; }
  const { data, error } = await sb.from("profiles").select("id,email,role").eq("id", session.user.id).single();
  me = error ? { id: session.user.id, email: session.user.email, role: "pending" } : data;
}

document.addEventListener("click", e => { if (e.target.id === "gchange") { e.preventDefault(); localStorage.removeItem("site360.guest"); route(); } });
function renderNav() {
  if (share) { nav.innerHTML = `<span class="badge">View only</span>${guestEmail() ? `<span class="who">${esc(guestEmail())} · <a href="#" id="gchange">change</a></span>` : ""}${me ? `<a class="btn ghost small" href="#/">My sites</a>` : `<a class="btn ghost small" href="#/">Team sign in</a>`}`; return; }
  if (!me) { nav.innerHTML = ""; return; }
  nav.innerHTML = `
    ${me.role === "owner" ? `<a class="btn ghost small" href="#/admin">People</a>` : ""}
    <span class="who">${esc(me.email)} · ${me.role}</span>
    <button class="btn ghost small" id="logout">Log out</button>`;
  $("#logout").onclick = async () => { await sb.auth.signOut(); location.hash = "#/"; boot(); };
}

function renderLogin(msg = "") {
  app.innerHTML = `
  <div class="auth"><div class="card">
    <h1>Site360</h1><p class="muted">Our team's 360° site visits. Log in to view.</p>
    <label>Email</label><input id="em" type="email" autocomplete="email">
    <label>Password</label><input id="pw" type="password" autocomplete="current-password" minlength="6">
    <div class="row"><button class="btn" id="in">Log in</button><button class="btn ghost" id="up">Create account</button></div>
    <div class="err" id="er">${esc(msg)}</div>
    <p class="muted" style="font-size:13px;margin-bottom:0">New accounts wait for approval before they can see anything.</p>
  </div></div>`;
  const go = async signup => {
    const email = $("#em").value.trim(), password = $("#pw").value;
    if (!email || password.length < 6) { $("#er").textContent = "Enter your email and a password of at least 6 characters."; return; }
    $("#er").textContent = "…";
    const r = signup ? await sb.auth.signUp({ email, password }) : await sb.auth.signInWithPassword({ email, password });
    if (r.error) { $("#er").textContent = r.error.message; return; }
    if (signup && !r.data.session) { $("#er").textContent = "Account created. Check your email to confirm, then log in."; return; }
    boot();
  };
  $("#in").onclick = () => go(false);
  $("#up").onclick = () => go(true);
  $("#pw").onkeydown = e => { if (e.key === "Enter") go(false); };
}

function renderPending() {
  app.innerHTML = `<div class="center"><div class="card" style="max-width:420px">
    <h2>Waiting for approval</h2>
    <p class="muted">You're signed in as <b>${esc(me.email)}</b>. The owner needs to approve your account before you can see the site visits.</p>
    <button class="btn ghost" id="re">Check again</button></div></div>`;
  $("#re").onclick = boot;
}

// ---------- sites list ----------
async function renderSites() {
  app.innerHTML = `<div class="page"><h1>Site visits</h1>
    ${canEdit() ? `<div class="card newsite">
      <div><label>New site visit</label><input id="sn" placeholder="e.g. Bandar Wakaf – plot A"></div>
      <div><label>Visit date</label><input id="sd" type="date" value="${new Date().toISOString().slice(0, 10)}"></div>
      <button class="btn" id="sadd">+ Add</button></div>` : ""}
    <div class="sites" id="sites"><div class="muted">Loading…</div></div></div>`;
  if (canEdit()) $("#sadd").onclick = async () => {
    const name = $("#sn").value.trim(); if (!name) return toast("Give the site a name");
    const { data, error } = await sb.from("sites").insert({ name, visit_date: $("#sd").value || null }).select().single();
    if (error) return toast(error.message);
    location.hash = `#/site/${data.id}`;
  };
  const [{ data: sites, error }, { data: photos }] = await Promise.all([
    sb.from("sites").select("id,name,visit_date").order("visit_date", { ascending: false, nullsFirst: false }).order("created_at", { ascending: false }),
    sb.from("photos").select("site_id,thumb_path,created_at").order("created_at"),
  ]);
  if (error) { $("#sites").innerHTML = `<div class="err">${esc(error.message)}</div>`; return; }
  if (!sites.length) { $("#sites").innerHTML = `<p class="muted">No site visits yet.${canEdit() ? " Add one above." : ""}</p>`; return; }
  const by = {}; (photos || []).forEach(p => (by[p.site_id] ||= []).push(p));
  const firsts = sites.map(s => by[s.id]?.[0]?.thumb_path).filter(Boolean);
  const urls = firsts.length ? await signed(firsts).catch(() => ({})) : {};
  $("#sites").innerHTML = sites.map(s => {
    const list = by[s.id] || [], th = list[0] && urls[list[0].thumb_path];
    return `<a class="site" href="#/site/${s.id}"><div class="ph" ${th ? `style="background-image:url('${th}')"` : ""}></div>
      <div class="meta"><b>${esc(s.name)}</b><span>${s.visit_date ? new Date(s.visit_date).toLocaleDateString() : ""} · ${list.length} photo${list.length === 1 ? "" : "s"}</span></div></a>`;
  }).join("");
}

// ---------- site page ----------
let map, markers = new Map(), photos = [], site = null, placingId = null, selectedId = null;

let thumbUrls = {};
const ARROW = `<svg class="a" viewBox="0 0 40 40"><path d="M20 1.5Q21.6 1.5 22.7 3.4L26.9 10Q28 12 25.6 12H14.4Q12 12 13.1 10L17.3 3.4Q18.4 1.5 20 1.5Z"/></svg>`;
function pinIcon(p) {
  const n = photos.indexOf(p) + 1;
  return L.divIcon({ className: "", iconSize: [40, 40], iconAnchor: [20, 20],
    html: `<div class="pin ${p.id === selectedId ? "sel" : ""}" data-id="${p.id}"><div class="rot" style="transform:rotate(${p.heading || 0}deg)">${ARROW}</div><div class="c">${n}</div></div>` });
}
// highlight a photo on the map and in the list together
function hl(id, on) {
  markers.get(id)?.getElement()?.querySelector(".pin")?.classList.toggle("hl", on);
  if (on) markers.get(id)?.setZIndexOffset(1000); else markers.get(id)?.setZIndexOffset(0);
  const el = document.querySelector(`.ph-item[data-id="${id}"]`);
  el?.classList.toggle("hl", on);
  return el;
}

async function renderSite(id) {
  app.innerHTML = `<div class="sitewrap" id="sw">
    <div class="mapbox"><div id="map"></div>
      <div class="search"><input id="q" placeholder="Search a place…"><button class="btn small" id="qgo">Go</button></div>
      <div id="banner" class="banner hidden"></div></div>
    <aside class="side"><div class="resizer" id="rsz" title="Drag to resize"></div>
      <div class="hd">${share ? "" : `<a href="#/" class="muted" style="font-size:13px">← All sites</a>`}<h2 id="sname">…</h2><small id="sinfo"></small>
        ${canEdit() ? `<div class="row"><label class="btn small" style="margin:0">+ Upload 360 photos<input id="file" type="file" accept="image/jpeg,image/png" multiple hidden></label>
        ${me?.role === "owner" ? `<button class="btn ghost small" id="sshare">🔗 Share link</button>` : ""}
        <button class="btn danger small" id="sdel">Delete site</button></div>` : ""}</div>
      <div class="prog" id="prog"></div>
      <div class="gallery" id="gal"></div>
    </aside></div>`;

  // resizable side panel (width remembered on this device)
  const sw = $("#sw"), saved = +localStorage.getItem("site360.side");
  if (saved) sw.style.setProperty("--side", saved + "px");
  $("#rsz").addEventListener("pointerdown", e => {
    e.preventDefault(); sw.classList.add("resizing"); e.target.setPointerCapture(e.pointerId);
    const move = ev => {
      const w = Math.round(Math.min(Math.max(sw.getBoundingClientRect().right - ev.clientX, 260), sw.clientWidth * 0.7));
      sw.style.setProperty("--side", w + "px"); map?.invalidateSize();
    };
    const up = () => { sw.classList.remove("resizing"); e.target.removeEventListener("pointermove", move);
      localStorage.setItem("site360.side", parseInt(sw.style.getPropertyValue("--side")) || 340); map?.invalidateSize(); };
    e.target.addEventListener("pointermove", move); e.target.addEventListener("pointerup", up, { once: true });
  });

  const { data: s, error } = share ? await sharedSite() : await sb.from("sites").select("*").eq("id", id).single();
  if (error || !s) { app.innerHTML = `<div class="center"><div class="card" style="max-width:420px">${share ? "This share link is turned off or wrong. Ask the owner for a new link." : esc(error?.message || "Not found")}</div></div>`; return; }
  site = s;
  $("#sname").textContent = s.name;

  map = L.map("map", { zoomControl: true, maxZoom: 21 });
  const sat = L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}", { maxNativeZoom: 19, maxZoom: 21, attribution: "Imagery © Esri" });
  const labels = L.tileLayer("https://services.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}", { maxNativeZoom: 19, maxZoom: 21 });
  const street = L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", { maxNativeZoom: 19, maxZoom: 21, attribution: "© OpenStreetMap" });
  sat.addTo(map); labels.addTo(map);
  L.control.layers({ "Satellite": sat, "Street map": street }, { "Place names": labels }, { position: "bottomleft" }).addTo(map);
  map.setView([3.139, 101.687], 11);
  markers = new Map(); placingId = null; selectedId = null;

  // search
  const search = async () => {
    const q = $("#q").value.trim(); if (!q) return;
    try {
      const r = await (await fetch(`https://nominatim.openstreetmap.org/search?format=json&limit=1&q=${encodeURIComponent(q)}`)).json();
      if (r[0]) map.flyTo([+r[0].lat, +r[0].lon], 18); else toast("Place not found");
    } catch { toast("Search failed"); }
  };
  $("#qgo").onclick = search; $("#q").onkeydown = e => { if (e.key === "Enter") search(); };

  // drop from gallery
  const mapEl = $("#map");
  if (canEdit()) {
    mapEl.addEventListener("dragover", e => { e.preventDefault(); e.dataTransfer.dropEffect = "move"; });
    mapEl.addEventListener("drop", e => {
      e.preventDefault(); const pid = e.dataTransfer.getData("text/plain"); if (!pid) return;
      setLocation(pid, map.mouseEventToLatLng(e));
    });
    map.on("click", e => { if (placingId) { setLocation(placingId, e.latlng); stopPlacing(); } });
    $("#file").onchange = e => upload([...e.target.files]).finally(() => (e.target.value = ""));
    $("#sdel").onclick = deleteSite;
    if ($("#sshare")) $("#sshare").onclick = shareDialog;
  }
  await loadPhotos(true);
  listenLive(id);
}

// live updates: when anyone changes a photo of this site, every open page redraws
let live = null, liveT = 0;
function listenLive(siteId) {
  if (live) { sb.removeChannel(live); live = null; }
  if (!sb.channel || share) return;
  live = sb.channel("photos-" + siteId)
    .on("postgres_changes", { event: "*", schema: "public", table: "photos" }, ev => {
      const sid = ev.new?.site_id || ev.old?.site_id;
      if (sid && sid !== siteId) return;
      if (!sid && !photos.some(p => p.id === ev.old?.id)) return;
      clearTimeout(liveT); liveT = setTimeout(applyLive, 400);
    }).subscribe();
}
async function applyLive() {
  if (!site || !map) return;
  await loadPhotos(false);
  if (viewing) {
    const v = photos.find(p => p.id === viewing.id);
    if (!v) { closeViewer(); toast("This photo was deleted"); return; }
    viewing = v; $("#v-name").textContent = v.title || "360 photo"; $("#v-note").textContent = v.note || "";
    $("#e-north") && ($("#e-north").textContent = `${Math.round(v.heading || 0)}°`);
    refreshNav();
  }
}

// order photos by when they were taken: photo time, else the time in the camera file name (DJI: _YYYYMMDD_HHMMSS_), else upload time
function shotTime(p) {
  if (p.taken_at) return Date.parse(p.taken_at);
  const m = /(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})/.exec(p.title || "");
  if (m) return new Date(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime();
  return Date.parse(p.created_at) || 0;
}
// view-only share link: the database hands out one site and its photos for a valid token
let sharedCache = null;
async function sharedData() {
  const { data, error } = await sb.rpc("shared_site", { t: share, e: guestEmail() });
  sharedCache = data; return { data, error };
}
// guests on a share link give their email once (kept on this device); the owner sees it in the visitor log
const guestEmail = () => localStorage.getItem("site360.guest") || "";
function renderGuestGate(msg = "") {
  app.innerHTML = `<div class="center"><form class="card" id="gform" style="width:min(420px,100%)">
    <h2 style="margin-top:0">View this site</h2>
    <p class="muted">Enter your email to view. This is view only: you can look around but not change anything.</p>
    <label>Your email <input id="gmail" type="email" required autocomplete="email" placeholder="name@company.com"></label>
    <button class="btn" style="margin-top:12px;width:100%">View site</button>
    <p class="muted" style="font-size:12px;margin-bottom:0">Your email and the photos you open are shared with the site owner.</p>
    ${msg ? `<div class="err">${esc(msg)}</div>` : ""}</form></div>`;
  $("#gform").onsubmit = e => {
    e.preventDefault(); const v = $("#gmail").value.trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v)) return renderGuestGate("Please enter a valid email.");
    localStorage.setItem("site360.guest", v); renderNav(); renderSite(null);
  };
}
async function sharedSite() { const { data, error } = await sharedData(); return { data: data?.site || null, error }; }
async function sharedPhotos() {
  const d = sharedCache || (await sharedData()).data; sharedCache = null;
  return { data: d?.photos || [], error: null };
}
function shareDialog() {
  const old = $("#sharedlg"); if (old) old.remove();
  const box = document.createElement("div"); box.id = "sharedlg"; box.className = "modal";
  const draw = () => {
    const t = site.share_token;
    box.innerHTML = `<div class="card"><h3 style="margin-top:0">Share "${esc(site.name)}"</h3>
      ${t ? `<p class="muted">Anyone with this link can <b>view</b> this site: map, list and 360 photos. They cannot move, edit, upload or delete anything, and they cannot see your other sites.</p>
        <input id="shurl" readonly value="${shareUrl(t)}">
        <div class="row"><button class="btn small" id="shcopy">Copy link</button><button class="btn ghost small" id="shnew">Make a new link</button><button class="btn danger small" id="shoff">Turn off link</button><button class="btn ghost small" id="shclose">Close</button></div>
        <small class="muted">"Make a new link" and "Turn off link" stop the old link from working.</small>`
      : `<p class="muted">Make a view-only link for this site. People who open it can look around but cannot change anything. No login needed.</p>
        <div class="row"><button class="btn small" id="shon">Create link</button><button class="btn ghost small" id="shclose">Close</button></div>`}</div>`;
    const set = async v => {
      const { error } = await sb.from("sites").update({ share_token: v }).eq("id", site.id);
      if (error) return toast(/share_token/.test(error.message) ? "One-time setup needed: run the share-link SQL in Supabase (see SETUP.md)" : error.message, 6000);
      site.share_token = v; draw(); toast(v ? "Link ready" : "Link turned off");
    };
    box.querySelector("#shclose").onclick = () => box.remove();
    box.querySelector("#shon") && (box.querySelector("#shon").onclick = () => set(crypto.randomUUID()));
    box.querySelector("#shnew") && (box.querySelector("#shnew").onclick = () => confirm("Make a new link? The old link will stop working.") && set(crypto.randomUUID()));
    box.querySelector("#shoff") && (box.querySelector("#shoff").onclick = () => confirm("Turn off the link? People using it will lose access.") && set(null));
    box.querySelector("#shcopy") && (box.querySelector("#shcopy").onclick = async () => { const i = box.querySelector("#shurl"); i.select();
      try { await navigator.clipboard.writeText(i.value); } catch { document.execCommand("copy"); } toast("Link copied"); });
  };
  draw(); box.onclick = e => { if (e.target === box) box.remove(); }; document.body.appendChild(box);
}
async function loadPhotos(fit) {
  const { data, error } = share ? await sharedPhotos() : await sb.from("photos").select("*").eq("site_id", site.id).order("created_at");
  if (error) return toast(error.message);
  photos = data.sort((a, b) => shotTime(a) - shotTime(b));
  $("#sinfo").textContent = `${site.visit_date ? new Date(site.visit_date).toLocaleDateString() + " · " : ""}${photos.length} photo${photos.length === 1 ? "" : "s"} · ${photos.filter(p => p.lat != null).length} on map`;
  drawPins(fit);
  await drawGallery();
  // deep link from Freedome Planner: site360/?photo=<id>#/site/<id> or #/share/<token> opens that photo once
  const want = new URLSearchParams(location.search).get("photo");
  if (want && photos.some(p => p.id === want)) { history.replaceState(null, "", location.pathname + location.hash); openViewer(want); }
}

function drawPins(fit) {
  markers.forEach(m => m.remove()); markers.clear();
  const pts = [];
  photos.filter(p => p.lat != null).forEach(p => {
    const m = L.marker([p.lat, p.lng], { icon: pinIcon(p), draggable: canEdit() }).addTo(map);
    m.on("click", () => openViewer(p.id));
    m.bindTooltip(() => `<img src="${thumbUrls[p.thumb_path] || ""}" alt=""><span><b>${photos.indexOf(p) + 1}</b> ${esc(p.title || "")}</span>`,
      { direction: "top", offset: [0, -20], className: "thumbtip", opacity: 1 });
    m.on("mouseover", () => hl(p.id, true)?.scrollIntoView({ block: "nearest", behavior: "smooth" }));
    m.on("mouseout", () => hl(p.id, false));
    m.on("dragend", () => setLocation(p.id, m.getLatLng(), true));
    markers.set(p.id, m); pts.push([p.lat, p.lng]);
  });
  if (fit && pts.length) map.fitBounds(pts, { padding: [60, 60], maxZoom: 19 });
}

async function drawGallery() {
  const gal = $("#gal");
  if (!photos.length) { gal.innerHTML = `<p class="muted" style="padding:6px">No photos yet.${canEdit() ? " Upload your 360 JPGs above." : ""}</p>`; return; }
  const urls = await signed(photos.map(p => p.thumb_path)).catch(() => ({}));
  thumbUrls = urls;
  gal.innerHTML = photos.map((p, i) => `
    <div class="ph-item ${canEdit() ? "drag" : ""} ${p.id === selectedId ? "sel" : ""}" data-id="${p.id}" ${canEdit() ? 'draggable="true"' : ""}>
      <div class="th"><img src="${urls[p.thumb_path] || ""}" alt="" draggable="false"><span class="num ${p.lat == null ? "off" : ""}">${i + 1}</span></div>
      <div><b>${esc(p.title || `Photo ${i + 1}`)}</b>
      ${p.lat != null ? `<small>📍 on map</small>` : `<small class="no">${canEdit() ? "Drag onto the map, or tap to place" : "Not placed yet"}</small>`}
      ${canEdit() && p.lat != null ? ` <small><a href="#" data-move="${p.id}">move</a> · <a href="#" data-unpin="${p.id}">remove from map</a></small>` : ""}</div></div>`).join("");
  gal.querySelectorAll(".ph-item").forEach(el => {
    const id = el.dataset.id, p = photos.find(x => x.id === id);
    el.addEventListener("dragstart", e => { e.dataTransfer.setData("text/plain", id); $("#map").parentElement.insertAdjacentHTML("beforeend", `<div class="drop-hint" id="dh">Drop here to pin</div>`); });
    el.addEventListener("dragend", () => $("#dh")?.remove());
    el.addEventListener("mouseenter", () => hl(id, true));
    el.addEventListener("mouseleave", () => hl(id, false));
    el.onclick = e => {
      if (e.target.dataset.move) { e.preventDefault(); return startPlacing(e.target.dataset.move); }
      if (e.target.dataset.unpin) { e.preventDefault(); return unpin(e.target.dataset.unpin); }
      if (p.lat == null && canEdit()) return startPlacing(id);
      select(id); if (p.lat != null) map.flyTo([p.lat, p.lng], Math.max(map.getZoom(), 18));
      openViewer(id);
    };
  });
}

function select(id) {
  selectedId = id;
  photos.forEach(p => markers.get(p.id)?.setIcon(pinIcon(p)));
  document.querySelectorAll(".ph-item").forEach(el => el.classList.toggle("sel", el.dataset.id === id));
}
function startPlacing(id) {
  placingId = id; $("#sw").classList.add("placing");
  const b = $("#banner"); b.textContent = "Tap the map where this photo was taken  ·  Esc to cancel"; b.classList.remove("hidden");
  document.onkeydown = e => { if (e.key === "Escape") stopPlacing(); };
}
function stopPlacing() { placingId = null; $("#sw")?.classList.remove("placing"); $("#banner")?.classList.add("hidden"); document.onkeydown = null; }

async function setLocation(id, ll, quiet) {
  const { error } = await sb.from("photos").update({ lat: ll.lat, lng: ll.lng }).eq("id", id);
  if (error) return toast(error.message);
  const p = photos.find(x => x.id === id); Object.assign(p, { lat: ll.lat, lng: ll.lng });
  if (!quiet) toast("Pinned on the map");
  drawPins(false); drawGallery();
  $("#sinfo").textContent = $("#sinfo").textContent.replace(/\d+ on map/, `${photos.filter(p => p.lat != null).length} on map`);
}

async function unpin(id) {
  const { error } = await sb.from("photos").update({ lat: null, lng: null }).eq("id", id);
  if (error) return toast(error.message);
  const p = photos.find(x => x.id === id); Object.assign(p, { lat: null, lng: null });
  toast("Removed from the map. The photo is still in the list.");
  drawPins(false); drawGallery();
  $("#sinfo").textContent = $("#sinfo").textContent.replace(/\d+ on map/, `${photos.filter(p => p.lat != null).length} on map`);
}

// ---------- upload ----------
const canvasBlob = (c, q) => new Promise(r => c.toBlob(r, "image/jpeg", q));
async function resize(bmp, w) {
  const h = Math.round(w * bmp.height / bmp.width), c = document.createElement("canvas");
  c.width = w; c.height = h; c.getContext("2d").drawImage(bmp, 0, 0, w, h);
  const b = await canvasBlob(c, w > 1000 ? 0.85 : 0.75); c.width = c.height = 0; return { blob: b, w, h };
}
async function upload(files) {
  const prog = $("#prog"); let done = 0, placed = 0;
  for (const f of files) {
    prog.textContent = `Uploading ${done + 1} of ${files.length}: ${f.name}…`;
    try {
      const bmp = await createImageBitmap(f);
      const ratio = bmp.width / bmp.height;
      if (Math.abs(ratio - 2) > 0.1) toast(`${f.name} is not 2:1, so it may not be a 360 photo. Uploading anyway.`, 5000);
      const full = await resize(bmp, Math.min(MAX_W, bmp.width)), thumb = await resize(bmp, THUMB_W); bmp.close();
      let gps = null, taken = null;
      try { gps = await exifr.gps(f); } catch {}
      try { const x = await exifr.parse(f, ["DateTimeOriginal"]); taken = x?.DateTimeOriginal || null; } catch {}
      const id = crypto.randomUUID(), path = `${site.id}/${id}.jpg`, tpath = `${site.id}/${id}_t.jpg`;
      for (const [p, b] of [[path, full.blob], [tpath, thumb.blob]]) {
        const { error } = await sb.storage.from(BUCKET).upload(p, b, { contentType: "image/jpeg" });
        if (error) throw error;
      }
      const row = { id, site_id: site.id, path, thumb_path: tpath, title: f.name.replace(/\.[^.]+$/, ""), width: full.w, height: full.h,
        taken_at: taken instanceof Date ? taken.toISOString() : null,
        lat: gps?.latitude ?? null, lng: gps?.longitude ?? null };
      if (row.lat != null) placed++;
      const { error } = await sb.from("photos").insert(row);
      if (error) { await sb.storage.from(BUCKET).remove([path, tpath]); throw error; }
      done++;
    } catch (e) { toast(`${f.name}: ${e.message || e}`, 6000); }
  }
  prog.textContent = done ? `Uploaded ${done} photo${done === 1 ? "" : "s"}${placed ? `, ${placed} placed automatically from GPS` : ""}.` : "";
  await loadPhotos(placed > 0);
}

async function deleteSite() {
  const typed = prompt(`Delete "${site.name}" and ALL its photos? Type DELETE to confirm.`);
  if (typed !== "DELETE") return;
  const files = photos.flatMap(p => [p.path, p.thumb_path]);
  for (let i = 0; i < files.length; i += 100) await sb.storage.from(BUCKET).remove(files.slice(i, i + 100));
  const { error } = await sb.from("sites").delete().eq("id", site.id);
  if (error) return toast(error.message);
  location.hash = "#/";
}

// ---------- 360 viewer ----------
let psv = null, viewing = null;
const rad = d => d * Math.PI / 180, deg = r => r * 180 / Math.PI;
function dist(a, b) { const R = 6371000, dLa = rad(b.lat - a.lat), dLo = rad(b.lng - a.lng);
  const x = Math.sin(dLa / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLo / 2) ** 2; return 2 * R * Math.asin(Math.sqrt(x)); }
function bearing(a, b) { const y = Math.sin(rad(b.lng - a.lng)) * Math.cos(rad(b.lat));
  const x = Math.cos(rad(a.lat)) * Math.sin(rad(b.lat)) - Math.sin(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.cos(rad(b.lng - a.lng)); return (deg(Math.atan2(y, x)) + 360) % 360; }

async function openViewer(id) {
  const p = photos.find(x => x.id === id); if (!p) return;
  viewing = p; select(id);
  if (share) sb.rpc("log_share_visit", { t: share, e: guestEmail(), k: "photo", ph: p.id, ag: navigator.userAgent }).then(() => {}, () => {});
  $("#viewer").classList.remove("hidden");
  $("#v-name").textContent = p.title || "360 photo";
  $("#v-note").textContent = p.note || "";
  const { [p.path]: url } = await signed([p.path]);
  if (!psv) {
    psv = new Viewer({ container: "#psv", panorama: url, navbar: ["zoom", "move", "fullscreen"], defaultZoomLvl: 0, loadingTxt: "Loading 360…", defaultYaw: rad(p.start_view || 0),
      plugins: [[MarkersPlugin, {}]] });
    psv.getPlugin(MarkersPlugin).addEventListener("select-marker", ({ marker }) => marker.data?.go && openViewer(marker.data.go));
    psv.addEventListener("position-updated", updateCone);
  } else await psv.setPanorama(url, { position: { yaw: rad(p.start_view || 0), pitch: 0 }, zoom: 0, transition: false });
  refreshNav();
  // edit panel
  const ed = $("#v-edit"); ed.classList.toggle("hidden", !canEdit());
  if (canEdit()) {
    $("#e-title").value = p.title || ""; $("#e-note").value = p.note || "";
    // Start view slider: only turns the camera (markers stay on their spots); saved when you let go
    const sv = Math.round(p.start_view || 0);
    $("#e-start").value = sv; $("#e-sval").textContent = `${sv}°`;
    $("#e-start").oninput = e => { $("#e-sval").textContent = `${e.target.value}°`; psv.rotate({ yaw: rad((+e.target.value + 360) % 360), pitch: psv.getPosition().pitch }); };
    $("#e-start").onchange = () => saveStart(p, +$("#e-start").value);
    $("#e-here").onclick = () => { const v = Math.round(((deg(psv.getPosition().yaw) + 180) % 360 + 360) % 360 - 180); $("#e-start").value = v; $("#e-sval").textContent = `${v}°`; saveStart(p, v); };
    // North: only set with the button (it moves the markers and map arrows)
    $("#e-north").textContent = `${Math.round(p.heading || 0)}°`;
    $("#e-face").onclick = () => {
      if (!confirm("Set NORTH to the direction you are looking at now? This moves the markers and the map arrow for this photo.")) return;
      const yaw = deg(psv.getPosition().yaw); const h = Math.round((360 - yaw) % 360 + 360) % 360;
      p.heading = h; $("#e-north").textContent = `${h}°`; refreshNav(); saveHeading(p);
    };
    $("#e-save").onclick = async () => {
      const upd = { title: $("#e-title").value.trim() || null, note: $("#e-note").value.trim() || null };
      const { error } = await sb.from("photos").update(upd).eq("id", p.id);
      if (error) return toast(error.message);
      Object.assign(p, upd); $("#v-name").textContent = p.title || "360 photo"; $("#v-note").textContent = p.note || "";
      toast("Saved"); drawPins(false); drawGallery(); refreshNav();
    };
    $("#e-unpin").classList.toggle("hidden", p.lat == null);
    $("#e-unpin").onclick = async () => { await unpin(p.id); closeViewer(); };
    $("#e-del").onclick = async () => {
      if (!confirm("Delete this photo for everyone?")) return;
      await sb.storage.from(BUCKET).remove([p.path, p.thumb_path]);
      const { error } = await sb.from("photos").delete().eq("id", p.id);
      if (error) return toast(error.message);
      closeViewer(); await loadPhotos(false);
    };
  }
}
async function saveStart(p, v) {
  const { error } = await sb.from("photos").update({ start_view: v }).eq("id", p.id);
  if (error) return toast(/start_view/.test(error.message) ? "One-time setup needed: run the start_view line in Supabase (see SETUP.md)" : error.message, 6000);
  p.start_view = v; toast("Start view saved");
}
async function saveHeading(p) {
  const { error } = await sb.from("photos").update({ heading: p.heading }).eq("id", p.id);
  if (error) return toast(error.message);
  toast(`North saved (${p.heading}°)`); drawPins(false);
}
function closeViewer() { $("#viewer").classList.add("hidden"); viewing = null; document.querySelectorAll(".pin.hl, .ph-item.hl").forEach(e => e.classList.remove("hl")); }
$("#v-close").onclick = closeViewer;

// other photos as clickable markers inside the 360, + the mini map
const num = o => photos.indexOf(o) + 1;
const fmtD = d => d < 1000 ? Math.round(d) + " m" : (d / 1000).toFixed(1) + " km";
function refreshNav() {
  const p = viewing; if (!p || !psv) return;
  const near = p.lat == null ? [] : photos.filter(o => o.id !== p.id && o.lat != null)
    .map(o => ({ o, d: dist(p, o), b: bearing(p, o) })).sort((a, b) => a.d - b.d);
  const arrows = ["↑", "↗", "→", "↘", "↓", "↙", "←", "↖"];
  // only the closest photo in each direction (max 3), so markers do not pile up
  const angGap = (x, y) => { const d = Math.abs(x - y) % 360; return d > 180 ? 360 - d : d; };
  const pick = [];
  const limit = near.length ? Math.max(near[0].d * 2.2, 25) : 0;
  for (const n of near) { if (n.d > Math.min(limit, 1000) || pick.length >= 3) break; if (pick.every(k => angGap(k.b, n.b) > 40)) pick.push(n); }
  $("#v-next").innerHTML = pick.map(n => `<button class="btn ghost small" data-go="${n.o.id}" title="${esc(n.o.title || "")}">${arrows[Math.round(n.b / 45) % 8]} <b>${num(n.o)}</b> · ${fmtD(n.d)}</button>`).join("");
  $("#v-next").querySelectorAll("[data-go]").forEach(b => b.onclick = () => openViewer(b.dataset.go));
  const mk = psv.getPlugin(MarkersPlugin);
  const north = { id: "north", anchor: "center center", size: { width: 30, height: 30 }, position: { yaw: rad((360 - (p.heading || 0)) % 360), pitch: 0.12 }, html: `<div class="north">N</div>`, tooltip: "North" };
  mk.setMarkers([north, ...pick.map(n => ({
    id: "go-" + n.o.id, data: { go: n.o.id }, anchor: "center center", size: { width: 48, height: 58 },
    position: { yaw: rad((n.b - (p.heading || 0) + 360) % 360), pitch: -Math.min(0.35, Math.max(0.05, Math.atan(1.4 / Math.max(n.d, 1)))) },
    html: `<div class="hs"><b>${num(n.o)}</b><span>${fmtD(n.d)}</span></div>`,
    tooltip: { content: esc(n.o.title || "photo") + " · click to go", position: "top center" },
  }))]);
  drawMini();
}

let mini = null, miniLayer = null, miniZoom = 18;
const CONE = `<svg viewBox="0 0 120 120" width="120" height="120"><defs><radialGradient id="cg" cx="60" cy="60" r="56" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="#2ec4b6" stop-opacity=".75"/><stop offset="1" stop-color="#2ec4b6" stop-opacity=".05"/></radialGradient></defs><path d="M60 60L28.5 15A55 55 0 0 1 91.5 15Z" fill="url(#cg)" stroke="#2ec4b6" stroke-opacity=".6"/></svg>`;
function drawMini() {
  const p = viewing; if (!p) return;
  if (!mini) {
    mini = L.map("mini", { zoomControl: false, attributionControl: false, maxZoom: 21 });
    L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}", { maxNativeZoom: 19, maxZoom: 21 }).addTo(mini);
    miniLayer = L.layerGroup().addTo(mini);
    mini.on("zoomend", () => (miniZoom = mini.getZoom()));
    mini.on("click", async e => {
      const v = viewing; if (!v || v.lat != null || !canEdit()) return;
      await setLocation(v.id, e.latlng, true); toast("Placed on the map"); $("#e-unpin").classList.remove("hidden"); refreshNav();
    });
    new ResizeObserver(() => { mini.invalidateSize(); if (viewing?.lat != null) mini.panTo([viewing.lat, viewing.lng], { animate: false }); }).observe($("#mini"));
    $("#v-mini-size").onclick = () => $("#v-mini").classList.toggle("big");
  }
  setTimeout(() => mini.invalidateSize(), 0);
  miniLayer.clearLayers();
  const others = photos.filter(o => o.id !== p.id && o.lat != null);
  others.forEach(o => L.marker([o.lat, o.lng], { title: o.title || "", icon: L.divIcon({ className: "", iconSize: [24, 24], iconAnchor: [12, 12], html: `<div class="mpin">${num(o)}</div>` }) })
    .on("click", () => openViewer(o.id)).addTo(miniLayer));
  if (p.lat != null) {
    L.marker([p.lat, p.lng], { interactive: false, keyboard: false, icon: L.divIcon({ className: "", iconSize: [120, 120], iconAnchor: [60, 60], html: `<div class="cone" id="cone">${CONE}</div>` }) }).addTo(miniLayer);
    const mine = L.marker([p.lat, p.lng], { draggable: canEdit(), zIndexOffset: 1000, icon: L.divIcon({ className: "", iconSize: [30, 30], iconAnchor: [15, 15], html: `<div class="mpin cur">${num(p)}</div>` }) }).addTo(miniLayer);
    mine.on("dragend", async () => { await setLocation(p.id, mine.getLatLng(), true); toast("New spot saved"); refreshNav(); });
    mini.setView([p.lat, p.lng], miniZoom);
    updateCone();
    $("#v-mini-tip").textContent = canEdit() ? "Drag your pin to fix the spot · tap a number to go" : "Tap a number to go there";
  } else {
    if (others.length) mini.fitBounds(others.map(o => [o.lat, o.lng]), { padding: [20, 20], maxZoom: 18 }); else mini.setView(map.getCenter(), map.getZoom());
    $("#v-mini-tip").textContent = canEdit() ? "Not on the map yet · tap the map to place it" : "Not on the map yet";
  }
}
function updateCone() {
  const c = document.getElementById("cone"); if (!c || !viewing || !psv) return;
  c.style.transform = `rotate(${(viewing.heading || 0) + deg(psv.getPosition().yaw)}deg)`;
}

// ---------- admin ----------
async function renderAdmin() {
  if (me.role !== "owner") { location.hash = "#/"; return; }
  app.innerHTML = `<div class="page"><h1>People</h1><p class="muted">New sign-ups wait as <b>pending</b> until you choose a role. Viewers can only look; editors can upload, pin, edit and delete.</p>
    <div class="card" style="padding:6px 14px;overflow:auto"><table><thead><tr><th>Email</th><th>Joined</th><th>Access</th></tr></thead><tbody id="ppl"></tbody></table></div></div>`;
  const { data, error } = await sb.from("profiles").select("*").order("created_at");
  if (error) { $("#ppl").innerHTML = `<tr><td colspan="3" class="err">${esc(error.message)}</td></tr>`; return; }
  $("#ppl").innerHTML = data.map(u => `<tr><td>${esc(u.email)}</td><td>${new Date(u.created_at).toLocaleDateString()}</td><td>${
    u.role === "owner" ? `<span class="badge">owner (you)</span>` :
    `<select data-id="${u.id}">${["pending", "viewer", "editor"].map(r => `<option value="${r}" ${u.role === r ? "selected" : ""}>${r === "pending" ? "pending / no access" : r}</option>`).join("")}</select>`}</td></tr>`).join("");
  $("#ppl").querySelectorAll("select").forEach(s => s.onchange = async () => {
    const { error } = await sb.from("profiles").update({ role: s.value }).eq("id", s.dataset.id);
    toast(error ? error.message : "Access updated");
  });
  renderVisitors();
}

// share-link visitor log (owner only)
async function renderVisitors() {
  $(".page").insertAdjacentHTML("beforeend", `<h2 style="margin-top:28px">Link visitors</h2>
    <p class="muted">People who opened a view-only share link. Emails are typed by the visitor and are not checked.</p>
    <div class="row"><button class="btn ghost small" id="vcsv">Download all (CSV)</button></div>
    <div class="card" style="padding:6px 14px;overflow:auto"><table><thead><tr><th>Email</th><th>Site</th><th>Opens</th><th>Photos viewed</th><th>First visit</th><th>Last visit</th><th>Device</th></tr></thead><tbody id="vis"><tr><td colspan="7" class="muted">Loading…</td></tr></tbody></table></div>`);
  const { data, error } = await sb.from("share_visits").select("email,kind,photo_id,agent,created_at,site_id,sites(name)").order("created_at", { ascending: false }).limit(5000);
  if (error) { $("#vis").innerHTML = `<tr><td colspan="7" class="muted">${/share_visits/.test(error.message) ? "Run the visitor-log SQL in Supabase first (see SETUP.md)." : esc(error.message)}</td></tr>`; return; }
  const dev = a => !a ? "" : /iPhone|iPad/.test(a) ? "iPhone/iPad" : /Android/.test(a) ? "Android" : /Windows/.test(a) ? "Windows" : /Mac OS/.test(a) ? "Mac" : "Other";
  const g = new Map();
  for (const v of data) {
    const k = v.email + "|" + v.site_id;
    const r = g.get(k) || { email: v.email, site: v.sites?.name || "(deleted site)", opens: 0, photos: new Set(), first: v.created_at, last: v.created_at, dev: dev(v.agent) };
    if (v.kind === "open") r.opens++; else if (v.photo_id) r.photos.add(v.photo_id);
    if (v.created_at < r.first) r.first = v.created_at; if (v.created_at > r.last) r.last = v.created_at;
    g.set(k, r);
  }
  const rows = [...g.values()].sort((a, b) => b.last.localeCompare(a.last)), dt = x => new Date(x).toLocaleString();
  $("#vis").innerHTML = rows.length ? rows.map(r => `<tr><td>${esc(r.email)}</td><td>${esc(r.site)}</td><td>${r.opens}</td><td>${r.photos.size}</td><td>${dt(r.first)}</td><td>${dt(r.last)}</td><td>${r.dev}</td></tr>`).join("")
    : `<tr><td colspan="7" class="muted">No visitors yet.</td></tr>`;
  $("#vcsv").onclick = () => {
    const q = x => '"' + String(x ?? "").replace(/"/g, '""') + '"';
    const csv = ["time,email,site,action,photo,device", ...data.map(v => [v.created_at, v.email, v.sites?.name, v.kind, photos.find(p => p.id === v.photo_id)?.title || v.photo_id || "", dev(v.agent)].map(q).join(","))].join("\n");
    const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([csv], { type: "text/csv" })); a.download = "site360-visitors.csv"; a.click();
  };
}

// ---------- router ----------
async function route() {
  closeViewer(); stopPlacing();
  if (live) { sb.removeChannel(live); live = null; }
  if (map) { map.remove(); map = null; }
  const sh = /^#\/share\/([0-9a-f-]{36})$/i.exec(location.hash);
  share = sh ? sh[1].toLowerCase() : null; renderNav();
  if (share) return guestEmail() ? renderSite(null) : renderGuestGate();
  if (!me) return renderLogin();
  if (me.role === "pending") return renderPending();
  const h = location.hash;
  if (h.startsWith("#/site/")) return renderSite(h.slice(7));
  if (h === "#/admin") return renderAdmin();
  return renderSites();
}
async function boot() { await loadMe(); renderNav(); route(); }
window.addEventListener("hashchange", route);
sb.auth.onAuthStateChange((ev) => { if (ev === "SIGNED_OUT") { me = null; renderNav(); route(); } });
boot();

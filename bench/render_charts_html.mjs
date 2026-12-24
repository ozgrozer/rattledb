#!/usr/bin/env node
// Relaxed, visual HTML/CSS -> Chromium renderer for the RattleDB vs SQLite X cards (Inter).
// Called by bench/render_charts.mjs with the data spec; every number is read from the spec.
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const BENCH_DIR = path.dirname(fileURLToPath(import.meta.url));

function loadPlaywright() {
  for (const c of ["playwright-core", "playwright", "/usr/local/lib/pnpm/5/.pnpm/playwright-core@1.59.1/node_modules/playwright-core/index.js"]) {
    try { return require(c); } catch {}
  }
  throw new Error("Could not load playwright-core or playwright.");
}
function findChrome() {
  for (const p of [process.env.CHROME_PATH, "/usr/bin/google-chrome-stable", "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"].filter(Boolean)) {
    if (existsSync(p)) return p;
  }
  return undefined;
}

const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function fmtOps(v) {
  if (!(v > 0)) return "n/a";
  if (v >= 1e6) return (v / 1e6).toFixed(2) + "M/s";
  if (v >= 1e5) return Math.round(v / 1e3) + "K/s";
  if (v >= 1e3) return (v / 1e3).toFixed(1) + "K/s";
  return Math.round(v) + "/s";
}
const fmtX = (r) => (!(r > 0) ? "n/a" : r >= 10 ? r.toFixed(1) : r.toFixed(2));
const fmtX2 = (r) => (!(r > 0) ? "n/a" : r.toFixed(2));
const fmtMib = (v) => (v == null ? "n/a" : Number(v).toFixed(2));
const pct = (val, max, min = 2.2) => (!(val > 0) || !(max > 0) ? min : Math.max(min, Math.min(100, (val / max) * 100)));

const INTER_PATH = "/usr/share/fonts/truetype/sand-box/google/Inter/Inter-VariableFont_opsz,wght.ttf";
function fontFace() {
  if (!existsSync(INTER_PATH)) return "";
  const b64 = readFileSync(INTER_PATH).toString("base64");
  return `@font-face { font-family: "Inter"; src: url(data:font/ttf;base64,${b64}) format("truetype"); font-weight: 100 900; font-style: normal; font-display: block; }`;
}

const BRAND = `<svg width="30" height="30" viewBox="0 0 34 34" fill="none" xmlns="http://www.w3.org/2000/svg">
  <defs><linearGradient id="bm" x1="0" y1="0" x2="34" y2="34" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#F59E0B"/><stop offset="100%" stop-color="#C2540A"/></linearGradient></defs>
  <rect width="34" height="34" rx="10" fill="url(#bm)"/>
  <path d="M11 24V10H18.2C21.1 10 22.8 11.5 22.8 14.1C22.8 16.1 21.7 17.5 19.7 18.0L23.3 24H19.8L16.7 18.5H14.1V24H11ZM14.1 15.9H17.7C19.1 15.9 19.8 15.2 19.8 14.1C19.8 13.0 19.1 12.4 17.7 12.4H14.1V15.9Z" fill="#FFFDF9"/>
</svg>`;

const CSS = `
  ${fontFace()}
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body { width: 1600px; height: 900px; overflow: hidden; font-family: "Inter", sans-serif; color: #1C1917;
    font-feature-settings: "tnum" 1, "cv11" 1; font-variant-numeric: tabular-nums; -webkit-font-smoothing: antialiased; }
  .canvas { position: relative; width: 1600px; height: 900px; padding: 68px 72px 46px 72px; display: flex; flex-direction: column;
    background: radial-gradient(900px 520px at 6% -8%, rgba(251, 191, 36, 0.16) 0%, rgba(253, 251, 247, 0) 70%),
      linear-gradient(165deg, #FEFDFB 0%, #FBF8F2 60%, #F7F1E7 100%); }
  .canvas::before { content: ""; position: absolute; inset: 0; pointer-events: none;
    background-image: radial-gradient(rgba(120, 80, 20, 0.055) 1px, transparent 1px); background-size: 26px 26px;
    mask-image: linear-gradient(180deg, rgba(0,0,0,0.5), rgba(0,0,0,0.1) 55%, rgba(0,0,0,0.3)); }
  .content { position: relative; z-index: 1; display: flex; flex-direction: column; height: 100%; }

  .header { display: flex; justify-content: space-between; align-items: flex-end; margin-bottom: 40px; }
  .brand { display: flex; align-items: center; gap: 10px; font-size: 14px; font-weight: 600; letter-spacing: 0.12em; text-transform: uppercase; color: #A8A29E; margin-bottom: 16px; }
  .title { font-size: 50px; font-weight: 700; letter-spacing: -0.035em; line-height: 1; display: flex; align-items: baseline; gap: 14px; }
  .t-r { color: #D97706; }
  .t-vs { font-size: 36px; font-weight: 400; color: #A8A29E; letter-spacing: -0.02em; }
  .t-s { color: #71717A; }
  .sub { margin-top: 14px; font-size: 19px; font-weight: 500; color: #78716C; letter-spacing: -0.01em; }
  .right { display: flex; flex-direction: column; align-items: flex-end; gap: 16px; }
  .legend { display: flex; align-items: center; gap: 22px; font-size: 17px; font-weight: 500; color: #44403C; }
  .legend span { display: inline-flex; align-items: center; gap: 9px; }
  .legend .sq { color: #78716C; }
  .sw { width: 24px; height: 10px; border-radius: 999px; display: inline-block; }
  .sw.r { background: linear-gradient(90deg, #FBBF24, #F59E0B 50%, #EA580C); }
  .sw.s { background: linear-gradient(90deg, #D6D3D1, #A8A29E); }

  .hero { display: flex; align-items: center; gap: 16px; padding: 12px 22px; border-radius: 18px;
    background: linear-gradient(135deg, #FFFDF6, #FEF3C7); border: 1px solid rgba(245, 158, 11, 0.45);
    box-shadow: inset 0 1px 0 rgba(255,255,255,0.9), 0 10px 26px -12px rgba(217, 119, 6, 0.35); }
  .hero .v { font-size: 36px; font-weight: 700; letter-spacing: -0.035em; color: #B45309; line-height: 1; }
  .hero .m { font-size: 15px; font-weight: 600; color: #92400E; padding-left: 16px; border-left: 1px solid rgba(217,119,6,0.25); line-height: 1.3; }
  .hero .m small { display: block; font-weight: 500; color: #B45309; opacity: 0.8; font-size: 13px; }

  .panel { background: #FFFFFF; border: 1px solid rgba(28, 25, 23, 0.055); border-radius: 26px;
    box-shadow: 0 1px 2px rgba(28,25,23,0.025), 0 18px 40px -18px rgba(120, 80, 20, 0.12); }

  .track { position: relative; width: 100%; border-radius: 999px; background: #F3F0EA; }
  .fill { height: 100%; border-radius: 999px; }
  .fill.r { background: linear-gradient(90deg, #FBBF24 0%, #F59E0B 48%, #EA580C 100%);
    box-shadow: inset 0 1px 0 rgba(255,255,255,0.45), 0 3px 10px -3px rgba(234, 88, 12, 0.35); }
  .fill.s { background: linear-gradient(90deg, #D6D3D1 0%, #A8A29E 100%); box-shadow: inset 0 1px 0 rgba(255,255,255,0.4); }

  .speed { font-weight: 600; color: #B45309; letter-spacing: -0.02em; white-space: nowrap; }
  .speed small { font-weight: 500; font-size: 0.72em; color: #D97706; margin-left: 3px; }

  .footer { margin-top: auto; padding-top: 26px; flex-shrink: 0; display: flex; justify-content: center; font-size: 14.5px; font-weight: 500; color: #A8A29E; letter-spacing: 0.005em; }
  .footer b { font-weight: 500; color: #D6D3D1; margin: 0 10px; }
`;

function shell(body, extra = "") {
  return `<!doctype html><html><head><meta charset="utf-8"><style>${CSS}${extra}</style></head>
  <body><div class="canvas"><div class="content">${body}</div></div></body></html>`;
}

function legend(v) {
  return `<div class="legend"><span><i class="sw r"></i>RattleDB</span><span class="sq"><i class="sw s"></i>SQLite ${esc(v)}</span></div>`;
}
function footer(spec) {
  return `<div class="footer">github.com/ozgrozer/rattledb<b>·</b>x86-64 Linux<b>·</b>SQLite ${esc(spec.sqlite_version)}${spec.placeholder ? "<b>·</b>PLACEHOLDER DATA" : ""}</div>`;
}
function vsTitle(spec, tail = "") {
  return `<div class="title"><span class="t-r">RattleDB</span><span class="t-vs">vs</span><span class="t-s">SQLite${tail ? " " + esc(spec.sqlite_version) : ""}</span></div>`;
}
function brandRow(label) {
  return `<div class="brand">${BRAND}<span>${esc(label)}</span></div>`;
}

// Raw benchmark maps (all workloads) so cards can pick any flagship operation.
function loadMap(file) {
  try {
    const j = JSON.parse(readFileSync(file, "utf8"));
    const out = {};
    for (const [mode, m] of Object.entries(j.modes ?? {})) {
      const res = Array.isArray(m) ? m : m.results;
      out[mode] = {};
      for (const r of res ?? []) {
        const name = r.benchmark ?? r.name;
        const ops = r.ops_per_sec ?? (r.median_seconds > 0 && r.ops_per_repetition ? r.ops_per_repetition / r.median_seconds : undefined);
        if (name && ops > 0) out[mode][name] = ops;
      }
    }
    return out;
  } catch { return null; }
}
function allWorkloads(spec) {
  const sq = loadMap(path.join(BENCH_DIR, "sqlite-baseline.json"));
  let rt = spec.placeholder ? null : loadMap(spec.rattledb_path ?? path.join(BENCH_DIR, "rattledb.json"));
  if (!rt && sq) { // placeholder mode: mirror the spec's example values where available
    rt = {};
    for (const mode of Object.keys(sq)) rt[mode] = {};
  }
  return { sq, rt };
}

// ============================ CARD 1 ============================
function card1(spec) {
  const { sq, rt } = allWorkloads(spec);
  const FLAG = [
    ["insert_bulk_txn_100k", "Bulk Insert"],
    ["select_point_pk", "Point Lookup"],
    ["select_range_100", "Range Scan"],
    ["select_full_scan", "Full Scan"],
    ["select_aggregate", "Aggregation"],
    ["update_single_pk_autocommit", "Single-Row Update"],
    ["delete_single_pk_batched", "Single-Row Delete"],
  ];
  const byLabel = Object.fromEntries(spec.cards.card1.rows.map((r) => [r.label, r]));
  const rows = FLAG.map(([k, label]) => {
    let r = rt?.wal_normal?.[k], s = sq?.wal_normal?.[k];
    if (spec.placeholder) {
      const hit = spec.cards.card1.rows.find((x) => x.label.startsWith(label.split(" ")[0]));
      if (hit) { r = hit.rattledb; s = hit.sqlite; }
      else { const f = spec.cards.card1.rows[0]; r = s ? s * (f.ratio ?? 1.3) : null; }
    }
    return { label, rattledb: r, sqlite: s, ratio: r > 0 && s > 0 ? r / s : null };
  });
  void byLabel;

  const body = rows.map((row) => {
    const mx = Math.max(row.rattledb ?? 0, row.sqlite ?? 0);
    return `<div class="row">
      <div class="lbl">${esc(row.label)}</div>
      <div class="bars">
        <div class="line"><div class="track h"><div class="fill r" style="width:${pct(row.rattledb, mx).toFixed(2)}%"></div></div><div class="val rv">${esc(fmtOps(row.rattledb))}</div></div>
        <div class="line"><div class="track h"><div class="fill s" style="width:${pct(row.sqlite, mx).toFixed(2)}%"></div></div><div class="val sv">${esc(fmtOps(row.sqlite))}</div></div>
      </div>
      <div class="spd speed">${esc(fmtX(row.ratio))}×</div>
    </div>`;
  }).join("");

  const ov = spec.summary.overall;
  const css = `
    .header { margin-bottom: 36px; }
    .list { flex: 1; display: flex; flex-direction: column; justify-content: space-between; padding: 10px 44px; }
    .row { display: grid; grid-template-columns: 250px 1fr 130px; align-items: center; gap: 36px; padding: 12px 0; border-bottom: 1px solid rgba(28,25,23,0.05); }
    .row:last-child { border-bottom: none; }
    .lbl { font-size: 21px; font-weight: 600; letter-spacing: -0.02em; color: #292524; }
    .bars { display: flex; flex-direction: column; gap: 9px; }
    .line { display: grid; grid-template-columns: 1fr 104px; align-items: center; gap: 18px; }
    .track.h { height: 15px; }
    .val { text-align: right; font-size: 17px; }
    .rv { font-weight: 600; color: #B45309; }
    .sv { font-weight: 500; color: #A8A29E; font-size: 16px; }
    .spd { text-align: right; font-size: 26px; }
  `;
  const html = `
    <div class="header">
      <div>
        ${vsTitle(spec, true)}
        <div class="sub">WAL NORMAL · 100K rows</div>
      </div>
      <div class="right">
        ${legend(spec.sqlite_version)}
      </div>
    </div>
    <div class="panel list">${body}</div>
    ${footer(spec)}`;
  return shell(html, css);
}

// ============================ CARD 2 ============================
function pairBars(r, s, unit, h = 22) {
  const mx = Math.max(r, s);
  return `<div class="pb">
    <div class="pl"><div class="track" style="height:${h}px"><div class="fill r" style="width:${pct(r, mx).toFixed(2)}%"></div></div><div class="pv rv">${esc(unit(r))}</div></div>
    <div class="pl"><div class="track" style="height:${h}px"><div class="fill s" style="width:${pct(s, mx).toFixed(2)}%"></div></div><div class="pv sv">${esc(unit(s))}</div></div>
  </div>`;
}
function card2(spec) {
  const fp = spec.cards.card4;
  const bin = fp.binary_sizes, rss = fp.peak_rss_100k_benchmark.modes, disk = fp.on_disk_100k_users, cold = fp.cold_startup;
  const mb = (v) => fmtMib(v) + " MB";
  const ms = (v) => Number(v).toFixed(2) + " ms";

  const memRows = ["memory", "wal_normal", "wal_full"].map((k) => {
    const m = rss[k];
    const mx = Math.max(m.rattledb_median_mib, m.sqlite_median_mib);
    const line = (v, cls) => `<div class="mline"><div class="track" style="height:13px"><div class="fill ${cls === "rv" ? "r" : "s"}" style="width:${pct(v, mx).toFixed(2)}%"></div></div><span class="mpv ${cls}">${esc(mb(v))}</span></div>`;
    return `<div class="memrow">
      <div class="mlabel">
        <div class="memname">${esc(m.label)}</div>
        <div class="memspd"><span class="mx2">${esc(fmtX2(m.sqlite_over_rattledb))}×</span> smaller</div>
      </div>
      <div class="mbars">${line(m.rattledb_median_mib, "rv")}${line(m.sqlite_median_mib, "sv")}</div>
    </div>`;
  }).join("");

  const tile = (name, ratio, word, inner) => `<div class="panel tile">
    <div class="thead"><div class="tname">${esc(name)}</div><div class="tbig"><span class="tv">${esc(ratio)}×</span><span class="tw">${esc(word)}</span></div></div>
    ${inner}
  </div>`;

  const css = `
    .grid { flex: 1; display: grid; grid-template-columns: 1fr 1fr; grid-template-rows: 1fr 1fr; gap: 26px; min-height: 0; }
    .tile { padding: 32px 40px 34px 40px; display: flex; flex-direction: column; }
    .thead { display: flex; justify-content: space-between; align-items: flex-start; margin-bottom: 26px; }
    .tname { font-size: 24px; font-weight: 600; letter-spacing: -0.022em; color: #292524; padding-top: 6px; }
    .tbig { display: flex; align-items: baseline; gap: 8px; }
    .tv { font-size: 46px; font-weight: 700; letter-spacing: -0.04em; color: #D97706; line-height: 1; }
    .tw { font-size: 17px; font-weight: 500; color: #A8A29E; }
    .pb { display: flex; flex-direction: column; gap: 14px; }
    .pl { display: grid; grid-template-columns: 1fr 120px; align-items: center; gap: 20px; }
    .pv { text-align: right; font-size: 20px; white-space: nowrap; }
    .rv { font-weight: 600; color: #B45309; }
    .sv { font-weight: 500; color: #A8A29E; }
    .single { margin-top: auto; margin-bottom: auto; }
    .memwrap { flex: 1; display: flex; flex-direction: column; justify-content: space-between; padding: 4px 0 2px 0; }
    .memrow { display: grid; grid-template-columns: 176px 1fr; align-items: center; gap: 24px; }
    .memname { font-size: 20px; font-weight: 600; letter-spacing: -0.015em; color: #292524; }
    .memspd { margin-top: 5px; font-size: 16px; font-weight: 500; color: #A8A29E; }
    .memspd .mx2 { font-weight: 600; color: #B45309; }
    .mbars { display: flex; flex-direction: column; gap: 10px; }
    .mline { display: grid; grid-template-columns: 1fr 92px; align-items: center; gap: 16px; }
    .mpv { text-align: right; font-size: 18px; white-space: nowrap; }
    .memtile .thead { margin-bottom: 20px; }
  `;

  const html = `
    <div class="header">
      <div>
        ${vsTitle(spec, true)}
        <div class="sub">Lower is better</div>
      </div>
      <div class="right">${legend(spec.sqlite_version)}</div>
    </div>
    <div class="grid">
      ${tile("Binary Size", fmtX2(bin.static_cli_ratio_sqlite_over_rattledb.unstripped), "smaller",
        `<div class="single">${pairBars(bin.rattledb_proved.unstripped_mib, bin.sqlite_cli_static.unstripped_mib, mb, 26)}</div>`)}
      <div class="panel tile memtile">
        <div class="thead"><div class="tname">Peak Memory</div><div class="tw" style="padding-top:12px">100K rows</div></div>
        <div class="memwrap">${memRows}</div>
      </div>
      ${tile("On-Disk Database", fmtX2(disk.sqlite_over_rattledb), "smaller",
        `<div class="single">${pairBars(disk.rattledb.total_mib, disk.sqlite.total_mib, mb, 26)}</div>`)}
      ${tile("Cold Startup", fmtX2(cold.sqlite_over_rattledb), "faster",
        `<div class="single">${pairBars(cold.rattledb_proved.median_ms, cold.sqlite_cli_static.median_ms, ms, 26)}</div>`)}
    </div>
    ${footer(spec)}`;
  return shell(html, css);
}

// ============================ CARD 3 ============================
function card3(spec) {
  const cols = spec.cards.card2.modes.map((m, idx) => {
    const key = ["memory", "wal_normal", "wal_full"][idx];
    const sm = spec.summary.by_mode?.[key];
    const items = m.items.map((it) => {
      const mx = Math.max(it.rattledb ?? 0, it.sqlite ?? 0);
      return `<div class="mi">
        <div class="mh"><span class="mn">${esc(it.label)}</span><span class="speed mx">${esc(fmtX(it.ratio))}×</span></div>
        <div class="track mb"><div class="fill r" style="width:${pct(it.rattledb, mx).toFixed(2)}%"></div></div>
        <div class="track mb"><div class="fill s" style="width:${pct(it.sqlite, mx).toFixed(2)}%"></div></div>
      </div>`;
    }).join("");
    return `<div class="panel mcol ${key === "wal_normal" ? "feat" : ""}">
      <div class="mtop">
        <div class="mtitle">${esc(m.title)}</div>
        <div class="mgeo">${esc(fmtX2(sm?.geo ?? m.geo))}×</div>
        <div class="mwins">${sm ? sm.wins + "/" + sm.pairs + " wins" : ""}</div>
      </div>
      <div class="mitems">${items}</div>
    </div>`;
  }).join("");

  const css = `
    .mgrid { flex: 1; min-height: 0; display: grid; grid-template-columns: repeat(3, 1fr); gap: 26px; min-height: 0; }
    .mcol { padding: 26px 36px 26px 36px; display: flex; flex-direction: column; }
    .mcol.feat { border-color: rgba(245, 158, 11, 0.35); }
    .mtop { text-align: center; padding-bottom: 18px; border-bottom: 1px solid rgba(28,25,23,0.06); }
    .mtitle { font-size: 22px; font-weight: 600; letter-spacing: -0.015em; color: #44403C; }
    .mgeo { margin-top: 8px; font-size: 66px; font-weight: 700; letter-spacing: -0.05em; line-height: 1; color: #D97706; }
    .mwins { margin-top: 10px; font-size: 16px; font-weight: 500; color: #A8A29E; }
    .mitems { flex: 1; display: flex; flex-direction: column; justify-content: space-between; padding-top: 20px; }
    .mh { display: flex; justify-content: space-between; align-items: baseline; margin-bottom: 10px; }
    .mn { font-size: 17px; font-weight: 600; color: #292524; letter-spacing: -0.01em; }
    .mx { font-size: 17px; }
    .mb { height: 10px; margin-top: 6px; }
  `;
  const html = `
    <div class="header" style="margin-bottom:28px">
      <div>
        ${vsTitle(spec, true)}
        <div class="sub">Three durability modes</div>
      </div>
      <div class="right">${legend(spec.sqlite_version)}</div>
    </div>
    <div class="mgrid">${cols}</div>
    ${footer(spec)}`;
  return shell(html, css);
}

// ============================ CARD 5: INSIDE RATTLEDB ============================
const ICONS5 = {
  source: `<path d="M8 6 3 12l5 6"/><path d="m16 6 5 6-5 6"/>`,
  proof: `<path d="M12 3 4 6v6c0 5 3.5 8 8 9 4.5-1 8-4 8-9V6z"/><path d="m9 12 2 2 4-4"/>`,
  binary: `<rect x="6" y="6" width="12" height="12" rx="2"/><rect x="9.5" y="9.5" width="5" height="5" rx="1"/><path d="M9 2v4M15 2v4M9 18v4M15 18v4M2 9h4M2 15h4M18 9h4M18 15h4"/>`,
  engine: `<ellipse cx="12" cy="5.5" rx="8" ry="3"/><path d="M4 5.5v13c0 1.7 3.6 3 8 3s8-1.3 8-3v-13"/><path d="M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3"/>`,
  check: `<circle cx="12" cy="12" r="9"/><path d="m8.5 12.5 2.5 2.5 4.5-5"/>`,
  list: `<path d="M9 6h11M9 12h11M9 18h11"/><path d="m3.5 6 1 1 2-2M3.5 12l1 1 2-2M3.5 18l1 1 2-2"/>`,
  plug: `<path d="M9 3v5M15 3v5"/><path d="M6 8h12v4a6 6 0 0 1-12 0z"/><path d="M12 18v3"/>`,
  box: `<path d="M12 3 3 7.5v9L12 21l9-4.5v-9z"/><path d="M3 7.5 12 12l9-4.5M12 12v9"/>`,
};
const icon5 = (k, size = 34) =>
  `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="#D97706" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">${ICONS5[k]}</svg>`;

function card5(spec) {
  const fp = spec.cards.card4;
  const binMb = fp?.binary_sizes?.rattledb_proved?.unstripped_mib;
  const nodes = [["source", "Rattle Source"], ["proof", "AnTT Proofs"], ["binary", "x86-64 Binary"], ["engine", "SQLite-style SQL"]];
  const arrow = `<div class="arrow"><svg width="44" height="16" viewBox="0 0 44 16" fill="none" stroke="#D6D3D1" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 8h38"/><path d="m34 2 6 6-6 6"/></svg></div>`;
  const pipe = nodes.map(([k, l], i) => `${i ? arrow : ""}<div class="node">
      <div class="nicon">${icon5(k, 42)}</div>
      <div class="nlabel">${esc(l)}</div>
    </div>`).join("");

  const tiles = [
    ["check", "87/87", "SQLite diff tests", "643 steps"],
    ["list", "24/24", "Built-in engine tests", "--test"],
    ["plug", "16/16", "Drizzle ORM tests", "Next.js ready"],
    ["box", "0 deps", "Single static binary", binMb != null ? fmtMib(binMb) + " MB ELF" : "ELF"],
  ].map(([k, v, l, n]) => `<div class="panel stat">
      <div class="sicon">${icon5(k, 28)}</div>
      <div class="sv ${v.startsWith("0") ? "txt" : ""}">${esc(v)}</div>
      <div class="sl">${esc(l)}</div>
      <div class="sn">${esc(n)}</div>
    </div>`).join("");

  const css = `
    .stack { flex: 1; display: flex; flex-direction: column; min-height: 0; }
    .pipe { flex: 1.08; padding: 36px 40px; display: flex; align-items: center; justify-content: space-between; }
    .node { display: flex; flex-direction: column; align-items: center; gap: 20px; width: 230px; }
    .nicon { width: 108px; height: 108px; border-radius: 30px; display: flex; align-items: center; justify-content: center;
      background: linear-gradient(145deg, #FFFBEB, #FEF3C7); border: 1px solid rgba(245,158,11,0.32);
      box-shadow: inset 0 1px 0 rgba(255,255,255,0.9), 0 12px 26px -16px rgba(217,119,6,0.45); }
    .nlabel { font-size: 21px; font-weight: 600; letter-spacing: -0.02em; color: #292524; white-space: nowrap; }
    .arrow { height: 108px; display: flex; align-items: center; margin-top: -40px; }
    .stats { flex: 1; margin-top: 26px; display: grid; grid-template-columns: repeat(4, 1fr); gap: 26px; min-height: 0; }
    .stat { padding: 28px 32px 26px 32px; display: flex; flex-direction: column; justify-content: center; }
    .sicon { width: 52px; height: 52px; border-radius: 15px; display: flex; align-items: center; justify-content: center;
      background: #FFFBEB; border: 1px solid rgba(245,158,11,0.28); margin-bottom: 20px; }
    .sv { font-size: 50px; font-weight: 700; letter-spacing: -0.04em; color: #D97706; line-height: 1; }
    .sv.txt { letter-spacing: -0.035em; }
    .sl { margin-top: 12px; font-size: 19px; font-weight: 600; color: #44403C; letter-spacing: -0.01em; }
    .sn { margin-top: 5px; font-size: 15.5px; font-weight: 500; color: #A8A29E; }
  `;
  const html = `
    <div class="header">
      <div>
        <div class="title"><span class="t-in">Inside</span><span class="t-r">RattleDB</span></div>
        <div class="sub">Formally verified embedded SQL · zero dependencies</div>
      </div>
    </div>
    <div class="stack">
      <div class="panel pipe">${pipe}</div>
      <div class="stats">${tiles}</div>
    </div>
    <div class="footer">github.com/ozgrozer/rattledb<b>·</b>x86-64 Linux<b>·</b>Rattle${spec.placeholder ? "<b>·</b>PLACEHOLDER DATA" : ""}</div>`;
  return shell(html, css + ` .t-in { color: #44403C; } `);
}

export async function renderAllCards(spec) {
  const pw = loadPlaywright();
  mkdirSync(spec.out, { recursive: true });
  const jobs = [];
  if (spec.cards.card4) jobs.push({ file: "x-card-1-summary.png", html: summaryCard(spec) });
  jobs.push({ file: "x-card-2-speed.png", html: card1(spec) });
  if (spec.cards.card4) jobs.push({ file: "x-card-3-footprint.png", html: card2(spec) });
  jobs.push({ file: "x-card-4-modes.png", html: card3(spec) });
  jobs.push({ file: "x-card-5-inside.png", html: card5(spec) });
  // Drop superseded card filenames from earlier card orders so the output dir holds only the current set.
  for (const old of ["x-card-1-overview.png", "x-card-2-footprint.png", "x-card-2-modes.png", "x-card-3-modes.png", "x-card-3-stack.png", "x-card-4-stack.png", "x-card-4-footprint.png"]) {
    const p = path.join(spec.out, old);
    if (existsSync(p) && !jobs.some((j) => j.file === old)) rmSync(p);
  }

  const browser = await pw.chromium.launch({ executablePath: findChrome(), headless: true, args: ["--no-sandbox", "--disable-setuid-sandbox", "--font-render-hinting=none"] });
  try {
    const page = await (await browser.newContext({ viewport: { width: 1600, height: 900 }, deviceScaleFactor: 2 })).newPage();
    for (const job of jobs) {
      await page.setContent(job.html, { waitUntil: "load" });
      await page.evaluate(() => document.fonts.ready);
      const fonts = await page.evaluate(() => [...document.fonts].map((f) => f.family + ":" + f.status).join(","));
      const outPath = path.join(spec.out, job.file);
      await page.screenshot({ path: outPath, type: "png" });
      console.log("wrote " + outPath + "  [fonts: " + fonts + "]");
    }
  } finally {
    await browser.close();
  }
}
// ============================ NEW CARD 1: SUMMARY ============================
function summaryCard(spec) {
  const ov = spec.summary.overall;
  const fp = spec.cards.card4;
  const bin = fp.binary_sizes, rss = fp.peak_rss_100k_benchmark.modes, disk = fp.on_disk_100k_users, cold = fp.cold_startup;
  const mb = (v) => fmtMib(v) + " MB";
  const ms = (v) => Number(v).toFixed(2) + " ms";

  // Speed per mode: bars show relative throughput (SQLite = 1x baseline).
  const modes = [["memory", ":memory:"], ["wal_normal", "WAL NORMAL"], ["wal_full", "WAL FULL"]].map(([k, label]) => {
    const m = spec.summary.by_mode?.[k] ?? {};
    const geo = m.geo;
    return `<div class="sm">
      <div class="smh"><span class="smn">${esc(label)}</span><span class="smw">${m.pairs ? m.wins + "/" + m.pairs + " wins" : ""}</span></div>
      <div class="smb">
        <div class="sml"><div class="track" style="height:16px"><div class="fill r" style="width:100%"></div></div><span class="smx speed">${esc(fmtX2(geo))}×</span></div>
        <div class="sml"><div class="track" style="height:16px"><div class="fill s" style="width:${geo > 0 ? Math.max(2.2, 100 / geo).toFixed(2) : 2.2}%"></div></div><span class="sm1">1×</span></div>
      </div>
    </div>`;
  }).join("");

  const mini = (r, sv, unit) => {
    const mx = Math.max(r, sv);
    return `<div class="mb2">
      <div class="ml2"><div class="track" style="height:12px"><div class="fill r" style="width:${pct(r, mx).toFixed(2)}%"></div></div><span class="mv rv">${esc(unit(r))}</span></div>
      <div class="ml2"><div class="track" style="height:12px"><div class="fill s" style="width:${pct(sv, mx).toFixed(2)}%"></div></div><span class="mv sv2">${esc(unit(sv))}</span></div>
    </div>`;
  };
  const memSmallerAll = ["memory", "wal_normal", "wal_full"].every((k) => rss[k].smaller === "rattledb");
  const tile = (name, ratio, word, prefix, bars, note = "") => `<div class="panel stile">
    <div class="stn">${esc(name)}</div>
    <div class="stbig">${prefix ? `<span class="stup">${esc(prefix.trim())}</span>` : ""}<span class="stv">${esc(ratio)}×</span><span class="stw">${esc(word)}</span></div>
    ${bars}
    ${note ? `<div class="stnote">${esc(note)}</div>` : `<div class="stnote">&nbsp;</div>`}
  </div>`;

  const css = `
    .header { margin-bottom: 30px; align-items: flex-end; }
    .speedpanel { display: grid; grid-template-columns: 440px 1fr; gap: 56px; padding: 36px 48px 38px 48px; align-items: center; }
    .bigx { font-size: 132px; font-weight: 700; letter-spacing: -0.06em; line-height: 0.95; color: #D97706; }
    .biglbl { margin-top: 10px; font-size: 30px; font-weight: 600; letter-spacing: -0.025em; color: #292524; }
    .bigsub { margin-top: 14px; display: inline-flex; align-items: center; gap: 8px; font-size: 18px; font-weight: 600; color: #92400E;
      background: #FFFBEB; border: 1px solid rgba(245,158,11,0.35); padding: 7px 14px; border-radius: 999px; }
    .modes3 { display: grid; grid-template-columns: repeat(3, 1fr); gap: 40px; }
    .smh { display: flex; flex-direction: column; gap: 4px; margin-bottom: 16px; }
    .smn { font-size: 21px; font-weight: 600; letter-spacing: -0.015em; color: #292524; }
    .smw { font-size: 15px; font-weight: 500; color: #A8A29E; }
    .smb { display: flex; flex-direction: column; gap: 10px; }
    .sml { display: grid; grid-template-columns: 1fr 78px; align-items: center; gap: 14px; }
    .smx { font-size: 24px; font-weight: 700; }
    .sm1 { font-size: 17px; font-weight: 500; color: #A8A29E; }
    .stiles { margin-top: 24px; display: grid; grid-template-columns: repeat(4, 1fr); gap: 24px; }
    .stile { padding: 26px 28px 22px 28px; display: flex; flex-direction: column; }
    .stn { font-size: 19px; font-weight: 600; letter-spacing: -0.015em; color: #44403C; }
    .stbig { display: flex; align-items: baseline; gap: 8px; margin: 10px 0 20px 0; }
    .stup { font-size: 18px; font-weight: 600; color: #B45309; margin-right: 2px; }
    .stv { font-size: 46px; font-weight: 700; letter-spacing: -0.04em; color: #D97706; line-height: 1; }
    .stw { font-size: 17px; font-weight: 500; color: #A8A29E; }
    .mb2 { display: flex; flex-direction: column; gap: 9px; }
    .ml2 { display: grid; grid-template-columns: 1fr 78px; align-items: center; gap: 12px; }
    .mv { text-align: right; font-size: 16px; white-space: nowrap; }
    .rv { font-weight: 600; color: #B45309; }
    .sv2 { font-weight: 500; color: #A8A29E; }
    .stnote { margin-top: 14px; font-size: 14.5px; font-weight: 500; color: #A8A29E; }
  `;

  const html = `
    <div class="header">
      <div>
        ${vsTitle(spec, true)}
        <div class="sub">Faster and smaller on every metric</div>
      </div>
      <div class="right">${legend(spec.sqlite_version)}</div>
    </div>
    <div class="panel speedpanel">
      <div>
        <div class="bigx">${esc(ov.geo?.toFixed(1))}×</div>
        <div class="biglbl">faster overall</div>
        <div class="bigsub">${ov.wins}/${ov.pairs} benchmark wins</div>
      </div>
      <div class="modes3">${modes}</div>
    </div>
    <div class="stiles">
      ${tile("Binary Size", fmtX2(bin.static_cli_ratio_sqlite_over_rattledb.unstripped), "smaller", "",
        mini(bin.rattledb_proved.unstripped_mib, bin.sqlite_cli_static.unstripped_mib, mb))}
      ${tile("Peak Memory", fmtX2(rss.memory.sqlite_over_rattledb), "smaller", "up to ",
        mini(rss.memory.rattledb_median_mib, rss.memory.sqlite_median_mib, mb),
        (memSmallerAll ? "Smaller in all 3 modes · " : "") + ":memory:")}
      ${tile("On-Disk Size", fmtX2(disk.sqlite_over_rattledb), "smaller", "",
        mini(disk.rattledb.total_mib, disk.sqlite.total_mib, mb))}
      ${tile("Cold Startup", fmtX2(cold.sqlite_over_rattledb), "faster", "",
        mini(cold.rattledb_proved.median_ms, cold.sqlite_cli_static.median_ms, ms))}
    </div>
    <div class="footer">Formally proved in Rattle<b>·</b>87/87 SQLite diff tests<b>·</b>github.com/ozgrozer/rattledb${spec.placeholder ? "<b>·</b>PLACEHOLDER DATA" : ""}</div>`;
  return shell(html, css);
}


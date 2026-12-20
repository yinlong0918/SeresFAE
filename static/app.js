const $ = s => document.querySelector(s);
let records = [], filterStatus = "", filterSale = "", filterPhoto = false, editingId = null, expandedId = null, curPage = "records", currentUser = null;
let batchMode = false, fieldFilter = null;
const selectedIds = new Set();

async function api(path, opts = {}) {
  const r = await fetch(path, {
    headers: { "Content-Type": "application/json" },
    ...opts,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  if (r.status === 401 && path !== "/api/me" && !path.startsWith("/api/auth")) { showAuth(); throw new Error("unauthorized"); }
  return r;
}
const esc = s => (s || "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

/* 导出文件传服务端换带文件名的 URL——blob 链接在 iOS 分享/保存时会丢文件名 */
async function uploadExport(blob, fname) {
  const r = await fetch("/api/export", {
    method: "POST", body: blob,
    headers: { "x-file-mime": blob.type || "application/octet-stream" },
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || !d.token) throw new Error("上传失败");
  return `/export/${d.token}/${encodeURIComponent(fname)}`;
}

/* 输入框：聚焦自动全选，便于直接覆盖输入或删除；右侧 × 一键清空 */
document.addEventListener("focusin", e => {
  const el = e.target;
  const ok = el.tagName === "TEXTAREA" ||
    (el.tagName === "INPUT" && !["checkbox", "radio", "date", "datetime-local", "button", "submit"].includes(el.type));
  if (ok && el.value) setTimeout(() => el.select(), 0);
});
function enableClearable(el) {
  if (!el) return;
  const wrap = document.createElement("div");
  wrap.className = "clr-wrap";
  el.parentNode.insertBefore(wrap, el);
  wrap.appendChild(el);
  const btn = document.createElement("button");
  btn.type = "button"; btn.className = "clr-btn"; btn.textContent = "×"; btn.tabIndex = -1;
  const sync = () => btn.hidden = !el.value;
  btn.onclick = () => { el.value = ""; el.dispatchEvent(new Event("input", { bubbles: true })); sync(); el.focus(); };
  el.addEventListener("input", sync);
  wrap.appendChild(btn);
  sync();
}
["#q", "#quick-text", "#r-vehicle", "#r-symptom", "#r-cause", "#r-action", "#r-remark"]
  .forEach(s => enableClearable($(s)));

/* 文本域：默认一行，随内容自动长高 */
function autoGrow(el) {
  if (!el) return;
  const grow = () => { el.style.height = "auto"; el.style.height = Math.min(el.scrollHeight, 220) + "px"; };
  el.addEventListener("input", grow);
  el._grow = grow;
}
["#r-symptom", "#r-cause", "#r-action", "#r-remark"].forEach(s => autoGrow($(s)));

/* ---------- 照片 ---------- */
let pendingPhotos = [];   // 待上传的 File
function renderPhotoStrip(existing) {
  const strip = $("#photo-strip");
  const items = [];
  (existing || []).forEach(pid =>
    items.push(`<div class="ph-item"><a href="/api/photos/${pid}" target="_blank"><img src="/api/photos/${pid}" loading="lazy"></a>
      <button type="button" class="ph-x" data-pid="${pid}" title="删除">×</button></div>`));
  pendingPhotos.forEach((f, i) =>
    items.push(`<div class="ph-item"><img src="${f._url}" >
      <button type="button" class="ph-x" data-new="${i}" title="移除">×</button></div>`));
  strip.hidden = !items.length;
  strip.innerHTML = items.join("");
  strip.querySelectorAll(".ph-x").forEach(el => el.onclick = async e => {
    e.preventDefault();
    if (el.dataset.pid !== undefined) {
      await api(`/api/photos/${el.dataset.pid}`, { method: "DELETE" });
      const idx = existing.indexOf(+el.dataset.pid);
      if (idx >= 0) existing.splice(idx, 1);
    } else {
      URL.revokeObjectURL(pendingPhotos[+el.dataset.new]._url);
      pendingPhotos.splice(+el.dataset.new, 1);
    }
    renderPhotoStrip(existing);
  });
}
$("#r-photos").addEventListener("change", () => {
  for (const f of $("#r-photos").files) {
    if (!f.type.startsWith("image/")) continue;
    f._url = URL.createObjectURL(f);
    pendingPhotos.push(f);
  }
  $("#r-photos").value = "";
  renderPhotoStrip(editingPhotos);
});
let editingPhotos = [];
async function resizeImage(file) {
  const img = await new Promise((res, rej) => {
    const i = new Image();
    i.onload = () => res(i); i.onerror = rej; i.src = file._url;
  });
  const max = 1600, scale = Math.min(1, max / Math.max(img.width, img.height));
  if (scale === 1 && file.size < 1200 * 1024) return file;
  const c = document.createElement("canvas");
  c.width = Math.round(img.width * scale); c.height = Math.round(img.height * scale);
  c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
  const blob = await new Promise(res => c.toBlob(res, "image/jpeg", 0.82));
  return new File([blob], file.name.replace(/\.\w+$/, "") + ".jpg", { type: "image/jpeg" });
}
async function uploadPendingPhotos(rid) {
  for (const f of pendingPhotos) {
    const blob = await resizeImage(f).catch(() => f);
    const fd = new FormData();
    fd.append("files", blob, "photo.jpg");
    await fetch(`/api/records/${rid}/photos`, { method: "POST", body: fd, credentials: "same-origin" });
    URL.revokeObjectURL(f._url);
  }
  pendingPhotos = [];
}

/* ---------- 页面切换 ---------- */
const TITLES = { records: "现场支持记录", quick: "记一笔", stats: "统计分析", me: "我的" };
function showPage(p) {
  curPage = p;
  document.querySelectorAll(".page").forEach(el => el.hidden = true);
  $("#page-" + p).hidden = false;
  document.querySelectorAll(".tb").forEach(el => el.classList.toggle("active", el.dataset.page === p));
  $("#page-title").textContent = TITLES[p];
  if (p === "stats") loadStatsPage();
  if (p === "me") loadMePage();
}
document.querySelectorAll(".tb").forEach(el => el.onclick = () => showPage(el.dataset.page));

/* ---------- 刷新：按钮 + 下拉 + 自动 ---------- */
async function refreshCurrentPage() {
  if (!currentUser) return;
  if (curPage === "records") await Promise.all([loadChips(), loadRecords()]);
  else if (curPage === "stats") await loadStatsPage();
  else if (curPage === "me") await loadMePage();
}
$("#btn-refresh").onclick = async () => { $("#btn-refresh").classList.add("spin"); await refreshCurrentPage(); $("#btn-refresh").classList.remove("spin"); };

/* ---------- 导出：Excel（记录）/ PDF（统计），库按需加载 ---------- */
const loadJs = src => new Promise((res, rej) => {
  const s = document.createElement("script");
  s.src = src; s.onload = res; s.onerror = () => rej(new Error(src));
  document.head.appendChild(s);
});

let exportPool = [], catRules = {}, actRules = {}, updXCount = () => {};

const msSet = id => new Set([...$(`#${id}`).querySelectorAll("input:not([data-all]):checked")].map(i => i.value));

const xFilters = () => ({
  df: $("#x-date-from").value, dt: $("#x-date-to").value,
  v: $("#x-vehicle").value.trim(),
  st: msSet("x-ms-status"), cats: msSet("x-ms-cat"), acts: msSet("x-ms-act"),
  rp: $("#x-reporter").value, ow: $("#x-owner").value,
});

function matchKw(r, rules, fields, set) {
  if (!set.size) return false;
  const text = fields.map(k => r[k] || "").join(" ");
  const hits = Object.keys(rules).filter(l => rules[l].some(kw => kw && text.includes(kw)));
  return [...set].some(l => l === "其他" ? !hits.length : hits.includes(l));
}

function filterExport(list) {
  const f = xFilters();
  return list.filter(r =>
    (!f.df || (r.report_date || "") >= f.df) &&
    (!f.dt || (r.report_date || "") <= f.dt + " 23:59") &&
    (!f.v || (r.vehicle_no || "").includes(f.v)) &&
    f.st.has(r.status) &&
    (!f.rp || r.reporter === f.rp) &&
    (!f.ow || r.owner === f.ow) &&
    matchKw(r, catRules, ["symptom", "cause"], f.cats) &&
    matchKw(r, actRules, ["action", "remark"], f.acts));
}

function buildMs(id, items) {
  $(`#${id}`).innerHTML =
    `<label class="ms-all on"><input type="checkbox" data-all checked>全选</label>` +
    items.map(v => `<label class="on"><input type="checkbox" value="${esc(v)}" checked>${esc(v)}</label>`).join("");
}

function onXChange(e) {
  const cb = e.target;
  if (cb.type === "checkbox") {
    const ms = cb.closest(".ms");
    if (cb.hasAttribute("data-all")) {
      ms.querySelectorAll("input:not([data-all])").forEach(i => {
        i.checked = cb.checked; i.closest("label").classList.toggle("on", cb.checked);
      });
    } else {
      cb.closest("label").classList.toggle("on", cb.checked);
      const boxes = [...ms.querySelectorAll("input:not([data-all])")];
      const allCb = ms.querySelector("input[data-all]");
      const all = boxes.every(i => i.checked);
      allCb.checked = all;
      allCb.closest("label").classList.toggle("on", all);
    }
  }
  updXCount();
}

async function exportXlsx(list, w) {
  await loadJs("/static/vendor/xlsx.full.min.js");
  const fields = [["日期", "report_date"], ["车编号", "vehicle_no"], ["销售状态", "sale_status"], ["城市", "city"], ["现象", "symptom"], ["原因", "cause"], ["措施", "action"], ["状态", "status"], ["记录人", "reporter"], ["解决人", "owner"], ["备注", "remark"]];
  const rows = list.map(r => Object.fromEntries(fields.map(([zh, k]) => [zh, r[k] || ""])));
  const ws = XLSX.utils.json_to_sheet(rows);
  ws["!cols"] = [16, 12, 30, 30, 30, 8, 10, 10, 20].map(wch => ({ wch }));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, "现场支持记录");
  const fname = `现场支持记录明细_${new Date().toISOString().slice(0, 10)}.xlsx`;
  if (w) {
    const data = XLSX.write(wb, { bookType: "xlsx", type: "array" });
    const url = await uploadExport(new Blob([data], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }), fname);
    const head = fields.map(([zh]) => `<th>${zh}</th>`).join("");
    const body = list.map(r => `<tr>${fields.map(([, k]) => `<td>${esc(r[k])}</td>`).join("")}</tr>`).join("");
    w.document.write(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${fname}</title>
      <style>body{font-family:sans-serif;padding:12px;margin:0}table{border-collapse:collapse;width:100%;font-size:13px}th,td{border:1px solid #d1d5db;padding:6px 8px;text-align:left;vertical-align:top}th{background:#eff6ff;white-space:nowrap}
      .dl{display:block;text-align:center;background:#2563eb;color:#fff;padding:13px;border-radius:8px;border:none;font-weight:600;margin:0 0 12px;font-size:15px;width:100%;box-sizing:border-box}</style></head><body>
      <button class="dl" onclick="sendFile()">⬇ 下载/转发 Excel 文件（${list.length} 条）</button>
      <a id="dl" href="${url}" download="${fname}" hidden></a>
      <table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>
      <script>async function sendFile(){try{const r=await fetch(document.getElementById("dl").href);const b=await r.blob();const f=new File([b],${JSON.stringify(fname)},{type:b.type});if(navigator.canShare&&navigator.canShare({files:[f]})){await navigator.share({files:[f],title:${JSON.stringify(fname)}});return;}}catch(e){}document.getElementById("dl").click();}<\/script>
      </body></html>`);
    w.document.close();
    toast(`已生成 ${list.length} 条`);
  } else {
    XLSX.writeFile(wb, fname);
    toast(`已导出 ${list.length} 条`);
  }
}

$("#btn-xlsx").onclick = async () => {
  const [r, st] = await Promise.all([api("/api/records?q=&status="), api("/api/stats")]);
  exportPool = await r.json();
  if (!exportPool.length) { toast("没有记录可导出", false); return; }
  const s = await st.json();
  catRules = Object.fromEntries((s.categories || []).map(c => [c.label, (c.kw || "").split("|")]));
  actRules = Object.fromEntries((s.actions || []).map(a => [a.label, (a.kw || "").split("|")]));
  const opts = k => [...new Set(exportPool.map(x => x[k]).filter(Boolean))].sort()
    .map(n => `<option>${esc(n)}</option>`).join("");
  $("#x-reporter").innerHTML = `<option value="">全部</option>` + opts("reporter");
  $("#x-owner").innerHTML = `<option value="">全部</option>` + opts("owner");
  buildMs("x-ms-status", STATUSES);
  buildMs("x-ms-cat", [...Object.keys(catRules), "其他"]);
  buildMs("x-ms-act", [...Object.keys(actRules), "其他"]);
  $("#x-modal").onchange = onXChange;
  updXCount = () => { $("#x-count").textContent = `筛选命中 ${filterExport(exportPool).length} / ${exportPool.length} 条`; };
  $("#x-modal").querySelectorAll("input,select").forEach(el => { el.oninput = updXCount; });
  updXCount();
  $("#x-modal").hidden = false;
};

$("#x-close").onclick = () => { $("#x-modal").hidden = true; };
$("#x-modal").onclick = e => { if (e.target === $("#x-modal")) $("#x-modal").hidden = true; };
$("#x-clear").onclick = () => {
  $("#x-modal").querySelectorAll("input:not([type=checkbox]),select").forEach(el => { el.value = ""; });
  $("#x-modal").querySelectorAll(".ms input").forEach(i => {
    i.checked = true; i.closest("label").classList.add("on");
  });
  updXCount();
};
$("#x-all").onclick = async () => {
  const w = window.open("", "_blank");
  $("#x-modal").hidden = true;
  try { await exportXlsx(exportPool, w); } catch (e) { if (w) w.close(); toast("导出失败", false); }
};
$("#x-go").onclick = async () => {
  const list = filterExport(exportPool);
  if (!list.length) { toast("筛选结果为空", false); return; }
  const w = window.open("", "_blank");
  $("#x-modal").hidden = true;
  try { await exportXlsx(list, w); } catch (e) { if (w) w.close(); toast("导出失败", false); }
};

$("#btn-pdf").onclick = exportStatsPdf;
$("#x-pdf").onclick = () => { $("#x-modal").hidden = true; exportStatsPdf(); };
async function exportStatsPdf() {
  const el = $("#stats-body");
  if (!el || !el.innerHTML.trim()) {
    try { await loadStatsPage(); } catch (_) {}
  }
  if (!$("#stats-body") || !$("#stats-body").innerHTML.trim()) { toast("统计还没有数据", false); return; }
  const w = window.open("", "_blank");
  toast("正在生成PDF…");
  try {
    await loadJs("/static/vendor/html2canvas.min.js");
    await loadJs("/static/vendor/jspdf.umd.min.js");
    const canvas = await html2canvas(el, { scale: 2, backgroundColor: "#f3f4f6" });
    const { jsPDF } = window.jspdf;
    const pdf = new jsPDF("p", "mm", "a4");
    const margin = 8, pageW = 210, pageH = 297;
    const imgW = pageW - margin * 2;
    const pagePx = Math.floor(canvas.width * (pageH - margin * 2) / imgW);
    let y = 0, first = true;
    while (y < canvas.height) {
      const h = Math.min(pagePx, canvas.height - y);
      const c = document.createElement("canvas");
      c.width = canvas.width; c.height = h;
      c.getContext("2d").drawImage(canvas, 0, y, canvas.width, h, 0, 0, canvas.width, h);
      if (!first) pdf.addPage(); else first = false;
      pdf.addImage(c.toDataURL("image/jpeg", 0.92), "JPEG", margin, margin, imgW, h * imgW / canvas.width);
      y += h;
    }
    const fname = `现场支持汇总统计_${new Date().toISOString().slice(0, 10)}.pdf`;
    pdf.setProperties({ title: fname });
    if (w) {
      const url = await uploadExport(pdf.output("blob"), fname);
      w.document.write(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${fname}</title>
        <style>body{font-family:sans-serif;padding:12px;margin:0;display:flex;flex-direction:column;height:100vh;box-sizing:border-box}
        .dl{display:block;text-align:center;background:#2563eb;color:#fff;padding:13px;border-radius:8px;border:none;text-decoration:none;font-weight:600;margin-bottom:6px;font-size:15px}
        .dl2{display:block;text-align:center;color:#2563eb;padding:8px;font-size:14px;text-decoration:none;margin-bottom:8px}
        iframe{flex:1;border:1px solid #e5e7eb;border-radius:8px;width:100%;min-height:50vh}</style></head><body>
        <button class="dl" onclick="sendFile()">⬇ 下载/转发 PDF 文件</button>
        <a class="dl2" href="${url}" target="_blank">在新窗口中查看</a>
        <a id="dl" href="${url}" download="${fname}" hidden></a>
        <iframe src="${url}"></iframe>
        <script>async function sendFile(){try{const r=await fetch(document.getElementById("dl").href);const b=await r.blob();const f=new File([b],${JSON.stringify(fname)},{type:"application/pdf"});if(navigator.canShare&&navigator.canShare({files:[f]})){await navigator.share({files:[f],title:${JSON.stringify(fname)}});return;}}catch(e){}document.getElementById("dl").click();}<\/script>
        </body></html>`);
      w.document.close();
    }
    else pdf.save(fname);
    toast("已生成 PDF");
  } catch (e) { if (w) w.close(); toast("导出失败", false); }
};

let pullStartY = 0, pullDy = 0, pullActive = false;
const PTR_MIN = 72;
function pullBlocked() {
  return $("#modal") && !$("#modal").hidden;
}
function inScrollable(node) {
  for (let el = node; el && el !== document.body; el = el.parentElement) {
    if (el.id === "pages") return false;   // 主滚动区交给下拉刷新
    const oy = getComputedStyle(el).overflowY;
    if ((oy === "auto" || oy === "scroll") && el.scrollHeight > el.clientHeight + 2) return true;
  }
  return false;
}
const pagesTop = () => $("#pages")?.scrollTop || 0;
document.addEventListener("touchstart", e => {
  pullActive = !pullBlocked() && pagesTop() <= 0 && !inScrollable(e.target);
  pullStartY = e.touches[0].clientY; pullDy = 0;
}, { passive: true });
document.addEventListener("touchmove", e => {
  if (!pullActive) return;
  if (pagesTop() > 0) { pullActive = false; $("#ptr").hidden = true; return; }
  pullDy = e.touches[0].clientY - pullStartY;
  if (pullDy > 8) {
    e.preventDefault();
    const d = Math.min(pullDy * 0.5, 90);
    const p = $("#ptr");
    p.hidden = false;
    p.style.top = d - 36 + "px";
    p.textContent = pullDy > PTR_MIN ? "↑ 松开刷新" : "↓ 下拉刷新";
  }
}, { passive: false });
document.addEventListener("touchend", async () => {
  if (!pullActive) return;
  pullActive = false;
  const p = $("#ptr");
  if (pullDy > PTR_MIN) {
    p.textContent = "刷新中…"; p.style.top = "14px";
    await refreshCurrentPage();
    setTimeout(() => { p.hidden = true; p.style.top = ""; }, 500);
  } else {
    p.hidden = true; p.style.top = "";
  }
  pullDy = 0;
});
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) refreshCurrentPage();
});
setInterval(() => { if (!document.hidden) refreshCurrentPage(); }, 60000);

/* ---------- 登录/注册（昵称即账号） ---------- */
function _devStore() { try { return JSON.parse(localStorage.getItem("fae_dev") || "{}"); } catch (_) { return {}; } }
function saveDevice(nickname, token) {
  const d = _devStore(); d[nickname] = token;
  localStorage.setItem("fae_dev", JSON.stringify(d));
}
function renderDevChips() {
  const dev = _devStore(), names = Object.keys(dev), box = $("#dev-chips");
  $("#dev-sec").hidden = !names.length;
  if (!names.length) return;
  box.innerHTML = names.map(n =>
    `<button class="uchip devchip" data-n="${esc(n)}">${esc(window.NAME_INITIALS?.[n] || "···")}<span class="dev-x" data-x="${esc(n)}">×</span></button>`).join("");
  box.querySelectorAll(".devchip").forEach(el => el.onclick = () => deviceLogin(el.dataset.n));
  box.querySelectorAll(".dev-x").forEach(el => el.onclick = e => {
    e.stopPropagation();
    const d = _devStore(); delete d[el.dataset.x];
    localStorage.setItem("fae_dev", JSON.stringify(d));
    renderDevChips();
    loadUserChips();
  });
}
async function deviceLogin(nickname) {
  const dev = _devStore(), token = dev[nickname];
  if (!token) return;
  const r = await api("/api/auth/device", { method: "POST", body: { token } });
  if (r.ok) { location.reload(); return; }
  delete dev[nickname];
  localStorage.setItem("fae_dev", JSON.stringify(dev));
  renderDevChips();
  loadUserChips();
  $("#auth-msg").textContent = "本机凭证已失效，请输PIN登录";
}

async function loadUserChips() {
  const r = await api("/api/auth/users");
  const known = _devStore();
  const all = await r.json();
  window.NAME_INITIALS = Object.fromEntries(all.map(u => [u.nickname, u.initial]));
  renderDevChips();
  const users = all.filter(u => !(u.approved && known[u.nickname]));
  $("#user-chips").innerHTML = users.map(u =>
    `<button class="uchip ${u.approved && !u.disabled ? "" : "uchip-pending"}" data-n="${esc(u.nickname)}" data-i="${esc(u.initial)}">${esc(u.initial)}${!u.approved ? " ⏳" : u.disabled ? " ⛔" : u.has_pin ? " 🔒" : ""}</button>`).join("");
  $("#user-chips").querySelectorAll(".uchip").forEach(el =>
    el.onclick = () => {
      selNick = el.dataset.n;
      $("#f-nickname").value = el.dataset.i;
      $("#f-pin").hidden = false;
      $("#f-pin").value = "";
      $("#f-pin").focus();        // 必须在点击手势内同步聚焦，手机才会弹数字键盘
      doAuth();
    });
}

let authStep = "login";                       // login | activate | register
let selNick = "";                             // 点胶囊选中的真实昵称（界面只显示首字母）
function setAuthStep(step, nickname, shown) {
  authStep = step;
  $("#f-pin").hidden = false;
  $("#f-pin").value = "";
  $("#f-pin").placeholder = step === "login" ? "输入你的PIN" : "设置一个PIN（4-8位数字）";
  $("#btn-auth").textContent = step === "login" ? "进入" : "设好PIN，进入";
  $("#f-intro").hidden = step !== "register";
  if (step === "register") $("#f-intro").value = "";
  $("#auth-msg").textContent = step === "login"
    ? "请输入PIN"
    : `「${shown || nickname}」${step === "activate" ? "首次使用" : "新加入"}，设个PIN以后用它登录`;
  setTimeout(() => $("#f-pin").focus(), 50);
}

async function doAuth() {
  const shown = $("#f-nickname").value.trim();
  const nickname = selNick || shown, pin = $("#f-pin").value;
  if (!nickname) { $("#auth-msg").textContent = "先输入昵称"; return; }
  const ep = authStep === "login" ? "login" : authStep;   // activate | register
  const r = await api("/api/auth/" + ep, { method: "POST", body: { nickname, pin, intro: $("#f-intro").value } });
  const d = await r.json().catch(() => ({}));
  if (r.ok && authStep === "register") {                                    // 注册成功 → 待审批
    authStep = "login";
    $("#f-pin").hidden = true; $("#f-pin").value = ""; $("#f-pin").placeholder = "该昵称设过PIN，请输入";
    $("#auth-msg").textContent = "✓ 已提交，等管理员同意后就能进";
    $("#auth-msg").style.color = "#15803d";
    setTimeout(() => { $("#auth-msg").style.color = ""; loadUserChips(); }, 2000);
    return;
  }
  if (r.ok) { authStep = "login"; if (d.device_token) saveDevice(d.nickname, d.device_token); location.reload(); return; }
  if (r.status === 428) { setAuthStep("activate", nickname, shown); return; }   // 预置名单，首次设PIN
  if (r.status === 401 || r.status === 429) { setAuthStep("login", nickname, shown); $("#auth-msg").textContent = d.detail || "PIN 错误"; return; }
  if (r.status === 403) { $("#auth-msg").textContent = d.detail || "账号待审批"; $("#f-pin").hidden = true; authStep = "login"; return; }
  if (r.status === 404) {                                                     // 新同事
    if (confirm(`新同事「${shown}」加入记录组？（需管理员审批）`)) setAuthStep("register", nickname, shown);
    return;
  }
  if (r.status === 409) { setAuthStep("login", nickname, shown); return; }
  $("#auth-msg").textContent = d.detail || "操作失败";
}
$("#btn-auth").onclick = doAuth;
$("#f-nickname").addEventListener("input", () => selNick = "");
$("#f-nickname").addEventListener("keydown", e => { if (e.key === "Enter") doAuth(); });
$("#f-pin").addEventListener("keydown", e => { if (e.key === "Enter") doAuth(); });
$("#f-pin").hidden = true;

function showAuth() {
  selNick = "";
  $("#f-nickname").value = "";
  $("#f-pin").value = "";
  $("#main-view").hidden = true;
  $("#auth-view").hidden = false;
  renderDevChips();
  loadUserChips();
}

async function enterMain(user) {
  currentUser = user;
  $("#auth-view").hidden = true;
  $("#main-view").hidden = false;
  $("#me").textContent = user.display_name || user.nickname;
  const us = await fetch("/api/auth/users").then(r => r.json()).catch(() => []);
  window.USER_ALIAS = Object.fromEntries(us.map(u => [u.nickname, u.alias || ""]));
  await Promise.all([loadChips(), loadRecords()]);
  if (user.role === "admin") refreshPendingBadge();
  {
    const opts = us.filter(u => u.approved && !u.disabled).map(u =>
      `<option value="${esc(u.nickname)}">${esc(u.nickname)}${u.alias ? "（" + esc(u.alias) + "）" : ""}</option>`).join("");
    document.querySelectorAll(".member-pick").forEach(sel => {
      sel.innerHTML = '<option value="">选择成员</option>' + opts;
      setMemberSelect(sel, sel._want || "");
    });
  }
}
/* 成员下拉即字段真值：值不在选项里时补临时项显示 */
function setMemberSelect(sel, val) {
  sel._want = val || "";
  if (val && ![...sel.options].some(o => o.value === val))
    sel.insertAdjacentHTML("beforeend", `<option value="${esc(val)}">${esc(val)}</option>`);
  sel.value = val || "";
}
function lockPickRow(el, lock) {
  el.disabled = lock;
  el.closest(".pickrow")?.querySelectorAll("select,input,button").forEach(x => x.disabled = lock);
}
/* ＋：把输入框里的新名字加进下拉并选中 */
function addPickOption(plus) {
  const sel = $(plus.dataset.sel), inp = $(plus.dataset.inp);
  const name = (inp?.value || "").trim();
  if (!sel || !name) return;
  if (![...sel.options].some(o => o.value === name))
    sel.insertAdjacentHTML("beforeend", `<option value="${esc(name)}">${esc(name)}</option>`);
  sel.value = name;
  inp.value = "";
}
document.addEventListener("click", e => {
  const plus = e.target.closest(".pick-plus");
  if (plus) addPickOption(plus);
});
document.addEventListener("keydown", e => {
  if (e.key === "Enter" && e.target.id === "r-expected-new") {
    e.preventDefault();
    addPickOption(e.target.closest(".pickrow").querySelector(".pick-plus"));
  }
});

function updatePendingBadge(n) {
  const b = $("#me-badge");
  b.hidden = !n;
  b.textContent = n;
}
async function refreshPendingBadge() {
  try { updatePendingBadge((await api("/api/admin/pending").then(r => r.json())).length); } catch (_) {}
}

/* ---------- 我的页：账号 / 审批 / 成员管理 ---------- */
async function loadMePage() {
  const u = currentUser;
  $("#me-name").textContent = u.display_name || u.nickname;
  $("#me-alias").textContent = u.alias || "";
  const badge = $("#me-role");
  badge.textContent = u.role === "admin" ? "管理员" : "成员";
  badge.className = "badge " + (u.role === "admin" ? "ok" : "wip");
  const isAdmin = u.role === "admin";
  $("#card-pending").hidden = !isAdmin;
  $("#card-members").hidden = !isAdmin;
  loadChanges();
  if (!isAdmin) return;
  let pend, users;
  try {
    [pend, users] = await Promise.all([
      api("/api/admin/pending").then(r => r.json()),
      api("/api/admin/users").then(r => r.json()),
    ]);
  } catch (e) {
    $("#pending-list").innerHTML = '<div class="load-err">加载失败，下拉刷新或重新进入本页</div>';
    return;
  }
  updatePendingBadge(pend.length);
  $("#pending-list").innerHTML = pend.length
    ? pend.map(x => `<div class="pend-row">
        <span class="pend-name">${esc(x.nickname)}${x.intro ? `<span class="pend-intro">${esc(x.intro)}</span>` : ""}</span>
        <button class="primary sm adm-approve" data-id="${x.id}">同意</button>
        <button class="danger sm adm-reject" data-id="${x.id}">拒绝</button>
      </div>`).join("")
    : '<div class="empty">没有待审批的人</div>';
  $("#member-list").innerHTML = users.map(x => `<div class="pend-row">
      <span class="pend-name">${esc(x.nickname)}${x.id === u.id ? "（我）" : ""}${x.disabled ? " ⛔" : ""}${x.alias ? `<span class="pend-intro">${esc(x.alias)}</span>` : ""}</span>
      <span class="pend-time">${!x.approved ? "待审批" : (x.disabled ? "已停用" : (x.role === "admin" ? "管理员" : "成员") + (x.has_pin ? "" : "·未设PIN"))}</span>
      ${x.approved && !/[一-鿿]/.test(x.nickname) ? `<button class="secondary sm adm-alias" data-id="${x.id}" data-n="${esc(x.nickname)}" data-a="${esc(x.alias || "")}">别名</button>` : ""}
      ${x.approved && x.id !== u.id
        ? `<button class="secondary sm adm-role" data-id="${x.id}" data-r="${x.role}">${x.role === "admin" ? "取消管理员" : "设为管理员"}</button>
           <button class="secondary sm adm-disable" data-id="${x.id}" data-d="${x.disabled ? 0 : 1}">${x.disabled ? "启用" : "停用"}</button>
           <button class="danger sm adm-del" data-id="${x.id}" data-n="${esc(x.nickname)}">删除</button>`
        : ""}
    </div>`).join("");
  document.querySelectorAll(".adm-approve,.adm-reject").forEach(el =>
    el.onclick = async () => {
      await api(`/api/admin/${el.classList.contains("adm-approve") ? "approve" : "reject"}`, { method: "POST", body: { user_id: +el.dataset.id } });
      loadMePage();
    });
  document.querySelectorAll(".adm-role").forEach(el =>
    el.onclick = async () => {
      const r = await api("/api/admin/role", { method: "POST", body: { user_id: +el.dataset.id, role: el.dataset.r === "admin" ? "member" : "admin" } });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) alert(d.detail || "操作失败");
      loadMePage();
    });
  document.querySelectorAll(".adm-disable").forEach(el =>
    el.onclick = async () => {
      const r = await api("/api/admin/disable", { method: "POST", body: { user_id: +el.dataset.id, disabled: el.dataset.d === "1" } });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) alert(d.detail || "操作失败");
      loadMePage();
    });
  document.querySelectorAll(".adm-alias").forEach(el =>
    el.onclick = async () => {
      const v = prompt(`给「${el.dataset.n}」设置别名（留空清除）`, el.dataset.a || "");
      if (v === null) return;
      const r = await api("/api/admin/alias", { method: "POST", body: { user_id: +el.dataset.id, alias: v.trim() } });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) { alert(d.detail || "设置失败"); return; }
      (window.USER_ALIAS || (window.USER_ALIAS = {}))[el.dataset.n] = v.trim();
      loadMePage();
    });
  document.querySelectorAll(".adm-del").forEach(el =>
    el.onclick = async () => {
      if (!confirm(`确定删除账号「${el.dataset.n}」？\n记录里的名字会保留，只是这个账号不能再登录。`)) return;
      const r = await api(`/api/admin/users/${el.dataset.id}`, { method: "DELETE" });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) alert(d.detail || "删除失败");
      loadMePage();
    });
}

const doLogout = async () => { await api("/api/auth/logout", { method: "POST" }); showAuth(); };
$("#btn-logout").onclick = doLogout;
$("#btn-chpin").onclick = () => {
  ["#p-old", "#p-new", "#p-new2"].forEach(id => { $(id).value = ""; });
  $("#p-modal").hidden = false;
};
$("#p-close").onclick = () => { $("#p-modal").hidden = true; };
$("#p-modal").onclick = e => { if (e.target === $("#p-modal")) $("#p-modal").hidden = true; };
$("#p-apply").onclick = async () => {
  const oldPin = $("#p-old").value.trim(), p1 = $("#p-new").value.trim(), p2 = $("#p-new2").value.trim();
  if (!/^\d{4,8}$/.test(p1)) { alert("新 PIN 需为 4-8 位数字"); return; }
  if (p1 !== p2) { alert("两次输入的新 PIN 不一致"); return; }
  const r = await api("/api/auth/change-pin", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ old_pin: oldPin, new_pin: p1 }) });
  const d = await r.json();
  if (!r.ok) { alert(d.detail || "修改失败"); return; }
  $("#p-modal").hidden = true;
  toast("密码已修改");
};
$("#btn-quit").onclick = async () => { if (confirm("确定退出登录？")) doLogout(); };

/* ---------- 更改记录 ---------- */
async function loadChanges() {
  const user = $("#chg-user").value, date = $("#chg-date").value, vno = $("#chg-vno").value.trim();
  const qs = new URLSearchParams();
  if (user) qs.set("user_name", user);
  if (date) qs.set("date", date);
  if (vno) qs.set("vno", vno);
  try {
    const r = await api("/api/changes?" + qs);
    const d = await r.json();
    const sel = $("#chg-user"), cur = sel.value;
    sel.innerHTML = '<option value="">全部成员</option>' +
      d.users.map(u => `<option ${u === cur ? "selected" : ""}>${esc(u)}</option>`).join("");
    $("#chg-list").innerHTML = d.items.length ? d.items.map(c => {
      const ref = c.field === "登录" ? ""
        : c.symptom != null
          ? `<span class="chg-ref">${esc(c.vehicle_no || "无车号")} ${esc((c.symptom || "").slice(0, 14))}</span>`
          : `<span class="chg-ref">#${c.record_id}（已删除）</span>`;
      const diff = c.field === "登录" ? `登录系统（${esc(c.new_value)}）`
        : c.field === "新增" ? `新增记录 ${esc(c.new_value)}`
        : c.field === "删除" ? `删除记录 ${esc(c.old_value)}`
        : `${esc(c.field)}：<b>${esc(c.old_value) || "空"}</b> → <b>${esc(c.new_value) || "空"}</b>`;
      return `<div class="chg-row" data-rid="${c.record_id}" data-cid="${c.id}">
        <div class="chg-del">删除</div>
        <div class="chg-in">
          <div class="chg-t"><span>${esc(c.changed_at.slice(5, 16))} · ${esc(c.user_name)}</span>
            <span class="chg-right">${c.symptom != null ? '<span class="chg-go">定位记录 ›</span>' : ""}<span class="chg-arrow">›</span></span></div>
          <div class="chg-c">${diff} ${ref}</div>
        </div>
      </div>`;
    }).join("") : '<div class="empty">还没有更改记录</div>';
    $("#chg-list").querySelectorAll(".chg-row").forEach(el => {
      const inner = el.querySelector(".chg-in");
      inner.onclick = () => el.classList.toggle("open");
      const go = el.querySelector(".chg-go");
      if (go) go.onclick = e => { e.stopPropagation(); jumpToRecord(+el.dataset.rid); };
      el.querySelector(".chg-del").onclick = async () => {
        if (!confirm("确定删除这条更改记录？")) { inner.style.transform = ""; el._open = false; return; }
        const r = await api(`/api/changes/${el.dataset.cid}`, { method: "DELETE" });
        if (r.ok) el.remove(); else alert("删除失败");
      };
      attachSwipe(el);
    });
  } catch (e) {
    $("#chg-list").innerHTML = '<div class="load-err">加载失败</div>';
  }
}
/* 更改记录：管理员左滑露出删除 */
function attachSwipe(el) {
  if (currentUser?.role !== "admin") return;
  const inner = el.querySelector(".chg-in");
  let sx = 0, sy = 0, dx = 0, swiping = false;
  el.addEventListener("touchstart", e => {
    sx = e.touches[0].clientX; sy = e.touches[0].clientY; dx = 0; swiping = false;
    inner.style.transition = "none";
  }, { passive: true });
  el.addEventListener("touchmove", e => {
    const mx = e.touches[0].clientX - sx, my = e.touches[0].clientY - sy;
    if (!swiping) {
      if (Math.abs(mx) > 10 && Math.abs(mx) > Math.abs(my)) swiping = true;
      else return;
    }
    dx = Math.max(-90, Math.min(0, mx + (el._open ? -90 : 0)));
    inner.style.transform = `translateX(${dx}px)`;
  }, { passive: true });
  const settle = () => {
    inner.style.transition = "";
    if (!swiping) return;
    el._open = dx < -45;
    inner.style.transform = el._open ? "translateX(-90px)" : "";
    swiping = false;
  };
  el.addEventListener("touchend", settle);
  el.addEventListener("touchcancel", () => { swiping = false; inner.style.transition = ""; if (!el._open) inner.style.transform = ""; });
}
async function jumpToRecord(rid) {
  filterStatus = ""; filterSale = ""; filterPhoto = false; $("#q").value = "";
  showPage("records");
  await Promise.all([loadChips(), loadRecords()]);
  if (!records.some(x => x.id === rid)) { alert("这条记录不存在（可能已删除）"); return; }
  expandedId = rid;
  renderList();
  requestAnimationFrame(() =>
    $("#list").querySelector(`tr.rec[data-id="${rid}"]`)?.scrollIntoView({ behavior: "smooth", block: "center" }));
}
$("#chg-user").onchange = loadChanges;
$("#chg-date").onchange = loadChanges;
let chgDeb;
$("#chg-vno").oninput = () => { clearTimeout(chgDeb); chgDeb = setTimeout(loadChanges, 250); };
$("#chg-clear").onclick = () => { $("#chg-user").value = ""; $("#chg-date").value = ""; $("#chg-vno").value = ""; loadChanges(); };

/* ---------- 记录页 ---------- */
function updHeadH() {
  const h = $("#list-head");
  if (h) $("#page-records").style.setProperty("--headh", h.offsetHeight + "px");
}
window.addEventListener("resize", updHeadH);

async function loadChips() {
  const r = await api("/api/stats");
  const s = await r.json();
  const chips = [{ k: "", label: "全部", n: s.total }, { k: "已记录", n: s.by_status["已记录"] || 0 }, { k: "处理中", n: s.by_status["处理中"] || 0 }, { k: "待定", n: s.by_status["待定"] || 0 }, { k: "已解决", n: s.by_status["已解决"] || 0 }];
  $("#stat-row").innerHTML = chips.map(c =>
    `<button class="chip ${filterStatus === c.k ? "active" : ""}" data-s="${c.k}">${c.label || c.k}<span class="n">${c.n}</span></button>`).join("") +
    ["总装", "已售"].map(k =>
      `<button class="chip dim ${filterSale === k ? "active" : ""}" data-sale="${k}">${k}<span class="n">${s.by_sale?.[k] || 0}</span></button>`).join("") +
    `<button class="chip dim ${filterPhoto ? "active" : ""}" id="chip-photo">📷有图<span class="n">${s.n_photos || 0}</span></button>` +
    `<button class="chip" id="btn-batch">☑ 批量</button>`;
  $("#stat-row").querySelectorAll(".chip[data-s]").forEach(el =>
    el.onclick = () => { filterStatus = el.dataset.s; loadChips(); loadRecords(); });
  $("#stat-row").querySelectorAll(".chip[data-sale]").forEach(el =>
    el.onclick = () => { filterSale = filterSale === el.dataset.sale ? "" : el.dataset.sale; loadChips(); loadRecords(); });
  $("#chip-photo").onclick = () => { filterPhoto = !filterPhoto; loadChips(); loadRecords(); };
  $("#btn-batch").onclick = () => toggleBatch();
  updHeadH();
}

function toggleBatch(on) {
  batchMode = on === undefined ? !batchMode : on;
  if (!batchMode) selectedIds.clear();
  expandedId = null;
  $("#batch-bar").hidden = !batchMode;
  $("#b-del").hidden = currentUser?.role !== "admin";
  renderList();
}

async function loadRecords() {
  const qs = new URLSearchParams({ q: $("#q").value, status: filterStatus });
  if (filterSale) qs.set("sale_status", filterSale);
  if (filterPhoto) qs.set("has_photo", "1");
  if (fieldFilter) qs.set(fieldFilter.k, fieldFilter.v);
  const r = await api("/api/records?" + qs);
  records = await r.json();
  renderList();
}

const row = (k, v, long) => v
  ? `<div class="row${long && (v.length > 16 || v.includes("\n")) ? " row-block" : ""}"><span class="k">${k}</span>${esc(v)}</div>` : "";

/* ---------- 表格 + 排序 ---------- */
const COLS = [
  { k: "report_date", label: "日期" },
  { k: "vehicle_no", label: "车编号" },
  { k: "city", label: "城市" },
  { k: "symptom", label: "故障现象" },
  { k: "status", label: "状态" },
  { k: "reporter", label: "记录人" },
  { k: "action", label: "解决措施" },
  { k: "owner", label: "解决人" },
];
const STATUSES = ["已记录", "处理中", "待定", "已解决"];
const statusCls = s => s === "已解决" ? "ok" : s === "处理中" ? "wip" : s === "待定" ? "tbd" : "log";
const isMe = v => !!v && [currentUser?.display_name, currentUser?.nickname].filter(Boolean).includes(v);
const canEditStatus = r => !r || currentUser?.role === "admin" || isMe(r.reporter) || !(r.owner || "").trim();
const aliasOf = n => (window.USER_ALIAS || {})[n] || "";
const withAlias = n => !n ? n : n + (aliasOf(n) ? `（${aliasOf(n)}）` : "");
const nameCell = n => !n ? "—" : esc(n) + (aliasOf(n) ? `<span class="u-alias">${esc(aliasOf(n))}</span>` : "");
let sortKey = "report_date", sortDir = -1;

function sortRecords(list) {
  const cmp = (a, b) => {
    const va = a[sortKey] || "", vb = b[sortKey] || "";
    if (sortKey === "vehicle_no") {
      const na = parseInt(va), nb = parseInt(vb);
      if (!isNaN(na) && !isNaN(nb)) return na - nb;
      if (!isNaN(na)) return -1;
      if (!isNaN(nb)) return 1;
      return va.localeCompare(vb, "zh");
    }
    if (sortKey === "status") return STATUSES.indexOf(va) - STATUSES.indexOf(vb);
    return va.localeCompare(vb, "zh");
  };
  return [...list].sort((a, b) => cmp(a, b) * sortDir || (b.id - a.id));
}

function renderList() {
  $("#empty").hidden = records.length > 0;
  const ff = $("#ffield");
  if (fieldFilter) {
    ff.innerHTML = `<span class="ff-chip">${esc(fieldFilter.label)}＝${esc(fieldFilter.v)} <b id="ff-x">✕</b></span>`;
    $("#ff-x").onclick = () => { fieldFilter = null; loadRecords(); };
  } else ff.innerHTML = "";
  updHeadH();
  const head = COLS.map(c =>
    `<th data-k="${c.k}">${c.label}<span class="arr">${c.k === sortKey ? (sortDir > 0 ? "▲" : "▼") : "⇅"}</span></th>`).join("");
  let body = "";
  for (const r of sortRecords(records)) {
    const open = expandedId === r.id;
    const sel = canEditStatus(r)
      ? `<select class="status-sel badge ${statusCls(r.status)}" data-id="${r.id}">` +
        STATUSES.map(s => `<option ${s === r.status ? "selected" : ""}>${s}</option>`).join("") + `</select>`
      : `<span class="badge ${statusCls(r.status)}">${esc(r.status)}</span>`;
    const [dPart, tPart] = (r.report_date || "").split(" ");
    const dateCell = dPart ? `<div>${esc(dPart.slice(5))}</div>${tPart ? `<div class="d-tm">${esc(tPart.slice(0, 5))}</div>` : ""}` : "—";
    body += `<tr class="rec ${open ? "open" : ""} ${selectedIds.has(r.id) ? "sel" : ""}" data-id="${r.id}">
      ${batchMode ? `<td class="ck"><input type="checkbox" ${selectedIds.has(r.id) ? "checked" : ""}></td>` : ""}
      <td class="c-date">${dateCell}</td>
      <td class="c-vno ${r.vehicle_no ? "" : "none"}">${esc(r.vehicle_no) || "—"}<div class="vno-row2">${(r.photo_ids || []).length ? '<span class="ph-ico" title="有照片">📷</span>' : ""}${r.sale_status ? `<span class="vno-tag ${r.sale_status === "已售" ? "sold" : "assy"}">${esc(r.sale_status)}</span>` : ""}</div></td>
      <td class="c-city">${esc(r.city) || "—"}</td>
      <td class="c-sym"><div class="c-sym-in">${esc(r.symptom)}</div></td>
      <td class="c-st">${sel}</td>
      <td class="c-name">${nameCell(r.reporter)}</td>
      <td class="c-sym"><div class="c-sym-in">${esc(r.action) || "—"}</div></td>
      <td class="c-name">${nameCell(r.owner)}</td>
    </tr>`;
    if (open) body += `<tr class="detail-row"><td colspan="${batchMode ? 9 : 8}">
      <div class="detail">
        ${row("现象", r.symptom, 1)}${row("原因", r.cause, 1)}${row("措施", r.action, 1)}${row("销售状态", r.sale_status)}${row("城市", r.city)}${row("解决人", withAlias(r.owner))}${row("记录人", withAlias(r.reporter))}${row("备注", r.remark)}${row("录入", r.created_at)}
        ${(r.photo_ids || []).length ? `<div class="ph-strip">${r.photo_ids.map(pid =>
          `<a href="/api/photos/${pid}" target="_blank"><div class="ph-item"><img src="/api/photos/${pid}" loading="lazy"></div></a>`).join("")}</div>` : ""}
      </div>
      <div class="meta"><a href="#" class="edit detail-copy" data-id="${r.id}">拷贝</a><a href="#" class="edit detail-edit" data-id="${r.id}">编辑</a><span></span></div>
    </td></tr>`;
  }
  $("#list").innerHTML = `<table class="tbl"><thead><tr>${batchMode ? "<th></th>" : ""}${head}</tr></thead><tbody>${body}</tbody></table>`;
  $("#batch-n").textContent = `已选 ${selectedIds.size} 条`;
  $("#list").querySelectorAll("th[data-k]").forEach(el =>
    el.onclick = () => {
      const k = el.dataset.k;
      if (k === sortKey) sortDir = -sortDir; else { sortKey = k; sortDir = k === "report_date" ? -1 : 1; }
      renderList();
    });
  $("#list").querySelectorAll("tr.rec").forEach(el =>
    el.onclick = e => {
      if (e.target.closest(".edit,.status-sel")) return;
      if (batchMode) {
        const id = +el.dataset.id;
        selectedIds.has(id) ? selectedIds.delete(id) : selectedIds.add(id);
        renderList();
        return;
      }
      expandedId = expandedId === +el.dataset.id ? null : +el.dataset.id;
      renderList();
    });
  $("#list").querySelectorAll(".status-sel").forEach(el =>
    el.onchange = async () => {
      const id = +el.dataset.id, rec = records.find(x => x.id === id);
      const r = await api(`/api/records/${id}/status`, { method: "PATCH", body: { status: el.value } });
      if (r.ok) {
        if (rec) rec.status = el.value;
        el.className = `status-sel badge ${statusCls(el.value)}`;
      } else if (rec) { el.value = rec.status; }
    });
  $("#list").querySelectorAll(".detail-edit").forEach(el =>
    el.onclick = e => { e.preventDefault(); openModal(records.find(x => x.id === +el.dataset.id)); });
  $("#list").querySelectorAll(".detail-copy").forEach(el =>
    el.onclick = e => { e.preventDefault(); copyRecord(records.find(x => x.id === +el.dataset.id)); });
}

async function copyRecord(r) {
  if (!r) return;
  const lines = [
    `【现场支持记录】#${r.id}`,
    r.vehicle_no && `车号：${r.vehicle_no}`,
    r.report_date && `日期：${r.report_date}`,
    r.status && `状态：${r.status}`,
    r.symptom && `现象：${r.symptom}`,
    r.cause && `原因：${r.cause}`,
    r.action && `措施：${r.action}`,
    r.owner && `解决人：${r.owner}`,
    r.reporter && `记录人：${r.reporter}`,
    r.remark && `备注：${r.remark}`,
  ].filter(Boolean).join("\n");
  try {
    await navigator.clipboard.writeText(lines);
    toast("已拷贝，去微信粘贴吧");
  } catch (_) {
    const ta = document.createElement("textarea");
    ta.value = lines;
    ta.style.cssText = "position:fixed;opacity:0";
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand("copy"); toast("已拷贝，去微信粘贴吧"); }
    catch (_) { toast("拷贝失败，请长按文字复制", false); }
    ta.remove();
  }
}

$("#b-all").onclick = () => {
  const all = records.length && records.every(r => selectedIds.has(r.id));
  selectedIds.clear();
  if (!all) records.forEach(r => selectedIds.add(r.id));
  renderList();
};
$("#b-exit").onclick = () => toggleBatch(false);
$("#b-close").onclick = () => { $("#b-modal").hidden = true; };
$("#b-modal").onclick = e => { if (e.target === $("#b-modal")) $("#b-modal").hidden = true; };
$("#b-set").onclick = async () => {
  if (!selectedIds.size) { toast("先勾选记录", false); return; }
  $("#b-count").textContent = `已选 ${selectedIds.size} 条，留空的项不修改`;
  const isAdmin = currentUser?.role === "admin";
  $("#b-modal").querySelectorAll(".b-admin").forEach(el => el.hidden = !isAdmin);
  {
    const r = await api("/api/auth/users");
    const opts = (await r.json()).filter(u => u.approved && !u.disabled)
      .map(u => `<option value="${esc(u.nickname)}">${esc(u.nickname)}${u.alias ? "（" + esc(u.alias) + "）" : ""}</option>`).join("");
    $("#b-owner").innerHTML = `<option value="">— 不变 —</option><option value="__clear__">␣ 清空解决人</option>` + opts;
    if (isAdmin) $("#b-reporter").innerHTML = `<option value="">— 不变 —</option>` + opts;
  }
  $("#b-status").value = "";
  $("#b-sale").value = "";
  $("#b-city").value = "";
  $("#b-symptom").value = "";
  $("#b-action").value = "";
  $("#b-modal").hidden = false;
};
$("#b-apply").onclick = async () => {
  const body = { ids: [...selectedIds], status: $("#b-status").value, sale_status: $("#b-sale").value,
    city: $("#b-city").value.trim(), symptom: $("#b-symptom").value.trim(), action: $("#b-action").value.trim(),
    reporter: $("#b-reporter").value, owner: $("#b-owner").value };
  if (!body.status && !body.sale_status && !body.city && !body.symptom && !body.action && !body.reporter && !body.owner) { toast("先选要改的项", false); return; }
  $("#b-modal").hidden = true;
  const r = await api("/api/records/batch", { method: "POST", body });
  const d = await r.json().catch(() => ({}));
  if (r.ok) {
    toast(`已更新 ${d.ok} 条` + (d.denied ? `，${d.denied} 条无权跳过` : ""));
    toggleBatch(false);
    loadChips(); loadRecords();
  } else toast(d.detail || "批量修改失败", false);
};

$("#b-del").onclick = async () => {
  if (!selectedIds.size) { toast("先勾选记录", false); return; }
  if (!confirm(`确定删除选中的 ${selectedIds.size} 条记录？此操作不可恢复`)) return;
  const r = await api("/api/records/batch", { method: "POST", body: { ids: [...selectedIds], delete: true } });
  const d = await r.json().catch(() => ({}));
  if (r.ok) {
    toast(`已删除 ${d.ok} 条`);
    toggleBatch(false);
    loadChips(); loadRecords();
  } else toast(d.detail || "删除失败", false);
};

let deb;
const queueSearch = () => { clearTimeout(deb); deb = setTimeout(loadRecords, 150); };
{
  const qEl = $("#q");
  qEl.addEventListener("input", queueSearch);
  qEl.addEventListener("keyup", e => { if (!e.isComposing) queueSearch(); });
  qEl.addEventListener("compositionend", queueSearch);
  qEl.addEventListener("change", queueSearch);
}

/* ---------- 快速记录 ---------- */
function parseQuick(text) {
  const LAB = { 车编号: "vehicle_no", 车辆编号: "vehicle_no", 现象: "symptom", 原因: "cause",
    解决方案: "action", 处理措施: "action", 措施: "action", 方案: "action", 状态: "status_kw", 备注: "remark" };
  const out = { vehicle_no: "", symptom: "", cause: "", action: "", status_kw: "", remark: "" };
  const pos = [];
  for (let seg of text.split(/\s+/)) {
    seg = seg.replace(/^\d{1,2}\s*[、．.]\s*/, "").trim();
    if (!seg) continue;
    const m = seg.match(/^(车辆编号|车编号|现象|原因|解决方案|处理措施|措施|方案|状态|备注)\s*[：:：]?\s*(.*)$/s);
    if (m) {
      const f = LAB[m[1]], v = m[2].trim();
      if (!out[f]) out[f] = /^(无|没有|暂无|-)$/.test(v) ? "" : v;
    } else pos.push(seg);
  }
  // 顺序解析：①车编号 ②现象 ③原因 ④解决方案 ⑤状态(可省)
  const head = pos.shift() || "";
  let nums = [], lead;
  if (!out.vehicle_no && /^\d+$/.test(head)) {
    out.vehicle_no = head; lead = "";
  } else {
    nums = head.match(/\d{5,7}/g) || [];
    if (!out.vehicle_no) out.vehicle_no = nums[0] || "";
    lead = /^无车编?号?$/.test(head) ? "" : head.replace(/\d{5,7}/g, " ").replace(/^[\s，,、：:；;。]+/, "").trim();
  }
  // 独立成段的状态词先抽出来，不参与字段分配
  const statusSegs = [];
  const segs2 = [lead, ...pos].filter(Boolean).filter(s =>
    /^(已解决|已修复|已记录|处理中|待定|已过标定|过标定)$/.test(s) ? (statusSegs.push(s), false) : true);
  if (!out.symptom) out.symptom = segs2.shift() || "";
  if (!out.cause) out.cause = segs2.shift() || "";
  if (!out.action) out.action = segs2.shift() || "";
  // 剩余段都归状态/备注
  const tail = [out.status_kw, ...statusSegs, ...segs2].filter(Boolean).join(" ");
  const scan = tail + " " + out.action + " " + out.symptom;
  const tbd = /待定|搁置|挂起/.test(scan);
  const neg = !tbd && /无法解决|未解决|解决不了|待排查|待确认|处理中|交接/.test(scan);
  const solved = !tbd && !neg && /已解决|已修复|修复了?|解决了|恢复正常|恢复正常|恢复|OK|已过标定|过标定/i.test(scan);
  const status = solved ? "已解决" : tbd ? "待定" : neg || /处理中|待排查|待确认|交接/.test(tail) ? "处理中" : "已记录";
  // 从各字段尾部剥离状态词
  for (const f of ["symptom", "cause", "action"])
    out[f] = out[f].replace(/[，,；;。\s]*(已解决|已修复|已记录|处理中|待定|已过标定|过标定)\s*$/, "").trim();
  const rest = segs2;
  if (!out.remark && rest.length) out.remark = rest.join("；");
  if (nums.length > 1) out.remark = (out.remark ? out.remark + "；" : "") + "同批车号: " + nums.slice(1).join("、");
  return { ...out, status };
}

function previewQuick() {
  const text = $("#quick-text").value;
  const has = !!text.trim();
  $("#btn-quick-save").disabled = !has;
  if (!has) { $("#quick-preview").hidden = true; return; }
  const p = parseQuick(text);
  const row2 = (k, v) => v ? `<div class="pr"><span class="pk">${k}</span>${esc(v)}</div>` : "";
  $("#quick-preview").hidden = false;
  $("#quick-preview").innerHTML =
    `<div class="pr"><span class="pk">车编号</span>${esc(p.vehicle_no) || '<span style="color:#9ca3af">无</span>'}</div>` +
    row2("现象", p.symptom) + row2("原因", p.cause) + row2("方案", p.action) +
    `<div class="pr"><span class="pk">状态</span><b style="color:${p.status === "已解决" ? "#15803d" : p.status === "处理中" ? "#b45309" : p.status === "待定" ? "#6d28d9" : "#64748b"}">${p.status}</b></div>` +
    `<div class="pr"><span class="pk">销售状态</span>${esc($("#q-sale").value)}</div>`;
}
$("#quick-text").oninput = previewQuick;
$("#q-sale").onchange = previewQuick;

/* 扫条码：优先实时取景识别（需HTTPS），相机不可用回退拍照解码 */
let scanReader = null, scanCb = null;
const ONED_READERS = ["code_128_reader", "code_39_reader", "code_93_reader", "i2of5_reader",
  "ean_reader", "ean_8_reader", "upc_reader", "codabar_reader"];
async function openScanner(onCode) {
  scanCb = onCode;
  const ov = $("#scan-overlay"), video = $("#scan-video");
  try {
    if (!navigator.mediaDevices?.getUserMedia) throw 0;
    if (typeof Quagga !== "undefined") {           // Quagga 解一维码更强
      ov.hidden = false;
      video.style.display = "none";
      await new Promise((resolve, reject) => Quagga.init({
        inputStream: {
          type: "LiveStream", target: $("#scan-quagga"),
          constraints: { facingMode: "environment", width: { ideal: 1920 }, height: { ideal: 1080 } }
        },
        decoder: { readers: ONED_READERS },
        locator: { patchSize: "medium", halfSample: true },
        locate: true, numOfWorkers: 0, frequency: 10,
      }, err => err ? reject(err) : resolve()));
      scanReader = "quagga";
      Quagga.onDetected(d => {
        const code = (d?.codeResult?.code || "").trim();
        if (!code || !scanCb) return;
        const cb = scanCb;
        closeScanner();
        cb(code);
      });
      Quagga.start();
      return;
    }
    if (typeof ZXing === "undefined") throw 0;
    const hints = new Map();
    hints.set(ZXing.DecodeHintType.TRY_HARDER, true);
    hints.set(ZXing.DecodeHintType.POSSIBLE_FORMATS, [
      ZXing.BarcodeFormat.CODE_128, ZXing.BarcodeFormat.CODE_39, ZXing.BarcodeFormat.CODE_93,
      ZXing.BarcodeFormat.ITF, ZXing.BarcodeFormat.CODABAR,
      ZXing.BarcodeFormat.EAN_13, ZXing.BarcodeFormat.EAN_8, ZXing.BarcodeFormat.UPC_A, ZXing.BarcodeFormat.UPC_E,
      ZXing.BarcodeFormat.QR_CODE, ZXing.BarcodeFormat.DATA_MATRIX,
    ]);
    scanReader = new ZXing.BrowserMultiFormatReader(hints, 150);
    ov.hidden = false;
    video.style.display = "";
    const res = await scanReader.decodeOnceFromConstraints({
      audio: false,
      video: { facingMode: { ideal: "environment" }, width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30 } }
    }, video);
    if (!scanCb) return;   // 用户已取消
    closeScanner();
    closeScanner();
    const code = (res?.getText() || "").trim();
    if (code) scanCb && scanCb(code); else toast("没识别到条码", false);
  } catch (e) {
    closeScanner();
    if (scanCb) $("#scan-file").click();      // 回退：拍照解码
  }
}
function closeScanner() {
  if (scanReader === "quagga") {
    try { Quagga.offDetected(); Quagga.stop(); } catch (_) {}
  } else {
    try { scanReader?.reset(); } catch (_) {}
  }
  scanReader = null;
  const q = $("#scan-quagga");
  if (q) q.innerHTML = "";
  $("#scan-video").style.display = "";
  $("#scan-overlay").hidden = true;
}
$("#scan-cancel").onclick = () => { scanCb = null; closeScanner(); };
$("#scan-photo").onclick = () => { closeScanner(); $("#scan-file").click(); };
$("#scan-file").onchange = async e => {
  const f = e.target.files[0];
  e.target.value = "";
  if (!f) return;
  const url = URL.createObjectURL(f);
  try {
    let code = "";
    if (typeof Quagga !== "undefined") {
      code = await new Promise(res => Quagga.decodeSingle({
        src: url, numOfWorkers: 0, locate: true,
        decoder: { readers: ONED_READERS }
      }, r => res((r?.codeResult?.code || "").trim()))).catch(() => "");
    }
    if (!code) {
      const hints = new Map();
      hints.set(ZXing.DecodeHintType.TRY_HARDER, true);
      const res = await new ZXing.BrowserMultiFormatReader(hints).decodeFromImageUrl(url);
      code = (res?.getText() || "").trim();
    }
    if (!code) throw 0;
    scanCb && scanCb(code);
  } catch (_) {
    toast("没识别到条码，请把条码拍清楚再试", false);
  } finally {
    URL.revokeObjectURL(url);
    scanCb = null;
  }
};
$("#btn-scan").onclick = () => openScanner(code => {
  const ta = $("#quick-text");
  const lines = ta.value.split("\n");
  lines[0] = code;
  ta.value = lines.join("\n");
  ta.dispatchEvent(new Event("input"));
  toast(`已识别车号：${code}`);
});
$("#r-scan").onclick = () => openScanner(code => {
  const inp = $("#r-vehicle");
  inp.value = code;
  inp.dispatchEvent(new Event("input"));
  toast(`已识别车号：${code}`);
});

$("#btn-quick-save").onclick = async () => {
  const p = parseQuick($("#quick-text").value);
  if (!p.symptom) p.symptom = $("#quick-text").value.trim();
  const now = new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 16).replace("T", " ");
  const r = await api("/api/records", { method: "POST", body: { ...p, sale_status: $("#q-sale").value, city: $("#q-city").value, report_date: now } });
  if (!r.ok) { $("#quick-msg").textContent = "保存失败"; return; }
  $("#quick-text").value = "";
  previewQuick();
  $("#quick-msg").textContent = "✓ 已保存，继续记下一条";
  setTimeout(() => $("#quick-msg").textContent = "", 2500);
  loadChips();
};

$("#btn-add-full").onclick = () => openModal(null);

/* 语音输入：点一下开始持续听写，再点一下结束；不支持的环境提示 */
const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
{
  const btn = $("#btn-voice");
  btn.hidden = false;
  if (!SR) {
    btn.classList.add("unavail");
    btn.innerHTML = '🎤 语音输入 <span class="v-off">暂不可用</span>';
    btn.addEventListener("click", () => {
      $("#voice-tip").innerHTML = "⚠️ 这个浏览器不支持语音接口，请点输入框后用<b>键盘上的话筒键</b>说话";
    });
  }
}
if (SR) {
  const btn = $("#btn-voice");
  const ta = $("#quick-text");
  let wantListening = false, rec = null, voiceToken = 0, stoppingRec = null;
  let baseText = "", sessionSegs = [];   // baseText=开听前缀，sessionSegs=本轮已落定的段落（每段一行）
  const setUI = on => {
    btn.classList.toggle("rec", on);
    btn.textContent = on ? "🔴 语音输入中…再按一下结束" : "🎤 语音输入";
  };
  const vlog = m => { const el = $("#voice-tip"); el.textContent = (el.textContent + " " + m).slice(-120); };
  const stop = tip => {
    wantListening = false;
    ++voiceToken;
    const r = rec; rec = null;
    if (r) {
      stoppingRec = r;
      try { r.abort(); } catch (_) {}
      setTimeout(() => { if (stoppingRec === r) stoppingRec = null; }, 800);
    }
    setUI(false);
    if (tip) $("#voice-tip").textContent = tip;
  };
  const start = () => {
    const token = ++voiceToken;
    if (stoppingRec) {   // iOS 上旧会话没释放完就起新实例会静默失效，等它 onend
      setTimeout(() => { if (token === voiceToken) start(); }, 350);
      return;
    }
    rec = new SR();
    wantListening = true;
    setUI(true);
    vlog("开始");
    rec.lang = "zh-CN";
    rec.continuous = true;
    rec.interimResults = true;
    rec.maxAlternatives = 1;
    rec.onresult = ev => {
      if (!wantListening || rec !== ev.target || token !== voiceToken) return;
      let interim = "";
      for (let i = ev.resultIndex; i < ev.results.length; i++) {
        const t = ev.results[i][0].transcript.trim();
        if (!t) continue;
        if (ev.results[i].isFinal) sessionSegs.push(t); else interim = t;
      }
      if (sessionSegs.length === 1) vlog("出字");
      ta.value = baseText + sessionSegs.join("\n") + (interim ? (sessionSegs.length ? "\n" : "") + interim : "");
      ta.dispatchEvent(new Event("input"));
    };
    rec.onerror = ev => {
      if (ev.target === stoppingRec) return;
      if (rec !== ev.target) return;
      vlog("错误:" + ev.error);
      if (["not-allowed", "service-not-allowed", "audio-capture", "network", "language-not-supported"].includes(ev.error))
        stop("⚠️ 语音识别失败：" + ev.error);
    };
    rec.onend = ev => {
      if (ev.target === stoppingRec) { stoppingRec = null; return; }
      if (rec !== ev.target) return;
      vlog("结束");
      if (!wantListening || token !== voiceToken) { rec = null; return; }
      // 停顿会结束本轮（手机端尤其明显）；先试同对象续听，不行再换新实例（同 R08）
      baseText = ta.value ? ta.value.replace(/\n?$/, "\n") : "";
      sessionSegs = [];
      try { rec.start(); vlog("续听"); }
      catch (_) {
        rec = null;
        setTimeout(() => { if (wantListening && token === voiceToken) start(); }, 300);
      }
    };
    try { rec.start(); }
    catch (e) { rec = null; stop("⚠️ 语音识别启动失败：" + (e.message || e)); }
  };
  btn.onclick = () => {
    if (wantListening) stop();
    else {
      $("#voice-tip").textContent = "";
      baseText = ta.value ? ta.value.replace(/\n?$/, "\n") : "";
      sessionSegs = [];
      start();
    }
  };
}

/* ---------- 统计页 ---------- */
function bars(items, color, field) {
  const max = Math.max(...items.map(i => i.count), 1);
  return items.map(i => {
    const kw = i.kw || (i.label && !/未定|未署名/.test(i.label) ? i.label : "");
    return `<div class="bar-row ${kw ? "link" : ""}" ${kw ? `data-kw="${esc(kw)}"` : ""} ${field ? `data-f="${field}"` : ""}><span class="bl">${esc(i.label)}</span>
     <span class="bt"><span class="bf" style="width:${(i.count / max * 100).toFixed(0)}%;${color ? "background:" + color : ""}"></span></span>
     <span class="bc">${i.count}</span></div>`;
  }).join("");
}

const STATUS_COLORS = { "已记录": "#94a3b8", "处理中": "#f59e0b", "待定": "#a78bfa", "已解决": "#22c55e" };
function donut(parts) {
  const total = parts.reduce((s, p) => s + p.count, 0) || 1;
  const R = 54, C = 2 * Math.PI * R;
  let off = C * 0.25;
  const segs = parts.filter(p => p.count).map(p => {
    const len = p.count / total * C;
    const s = `<circle r="${R}" cx="70" cy="70" fill="none" stroke="${p.color}" stroke-width="24"
      stroke-dasharray="${len.toFixed(1)} ${(C - len).toFixed(1)}" stroke-dashoffset="${(-off).toFixed(1)}"/>`;
    off += len;
    return s;
  }).join("");
  const legend = parts.map(p =>
    `<div class="dg-l"><i style="background:${p.color}"></i>${p.label} <b>${p.count}</b></div>`).join("");
  return `<div class="dg-wrap"><svg viewBox="0 0 140 140" width="130" height="130">${segs}
    <text x="70" y="66" text-anchor="middle" font-size="24" font-weight="700" fill="#111827">${total}</text>
    <text x="70" y="84" text-anchor="middle" font-size="11" fill="#9ca3af">总记录</text></svg>
    <div class="dg-legend">${legend}</div></div>`;
}
function stackedDaily(items) {
  const days = {};
  items.forEach(i => { (days[i.d] = days[i.d] || {})[i.status] = i.n; });
  const keys = Object.keys(days).sort().reverse();
  const max = Math.max(...keys.map(d => Object.values(days[d]).reduce((a, b) => a + b, 0)), 1);
  return keys.map(d => {
    const total = Object.values(days[d]).reduce((a, b) => a + b, 0);
    const segs = ["已记录", "处理中", "待定", "已解决"].filter(s => days[d][s]).map(s =>
      `<span class="sb-seg" style="width:${(days[d][s] / max * 100).toFixed(1)}%;background:${STATUS_COLORS[s]}"></span>`).join("");
    return `<div class="sb-row link" data-date="${d}"><span class="sb-d">${d.slice(5)}</span><span class="sb-bar">${segs}</span><span class="sb-n">${total}</span></div>`;
  }).join("") +
  `<div class="dg-legend" style="margin-top:8px">${Object.keys(STATUS_COLORS).map(s =>
    `<div class="dg-l"><i style="background:${STATUS_COLORS[s]}"></i>${s}</div>`).join("")}</div>`;
}

function saleGroupCard(s, g) {
  const rows = (s.sale_status_matrix || []).filter(r => r.g === g);
  const total = rows.reduce((a, r) => a + r.n, 0);
  if (!total) return "";
  const bySt = Object.fromEntries(rows.map(r => [r.status, r.n]));
  const rate = Math.round((bySt["已解决"] || 0) / total * 100);
  const segs = ["已记录", "处理中", "待定", "已解决"].filter(k => bySt[k]).map(k =>
    `<span class="sb-seg" style="width:${(bySt[k] / total * 100).toFixed(1)}%;background:${STATUS_COLORS[k]}"></span>`).join("");
  const det = ["已记录", "处理中", "待定", "已解决"].map(k => bySt[k] ? `${k} ${bySt[k]}` : "").filter(Boolean).join(" · ");
  return `<div class="grp link" data-kw="${g}" data-f="sale_status" title="点击查看该组记录">
    <div class="grp-h"><b>${g}</b><span>${total} 条 · 解决率 ${rate}%</span></div>
    <div class="sb-bar grp-bar">${segs}</div>
    <div class="grp-d">${det}</div></div>`;
}

async function loadStatsPage() {
  const r = await api("/api/stats");
  const s = await r.json();
  const ok = s.by_status["已解决"] || 0, wip = s.by_status["处理中"] || 0, logged = s.by_status["已记录"] || 0;
  const rate = s.total ? Math.round(ok / s.total * 100) : 0;
  $("#stats-body").innerHTML = `
    <div class="stat-card wide"><h3>总览</h3>
      <div class="big-nums">
        <div class="bn"><div class="num">${s.total}</div><div class="lb">总记录</div></div>
        <div class="bn"><div class="num">${rate}%</div><div class="lb">解决率</div></div>
      </div>
      ${donut(["已记录", "处理中", "待定", "已解决"].map(k => ({ label: k, count: s.by_status[k] || 0, color: STATUS_COLORS[k] })))}
    </div>
    <div class="stat-card wide"><h3>分组统计（销售状态）</h3><div class="stat-tip">点条目查看相关记录</div>
      <div class="grp-wrap">${saleGroupCard(s, "总装")}${saleGroupCard(s, "已售") || '<div class="empty">暂无已售记录</div>'}</div>
    </div>
    <div class="stat-card"><h3>按城市</h3><div class="stat-tip">点条目查看相关记录</div>${bars(s.by_city, "#a78bfa", "city") || '<div class="empty">暂无</div>'}</div>
    <div class="stat-card wide"><h3>每日记录（按状态）</h3>${stackedDaily(s.daily_status)}</div>
    <div class="stat-card"><h3>故障类型分布</h3><div class="stat-tip">点条目查看相关记录</div>${bars(s.categories, "#60a5fa") || '<div class="empty">暂无</div>'}</div>
    <div class="stat-card"><h3>处理措施分布</h3>${bars(s.actions, "#34d399") || '<div class="empty">暂无</div>'}</div>
    <div class="stat-card"><h3>按解决人</h3>${bars(s.by_owner, "#38bdf8", "owner")}</div>
    <div class="stat-card"><h3>按记录人</h3>${bars(s.by_reporter, "#fbbf24", "reporter")}</div>
    <div class="stat-card"><h3>问题车 TOP10</h3>${bars(s.by_vehicle, "#f472b6", "vno")}</div>`;
  const FF_LABEL = { owner: "解决人", reporter: "记录人", vno: "车编号", sale_status: "销售状态", city: "城市" };
  $("#stats-body").querySelectorAll(".bar-row.link, .grp.link").forEach(el =>
    el.onclick = () => {
      const f = el.dataset.f;
      if (f) {
        fieldFilter = { k: f, label: FF_LABEL[f], v: el.dataset.kw };
        $("#q").value = "";
      } else {
        fieldFilter = null;
        $("#q").value = el.dataset.kw;
      }
      filterStatus = ""; filterSale = ""; filterPhoto = false;
      showPage("records");
      loadChips(); loadRecords();
    });
  $("#stats-body").querySelectorAll(".sb-row.link").forEach(el =>
    el.onclick = () => {
      fieldFilter = { k: "date", label: "日期", v: el.dataset.date };
      $("#q").value = "";
      filterStatus = "";
      showPage("records");
      loadChips(); loadRecords();
    });
}

/* ---------- 编辑弹层：回车跳下一项 + 相似历史 ---------- */
const FIELD_CHAIN = ["#r-vehicle", "#r-sale", "#r-city", "#r-symptom", "#r-cause", "#r-action", "#r-owner", "#r-expected", "#r-status", "#r-remark", "#r-date"];
FIELD_CHAIN.forEach((sel, i) => {
  $(sel).addEventListener("keydown", e => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      const next = FIELD_CHAIN[i + 1];
      if (next) $(next).focus(); else $("#m-save").focus();
    }
  });
});

let simDeb;
async function findSimilar(text) {
  if (!text || text.trim().length < 2) { $("#sim-list").hidden = true; return; }
  const r = await api(`/api/similar?text=${encodeURIComponent(text)}`);
  const items = await r.json();
  if (!items.length) { $("#sim-list").hidden = true; return; }
  $("#sim-list").hidden = false;
  $("#sim-list").innerHTML = `<div class="sim-head">相似历史（点一下可套用处理措施）</div>` +
    items.map(x => `<button type="button" class="sim-item" data-id="${x.id}">
      <span class="s-vno">${esc(x.vehicle_no) || "无编号"}</span>
      <span class="s-sym">${esc(x.symptom).slice(0, 60)}</span>
      ${x.action ? `<span class="s-act">→ ${esc(x.action).slice(0, 60)}</span>` : ""}
    </button>`).join("");
  $("#sim-list").querySelectorAll(".sim-item").forEach(el =>
    el.onclick = () => {
      const src = items.find(x => x.id === +el.dataset.id);
      const set = (sel, v) => { if (v) { $(sel).value = v; $(sel).dispatchEvent(new Event("input", { bubbles: true })); } };
      if (src.action && !$("#r-action").value.trim()) set("#r-action", src.action);
      if (src.cause && !$("#r-cause").value.trim()) set("#r-cause", src.cause);
      if (src.status === "已解决") $("#r-status").value = "已解决";
      $("#sim-list").hidden = true;
      $("#r-action").focus();
    });
}
$("#r-symptom").addEventListener("input", () => {
  clearTimeout(simDeb);
  if ($("#r-symptom").value.trim().length >= 2) {
    $("#sim-symptom").hidden = true;
    simDeb = setTimeout(() => findSimilar($("#r-symptom").value), 350);
  } else {
    $("#sim-list").hidden = true;
  }
});
$("#r-symptom").addEventListener("focusout", () => setTimeout(() => $("#sim-list").hidden = true, 200));

/* 现象/原因/措施：聚焦即显示高频值排名，输入时过滤；点一下直接填入 */
function attachSuggest(fieldSel, listSel, field) {
  const inp = $(fieldSel), list = $(listSel);
  let d;
  const refresh = async () => {
    const q = inp.value;
    if (field === "symptom") {
      if (q.trim().length >= 2) { list.hidden = true; return; }  // ≥2字交给相似历史
      $("#sim-list").hidden = true;
    }
    const r = await api(`/api/suggest?field=${field}&q=${encodeURIComponent(q)}`);
    const items = await r.json();
    if (!items.length || (items.length === 1 && items[0] === q)) { list.hidden = true; return; }
    list.hidden = false;
    list.innerHTML = `<div class="sim-head">${{symptom:"常用现象",cause:"常用原因",action:"常用措施"}[field]} · 按使用次数排名</div>` +
      items.map((v, i) => `<button type="button" class="sim-item" data-i="${i}"><span class="s-sym">${i + 1}. ${esc(v).slice(0, 80)}</span></button>`).join("");
    list.querySelectorAll(".sim-item").forEach(el =>
      el.onclick = () => { inp.value = items[+el.dataset.i]; inp.dispatchEvent(new Event("input", { bubbles: true })); list.hidden = true; inp.focus(); });
  };
  const queue = () => { clearTimeout(d); d = setTimeout(refresh, 200); };
  inp.addEventListener("focus", queue);
  inp.addEventListener("input", queue);
  inp.addEventListener("focusout", () => setTimeout(() => list.hidden = true, 200));
}
attachSuggest("#r-symptom", "#sim-symptom", "symptom");
attachSuggest("#r-cause", "#sim-cause", "cause");
attachSuggest("#r-action", "#sim-action", "action");

/* ---------- 编辑弹层 ---------- */
function openModal(r) {
  editingId = r ? r.id : null;
  $("#m-title").textContent = r ? "编辑记录" : "新增记录";
  $("#m-del").hidden = !r || currentUser?.role !== "admin";
  $("#r-vehicle").value = r?.vehicle_no || "";
  $("#r-symptom").value = r?.symptom || "";
  $("#r-cause").value = r?.cause || "";
  $("#r-action").value = r?.action || "";
  setMemberSelect($("#r-owner"), r?.reporter || (currentUser?.display_name || currentUser?.nickname || ""));
  setMemberSelect($("#r-expected"), r?.owner || "");
  const en = $("#r-expected-new");
  if (en) en.value = "";
  $("#r-status").value = r?.status || "已记录";
  $("#r-sale").value = r?.sale_status || "已售";
  $("#r-city").value = r?.city || "";
  $("#r-sale").onchange = () => {
    if ($("#r-sale").value === "总装" && !$("#r-city").value.trim()) $("#r-city").value = "重庆";
  };
  const adm = currentUser?.role === "admin";
  const repOk = !r || adm || isMe(r.reporter) || !(r.owner || "").trim();   // 记录人（或解决人空缺→所有人）：车号/现象/状态/销售状态/城市/提报人/期望处理人/日期
  const solOk = !r || adm || isMe(r.owner);      // 解决人：原因/措施
  ["#r-vehicle", "#r-symptom", "#r-date", "#r-status", "#r-sale", "#r-city"]
    .forEach(s => $(s).disabled = !repOk);
  $("#r-scan").disabled = !repOk;
  // 提报人是编辑权限的身份锚点：编辑模式下非管理员一律锁定
  const ownerLock = !!r && !adm;
  $("#r-owner").disabled = ownerLock;
  lockPickRow($("#r-expected"), !repOk);
  ["#r-cause", "#r-action"].forEach(s => $(s).disabled = !(repOk || solOk));
  $("#r-remark").disabled = !(repOk || solOk);
  $("#r-remark").value = r?.remark || "";
  $("#r-date").value = r?.report_date
    ? (r.report_date.includes(" ") ? r.report_date.replace(" ", "T") : r.report_date + "T00:00")
    : new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  pendingPhotos.forEach(f => URL.revokeObjectURL(f._url));
  pendingPhotos = [];
  editingPhotos = [...(r?.photo_ids || [])];
  renderPhotoStrip(editingPhotos);
  $("#modal").hidden = false;
  ["#r-symptom", "#r-cause", "#r-action", "#r-remark"].forEach(s => $(s)._grow && $(s)._grow());
}
/* ---------- 右滑关闭底部弹层 ---------- */
function swipeClose(modal) {
  const sheet = modal.querySelector(".sheet");
  if (!sheet) return;
  let sx = 0, sy = 0, swiping = false, active = false;
  modal.addEventListener("touchstart", e => {
    if (e.touches.length !== 1) return;
    sx = e.touches[0].clientX; sy = e.touches[0].clientY;
    active = true; swiping = false;
  }, { passive: true });
  modal.addEventListener("touchmove", e => {
    if (!active) return;
    const dx = e.touches[0].clientX - sx, dy = e.touches[0].clientY - sy;
    if (!swiping) {
      if (dx > 24 && dx > Math.abs(dy) * 1.5) { swiping = true; sheet.style.transition = "none"; }
      else if (Math.abs(dy) > 24 || dx < -12) { active = false; return; }
    }
    if (swiping) sheet.style.transform = `translateX(${Math.max(dx, 0)}px)`;
  }, { passive: true });
  const end = e => {
    if (!active) return;
    active = false;
    if (!swiping) return;
    swiping = false;
    sheet.style.transition = "";
    const dx = (e.changedTouches[0]?.clientX ?? sx) - sx;
    if (dx > 110) modal.hidden = true;
    sheet.style.transform = "";
  };
  modal.addEventListener("touchend", end);
  modal.addEventListener("touchcancel", end);
}
["#modal", "#x-modal", "#b-modal", "#p-modal"].forEach(id => swipeClose($(id)));

$("#m-close").onclick = () => $("#modal").hidden = true;
$("#modal").onclick = e => { if (e.target === $("#modal")) $("#modal").hidden = true; };

function toast(msg, ok = true) {
  let t = $("#toast");
  if (!t) {
    t = document.createElement("div");
    t.id = "toast";
    document.body.appendChild(t);
  }
  t.textContent = msg;
  t.className = "toast show" + (ok ? "" : " err");
  clearTimeout(t._t);
  t._t = setTimeout(() => t.classList.remove("show"), 2200);
}

$("#m-save").onclick = async () => {
  const body = {
    vehicle_no: $("#r-vehicle").value, symptom: $("#r-symptom").value, cause: $("#r-cause").value,
    action: $("#r-action").value, owner: $("#r-expected").value,
    reporter: $("#r-owner").value, status: $("#r-status").value,
    sale_status: $("#r-sale").value, city: $("#r-city").value,
    remark: $("#r-remark").value, report_date: $("#r-date").value.replace("T", " "),
  };
  if (!body.symptom.trim()) { alert("请填写故障现象"); return; }
  const r = editingId
    ? await api(`/api/records/${editingId}`, { method: "PUT", body })
    : await api("/api/records", { method: "POST", body });
  if (!r.ok) { toast("保存失败", false); return; }
  const rec = await r.json();
  if (pendingPhotos.length) await uploadPendingPhotos(rec.id);
  $("#modal").hidden = true;
  await Promise.all([loadChips(), loadRecords()]);
  toast("已保存");
};

$("#m-del").onclick = async () => {
  if (!confirm("确定删除这条记录？")) return;
  await api(`/api/records/${editingId}`, { method: "DELETE" });
  $("#modal").hidden = true;
  await Promise.all([loadChips(), loadRecords()]);
};

/* ---------- init ---------- */
(async () => {
  const r = await api("/api/me").catch(() => null);
  if (r && r.ok) { enterMain(await r.json()); } else { showAuth(); loadUserChips(); }
})();

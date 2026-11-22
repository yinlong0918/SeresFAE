const $ = s => document.querySelector(s);
let records = [], filterStatus = "", editingId = null, expandedId = null;

async function api(path, opts = {}) {
  const r = await fetch(path, {
    headers: { "Content-Type": "application/json" },
    ...opts,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  if (r.status === 401 && path !== "/api/me") { showAuth(); throw new Error("unauthorized"); }
  return r;
}

/* ---------- auth ---------- */
let mode = "login";
function setMode(m) {
  mode = m;
  $("#tab-login").classList.toggle("active", m === "login");
  $("#tab-reg").classList.toggle("active", m === "reg");
  $("#f-display").hidden = m === "login";
  $("#btn-auth").textContent = m === "login" ? "登录" : "注册并登录";
  $("#auth-msg").textContent = "";
}
$("#tab-login").onclick = () => setMode("login");
$("#tab-reg").onclick = () => setMode("reg");

$("#btn-auth").onclick = async () => {
  const body = { nickname: $("#f-nickname").value, pin: $("#f-pin").value, display_name: $("#f-display").value };
  const r = await api("/api/auth/" + (mode === "login" ? "login" : "register"), { method: "POST", body });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) { $("#auth-msg").textContent = d.detail || "操作失败"; return; }
  enterMain(d);
};

function showAuth() {
  $("#main-view").hidden = true;
  $("#auth-view").hidden = false;
}

async function enterMain(user) {
  $("#auth-view").hidden = true;
  $("#main-view").hidden = false;
  $("#me").textContent = (user.display_name || user.nickname);
  await Promise.all([loadStats(), loadRecords()]);
}

$("#btn-logout").onclick = async () => { await api("/api/auth/logout", { method: "POST" }); showAuth(); };

/* ---------- data ---------- */
async function loadStats() {
  const r = await api("/api/stats");
  const s = await r.json();
  const chips = [{ k: "", label: "全部", n: s.total }];
  for (const k of ["处理中", "已解决"]) chips.push({ k, label: k, n: s.by_status[k] || 0 });
  $("#stat-row").innerHTML = chips.map(c =>
    `<button class="chip ${filterStatus === c.k ? "active" : ""}" data-s="${c.k}">${c.label}<span class="n">${c.n}</span></button>`).join("");
  $("#stat-row").querySelectorAll(".chip").forEach(el =>
    el.onclick = () => { filterStatus = el.dataset.s; loadStats(); loadRecords(); });
}

async function loadRecords() {
  const r = await api(`/api/records?q=${encodeURIComponent($("#q").value)}&status=${encodeURIComponent(filterStatus)}`);
  records = await r.json();
  render();
}

const esc = s => (s || "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const row = (k, v) => v ? `<div class="row"><span class="k">${k}</span>${esc(v)}</div>` : "";

function render() {
  $("#empty").hidden = records.length > 0;
  $("#list").innerHTML = records.map(r => {
    const open = expandedId === r.id;
    return `<div class="card" data-id="${r.id}">
      <div class="card-head">
        <span class="vno ${r.vehicle_no ? "" : "none"}">${esc(r.vehicle_no) || "无车编号"}</span>
        <span class="badge ${r.status === "已解决" ? "ok" : "wip"}">${esc(r.status)}</span>
      </div>
      <div class="sym">${esc(r.symptom)}</div>
      ${open ? `<div class="detail">
        ${row("原因", r.cause)}${row("措施", r.action)}${row("责任人", r.owner)}${row("备注", r.remark)}
      </div>` : ""}
      <div class="meta">
        <span>${esc(r.reporter) || ""} ${esc(r.report_date) || ""}</span>
        ${open ? `<a href="#" class="edit" data-id="${r.id}">编辑 ›</a>` : ""}
      </div>
    </div>`;
  }).join("");
  $("#list").querySelectorAll(".card").forEach(el =>
    el.onclick = e => {
      if (e.target.classList.contains("edit")) return;
      expandedId = expandedId === +el.dataset.id ? null : +el.dataset.id;
      render();
    });
  $("#list").querySelectorAll(".edit").forEach(el =>
    el.onclick = e => { e.preventDefault(); openModal(records.find(x => x.id === +el.dataset.id)); });
}

let deb;
$("#q").oninput = () => { clearTimeout(deb); deb = setTimeout(loadRecords, 250); };

/* ---------- modal ---------- */
function openModal(r) {
  editingId = r ? r.id : null;
  $("#m-title").textContent = r ? "编辑记录" : "新增记录";
  $("#m-del").hidden = !r;
  $("#r-vehicle").value = r?.vehicle_no || "";
  $("#r-symptom").value = r?.symptom || "";
  $("#r-cause").value = r?.cause || "";
  $("#r-action").value = r?.action || "";
  $("#r-owner").value = r?.owner || "";
  $("#r-status").value = r?.status || "处理中";
  $("#r-remark").value = r?.remark || "";
  $("#r-date").value = r?.report_date || new Date().toISOString().slice(0, 10);
  $("#modal").hidden = false;
}
$("#btn-add").onclick = () => openModal(null);
$("#m-close").onclick = () => $("#modal").hidden = true;
$("#modal").onclick = e => { if (e.target === $("#modal")) $("#modal").hidden = true; };

$("#m-save").onclick = async () => {
  const body = {
    vehicle_no: $("#r-vehicle").value, symptom: $("#r-symptom").value, cause: $("#r-cause").value,
    action: $("#r-action").value, owner: $("#r-owner").value, status: $("#r-status").value,
    remark: $("#r-remark").value, report_date: $("#r-date").value,
  };
  if (!body.symptom.trim()) { alert("请填写故障现象"); return; }
  const r = editingId
    ? await api(`/api/records/${editingId}`, { method: "PUT", body })
    : await api("/api/records", { method: "POST", body });
  if (!r.ok) { alert("保存失败"); return; }
  $("#modal").hidden = true;
  await Promise.all([loadStats(), loadRecords()]);
};

$("#m-del").onclick = async () => {
  if (!confirm("确定删除这条记录？")) return;
  await api(`/api/records/${editingId}`, { method: "DELETE" });
  $("#modal").hidden = true;
  await Promise.all([loadStats(), loadRecords()]);
};

/* ---------- init ---------- */
(async () => {
  setMode("login");
  const r = await api("/api/me").catch(() => null);
  if (r && r.ok) enterMain(await r.json()); else showAuth();
})();

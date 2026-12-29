const { app, BrowserWindow, dialog, ipcMain, shell } = require("electron");
const fs = require("fs"),
  path = require("path"),
  { DatabaseSync } = require("node:sqlite");
const ai = require("./ai.cjs"),
  papers = require("./papers.cjs");
const background = process.argv.includes("--paperdesk-background");
const maintenance = process.argv.includes("--apply-translation-updates");
const test = process.argv.includes("--paperdesk-test"),
  root = test ? path.join(__dirname, "tmp/test") : __dirname;
const here = (...s) => path.join(root, ...s),
  lib = here("Library"),
  pdfDir = here("Library", "originals"),
  cache = here("Cache"),
  cwd = here("Cache", "ai");
for (const d of [pdfDir, cwd, here("Backups")])
  fs.mkdirSync(d, { recursive: true });
app.setPath("userData", cache);
app.setPath("sessionData", cache);
app.setPath("temp", cache);
app.setPath("crashDumps", cache);
process.env.TMP = process.env.TEMP = cache;
app.setAppUserModelId("Personal.PaperDesk");
let win,
  db,
  docs = {},
  prefs,
  jobs = [],
  running = null,
  exiting = false,
  auth = "";
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", (_, argv) => {
    if (win && !argv.includes("--paperdesk-background") && !argv.includes("--apply-translation-updates")) {
      win.restore();
      win.show();
      win.focus();
    }
  });
  app
    .whenReady()
    .then(open)
    .catch((e) => {
      fs.writeFileSync(here("error.log"), e.stack);
      if (!maintenance && !background) dialog.showErrorBox("PaperDesk", e.message);
      app.quit();
    });
}
app.on("before-quit", () => {
  exiting = true;
  searchController?.abort();
  stopRequest();
});
app.on("window-all-closed", () => app.quit());
const reading = require("./reading.cjs");
const books = require("./books.cjs");
const figureLayout = require("./figures.cjs");
const { randomUUID } = require("node:crypto");
const account = () => prefs?.account || "main";
const accounts = () => ({
  main: "默认 Codex",
  small: "备用 Codex",
  ...prefs.extraAccounts,
});
const providers = require("./providers.cjs").create(
  root,
  require("electron").safeStorage,
  () => require("./providers.cjs").desktop(ai.profile(account())),
);
let external;
function stopRequest() {
  external?.abort();
  ai.stop();
}
async function open() {
  await providers.init();
  db = new DatabaseSync(here("Library", "paperdesk.db"));
  db.exec(
    "PRAGMA journal_mode=WAL;PRAGMA synchronous=FULL;CREATE TABLE IF NOT EXISTS kv(k TEXT PRIMARY KEY,v TEXT NOT NULL)",
  );
  let all = Object.fromEntries(
    db
      .prepare("SELECT k,v FROM kv")
      .all()
      .map((r) => [r.k, JSON.parse(r.v)]),
  );
  prefs = all.prefs || {
    cats: papers.base,
    paused: false,
    auto: true,
    theme: "light",
    consent: false,
  };
  jobs = all.jobs || [];
  delete all.prefs;
  delete all.jobs;
  docs = all;
  figureLayout.stageUpdates(lib, docs, jobs, (paper) => {
    save(paper);
    syncReading(paper, "翻译");
  });
  if (maintenance) {
    db.close();
    app.quit();
    return;
  }
  for (const paper of Object.values(docs)) {
    const marks = cleanMarks(paper.marks);
    if (JSON.stringify(marks) !== JSON.stringify(paper.marks)) {
      paper.marks = marks;
      set(paper.id, paper);
    }
    syncReading(paper);
  }
  auth = ai.status(cwd, account());
  const route = currentRoute();
  if (route) migrateQueue(route);
  for (const job of jobs) {
    if (retryable(job, job.error) && !job.retryCount) delete job.error;
  }
  win = new BrowserWindow({
    title: "PaperDesk",
    width: 1450,
    height: 928,
    minWidth: 1000,
    minHeight: 660,
    backgroundColor: "#f9f9f6",
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: false,
    },
  });
  win.setMenu(null);
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (e) => e.preventDefault());
  win.webContents.session.setPermissionRequestHandler((wc, p, cb) => cb(false));
  win.webContents.session.webRequest.onBeforeRequest(
    { urls: ["http://*/*", "https://*/*"] },
    (_, cb) => cb({ cancel: true }),
  );
  win.once("ready-to-show", () => {
    if (!test && !background) win.show();
  });
  win.on("close", () => {
    if (db) db.exec("PRAGMA wal_checkpoint(PASSIVE)");
  });
  win.loadFile(path.join(__dirname, "ui/index.html"));
  pump();
}
function set(k, v) {
  db.prepare("INSERT OR REPLACE INTO kv VALUES(?,?)").run(k, JSON.stringify(v));
}
const extracting = new Map();
function ensureLayout(p) {
  if (
    p.tableLayoutVersion === 1 ||
    jobs.some((j) => j.id === p.id && j.type === "翻译" && j.offset)
  )
    return;
  if (extracting.has(p.id)) return extracting.get(p.id);
  const task = figureLayout
    .extract(
      path.join(pdfDir, p.id + ".pdf"),
      cwd,
      path.join(lib, "reading", p.id, "figures"),
    )
    .then((layout) => {
      if (!layout || exiting || docs[p.id] !== p) return;
      // Preserve manually adjusted crops and anchors on previously translated pages.
      for (const [page, items] of Object.entries(p.figures || {})) {
        const prior = items.filter((item) => typeof item.label === "number");
        if (!prior.length) continue;
        const tables = (layout.figures[page] || []).filter(
          (item) => typeof item.label === "string",
        );
        layout.figures[page] = [...prior, ...tables];
        if (!tables.length && p.figureSources?.[page])
          layout.figureSources[page] = p.figureSources[page];
      }
      Object.assign(p, layout, { tableLayoutVersion: 1 });
      save(p);
      syncReading(p, "翻译");
    })
    .finally(() => extracting.delete(p.id));
  extracting.set(p.id, task);
  return task;
}
function save(p) {
  db.exec("BEGIN");
  try {
    if (p) set(p.id, p);
    set("jobs", jobs);
    set("prefs", prefs);
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
  if (win && !win.isDestroyed()) win.webContents.send("change", p?.id || "");
}
function syncReading(p, part) {
  try {
    reading.mirror(lib, p, part);
    return true;
  } catch {
    if (win && !win.isDestroyed())
      win.webContents.send(
        "storageError",
        "已存入数据库，阅读资料副本写入失败，请检查磁盘空间或文件占用。",
      );
    return false;
  }
}
const markText = (text) => text.normalize("NFKC").replace(/\s+/g, "");
function sameMark(a, b) {
  if (a.page !== b.page || markText(a.text) !== markText(b.text)) return false;
  if (!a.source || !b.source) return true;
  if (a.source !== b.source) return false;
  if (a.source === "translation")
    return a.start == null || b.start == null || a.start === b.start;
  return (
    a.rects.length === b.rects.length &&
    a.rects.every((rect, i) =>
      rect.every((value, k) => Math.abs(value - b.rects[i][k]) < 0.002),
    )
  );
}
function cleanMarks(marks = []) {
  const unique = [];
  for (const mark of marks) {
    if (
      typeof mark.text !== "string" ||
      !mark.text.trim() ||
      !Number.isInteger(mark.page)
    )
      continue;
    const index = unique.findIndex((existing) => sameMark(existing, mark));
    if (index < 0) unique.push({ ...mark, id: mark.id || randomUUID() });
    else if (mark.source && !unique[index].source)
      unique[index] = { ...mark, id: unique[index].id };
  }
  return unique;
}
function changeMark(p, a) {
  if (!p || p.trash) throw Error("未找到论文");
  let marks = p.marks || [];
  if (a.remove) marks = marks.filter((mark) => mark.id !== a.remove);
  else {
    const { page, text, source, rects, start, end } = a.mark;
    if (
      !Number.isInteger(page) ||
      page < 1 ||
      page > p.total ||
      typeof text !== "string" ||
      !text.trim() ||
      text.length > 7000 ||
      !["original", "translation"].includes(source)
    )
      throw Error("没有有效的选中文字");
    if (
      source === "original" &&
      (!Array.isArray(rects) ||
        !rects.length ||
        rects.length > 600 ||
        rects.some(
          (r) =>
            !Array.isArray(r) ||
            r.length !== 4 ||
            r.some((v) => !Number.isFinite(v) || v < 0 || v > 1) ||
            r[2] <= 0 ||
            r[3] <= 0,
        ))
    )
      throw Error("未能定位原文选区");
    marks = cleanMarks([
      ...marks,
      {
        page,
        text,
        source,
        ...(source === "original" ? { rects } : { start, end }),
      },
    ]);
  }
  set(p.id, { ...p, marks });
  p.marks = marks;
  syncReading(p, "标注");
  return marks;
}
function annotate(a) {
  const p = docs[a.id];
  if (!p) throw Error("未找到论文");
  const revision = { ...p };
  if ("expected" in a && (p.notes || "") !== a.expected)
    throw Error("笔记已更新，请重新打开后再编辑");
  if (typeof a.notes === "string") revision.notes = a.notes;
  set(p.id, revision);
  Object.assign(p, revision);
  return syncReading(p, "标注");
}
ipcMain.on("flushNotes", (e, a) => {
  try {
    if (e.sender !== win.webContents) throw Error();
    annotate(a);
    e.returnValue = true;
  } catch {
    e.returnValue = false;
  }
});
function folders(name) {
  let parts = name.split("/");
  while (parts.length) {
    let k = parts.join("/");
    if (!prefs.cats.includes(k)) prefs.cats.push(k);
    parts.pop();
  }
}
function cat(v) {
  return (
    String(v || "")
      .split(/[\\/]/)
      .map((a) => a.trim().slice(0, 55))
      .filter(Boolean)
      .slice(0, 7)
      .join("/") || "待分类"
  );
}
function add(p, type, extra = {}) {
  if (
    type !== "问答" &&
    jobs.some(
      (j) =>
        j.id === p.id &&
        j.type === type &&
        (type !== "整理笔记" || j.answerIndex === extra.answerIndex),
    )
  )
    return;
  if (!p.pages.some((t) => t.trim()) && !["问答", "整理笔记"].includes(type))
    return;
  jobs.push({ id: p.id, type, key: require("crypto").randomUUID(), ...extra });
}
function schedule(p) {
  if (!p.summary) add(p, "摘要");
  if (
    p.lang === "英文" &&
    prefs.auto &&
    p.pages.some((s, i) => s.trim() && !p.translations[i + 1])
  )
    add(p, "翻译");
}
let searchController, runningDone, resumeKey, runningRoute;
const interactive = (job) => ["问答", "整理笔记"].includes(job.type);
function routeKey(route) {
  return JSON.stringify([
    route.provider,
    route.model,
    route.effort,
    route.revision,
  ]);
}
function currentRoute() {
  try {
    return providers.resolve(prefs.chatSelection);
  } catch {
    return null;
  }
}
function preempt(force = false) {
  if (running && (force || !interactive(running))) {
    resumeKey = running.key;
    running.cancelled = true;
    stopRequest();
  }
  return runningDone;
}
function migrateQueue(route) {
  for (const j of jobs) {
    if (interactive(j) || !j.error) continue;
    if (
      j.failedRoute
        ? j.failedRoute !== routeKey(route)
        : route.provider !== "codex"
    ) {
      delete j.error;
      delete j.failedRoute;
    }
  }
}
function reportModelChange(previous, route) {
  migrateQueue(route);
  if (!previous || routeKey(previous) !== routeKey(route)) {
    jobs.forEach(resetRetry);
    searchController?.abort();
    preempt(true);
    for (const job of jobs.filter(interactive)) {
      try {
        job.route = providers.resolve(prefs.chatSelection, !!job.image);
        if ("errBeforeSwitch" in job) {
          job.error = job.errBeforeSwitch;
          delete job.errBeforeSwitch;
        }
        if (
          job.error &&
          job.failedRoute !== routeKey(job.route) &&
          /用量|余额|配置|登录|权限|API/.test(job.error)
        )
          delete job.error;
      } catch (e) {
        job.errBeforeSwitch = job.error;
        job.error = e.message;
        job.failedRoute = routeKey(route);
      }
    }
  }
  save();
  pump();
}
async function askRoute(route, prompt, image, signal) {
  if (route.provider === "codex") {
    const id = account();
    try {
      return await ai.ask(
        prompt,
        cwd,
        image,
        { ...route, account: id },
        signal,
      );
    } catch (e) {
      if (!signal?.aborted && /用量上限/.test(e.message))
        win?.webContents.send("quota", id);
      throw e;
    }
  }
  return providers.ask(route, ai.system, prompt, signal);
}
function priority(j) {
  return j === running
    ? -1
    : interactive(j)
      ? 0
      : j.key === resumeKey
        ? 1
        : j.priorityPage || j.offset
          ? 2
          : 3;
}
function ordered() {
  return jobs.slice().sort((a, b) => priority(a) - priority(b));
}
const delays = [5000, 15000, 45000, 120000, 300000, 600000];
function retryable(job, message) {
  return job.type === "翻译" && /workspace routing discovery failed|stream disconnected before completion|connection reset|error sending request for url|单次请求超过 320 秒/i.test(message || "");
}
function resetRetry(job) {
  delete job.retryAt;
  delete job.retryCount;
}
let retryTimer;
function selectJob(route) {
  return ordered().find(
    (j) =>
      !j.error && !(j.retryAt > Date.now()) &&
      docs[j.id] &&
      !docs[j.id].trash &&
      (interactive(j)
        ? Boolean(j.route || route)
        : Boolean(!prefs.paused && prefs.consent && route)),
  );
}
async function pump() {
  if (running || searchController || exiting) return;
  clearTimeout(retryTimer);
  const now = Date.now();
  const next = Math.min(...jobs.filter(x => !x.error && x.retryAt > now).map(x => x.retryAt));
  if (Number.isFinite(next)) retryTimer = setTimeout(pump, Math.min(next - now, 600000));
  const globalRoute = currentRoute();
  const j = selectJob(globalRoute);
  if (!j) return;
  const p = docs[j.id];
  delete j.retryAt;
  running = j;
  const route = interactive(j) && j.route ? j.route : globalRoute;
  const controller = (external = new AbortController());
  let finish;
  runningDone = new Promise((resolve) => {
    finish = resolve;
  });
  runningRoute = route;
  let more = false;
  try {
    if (j.type === "翻译") {
      if (!j.offset) {
        await ensureLayout(p);
        if (j.cancelled || exiting || !jobs.includes(j)) return;
      }
      let i = j.offset ? j.page - 1 : j.priorityPage - 1;
      if (!p.pages[i]?.trim() || p.translations[i + 1])
        i = p.pages.findIndex((s, i) => s.trim() && !p.translations[i + 1]);
      if (i < 0) return;
      j.page = i + 1;
      const rest = figureLayout
        .translationSource(p, i + 1)
        .slice(j.offset || 0);
      let len =
        rest.length > 7200
          ? Math.max(5600, rest.lastIndexOf("\n", 7200))
          : rest.length;
      const cut = rest.lastIndexOf("[[", len);
      if (cut > 0 && rest.indexOf("]]", cut) >= len - 1) len = cut;
      j.part = rest.slice(0, len);
    }
    save(p);
    const baseNotes = p.notes || "";
    if (j.notesOnly && !baseNotes.trim()) throw Error("本篇暂无可整理的笔记");
    const references = (j.referenceIds || []).map(referencePaper);
    const excerpts = [];
    if (j.type === "问答") {
      if (j.mode === "web" && route.provider !== "codex") throw Error("联网研究需要选择 Codex 模型");
      for (const paper of [p,...references]) {
        controller.signal.throwIfAborted();
        excerpts.push(await books.excerpt(paper,j,root,controller.signal,paper !== p));
      }
      controller.signal.throwIfAborted();
    }
    const prompt =
      j.type === "整理笔记"
        ? "整理同一篇论文的读书笔记。使用 Markdown 二、三级标题和要点合并重复观点，保留原有笔记中的个人判断、独立观点、公式和页码引用。用 $...$ 或 $$...$$ 包裹 LaTeX。不添加新事实。只返回完整笔记 Markdown。\n" +
          (j.notesOnly ? "仅整理以下已有笔记，按主题分组。区分原文摘录、个人理解与疑问，保留引文原话、数据和来源，不要回答笔记里的问题。\n" : "") +
          JSON.stringify({
            title: p.title,
            notes: baseNotes,
            answer: j.notesOnly ? undefined : p.chat[j.answerIndex],
          })
        : ai.request(j, p, prefs.cats, references, excerpts);
    const answer = await askRoute({...route,mode:j.mode}, prompt, j.image, controller.signal);
    if (!jobs.includes(j) || exiting || j.cancelled) return;
    if (j.type === "摘要") {
      const data = JSON.parse(
        answer.slice(answer.indexOf("{"), answer.lastIndexOf("}") + 1),
      );
      if (typeof data.summary !== "string" || !data.summary)
        throw Error("未得到有效的摘要");
      p.summary = data.summary;
      if (!p.manual) {
        if (data.category) {
          p.category = cat(data.category);
          folders(p.category);
        }
        for (const key of [
          "title",
          "author",
          "year",
          "chinese",
          "venue",
          "doi",
        ])
          if (data[key]) p[key] = String(data[key]);
        if (!p.tagsManual && Array.isArray(data.tags))
          p.tags = data.tags.map(String).slice(0, 8);
      }
    } else if (j.type === "翻译") {
      const anchors = (text) =>
        [...text.matchAll(/\[\[((?:FIG:\d+|TABLE:(?:[IVXLCDM]+|\d+)))\]\]/g)]
          .map((m) => m[1])
          .join(",");
      if (anchors(j.part) !== anchors(answer))
        throw Error("译文缺少图表定位或顺序变化，请重试");
      resetRetry(j);
      j.offset = (j.offset || 0) + j.part.length;
      j.partial = (j.partial || "") + answer + "\n";
      if (j.offset >= figureLayout.translationSource(p, j.page).length) {
        p.translations[j.page] = j.partial;
        if (j.priorityPage === j.page) delete j.priorityPage;
        j.offset = 0;
        j.partial = "";
      }
      more = p.pages.some((s, i) => s.trim() && !p.translations[i + 1]);
    } else if (j.type === "整理笔记") {
      if ((p.notes || "") !== baseNotes)
        throw Error("整理期间笔记有修改，已保留最新内容。请重试以合并。");
      const note = answer
        .replace(/^```(?:markdown|md)?\s*\n([\s\S]+)\n```\s*$/i, "$1")
        .trim();
      if (!note || note.endsWith("（已达回复长度上限）"))
        throw Error("模型没有返回完整笔记，已保留已有内容");
      annotate({ id: p.id, notes: note, expected: baseNotes });
    } else
      p.chat.push({
        mode:j.mode,
        references: j.referenceIds?.map(id => docs[id]?.title),
        q: j.q,
        quote: j.quote,
        page: j.page,
        a: answer,
        route: j.route,
      });
  } catch (e) {
    if (!exiting && jobs.includes(j) && !j.cancelled) {
      if (route.provider === "codex" && retryable(j,e.message) && (j.retryCount || 0) < delays.length) {
        j.retryCount = (j.retryCount || 0) + 1;
        j.retryAt = Date.now() + delays[j.retryCount-1];
        more = true;
        return;
      }
      j.error = e.message.slice(0, 220);
      j.failedRoute = routeKey(route);
      if (
        !interactive(j) &&
        /用量上限|余额不足|API Key 无效|请先通过 ChatGPT 登录/.test(j.error)
      ) {
        for (const other of jobs)
          if (!interactive(other) && !other.error) {
            other.error = j.error;
            other.failedRoute = j.failedRoute;
          }
      }
    }
  } finally {
    external = undefined;
    if (!exiting) {
      if (!j.error && !more && !j.cancelled) jobs = jobs.filter((x) => x !== j);
      if (more && !j.offset && jobs.includes(j)) {
        jobs = jobs.filter((x) => x !== j);
        jobs.push(j);
      }
      if (!j.cancelled && resumeKey === j.key) resumeKey = undefined;
      runningRoute = null;
      delete j.cancelled;
      delete j.part;
      running = null;
      save(p);
      if (j.type !== "问答") syncReading(p, j.type);
      setTimeout(pump, 200);
    }
    finish();
  }
}
function updateTags(paper, tags) {
  if (!Array.isArray(tags) || tags.some((tag) => typeof tag !== "string"))
    throw Error("标签格式无效");
  const seen = new Set();
  paper.tags = tags
    .map((tag) => tag.trim())
    .filter((tag) => {
      const key = tag.normalize("NFKC").toLowerCase();
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  paper.tagsManual = true;
}
function snapshot(q = "") {
  const selectedRoute = currentRoute();
  const list = Object.values(docs)
    .filter(
      (p) =>
        !q ||
        [
          p.title,
          p.chinese,
          p.category,
          p.tags.join(" "),
          p.author,
          p.year,
          p.venue,
          p.doi,
          p.summary,
          p.notes,
          ...p.pages,
          ...Object.values(p.translations),
        ].some((s) => s?.toLowerCase().includes(q.toLowerCase())),
    )
    .map(
      ({
        pages,
        translations,
        chat,
        marks,
        figureSources,
        figures,
        outline,
        notes,
        summary,
        excerpt,
        ...p
      }) => ({
        ...p,
        hasNotes: !!notes?.trim(),
        done: !!summary,
        translated: Object.keys(translations).length,
        scan: !pages.some((t) => t.trim()),
      }),
    );
  return {
    list,
    prefs,
    auth,
    account: account(),
    accounts: accounts(),
    lib,
    selectedRoute,
    searching: !!searchController,
    jobs: ordered().map(
      ({ key, id, type, error, page, q, route, priorityPage,retryAt,retryCount }) => ({
        retryAt,retryCount,
        priorityPage,
        trash: !!docs[id]?.trash,
        done: Object.keys(docs[id]?.translations || {}).length,
        total: docs[id]?.pages.filter((s) => s.trim()).length,
        route: running?.key === key ? runningRoute : route || selectedRoute,
        key,
        id,
        type,
        error,
        page,
        q,
        title: docs[id]?.title,
        active: running?.key === key,
      }),
    ),
  };
}
function paths(entries) {
  let out = [];
  for (const f of entries) {
    const s = fs.lstatSync(f);
    if (s.isSymbolicLink()) continue;
    if (s.isDirectory())
      out.push(...paths(fs.readdirSync(f).map((k) => path.join(f, k))));
    else if (/\.pdf$/i.test(f) && s.isFile()) out.push(f);
  }
  return out;
}
// Only explicit references in this question grant access to other papers.
function referencePaper(id) {
  const paper = docs[id];
  if (!paper || paper.trash) throw Error("引用论文已移入回收站或不在本库，请重新复制索引");

  return paper;
}
function resolveReferences(question, current) {
  const ids = [];
  const text = question.replace(/\[\[PD:([a-f0-9]{16})\]\]/gi, (_, key) => {
    const matches = Object.keys(docs).filter(id => id.startsWith(key.toLowerCase()));
    if (matches.length !== 1) throw Error("无法唯一识别引用论文，请重新复制索引");
    const id = matches[0];
    if (id === current) return "【当前论文】";
    referencePaper(id);
    if (!ids.includes(id)) ids.push(id);
    return "【引用" + (ids.indexOf(id) + 1) + "】";
  });
  if (/\[\[PD:/i.test(text)) throw Error("论文索引不完整，请重新复制");
  if (ids.length > 5) throw Error("每次最多引用 5 篇其他论文");
  return {ids, text};
}
const permitted = new Set();
ipcMain.handle("desk", async (e, op, a = {}) => {
  if (e.sender !== win.webContents) throw Error("访问被拒绝");
  const p = docs[a.id];
  switch (op) {
    case "scanLayer":
      return books.scanLayer(root, p, a.page);
    case "scopePreview":
      return books.plan(p,a,false,root);
    case "copyReference": {
      if (!p || p.trash) throw Error("找不到可引用的论文");
      const token = "[[PD:" + p.id.slice(0, 16) + "]]";
      resolveReferences(token);
      require("electron").clipboard.writeText(token);
      return;
    }
    case "previewReferences":
      return resolveReferences(a.q, p.id).ids.map(id => ({
        id, title: docs[id].title, local: !!docs[id].local,
      }));
    case "priorityPage": {
      const j = jobs.find((x) => x.id === p.id && x.type === "翻译");
      if (
        j &&
        Number.isInteger(a.page) &&
        p.pages[a.page - 1]?.trim() &&
        !p.translations[a.page]
      ) {
        j.priorityPage = a.page;
        save(p);
        pump();
      }
      return;
    }
    case "stopFind":
      searchController?.abort();
      return;
    case "findPaper": {
      const finder = require("./finder.cjs").prepare(docs, a.q);
      if (!a.ai || !finder.count)
        return {
          hits: finder.local,
          answer: finder.local.length
            ? "本地关键词匹配"
            : "没有找到关键词匹配的论文。",
        };
      const controller = new AbortController();
      searchController?.abort();
      searchController = controller;
      try {
        const route = providers.resolve(prefs.chatSelection);
        if (route.revision && a.confirmed !== route.revision)
          throw Error("请确认当前外部模型");
        const waiting = preempt() || runningDone;
        save();
        await waiting;
        controller.signal.throwIfAborted();
        const raw = await askRoute(
          route,
          finder.prompt,
          null,
          controller.signal,
        );
        const result = finder.parse(raw);
        return {
          ...result,
          extra: finder.local
            .filter((x) => x.local || !result.hits.length)
            .filter((x) => !result.hits.some((y) => y.id === x.id)),
          count: finder.count,
        };
      } catch (e) {
        return {
          hits: finder.local,
          answer:
            "AI 暂未完成，以下是本地匹配结果。" +
            (e instanceof SyntaxError
              ? "请换个说法重试。"
              : e.message.slice(0, 130)),
        };
      } finally {
        if (searchController === controller) {
          searchController = null;
          if (!exiting) {
            save();
            pump();
          }
        }
      }
    }
    case "highlight":
      return changeMark(p, a);
    case "annotations":
      return annotate(a);
    case "readingFiles": {
      const folder = reading.directory(lib, p);
      fs.mkdirSync(folder, { recursive: true });
      if (!syncReading(p)) throw Error("无法写入阅读资料");
      const err = await shell.openPath(folder);
      if (err) throw Error(err);
      return;
    }
    case "models":
      return { ...providers.catalog(), selection: prefs.chatSelection };
    case "discoverModels":
      return providers.discover(a);
    case "configureApi": {
      if (running?.route?.provider === a.provider)
        throw Error("请先等待该服务完成当前提问或取消任务");
      const catalog = await providers.configure(a);
      const route = currentRoute();
      if (route) reportModelChange(null, route);
      else save();
      return catalog;
    }
    case "pickModel": {
      const { provider, model, effort } = a;
      const previous = currentRoute();
      const route = providers.resolve({ provider, model, effort });
      prefs.chatSelection = { provider, model, effort };
      reportModelChange(previous, route);
      return prefs.chatSelection;
    }
    case "state":
      return snapshot(a.q);
    case "info": {
      if (!p) return p;
      if (Object.keys(p.translations).length && !p.tableLayoutVersion)
        ensureLayout(p)?.catch((err) =>
          console.warn("图表提取失败", err.message),
        );
      const translations = Object.fromEntries(
        Object.entries(p.translations).map(([page, text]) => [
          page,
          figureLayout.withTables(text, p.figures?.[page]),
        ]),
      );
      return { ...p, translations };
    }
    case "pdf":
      if (p) return fs.promises.readFile(path.join(pdfDir, p.id + ".pdf"));
      break;
    case "choose": {
      const sel = await dialog.showOpenDialog(win, {
        properties: [
          a.folder ? "openDirectory" : "openFile",
          "multiSelections",
        ],
        filters: [{ name: "PDF 论文", extensions: ["pdf"] }],
      });
      const files = paths(sel.filePaths);
      files.forEach((f) => permitted.add(f));
      return files;
    }
    case "drop": {
      const files = paths(a.files);
      files.forEach((f) => permitted.add(f));
      return files;
    }
    case "import": {
      if (!permitted.has(a.file)) throw Error("请重新选择文件");
      const item = await papers.read(a.file, pdfDir);
      if (docs[item.id]) return docs[item.id].trash ? "已在回收站" : "重复";
      item.status = a.read ? 2 : 0;
      item.local = !!a.local;
      docs[item.id] = item;
      folders(item.category);
      if (!item.local) schedule(item);
      save(item);
      pump();
      return "成功";
    }
    case "paperTags":
      if (!p || p.trash) throw Error("未找到论文");
      updateTags(p, a.tags);
      save(p);
      return p.tags;
    case "edit":
      if (a.category) {
        p.category = cat(a.category);
        folders(p.category);
        p.manual = true;
      }
      if (a.title) {
        p.title = a.title.trim() || p.title;
        p.manual = true;
        p.author = a.author;
        p.year = a.year;
        p.doi = a.doi;
        p.venue = a.venue;
        if (Array.isArray(a.tags)) updateTags(p, a.tags);
        p.lang = a.lang;
        if (p.lang !== "英文") {
          jobs = jobs.filter((j) => j.id !== p.id || j.type !== "翻译");
          if (running?.id === p.id && running.type === "翻译") ai.stop();
        }
      }
      for (const k of ["star", "notes", "trash"]) if (k in a) p[k] = a[k];
      if (a.page) p.page = Math.min(Math.max(1, a.page), p.total);
      if (a.visit) {
        p.visited = Date.now();
        if (p.status === 0) p.status = 1;
      }
      if ([0, 1, 2].includes(a.status)) p.status = a.status;
      if (p.trash && running?.id === p.id) {
        running.cancelled = true;
        stopRequest();
      }
      save(p);
      if (a.title || "notes" in a) syncReading(p);
      pump();
      break;
    case "folder": {
      const old = a.old,
        next = cat(a.name);
      if (!old) folders(next);
      else {
        const maps = (x) => x === old || x.startsWith(old + "/"),
          to = (x) => (a.name ? next + x.slice(old.length) : "待分类");
        prefs.cats = prefs.cats
          .filter((x) => !maps(x))
          .concat(prefs.cats.filter(maps).map(to));
        for (const item of Object.values(docs))
          if (maps(item.category)) {
            item.category = to(item.category);
            item.manual = true;
            set(item.id, item);
          }
        for (const k of [...prefs.cats]) folders(k);
        prefs.cats = [...new Set(prefs.cats.concat("待分类"))];
      }
      save();
      break;
    }
    case "prefs":
      for (const k of ["theme", "auto", "paused", "consent"])
        if (k in a) prefs[k] = a[k];
      if (a.paused) preempt();

      save();
      pump();
      break;
    case "copyFigure": {
      if (
        typeof a.data !== "string" ||
        !a.data.startsWith("data:image/png;base64,iVBOR") ||
        a.data.length > 96000000
      )
        throw Error("无法复制此图片");
      const { clipboard, nativeImage } = require("electron");
      const image = nativeImage.createFromDataURL(a.data);
      if (image.isEmpty()) throw Error("无法复制此图片");
      clipboard.writeImage(image);
      return;
    }
    case "accountStatus":
      return ai.status(cwd, a.account);
    case "loginAccount": {
      let id = a.account;
      if (!id) {
        const name = a.name?.trim().slice(0, 30);
        if (!name) throw Error("请填写账号名称");
        id = "extra-" + randomUUID();
        (prefs.extraAccounts ||= {})[id] = name;
        save();
      }
      if (ai.status(cwd, id).includes("已登录")) throw Error("此账号已登录");
      await ai.login(cwd, id);
      return id;
    }
    case "switchAccount": {
      const id = a.account;
      if (!Object.hasOwn(accounts(), id)) throw Error("未知账号");
      const status = ai.status(cwd, id);
      if (!status.includes("已登录")) throw Error(status);
      const old = account();
      prefs.account = id;
      if (
        (prefs.chatSelection?.provider || "codex") === "codex" &&
        old !== id
      ) {
        const route = currentRoute();
        if (!route) {
          prefs.account = old;
          throw Error("目标账号无法使用当前模型，请先选择两个账号都支持的模型");
        }
        auth = status;
        for (const j of jobs)
          if (/用量上限|登录/.test(j.error)) {
            delete j.error;
            delete j.failedRoute;
          }
        reportModelChange(null, route);
      }
      auth = status;
      save();
      return status;
    }
    case "auth":
      auth = ai.status(cwd, account());
      save();
      return auth;
    case "start":
      if (["问答", "整理笔记"].includes(a.type)) {
        if (a.image) {
          const images = [a.image].flat();
          if (
            !images.length ||
            images.length > 8 ||
            images.some(
              (x) =>
                typeof x !== "string" ||
                !x.startsWith("data:image/png;base64,iVBOR"),
            ) ||
            images.reduce((n, x) => n + x.length, 0) > 32000000
          )
            throw Error("最多 8 张 PNG，合计不超过约 24 MB");
        }
        const route = providers.resolve(
          a.selection || prefs.chatSelection,
          !!a.image,
        );
        if (route.provider !== "codex" && a.confirmed !== route.revision)
          throw Error("API 连接已变化，请重新确认");
        const notesOnly = a.type === "整理笔记" && a.notesOnly === true;
        if (notesOnly) {
          if (!p.notes?.trim()) throw Error("本篇暂无可整理的笔记");
          if (jobs.some(job => job.id === p.id && job.type === a.type))
            throw Error("已有整理任务，请在任务中心查看");
        } else if (a.type === "整理笔记" && !p.chat[a.answerIndex])
          throw Error("未找到要整理的回答");
        if (a.mode === "web" && route.provider !== "codex")
          throw Error("联网研究需在上方手动选择 Codex 模型");
        const refs = a.type === "问答" ? resolveReferences(a.q, p.id) : null;
        if (refs && jobs.some(job => job.id === p.id && job.type === "问答" &&
            job.q === refs.text && (job.referenceIds || []).join() === refs.ids.join()))
          throw Error("这个问题正在处理中");
        if (refs?.ids.some(id => docs[id].local && !a.approvedRefs?.includes(id)))
          throw Error("引用中包含仅本地论文，请确认后再发送");
        add(p, a.type, {
          ...(a.type === "问答" ? {mode:a.mode || "strict",scope:a.scope || "auto"} : {}),
          ...(refs?.ids.length ? {referenceIds: refs.ids} : {}),
          ...(notesOnly ? {notesOnly} : {answerIndex: a.answerIndex}),
          route,
          q: refs?.text ?? a.q,
          quote: a.quote || "",
          page: a.page,
          image: a.image,
        });
        preempt();
      } else if (["摘要", "翻译"].includes(a.type)) add(p, a.type);
      save(p);
      pump();
      break;
    case "task": {
      const j = jobs.find((j) => j.key === a.key);
      if (!j) return;
      if (a.remove) {
        jobs = jobs.filter((x) => x !== j);
        if (j === running) stopRequest();
      } else {
        delete j.error;
        resetRetry(j);
        if (!interactive(j)) prefs.paused = false;
      }
      save();
      pump();
      break;
    }
    case "reveal":
      return shell.openPath(lib);
    case "backup": {
      const dest = here(
        "Backups",
        new Date().toISOString().replace(/[:.]/g, "-"),
      );
      fs.mkdirSync(dest);
      db.exec(
        "VACUUM INTO '" +
          path.join(dest, "paperdesk.db").replaceAll("'", "''") +
          "'",
      );
      await fs.promises.cp(pdfDir, path.join(dest, "originals"), {
        recursive: true,
      });
      if (fs.existsSync(path.join(lib, "reading")))
        await fs.promises.cp(
          path.join(lib, "reading"),
          path.join(dest, "reading"),
          { recursive: true },
        );
      return dest;
    }
    case "bib": {
      const file = await dialog.showSaveDialog(win, {
        defaultPath: here("Library", "papers.bib"),
      });
      if (!file.canceled)
        fs.writeFileSync(
          file.filePath,
          Object.values(docs)
            .filter((x) => !x.trash)
            .map(
              (x) =>
                "@misc{paper" +
                x.id.slice(0, 10) +
                ",\n" +
                ["title", "author", "year", "doi", "venue"]
                  .filter((k) => x[k])
                  .map(
                    (k) =>
                      "  " +
                      (k === "venue" ? "howpublished" : k) +
                      " = {" +
                      String(x[k]).replace(/[{}]/g, "") +
                      "}",
                  )
                  .join(",\n") +
                "\n}",
            )
            .join("\n\n"),
        );
      break;
    }
  }
});

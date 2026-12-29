const fs = require("node:fs");
const path = require("node:path");
const run = require("node:util").promisify(
  require("node:child_process").execFile,
);

const pageIndex = new Map();
function plan(p, job, reference = false, root = __dirname) {
  const q = (job.q || "").normalize("NFKC");
  const outline = (p.outline || []).filter((o) => !/^\d+$/.test(o.title));
  const chapters = outline.filter((o) => o.level !== 2);
  const long = p.total > 50 || chapters.length >= 2;
  const page = reference ? 1 : job.page || p.page || 1;
  const section = q.match(/(?:^|[^\d.])(\d+\.\d+)(?![\d.])/);
  const requested = q.match(
    /(?:第\s*([一二三四五六七八九十零百\d]+)\s*章|chapter\s*(\d+))/i,
  );
  const numerals = "零 一 二 三 四 五 六 七 八 九 十 十一 十二 十三 十四".split(
    " ",
  );
  const token = requested?.[1] || requested?.[2];
  const number = Number(token) || numerals.indexOf(token);
  const named =
    (section && outline.find((o) => o.title.startsWith(section[1] + " "))) ||
    (requested &&
      chapters.find(
        (o) =>
          o.title.startsWith("第" + token + "章") ||
          o.title.startsWith("第" + numerals[number] + "章") ||
          o.title.startsWith(number + ". "),
      )) ||
    outline.find((o) => {
      const title = o.title.replace(/^(第.+?章|\d+\.?\d*)\s*/, "").trim();
      return title.length >= 4 && q.toLowerCase().includes(title.toLowerCase());
    });
  const target = chapters.filter((o) => o.page <= (named?.page || page)).at(-1);
  let scope = reference ? "search" : job.scope || "auto";
  if (scope === "auto") {
    if (named || /全书|整本|整篇|全文|跨章/.test(q)) scope = "search";
    else if (/本章|这章|这一章|当前章/.test(q)) scope = "chapter";
    else scope = long ? "near" : "search";
  }
  const focus = scope === "search" && named ? named.page : page;
  const chapter =
    scope === "chapter"
      ? chapters.filter((o) => o.page <= page).at(-1)
      : target;
  const end =
    chapters.find((o) => o.page > (chapter?.page || 0))?.page || p.total + 1;
  const scan = !p.pages.some((s) => s.trim());
  const terms = q.toLowerCase().match(/[a-z0-9]{2,}|[\u4e00-\u9fff]{2}/g) || [];
  const rows = [];
  if (scan && !pageIndex.has(p.id)) {
    const cache = path.join(root, "Library", "reading", p.id, "ocr");
    const pages = new Map();
    if (fs.existsSync(cache)) {
      for (const filename of fs.readdirSync(cache)) {
        if (/^[0-9]+[.]txt$/.test(filename))
          pages.set(
            parseInt(filename, 10),
            fs.readFileSync(path.join(cache, filename), "utf8"),
          );
      }
    }
    pageIndex.set(p.id, pages);
  }
  let heading = "",
    index = 0;
  for (let i = 1; i <= p.total; i++) {
    while (outline[index]?.page <= i) heading = outline[index++].title;
    if (scope === "page" && i !== page) continue;
    if (scope === "near" && Math.abs(i - page) > 1) continue;
    if (scope === "chapter" && chapter && (i < chapter.page || i >= end))
      continue;
    if (!scan && !p.pages[i - 1].trim()) continue;
    const text = (
      heading +
      " " +
      (scan ? pageIndex.get(p.id).get(i) || "" : p.pages[i - 1]) +
      " " +
      (p.translations?.[i] || "")
    ).toLowerCase();
    let score = terms.reduce((sum, t) => sum + (text.includes(t) ? 3 : 0), 0);
    if (i === focus) score += 100;
    if (i === chapter?.page) score += 6;
    if (named && scope === "search" && i >= named.page && i < end) score += 12;
    if (/conclusion|experimental results|结论|实验结果/i.test(text)) score += 3;
    rows.push({ page: i, score: score + 2 / (1 + Math.abs(i - focus)) });
  }
  const budget = reference
    ? 8000
    : scope === "page"
      ? 6000
      : scope === "near"
        ? 9000
        : long
          ? 14000
          : 32000;
  const selected = rows
    .sort((a, b) => b.score - a.score)
    .slice(0, scan ? 3 : long ? 7 : 20);
  const pages = selected.map((row) => row.page).sort((a, b) => a - b);
  const limit = Math.floor(budget / Math.max(1, pages.length));
  const size = pages.reduce(
    (n, i) => n + Math.min(limit, p.pages[i - 1].length),
    0,
  );
  return { pages, limit, size, scan, scope, focus };
}

async function excerpt(p, job, root, signal, reference = false) {
  const { pages, limit, scan, focus } = plan(p, job, reference, root);
  const texts = {};
  if (scan) {
    const dir = path.join(root, "Library", "reading", p.id, "ocr");
    fs.mkdirSync(dir, { recursive: true });
    const file = (n) => path.join(dir, n + ".txt");
    for (const n of pages)
      if (fs.existsSync(file(n))) texts[n] = fs.readFileSync(file(n), "utf8");
    const missing = pages.filter((n) => !texts[n]);
    if (missing.length) {
      const args = [
        path.join(__dirname, "book_ocr.py"),
        path.join(root, "Library", "originals", p.id + ".pdf"),
        ...missing.map(String),
      ];
      const { stdout } = await run("python", ["-B", ...args], {
        windowsHide: true,
        signal,
        timeout: 180000,
        maxBuffer: 4000000,
      });
      const result = JSON.parse(stdout);
      for (const n of missing)
        if (result[n]?.trim()) {
          texts[n] = result[n];
          pageIndex.get(p.id).set(n, texts[n]);
          fs.writeFileSync(file(n), texts[n], "utf8");
        }
    }
  }
  const blocks = pages
    .map((n) => {
      const text = scan ? texts[n] : p.pages[n - 1];
      if (!text) return "";
      let start = 0;
      if (text.length > limit) {
        const anchor = n === focus && job.quote ? text.indexOf(job.quote) : -1;
        if (anchor >= 0) start = Math.max(0, anchor - Math.floor(limit / 3));
        else if (n === focus - 1) start = text.length - limit;
      }
      return "[第" + n + "页]\n" + text.slice(start, start + limit);
    })
    .filter(Boolean);
  if (
    !blocks.length &&
    !job.image &&
    job.mode !== "web" &&
    job.mode !== "expand"
  )
    throw Error("本次范围没有识别到文字，请改选范围或框选截图提问");
  return (
    (scan ? "以下为本地 OCR 摘录，公式可能误识别。\n" : "") + blocks.join("\n")
  );
}
module.exports = { plan, excerpt };
const pendingLayers = new Map();
function scanLayer(root, paper, page) {
  if (!paper || !Number.isInteger(page) || page < 1 || page > paper.total)
    throw Error("无效的扫描页");
  const dir = path.join(root, "Library", "reading", paper.id, "ocr");
  const file = path.join(dir, page + ".lines.json");
  if (pendingLayers.has(file)) return pendingLayers.get(file);
  const task = (async () => {
    if (fs.existsSync(file)) {
      try {
        return JSON.parse(await fs.promises.readFile(file, "utf8"));
      } catch { /* Rebuild an interrupted cache write. */ }
    }
    const {stdout} = await run("python", [
      "-B", path.join(__dirname, "book_ocr.py"),
      path.join(root, "Library", "originals", paper.id + ".pdf"),
      "--layout", String(page)
    ], { windowsHide:true, timeout:120000, maxBuffer:4000000 });
    const rows = JSON.parse(stdout)[page];
    if (rows.length) {
      const text = rows.map(row => row[4]).join("\n");
      fs.mkdirSync(dir, {recursive:true});
      fs.writeFileSync(file, JSON.stringify(rows));
      if (!fs.existsSync(path.join(dir, page + ".txt")))
        fs.writeFileSync(path.join(dir, page + ".txt"), text);
      pageIndex.get(paper.id)?.set(page,text);
    }
    return rows;
  })().finally(()=>pendingLayers.delete(file));
  pendingLayers.set(file,task);
  return task;
}
module.exports.scanLayer = scanLayer;

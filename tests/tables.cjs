const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { PDFDocument } = require("pdf-lib");
const { extract, withTables } = require("../figures.cjs");

(async () => {
  const dir = fs.mkdtempSync(path.join(__dirname, "tables-"));
  try {
    const doc = await PDFDocument.create();
    const page = doc.addPage([600, 800]);
    for (const [y, w, n] of [
      [700, 500, "V"],
      [590, 230, "VI"],
    ]) {
      page.drawText("TABLE " + n, { x: 50 + w / 2 - 20, y: y + 25, size: 9 });
      page.drawText("Example title", {
        x: 50 + w / 2 - 30,
        y: y + 12,
        size: 9,
      });
      for (const offset of [0, 14, 66]) {
        page.drawLine({
          start: { x: 50, y: y - offset },
          end: { x: 50 + w, y: y - offset },
          thickness: 0.6,
        });
      }
      page.drawText("Value 1.23", { x: 60, y: y - 30, size: 9 });
    }
    page.drawText("Keep adjacent column", { x: 350, y: 560, size: 10 });
    const file = path.join(dir, "sample.pdf");
    fs.writeFileSync(file, await doc.save());
    const layout = await extract(file, dir, dir);
    assert.deepEqual(
      layout.figures[1].map((item) => item.label),
      ["TV", "TVI"],
    );
    assert.match(
      layout.figureSources[1],
      /Example title\s+\[\[TABLE:V\]\][\s\S]+Example title\s+\[\[TABLE:VI\]\]/,
    );
    assert.match(layout.figureSources[1], /Keep adjacent column/);
    assert.doesNotMatch(layout.figureSources[1], /Value 1.23/);
    for (const label of ["V", "VI"])
      assert(
        fs.statSync(path.join(dir, "table-1-" + label + ".png")).size > 500,
      );
    const old = "**表 V**  \n标题甲\n\n**表 VI**  \n标题乙\n\n后文";
    const result = withTables(old, layout.figures[1]);
    assert.match(
      result,
      /标题甲\s+\[\[TABLE:V\]\]\s+\*\*表 VI\*\*\s+标题乙\s+\[\[TABLE:VI\]\]\s+后文/,
    );
    assert.equal(withTables(result, layout.figures[1]), result);
    console.log("PASS: PDF tables, old translations and Markdown assets");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});

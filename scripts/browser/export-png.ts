import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LikeC4 } from "likec4";
import { chromium } from "playwright";
import { fixtureWorkspaces, likec4 } from "../likec4-fixtures.js";

// Renders each view in LikeC4's own UI, the only renderer that draws the bundled `aws:` icons.
// `likec4 export png` screenshots before the icons load, so this waits for every icon's SVG and fails
// when a view draws fewer icons than its computed nodes name, or the PNG it wrote is blank.
const PORT = 5181;
const base = `http://localhost:${PORT}`;
const fixtures = fixtureWorkspaces();

/** Each view's id and how many of its nodes carry an icon, which the UI must draw. */
async function viewIcons(workspace: string) {
  const project = await LikeC4.fromWorkspace(workspace);
  try {
    return [...(await project.computedModel()).views()].map((view) => ({
      id: view.id,
      icons: [...view.nodes()].filter((node) => node.icon).length,
    }));
  } finally {
    await project.dispose();
  }
}

// A view with boxes, edges and icons has hundreds of colors; a blank or single-fill capture has one or two.
const MIN_COLORS = 16;

/** Decodes the PNG in the browser and counts its distinct colors, so the check reads the file, not the DOM. */
async function pixelStats(base64: string) {
  const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
  const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  const context = canvas.getContext("2d");
  if (context === null) throw new Error("OffscreenCanvas has no 2d context");
  context.drawImage(bitmap, 0, 0);
  const { data } = context.getImageData(0, 0, bitmap.width, bitmap.height);
  const colors = new Set<number>();
  for (let i = 0; i < data.length; i += 4)
    colors.add((data[i]! << 16) | (data[i + 1]! << 8) | data[i + 2]!);
  return { width: bitmap.width, height: bitmap.height, colors: colors.size };
}

async function waitForServer(server: ChildProcess) {
  for (let attempt = 0; attempt < 120; attempt++) {
    if (server.exitCode !== null) throw new Error(`likec4 start exited with ${server.exitCode}`);
    try {
      if ((await fetch(base)).ok) return;
    } catch {
      // not listening yet
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`likec4 start did not answer on ${base}`);
}

const browser = await chromium.launch();
try {
  for (const name of fixtures) {
    const workspace = join("fixtures", name, "expected");
    const views = await viewIcons(workspace);
    const server = spawn(likec4, ["start", workspace, "--port", String(PORT)], {
      stdio: "ignore",
    });
    try {
      await waitForServer(server);
      const page = await browser.newPage({ deviceScaleFactor: 2 });
      for (const { id, icons } of views) {
        await page.goto(`${base}/export/${encodeURIComponent(id)}/?padding=20`);
        await page.waitForSelector(".react-flow__node");
        const drawn = page.locator("[data-likec4-icon]");
        await page
          .waitForFunction(
            (expected) => {
              const drawn = [...document.querySelectorAll("[data-likec4-icon]")];
              return (
                drawn.length === expected && drawn.every((icon) => icon.querySelector("svg, img"))
              );
            },
            icons,
            { timeout: 30_000 },
          )
          .catch(async () => {
            throw new Error(
              `${name}/${id}: drew ${await drawn.count()} icons, the view names ${icons}`,
            );
          });
        await page.waitForLoadState("networkidle");
        const png = await page.locator(".react-flow").screenshot();
        const image = await page.evaluate(pixelStats, png.toString("base64"));
        if (image.width < 100 || image.height < 100 || image.colors < MIN_COLORS)
          throw new Error(`${name}/${id}: blank PNG ${JSON.stringify(image)}`);
        const output = join("diagrams", name, `${id}.png`);
        mkdirSync(join("diagrams", name), { recursive: true });
        writeFileSync(output, png);
        console.log(
          `Exported ${output} (${icons} icons, ${image.width}x${image.height}, ${image.colors} colors)`,
        );
      }
      await page.close();
    } finally {
      server.kill();
    }
  }
} finally {
  await browser.close();
}

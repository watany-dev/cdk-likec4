import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { LikeC4 } from "likec4";
import { chromium } from "playwright";

// Renders each view in LikeC4's own UI, the only renderer that draws the bundled `aws:` icons.
// `likec4 export png` screenshots before the icons load, so this waits for every icon's SVG.
const likec4 = join("node_modules", ".bin", process.platform === "win32" ? "likec4.cmd" : "likec4");
const PORT = 5181;
const base = `http://localhost:${PORT}`;
const fixtures = readdirSync("fixtures", { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && existsSync(join("fixtures", entry.name, "expected")))
  .map((entry) => entry.name)
  .sort();
if (fixtures.length === 0) throw new Error("No fixtures/*/expected workspaces found");

async function viewIds(workspace) {
  const project = await LikeC4.fromWorkspace(workspace);
  try {
    return [...(await project.computedModel()).views()].map((view) => view.id);
  } finally {
    await project.dispose();
  }
}

async function waitForServer(server) {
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
    const ids = await viewIds(workspace);
    const server = spawn(likec4, ["start", workspace, "--port", String(PORT)], {
      stdio: "ignore",
    });
    try {
      await waitForServer(server);
      const page = await browser.newPage({ deviceScaleFactor: 2 });
      for (const id of ids) {
        await page.goto(`${base}/export/${encodeURIComponent(id)}/?padding=20`);
        await page.waitForSelector(".react-flow__node");
        await page.waitForFunction(() =>
          [...document.querySelectorAll("[data-likec4-icon]")].every((icon) =>
            icon.querySelector("svg, img"),
          ),
        );
        await page.waitForLoadState("networkidle");
        const output = join("diagrams", name, `${id}.png`);
        mkdirSync(join("diagrams", name), { recursive: true });
        await page.locator(".react-flow").screenshot({ path: output });
        const icons = await page.locator("[data-likec4-icon]").count();
        console.log(`Exported ${output} (${icons} icons)`);
      }
      await page.close();
    } finally {
      server.kill();
    }
  }
} finally {
  await browser.close();
}

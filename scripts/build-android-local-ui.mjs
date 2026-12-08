import { cp, mkdtemp, readdir, rename, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const root = process.cwd();
const appDir = path.join(root, "app");
const outDir = path.join(root, "out");
const androidAssetsDir = path.join(root, "android-shell", "app", "src", "local", "assets");
const tempDir = await mkdtemp(path.join(os.tmpdir(), "float-android-local-ui-"));
const moved = [];

async function moveAside(source, name) {
  const target = path.join(tempDir, name);
  await rename(source, target);
  moved.push({ source, target });
}

async function restoreAll() {
  for (const item of [...moved].reverse()) {
    await rename(item.target, item.source);
  }
}

function run(command, args, env = process.env) {
  const result = spawnSync(command, args, {
    cwd: root,
    env,
    stdio: "inherit",
    shell: process.platform === "win32",
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} failed with exit code ${result.status}`);
  }
}

async function measure(dir) {
  let files = 0;
  let bytes = 0;
  async function walk(current) {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile()) {
        files += 1;
        bytes += (await stat(full)).size;
      }
    }
  }
  await walk(dir);
  return { files, bytes };
}

try {
  // Keep the root Float application and the standalone World Builder route.
  // World Builder is opened by the phone UI as /world-builder, so excluding
  // its App Router directory leaves a dead link in local-UI APKs. Other
  // server/API and web-only routes stay isolated from the static export.
  // Everything is restored even on failure.
  const appEntries = await readdir(appDir, { withFileTypes: true });
  for (const entry of appEntries) {
    if (entry.isDirectory()) {
      if (entry.name === "world-builder") continue;
      await moveAside(path.join(appDir, entry.name), `app-${entry.name}`);
    } else if (entry.name === "route.ts" || entry.name === "route.tsx") {
      await moveAside(path.join(appDir, entry.name), `app-root-${entry.name}`);
    }
  }

  const middlewarePath = path.join(root, "middleware.ts");
  try {
    await stat(middlewarePath);
    await moveAside(middlewarePath, "middleware.ts");
  } catch {}

  await rm(outDir, { recursive: true, force: true });
  run("npm", ["run", "build"], {
    ...process.env,
    FLOAT_ANDROID_LOCAL_UI: "1",
    NEXT_PUBLIC_FLOAT_ANDROID_LOCAL_UI: "1",
    // A standalone APK has no hosted account endpoint. Use the project's
    // existing self-hosted local-user mode so the UI can boot without /api/auth/me.
    NEXT_PUBLIC_SELF_HOSTED_MODE: "true",
  });

  const indexPath = path.join(outDir, "index.html");
  await stat(indexPath);

  // The hosted build's CSS post-processor targets .next. Apply the same
  // backdrop-filter compatibility restoration to the exported CSS as well.
  const exportedCss = path.join(outDir, "_next", "static", "css");
  try {
    await stat(exportedCss);
    const cssFiles = (await readdir(exportedCss)).filter((name) => name.endsWith(".css"));
    if (cssFiles.length === 0) {
      throw new Error("Android static export contains no CSS files; refusing to package an unstyled white-screen APK.");
    }
    run("node", ["scripts/restore-backdrop-filter.mjs", "--dir", exportedCss]);
    console.log("[android-local-ui] verified " + cssFiles.length + " exported stylesheet(s)");
  } catch (error) {
    if (error?.code === "ENOENT") {
      throw new Error("Android static export is missing _next/static/css; refusing to package a white-screen APK.");
    }
    throw error;
  }

  await rm(androidAssetsDir, { recursive: true, force: true });
  await cp(outDir, androidAssetsDir, { recursive: true });
  const result = await measure(androidAssetsDir);
  console.log(`[android-local-ui] packaged ${result.files} files (${(result.bytes / 1024 / 1024).toFixed(1)} MiB) into ${path.relative(root, androidAssetsDir)}`);
  console.log("[android-local-ui] UI is now served from APK assets at https://appassets.androidplatform.net/");
} finally {
  await restoreAll();
  await rm(tempDir, { recursive: true, force: true });
}

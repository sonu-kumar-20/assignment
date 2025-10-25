// backend/index.js
import express from "express";
import cors from "cors";
import bodyParser from "body-parser";
import { exec, spawn } from "child_process";
import fs from "fs-extra";
import path from "path";
import dotenv from "dotenv";
import simpleGit from "simple-git";
import { Octokit } from "@octokit/rest";

dotenv.config();
const app = express();
const PORT = process.env.PORT || 5000;
app.use(cors());
app.use(bodyParser.json({ limit: "10mb" }));

const TEMP_ROOT = path.join(process.cwd(), "tmp_repos");
await fs.ensureDir(TEMP_ROOT);

// ------------------------------
// 🧩 Helper Functions
// ------------------------------

// sanitize repo name (owner-repo)
function safeRepoName(repoUrl) {
  const parts = repoUrl.split("/").slice(-2);
  return parts.join("-").replace(".git", "");
}

// detect stack based on package.json
async function detectStack(repoPath) {
  const pkgPath = path.join(repoPath, "package.json");

  // if not found at root, try searching recursively
  if (!(await fs.pathExists(pkgPath))) {
    const files = await fs.readdir(repoPath);
    for (const f of files) {
      const subPath = path.join(repoPath, f);
      const candidate = path.join(subPath, "package.json");
      if (await fs.pathExists(candidate)) {
        return detectStack(subPath); // recursive search
      }
    }
    return null;
  }

  // read and parse
  const pkg = await fs.readJson(pkgPath);
  const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };

  if (deps.next) return { stack: "next", pkg };
  if (deps["react-scripts"] || deps.react) return { stack: "react", pkg };
  if (deps.vue) return { stack: "vue", pkg };
  if (deps["@angular/core"]) return { stack: "angular", pkg };
  if (deps.express || pkg.main) return { stack: "node-backend", pkg };

  return { stack: "node-backend", pkg }; // fallback
}

// Dockerfile templates
function dockerfileTemplate(stack, pkg) {
  if (stack === "next") {
    return `# Multi-stage Dockerfile for Next.js
FROM node:18-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --silent

FROM node:18-alpine AS builder
WORKDIR /app
COPY . .
COPY --from=deps /app/node_modules ./node_modules
RUN npm run build

FROM node:18-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
COPY --from=builder /app/ ./
EXPOSE 3000
CMD ["npm", "start"]`;
  }

  if (stack === "react" || stack === "vue" || stack === "angular") {
    return `# Multi-stage build for frontend (React/Vue/Angular)
FROM node:18-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --silent
COPY . .
RUN npm run build

FROM nginx:stable-alpine AS runtime
COPY --from=build /app/build /usr/share/nginx/html
EXPOSE 80
CMD ["nginx", "-g", "daemon off;"]`;
  }

  // node-backend
  return `# Dockerfile for Node.js backend
FROM node:18-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --silent
COPY . .
EXPOSE ${pkg?.config?.port || 3000}
CMD ["node", "${pkg?.main || "index.js"}"]`;
}

// helper to run shell commands with timeout
function runCommand(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const ps = spawn(cmd, args, { shell: true, ...opts });
    let stdout = "";
    let stderr = "";
    ps.stdout?.on("data", (d) => { stdout += d.toString(); });
    ps.stderr?.on("data", (d) => { stderr += d.toString(); });
    ps.on("close", (code) => {
      if (code === 0) resolve({ stdout, stderr });
      else reject({ code, stdout, stderr });
    });
  });
}

// ------------------------------
// 🧠 API Endpoints
// ------------------------------

// Generate Dockerfile
app.post("/generate-dockerfile", async (req, res) => {
  try {
    const { repoUrl, useAI = false, push = false, pat } = req.body;
    if (!repoUrl) return res.status(400).json({ error: "repoUrl required" });

    const name = safeRepoName(repoUrl);
    const repoDir = path.join(TEMP_ROOT, `${name}-${Date.now()}`);

    // Clone repo
    await fs.ensureDir(repoDir);
    const git = simpleGit();
    const cloneUrl = pat ? repoUrl.replace("https://", `https://${pat}@`) : repoUrl;
    await git.clone(cloneUrl, repoDir);

    // Detect stack
    const detection = await detectStack(repoDir);
    if (!detection || !detection.pkg) {
      throw new Error("package.json not found or invalid — cannot detect tech stack");
    }
    const { stack, pkg } = detection;

    // Generate Dockerfile
    let dockerfile = dockerfileTemplate(stack, pkg);

    // Optional: refine with AI (future use)
    if (useAI && process.env.GENIE_API_KEY) {
      // dockerfile = await callLLMToRefine(dockerfile, repoUrl, stack);
    }

    // Write Dockerfile
    await fs.writeFile(path.join(repoDir, "Dockerfile"), dockerfile, "utf8");

    // Optional push back to repo
    let pushResult = null;
    if (push && pat) {
      const octokit = new Octokit({ auth: pat });
      const m = repoUrl.match(/github.com[:/](.+?)\/(.+?)(?:\.git|$)/);
      if (m) {
        const owner = m[1];
        const repo = m[2].replace(".git", "");
        const { data: repoData } = await octokit.repos.get({ owner, repo });
        const branch = repoData.default_branch;
        const content = await fs.readFile(path.join(repoDir, "Dockerfile"), "utf8");
        const { data: refData } = await octokit.git.getRef({ owner, repo, ref: `heads/${branch}` });
        const latestSha = refData.object.sha;
        const { data: commitData } = await octokit.git.getCommit({ owner, repo, commit_sha: latestSha });
        const baseTree = commitData.tree.sha;
        const { data: blob } = await octokit.git.createBlob({ owner, repo, content, encoding: "utf-8" });
        const { data: newTree } = await octokit.git.createTree({
          owner, repo,
          tree: [{ path: "Dockerfile", mode: "100644", type: "blob", sha: blob.sha }],
          base_tree: baseTree,
        });
        const { data: newCommit } = await octokit.git.createCommit({
          owner, repo,
          message: "Add generated Dockerfile from DockGen AI",
          tree: newTree.sha,
          parents: [latestSha],
        });
        await octokit.git.updateRef({ owner, repo, ref: `heads/${branch}`, sha: newCommit.sha });
        pushResult = { owner, repo, branch, commit: newCommit.sha };
      } else {
        pushResult = { error: "Could not parse github repo URL for push" };
      }
    }

    res.json({ message: "Dockerfile created successfully ✅", stack, dockerfile, repoDir, pushResult });
  } catch (err) {
    console.error("❌ Error:", err);
    res.status(500).json({ error: err?.message || err });
  }
});

// Build Docker image
app.post("/build-image", async (req, res) => {
  const { repoDir, imageName } = req.body;
  if (!repoDir || !imageName)
    return res.status(400).json({ error: "repoDir and imageName required" });

  const buildCmd = `docker build -t ${imageName} "${repoDir}"`;
  exec(buildCmd, { maxBuffer: 1024 * 1024 * 10 }, (err, stdout, stderr) => {
    if (err) {
      console.error("❌ Build error:", stderr);
      return res.status(500).json({ error: stderr || err.message });
    }
    res.json({ message: "✅ Docker image built successfully", output: stdout });
  });
});

// ------------------------------
app.listen(PORT, () => {
  console.log(`🚀 Server running on http://localhost:${PORT}`);
});

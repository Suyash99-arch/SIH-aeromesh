import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";

const viewerSrc = fs.readFileSync(new URL("./ReconstructionViewer.jsx", import.meta.url), "utf8");

test("ReconstructionViewer resets artifactsState immediately when missionId changes", () => {
  assert.match(viewerSrc, /setArtifactsState\(\{\s*missionId:\s*mId,\s*artifacts:\s*null\s*\}\)/);
  assert.match(viewerSrc, /const artifactsStatus = artifactsState\.missionId === mId \? artifactsState\.artifacts : null;/);
});

test("ReconstructionViewer fetches presigned B2 URLs via format=json without forwarding Authorization", () => {
  assert.match(viewerSrc, /format=json/);
  assert.match(viewerSrc, /await fetch\(data\.url,\s*\{\s*mode:\s*"cors",\s*cache:\s*"no-store"\s*\}/);
});

test("ReconstructionViewer reads nested mesh.status/face_count, keys Canvas on mission id, and shows reprocess banner when 3D artifacts missing", () => {
  assert.match(viewerSrc, /reconstruction\?\.mesh\?\.status === 'AVAILABLE'/);
  assert.match(viewerSrc, /reconstruction\?\.mesh\?\.face_count/);
  assert.match(viewerSrc, /3D artifacts unavailable, reprocess mission/);
  assert.match(viewerSrc, /key=\{\`\$\{mId \|\| "none"\}-\$\{viewerEpoch\}\`\}/);
  assert.match(viewerSrc, /gl\.forceContextLoss\?\.\(\)/);
});

import { Collections } from "../src/db.js";
import { tuning } from "../src/config.js";

/**
 * One-time migration from the first version of this lab, where versions had
 * a `stage` (staging | production | archived), routes had mode "live", and
 * history lived in a separate deployment_history collection.
 *
 * Now the deployment document is the only source of truth: routes have mode
 * primary | canary | shadow, `previous` is what rollback restores, and the
 * recent history is embedded. Idempotent: a deployment already in the new
 * shape is skipped. Nothing is deleted; deployment_history and the old stage
 * fields are left for you to drop when you are happy with the result.
 */
export async function migrateFromStages(db, log = console.log) {
  const deployments = db.collection(Collections.deployments);
  const versions = db.collection(Collections.versions);
  const old = await deployments
    .find({ $or: [{ history: { $exists: false } }, { "routes.mode": "live" }] })
    .toArray();
  if (old.length === 0) return 0;

  log("\x1b[36m→ migrating deployments to routes-as-source-of-truth\x1b[0m");
  for (const dep of old) {
    const ids = dep.routes.map((r) => r.versionId);
    const vs = await versions.find({ _id: { $in: ids } }, { projection: { version: 1, stage: 1 } }).toArray();
    const byId = new Map(vs.map((v) => [String(v._id), v]));

    const live = dep.routes.filter((r) => r.mode === "live");
    const prodId =
      live.find((r) => byId.get(String(r.versionId))?.stage === "production")?.versionId ??
      [...live].sort((a, b) => b.weight - a.weight)[0]?.versionId;

    const routes = dep.routes.map((r) => ({
      versionId: r.versionId,
      version: byId.get(String(r.versionId))?.version ?? null,
      weight: r.weight,
      mode: r.mode === "shadow" ? "shadow" : String(r.versionId) === String(prodId) ? "primary" : "canary",
    }));

    const prev = await versions
      .find({ modelId: dep.modelId, stage: "archived" }, { projection: { version: 1 } })
      .sort({ archivedAt: -1 })
      .limit(1)
      .next();

    const history = (
      await db.collection("deployment_history")
        .find({ deploymentId: dep._id }).sort({ revision: -1 }).limit(tuning.historyKept).toArray()
    ).reverse().map(({ _id, deploymentId, previousRoutes, ...h }) => h);

    const res = await deployments.updateOne(
      { _id: dep._id, revision: dep.revision },
      {
        $set: {
          routes,
          previous: prev ? { versionId: prev._id, version: prev.version } : null,
          history,
        },
      },
    );
    log(`  ${res.modifiedCount ? "✓" : "!"} ${dep._id}: ${routes.map((r) => `v${r.version}:${r.mode}`).join(", ") || "(no routes)"}`);
  }
  return old.length;
}
